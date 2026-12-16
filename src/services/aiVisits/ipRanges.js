/**
 * AI Visits: bot verification by the operators' published IP ranges
 * (aiv/SPEC.md decision D8 and section 5).
 *
 * Each operator file in catalog.IP_SOURCES is fetched daily (02:10 UTC cron,
 * plus once at boot when the stored copy is older than 24 hours) and kept in
 * memory as a net.BlockList. The last good copy of every file lives in
 * AiVisitIpRange, so a failed refresh (or a restart) keeps verifying with it.
 *
 * verify(bot, ip) -> 'verified' | 'unverified' | 'unknown'
 *   unknown: no IP, an IP that is not valid, private or a Cloudflare edge
 *   (the real client is hidden), a bot whose operator publishes no ranges, or
 *   none of its files is loaded yet. IPs are never stored.
 * verifyHit(bot, { ip, cfip, xff, source }) picks the address first
 * (pickAddress): X-Forwarded-For is read only behind a private socket address
 * and from the RIGHT (the end the site's own proxies write), never from the
 * left, which the client controls.
 *
 * The parser is tolerant on purpose: it walks the whole JSON and keeps every
 * string that is an IP or a CIDR. That reads Google's shape
 * ({ prefixes: [{ ipv4Prefix | ipv6Prefix }] }, used by OpenAI, Anthropic,
 * Perplexity, Apple, Mistral, Kimi...), Amazon's bare addresses (no /32) and
 * plain arrays alike. Prefixes shorter than /8 (IPv4) or /16 (IPv6) are
 * refused, so a broken file can never "verify" the whole internet.
 *
 * Network: https only, 10 s timeout, 2 MB cap, at most 20000 prefixes per
 * file. AI_VISITS_IP_REFRESH=off turns refreshes off. Test seam:
 * AI_VISITS_IP_SOURCE_OVERRIDES (JSON { id: url }, http allowed for those
 * URLs) is honoured only when NODE_ENV is not production.
 */

const net = require('net');
const mongoose = require('mongoose');
const { IP_SOURCES, botById } = require('./catalog');

const MAX_PREFIXES_PER_SOURCE = 20000;
const FETCH_TIMEOUT_MS = 10 * 1000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const REFRESH_CONCURRENCY = 4;
const MIN_PREFIX_BITS = { 4: 8, 6: 16 };
const FETCH_USER_AGENT = 'Mozilla/5.0 (compatible; AIVisitsRanges/1.0)';

// Cloudflare edge ranges (https://www.cloudflare.com/ips/). A hit from one of
// these is the edge, not the visitor: the real address is CF-Connecting-IP.
const CLOUDFLARE_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];
const CLOUDFLARE_V6 = [
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
];

// Private, loopback, link-local, shared (CGNAT), benchmarking, multicast and
// reserved space: never a crawler's public address.
const PRIVATE_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
];
const PRIVATE_V6 = ['::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '64:ff9b::/96', '100::/64'];

function familyName(kind) {
  return kind === 6 ? 'ipv6' : 'ipv4';
}

function blockListOf(cidrs) {
  const list = new net.BlockList();
  let count = 0;
  for (const cidr of cidrs) {
    const slash = cidr.indexOf('/');
    const addr = slash === -1 ? cidr : cidr.slice(0, slash);
    const kind = net.isIP(addr);
    if (!kind) continue;
    const bits = slash === -1 ? (kind === 6 ? 128 : 32) : Number(cidr.slice(slash + 1));
    try {
      list.addSubnet(addr, bits, familyName(kind));
      count += 1;
    } catch {
      // An out-of-range prefix: skipped.
    }
  }
  return { list, count };
}

const CLOUDFLARE = blockListOf([...CLOUDFLARE_V4, ...CLOUDFLARE_V6]).list;
const PRIVATE = blockListOf([...PRIVATE_V4, ...PRIVATE_V6]).list;

/**
 * A reported address as a plain IP string, or null. Accepts "[v6]:port",
 * "v4:port", a zone id ("fe80::1%eth0") and IPv4-mapped IPv6 ("::ffff:1.2.3.4").
 */
function normalizeIp(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s || s.length > 64) return null;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end === -1) return null;
    s = s.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(s)) {
    s = s.slice(0, s.lastIndexOf(':'));
  }
  const zone = s.indexOf('%');
  if (zone > 0) s = s.slice(0, zone);
  if (/^::ffff:/i.test(s) && net.isIPv4(s.slice(7))) s = s.slice(7);
  const kind = net.isIP(s);
  if (!kind) return null;
  return kind === 6 ? s.toLowerCase() : s;
}

