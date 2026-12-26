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
 * short gap between starts, PER_ADDRESS at once to one server (many names can
 * point to it), VISITOR_PER_ADDRESS of them for one visitor, and MAX_OUTBOUND
 * at once in this process, PER_VISITOR of them for one visitor. Free slots go
 * to the visitors in turn, and waiting for one does not use up the time that
 * the website has to answer. One host and one server also have a daily limit,
 * and one visitor gets a share of a host's day. A request that is still
 * waiting when the call's deadline passes fails with TIMEOUT and `notStarted`
 * (its fetch unit is given back).
 *
 * PUBLIC_FETCH_REFUSED_HOSTS: names and addresses we never open, separated by
 * commas, for a site owner who asks us to stay away. A name covers its
 * subdomains. Read on every request, like PUBLIC_FETCH_HOST_PER_DAY and
 * PUBLIC_FETCH_ADDRESS_PER_DAY, which replace the two daily limits. Raise the
 * second one together with PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const { setMaxListeners } = require('events');
const { Transform } = require('stream');
const zlib = require('zlib');
const dnsp = require('dns').promises;
const { resolveAllowedAddresses, pinnedLookup } = require('../ssrfGuard');
const { PublicFetchError, toFetchError, MESSAGES, TEXT } = require('./errors');
const { userAgentFor } = require('./agents');
const { Turns } = require('./turns');

const LIMITS = Object.freeze({
  MAX_REDIRECTS: 8,
  URL_TIMEOUT_MS: 12_000,
  CALL_DEADLINE_MS: 22_000,
  MAX_BODY_BYTES: 3 * 1024 * 1024,
  MIN_RAW_BYTES: 1024 * 1024,
  PER_HOST: 3,
  HOST_GAP_MS: 120,
  PER_ADDRESS: 20, // a hosting platform has thousands of sites on one address. PER_HOST protects a single site.
  VISITOR_PER_ADDRESS: 3,
  MAX_OUTBOUND: 40,
  PER_VISITOR: 10,
  HOST_PER_DAY: 10_000,
  VISITOR_SHARE_OF_HOST: 0.15, // of HOST_PER_DAY, so a few visitors cannot close a website for all others
  ADDRESS_PER_DAY: 40_000, // shared hosting, shop systems and CDNs: many honest sites on one address
  SAME_HOST_VISITS: 2,
  MAX_URL_CHARS: 2048,
  MAX_LOCATION_CHARS: 4096,
  MAX_HEADER_BYTES: 64 * 1024,
  DNS_CACHE_MS: 30_000,
  CONNECT_TRY_MS: 2000,
});

const ACCEPT_PAGE = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

/**
 * Our own DNS questions. dns.lookup would run on Node's small shared thread
 * pool, where a few dead names keep every other lookup of the app waiting (AI
 * engines, payments, email). The name server of a site that few people visit
 * may take seconds for the first answer, so we ask four times. Measured: after
 * a few fast answers the first tries last about 1 s each, whatever `timeout`
 * says, and four of them 5 s. ssrfGuard stops waiting after 5 s anyway. Only a
 * request that holds a slot asks, so few names are open at a time. Never call
 * cancel() on it: it would end the questions of other visitors too.
 */
const dnsResolver = new dnsp.Resolver({ timeout: 1000, tries: 4 });
const IPV6_WAIT_MS = 300;
const SERVER_FAILED = /^(?:ETIMEOUT|ESERVFAIL|EREFUSED|ECONNREFUSED)$/;

/**
 * The way out when our own questions reach no name server at all (a network
 * set-up we did not foresee): the lookup of the system for a minute, then we
 * try again. One at a time, because it uses the thread pool named above, and
 * two slow names there stop every other lookup of the app. A name that waited
 * longer than ssrfGuard listens is dropped. A visitor's own names never lead
 * here: a name that every name server can answer for has to fail as well. Once
 * a server has answered anything, a time limit is the fault of that one name.
 */
