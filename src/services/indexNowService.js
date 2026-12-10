'use strict';

/**
 * IndexNow for a Site (ints/SPEC.md decisions 10 and 11).
 *
 * IndexNow tells Bing and the other IndexNow engines (Yandex, Seznam, Naver,
 * Yep, Amazon, ...; not Google) that URLs were added or changed. A site
 * proves it owns a key by serving a text file https://<host>/<key>.txt whose
 * content is the key; every submission sends { host, key, keyLocation,
 * urlList } to ONE endpoint, which shares it with the other engines.
 *
 *  - Key: 32 random hex characters per site (protocol: 8 to 128 of a-zA-Z0-9-),
 *    stored encrypted (GscConnection helpers).
 *  - Verification: our server fetches the key file through the shared SSRF
 *    guard (services/ssrfGuard, the sitemap crawler's guard): http(s) only, no
 *    credentials, no private / loopback / link-local address, each hop's host
 *    resolved ONCE, checked, and connected through a pinned lookup (no DNS
 *    rebinding), redirects followed by hand and only on the same host, a 10 s
 *    deadline and a 1 KB body cap. The text must equal the key exactly (a BOM
 *    and surrounding whitespace are ignored).
 *  - Submissions only after verification, only URLs on the key's host,
 *    de-duplicated, at most 10,000 per request (chunked), at most 10,000 per
 *    site per UTC day (reserved atomically on IndexNowConfig.daily; given
 *    back for any batch IndexNow did not accept, so the meter counts accepted
 *    URLs only; a config set up again starts from today's accepted URLs).
 *    Automatic triggers never resend a URL sent in the last 24 h (any Site of
 *    the workspace on the same host, any channel), claimed atomically in
 *    IndexNowClaim so a publish and a crawl at the same moment send it once;
 *    a manual submit never resends one sent in the last 5 minutes (IndexNow
 *    FAQ). After a 429 the site pauses for at least 10 minutes (IndexNow FAQ,
 *    or longer when Retry-After says so); URLs of automatic triggers that
 *    arrive during the pause are queued (IndexNowConfig.pending, 1,000 at
 *    most) and sent when it ends.
 *  - Response codes: 200 ok, 202 accepted (key check pending), 400 / 403 /
 *    422 / 429 / other failed with a plain reason. A 403 (key not found or not
 *    in the file) clears verifiedAt, so automatic triggers stop until the key
 *    is checked again. A key-file check un-verifies only on clear proof (no
 *    file, other text); a timeout, network error or 5xx keeps the site
 *    verified and records the failure in lastCheck.
 *  - The key never appears in a stored or returned error sentence.
 *  - Bing fallback (manual submit only): when IndexNow is not verified and the
 *    site is linked to Bing Webmaster Tools, URLs go through Bing's
 *    SubmitUrlBatch (500 per call, capped by GetUrlSubmissionQuota) via
 *    services/bingService. Channel 'bing' is refused once IndexNow is
 *    verified, and a URL sent through one channel is not sent through the
 *    other within 24 h (never both channels for the same URLs).
 *  - Automatic triggers (onContentPublished, onSitemapChanges) are
 *    fire-and-forget: they never throw and never fail the caller's request.
 *    Several Sites of one workspace on the same host send each URL once.
 *  - Who can trigger (accepted by design, SEC-2): an editor who sets an
 *    article's published URL (content:update) causes an automatic send only
 *    when a sites:manage user turned autoSubmit.published on for a verified
 *    site; the 24 h repeat guard, the per-site daily cap and the 429 pause
 *    still apply to those sends.
 *
 * Test seams (ints/SPEC.md "Test seams"; ignored in production):
 *  - INDEXNOW_ENDPOINT (read per call) overrides https://api.indexnow.org/indexnow.
 *  - INDEXNOW_TEST_ALLOW_LOOPBACK=1 lets the key-file check reach 127.0.0.1 /
 *    localhost / ::1. Every other guard rule stays on.
 *  - INDEXNOW_TEST_HOST_MAP='{"www.alpha.test":"127.0.0.1:4103"}' sends the
 *    key-file check for that host to the given address (plain http, Host
 *    header kept).
 *  - __setTestDeps({ fetchImpl, resolver, httpRequest, now, bingService }).
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const mongoose = require('mongoose');
const IndexNowConfig = require('../models/IndexNowConfig');
const IndexNowSubmission = require('../models/IndexNowSubmission');
const IndexNowClaim = require('../models/IndexNowClaim');
const Site = require('../models/Site');
const { encrypt, decrypt } = require('../models/GscConnection');
const { resolveAllowedAddresses, pinnedLookup } = require('./ssrfGuard');

// ─── Limits ─────────────────────────────────────────────────────────────────

const DEFAULT_ENDPOINT = 'https://api.indexnow.org/indexnow';
const MAX_URLS_PER_REQUEST = 10000;   // protocol limit
const DAILY_URL_LIMIT = 10000;        // per site, per UTC day (SPEC decision 10)
const MAX_MANUAL_URLS = 10000;        // one manual submit
const MAX_SITEMAP_URLS = 1000;        // one crawl (SPEC decision 11)
const MAX_URL_CHARS = 2048;
const MAX_REJECTED_LISTED = 200;      // rejected URLs echoed back
const AUTO_REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MANUAL_REPEAT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_PAUSE_MS = 10 * 60 * 1000;
const MAX_PAUSE_MS = 24 * 60 * 60 * 1000;   // a Retry-After further out is capped
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;    // setTimeout limit safety; re-armed if early
const VERIFY_MIN_INTERVAL_MS = 5000;
const KEY_FILE_MAX_BYTES = 1024;
const KEY_FILE_TIMEOUT_MS = 10000;
const KEY_FILE_SOCKET_IDLE_MS = 8000;
const KEY_FILE_MAX_REDIRECTS = 3;
const SUBMIT_TIMEOUT_MS = 20000;
const BING_BATCH_SIZE = 500;          // SubmitUrlBatch limit
const AUTO_SEEN_TTL_MS = 10 * 60 * 1000;
const AUTO_SEEN_MAX = 5000;
const MAX_PENDING_URLS = 1000;        // queued during a 429 pause
const PENDING_FLUSH_SLACK_MS = 2000;  // timer fires a little after pausedUntil
const KEY_FORMAT = /^[a-zA-Z0-9-]{8,128}$/;
const REPEAT_REASON = 'Sent less than 5 minutes ago. Wait, then send it again.';
const CROSS_CHANNEL_REASON = {
  indexnow: 'Already sent with IndexNow in the last 24 hours. Bing gets it from IndexNow.',
  bing: 'Already sent to Bing in the last 24 hours.',
};
// A concurrent submit (or automatic trigger) claimed the URL first and is sending it.
const JUST_SENT_REASON = 'Just sent by another submission. No need to send it again.';
const BOT_UA_FALLBACK = 'Mozilla/5.0 (compatible; SupaRankBot/1.0; +https://suparank.ai/bot)';

// ─── Errors ─────────────────────────────────────────────────────────────────

const ERROR_STATUS = {
  INDEXNOW_NOT_SET_UP: 409,
  INDEXNOW_NOT_VERIFIED: 409,
  INDEXNOW_BAD_URLS: 400,
  INDEXNOW_DAILY_LIMIT: 429,
  INDEXNOW_RATE_LIMITED: 429,
  INDEXNOW_VERIFY_TOO_SOON: 429,
  INDEXNOW_UPSTREAM: 502,
  INDEXNOW_BAD_HOST: 400,
  INDEXNOW_BING_NOT_NEEDED: 409,
  INVALID_INPUT: 400,
  SITE_LOCKED: 403,
  // Bing fallback (bingService codes, SPEC decision 9).
  BING_NOT_CONNECTED: 400,
  BING_INVALID_KEY: 409,
  // OAuth grant refused (bingService sets needsReconnect): a reconnect prompt,
  // not "Bing did not answer".
  BING_REVOKED: 409,
  BING_NOT_LINKED: 409,
  BING_SITE_NOT_VERIFIED: 409,
  // SubmitUrlBatch ErrorCode 7/8/11: the URLs, not Bing, are the problem.
  BING_BAD_URLS: 400,
  BING_QUOTA: 429,
  BING_UPSTREAM: 502,
};

const MESSAGES = {
  INDEXNOW_NOT_SET_UP: 'IndexNow is not set up for this site yet.',
  INDEXNOW_NOT_VERIFIED: 'Check the key file first. IndexNow works once the key is verified.',
  INDEXNOW_BAD_URLS: 'None of these addresses can be sent.',
  INDEXNOW_DAILY_LIMIT: 'This site sent 10,000 addresses today. Try again tomorrow.',
  INDEXNOW_RATE_LIMITED: 'IndexNow asked us to slow down. Try again later.',
  INDEXNOW_UPSTREAM: 'IndexNow did not accept the addresses. Try again later.',
  INDEXNOW_BING_NOT_NEEDED: 'IndexNow is verified for this site, so addresses go through IndexNow. Bing gets them from IndexNow.',
  BING_NOT_CONNECTED: 'Bing Webmaster Tools is not connected.',
  BING_NOT_LINKED: 'This site is not linked to a Bing Webmaster Tools site.',
  BING_INVALID_KEY: 'Bing did not accept the saved API key. Save a new key.',
  BING_REVOKED: 'Bing no longer accepts the Microsoft sign-in. Connect Bing again.',
  BING_SITE_NOT_VERIFIED: 'This site is not verified in Bing Webmaster Tools.',
  BING_BAD_URLS: 'Bing did not accept one or more of these URLs. Check that each one is a full web address on this site.',
  BING_QUOTA: 'The Bing URL quota for this site is used up for today.',
  BING_UPSTREAM: 'Bing did not answer. Try again later.',
};

class IndexNowError extends Error {
  constructor(code, message, extra) {
    super(message || MESSAGES[code] || 'IndexNow request failed.');
    this.name = 'IndexNowError';
    this.code = code;
    this.status = ERROR_STATUS[code] || 500;
    this.extra = extra || null;
  }
}

// ─── Test seams ─────────────────────────────────────────────────────────────

const defaultDeps = {
  fetchImpl: (url, opts) => globalThis.fetch(url, opts),
  resolver: undefined,   // ssrfGuard's default (real DNS)
  httpRequest: null,     // http.request / https.request by protocol
  now: () => Date.now(),
  bingService: null,     // lazy require('./bingService')
};
let deps = { ...defaultDeps };

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() {
  deps = { ...defaultDeps };
  autoSeen.clear();
  for (const t of flushTimers.values()) clearTimeout(t);
  flushTimers.clear();
}

const nowMs = () => deps.now();

/** Test overrides are honoured outside production only. */
function testOverridesAllowed() {
  return process.env.NODE_ENV !== 'production';
}

