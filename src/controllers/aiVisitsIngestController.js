/**
 * AI Visits public ingest (aiv/SPEC.md section 5), mounted at
 * /api/public/ai-visits (routes/aiVisitsPublicRoutes.js) and published on the
 * app origin as /api/public-ai-visits through the frontend rewrite.
 *
 * UNAUTHENTICATED by design, so every route is cheap and fails closed:
 *  - POST /collect  server trackers, Authorization: Bearer aiv_sk_...
 *        202 { ok, accepted, ignored } | 200 { ok, site } (test: true)
 *        400 AIV_BAD_BODY | 401 AIV_BAD_KEY (also paused sites)
 *        413 (the body parser) | 429 AIV_RATE_LIMITED + Retry-After
 *        503 AIV_DISABLED (kill switch) | 503 AIV_UNAVAILABLE (database)
 *  - POST /b        the visitor tag's beacon (public key in the body). Always
 *        204, whatever happens: the browser ignores the answer.
 *  - GET  /t.js     the visitor tag (lane C's services/aiVisits/tagScript.js),
 *        503 when that file is missing.
 *  - GET  /patterns the tokens and hosts the WordPress plugin refreshes daily.
 *
 * Bodies arrive as a string (index.js mounts express.text for text/plain and
 * application/json, 64 KB) and are parsed and validated here, so the global
 * mongoSanitize never sees them and nothing from them is used as a Mongo key.
 *
 * Rate limits: the global /api limiter skips this prefix (apiRateLimit.skip).
 * This in-memory, per-process limiter is keyed by the key, since one web
 * server sends every hit of a site from one IP: 1200 collect requests per
 * minute per server key, 600 beacons per minute per public key, and 120 per
 * minute per IP for unknown keys (malformed keys, and database reads that
 * found no site; past it that IP gets no more database reads this minute).
 * Beacons that pass the host and AI assistant checks (acceptBeacon) then
 * have a per-sender limit per site (20 a minute, IPv6 by /64), so one sender
 * can never use up a site's budget and junk beacons never use up a real
 * sender's; only then the site budgets: 600 a minute, and 5 install check
 * beacons a minute (review C4/C6, V2-1, V6-4). The sender is the
 * CF-Connecting-IP address when req.ip is a Cloudflare edge (Cloudflare sets
 * that header itself), else req.ip. Beacons over a limit are answered 204 and
 * not counted.
 */

const net = require('net');
const AiVisitSite = require('../models/AiVisitSite');
const keys = require('../services/aiVisits/keys');
const ingest = require('../services/aiVisits/ingest');
const aggregator = require('../services/aiVisits/aggregator');
const catalog = require('../services/aiVisits/catalog');
const ipRanges = require('../services/aiVisits/ipRanges');

const WINDOW_MS = 60 * 1000;
// checkBeacon: a manager can run the tag test again within a minute (V6-4);
// the recent list still holds one install check per write (aggregator).
const DEFAULT_LIMITS = Object.freeze({ collect: 1200, beacon: 600, unknown: 120, beaconPerIp: 20, checkBeacon: 5 });
const MAX_WINDOWS = 20000;
// A tracker's plugin details (meta) are saved at most once an hour per site.
const META_EVERY_MS = 60 * 60 * 1000;

const MESSAGES = {
  AIV_DISABLED: 'AI Visits is not taking data right now. Try again later.',
  AIV_UNAVAILABLE: 'AI Visits could not take this request right now. Try again soon.',
  AIV_BAD_KEY: 'This key is not valid, or tracking is paused for this site.',
  AIV_BAD_BODY: 'The request body is not valid.',
  AIV_RATE_LIMITED: 'Too many requests. Try again in a minute.',
};

let limits = { ...DEFAULT_LIMITS };
// key -> { start, count }: fixed one-minute windows.
const windows = new Map();
// siteId -> last plugin meta write (ms)
const metaWrites = new Map();

function prune(now) {
  for (const [key, w] of windows) {
    if (now - w.start >= WINDOW_MS) windows.delete(key);
  }
  // Still too many live keys (a flood of distinct keys): start over. The
  // limiter is soft by design.
  if (windows.size > MAX_WINDOWS) windows.clear();
}

/** Count one request. Returns 0, or the seconds to wait when over the limit. */
function take(key, max, now = Date.now()) {
  let w = windows.get(key);
  if (!w || now - w.start >= WINDOW_MS) {
    if (windows.size >= MAX_WINDOWS) prune(now);
    w = { start: now, count: 0 };
    windows.set(key, w);
  }
  w.count += 1;
  return w.count > max ? Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000)) : 0;
}

/** Seconds to wait when the bucket is already full (does not count), else 0. */
function waitFor(key, max, now = Date.now()) {
  const w = windows.get(key);
  if (!w || now - w.start >= WINDOW_MS || w.count < max) return 0;
  return Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000));
}

