'use strict';

/**
 * Answers and limits of the dashboard data service.
 *
 *  - The same question at the same time is one call (50 viewers, one call).
 *  - An answer past its fresh time is still given at once, marked stale, while
 *    one new call runs behind it. When that call fails, the old answer stays for
 *    up to 48 hours with its time.
 *  - Answers live in memory and, with `store`, in DashboardDataCache.
 *  - An `alias` is the same question without its dates ("last 28 days"): on a
 *    new day the page opens with yesterday's answer, which carries its own dates.
 *  - purge() drops what a source had, at once in this process and in MongoDB.
 *    A call that was running keeps nothing.
 *  - The limiter keeps a busy dashboard from using up a provider's limits that
 *    the Sites page needs too, and one organization from using up the others'.
 *  - A `gate` may refuse a new question (a client link that asked too much).
 *    Then only what is kept is given. A refusal is never kept: the same question
 *    from somebody else is asked as always.
 *
 * Callers check the connection BEFORE they ask here, so a disconnected source
 * never serves an old number. An answer is shared: read it, never change it.
 */

const crypto = require('crypto');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const KEEP_MS = 48 * HOUR;
/** How long an answer may stay when the organization stores no Google data. */
const NO_STORE_MS = 5 * MINUTE;
const RETRY_AFTER_ERROR_MS = 30 * 1000;
const MAX_ENTRIES = 1000;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_ROWS = 5000;
// The page is answered long before (index.js): who waits, waits for the cache.
const WAIT_MS = 20 * 1000;
const CALL_MS = 12 * 1000;
// The provider says this account may not read the data: an old answer goes too.
const DENIED = /_(REVOKED|PROPERTY_FORBIDDEN|NOT_CONNECTED|INVALID_KEY|SITE_NOT_VERIFIED)$/;

