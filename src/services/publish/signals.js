/**
 * Live traffic signals for the provider monitor (pub/SPEC.md D17.4).
 *
 * The shared HTTP client calls capture() on every provider response. It
 * looks for deprecation hints (Deprecation, Sunset, Link rel=deprecation,
 * Warning 299, X-Shopify-API-Deprecated-Reason), a Shopify API version that
 * differs from the pinned one, and statuses that suggest a removed endpoint.
 * Adapters report response shape drift with recordDrift().
 *
 * Rules:
 *   - Never throws and never slows a publish: hits are buffered in memory and
 *     written later by a timer (unref'd) or by flush().
 *   - A no-op unless Mongo is connected (readyState 1), so scripts and unit
 *     tests without a database do not grow the buffer.
 *   - At most one write per key per minute per process; hits in between are
 *     summed into the next write ($inc count), and connectionIds keeps the 20
 *     connections that saw the signal most recently (so a second
 *     organization's sites always get counted, and the list never grows).
 *   - Values and endpoints carry no query strings, no ids and no secrets.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const { scrubSecrets } = require('./errors');

const WRITE_INTERVAL_MS = 60 * 1000;
const FIRST_WRITE_DELAY_MS = 1000;
const MAX_BUFFERED_KEYS = 500;
const MAX_VALUE_CHARS = 500;
const MAX_ENDPOINT_CHARS = 200;
// PublishSignal.MAX_CONNECTION_IDS: the distinct connections kept per signal.
const MAX_CONNECTION_IDS = 20;
const KINDS = ['deprecation', 'sunset', 'deprecated_reason', 'version_mismatch', 'contract_drift', 'unexpected_status'];

const defaultDeps = { now: () => Date.now() };
let deps = { ...defaultDeps };

// `${provider}|${key}` -> pending hit; `${provider}|${key}` -> last write (ms).
const buffer = new Map();
const lastWrite = new Map();
let timer = null;
let timerAt = 0;
let flushing = null;

function connected() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function model() {
  return mongoose.models.PublishSignal || require('../../models/PublishSignal');
}

function pinnedVersion(provider) {
  try {
    return require('./providers').pinnedVersion(provider);
  } catch {
    return null;
  }
}

// ─── normalising ──────────────────────────────────────────────────────────

const ID_SEGMENT = [
  /^\d+$/,                                                // numeric ids
  /^[0-9a-f]{24}$/i,                                      // ObjectId style (Webflow)
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid (Wix)
  /^[0-9a-f]{12,}$/i,                                     // other hex ids
  /^(?=.*\d)[A-Za-z0-9_-]{16,}$/,                         // long mixed tokens
];

function isIdSegment(seg) {
  if (!seg) return false;
  let s = seg;
  try { s = decodeURIComponent(seg); } catch { /* keep raw */ }
  return ID_SEGMENT.some((re) => re.test(s)) || s.startsWith('gid:');
}

/**
 * 'POST /blog/wp-json/wp/v2/posts/123?x=1' -> 'POST /wp-json/wp/v2/posts/:id'.
 * Accepts a template ('POST /v2/collections/:id/items'), a path or a full URL.
 */
function normalizeEndpoint(endpoint) {
  let s = String(endpoint || '').trim();
  if (!s) return '';
  let method = '';
  const m = /^([A-Z]{3,7})\s+(.*)$/.exec(s);
  if (m) { method = m[1]; s = m[2]; }
  let pathPart = s;
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      // WordPress plain permalinks: the route rides in ?rest_route=.
      const restRoute = u.searchParams.get('rest_route');
      pathPart = restRoute ? `/wp-json${restRoute}` : u.pathname;
    }
  } catch { /* fall through with the raw string */ }
  pathPart = pathPart.split(/[?#]/)[0];
  // Self-hosted WordPress may live in a sub folder: keep only the REST part.
  const wp = pathPart.indexOf('/wp-json/');
  if (wp > 0) pathPart = pathPart.slice(wp);
  const segs = pathPart.split('/').map((seg) => (isIdSegment(seg) ? ':id' : seg));
  const out = `${method ? `${method} ` : ''}${segs.join('/')}`;
  return out.slice(0, MAX_ENDPOINT_CHARS);
}

function cleanValue(value) {
  const s = scrubSecrets(String(value == null ? '' : value))
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, MAX_VALUE_CHARS);
}

function keyFor(kind, value, endpoint) {
  const v = value.length > 120 ? crypto.createHash('sha1').update(value).digest('hex') : value;
  return `${kind}|${endpoint}|${v}`;
}

