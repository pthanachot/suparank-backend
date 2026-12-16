/**
 * AI Visits: in-memory aggregation, flushed to MongoDB every 15 s
 * (aiv/SPEC.md decisions D10, D11 and section 5).
 *
 * The ingest calls record(siteCtx, event) for every counted event. Nothing is
 * written per request: counts are summed in memory and one flush writes them
 * with raw unordered collection.bulkWrite calls (chunks of one server command):
 *
 *   AiVisitDay  (siteId, day)        $inc hits, refs, capped, bots.<id>.n|v|u|s0|s2..s5,
 *                                    assistants.<id>; $setOnInsert workspaceId, date;
 *                                    $set updatedAt (upsert)
 *   AiVisitPage (siteId, day, path)  $inc n, b.<botId>, rn, r.<assistantId>, e4, e5, e0;
 *                                    $max last; $setOnInsert workspaceId, date, kind (upsert)
 *   AiVisitSite (_id)                $max lastEventAt, lastBotAt, lastRefAt,
 *                                    lastBySource.<source>; $push recent (at most once a
 *                                    minute per site, up to 20 new entries, ring of 50);
 *                                    first event time; firstBySource.<source> (set once);
 *                                    install check receipt (never upserts)
 *
 * Events:
 *   { kind: 'bot', botId, path, status, verified, source, at }
 *   { kind: 'ref', assistantId, path, source, at }
 *   { kind: 'check', path, source, at, nonce? }   (recorded, never counted)
 *
 * Caps (D11, review C4/C6/C27): the plan's daily event cap per site is two
 * budgets of that size, one for AI bot hits and one for AI referrals, so
 * referral beacons (the public key sits in every page) can never use up the
 * bot budget. Counted in memory, seeded once per site and day from the
 * stored day doc; events past a budget only add to "capped". Each kind also
 * has its own 2000 distinct paths per site and day (later paths count under
 * "(other)"). The recent ring keeps 50 and holds at most one install check
 * per write.
 *
 * Failures (review C34, V2-2): ops go out in chunks of one server command. A
 * chunk that failed with write errors applied every op it does not list:
 * listed ops with a transient code are retried once, other listed ops are
 * dropped. A chunk whose error proves it never reached the server (no server
 * could be selected, the client is not connected, the pool was cleared before
 * a connection was checked out) is kept whole for the next flush, at most
 * maxUnsentTries times; the chunks after it in that flush are not sent. A
 * chunk that failed any other way (network, timeout...) has an unknown
 * outcome: its counting ops are dropped, never retried, because an undercount
 * beats a double count. Idempotent site updates ($max, set once, the check
 * receipt) are retried once either way; the recent push is not. Every drop is
 * logged with its count.
 *
 * Deletes (review C36/C43): forgetSite(siteId) drops a deleted site's
 * buffered rows and ignores its events for 10 minutes. A flush whose writes
 * were in flight when the site was forgotten deletes the site's day and page
 * rows again once they land. stop() flushes (best effort) for SIGTERM/SIGINT,
 * waiting recent entries included.
 *
 * Memory (review C55): cap state lives only for days an event can still land
 * on, for at most 20000 site days (the least recently used go first), with
 * paths kept as small hashes. The other per-site sets are bounded the same way.
 */

const mongoose = require('mongoose');
const AiVisitDay = require('../../models/AiVisitDay');
const AiVisitPage = require('../../models/AiVisitPage');
const AiVisitSite = require('../../models/AiVisitSite');
const { pathKind, MAX_PATH_CHARS } = require('./paths');

const DEFAULT_FLUSH_MS = 15 * 1000;
const MIN_FLUSH_MS = 1000;
const OTHER_PATH = '(other)';
const FORGET_FOR_MS = 10 * 60 * 1000;
const RECENT_PATH_CHARS = 300;
const MAX_CHECK_NONCES = 5;
// An event's day comes from its time, which the ingest accepts up to 10
// minutes back: cap state of older days can be dropped.
const LATE_EVENT_MS = 15 * 60 * 1000;
// Write errors worth one more try: the op was not applied and may pass later.
const RETRYABLE_WRITE_CODES = new Set([
  11000, // DuplicateKey: two upserts of the same new row raced
  112, // WriteConflict
  50, 262, // MaxTimeMSExpired, ExceededTimeLimit
  91, 189, 10107, 11600, 11602, 13435, 13436, // shutdown, step down, not primary
]);
// The only driver error that proves the chunk it hit never reached the server
// (V2-2): the client was not connected. A server selection or pool cleared
// error is NOT proof: with retryable writes the driver retries a write whose
// answer was lost, and the retry's selection error replaces the network error
// of a write the primary already applied (verify round V3b-1). Keeping such a
// chunk could count its hits twice, so it is dropped (an undercount at worst).
const UNSENT_ERRORS = new Set(['MongoNotConnectedError']);
// Errors after which the later chunks of the same flush are not sent: each
// would wait for the same server selection timeout. Those chunks were never
// sent, so they are kept for the next flush (NOT_SENT).
const UNREACHABLE_ERRORS = new Set(['MongoServerSelectionError', 'MongoNotConnectedError', 'MongoPoolClearedError']);
const NOT_SENT = Object.freeze({ name: 'AivChunkNotSent', aivNotSent: true, message: 'not sent: an earlier chunk of this flush could not reach the database' });