function loopbackAllowed() {
  return testOverridesAllowed() && process.env.INDEXNOW_TEST_ALLOW_LOOPBACK === '1';
}

/** INDEXNOW_TEST_HOST_MAP as { host: 'ip:port' }, or null. */
function testHostMap() {
  if (!testOverridesAllowed()) return null;
  const raw = process.env.INDEXNOW_TEST_HOST_MAP;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && /^[\w.\-[\]:]+$/.test(v)) out[normHost(k)] = v;
    }
    return out;
  } catch {
    return null;
  }
}

/** The submission endpoint, read per call (INDEXNOW_ENDPOINT test seam). */
function endpointUrl() {
  const raw = process.env.INDEXNOW_ENDPOINT;
  if (!raw) return DEFAULT_ENDPOINT;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && testOverridesAllowed())) return u.href;
  } catch { /* fall through */ }
  console.error('[indexnow] INDEXNOW_ENDPOINT is not a usable URL; using the default endpoint');
  return DEFAULT_ENDPOINT;
}

function botUa() {
  try {
    return require('./sitemapCrawlerService').BOT_UA || BOT_UA_FALLBACK;
  } catch {
    return BOT_UA_FALLBACK;
  }
}

// ─── Hosts, keys, URLs ──────────────────────────────────────────────────────

function normHost(h) {
  return String(h || '').trim().toLowerCase().replace(/\.$/, '');
}

/** The www / non-www twin of a host. */
function wwwTwin(host) {
  const h = normHost(host);
  return h.startsWith('www.') ? h.slice(4) : `www.${h}`;
}

/** The host of a Site (from its server-derived url), or null. */
function siteHost(site) {
  try {
    const u = new URL(site && site.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return normHost(u.hostname) || null;
  } catch {
    return null;
  }
}

function newKey() {
  return crypto.randomBytes(16).toString('hex');
}

function keyLocationFor(host, key) {
  return `https://${host}/${key}.txt`;
}

/** The plain key of a config, or null when it cannot be read. */
function readKey(config) {
  if (!config || !config.key) return null;
  try {
    const key = decrypt(config.key);
    return key && KEY_FORMAT.test(key) ? key : null;
  } catch (err) {
    console.error('[indexnow] could not decrypt a stored key:', err.message);
    return null;
  }
}

function hashUrl(url) {
  return crypto.createHash('sha256').update(url).digest('hex').slice(0, 32);
}

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function secondsToNextUtcDay(ms) {
  const d = new Date(ms);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - ms) / 1000));
}

function shortForDisplay(raw) {
  if (typeof raw !== 'string') return '';
  return raw.length > 300 ? `${raw.slice(0, 299)}…` : raw;
}

/**
 * One URL checked against the key's host. Returns { ok: true, url } (the
 * normalised href, fragment dropped), { skip: true } for an empty line, or
 * { ok: false, reason }.
 */
function checkOneUrl(raw, host, { twinNote = 'The key is for that host.' } = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: 'Not a web address.' };
  const s = raw.trim();
  if (!s) return { skip: true };
  if (s.length > MAX_URL_CHARS) return { ok: false, reason: 'The address is too long.' };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, reason: 'Not a full web address. Start it with https://.' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'Use an http or https address.' };
  if (u.username || u.password) return { ok: false, reason: 'Remove the user name and password from the address.' };
  if (u.port) return { ok: false, reason: 'Use the address without a port number.' };
  // F7: 'www.example.com.' would be sent as is and IndexNow could refuse the
  // whole batch, so ask for the plain name.
  if (u.hostname.endsWith('.')) return { ok: false, reason: 'Remove the dot after the domain name.' };
  const h = normHost(u.hostname);
  if (h !== host) {
    if (h === wwwTwin(host)) return { ok: false, reason: `Use the address on ${host}. ${twinNote}` };
    return { ok: false, reason: `This address is not on ${host}.` };
  }
  u.hash = '';
  if (u.href.length > MAX_URL_CHARS) return { ok: false, reason: 'The address is too long.' };
  return { ok: true, url: u.href };
}

/** Checks a list: accepted (de-duplicated, in order) and rejected [{ url, reason }]. */
function checkUrls(list, host, opts) {
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const r = checkOneUrl(raw, host, opts);
    if (r.skip) continue;
    if (!r.ok) {
      rejected.push({ url: shortForDisplay(raw), reason: r.reason });
      continue;
    }
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    accepted.push(r.url);
  }
  return { accepted, rejected };
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ─── Key file fetch (SSRF-safe) ─────────────────────────────────────────────

class KeyFetchError extends Error {
  constructor(kind, message, extra) {
    super(message);
    this.kind = kind; // BLOCKED | DNS | NETWORK | TIMEOUT | REDIRECTS | OFF_HOST
    Object.assign(this, extra || {});
  }
}

function isLoopbackHost(hostname) {
  const h = normHost(hostname).replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  if (net.isIP(h) === 4) return h.startsWith('127.');
  if (net.isIP(h) === 6) return h === '::1';
  return false;
}

