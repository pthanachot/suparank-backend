'use strict';

/**
 * One safe GET for a stranger's URL (free tools, /api/public/tools/*).
 *
 *   fetchUrl(url, opts) -> never throws. Follows redirects by hand and records
 *   every hop. Each hop: http(s) only, ports 80 and 443 only, no credentials,
 *   the host resolved once, every address checked, and the socket pinned to
 *   those addresses (services/ssrfGuard), so DNS rebinding and a redirect to a
 *   private address both end in a PRIVATE error.
 *
 * Politeness and load: at most PER_HOST requests at once to one host with a
 * short gap between starts, and MAX_OUTBOUND at once in this process, across
 * all visitors. A request that is still waiting when the call's deadline
 * passes fails with TIMEOUT and `notStarted` (its fetch unit is given back).
 */
const http = require('http');
const https = require('https');
const net = require('net');
const { setMaxListeners } = require('events');
const zlib = require('zlib');
const dnsp = require('dns').promises;
const { resolveAllowedAddresses, pinnedLookup } = require('../ssrfGuard');
const { PublicFetchError, toFetchError, TEXT } = require('./errors');
const { userAgentFor } = require('./agents');

const LIMITS = Object.freeze({
  MAX_REDIRECTS: 8,
  URL_TIMEOUT_MS: 12_000,
  CALL_DEADLINE_MS: 22_000,
  MAX_BODY_BYTES: 3 * 1024 * 1024,
  PER_HOST: 3,
  HOST_GAP_MS: 120,
  MAX_OUTBOUND: 40,
  MAX_URL_CHARS: 2048,
  MAX_LOCATION_CHARS: 4096,
  MAX_HEADER_BYTES: 64 * 1024,
  DNS_CACHE_MS: 30_000,
});

const ACCEPT_PAGE = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

const realDeps = Object.freeze({
  resolver: (host) => dnsp.lookup(host, { all: true }),
  httpRequest: null, // (options, onResponse) => ClientRequest, for tests
  now: () => Date.now(),
  hostGapMs: LIMITS.HOST_GAP_MS,
});
let deps = { ...realDeps };

// ─── Addresses ──────────────────────────────────────────────────────────────

/**
 * Ranges the shared guard leaves alone but that no public website lives on:
 * protocol assignments, benchmark networks, and IPv6 forms that carry an IPv4
 * address inside (6to4, Teredo), which could lead back to a private one.
 */
function isReservedIp(address) {
  if (net.isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const h = String(address).toLowerCase();
  return /^2002:/.test(h) || /^2001:0{0,4}:/.test(h) || /^fe[c-f]/.test(h) || /^ff/.test(h) || /^64:ff9b:1:/.test(h);
}

/** A DNS answer is reused for 30 s, so a crawl of one host asks once. Every use is checked again. */
const dnsCache = new Map();
function cachedResolver(host) {
  const now = deps.now();
  const hit = dnsCache.get(host);
  if (hit && now - hit.at < LIMITS.DNS_CACHE_MS) return hit.answer;
  if (dnsCache.size >= 1000) dnsCache.clear();
  const answer = Promise.resolve().then(() => deps.resolver(host));
  dnsCache.set(host, { at: now, answer });
  answer.catch(() => { if (dnsCache.get(host)?.answer === answer) dnsCache.delete(host); });
  return answer;
}

/** The URL as we fetch it (no hash), or a PublicFetchError. No network. */
function checkUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > LIMITS.MAX_LOCATION_CHARS || /\s/.test(s)) throw new PublicFetchError('BAD_URL');
  let u;
  try { u = new URL(s); } catch { throw new PublicFetchError('BAD_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new PublicFetchError('BAD_URL');
  if (u.username || u.password) throw new PublicFetchError('BAD_URL', TEXT.LOGIN);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (port !== '80' && port !== '443') throw new PublicFetchError('BAD_URL', TEXT.PORT);
  const bare = u.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(bare) && !bare.replace(/\.$/, '').includes('.')) throw new PublicFetchError('PRIVATE');
  u.hash = '';
  return u;
}

async function allowedAddresses(url) {
  const { addresses } = await resolveAllowedAddresses(url.href, { resolver: cachedResolver });
  if (addresses.some((a) => isReservedIp(a.address))) throw new PublicFetchError('PRIVATE');
  return addresses;
}

// ─── Queues ─────────────────────────────────────────────────────────────────

const hostQueues = new Map(); // host -> { active, waiting: [], lastStart, timer }
let outbound = 0;
const outboundWaiting = [];