const DEFAULT_LIMITS = Object.freeze({
  maxPathsPerDay: 2000,
  recentMax: AiVisitSite.RECENT_MAX || 50,
  // New recent entries per site and push, and the least time between two
  // pushes of the same site (C54): the ring is rewritten at most once a minute.
  recentPushMax: 20,
  recentEveryMs: 60 * 1000,
  // Buffered page rows before new events are dropped (the database is down).
  maxBufferedRows: 100000,
  // Site days whose cap state stays in memory (C55).
  maxSiteStates: 20000,
  // Ops per bulkWrite call, so one call is one server command.
  chunkSize: 1000,
  // Flushes a row that never reached the server is kept for, then dropped.
  maxUnsentTries: 5,
});
let limits = { ...DEFAULT_LIMITS };

const SOURCES = new Set(AiVisitSite.SOURCES || []);
const KEY_ID_RE = /^[a-z0-9_-]{1,64}$/;
const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;

function newBuffer() {
  return { days: new Map(), pages: new Map(), sites: new Map() };
}

let buf = newBuffer();
// `${siteId}|${day}` -> { siteId, day, n: {bot, ref}, base: {bot, ref}, paths: {bot, ref}, seeded }.
// Map order = least recently used first.
const daily = new Map();
// siteId -> forget-until (ms)
const forgotten = new Map();
// Sites whose firstEventAt is known to be set (skips that conditional write).
const firstKnown = new Set();
// `${siteId}|${source}` whose firstBySource is known to be set (C3, C53).
const firstSourceDone = new Set();
// siteId -> when its recent ring was last pushed (ms), oldest first (C54).
const recentWrittenAt = new Map();
let timer = null;
let chain = Promise.resolve();
let droppedEvents = 0;

function connected() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function oid(id) {
  return new mongoose.Types.ObjectId(String(id));
}

function validDate(value) {
  const d = value instanceof Date ? value : value != null ? new Date(value) : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
}

function dayOf(at) {
  return at.toISOString().slice(0, 10);
}

function isForgotten(siteId) {
  const until = forgotten.get(siteId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  forgotten.delete(siteId);
  return false;
}

function statusBucket(status) {
  const s = Number(status);
  if (!Number.isInteger(s) || s < 200 || s > 599) return 's0';
  return `s${Math.floor(s / 100)}`;
}

function addInc(entry, field, by = 1) {
  entry.inc[field] = (entry.inc[field] || 0) + by;
}

/** Add to an insertion-ordered set, dropping the oldest entries past max. */
function remember(set, key, max) {
  set.delete(key);
  set.add(key);
  while (set.size > max) set.delete(set.values().next().value);
}

/** A small number for a path (FNV-1a, 30 bits): the distinct-path sets keep these, not strings. */
function pathHash(path) {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i += 1) {
    h ^= path.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h & 0x3fffffff;
}

// ─── buffer rows ──────────────────────────────────────────────────────────

function dayEntry(b, siteId, workspaceId, day) {
  const key = `${siteId}|${day}`;
  let e = b.days.get(key);
  if (!e) {
    e = { key, siteId, workspaceId, day, date: new Date(`${day}T00:00:00.000Z`), inc: {}, tries: 0, unsent: 0 };
    b.days.set(key, e);
  }
  return e;
}

function pageEntry(b, siteId, workspaceId, day, path, kind) {
  const key = `${siteId}|${day}|${path}`;
  let e = b.pages.get(key);
  if (!e) {
    e = { key, siteId, workspaceId, day, date: new Date(`${day}T00:00:00.000Z`), path, kind, inc: {}, last: null, tries: 0, unsent: 0 };
    b.pages.set(key, e);
  }
  return e;
}

function emptySite(siteId) {
  return { key: siteId, siteId, max: {}, first: null, firstBy: {}, recent: [], check: null, tries: 0, unsent: 0 };
}

function siteEntry(b, siteId) {
  let e = b.sites.get(siteId);
  if (!e) {
    e = emptySite(siteId);
    b.sites.set(siteId, e);
  }
  return e;
}

function bumpMax(obj, field, at) {
  if (!obj[field] || obj[field] < at) obj[field] = at;
}

/** At most one install check (the latest) and the last recentPushMax entries. */
function trimRecent(list) {
  let lastCheck = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].kind === 'check') {
      lastCheck = i;
      break;
    }
  }
  const out = lastCheck === -1 ? list : list.filter((e, i) => e.kind !== 'check' || i === lastCheck);
  return out.length > limits.recentPushMax ? out.slice(-limits.recentPushMax) : out;
}

