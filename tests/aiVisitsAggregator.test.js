/**
 * AI Visits: the in-memory aggregator and its flush (aiv/SPEC.md D10, D11,
 * section 5) against an in-memory MongoDB: exact day, page and site rows,
 * the per-kind daily budgets, the distinct path caps, the recent ring and its
 * once-a-minute write, firstBySource, the install check receipt, forgetSite
 * and a delete that races a flush, the bulk write failure rules (retry only
 * what surely failed, never double count) and the memory bounds.
 *
 *   node --test tests/aiVisitsAggregator.test.js
 */
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const mongoose = require('mongoose');

const db = require('./helpers/memoryMongo');
const aggregator = require('../src/services/aiVisits/aggregator');
const AiVisitSite = require('../src/models/AiVisitSite');
const AiVisitDay = require('../src/models/AiVisitDay');
const AiVisitPage = require('../src/models/AiVisitPage');

// The driver's own error classes (the ones mongoose's driver throws).
const driverBulk = require(require.resolve('mongodb/lib/bulk/common.js', {
  paths: [path.dirname(require.resolve('mongoose/package.json'))],
}));
const { MongoBulkWriteError, BulkWriteResult, WriteConcernError, WriteError } = driverBulk;
const MONGOOSE_DIR = path.dirname(require.resolve('mongoose/package.json'));
const driver = require(require.resolve('mongodb', { paths: [MONGOOSE_DIR] }));
const driverPoolErrors = require(require.resolve('mongodb/lib/cmap/errors.js', { paths: [MONGOOSE_DIR] }));

/** A real driver error for a bulk write that could not select a server (nothing was sent). */
async function serverSelectionError() {
  const client = new driver.MongoClient('mongodb://127.0.0.1:1/x', { serverSelectionTimeoutMS: 200 });
  try {
    await client.db('x').collection('y').bulkWrite([{ updateOne: { filter: { a: 1 }, update: { $inc: { n: 1 } }, upsert: true } }], { ordered: false });
  } catch (err) {
    return err;
  } finally {
    await client.close().catch(() => {});
  }
  throw new Error('the bulk write to a closed port did not fail');
}

const emptyResult = (counts = {}) => new BulkWriteResult({ ok: 1, writeErrors: [], writeConcernErrors: [], insertedIds: [], nInserted: 0, nUpserted: 0, nMatched: 0, nModified: 0, nRemoved: 0, upserted: [], ...counts }, false);

const oid = () => new mongoose.Types.ObjectId();
const TODAY = new Date().toISOString().slice(0, 10);
const at = (secondsAgo = 0) => new Date(Date.now() - secondsAgo * 1000);

async function newSite(extra = {}) {
  const site = await AiVisitSite.create({
    organizationId: oid(),
    workspaceId: oid(),
    host: `site-${Math.random().toString(36).slice(2, 8)}.com`,
    publicKey: `aiv_pk_${Math.random().toString(36).slice(2).padEnd(24, 'x').slice(0, 24)}`,
    secretHash: Math.random().toString(16).slice(2).padEnd(64, '0'),
    secretSealed: 'sealed',
    ...extra,
  });
  const ctx = { siteId: String(site._id), workspaceId: String(site.workspaceId), organizationId: String(site.organizationId), host: site.host, extraHosts: [], enabled: true, dailyCap: null };
  return { site, ctx };
}

const dayDoc = (siteId, day = TODAY) => AiVisitDay.findOne({ siteId, day }).lean();
const pageDoc = (siteId, p, day = TODAY) => AiVisitPage.findOne({ siteId, day, path: p }).lean();
const siteDoc = (siteId) => AiVisitSite.findById(siteId).lean();
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const bot = (ctx, extra = {}) => aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/', status: 200, verified: 'unknown', source: 'api', at: at(), ...extra });
const ref = (ctx, extra = {}) => aggregator.record(ctx, { kind: 'ref', assistantId: 'chatgpt', path: '/', source: 'tag', at: at(), ...extra });

/** A MongoBulkWriteError like the driver's for write errors at the given indexes. */
function writeErrorsOf(list) {
  const writeErrors = list.map(({ index, code }) => new WriteError({ index, code, errmsg: `code ${code}` }));
  const result = new BulkWriteResult({ ok: 1, writeErrors, writeConcernErrors: [], insertedIds: [], nInserted: 0, nUpserted: 0, nMatched: 0, nModified: 0, nRemoved: 0, upserted: [] }, false);
  return new MongoBulkWriteError({ message: writeErrors[0].errmsg, code: writeErrors[0].code, writeErrors }, result);
}

/** A MongoBulkWriteError like the driver's for a write concern failure (every op applied). */
function writeConcernError() {
  const wce = new WriteConcernError({ code: 64, errmsg: 'waiting for replication timed out' });
  const result = new BulkWriteResult({ ok: 1, writeErrors: [], writeConcernErrors: [wce], insertedIds: [], nInserted: 0, nUpserted: 1, nMatched: 0, nModified: 0, nRemoved: 0, upserted: [] }, false);
  return new MongoBulkWriteError({ message: 'waiting for replication timed out', code: 64 }, result);
}

/** Capture console.error lines while fn runs. */
async function withErrors(fn) {
  const lines = [];
  const saved = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    await fn(lines);
  } finally {
    console.error = saved;
  }
  return lines;
}