/** Wait for a slot; `signal` gives up. Resolves with a release function. */
function takeOutbound(signal) {
  return new Promise((resolve, reject) => {
    const start = () => {
      outbound += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        outbound -= 1;
        const next = outboundWaiting.shift();
        if (next) next();
      });
    };
    if (outbound < LIMITS.MAX_OUTBOUND) { start(); return; }
    const entry = () => { signal.removeEventListener('abort', giveUp); start(); };
    const giveUp = () => {
      const i = outboundWaiting.indexOf(entry);
      if (i >= 0) outboundWaiting.splice(i, 1);
      reject(new PublicFetchError('TIMEOUT', TEXT.NOT_STARTED, { notStarted: true }));
    };
    signal.addEventListener('abort', giveUp, { once: true });
    outboundWaiting.push(entry);
  });
}

function pumpHost(host) {
  const q = hostQueues.get(host);
  if (!q) return;
  if (!q.waiting.length) {
    if (!q.active && !q.timer) hostQueues.delete(host);
    return;
  }
  if (q.active >= LIMITS.PER_HOST || q.timer) return;
  const wait = q.lastStart + deps.hostGapMs - Date.now();
  if (wait > 0) {
    q.timer = setTimeout(() => { q.timer = null; pumpHost(host); }, wait);
    return;
  }
  q.lastStart = Date.now();
  q.active += 1;
  q.waiting.shift()();
  pumpHost(host);
}

function takeHost(host, signal) {
  return new Promise((resolve, reject) => {
    let q = hostQueues.get(host);
    if (!q) { q = { active: 0, waiting: [], lastStart: 0, timer: null }; hostQueues.set(host, q); }
    const entry = () => {
      signal.removeEventListener('abort', giveUp);
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        q.active -= 1;
        pumpHost(host);
      });
    };
    const giveUp = () => {
      const i = q.waiting.indexOf(entry);
      if (i >= 0) q.waiting.splice(i, 1);
      pumpHost(host);
      reject(new PublicFetchError('TIMEOUT', TEXT.NOT_STARTED, { notStarted: true }));
    };
    signal.addEventListener('abort', giveUp, { once: true });
    q.waiting.push(entry);
    pumpHost(host);
  });
}

async function takeSlots(host, signal) {
  if (signal.aborted) throw new PublicFetchError('TIMEOUT', TEXT.NOT_STARTED, { notStarted: true });
  const releaseHost = await takeHost(host, signal);
  try {
    const releaseOutbound = await takeOutbound(signal);
    return () => { releaseOutbound(); releaseHost(); };
  } catch (err) {
    releaseHost();
    throw err;
  }
}

// ─── One request ────────────────────────────────────────────────────────────

function requestOnce(url, addresses, { userAgent, accept, browser, signal }) {
  const isHttps = url.protocol === 'https:';
  const send = deps.httpRequest || (isHttps ? https.request : http.request);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const req = send({
      protocol: url.protocol,
      hostname: host,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Host: url.host,
        'User-Agent': userAgent,
        Accept: accept,
        ...(browser ? { 'Accept-Language': 'en-US,en;q=0.9' } : {}),
        'Accept-Encoding': 'gzip, deflate, br',
        // People check a page right after they fixed it: never an old copy.
        'Cache-Control': 'no-cache',
        Connection: 'close',
      },
      lookup: pinnedLookup(addresses),
      agent: false,
      maxHeaderSize: LIMITS.MAX_HEADER_BYTES,
      signal,
      ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

function headerText(res, name) {
  const v = res.headers ? res.headers[name] : undefined;
  return (Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v)).trim();
}

/** gzip, br and both kinds of "deflate" (with and without the zlib header). null: a coding we do not know. */
function decoderFor(encoding, firstByte) {
  // Z_SYNC_FLUSH: a body cut short still gives what it holds.
  const lenient = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
  if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.createGunzip(lenient);
  if (encoding === 'br') return zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
  if (encoding === 'deflate') return (firstByte & 0x0f) === 8 ? zlib.createInflate(lenient) : zlib.createInflateRaw(lenient);
  return null;
}

/** The first bytes of a stream, left in place for the next reader. null: it is empty. */
async function firstChunk(stream) {
  for (;;) {
    const chunk = stream.read();
    if (chunk) { stream.unshift(chunk); return chunk; }
    if (stream.readableEnded || stream.destroyed) return null;
    await new Promise((resolve, reject) => {
      const events = { readable: resolve, end: resolve, close: resolve, error: reject };
      const settle = (fn) => (v) => { for (const [e, h] of Object.entries(handlers)) stream.off(e, h); fn(v); };
      const handlers = Object.fromEntries(Object.entries(events).map(([e, fn]) => [e, settle(fn)]));
      for (const [e, h] of Object.entries(handlers)) stream.on(e, h);
    });
  }
}

const isGzip = (chunk) => !!chunk && chunk.length > 2 && chunk[0] === 0x1f && chunk[1] === 0x8b;

/**
 * The decoded body, cut at `maxBytes` (never an error for a long body). The
 * cap counts decoded bytes, so a small compressed answer cannot unpack into a
 * huge one. A connection that breaks after some data keeps what arrived.
 * @param {object} [o]
 * @param {(chunk: Buffer) => void} [o.onChunk] take the body piece by piece instead of keeping it (sitemaps)
 * @param {boolean} [o.sniffGzip] also unpack a body that is itself a .gz file
 * @param {boolean} [o.keepPartial] when time runs out, keep what arrived
 */
async function readBody(res, maxBytes, signal, { onChunk = null, sniffGzip = false, keepPartial = false } = {}) {
  const encoding = headerText(res, 'content-encoding').toLowerCase();
  const opened = [res];
  let stream = res;
  const through = (decoder) => {
    stream.on('error', (err) => decoder.destroy(err));
    opened.push(decoder);
    stream = stream.pipe(decoder);
  };
  const stop = () => { for (const x of opened) x.destroy(new Error('aborted')); };
  const chunks = [];
  const out = { body: Buffer.alloc(0), bytes: 0, truncated: false, gzipped: false };
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) throw signal.reason;
    if (encoding && encoding !== 'identity') {
      const first = await firstChunk(stream);
      if (!first) return out;
      const decoder = decoderFor(encoding, first[0]);
      if (!decoder) return { ...out, truncated: true }; // a coding we did not ask for
      through(decoder);
    }
    if (sniffGzip && isGzip(await firstChunk(stream))) {
      out.gzipped = true;
      through(decoderFor('gzip'));
    }
    for await (const chunk of stream) {
      const over = out.bytes + chunk.length > maxBytes;
      const piece = over ? chunk.subarray(0, maxBytes - out.bytes) : chunk;
      out.bytes += piece.length;
      if (!onChunk) chunks.push(piece);
      else if (onChunk(piece) === false) { out.truncated = true; break; }
      if (over) { out.truncated = true; break; }
    }
  } catch (err) {
    const late = signal.aborted;
    if (out.bytes === 0 || (late && !keepPartial)) throw late ? signal.reason : err;
    out.truncated = true;
  } finally {
    signal.removeEventListener('abort', stop);
    for (const x of opened) { x.on('error', () => {}); x.destroy(); }
  }
  out.body = Buffer.concat(chunks);
  return out;
}