function inList(list, ip) {
  const addr = normalizeIp(ip);
  if (!addr) return false;
  return list.check(addr, familyName(net.isIP(addr)));
}

function isCloudflareIp(ip) {
  return inList(CLOUDFLARE, ip);
}

function isPrivateIp(ip) {
  return inList(PRIVATE, ip);
}

// X-Forwarded-For: the client writes the left of the chain, every proxy
// appends on the right. Only the right end is kept and read.
const XFF_MAX_CHARS = 300;
const XFF_MAX_ENTRIES = 20;

/**
 * The right-most XFF_MAX_CHARS characters of an X-Forwarded-For chain, cut at
 * an entry boundary (a cut entry is dropped). Padding the chain on the left
 * can never push out the entries the site's own proxies appended.
 * @returns {string}
 */
function capXff(value) {
  if (typeof value !== 'string') return '';
  if (value.length <= XFF_MAX_CHARS) return value;
  const tail = value.slice(-XFF_MAX_CHARS);
  const comma = tail.indexOf(',');
  return comma === -1 ? '' : tail.slice(comma + 1);
}

/** X-Forwarded-For entries, nearest hop (right-most) first, at most XFF_MAX_ENTRIES. */
function xffFromRight(xff) {
  const chain = capXff(xff);
  if (!chain) return [];
  return chain.split(',').map((s) => s.trim()).reverse().slice(0, XFF_MAX_ENTRIES);
}

/**
 * The address to verify for one hit, and where it came from (SPEC section 5,
 * review C5/C7/C20):
 *  - no ip: source 'cloudflare' with cfip -> cfip (a Cloudflare Worker reads
 *    CF-Connecting-IP, which Cloudflare sets itself); otherwise nothing (an
 *    X-Forwarded-For with no socket address behind it could be anyone's);
 *  - ip is a Cloudflare edge -> cfip when given, else the edge;
 *  - ip is public -> ip (X-Forwarded-For and cfip are not trusted);
 *  - ip is private or loopback (the site's own reverse proxy) -> walk
 *    X-Forwarded-For from the RIGHT: private entries are skipped, a Cloudflare
 *    edge hands over to cfip (else the walk goes on), the first other public
 *    entry is the address that proxy saw. A non-address entry stops the walk:
 *    whatever is left of it may be the client's own text.
 * `left` lists the public addresses further left of a picked XFF entry.
 * @returns {{ ip: string|null, left: string[] }}
 */
function pickAddress({ ip, cfip, xff, source } = {}) {
  const none = { ip: null, left: [] };
  const direct = normalizeIp(ip);
  if (!direct) return source === 'cloudflare' ? { ip: normalizeIp(cfip), left: [] } : none;
  if (isCloudflareIp(direct)) return { ip: normalizeIp(cfip) || direct, left: [] };
  if (!isPrivateIp(direct)) return { ip: direct, left: [] };
  const entries = xffFromRight(xff);
  for (let i = 0; i < entries.length; i += 1) {
    if (!entries[i]) continue;
    const candidate = normalizeIp(entries[i]);
    if (!candidate) break;
    if (isPrivateIp(candidate)) continue;
    if (isCloudflareIp(candidate)) {
      const viaEdge = normalizeIp(cfip);
      if (viaEdge && !isPrivateIp(viaEdge) && !isCloudflareIp(viaEdge)) return { ip: viaEdge, left: [] };
      continue;
    }
    const left = entries.slice(i + 1).map(normalizeIp).filter((a) => a && !isPrivateIp(a) && !isCloudflareIp(a));
    return { ip: candidate, left };
  }
  return { ip: direct, left: [] };
}