/** One GET to checked addresses only. Resolves with the response once its headers are in. */
function requestOnce(target, { signal }) {
  const isHttps = target.url.protocol === 'https:';
  const request = deps.httpRequest || (isHttps ? https.request : http.request);
  const hostname = target.connectHost;
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = request({
        protocol: target.url.protocol,
        hostname,
        port: target.url.port ? Number(target.url.port) : undefined,
        path: `${target.url.pathname}${target.url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': botUa(),
          Accept: 'text/plain, */*;q=0.5',
          'Cache-Control': 'no-cache',
          ...(target.hostHeader ? { Host: target.hostHeader } : {}),
        },
        ...(target.lookup ? { lookup: target.lookup } : {}),
        agent: false,
        timeout: KEY_FILE_SOCKET_IDLE_MS,
        signal,
        ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
      }, resolve);
    } catch (err) {
      reject(err);
      return;
    }
    req.on('timeout', () => req.destroy(new Error('socket timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** Where one hop really goes: test host map, loopback seam, or the SSRF guard. */
async function resolveHop(urlStr) {
  const original = new URL(urlStr);
  const map = testHostMap();
  const mapped = map && map[normHost(original.hostname)];
  const url = mapped ? new URL(`http://${mapped}${original.pathname}${original.search}`) : original;
  const hostHeader = mapped ? original.host : null;
  const bare = url.hostname.replace(/^\[|\]$/g, '');

  if (loopbackAllowed() && isLoopbackHost(bare)) {
    // Test seam only: connect to the loopback literal, no DNS.
    const connectHost = bare === 'localhost' ? '127.0.0.1' : bare;
    return { url, connectHost, hostHeader, lookup: null };
  }
  let checked;
  try {
    checked = await resolveAllowedAddresses(url.href, { resolver: deps.resolver });
  } catch (err) {
    if (err && err.code === 'SSRF_DNS') throw new KeyFetchError('DNS', err.message);
    throw new KeyFetchError('BLOCKED', err && err.message);
  }
  return { url, connectHost: checked.host, hostHeader, lookup: pinnedLookup(checked.addresses) };
}

/** Read at most `max` bytes; { text, truncated }. */
async function readCapped(res, max) {
  const chunks = [];
  let total = 0;
  let truncated = false;
  for await (const c of res) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    if (total + buf.length > max) {
      chunks.push(buf.subarray(0, max - total));
      total = max;
      truncated = true;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  if (truncated) { try { res.destroy(); } catch { /* ignore */ } }
  return { text: Buffer.concat(chunks, total).toString('utf8'), truncated };
}

/**
 * GET the key file. Redirects are followed by hand (at most 3) and only on
 * the same host; every hop goes through the guard. Returns
 * { status, text, truncated, finalUrl } or throws a KeyFetchError.
 */
async function fetchKeyFile(keyFileUrl) {
  const start = new URL(keyFileUrl);
  const startHost = normHost(start.hostname);
  const signal = AbortSignal.timeout(KEY_FILE_TIMEOUT_MS);
  let current = keyFileUrl;
  for (let hop = 0; ; hop += 1) {
    const target = await resolveHop(current);
    let res;
    try {
      res = await requestOnce(target, { signal });
    } catch (err) {
      if (signal.aborted || /timeout/i.test(String(err && err.message))) throw new KeyFetchError('TIMEOUT', 'timed out');
      throw new KeyFetchError('NETWORK', err && err.message);
    }
    const status = res.statusCode || 0;
    const location = status >= 300 && status < 400 ? res.headers.location : null;
    if (!location) {
      try {
        const body = await readCapped(res, KEY_FILE_MAX_BYTES);
        return { status, ...body, finalUrl: current };
      } catch (err) {
        if (signal.aborted) throw new KeyFetchError('TIMEOUT', 'timed out');
        throw new KeyFetchError('NETWORK', err && err.message);
      }
    }
    res.resume();
    if (hop >= KEY_FILE_MAX_REDIRECTS) throw new KeyFetchError('REDIRECTS', 'too many redirects');
    let next;
    try {
      next = new URL(String(location), current);
    } catch {
      throw new KeyFetchError('NETWORK', 'bad redirect');
    }
    if (next.protocol !== 'https:' && next.protocol !== 'http:') throw new KeyFetchError('BLOCKED', 'redirect scheme');
    const nextHost = normHost(next.hostname);
    if (nextHost !== startHost) throw new KeyFetchError('OFF_HOST', 'redirect to another host', { toHost: nextHost });
    // F10: same host only on the same port, and https never drops to http.
    if (next.port !== start.port) throw new KeyFetchError('OFF_PORT', 'redirect to another port');
    if (start.protocol === 'https:' && next.protocol !== 'https:') throw new KeyFetchError('DOWNGRADE', 'redirect from https to http');
    current = next.href;
  }
}

/** The text of a key file as compared: no BOM, no surrounding whitespace. */
function keyFileText(text) {
  return String(text || '').replace(/^﻿/, '').trim();
}

/**
 * Check the key file of a config. Never throws. Returns
 * { ok: true } or { ok: false, code, error, suggestedHost? }.
 */
async function checkKeyFile({ host, key, keyLocation }) {
  try {
    const r = await fetchKeyFile(keyLocation);
    if (r.status >= 200 && r.status < 300) {
      if (!r.truncated && keyFileText(r.text) === key) return { ok: true };
      return {
        ok: false,
        code: 'INDEXNOW_KEY_MISMATCH',
        error: 'We found the key file, but its text is not the key. The file must contain only the key.',
      };
    }
    if (r.status === 404 || r.status === 410) {
      return {
        ok: false,
        code: 'INDEXNOW_KEY_FILE_NOT_FOUND',
        // F6 / SEC-1: never the key file URL (it contains the key).
        error: `We could not find the key file on ${host}. Upload it to the top folder of the site, then check again.`,
      };
    }
    if (r.status === 401 || r.status === 403) {
      return {
        ok: false,
        code: 'INDEXNOW_FETCH_FAILED',
        error: `The site refused to show the key file (error ${r.status}). Make the file public, then check again.`,
      };
    }
    return {
      ok: false,
      code: 'INDEXNOW_FETCH_FAILED',
      error: `The site answered with error ${r.status} for the key file. Try again in a few minutes.`,
    };
  } catch (err) {
    const kind = err && err.kind;
    if (kind === 'OFF_HOST') {
      const out = {
        ok: false,
        code: 'INDEXNOW_FETCH_FAILED',
        error: `The key file address redirects to ${err.toHost}. The file must be on ${host} with no redirect.`,
      };
      if (err.toHost === wwwTwin(host)) out.suggestedHost = err.toHost;
      return out;
    }
    if (kind === 'BLOCKED') {
      return { ok: false, code: 'INDEXNOW_FETCH_FAILED', error: 'We can only check sites on the public internet.' };
    }
    if (kind === 'DNS') {
      return { ok: false, code: 'INDEXNOW_FETCH_FAILED', error: `We could not find ${host}. Check the site address.` };
    }
    if (kind === 'REDIRECTS') {
      return { ok: false, code: 'INDEXNOW_FETCH_FAILED', error: 'The key file address redirects too many times.' };
    }
    if (kind === 'OFF_PORT' || kind === 'DOWNGRADE') {
      return {
        ok: false,
        code: 'INDEXNOW_FETCH_FAILED',
        error: `The key file address redirects to another address. The file must be at https://${host}/ with no redirect.`,
      };
    }
    if (kind !== 'TIMEOUT' && kind !== 'NETWORK') console.error('[indexnow] key file check failed:', err && err.message);
    return { ok: false, code: 'INDEXNOW_FETCH_FAILED', error: `We could not reach ${host}. Try again in a few minutes.` };
  }
}

// ─── Config ─────────────────────────────────────────────────────────────────

/**
 * The config of a site, or null. The key belongs to the site: when its
 * workspace moved to another org, the row follows (organizationId healed).
 */
async function getConfig(site) {
  const config = await IndexNowConfig.findOne({ siteId: site._id }).lean();
  if (!config) return null;
  if (String(config.workspaceId) !== String(site.workspaceId)) return null;
  if (String(config.organizationId) !== String(site.organizationId)) {
    await IndexNowConfig.updateOne({ _id: config._id }, { $set: { organizationId: site.organizationId } });
    config.organizationId = site.organizationId;
  }
  return config;
}

/**
 * Create the site's key if missing (idempotent). `requestedHost` may pick the
 * www / non-www twin of the site host. A config whose key cannot be read is
 * replaced. Returns { config, created }.
 */
async function setupSite(site, { requestedHost = null, userId = null } = {}) {
  const base = siteHost(site);
  if (!base) throw new IndexNowError('INDEXNOW_BAD_HOST', 'This site has no usable web address.');
  let host = base;
  if (requestedHost != null) {
    if (typeof requestedHost !== 'string' || requestedHost.length > 253) {
      throw new IndexNowError('INDEXNOW_BAD_HOST', `Use ${base} or ${wwwTwin(base)}.`);
    }
    const want = normHost(requestedHost);
    if (want !== base && want !== wwwTwin(base)) {
      throw new IndexNowError('INDEXNOW_BAD_HOST', `Use ${base} or ${wwwTwin(base)}.`);
    }
    host = want;
  }

  const existing = await getConfig(site) || await IndexNowConfig.findOne({ siteId: site._id }).lean();
  if (existing) {
    const sameWorkspace = String(existing.workspaceId) === String(site.workspaceId);
    const key = sameWorkspace ? readKey(existing) : null;
    if (key) {
      const wantHost = requestedHost != null ? host : existing.host;
      if (wantHost === existing.host) return { config: existing, created: false };
      // A new host: same key, new location, checked again, automatic triggers off.
      const updated = await IndexNowConfig.findOneAndUpdate(
        { _id: existing._id },
        {
          $set: {
            host: wantHost,
            keyLocation: keyLocationFor(wantHost, key),
            verifiedAt: null,
            lastCheckAt: null,
            lastCheckOk: null,
            lastCheckCode: null,
            lastCheckError: null,
            'autoSubmit.published': false,
            'autoSubmit.sitemap': false,
          },
        },
        { new: true }
      ).lean();
      return { config: updated, created: false };
    }
    // Unreadable key (encryption key changed) or a row of another workspace: start over.
    await IndexNowConfig.deleteOne({ _id: existing._id });
  }

  const key = newKey();
  // F11: removing IndexNow and setting it up again must not reset the
  // per-site daily cap. The log outlives the config, so start from today's
  // accepted URLs of this site.
  const daily = await acceptedTodayFromLog(site._id);
  try {
    const doc = await IndexNowConfig.create({
      siteId: site._id,
      organizationId: site.organizationId,
      workspaceId: site.workspaceId,
      host,
      key: encrypt(key),
      keyLocation: keyLocationFor(host, key),
      daily,
      createdBy: userId && mongoose.Types.ObjectId.isValid(String(userId)) ? userId : null,
    });
    return { config: doc.toObject(), created: true };
  } catch (err) {
    if (err && err.code === 11000) {
      // A parallel set-up won: answer with its row.
      const winner = await IndexNowConfig.findOne({ siteId: site._id }).lean();
      if (winner) return { config: winner, created: false };
    }
    throw err;
  }
}

/**
 * Check the key file now and store the result. Throttled to one check per
 * 5 s per site. Returns { ok, code?, error?, verifiedAt?, suggestedHost? }.
 */
async function verifySite(site) {
  const config = await getConfig(site);
  if (!config) throw new IndexNowError('INDEXNOW_NOT_SET_UP');
  const key = readKey(config);
  if (!key) throw new IndexNowError('INDEXNOW_NOT_SET_UP', 'The key for this site cannot be read. Set up IndexNow again.');

  const now = new Date(nowMs());
  const claimed = await IndexNowConfig.findOneAndUpdate(
    {
      _id: config._id,
      $or: [{ lastCheckAt: null }, { lastCheckAt: { $lte: new Date(now.getTime() - VERIFY_MIN_INTERVAL_MS) } }],
    },
    { $set: { lastCheckAt: now } },
    { new: true }
  ).select('_id').lean();
  if (!claimed) {
    const last = config.lastCheckAt ? new Date(config.lastCheckAt).getTime() : now.getTime();
    const retryAfter = Math.max(1, Math.ceil((last + VERIFY_MIN_INTERVAL_MS - now.getTime()) / 1000));
    throw new IndexNowError('INDEXNOW_VERIFY_TOO_SOON', 'A check is already running. Try again in a few seconds.', { retryAfter });
  }

  const result = await checkKeyFile({ host: config.host, key, keyLocation: config.keyLocation });
  const at = new Date(nowMs());
  // F4: only clear proof un-verifies (no file, other text). A timeout, a
  // network or DNS error, a 5xx or a refused fetch keeps a verified site
  // verified (automatic sending goes on); lastCheck* records the failure.
  const definitive = !result.ok && DEFINITIVE_CHECK_CODES.has(result.code);
  const set = result.ok
    ? { verifiedAt: at, lastCheckAt: at, lastCheckOk: true, lastCheckCode: null, lastCheckError: null }
    : { lastCheckAt: at, lastCheckOk: false, lastCheckCode: result.code, lastCheckError: result.error };
  if (definitive) set.verifiedAt = null;
  // Only the key that was checked: a re-set-up meanwhile keeps its own state.
  await IndexNowConfig.updateOne({ _id: config._id, key: config.key, keyLocation: config.keyLocation }, { $set: set });
  if (result.ok) return { ok: true, verifiedAt: at };
  if (!definitive && config.verifiedAt) return { ...result, verifiedAt: config.verifiedAt, stillVerified: true };
  return result;
}

/** Key-file results that prove the key is not on the site (F4). */
const DEFINITIVE_CHECK_CODES = new Set(['INDEXNOW_KEY_FILE_NOT_FOUND', 'INDEXNOW_KEY_MISMATCH']);

/** Change the automatic triggers. Turning one ON needs a verified key. */
async function updateAutoSubmit(site, autoSubmit) {
  const config = await getConfig(site);
  if (!config) throw new IndexNowError('INDEXNOW_NOT_SET_UP');
  const set = {};
  for (const k of ['published', 'sitemap']) {
    if (autoSubmit[k] === undefined) continue;
    if (autoSubmit[k] === true && !config.verifiedAt) {
      throw new IndexNowError('INDEXNOW_NOT_VERIFIED', 'Check the key file first. Automatic sending needs a verified key.');
    }
    set[`autoSubmit.${k}`] = autoSubmit[k];
  }
  if (!Object.keys(set).length) return config;
  const filter = { _id: config._id };
  // Turning ON is atomic with "still verified".
  if (Object.values(set).some((v) => v === true)) filter.verifiedAt = { $ne: null };
  const updated = await IndexNowConfig.findOneAndUpdate(filter, { $set: set }, { new: true }).lean();
  if (!updated) throw new IndexNowError('INDEXNOW_NOT_VERIFIED', 'Check the key file first. Automatic sending needs a verified key.');
  return updated;
}

/**
 * Remove the site's key and settings. The submission log stays until it
 * expires; a later set-up reads today's accepted URLs from it (F11).
 */
async function removeSite(site) {
  const r = await IndexNowConfig.deleteMany({ siteId: site._id });
  return { removed: r.deletedCount > 0 };
}

// ─── Daily cap ──────────────────────────────────────────────────────────────

function usedToday(config, ms = nowMs()) {
  const d = config && config.daily;
  return d && d.day === utcDay(ms) ? Math.max(0, d.count || 0) : 0;
}

/** Reserve up to n URLs of today's cap, atomically. Returns { granted, day }. */
async function reserveDaily(configId, n) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const ms = nowMs();
    const day = utcDay(ms);
    const doc = await IndexNowConfig.findById(configId).select('daily').lean();
    if (!doc) return { granted: 0, day };
    const sameDay = doc.daily && doc.daily.day === day;
    const used = sameDay ? Math.max(0, doc.daily.count || 0) : 0;
    const take = Math.min(n, DAILY_URL_LIMIT - used);
    if (take <= 0) return { granted: 0, day };
    const res = sameDay
      ? await IndexNowConfig.updateOne({ _id: configId, 'daily.day': day, 'daily.count': doc.daily.count }, { $inc: { 'daily.count': take } })
      : await IndexNowConfig.updateOne(
        { _id: configId, 'daily.day': doc.daily ? doc.daily.day : null },
        { $set: { 'daily.day': day, 'daily.count': take } }
      );
    if (res.matchedCount) return { granted: take, day };
  }
  return { granted: 0, day: utcDay(nowMs()) };
}

/** { day, count } of URLs IndexNow accepted today for a site, from the log (F11). */
async function acceptedTodayFromLog(siteId) {
  const ms = nowMs();
  const day = utcDay(ms);
  try {
    const since = new Date(`${day}T00:00:00.000Z`);
    const rows = await IndexNowSubmission.aggregate([
      { $match: { siteId: new mongoose.Types.ObjectId(String(siteId)), channel: 'indexnow', status: { $in: ['ok', 'accepted'] }, createdAt: { $gte: since } } },
      { $group: { _id: null, n: { $sum: '$urlCount' } } },
    ]);
    const n = rows.length ? Math.max(0, Math.min(DAILY_URL_LIMIT, rows[0].n || 0)) : 0;
    return { day, count: n };
  } catch (err) {
    console.error('[indexnow] could not read today\'s submissions:', err.message);
    return { day, count: 0 };
  }
}

async function releaseDaily(configId, day, n) {
  if (!n) return;
  try {
    await IndexNowConfig.updateOne({ _id: configId, 'daily.day': day, 'daily.count': { $gte: n } }, { $inc: { 'daily.count': -n } });
  } catch (err) {
    console.error('[indexnow] could not release the daily reservation:', err.message);
  }
}

// ─── Repeat guard ───────────────────────────────────────────────────────────

/**
 * URLs of `urls` sent (ok / accepted) within windowMs for this site (or any
 * of these sites, F2). `channel` limits the rows to one channel (F5).
 */
async function recentlySent(siteId, urls, windowMs, { channel = null } = {}) {
  const sent = new Set();
  if (!urls.length) return sent;
  const ids = Array.isArray(siteId) ? siteId : [siteId];
  const byHash = new Map(urls.map((u) => [hashUrl(u), u]));
  const since = new Date(nowMs() - windowMs);
  for (const part of chunk([...byHash.keys()], 1000)) {
    const rows = await IndexNowSubmission.find({
      siteId: ids.length === 1 ? ids[0] : { $in: ids },
      createdAt: { $gte: since },
      status: { $in: ['ok', 'accepted'] },
      ...(channel ? { channel } : {}),
      urlHashes: { $in: part },
    }).select('+urlHashes').lean();
    const wanted = new Set(part);
    for (const row of rows) {
      for (const h of row.urlHashes || []) if (wanted.has(h)) sent.add(byHash.get(h));
    }
  }
  return sent;
}

// ─── Sending ────────────────────────────────────────────────────────────────

/** Retry-After as milliseconds: delta-seconds or an HTTP date (F9). 0 when absent or bad. */
function retryAfterMs(res) {
  const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  if (raw == null || String(raw).trim() === '') return 0;
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) {
    const secs = Number(text);
    return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
  }
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - nowMs()) : 0;
}

