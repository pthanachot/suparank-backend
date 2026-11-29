'use strict';
/**
 * QA R5 B108 / B09 / B125: what the thread stores for a run, and how stored
 * rows are shown (history, export) and replayed (engine seed).
 *
 * Converted from the R5 validation repro (evidence/E-work/b108-thread.test.js),
 * which drove the real tap, store rule and DTO with scripted engine events and
 * asserted the bug: a /faq run that added questions was stored and restored as
 * "I was unable to add the last question because old_string and new_string
 * were too similar.", narration with tool names was stored for every non-done
 * ending, and that row was replayed to the next run as memory. Review round 1
 * (p9-review.md): /humanize keeps the engine's own closing line (M3), tool
 * names become plain words instead of sentences being dropped (S1), a reverted
 * row is never a free refusal (S3), the legacy-prompt filter is anchored and
 * the export keeps every row (S4), a stop that resolved as a clean end is an
 * interrupted run (N2). No DB, no network: models are stubbed.
 */
const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-key';
const aiController = require('../src/controllers/aiController');
const {
  storedCommandReply, withoutEngineVocabulary, namesEngineInternals, rulesRefusedLine, rulesUnfinishedLine,
  REFUSAL_REASONS, RULES_REFUSED_LINE, STOPPED_LINE,
  QUESTION_TIMEOUT_STOP, QUESTION_TIMEOUT_KEPT_LINE, QUESTION_TIMEOUT_NOTHING_LINE,
  PLAN_TIMEOUT_STOP, PLAN_TIMEOUT_KEPT_LINE, PLAN_TIMEOUT_NOTHING_LINE,
} = require('../src/services/commandRunReply');
const threadService = require('../src/services/threadService');
const flagService = require('../src/services/flagService');
const FeatureFlag = require('../src/models/FeatureFlag');
const AiThread = require('../src/models/AiThread');
const AiThreadMessage = require('../src/models/AiThreadMessage');

const sse = (ev) => Buffer.from(`data: ${JSON.stringify(ev)}\n\n`);
const usage = () => sse({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, model: 'm' });
const INTERNALS = /old_string|new_string|EditTool|ExitPlanMode|UpdatePlan/;
const OLD = new Date('2026-11-20T10:00:00Z'); // a row written before the R4 release

/**
 * What the agent handler stores for a run (aiController.js, the assistant-turn
 * convergence block), minus the DB write: the same calls in the same order.
 * `aborted` is abortCtrl.signal.aborted (runAborted = !streamCompleted || aborted).
 */
function storedRow(tap, { commandRun, commandName = 'faq', streamCompleted = true, revertFinal = false, aborted = false }) {
  const t = tap.snapshot();
  let finalText = tap.finalAssistantText();
  if (streamCompleted || commandRun) {
    finalText = storedCommandReply({
      commandRun, docWrites: t.docWrites, documentChanged: t.documentChanged, stopReason: t.stopReason,
      refusedEdits: t.refusedEdits, refusedReason: t.refusedReason, refusalRule: t.refusalRule,
      interrupted: !streamCompleted || aborted, reverted: revertFinal, closingSummary: tap.closingSummary(),
    }, finalText);
  }
  const meta = { channel: 'agent', docWrites: revertFinal ? 0 : t.docWrites, stopReason: t.stopReason, turns: tap.turnCount(), runId: 'r1',
    ...(revertFinal ? { reverted: true } : {}),
    ...(commandRun ? { commandName, ...(t.refusalRule ? { refusalRule: t.refusalRule } : {}) } : {}) };
  return { seq: 2, kind: 'assistant', text: finalText, meta };
}

test('B108 /faq: edits applied, the model closes with a stale failure sentence -> the row is the factual line', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'I will add the FAQ section now.' })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'tool_start', toolName: 'EditTool' }));
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'The first edit failed because the old_string was not found. I will retry with the exact text.' })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\n## FAQ\n\n### Q\n\nA' }));
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'I was unable to add the last question because old_string and new_string were too similar.' })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'complete', fullText: 'x', completion: { stopReason: 'done', documentChanged: true, finalText: 'I was unable to add the last question because old_string and new_string were too similar.' } }));
  const row = storedRow(tap, { commandRun: true });
  assert.strictEqual(row.text, 'Command complete. The AI made 1 edit.');
  const dto = threadService.toClientThreadMessage(row);
  assert.strictEqual(dto.text, 'Command complete. The AI made 1 edit.');
  assert.strictEqual(dto.meta.commandName, 'faq', 'the reply row names its command (B58 history)');
  assert.doesNotMatch(dto.text, INTERNALS);
});