const SYSTEM_MS = 60_000;
const KNOWN_NAME = 'example.com';
const NO_SERVER = /^(?:ETIMEOUT|ECONNREFUSED)$/;
const system = { until: 0, heard: false, line: Promise.resolve(), waitMs: 5000, probe: null };
const noAnswer = () => Object.assign(new Error('DNS resolution timed out'), { code: 'SSRF_DNS' });
function systemLookup(host) {
  const askedAt = Date.now();
  const answer = system.line.then(() => {
    if (Date.now() - askedAt >= system.waitMs) throw noAnswer();
    return dnsp.lookup(host, { all: true });
  });
  system.line = answer.catch(() => {});
  return answer.catch((err) => { throw err.code === 'EAI_AGAIN' ? noAnswer() : err; });
}
/** Does any name server answer? "No such name" is an answer too. */
function anyServer() {
  system.probe ??= dnsResolver.resolve4(KNOWN_NAME).then(() => true, (err) => !NO_SERVER.test(err.code)).then((yes) => {
    system.probe = null;
    system.heard ||= yes;
    return yes;
  });
  return system.probe;
}

async function resolveHost(host) {
  if (Date.now() < system.until) return systemLookup(host);
  const known = system.heard ? null : anyServer(); // at the same time, so that nobody waits twice
  const found = { 4: [], 6: [] };
  const failed = [];
  const ask = (family, question) => question.then((list) => { found[family] = list.map((address) => ({ address, family })); }, (err) => { failed.push(err); });
  const v6 = ask(6, dnsResolver.resolve6(host));
  await ask(4, dnsResolver.resolve4(host));
  if (found[4].length) {
    // One kind of address is enough: a question about IPv6 that nobody answers must not stop the check.
    let timeout;
    await Promise.race([v6, new Promise((resolve) => { timeout = setTimeout(resolve, IPV6_WAIT_MS); })]);
    clearTimeout(timeout);
  } else {
    await v6;
  }
  const all = [...found[4], ...found[6]];
  if (all.length) { system.heard = true; return all; }
  if (failed.some((e) => !NO_SERVER.test(e.code))) system.heard = true;
  else if ((!system.heard || failed.every((e) => e.code === 'ECONNREFUSED')) && !(await (known || anyServer()))) {
    if (Date.now() >= system.until) console.warn('[publicFetch] no name server answers our own questions, using the lookup of the system for a minute');
    system.until = Date.now() + SYSTEM_MS;
    return systemLookup(host);
  }
  // ENOTFOUND is an answer: there is no such name. Without it, a server that failed is no reason to look for typos.
  const lost = !failed.some((e) => e.code === 'ENOTFOUND') && failed.some((e) => SERVER_FAILED.test(e.code));
  throw lost ? noAnswer() : failed[0] || new Error('no address');
}

const realDeps = Object.freeze({
  resolver: resolveHost,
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

/** Did the owner of this host or address ask us to stay away? */
function isRefused(name) {
  const list = String(process.env.PUBLIC_FETCH_REFUSED_HOSTS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  const host = name.toLowerCase().replace(/\.$/, '');
  return list.some((one) => host === one || host.endsWith(`.${one}`));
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
  if (isRefused(bare)) throw new PublicFetchError('BAD_URL', TEXT.NOT_ALLOWED);
  u.hash = '';
  return u;
}

const MAX_ADDRESSES = 8;
async function allowedAddresses(url) {
  const { addresses } = await resolveAllowedAddresses(url.href, { resolver: cachedResolver });
  if (addresses.some((a) => isReservedIp(a.address))) throw new PublicFetchError('PRIVATE');
  if (addresses.some((a) => isRefused(a.address))) throw new PublicFetchError('BAD_URL', TEXT.NOT_ALLOWED);
  // Every address is checked, but a name with thousands of them must not fill the daily counters.
  return addresses.slice(0, MAX_ADDRESSES);
}

// ─── Queues ─────────────────────────────────────────────────────────────────

const notStarted = () => new PublicFetchError('TIMEOUT', TEXT.NOT_STARTED, { notStarted: true });

/**
 * Waits in `line` until somebody calls the item we push. `signal` gives up.
 * @param {() => void} [o.onLeave] called when we gave up and the line moved
 */
function waitIn(line, visitor, signal, start, onLeave = () => {}) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(notStarted()); return; } // its event will not come again
    const entry = () => { signal.removeEventListener('abort', giveUp); resolve(start()); };
    const giveUp = () => { line.remove(visitor, entry); onLeave(); reject(notStarted()); };
    signal.addEventListener('abort', giveUp, { once: true });
    line.push(visitor, entry);
  });
}

