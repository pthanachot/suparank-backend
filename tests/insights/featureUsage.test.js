/**
 * Counting the use of features: which answer counts as what, who is left out,
 * and what the rows look like. The middleware runs on a small app with the
 * same mount paths as index.js.
 */
const h = require('./helpers');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { model, service, ago, person, profile } = h;

const featureUsage = require('../../src/middleware/featureUsage');
const { trackingOn } = service('settings');
const counters = service('featureCounters');
const { resultOf } = featureUsage;

const SEARCH = '/api/workspace/1042/keywords/search';
let server;
let base;
let answer; // what the route does now
let user;
let extra; // more fields on req

async function call(path = SEARCH, method = 'POST', headers = {}) {
  const res = await fetch(base + path, { method, headers }).catch((e) => e);
  if (res.text) await res.text().catch(() => {});
  await new Promise((r) => { setTimeout(r, 15); });
  return res;
}
const rows = () => model('FeatureDaily').find({}).lean();
const counted = () => counters._peek().map((e) => [e.f, e.a, e.ok, e.lim, e.err].join(' '));

before(async () => {
  await h.start();
  const app = express();
  app.use('/api/', featureUsage);
  app.use('/api', (req, _res, next) => { req.user = user; Object.assign(req, extra); next(); });
  const router = express.Router();
  const run = (req, res, next) => answer(req, res, next);
  router.post('/:workspaceNumber/keywords/search', run);
  router.get('/:workspaceNumber/keywords/detail', run);
  router.post('/:workspaceNumber/not-in-the-list', run);
  app.use('/api/workspace', router);
  const orgs = express.Router();
  orgs.post('/organizations/:orgId/members', run);
  app.use('/api/org', orgs);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
}, { timeout: 120000 });
after(async () => { server.close(); await h.db.disconnect(); });
beforeEach(async () => { await h.reset(); user = null; extra = {}; answer = (_req, res) => res.json({ ok: true }); });

