/**
 * The engine's UpdatePlan writes through PATCH /api/internal/cfs/:ws/:c/write
 * (contextController.internalWrite). validateOps accepts /constraints (B66:
 * the writer's section and word limits) but the save path copied only a fixed
 * list of fields back onto the plan, and `constraints` was not on it: the
 * write answered "Applied" and the limits were silently dropped.
 *
 * Runs against a REAL in-memory MongoDB so the save and the reload are real.
 * Workspace and Content lookups are stubbed: only the Plan round trip matters.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Plan = require('../src/models/Plan');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const contextController = require('../src/controllers/contextController');

const CONTENT_ID = new mongoose.Types.ObjectId();
const WS_ID = new mongoose.Types.ObjectId();
const content = {
  _id: CONTENT_ID, workspaceId: WS_ID, contentNumber: 7, title: 'T', activePlanId: null,
  targetKeywords: [], competitors: [], blocks: [], benchmark: {},
};

const restores = [];
function stub(obj, key, fn) {
  const orig = obj[key];
  obj[key] = fn;
  restores.push(() => { obj[key] = orig; });
}

function makeRes() {
  return {
    statusCode: 200, body: null, headersSent: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
  };
}

async function write(ops) {
  const req = { params: { workspaceNumber: '1', contentNumber: '7' }, query: { path: '/plans/active.md' }, body: { ops } };
  const res = makeRes();
  await contextController.internalWrite(req, res);
  return res;
}

const saved = async () => (await Plan.findOne({ contentId: CONTENT_ID }).lean()).constraints;

before(async () => {
  await connect();
  stub(Workspace, 'findOne', async () => ({ _id: WS_ID, workspaceNumber: 1 }));
  stub(Content, 'findByNumber', async () => content);
});

after(async () => {
  while (restores.length) restores.pop()();
  await disconnect();
});

beforeEach(async () => {
  await clear();
  await Plan.create({ contentId: CONTENT_ID, workspaceId: WS_ID, contentNumber: 7, version: 1, status: 'draft' });
});

test('replace /constraints/maxSections is saved and returned to the engine', async () => {
  const res = await write([{ op: 'replace', path: '/constraints/maxSections', value: 6 }]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.plan.constraints.maxSections, 6, 'the Go-shape response carries the new limit');
  assert.deepEqual(await saved(), { minSections: 0, maxSections: 6, targetWords: 0 });
});

test('replace /constraints with a whole object is saved; fields it leaves out are 0 (not stated)', async () => {
  const res = await write([{ op: 'replace', path: '/constraints', value: { minSections: 6, maxSections: 8 } }]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(await saved(), { minSections: 6, maxSections: 8, targetWords: 0 });
  const res2 = await write([{ op: 'replace', path: '/constraints/targetWords', value: 1800 }]);
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(await saved(), { minSections: 6, maxSections: 8, targetWords: 1800 });
});

test('remove /constraints resets the limits to not stated', async () => {
  await Plan.updateOne({ contentId: CONTENT_ID }, { $set: { constraints: { minSections: 6, maxSections: 8, targetWords: 1800 } } });
  const res = await write([{ op: 'remove', path: '/constraints' }]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(await saved(), { minSections: 0, maxSections: 0, targetWords: 0 });
});

test('a write that does not touch /constraints keeps the limits the writer stated', async () => {
  await Plan.updateOne({ contentId: CONTENT_ID }, { $set: { constraints: { minSections: 0, maxSections: 5, targetWords: 1200 } } });
  const res = await write([{ op: 'replace', path: '/thesis', value: 'A thesis' }]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(await saved(), { minSections: 0, maxSections: 5, targetWords: 1200 });
  assert.equal(res.body.plan.constraints.maxSections, 5);
});

test('an invalid limit is refused with 400 and nothing is saved', async () => {
  const neg = await write([{ op: 'replace', path: '/constraints/maxSections', value: -3 }]);
  assert.equal(neg.statusCode, 400);
  const notObject = await write([{ op: 'replace', path: '/constraints', value: '6 sections' }]);
  assert.equal(notObject.statusCode, 400);
  assert.deepEqual(await saved(), { minSections: 0, maxSections: 0, targetWords: 0 });
});