const once = (fn) => { let done = false; return () => { if (!done) { done = true; fn(); } }; };

const hostQueues = new Map(); // host -> { active, waiting: Turns, lastStart, timer }
let outbound = 0;
const outboundOf = new Map(); // visitor -> slots in use
const outboundWaiting = new Turns();

/** '' is our own work without a visitor: only the limit for the process counts. */
const mayStart = (visitor) => outbound < LIMITS.MAX_OUTBOUND && (visitor === '' || (outboundOf.get(visitor) || 0) < LIMITS.PER_VISITOR);

function startOutbound(visitor) {
  outbound += 1;
  outboundOf.set(visitor, (outboundOf.get(visitor) || 0) + 1);
  return once(() => {
    outbound -= 1;
    const left = outboundOf.get(visitor) - 1;
    if (left) outboundOf.set(visitor, left);
    else outboundOf.delete(visitor);
    const next = outboundWaiting.shift(mayStart);
    if (next) next();
  });
}

/** Wait for a slot; `signal` gives up. Resolves with a release function. */
async function takeOutbound(visitor, signal) {
  if (mayStart(visitor)) return startOutbound(visitor);
  return waitIn(outboundWaiting, visitor, signal, () => startOutbound(visitor));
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

function takeHost(host, visitor, signal) {
  let q = hostQueues.get(host);
  if (!q) { q = { active: 0, waiting: new Turns(), lastStart: 0, timer: null }; hostQueues.set(host, q); }
  const taken = waitIn(q.waiting, visitor, signal, () => once(() => { q.active -= 1; pumpHost(host); }), () => pumpHost(host));
  pumpHost(host);
  return taken;
}

async function takeSlots(host, visitor, signal) {
  if (signal.aborted) throw notStarted();
  const releaseHost = await takeHost(host, visitor, signal);
  try {
    const releaseOutbound = await takeOutbound(visitor, signal);
    return () => { releaseOutbound(); releaseHost(); };
  } catch (err) {
    releaseHost();
    throw err;
  }
}

/**
 * One server, whatever names point to it. A name may have several addresses
 * and the socket may try each of them, so a request counts for all. Who waits,
 * waits in the line of one address that is full for them.
 */
const servers = new Map(); // address -> { busy, of: visitor -> requests now, waiting: Turns }

/** '' is our own work without a visitor: only the limit for everybody counts. */
function hasRoom(address, visitor) {
  const s = servers.get(address);
  return !s || (s.busy < LIMITS.PER_ADDRESS && (visitor === '' || (s.of.get(visitor) || 0) < LIMITS.VISITOR_PER_ADDRESS));
}

function startAddress(list, visitor) {
  for (const a of list) {
    if (!servers.has(a)) servers.set(a, { busy: 0, of: new Map(), waiting: new Turns() });
    const s = servers.get(a);
    s.busy += 1;
    s.of.set(visitor, (s.of.get(visitor) || 0) + 1);
  }
  return once(() => {
    for (const a of list) {
      const s = servers.get(a);
      s.busy -= 1;
      const left = s.of.get(visitor) - 1;
      if (left) s.of.set(visitor, left);
      else s.of.delete(visitor);
    }
    for (const a of list) {
      const s = servers.get(a);
      // Each of them starts, or goes to the line of another address that is full. A line of an address that is free is empty.
      for (let next = s.waiting.shift((v) => hasRoom(a, v)); next; next = s.waiting.shift((v) => hasRoom(a, v))) next();
      if (!s.busy) servers.delete(a);
    }
  });
}

/** Resolves with a release function. null: this server is busy, and `wait` is not set. */
function takeAddress(addresses, visitor, signal, { wait = false } = {}) {
  const list = addresses.map((a) => a.address);
  const full = () => list.find((a) => !hasRoom(a, visitor));
  if (!full()) return startAddress(list, visitor);
  if (!wait) return null;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(notStarted()); return; }
    let line;
    const giveUp = () => { line.remove(visitor, tryNow); reject(notStarted()); };
    const tryNow = () => {
      const busy = full();
      if (busy) { line = servers.get(busy).waiting; line.push(visitor, tryNow); return; }
      signal.removeEventListener('abort', giveUp);
      resolve(startAddress(list, visitor));
    };
    signal.addEventListener('abort', giveUp, { once: true });
    tryNow();
  });
}