test('before the database is connected a flush keeps the buffer, then writes it once connected', async () => {
  aggregator._reset();
  const ctx = { siteId: String(oid()), workspaceId: String(oid()), dailyCap: null };
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/', status: 200, verified: 'unknown', source: 'api', at: at() }), 'ok');
  const r = await aggregator.flush();
  assert.equal(r.skipped, true);
  assert.equal(aggregator.stats().days, 1, 'still buffered');
  await db.connect();
  await aggregator.flush();
  assert.equal(aggregator.stats().days, 0);
  const doc = await dayDoc(ctx.siteId);
  assert.equal(doc.hits, 1);
});

// The first test connects the database itself (it checks the not yet
// connected path first).
after(async () => {
  aggregator._reset();
  await db.disconnect();
});

beforeEach(async () => {
  aggregator._reset();
  // Most tests read the recent ring after each flush; its once-a-minute write
  // has its own test below.
  aggregator._setLimits({ recentEveryMs: 0 });
  if (mongoose.connection.readyState === 1) await db.clear();
});

test('bot, referral and check events become exact day, page and site rows', async () => {
  const requestedAt = at(120);
  const { site, ctx } = await newSite({ check: { nonce: 'n0nce1', requestedAt } });
  const t1 = at(30);
  const t2 = at(20);
  const t3 = at(10);
  const t4 = at(5);
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/blog/a', status: 200, verified: 'verified', source: 'wordpress', at: t1 }), 'ok');
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'claudebot', path: '/blog/a', status: 404, verified: 'unverified', source: 'wordpress', at: t2 }), 'ok');
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'ccbot', path: '/robots.txt', status: 0, verified: 'unknown', source: 'cloudflare', at: t1 }), 'ok');
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'chatgpt-user', path: '/blog/b', status: 503, verified: 'unknown', source: 'wordpress', at: t1 }), 'ok');
  assert.equal(aggregator.record(ctx, { kind: 'ref', assistantId: 'chatgpt', path: '/blog/a', source: 'tag', at: t3 }), 'ok');
  assert.equal(aggregator.record(ctx, { kind: 'check', path: '/', source: 'wordpress', at: t4, nonce: 'n0nce1' }), 'check');
  const r = await aggregator.flush();
  assert.equal(r.days, 1);
  assert.equal(r.pages, 3);
  assert.equal(r.sites, 1);

  const day = await dayDoc(site._id);
  assert.equal(String(day.workspaceId), ctx.workspaceId);
  assert.equal(day.date.toISOString(), `${TODAY}T00:00:00.000Z`);
  assert.equal(day.hits, 4);
  assert.equal(day.refs, 1);
  assert.equal(day.capped, 0);
  assert.deepEqual(day.bots, {
    gptbot: { n: 1, v: 1, s2: 1 },
    claudebot: { n: 1, u: 1, s4: 1 },
    ccbot: { n: 1, s0: 1 },
    'chatgpt-user': { n: 1, s5: 1 },
  });
  assert.deepEqual(day.assistants, { chatgpt: 1 });
  assert.ok(day.updatedAt instanceof Date);

  const a = await pageDoc(site._id, '/blog/a');
  assert.equal(a.kind, 'page');
  assert.equal(a.n, 2);
  assert.deepEqual(a.b, { gptbot: 1, claudebot: 1 });
  assert.equal(a.rn, 1);
  assert.deepEqual(a.r, { chatgpt: 1 });
  assert.equal(a.e4, 1);
  assert.equal(a.e5, 0);
  assert.equal(a.e0, 0);
  assert.equal(a.last.getTime(), t3.getTime());
  assert.equal(String(a.workspaceId), ctx.workspaceId);
  const robots = await pageDoc(site._id, '/robots.txt');
  assert.equal(robots.kind, 'robots');
  assert.deepEqual(robots.b, { ccbot: 1 });
  assert.equal(robots.e0, 1, 'a hit without a status code has no error data');
  const b = await pageDoc(site._id, '/blog/b');
  assert.equal(b.e5, 1);
  assert.equal(await AiVisitPage.countDocuments({ siteId: site._id }), 3, 'the check made no page row');

  const s = await siteDoc(site._id);
  assert.equal(s.lastEventAt.getTime(), t3.getTime(), 'the check does not count as data');
  assert.equal(s.lastBotAt.getTime(), t2.getTime());
  assert.equal(s.lastRefAt.getTime(), t3.getTime());
  assert.equal(s.firstEventAt.getTime(), t1.getTime());
  assert.equal(s.lastBySource.wordpress.getTime(), t4.getTime(), 'the check proves the tracker');
  assert.equal(s.lastBySource.cloudflare.getTime(), t1.getTime());
  assert.equal(s.lastBySource.tag.getTime(), t3.getTime());
  assert.equal(s.lastBySource.nextjs, null);
  assert.equal(s.firstBySource.wordpress.getTime(), t1.getTime());
  assert.equal(s.firstBySource.cloudflare.getTime(), t1.getTime());
  assert.equal(s.firstBySource.tag.getTime(), t3.getTime());
  assert.equal(s.firstBySource.nextjs, null);
  assert.equal(s.check.receivedAt.getTime(), t4.getTime());
  assert.equal(s.check.source, 'wordpress');
  assert.equal(s.recent.length, 6);
  assert.deepEqual(s.recent.map((e) => [e.kind, e.id]), [
    ['bot', 'gptbot'], ['bot', 'claudebot'], ['bot', 'ccbot'], ['bot', 'chatgpt-user'], ['ref', 'chatgpt'], ['check', 'check'],
  ]);
  assert.deepEqual(
    { ...s.recent[1], at: undefined },
    { at: undefined, kind: 'bot', id: 'claudebot', path: '/blog/a', status: 404, verified: 'unverified', source: 'wordpress' }
  );
  assert.equal(s.recent[2].status, null, 'unknown status is null');
  assert.equal(s.recent[4].verified, null);

  // A second batch adds to the same rows. firstBySource is set once and
  // never moves (firstEventAt can only move back through another process,
  // see the next test).
  const t0 = at(600);
  aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/blog/a', status: 200, verified: 'verified', source: 'wordpress', at: t0 });
  await aggregator.flush();
  const day2 = await dayDoc(site._id);
  assert.equal(day2.hits, 5);
  assert.deepEqual(day2.bots.gptbot, { n: 2, v: 2, s2: 2 });
  assert.equal((await pageDoc(site._id, '/blog/a')).n, 3);
  const s2 = await siteDoc(site._id);
  assert.equal(s2.lastEventAt.getTime(), t3.getTime(), '$max keeps the latest');
  assert.equal(s2.firstBySource.wordpress.getTime(), t1.getTime(), 'firstBySource is set once');
  assert.equal(s2.recent.length, 7);

  // A flush with nothing buffered writes nothing.
  const empty = await aggregator.flush();
  assert.deepEqual([empty.days, empty.pages, empty.sites], [0, 0, 0]);
});

