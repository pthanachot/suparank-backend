'use strict';
/**
 * Brand Voice & Writer Avatars QA round 3 (Brand Voice page track):
 *  - M8: previews are checked against the voice's never-use list in any form
 *    (pronoun families too) and repaired once, never charged for the repair.
 *  - Test box: the checklist (perspective, banned words, always-use words,
 *    sentence length) and the tighter test prompt.
 *  - M5: the guide says who "we" is and keeps the reader the reader.
 *  - M7 / two tabs: revision check, copy names.
 */
const test = require('node:test');
const assert = require('node:assert');

const {
  formsOf, findWords, checkVoiceOutput, buildRepairPrompt, personCounts, sentenceStats,
} = require('../src/services/voiceOutputCheck');
const { generateBrandVoiceMarkdown } = require('../src/services/brandVoiceMarkdown');
const { genericTextFor, sampleRequestFor } = require('../src/services/workspaceTopic');
const controller = require('../src/controllers/brandVoiceController');

const { revisionConflict, revisionFilter, copyName, buildTestSystemPrompt, buildPreviewSystemPrompt, humorRule, rulesFromSettings, checkAndRepair } = controller._test;

/* ── M8: never-use words in any form ─────────────────────────────────── */

test('a banned pronoun bans its whole family, as written in the QA sample', () => {
  const dana = 'Running a team without data is like playing with your eyes closed. You miss opportunities.';
  const hits = findWords(dana, ['you', 'your']);
  const words = hits.map((h) => h.word);
  assert.deepStrictEqual(words, ['you', 'your']);
  // "you" covers "your" too: the family is one ban.
  assert.ok(hits[0].matches.map((m) => m.toLowerCase()).includes('your'));
  assert.ok(hits[0].matches.includes('You'));
});

test('the sample comparison from the QA report is caught ("your players")', () => {
  const hits = findWords('It is a way to get your players organised.', ['you']);
  assert.strictEqual(hits.length, 1);
  assert.deepStrictEqual(hits[0].matches, ['your']);
});

test('word boundaries: "our" does not match "your", "us" does not match "use"', () => {
  assert.deepStrictEqual(findWords('Use your tools.', ['our', 'us']), []);
  assert.strictEqual(findWords("We're here. Let us help.", ['we']).length, 1);
});

test('plain words match plurals and verb forms, case-insensitively, curly apostrophes too', () => {
  assert.ok(formsOf('leverage').includes('leveraging'));
  assert.ok(formsOf('company').includes('companies'));
  assert.strictEqual(findWords('Teams LEVERAGED it.', ['leverage']).length, 1);
  assert.strictEqual(findWords('You’re right.', ['you']).length, 1);
  assert.strictEqual(findWords('A quick circle   back on this.', ['circle back']).length, 1);
});

test('checkVoiceOutput reports banned words, always-use words, perspective and length', () => {
  const rules = { perspective: 'we', sentenceStyle: 'detailed', useWords: ['folks', 'heads-up'], avoidWords: ['you'] };
  const out = checkVoiceOutput('Here is a heads-up for you. We built it for folks like you.', rules, { inputWords: 75 });
  assert.deepStrictEqual(out.bannedFound.map((b) => b.word), ['you']);
  assert.deepStrictEqual(out.useWordsUsed, ['folks', 'heads-up']);
  assert.deepStrictEqual(out.useWordsMissing, []);
  assert.strictEqual(out.perspective.ok, false);
  assert.deepStrictEqual(out.perspective.offPerspective, ['you']);
  // 75 words in, 13 out: "Long & detailed" must be at least as long.
  assert.strictEqual(out.sentences.ok, false);
});

test('checkVoiceOutput passes clean text', () => {
  const rules = { perspective: 'they', sentenceStyle: 'short', useWords: [], avoidWords: ['you'] };
  const out = checkVoiceOutput('Teams track deals. Their managers see every stage.', rules);
  assert.deepStrictEqual(out.bannedFound, []);
  assert.strictEqual(out.perspective.ok, true);
  assert.strictEqual(out.sentences.ok, true);
  assert.deepStrictEqual(personCounts('They and their team.'), { you: 0, we: 0, they: 2 });
  assert.strictEqual(sentenceStats('One two three. Four five.').sentences, 2);
});

test('the repair prompt lists every form and asks for the third person for a banned "you"', () => {
  const banned = findWords('Your team will love you.', ['you']);
  const prompt = buildRepairPrompt('# Brand Voice Guide', banned);
  assert.match(prompt, /yourself/);
  assert.match(prompt, /third person/);
  assert.match(prompt, /Add no new fact/);
  assert.doesNotMatch(prompt, /—/);
});

