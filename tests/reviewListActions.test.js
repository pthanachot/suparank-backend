/**
 * V8 "Review before publishing" actions: stable item ids, the editor's check
 * marks (PUT …/review-list/items/:itemId) and Check again
 * (POST …/ai/review-list/recheck). Mock tests: no network, no database.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const router = require('../src/routes/workspaceRoutes');
const Content = require('../src/models/Content');
const writingEngine = require('../src/services/writingEngine');
const creditService = require('../src/services/creditService');
const aiController = require('../src/controllers/aiController');
const { setItemCheck } = require('../src/controllers/reviewListController');
const {
  sanitizeReviewList, storedReviewList, carryReviewChecks, reviewItemId, REVIEW_KINDS,
} = require('../src/services/reviewList');

const { ObjectId } = mongoose.Types;
const TEXT = 'Clients who pay you $600 or more.';

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function findRoute(fragment, method) {
  return router.stack.find((l) => l.route && l.route.path && l.route.path.includes(fragment) && l.route.methods[method]);
}

function routeLine(fragment) {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/workspaceRoutes.js'), 'utf8');
  return src.split('\n').find((l) => l.startsWith('router.') && l.includes(fragment)) || '';
}

// ─── A small in-memory Content for update races ──────────────
// Applies plain ($set/$unset) and pipeline updates to one document, so a test
// can interleave a check-mark write with the end-of-run store. The pipeline
// evaluator knows only the operators the store uses; any other throws.

const getPath = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

function evalExpr(expr, doc, vars = {}) {
  if (typeof expr === 'string' && expr.startsWith('$$')) return getPath(vars, expr.slice(2));
  if (typeof expr === 'string' && expr.startsWith('$')) return getPath(doc, expr.slice(1));
  if (Array.isArray(expr)) return expr.map((e) => evalExpr(e, doc, vars));
  if (!expr || typeof expr !== 'object' || expr instanceof Date || expr instanceof ObjectId) return expr;
  const keys = Object.keys(expr);
  if (keys.length === 1 && keys[0].startsWith('$')) {
    const op = keys[0];
    const arg = expr[op];
    const ev = (e, v = vars) => evalExpr(e, doc, v);
    switch (op) {
      case '$literal': return JSON.parse(JSON.stringify(arg), (k, v) => (k === 'at' ? new Date(v) : v));
      case '$ifNull': { const v = ev(arg[0]); return v == null ? ev(arg[1]) : v; }
      case '$type': {
        const v = ev(arg);
        if (v === undefined) return 'missing';
        if (v === null) return 'null';
        if (Array.isArray(v)) return 'array';
        return typeof v === 'object' ? 'object' : typeof v;
      }
      case '$eq': { const [a, b] = ev(arg); return a === b; }
      case '$cond': { const [c, a, b] = arg; return ev(c) ? ev(a) : ev(b); }
      case '$objectToArray': {
        const v = ev(arg);
        if (v == null) return null;
        if (typeof v !== 'object' || Array.isArray(v)) throw new Error('$objectToArray requires a document input');
        return Object.entries(v).map(([k, val]) => ({ k, v: val }));
      }
      case '$arrayToObject': { const v = ev(arg); return v == null ? null : Object.fromEntries(v.map((p) => [p.k, p.v])); }
      case '$filter': { const input = ev(arg.input); return input == null ? null : input.filter((el) => ev(arg.cond, { ...vars, [arg.as]: el })); }
      case '$in': { const [x, arr] = ev(arg); return arr.includes(x); }
      case '$and': return arg.every((e) => ev(e));
      case '$mergeObjects': return Object.assign({}, ...arg.map((e) => ev(e)).filter((o) => o != null));
      default: throw new Error(`operator not supported by the test evaluator: ${op}`);
    }
  }
  return Object.fromEntries(keys.map((k) => [k, evalExpr(expr[k], doc, vars)]));
}

function setPath(doc, p, v) {
  const parts = p.split('.');
  let o = doc;
  for (const k of parts.slice(0, -1)) { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  o[parts[parts.length - 1]] = v;
}

function applyUpdate(doc, update) {
  if (Array.isArray(update)) {
    for (const stage of update) {
      const op = Object.keys(stage)[0];
      if (op !== '$set') throw new Error(`stage not supported by the test evaluator: ${op}`);
      for (const [field, e] of Object.entries(stage.$set)) setPath(doc, field, evalExpr(e, doc));
    }
    return;
  }
  for (const [field, v] of Object.entries(update.$set || {})) setPath(doc, field, v);
  for (const field of Object.keys(update.$unset || {})) {
    const parts = field.split('.');
    const parent = getPath(doc, parts.slice(0, -1).join('.'));
    if (parent) delete parent[parts[parts.length - 1]];
  }
}

const clone = (v) => JSON.parse(JSON.stringify(v), (k, x) => (k === 'at' ? new Date(x) : x));

/**
 * Mocks Content.findById / updateOne / findOneAndUpdate over one in-memory
 * document. `between()` runs once, at the first moment another request could
 * land: after a read returns, or before a write applies.
 */
