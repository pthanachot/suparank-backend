'use strict';
/**
 * Client Dashboard: kept answers, shared questions and limits. A fake clock and
 * a fake source; the store is an in-memory one, and the real one at the end.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const cache = require('../src/services/dashboardData/cache');
const mongo = require('./helpers/memoryMongo');

const { createCache, createLimiter, withTimeout, HOUR, MINUTE, KEEP_MS, NO_STORE_MS } = cache;
const tick = () => new Promise((r) => { setImmediate(r); });
/** The timers of the service do not keep the process alive; a test that waits for one must. */
const awake = async (fn) => {
  const timer = setInterval(() => {}, 1000);
  try { await fn(); } finally { clearInterval(timer); }
};
const settle = async () => { for (let i = 0; i < 5; i += 1) await tick(); };

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  return d;
}

function memoryStore() {
  const rows = new Map();
  const writes = [];
  return {
    rows, writes,
    read: async (id) => (rows.has(id) ? { value: JSON.parse(rows.get(id).json), asOf: rows.get(id).asOf } : null),
    write: async (id, row) => { writes.push(id); rows.set(id, row); },
    remove: async (f) => {
      for (const [id, r] of [...rows]) {
        if (f._id ? f._id.$in.includes(id)
          : (!f.organizationId || r.orgId === f.organizationId) && (!f.workspaceId || r.workspaceId === f.workspaceId) && (!f.source || r.source === f.source)) rows.delete(id);
      }
    },
  };
}

function rig(limits) {
  const time = { now: Date.parse('2026-12-29T10:00:00Z') };
  const store = memoryStore();
  const c = createCache({ clock: () => time.now, store, limits });
  let calls = 0;
  const ask = (over = {}, load = async () => { calls += 1; return { n: calls }; }) => c.get({
    key: ['prop', 'days', '2026-12-26'], orgId: 'org1', workspaceId: 'ws1', source: 'gsc', fresh: 6 * HOUR, store: true, ...over,
  }, load);
  return { time, store, c, ask, calls: () => calls };
}

test('50 viewers at once make one call', async () => {
  const { ask, calls, c } = rig();
  const wait = deferred();
  let n = 0;
  const all = Array.from({ length: 50 }, () => ask({}, async () => { n += 1; await wait.promise; return { n }; }));
  await settle();
  wait.resolve();
  const got = await Promise.all(all);
  assert.equal(n, 1);
  assert.ok(got.every((g) => g.value.n === 1 && g.stale === false));
  await ask();
  assert.equal(calls(), 0, 'and the next viewer makes none');
  assert.equal(c.size(), 1);
});

test('an old answer is given at once and renewed once behind it', async () => {
  const { ask, time, calls } = rig();
  const first = await ask();
  time.now += 6 * HOUR;
  assert.equal((await ask()).stale, false, 'fresh until the end of its time');
  time.now += 1;
  const wait = deferred();
  let behind = 0;
  const slow = async () => { behind += 1; await wait.promise; return { n: 99 }; };
  const [a, b] = await Promise.all([ask({}, slow), ask({}, slow)]);
  assert.deepEqual([a.value.n, a.stale, a.asOf], [1, true, first.asOf]);
  assert.equal(b.stale, true);
  assert.equal(behind, 1, 'one renewal for both');
  wait.resolve();
  await settle();
  const now = await ask();
  assert.deepEqual([now.value.n, now.stale, now.asOf], [99, false, time.now]);
  assert.equal(calls(), 1);
});

test('a new day opens with the answer of yesterday, which knows its own dates', async () => {
  const { ask, time } = rig();
  const at = (day) => ({ key: ['prop', 'days', day], alias: ['prop', 'days', '28d'] });
  await ask(at('2026-12-26'), async () => ({ end: '2026-12-26' }));
  time.now += 20 * HOUR;
  const wait = deferred();
  const early = await ask(at('2026-12-27'), async () => { await wait.promise; return { end: '2026-12-27' }; });
  assert.deepEqual([early.value.end, early.stale], ['2026-12-26', true]);
  wait.resolve();
  await settle();
  const later = await ask(at('2026-12-27'));
  assert.deepEqual([later.value.end, later.stale], ['2026-12-27', false]);
});

test('when the provider fails the old answer stays with its time, up to 48 hours', async () => {
  const { ask, time } = rig();
  await ask();
  time.now += 7 * HOUR;
  let tries = 0;
  const broken = async () => { tries += 1; throw Object.assign(new Error('x'), { code: 'GSC_UPSTREAM' }); };
  assert.equal((await ask({}, broken)).stale, true);
  await settle();
  assert.equal((await ask({}, broken)).stale, true);
  await settle();
  assert.equal(tries, 1, 'not again for a while');
  time.now += MINUTE;
  await ask({}, broken);
  await settle();
  assert.equal(tries, 2);
  time.now += KEEP_MS;
  await assert.rejects(ask({}, broken), { code: 'GSC_UPSTREAM' });
});