test('B108: nudges_exhausted / stale / edits_refused with edits store facts, never the joined narration', () => {
  const want = {
    nudges_exhausted: 'Command complete. The AI made 1 edit.',
    stale: 'Command complete. The AI made 1 edit.',
    edits_refused: "The AI could not finish this change within the command's rules. The edits it did make are kept.",
  };
  for (const stopReason of Object.keys(want)) {
    const tap = aiController.makeUsageTap();
    tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'Let me look at the Conclusion.' })); tap.addChunk(usage());
    tap.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\nfixed' }));
    tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'The new_string parameter for the EditTool must differ from old_string, so I will widen the old_string.' })); tap.addChunk(usage());
    tap.addChunk(sse({ type: 'complete', fullText: 'x', completion: { stopReason, documentChanged: true } }));
    const row = storedRow(tap, { commandRun: true });
    assert.strictEqual(row.text, want[stopReason], stopReason);
    assert.doesNotMatch(row.text, INTERNALS, stopReason);
  }
});

test('B108: a cut-short, a stopped-and-reverted and an interrupted command say how they ended (N2: an aborted read that resolved cleanly is interrupted)', () => {
  const run = (complete) => {
    const tap = aiController.makeUsageTap();
    tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'Calling EditTool on the intro.' })); tap.addChunk(usage());
    tap.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\nfixed' }));
    tap.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\nfixed twice' }));
    if (complete) tap.addChunk(sse({ type: 'complete', completion: complete }));
    return tap;
  };
  assert.strictEqual(storedRow(run({ stopReason: 'max_iterations', documentChanged: true }), { commandRun: true }).text,
    'The command stopped before it finished. The AI made 2 edits.');
  const reverted = storedRow(run(null), { commandRun: true, streamCompleted: false, revertFinal: true });
  assert.strictEqual(reverted.text, STOPPED_LINE);
  assert.strictEqual(reverted.meta.docWrites, 0);
  assert.strictEqual(reverted.meta.reverted, true);
  assert.strictEqual(storedRow(run(null), { commandRun: true, streamCompleted: false }).text,
    'The run ended before it finished. The AI made 2 edits.');
  // B74: a stop whose cancelled read resolved as a clean end of stream.
  assert.strictEqual(storedRow(run({ stopReason: 'done', documentChanged: true }), { commandRun: true, aborted: true }).text,
    'The run ended before it finished. The AI made 2 edits.');
});

test('an unanswered question (phase p4 clarify_timeout) is a cut-short ending, live and stored', () => {
  const run = (documentChanged, refusedEdits = 0) => {
    const tap = aiController.makeUsageTap();
    tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'Should the FAQ cover pricing?' })); tap.addChunk(usage());
    if (documentChanged) tap.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\nfixed' }));
    tap.addChunk(sse({ type: 'complete', completion: { stopReason: QUESTION_TIMEOUT_STOP, documentChanged, refusedEdits } }));
    return tap;
  };
  assert.strictEqual(QUESTION_TIMEOUT_STOP, 'clarify_timeout');
  const wrote = storedRow(run(true), { commandRun: true });
  assert.strictEqual(wrote.text, QUESTION_TIMEOUT_KEPT_LINE);
  assert.doesNotMatch(wrote.text, /Command complete|not charged/, 'it wrote, so it is charged as usual');
  // Nothing written: a refund, even when edits were refused before the question.
  assert.strictEqual(storedRow(run(false, 2), { commandRun: true }).text, QUESTION_TIMEOUT_NOTHING_LINE);
  // A stop and revert still wins.
  assert.strictEqual(storedRow(run(true), { commandRun: true, streamCompleted: false, revertFinal: true }).text, STOPPED_LINE);
  for (const line of [QUESTION_TIMEOUT_KEPT_LINE, QUESTION_TIMEOUT_NOTHING_LINE]) assert.doesNotMatch(line, /—/);
});

test('M3: block-lock /humanize stores the engine closing line, "run again" hint included, never "1 edit"', () => {
  const SUMMARY = 'Rewrote 12 of 15 passages. 3 were left unchanged, 3 of them because the rewriter did not answer in time. '
    + 'Headings, tables, code, links and images were not touched, and every list kept its items and numbering. '
    + 'The run reached its time limit before every passage was rewritten. Run the command again to continue with the rest.';
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'tool_start', toolName: 'HumanizerTool' }));
  tap.addChunk(sse({ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 }, model: 'm' }));
  tap.addChunk(sse({ type: 'tool_result', toolName: 'HumanizerTool', toolResult: 'Rewrote 12 of 15 passages.' }));
  tap.addChunk(sse({ type: 'document_diff', toolName: 'EditTool', documentContent: '# T\n\nrewritten' }));
  tap.addChunk(sse({ type: 'complete', fullText: SUMMARY, completion: { stopReason: 'done', documentChanged: true, finalText: SUMMARY, closingSummary: SUMMARY } }));
  assert.strictEqual(tap.closingSummary(), SUMMARY);
  assert.strictEqual(storedRow(tap, { commandRun: true, commandName: 'humanize' }).text, SUMMARY);
  // An older engine (no closingSummary) still gets the factual count.
  const old = aiController.makeUsageTap();
  old.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\nrewritten' }));
  old.addChunk(sse({ type: 'complete', completion: { stopReason: 'done', documentChanged: true, finalText: SUMMARY } }));
  assert.strictEqual(storedRow(old, { commandRun: true, commandName: 'humanize' }).text, 'Command complete. The AI made 1 edit.');
  // A no-write block-lock run keeps its reason.
  const none = aiController.makeUsageTap();
  none.addChunk(sse({ type: 'complete', completion: { stopReason: 'done', documentChanged: false, finalText: 'Nothing was changed. All 3 passages already read naturally.', closingSummary: 'Nothing was changed. All 3 passages already read naturally.' } }));
  assert.strictEqual(storedRow(none, { commandRun: true, commandName: 'humanize' }).text, 'Nothing was changed. All 3 passages already read naturally.');
});

