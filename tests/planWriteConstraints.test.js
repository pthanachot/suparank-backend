/**
 * The engine's UpdatePlan writes through PATCH /api/internal/cfs/:ws/:c/write
 * (contextController.internalWrite). A plan's `constraints` are the WRITER's
 * section and word limits: the backend sets them from the writer's own message
 * (writerConstraints.applyWriterConstraints) and the completeness and approve
 * gates enforce them. validateOps accepted /constraints from the model, the save
 * dropped it, and the write answered "Applied".
 *
 * Saving the model's write made it worse: on a bare "Plan this article." the
 * model wrote {minSections 6, maxSections 8, targetWords 1800} itself, then
 * planned 12 sections, and approve refused the plan with "The writer asked for
 * at most 8 sections" (live test 22 Nov 2026, v6e/free-1). So a patch that
 * touches /constraints is refused with a message the model can act on, and
 * the writer's limits are never changed by the model.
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

const stored = async () => (await Plan.findOne({ contentId: CONTENT_ID }).lean());
const WRITER = { minSections: 0, maxSections: 5, targetWords: 1200 };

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
  await Plan.create({ contentId: CONTENT_ID, workspaceId: WS_ID, contentNumber: 7, version: 1, status: 'draft', constraints: WRITER });
});

for (const [name, ops] of [
  ['add /constraints (the live v6e/free-1 write)', [{ op: 'add', path: '/constraints', value: { minSections: 6, targetWords: 1800, maxSections: 8 } }]],
  ['replace /constraints/maxSections', [{ op: 'replace', path: '/constraints/maxSections', value: 6 }]],
  ['remove /constraints', [{ op: 'remove', path: '/constraints' }]],
  ['a patch that also edits the thesis', [{ op: 'replace', path: '/thesis', value: 'A thesis' }, { op: 'replace', path: '/constraints/targetWords', value: 900 }]],
]) {
  test(`${name} is refused and the writer's limits stay`, async () => {
    const res = await write(ops);
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.match(JSON.stringify(res.body), /writer/i, 'the refusal says the limits are the writer\'s');
    const plan = await stored();
    assert.deepEqual({ ...plan.constraints }, WRITER);
    assert.notEqual(plan.thesis, 'A thesis', 'a refused patch changes nothing');
  });
}

test('a write that does not touch /constraints keeps the limits the writer stated', async () => {
  const res = await write([{ op: 'replace', path: '/thesis', value: 'A thesis' }]);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const plan = await stored();
  assert.deepEqual({ ...plan.constraints }, WRITER);
  assert.equal(plan.thesis, 'A thesis');
  assert.equal(res.body.plan.constraints.maxSections, 5);
});