test('a load limit stops the questions for the time the provider names', async () => {
  const { ask, time } = rig();
  let tries = 0;
  const busy = async () => { tries += 1; throw Object.assign(new Error('x'), { code: 'GSC_QUOTA', retryAfter: 900 }); };
  await assert.rejects(ask({}, busy), { code: 'GSC_QUOTA' });
  time.now += 10 * MINUTE;
  await assert.rejects(ask({}, busy), { code: 'GSC_QUOTA' });
  assert.equal(tries, 1);
  time.now += 5 * MINUTE;
  assert.equal((await ask()).value.n, 1);
});

test('no old numbers once the provider says that the account may not read them', async () => {
  for (const code of ['GSC_PROPERTY_FORBIDDEN', 'GA4_REVOKED', 'BING_INVALID_KEY']) {
    const { ask, time, store } = rig();
    await ask({ alias: ['prop', '28d'] });
    assert.equal(store.rows.size, 2);
    time.now += 7 * HOUR;
    const denied = async () => { throw Object.assign(new Error('x'), { code }); };
    await ask({ alias: ['prop', '28d'] }, denied);
    await settle();
    await assert.rejects(ask({ alias: ['prop', '28d'] }, denied), { code });
    assert.equal(store.rows.size, 0, code);
  }
});

test('another process reads the stored answer and asks nothing', async () => {
  const a = rig();
  await a.ask();
  await settle();
  const other = createCache({ clock: () => a.time.now + HOUR, store: a.store });
  const got = await other.get({ key: ['prop', 'days', '2026-12-26'], orgId: 'org1', source: 'gsc', fresh: 6 * HOUR, store: true }, async () => { throw new Error('must not ask'); });
  assert.deepEqual([got.value.n, got.stale], [1, false]);
  const row = [...a.store.rows.values()][0];
  assert.equal(row.expiresAt - row.asOf, KEEP_MS);
  assert.doesNotMatch([...a.store.rows.keys()][0], /prop|org1/, 'the key says nothing');
});

test('storage switched off: nothing in the database, five minutes in memory', async () => {
  const { ask, time, store, calls } = rig();
  const off = { store: false, keep: NO_STORE_MS, fresh: NO_STORE_MS };
  await ask(off);
  await ask(off);
  assert.equal(calls(), 1);
  await settle();
  assert.equal(store.writes.length, 0);
  time.now += NO_STORE_MS + 1;
  const got = await ask(off);
  assert.deepEqual([got.value.n, got.stale], [2, false], 'no older answer after that');
});

test('storage switched off later: an answer kept before is not served', async () => {
  const { ask, time, calls } = rig();
  await ask();
  time.now += HOUR;
  await ask({ store: false, keep: NO_STORE_MS, fresh: NO_STORE_MS });
  assert.equal(calls(), 2);
});

test('a disconnect forgets the source at once, and a running call keeps nothing', async () => {
  const { ask, c, store } = rig();
  await ask();
  await ask({ source: 'aiv' });
  const wait = deferred();
  const running = ask({ key: ['prop', 'other'] }, async () => { await wait.promise; return { n: 'late' }; });
  await settle();
  await c.purge({ orgId: 'org1', source: 'gsc' });
  assert.equal(c.size(), 1, 'the other source stays');
  wait.resolve();
  assert.equal((await running).value.n, 'late', 'who asked before still gets it');
  await settle();
  assert.equal(c.size(), 1);
  assert.equal(store.rows.size, 1);
  assert.equal((await ask()).value.n, 3, 'asked again');
  await c.purge({ orgId: 'org2' });
  assert.equal(c.size(), 2, 'another organization is not touched');
  await c.purge({ orgId: 'org1' });
  assert.equal(c.size(), 0);
  assert.equal(store.rows.size, 0);
});

test('memory is bounded by entries and by size; the newest used stay', async () => {
  const few = rig({ entries: 3 });
  for (const k of ['a', 'b', 'c']) await few.ask({ key: [k], store: false });
  await few.ask({ key: ['a'], store: false });
  await few.ask({ key: ['d'], store: false });
  assert.equal(few.c.size(), 3);
  assert.equal(few.calls(), 4);
  await few.ask({ key: ['a'], store: false });
  assert.equal(few.calls(), 4, 'a was used last, b left');
  const small = rig({ bytes: 4000 });
  for (let i = 0; i < 10; i += 1) await small.ask({ key: [i], store: false }, async () => ({ text: 'x'.repeat(500) }));
  assert.ok(small.c.bytes() <= 4000);
  assert.equal(small.c.size(), 3);
});

test('at most N jobs per property and per organization; the rest wait their turn', async () => {
  const l = createLimiter();
  let now = 0;
  let most = 0;
  const job = async () => { now += 1; most = Math.max(most, now); await tick(); now -= 1; };
  await Promise.all(Array.from({ length: 20 }, () => l.run([['all', 24], ['gsc:o', 8], ['gsc:o:p', 4]], job)));
  assert.equal(most, 4);
  most = 0;
  await Promise.all(Array.from({ length: 20 }, (_, i) => l.run([['all', 24], ['gsc:o', 8], [`gsc:o:p${i % 5}`, 4]], job)));
  assert.equal(most, 8);
  assert.equal(l.running('all'), 0, 'everything is given back');
  await assert.rejects(l.run([['all', 1]], async () => { throw new Error('x'); }));
  assert.equal(l.running('all'), 0, 'after a failure too');
});