async function withMemoryContent(doc, between, fn) {
  const orig = { findById: Content.findById, updateOne: Content.updateOne, findOneAndUpdate: Content.findOneAndUpdate };
  let landed = false;
  const land = () => { if (!landed) { landed = true; between(doc); } };
  const writes = [];
  Content.findById = () => ({ select: () => ({ lean: async () => { const snap = clone(doc); land(); return snap; } }) });
  Content.updateOne = async (filter, update) => { land(); writes.push({ filter, update }); applyUpdate(doc, update); return { matchedCount: 1 }; };
  Content.findOneAndUpdate = async (filter, update, opts) => {
    land();
    writes.push({ filter, update, opts });
    applyUpdate(doc, update);
    return opts && opts.returnDocument === 'after' ? clone(doc) : null;
  };
  try { return await fn(writes); } finally {
    Content.findById = orig.findById;
    Content.updateOne = orig.updateOne;
    Content.findOneAndUpdate = orig.findOneAndUpdate;
  }
}

/** What setItemCheck's one-field write does to a stored list that has the item. */
function landCheck(doc, id, state) {
  const rl = doc.reviewList;
  if (!rl || !Array.isArray(rl.items) || !rl.items.some((i) => i.id === id)) return;
  rl.checks = { ...(rl.checks || {}), [id]: state };
}

// ─── Ids and kinds ───────────────────────────────────────────

test('item ids: the engine rule (same vectors as the Go test), repeats, bad or repeated given ids', () => {
  assert.equal(reviewItemId('unsourced_figure', 'Forms you will get', TEXT), '215b0b14f3f3');
  assert.equal(reviewItemId('unsourced_figure', 'Forms you will get', TEXT, 1), '145e3d41a916');
  const out = sanitizeReviewList({
    total: 5,
    items: [
      { kind: 'unsourced_figure', severity: 'low', text: ` ${TEXT} `, heading: 'Forms you will get', message: 'm' },
      { kind: 'unsourced_figure', severity: 'high', text: TEXT, heading: 'Forms you will get', message: 'm2' },
      { id: 'abcdefabcdef', kind: 'seo_gap', severity: 'medium', text: 'วิธียื่นภาษี', heading: '세금', message: 'm' },
      { id: 'abcdefabcdef', kind: 'answer_first', severity: 'low', text: 'a', heading: '', message: 'm' },
      { id: 'NOT-HEX!', kind: 'unfinished_step', severity: 'medium', text: 'Step 3', heading: 'Step 3', message: 'm' },
    ],
  });
  assert.equal(out.items.length, 5, 'the three V8 kinds are kept');
  assert.equal(out.items[0].id, '215b0b14f3f3', 'text is trimmed before hashing, like the engine');
  assert.equal(out.items[1].id, '145e3d41a916');
  assert.equal(out.items[2].id, 'abcdefabcdef', 'a well-formed engine id is kept');
  assert.notEqual(out.items[3].id, 'abcdefabcdef', 'a repeated id is replaced by the rule');
  assert.equal(out.items[4].id, reviewItemId('unfinished_step', 'Step 3', 'Step 3'));
  assert.equal(new Set(out.items.map((i) => i.id)).size, 5);
  for (const k of ['seo_gap', 'answer_first', 'unfinished_step']) assert.ok(REVIEW_KINDS.has(k));
});