function pushRecent(site, item) {
  // Install checks never flood the ring: one per write at most.
  if (item.kind === 'check') site.recent = site.recent.filter((e) => e.kind !== 'check');
  site.recent.push(item);
  if (site.recent.length > limits.recentPushMax) site.recent.splice(0, site.recent.length - limits.recentPushMax);
}

/** The later of two check receipts, with the nonces of both. */
function mergeCheck(a, b) {
  if (!a) return b;
  if (!b) return a;
  const later = a.at < b.at ? b : a;
  let atNoNonce = a.atNoNonce || b.atNoNonce || null;
  if (a.atNoNonce && b.atNoNonce) atNoNonce = a.atNoNonce < b.atNoNonce ? b.atNoNonce : a.atNoNonce;
  const nonces = [...new Set([...a.nonces, ...b.nonces])].slice(0, MAX_CHECK_NONCES);
  return { at: later.at, source: later.source, atNoNonce, nonces };
}

// ─── daily cap and distinct paths ─────────────────────────────────────────

async function seedDaily(d) {
  if (!connected()) return;
  d.seeded = true;
  try {
    const siteId = oid(d.siteId);
    const [doc, pages] = await Promise.all([
      AiVisitDay.collection.findOne({ siteId, day: d.day }, { projection: { hits: 1, refs: 1 } }),
      AiVisitPage.collection
        .find({ siteId, day: d.day }, { projection: { path: 1, n: 1 } })
        .limit(limits.maxPathsPerDay * 2 + 1)
        .toArray(),
    ]);
    d.base = { bot: Number(doc && doc.hits) || 0, ref: Number(doc && doc.refs) || 0 };
    for (const p of pages) {
      if (!p || typeof p.path !== 'string' || p.path === OTHER_PATH) continue;
      // Every stored row keeps its own path. A row with bot hits uses the bot
      // budget, a row with only referrals the referral budget.
      (Number(p.n) > 0 ? d.paths.bot : d.paths.ref).add(pathHash(p.path));
    }
  } catch {
    // Counting starts from this process's own events: the cap is approximate by design.
  }
}

function dailyState(siteId, day) {
  const key = `${siteId}|${day}`;
  let d = daily.get(key);
  if (d) {
    // Most recently used last, so eviction takes the idlest site day.
    daily.delete(key);
    daily.set(key, d);
  } else {
    d = { siteId, day, n: { bot: 0, ref: 0 }, base: { bot: 0, ref: 0 }, paths: { bot: new Set(), ref: new Set() }, seeded: false };
    daily.set(key, d);
    // An evicted site day re-seeds from the database when it comes back.
    while (daily.size > limits.maxSiteStates) daily.delete(daily.keys().next().value);
  }
  // Seeded once, as soon as the database is there (events that arrive before
  // it count from zero meanwhile).
  if (!d.seeded) seedDaily(d);
  return d;
}

/** Drop cap state of days no event can land on any more (C55). */
function pruneDaily(now = new Date()) {
  const oldest = dayOf(new Date(now.getTime() - LATE_EVENT_MS));
  for (const [key, d] of daily) {
    if (d.day < oldest) daily.delete(key);
  }
}

/**
 * The page row path of an event: its own path while this kind still has room
 * for new paths today (a path the other kind already has a row for is free),
 * else "(other)". Forged referral paths can never fill the bot budget.
 */
function pageRowPath(d, kind, path) {
  const h = pathHash(path);
  const own = d.paths[kind];
  if (own.has(h) || d.paths[kind === 'bot' ? 'ref' : 'bot'].has(h)) return path;
  if (own.size >= limits.maxPathsPerDay) return OTHER_PATH;
  own.add(h);
  return path;
}

// ─── record ───────────────────────────────────────────────────────────────

/**
 * Count one event in memory.
 * @param {{ siteId: string, workspaceId: string, dailyCap?: number|null }} ctx
 * @returns {'ok'|'capped'|'check'|'dropped'|'ignored'}
 */