test('the organization with the fewest running goes first, and the usual view before a filtered one', async () => {
  const l = createLimiter();
  const order = [];
  const wait = deferred();
  const all = ['all', 2];
  const run = (who, name, later) => l.run([all, [who, 2]], async () => { order.push(name); await tick(); }, { who, later });
  const first = [l.run([all, ['org:a', 2]], () => wait.promise, { who: 'org:a' }), l.run([all, ['org:a', 2]], () => wait.promise, { who: 'org:a' })];
  const rest = [run('org:a', 'a filtered', true), run('org:a', 'a usual'), run('org:b', 'b')];
  wait.resolve();
  await Promise.all([...first, ...rest]);
  assert.deepEqual(order, ['b', 'a usual', 'a filtered']);
  const l2 = createLimiter();
  const wait2 = deferred();
  const seen = [];
  const hold = l2.run([['all', 1]], () => wait2.promise);
  const jobs = [['org:a', 'a1'], ['org:a', 'a2'], ['org:b', 'b1']].map(([who, name]) => l2.run([['all', 1]], async () => { seen.push(name); }, { who }));
  wait2.resolve();
  await Promise.all([hold, ...jobs]);
  assert.equal(seen.length, 3);
});

test('a gate counts a question once for all who ask it, and its no is not kept', async () => {
  const { ask, calls } = rig();
  let asked = 0;
  let yes = true;
  const gate = { key: 'link', ask: async () => { asked += 1; await tick(); return yes || 30; } };
  await Promise.all(Array.from({ length: 50 }, () => ask({ gate })));
  assert.deepEqual([asked, calls()], [1, 1]);
  yes = false;
  await assert.rejects(ask({ key: ['new'], gate }), { code: 'DASH_BUDGET', retryAfter: 30 });
  assert.equal((await ask({ gate })).value.n, 1, 'what is kept is free');
  assert.equal((await ask({ key: ['new'] })).value.n, 2, 'somebody else asks it at once');
});

test('an answer can say how long it is good, or that it must not stay', async () => {
  const { ask, time, calls } = rig();
  const fresh = (v) => (v.n === 1 ? HOUR : 6 * HOUR);
  await ask({ fresh });
  time.now += HOUR + 1;
  assert.equal((await ask({ fresh })).stale, true);
  await settle();
  time.now += 5 * HOUR;
  assert.equal((await ask({ fresh })).stale, false);
  assert.equal(calls(), 2);
  await ask({ key: ['x'], keepIf: () => false });
  await ask({ key: ['x'], keepIf: () => false });
  assert.equal(calls(), 4);
});

test('a job that waits too long gives up, and a busy property holds nobody else', () => awake(async () => {
  const l = createLimiter();
  const wait = deferred();
  const long = l.run([['all', 5], ['p1', 1]], () => wait.promise);
  const late = l.run([['all', 5], ['p1', 1]], async () => 1, { waitMs: 20 });
  assert.equal(await l.run([['all', 5], ['p2', 1]], async () => 'free'), 'free');
  await assert.rejects(late, { code: 'DASH_BUSY' });
  assert.equal(l.waiting(), 0);
  wait.resolve();
  await long;
}));

test('a provider that does not answer is given up', () => awake(async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20), { code: 'DASH_TIMEOUT' });
  assert.equal(await withTimeout(Promise.resolve(3), 20), 3);
}));

test('the real store: written, read, deleted, with an end date and no secrets', { timeout: 120000 }, async (t) => {
  await mongo.connect();
  t.after(() => mongo.disconnect());
  const Model = require('../src/models/DashboardDataCache');
  await Model.init();
  const { Types } = require('mongoose');
  const orgId = String(new Types.ObjectId());
  const workspaceId = String(new Types.ObjectId());
  const c = createCache();
  const o = { key: ['p'], orgId, workspaceId, source: 'gsc', fresh: HOUR, store: true };
  await c.get(o, async () => ({ 'gsc.clicks': 5, list: [['a.b', 1]] }));
  let row = null;
  for (let i = 0; i < 100 && !row; i += 1) { row = await Model.findOne().lean(); if (!row) await new Promise((r) => { setTimeout(r, 10); }); }
  assert.deepEqual(Object.keys(row).sort(), ['_id', 'asOf', 'expiresAt', 'organizationId', 'source', 'value', 'workspaceId']);
  assert.equal(String(row.organizationId), orgId);
  const again = await createCache().get(o, async () => { throw new Error('must not ask'); });
  assert.deepEqual(again.value, { 'gsc.clicks': 5, list: [['a.b', 1]] });
  const indexes = await Model.collection.indexes();
  assert.ok(indexes.some((i) => i.key.expiresAt === 1 && i.expireAfterSeconds === 0));
  await c.purge({ workspaceId });
  assert.equal(await Model.countDocuments(), 0);
});