describe('what an answer counts as', () => {
  it('follows the table of the contract', () => {
    for (const s of [200, 201, 204, 302, 304]) assert.equal(resultOf(s), 'ok');
    assert.equal(resultOf(402), 'lim');
    for (const code of featureUsage.LIMIT_CODES) {
      assert.equal(resultOf(403, code), 'lim');
      assert.equal(resultOf(429, code), 'lim');
      assert.equal(resultOf(400, code), 'err');
    }
    for (const s of [400, 408, 409, 413, 415, 422, 500, 502, 503]) assert.equal(resultOf(s), 'err');
    for (const [s, code] of [[401], [403], [403, 'FORBIDDEN'], [404], [410], [429], [429, undefined]]) assert.equal(resultOf(s, code), null);
  });

  it('counts a request, a limit and an error', async () => {
    await call();
    answer = (_req, res) => res.status(429).json({ error: 'x', code: 'QUOTA_EXCEEDED' });
    await call();
    answer = (_req, res) => res.status(429).json({ error: 'rate_limited' });
    await call();
    answer = (_req, res) => res.status(500).json({ error: 'x' });
    await call();
    assert.deepEqual(counted(), ['keyword-research search 1 1 1']);
  });

  it('counts an error that a handler gave to next(), although Express has lost the mount path', async () => {
    answer = (_req, _res, next) => next(new Error('broken'));
    const res = await call();
    assert.equal(res.status, 500);
    assert.deepEqual(counted(), ['keyword-research search 0 0 1']);
  });

  it('counts a stream that opened as ok, also when the browser leaves', async () => {
    answer = (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: 1\n\n'); };
    const stop = new AbortController();
    const res = await fetch(base + SEARCH, { method: 'POST', signal: stop.signal });
    assert.equal(res.status, 200);
    assert.deepEqual(counted(), [], 'not before it ends');
    stop.abort();
    await new Promise((r) => { setTimeout(r, 40); });
    assert.deepEqual(counted(), ['keyword-research search 1 0 0']);
  });

  it('does not count a request that was stopped before an answer', async () => {
    answer = () => {};
    const stop = new AbortController();
    const wait = fetch(base + SEARCH, { method: 'POST', signal: stop.signal }).catch(() => null);
    await new Promise((r) => { setTimeout(r, 30); });
    stop.abort();
    await wait;
    await new Promise((r) => { setTimeout(r, 40); });
    assert.deepEqual(counted(), []);
  });

  it('counts neither a route outside the catalog nor an unknown address', async () => {
    await call('/api/workspace/1042/not-in-the-list');
    await call('/api/workspace/1042/nothing-here');
    assert.deepEqual(counted(), []);
  });

  it('puts the time into the right bucket', () => {
    for (const ms of [0, 99, 100, 299, 300, 2999, 3000, 119999, 120000, 9e6]) counters.add('', '', 'editor', 'open', 'ok', ms);
    assert.deepEqual(counters._peek()[0].h, [2, 2, 1, 1, 1, 0, 1, 2]);
  });
});

describe('who does not count', () => {
  it('leaves out support sessions, white label addresses and clients', async () => {
    const p = await person();
    user = { userId: p._id, impersonatedBy: 'x' }; await call();
    user = { userId: p._id, tenantOrgId: 'x' }; await call();
    user = { userId: p._id }; extra = { workspaceRole: 'client' }; await call();
    assert.deepEqual(counted(), []);
  });

  it('leaves out staff, clients on other routes and deleted people when it writes', async () => {
    const boss = await person({ email: 'boss@example.com' });
    const owner = await person();
    const client = await person({ own: false });
    await h.seat(owner.org._id, client._id, 'client');
    const gone = await person({ status: 'deleted' });
    for (const p of [boss, client, gone, owner, { _id: h.id() }]) { user = { userId: p._id }; await call(); }
    await counters.drain();
    assert.deepEqual((await rows()).map((r) => String(r.u)), [owner.id]);
  });

  it('does nothing when the kill switch is off', async () => {
    process.env.USAGE_TRACKING = 'off';
    try {
      assert.equal(trackingOn(), false);
      assert.equal((await call()).status, 200);
      assert.deepEqual(counted(), []);
    } finally { delete process.env.USAGE_TRACKING; }
  });

  it('never breaks an answer when counting fails', async () => {
    const { add } = counters;
    const error = console.error;
    console.error = () => {};
    counters.add = () => { throw new Error('boom'); };
    try { assert.equal((await call()).status, 200); } finally { counters.add = add; console.error = error; }
  });
});

describe('an address that somebody made up', () => {
  it('cannot lose the counts of everybody else', async () => {
    const p = await person();
    user = { userId: p._id };
    await call();
    // validateIdParams answers 400 for these, and a 400 counts as an error.
    answer = (_req, res) => res.status(400).json({ error: 'bad id' });
    for (const bad of ['abc', '123456789012', '$ne', 'x'.repeat(300)]) await call(`/api/org/organizations/${bad}/members`);
    assert.ok(counters._peek().every((e) => e.o === ''), 'only a real id is held in memory');
    await counters.drain();
    assert.deepEqual((await rows()).map((r) => [r.f, r.ok || 0, r.err || 0]).sort(), [['keyword-research', 1, 0], ['team', 0, 4]]);
  });

  it('one row that cannot be written leaves the others alone', async () => {
    const p = await person();
    counters.add(p.id, 'abc', 'editor', 'create', 'ok', 1);
    counters.add('not-an-id', '', 'editor', 'create', 'ok', 1);
    counters.add(p.id, '', 'editor', 'open', 'ok', 1);
    await counters.drain();
    assert.deepEqual((await rows()).map((r) => r.a), ['open']);
  });
});

describe('two servers at once', () => {
  it('a row that both make at the same moment has the counts of both', async () => {
    const p = await person();
    const col = model('FeatureDaily').collection;
    const real = col.bulkWrite;
    let first = true;
    col.bulkWrite = async function racing(ops, options) {
      if (first) {
        first = false;
        // The other server was a moment faster with the first of our two rows.
        await real.call(col, [ops[0]], options);
        const { filter, update } = ops[0].updateOne;
        const clash = { insertOne: { document: { ...filter, ...update.$inc } } };
        return real.call(col, [clash, ...ops.slice(1)], options);
      }
      return real.call(col, ops, options);
    };
    const error = console.error;
    console.error = () => {};
    try {
      counters.add(p.id, '', 'editor', 'create', 'ok', 1);
      counters.add(p.id, '', 'editor', 'open', 'ok', 1);
      await counters.drain();
    } finally { col.bulkWrite = real; console.error = error; }
    assert.deepEqual((await rows()).map((r) => [r.a, r.ok]).sort(), [['create', 2], ['open', 1]]);
  });
});

describe('the rows', () => {
  it('hold day, account, plan and counts, and nothing about the browser', async () => {
    const p = await person();
    user = { userId: p._id };
    await call(SEARCH, 'POST', { 'User-Agent': 'SecretBrowser/1', 'X-Forwarded-For': '10.1.2.3', Cookie: '_sr_analytics=Qm3xT0b_9kLr2-Va' });
    answer = (_req, res) => res.status(402).json({ code: 'INSUFFICIENT_CREDITS' });
    await call();
    await counters.drain();
    const [row] = await rows();
    assert.deepEqual(Object.keys(row).sort().join(), '_id,a,d,f,fl,ft,h0,lim,o,ok,pl,u');
    assert.deepEqual([row.d, row.f, row.a, row.ok, row.lim, row.pl, String(row.u), String(row.o)],
      [new Date().toISOString().slice(0, 10), 'keyword-research', 'search', 1, 1, 'free', p.id, String(p.org._id)]);
    const text = JSON.stringify(row);
    for (const s of ['SecretBrowser', '10.1.2.3', '127.0.0.1', 'Qm3xT0b', '1042']) assert.ok(!text.includes(s), s);
  });

  it('take the organization of the workspace, not of the person', async () => {
    const owner = await person();
    const member = await person();
    await h.sub(owner.org._id, { planId: 'agency-monthly', currentPeriodEnd: ago(-20), payments: [[ago(1), 299]] });
    user = { userId: member._id };
    extra = { workspace: { organizationId: owner.org._id } };
    await call();
    extra = {};
    await call();
    await counters.drain();
    assert.deepEqual((await rows()).map((r) => [String(r.o), r.pl]).sort((a, b) => (a[1] < b[1] ? -1 : 1)),
      [[String(owner.org._id), 'agency'], [String(member.org._id), 'free']]);
  });

  it('add up over several writes', async () => {
    const p = await person();
    user = { userId: p._id };
    await call(); await counters.drain();
    await call(); await call(); await counters.drain();
    const all = await rows();
    assert.deepEqual([all.length, all[0].ok, all[0].h0], [1, 3, 3]);
  });

  it('exist for signed out use too, without a person', async () => {
    await call();
    await counters.drain();
    const [row] = await rows();
    assert.deepEqual([row.u, row.o, row.pl, row.ok], [null, null, undefined, 1]);
  });

  it('write at once when 20,000 keys are held', async () => {
    const people = service('personInfo');
    const p = await person();
    for (let i = 0; i < counters.MAX_KEYS + 5; i++) counters.add('', '', `f${i}`, 'x', 'ok', 1);
    assert.ok(counters._size() <= 5);
    counters.add(p.id, '', 'editor', 'create', 'ok', 1);
    await counters.drain();
    await counters.drain();
    assert.equal(await model('FeatureDaily').countDocuments({}), counters.MAX_KEYS + 6);
    assert.equal((await people.personInfo(p.id)).plan, 'free');
  });

  it('make the step "met a limit" of the account', async () => {
    const p = await person({ at: ago(2) });
    user = { userId: p._id };
    answer = (_req, res) => res.status(402).json({ code: 'INSUFFICIENT_CREDITS' });
    await call();
    await counters.drain();
    await h.refresh(p);
    const [row] = await rows();
    assert.equal(+(await profile(p)).s9, +row.fl);
  });
});
