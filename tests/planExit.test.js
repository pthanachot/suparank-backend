/**
 * B44 (plan trap): the exits from plan mode, at the controller boundary.
 *
 * No Mongo: the Plan and Content statics the controller calls are stubbed, so
 * these pin the response CONTRACT the editor relies on:
 *   - GET /plan carries the server's own `mode` and `rejectRevivesApproved`
 *   - POST /plan/reject returns the plan the article is on now (`currentPlan`)
 *   - a second /plan/reopen keeps pointing at the approved outline
 *   - /plan in execute mode answers in plain English, with no API internals
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Plan = require('../src/models/Plan');
const Content = require('../src/models/Content');
const planController = require('../src/controllers/planController');

const saved = {};
function stub(obj, name, fn) {
  const key = `${obj.modelName}.${name}`;
  if (!(key in saved)) saved[key] = { obj, name, orig: obj[name] };
  obj[name] = fn;
}
function restoreAll() {
  for (const k of Object.keys(saved)) {
    saved[k].obj[saved[k].name] = saved[k].orig;
    delete saved[k];
  }
}

// A mongoose-ish query: awaitable, and chainable through select()/sort().
function query(value) {
  const q = {
    select: () => q,
    sort: () => q,
    then: (res, rej) => Promise.resolve(value).then(res, rej),
  };
  return q;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
  };
}

function makeReq(extra = {}) {
  return {
    params: { contentNumber: '7' },
    workspace: { _id: 'ws1' },
    user: { userId: 'u1' },
    query: {},
    body: {},
    ...extra,
  };
}

function planDoc(over = {}) {
  const doc = {
    _id: `plan-v${over.version || 1}`,
    contentId: 'c1',
    version: 1,
    parentVersion: null,
    status: 'draft',
    sections: [],
    async save() { return this; },
    ...over,
  };
  return doc;
}

describe('B44 plan exits', () => {
  let content;
  beforeEach(() => {
    content = { _id: 'c1', workspaceId: 'ws1', contentNumber: 7, mode: 'plan', activePlanId: null, locked: false };
    stub(Content, 'findByNumber', async () => content);
  });
  afterEach(restoreAll);

  it('rejectRevivesApproved is true only when the parent is a superseded (approved) outline', async () => {
    let seen = null;
    stub(Plan, 'findOne', (filter) => { seen = filter; return query({ _id: 'plan-v1' }); });
    assert.equal(await planController.rejectRevivesApproved(planDoc({ version: 2, parentVersion: 1 })), true);
    assert.equal(seen.status, 'superseded');
    assert.equal(seen.version, 1);

    // parentVersion set, but the parent was a draft that reopen archived.
    stub(Plan, 'findOne', () => query(null));
    assert.equal(await planController.rejectRevivesApproved(planDoc({ version: 3, parentVersion: 2 })), false);

    // no parent at all, and non-draft plans, never revive.
    assert.equal(await planController.rejectRevivesApproved(planDoc({ version: 1 })), false);
    stub(Plan, 'findOne', () => query({ _id: 'x' }));
    assert.equal(await planController.rejectRevivesApproved(planDoc({ version: 2, parentVersion: 1, status: 'approved' })), false);
  });

  it('GET /plan returns the server mode and the exit label flag', async () => {
    const draft = planDoc({ version: 2, parentVersion: 1 });
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    stub(Plan, 'findOne', () => query({ _id: 'plan-v1' }));
    const res = makeRes();
    await planController.get(makeReq(), res);
    assert.equal(res.body.kind, 'draft');
    assert.equal(res.body.mode, 'plan');
    assert.equal(res.body.rejectRevivesApproved, true);
  });

  it('GET /plan with no plan reports chat mode', async () => {
    content.mode = undefined;
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(null));
    const res = makeRes();
    await planController.get(makeReq(), res);
    // QA R9 8: plus the server's view of the saved blocks, and no close.
    assert.deepEqual(res.body, { plan: null, kind: null, mode: 'chat', rejectRevivesApproved: false, articleHasBody: false, closedOnLoad: null });
  });

  it('POST /plan/reject hands back the revived outline as currentPlan', async () => {
    const draft = planDoc({ version: 2, parentVersion: 1 });
    const parent = planDoc({ version: 1, status: 'approved' });
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    stub(Plan, 'rejectAndReconcile', async () => ({ plan: { ...draft, status: 'archived' }, revivedParent: parent }));
    const res = makeRes();
    await planController.reject(makeReq(), res);
    assert.equal(res.body.mode, 'execute');
    assert.equal(res.body.currentPlan._id, 'plan-v1');
    assert.equal(res.body.plan.status, 'archived');
  });

  it('POST /plan/reject with nothing to revive reports no current plan', async () => {
    const draft = planDoc({ version: 1 });
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    stub(Plan, 'rejectAndReconcile', async () => ({ plan: { ...draft, status: 'archived' }, revivedParent: null }));
    const res = makeRes();
    await planController.reject(makeReq(), res);
    assert.equal(res.body.mode, 'chat');
    assert.equal(res.body.currentPlan, null);
  });

  it('a second /plan/reopen keeps the approved outline as the parent', async () => {
    // v1 approved then superseded; v2 is the draft revision being reopened again.
    const v2 = planDoc({ version: 2, parentVersion: 1 });
    let created = null;
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(v2));
    stub(Plan, 'findOne', (filter) => {
      if (filter.status === 'approved') return query(null);
      if (filter.status === 'superseded' && filter.version === 1) return query({ _id: 'plan-v1' });
      return query(null);
    });
    stub(Plan, 'findLatestVersion', async () => 2);
    stub(Plan, 'create', async (data) => { created = planDoc({ ...data, _id: 'plan-v3' }); return created; });
    stub(Content, 'updateOne', async () => ({}));
    const res = makeRes();
    await planController.reopen(makeReq({ body: { strategy: 'carry-forward' } }), res);
    assert.equal(v2.status, 'archived');
    assert.equal(created.version, 3);
    assert.equal(created.parentVersion, 1, 'must point at the approved outline, not the archived draft');
    assert.equal(res.body.rejectRevivesApproved, true);
  });

  it('/plan in execute mode answers in plain English', async () => {
    content.mode = 'execute';
    content.activePlanId = 'plan-v1';
    stub(Plan, 'findProposed', () => query(null));
    const res = makeRes();
    await planController.enter(makeReq(), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'IN_EXECUTE_MODE');
    assert.doesNotMatch(res.body.error, /force=true|\/plan\/reopen|execute mode/);
  });
});