test('B09: plan / freeform narration is stored with the engine tool names in plain words', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'I have updated the plan. I can now call ExitPlanMode.' })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'complete', fullText: 'x', completion: { stopReason: 'stale', documentChanged: false } }));
  assert.strictEqual(storedRow(tap, { commandRun: false }).text, 'I have updated the plan. I can now call the plan proposal.');
  // A question to the writer is never dropped (p9 review S1/M2).
  const q = aiController.makeUsageTap();
  q.addChunk(sse({ type: 'agent_commentary', textDelta: 'Should I call UpdatePlan to add a pricing section, or keep the outline as it is?' }));
  q.addChunk(sse({ type: 'complete', completion: { stopReason: 'nudges_exhausted', documentChanged: false } }));
  assert.strictEqual(q.finalAssistantText(), 'Should I call the plan update to add a pricing section, or keep the outline as it is?');
});

test('B09: a CHAT reply is kept exactly as it streamed, tool names and all', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'text_delta', textDelta: 'Use a WebFetchTool-style crawler. It reads each page.' }));
  tap.addChunk(sse({ type: 'complete', completion: { stopReason: 'done' } }));
  assert.strictEqual(tap.finalAssistantText(), 'Use a WebFetchTool-style crawler. It reads each page.');
});

test('withoutEngineVocabulary: names become plain words, nothing else changes (twin of the frontend)', () => {
  const cases = [
    ['Should I call UpdatePlan to add a pricing section, or keep the outline as it is?', 'Should I call the plan update to add a pricing section, or keep the outline as it is?'],
    ['I use WebSearchTool to find sources and EditTool to change your text.', 'I use web search to find sources and the editing tool to change your text.'],
    ['ฉันใช้ EditTool ปรับบทนำให้สั้นลงแล้ว ตอนนี้บทความพร้อมให้คุณตรวจ', 'ฉันใช้ editing tool ปรับบทนำให้สั้นลงแล้ว ตอนนี้บทความพร้อมให้คุณตรวจ'],
    ['価格のセクションを追加しました。EditToolで導入部を修正しました。', '価格のセクションを追加しました。editing toolで導入部を修正しました。'],
    ['The Leatherman MultiTool is the best gift for campers.', 'The Leatherman MultiTool is the best gift for campers.'],
    ['Use this:\n```python\nfield = CharField(max_length=160)\n```\nDone.', 'Use this:\n```python\nfield = CharField(max_length=160)\n```\nDone.'],
    ['1. Called EditTool on the intro.', '1. Called the editing tool on the intro.'],
    ['The new_string parameter for the EditTool must differ from old_string.', 'The new text parameter for the editing tool must differ from the text to replace.'],
    ['Line one.\r\nCalled `UpdatePlan` for the FAQ.\r\nLine three.', 'Line one.\r\nCalled the plan update for the FAQ.\r\nLine three.'],
    ['Set `max_length=160` in the form.', 'Set `max_length=160` in the form.'],
    ['EditTool failed twice.', 'The editing tool failed twice.'],
    ['Revenue grew 2.5% in 2024.', 'Revenue grew 2.5% in 2024.'],
  ];
  for (const [input, want] of cases) assert.strictEqual(withoutEngineVocabulary(input), want, input);
  assert.strictEqual(withoutEngineVocabulary(''), '');
  assert.strictEqual(namesEngineInternals('the SEOTool app'), false, 'only the engine\'s own names');
  assert.strictEqual(namesEngineInternals('utm_source tags'), false);
});

test('N1: a no-write explanation reads the same live and stored (names in plain words, then the claim rule)', () => {
  const run = { commandRun: true, docWrites: 0, documentChanged: false, stopReason: 'done', refusedEdits: 0 };
  assert.strictEqual(storedCommandReply(run, 'The headings already follow the rules. I did not call EditTool.'),
    'The headings already follow the rules. I did not call the editing tool.');
});