test('storedReviewList and carryReviewChecks: only known states of ids the list has', () => {
  const raw = {
    total: 1,
    items: [{ id: '215b0b14f3f3', kind: 'unsourced_figure', severity: 'low', text: TEXT, heading: 'Forms you will get', message: 'm' }],
    checks: { '215b0b14f3f3': 'checked', '000000000000': 'checked', $gt: 'checked', 'abcdefabcdef': 'bogus' },
    runId: 'run-1',
    at: new Date(0),
  };
  const s = storedReviewList(raw);
  assert.deepEqual(s.checks, { '215b0b14f3f3': 'checked' });
  assert.equal(s.runId, 'run-1');
  assert.equal(storedReviewList(null), null);
  const next = sanitizeReviewList({ items: [{ id: '215b0b14f3f3', kind: 'unsourced_figure', text: TEXT, heading: 'Forms you will get', message: 'm' }] });
  assert.deepEqual(carryReviewChecks(raw, next), { '215b0b14f3f3': 'checked' });
  assert.deepEqual(carryReviewChecks(raw, sanitizeReviewList({ items: [] })), {});
  assert.deepEqual(carryReviewChecks(null, next), {});
});

test('persistReviewList: a later run keeps the checks of ids that still exist', async () => {
  const doc = { _id: 'c1', reviewList: { items: [], checks: { '215b0b14f3f3': 'removed', 'aaaaaaaaaaaa': 'checked' } } };
  await withMemoryContent(doc, () => {}, async () => {
    const list = sanitizeReviewList({ total: 1, items: [{ kind: 'unsourced_figure', text: TEXT, heading: 'Forms you will get', message: 'm' }] });
    assert.equal(await aiController.persistReviewList('c1', list, 'run-2'), true);
    assert.deepEqual(doc.reviewList.checks, { '215b0b14f3f3': 'removed' });
    assert.equal(doc.reviewList.runId, 'run-2');
    assert.equal(doc.reviewList.items[0].text, TEXT);
  });
  // No stored list, or a malformed checks value: the new list is still stored.
  for (const reviewList of [undefined, { items: [], checks: 'bogus' }, { items: [], checks: null }]) {
    const d = { _id: 'c2', reviewList };
    await withMemoryContent(d, () => {}, async () => {
      const list = sanitizeReviewList({ total: 1, items: [{ kind: 'unsourced_figure', text: TEXT, heading: 'Forms you will get', message: 'm' }] });
      assert.equal(await aiController.persistReviewList('c2', list, 'run-3'), true);
      assert.deepEqual(d.reviewList.checks, {});
      assert.equal(d.reviewList.items.length, 1);
    });
  }
});