function record(ctx, event) {
  if (!ctx || !event) return 'ignored';
  const siteId = String(ctx.siteId || '');
  const workspaceId = String(ctx.workspaceId || '');
  if (!OBJECT_ID_RE.test(siteId) || !OBJECT_ID_RE.test(workspaceId)) return 'ignored';
  if (isForgotten(siteId)) return 'ignored';
  const kind = event.kind;
  const id = kind === 'bot' ? event.botId : kind === 'ref' ? event.assistantId : 'check';
  if (!(kind === 'bot' || kind === 'ref' || kind === 'check') || !KEY_ID_RE.test(String(id || ''))) return 'ignored';

  const at = validDate(event.at) || new Date();
  const source = SOURCES.has(event.source) ? event.source : null;
  // Callers pass paths.normalizePath output; anything else counts as "/".
  const path = typeof event.path === 'string' && event.path.startsWith('/') ? event.path.slice(0, MAX_PATH_CHARS) : '/';
  const site = siteEntry(buf, siteId);
  if (source) {
    bumpMax(site.max, `lastBySource.${source}`, at);
    if (!site.firstBy[source] || at < site.firstBy[source]) site.firstBy[source] = at;
  }

  if (kind === 'check') {
    const nonce = typeof event.nonce === 'string' && event.nonce ? event.nonce : null;
    if (!site.check) site.check = { at, source, atNoNonce: null, nonces: [] };
    const check = site.check;
    if (check.at < at) {
      check.at = at;
      check.source = source;
    }
    if (nonce) {
      if (!check.nonces.includes(nonce) && check.nonces.length < MAX_CHECK_NONCES) check.nonces.push(nonce);
    } else if (!check.atNoNonce || check.atNoNonce < at) {
      check.atNoNonce = at;
    }
    pushRecent(site, { at, kind: 'check', id: 'check', path: path.slice(0, RECENT_PATH_CHARS), status: null, verified: null, source });
    return 'check';
  }

  if (buf.pages.size >= limits.maxBufferedRows) {
    droppedEvents += 1;
    return 'dropped';
  }

  bumpMax(site.max, 'lastEventAt', at);
  bumpMax(site.max, kind === 'bot' ? 'lastBotAt' : 'lastRefAt', at);
  if (!site.first || at < site.first) site.first = at;

  const day = dayOf(at);
  const d = dailyState(siteId, day);
  const dayRow = dayEntry(buf, siteId, workspaceId, day);
  const cap = ctx.dailyCap;
  // Bot hits and referrals have a budget each: never one shared counter.
  if (typeof cap === 'number' && Number.isFinite(cap) && d.base[kind] + d.n[kind] >= cap) {
    addInc(dayRow, 'capped');
    return 'capped';
  }
  d.n[kind] += 1;

  const pagePath = pageRowPath(d, kind, path);
  const page = pageEntry(buf, siteId, workspaceId, day, pagePath, pagePath === OTHER_PATH ? 'other' : pathKind(path));
  if (!page.last || page.last < at) page.last = at;

  if (kind === 'bot') {
    const bucket = statusBucket(event.status);
    addInc(dayRow, 'hits');
    addInc(dayRow, `bots.${id}.n`);
    if (event.verified === 'verified') addInc(dayRow, `bots.${id}.v`);
    else if (event.verified === 'unverified') addInc(dayRow, `bots.${id}.u`);
    addInc(dayRow, `bots.${id}.${bucket}`);
    addInc(page, 'n');
    addInc(page, `b.${id}`);
    if (bucket === 's4') addInc(page, 'e4');
    if (bucket === 's5') addInc(page, 'e5');
    // No status code (the Next.js proxy, the API without status): no error data (C14).
    if (bucket === 's0') addInc(page, 'e0');
    const status = Number(event.status);
    pushRecent(site, {
      at,
      kind: 'bot',
      id,
      path: path.slice(0, RECENT_PATH_CHARS),
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      verified: ['verified', 'unverified', 'unknown'].includes(event.verified) ? event.verified : null,
      source,
    });
  } else {
    addInc(dayRow, 'refs');
    addInc(dayRow, `assistants.${id}`);
    addInc(page, 'rn');
    addInc(page, `r.${id}`);
    pushRecent(site, { at, kind: 'ref', id, path: path.slice(0, RECENT_PATH_CHARS), status: null, verified: null, source });
  }
  return 'ok';
}

// ─── flush ────────────────────────────────────────────────────────────────

function dayOp(e, now) {
  return {
    updateOne: {
      filter: { siteId: oid(e.siteId), day: e.day },
      update: {
        $inc: { hits: 0, refs: 0, capped: 0, ...e.inc },
        $setOnInsert: { workspaceId: oid(e.workspaceId), date: e.date },
        $set: { updatedAt: now },
      },
      upsert: true,
    },
  };
}

function pageOp(e) {
  return {
    updateOne: {
      filter: { siteId: oid(e.siteId), day: e.day, path: e.path },
      update: {
        $inc: { n: 0, rn: 0, e4: 0, e5: 0, e0: 0, ...e.inc },
        $max: { last: e.last },
        $setOnInsert: { workspaceId: oid(e.workspaceId), date: e.date, kind: e.kind },
      },
      upsert: true,
    },
  };
}