const UPSTREAM_REASONS = {
  400: 'IndexNow said the request was not valid.',
  403: 'IndexNow could not confirm the key. Check that the key file is still on the site, then check it again.',
  422: 'IndexNow said some addresses are not on this host, or the key is not valid.',
  429: 'IndexNow asked us to slow down. We will wait at least 10 minutes.',
};

/**
 * The 429 reason with the real resume time (a Retry-After can set a pause
 * longer than the 10-minute floor), e.g. "...We send again in 3 hours, at
 * 14:05 UTC."
 */
function rateLimitMessage(pauseMs) {
  const minutes = Math.max(1, Math.ceil(pauseMs / 60000));
  let wait;
  if (minutes < 120) wait = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  else {
    const hours = Math.round(minutes / 60);
    wait = `${hours} hours`;
  }
  const at = new Date(nowMs() + pauseMs).toISOString().slice(11, 16);
  return `IndexNow asked us to slow down. We send again in ${wait}, at ${at} UTC.`;
}

/** POST one batch. Never throws: { httpStatus, status, error, pauseMs }. */
async function postBatch({ host, key, keyLocation, urlList }) {
  let res;
  try {
    res = await deps.fetchImpl(endpointUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': botUa() },
      body: JSON.stringify({ host, key, keyLocation, urlList }),
      redirect: 'manual',
      signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    });
  } catch (err) {
    console.error('[indexnow] submission request failed:', err && err.message);
    return { httpStatus: null, status: 'failed', error: 'Could not reach IndexNow. Try again later.', pauseMs: 0 };
  }
  try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* ignore */ }
  const code = res.status || 0;
  if (code === 200) return { httpStatus: 200, status: 'ok', error: null, pauseMs: 0 };
  if (code === 202) return { httpStatus: 202, status: 'accepted', error: null, pauseMs: 0 };
  if (code === 429) {
    const pauseMs = Math.max(RATE_LIMIT_PAUSE_MS, Math.min(MAX_PAUSE_MS, retryAfterMs(res)));
    return { httpStatus: 429, status: 'failed', error: rateLimitMessage(pauseMs), pauseMs };
  }
  const error = UPSTREAM_REASONS[code] || `IndexNow answered with error ${code}. Try again later.`;
  return { httpStatus: code, status: 'failed', error, pauseMs: 0 };
}

async function logSubmission(site, { trigger, channel, urls, result, userId, contentId, sitemapId }) {
  try {
    const doc = await IndexNowSubmission.create({
      siteId: site._id,
      organizationId: site.organizationId,
      workspaceId: site.workspaceId,
      trigger,
      channel,
      urls: urls.slice(0, IndexNowSubmission.MAX_SAMPLE_URLS),
      urlCount: urls.length,
      urlHashes: urls.map(hashUrl),
      httpStatus: result.httpStatus,
      status: result.status,
      error: result.error ? String(result.error).slice(0, 500) : null,
      contentId: contentId && mongoose.Types.ObjectId.isValid(String(contentId)) ? contentId : null,
      sitemapId: sitemapId && mongoose.Types.ObjectId.isValid(String(sitemapId)) ? sitemapId : null,
      createdBy: userId && mongoose.Types.ObjectId.isValid(String(userId)) ? userId : null,
      createdAt: new Date(nowMs()),
    });
    return doc.toObject();
  } catch (err) {
    console.error('[indexnow] could not log a submission:', err.message);
    return null;
  }
}

/**
 * Send checked URLs through IndexNow: daily cap, chunks of 10,000, log rows,
 * 429 pause, 403 un-verify. Returns { submissions, sent, overLimit, results }.
 */
async function sendIndexNow(site, config, urls, { trigger, userId = null, contentId = null, sitemapId = null }) {
  const key = readKey(config);
  if (!key) throw new IndexNowError('INDEXNOW_NOT_SET_UP', 'The key for this site cannot be read. Set up IndexNow again.');
  const { granted, day } = await reserveDaily(config._id, urls.length);
  const toSend = urls.slice(0, granted);
  const overLimit = urls.slice(granted);
  const submissions = [];
  const results = [];
  const sentUrls = [];
  let sent = 0;
  const parts = chunk(toSend, MAX_URLS_PER_REQUEST);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const result = await postBatch({ host: config.host, key, keyLocation: config.keyLocation, urlList: part });
    // F1: not accepted (network error, 400, 403, 422, 429, 5xx): give the
    // reservation back, so the daily meter counts accepted URLs only.
    if (result.status === 'failed') await releaseDaily(config._id, day, part.length);
    const row = await logSubmission(site, { trigger, channel: 'indexnow', urls: part, result, userId, contentId, sitemapId });
    if (row) submissions.push(row);
    results.push(result);
    if (result.status !== 'failed') { sent += part.length; sentUrls.push(...part); }
    if (result.pauseMs) {
      await IndexNowConfig.updateOne({ _id: config._id }, { $set: { pausedUntil: new Date(nowMs() + result.pauseMs) } }).catch(() => {});
    }
    if (result.httpStatus === 403) {
      // IndexNow says the key is not on the site: stop automatic sending until checked again.
      await IndexNowConfig.updateOne(
        { _id: config._id, key: config.key },
        { $set: { verifiedAt: null, lastCheckAt: new Date(nowMs()), lastCheckOk: false, lastCheckCode: 'INDEXNOW_KEY_REJECTED', lastCheckError: UPSTREAM_REASONS[403] } }
      ).catch(() => {});
    }
    if (result.status === 'failed') {
      // Do not send the next chunks into the same failure; they were not sent.
      const left = parts.slice(i + 1).reduce((n, p) => n + p.length, 0);
      if (left > 0) await releaseDaily(config._id, day, left);
      break;
    }
  }
  return { submissions, sent, sentUrls, overLimit, results };
}

