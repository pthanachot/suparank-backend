/**
 * B66: writer limits are parsed from the writer's own words and beat the
 * benchmark floors at the approve gate.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseWriterConstraints, mergeConstraints, sameConstraints, applyWriterConstraints } = require('../src/services/writerConstraints');
const planValidator = require('../src/services/planValidator');
const { buildSkeleton } = require('../src/services/planSkeleton');

describe('parseWriterConstraints', () => {
  const cases = [
    ['6 to 8 sections, about 1,800 words', { minSections: 6, maxSections: 8, targetWords: 1800 }],
    ['keep it to 6-8 sections', { minSections: 6, maxSections: 8 }],
    ['at most 6 sections and under 1500 words', { maxSections: 6, targetWords: 1500 }],
    ['no more than 7 H2 headings', { maxSections: 7 }],
    ['I want 6 sections', { minSections: 6, maxSections: 6 }],
    ['at least 5 sections', { minSections: 5 }],
    ['1.8k words total', { targetWords: 1800 }],
    ['between 1500 and 1800 words? make it 1500-1800 words', { targetWords: 1650 }],
    ['Make it 6 short sections, 1500 words max', { minSections: 6, maxSections: 6, targetWords: 1500 }],
  ];
  for (const [text, expected] of cases) {
    it(`reads "${text}"`, () => assert.deepEqual(parseWriterConstraints(text), expected));
  }

  it('does not mistake a per-section size for the article total', () => {
    assert.deepEqual(parseWriterConstraints('6 sections of 250 words each'), { minSections: 6, maxSections: 6 });
    assert.deepEqual(parseWriterConstraints('about 250 words per section'), null);
  });

  it('returns null when no limit is stated', () => {
    assert.equal(parseWriterConstraints('make the intro punchier'), null);
    assert.equal(parseWriterConstraints('written in 2024 for 3 audiences'), null);
    assert.equal(parseWriterConstraints(''), null);
    assert.equal(parseWriterConstraints(undefined), null);
  });
});

describe('mergeConstraints', () => {
  it('keeps what the new message does not mention', () => {
    assert.deepEqual(
      mergeConstraints({ minSections: 6, maxSections: 8, targetWords: 1800 }, { targetWords: 1500 }),
      { minSections: 6, maxSections: 8, targetWords: 1500 },
    );
  });
  it('a new section count replaces the whole old range', () => {
    assert.deepEqual(
      mergeConstraints({ minSections: 8, maxSections: 10, targetWords: 0 }, { maxSections: 6 }),
      { minSections: 0, maxSections: 6, targetWords: 0 },
    );
  });
  it('sameConstraints treats missing as zero', () => {
    assert.equal(sameConstraints(undefined, { minSections: 0, maxSections: 0, targetWords: 0 }), true);
    assert.equal(sameConstraints({ maxSections: 6 }, { maxSections: 7 }), false);
  });
});

// The tester's case: 12 benchmark subtopics, target 2,900, writer asks for 6
// sections and 1,500 words.
describe('writer limits beat the benchmark floors at the approve gate', () => {
  const brief = { targetWordCount: 2900, subtopics: Array.from({ length: 12 }, (_, i) => `topic ${i}`) };
  const section = (i) => ({
    id: `s${i}`, heading: `Section ${i}`, headingLevel: 2, wordTarget: 250,
    keyPoints: [
      { text: 'a', evidence: [{ path: '/competitors/a.md', quote: 'q', reason: 'r' }] },
      { text: 'b', evidence: [{ path: '/subtopics/b.md', quote: 'q2', reason: 'r' }] },
    ],
  });
  const six = {
    targetAudience: 'a', angle: 'b', thesis: 'c',
    alternatives: [{ label: 'A', chosen: false }, { label: 'B', chosen: true, reason: 'r' }],
    risks: [{ description: 'r' }],
    sections: [1, 2, 3, 4, 5, 6].map(section),
  };

  it('without constraints the 6 x 250 plan is refused (the bug)', () => {
    const rules = planValidator.validateCompleteness(six, brief).failures.map((f) => f.rule);
    // CE10: no subtopic floor any more, and the word total only warns at
    // the approve gate (checkPlanForWriting).
    assert.deepEqual(rules.sort(), ['wordBudget']);
    assert.equal(planValidator.checkPlanForWriting(six, brief).ok, true);
  });

  it('with the parsed constraints it is approvable', () => {
    const constraints = mergeConstraints(null, parseWriterConstraints('6 sections, 1,500 words'));
    const result = planValidator.validateCompleteness({ ...six, constraints }, brief);
    assert.deepEqual(result.failures, []);
    assert.equal(result.ok, true);
  });

  it('and a 12-section plan now fails the writer maximum', () => {
    const twelve = { ...six, sections: Array.from({ length: 12 }, (_, i) => section(i + 1)), constraints: { maxSections: 8, targetWords: 2900 } };
    const rules = planValidator.validateCompleteness(twelve, brief).failures.map((f) => f.rule);
    assert.deepEqual(rules, ['sections.max']);
  });

  it('constraints are patchable and survive a reopen', () => {
    assert.equal(planValidator.validateOps([{ op: 'add', path: '/constraints', value: { maxSections: 6 } }]).ok, true);
    assert.equal(planValidator.validateOps([{ op: 'replace', path: '/constraints/targetWords', value: 1500 }]).ok, true);
    assert.equal(planValidator.validateOps([{ op: 'replace', path: '/constraints/status', value: 1 }]).ok, false);
    const carried = buildSkeleton({
      content: { _id: 'c', workspaceId: 'w', contentNumber: 1 },
      version: 2, parentVersion: 1,
      carryFrom: { sections: [], constraints: { maxSections: 6, targetWords: 1500 } },
    });
    assert.deepEqual(carried.constraints, { minSections: 0, maxSections: 6, targetWords: 1500 });
  });
});

describe('applyWriterConstraints', () => {
  const fakePlanModel = (plan) => ({
    findProposed: async () => null,
    findDraft: async () => plan,
  });

  it('saves the parsed limits on the draft plan', async () => {
    let saves = 0;
    const plan = { constraints: { minSections: 0, maxSections: 0, targetWords: 0 }, async save() { saves += 1; } };
    const out = await applyWriterConstraints({ _id: 'c1' }, 'make it 6 to 8 sections, 1,800 words', fakePlanModel(plan));
    assert.deepEqual(out, { minSections: 6, maxSections: 8, targetWords: 1800 });
    assert.deepEqual(plan.constraints, out);
    assert.equal(saves, 1);
  });

  it('does nothing for a message with no limit, and never throws', async () => {
    let saves = 0;
    const plan = { constraints: {}, async save() { saves += 1; } };
    assert.equal(await applyWriterConstraints({ _id: 'c1' }, 'tighten the intro', fakePlanModel(plan)), null);
    assert.equal(saves, 0);
    const broken = { findProposed: async () => { throw new Error('db down'); }, findDraft: async () => null };
    assert.equal(await applyWriterConstraints({ _id: 'c1' }, '6 sections', broken), null);
  });
});

// ─── Review table: what counts as a limit, and what does not ─────────────
describe('parseWriterConstraints review table', () => {
  const { parseWriterConstraints: parse } = require('../src/services/writerConstraints');
  const rows = [
    ['6-8 sections and about 1,800 words', { minSections: 6, maxSections: 8, targetWords: 1800 }],
    ['exactly 6 sections, ~1,500 words', { minSections: 6, maxSections: 6, targetWords: 1500 }],
    ['no more than 5 H2s', { maxSections: 5 }],
    ['1500 words', { targetWords: 1500 }],
    ['a 1500-word article', { targetWords: 1500 }],
    ['keep it under 2,000 words with at least 4 sections', { minSections: 4, targetWords: 2000 }],
    // Thai
    ['ขอ 6 หัวข้อ ประมาณ 1,500 คำ', { minSections: 6, maxSections: 6, targetWords: 1500 }],
    ['ไม่เกิน 5 หัวข้อ', { maxSections: 5 }],
    ['6 ถึง 8 หัวข้อ', { minSections: 6, maxSections: 8 }],
    ['เขียนบทความเกี่ยวกับ GEO สำหรับธุรกิจขนาดเล็ก', null],
    ['ตอบ 200 คำถามที่พบบ่อย', null],
    // Numbers that are not limits
    ['top 10 tools for marketers', null],
    ['what changes in 2026', null],
    ['5 tips for writing better intros', null],
    ['target readers aged 25 to 40', null],
    ['mention the 3 pricing tiers and the 14-day trial', null],
    ['compare 12 tools in a table', null],
    // A size for one part of the article is an edit request, not a limit
    ['expand the intro to 150 words', null],
    ['make section 3 about 200 words', null],
    ['the pricing section should be 250 words', null],
    ['200 words per section', null],
    // Unparseable
    ['', null],
    ['make it shorter and punchier', null],
    ['sections should be short', null],
  ];
  for (const [text, want] of rows) {
    it(JSON.stringify(text), () => {
      assert.deepEqual(parse(text), want);
    });
  }
  it('non-strings never throw', () => {
    for (const v of [null, undefined, 42, {}, []]) assert.equal(parse(v), null);
  });
});

// ─── PATCH and fast-plan hygiene (B66) ──────────────────────────────────
describe('plan section heading hygiene', () => {
  const { introducedHeadingProblems, fitSectionsToConstraints } = require('../src/controllers/planController');
  const sec = (heading, wordTarget = 200) => ({ id: heading.toLowerCase().replace(/\W+/g, '-'), heading, wordTarget });

  it('refuses a change that adds a repeated heading, however it is cased or punctuated', () => {
    const before = [sec('What is GEO?'), sec('Conclusion')];
    const f = introducedHeadingProblems(before, [...before, sec('conclusion:')], 'GEO guide');
    assert.deepEqual(f.map((x) => x.rule), ['sections.heading.duplicate']);
    assert.doesNotMatch(f[0].message, /—/);
  });

  it('refuses the article title as a section', () => {
    const f = introducedHeadingProblems([sec('Intro')], [sec('Intro'), sec('The GEO Guide')], 'The GEO guide');
    assert.deepEqual(f.map((x) => x.rule), ['sections.heading.title']);
  });

  it('lets a plan that already has repeats be edited and repaired', () => {
    const broken = [sec('FAQ'), sec('Steps'), sec('FAQ')];
    assert.deepEqual(introducedHeadingProblems(broken, [sec('FAQ'), sec('Steps, revised'), sec('FAQ')], 'T'), []);
    assert.deepEqual(introducedHeadingProblems(broken, [sec('FAQ'), sec('Steps')], 'T'), [], 'removing the repeat');
    assert.equal(introducedHeadingProblems(broken, [...broken, sec('FAQ')], 'T').length, 1, 'a third copy is refused');
  });

  it('ordinary edits pass: rename, reorder, add a new section', () => {
    const before = [sec('A'), sec('B')];
    assert.deepEqual(introducedHeadingProblems(before, [sec('B'), sec('A renamed'), sec('C')], 'T'), []);
  });

  it('Thai headings sharing a Latin word are different sections', () => {
    assert.deepEqual(introducedHeadingProblems([sec('GEO คืออะไร')], [sec('GEO คืออะไร'), sec('ทำไม GEO สำคัญ')], 'T'), []);
    assert.equal(introducedHeadingProblems([sec('GEO คืออะไร')], [sec('GEO คืออะไร'), sec('GEO คืออะไร')], 'T').length, 1);
  });

  it('fits a generated outline to the limits: 12 sections of 250 words become 6 and about 1,500', () => {
    const generated = Array.from({ length: 12 }, (_, i) => sec(i === 11 ? 'Conclusion' : `Part ${i + 1}`, 250));
    const fitted = fitSectionsToConstraints(generated, { maxSections: 6, targetWords: 1500 }, 'T');
    assert.equal(fitted.length, 6);
    assert.equal(fitted[5].heading, 'Conclusion', 'the closing section is kept');
    const total = fitted.reduce((n, s) => n + s.wordTarget, 0);
    assert.ok(total >= 1350 && total <= 1650, `total ${total} is within 10% of 1,500`);
    assert.equal(generated.length, 12, 'the input is not changed');
  });

  it('drops repeats and the title from a generated outline, and keeps its length', () => {
    const generated = [sec('The GEO Guide'), sec('Intro'), sec('FAQ'), sec('faq'), sec('Conclusion')];
    const fitted = fitSectionsToConstraints(generated, {}, 'The GEO guide');
    assert.deepEqual(fitted.map((s) => s.heading), ['Intro', 'FAQ', 'Conclusion']);
    // QA R5 follow-up (B66): the two dropped sections' words go to the kept
    // ones (the outline totalled 600 of its 1,000); the FAQ keeps its share.
    assert.deepEqual(fitted.map((s) => s.wordTarget), [400, 200, 400]);
  });

  it('leaves an outline it does not change alone', () => {
    const generated = [sec('Intro'), sec('FAQ'), sec('Conclusion', 160)];
    assert.deepEqual(fitSectionsToConstraints(generated, {}, 'The GEO guide').map((s) => s.wordTarget), [200, 200, 160]);
  });
});