test('persistReviewList: a check saved while the run stores its list is kept (one atomic write)', async () => {
  const older = sanitizeReviewList({
    items: [
      { kind: 'unsourced_figure', text: TEXT, heading: 'Forms you will get', message: 'm' },
      { kind: 'dated_figure', text: 'In 2019, 41% of freelancers filed late.', heading: 'Deadlines', message: 'm' },
      { kind: 'long_section', text: 'Deadlines', heading: 'Deadlines', message: 'm' },
    ],
  });
  const [A, B, D] = older.items.map((i) => i.id);
  const newer = sanitizeReviewList({
    total: 3,
    items: [
      older.items[0],
      older.items[1],
      { kind: 'unsourced_figure', text: '$600 or more is reported on a 1099-NEC.', heading: 'Forms you will get', message: 'm' },
    ],
  });
  const doc = { _id: 'c1', reviewList: { ...older, checks: { [A]: 'removed' }, runId: 'run-1', at: new Date(1000) } };
  // The editor marks B (on both lists) and D (dropped by the new list) while
  // the run's list is being stored.
  const between = (d) => { landCheck(d, B, 'checked'); landCheck(d, D, 'checked'); };
  await withMemoryContent(doc, between, async (writes) => {
    assert.equal(await aiController.persistReviewList('c1', newer, 'run-2'), true);
    assert.deepEqual(doc.reviewList.checks, { [A]: 'removed', [B]: 'checked' }, 'the concurrent mark survives, the dropped id does not');
    assert.equal(doc.reviewList.items[2].text, '$600 or more is reported on a 1099-NEC.', 'list text is stored as a literal');
    assert.equal(doc.reviewList.runId, 'run-2');
    assert.ok(doc.reviewList.at instanceof Date && doc.reviewList.at.getTime() > 1000);
    assert.equal(writes.length, 1, 'one write');
    assert.ok(Array.isArray(writes[0].update), 'a pipeline update, so the checks are read inside the write');
  });
});

// ─── Routes: gates and credits ───────────────────────────────