/**
 * The updates of one site row: 'max' (+ 'recent' when the ring is due),
 * 'first' (firstEventAt), one 'src:<source>' per new firstBySource, and
 * 'check' (install check receipt). owners[i] = { entry, parts } for ops[i], so
 * a failure retries only the failed parts. Recent entries that are not due
 * (pushed less than recentEveryMs ago) go to `carry` instead.
 */
function siteOps(e, ops, owners, { nowMs, force, carry }) {
  const _id = oid(e.siteId);
  if (e.recent.length && !force && recentWrittenAt.get(e.siteId) > nowMs - limits.recentEveryMs) {
    carry.push({ ...emptySite(e.siteId), recent: e.recent });
    e.recent = [];
  }
  const update = {};
  if (Object.keys(e.max).length) update.$max = { ...e.max };
  if (e.recent.length) update.$push = { recent: { $each: e.recent, $slice: -limits.recentMax } };
  if (Object.keys(update).length) {
    ops.push({ updateOne: { filter: { _id }, update } });
    owners.push({ entry: e, parts: e.recent.length ? ['max', 'recent'] : ['max'] });
  }
  // firstEventAt defaults to null, and $min never replaces null (null sorts
  // before every date), so the earliest time is set with a filtered $set.
  if (e.first && !firstKnown.has(e.siteId)) {
    ops.push({
      updateOne: {
        filter: { _id, $or: [{ firstEventAt: null }, { firstEventAt: { $gt: e.first } }] },
        update: { $set: { firstEventAt: e.first } },
      },
    });
    owners.push({ entry: e, parts: ['first'] });
  }
  // The first event of each input, set once and never moved: a report can
  // tell since when the server tracker and the visitor tag were measured.
  for (const [source, at] of Object.entries(e.firstBy)) {
    if (firstSourceDone.has(`${e.siteId}|${source}`)) continue;
    const field = `firstBySource.${source}`;
    ops.push({ updateOne: { filter: { _id, [field]: null }, update: { $set: { [field]: at } } } });
    owners.push({ entry: e, parts: [`src:${source}`] });
  }
  // Install check receipt: the check this site asked for (its nonce), or,
  // for a check without a nonce, one that the server received after the
  // request (C9, C39: times are this server's, never the tracker's).
  if (e.check) {
    const or = [];
    if (e.check.nonces.length) or.push({ 'check.nonce': { $in: e.check.nonces } });
    if (e.check.atNoNonce) or.push({ 'check.requestedAt': { $lte: e.check.atNoNonce } });
    if (or.length) {
      ops.push({
        updateOne: {
          filter: { _id, $or: or },
          update: { $set: { 'check.receivedAt': e.check.at, 'check.source': e.check.source } },
        },
      });
      owners.push({ entry: e, parts: ['check'] });
    }
  }
}

/** A copy of a site entry that holds only the given parts. */
function siteCopy(e, parts) {
  const firstBy = {};
  for (const p of parts) {
    if (p.startsWith('src:')) firstBy[p.slice(4)] = e.firstBy[p.slice(4)];
  }
  return {
    key: e.key,
    siteId: e.siteId,
    max: parts.has('max') ? e.max : {},
    recent: parts.has('recent') ? e.recent : [],
    first: parts.has('first') ? e.first : null,
    firstBy,
    check: parts.has('check') ? e.check : null,
    tries: e.tries,
    unsent: e.unsent || 0,
  };
}

function mergeEntry(kind, entry) {
  const map = buf[kind];
  const live = map.get(entry.key);
  if (!live) {
    map.set(entry.key, entry);
    return;
  }
  live.tries = Math.max(live.tries, entry.tries);
  live.unsent = Math.max(live.unsent || 0, entry.unsent || 0);
  if (kind === 'sites') {
    for (const [f, at] of Object.entries(entry.max)) bumpMax(live.max, f, at);
    if (entry.first && (!live.first || entry.first < live.first)) live.first = entry.first;
    for (const [s, at] of Object.entries(entry.firstBy || {})) {
      if (!live.firstBy[s] || at < live.firstBy[s]) live.firstBy[s] = at;
    }
    live.recent = trimRecent([...entry.recent, ...live.recent]);
    live.check = mergeCheck(live.check, entry.check);
    return;
  }
  for (const [f, n] of Object.entries(entry.inc)) addInc(live, f, n);
  if (kind === 'pages' && entry.last && (!live.last || live.last < entry.last)) live.last = entry.last;
}

/**
 * True when a bulk write error proves that no op of the chunk reached the
 * server (V2-2): an UNSENT_ERRORS error, thrown as is or wrapped by the bulk
 * write (MongoBulkWriteError keeps the driver error as errorResponse), with
 * nothing of the chunk applied.
 */