test('checkAndRepair keeps a better repair and reports what is left (no engine: repair fails safely)', async () => {
  const rules = { perspective: 'we', sentenceStyle: 'mixed', useWords: [], avoidWords: ['you'] };
  const clean = await checkAndRepair({ text: 'We help teams plan.', guide: 'g', rules });
  assert.strictEqual(clean.repaired, false);
  assert.strictEqual(clean.repairFailed, false);

  // The engine is unreachable here: the first text is kept and the result
  // says a banned word is still in it (the page tells the user).
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('engine down'); };
  try {
    let started = null;
    const out = await checkAndRepair({
      text: 'You will love it.', guide: 'g', rules, onRepairStart: (b) => { started = b.map((x) => x.word); },
    });
    assert.deepStrictEqual(started, ['you']);
    assert.strictEqual(out.text, 'You will love it.');
    assert.strictEqual(out.repaired, false);
    assert.strictEqual(out.repairFailed, true);
  } finally {
    global.fetch = realFetch;
  }
});

/* ── Test box: the tighter prompt ─────────────────────────────────────── */

test('the test prompt keeps facts, works in always-use words, and makes humor and length concrete', () => {
  const rules = rulesFromSettings({
    perspective: 'you', sentenceStyle: 'detailed', humor: 75, useWords: ['folks', 'heads-up'], avoidWords: ['synergy'],
  });
  const p = buildTestSystemPrompt('# Brand Voice Guide', 'rewrite', rules);
  assert.match(p, /Keep every fact/);
  assert.match(p, /costs less than most competitors/);
  // ce10: always-use words are listed plain (a quoted list was copied with its quotes).
  assert.match(p, /folks, heads-up/);
  assert.match(p, /at least as long as the user's text/);
  assert.match(p, /witty line/);
  assert.match(p, /"synergy"/);
  assert.strictEqual(humorRule(10), 'Humor: none. No jokes or playful asides.');
  // Without rules (older callers) the prompt still builds.
  assert.match(buildTestSystemPrompt('# G', 'write'), /RULES:/);
});

test('the sample prompt repeats the never-use list and the perspective', () => {
  const p = buildPreviewSystemPrompt('# G', { perspective: 'we', avoidWords: ['you', 'your'], useWords: ['folks'] });
  assert.match(p, /"you", "your"/);
  assert.match(p, /mean the brand only/);
  // Samples keep D3: always-use words only where they fit (no "work each in").
  assert.doesNotMatch(p, /Work each of these in/);
});

test('samples are about the workspace topic, with no invented facts', () => {
  assert.match(genericTextFor('crm for small teams'), /crm for small teams/);
  assert.doesNotMatch(genericTextFor('crm'), /project management/i);
  assert.match(sampleRequestFor('crm'), /article about crm/);
});

/* ── M5: who "we" is ──────────────────────────────────────────────────── */

test('the "we" guide says we means the brand and never the reader', () => {
  const md = generateBrandVoiceMarkdown({ perspective: 'we', avoidWords: [] });
  assert.match(md, /"We", "our" and "us" always mean the brand \(the company this content is published for\)\. They never mean the reader\./);
  assert.match(md, /never "our team"/);
  assert.match(md, /Never write "for us", "helps us"/);
  assert.match(md, /Never add a claim about what the brand offers/);
  assert.doesNotMatch(md, /—/);
});

test('a "we" voice that bans "you" writes the reader in the third person, and a brand name is used', () => {
  const md = generateBrandVoiceMarkdown({ perspective: 'we', avoidWords: ['you', 'your'] }, { brandName: 'Acme CRM' });
  assert.match(md, /always mean Acme CRM, the brand\./);
  assert.match(md, /This voice never uses "you" or "your"\. Name the reader in the third person/);
  // Lead (round 3 review): the examples are topic-free (the guide shapes every article).
  assert.doesNotMatch(md, /small business|sales manager|CRM for/);
});

test('"you" and "they" voices get their own clear lines', () => {
  assert.match(generateBrandVoiceMarkdown({ perspective: 'you' }), /"You" and "your" always mean the reader\./);
  assert.match(generateBrandVoiceMarkdown({ perspective: 'they' }), /The reader is never "you"\. The brand is never "we"\./);
});

/* ── Two tabs and duplicates ──────────────────────────────────────────── */

test('revisionConflict: absent is unchecked, a mismatch is a conflict, old records read as 0', () => {
  assert.strictEqual(revisionConflict(undefined, 3), 'none');
  assert.strictEqual(revisionConflict(3, 3), 'same');
  assert.strictEqual(revisionConflict(2, 3), 'changed');
  assert.strictEqual(revisionConflict(0, undefined), 'same');
  assert.strictEqual(revisionConflict('2', 2), 'invalid');
  assert.deepStrictEqual(revisionFilter(0), { revision: { $in: [null, 0] } });
  assert.deepStrictEqual(revisionFilter(4), { revision: 4 });
});

test('copyName adds (copy), then (copy 2), within 60 characters', () => {
  assert.strictEqual(copyName('Sales', ['Sales']), 'Sales (copy)');
  assert.strictEqual(copyName('Sales', ['Sales', 'Sales (copy)']), 'Sales (copy 2)');
  const long = 'x'.repeat(60);
  assert.ok([...copyName(long, [long])].length <= 60);
});