test('B125: the refusal line names the rule of the last refused edit, and stays free', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'complete', completion: { stopReason: 'edits_refused', documentChanged: false, refusedEdits: 4, refusalRule: 'not_cited' } }));
  assert.strictEqual(tap.snapshot().refusalRule, 'not_cited');
  const row = storedRow(tap, { commandRun: true, commandName: 'facts' });
  assert.strictEqual(row.text, `The AI could not make this change. ${REFUSAL_REASONS.not_cited} Nothing was changed and you were not charged.`);
  assert.strictEqual(row.meta.refusalRule, 'not_cited');
  assert.strictEqual(threadService.toClientThreadMessage(row).meta.refusalRule, 'not_cited', 'the history chip words the same rule');
  assert.strictEqual(rulesUnfinishedLine('outside_headings'), 'The AI could not finish this change. Only the wording or level of existing headings may change. The edits it did make are kept.');
  assert.strictEqual(storedCommandReply({ commandRun: true, docWrites: 0, documentChanged: false, stopReason: 'edits_refused', refusedEdits: 2, refusedReason: 'size' }, ''),
    rulesRefusedLine('size'));
  assert.strictEqual(rulesRefusedLine('some_new_rule'), RULES_REFUSED_LINE);
  const odd = aiController.makeUsageTap();
  odd.addChunk(sse({ type: 'complete', completion: { stopReason: 'edits_refused', refusalRule: 'Not applied: <b>x</b>' } }));
  assert.strictEqual(odd.snapshot().refusalRule, '');
  // Phase p5's codes (p5 review item 8) have their own sentence.
  for (const code of ['link_duplicate', 'fact_limit', 'heading_wording']) {
    assert.notStrictEqual(rulesRefusedLine(code), RULES_REFUSED_LINE, code);
  }
  for (const s of Object.values(REFUSAL_REASONS)) {
    assert.ok(!/—/.test(s) && !INTERNALS.test(s), s);
    assert.ok(s.length <= 140, `keep the reason short: ${s}`);
  }
});

test('the strict schema keeps refusalRule, reverted, documentChanged and origin (B43: origin was dropped before)', () => {
  const doc = new AiThreadMessage({ threadId: new mongoose.Types.ObjectId(), seq: 1, kind: 'assistant', text: 'x', meta: { commandName: 'facts', refusalRule: 'not_cited', reverted: true, documentChanged: false } });
  assert.strictEqual(doc.toObject().meta.refusalRule, 'not_cited');
  assert.strictEqual(doc.toObject().meta.reverted, true);
  assert.strictEqual(doc.toObject().meta.commandName, 'facts');
  // p9 verify V5: the net verdict reaches the history, so "edits applied" is
  // never shown under "Nothing was changed".
  assert.strictEqual(doc.toObject().meta.documentChanged, false);
  assert.strictEqual(threadService.toClientThreadMessage(doc.toObject()).meta.documentChanged, false);
  const user = new AiThreadMessage({ threadId: new mongoose.Types.ObjectId(), seq: 0, kind: 'user', text: 'goal', displayText: '', meta: { origin: 'button' } });
  assert.strictEqual(user.toObject().meta.origin, 'button');
  assert.strictEqual(threadService.toClientThreadMessage(user.toObject()).text, 'Continue', 'a button row shows its label, never the goal');
});

// ─── Stored rows from older code, as history and replay read them ─────────

const LEGACY_PROMPT = 'Expand the following text with more detail and depth. Return ONLY the expanded text, no explanation:\n\nShort text.';
const ROWS = [
  { seq: 0, kind: 'user', text: 'You are running /faq. STEP 0 ...', displayText: '/faq', meta: { runId: 'r-faq', channel: 'agent', commandName: 'faq' }, createdAt: OLD },
  { seq: 1, kind: 'assistant', text: 'I was unable to add the last question because old_string and new_string were too similar.', meta: { runId: 'r-faq', channel: 'agent', commandName: '', docWrites: 3, stopReason: 'done' }, createdAt: OLD },
  { seq: 2, kind: 'user', text: LEGACY_PROMPT, displayText: '', meta: { runId: 'r-inline', channel: 'chat' }, createdAt: OLD },
  { seq: 3, kind: 'assistant', text: 'A much longer text with detail.', meta: { runId: 'r-inline', channel: 'chat', docWrites: 0 }, createdAt: OLD },
  { seq: 4, kind: 'user', text: 'Refine the plan', displayText: '', meta: { runId: 'r-plan', channel: 'agent', commandName: '' }, createdAt: OLD },
  { seq: 5, kind: 'assistant', text: 'I added a pricing section. I can now call ExitPlanMode.', meta: { runId: 'r-plan', channel: 'agent', commandName: '', docWrites: 0, stopReason: 'stale' }, createdAt: OLD },
  { seq: 6, kind: 'user', text: 'what is a brief?', displayText: '', meta: { runId: 'r-chat', channel: 'chat' }, createdAt: OLD },
  { seq: 7, kind: 'assistant', text: 'A brief tells the writer what to write. EditTool is not involved.', meta: { runId: 'r-chat', channel: 'chat' }, createdAt: OLD },
  { seq: 8, kind: 'user', text: 'You are running /grammar ...', displayText: '/grammar', meta: { runId: 'r-new', channel: 'agent', commandName: 'grammar' }, createdAt: OLD },
  { seq: 9, kind: 'assistant', text: 'Command complete. The AI made 2 edits.', meta: { runId: 'r-new', channel: 'agent', commandName: 'grammar', docWrites: 2, stopReason: 'done' }, createdAt: OLD },
];