const dailyMax = (raw, fallback) => (Number(raw) > 0 ? Number(raw) : fallback);

/** Requests per host and per server today (UTC), in this process. Nobody can use us to wear one site out. */
const targets = { day: '', hosts: new Map(), servers: new Map(), visitors: new Map() };
const TARGETS_KEPT = 50_000;

function countTarget(host, addresses, visitor) {
  const day = new Date(deps.now()).toISOString().slice(0, 10);
  if (targets.day !== day) { targets.day = day; targets.hosts.clear(); targets.servers.clear(); targets.visitors.clear(); }
  const perHost = dailyMax(process.env.PUBLIC_FETCH_HOST_PER_DAY, LIMITS.HOST_PER_DAY);
  const perAddress = dailyMax(process.env.PUBLIC_FETCH_ADDRESS_PER_DAY, LIMITS.ADDRESS_PER_DAY);
  const asked = [[targets.hosts, host, perHost], ...addresses.map((a) => [targets.servers, a.address, perAddress])];
  if (visitor !== '') asked.push([targets.visitors, `${visitor} ${host}`, Math.ceil(perHost * LIMITS.VISITOR_SHARE_OF_HOST)]);
  const over = asked.find(([map, key, max]) => (map.get(key) || 0) >= max);
  if (over) throw new PublicFetchError('TIMEOUT', over[0] === targets.visitors ? TEXT.YOUR_SHARE_TODAY : TEXT.ENOUGH_TODAY, { notStarted: true });
  for (const [map, key] of asked) {
    const n = (map.get(key) || 0) + 1;
    map.delete(key); // the ones asked for most recently stay
    map.set(key, n);
    if (map.size > TARGETS_KEPT) map.delete(map.keys().next().value);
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
      // Node gives each address except the last 250 ms to connect. Far away, or after a lost packet, that is too short.
      autoSelectFamilyAttemptTimeout: LIMITS.CONNECT_TRY_MS,
      maxHeaderSize: LIMITS.MAX_HEADER_BYTES,
      signal,
      ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
    }, resolve);
    req.on('error', reject);
    // "101 Switching Protocols" gives neither an answer nor an error. After an answer, these two change nothing.
    req.on('upgrade', (res, socket) => { socket.destroy(); reject(new PublicFetchError('NETWORK')); });
    req.on('close', () => reject(new PublicFetchError('NETWORK')));
    req.end();
  });
}

const ABORT_GRACE_MS = 1000;

/**
 * `work`, or the reason of `signal` a moment after it aborts. Everything we
 * wait for ends by itself on abort. This is the net below it: a hop that hangs
 * for a reason we did not think of must still give its slot back.
 */
async function endsWith(signal, work) {
  let timeout;
  let onAbort;
  const late = new Promise((resolve, reject) => {
    onAbort = () => { timeout = setTimeout(() => reject(signal.reason), ABORT_GRACE_MS); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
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

/** Passes a compressed body on and ends it after `max` bytes. Some gzip bodies never give a decoded byte. */
function rawMeter(max) {
  let bytes = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > max) done(new PublicFetchError('TOO_LARGE'));
      else done(null, chunk);
    },
  });
}

/**
 * The decoded body, cut at `maxBytes` (never an error for a long body). The
 * cap counts decoded bytes, so a small compressed answer cannot unpack into a
 * huge one. The compressed bytes have the same cap, but at least 1 MB. A
 * connection that breaks after some data keeps what arrived.
 * @param {object} [o]
 * @param {(chunk: Buffer) => void|boolean|Promise<void|boolean>} [o.onChunk] take the body piece by piece instead of keeping it
 *   (sitemaps). We wait for it, and false ends the read.
 * @param {boolean} [o.sniffGzip] also unpack a body that is itself a .gz file
 * @param {boolean} [o.keepPartial] when time runs out, keep what arrived
 */