function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
}

/**
 * The browser that sent a beacon (review V2-1). Behind Cloudflare (a white
 * label domain) req.ip is the edge address, shared by every visitor that
 * edge serves: the visitor is then CF-Connecting-IP, which Cloudflare writes
 * itself. From any other address that header is the client's own text and
 * is ignored.
 */
function senderIp(req) {
  const ip = clientIp(req);
  if (ipRanges.isCloudflareIp(ip)) {
    const visitor = ipRanges.normalizeIp(req.get('cf-connecting-ip'));
    if (visitor) return visitor;
  }
  return ip;
}

/** The 16-bit groups of an IPv6 address ("2001:db8::1" -> 8 numbers), or null. */
function ipv6Groups(ip) {
  if (net.isIP(ip) !== 6 || ip.includes('.')) return null;
  const [head, tail] = ip.includes('::') ? ip.split('::') : [ip, null];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === null ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(Math.max(0, fill)).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

/**
 * The address a per-sender limit counts by: IPv4 as is, IPv6 by its /64 (one
 * home or server gets a whole /64, so single addresses are free to rotate).
 */
function senderKey(ip) {
  let addr = String(ip || '').trim().toLowerCase();
  const zone = addr.indexOf('%');
  if (zone > 0) addr = addr.slice(0, zone);
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/.test(addr)) return addr.slice(7);
  const groups = ipv6Groups(addr);
  return groups ? `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64` : addr;
}

function fail(res, status, code, extra = {}) {
  return res.status(status).json({ error: MESSAGES[code], code, ...extra });
}

function rateLimited(res, retryAfter) {
  res.set('Retry-After', String(retryAfter));
  return fail(res, 429, 'AIV_RATE_LIMITED', { retryAfter });
}

function bearerToken(req) {
  const header = req.get('authorization');
  if (typeof header !== 'string') return '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  return m ? m[1] : '';
}

function hostOf(value) {
  return typeof value === 'string' && value && value !== 'null' ? ingest.normalizeHost(value) : '';
}

/**
 * The site of a well-formed key. Cached answers (known keys and known
 * misses) never touch the per-IP gate, so trackers that share an egress IP
 * with a misconfigured one (Cloudflare Workers, serverless hosts) keep
 * working. Only database reads that find nothing count against the
 * address, and past that limit the address gets no more database reads
 * this minute.
 * @returns {Promise<{ ctx?: object|null, retryAfter?: number, error?: boolean }>}
 */
async function findSite(cached, lookup, ip) {
  if (cached.hit) return { ctx: cached.value };
  const gate = `u:${ip}`;
  const blocked = waitFor(gate, limits.unknown);
  if (blocked) return { retryAfter: blocked };
  let ctx;
  try {
    ctx = await lookup();
  } catch (err) {
    console.error('[aiVisits] key lookup failed:', err.message);
    return { error: true };
  }
  if (!ctx) take(gate, limits.unknown);
  return { ctx };
}

function pluginSet(meta, now) {
  if (!meta) return null;
  const $set = {};
  const fields = { plugin: 'plugin.version', wp: 'plugin.wp', php: 'plugin.php', cache: 'plugin.cache' };
  for (const [from, to] of Object.entries(fields)) {
    if (meta[from] !== undefined) $set[to] = meta[from];
  }
  if (!Object.keys($set).length) return null;
  $set['plugin.at'] = now;
  return $set;
}

// ─── POST /collect ────────────────────────────────────────────────────────

const collect = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!ingest.ingestEnabled()) return fail(res, 503, 'AIV_DISABLED');

  const ip = clientIp(req);
  const secret = bearerToken(req);
  if (!keys.isSecretShape(secret)) {
    const wait = take(`m:${ip}`, limits.unknown);
    return wait ? rateLimited(res, wait) : fail(res, 401, 'AIV_BAD_KEY');
  }
  const found = await findSite(keys.peekSecret(secret), () => keys.lookupBySecret(secret), ip);
  if (found.retryAfter) return rateLimited(res, found.retryAfter);
  if (found.error) return fail(res, 503, 'AIV_UNAVAILABLE');
  const ctx = found.ctx;
  if (!ctx) return fail(res, 401, 'AIV_BAD_KEY');
  const wait = take(`sk:${ctx.siteId}`, limits.collect);
  if (wait) return rateLimited(res, wait);
  if (!ctx.enabled) return fail(res, 401, 'AIV_BAD_KEY');

  const json = ingest.parseJsonBody(req.body);
  if (!json.ok) return fail(res, 400, 'AIV_BAD_BODY');
  const now = new Date();
  const result = ingest.processCollect(ctx, json.value, { now });
  if (result.error) return fail(res, 400, 'AIV_BAD_BODY');

  if (result.test) {
    // "Test connection" (plugin settings, Setup tab): saved at once, not via
    // the aggregator, so the Setup tab shows it on its next poll.
    try {
      await AiVisitSite.updateOne({ _id: ctx.siteId }, { $set: { lastTestAt: now, ...(pluginSet(result.meta, now) || {}) } });
    } catch (err) {
      console.error('[aiVisits] test record failed:', err.message);
      return fail(res, 503, 'AIV_UNAVAILABLE');
    }
    metaWrites.set(ctx.siteId, now.getTime());
    return res.status(200).json({ ok: true, site: ctx.host });
  }

  // Plugin heartbeat: versions and page cache, at most once an hour per site.
  const $set = pluginSet(result.meta, now);
  if ($set && now.getTime() - (metaWrites.get(ctx.siteId) || 0) >= META_EVERY_MS) {
    metaWrites.set(ctx.siteId, now.getTime());
    if (metaWrites.size > MAX_WINDOWS) metaWrites.clear();
    AiVisitSite.updateOne({ _id: ctx.siteId }, { $set }).catch((err) => {
      console.error('[aiVisits] plugin details save failed:', err.message);
    });
  }
  return res.status(202).json({ ok: true, accepted: result.accepted, ignored: result.ignored });
};