test('firstEventAt is set once and only ever moves back in time (a second process, an earlier event)', async () => {
  const { site, ctx } = await newSite();
  const t1 = at(100);
  aggregator.record(ctx, { kind: 'ref', assistantId: 'perplexity', path: '/', source: 'tag', at: t1 });
  await aggregator.flush();
  assert.equal((await siteDoc(site._id)).firstEventAt.getTime(), t1.getTime());
  // Another process (fresh memory) reports an earlier event.
  aggregator._reset();
  const t0 = at(200);
  aggregator.record(ctx, { kind: 'ref', assistantId: 'perplexity', path: '/', source: 'tag', at: t0 });
  aggregator.record(ctx, { kind: 'ref', assistantId: 'perplexity', path: '/', source: 'tag', at: at(1) });
  await aggregator.flush();
  assert.equal((await siteDoc(site._id)).firstEventAt.getTime(), t0.getTime());
});

test('firstBySource: one guarded write per process, site and source; never moved, also by another process', async () => {
  const { site, ctx } = await newSite();
  const coll = AiVisitSite.collection;
  const real = coll.bulkWrite.bind(coll);
  const sent = [];
  coll.bulkWrite = async (ops, opts) => {
    sent.push(...ops);
    return real(ops, opts);
  };
  try {
    const t1 = at(300);
    bot(ctx, { source: 'wordpress', at: t1 });
    ref(ctx, { at: at(200) });
    await aggregator.flush();
    const firstOps = () => sent.filter((op) => Object.keys(op.updateOne.filter).some((k) => k.startsWith('firstBySource.')));
    assert.equal(firstOps().length, 2, 'wordpress and tag');
    assert.deepEqual(firstOps()[0].updateOne.filter['firstBySource.wordpress'], null, 'guarded: only while unset');
    bot(ctx, { source: 'wordpress', at: at(10) });
    ref(ctx, { at: at(5) });
    await aggregator.flush();
    assert.equal(firstOps().length, 2, 'remembered: no second write in this process');
    const s = await siteDoc(site._id);
    assert.equal(s.firstBySource.wordpress.getTime(), t1.getTime());

    // Another process (fresh memory) with an earlier event: the guard keeps the first value.
    aggregator._reset();
    bot(ctx, { source: 'wordpress', at: at(900) });
    await aggregator.flush();
    assert.equal((await siteDoc(site._id)).firstBySource.wordpress.getTime(), t1.getTime());
  } finally {
    delete coll.bulkWrite;
  }
});

test('install check: a check that arrives after the request, without a nonce, is a receipt; none is when nothing was asked', async () => {
  const { site, ctx } = await newSite({ check: { nonce: 'other', requestedAt: at(60) } });
  aggregator.record(ctx, { kind: 'check', path: '/', source: 'tag', at: at(1) });
  const { site: idle, ctx: idleCtx } = await newSite();
  aggregator.record(idleCtx, { kind: 'check', path: '/', source: 'php', at: at(1) });
  await aggregator.flush();
  const s = await siteDoc(site._id);
  assert.ok(s.check.receivedAt instanceof Date);
  assert.equal(s.check.source, 'tag');
  const i = await siteDoc(idle._id);
  assert.equal(i.check.receivedAt, null);
  assert.equal(i.lastEventAt, null, 'a check is not data');
  assert.ok(i.lastBySource.php instanceof Date);
  assert.equal(await AiVisitDay.countDocuments({ siteId: idle._id }), 0);
});

test('install check: a check with a nonce matches only that nonce, never by time; one without matches by the server time it arrived', async () => {
  const requestedAt = at(60);
  // A stale nonce (an older check) after the request: not this check's receipt.
  const { site: stale, ctx: staleCtx } = await newSite({ check: { nonce: 'current', requestedAt } });
  aggregator.record(staleCtx, { kind: 'check', path: '/?aiv_check=old', source: 'wordpress', at: at(1), nonce: 'old' });
  // The right nonce: a receipt.
  const { site: good, ctx: goodCtx } = await newSite({ check: { nonce: 'current', requestedAt } });
  aggregator.record(goodCtx, { kind: 'check', path: '/?aiv_check=current', source: 'wordpress', at: at(1), nonce: 'current' });
  // No nonce (the tracker dropped the query string), received before the request: not a receipt.
  const { site: early, ctx: earlyCtx } = await newSite({ check: { nonce: 'current', requestedAt } });
  aggregator.record(earlyCtx, { kind: 'check', path: '/', source: 'php', at: at(120) });
  await aggregator.flush();
  assert.equal((await siteDoc(stale._id)).check.receivedAt, null);
  const g = await siteDoc(good._id);
  assert.ok(g.check.receivedAt >= requestedAt, 'receivedAt is never before requestedAt');
  assert.equal((await siteDoc(early._id)).check.receivedAt, null);
});