async function readBody(res, maxBytes, signal, { onChunk = null, sniffGzip = false, keepPartial = false } = {}) {
  const encoding = headerText(res, 'content-encoding').toLowerCase();
  const opened = [res];
  let stream = res;
  const pipe = (next) => {
    stream.on('error', (err) => next.destroy(err));
    opened.push(next);
    stream = stream.pipe(next);
  };
  const through = (decoder) => {
    if (opened.length === 1) pipe(rawMeter(Math.max(maxBytes, LIMITS.MIN_RAW_BYTES)));
    pipe(decoder);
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
      else if ((await onChunk(piece)) === false) { out.truncated = true; break; }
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

/**
 * A signal that aborts after `ms` with a TIMEOUT error, or when `parent` does.
 * The time does not run between pause() and resume(). used(): the time that
 * did run. Call stop() when done.
 */
function timer(ms, parent) {
  const c = new AbortController();
  setMaxListeners(0, c.signal); // a list of 25 addresses waits on this one signal
  let before = 0;
  let since = 0;
  let t = null;
  const used = () => before + (t ? Date.now() - since : 0);
  const pause = () => { before = used(); clearTimeout(t); t = null; };
  const resume = () => {
    if (t) return;
    since = Date.now();
    t = setTimeout(() => c.abort(new PublicFetchError('TIMEOUT')), Math.max(0, ms - before));
  };
  const onParent = () => c.abort(parent.reason || new PublicFetchError('TIMEOUT'));
  if (parent) {
    if (parent.aborted) onParent();
    else parent.addEventListener('abort', onParent, { once: true });
  }
  resume();
  return { signal: c.signal, pause, resume, used, stop: () => { pause(); if (parent) parent.removeEventListener('abort', onParent); } };
}

/**
 * @param {string} rawUrl
 * @param {object} [o]
 * @param {string} [o.as] user agent id (agents.js)
 * @param {string} [o.accept]
 * @param {number} [o.maxBytes]
 * @param {number} [o.timeoutMs] for this URL, all its hops together. Waiting in line does not count, nor does `beforeHop`
 * @param {number} [o.maxRedirects]
 * @param {AbortSignal} [o.signal] the call's deadline, or the visitor left
 * @param {string} [o.visitor] who asked (publicFetchGuard): their share of the slots
 * @param {{ left: number }} [o.budget] requests that the whole call may still send
 * @param {(url: URL, signal: AbortSignal) => Promise<void>} [o.beforeHop] may throw a PublicFetchError (robots.txt)
 * @param {(res: { status: number, contentType: string, headers: object }) => boolean} [o.wantBody] false skips the body
 * @param {(res: object) => object} [o.bodyOptions] readBody options, asked for once the final answer starts
 * @returns {Promise<{ requestedUrl: string, finalUrl: string, status: number, hops: { url: string, status: number, location: string|null }[],
 *   error: PublicFetchError|null, headers: object, headersDistinct: object, contentType: string, body: Buffer, bytes: number, truncated: boolean, gzipped: boolean, ms: number }>}
 */
async function fetchUrl(rawUrl, {
  as = 'bot', accept = ACCEPT_PAGE, maxBytes = LIMITS.MAX_BODY_BYTES, timeoutMs = LIMITS.URL_TIMEOUT_MS, maxRedirects = LIMITS.MAX_REDIRECTS,
  signal: parent = null, visitor = '', budget = null, beforeHop = null, wantBody = null, bodyOptions = null,
} = {}) {
  const out = {
    requestedUrl: String(rawUrl == null ? '' : rawUrl), finalUrl: String(rawUrl == null ? '' : rawUrl), status: 0, hops: [], error: null,
    headers: {}, headersDistinct: {}, contentType: '', body: Buffer.alloc(0), bytes: 0, truncated: false, gzipped: false, ms: 0,
  };
  const userAgent = userAgentFor(as);
  // The URL's own 12 s run only while we wait for the website, not while we wait in line behind other visitors.
  const clock = timer(timeoutMs, parent);
  clock.pause();
  const { signal } = clock;
  let slot = null; // { host, release }: kept while redirects stay on one host, so a chain does not queue again
  let releaseAddress = null;
  try {
    let url = checkUrl(rawUrl);
    out.finalUrl = url.href;
    const seen = new Set();
    const visits = new Map([[url.hostname, 1]]); // host -> how often the redirects came to it from another one
    for (;;) {
      seen.add(url.href);
      // robots.txt of the next hop needs a slot of its own: never wait for it while holding one.
      if (slot && (beforeHop || slot.host !== url.hostname)) { slot.release(); slot = null; }
      if (beforeHop) await beforeHop(url, signal);
      if (!slot) slot = { host: url.hostname, release: await takeSlots(url.hostname, visitor, signal) };
      clock.resume();
      const addresses = await endsWith(signal, allowedAddresses(url));
      if (signal.aborted) throw signal.reason;
      releaseAddress = takeAddress(addresses, visitor, signal);
      if (!releaseAddress) {
        // The server is busy. Give the slots to requests that can start now, and stand in its line.
        clock.pause();
        slot.release();
        slot = null;
        releaseAddress = await takeAddress(addresses, visitor, signal, { wait: true });
        slot = { host: url.hostname, release: await takeSlots(url.hostname, visitor, signal) };
        clock.resume();
      }
      if (budget) {
        if (budget.left <= 0) throw new PublicFetchError('TOO_MANY_REDIRECTS');
        budget.left -= 1;
      }
      countTarget(url.hostname, addresses, visitor);
      const res = await endsWith(signal, requestOnce(url, addresses, { userAgent, accept, browser: as === 'browser', signal }));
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
          Object.assign(out, await endsWith(signal, readBody(res, maxBytes, signal, bodyOptions ? bodyOptions(out) : {})));
        } else {
          res.destroy();
        }
        break;
      }
      res.destroy();
      releaseAddress();
      clock.pause();
      let next = null;
      try { next = rawLocation.length <= LIMITS.MAX_LOCATION_CHARS ? new URL(decodeHeader(rawLocation), url) : null; } catch { /* reported below */ }
      out.hops.push({ url: url.href, status, location: next ? next.href : rawLocation.slice(0, 500) });
      if (!next) throw new PublicFetchError('BAD_URL', TEXT.BAD_REDIRECT);
      const target = redirectTarget(next);
      if (seen.has(target.href)) throw new PublicFetchError('TOO_MANY_REDIRECTS', TEXT.LOOP);
      if (out.hops.length > maxRedirects) throw new PublicFetchError('TOO_MANY_REDIRECTS');
      if (target.hostname !== url.hostname) {
        // Two sites that send us back and forth: one of them may not even know. A login page is one trip back.
        const n = (visits.get(target.hostname) || 0) + 1;
        if (n > LIMITS.SAME_HOST_VISITS) throw new PublicFetchError('TOO_MANY_REDIRECTS', TEXT.LOOP);
        visits.set(target.hostname, n);
      }
      url = target;
      out.finalUrl = url.href;
    }
  } catch (err) {
    const ended = signal.aborted && (!(err instanceof PublicFetchError) || err.code === 'NETWORK');
    out.error = toFetchError(ended ? signal.reason : err);
    // It started late and the whole call ended before its own time was up. The website may be fine.
    if (out.error.message === MESSAGES.TIMEOUT && parent && parent.aborted && clock.used() < timeoutMs) out.error = new PublicFetchError('TIMEOUT', TEXT.CUT_SHORT);
    // A redirect that waited too long for its next hop: the first request did leave, so it costs its unit.
    if (out.error.notStarted && out.hops.length) out.error = new PublicFetchError(out.error.code, out.error.message);
    if (out.error.code === 'REFUSED' && !out.hops.length && out.finalUrl.startsWith('https:')) out.error = new PublicFetchError('REFUSED', TEXT.REFUSED_HTTPS);
    if (out.error.code === 'PRIVATE' && out.hops.length) out.error = new PublicFetchError('PRIVATE', TEXT.PRIVATE_REDIRECT);
  } finally {
    clock.stop();
    if (releaseAddress) releaseAddress();
    if (slot) slot.release();
  }
  out.ms = clock.used();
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
    if (err.code === 'PRIVATE' || err.message === TEXT.NOT_ALLOWED) throw err;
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
  _busy: () => ({ visitors: outboundOf.size, addresses: servers.size, addressWaiting: [...servers.values()].reduce((n, s) => n + s.waiting.length, 0) }),
  _targets: targets,
  _dnsResolver: dnsResolver,
  _dnsSystem: system,
};
