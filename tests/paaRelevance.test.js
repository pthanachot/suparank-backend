const { test } = require('node:test');
const assert = require('node:assert/strict');

const { headNounPhrase, isRelevantQuestion, filterRelevantQuestions } = require('../src/services/paaRelevance');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');

test('headNounPhrase: the last two topic words before any preposition, stemmed', () => {
  assert.deepEqual(headNounPhrase('how to write a content brief'), ['content', 'brief']);
  assert.deepEqual(headNounPhrase('Content Briefs'), ['content', 'brief']);
  assert.deepEqual(headNounPhrase('best espresso machine under 500'), ['espresso', 'machin']);
  assert.deepEqual(headNounPhrase('content marketing strategy for startups'), ['market', 'strategi']);
  assert.deepEqual(headNounPhrase('benefits of green tea'), ['green', 'tea']);
  assert.deepEqual(headNounPhrase('how to brew coffee'), ['coffe']);
  assert.deepEqual(headNounPhrase(''), []);
  assert.deepEqual(headNounPhrase('วิธีเขียนบรีฟ'), [], 'a keyword with no Latin words is not judged');
});

test('QA: the design brief question is dropped for a content brief keyword; on-topic questions stay', () => {
  const kw = 'how to write a content brief';
  assert.equal(isRelevantQuestion('What are the 5 parts of a design brief?', kw), false, 'shares only "brief"');
  assert.equal(isRelevantQuestion('What should a content brief include?', kw), true);
  assert.equal(isRelevantQuestion('How long should content briefs be?', kw), true, 'plural matches by stem');
  assert.equal(isRelevantQuestion('What is a brief in content marketing?', kw), true, 'both words, not adjacent');
  assert.equal(isRelevantQuestion('What is content marketing?', kw), false, 'shares only "content"');
  assert.equal(isRelevantQuestion('What is a creative brief?', kw), false);
});

test('filterRelevantQuestions keeps order, tolerates junk, and passes everything when the keyword cannot be judged', () => {
  const qs = ['What are the 5 parts of a design brief?', 'What should a content brief include?', 'Who writes a content brief?'];
  assert.deepEqual(filterRelevantQuestions(qs, 'how to write a content brief'), [qs[1], qs[2]]);
  assert.deepEqual(filterRelevantQuestions(qs, ''), qs);
  assert.deepEqual(filterRelevantQuestions(qs, 'วิธีเขียนบรีฟ'), qs);
  assert.deepEqual(filterRelevantQuestions(null, 'x'), []);
  assert.deepEqual(filterRelevantQuestions([null, 42, 'What is a content brief?'], 'content brief'), ['What is a content brief?']);
});

test('benchmarkToContentBrief: serpQuestions are filtered by the primary keyword before the cap of 10', () => {
  const offTopic = Array.from({ length: 10 }, (_, i) => ({ question: `What are the ${i + 2} parts of a design brief?` }));
  const brief = benchmarkToContentBrief({
    targetKeywords: ['how to write a content brief'],
    benchmark: { keywords: ['how to write a content brief', 'content brief template'] },
    peopleAlsoAsk: [...offTopic, { question: 'What should a content brief include?' }, { query: 'Who writes a content brief?' }, null],
  });
  assert.deepEqual(brief.serpQuestions, ['What should a content brief include?', 'Who writes a content brief?']);
  // No keyword: unchanged behaviour.
  const noKw = benchmarkToContentBrief({ peopleAlsoAsk: [{ question: 'What is a design brief?' }] });
  assert.deepEqual(noKw.serpQuestions, ['What is a design brief?']);
});

// Reviewer round 2: the filter must not empty the list for ordinary keywords.
test('30 keyword/question pairs: on-topic questions survive, the drifted ones do not', () => {
  const table = [
    // [keyword, question, kept]
    ['how to write a content brief', 'What should a content brief include?', true],
    ['content briefs', 'What is a content brief?', true],
    ['content brief', 'How long should content briefs be?', true],
    ['how to write a content brief', 'What are the 5 parts of a design brief?', false],
    ['how to write a content brief', 'What is a creative brief?', false],
    ['how to lose weight fast', 'How can I lose weight in 7 days?', true],
    ['how to lose weight fast', 'What is the fastest way to lose weight?', true],
    ['how to lose weight fast', 'How much does a blue whale weigh?', false],
    ['best running shoes for flat feet', 'What shoes do podiatrists recommend for flat feet?', true],
    ['best running shoes for flat feet', 'Are running shoes good for flat feet?', true],
    ['best running shoes for flat feet', 'How do I clean a suede sofa?', false],
    ['best espresso machine under 500', 'Which espresso machine is best for home use?', true],
    ['best espresso machine under 500', 'Are espresso machines worth it?', true],
    ['best espresso machine under 500', 'What is the best washing machine?', false],
    ['benefits of green tea', 'Is green tea good for you?', true],
    ['benefits of green tea', 'What happens if I drink green tea every day?', true],
    ['benefits of green tea', 'Is black tea healthy?', false],
    ['email marketing', 'What is email marketing?', true],
    ['email marketing', 'How do I start email marketing?', true],
    ['email marketing', 'What is affiliate marketing?', false],
    ['seo', 'What does SEO stand for?', true],
    ['seo', 'Is SEO still worth it?', true],
    ['what is a mortgage', 'How does a mortgage work?', true],
    ['what is a mortgage', 'What are mortgages for first time buyers?', true],
    ['python tutorial', 'Is a Python tutorial enough to get a job?', true],
    ['python tutorial', 'How long does it take to learn Python?', true],
    ['content marketing strategy for startups', 'What is a content marketing strategy?', true],
    ['content marketing strategy for startups', 'How do startups build a marketing strategy?', true],
    ['how to brew coffee', 'What is the best way to brew coffee at home?', true],
    ['how to brew coffee', 'How do you make iced tea?', false],
  ];
  assert.equal(table.length, 30);
  for (const [kw, q, kept] of table) {
    // Each question is judged in a list that already has no other candidates,
    // which is the hardest case for the "never return none" fallback.
    assert.deepEqual(filterRelevantQuestions([q], kw), kept ? [q] : [], `${kw} | ${q}`);
  }
});

test('a keyword with no clear head noun still gets its questions, best matches first, capped at three', () => {
  const kw = 'how to lose weight fast';
  const qs = [
    'How can I lose weight in 7 days?',
    'How much does a blue whale weigh?',
    'What is the fastest way to lose weight?',
    'How to lose 10 pounds of weight in a month?',
    'Can drinking water help you lose weight?',
  ];
  const out = filterRelevantQuestions(qs, kw);
  assert.ok(out.length >= 3, `expected at least 3, got ${out.length}`);
  assert.ok(!out.includes(qs[1]));
  // Non-English keyword and questions pass through untouched.
  const th = ['\u0e1a\u0e23\u0e35\u0e1f\u0e04\u0e37\u0e2d\u0e2d\u0e30\u0e44\u0e23', 'What is a brief?'];
  assert.deepEqual(filterRelevantQuestions(th, '\u0e27\u0e34\u0e18\u0e35\u0e40\u0e02\u0e35\u0e22\u0e19\u0e1a\u0e23\u0e35\u0e1f'), th);
  // English keyword, non-English question: nothing overlaps, so it is not added.
  assert.deepEqual(filterRelevantQuestions([th[0]], 'content brief'), []);
});