function isPaused(config, ms = nowMs()) {
  return !!(config && config.pausedUntil && new Date(config.pausedUntil).getTime() > ms);
}

// ─── Bing fallback ──────────────────────────────────────────────────────────

function bingService() {
  if (deps.bingService) return deps.bingService;
  try {
    return require('./bingService');
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') console.error('[indexnow] loading bingService failed:', err.message);
    return null;
  }
}

function bingFn(svc, ...names) {
  for (const n of names) if (svc && typeof svc[n] === 'function') return svc[n].bind(svc);
  return null;
}

/** The site's Bing link (same org), or null. Never throws. */
async function bingLinkOf(site) {
  try {
    const BingSiteLink = mongoose.models.BingSiteLink || require('../models/BingSiteLink');
    const link = await BingSiteLink.findOne({ siteId: site._id, organizationId: site.organizationId }).lean();
    return link && link.bingSiteUrl ? link : null;
  } catch {
    return null;
  }
}

/**
 * The org's Bing connection state, read with bingService's own auth rules so
 * an API key and a Microsoft sign-in (OAuth) both count:
 * 'connected' | 'reconnect' (BING_INVALID_KEY / BING_REVOKED) | 'none'.
 * Never throws.
 */
async function bingConnectionState(orgId) {
  try {
    const svc = bingService();
    const BingConnection = mongoose.models.BingConnection || require('../models/BingConnection');
    const conn = await BingConnection.findOne({ organizationId: orgId })
      .select('authType apiKey refreshToken needsReconnect needsReconnectReason')
      .lean();
    const authTypeOf = bingFn(svc, 'authTypeOf') || ((c) => (c && c.authType === 'oauth' ? 'oauth' : 'apikey'));
    const isConnected = bingFn(svc, 'isConnected')
      || ((c) => !!c && (authTypeOf(c) === 'oauth' ? !!c.refreshToken : !!c.apiKey));
    if (!isConnected(conn)) return { state: 'none', code: 'BING_NOT_CONNECTED' };
    if (conn.needsReconnect) {
      return { state: 'reconnect', code: authTypeOf(conn) === 'oauth' ? 'BING_REVOKED' : 'BING_INVALID_KEY' };
    }
    return { state: 'connected', code: null };
  } catch {
    return { state: 'none', code: 'BING_NOT_CONNECTED' };
  }
}

/** True when the org has a usable Bing connection (API key or OAuth). Never throws. */
async function bingConnected(orgId) {
  return (await bingConnectionState(orgId)).state === 'connected';
}

/** Normalise bingService's quota answer to { dailyQuota, monthlyQuota }. */
function readQuota(q) {
  if (!q || typeof q !== 'object') return null;
  const src = q.d && typeof q.d === 'object' ? q.d : q;
  const daily = Number(src.dailyQuota ?? src.DailyQuota);
  const monthly = Number(src.monthlyQuota ?? src.MonthlyQuota);
  if (!Number.isFinite(daily)) return null;
  return { dailyQuota: Math.max(0, daily), monthlyQuota: Number.isFinite(monthly) ? Math.max(0, monthly) : null };
}

/** { available, dailyQuota|null } for the status card. Never throws. */
async function bingFallbackInfo(site, { withQuota = false } = {}) {
  const svc = bingService();
  const submit = bingFn(svc, 'submitUrlBatch', 'submitUrls');
  if (!submit) return { available: false, dailyQuota: null };
  const [link, conn] = await Promise.all([bingLinkOf(site), bingConnectionState(site.organizationId)]);
  if (!link) return { available: false, dailyQuota: null };
  // A refused key or Microsoft sign-in: say which, so the card can offer Reconnect.
  if (conn.state === 'reconnect') return { available: false, dailyQuota: null, reconnect: conn.code };
  if (conn.state !== 'connected') return { available: false, dailyQuota: null };
  let dailyQuota = null;
  const quotaFn = bingFn(svc, 'getUrlSubmissionQuota', 'getQuota');
  if (withQuota && quotaFn) {
    try {
      const q = readQuota(await quotaFn(site.organizationId, link.bingSiteUrl));
      dailyQuota = q ? q.dailyQuota : null;
    } catch {
      dailyQuota = null;
    }
  }
  return { available: true, dailyQuota };
}

function bingError(err) {
  const code = err && typeof err.code === 'string' && ERROR_STATUS[err.code] && err.code.startsWith('BING_') ? err.code : 'BING_UPSTREAM';
  return new IndexNowError(code, (err && err.code === code && err.message) || MESSAGES[code], err && err.retryAfter ? { retryAfter: err.retryAfter } : null);
}

/**
 * Manual submit through Bing's URL Submission API. URLs are checked against
 * the Bing site's host; at most the remaining daily quota is sent, in calls of
 * 500. Returns { submissions, sent, overQuota, rejected }.
 */
async function sendBing(site, rawUrls, { userId = null }) {
  const svc = bingService();
  const submit = bingFn(svc, 'submitUrlBatch', 'submitUrls');
  if (!submit) throw new IndexNowError('BING_NOT_CONNECTED', 'Bing URL submission is not available.');
  const link = await bingLinkOf(site);
  if (!link) throw new IndexNowError('BING_NOT_LINKED');
  // API key or OAuth, by bingService's own rules; a refused credential is
  // BING_INVALID_KEY (key) or BING_REVOKED (Microsoft sign-in): both say Reconnect.
  const conn = await bingConnectionState(site.organizationId);
  if (conn.state !== 'connected') throw new IndexNowError(conn.code || 'BING_NOT_CONNECTED');

  let bingHost;
  try { bingHost = normHost(new URL(link.bingSiteUrl).hostname); } catch { bingHost = siteHost(site); }
  const checked = checkUrls(rawUrls, bingHost, { twinNote: 'That is the site in Bing.' });
  const { rejected } = checked;
  // Same 5-minute repeat rule as IndexNow (Bing quota is small), and F5:
  // never a URL IndexNow took in the last 24 h (IndexNow already told Bing).
  const viaIndexNow = await recentlySent(site._id, checked.accepted, AUTO_REPEAT_WINDOW_MS, { channel: 'indexnow' });
  const recent = await recentlySent(site._id, checked.accepted, MANUAL_REPEAT_WINDOW_MS, { channel: 'bing' });
  for (const u of checked.accepted) {
    if (viaIndexNow.has(u)) rejected.push({ url: u, reason: CROSS_CHANNEL_REASON.indexnow });
    else if (recent.has(u)) rejected.push({ url: u, reason: REPEAT_REASON });
  }
  const accepted = checked.accepted.filter((u) => !recent.has(u) && !viaIndexNow.has(u));
  if (!accepted.length) return { submissions: [], sent: 0, overQuota: [], rejected, accepted };

  // Same atomic claim as automatic triggers: two submits at once never both send a URL.
  const claimScope = { workspaceId: site.workspaceId, host: bingHost, siteId: site._id };
  const { claimed, token } = await claimUrls(claimScope, accepted, { takeOverAfterMs: MANUAL_REPEAT_WINDOW_MS });
  const claimedSet = new Set(claimed);
  for (const u of accepted) if (!claimedSet.has(u)) rejected.push({ url: u, reason: JUST_SENT_REASON });
  if (!claimed.length) return { submissions: [], sent: 0, overQuota: [], rejected, accepted };
  try {
    const out = await sendBingClaimed(site, svc, submit, link, claimed, { userId });
    const sentSet = new Set(out.sentUrls);
    const unsent = claimed.filter((u) => !sentSet.has(u));
    if (unsent.length) await releaseClaims(claimScope, token, unsent);
    return { submissions: out.submissions, sent: out.sent, overQuota: out.overQuota, rejected, accepted };
  } catch (err) {
    await releaseClaims(claimScope, token, claimed);
    throw err;
  }
}

/** Send claimed URLs to Bing within the remaining quota. Returns { submissions, sent, sentUrls, overQuota }. */
async function sendBingClaimed(site, svc, submit, link, accepted, { userId }) {
  let quota = null;
  const quotaFn = bingFn(svc, 'getUrlSubmissionQuota', 'getQuota');
  if (quotaFn) {
    try {
      // Fresh: the remaining quota decides how many URLs go out.
      quota = readQuota(await quotaFn(site.organizationId, link.bingSiteUrl, { fresh: true }));
    } catch (err) {
      throw bingError(err);
    }
  }
  const allowed = quota ? Math.min(accepted.length, quota.dailyQuota) : accepted.length;
  if (allowed <= 0) throw new IndexNowError('BING_QUOTA', 'The Bing URL quota for this site is used up for today. Try again tomorrow.');
  const toSend = accepted.slice(0, allowed);
  const overQuota = accepted.slice(allowed);

  const submissions = [];
  const sentUrls = [];
  let sent = 0;
  let failure = null;
  for (const part of chunk(toSend, BING_BATCH_SIZE)) {
    let result;
    try {
      await submit(site.organizationId, link.bingSiteUrl, part);
      result = { httpStatus: 200, status: 'ok', error: null };
      sent += part.length;
      sentUrls.push(...part);
    } catch (err) {
      failure = bingError(err);
      result = { httpStatus: null, status: 'failed', error: failure.message };
    }
    const row = await logSubmission(site, { trigger: 'manual', channel: 'bing', urls: part, result, userId });
    if (row) submissions.push(row);
    if (failure) break;
  }
  if (failure && !sent) throw Object.assign(failure, { submissions });
  return { submissions, sent, sentUrls, overQuota };
}