const LIMITS = {
  ga4Property: 4, // Google allows 10 at once: the Sites page needs the rest.
  gscProperty: 4,
  gscOrg: 8,
  bingOrg: 4,
  org: 12, // of all sources together, so half of `all` stays for the others
  all: 24,
};

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** `promise`, or a DASH_TIMEOUT error after `ms`. */
function withTimeout(promise, ms = CALL_MS) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(codedError('DASH_TIMEOUT', 'The source did not answer in time.')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * At most N jobs at once per name. A job waits for all of its names and gives
 * up with DASH_BUSY after waitMs. Of those that may start, the one of the name
 * `who` with the fewest running goes first, then one that is not `later`, then
 * the oldest: an organization with a hundred questions waits behind itself.
 */
function createLimiter() {
  const running = new Map();
  const queue = [];
  const free = (groups) => groups.every(([name, max]) => (running.get(name) || 0) < max);
  const goesBefore = (a, b) => ((running.get(a.who) || 0) - (running.get(b.who) || 0) || a.later - b.later) < 0;
  const count = (groups, n) => {
    for (const [name] of groups) {
      const next = (running.get(name) || 0) + n;
      if (next > 0) running.set(name, next); else running.delete(name);
    }
  };

  function next() {
    for (;;) {
      let job = null;
      for (const one of queue) if (free(one.groups) && (!job || goesBefore(one, job))) job = one;
      if (!job) return;
      queue.splice(queue.indexOf(job), 1);
      clearTimeout(job.timer);
      count(job.groups, 1);
      job.go();
    }
  }

  async function run(groups, fn, { waitMs = WAIT_MS, who = null, later = false } = {}) {
    if (free(groups)) count(groups, 1);
    else {
      await new Promise((resolve, reject) => {
        const job = { groups, who, later: later ? 1 : 0, go: resolve };
        job.timer = setTimeout(() => {
          const at = queue.indexOf(job);
          if (at === -1) return;
          queue.splice(at, 1);
          reject(codedError('DASH_BUSY', 'Too many questions to this source at the moment.'));
        }, waitMs);
        job.timer.unref?.();
        queue.push(job);
      });
    }
    try {
      return await fn();
    } finally {
      count(groups, -1);
      next();
    }
  }
  return { run, waiting: () => queue.length, running: (name) => running.get(name) || 0 };
}

/** DashboardDataCache as a plain store. It never throws: a cache is optional. */
function mongoStore() {
  // Lazy, so the pure parts load without mongoose.
  const Model = () => require('../../models/DashboardDataCache');
  const ready = () => Model().db.readyState === 1;
  const quiet = async (what, fn) => {
    try {
      return await fn();
    } catch (err) {
      console.warn(`[dashboard] cache ${what} failed:`, err.message);
      return null;
    }
  };
  return {
    read: (id) => quiet('read', async () => {
      if (!ready()) return null;
      const row = await Model().findById(id).lean();
      if (!row) return null;
      return { value: JSON.parse(row.value), asOf: new Date(row.asOf).getTime() };
    }),
    write: (id, { orgId, workspaceId, source, json, asOf, expiresAt }) => quiet('write', async () => {
      if (!ready()) return null;
      return Model().updateOne(
        { _id: id },
        {
          $set: { organizationId: orgId, source, value: json, asOf: new Date(asOf), expiresAt: new Date(expiresAt) },
          $setOnInsert: { workspaceId: workspaceId || null },
        },
        { upsert: true },
      );
    }),
    remove: (filter) => quiet('delete', async () => (ready() ? Model().deleteMany(filter) : null)),
  };
}

const hashOf = (parts) => crypto.createHash('sha256').update(parts.map(String).join('|')).digest('hex');

function createCache({ clock = Date.now, store = mongoStore(), limits = {} } = {}) {
  const maxEntries = limits.entries ?? MAX_ENTRIES;
  const maxBytes = limits.bytes ?? MAX_BYTES;
  const memory = new Map(); // id -> { value, asOf, bytes, orgId, source, keep }
  const running = new Map(); // id -> { job, orgId, source }, job = promise of { value, asOf }
  const reading = new Map(); // id -> promise of a store read
  const failed = new Map(); // id -> { err, until, orgId, source }
  const asking = new Map(); // 'gate|id' -> promise of the gate's answer
  const generation = new Map(); // 'org|source' -> number, moved on by purge()
  let bytes = 0;

  const genKey = (orgId, source) => `${orgId}|${source}`;
  const genOf = (orgId, source) => (generation.get(genKey(orgId, source)) || 0) + (generation.get(genKey(orgId, '*')) || 0);

  function drop(id) {
    const e = memory.get(id);
    if (!e) return;
    bytes -= e.bytes;
    memory.delete(id);
  }

  function put(id, entry) {
    drop(id);
    if (entry.bytes > MAX_ENTRY_BYTES) return;
    memory.set(id, entry);
    bytes += entry.bytes;
    while (memory.size > maxEntries || bytes > maxBytes) drop(memory.keys().next().value);
  }

  /** The kept answer of an id, from memory, else from the store; null when too old. */
  async function find(id, o) {
    const now = clock();
    const hit = memory.get(id);
    if (hit) {
      if (now - hit.asOf <= o.keep) {
        memory.delete(id);
        memory.set(id, hit);
        return hit;
      }
      drop(id);
    }
    if (!o.store) return null;
    if (!reading.has(id)) reading.set(id, store.read(id).finally(() => reading.delete(id)));
    const row = await reading.get(id);
    if (!row || now - row.asOf > o.keep) return null;
    if (memory.has(id)) return memory.get(id);
    const entry = { value: row.value, asOf: row.asOf, bytes: JSON.stringify(row.value).length * 2, orgId: o.orgId, source: o.source };
    put(id, entry);
    return entry;
  }

  function forget(ids, o) {
    ids.forEach(drop);
    if (o.store) store.remove({ _id: { $in: ids } });
  }

  /** Behind the answer. A purge that came in between wins. */
  async function save(id, o, gen, json, asOf) {
    await store.write(id, {
      orgId: o.orgId, workspaceId: o.workspaceId, source: o.source, json, asOf, expiresAt: asOf + o.keep,
    });
    if (gen !== genOf(o.orgId, o.source)) await store.remove({ _id: { $in: [id] } });
  }

  function start(id, aliasId, o, load) {
    const now = running.get(id);
    if (now) return now.job;
    const gen = genOf(o.orgId, o.source);
    const job = (async () => {
      const value = await load();
      const entry = { value, asOf: clock(), orgId: o.orgId, source: o.source };
      // Not when the source was disconnected while the call ran.
      if (gen === genOf(o.orgId, o.source) && (!o.keepIf || o.keepIf(value))) {
        const json = JSON.stringify(value);
        entry.bytes = json.length * 2;
        failed.delete(id);
        for (const key of [id, aliasId]) {
          if (!key) continue;
          put(key, entry);
          if (o.store && entry.bytes <= MAX_ENTRY_BYTES) save(key, o, gen, json, entry.asOf);
        }
      }
      return entry;
    })();
    job.catch((err) => {
      if (DENIED.test(err?.code || '')) forget([id, aliasId].filter(Boolean), o);
      failed.delete(id);
      failed.set(id, {
        err, orgId: o.orgId, source: o.source,
        until: clock() + (err && err.retryAfter > 0 ? err.retryAfter * 1000 : RETRY_AFTER_ERROR_MS),
      });
      while (failed.size > maxEntries) failed.delete(failed.keys().next().value);
    }).finally(() => { if (running.get(id)?.job === job) running.delete(id); });
    running.set(id, { job, orgId: o.orgId, source: o.source });
    return job;
  }

  /** May this question go out? 50 viewers with the same one are one question. */
  function allowed(gate, id) {
    const key = `${gate.key}|${id}`;
    if (!asking.has(key)) asking.set(key, Promise.resolve(gate.ask()).finally(() => asking.delete(key)));
    return asking.get(key);
  }

  /**
   * The answer to a question: { value, asOf (ms), stale }. `load` runs at most
   * once at a time per key and must return plain JSON that says which dates it
   * is about. Throws load's error only when there is no older answer.
   *   key          what was asked, org and property included
   *   alias        the same without dates (rolling presets only)
   *   orgId, workspaceId, source
   *   fresh        ms an answer is current, or (value) => ms
   *   keepIf       (value) => boolean: false gives the answer to who asked now
   *                and keeps nothing
   *   keep         ms an answer may be served at all (48 h)
   *   store        also keep it in MongoDB
   *   gate         { key, ask() -> promise of true, or of the seconds to wait }:
   *                asked before a new question goes to the provider
   */
  async function get({ key, alias = null, orgId, workspaceId = null, source, fresh, keep = KEEP_MS, keepIf = null, store: useStore = false, gate = null }, load) {
    const o = { orgId: String(orgId), workspaceId, source, keep: Math.max(keep, 0), keepIf, store: useStore };
    const freshFor = (e) => (typeof fresh === 'function' ? fresh(e.value) : fresh);
    const id = hashOf([o.orgId, source, ...key]);
    const aliasId = alias ? hashOf([o.orgId, source, 'alias', ...alias]) : null;
    const answer = (e, stale) => ({ value: e.value, asOf: e.asOf, stale });

    const kept = await find(id, o);
    if (kept && clock() - kept.asOf <= freshFor(kept)) return answer(kept, false);
    const old = kept || (aliasId ? await find(aliasId, o) : null);

    const block = failed.get(id);
    if (block && block.until > clock()) {
      if (old) return answer(old, true);
      throw block.err;
    }
    if (gate && !running.has(id)) {
      const wait = await allowed(gate, id);
      if (wait !== true) {
        if (old) return answer(old, true);
        throw Object.assign(codedError('DASH_BUDGET', 'This link asked too many new questions.'), { retryAfter: wait });
      }
    }
    const job = start(id, aliasId, o, load);
    if (old) {
      job.catch(() => {}); // kept in `failed`
      return answer(old, true);
    }
    return answer(await job, false);
  }

  /**
   * Forget the answers of an organization (one source, or all), or of a
   * workspace. Memory at once, MongoDB when the promise is done.
   */
  function purge({ orgId = null, workspaceId = null, source = null }) {
    if (orgId) {
      const org = String(orgId);
      const g = genKey(org, source || '*');
      generation.set(g, (generation.get(g) || 0) + 1);
      const mine = (e) => e.orgId === org && (!source || e.source === source);
      for (const [id, e] of [...memory]) if (mine(e)) drop(id);
      for (const map of [failed, running]) for (const [id, e] of [...map]) if (mine(e)) map.delete(id);
      return store.remove({ organizationId: org, ...(source ? { source } : {}) });
    }
    if (workspaceId) return store.remove({ workspaceId: String(workspaceId), ...(source ? { source } : {}) });
    return Promise.resolve(null);
  }

  return {
    get,
    purge,
    size: () => memory.size,
    bytes: () => bytes,
    clear: () => { for (const map of [memory, running, reading, failed]) map.clear(); bytes = 0; },
  };
}

const shared = createCache();
const limiter = createLimiter();

/**
 * A source was disconnected, switched or refused: forget its answers, and the
 * joined ones that hold its numbers. The switch "store no data" sits on the
 * Search Console connection and is about Analytics and Bing here too.
 */
function purgeSource(orgId, source) {
  const names = [source, 'pages', 'changes', ...(source === 'gsc' ? ['ga4', 'bing'] : [])];
  return Promise.all(names.map((s) => shared.purge({ orgId, source: s })));
}

module.exports = {
  MINUTE,
  HOUR,
  KEEP_MS,
  NO_STORE_MS,
  MAX_ROWS,
  WAIT_MS,
  CALL_MS,
  LIMITS,
  withTimeout,
  createLimiter,
  createCache,
  /** The process-wide cache and limiter that every source uses. */
  cached: shared.get,
  purge: shared.purge,
  purgeSource,
  clear: shared.clear,
  limited: limiter.run,
};