function neverSent(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.aivNotSent === true) return true;
  const inner = err.errorResponse && typeof err.errorResponse === 'object' ? err.errorResponse : null;
  if (!UNSENT_ERRORS.has(err.name) && !(inner && UNSENT_ERRORS.has(inner.name))) return false;
  const r = err.result;
  if (!r || typeof r !== 'object') return true;
  return ['insertedCount', 'matchedCount', 'upsertedCount', 'deletedCount'].every((k) => !(Number(r[k]) > 0));
}

/**
 * What a rejected bulkWrite chunk did. Write errors (MongoBulkWriteError
 * writeErrors, or result.getWriteErrors() when a write concern error carries
 * them) list the ops that were NOT applied, and every other op was: a listed
 * op with a transient code is retried, the rest are dropped. A write concern
 * error alone means every op was applied. An error that proves the chunk never
 * reached the server keeps it (unsent). Anything else (network, timeout)
 * leaves the outcome unknown.
 * @returns {{ unknown: true } | { unsent: true } | { retry: Set<number>, drop: Set<number> }} chunk-local indexes
 */
function failureOf(err) {
  const result = err && err.result;
  const raw = err && err.writeErrors;
  let list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (!list.length && result && typeof result.getWriteErrors === 'function') {
    const listed = result.getWriteErrors();
    if (Array.isArray(listed)) list = listed;
  }
  const concern = result && typeof result.getWriteConcernError === 'function' ? result.getWriteConcernError() : null;
  if (!list.length && !concern) return neverSent(err) ? { unsent: true } : { unknown: true };
  const retry = new Set();
  const drop = new Set();
  for (const w of list) {
    const i = w && typeof w.index === 'number' ? w.index : null;
    if (i === null) return { unknown: true };
    (RETRYABLE_WRITE_CODES.has(Number(w.code)) ? retry : drop).add(i);
  }
  return { retry, drop };
}

/** True when the database looks unreachable, so the later chunks are not sent. */
function unreachableAfter(err) {
  if (!err || typeof err !== 'object') return false;
  const inner = err.errorResponse && typeof err.errorResponse === 'object' ? err.errorResponse : null;
  return UNREACHABLE_ERRORS.has(err.name) || !!(inner && UNREACHABLE_ERRORS.has(inner.name));
}

/**
 * Write ops in chunks of one server command each. Never rejects. Once a chunk
 * hits an UNREACHABLE_ERRORS error, the later chunks are not sent (each would
 * wait for the same server selection timeout): they get NOT_SENT, which keeps
 * them for the next flush. The chunk that hit the error keeps its own error.
 */
async function writeChunks(Model, ops) {
  const out = [];
  let unreachable = false;
  for (let start = 0; start < ops.length; start += limits.chunkSize) {
    const chunk = ops.slice(start, start + limits.chunkSize);
    if (unreachable) {
      out.push({ start, size: chunk.length, error: NOT_SENT });
      continue;
    }
    try {
      await Model.collection.bulkWrite(chunk, { ordered: false });
      out.push({ start, size: chunk.length, error: null });
    } catch (error) {
      out.push({ start, size: chunk.length, error });
      if (unreachableAfter(error)) unreachable = true;
    }
  }
  return out;
}

/** op index -> 'retry' | 'drop' | 'unsent' | 'unknown' for every op that may not have been applied. */
function failuresOf(chunks) {
  const failed = new Map();
  let error = null;
  for (const c of chunks) {
    if (!c.error) continue;
    error = error || c.error;
    const f = failureOf(c.error);
    if (f.unknown || f.unsent) {
      for (let i = 0; i < c.size; i += 1) failed.set(c.start + i, f.unsent ? 'unsent' : 'unknown');
      continue;
    }
    for (const i of f.retry) if (i >= 0 && i < c.size) failed.set(c.start + i, 'retry');
    for (const i of f.drop) if (i >= 0 && i < c.size) failed.set(c.start + i, 'drop');
  }
  return { failed, error };
}

function markRecentWritten(siteId, nowMs) {
  recentWrittenAt.delete(siteId);
  recentWrittenAt.set(siteId, nowMs);
  while (recentWrittenAt.size > limits.maxSiteStates) recentWrittenAt.delete(recentWrittenAt.keys().next().value);
}

/** Expired forget marks and recent-ring times older than the push interval go. */
function pruneSiteMaps(nowMs) {
  for (const id of [...forgotten.keys()]) isForgotten(id);
  for (const [id, at] of recentWrittenAt) {
    if (at > nowMs - limits.recentEveryMs) break;
    recentWrittenAt.delete(id);
  }
}

