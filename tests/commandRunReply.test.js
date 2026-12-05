/**
 * The assistant row stored for a command run that wrote nothing.
 *
 * Replay, Nov 2026: a headings command (since removed) had its one edit refused by the command's
 * rules and the model then said "Edited one phrase.". The live chat replaced
 * that sentence; the thread stored it, so a reload showed the false claim and
 * later runs replayed it as memory. storedCommandReply is the backend twin of
 * the frontend's commandNoWriteReply (EditorChatBar.tsx): the cases below are
 * the same ones as completionChip.editsRefused.test.ts on that side.
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-key';
const {
  storedCommandReply, claimsEdits, RULES_REFUSED_LINE, NO_CHANGES_LINE,
} = require('../src/services/commandRunReply');
const { makeUsageTap } = require('../src/controllers/aiController');

const cmd = (over = {}) => ({ commandRun: true, docWrites: 0, documentChanged: false, stopReason: 'done', refusedEdits: 0, ...over });

test('the two sentences are the ones the live chat shows', () => {
  // QA B125: the refusal is free, and the line says so.
  assert.strictEqual(RULES_REFUSED_LINE, "The AI could not make this change within the command's rules. Nothing was changed and you were not charged.");
  assert.strictEqual(NO_CHANGES_LINE, 'No changes were made.');
  // Copy rule: no em dash in writer-facing text.
  assert.ok(!/—/.test(RULES_REFUSED_LINE + NO_CHANGES_LINE));
});

test('refused edits: the rules line replaces the model text', () => {
  assert.strictEqual(storedCommandReply(cmd({ refusedEdits: 1 }), 'Edited one phrase.'), RULES_REFUSED_LINE);
  assert.strictEqual(storedCommandReply(cmd({ stopReason: 'edits_refused' }), 'Edited one phrase.'), RULES_REFUSED_LINE);
});

test('a refusal wins over text that claims nothing, and over no text', () => {
  assert.strictEqual(storedCommandReply(cmd({ refusedEdits: 2 }), 'Which heading did you mean?'), RULES_REFUSED_LINE);
  assert.strictEqual(storedCommandReply(cmd({ stopReason: 'edits_refused' }), ''), RULES_REFUSED_LINE);
});

test('no refusal: a claimed edit becomes the neutral line', () => {
  for (const text of ['Edited one phrase.', "I've updated the headings.", 'Changes have been applied.', 'Done.']) {
    assert.strictEqual(storedCommandReply(cmd(), text), NO_CHANGES_LINE, text);
  }
});

test('no refusal: text that claims nothing is kept as written', () => {
  for (const text of [
    'Which section should I shorten?',
    'The headings already follow the rules, so nothing was changed.',
    'I could not find a table in this article.',
  ]) {
    assert.strictEqual(storedCommandReply(cmd(), text), text, text);
  }
});

test('no text and no refusal: the neutral line the live chat shows (B108: a command row is never empty)', () => {
  assert.strictEqual(storedCommandReply(cmd(), ''), NO_CHANGES_LINE);
  assert.strictEqual(storedCommandReply(cmd(), '   '), NO_CHANGES_LINE);
  assert.strictEqual(storedCommandReply(cmd(), undefined), NO_CHANGES_LINE);
});

test('B108: a command run that wrote stores the factual line, never the model text', () => {
  assert.strictEqual(storedCommandReply(cmd({ docWrites: 2, documentChanged: true }), 'Edited one phrase.'), 'Command complete. The AI made 2 edits.');
  assert.strictEqual(storedCommandReply(cmd({ docWrites: 1, documentChanged: true, stopReason: 'nudges_exhausted' }),
    'I was unable to add the last question because old_string and new_string were too similar.'), 'Command complete. The AI made 1 edit.');
  // Some edits landed, then the rules refused the rest: the unfinished line.
  assert.strictEqual(storedCommandReply(cmd({ docWrites: 1, documentChanged: true, refusedEdits: 3, stopReason: 'edits_refused' }), 'Edited one phrase.'),
    "The AI could not finish this change within the command's rules. The edits it did make are kept.");
});

test('a typed request (not a command) with no refused edit is never re-worded', () => {
  assert.strictEqual(storedCommandReply(cmd({ commandRun: false }), 'Edited one phrase.'), 'Edited one phrase.');
  // With refused edits it now gets the freeform line (see the tests below),
  // never the command wording.
  assert.notStrictEqual(storedCommandReply(cmd({ commandRun: false, stopReason: 'edits_refused', refusedEdits: 1 }), 'Edited one phrase.'), RULES_REFUSED_LINE);
});

test('the engine saying the document changed blocks the rules line', () => {
  // Mirrors the frontend guard (documentChanged !== true).
  assert.strictEqual(storedCommandReply(cmd({ documentChanged: true, refusedEdits: 1 }), 'A question?'), 'A question?');
});

test('claimsEdits matches the frontend rule', () => {
  assert.strictEqual(claimsEdits('Edited one phrase.'), true);
  assert.strictEqual(claimsEdits('I have just rewritten the intro.'), true);
  assert.strictEqual(claimsEdits('The intro has been shortened.'), true);
  assert.strictEqual(claimsEdits('Nothing was changed.'), false);
  assert.strictEqual(claimsEdits("I couldn't edit the heading."), false);
  assert.strictEqual(claimsEdits('Which heading?'), false);
  assert.strictEqual(claimsEdits(''), false);
  assert.strictEqual(claimsEdits(null), false);
});

test('the stream tap reports refusedEdits from the completion event', () => {
  const tap = makeUsageTap();
  const ev = { type: 'complete', completion: { stopReason: 'done', documentChanged: false, refusedEdits: 1, finalText: 'Edited one phrase.' } };
  tap.addChunk(Buffer.from(`data: ${JSON.stringify(ev)}\n\n`));
  const snap = tap.snapshot();
  assert.strictEqual(snap.refusedEdits, 1);
  assert.strictEqual(snap.docWrites, 0);
  // What the agent handler stores for this run.
  assert.strictEqual(
    storedCommandReply({ commandRun: true, docWrites: snap.docWrites, documentChanged: snap.documentChanged, stopReason: snap.stopReason, refusedEdits: snap.refusedEdits }, tap.finalAssistantText()),
    RULES_REFUSED_LINE,
  );
});

test('a completion without refusedEdits leaves the count at 0', () => {
  const tap = makeUsageTap();
  tap.addChunk(Buffer.from(`data: ${JSON.stringify({ type: 'complete', completion: { stopReason: 'done' } })}\n\n`));
  assert.strictEqual(tap.snapshot().refusedEdits, 0);
});

// ─── Chat (freeform) runs whose edits were all refused ──────────────────────
const { FREEFORM_REFUSED_LINE, FREEFORM_SIZE_REFUSED_LINE } = require('../src/services/commandRunReply');
const chat = (over = {}) => ({ commandRun: false, docWrites: 0, documentChanged: false, stopReason: 'done', refusedEdits: 1, ...over });

test('freeform: all edits refused and nothing written stores the neutral line, never the claim', () => {
  assert.strictEqual(FREEFORM_REFUSED_LINE, 'The AI did not make that change. Nothing was changed.');
  assert.strictEqual(storedCommandReply(chat(), 'Done. I condensed the article as requested.'), FREEFORM_REFUSED_LINE);
  assert.strictEqual(storedCommandReply(chat(), ''), FREEFORM_REFUSED_LINE);
  assert.strictEqual(storedCommandReply(chat({ refusedReason: 'size' }), 'Done.'), FREEFORM_SIZE_REFUSED_LINE);
  assert.ok(!/—/.test(FREEFORM_REFUSED_LINE + FREEFORM_SIZE_REFUSED_LINE));
});

test('freeform: no refusal, a write, or a changed document keeps the model text', () => {
  assert.strictEqual(storedCommandReply(chat({ refusedEdits: 0 }), 'Done. I condensed it.'), 'Done. I condensed it.');
  assert.strictEqual(storedCommandReply(chat({ docWrites: 1 }), 'Done.'), 'Done.');
  assert.strictEqual(storedCommandReply(chat({ documentChanged: true }), 'Done.'), 'Done.');
});

test('command runs keep the command wording', () => {
  assert.strictEqual(storedCommandReply(cmd({ refusedEdits: 1 }), 'Edited one phrase.'), RULES_REFUSED_LINE);
});

test('the stream tap reports refusedReason from the completion event', () => {
  const tap = makeUsageTap();
  tap.addChunk(Buffer.from(`data: ${JSON.stringify({ type: 'complete', completion: { stopReason: 'done', documentChanged: false, refusedEdits: 2, refusedReason: 'size' } })}\n`));
  assert.strictEqual(tap.snapshot().refusedEdits, 2);
  assert.strictEqual(tap.snapshot().refusedReason, 'size');
});

// QA R9 (item 1, G3): the stop after 3 failed edits in a row reads like a
// refusal stop, by the rule of the last failed edit, and each block-tool check
// has its own sentence. Twin of the frontend's refusalReason.test.ts R9 cases.
test('R9: edits_failed is worded like edits_refused, with the exact rule', () => {
  const { isRefusalStop, rulesUnfinishedLine, REFUSAL_REASONS } = require('../src/services/commandRunReply');
  assert.ok(isRefusalStop('edits_failed') && isRefusalStop('edits_refused') && !isRefusalStop('done'));
  const nothing = storedCommandReply(cmd({ stopReason: 'edits_failed', refusedEdits: 3, refusalRule: 'fact_figure_not_on_page' }), 'Added 2 stats.');
  assert.strictEqual(nothing, "The AI could not make this change. The figure wasn't on the page the AI read. Nothing was changed and you were not charged.");
  const some = storedCommandReply(cmd({ stopReason: 'edits_failed', docWrites: 1, documentChanged: true, refusalRule: 'anchor_in_link' }), '');
  assert.strictEqual(some, rulesUnfinishedLine('anchor_in_link'));
  for (const code of ['block_not_found', 'block_locked', 'fact_no_figure', 'fact_figure_not_in_sentence', 'fact_future_year',
    'fact_has_link', 'fact_not_one_sentence', 'anchor_not_in_block', 'not_full_url', 'link_limit', 'invalid_input', 'empty_document']) {
    assert.ok(REFUSAL_REASONS[code], code);
    assert.ok(!/—|;/.test(REFUSAL_REASONS[code]), `${code}: no em dash or semicolon`);
  }
});

test('R9: the new stops are clean endings, never an engine error', () => {
  const { isErrorStop } = require('../src/services/billing/computeSettlement');
  for (const stop of ['edits_failed', 'scope_not_found', 'scope_ambiguous']) assert.strictEqual(isErrorStop(stop), false, stop);
});

// ─── QA R10 M3: links the engine kept unlinked ───────────────────────────────
test('R10 M3: the unlinked line names up to three, then counts the rest', () => {
  const { unlinkedLine } = require('../src/services/commandRunReply');
  assert.strictEqual(unlinkedLine(['Nimbus CRM']), 'I left Nimbus CRM unlinked because I could not confirm its address.');
  assert.strictEqual(unlinkedLine(['Nimbus CRM', 'Orbit']), 'I left Nimbus CRM and Orbit unlinked because I could not confirm their addresses.');
  assert.strictEqual(unlinkedLine(['A', 'B', 'C']), 'I left A, B and C unlinked because I could not confirm their addresses.');
  assert.strictEqual(unlinkedLine(['A', 'B', 'C', 'D', 'E']), 'I left A, B, C and 2 more unlinked because I could not confirm their addresses.');
  assert.strictEqual(unlinkedLine([]), '');
  assert.strictEqual(unlinkedLine(undefined), '');
  assert.strictEqual(unlinkedLine(['  ', 7, null]), '');
});

test('R10 M3: a typed run that wrote stores its text with the unlinked line, once', () => {
  const run = { commandRun: false, docWrites: 2, documentChanged: true, stopReason: 'done', unlinked: ['Nimbus CRM'] };
  assert.strictEqual(storedCommandReply(run, 'Added the tools list.'), 'Added the tools list. I left Nimbus CRM unlinked because I could not confirm its address.');
  assert.strictEqual(storedCommandReply(run, ''), 'I left Nimbus CRM unlinked because I could not confirm its address.');
  // The model already said so: not repeated.
  assert.strictEqual(storedCommandReply(run, 'Added the list. Nimbus CRM is unlinked for now.'), 'Added the list. Nimbus CRM is unlinked for now.');
  // No names: the text is stored exactly as before.
  assert.strictEqual(storedCommandReply({ ...run, unlinked: undefined }, ' Added the list. '), ' Added the list. ');
});

test('R10 M3: the stream tap reports unlinked names from the completion event', () => {
  const tap = makeUsageTap();
  const ev = { type: 'complete', completion: { stopReason: 'done', documentChanged: true, unlinked: ['Nimbus CRM', 42, ' Orbit ', 'x'.repeat(200)] } };
  tap.addChunk(Buffer.from(`data: ${JSON.stringify(ev)}\n\n`));
  assert.deepStrictEqual(tap.snapshot().unlinked, ['Nimbus CRM', 'Orbit']);
  const empty = makeUsageTap();
  empty.addChunk(Buffer.from(`data: ${JSON.stringify({ type: 'complete', completion: { stopReason: 'done' } })}\n\n`));
  assert.deepStrictEqual(empty.snapshot().unlinked, []);
});

// QA R11 C2: the row stored for a run that said nothing. A run cut off by a
// ceiling says it stopped before it finished, so the next run (Continue)
// does not read it as complete; any other run keeps the old wording.
test('QA R11 C2: runSummaryLine says a cut-off run stopped before it finished', () => {
  const { runSummaryLine, TRUNCATED_STOPS } = require('../src/services/commandRunReply');
  assert.strictEqual(runSummaryLine(2), '(run summary: 2 document edits were applied)');
  assert.strictEqual(runSummaryLine(1, 'done'), '(run summary: 1 document edit was applied)');
  assert.strictEqual(runSummaryLine(0, 'done'), '(run summary: the run completed with no document changes)');
  for (const stop of TRUNCATED_STOPS) {
    assert.strictEqual(runSummaryLine(9, stop), '(run summary: 9 document edits were applied; the run stopped at a limit before it finished)');
    assert.strictEqual(runSummaryLine(0, stop), '(run summary: the run stopped at a limit before it finished, with no document changes)');
    assert.doesNotMatch(runSummaryLine(9, stop), /completed|Done/);
  }
  // Not ceilings: a model that stopped calling tools ended normally.
  assert.strictEqual(runSummaryLine(3, 'nudges_exhausted'), '(run summary: 3 document edits were applied)');
});

// QA R11 C2 (review): a stored agent row with no text of its own is shown and
// replayed (presentThreadRows) with the same summary the run would store
// today, so a cut-off run is never remembered as complete.
test('QA R11 C2: presentThreadRows words an empty cut-off row by its stop reason', () => {
  const { presentThreadRows } = require('../src/services/threadService');
  const row = (stopReason) => ({ seq: 2, kind: 'assistant', text: '', meta: { runId: 'r1', channel: 'agent', docWrites: 4, stopReason } });
  assert.strictEqual(presentThreadRows([row('max_turns')])[0].text, '(run summary: 4 document edits were applied; the run stopped at a limit before it finished)');
  assert.strictEqual(presentThreadRows([row('done')])[0].text, '(run summary: 4 document edits were applied)');
});