// ─── buffering ────────────────────────────────────────────────────────────

function add(provider, kind, value, endpoint, connectionId) {
  if (!connected()) return;
  if (!provider || !KINDS.includes(kind)) return;
  const cleanVal = cleanValue(value);
  if (!cleanVal) return;
  const ep = normalizeEndpoint(endpoint);
  const key = keyFor(kind, cleanVal, ep);
  const mapKey = `${provider}|${key}`;
  const at = new Date(deps.now());
  let hit = buffer.get(mapKey);
  if (hit) {
    hit.count += 1;
    hit.lastSeenAt = at;
    if (connectionId) hit.sampleConnectionId = connectionId;
  } else {
    if (buffer.size >= MAX_BUFFERED_KEYS) return;
    hit = {
      provider: String(provider), kind, key, value: cleanVal, endpoint: ep, count: 1,
      firstSeenAt: at, lastSeenAt: at, sampleConnectionId: connectionId || null, connectionIds: new Set(),
    };
    buffer.set(mapKey, hit);
  }
  // The distinct connections that saw it most recently (the monitor counts
  // their organizations), at most MAX_CONNECTION_IDS per write: a repeat
  // moves to the end, and the oldest drops out.
  if (isValidObjectId(connectionId)) {
    const id = String(connectionId);
    hit.connectionIds.delete(id);
    hit.connectionIds.add(id);
    if (hit.connectionIds.size > MAX_CONNECTION_IDS) hit.connectionIds.delete(hit.connectionIds.values().next().value);
  }
  scheduleFor(mapKey);
}

/** Arms the single timer for the earliest moment this key may be written. */
function scheduleFor(mapKey) {
  const last = lastWrite.get(mapKey);
  const now = deps.now();
  armTimer(last ? Math.max(last + WRITE_INTERVAL_MS, now + FIRST_WRITE_DELAY_MS) : now + FIRST_WRITE_DELAY_MS);
}

function armTimer(dueAt) {
  if (timer && timerAt <= dueAt) return;
  if (timer) clearTimeout(timer);
  timerAt = dueAt;
  timer = setTimeout(() => {
    timer = null;
    timerAt = 0;
    flush().catch(() => {});
  }, Math.max(0, dueAt - deps.now()));
  if (timer.unref) timer.unref();
}

function isValidObjectId(id) {
  return !!id && mongoose.Types.ObjectId.isValid(String(id));
}

async function writeOne(hit) {
  const set = { kind: hit.kind, value: hit.value, endpoint: hit.endpoint, lastSeenAt: hit.lastSeenAt };
  if (isValidObjectId(hit.sampleConnectionId)) set.sampleConnectionId = hit.sampleConnectionId;
  const update = { $inc: { count: hit.count }, $set: set, $setOnInsert: { firstSeenAt: hit.firstSeenAt } };
  const Model = model();
  const filter = { provider: hit.provider, key: hit.key };
  try {
    await Model.updateOne(filter, update, { upsert: true });
  } catch (err) {
    // Two replicas inserting the same key at once: the loser updates instead.
    if (!(err && err.code === 11000)) throw err;
    await Model.updateOne(filter, update);
  }
  // The newest MAX_CONNECTION_IDS connections that saw it: these ids move to
  // the end of the stored list and the oldest drop out. A separate pipeline
  // update on the row the upsert above made (never an upsert itself), sent
  // through the driver because Mongoose does not cast inside a pipeline.
  const ids = hit.connectionIds ? [...hit.connectionIds].map((x) => new mongoose.Types.ObjectId(x)) : [];
  if (ids.length) {
    await Model.collection.updateOne(filter, [
      {
        $set: {
          connectionIds: {
            $slice: [
              {
                $concatArrays: [
                  { $filter: { input: { $ifNull: ['$connectionIds', []] }, as: 'c', cond: { $not: [{ $in: ['$$c', ids] }] } } },
                  ids,
                ],
              },
              -MAX_CONNECTION_IDS,
            ],
          },
        },
      },
    ]);
  }
}

/**
 * Writes every buffered key that was not written in the last minute.
 * `force` writes everything (tests, shutdown). Never throws.
 */