async function doFlush({ force = false } = {}) {
  const summary = { days: 0, pages: 0, sites: 0, retried: 0, dropped: 0 };
  try {
    const nowMs = Date.now();
    pruneDaily(new Date(nowMs));
    pruneSiteMaps(nowMs);
    if (droppedEvents > 0) {
      console.error(`[aiVisits] dropped ${droppedEvents} event(s): the write buffer was full`);
      droppedEvents = 0;
    }
    if (!connected()) return { ...summary, skipped: true };
    const batch = buf;
    buf = newBuffer();
    const now = new Date(nowMs);

    const days = [...batch.days.values()].filter((e) => !isForgotten(e.siteId));
    const pages = [...batch.pages.values()].filter((e) => !isForgotten(e.siteId));
    const sites = [...batch.sites.values()].filter((e) => !isForgotten(e.siteId));
    const sOps = [];
    const sOwners = [];
    const carry = [];
    for (const e of sites) siteOps(e, sOps, sOwners, { nowMs, force, carry });
    // Recent entries that are not due go back into the fresh buffer before
    // any await, so they stay ahead of newer events.
    for (const c of carry) mergeEntry('sites', c);
    if (!days.length && !pages.length && !sOps.length) return summary;

    const [dayRes, pageRes, siteRes] = await Promise.all([
      writeChunks(AiVisitDay, days.map((e) => dayOp(e, now))),
      writeChunks(AiVisitPage, pages.map(pageOp)),
      writeChunks(AiVisitSite, sOps),
    ]);
    const dayFail = failuresOf(dayRes);
    const pageFail = failuresOf(pageRes);
    const siteFail = failuresOf(siteRes);
    const firstError = dayFail.error || pageFail.error || siteFail.error;

    // A site forgotten while these writes were in flight (deleted): its
    // upserts may have landed after the delete, so its rows go again.
    const raced = [...new Set([...days, ...pages].map((e) => e.siteId))].filter(isForgotten);
    if (raced.length) {
      summary.raced = raced.length;
      const filter = { siteId: { $in: raced.map(oid) } };
      try {
        await Promise.all([AiVisitDay.collection.deleteMany(filter), AiVisitPage.collection.deleteMany(filter)]);
      } catch (err) {
        console.error('[aiVisits] could not remove the rows of a deleted site after a flush:', err && err.message);
      }
    }

    // { entry, how }: how 'retry' (a write error, one more try) or 'unsent'
    // (never reached the server, kept up to maxUnsentTries flushes).
    const retry = { days: [], pages: [], sites: new Map() };
    let dropped = 0;
    let gaveUp = 0;
    // Counting rows ($inc) are retried only when they were surely not applied.
    const sortRows = (list, fail, sink) => list.forEach((e, i) => {
      const how = fail.failed.get(i);
      if (!how || isForgotten(e.siteId)) return;
      if (how === 'retry' || how === 'unsent') sink.push({ entry: e, how });
      else dropped += 1;
    });
    sortRows(days, dayFail, retry.days);
    sortRows(pages, pageFail, retry.pages);
    const failedSites = new Set();
    sOwners.forEach(({ entry, parts }, i) => {
      const how = siteFail.failed.get(i);
      if (how) failedSites.add(entry);
      // A deleted site: nothing to remember or retry (its row is gone).
      if (isForgotten(entry.siteId)) return;
      if (!how) {
        // Landed: remember what never needs writing again.
        for (const p of parts) {
          if (p === 'first') remember(firstKnown, entry.siteId, limits.maxSiteStates * 2);
          else if (p === 'recent') markRecentWritten(entry.siteId, nowMs);
          else if (p.startsWith('src:')) remember(firstSourceDone, `${entry.siteId}|${p.slice(4)}`, limits.maxSiteStates * 8);
        }
        return;
      }
      // Idempotent parts ($max, set once, the receipt) are safe to send again
      // even when the outcome is unknown; the recent $push is not (unless it
      // never reached the server).
      let again = [];
      if (how === 'retry' || how === 'unsent') again = parts;
      else if (how === 'unknown') again = parts.filter((p) => p !== 'recent');
      if (again.length < parts.length) dropped += 1;
      if (!again.length) return;
      const r = retry.sites.get(entry) || { parts: new Set(), how: 'unsent' };
      // Any part that may have reached the server caps the entry at one retry.
      if (how !== 'unsent') r.how = 'retry';
      for (const p of again) r.parts.add(p);
      retry.sites.set(entry, r);
    });

    summary.days = days.length - dayFail.failed.size;
    summary.pages = pages.length - pageFail.failed.size;
    summary.sites = sites.length - failedSites.size;

    const requeue = (kind, list) => {
      for (const { entry: e, how } of list) {
        if (isForgotten(e.siteId)) continue;
        if (how === 'unsent') {
          if ((e.unsent || 0) >= limits.maxUnsentTries) {
            gaveUp += 1;
            continue;
          }
          e.unsent = (e.unsent || 0) + 1;
        } else {
          if (e.tries >= 1) {
            dropped += 1;
            continue;
          }
          e.tries = 1;
        }
        summary.retried += 1;
        mergeEntry(kind, e);
      }
    };
    requeue('days', retry.days);
    requeue('pages', retry.pages);
    requeue('sites', [...retry.sites].map(([e, r]) => ({ entry: siteCopy(e, r.parts), how: r.how })));
    summary.dropped = dropped + gaveUp;
    if (summary.retried > 0 || summary.dropped > 0) {
      const reason = (firstError && firstError.message) || 'unknown error';
      if (summary.retried > 0) console.error(`[aiVisits] flush failed for ${summary.retried} row(s), retrying with the next flush: ${reason}`);
      if (dropped > 0) {
        console.error(`[aiVisits] dropped ${dropped} row(s) that may not have been written, not retried so nothing counts twice: ${reason}`);
      }
      if (gaveUp > 0) {
        console.error(`[aiVisits] dropped ${gaveUp} row(s) after ${limits.maxUnsentTries} tries, the database could not be reached: ${reason}`);
      }
    }
    return summary;
  } catch (err) {
    console.error('[aiVisits] flush error:', err && err.message);
    return { ...summary, error: true };
  }
}