test('daily cap: bot hits and referrals each have a budget of the plan cap, and the count starts from the stored day', async () => {
  const { site, ctx } = await newSite();
  const capped = { ...ctx, dailyCap: 2 };
  const results = [];
  for (let i = 0; i < 6; i += 1) {
    results.push(aggregator.record(capped, { kind: i % 2 ? 'ref' : 'bot', botId: 'gptbot', assistantId: 'claude', path: `/p${i}`, status: 200, verified: 'unknown', source: 'node', at: at() }));
  }
  assert.deepEqual(results, ['ok', 'ok', 'ok', 'ok', 'capped', 'capped']);
  await aggregator.flush();
  const day = await dayDoc(site._id);
  assert.equal(day.hits, 2);
  assert.equal(day.refs, 2);
  assert.equal(day.capped, 2);
  assert.equal(await AiVisitPage.countDocuments({ siteId: site._id }), 4, 'capped events make no page rows');
  assert.ok((await siteDoc(site._id)).lastEventAt instanceof Date, 'the site still shows it receives data');

  // A restarted process seeds both counts from the stored day doc.
  const { site: other, ctx: otherCtx } = await newSite();
  await AiVisitDay.collection.insertOne({ siteId: other._id, workspaceId: other.workspaceId, day: TODAY, date: new Date(`${TODAY}T00:00:00Z`), hits: 4, refs: 5, capped: 0 });
  const otherCapped = { ...otherCtx, dailyCap: 6 };
  assert.equal(bot(otherCapped), 'ok');
  await tick(150); // the seed read
  assert.equal(bot(otherCapped), 'ok', '4 stored + 2');
  assert.equal(bot(otherCapped), 'capped');
  assert.equal(ref(otherCapped), 'ok', '5 stored + 1');
  assert.equal(ref(otherCapped), 'capped');
  await aggregator.flush();
  const d2 = await dayDoc(other._id);
  assert.equal(d2.hits, 6);
  assert.equal(d2.refs, 6);
  assert.equal(d2.capped, 2);
});

test('daily cap: a flood of referral beacons never stops bot counting (the public key is in every page)', async () => {
  const { site, ctx } = await newSite();
  const capped = { ...ctx, dailyCap: 3 };
  const refs = Array.from({ length: 10 }, (_, i) => ref(capped, { path: `/forged/${i}` }));
  assert.deepEqual(refs.filter((r) => r === 'ok').length, 3);
  const bots = Array.from({ length: 3 }, (_, i) => bot(capped, { path: `/real/${i}` }));
  assert.deepEqual(bots, ['ok', 'ok', 'ok'], 'bot hits keep their own budget');
  await aggregator.flush();
  const day = await dayDoc(site._id);
  assert.deepEqual([day.hits, day.refs, day.capped], [3, 3, 7]);
  assert.deepEqual(day.bots.gptbot, { n: 3, s2: 3 });
});

test('distinct path cap: later paths of the day count under "(other)"', async () => {
  aggregator._setLimits({ maxPathsPerDay: 2 });
  const { site, ctx } = await newSite();
  for (const p of ['/a', '/b', '/c', '/a', '/d']) {
    aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: p, status: 200, source: 'api', at: at() });
  }
  await aggregator.flush();
  const rows = await AiVisitPage.find({ siteId: site._id }).sort({ path: 1 }).lean();
  assert.deepEqual(rows.map((r) => [r.path, r.kind, r.n]), [['(other)', 'other', 2], ['/a', 'page', 2], ['/b', 'page', 1]]);
  const s = await siteDoc(site._id);
  assert.deepEqual(s.recent.map((e) => e.path), ['/a', '/b', '/c', '/a', '/d'], 'recent keeps the real paths');
});

test('distinct path cap: referral paths have their own budget, so forged paths never push bot pages into "(other)"', async () => {
  aggregator._setLimits({ maxPathsPerDay: 2 });
  const { site, ctx } = await newSite();
  for (const p of ['/r1', '/r2', '/r3']) ref(ctx, { path: p });
  for (const p of ['/b1', '/b2', '/r1', '/b3']) bot(ctx, { path: p });
  await aggregator.flush();
  const rows = await AiVisitPage.find({ siteId: site._id }).sort({ path: 1 }).lean();
  assert.deepEqual(rows.map((r) => [r.path, r.n, r.rn]), [
    ['(other)', 1, 1], // /r3 (third referral path) and /b3 (third bot path)
    ['/b1', 1, 0],
    ['/b2', 1, 0],
    ['/r1', 1, 1], // a bot on a referral page uses its row, no new bot path
    ['/r2', 0, 1],
  ]);

  // A restarted process seeds both path sets from the stored rows: every
  // stored row keeps its own path, rows with bot hits fill the bot budget.
  aggregator._reset();
  aggregator._setLimits({ maxPathsPerDay: 2, recentEveryMs: 0 });
  bot(ctx, { path: '/b1' });
  await tick(150);
  bot(ctx, { path: '/b2' });
  bot(ctx, { path: '/b4' });
  ref(ctx, { path: '/r2' });
  ref(ctx, { path: '/r4' });
  ref(ctx, { path: '/r5' });
  await aggregator.flush();
  assert.equal((await pageDoc(site._id, '/b2')).n, 2, 'a stored row keeps its path after a restart');
  assert.equal(await pageDoc(site._id, '/b4'), null, 'the bot budget is full (b1, b2, r1 have bot hits)');
  assert.equal((await pageDoc(site._id, '/r4')).rn, 1, 'one referral-only path (r2) is stored, so one more fits');
  assert.equal(await pageDoc(site._id, '/r5'), null);
  const other = await pageDoc(site._id, '(other)');
  assert.deepEqual([other.n, other.rn], [2, 2]);
});