test('check mark route: PUT, content:update + lock like the comment PUT, no credit gate', () => {
  const r = findRoute('review-list/items/:itemId', 'put');
  const sibling = findRoute('comments/:commentId', 'put');
  assert.ok(r, 'PUT review-list/items/:itemId is registered');
  assert.equal(r.route.stack.length, sibling.route.stack.length, 'rwr, rp, rejectIfLocked, handler');
  const line = routeLine('review-list/items/:itemId');
  assert.match(line, /rwr, rp\('content', 'update'\), rejectIfLocked\(null, contentLockResolver\)/);
  assert.doesNotMatch(line, /\brc\(/, 'no credit gate');
});

test('Check again route: POST under ai/, the run-status gate, no credit gate', () => {
  const r = findRoute('ai/review-list/recheck', 'post');
  const sibling = findRoute('ai/engine-content', 'get');
  assert.ok(r, 'POST ai/review-list/recheck is registered');
  assert.equal(r.route.stack.length, sibling.route.stack.length, 'rwr, rf, rp, handler');
  const line = routeLine('ai/review-list/recheck');
  assert.match(line, /rwr, rf\('aiChat'\), rp\('aiChat', 'use'\), aiController\.recheckReviewList/);
  assert.doesNotMatch(line, /\brc\(/, 'no credit gate');
});

// ─── setItemCheck ────────────────────────────────────────────

function checkReq(itemId, body) {
  return { params: { workspaceNumber: '1', contentNumber: '5', itemId }, body, workspace: { _id: new ObjectId() }, user: { userId: 'u1' } };
}

const STORED = () => ({
  total: 2,
  items: [
    { id: '215b0b14f3f3', kind: 'unsourced_figure', severity: 'low', text: TEXT, heading: 'Forms you will get', message: 'm' },
    { id: 'abcdefabcdef', kind: 'seo_gap', severity: 'medium', text: 'วิธียื่นภาษี', heading: '세금', message: 'm' },
  ],
  checks: { abcdefabcdef: 'checked' },
  runId: 'run-1',
  at: new Date(1000),
});

/**
 * `content` is what the route reads. mode 'apply': the write matches and is
 * applied to a copy of the stored document (after `between`, another
 * request's write that lands first); null: the write matches nothing.
 */
async function withContent(content, mode, fn, between = () => {}) {
  const orig = { findByNumber: Content.findByNumber, updateOne: Content.updateOne, findOneAndUpdate: Content.findOneAndUpdate };
  const calls = [];
  const mem = content ? { _id: content._id, reviewList: content.reviewList ? clone(content.reviewList) : undefined } : null;
  const write = (filter, update, opts) => {
    calls.push({ filter, update, opts });
    if (mode !== 'apply' || !mem) return false;
    between(mem);
    applyUpdate(mem, update);
    return true;
  };
  Content.findByNumber = async () => content;
  Content.updateOne = async (filter, update) => ({ matchedCount: write(filter, update) ? 1 : 0 });
  Content.findOneAndUpdate = async (filter, update, opts) => (write(filter, update, opts) ? clone(mem) : null);
  try { return await fn(calls, mem); } finally {
    Content.findByNumber = orig.findByNumber;
    Content.updateOne = orig.updateOne;
    Content.findOneAndUpdate = orig.findOneAndUpdate;
  }
}

test('setItemCheck: validates the id and the state before any read', async () => {
  for (const [id, body] of [['xyz', { state: 'checked' }], ['215b0b14f3f3', { state: 'done!' }], ['215b0b14f3f3.$', { state: 'checked' }]]) {
    const res = mockRes();
    await withContent(null, null, () => setItemCheck(checkReq(id, body), res));
    assert.equal(res.statusCode, 400, `${id} ${JSON.stringify(body)}`);
  }
});

test('setItemCheck: 404 without content, list or item; 403 locked', async () => {
  let res = mockRes();
  await withContent(null, null, () => setItemCheck(checkReq('215b0b14f3f3', { state: 'checked' }), res));
  assert.equal(res.statusCode, 404);
  res = mockRes();
  await withContent({ _id: new ObjectId(), locked: true, reviewList: STORED() }, null, () => setItemCheck(checkReq('215b0b14f3f3', { state: 'checked' }), res));
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await withContent({ _id: new ObjectId() }, null, () => setItemCheck(checkReq('215b0b14f3f3', { state: 'checked' }), res));
  assert.equal(res.statusCode, 404);
  res = mockRes();
  await withContent({ _id: new ObjectId(), reviewList: STORED() }, null, () => setItemCheck(checkReq('999999999999', { state: 'checked' }), res));
  assert.equal(res.statusCode, 404);
});

test('setItemCheck: one-field write guarded by the item, clear with null, 409 when the list moved on', async () => {
  const content = { _id: new ObjectId(), reviewList: STORED() };
  let res = mockRes();
  await withContent(content, 'apply', async (calls) => {
    await setItemCheck(checkReq('215b0b14f3f3', { state: 'removed' }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0].filter, { _id: content._id, 'reviewList.items.id': '215b0b14f3f3' });
    assert.deepEqual(calls[0].update, { $set: { 'reviewList.checks.215b0b14f3f3': 'removed' } });
    assert.deepEqual(res.body.reviewList.checks, { abcdefabcdef: 'checked', '215b0b14f3f3': 'removed' });
  });
  res = mockRes();
  await withContent(content, 'apply', async (calls) => {
    await setItemCheck(checkReq('abcdefabcdef', { state: null }), res);
    assert.deepEqual(calls[0].update, { $unset: { 'reviewList.checks.abcdefabcdef': '' } });
    assert.deepEqual(res.body.reviewList.checks, {});
  });
  res = mockRes();
  await withContent(content, null, () => setItemCheck(checkReq('215b0b14f3f3', { state: 'checked' }), res));
  assert.equal(res.statusCode, 409);
});

test('setItemCheck: answers with the stored list after the write, so a mark saved meanwhile is in it', async () => {
  const content = { _id: new ObjectId(), reviewList: STORED() };
  const res = mockRes();
  // Another tab changes abcdefabcdef after this request read the list and
  // before its own write lands.
  const between = (d) => { d.reviewList.checks.abcdefabcdef = 'sourced'; };
  await withContent(content, 'apply', async (calls, mem) => {
    await setItemCheck(checkReq('215b0b14f3f3', { state: 'removed' }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(mem.reviewList.checks, { abcdefabcdef: 'sourced', '215b0b14f3f3': 'removed' });
    assert.deepEqual(res.body.reviewList.checks, { abcdefabcdef: 'sourced', '215b0b14f3f3': 'removed' }, 'the response is the document after the write');
    assert.equal(calls[0].opts && calls[0].opts.returnDocument, 'after');
  }, between);
});

test('setItemCheck: a list stored before ids is rewritten once with its ids, guarded by its time', async () => {
  const legacy = STORED();
  for (const it of legacy.items) delete it.id;
  delete legacy.checks;
  const content = { _id: new ObjectId(), reviewList: legacy };
  const res = mockRes();
  await withContent(content, 'apply', async (calls) => {
    await setItemCheck(checkReq('215b0b14f3f3', { state: 'checked' }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0].filter, { _id: content._id, 'reviewList.at': legacy.at });
    const written = calls[0].update.$set.reviewList;
    assert.equal(written.items[0].id, '215b0b14f3f3');
    assert.deepEqual(written.checks, { '215b0b14f3f3': 'checked' });
    assert.equal(written.runId, 'run-1');
    assert.deepEqual(res.body.reviewList.checks, { '215b0b14f3f3': 'checked' });
  });
  // The list moved on (a newer `at`): 409, nothing written.
  const res2 = mockRes();
  await withContent(content, null, () => setItemCheck(checkReq('215b0b14f3f3', { state: 'checked' }), res2));
  assert.equal(res2.statusCode, 409);
});

// ─── Check again ─────────────────────────────────────────────

test('recheckReviewList: no model and no credits, previous items sent, checks kept for surviving ids', async () => {
  const contentId = new ObjectId();
  const content = { _id: contentId, blocks: [{ id: 'b1', type: 'p', text: 'Hello' }], reviewList: STORED() };
  const orig = {
    findByNumber: Content.findByNumber, findById: Content.findById, updateOne: Content.updateOne, findOneAndUpdate: Content.findOneAndUpdate,
    push: writingEngine.pushDocument, recheck: writingEngine.recheckReviewList, create: writingEngine.createSession,
    preDeduct: creditService.preDeduct, inline: writingEngine.inlineEdit,
  };
  const engineCalls = [];
  const updates = [];
  const mem = { _id: contentId, reviewList: STORED() };
  Content.findByNumber = async () => content;
  Content.findById = () => ({ select: () => ({ lean: async () => ({ reviewList: STORED() }) }) });
  Content.updateOne = async (filter, update) => { updates.push({ filter, update }); return { matchedCount: 1 }; };
  Content.findOneAndUpdate = async (filter, update, opts) => { updates.push({ filter, update, opts }); applyUpdate(mem, update); return clone(mem); };
  writingEngine.createSession = async () => 'sess-review';
  writingEngine.pushDocument = async () => ({});
  writingEngine.inlineEdit = async () => { throw new Error('no model call expected'); };
  creditService.preDeduct = async () => { throw new Error('no charge expected'); };
  writingEngine.recheckReviewList = async (sessionId, body) => {
    engineCalls.push({ sessionId, body });
    return { reviewList: { total: 1, items: [{ id: 'abcdefabcdef', kind: 'seo_gap', severity: 'medium', text: 'วิธียื่นภาษี', heading: '세금', message: 'm' }] } };
  };
  aiController.contentSessionMap.delete(contentId.toString());
  try {
    const res = mockRes();
    await aiController.recheckReviewList({ params: { workspaceNumber: '1', contentNumber: '5' }, body: {}, workspace: { _id: new ObjectId() }, user: { userId: 'u1' } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(engineCalls.length, 1);
    assert.equal(engineCalls[0].body.previous.length, 2, 'the stored items go to the engine');
    assert.equal(engineCalls[0].body.content, '');
    assert.deepEqual(res.body.reviewList.checks, { abcdefabcdef: 'checked' });
    assert.deepEqual(res.body.reviewList.items.map((i) => i.id), ['abcdefabcdef']);
    assert.equal(updates.length, 1);
    assert.deepEqual(mem.reviewList.checks, { abcdefabcdef: 'checked' });
    assert.equal(mem.reviewList.runId, 'run-1', 'Check again keeps the run id of the stored list');

    // The engine fails: 503 (never 502, Cloudflare hides it), nothing stored.
    writingEngine.recheckReviewList = async () => { throw new Error('engine down'); };
    const origErr = console.error;
    console.error = () => {};
    const res2 = mockRes();
    await aiController.recheckReviewList({ params: { workspaceNumber: '1', contentNumber: '5' }, body: {}, workspace: { _id: new ObjectId() }, user: { userId: 'u1' } }, res2);
    console.error = origErr;
    assert.equal(res2.statusCode, 503);
    assert.equal(res2.body.code, "upstream_unavailable");
    assert.equal(updates.length, 1);
  } finally {
    Content.findByNumber = orig.findByNumber;
    Content.findById = orig.findById;
    Content.updateOne = orig.updateOne;
    Content.findOneAndUpdate = orig.findOneAndUpdate;
    writingEngine.pushDocument = orig.push;
    writingEngine.recheckReviewList = orig.recheck;
    writingEngine.createSession = orig.create;
    writingEngine.inlineEdit = orig.inline;
    creditService.preDeduct = orig.preDeduct;
    aiController.contentSessionMap.delete(contentId.toString());
  }
});

// ─── Soften (inline edit action "review-soften") ─────────────

test('Soften guard: no new number, no em dash; other actions unchanged', () => {
  const { inlineReplyProblem, REVIEW_SOFTEN_ACTION } = require('../src/services/inlineEditValidation');
  assert.equal(REVIEW_SOFTEN_ACTION, 'review-soften');
  const sel = 'Most freelancers keep about 1,200 receipts a year, says [a survey](https://example.org/s).';
  const year = String(new Date().getFullYear());
  const cases = [
    ['Many freelancers keep a large number of receipts each year, says [a survey](https://example.org/s).', null],
    ['Most freelancers keep about 1200 receipts a year, says [a survey](https://example.org/s).', null],
    [`In ${year}, many freelancers keep receipts, says [a survey](https://example.org/s).`, null],
    ['About 80% of freelancers keep receipts, says [a survey](https://example.org/s).', 'edit added a number that was not in the selection'],
    ['Freelancers keep many receipts \u2014 says [a survey](https://example.org/s).', 'edit used an em dash'],
    ['Many freelancers keep receipts.', 'edit dropped a link from the selection'],
  ];
  for (const [edited, want] of cases) assert.equal(inlineReplyProblem(sel, edited, 'review-soften'), want, edited);
  assert.equal(inlineReplyProblem(sel, 'About 80% of freelancers keep receipts, says [a survey](https://example.org/s).', 'rewrite'), null);
  assert.equal(inlineReplyProblem('ผู้มีรายได้กว่า 2 ล้านคน', 'ผู้มีรายได้จำนวนมาก', 'review-soften'), null);
  assert.equal(inlineReplyProblem('프리랜서는 5월에 신고합니다.', '프리랜서는 6월에 신고합니다.', 'review-soften'), 'edit added a number that was not in the selection');
});

// Shared Soften guard cases (finding 4). Copy this table VERBATIM into
// backend tests/reviewListActions.test.js and frontend
// components/editor/inlineSelection softenParity test. Each row:
// [selected, edited, expected problem code or null]. "{YEAR}" is replaced by
// the current year at run time. Rule (the backend's, which runs before the
// charge): em dash first: the edit may not have MORE em dashes (U+2014) than
// the selection; then numbers: digit runs /\d+(?:[.,\s]\d+)*/g with ',' and
// whitespace removed; every run of the edit is a run of the selection or the
// current year.
const SOFTEN_GUARD_CASES = [
  ["Most freelancers keep about 1,200 receipts a year.", "Many freelancers keep a large number of receipts.", null],
  ["Most freelancers keep about 1,200 receipts a year.", "Most freelancers keep about 1200 receipts a year.", null],
  ["About 1 200 people filed late.", "About 1200 people filed late.", null],
  ["Over 1,20,000 people filed late.", "Over 120000 people filed late.", null],
  ["Prices rose 2.5 percent last year.", "Prices rose 5 percent last year.", "number-added"],
  ["Prices rose 2.5 percent last year.", "Prices rose about 2.5 percent.", null],
  ["Most keep 1,200 receipts.", "About 80% keep receipts.", "number-added"],
  ["Most keep 1,200 receipts.", "In {YEAR}, most keep many receipts.", null],
  ["Freelancers keep receipts.", "Freelancers keep receipts — many of them.", "em-dash"],
  ["Freelancers — most of them — keep 1,200 receipts.", "Freelancers — most of them — keep many receipts.", null],
  ["Freelancers — most of them keep 1,200 receipts.", "Freelancers — most — keep many receipts.", "em-dash"],
  ["Most keep 1,200 receipts.", "About 80% keep receipts — says a survey.", "em-dash"],
  ["ผู้มีรายได้กว่า 2 ล้านคน", "ผู้มีรายได้จำนวนมาก", null],
  ["프리랜서는 5월에 신고합니다.", "프리랜서는 6월에 신고합니다.", "number-added"],
];

test('Soften guard: the shared case table (the editor asserts the same rows)', () => {
  const { inlineReplyProblem } = require('../src/services/inlineEditValidation');
  const ERROR_TEXT = { 'number-added': 'edit added a number that was not in the selection', 'em-dash': 'edit used an em dash' };
  const year = String(new Date().getFullYear());
  for (const [sel, edited, want] of SOFTEN_GUARD_CASES) {
    const e = edited.replace('{YEAR}', year);
    assert.equal(inlineReplyProblem(sel, e, 'review-soften'), want ? ERROR_TEXT[want] : null, `${sel} -> ${e}`);
  }
});

test('Soften goes through the inline-edit route: same gate and credit estimator, action id accepted', () => {
  const line = routeLine('ai/inline-edit');
  assert.match(line, /rc\('aiChat', estInlineEdit\)/, 'billed exactly like any inline edit');
  // The handler keeps an action id of [a-z-]{1,32}; review-soften fits.
  assert.match('review-soften', /^[a-z-]{1,32}$/);
});

// ─── Source layout ───────────────────────────────────────────

/** The JSDoc block that sits directly on the line `signature` starts, or ''. */
function docAbove(src, signature) {
  const lines = src.split('\n');
  const at = lines.findIndex((l) => l.startsWith(signature));
  if (at < 1 || lines[at - 1].trim() !== '*/') return '';
  let start = at - 1;
  while (start > 0 && !lines[start].trim().startsWith('/**')) start -= 1;
  return lines.slice(start, at).join('\n');
}

test('writingEngine.js: inlineEdit and recheckReviewList each sit under their own JSDoc', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/writingEngine.js'), 'utf8');
  const inline = docAbove(src, 'async function inlineEdit(');
  assert.match(inline, /inline edit/i, 'the inline edit doc is directly on inlineEdit');
  assert.doesNotMatch(inline, /Check again/);
  assert.equal((inline.match(/\/\*\*/g) || []).length, 1, 'one comment block, not two stacked');
  const recheck = docAbove(src, 'async function recheckReviewList(');
  assert.match(recheck, /Check again/);
  assert.doesNotMatch(recheck, /Cmd\+K/);
  assert.equal((recheck.match(/\/\*\*/g) || []).length, 1);
});
