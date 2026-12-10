'use strict';

/**
 * ce10 (agency report, 10 Dec 2026), lane L5: Brand Voice checks and prompts.
 *  - always-use words: optional, at most once, plain words (no quotes), unused
 *    is information only;
 *  - meaning drift: the rewrite dropped "calculus, organic chemistry, physics"
 *    and added "study guides" and "spaced repetition";
 *  - "Writes as you" passed with four "we/our"; questions as headings 1 of 2;
 *  - Thai: ปลดล็อก for a banned "unlock", เรา unseen, sentence length 0.
 */

const test = require('node:test');
const assert = require('node:assert');

const {
  checkVoiceOutput, tidyVocabulary, translatedBans, sentenceStats, personCounts,
} = require('../src/services/voiceOutputCheck');
const { missingFacts, factsOf } = require('../src/services/voiceFactsCheck');
const { generateBrandVoiceMarkdown } = require('../src/services/brandVoiceMarkdown');
const controller = require('../src/controllers/brandVoiceController');

const { buildTestSystemPrompt, checkAndRepair } = controller._test;

const SOURCE = 'AceQuiz turns your notes into practice tests for subjects like calculus, organic chemistry and physics. Upload a PDF and get 20 questions in a minute.';

test('tidyVocabulary removes quotes around brand words and collapses back-to-back repeats', () => {
  const out = tidyVocabulary('Regular "practice" makes you “exam-ready.” Start free and start free. The word "practice" is Latin.',
    ['practice', 'exam-ready', 'start free']);
  assert.strictEqual(out.text, 'Regular practice makes you exam-ready. Start free. The word "practice" is Latin.');
  assert.deepStrictEqual(out.unquoted.sort(), ['exam-ready', 'practice']);
  assert.deepStrictEqual(out.collapsed, ['start free']);
  // Other quotes and apostrophes stay.
  const same = 'Click "Start" now. The students\' notes.';
  assert.strictEqual(tidyVocabulary(same, ['practice', 'notes']).text, same);
});

test('"Writes as you" fails with four "we/our"; one brand "we" is allowed', () => {
  const rules = { perspective: 'you', useWords: [], avoidWords: [] };
  const four = checkVoiceOutput('We built AceQuiz. Our quizzes help you. We test our tools daily.', rules);
  assert.strictEqual(four.perspective.ok, false);
  assert.deepStrictEqual(four.perspective.offPerspective, ['we']);
  const one = checkVoiceOutput('We built AceQuiz for you. You pick the topic.', rules);
  assert.strictEqual(one.perspective.ok, true);
});

test('questions as headings: one statement heading of two fails; a sample without headings is not judged', () => {
  const rules = { perspective: 'you', habits: ['questions-as-headings', 'short-paragraphs'] };
  const half = checkVoiceOutput('## Why practice tests?\n\nThey work.\n\n## How to start\n\nUpload a PDF.', rules);
  assert.strictEqual(half.questionHeadings.ok, false);
  assert.deepStrictEqual(half.questionHeadings.notQuestions, ['How to start']);
  const all = checkVoiceOutput('## Why practice tests?\n\nThey work.\n\n## How do you start?\n\nUpload a PDF.', rules);
  assert.strictEqual(all.questionHeadings.ok, true);
  assert.strictEqual(checkVoiceOutput('No headings here.', rules).questionHeadings, undefined);
  // The input had headings, the output dropped them: fails.
  const dropped = checkVoiceOutput('No headings here.', rules, { input: '## Intro\n\nText.' });
  assert.strictEqual(dropped.questionHeadings.ok, false);
  // Short paragraphs: four sentences in one paragraph fails.
  const long = checkVoiceOutput('One. Two. Three. Four.', rules);
  assert.deepStrictEqual(long.shortParagraphs, { long: 1, ok: false });
});

test('always-use words: unused is information, twice is overuse, a new multi-word term is flagged as added', () => {
  const rules = { useWords: ['practice', 'spaced repetition', 'exam-ready'], avoidWords: [] };
  const out = checkVoiceOutput('Practice daily. Practice again. Try spaced repetition.', rules, { input: SOURCE });
  assert.deepStrictEqual(out.useWordsMissing, ['exam-ready']);
  assert.deepStrictEqual(out.useWordsOverused, [{ word: 'practice', count: 2 }]);
  assert.deepStrictEqual(out.useWordsAdded, ['spaced repetition']);
  // Without the user's text there is nothing to compare.
  assert.deepStrictEqual(checkVoiceOutput('Try spaced repetition.', rules).useWordsAdded, []);
});