test('the recent ring keeps the last 50 events, up to 20 new ones per write', async () => {
  const { site, ctx } = await newSite();
  for (let i = 0; i < 30; i += 1) bot(ctx, { path: `/first/${i}`, at: at(200 - i) });
  await aggregator.flush();
  let s = await siteDoc(site._id);
  assert.equal(s.recent.length, 20, 'a write carries the latest 20');
  assert.equal(s.recent[0].path, '/first/10');
  for (const round of ['a', 'b']) {
    for (let i = 0; i < 20; i += 1) bot(ctx, { path: `/${round}/${i}`, at: at(100 - i) });
    await aggregator.flush();
  }
  s = await siteDoc(site._id);
  assert.equal(s.recent.length, 50);
  assert.equal(s.recent[0].path, '/first/20');
  assert.equal(s.recent[49].path, '/b/19');
});

test('the recent ring is written at most once a minute per site; waiting entries go with the next due write or the shutdown flush', async () => {
  aggregator._setLimits({ recentEveryMs: 60 * 1000 });
  const { site, ctx } = await newSite();
  const coll = AiVisitSite.collection;
  const real = coll.bulkWrite.bind(coll);
  let pushes = 0;
  coll.bulkWrite = async (ops, opts) => {
    pushes += ops.filter((op) => op.updateOne.update.$push).length;
    return real(ops, opts);
  };
  try {
    bot(ctx, { path: '/one' });
    await aggregator.flush();
    assert.equal(pushes, 1);
    // Four more flushes inside the minute: counts and $max land, the ring waits.
    for (let i = 0; i < 4; i += 1) {
      bot(ctx, { path: `/wait/${i}` });
      aggregator.record(ctx, { kind: 'check', path: '/', source: 'api', at: at() });
      await aggregator.flush();
    }
    assert.equal(pushes, 1, 'no ring rewrite inside the minute');
    const mid = await siteDoc(site._id);
    assert.equal(mid.recent.length, 1);
    assert.equal((await dayDoc(site._id)).hits, 5, 'counts are not held back');
    assert.ok(mid.lastEventAt.getTime() >= at(5).getTime(), '$max lands every flush');
    // Shutdown: the waiting entries are written, with one check only.
    await aggregator.stop();
    assert.equal(pushes, 2);
    const s = await siteDoc(site._id);
    assert.deepEqual(s.recent.map((e) => e.path), ['/one', '/wait/0', '/wait/1', '/wait/2', '/wait/3', '/']);
    assert.equal(s.recent.filter((e) => e.kind === 'check').length, 1, 'checks never flood the ring');
  } finally {
    delete coll.bulkWrite;
  }
});

test('forgetSite drops buffered rows of a deleted site, and its late events are ignored', async () => {
  const { site, ctx } = await newSite();
  const { site: kept, ctx: keptCtx } = await newSite();
  aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/', status: 200, source: 'api', at: at() });
  aggregator.record(keptCtx, { kind: 'bot', botId: 'gptbot', path: '/', status: 200, source: 'api', at: at() });
  aggregator.forgetSite(site._id);
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/', status: 200, source: 'api', at: at() }), 'ignored');
  await aggregator.flush();
  assert.equal(await AiVisitDay.countDocuments({ siteId: site._id }), 0);
  assert.equal(await AiVisitPage.countDocuments({ siteId: site._id }), 0);
  assert.equal((await siteDoc(site._id)).lastEventAt, null);
  assert.equal((await dayDoc(kept._id)).hits, 1);
});

test('a delete that races a running flush: the flush removes the deleted site\'s rows again after its upserts land', async () => {
  const { site, ctx } = await newSite();
  const { site: kept, ctx: keptCtx } = await newSite();
  bot(ctx, { path: '/gone' });
  bot(keptCtx, { path: '/kept' });
  const coll = AiVisitPage.collection;
  const real = coll.bulkWrite.bind(coll);
  let release;
  const gate = new Promise((r) => { release = r; });
  let entered;
  const inside = new Promise((r) => { entered = r; });
  coll.bulkWrite = async (ops, opts) => {
    entered();
    await gate;
    return real(ops, opts);
  };
  try {
    const running = aggregator.flush();
    await inside;
    // sites.deleteSite while the page upserts are in flight.
    await AiVisitSite.deleteOne({ _id: site._id });
    aggregator.forgetSite(site._id);
    await Promise.all([AiVisitDay.deleteMany({ siteId: site._id }), AiVisitPage.deleteMany({ siteId: site._id })]);
    release();
    const r = await running;
    assert.equal(r.raced, 1);
  } finally {
    delete coll.bulkWrite;
  }
  assert.equal(await AiVisitDay.countDocuments({ siteId: site._id }), 0);
  assert.equal(await AiVisitPage.countDocuments({ siteId: site._id }), 0, 'no orphan rows');
  assert.equal((await dayDoc(kept._id)).hits, 1);
  assert.equal((await pageDoc(kept._id, '/kept')).n, 1);
});