/** The address to verify for one hit (see pickAddress). @returns {string|null} */
function pickIp(hit = {}) {
  return pickAddress(hit).ip;
}

// ─── parsing ──────────────────────────────────────────────────────────────

/** "1.2.3.0/24" | "1.2.3.4" | "2001:db8::/32" -> canonical "addr/bits", or null. */
function toCidr(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 64) return null;
  const slash = s.indexOf('/');
  const addr = slash === -1 ? s : s.slice(0, slash);
  const kind = net.isIP(addr);
  if (!kind) return null;
  const maxBits = kind === 6 ? 128 : 32;
  let bits = maxBits;
  if (slash !== -1) {
    const raw = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(raw)) return null;
    bits = Number(raw);
    if (bits > maxBits) return null;
  }
  if (bits < MIN_PREFIX_BITS[kind]) return null;
  return `${kind === 6 ? addr.toLowerCase() : addr}/${bits}`;
}

/**
 * Every IP or CIDR string found anywhere in a parsed JSON value (or in a raw
 * text body that is not JSON), deduped, at most `max`.
 * @returns {string[]}
 */
function parseRanges(input, { max = MAX_PREFIXES_PER_SOURCE } = {}) {
  let data = input;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      data = data.split(/[\s,;"'[\]{}]+/);
    }
  }
  const out = [];
  const seen = new Set();
  let budget = 500000;
  const visit = (v, depth) => {
    if (out.length >= max || budget-- <= 0 || depth > 16) return;
    if (typeof v === 'string') {
      const cidr = toCidr(v);
      if (cidr && !seen.has(cidr)) {
        seen.add(cidr);
        out.push(cidr);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        visit(item, depth + 1);
        if (out.length >= max) return;
      }
      return;
    }
    if (v && typeof v === 'object') {
      for (const key of Object.keys(v)) {
        visit(v[key], depth + 1);
        if (out.length >= max) return;
      }
    }
  };
  visit(data, 0);
  return out;
}

// ─── in-memory state ──────────────────────────────────────────────────────

// source id -> { list: BlockList, count, fetchedAt }
const state = new Map();

function setRanges(id, prefixes, fetchedAt = null) {
  const { list, count } = blockListOf(prefixes);
  if (!count) return 0;
  state.set(id, { list, count, fetchedAt: fetchedAt ? new Date(fetchedAt) : null });
  return count;
}

/**
 * @param {object|string} bot a catalog bot entry or its id
 * @param {string} ip the address picked by pickIp
 * @returns {'verified'|'unverified'|'unknown'}
 */
function verify(bot, ip) {
  const entry = typeof bot === 'string' ? botById(bot) : bot;
  const addr = normalizeIp(ip);
  if (!addr || isPrivateIp(addr) || isCloudflareIp(addr)) return 'unknown';
  const sources = entry && Array.isArray(entry.ipSources) ? entry.ipSources : [];
  if (!sources.length) return 'unknown';
  const family = familyName(net.isIP(addr));
  let loaded = false;
  for (const id of sources) {
    const s = state.get(id);
    if (!s || !s.count) continue;
    loaded = true;
    if (s.list.check(addr, family)) return 'verified';
  }
  return loaded ? 'unverified' : 'unknown';
}