test('presentThreadRows: old command narration becomes the factual line; inline prompts go; chat stays', () => {
  const rows = JSON.parse(JSON.stringify(ROWS));
  const out = threadService.presentThreadRows(rows);
  assert.deepStrictEqual(rows, JSON.parse(JSON.stringify(ROWS)), 'the rows passed in are never mutated');
  const bySeq = Object.fromEntries(out.map((m) => [m.seq, m.text]));
  assert.strictEqual(bySeq[1], 'Command complete. The AI made 3 edits.');
  assert.ok(!(2 in bySeq) && !(3 in bySeq), 'the legacy inline prompt and its reply are left out');
  assert.strictEqual(bySeq[5], 'I added a pricing section. I can now call the plan proposal.');
  assert.strictEqual(bySeq[7], ROWS[7].text, 'a chat reply is untouched');
  assert.strictEqual(bySeq[9], ROWS[9].text, 'a factual row written today passes through');
  const legacy = (text, meta, commandName = 'title') => threadService.presentThreadRows([
    { seq: 0, kind: 'user', text: 'goal', meta: { runId: 'x', channel: 'agent', commandName } },
    { seq: 1, kind: 'assistant', text, meta: { runId: 'x', channel: 'agent', ...meta } },
  ])[1];
  const stopped = legacy('Done.\n\n(this run was stopped and its changes were reverted)', { docWrites: 0, stopReason: 'edits_refused' });
  assert.strictEqual(stopped.text, STOPPED_LINE);
  assert.strictEqual(stopped.meta.reverted, true, 'S3: the history must not word it as a free refusal');
  assert.strictEqual(legacy('(run summary: the run completed with no document changes)', { docWrites: 0, stopReason: 'done' }).text, 'No changes were made.');
  assert.strictEqual(legacy("The AI could not make this change within the command's rules. Nothing was changed.", { docWrites: 0, stopReason: 'edits_refused' }).text, RULES_REFUSED_LINE);
  assert.strictEqual(legacy('The title already matches the article, so nothing was changed.', { docWrites: 0, stopReason: 'done' }).text,
    'The title already matches the article, so nothing was changed.', 'an explanation of a no-change run is kept');
  // M3: an old block-lock /humanize row keeps the engine's line.
  const HUMANIZED = 'Rewrote 12 of 15 passages. 3 were left unchanged. The run reached its time limit before every passage was rewritten. Run the command again to continue with the rest.';
  assert.strictEqual(legacy(HUMANIZED, { docWrites: 1, stopReason: 'done' }, 'humanize').text, HUMANIZED);
  assert.strictEqual(legacy('Nothing was changed. All 3 passages already read naturally.', { docWrites: 0, stopReason: 'done' }, 'humanize').text,
    'Nothing was changed. All 3 passages already read naturally.');
  // p9 verify V3: only /humanize. Another command's "Nothing was changed. …"
  // over writes that landed is the model's narration, so it gets the facts.
  assert.strictEqual(legacy('Nothing was changed. I fixed two commas in the intro.', { docWrites: 2, stopReason: 'done' }, 'grammar').text,
    'Command complete. The AI made 2 edits.');
  assert.strictEqual(legacy(HUMANIZED, { docWrites: 1, stopReason: 'done' }, 'title').text, 'Command complete. The AI made 1 edit.');
});