// ─── Manual submit ──────────────────────────────────────────────────────────

/**
 * POST /indexnow/submit. channel: 'auto' (IndexNow when verified, else Bing
 * when linked), 'indexnow' or 'bing'. Returns the 202 body
 * { submission, submissions, accepted, rejected, rejectedCount, channel }.
 */
async function submitManual(site, rawUrls, { channel = 'auto', userId = null } = {}) {
  if (!Array.isArray(rawUrls)) throw new IndexNowError('INDEXNOW_BAD_URLS', 'Send a list of web addresses.');
  if (rawUrls.length > MAX_MANUAL_URLS) {
    throw new IndexNowError('INDEXNOW_BAD_URLS', 'Send at most 10,000 addresses at a time.');
  }
  if (!['auto', 'indexnow', 'bing'].includes(channel)) {
    throw new IndexNowError('INVALID_INPUT', "channel must be 'auto', 'indexnow' or 'bing'.");
  }

  const config = await getConfig(site);
  const verified = !!(config && config.verifiedAt && readKey(config));
  let use = channel;
  if (channel === 'auto') {
    if (verified) use = 'indexnow';
    else if ((await bingFallbackInfo(site)).available) use = 'bing';
    else throw new IndexNowError(config ? 'INDEXNOW_NOT_VERIFIED' : 'INDEXNOW_NOT_SET_UP');
  } else if (channel === 'bing' && verified) {
    // F5: Bing is a fallback only. IndexNow already shares URLs with Bing.
    throw new IndexNowError('INDEXNOW_BING_NOT_NEEDED');
  }

  if (use === 'bing') {
    const out = await sendBing(site, rawUrls, { userId });
    const rejected = [
      ...out.rejected,
      ...out.overQuota.map((url) => ({ url, reason: 'Over the Bing URL quota for today.' })),
    ];
    if (!out.accepted.length) {
      throw new IndexNowError('INDEXNOW_BAD_URLS', MESSAGES.INDEXNOW_BAD_URLS, listRejected(rejected));
    }
    return submitBody('bing', out.submissions, out.sent, rejected);
  }

  if (!config) throw new IndexNowError('INDEXNOW_NOT_SET_UP');
  if (!verified) throw new IndexNowError('INDEXNOW_NOT_VERIFIED');
  const { accepted, rejected } = checkUrls(rawUrls, config.host);
  if (!accepted.length) throw new IndexNowError('INDEXNOW_BAD_URLS', MESSAGES.INDEXNOW_BAD_URLS, listRejected(rejected));
  if (isPaused(config)) {
    const retryAfter = Math.max(1, Math.ceil((new Date(config.pausedUntil).getTime() - nowMs()) / 1000));
    // Same wording as the 429 log row: the real resume time.
    throw new IndexNowError('INDEXNOW_RATE_LIMITED', rateLimitMessage(retryAfter * 1000), { retryAfter });
  }

  // IndexNow FAQ: do not resend the same URL within minutes. F5: and never a
  // URL the Bing fallback took in the last 24 h (never both channels).
  const viaBing = await recentlySent(site._id, accepted, AUTO_REPEAT_WINDOW_MS, { channel: 'bing' });
  const recent = await recentlySent(site._id, accepted, MANUAL_REPEAT_WINDOW_MS, { channel: 'indexnow' });
  const fresh = accepted.filter((u) => !recent.has(u) && !viaBing.has(u));
  for (const u of accepted) {
    if (viaBing.has(u)) rejected.push({ url: u, reason: CROSS_CHANNEL_REASON.bing });
    else if (recent.has(u)) rejected.push({ url: u, reason: REPEAT_REASON });
  }
  if (!fresh.length) throw new IndexNowError('INDEXNOW_BAD_URLS', MESSAGES.INDEXNOW_BAD_URLS, listRejected(rejected));

  // Same atomic claim as automatic triggers (F8): a second submit at the same
  // moment reports those URLs as just sent instead of sending them twice.
  const { claimed, token } = await claimUrls(config, fresh, { takeOverAfterMs: MANUAL_REPEAT_WINDOW_MS });
  const claimedSet = new Set(claimed);
  for (const u of fresh) if (!claimedSet.has(u)) rejected.push({ url: u, reason: JUST_SENT_REASON });
  if (!claimed.length) return submitBody('indexnow', [], 0, rejected);

  let out;
  try {
    out = await sendIndexNow(site, config, claimed, { trigger: 'manual', userId });
  } catch (err) {
    await releaseClaims(config, token, claimed);
    throw err;
  }
  const sentSet = new Set(out.sentUrls);
  const unsent = claimed.filter((u) => !sentSet.has(u));
  if (unsent.length) await releaseClaims(config, token, unsent);
  if (!out.results.length) {
    throw new IndexNowError('INDEXNOW_DAILY_LIMIT', MESSAGES.INDEXNOW_DAILY_LIMIT, { retryAfter: secondsToNextUtcDay(nowMs()) });
  }
  for (const url of out.overLimit) rejected.push({ url, reason: 'Over the daily limit of 10,000 addresses.' });

  // V-E2E-1: a send after the pause also sends what was queued during it.
  if (out.sent > 0 && Array.isArray(config.pending) && config.pending.length) schedulePendingFlush(config._id, 0);
  const failed = out.results.find((r) => r.status === 'failed');
  if (failed && !out.sent) {
    const extra = { submission: submissionView(out.submissions[0] || null) };
    if (failed.httpStatus === 429) {
      throw new IndexNowError('INDEXNOW_RATE_LIMITED', failed.error, { ...extra, retryAfter: Math.ceil((failed.pauseMs || RATE_LIMIT_PAUSE_MS) / 1000) });
    }
    throw new IndexNowError('INDEXNOW_UPSTREAM', failed.error, extra);
  }
  return submitBody('indexnow', out.submissions, out.sent, rejected);
}

function listRejected(rejected) {
  return { rejected: rejected.slice(0, MAX_REJECTED_LISTED), rejectedCount: rejected.length };
}

function submitBody(channel, submissions, sent, rejected) {
  return {
    channel,
    submission: submissionView(submissions[0] || null),
    submissions: submissions.map(submissionView),
    accepted: sent,
    ...listRejected(rejected),
  };
}

// ─── Views ──────────────────────────────────────────────────────────────────

function submissionView(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    createdAt: row.createdAt,
    trigger: row.trigger,
    channel: row.channel,
    urlCount: row.urlCount,
    urls: (row.urls || []).slice(0, 20),
    status: row.status,
    httpStatus: row.httpStatus == null ? null : row.httpStatus,
    error: row.error || null,
  };
}

async function listSubmissions(site, { limit = 20 } = {}) {
  const rows = await IndexNowSubmission.find({ siteId: site._id })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();
  return rows.map(submissionView);
}

/** GET /indexnow body (SPEC). key and keyFileUrl only for sites:manage. */
async function statusView(site, { canManage = false } = {}) {
  const config = await getConfig(site);
  const ms = nowMs();
  const host = config ? config.host : siteHost(site);
  const verified = !!(config && config.verifiedAt);
  // SEC-3: GET status is sites:read. Only a sites:manage caller (who can use
  // the fallback) makes us spend the org's Bing credential on the quota
  // call; read-only callers get dailyQuota null.
  const bingFallback = await bingFallbackInfo(site, { withQuota: !verified && canManage });
  if (!config) {
    return {
      setUp: false,
      host,
      hostOptions: host ? [host, wwwTwin(host)] : [],
      key: null,
      keyFileUrl: null,
      verifiedAt: null,
      lastCheck: null,
      autoSubmit: { published: false, sitemap: false },
      autoSubmitActive: { published: false, sitemap: false },
      today: { submittedUrls: 0, limit: DAILY_URL_LIMIT },
      pausedUntil: null,
      queuedUrls: 0,
      bingFallback,
    };
  }
  const key = readKey(config);
  const base = siteHost(site);
  return {
    setUp: true,
    host: config.host,
    hostOptions: base ? [base, wwwTwin(base)] : [config.host],
    key: canManage ? key : null,
    // The file URL contains the key, so it follows the key's visibility.
    keyFileUrl: canManage && key ? config.keyLocation : null,
    verifiedAt: config.verifiedAt || null,
    lastCheck: config.lastCheckAt
      ? {
        at: config.lastCheckAt,
        ok: config.lastCheckOk === true,
        code: config.lastCheckCode || null,
        // F6 / SEC-1: sentences never carry the key now; rows stored before
        // that are cleaned for readers (and for everyone, it costs nothing).
        error: redactKey(config.lastCheckError, key, config.keyLocation),
        // F4: a failed check that was not proof (timeout, 5xx) keeps the key
        // verified; automatic sending goes on.
        stillVerified: config.lastCheckOk === false && verified,
      }
      : null,
    autoSubmit: {
      published: !!(config.autoSubmit && config.autoSubmit.published),
      sitemap: !!(config.autoSubmit && config.autoSubmit.sitemap),
    },
    // F4: what really runs. A switch that is on does nothing until the key
    // file is verified again.
    autoSubmitActive: {
      published: verified && !!(config.autoSubmit && config.autoSubmit.published),
      sitemap: verified && !!(config.autoSubmit && config.autoSubmit.sitemap),
    },
    // Accepted URLs only (F1): batches IndexNow refused give their share back.
    today: { submittedUrls: usedToday(config, ms), limit: DAILY_URL_LIMIT },
    pausedUntil: isPaused(config, ms) ? config.pausedUntil : null,
    // V-E2E-1: URLs of automatic triggers waiting for the pause to end.
    queuedUrls: Array.isArray(config.pending) ? config.pending.length : 0,
    bingFallback,
  };
}