/**
 * verify() for one reported hit ({ ip, cfip, xff, source }), with the address
 * pickAddress() chooses. A picked X-Forwarded-For hop that is outside the
 * bot's ranges while an address further left is inside them answers
 * 'unknown', not 'unverified': the hop may be a CDN in front of the site's own
 * load balancer (CloudFront, Fastly...), which would show every real bot as a
 * possible fake. A left entry is never trusted enough to answer 'verified'.
 * @returns {'verified'|'unverified'|'unknown'}
 */
function verifyHit(bot, hit = {}) {
  const pick = pickAddress(hit);
  const verdict = verify(bot, pick.ip);
  if (verdict !== 'unverified' || !pick.left.length) return verdict;
  return pick.left.some((addr) => verify(bot, addr) === 'verified') ? 'unknown' : 'unverified';
}

// ─── fetching ─────────────────────────────────────────────────────────────

let fetchImpl = null;

function refreshDisabled() {
  return String(process.env.AI_VISITS_IP_REFRESH || '').trim().toLowerCase() === 'off';
}

/** id -> { url, allowHttp } (overrides only outside production). */
function sourceUrls() {
  const out = {};
  for (const [id, url] of Object.entries(IP_SOURCES)) out[id] = { url, allowHttp: false };
  const raw = process.env.AI_VISITS_IP_SOURCE_OVERRIDES;
  if (raw && process.env.NODE_ENV !== 'production') {
    try {
      const overrides = JSON.parse(raw);
      for (const [id, url] of Object.entries(overrides || {})) {
        if (Object.prototype.hasOwnProperty.call(out, id) && typeof url === 'string') out[id] = { url, allowHttp: true };
      }
    } catch {
      console.error('[aiVisits] AI_VISITS_IP_SOURCE_OVERRIDES is not valid JSON; using the published URLs');
    }
  }
  return out;
}

async function readCapped(res) {
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new Error('the file is larger than 2 MB');
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw new Error('the file is larger than 2 MB');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new Error('the file is larger than 2 MB');
  return text;
}

async function fetchSource({ url, allowHttp }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('the URL is not valid');
  }
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) throw new Error('only https URLs are fetched');
  const doFetch = fetchImpl || globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await doFetch(parsed.href, {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: { accept: 'application/json, text/plain;q=0.5', 'user-agent': FETCH_USER_AGENT },
      });
    } catch (err) {
      throw new Error(ctrl.signal.aborted ? 'timed out after 10 s' : `fetch failed (${(err && err.message) || 'network error'})`);
    }
    if (!res || !res.ok) throw new Error(`answered HTTP ${res ? res.status : 'nothing'}`);
    if (!allowHttp && typeof res.url === 'string' && res.url && !res.url.startsWith('https:')) {
      throw new Error('redirected away from https');
    }
    return await readCapped(res);
  } finally {
    clearTimeout(timer);
  }
}

function connected() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function rangeModel() {
  return mongoose.models.AiVisitIpRange || require('../../models/AiVisitIpRange');
}

async function saveSuccess(id, url, prefixes, now) {
  if (!connected()) return;
  await rangeModel().updateOne(
    { _id: id },
    { $set: { url, prefixes, count: prefixes.length, fetchedAt: now, ok: true, error: null } },
    { upsert: true }
  );
}

async function saveFailure(id, url, message) {
  if (!connected()) return;
  // The last good prefixes stay: only the status changes.
  await rangeModel().updateOne(
    { _id: id },
    { $set: { url, ok: false, error: String(message || 'failed').slice(0, 300) }, $setOnInsert: { prefixes: [], count: 0, fetchedAt: null } },
    { upsert: true }
  );
}

async function refreshOne(id, source, now) {
  try {
    const text = await fetchSource(source);
    const prefixes = parseRanges(text);
    if (!prefixes.length) throw new Error('no IP ranges in the file');
    setRanges(id, prefixes, now);
    await saveSuccess(id, source.url, prefixes, now);
    return { id, ok: true, count: prefixes.length };
  } catch (err) {
    const message = (err && err.message) || 'failed';
    try {
      await saveFailure(id, source.url, message);
    } catch (e) {
      console.error(`[aiVisits] could not save the IP range status of ${id}:`, e.message);
    }
    return { id, ok: false, error: message };
  }
}

