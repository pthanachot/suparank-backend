/**
 * Shared HTTP client for the Publish module (pub/SPEC.md D20, D21, section 4).
 *
 * providerFetch: fixed-host SaaS APIs (Webflow, Shopify, HubSpot, Wix,
 *   monitor feeds). Global fetch, redirects never followed, a timeout, capped
 *   reads. Patterned on bingService.callApi.
 * siteFetch: user-supplied hosts (self-hosted WordPress). Every hop is
 *   resolved once and checked by ssrfGuard, then the socket is pinned to the
 *   checked addresses (DNS rebinding safe). Redirects are followed by hand on
 *   the same host and port only, never from https to http. Patterned on the
 *   IndexNow key-file fetch.
 *
 * Neither throws on a 4xx/5xx: callers classify with classifyHttp(). Both
 * call signals.capture on every final response. Nothing here logs a header,
 * a body or a URL query string (tokens and passwords travel in them).
 *
 * Test seams. Never set any of them in production:
 *   PUBLISH_TEST_ALLOW_LOOPBACK=1  siteFetch may reach 127.0.0.1 / ::1 / localhost.
 *                                  Ignored when NODE_ENV === 'production'.
 *   PUBLISH_TEST_HOST_MAP          JSON { "blog.example.test": "127.0.0.1:4010" }:
 *                                  siteFetch connects to the mapped address over
 *                                  plain http and sends the original Host header.
 *                                  Ignored when NODE_ENV === 'production'.
 *   PUBLISH_<PROVIDER>_API_BASE    apiBase() override (also PUBLISH_HUBSPOT_AUTHORIZE_URL,
 *                                  PUBLISH_WEBFLOW_AUTH_BASE). In production only an
 *                                  https value is taken, so these still redirect calls.
 *   PUBLISH_MONITOR_URL_OVERRIDES  JSON { "<default url>": "<override url>" } (monitorUrl());
 *                                  https only in production.
 *   __setTestDeps({ fetchImpl, resolver, httpRequest, now }).
 */

const http = require('http');
const https = require('https');
const net = require('net');
const { resolveAllowedAddresses, pinnedLookup } = require('../ssrfGuard');
const { PublishError, CODES, displayName, scrubSecrets } = require('./errors');
const signals = require('./signals');

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS_CAP = 5;
const TEXT_SNIPPET_BYTES = 2048;
const USER_AGENT = 'SupaRank-Publish/1.0 (+https://suparank.ai)';

const defaultDeps = {
  fetchImpl: (url, opts) => globalThis.fetch(url, opts),
  resolver: undefined,  // ssrfGuard's default (real DNS)
  httpRequest: null,    // http.request / https.request by protocol
  now: () => Date.now(),
};
let deps = { ...defaultDeps };

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

// ─── seams and overrides ──────────────────────────────────────────────────

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function loopbackAllowed() {
  return !isProduction() && process.env.PUBLISH_TEST_ALLOW_LOOPBACK === '1';
}

function normHost(h) {
  return String(h || '').trim().toLowerCase().replace(/\.$/, '');
}

/** PUBLISH_TEST_HOST_MAP as { host: 'ip:port' }, or null. */
function testHostMap() {
  if (isProduction()) return null;
  const raw = process.env.PUBLISH_TEST_HOST_MAP;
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

const ignoredOverrides = new Set();

/**
 * An env URL override, or `fallback`. https only in production (an API key
 * or token rides on these calls); http is allowed outside production for the
 * fakes. A value with user:password is never used. Never logs the value.
 * `{shop}` placeholders are allowed (Shopify base template).
 */
function urlOverride(name, fallback) {
  const raw = String(process.env[name] || '').trim();
  if (!raw) return fallback;
  return checkedOverride(raw, name) || fallback;
}

function checkedOverride(raw, label) {
  let ok = false;
  try {
    const u = new URL(raw.replace(/\{shop\}/g, 'shop.example'));
    ok = !u.username && !u.password && (u.protocol === 'https:' || (!isProduction() && u.protocol === 'http:'));
  } catch {
    ok = false;
  }
  if (ok) return raw;
  if (!ignoredOverrides.has(`${label}=${raw}`)) {
    ignoredOverrides.add(`${label}=${raw}`);
    console.error(`[publish] ${label} is set but is not an allowed https URL here; using the default address instead`);
  }
  return null;
}

/** API base for a provider: PUBLISH_<PROVIDER>_API_BASE or `fallback`, no trailing slash. */
function apiBase(provider, fallback) {
  const name = `PUBLISH_${String(provider || '').toUpperCase()}_API_BASE`;
  return String(urlOverride(name, fallback) || '').replace(/\/+$/, '');
}

/** A monitor URL (feeds, status pages, version checks) after PUBLISH_MONITOR_URL_OVERRIDES. */
function monitorUrl(url) {
  const raw = String(process.env.PUBLISH_MONITOR_URL_OVERRIDES || '').trim();
  if (!raw) return url;
  let map;
  try { map = JSON.parse(raw); } catch { return url; }
  if (!map || typeof map !== 'object' || typeof map[url] !== 'string') return url;
  return checkedOverride(map[url], 'PUBLISH_MONITOR_URL_OVERRIDES') || url;
}

// ─── shared helpers ───────────────────────────────────────────────────────

/** Request body from { body, json, form }; sets content-type when missing. */
function buildBody(headers, { body, json, form }) {
  if (json !== undefined) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    return JSON.stringify(json);
  }
  if (form !== undefined) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded');
    return new URLSearchParams(form).toString();
  }
  return body;
}