test('bad input is ignored: unknown kinds, ids that are not safe keys, bad site ids', async () => {
  const { ctx } = await newSite();
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: 'bots.x', path: '/', at: at() }), 'ignored');
  assert.equal(aggregator.record(ctx, { kind: 'bot', botId: '$where', path: '/', at: at() }), 'ignored');
  assert.equal(aggregator.record(ctx, { kind: 'ref', assistantId: '', path: '/', at: at() }), 'ignored');
  assert.equal(aggregator.record(ctx, { kind: 'visit', path: '/', at: at() }), 'ignored');
  assert.equal(aggregator.record({ ...ctx, siteId: 'nope' }, { kind: 'bot', botId: 'gptbot', path: '/', at: at() }), 'ignored');
  assert.equal(aggregator.record(null, { kind: 'bot', botId: 'gptbot' }), 'ignored');
  assert.equal(aggregator.stats().days, 0);
  // A source outside the list is never used as a key.
  aggregator.record(ctx, { kind: 'bot', botId: 'gptbot', path: '/', status: 200, source: 'evil.$x', at: at() });
  await aggregator.flush();
  const s = await siteDoc(ctx.siteId);
  assert.deepEqual(Object.keys(s.lastBySource).sort(), [...AiVisitSite.SOURCES].sort());
  assert.deepEqual(Object.keys(s.firstBySource).sort(), [...AiVisitSite.SOURCES].sort());
  assert.equal(s.recent[0].source, null);
});

test('failureOf reads the driver errors: listed write errors, a write concern error, anything else is unknown', () => {
  const f = aggregator._failureOf;
  assert.deepEqual(f(new Error('connection reset')), { unknown: true });
  assert.deepEqual(f(null), { unknown: true });
  assert.deepEqual(f(writeConcernError()), { retry: new Set(), drop: new Set() }, 'applied: nothing to redo');
  assert.deepEqual(f(writeErrorsOf([{ index: 1, code: 11000 }, { index: 3, code: 121 }])), { retry: new Set([1]), drop: new Set([3]) });
  // A driver error wrapped as a bulk write error (no write errors, no write concern error).
  const wrapped = new MongoBulkWriteError(new Error('server selection timed out'), new BulkWriteResult({ ok: 1, writeErrors: [], writeConcernErrors: [], insertedIds: [], nInserted: 0, nUpserted: 0, nMatched: 0, nModified: 0, nRemoved: 0, upserted: [] }, false));
  assert.deepEqual(f(wrapped), { unknown: true });
});

test('failureOf: only "not connected" proves nothing reached the server; a selection error may hide an applied write (V2-2, V3b-1)', async () => {
  const f = aggregator._failureOf;
  const real = await serverSelectionError();
  const selection = real.name === 'MongoServerSelectionError' ? real : real.errorResponse;
  assert.equal(selection.name, 'MongoServerSelectionError', `the driver answered ${real.name}`);
  // A retryable write whose answer was lost is retried; the retry's selection
  // error replaces the network error, so the chunk may have been applied.
  assert.deepEqual(f(real), { unknown: true }, 'the error the driver threw');
  assert.deepEqual(f(selection), { unknown: true }, 'thrown as is');
  assert.deepEqual(f(new MongoBulkWriteError(selection, emptyResult())), { unknown: true }, 'wrapped by the bulk write');
  assert.deepEqual(f(new driver.MongoNotConnectedError('Client must be connected before running operations')), { unsent: true });
  const pool = { address: '127.0.0.1:27017', serverError: null };
  assert.deepEqual(f(new MongoBulkWriteError(new driverPoolErrors.PoolClearedError(pool), emptyResult())), { unknown: true });
  // An in-use connection cut by the monitor: the command may have gone out.
  assert.deepEqual(f(new MongoBulkWriteError(new driverPoolErrors.PoolClearedOnNetworkError(pool), emptyResult())), { unknown: true });
  // Part of the chunk was applied (the driver split it): not "never sent".
  assert.deepEqual(f(new MongoBulkWriteError(selection, emptyResult({ nMatched: 2 }))), { unknown: true });
  assert.deepEqual(f(new MongoBulkWriteError(selection, emptyResult({ upserted: [{ index: 0, _id: oid() }] }))), { unknown: true });
  assert.deepEqual(f(new driver.MongoNetworkError('connection reset')), { unknown: true });
});

test('bulk write never sent (client not connected): every row is kept for the next flush, at most 5 times, then dropped (V2-2)', async () => {
  const neverSent = new driver.MongoNotConnectedError('Client must be connected before running operations');
  const colls = [AiVisitDay.collection, AiVisitPage.collection, AiVisitSite.collection];
  const sent = { pages: 0 };
  const breakAll = () => {
    for (const c of colls) {
      c.bulkWrite = async () => {
        if (c === AiVisitPage.collection) sent.pages += 1;
        throw neverSent;
      };
    }
  };
  const restore = () => { for (const c of colls) delete c.bulkWrite; };
  aggregator._setLimits({ chunkSize: 2 });
  const { site, ctx } = await newSite();
  const errors = await withErrors(async () => {
    try {
      // 1. The primary cannot be reached for one flush: nothing is lost.
      for (let i = 0; i < 5; i += 1) bot(ctx, { path: `/p${i}` });
      breakAll();
      const r1 = await aggregator.flush();
      assert.equal(r1.dropped, 0);
      assert.equal(r1.retried, 1 + 5 + 1, 'the day row, 5 page rows and the site row');
      assert.equal(sent.pages, 1, 'the page chunks after the first one are not sent');
      restore();
      bot(ctx, { path: '/p0' });
      const r2 = await aggregator.flush();
      assert.deepEqual([r2.retried, r2.dropped], [0, 0]);
      const day = await dayDoc(site._id);
      assert.equal(day.hits, 6, 'the kept hits land once, with the new one');
      assert.equal((await pageDoc(site._id, '/p0')).n, 2);
      assert.equal(await AiVisitPage.countDocuments({ siteId: site._id }), 5);
      const s = await siteDoc(site._id);
      assert.ok(s.lastEventAt instanceof Date);
      assert.equal(s.recent.length, 6, 'the recent push that never went out is sent once');

      // 2. Still unreachable after 5 tries: dropped and logged.
      const { site: s2, ctx: c2 } = await newSite();
      bot(c2);
      breakAll();
      for (let i = 1; i <= 5; i += 1) {
        const r = await aggregator.flush();
        assert.deepEqual([r.retried > 0, r.dropped], [true, 0], `flush ${i}`);
      }
      const last = await aggregator.flush();
      assert.equal(last.retried, 0);
      assert.ok(last.dropped >= 2, `dropped ${last.dropped}`);
      restore();
      await aggregator.flush();
      assert.equal(await dayDoc(s2._id), null, 'never written after it was dropped');
    } finally {
      restore();
    }
  });
  assert.ok(errors.some((e) => /flush failed for 7 row\(s\), retrying with the next flush: /.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /dropped \d+ row\(s\) after 5 tries, the database could not be reached/.test(e)), errors.join('\n'));
  assert.ok(!errors.some((e) => /not retried so nothing counts twice/.test(e)), 'nothing was dropped as "may have been written"');
});