test('meaning drift: the source subjects are facts the rewrite must keep', () => {
  const kinds = factsOf(SOURCE).map((f) => `${f.kind}:${f.text}`);
  assert.ok(kinds.includes('subject:calculus'));
  assert.ok(kinds.includes('subject:organic chemistry'));
  assert.ok(kinds.includes('subject:physics'));
  const lost = missingFacts(SOURCE, 'AceQuiz makes practice tests from your notes. Add study guides and spaced repetition. Upload a PDF for 20 questions.');
  assert.deepStrictEqual(lost, ['calculus', 'organic chemistry', 'physics']);
  assert.deepStrictEqual(missingFacts(SOURCE, 'Practice tests for calculus, organic chemistry and physics from your notes. Upload a PDF, get 20 questions.'), []);
  // "x and y" alone is not a list (often a verb phrase).
  assert.deepStrictEqual(factsOf('Sign up and start today.').filter((f) => f.kind === 'subject'), []);
});

test('Thai: banned buzzwords in Thai, Thai pronouns, Thai sentences', () => {
  assert.deepStrictEqual(translatedBans(['unlock', 'just']), ['ปลดล็อก', 'ปลดล็อค']);
  const rules = { perspective: 'you', sentenceStyle: 'short', avoidWords: ['unlock'], useWords: [] };
  const text = 'เราช่วยให้คุณสร้างแบบทดสอบได้เร็ว พวกเราเชื่อว่าคุณภาพสำคัญ ปลดล็อกศักยภาพของคุณ';
  const out = checkVoiceOutput(text, rules);
  assert.deepStrictEqual(out.bannedFound.map((b) => b.word), ['ปลดล็อก']);
  // เรา + พวกเรา = 2 "we"; คุณ twice, คุณภาพ ("quality") is not "you".
  assert.deepStrictEqual(personCounts(text), { you: 2, we: 2, they: 0 });
  assert.strictEqual(out.perspective.ok, false);
  const st = sentenceStats(text);
  assert.strictEqual(st.sentences, 3);
  assert.ok(st.avgWords > 0, 'Thai sentences have words');
});

test('the guide and the test prompt: optional plain always-use words, Never use in every language, subjects kept', () => {
  const guide = generateBrandVoiceMarkdown({ perspective: 'you', useWords: ['practice', 'exam-ready'], avoidWords: ['unlock'] });
  assert.match(guide, /^- practice$/m);
  assert.doesNotMatch(guide, /^- "practice"$/m);
  assert.match(guide, /These are optional\./);
  assert.match(guide, /at most once per section/);
  assert.match(guide, /never in quotation marks/);
  assert.match(guide, /in every language/);
  const p = buildTestSystemPrompt(guide, 'rewrite', { perspective: 'you', useWords: ['practice'], avoidWords: ['unlock'] });
  assert.match(p, /Keep every concrete subject, name, example and number/);
  assert.match(p, /Mention no feature, method, product or subject the user's text does not mention/);
  assert.match(p, /Always-use words are optional/);
  assert.doesNotMatch(p, /—/);
});

test('checkAndRepair: quoted brand words are tidied without a model call, and the page is told', async () => {
  const realFetch = global.fetch;
  let called = false;
  global.fetch = async () => { called = true; throw new Error('no model in this test'); };
  try {
    const out = await checkAndRepair({ text: 'Be "exam-ready" fast.', guide: '# G', rules: { useWords: ['exam-ready'], avoidWords: [] } });
    assert.strictEqual(called, false);
    assert.strictEqual(out.text, 'Be exam-ready fast.');
    assert.strictEqual(out.tidied, true);
    assert.strictEqual(out.repaired, false);
  } finally {
    global.fetch = realFetch;
  }
});

test('Draft from URL: a casual, direct page is never "leaning formal" (Formality 70 capped by its casual signs)', () => {
  const { parseDraftSettings, casualSigns, formalityCap } = require('../src/services/voiceDraftSource');
  const casual = "Turn any PDF into a quiz in seconds. Upload your notes. Pick your questions. Study smarter, not harder! You'll know exactly what you're missing before the exam. It's free to start. Why spend hours writing flashcards? Let AI do it.";
  assert.ok(casualSigns(casual).length >= 3);
  const out = parseDraftSettings(JSON.stringify({ formality: 70, warmth: 50, humor: 40, technicality: 30, summary: 'Direct.' }), casual, { perspective: 'you', avoidWords: [] });
  assert.strictEqual(out.settings.formality, 40);
  assert.strictEqual(out.detected.formalityCapped, true);
  // A formal page keeps the model's number.
  const formal = 'The organization provides comprehensive assessment solutions for educational institutions. The platform enables administrators to evaluate learner performance across multiple disciplines, pursuant to established accreditation standards and institutional policies governing academic integrity.';
  assert.strictEqual(formalityCap(formal), null);
  const kept = parseDraftSettings(JSON.stringify({ formality: 80, warmth: 30, humor: 10, technicality: 60 }), formal, { perspective: 'they', avoidWords: [] });
  assert.strictEqual(kept.settings.formality, 80);
  // A low number is never raised.
  const low = parseDraftSettings(JSON.stringify({ formality: 20 }), casual, { perspective: 'you', avoidWords: [] });
  assert.strictEqual(low.settings.formality, 20);
});