test('S4: only the five old templates, written before the cutoff, are taken for legacy inline prompts', () => {
  const pair = (text, createdAt) => [
    { seq: 0, kind: 'user', text, displayText: '', meta: { runId: 'u1', channel: 'chat' }, createdAt },
    { seq: 1, kind: 'assistant', text: 'The answer.', meta: { runId: 'u1', channel: 'chat' }, createdAt },
  ];
  const kept = (text, createdAt) => threadService.presentThreadRows(pair(text, createdAt)).length;
  // A writer's own message that quotes the phrase is never hidden.
  assert.strictEqual(kept('Rewrite my bio in a friendlier tone. Return ONLY the rewritten text, no explanation: I am a writer from Bangkok.', OLD), 2);
  // The template itself, written after the cutoff, is kept too.
  assert.strictEqual(kept(LEGACY_PROMPT, new Date('2026-11-26T00:00:00Z')), 2);
  // Every old template shape before the cutoff is hidden with its reply.
  for (const text of [
    'Rewrite the following text while preserving its meaning. Return ONLY the rewritten text, no explanation:\n\nx',
    LEGACY_PROMPT,
    'Make the following text shorter and more concise while keeping key information. Return ONLY the shortened text, no explanation:\n\nx',
    'Rewrite the following text for better readability at a grade 8 level. Use simpler words and shorter sentences. Return ONLY the rewritten text, no explanation:\n\nx',
    'Apply this instruction to the following text: make it punchy\n\nReturn ONLY the edited text, no explanation:\n\nx',
  ]) assert.strictEqual(kept(text, OLD), 0, text);
  // The data export keeps every row: the prompt becomes a label with the writer's selection.
  const exported = threadService.presentThreadRows(pair('Apply this instruction to the following text: make it punchy\n\nReturn ONLY the edited text, no explanation:\n\nOur team ships weekly.', OLD), { keepLegacyInline: true });
  assert.strictEqual(exported.length, 2);
  assert.strictEqual(exported[0].text, 'Inline edit (make it punchy): Our team ships weekly.');
  assert.strictEqual(threadService.toClientThreadMessage(exported[0]).text, 'Inline edit (make it punchy): Our team ships weekly.');
  assert.strictEqual(exported[1].text, 'The answer.');
});

function stubFlag(live) {
  const saved = FeatureFlag.findOne;
  flagService.clearFlagCache();
  FeatureFlag.findOne = () => ({ select: () => ({ lean: async () => (live ? { enabled: true, implemented: true } : null) }) });
  return () => { FeatureFlag.findOne = saved; flagService.clearFlagCache(); };
}

function stubRows(rows) {
  const saved = [[AiThread, 'findOne', AiThread.findOne], [AiThreadMessage, 'find', AiThreadMessage.find], [AiThreadMessage, 'findOne', AiThreadMessage.findOne]];
  AiThread.findOne = async () => ({ _id: 't1', title: 'x', messageCount: rows.length, turnsUsed: 0 });
  AiThreadMessage.findOne = async () => null; // no compaction row
  AiThreadMessage.find = () => {
    const asc = rows.slice();
    const chain = {
      _desc: false,
      sort(s) { this._desc = !!(s && s.seq === -1); return chain; },
      skip() { return chain; },
      limit() { return chain; },
      lean: async () => (chain._desc ? asc.slice().reverse() : asc),
    };
    return chain;
  };
  return () => { for (const [o, k, v] of saved) o[k] = v; };
}

test('B108: the history API shows the presented rows', async () => {
  const restore = stubRows(JSON.parse(JSON.stringify(ROWS)));
  try {
    const h = await threadService.getThreadHistory('c1', {});
    const texts = h.messages.map((m) => m.text);
    assert.ok(texts.includes('Command complete. The AI made 3 edits.'));
    assert.ok(texts.includes('I added a pricing section. I can now call the plan proposal.'));
    assert.ok(texts.includes(ROWS[7].text), 'a chat reply is shown as it streamed');
    assert.ok(!texts.some((t) => /Return ONLY|A much longer text/.test(t)), 'no legacy inline prompt or its reply');
    assert.ok(!texts.some((t) => /old_string|ExitPlanMode/.test(t)));
  } finally { restore(); }
});

test('B108: the replay never tells the next run that landed edits failed', async () => {
  const restoreFlag = stubFlag(true);
  const restore = stubRows(JSON.parse(JSON.stringify(ROWS)));
  try {
    const payload = await threadService.getReplayPayload('c1');
    const all = payload.messages.map((m) => m.content).join('\n');
    assert.match(all, /Command complete\. The AI made 3 edits\./);
    assert.doesNotMatch(all, /unable to add|old_string|ExitPlanMode|Return ONLY/);
    assert.strictEqual(payload.lastSeq, 9, 'the seed marker still covers every stored row');
    payload.messages.forEach((m, i) => { if (i > 0) assert.notStrictEqual(m.role, payload.messages[i - 1].role); });
  } finally { restore(); restoreFlag(); }
});

// ─── p9 verify round 2 ─────────────────────────────────────────────