let refreshing = null;

/**
 * Fetch every operator file (4 at a time). A file that fails keeps its last
 * good copy (in memory and in AiVisitIpRange). One run at a time per process.
 * @returns {Promise<{ total: number, ok: number, failed: number, failures: { id: string, error: string }[], skipped?: boolean }>}
 */
function refreshAll({ now = new Date() } = {}) {
  if (refreshDisabled()) return Promise.resolve({ skipped: true, total: 0, ok: 0, failed: 0, failures: [] });
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const entries = Object.entries(sourceUrls());
    const results = [];
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const [id, source] = entries[next++];
        results.push(await refreshOne(id, source, now));
      }
    };
    await Promise.all(Array.from({ length: Math.min(REFRESH_CONCURRENCY, entries.length) }, worker));
    const failures = results.filter((r) => !r.ok).map((r) => ({ id: r.id, error: r.error }));
    return { total: results.length, ok: results.length - failures.length, failed: failures.length, failures };
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/**
 * Load the last good copies from AiVisitIpRange into memory (boot).
 * @returns {Promise<{ loaded: number, missing: number, lastAttemptAt: Date|null }>}
 */
async function loadFromDb() {
  const rows = await rangeModel().find({}).select('prefixes fetchedAt updatedAt').lean();
  const known = new Set(Object.keys(IP_SOURCES));
  let loaded = 0;
  let lastAttemptAt = null;
  const seen = new Set();
  for (const row of rows) {
    if (!known.has(row._id)) continue;
    seen.add(row._id);
    const at = row.updatedAt ? new Date(row.updatedAt) : null;
    if (at && (!lastAttemptAt || at > lastAttemptAt)) lastAttemptAt = at;
    if (Array.isArray(row.prefixes) && row.prefixes.length && setRanges(row._id, row.prefixes, row.fetchedAt)) loaded += 1;
  }
  return { loaded, missing: known.size - seen.size, lastAttemptAt };
}

/** True when the stored copies need a refresh (never tried, a new source, or older than 24 h). */
function isStale(info, now = Date.now()) {
  if (!info || !info.lastAttemptAt || info.missing > 0) return true;
  return now - new Date(info.lastAttemptAt).getTime() > STALE_AFTER_MS;
}

/** What is loaded (for diagnostics and tests). */
function status() {
  const out = {};
  for (const id of Object.keys(IP_SOURCES)) {
    const s = state.get(id);
    out[id] = s ? { count: s.count, fetchedAt: s.fetchedAt } : { count: 0, fetchedAt: null };
  }
  return out;
}

// ─── test seams ───────────────────────────────────────────────────────────

/** Replace fetch (tests). null restores the global fetch. */
function _setFetch(fn) {
  fetchImpl = typeof fn === 'function' ? fn : null;
}

/** Load prefixes for one source directly (tests). */
function _setRanges(id, prefixes, fetchedAt = new Date()) {
  return setRanges(id, prefixes, fetchedAt);
}

function _reset() {
  state.clear();
  fetchImpl = null;
  refreshing = null;
}

module.exports = {
  verify,
  verifyHit,
  pickIp,
  pickAddress,
  capXff,
  XFF_MAX_CHARS,
  isCloudflareIp,
  isPrivateIp,
  normalizeIp,
  parseRanges,
  refreshAll,
  loadFromDb,
  isStale,
  status,
  sourceUrls,
  MAX_PREFIXES_PER_SOURCE,
  MAX_BODY_BYTES,
  FETCH_TIMEOUT_MS,
  STALE_AFTER_MS,
  CLOUDFLARE_V4,
  CLOUDFLARE_V6,
  _setFetch,
  _setRanges,
  _reset,
};