let inFlight = 0;

/**
 * Write everything buffered. Flushes run one at a time; never rejects.
 * @param {{ force?: boolean }} opts force: push waiting recent entries now (shutdown)
 */
function flush(opts = {}) {
  inFlight += 1;
  const run = chain.then(() => doFlush(opts), () => doFlush(opts)).finally(() => {
    inFlight = Math.max(0, inFlight - 1);
  });
  chain = run.catch(() => {});
  return run;
}

function flushIntervalMs() {
  const n = parseInt(process.env.AI_VISITS_FLUSH_MS, 10);
  return Number.isFinite(n) && n >= MIN_FLUSH_MS ? n : DEFAULT_FLUSH_MS;
}

/** Start the flush timer (unref'd, so it never keeps the process alive). Idempotent. */
function start() {
  if (timer) return;
  timer = setInterval(() => {
    // A slow database: skip this tick instead of queueing flushes behind it.
    if (inFlight === 0) flush();
  }, flushIntervalMs());
  if (typeof timer.unref === 'function') timer.unref();
}

/** Stop the timer and flush what is left, recent entries included (waits at most timeoutMs). */
async function stop({ timeoutMs = 5000 } = {}) {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  let t = null;
  const timeout = new Promise((resolve) => {
    t = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    if (typeof t.unref === 'function') t.unref();
  });
  try {
    return await Promise.race([flush({ force: true }), timeout]);
  } finally {
    clearTimeout(t);
  }
}

/**
 * A deleted site: drop its buffered rows and cap state and ignore its events
 * for 10 minutes. A flush already writing its rows deletes them again once
 * they land (see doFlush).
 */
function forgetSite(siteId) {
  const id = String(siteId);
  forgotten.set(id, Date.now() + FORGET_FOR_MS);
  for (const map of [buf.days, buf.pages]) {
    for (const [key, e] of map) {
      if (e.siteId === id) map.delete(key);
    }
  }
  buf.sites.delete(id);
  for (const [key, d] of daily) {
    if (d.siteId === id) daily.delete(key);
  }
  firstKnown.delete(id);
  for (const source of SOURCES) firstSourceDone.delete(`${id}|${source}`);
  recentWrittenAt.delete(id);
}

/** Buffer sizes (diagnostics, tests). */
function stats() {
  return {
    days: buf.days.size,
    pages: buf.pages.size,
    sites: buf.sites.size,
    dailyStates: daily.size,
    forgotten: forgotten.size,
    firstKnown: firstKnown.size,
    firstSourceDone: firstSourceDone.size,
    recentWrittenAt: recentWrittenAt.size,
    running: !!timer,
  };
}

/** Test seam: change the caps (see DEFAULT_LIMITS). */
function _setLimits(partial = {}) {
  limits = { ...limits, ...partial };
}

function _reset() {
  if (timer) clearInterval(timer);
  timer = null;
  buf = newBuffer();
  daily.clear();
  forgotten.clear();
  firstKnown.clear();
  firstSourceDone.clear();
  recentWrittenAt.clear();
  chain = Promise.resolve();
  inFlight = 0;
  droppedEvents = 0;
  limits = { ...DEFAULT_LIMITS };
}

module.exports = {
  record,
  flush,
  start,
  stop,
  forgetSite,
  stats,
  statusBucket,
  OTHER_PATH,
  DEFAULT_FLUSH_MS,
  DEFAULT_LIMITS,
  RETRYABLE_WRITE_CODES,
  UNSENT_ERRORS,
  _failureOf: failureOf,
  _setLimits,
  _reset,
};