// ─── The whole fetch ────────────────────────────────────────────────────────

/** A signal that aborts after `ms` with a TIMEOUT error, or when `parent` does. Call stop() when done. */
function timer(ms, parent) {
  const c = new AbortController();
  setMaxListeners(0, c.signal); // a list of 25 addresses waits on this one signal
  const t = setTimeout(() => c.abort(new PublicFetchError('TIMEOUT')), Math.max(0, ms));
  const onParent = () => c.abort(parent.reason || new PublicFetchError('TIMEOUT'));
  if (parent) {
    if (parent.aborted) onParent();
    else parent.addEventListener('abort', onParent, { once: true });
  }
  return { signal: c.signal, stop: () => { clearTimeout(t); if (parent) parent.removeEventListener('abort', onParent); } };
}

/**
 * @param {string} rawUrl
 * @param {object} [o]
 * @param {string} [o.as] user agent id (agents.js)
 * @param {string} [o.accept]
 * @param {number} [o.maxBytes]
 * @param {number} [o.timeoutMs] for this URL, all its hops together, once it starts
 * @param {number} [o.maxRedirects]
 * @param {AbortSignal} [o.signal] the call's deadline, or the visitor left
 * @param {(url: URL, signal: AbortSignal) => Promise<void>} [o.beforeHop] may throw a PublicFetchError (robots.txt)
 * @param {(res: { status: number, contentType: string, headers: object }) => boolean} [o.wantBody] false skips the body
 * @param {(res: object) => object} [o.bodyOptions] readBody options, asked for once the final answer starts
 * @returns {Promise<{ requestedUrl: string, finalUrl: string, status: number, hops: { url: string, status: number, location: string|null }[],
 *   error: PublicFetchError|null, headers: object, headersDistinct: object, contentType: string, body: Buffer, bytes: number, truncated: boolean, gzipped: boolean, ms: number }>}
 */