test('V4: links, code and grammar (the same vectors as the frontend twin)', () => {
  const cases = [
    ['See [EditTool docs](https://example.com/EditTool) for details.', 'See [the editing tool docs](https://example.com/EditTool) for details.'],
    ['Source: https://learn.example.com/api/ReadFile and https://x.dev/new_content?id=1', 'Source: https://learn.example.com/api/ReadFile and https://x.dev/new_content?id=1'],
    ['Read www.example.com/EditTool first.', 'Read www.example.com/EditTool first.'],
    ['See <https://example.com/EditTool>.', 'See <https://example.com/EditTool>.'],
    ['Example:\n~~~python\nfield = CharField(max_length=160)\n~~~\nDone with EditTool.', 'Example:\n~~~python\nfield = CharField(max_length=160)\n~~~\nDone with the editing tool.'],
    ['Example:\n\n    field = CharField(max_length=160)\n\nDone with EditTool.', 'Example:\n\n    field = CharField(max_length=160)\n\nDone with the editing tool.'],
    ['Type ``` to start a code block. EditTool then formats it.', 'Type ``` to start a code block. The editing tool then formats it.'],
    ['Example:\n```js\nconst max_length = 160; // EditTool', 'Example:\n```js\nconst max_length = 160; // EditTool'],
    ['I made an UpdatePlan call and a ImageGenTool request.', 'I made a plan update call and an image generator request.'],
    ['A EditTool call failed.', 'An editing tool call failed.'],
    ['I made an `UpdatePlan` call.', 'I made a plan update call.'],
    ['Some tools, e.g. EditTool, change text.', 'Some tools, e.g. the editing tool, change text.'],
    ['The "EditTool" refused it.', 'The "editing tool" refused it.'],
    ['The “EditTool” refused it.', 'The “editing tool” refused it.'],
    ['The Windows ReadFile function reads bytes from a handle.', 'The Windows file reader function reads bytes from a handle.'],
    ["Google's EditTool clone is different.", "Google's editing tool clone is different."],
    ['가격 섹션을 추가했습니다. EditTool로 소개를 수정했습니다.', '가격 섹션을 추가했습니다. editing tool로 소개를 수정했습니다.'],
    ['เพิ่มหัวข้อราคาแล้ว. EditTool แก้ไขบทนำ', 'เพิ่มหัวข้อราคาแล้ว. editing tool แก้ไขบทนำ'],
    ['我用了EditTool，然后用WebSearchTool找资料。', '我用了editing tool，然后用web search找资料。'],
    ['1. Called EditTool\n    then WebFetchTool read it.', '1. Called the editing tool\n    then the page reader read it.'],
  ];
  for (const [input, want] of cases) {
    assert.strictEqual(withoutEngineVocabulary(input), want, input);
    assert.strictEqual(withoutEngineVocabulary(want), want, `stable: ${input}`);
  }
});

test('V6: each refusal sentence covers what its rule refuses', () => {
  assert.match(REFUSAL_REASONS.not_additive, /only add new text/);
  assert.match(REFUSAL_REASONS.not_additive, /repeat a heading or FAQ the article already has/);
  assert.match(REFUSAL_REASONS.outside_headings, /wording or level of existing headings/);
  assert.match(REFUSAL_REASONS.not_a_correction, /links, numbers or formatting/);
});

test('V8: "not charged" only for a run that settles at 0', () => {
  const netZero = { commandRun: true, docWrites: 2, documentChanged: false, stopReason: 'edits_refused', refusedEdits: 2, refusalRule: 'not_a_correction' };
  assert.match(storedCommandReply(netZero, ''), /Nothing was changed and you were not charged\.$/);
  for (const charged of [{ images: 1 }, { imageRun: true }, { settledCredits: 2 }]) {
    const line = storedCommandReply({ ...netZero, ...charged }, '');
    assert.match(line, /Nothing was changed\.$/, JSON.stringify(charged));
    assert.doesNotMatch(line, /not charged/, JSON.stringify(charged));
  }
  assert.match(storedCommandReply({ ...netZero, settledCredits: 0 }, ''), /not charged/);
  assert.strictEqual(storedCommandReply({ commandRun: true, docWrites: 0, stopReason: 'clarify_timeout', images: 1 }, ''),
    'The command stopped because its question got no answer. Nothing was changed.');
});

test('V8 against the real settlement: no line claims "not charged" for a charged run', () => {
  const { computeSettlement } = require('../src/services/billing/computeSettlement');
  let claims = 0;
  for (const docWrites of [0, 2]) for (const documentChanged of [null, true, false])
    for (const stopReason of ['done', 'edits_refused', 'clarify_timeout', 'plan_timeout', 'max_turns', 'nudges_exhausted'])
      for (const images of [0, 1]) for (const billingClass of ['inlineAction', 'articleGenerate', 'imageGenerate']) {
        const line = storedCommandReply({
          commandRun: true, docWrites, documentChanged, stopReason, refusedEdits: 1, refusalRule: 'not_cited',
          images, imageRun: billingClass === 'imageGenerate',
        }, 'Edited one phrase.');
        if (!/not charged/.test(line)) continue;
        claims++;
        const s = computeSettlement({ kind: 'agent', billingClass, reserved: 10, stopReason, wrote: docWrites > 0, images, documentChanged, tier: 'pro' });
        assert.strictEqual(s.credits, 0, `${line} ${JSON.stringify({ docWrites, documentChanged, stopReason, images, billingClass })}`);
      }
  assert.ok(claims > 0);
});