function baseHeaders(headers, expectJson) {
  const h = new Headers();
  const entries = headers instanceof Headers ? [...headers] : Object.entries(headers || {});
  for (const [k, v] of entries) if (v != null) h.set(k, String(v));
  if (!h.has('user-agent')) h.set('user-agent', USER_AGENT);
  if (!h.has('accept')) h.set('accept', expectJson ? 'application/json' : '*/*');
  return h;
}

function looksJson(contentType, text) {
  if (/[/+]json\b/i.test(contentType || '')) return true;
  if (contentType) return false;
  const t = text.trimStart();
  return t.startsWith('{') || t.startsWith('[');
}

function looksHtml(contentType, text) {
  if (/text\/html|application\/xhtml/i.test(contentType || '')) return true;
  return /^\s*(<!doctype html|<html|<head|<body)/i.test(text || '');
}

/** Turns bytes into the shared result shape. */
function shapeResult({ status, headers, buffer, url, expectJson }) {
  const contentType = headers.get('content-type') || '';
  const full = buffer.toString('utf8');
  let json = null;
  if (full && looksJson(contentType, full)) {
    try { json = JSON.parse(full); } catch { json = null; }
  }
  // A JSON caller only needs a snippet of anything else (HTML / WAF pages for
  // classifyHttp). Feeds and other text callers get the whole body.
  const text = expectJson ? full.slice(0, TEXT_SNIPPET_BYTES) : full;
  return {
    status,
    headers,
    json,
    text,
    ok: status >= 200 && status < 300,
    url,
    expectJson: !!expectJson,
    isHtml: json === null && looksHtml(contentType, text),
  };
}

function tooLarge(provider) {
  return new PublishError(CODES.UPSTREAM, undefined, { provider, retryable: false, detail: { reason: 'too_large' } });
}

// ─── providerFetch (fixed hosts) ──────────────────────────────────────────

/** Reads a fetch body up to `max` bytes; throws 'too_large' past it. */
async function readCapped(res, max = DEFAULT_MAX_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > max) throw Object.assign(new Error('response too large'), { code: 'TOO_LARGE' });
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw Object.assign(new Error('response too large'), { code: 'TOO_LARGE' });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * One call to a fixed-host provider API. Returns
 * { status, headers (Headers), json, text, ok, url }. Throws PublishError
 * UPSTREAM on network errors, timeouts and oversized bodies only.
 */
async function providerFetch(provider, url, {
  method = 'GET', headers = {}, body, json, form, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES,
  endpoint, connectionId, expectJson = true,
} = {}) {
  const h = baseHeaders(headers, expectJson);
  const payload = buildBody(h, { body, json, form });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let buffer;
  try {
    res = await deps.fetchImpl(url, { method, headers: h, body: payload, redirect: 'manual', signal: controller.signal });
    buffer = await readCapped(res, maxBytes);
  } catch (err) {
    if (err && err.code === 'TOO_LARGE') throw tooLarge(provider);
    const timedOut = controller.signal.aborted || (err && err.name === 'AbortError');
    console.warn(`[publish] ${provider} ${endpoint || method} failed: ${timedOut ? 'timed out' : scrubSecrets((err && err.message) || 'network error')}`);
    throw new PublishError(CODES.UPSTREAM, undefined, { provider, detail: { reason: timedOut ? 'timeout' : 'network' } });
  } finally {
    clearTimeout(timer);
  }
  const result = shapeResult({ status: res.status, headers: res.headers, buffer, url: String(url), expectJson });
  signals.capture(provider, result, { endpoint: endpoint || `${method} ${String(url)}`, connectionId });
  return result;
}