// ─── POST /b ──────────────────────────────────────────────────────────────

async function recordBeacon(req) {
  if (!ingest.ingestEnabled()) return;
  const data = ingest.parseBeacon(req.body);
  if (!data || !keys.isPublicKeyShape(data.k)) return;
  const sender = senderIp(req);
  const found = await findSite(keys.peekPublicKey(data.k), () => keys.lookupByPublicKey(data.k), sender);
  const ctx = found.ctx;
  if (!ctx) return;
  // Soft limits: over one, the beacon is answered but not counted.
  // 1. Only beacons that count (site host, AI assistant) reach any budget, so
  //    junk beacons never use up a real sender's.
  const event = ingest.acceptBeacon(ctx, data, {
    originHost: hostOf(req.get('origin')),
    refererHost: hostOf(req.get('referer')),
    now: new Date(),
  });
  if (!event) return;
  // 2. One sender per site: a flood from one address stops here.
  if (take(`bi:${ctx.siteId}|${senderKey(sender)}`, limits.beaconPerIp)) return;
  // 3. The site budgets. The tag's install check (utm_source=aiv-check) has its own.
  if (event.kind === 'check' ? take(`ck:${ctx.siteId}`, limits.checkBeacon) : take(`pk:${ctx.siteId}`, limits.beacon)) return;
  aggregator.record(ctx, event);
}

const beacon = async (req, res) => {
  try {
    await recordBeacon(req);
  } catch (err) {
    console.error('[aiVisits] beacon failed:', err.message);
  }
  res.set('Cache-Control', 'no-store');
  return res.status(204).end();
};

// ─── GET /t.js ────────────────────────────────────────────────────────────

function defaultTagLoader() {
  return require('../services/aiVisits/tagScript').TAG_JS;
}

let tagLoader = defaultTagLoader;

const tagScript = (req, res) => {
  let js = null;
  try {
    js = tagLoader();
  } catch (err) {
    if (!(err && err.code === 'MODULE_NOT_FOUND')) console.error('[aiVisits] visitor tag failed to load:', err && err.message);
  }
  if (typeof js !== 'string' || !js) {
    res.set('Cache-Control', 'no-store');
    return fail(res, 503, 'AIV_UNAVAILABLE');
  }
  res.set({
    'Content-Type': 'application/javascript; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
  return res.status(200).send(js);
};

// ─── GET /patterns ────────────────────────────────────────────────────────

// Built once: the catalog only changes with a deploy.
let patternsBody = null;

const patterns = (req, res) => {
  if (!patternsBody) patternsBody = { v: catalog.CATALOG_VERSION, tokens: catalog.trackerTokens(), hosts: catalog.referrerHosts() };
  res.set('Cache-Control', 'public, max-age=3600');
  return res.json(patternsBody);
};

// ─── test seams ───────────────────────────────────────────────────────────

/** Change the per-minute limits (tests). */
function _setLimits(partial = {}) {
  limits = { ...limits, ...partial };
}

/** Replace the visitor tag source (tests). null restores the real module. */
function _setTagLoader(fn) {
  tagLoader = typeof fn === 'function' ? fn : defaultTagLoader;
}

function _reset() {
  limits = { ...DEFAULT_LIMITS };
  windows.clear();
  metaWrites.clear();
  tagLoader = defaultTagLoader;
}

module.exports = {
  collect,
  beacon,
  tagScript,
  patterns,
  senderKey,
  senderIp,
  DEFAULT_LIMITS,
  WINDOW_MS,
  _setLimits,
  _setTagLoader,
  _reset,
};