async function flush({ force = false } = {}) {
  if (flushing) {
    await flushing.catch(() => {});
  }
  flushing = (async () => {
    if (!connected() || !buffer.size) return;
    const now = deps.now();
    const due = [];
    let laterAt = 0;
    for (const [mapKey, hit] of buffer) {
      const last = lastWrite.get(mapKey);
      if (force || !last || now - last >= WRITE_INTERVAL_MS) {
        due.push([mapKey, hit]);
      } else if (!laterAt || last + WRITE_INTERVAL_MS < laterAt) {
        laterAt = last + WRITE_INTERVAL_MS;
      }
    }
    for (const [mapKey, hit] of due) {
      buffer.delete(mapKey);
      lastWrite.set(mapKey, now);
      try {
        await writeOne(hit);
      } catch (err) {
        console.warn(`[publish] signal write failed for ${hit.provider} ${hit.kind}: ${(err && err.message) || err}`);
      }
    }
    // Bound the throttle map: forget writes older than the interval.
    if (lastWrite.size > MAX_BUFFERED_KEYS * 4) {
      for (const [k, at] of lastWrite) if (now - at >= WRITE_INTERVAL_MS) lastWrite.delete(k);
    }
    if (laterAt) armTimer(laterAt);
  })();
  try {
    await flushing;
  } catch { /* never throws */ } finally {
    flushing = null;
  }
}

// ─── public API ───────────────────────────────────────────────────────────

function header(res, name) {
  try {
    const h = res && res.headers;
    if (!h) return null;
    if (typeof h.get === 'function') return h.get(name);
    const v = h[name] ?? h[name.toLowerCase()];
    return Array.isArray(v) ? v.join(', ') : v ?? null;
  } catch {
    return null;
  }
}

// Status codes that point at a moved or removed endpoint, not a bad request.
function unexpectedStatus(status) {
  return status === 410 || status === 501 || (status >= 300 && status < 400 && status !== 304);
}

/**
 * Inspects one provider response. `res` needs `status` and `headers.get()`
 * (fetch Response or the http.js result). Never throws.
 */
function capture(provider, res, { endpoint, connectionId } = {}) {
  try {
    if (!connected() || !res) return;
    const ep = endpoint || (res.url ? res.url : '');
    const deprecation = header(res, 'deprecation');
    if (deprecation) add(provider, 'deprecation', deprecation, ep, connectionId);
    const link = header(res, 'link');
    if (link && /rel="?(deprecation|sunset)"?/i.test(link)) add(provider, 'deprecation', `link: ${link}`, ep, connectionId);
    const warning = header(res, 'warning');
    if (warning && /\b299\b|deprecat/i.test(warning)) add(provider, 'deprecation', `warning: ${warning}`, ep, connectionId);
    const sunset = header(res, 'sunset');
    if (sunset) add(provider, 'sunset', sunset, ep, connectionId);
    const reason = header(res, 'x-shopify-api-deprecated-reason');
    if (reason) add(provider, 'deprecated_reason', reason, ep, connectionId);
    if (provider === 'shopify') {
      const got = header(res, 'x-shopify-api-version');
      const expected = pinnedVersion('shopify');
      if (got && expected && got.trim() !== expected) {
        add(provider, 'version_mismatch', `expected ${expected} got ${got.trim()}`, ep, connectionId);
      }
    }
    const status = Number(res.status) || 0;
    if (unexpectedStatus(status)) add(provider, 'unexpected_status', `HTTP ${status}`, ep, connectionId);
  } catch { /* never throws */ }
}

/** A response missed fields we rely on (`missing` = field paths). Never throws. */
function recordDrift(provider, { endpoint, missing, connectionId } = {}) {
  try {
    const list = (Array.isArray(missing) ? missing : [missing]).filter(Boolean).map(String);
    if (!list.length) return;
    add(provider, 'contract_drift', `missing: ${[...new Set(list)].sort().join(', ')}`, endpoint, connectionId);
  } catch { /* never throws */ }
}

/** The provider answered with another API version than the pinned one. Never throws. */
function recordVersionMismatch(provider, { expected, got, endpoint, connectionId } = {}) {
  try {
    if (!got || String(got) === String(expected || '')) return;
    add(provider, 'version_mismatch', `expected ${expected || 'unknown'} got ${got}`, endpoint, connectionId);
  } catch { /* never throws */ }
}

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __reset() {
  deps = { ...defaultDeps };
  buffer.clear();
  lastWrite.clear();
  if (timer) clearTimeout(timer);
  timer = null;
  timerAt = 0;
}

module.exports = {
  capture,
  recordDrift,
  recordVersionMismatch,
  pinnedVersion,
  flush,
  normalizeEndpoint,
  KINDS,
  __setTestDeps,
  __reset,
  _internals: { buffer, lastWrite, cleanValue, isIdSegment },
};
