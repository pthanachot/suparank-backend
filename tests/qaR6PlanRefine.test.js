/**
 * QA Round 6, plan mode (B100, B66, N13, N7): the backend side.
 *   - N13: the /plan/fast outline is checked with the outline rules, so
 *     "Write the draft" accepts it;
 *   - B100/B66: the planner cannot grow a plan past the writer's section
 *     maximum, and a multi-remove patch that runs out of bounds says why;
 *   - N7: the replayed summary of compacted turns says it is background.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const planValidator = require('../src/services/planValidator');
const { buildSkeleton } = require('../src/services/planSkeleton');
const { applyPatch } = require('../src/services/jsonPatch');
const { sectionLimitGrowth } = require('../src/controllers/contextController');
const { shapeThreadForReplay } = require('../src/services/threadService');
const Plan = require('../src/models/Plan');
const Content = require('../src/models/Content');
const planController = require('../src/controllers/planController');

const saved = {};
function stub(obj, name, fn) {
  const key = `${obj.modelName || obj.name || 'obj'}.${name}`;
  if (!(key in saved)) saved[key] = { obj, name, orig: obj[name] };
  obj[name] = fn;
}
function restoreAll() {
  for (const k of Object.keys(saved)) { saved[k].obj[saved[k].name] = saved[k].orig; delete saved[k]; }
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
function makeReq(extra = {}) {
  return { params: { contentNumber: '3' }, workspace: { _id: 'ws1' }, user: { userId: 'u1' }, query: {}, body: {}, ...extra };
}

// What /plan/fast stores: headings and word targets, nothing else.
const fastSections = (n, each) => Array.from({ length: n }, (_, i) => ({
  id: `s${i}`, heading: `Heading ${i}`, headingLevel: 2, keyPoints: [], wordTarget: each,
}));

describe('N13: the /plan/fast outline can be written', () => {
  afterEach(restoreAll);

  it('the readiness check holds a quick outline to the outline rules only', () => {
    const outline = { origin: 'fast', sections: fastSections(12, 232) };
    const brief = { targetWordCount: 2784, subtopics: new Array(12).fill({}) };
    assert.deepEqual(planValidator.validateCompleteness(outline, brief), { ok: true, failures: [] });
    // The same outline without the mark is a planner's plan: all rules apply
    // (what the tester saw: no audience, no angle, no main point, ...).
    const rules = planValidator.validateCompleteness({ sections: outline.sections }, brief).failures.map((f) => f.rule);
    for (const r of ['strategic.targetAudience', 'strategic.angle', 'strategic.thesis', 'alternatives.min', 'risks.min', 'sections[0].keyPoints']) {
      assert.ok(rules.includes(r), `${r} missing from ${rules}`);
    }
  });

  it('a quick outline still keeps the writer\'s limits, unique headings and the word budget', () => {
    const outline = {
      origin: 'fast',
      constraints: { minSections: 0, maxSections: 5, targetWords: 0 },
      sections: [...fastSections(6, 100), { id: 'dup', heading: 'Heading 0', headingLevel: 2, keyPoints: [], wordTarget: 100 }],
    };
    const rules = planValidator.validateCompleteness(outline, { targetWordCount: 3000 }).failures.map((f) => f.rule);
    assert.deepEqual(rules.sort(), ['sections.max', 'sections[6].heading.duplicate', 'wordBudget'].sort());
  });

  it('a quick outline the fitter cleaned (a repeat or the title dropped) is not held to one section per subtopic', () => {
    const outline = { origin: 'fast', sections: fastSections(11, 100) };
    const brief = { targetWordCount: 1100, subtopics: new Array(12).fill({}) };
    assert.deepEqual(planValidator.validateCompleteness(outline, brief).failures, []);
    // CE10 Critical 1: a planner plan is not held to it either.
    const rules = planValidator.validateCompleteness({ ...outline, origin: undefined }, brief).failures.map((f) => f.rule);
    assert.ok(!rules.includes('sections.min'), 'the subtopic floor is back');
  });

  it('POST /plan/fast marks the outline it builds, and /plan/approvable then says it is ready', async () => {
    const writingEngine = require('../src/services/writingEngine');
    const draft = {
      _id: 'p6', status: 'draft', version: 1, sections: [], constraints: { minSections: 0, maxSections: 0, targetWords: 0 },
      targetAudience: '', angle: '', thesis: '', alternatives: [], risks: [], evidenceMap: {},
      async save() { this.saved = true; return this; },
      toObject() { return { ...this }; },
    };
    const content = { _id: 'c6', workspaceId: 'ws1', contentNumber: 3, title: 'GEO guide', mode: 'plan', targetWordCount: 1200,
      benchmark: { subtopics: [{ label: 'what is geo' }, { label: 'seo vs geo' }, { label: 'geo tools' }] } };
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    stub(writingEngine, 'createSession', async () => 'sess-6');
    stub(writingEngine, 'generateFastPlan', async () => ({ plan: { sections: fastSections(3, 400) } }));
    const res = makeRes();
    await planController.fast(makeReq(), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(draft.origin, 'fast');

    const check = makeRes();
    await planController.approvable(makeReq(), check);
    // CE10 Critical 1: ready, with notices that never block.
    assert.equal(check.body.ok, true);
    assert.deepEqual(check.body.failures, []);
    assert.ok(check.body.warnings.every((w) => w.level === 'warning' || w.level === 'notice'));
  });

  it('a plan carried from the quick outline (reopen, /plan on the drafted article) stays one', () => {
    const carried = buildSkeleton({ content: { _id: 'c', workspaceId: 'w', contentNumber: 1 }, version: 2, carryFrom: { origin: 'fast', sections: fastSections(3, 300) } });
    assert.equal(carried.origin, 'fast');
    const fresh = buildSkeleton({ content: { _id: 'c', workspaceId: 'w', contentNumber: 1 }, version: 2 });
    assert.equal(fresh.origin, undefined);
  });

  it('the plan PATCH cannot set the mark', () => {
    assert.equal(planValidator.validateOps([{ op: 'replace', path: '/origin', value: 'fast' }]).ok, false);
  });
});

describe('B100/B66: the writer\'s section count binds the planner\'s edits', () => {
  const plan = (n, max) => ({ constraints: { minSections: 0, maxSections: max, targetWords: 0 }, sections: fastSections(n, 100) });

  it('a patch that grows the plan past the maximum is refused with the way to cut it', () => {
    const before = plan(5, 5);
    const after = { sections: fastSections(6, 100) };
    const body = sectionLimitGrowth(before, after);
    assert.ok(body, 'growth past the limit was allowed');
    assert.match(body.error, /at most 5 sections, and this change would make 6\. Nothing was changed\./);
    assert.match(body.error, /"path":"\/sections"/);
  });

  it('a patch that cuts toward the maximum is allowed, even while still over it', () => {
    assert.equal(sectionLimitGrowth(plan(17, 5), { sections: fastSections(9, 100) }), null);
    assert.equal(sectionLimitGrowth(plan(17, 5), { sections: fastSections(17, 100) }), null); // edits in place
    assert.equal(sectionLimitGrowth(plan(3, 0), { sections: fastSections(30, 100) }), null); // no limit stated
  });

  it('removes in ascending order that run out of bounds say why', () => {
    const doc = { sections: fastSections(17, 100) };
    const ops = Array.from({ length: 12 }, (_, i) => ({ op: 'remove', path: `/sections/${i + 5}` }));
    assert.throws(() => applyPatch(doc, ops), /out of bounds: \/sections\/11 \(the list has 11 items at this op: each remove shifts the items after it, so remove from the highest index down\)/);
    // Highest first: the cut the planner meant.
    const ok = { sections: fastSections(17, 100) };
    applyPatch(ok, ops.slice().reverse());
    assert.deepEqual(ok.sections.map((s) => s.id), ['s0', 's1', 's2', 's3', 's4']);
  });
});

describe('N7: the replayed summary of compacted turns is background', () => {
  it('says its requests were handled and its facts are as of then', () => {
    const out = shapeThreadForReplay(
      [{ seq: 9, kind: 'user', text: 'contents' }, { seq: 10, kind: 'assistant', text: 'The article has 8 H2 headings: ...' }],
      { compaction: { seq: 8, text: 'The user asked to drop the FAQ and the Tools sections. The article had 5 H2 headings.' } },
    );
    assert.match(out[0].content, /^\[Summary of the earlier conversation\]\nThe user asked to drop/);
    assert.match(out[0].content, /The requests and questions in it were already handled, also where it calls one unresolved, open or pending, and what it says about the article or the plan describes them at that time, not now\. Reply to the newest message\.\]$/);
    assert.equal(out[1].role, 'assistant');
  });
});