// ─── siteFetch (user hosts, SSRF pinned) ──────────────────────────────────

function isLoopbackHost(hostname) {
  const h = normHost(hostname).replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  if (net.isIP(h) === 4) return h.startsWith('127.');
  if (net.isIP(h) === 6) return h === '::1';
  return false;
}

function siteError(code, reason, provider, extra = {}) {
  return new PublishError(code, extra.message, { provider, detail: { reason, ...(extra.detail || {}) } });
}

/** Where one hop really goes: the test host map, the loopback seam, or the SSRF guard. */
async function resolveHop(urlStr, provider) {
  const original = new URL(urlStr);
  const map = testHostMap();
  const mapped = map && map[normHost(original.hostname)];
  if (mapped) {
    // Test seam only: connect straight to the mapped fake, keep the Host header.
    const url = new URL(`http://${mapped}${original.pathname}${original.search}`);
    return { url, connectHost: url.hostname.replace(/^\[|\]$/g, ''), hostHeader: original.host, lookup: null, trusted: true };
  }
  const bare = original.hostname.replace(/^\[|\]$/g, '');
  if (loopbackAllowed() && isLoopbackHost(bare)) {
    return { url: original, connectHost: bare === 'localhost' ? '127.0.0.1' : bare, hostHeader: null, lookup: null, trusted: true };
  }
  let checked;
  try {
    checked = await resolveAllowedAddresses(original.href, { resolver: deps.resolver });
  } catch (err) {
    if (err && err.code === 'SSRF_DNS') throw siteError(CODES.SITE_UNREACHABLE, 'dns', provider);
    throw siteError(CODES.INVALID_SITE_URL, 'private_address', provider, {
      message: 'This address points to a private network. Use the public address of the site.',
    });
  }
  return { url: original, connectHost: checked.host, hostHeader: null, lookup: pinnedLookup(checked.addresses), trusted: false };
}