test('server selection error: the chunk it hit is dropped (it may have been applied), later chunks were never sent and land once (V3b-1)', async () => {
  const selectionError = await serverSelectionError();
  aggregator._setLimits({ chunkSize: 2 });
  const coll = AiVisitPage.collection;
  let calls = 0;
  const { site, ctx } = await newSite();
  for (let i = 0; i < 5; i += 1) bot(ctx, { path: `/p${i}` });
  const errors = await withErrors(async () => {
    try {
      coll.bulkWrite = async () => { calls += 1; throw selectionError; };
      const r1 = await aggregator.flush();
      assert.equal(calls, 1, 'the page chunks after the failed one are not sent');
      assert.equal(r1.dropped, 2, 'the 2 page rows of the chunk that hit the error');
      assert.equal(r1.retried, 3, 'the 3 page rows that were never sent');
      delete coll.bulkWrite;
      const r2 = await aggregator.flush();
      assert.deepEqual([r2.retried, r2.dropped], [0, 0]);
      const pages = await AiVisitPage.find({ siteId: site._id }).lean();
      assert.equal(pages.length, 3, 'the kept rows land once');
      assert.ok(pages.every((p) => p.n === 1), 'no row counted twice');
      assert.equal((await dayDoc(site._id)).hits, 5, 'the day row was not affected');
    } finally {
      delete coll.bulkWrite;
    }
  });
  assert.ok(errors.some((e) => /not retried so nothing counts twice/.test(e)), errors.join('\n'));
});

test('bulk write failures: unknown outcomes are dropped, a write concern error is not redone, only transient write errors retry once', async () => {
  const coll = AiVisitDay.collection;
  const realBulkWrite = coll.bulkWrite.bind(coll);
  const errors = await withErrors(async () => {
    try {
      // 1. Unknown outcome (network): the day row is dropped, never retried.
      const { site, ctx } = await newSite();
      coll.bulkWrite = async () => { throw new Error('connection reset'); };
      bot(ctx);
      const r1 = await aggregator.flush();
      assert.deepEqual([r1.retried, r1.dropped], [0, 1]);
      assert.equal(await AiVisitDay.countDocuments({ siteId: site._id }), 0);
      assert.equal((await pageDoc(site._id, '/')).n, 1, 'the other collections were written');
      delete coll.bulkWrite;
      bot(ctx);
      await aggregator.flush();
      assert.equal((await dayDoc(site._id)).hits, 1, 'only the new hit: the dropped row never comes back');

      // 2. A write concern error after the ops were applied: counted exactly once.
      const { site: s2, ctx: c2 } = await newSite();
      coll.bulkWrite = async (ops, opts) => {
        await realBulkWrite(ops, opts);
        throw writeConcernError();
      };
      bot(c2);
      const r2 = await aggregator.flush();
      assert.deepEqual([r2.retried, r2.dropped], [0, 0]);
      delete coll.bulkWrite;
      await aggregator.flush();
      assert.equal((await dayDoc(s2._id)).hits, 1, 'not written twice');

      // 3. A transient write error on one op: only that op is retried, once.
      const { site: s3, ctx: c3 } = await newSite();
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      bot(c3);
      bot(c3, { at: yesterday });
      coll.bulkWrite = async (ops, opts) => {
        await realBulkWrite(ops.filter((_, i) => i !== 1), opts);
        throw writeErrorsOf([{ index: 1, code: 11000 }]);
      };
      const r3 = await aggregator.flush();
      assert.deepEqual([r3.retried, r3.dropped], [1, 0]);
      delete coll.bulkWrite;
      await aggregator.flush();
      assert.equal((await dayDoc(s3._id, TODAY)).hits, 1);
      assert.equal((await dayDoc(s3._id, yesterday.toISOString().slice(0, 10))).hits, 1);

      // 4. A write error that will not pass (validation): dropped at once.
      const { site: s4, ctx: c4 } = await newSite();
      coll.bulkWrite = async () => { throw writeErrorsOf([{ index: 0, code: 121 }]); };
      bot(c4);
      const r4 = await aggregator.flush();
      assert.deepEqual([r4.retried, r4.dropped], [0, 1]);
      delete coll.bulkWrite;
      await aggregator.flush();
      assert.equal(await dayDoc(s4._id), null);

      // 5. A transient error twice: dropped after the one retry.
      const { site: s5, ctx: c5 } = await newSite();
      coll.bulkWrite = async () => { throw writeErrorsOf([{ index: 0, code: 112 }]); };
      bot(c5);
      assert.equal((await aggregator.flush()).retried, 1);
      assert.equal((await aggregator.flush()).dropped, 1);
      delete coll.bulkWrite;
      await aggregator.flush();
      assert.equal(await dayDoc(s5._id), null);
    } finally {
      delete coll.bulkWrite;
    }
  });
  assert.ok(errors.some((e) => /dropped 1 row\(s\) that may not have been written, not retried so nothing counts twice: connection reset/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /flush failed for 1 row\(s\), retrying with the next flush/.test(e)));
});

