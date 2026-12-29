// The analysis stores subtopic coverage as a 0-1 fraction (analysisController
// curateBenchmark: docFrequency / competitors). seo-targets.md printed the raw
// fraction with a percent sign, so the writer model read a subtopic half the
// competitors cover as "0.5%" (live test 22 Nov 2026). Every other reader
// (contextFs router and generators, frontend scoring, engine outline) already
// treats it as a fraction.
const test = require('node:test');
const assert = require('node:assert');
const { buildSeoTargetsMd, buildResearchOutlineMd } = require('../src/services/contextFileGenerators');

test('subtopic coverage prints as a percentage of competitors', () => {
  const md = buildSeoTargetsMd({
    subtopics: [
      { label: 'gmail, yahoo and microsoft sender requirements', docPercent: 0.5 },
      { label: 'what is email deliverability', docPercent: 1 },
      { label: 'bimi', docPercent: 0 },
      { label: 'dmarc', docPercent: 0.333 },
    ],
  });
  assert.match(md, /\| gmail, yahoo and microsoft sender requirements \| 50% \|/);
  assert.match(md, /\| what is email deliverability \| 100% \|/);
  assert.match(md, /\| bimi \| 0% \|/);
  assert.match(md, /\| dmarc \| 33% \|/);
  assert.doesNotMatch(md, /\| 0\.5% \|/);
});

test('a value already given as a percentage is not multiplied again', () => {
  const md = buildSeoTargetsMd({ subtopics: [{ label: 'legacy', docPercent: 45 }] });
  assert.match(md, /\| legacy \| 45% \|/);
});

// research-outline.md: conversations are stored with `prompt`, and the file
// read `query`, so the writer saw answers without their questions.
const row = (engine, prompt, answer) => ({ engine, prompt, answer });

test('AI Search insights name the question of every answer', () => {
  const md = buildResearchOutlineMd({ aiConversations: [row('chatgpt', 'How much does a roof replacement cost?', 'About $9,000.')] });
  assert.match(md, /\*\*Query:\*\* How much does a roof replacement cost\?\nAbout \$9,000\./);
});

test('AI Search insights show different questions before the same one again', () => {
  const md = buildResearchOutlineMd({ aiConversations: [
    row('chatgpt', 'roof replacement', 'A1'), row('gemini', 'Roof replacement ', 'A2'), row('perplexity', 'roof replacement', 'A3'),
    row('chatgpt', 'How long does a roof last?', 'B1'), row('gemini', 'How long does a roof last?', 'B2'),
  ] });
  assert.deepStrictEqual(md.match(/^[AB]\d$/gm), ['A1', 'B1', 'A2']);
});

test('older rows with query, and rows without a question, still print', () => {
  const md = buildResearchOutlineMd({ aiConversations: [{ answer: 'no question' }, { query: 'old shape', summary: 'S' }] });
  assert.match(md, /\*\*Query:\*\* old shape\nS/);
  assert.match(md, /no question/);
  assert.doesNotMatch(md, /undefined/);
});