test('phase p4 plan_timeout is handled like clarify_timeout', () => {
  assert.strictEqual(PLAN_TIMEOUT_STOP, 'plan_timeout');
  assert.strictEqual(storedCommandReply({ commandRun: true, docWrites: 1, documentChanged: true, stopReason: 'plan_timeout' }, ''), PLAN_TIMEOUT_KEPT_LINE);
  assert.strictEqual(storedCommandReply({ commandRun: true, docWrites: 0, stopReason: 'plan_timeout', refusedEdits: 1 }, ''), PLAN_TIMEOUT_NOTHING_LINE);
  for (const line of [PLAN_TIMEOUT_KEPT_LINE, PLAN_TIMEOUT_NOTHING_LINE]) assert.doesNotMatch(line, /Command complete|—/);
});

test('p9 follow-up (E2E E2): the run summary the model reads is grammatical; the editor never shows it', () => {
  const { runSummaryLine: summary, stoppedRunSummary } = require('../src/services/commandRunReply');
  assert.strictEqual(summary(1), '(run summary: 1 document edit was applied)');
  assert.strictEqual(summary(3), '(run summary: 3 document edits were applied)');
  assert.strictEqual(summary(0), '(run summary: the run completed with no document changes)');
  // E7 + p9 last round (Y5): the stopped run's row is reported speech for the
  // model, with no charge sentence; the editor words the writer's line.
  assert.strictEqual(stoppedRunSummary({ kept: true, docWrites: 1 }), '(run summary: stopped by the writer; 1 document edit was kept)');
  assert.strictEqual(stoppedRunSummary({ kept: true, docWrites: 3 }), '(run summary: stopped by the writer; 3 document edits were kept)');
  assert.strictEqual(stoppedRunSummary({ kept: false, planning: true }), '(run summary: stopped by the writer; the outline is saved)');
  assert.strictEqual(stoppedRunSummary({ kept: false }), '(run summary: stopped by the writer before any document change)');
});

// ─── QA R8 (B108, N10) ───────────────────────────────────────────────────
// The chat showed "The text to replace '---' appears multiple times...": the
// model's account of an EditTool error, shown and stored as /faq's reply. The
// engine now ends such a run as refused with the failure's code, and sends its
// own closing line when a tool call failed in a run that changed nothing. The
// completions below are the ones it sends (writing-engine
// cmd/server/faq_endpoint_test.go).

test('R8 B108: a failed edit or tool call is never stored as a command reply', () => {
  const NARRATION = "The old_string '---' appears multiple times in the document, so I could not add the FAQ.";
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: NARRATION })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'complete', fullText: NARRATION, completion: {
    stopReason: 'edits_refused', documentChanged: false, refusedEdits: 1, refusalRule: 'ambiguous', finalText: NARRATION, closingSummary: 'No changes were made.',
  } }));
  const row = storedRow(tap, { commandRun: true });
  assert.strictEqual(row.text, 'The AI could not make this change. The text it meant to change is in the article more than once. Nothing was changed and you were not charged.');
  assert.strictEqual(row.meta.refusalRule, 'ambiguous');
  assert.strictEqual(rulesRefusedLine('not_found'), 'The AI could not make this change. It could not find the text it meant to change in the article. Nothing was changed and you were not charged.');

  // A tool that is not an edit failed: the engine's line is the row.
  const fetch = aiController.makeUsageTap();
  fetch.addChunk(sse({ type: 'agent_commentary', textDelta: 'WebFetchTool failed with HTTP 404.' })); fetch.addChunk(usage());
  fetch.addChunk(sse({ type: 'complete', completion: { stopReason: 'done', documentChanged: false, finalText: 'WebFetchTool failed with HTTP 404.', closingSummary: 'No changes were made.' } }));
  assert.strictEqual(storedRow(fetch, { commandRun: true, commandName: 'facts' }).text, 'No changes were made.'); // QA R9 (item 7): was /refresh
});

test('R8 N10: /faq stores the engine count of what it added, and words its one refusal', () => {
  const ADDED = 'Added 3 questions in a new FAQ at the end of the article.';
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'document_diff', documentContent: '# T\n\n<!-- sr:faq -->\n\n## FAQ\n\n### Q?\n\nA.\n\n<!-- sr:/faq -->' }));
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'I added three questions with AddFAQ.' })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'complete', completion: { stopReason: 'done', documentChanged: true, finalText: 'I added three questions with AddFAQ.', closingSummary: ADDED } }));
  assert.strictEqual(storedRow(tap, { commandRun: true }).text, ADDED);
  assert.strictEqual(rulesRefusedLine('faq_repeat'), 'The AI could not make this change. The questions it wrote are ones the article already asks. Nothing was changed and you were not charged.');
  assert.strictEqual(withoutEngineVocabulary('I will call AddFAQ once.'), 'I will call the new questions step once.');
});
