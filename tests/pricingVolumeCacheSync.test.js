'use strict';

// Pricing launch A3: the engine's volume cache survives redeploys. The
// backend pulls new entries into KeywordVolume and pushes them back after an
// engine restart. KeywordVolume and global.fetch are stubbed: no DB, no engine.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const KeywordVolume = require('../src/models/KeywordVolume');
const sync = require('../src/services/volumeCacheSync');

const real = {
  fetch: global.fetch,
  bulkWrite: KeywordVolume.bulkWrite,
  count: KeywordVolume.estimatedDocumentCount,
  find: KeywordVolume.find,
};

let db; // _id -> row
let engine; // { bootId, entries: [], imported: [] , status }
let requests;

function entry(key, at, volume = 10) {
  const [loc, lang, kw] = key.split('|');
  return { key, location_code: Number(loc), language_code: lang, keyword: kw, search_volume: volume, fetched_at: at };
}

beforeEach(() => {
  sync.__resetForTest();
  delete process.env.VOLUME_CACHE_SYNC;
  db = new Map();
  requests = [];
  engine = { bootId: 'boot-1', entries: [], imported: [], status: 200 };
  KeywordVolume.bulkWrite = async (ops) => {
    for (const op of ops) {
      const { filter, update } = op.updateOne;
      db.set(filter._id, { _id: filter._id, ...(db.get(filter._id) || {}), ...update.$set });
    }
    return {};
  };
  KeywordVolume.estimatedDocumentCount = async () => db.size;
  KeywordVolume.find = (filter) => {
    let rows = [...db.values()].filter((r) => r.expiresAt > filter.expiresAt.$gt);
    if (filter._id) rows = rows.filter((r) => r._id > filter._id.$gt);
    rows.sort((a, b) => (a._id < b._id ? -1 : 1));
    const chain = { sort: () => chain, limit: (n) => { rows = rows.slice(0, n); return chain; }, lean: async () => rows };
    return chain;
  };
  global.fetch = async (url, opts) => {
    const u = new URL(String(url));
    requests.push({ method: opts.method, path: u.pathname, query: Object.fromEntries(u.searchParams) });
    if (engine.status !== 200) return { ok: false, status: engine.status, json: async () => ({}) };
    if (opts.method === 'GET') {
      const since = u.searchParams.get('since') || '';
      const after = u.searchParams.get('after') || '';
      const limit = Number(u.searchParams.get('limit'));
      const sorted = [...engine.entries].sort((a, b) => (a.fetched_at === b.fetched_at ? (a.key < b.key ? -1 : 1) : (a.fetched_at < b.fetched_at ? -1 : 1)));
      const rest = sorted.filter((e) => !since || e.fetched_at > since || (e.fetched_at === since && e.key > after));
      return { ok: true, status: 200, json: async () => ({ entries: rest.slice(0, limit), more: rest.length > limit, boot_id: engine.bootId, size: engine.entries.length }) };
    }
    const body = JSON.parse(opts.body);
    engine.imported.push(...body.entries);
    return { ok: true, status: 200, json: async () => ({ imported: body.entries.length }) };
  };
});

afterEach(() => {
  global.fetch = real.fetch;
  KeywordVolume.bulkWrite = real.bulkWrite;
  KeywordVolume.estimatedDocumentCount = real.count;
  KeywordVolume.find = real.find;
});

const T1 = '2026-12-17T10:00:00.123456789Z';
const T2 = '2026-12-17T11:00:00.5Z';

test('pulls new engine entries (negative ones too) with an exact cursor', async () => {
  engine.entries = [entry('2840|en|crm', T1, 1000), entry('2840|en|crm zero', T1, 0)];
  const r1 = await sync.syncOnce();
  assert.equal(r1.pulled, 2);
  assert.equal(db.get('2840|en|crm').searchVolume, 1000);
  assert.equal(db.get('2840|en|crm zero').searchVolume, 0, 'negative entries are kept');
  assert.ok(db.get('2840|en|crm').expiresAt > db.get('2840|en|crm').fetchedAt);
  assert.deepEqual(sync._state.cursor, { since: T1, after: '2840|en|crm zero' }, 'the engine string, nanoseconds kept');

  engine.entries.push(entry('2276|de|crm', T2, 50));
  const r2 = await sync.syncOnce();
  assert.equal(r2.pulled, 1, 'only the new entry');
  assert.equal(requests.filter((q) => q.method === 'GET').pop().query.since, T1);
});

test('pushes every stored row after an engine restart, not on every tick', async () => {
  const future = new Date(Date.now() + 86400000);
  db.set('2840|en|a', { _id: '2840|en|a', locationCode: 2840, languageCode: 'en', keyword: 'a', searchVolume: 5, fetchedAt: new Date(), expiresAt: future });
  db.set('2840|en|old', { _id: '2840|en|old', locationCode: 2840, languageCode: 'en', keyword: 'old', searchVolume: 5, fetchedAt: new Date(0), expiresAt: new Date(1) });

  const r1 = await sync.syncOnce(); // first tick of this process: push
  assert.equal(r1.pushed, 1, 'only live rows');
  assert.equal(engine.imported[0].keyword, 'a');
  engine.entries = [entry('2840|en|a', T1)]; // the engine now holds it
  const r2 = await sync.syncOnce();
  assert.equal(r2.pushed, 0, 'same boot, cache not low: no push');

  engine.bootId = 'boot-2'; // redeploy
  engine.entries = [];
  const r3 = await sync.syncOnce();
  assert.equal(r3.pushed, 1, 'a restarted engine gets the rows back');
});

test('an engine without the route, or the kill switch, makes it a no-op', async () => {
  engine.status = 404;
  assert.deepEqual(await sync.syncOnce(), { skipped: 'engine has no volume cache route' });
  process.env.VOLUME_CACHE_SYNC = 'off';
  assert.deepEqual(await sync.syncOnce(), { skipped: 'off' });
});

test('a failing database never throws out of a tick', async () => {
  engine.entries = [entry('2840|en|crm', T1)];
  KeywordVolume.bulkWrite = async () => { throw new Error('db down'); };
  assert.deepEqual(await sync.syncOnce(), { skipped: 'error' });
});

test('rowOf / entryOf round trip', () => {
  const row = sync.rowOf(entry('2840|en|crm', T1, 7));
  assert.equal(row._id, '2840|en|crm');
  const e = sync.entryOf(row);
  assert.equal(e.keyword, 'crm');
  assert.equal(e.search_volume, 7);
  assert.equal(sync.rowOf({ key: 'x' }), null);
});