/** One request to checked addresses only. Resolves once the response headers are in. */
function requestOnce(target, { method, headers, body, signal, timeoutMs }) {
  const isHttps = target.url.protocol === 'https:';
  const request = deps.httpRequest || (isHttps ? https.request : http.request);
  const hostname = target.connectHost;
  const outHeaders = { ...headers };
  if (target.hostHeader) outHeaders.host = target.hostHeader;
  if (body != null) outHeaders['content-length'] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = request({
        protocol: target.url.protocol,
        hostname,
        port: target.url.port ? Number(target.url.port) : undefined,
        path: `${target.url.pathname}${target.url.search}`,
        method,
        headers: outHeaders,
        ...(target.lookup ? { lookup: target.lookup } : {}),
        agent: false,
        timeout: timeoutMs,
        signal,
        ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
      }, resolve);
    } catch (err) {
      reject(err);
      return;
    }
    req.on('timeout', () => req.destroy(Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

/** Reads a Node response stream up to `max` bytes; throws 'too_large' past it. */
async function readStreamCapped(res, max) {
  const chunks = [];
  let total = 0;
  for await (const c of res) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > max) {
      try { res.destroy(); } catch { /* ignore */ }
      throw Object.assign(new Error('response too large'), { code: 'TOO_LARGE' });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

function toHeaders(raw) {
  const h = new Headers();
  for (const [k, v] of Object.entries(raw || {})) {
    try {
      if (Array.isArray(v)) v.forEach((x) => h.append(k, String(x)));
      else if (v != null) h.set(k, String(v));
    } catch { /* skip a header value fetch's Headers refuses */ }
  }
  return h;
}

const TLS_ERROR = /^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH|ERR_TLS_CERT)/;

function networkError(err, signal, provider) {
  const code = err && err.code ? String(err.code) : '';
  if (signal.aborted || code === 'ETIMEDOUT' || /timeout/i.test(String(err && err.message))) {
    return siteError(CODES.SITE_UNREACHABLE, 'timeout', provider);
  }
  if (TLS_ERROR.test(code)) {
    return siteError(CODES.SITE_UNREACHABLE, 'tls', provider, {
      message: 'The security certificate of the site is not valid. Fix the certificate, then try again.',
    });
  }
  return siteError(CODES.SITE_UNREACHABLE, 'network', provider);
}

/** Absolute http(s) URL or a PublishError INVALID_SITE_URL. */
function parseSiteUrl(url, provider) {
  let u;
  try { u = new URL(String(url)); } catch { throw siteError(CODES.INVALID_SITE_URL, 'invalid', provider); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw siteError(CODES.INVALID_SITE_URL, 'scheme', provider);
  if (u.username || u.password) throw siteError(CODES.INVALID_SITE_URL, 'credentials_in_url', provider);
  return u;
}

/**
 * One request to a user-supplied host (self-hosted WordPress). Same return
 * shape as providerFetch. Throws PublishError on: a private / blocked address
 * (INVALID_SITE_URL), DNS / network / TLS / timeout (SITE_UNREACHABLE), an
 * off-host or off-port redirect or too many redirects (INVALID_SITE_URL with
 * detail.reason 'off_host' + detail.toHost, or 'redirects'), an https -> http
 * redirect or credentials over plain http (HTTPS_REQUIRED), an oversized body
 * (UPSTREAM 'too_large'). Writes (non GET/HEAD) follow 307/308 only; any other
 * redirect on a write comes back as the 3xx response for classifyHttp.
 */
async function siteFetch(url, {
  method = 'GET', headers = {}, body, json, form, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES,
  maxRedirects = 3, endpoint, connectionId, provider = 'wordpress', expectJson = true,
} = {}) {
  const start = parseSiteUrl(url, provider);
  const startHost = normHost(start.hostname);
  const h = baseHeaders(headers, expectJson);
  let payload = buildBody(h, { body, json, form });
  if (payload != null && !Buffer.isBuffer(payload) && typeof payload !== 'string') {
    if (payload instanceof Uint8Array) payload = Buffer.from(payload);
    else throw new TypeError('siteFetch: body must be a Buffer, Uint8Array or string');
  }
  const sendsSecret = h.has('authorization') || h.has('cookie');
  let currentMethod = String(method).toUpperCase();
  let current = start;
  const hops = Math.min(Math.max(0, Number(maxRedirects) || 0), MAX_REDIRECTS_CAP);
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; ; hop += 1) {
    const target = await resolveHop(current.href, provider);
    // Basic auth and tokens never go over plain http to a real host (D21).
    if (sendsSecret && current.protocol === 'http:' && !target.trusted) {
      throw siteError(CODES.HTTPS_REQUIRED, 'plain_http', provider);
    }
    let res;
    try {
      res = await requestOnce(target, {
        method: currentMethod, headers: Object.fromEntries(h), body: payload, signal, timeoutMs,
      });
    } catch (err) {
      throw networkError(err, signal, provider);
    }
    const status = res.statusCode || 0;
    const location = status >= 300 && status < 400 ? res.headers.location : null;
    const isRead = currentMethod === 'GET' || currentMethod === 'HEAD';
    const follow = location && (isRead || status === 307 || status === 308);
    if (!follow) {
      let buffer;
      try {
        if (currentMethod === 'HEAD') {
          res.resume();
          buffer = Buffer.alloc(0);
        } else {
          buffer = await readStreamCapped(res, maxBytes);
        }
      } catch (err) {
        if (err && err.code === 'TOO_LARGE') throw tooLarge(provider);
        throw networkError(err, signal, provider);
      }
      const result = shapeResult({ status, headers: toHeaders(res.headers), buffer, url: current.href, expectJson });
      signals.capture(provider, result, { endpoint: endpoint || `${currentMethod} ${current.href}`, connectionId });
      return result;
    }
    res.resume();
    if (hop >= hops) throw siteError(CODES.INVALID_SITE_URL, 'redirects', provider);
    let next;
    try { next = new URL(String(location), current); } catch { throw siteError(CODES.INVALID_SITE_URL, 'bad_redirect', provider); }
    if (next.protocol !== 'https:' && next.protocol !== 'http:') throw siteError(CODES.INVALID_SITE_URL, 'bad_redirect', provider);
    const nextHost = normHost(next.hostname);
    if (nextHost !== startHost || next.port !== start.port) {
      throw siteError(CODES.INVALID_SITE_URL, 'off_host', provider, {
        message: `The site sent us to another address (${nextHost}). Use that address instead.`,
        detail: { toHost: nextHost },
      });
    }
    if (current.protocol === 'https:' && next.protocol !== 'https:') {
      throw siteError(CODES.HTTPS_REQUIRED, 'downgrade', provider);
    }
    if (status === 303 && currentMethod !== 'HEAD') {
      currentMethod = 'GET';
      payload = undefined;
    }
    current = next;
  }
}

// ─── classification ───────────────────────────────────────────────────────

/** Retry-After as seconds (delta or HTTP date), clamped to 1 s .. 24 h; null when absent. */
function retryAfterSeconds(headers) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
  if (!raw) return null;
  const s = String(raw).trim();
  let secs = null;
  if (/^\d+(\.\d+)?$/.test(s)) secs = Number(s);
  else {
    const at = Date.parse(s);
    if (Number.isFinite(at)) secs = (at - deps.now()) / 1000;
  }
  if (secs == null || !Number.isFinite(secs)) return null;
  return Math.min(Math.max(Math.ceil(secs), 1), 24 * 60 * 60);
}

/** The provider's own error text, scrubbed and trimmed to 300 characters, or ''. */
function providerMessage(res) {
  const j = res && res.json;
  const pick = (v) => (typeof v === 'string' && v.trim() ? v : null);
  let msg = null;
  if (j && typeof j === 'object') {
    const first = Array.isArray(j.errors) ? j.errors[0] : null;
    const firstDetail = Array.isArray(j.details) ? j.details[0] : null;
    msg = pick(j.message) || pick(j.error && j.error.message) || pick(j.error)
      || pick(first && (first.message || first.detail || first.msg)) || pick(typeof first === 'string' ? first : null)
      || pick(j.msg) || pick(j.detail) || pick(j.error_description) || pick(j.description)
      || pick(firstDetail && firstDetail.message);
    // Webflow / Wix nest field problems one level down.
    if (!msg && j.details && typeof j.details === 'object') msg = pick(j.details.message);
  } else if (res && res.text && !res.isHtml) {
    msg = res.text;
  }
  if (!msg) return '';
  return scrubSecrets(msg).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

const CHALLENGE = /captcha|challenge|cloudflare|access denied|attention required|mod_security|wordfence|sucuri|request blocked|forbidden by|imunify|bot protection/i;

/**
 * A PublishError for a failed response, or null when it is a success.
 * 401 AUTH_FAILED; 403 FORBIDDEN (BLOCKED when an HTML / challenge page);
 * 404 NOT_FOUND (or `notFoundCode`); 400/409/422 and other 4xx VALIDATION
 * with the provider's message; 429 RATE_LIMITED with Retry-After; 5xx
 * UPSTREAM; 3xx (never followed here) UNEXPECTED_RESPONSE; an HTML page where
 * JSON was expected BLOCKED. Adapters may pre-empt with their own codes.
 */
function classifyHttp(provider, res, { notFoundCode } = {}) {
  if (!res) return new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider });
  const status = Number(res.status) || 0;
  const base = { provider, providerStatus: status };
  const htmlWhereJson = res.expectJson !== false && res.json === null && res.isHtml;
  const challenged = (res.headers && typeof res.headers.get === 'function' && res.headers.get('cf-mitigated') === 'challenge')
    || (res.isHtml && CHALLENGE.test(res.text || ''));

  if (status >= 200 && status < 300) {
    return htmlWhereJson ? new PublishError(CODES.BLOCKED, undefined, { ...base, detail: { reason: 'html' } }) : null;
  }
  if (status === 401) return new PublishError(CODES.AUTH_FAILED, undefined, base);
  if (status === 429) {
    return new PublishError(CODES.RATE_LIMITED, undefined, { ...base, retryAfter: retryAfterSeconds(res.headers) });
  }
  if (status >= 500) {
    if (challenged) return new PublishError(CODES.BLOCKED, undefined, { ...base, detail: { reason: 'challenge' } });
    return new PublishError(CODES.UPSTREAM, undefined, { ...base, retryAfter: retryAfterSeconds(res.headers) });
  }
  if (status === 404) return new PublishError(notFoundCode || CODES.NOT_FOUND, undefined, base);
  if (status === 403) {
    if (challenged || htmlWhereJson) return new PublishError(CODES.BLOCKED, undefined, { ...base, detail: { reason: 'challenge' } });
    return new PublishError(CODES.FORBIDDEN, undefined, { ...base, detail: { providerMessage: providerMessage(res) || null } });
  }
  if (status >= 300 && status < 400) {
    return new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { ...base, detail: { reason: 'redirect' } });
  }
  if (status >= 400) {
    if (htmlWhereJson) return new PublishError(CODES.BLOCKED, undefined, { ...base, detail: { reason: 'html' } });
    const said = providerMessage(res);
    const name = displayName(provider) || 'The site';
    const message = said
      ? `${name} did not accept the post. ${name} said: ${said.replace(/[.\s]+$/, '')}.`
      : undefined;
    return new PublishError(CODES.VALIDATION, message, { ...base, detail: { providerMessage: said || null } });
  }
  return new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, base);
}

module.exports = {
  providerFetch,
  siteFetch,
  apiBase,
  monitorUrl,
  urlOverride,
  classifyHttp,
  readCapped,
  retryAfterSeconds,
  providerMessage,
  USER_AGENT,
  __setTestDeps,
  __resetTestDeps,
  _internals: { testHostMap, loopbackAllowed, resolveHop, normHost },
};