/** An error sentence without the key or the key file URL (F6 / SEC-1). */
function redactKey(text, key, keyLocation) {
  if (!text) return null;
  let out = String(text);
  if (keyLocation) out = out.split(String(keyLocation)).join('the key file');
  if (key) out = out.split(String(key)).join('(key)');
  // Any other key-shaped file name (an older key, an unreadable one).
  return out.replace(/https?:\/\/[^\s]+\/[a-zA-Z0-9-]{8,128}\.txt/g, 'the key file');
}

// ─── Automatic triggers ─────────────────────────────────────────────────────

// A tab that echoes the article on every save calls onContentPublished again
// and again: once the opt-in is found, a short in-process memory skips the
// site / repeat-guard work for those repeats (the 24 h guard still decides).
const autoSeen = new Map();
function seenRecently(key) {
  const ms = nowMs();
  const at = autoSeen.get(key);
  if (at && ms - at < AUTO_SEEN_TTL_MS) return true;
  autoSeen.set(key, ms);
  if (autoSeen.size > AUTO_SEEN_MAX) {
    for (const [k, v] of autoSeen) {
      if (ms - v >= AUTO_SEEN_TTL_MS || autoSeen.size > AUTO_SEEN_MAX) autoSeen.delete(k);
      if (autoSeen.size <= AUTO_SEEN_MAX) break;
    }
  }
  return false;
}

/** The site of a config, when it is still there (same workspace) and unlocked. */
async function liveSiteOf(config) {
  const site = await Site.findOne({ _id: config.siteId, workspaceId: config.workspaceId })
    .select('_id url organizationId workspaceId locked')
    .lean();
  if (!site || site.locked) return null;
  return site;
}

// ─── Claims (F8) ────────────────────────────────────────────────────────────

/**
 * Claim URLs for an automatic send, atomically, per (workspace, host, URL)
 * for 24 h. A URL another trigger, backend instance or Site of the same host
 * claimed first is left out. Returns { claimed, token }.
 */
async function claimUrls(config, urls, { takeOverAfterMs = AUTO_REPEAT_WINDOW_MS } = {}) {
  if (!urls.length) return { claimed: [], token: null };
  const token = crypto.randomBytes(8).toString('hex');
  const now = new Date(nowMs());
  // Automatic triggers respect a claim for 24 h; a manual submit may resend
  // after the 5-minute manual rule (takeOverAfterMs), like the log check.
  const expired = new Date(nowMs() - takeOverAfterMs);
  const ops = urls.map((u) => ({
    updateOne: {
      // Matches only a claim older than 24 h (the TTL monitor may not have
      // removed it yet); a live claim makes the upsert hit the unique index.
      filter: { workspaceId: config.workspaceId, host: config.host, urlHash: hashUrl(u), createdAt: { $lt: expired } },
      update: { $set: { createdAt: now, siteId: config.siteId, token } },
      upsert: true,
    },
  }));
  const lost = new Set();
  try {
    await IndexNowClaim.bulkWrite(ops, { ordered: false });
  } catch (err) {
    const errs = err && Array.isArray(err.writeErrors) ? err.writeErrors : null;
    if (!errs) throw err;
    for (const e of errs) {
      const index = e && (e.index ?? (e.err && e.err.index));
      if (Number.isInteger(index)) lost.add(index);
    }
    // Something other than "already claimed": claim nothing rather than risk a double send.
    if (errs.some((e) => (e.code ?? (e.err && e.err.code)) !== 11000)) return { claimed: [], token };
  }
  return { claimed: urls.filter((_, i) => !lost.has(i)), token };
}

/** Give back claims of URLs that were not accepted, so a later trigger can send them. */
async function releaseClaims(config, token, urls) {
  if (!token || !urls.length) return;
  try {
    await IndexNowClaim.deleteMany({
      workspaceId: config.workspaceId,
      host: config.host,
      token,
      urlHash: { $in: urls.map(hashUrl) },
    });
  } catch (err) {
    console.error('[indexnow] could not release claims:', err.message);
  }
}

// ─── Queue during a 429 pause (V-E2E-1) ─────────────────────────────────────

const QUEUED_MESSAGE = 'IndexNow asked us to slow down, so these addresses wait. We send them when the pause ends.';
const HELD_FOR_CAP_MESSAGE = 'This site reached its daily limit of 10,000 addresses, so these addresses wait. We send them after midnight UTC.';
const RELEASED_MESSAGE = 'These addresses waited for the pause to end. The newer rows show what was sent.';

// In-process timers that send the queue when a pause ends: configId -> { t, due }.
const flushTimers = new Map();

/** Send the queue of a config after delayMs (an earlier request wins). Never throws. */
function schedulePendingFlush(configId, delayMs) {
  try {
    const k = String(configId);
    // A timer that fires early finds the site still paused and is set again.
    delayMs = Math.min(MAX_TIMER_MS, Math.max(0, delayMs));
    const due = nowMs() + delayMs;
    const existing = flushTimers.get(k);
    if (existing && existing.due <= due) return;
    if (existing) clearTimeout(existing.t);
    const t = setTimeout(() => {
      flushTimers.delete(k);
      flushPending(configId).catch(() => {});
    }, delayMs);
    if (typeof t.unref === 'function') t.unref();
    flushTimers.set(k, { t, due });
  } catch (err) {
    console.error('[indexnow] could not schedule the queued addresses:', err && err.message);
  }
}

/**
 * Queue URLs of an automatic trigger while the site is paused: de-duplicated
 * by URL, at most 1,000 waiting. Writes a 'queued' log row (unless log is
 * false) and sets a timer for the end of the pause. Returns { queued, dropped }.
 */
async function queuePending(site, config, urls, trigger, { contentId = null, sitemapId = null, log = true, message = QUEUED_MESSAGE, untilMs = null } = {}) {
  const current = await IndexNowConfig.findById(config._id).select('pending pausedUntil').lean();
  if (!current) return { queued: 0, dropped: urls.length };
  const waiting = Array.isArray(current.pending) ? current.pending : [];
  const have = new Set(waiting.map((p) => p.url));
  const add = [...new Set(urls)].filter((u) => !have.has(u));
  const room = Math.max(0, MAX_PENDING_URLS - waiting.length);
  const take = add.slice(0, room);
  if (take.length) {
    await IndexNowConfig.updateOne(
      { _id: config._id },
      { $push: { pending: { $each: take.map((url) => ({ url, trigger })), $slice: MAX_PENDING_URLS } } }
    );
  }
  const dropped = add.length - take.length;
  if (log && add.length) {
    const error = dropped
      ? `${message} ${dropped.toLocaleString('en-US')} of them did not fit in the queue of ${MAX_PENDING_URLS.toLocaleString('en-US')}; send those by hand later.`
      : message;
    await logSubmission(site, { trigger, channel: 'indexnow', urls: add, result: { httpStatus: null, status: 'queued', error }, contentId, sitemapId });
  }
  const until = untilMs != null ? untilMs : (current.pausedUntil ? new Date(current.pausedUntil).getTime() : nowMs());
  schedulePendingFlush(config._id, until - nowMs() + PENDING_FLUSH_SLACK_MS);
  return { queued: take.length, dropped };
}

/**
 * Send the queue of a config once its pause is over (taken atomically, so
 * two callers never send it twice). URLs whose opt-in was turned off, or
 * whose key is no longer verified, are dropped. Never throws.
 */
async function flushPending(configId) {
  try {
    const now = new Date(nowMs());
    // At the daily cap: leave the queue in place and try again after midnight
    // UTC (the 'queued' log row was written when the URLs were held).
    const capped = await IndexNowConfig.findById(configId).select('pending daily').lean();
    if (capped && Array.isArray(capped.pending) && capped.pending.length && usedToday(capped) >= DAILY_URL_LIMIT) {
      schedulePendingFlush(configId, secondsToNextUtcDay(nowMs()) * 1000 + PENDING_FLUSH_SLACK_MS);
      return { flushed: 0, results: [], held: 'daily-limit' };
    }
    const taken = await IndexNowConfig.findOneAndUpdate(
      { _id: configId, 'pending.0': { $exists: true }, $or: [{ pausedUntil: null }, { pausedUntil: { $lte: now } }] },
      { $set: { pending: [] } },
      { new: false }
    ).lean();
    if (!taken) {
      const still = await IndexNowConfig.findById(configId).select('pending pausedUntil').lean();
      if (still && Array.isArray(still.pending) && still.pending.length && isPaused(still)) {
        schedulePendingFlush(configId, new Date(still.pausedUntil).getTime() - nowMs() + PENDING_FLUSH_SLACK_MS);
      }
      return { flushed: 0, results: [] };
    }
    // FN-10: the 'queued' rows written before this flush stop reading as
    // waiting once their addresses are handled. Rows written during the flush
    // (held again for the daily cap) stay 'queued'.
    const waitingRows = await IndexNowSubmission.find({ siteId: taken.siteId, status: 'queued' }).select('_id').lean();
    const results = [];
    const done = new Set();
    for (const trigger of ['published', 'sitemap']) {
      const urls = [...new Set(taken.pending.filter((p) => p.trigger === trigger).map((p) => p.url))].filter((u) => !done.has(u));
      urls.forEach((u) => done.add(u));
      if (!urls.length) continue;
      results.push(await autoSend(taken, urls, { trigger, flushing: true }));
    }
    if (waitingRows.length) {
      await IndexNowSubmission.updateMany(
        { _id: { $in: waitingRows.map((r) => r._id) }, status: 'queued' },
        { $set: { status: 'released', error: RELEASED_MESSAGE } }
      );
    }
    return { flushed: done.size, results };
  } catch (err) {
    console.error('[indexnow] sending the queued addresses failed:', err && err.message);
    return { flushed: 0, results: [] };
  }
}

/**
 * Startup hook (src/index.js, after the DB connects): the queue lives in the
 * DB but its timers do not survive a restart or deploy, so set one for every
 * config that still has queued URLs (at the end of its pause, or now; a
 * capped site is re-armed for the next UTC day by flushPending). Returns the
 * number of configs scheduled. Never throws.
 */
