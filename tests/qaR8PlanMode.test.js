/**
 * QA Round 8, plan mode: the backend side.
 *   - B100: "300 words each" was read as the ARTICLE target ("Article target
 *     from your message: 300 words. The sections add up to 1,500."). A size
 *     given for every section is a part size, and with the section count it is
 *     the article's length: N sections x size.
 *   - N17: a message that says it is only a question, or that nothing may
 *     change, records no limit on the plan.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseWriterConstraints, statedConstraints, sectionWordSize, asksForNoChange, onlyAsksAQuestion, leavesThePlanAlone,
  applyWriterConstraints,
} = require('../src/services/writerConstraints');

describe('B100: a size for every section is not the article target', () => {
  // The ways a writer says "300 words for each section".
  const each = [
    '300 words each',
    'Make them 300 words each',
    'Make each section 300 words',
    'Set every section to 300 words',
    'Each of the 5 sections should be 300 words',
    'Give each of the 5 sections 300 words',
    'All sections 300 words each',
    'Make all sections 300 words',
    'Make all 5 sections 300 words long',
    'Sections should be 300 words apiece',
    '300 words apiece',
    '300 words a section',
    '300 words per section',
    '300 words for every section',
    '300-word sections',
    '5 sections, 300 words each',
    'Make each one 300 words',
    'make every one of them 300 words',
    'the sections should each be 300 words',
    'each should be 300 words',
    '300 words per H2',
    'each heading should have 300 words',
    'Set all section word targets to 300 words',
    'word target 300 words for all sections',
    'all five sections at 300 words',
    'about 300 words apiece for the five sections',
    'แต่ละหัวข้อ 300 คำ',
    'หัวข้อละ 300 คำ',
    '300 คำต่อหัวข้อ',
  ];

  it('reads none of them as the article target, and all of them as the section size', () => {
    for (const text of each) {
      const parsed = parseWriterConstraints(text);
      assert.equal(parsed && parsed.targetWords, parsed ? undefined : null, `${text}: read as the article target`);
      assert.equal(sectionWordSize(text), 300, `${text}: section size`);
    }
  });

  it('still reads a total as the total, and one part as one part', () => {
    for (const [text, want] of [
      ['1,500 words in total', 1500],
      ['5 sections, 1,500 words', 1500],
      ['keep the article at 1,800 words', 1800],
      ['Each article should be 1,800 words', 1800],
      ['I want every detail covered in 900 words', 900],
      ['Every time, write 800 words', 800],
      ['Keep all sections, but cut the article to 1,500 words', 1500],
      ['All sections together should be 1,500 words', 1500],
      ['5 sections, 300 words each, 1,500 words in total', 1500],
      ['each section 300 words, 1500 words overall', 1500],
    ]) {
      assert.equal((parseWriterConstraints(text) || {}).targetWords, want, text);
    }
    // One part, sections the message adds, a change or a bound: not a size
    // for every section, so no total is worked out from it.
    for (const text of [
      'expand the intro to 350 words', 'add a 400-word section about pricing', 'add two sections of 350 words each', 'Write 1500 words',
      'make each section about 50 words longer', 'cut every section by 50 words', 'at most 300 words each', 'keep each section under 300 words',
    ]) {
      assert.equal(sectionWordSize(text), 0, text);
      // On a 6-section plan: no "6 x size" target (only the stated total, if any).
      assert.equal((statedConstraints(null, text, 6) || {}).targetWords || 0, text === 'Write 1500 words' ? 1500 : 0, text);
    }
  });

  it('N sections x size is the article target', () => {
    // The tester: "exactly 5 sections", then the size for each.
    const five = statedConstraints(null, 'Exactly 5 sections, section 1 "What is GEO?", section 5 "Common mistakes to avoid"');
    assert.deepEqual(five, { minSections: 5, maxSections: 5, targetWords: 0 });
    assert.deepEqual(statedConstraints(five, 'Each of the 5 sections should be 300 words', 5), { minSections: 5, maxSections: 5, targetWords: 1500 });
    assert.deepEqual(statedConstraints(five, '300 words each', 5), { minSections: 5, maxSections: 5, targetWords: 1500 });
    // The count and the size in one message.
    assert.deepEqual(statedConstraints(null, '5 sections, 300 words each'), { minSections: 5, maxSections: 5, targetWords: 1500 });
    // The writer's exact count wins over what the plan holds now (17 before the cut).
    assert.equal(statedConstraints(five, '300 words each', 17).targetWords, 1500);
    // No count stated: the plan's own sections.
    assert.deepEqual(statedConstraints(null, 'make each section 150 words', 12), { minSections: 0, maxSections: 0, targetWords: 1800 });
    // A range: the plan's count when it is inside the range, else no total.
    const range = { minSections: 6, maxSections: 8, targetWords: 0 };
    assert.equal(statedConstraints(range, '250 words each', 7).targetWords, 1750);
    assert.equal(statedConstraints(range, '250 words each', 12).targetWords, 0);
    // A total stated with it wins.
    assert.equal(statedConstraints(five, '300 words each, 1,800 words in total', 5).targetWords, 1800);
    // A product that is not an article length is not recorded (12 x 1,000).
    assert.equal(statedConstraints(null, '1000 words each', 12).targetWords, 0);
    // A wrong target already stored (the bug) is replaced by the right one.
    assert.equal(statedConstraints({ minSections: 5, maxSections: 5, targetWords: 300 }, '300 words each', 5).targetWords, 1500);
    // Nothing stated: nothing to record.
    assert.equal(statedConstraints(five, 'make the intro friendlier', 5), null);
  });

  it('applyWriterConstraints saves the product on the draft plan', async () => {
    const plan = {
      constraints: { minSections: 5, maxSections: 5, targetWords: 300 },
      sections: new Array(5).fill({ wordTarget: 300 }),
      saved: 0,
      async save() { this.saved += 1; },
    };
    const Plan = { findProposed: async () => null, findDraft: async () => plan };
    const next = await applyWriterConstraints({ _id: 'c1' }, 'Each of the 5 sections should be 300 words', Plan);
    assert.deepEqual(next, { minSections: 5, maxSections: 5, targetWords: 1500 });
    assert.deepEqual(plan.constraints, next);
    assert.equal(plan.saved, 1);
  });
});

describe('N17: a question or a "do not edit" message sets no limit', () => {
  // The same messages as the engine's twin (internal/engine/r8_plan_answer_test.go).
  const noChange = [
    'Question only, do not edit anything: how many H2 headings does this article have right now?',
    'Just a question: is the intro too long?',
    "Don't change anything. Which section covers pricing?",
    'Tell me what you would cut, without changing anything.',
    'Change nothing, just tell me the word total.',
    'คำถามเท่านั้น: บทความนี้มีหัวข้อ H2 กี่หัวข้อ ไม่ต้องแก้ไขอะไร',
  ];
  const onlyQuestions = [
    'How many H2 headings does this article have right now?',
    'how many sections does the plan have',
    'Question: what is the word target for section 3?',
    'Which sections cover pricing?',
    'Is the intro too long?',
    'Are 5 sections enough?',
    'Does the plan mention pricing?',
    'Why is the plan 12 sections when I asked for 5?',
  ];
  const requests = [
    'Cut the plan to exactly 5 sections',
    'Can you cut it to 5 sections?',
    'Could we merge sections 2 and 3?',
    'Why not drop the FAQ?',
    'What if we made it 5 sections?',
    'How about 5 sections?',
    'Is it possible to have only 5 sections?',
    'What is the angle? Use a friendlier one.',
    'Do not touch section 2, ok?',
    '5 sections?',
    'Why did you remove the FAQ?',
    'Add a pricing section and do not change anything else.',
    'Do not change the intro. Make section 2 shorter.',
    "Don't edit the article yet, just make the plan 5 sections.",
    '300 words each',
    'เพิ่มหัวข้อราคา ไม่ต้องแก้อะไรอย่างอื่น',
  ];

  it('reads the message the way the engine does', () => {
    for (const m of noChange) assert.equal(asksForNoChange(m) && leavesThePlanAlone(m), true, m);
    for (const m of onlyQuestions) assert.equal(onlyAsksAQuestion(m) && leavesThePlanAlone(m), true, m);
    for (const m of requests) assert.equal(leavesThePlanAlone(m), false, m);
  });

  it('the engine holds the same patterns', () => {
    // Skipped when the engine is not checked out next to the backend.
    const enginePath = path.join(__dirname, '..', '..', 'writing-engine', 'internal', 'engine', 'plan_answer.go');
    if (!fs.existsSync(enginePath)) return;
    const go = fs.readFileSync(enginePath, 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'writerConstraints.js'), 'utf8');
    // The word lists both sides must agree on.
    for (const list of [
      'question only|only a question|just a question|just asking',
      'edit|change|modify|touch|update|alter|rewrite',
      'how|what|which|who|whom|whose|where|when|why',
      'is|are|am|was|were|do|does|did|has|have|had',
      'add|remove|delete|drop|cut|merge|combine|split|rename|reorder|move|change|update|replace|rewrite|revise|',
      'expand|shorten|lengthen|make|set|fix|trim|reduce|increase|write|create|build|include|exclude|swap|put|',
      'turn|convert|insert|shrink|extend|adjust|edit|modify|use|keep|give',
      'ไม่ต้อง|อย่า|ห้าม',
    ]) {
      assert.ok(go.includes(list), `engine lost: ${list}`);
      assert.ok(js.includes(list), `backend lost: ${list}`);
    }
  });

  it('records nothing from it, and leaves the plan unread and unsaved', async () => {
    const question = 'Question only, do not edit anything: is 5 sections enough for 1,500 words?';
    assert.deepEqual(parseWriterConstraints(question), { minSections: 5, maxSections: 5, targetWords: 1500 });
    assert.equal(statedConstraints({ minSections: 12, maxSections: 12, targetWords: 2785 }, question, 12), null);
    let reads = 0;
    const Plan = { findProposed: async () => { reads += 1; return null; }, findDraft: async () => { reads += 1; return null; } };
    assert.equal(await applyWriterConstraints({ _id: 'c1' }, question, Plan), null);
    // A plain question with a number in it sets no limit either.
    assert.deepEqual(parseWriterConstraints('Are 5 sections enough?'), { minSections: 5, maxSections: 5 });
    assert.equal(statedConstraints(null, 'Are 5 sections enough?', 12), null);
    assert.equal(await applyWriterConstraints({ _id: 'c1' }, 'Are 5 sections enough?', Plan), null);
    assert.equal(reads, 0);
    // The same limits as a request are recorded, in any form.
    assert.deepEqual(statedConstraints(null, 'Make it 5 sections and 1,500 words'), { minSections: 5, maxSections: 5, targetWords: 1500 });
    assert.deepEqual(statedConstraints(null, 'Can you make it 5 sections?'), { minSections: 5, maxSections: 5, targetWords: 0 });
    assert.deepEqual(statedConstraints(null, 'How about 5 sections?'), { minSections: 5, maxSections: 5, targetWords: 0 });
  });
});
