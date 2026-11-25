/**
 * QA Round 5, plan then draft (B66, B99, B100, B113, B98): the validation's
 * backend probes (round5-validation-2026-11-25/evidence/repro-tests/backend/
 * D-plan-draft.test.js) turned into regression tests that assert the fix.
 * No Mongo: the Plan, Content and AgentUsageLog statics are stubbed, and the
 * run ledger uses its in-memory store.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { parseWriterConstraints, mergeConstraints } = require('../src/services/writerConstraints');
const planValidator = require('../src/services/planValidator');
const { toGoPlan } = require('../src/services/planSerializer');
const Plan = require('../src/models/Plan');
const Content = require('../src/models/Content');
const AgentUsageLog = require('../src/models/AgentUsageLog');
const planController = require('../src/controllers/planController');
const aiController = require('../src/controllers/aiController');
const aiRunLedger = require('../src/services/aiRunLedger');

const saved = {};
function stub(obj, name, fn) {
  const key = `${obj.modelName}.${name}`;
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

// ─── B100: a size for one part of the article is not the article's length ──
describe('B100 parseWriterConstraints on plan-refinement messages', () => {
  const rows = [
    // read as the article total on main, a part size now
    ['split "Internal linking tools" into two sections of ~150 words', null],
    ['Add one section about JavaScript links, about 200 words. Keep everything else.', null],
    ['add a 200-word section about JavaScript links', null],
    ['make the JavaScript links section 200 words', null],
    ['the new section on crawl depth should be ~150-155 words', null],
    ['keep the internal linking tools section to 152 words', null],
    ['Add 150 words to the conclusion', null],
    ['add a section, about 200 words', null],
    // already handled
    ['make section 3 about 200 words', null],
    ['expand the intro to 150 words', null],
    ['200 words per section', null],
    ['split it into two sections of about 150 words each', null],
    ['give the checklist section 152 words', null],
    // the whole article's length still reads as one, the nearest cue decides
    ['add a section on pricing and keep the article at 1,800 words', { targetWords: 1800 }],
    ['Make the intro 100 words and the whole article 1,500 words', { targetWords: 1500 }],
    ['add one more section about tools and make the whole post about 1,600 words', { targetWords: 1600 }],
    ['Write 1,800 words with a short FAQ at the end', { targetWords: 1800 }],
    ['6 to 8 sections, about 1,800 words', { minSections: 6, maxSections: 8, targetWords: 1800 }],
    ['a 1500-word article', { targetWords: 1500 }],
    ['write it in about 1,200 words', { targetWords: 1200 }],
  ];
  for (const [text, want] of rows) {
    it(JSON.stringify(text), () => assert.deepEqual(parseWriterConstraints(text), want));
  }

  // Review round 1 (probe parser-compare.js): round 0 dropped these totals,
  // which main read. A total named right after the number wins over a part
  // named before it, and 1,000 words or more is bound to a part only in the
  // same phrase (not behind a comma).
  const totals = [
    ["I'd like 8 sections of roughly equal length, 1,600 words in total", { minSections: 8, maxSections: 8, targetWords: 1600 }],
    ['Write an article about internal linking, with a section on tools, 1,500 words', { targetWords: 1500 }],
    ['An article on internal linking with a section about tools. About 1,500 words.', { targetWords: 1500 }],
    ['Plan a guide to internal linking with a FAQ section and a conclusion, around 2,000 words', { targetWords: 2000 }],
    ['Cover the basics in the first section; the whole thing should be 1,800 words', { targetWords: 1800 }],
    ['Include a comparison section. Target 1,500 words.', { targetWords: 1500 }],
    ['Make it 1,500 words with a short intro', { targetWords: 1500 }],
    ['Write 2,000 words; include a section on anchor text', { targetWords: 2000 }],
    ['add a section on pricing, keep it around 1,800 words overall', { targetWords: 1800 }],
    ['add a section on pricing, about 1,800 words in total', { targetWords: 1800 }],
    ['add a section on pricing about 900 words in total', { targetWords: 900 }],
    ['rewrite the plan for a 1,200 word post with a strong intro', { targetWords: 1200 }],
    ['section headings should be questions, 1,500 words', { targetWords: 1500 }],
    ['a 1,500-word article with an intro, 5 sections and a conclusion', { minSections: 5, maxSections: 5, targetWords: 1500 }],
    ['1,500 words, one section per tool', { targetWords: 1500 }],
    // Thai: the total next to an article cue, and a section count.
    ['เขียนบทความเกี่ยวกับลิงก์ภายใน เพิ่มหัวข้อเรื่องราคา บทความยาวประมาณ 1,800 คำ', { targetWords: 1800 }],
    ['เพิ่มหัวข้อเรื่องราคา รวมทั้งหมด 1,600 คำ', { targetWords: 1600 }],
    ['เขียนบทความเกี่ยวกับส่วนผสมกาแฟ ประมาณ 1,500 คำ', { targetWords: 1500 }],
  ];
  for (const [text, want] of totals) {
    it(`total: ${JSON.stringify(text)}`, () => assert.deepEqual(parseWriterConstraints(text), want));
  }
  // Part sizes stay skipped, also above the 300-word floor (the cue decides,
  // not the size), and in Thai.
  const parts = [
    'add one section about JavaScript links, about 200 words',
    'add one section about JavaScript links, about 400 words',
    'the intro should be 150 words',
    'the intro should be 350 words',
    'add a 200-word section about JavaScript links',
    'add a 500-word section about JavaScript links',
    'make the conclusion about 120 words and keep the rest',
    'give the FAQ 300 words',
    'give the FAQ 400 words',
    'each section around 250 words',
    'make the pricing section 1,000 words',
    '450 words for the article intro',
    'เพิ่มหัวข้อเกี่ยวกับลิงก์ JavaScript ประมาณ 200 คำ',
    'เพิ่มหัวข้อเกี่ยวกับลิงก์ JavaScript ประมาณ 400 คำ',
    'ขยายบทนำเป็น 150 คำ',
    'ขยายบทนำเป็น 350 คำ',
    'ส่วนคำถามที่พบบ่อยประมาณ 500 คำ',
  ];
  for (const text of parts) {
    it(`part: ${JSON.stringify(text)}`, () => assert.equal(parseWriterConstraints(text), null));
  }
  // The total is a target only from 300 to 10,000 words (the content word
  // count rule, QA B101).
  it('a stated total outside 300 to 10,000 words is not recorded', () => {
    assert.equal(parseWriterConstraints('write it in about 200 words'), null);
    assert.equal(parseWriterConstraints('a 15,000-word guide'), null);
    assert.deepEqual(parseWriterConstraints('a 300-word post'), { targetWords: 300 });
    assert.deepEqual(parseWriterConstraints('10,000 words in total'), { targetWords: 10000 });
  });

  it('the tester\'s session no longer records 200 as the article target', () => {
    const c = mergeConstraints(null, parseWriterConstraints('add a 200-word section about JavaScript links'));
    assert.equal(c.targetWords, 0);
  });

  // Review round 2 (verifier finding 5): a sentence that opens on a part keeps
  // a count of 1,000 words or more behind a comma as that part's size; main
  // and round 0 recorded nothing for these, round 1 recorded the total.
  for (const text of [
    'For the pricing section, aim for 1,200 words',
    'In the conclusion, about 1,000 words is fine',
    'For each section, 1,000 words',
    'On the FAQ, around 1,500 words',
  ]) {
    it(`part (sentence opens on it): ${JSON.stringify(text)}`, () => assert.equal(parseWriterConstraints(text), null));
  }
  for (const [text, want] of [
    ['For the pricing section, keep the whole article at 1,800 words', 1800],
    ['For the article, about 1,500 words', 1500],
    ['For this guide, 2,000 words', 2000],
  ]) {
    it(`total (the opening is not a part, or the article is named): ${JSON.stringify(text)}`, () => assert.deepEqual(parseWriterConstraints(text), { targetWords: want }));
  }
});

// ─── B100 review round 2: PATCH /plan checks the target's range ────────────
describe('B100 PATCH /plan accepts only a word target from 300 to 10,000, or 0', () => {
  afterEach(restoreAll);
  const { isTargetWordCount, MIN_TARGET_WORDS, MAX_TARGET_WORDS } = require('../src/services/writerConstraints');

  it('one rule: whole numbers from 300 to 10,000', () => {
    assert.equal(MIN_TARGET_WORDS, 300);
    assert.equal(MAX_TARGET_WORDS, 10000);
    for (const v of [300, 1800, 10000]) assert.equal(isTargetWordCount(v), true, String(v));
    for (const v of [0, 299, 10001, 1500.5, '1800', null, undefined, NaN, -300]) assert.equal(isTargetWordCount(v), false, String(v));
  });

  it('validateOps refuses any other target, on either path, and allows 0', () => {
    const ok = (value, path = '/constraints/targetWords', op = 'replace') => planValidator.validateOps([{ op, path, value }]).ok;
    for (const v of [0, 300, 1800, 10000]) assert.equal(ok(v), true, String(v));
    for (const v of [50, 299, 10001, 99999, 1500.5, '1800', null]) assert.equal(ok(v), false, String(v));
    assert.equal(ok({ minSections: 6, maxSections: 8, targetWords: 50 }, '/constraints', 'add'), false);
    assert.equal(ok({ minSections: 6, maxSections: 8, targetWords: 1800 }, '/constraints', 'add'), true);
    assert.equal(ok({ minSections: 6 }, '/constraints', 'add'), true);
    assert.equal(planValidator.validateOps([{ op: 'remove', path: '/constraints/targetWords' }]).ok, true);
    const msg = planValidator.validateOps([{ op: 'replace', path: '/constraints/targetWords', value: 50 }]).failures[0].message;
    assert.equal(msg, "The article target must be a whole number from 300 to 10,000 words, or 0 to use the article's own target.");
  });

  it('an API PATCH of 50 or 99,999 is refused and nothing is stored', async () => {
    for (const value of [50, 99999]) {
      const draft = {
        _id: 'p4', status: 'draft', sections: [], constraints: { minSections: 0, maxSections: 0, targetWords: 1800 },
        toObject() { return { sections: this.sections, constraints: { ...this.constraints } }; },
        markModified() {}, async save() { this.saved = true; return this; },
      };
      stub(Content, 'findByNumber', async () => ({ _id: 'c3', workspaceId: 'ws1', contentNumber: 3, title: 'T', mode: 'plan' }));
      stub(Plan, 'findProposed', () => query(null));
      stub(Plan, 'findDraft', () => query(draft));
      const res = makeRes();
      await planController.patch(makeReq({ body: { ops: [{ op: 'replace', path: '/constraints/targetWords', value }] } }), res);
      assert.equal(res.statusCode, 400, String(value));
      assert.equal(draft.saved, undefined);
      assert.equal(draft.constraints.targetWords, 1800);
      restoreAll();
    }
  });
});

// ─── B100: what the writer reads when the plan is not ready ───────────────
describe('B100 completeness messages are written for the writer', () => {
  const thin = {
    sections: [1, 2, 3].map((i) => ({
      id: `s${i}`, heading: `S${i}`, wordTarget: 700,
      keyPoints: [{ text: 'k', evidence: [{ path: '/competitors/a.md', quote: 'one', reason: 'r' }] }],
    })),
    constraints: { targetWords: 200 },
  };
  const { failures } = planValidator.validateCompleteness(thin, { targetWordCount: 1800, subtopics: [] });
  const text = failures.map((f) => f.message).join('\n');

  it('no tool names, field names or em dashes', () => {
    assert.ok(failures.length >= 6, text);
    assert.doesNotMatch(text, /ListContext|ExitPlanMode|UpdatePlan|Plan\.\w+|evidence ref|citation/);
    assert.doesNotMatch(text, /—/);
  });

  it('no internal context path either (review round 1)', () => {
    assert.doesNotMatch(text, /\/competitors\/|\.md\b/);
    assert.equal(failures.find((f) => f.rule === 'evidence.sources').message,
      "All of the plan's evidence comes from one source. A plan needs at least 2 different sources. Ask the AI to add one.");
  });

  it('the citation gate asks for a second source, never another key point', () => {
    const density = failures.find((f) => f.rule.endsWith('.evidence.density'));
    assert.match(density.message, /has 1 source and needs at least 2\. Ask the AI to back one of its points with a second source\./);
    assert.doesNotMatch(text, /key point/i);
  });

  it('the word budget message says whose target it is, in thousands', () => {
    const budget = failures.find((f) => f.rule === 'wordBudget');
    assert.equal(budget.message, 'The sections add up to 2,100 words, more than 10% off your target of 200 words. Change the target on the plan, or ask the AI to resize the sections.');
    const brief = planValidator.validateCompleteness({ ...thin, constraints: undefined }, { targetWordCount: 1000, subtopics: [] })
      .failures.find((f) => f.rule === 'wordBudget');
    assert.match(brief.message, /the article's target of 1,000 words/);
  });

  it('the rule ids are unchanged (the parity contract with the engine)', () => {
    assert.deepEqual(failures.map((f) => f.rule).sort(), [
      'alternatives.min', 'evidence.sources', 'risks.min',
      'sections[0].evidence.density', 'sections[1].evidence.density', 'sections[2].evidence.density',
      'strategic.angle', 'strategic.targetAudience', 'strategic.thesis', 'wordBudget',
    ]);
  });
});

// ─── B100: the writer can change the stored target ─────────────────────────
describe('B100 PATCH /plan sets the writer\'s target', () => {
  afterEach(restoreAll);
  it('replaces constraints on the draft plan', async () => {
    const draft = {
      _id: 'p2', status: 'draft', sections: [], constraints: { minSections: 0, maxSections: 0, targetWords: 200 },
      toObject() { return { sections: this.sections, constraints: { ...this.constraints } }; },
      markModified() {}, async save() { this.saved = true; return this; },
    };
    stub(Content, 'findByNumber', async () => ({ _id: 'c3', workspaceId: 'ws1', contentNumber: 3, title: 'T', mode: 'plan' }));
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    const res = makeRes();
    await planController.patch(makeReq({ body: { ops: [{ op: 'add', path: '/constraints', value: { minSections: 0, maxSections: 0, targetWords: 1800 } }] } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(draft.constraints.targetWords, 1800);
    assert.equal(draft.saved, true);
  });

  // Review round 1: the editor's target field sends only the target, so a
  // section limit set since the page loaded is kept.
  it('replace /constraints/targetWords keeps the section limits', async () => {
    const draft = {
      _id: 'p3', status: 'draft', sections: [], constraints: { minSections: 6, maxSections: 8, targetWords: 200 },
      toObject() { return { sections: this.sections, constraints: { ...this.constraints } }; },
      markModified() {}, async save() { this.saved = true; return this; },
    };
    stub(Content, 'findByNumber', async () => ({ _id: 'c3', workspaceId: 'ws1', contentNumber: 3, title: 'T', mode: 'plan' }));
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    const res = makeRes();
    await planController.patch(makeReq({ body: { ops: [{ op: 'replace', path: '/constraints/targetWords', value: 1800 }] } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(draft.constraints, { minSections: 6, maxSections: 8, targetWords: 1800 });
  });
});

// ─── Review round 1: the drift fallback reads an FAQ written with H3s ──────
describe('B98 review: the soft-stop drift check reads an FAQ of H3 questions', () => {
  const { computeDrift, openDrift } = require('../src/services/conformance');
  const words = (p, n) => Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ') + '.';
  const plan = { sections: [
    { id: 's1', heading: 'Why internal linking matters', headingLevel: 2, wordTarget: 200 },
    { id: 's2', heading: 'Frequently asked questions', headingLevel: 2, wordTarget: 200 },
    { id: 's3', heading: 'Internal linking checklist', headingLevel: 2, wordTarget: 200 },
  ] };
  const qs = [1, 2, 3, 4].map((q) => `### Question ${q}?\n\n${words(`a${q}x`, 50)}`).join('\n\n');
  for (const [name, faq] of [
    ['with an intro paragraph', `## Frequently asked questions\n\n${words('intro', 20)}\n\n${qs}`],
    ['that opens with its first question', `## Frequently asked questions\n\n${qs}`],
  ]) {
    it(`an FAQ ${name} is written, and the draft is complete`, () => {
      const doc = `# T\n\n## Why internal linking matters\n\n${words('w', 200)}\n\n${faq}\n\n## Internal linking checklist\n\n${words('c', 200)}\n`;
      assert.deepEqual(openDrift(computeDrift(doc, plan).violations), []);
    });
  }
});

// ─── B66: the /plan/fast fitter keeps a planned FAQ ───────────────────────
describe('B66 fitSectionsToConstraints keeps a planned FAQ', () => {
  const sec = (h) => ({ id: h.toLowerCase().replace(/\W+/g, '-'), heading: h, wordTarget: 200 });
  const generated = ['Intro', 'A', 'B', 'C', 'D', 'E', 'F', 'FAQ', 'Conclusion'].map(sec);

  it('an FAQ just before the conclusion survives a section maximum', () => {
    const fitted = planController.fitSectionsToConstraints(generated, { maxSections: 7 }, 'T');
    assert.deepEqual(fitted.map((s) => s.heading), ['Intro', 'A', 'B', 'C', 'D', 'FAQ', 'Conclusion']);
  });

  it('an FAQ heading in other words and scripts counts too', () => {
    for (const faq of ['Frequently asked questions', 'Internal linking FAQs', 'คำถามที่พบบ่อย']) {
      const out = planController.fitSectionsToConstraints(['Intro', 'A', 'B', 'C', faq, 'Wrap-up'].map(sec), { maxSections: 4 }, 'T');
      assert.deepEqual(out.map((s) => s.heading), ['Intro', 'A', faq, 'Wrap-up'], faq);
    }
  });

  it('with room for no body section (max 2) the first and last are kept, as before', () => {
    assert.deepEqual(planController.fitSectionsToConstraints(generated, { maxSections: 2 }, 'T').map((s) => s.heading), ['Intro', 'Conclusion']);
  });
});

// ─── B66 follow-up (stage 2 test): the cut sections' words are not lost ────
describe('B66 the fitted outline keeps the article\'s length', () => {
  afterEach(restoreAll);
  const total = (secs) => secs.reduce((n, s) => n + s.wordTarget, 0);
  // The engine's fast plan for a 950-word target and 6 subtopics: 158 each,
  // the last one 160 (cmd/server buildFastPlan).
  const e2e = () => ['What is a content brief', 'Why briefs matter', 'Content brief template', 'How to write one', 'Frequently asked questions', 'Conclusion']
    .map((h, i) => ({ id: `s${i + 1}`, heading: h, headingLevel: 2, keyPoints: [], wordTarget: i === 5 ? 160 : 158 }));

  it('a cut to 4 of 6 sections gives the cut words to the kept ones; the FAQ keeps its share', () => {
    const fitted = planController.fitSectionsToConstraints(e2e(), { maxSections: 4 }, 'Content brief guide');
    assert.deepEqual(fitted.map((s) => s.heading), ['What is a content brief', 'Why briefs matter', 'Frequently asked questions', 'Conclusion']);
    assert.equal(total(fitted), 950, 'was 634');
    assert.equal(fitted[2].wordTarget, 160, 'the FAQ is not inflated by the cut');
    assert.deepEqual(fitted.map((s) => s.wordTarget), [260, 260, 160, 270]);
    // The plan's own word budget check now passes against the article's target.
    const { failures } = planValidator.validateCompleteness({ sections: fitted }, { targetWordCount: 950, subtopics: [] });
    assert.equal(failures.some((f) => f.rule === 'wordBudget'), false, JSON.stringify(failures.filter((f) => f.rule === 'wordBudget')));
  });

  it('a tight maximum keeps the FAQ at a sensible size', () => {
    const fitted = planController.fitSectionsToConstraints(e2e(), { maxSections: 3 }, 'T');
    assert.deepEqual(fitted.map((s) => s.heading), ['What is a content brief', 'Frequently asked questions', 'Conclusion']);
    assert.equal(fitted[1].wordTarget, 160);
    assert.equal(total(fitted), 950);
  });

  it('a stated total with a cut: the kept sections come to that total', () => {
    const fitted = planController.fitSectionsToConstraints(e2e(), { maxSections: 4, targetWords: 1500 }, 'T');
    assert.ok(Math.abs(total(fitted) - 1500) <= 20, `total ${total(fitted)}`);
    assert.equal(fitted[2].wordTarget, 250, 'the FAQ keeps its share of the article (1/6)');
  });

  it('no cut and no stated total: the outline is left as the generator made it', () => {
    assert.deepEqual(planController.fitSectionsToConstraints(e2e(), {}, 'T').map((s) => s.wordTarget), [158, 158, 158, 158, 158, 160]);
  });

  it('POST /plan/fast stores the fitted outline at the article\'s length', async () => {
    const writingEngine = require('../src/services/writingEngine');
    const draft = {
      _id: 'p5', status: 'draft', version: 1, sections: [], constraints: { minSections: 0, maxSections: 4, targetWords: 0 },
      async save() { this.saved = true; return this; },
    };
    stub(Content, 'findByNumber', async () => ({ _id: 'c5', workspaceId: 'ws1', contentNumber: 3, title: 'Content brief guide', mode: 'plan', targetWordCount: 950 }));
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(draft));
    stub(writingEngine, 'createSession', async () => 'sess-1');
    stub(writingEngine, 'generateFastPlan', async () => ({ plan: { sections: e2e() } }));
    const res = makeRes();
    await planController.fast(makeReq(), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(draft.saved, true);
    assert.deepEqual(draft.sections.map((s) => s.heading), ['What is a content brief', 'Why briefs matter', 'Frequently asked questions', 'Conclusion']);
    assert.equal(total(draft.sections), 950);
  });
});

// ─── B99: /plan on a drafted article starts from its outline ──────────────
describe('B99 /plan on an article whose draft is finished', () => {
  afterEach(restoreAll);
  const approved = () => ({
    _id: 'plan-v1', contentId: 'c3', version: 1, status: 'approved',
    sections: Array.from({ length: 9 }, (_, i) => ({ id: `s${i + 1}`, heading: `Section ${i + 1}`, wordTarget: 200 })),
    targetAudience: 'SEO writers', angle: 'x', thesis: 'y', constraints: { minSections: 0, maxSections: 9, targetWords: 1800 },
    async save() { this.saved = true; return this; },
  });

  it('enter carries the approved outline into the new draft and leaves the approved plan in place', async () => {
    const content = { _id: 'c3', workspaceId: 'ws1', contentNumber: 3, mode: 'chat', activePlanId: 'plan-v1', locked: false, async save() { return this; } };
    const v1 = approved();
    let created = null;
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(null));
    stub(Plan, 'findById', () => query(v1));
    stub(Plan, 'findLatestVersion', async () => 1);
    stub(Plan, 'create', async (data) => { created = { ...data, _id: 'plan-v2' }; return created; });
    const res = makeRes();
    await planController.enter(makeReq(), res);
    assert.equal(res.statusCode, 200);
    assert.equal(content.mode, 'plan');
    assert.equal(created.version, 2);
    assert.equal(created.sections.length, 9, 'the approved outline is carried');
    assert.equal(created.thesis, 'y');
    assert.deepEqual(created.constraints, { minSections: 0, maxSections: 9, targetWords: 1800 });
    assert.equal(created.parentVersion, 1);
    assert.equal(v1.status, 'approved', 'the approved plan stays the article\'s plan until a new one is approved');
    assert.equal(v1.saved, undefined);
    assert.equal(content.activePlanId, 'plan-v1');
  });

  it('the exit of that draft is "Discard plan" (back to chat on the approved plan), not a revival into execute mode', async () => {
    const content = { _id: 'c3', workspaceId: 'ws1', contentNumber: 3, mode: 'plan', activePlanId: 'plan-v1', locked: false };
    const v2 = { _id: 'plan-v2', contentId: 'c3', version: 2, parentVersion: 1, status: 'draft', sections: [] };
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(v2));
    // The parent is still APPROVED, so it is not a superseded plan to revive.
    stub(Plan, 'findOne', (filter) => query(filter.status === 'superseded' ? null : approved()));
    const res = makeRes();
    await planController.get(makeReq(), res);
    assert.equal(res.body.kind, 'draft');
    assert.equal(res.body.rejectRevivesApproved, false);
  });

  it('an article with no approved plan still starts from an empty plan', async () => {
    const content = { _id: 'c3', workspaceId: 'ws1', contentNumber: 3, mode: 'chat', activePlanId: null, locked: false, async save() { return this; } };
    let created = null;
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(null));
    stub(Plan, 'findById', () => { throw new Error('must not look up a plan'); });
    stub(Plan, 'findLatestVersion', async () => 0);
    stub(Plan, 'create', async (data) => { created = { ...data, _id: 'plan-v1' }; return created; });
    const res = makeRes();
    await planController.enter(makeReq(), res);
    assert.equal(res.statusCode, 200);
    assert.equal(created.sections.length, 0);
    assert.equal(created.parentVersion, null);
  });

  it('an archived or superseded active plan is not carried', async () => {
    const content = { _id: 'c3', workspaceId: 'ws1', contentNumber: 3, mode: 'chat', activePlanId: 'plan-v1', locked: false, async save() { return this; } };
    let created = null;
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => query(null));
    stub(Plan, 'findDraft', () => query(null));
    stub(Plan, 'findById', () => query({ ...approved(), status: 'superseded' }));
    stub(Plan, 'findLatestVersion', async () => 1);
    stub(Plan, 'create', async (data) => { created = { ...data, _id: 'plan-v2' }; return created; });
    await planController.enter(makeReq(), makeRes());
    assert.equal(created.sections.length, 0);
  });
});

// ─── B113(a): never offer a run that was already applied ──────────────────
describe('B113 "finished while you were away" offer', () => {
  afterEach(() => { aiRunLedger._setStore(null); restoreAll(); aiController.activeAgentRuns.clear(); });

  it('a run whose own tab saved a changed body after it ended is not offered', () => {
    const last = { source: 'agent', aborted: false, docWrites: 9, outcome: '', userStopped: false };
    assert.equal(aiRunLedger.shouldOfferCatchUp(last), true);
    assert.equal(aiRunLedger.shouldOfferCatchUp({ ...last, ownerSavedAt: new Date() }), false);
  });

  it('run-status gives the active run its id and reads ownerSavedAt into the offer (not into the reply)', async () => {
    const store = aiRunLedger.memoryStore();
    aiRunLedger._setStore(store);
    await store.create({ runId: 'run-a', contentId: 'c3', userId: 'u1', status: 'ended', ownerSavedAt: new Date() });
    stub(Content, 'findByNumber', async () => ({ _id: 'c3', workspaceId: 'ws1', contentNumber: 3, locked: false }));
    stub(AgentUsageLog, 'findOne', () => query({ source: 'agent', sessionId: 's1', runId: 'run-a', docWrites: 9, aborted: false, completedAt: new Date() }));
    aiController.activeAgentRuns.set('c3', { sessionId: 's2', startedAt: 1, runId: 'run-b' });
    const res = makeRes();
    await aiController.runStatus(makeReq(), res);
    assert.deepEqual(res.body.active, { sessionId: 's2', startedAt: 1, runId: 'run-b' });
    assert.equal(res.body.last.offer, false);
    assert.equal('ownerSavedAt' in res.body.last, false);
  });
});

// ─── B98: the plan push carries the article's title ───────────────────────
describe('B98 toGoPlan carries the article title for the H1', () => {
  it('adds articleTitle when one is given, never touches the plan otherwise', () => {
    assert.equal(toGoPlan({ _id: 'p1', status: 'approved' }, { articleTitle: '  Internal linking best practices ' }).articleTitle, 'Internal linking best practices');
    assert.equal('articleTitle' in toGoPlan({ _id: 'p1' }), false);
    assert.equal('articleTitle' in toGoPlan({ _id: 'p1' }, { articleTitle: '   ' }), false);
    assert.equal(toGoPlan(null, { articleTitle: 'x' }), null);
  });
});