async function fetchUrl(rawUrl, {
  as = 'bot', accept = ACCEPT_PAGE, maxBytes = LIMITS.MAX_BODY_BYTES, timeoutMs = LIMITS.URL_TIMEOUT_MS, maxRedirects = LIMITS.MAX_REDIRECTS,
  signal: parent = null, beforeHop = null, wantBody = null, bodyOptions = null,
} = {}) {
  const out = {
    requestedUrl: String(rawUrl == null ? '' : rawUrl), finalUrl: String(rawUrl == null ? '' : rawUrl), status: 0, hops: [], error: null,
    headers: {}, headersDistinct: {}, contentType: '', body: Buffer.alloc(0), bytes: 0, truncated: false, gzipped: false, ms: 0,
  };
  const outer = parent || new AbortController().signal;
  const userAgent = userAgentFor(as);
  let clock = null; // the URL's own 12 s start with its first request, not while it waits in line
  let startedAt = 0;
  let slot = null; // { host, release }: kept while redirects stay on one host, so a chain does not queue again
  try {
    let url = checkUrl(rawUrl);
    out.finalUrl = url.href;
    const seen = new Set();
    for (;;) {
      seen.add(url.href);
      // robots.txt of the next hop needs a slot of its own: never wait for it while holding one.
      if (slot && (beforeHop || slot.host !== url.hostname)) { slot.release(); slot = null; }
      if (beforeHop) await beforeHop(url, clock ? clock.signal : outer);
      if (!slot) slot = { host: url.hostname, release: await takeSlots(url.hostname, clock ? clock.signal : outer) };
      if (!clock) { clock = timer(timeoutMs, outer); startedAt = Date.now(); }
      const { signal } = clock;
      const addresses = await allowedAddresses(url);
      if (signal.aborted) throw signal.reason;
      const res = await requestOnce(url, addresses, { userAgent, accept, browser: as === 'browser', signal });
      res.on('error', () => {}); // readBody adds its own; this one covers a skipped body
      const status = res.statusCode || 0;
      const rawLocation = [301, 302, 303, 307, 308].includes(status) ? headerText(res, 'location') : '';
      out.status = status;
      out.finalUrl = url.href;
      out.headers = res.headers || {};
      out.headersDistinct = res.headersDistinct || {};
      out.contentType = headerText(res, 'content-type');
      if (!rawLocation) {
        out.hops.push({ url: url.href, status, location: null });
        if (!wantBody || wantBody({ status, contentType: out.contentType, headers: out.headers })) {
          Object.assign(out, await readBody(res, maxBytes, signal, bodyOptions ? bodyOptions(out) : {}));
        } else {
          res.destroy();
        }
        break;
      }
      res.destroy();
      let next = null;
      try { next = rawLocation.length <= LIMITS.MAX_LOCATION_CHARS ? new URL(decodeHeader(rawLocation), url) : null; } catch { /* reported below */ }
      out.hops.push({ url: url.href, status, location: next ? next.href : rawLocation.slice(0, 500) });
      if (!next) throw new PublicFetchError('BAD_URL', TEXT.BAD_REDIRECT);
      const target = redirectTarget(next);
      if (seen.has(target.href)) throw new PublicFetchError('TOO_MANY_REDIRECTS', TEXT.LOOP);
      if (out.hops.length > maxRedirects) throw new PublicFetchError('TOO_MANY_REDIRECTS');
      url = target;
      out.finalUrl = url.href;
    }
  } catch (err) {
    out.error = toFetchError(clock && clock.signal.aborted && !(err instanceof PublicFetchError) ? clock.signal.reason : err);
    if (out.error.code === 'REFUSED' && !out.hops.length && out.finalUrl.startsWith('https:')) out.error = new PublicFetchError('REFUSED', TEXT.REFUSED_HTTPS);
    if (out.error.code === 'PRIVATE' && out.hops.length) out.error = new PublicFetchError('PRIVATE', TEXT.PRIVATE_REDIRECT);
  } finally {
    if (clock) clock.stop();
    if (slot) slot.release();
  }
  out.ms = startedAt ? Date.now() - startedAt : 0;
  return out;
}

/** Header bytes arrive as latin1. A Location or a Link with raw UTF-8 in it is read as UTF-8, like browsers do. */
function decodeHeader(value) {
  // eslint-disable-next-line no-control-regex
  if (!/[\x80-\xff]/.test(value) || /[^\x00-\xff]/.test(value)) return value;
  const text = Buffer.from(value, 'latin1').toString('utf8');
  return text.includes('\ufffd') ? value : text;
}

/** checkUrl for a redirect: a bad port or a login in it says that it is the redirect's fault. */
function redirectTarget(next) {
  try {
    return checkUrl(next.href);
  } catch (err) {
    if (err.code === 'PRIVATE') throw err;
    throw new PublicFetchError('BAD_URL', TEXT.BAD_REDIRECT);
  }
}

module.exports = {
  LIMITS,
  ACCEPT_PAGE,
  fetchUrl,
  checkUrl,
  timer,
  headerText,
  decodeHeader,
  isReservedIp,
  _setDeps: (over = {}) => { deps = { ...deps, ...over }; },
  _resetDeps: () => { deps = { ...realDeps }; dnsCache.clear(); },
  _resetDnsCache: () => dnsCache.clear(),
  _state: () => ({ outbound, waiting: outboundWaiting.length, hosts: hostQueues.size }),
};