async function resumePendingFlushes() {
  try {
    const rows = await IndexNowConfig.find({ 'pending.0': { $exists: true } }).select('_id pausedUntil').lean();
    const ms = nowMs();
    for (const row of rows) {
      const until = row.pausedUntil ? new Date(row.pausedUntil).getTime() : ms;
      schedulePendingFlush(row._id, Math.max(0, until - ms) + PENDING_FLUSH_SLACK_MS);
    }
    return rows.length;
  } catch (err) {
    console.error('[indexnow] could not reschedule queued addresses:', err && err.message);
    return 0;
  }
}

// ─── Automatic send ─────────────────────────────────────────────────────────

/**
 * Automatic send for one config: opt-in and verification read fresh, 24 h
 * guard across `siblingSiteIds` (every Site of the workspace on this host,
 * F2), queue during a pause (V-E2E-1), atomic claim (F8), cap. Never throws.
 */
async function autoSend(config, urls, { trigger, contentId = null, sitemapId = null, siblingSiteIds = null, flushing = false }) {
  try {
    const current = await IndexNowConfig.findById(config._id).lean();
    if (!current || !current.verifiedAt || !(current.autoSubmit && current.autoSubmit[trigger])) return { skipped: 'not-enabled' };
    const site = await liveSiteOf(current);
    if (!site) return { skipped: 'no-site' };
    const { accepted } = checkUrls(urls, current.host);
    if (!accepted.length) return { skipped: 'no-urls' };
    const siteIds = Array.isArray(siblingSiteIds) && siblingSiteIds.length ? siblingSiteIds : [site._id];
    const recent = await recentlySent(siteIds, accepted, AUTO_REPEAT_WINDOW_MS);
    const fresh = accepted.filter((u) => !recent.has(u));
    if (!fresh.length) return { skipped: 'recent' };
    if (isPaused(current)) {
      const q = await queuePending(site, current, fresh, trigger, { contentId, sitemapId });
      return { skipped: 'paused', queued: q.queued };
    }
    const { claimed, token } = await claimUrls(current, fresh);
    if (!claimed.length) return { skipped: 'recent' };
    let out;
    try {
      out = await sendIndexNow(site, current, claimed, { trigger, contentId, sitemapId });
    } catch (err) {
      await releaseClaims(current, token, claimed);
      throw err;
    }
    const sentSet = new Set(out.sentUrls);
    const unsent = claimed.filter((u) => !sentSet.has(u));
    if (unsent.length) await releaseClaims(current, token, unsent);
    const last = out.results[out.results.length - 1];
    if (last && last.httpStatus === 429) {
      // Refused for speed: keep the unsent (not over-cap) URLs for after the pause.
      const over = new Set(out.overLimit);
      const retry = unsent.filter((u) => !over.has(u));
      if (retry.length) await queuePending(site, current, retry, trigger, { contentId, sitemapId, log: false });
    } else if (flushing && out.overLimit.length) {
      // A queued send that meets the daily cap keeps its URLs for the next UTC
      // day (still at most 1,000 waiting) and says so in the log.
      const untilMs = nowMs() + secondsToNextUtcDay(nowMs()) * 1000 + PENDING_FLUSH_SLACK_MS;
      await queuePending(site, current, out.overLimit, trigger, { contentId, sitemapId, message: HELD_FOR_CAP_MESSAGE, untilMs });
    }
    // The pause is over: what was queued during it goes out now.
    if (!flushing && out.sent > 0 && Array.isArray(current.pending) && current.pending.length) schedulePendingFlush(current._id, 0);
    if (!out.results.length) return { skipped: 'daily-limit' };
    return { sent: out.sent, status: last.status };
  } catch (err) {
    console.error(`[indexnow] automatic ${trigger} submission failed:`, err && err.message);
    return { skipped: 'error' };
  }
}

/**
 * F2: several Sites of one workspace may share a host (a Domain and a
 * URL-prefix property, http and https). Automatic triggers send each URL once
 * per host, with the config verified first (then the oldest), falling back
 * to the next one when a site is gone or locked.
 */
function preferredOrder(configs) {
  return [...configs].sort((a, b) => {
    const va = new Date(a.verifiedAt).getTime();
    const vb = new Date(b.verifiedAt).getTime();
    if (va !== vb) return va - vb;
    return String(a._id).localeCompare(String(b._id));
  });
}

async function sendOncePerHost(hostConfigs, urls, trigger, extra) {
  const enabled = preferredOrder(hostConfigs.filter((c) => c.verifiedAt && c.autoSubmit && c.autoSubmit[trigger]));
  if (!enabled.length) return { skipped: 'not-enabled' };
  const siblingSiteIds = hostConfigs.map((c) => c.siteId);
  let result = { skipped: 'no-site' };
  for (const config of enabled) {
    result = await autoSend(config, urls, { trigger, siblingSiteIds, ...extra });
    if (result.skipped !== 'no-site' && result.skipped !== 'not-enabled') break;
  }
  return result;
}

/**
 * SPEC decision 11a: an article's published URL was set or changed, or an
 * article with one was marked published / done. Sends it once (per host)
 * when a verified config of the workspace with autoSubmit.published is on
 * the URL's host. Never throws (fire-and-forget).
 *
 * SEC-2 (accepted by design): the caller only needs content:update, so an
 * editor's publish can send. It does so only because a sites:manage user
 * turned autoSubmit.published on; the 24 h guard, the claim, the per-site
 * daily cap and the 429 pause all apply.
 */
async function onContentPublished({ workspaceId, url, contentId = null } = {}) {
  try {
    if (!workspaceId || !mongoose.Types.ObjectId.isValid(String(workspaceId))) return { skipped: 'bad-input' };
    if (typeof url !== 'string' || !url || url.length > MAX_URL_CHARS) return { skipped: 'bad-input' };
    let u;
    try { u = new URL(url.trim()); } catch { return { skipped: 'bad-input' }; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { skipped: 'bad-input' };
    u.hash = '';
    const hostConfigs = await IndexNowConfig.find({
      workspaceId: new mongoose.Types.ObjectId(String(workspaceId)),
      host: normHost(u.hostname),
    }).select('_id siteId workspaceId host verifiedAt autoSubmit').lean();
    if (!hostConfigs.some((c) => c.verifiedAt && c.autoSubmit && c.autoSubmit.published)) return { skipped: 'not-enabled' };
    if (seenRecently(`${workspaceId}|${u.href}`)) return { skipped: 'recent' };
    return await sendOncePerHost(hostConfigs, [u.href], 'published', { contentId });
  } catch (err) {
    console.error('[indexnow] onContentPublished failed:', err && err.message);
    return { skipped: 'error' };
  }
}

/**
 * SPEC decision 11b: a successful sitemap crawl found new URLs and URLs whose
 * lastmod moved forward. Sends at most 1,000 per crawl, once per host
 * (F2), through the workspace's verified configs with autoSubmit.sitemap.
 * Never throws.
 */
async function onSitemapChanges({ workspaceId, sitemapId = null, newUrls = [], changedUrls = [] } = {}) {
  try {
    if (!workspaceId || !mongoose.Types.ObjectId.isValid(String(workspaceId))) return [];
    const all = [];
    const seen = new Set();
    for (const raw of [...(Array.isArray(newUrls) ? newUrls : []), ...(Array.isArray(changedUrls) ? changedUrls : [])]) {
      if (typeof raw !== 'string' || seen.has(raw)) continue;
      seen.add(raw);
      all.push(raw);
      if (all.length >= MAX_SITEMAP_URLS) break;
    }
    if (!all.length) return [];
    const configs = await IndexNowConfig.find({
      workspaceId: new mongoose.Types.ObjectId(String(workspaceId)),
    }).select('_id siteId workspaceId host verifiedAt autoSubmit').lean();
    const byHost = new Map();
    for (const c of configs) {
      if (!byHost.has(c.host)) byHost.set(c.host, []);
      byHost.get(c.host).push(c);
    }
    const results = [];
    for (const [host, hostConfigs] of byHost) {
      if (!hostConfigs.some((c) => c.verifiedAt && c.autoSubmit && c.autoSubmit.sitemap)) continue;
      const mine = all.filter((raw) => {
        try { return normHost(new URL(raw).hostname) === host; } catch { return false; }
      });
      if (!mine.length) continue;
      results.push(await sendOncePerHost(hostConfigs, mine, 'sitemap', { sitemapId }));
    }
    return results;
  } catch (err) {
    console.error('[indexnow] onSitemapChanges failed:', err && err.message);
    return [];
  }
}

module.exports = {
  // set-up and status
  setupSite,
  verifySite,
  updateAutoSubmit,
  removeSite,
  statusView,
  listSubmissions,
  submitManual,
  // automatic triggers
  onContentPublished,
  onSitemapChanges,
  resumePendingFlushes,
  // errors
  IndexNowError,
  ERROR_STATUS,
  // constants
  DAILY_URL_LIMIT,
  MAX_URLS_PER_REQUEST,
  MAX_SITEMAP_URLS,
  DEFAULT_ENDPOINT,
  // test seams
  __setTestDeps,
  __resetTestDeps,
  _internals: {
    checkOneUrl, checkUrls, wwwTwin, siteHost, normHost, readKey, hashUrl, utcDay, secondsToNextUtcDay,
    fetchKeyFile, checkKeyFile, keyFileText, endpointUrl, testHostMap, loopbackAllowed, isLoopbackHost,
    reserveDaily, releaseDaily, recentlySent, postBatch, sendIndexNow, bingFallbackInfo, readQuota,
    retryAfterMs, claimUrls, releaseClaims, queuePending, flushPending, schedulePendingFlush, flushTimers,
    acceptedTodayFromLog, redactKey, autoSend, MAX_PENDING_URLS,
    bingConnected, bingConnectionState, rateLimitMessage, JUST_SENT_REASON, HELD_FOR_CAP_MESSAGE,
  },
};
