/**
 * CE10 Critical 1 (agency test, 10 Dec 2026): "Write the draft" refused 2 of
 * 2 plans. Checks warn, they never block: /plan/approve and /plan/approvable
 * refuse only an outline with no sections or a section with no heading.
 * /plan/fast keeps the audience, angle and thesis it gets from the engine.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Plan = require('../src/models/Plan');
const Content = require('../src/models/Content');
const planController = require('../src/controllers/planController');
const aiController = require('../src/controllers/aiController');
const writingEngine = require('../src/services/writingEngine');

const saved = [];
function stub(obj, name, fn) {
  saved.push({ obj, name, orig: obj[name] });
  obj[name] = fn;
}
function restoreAll() {
  while (saved.length) { const s = saved.pop(); s.obj[s.name] = s.orig; }
}
function query(value) {
  const q = { select: () => q, sort: () => q, lean: () => q, then: (res, rej) => Promise.resolve(value).then(res, rej) };
  return q;
}
function makeRes() {
  return {
    statusCode: 200, body: null, headersSent: false,
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; this.headersSent = true; return this; },
  };
}
const makeReq = (extra = {}) => ({ params: { contentNumber: '3' }, workspace: { _id: 'ws1' }, user: { userId: 'u1' }, query: {}, body: {}, ...extra });

// The report's Thai plan: 12 sections at twice the length, the FAQ in the
// middle, thin sources, no frame.
function reportPlan(sections) {
  return {
    _id: 'p1', status: 'draft', version: 2, contentId: 'c1',
    targetAudience: '', angle: '', thesis: '', alternatives: [], risks: [], evidenceMap: {},
    sections,
    toObject() { return { ...this }; },
  };
}
const twelve = () => Array.from({ length: 12 }, (_, i) => ({
  id: `s${i}`, heading: i === 5 ? 'คำถามที่พบบ่อย' : `Section ${i}`, headingLevel: 2, keyPoints: [], wordTarget: 100,
}));
const content = { _id: 'c1', workspaceId: 'ws1', contentNumber: 3, title: 'T', mode: 'plan', targetWordCount: 600, blocks: [], benchmark: { subtopics: new Array(12).fill({ label: 'x' }) } };

describe('CE10: checks warn, they never block', () => {
  afterEach(restoreAll);

  it('approvable: the report plan is ok, with warnings and notices', async () => {
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(reportPlan(twelve())));
    const res = makeRes();
    await planController.approvable(makeReq(), res);
    assert.equal(res.body.ok, true);
    assert.deepEqual(res.body.failures, []);
    const rules = res.body.warnings.map((w) => w.rule);
    for (const r of ['wordBudget', 'faq.notLast', 'sections.noSource', 'strategic.thesis']) assert.ok(rules.includes(r), `${r} in ${rules}`);
  });

  it('approve: the report plan is approved, and its warnings come back', async () => {
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    const plan = reportPlan(twelve());
    stub(Plan, 'findDraft', () => query(plan));
    stub(aiController, 'checkArticleAllowance', async () => ({ blocked: false }));
    stub(Plan, 'approveAndReconcile', async () => ({ ...plan, _id: 'p1', version: 2, status: 'approved' }));
    const res = makeRes();
    await planController.approve(makeReq(), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.mode, 'execute');
    assert.ok(res.body.warnings.length > 0);
  });

  it('approve: no sections, or a section with no heading, still blocks', async () => {
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    let plan = reportPlan([]);
    stub(Plan, 'findDraft', () => query(plan));
    let res = makeRes();
    await planController.approve(makeReq(), res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body.failures.map((f) => f.rule), ['sections.none']);

    plan = reportPlan([{ id: 'a', heading: 'A', headingLevel: 2, wordTarget: 300 }, { id: 'b', heading: ' ', headingLevel: 2, wordTarget: 300 }]);
    res = makeRes();
    await planController.approve(makeReq(), res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body.failures.map((f) => f.rule), ['sections[1].heading.missing']);
  });
});

describe('CE10: /plan/fast keeps the brief', () => {
  afterEach(restoreAll);

  it('saves the audience, angle and thesis the engine fills, so Compare versions shows them', async () => {
    const draft = {
      _id: 'p6', status: 'draft', version: 1, sections: [], constraints: { minSections: 0, maxSections: 0, targetWords: 0 },
      targetAudience: '', angle: '', thesis: '', alternatives: [], risks: [], evidenceMap: {},
      async save() { this.saved = true; return this; },
      toObject() { return { ...this }; },
    };
    stub(Content, 'findByNumber', async () => ({ ...content, _id: 'c6' }));
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    stub(writingEngine, 'createSession', async () => 'sess');
    stub(writingEngine, 'generateFastPlan', async () => ({ plan: {
      targetAudience: 'People searching for "ai quiz generator".', angle: 'A practical guide.', thesis: 'The reader knows what to do next.',
      sections: [{ id: 'a', heading: 'A', headingLevel: 2, keyPoints: [], wordTarget: 300 }, { id: 'faq', heading: 'Frequently asked questions', headingLevel: 2, keyPoints: [], wordTarget: 300 }],
    } }));
    const res = makeRes();
    await planController.fast(makeReq(), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(draft.saved, true);
    assert.equal(draft.targetAudience, 'People searching for "ai quiz generator".');
    assert.equal(draft.angle, 'A practical guide.');
    assert.equal(draft.thesis, 'The reader knows what to do next.');
  });
});

describe('CE10: plan chat can add, reorder, rename, resize and source', () => {
  const planValidator = require('../src/services/planValidator');
  const { applyPatch } = require('../src/services/jsonPatch');
  const base = () => ({
    sections: [
      { id: 'a', heading: 'A', headingLevel: 2, keyPoints: [], wordTarget: 200 },
      { id: 'faq', heading: 'FAQ', headingLevel: 2, keyPoints: [], wordTarget: 150 },
      { id: 'b', heading: 'B', headingLevel: 2, keyPoints: [], wordTarget: 300 },
    ],
    evidenceMap: {},
  });

  it('move reorders sections (FAQ to the end) and is whitelisted only inside one list', () => {
    const ops = [{ op: 'move', from: '/sections/1', path: '/sections/-' }];
    assert.equal(planValidator.validateOps(ops).ok, true);
    const p = applyPatch(base(), ops);
    assert.deepEqual(p.sections.map((s) => s.id), ['a', 'b', 'faq']);
    const p2 = applyPatch(base(), [{ op: 'move', from: '/sections/2', path: '/sections/0' }]);
    assert.deepEqual(p2.sections.map((s) => s.id), ['b', 'a', 'faq']);
    assert.equal(planValidator.validateOps([{ op: 'move', from: '/sections/1', path: '/status' }]).ok, false);
    assert.equal(planValidator.validateOps([{ op: 'move', from: '/risks/0', path: '/sections/0' }]).ok, false);
    assert.equal(planValidator.validateOps([{ op: 'move', path: '/sections/0' }]).ok, false);
    assert.throws(() => applyPatch(base(), [{ op: 'move', from: '/sections/9', path: '/sections/0' }]), /out of bounds/);
  });

  it('a section added with only a heading gets an id and a level, and a citation gets a reason', () => {
    const p = applyPatch(base(), [
      { op: 'add', path: '/sections/1', value: { heading: 'How to pick one', wordTarget: 250 } },
      { op: 'add', path: '/sections/-', value: { heading: 'A', keyPoints: [{ text: 'k', evidence: [{ path: '/competitors/x.md', quote: 'q' }] }, { text: '' }] } },
    ]);
    const s = planValidator.normalizeSections(p.sections);
    assert.equal(s[1].id, 'how-to-pick-one');
    assert.equal(s[1].headingLevel, 2);
    assert.deepEqual(s[1].keyPoints, []);
    assert.equal(s[4].id !== 'a', true, 'a repeated id is made unique');
    assert.equal(s[4].keyPoints.length, 1);
    assert.equal(s[4].keyPoints[0].evidence[0].reason, 'Supports this point.');
    const thai = planValidator.normalizeSections([{ heading: 'คำถามที่พบบ่อย' }]);
    assert.match(thai[0].id, /^[A-Za-z0-9_-]+$/);
  });

  it('rename, resize and source ops are whitelisted', () => {
    assert.equal(planValidator.validateOps([
      { op: 'replace', path: '/sections/0/heading', value: 'X' },
      { op: 'replace', path: '/sections/0/wordTarget', value: 300 },
      { op: 'add', path: '/evidenceMap/a', value: [{ path: '/competitors/x.md', quote: 'q', reason: 'r' }] },
    ]).ok, true);
  });
});