test('bulk write failures on the site row: idempotent parts are retried, the recent push never twice', async () => {
  const siteColl = AiVisitSite.collection;
  const realSiteWrite = siteColl.bulkWrite.bind(siteColl);
  await withErrors(async () => {
    try {
      // The main update (index 0: $max + recent) failed with a transient
      // write error, the firstEventAt update landed: main is retried.
      const { site: a, ctx: ca } = await newSite();
      siteColl.bulkWrite = async (ops, opts) => {
        await realSiteWrite(ops.filter((_, i) => i !== 0), opts);
        throw writeErrorsOf([{ index: 0, code: 11000 }]);
      };
      bot(ca, { path: '/x' });
      await aggregator.flush();
      delete siteColl.bulkWrite;
      const half = await siteDoc(a._id);
      assert.ok(half.firstEventAt instanceof Date);
      assert.equal(half.recent.length, 0);
      await aggregator.flush();
      const whole = await siteDoc(a._id);
      assert.equal(whole.recent.length, 1);
      assert.ok(whole.lastEventAt instanceof Date);

      // Every site update applied, then the connection broke (unknown): the
      // idempotent parts go again, the recent push does not.
      const { site: b, ctx: cb } = await newSite({ check: { nonce: 'n1', requestedAt: at(60) } });
      siteColl.bulkWrite = async (ops, opts) => {
        await realSiteWrite(ops, opts);
        throw new Error('connection reset');
      };
      bot(cb, { path: '/y' });
      aggregator.record(cb, { kind: 'check', path: '/?aiv_check=n1', source: 'api', at: at(), nonce: 'n1' });
      const r = await aggregator.flush();
      assert.equal(r.dropped, 1, 'the recent push');
      delete siteColl.bulkWrite;
      await aggregator.flush();
      const s = await siteDoc(b._id);
      assert.equal(s.recent.length, 2, 'no duplicate entries');
      assert.ok(s.check.receivedAt instanceof Date);
      assert.ok(s.firstBySource.api instanceof Date);
    } finally {
      delete siteColl.bulkWrite;
    }
  });
});

test('writes go out in chunks of one server command; a failed chunk never covers the others', async () => {
  aggregator._setLimits({ chunkSize: 2 });
  const { site, ctx } = await newSite();
  for (let i = 0; i < 5; i += 1) bot(ctx, { path: `/c/${i}` });
  const coll = AiVisitPage.collection;
  const real = coll.bulkWrite.bind(coll);
  const sizes = [];
  coll.bulkWrite = async (ops, opts) => {
    sizes.push(ops.length);
    if (sizes.length === 2) throw new Error('connection reset');
    return real(ops, opts);
  };
  try {
    await withErrors(async () => {
      const r = await aggregator.flush();
      assert.deepEqual(sizes, [2, 2, 1]);
      assert.equal(r.pages, 3);
      assert.equal(r.dropped, 2);
    });
  } finally {
    delete coll.bulkWrite;
  }
  assert.equal(await AiVisitPage.countDocuments({ siteId: site._id }), 3);
});

test('memory: cap state is kept for days an event can still land on, for a bounded number of site days', async () => {
  aggregator._setLimits({ maxSiteStates: 3 });
  const sites = [];
  for (let i = 0; i < 5; i += 1) sites.push((await newSite()).ctx);
  for (const ctx of sites) bot(ctx);
  assert.equal(aggregator.stats().dailyStates, 3, 'the least recently used site days went first');
  // An old day's state is dropped at the next flush.
  bot(sites[4], { at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
  assert.equal(aggregator.stats().dailyStates, 3);
  await aggregator.flush();
  assert.equal(aggregator.stats().dailyStates, 2);
  // Recent-ring times older than the push interval are dropped too.
  assert.ok(aggregator.stats().recentWrittenAt <= 3);
});

test('start/stop: stop flushes what is buffered; the timer never keeps the process alive', async () => {
  const { site, ctx } = await newSite();
  aggregator.start();
  aggregator.start();
  assert.equal(aggregator.stats().running, true);
  aggregator.record(ctx, { kind: 'ref', assistantId: 'gemini', path: '/x', source: 'tag', at: at() });
  const r = await aggregator.stop();
  assert.equal(aggregator.stats().running, false);
  assert.equal(r.days, 1);
  assert.equal((await dayDoc(site._id)).refs, 1);
});

test('statusBucket maps statuses to s0 and s2..s5', () => {
  const b = aggregator.statusBucket;
  assert.deepEqual([b(200), b(204), b(301), b(404), b(410), b(500), b(599)], ['s2', 's2', 's3', 's4', 's4', 's5', 's5']);
  assert.deepEqual([b(0), b(100), b(199), b(600), b('200'), b(null), b(200.5)], ['s0', 's0', 's0', 's0', 's2', 's0', 's0']);
});
