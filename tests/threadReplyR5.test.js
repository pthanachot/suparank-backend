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
 * ending, and that row was replayed to the next run as memory. No DB, no
 * network: models are stubbed.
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
} = require('../src/services/commandRunReply');
const threadService = require('../src/services/threadService');
const flagService = require('../src/services/flagService');
const FeatureFlag = require('../src/models/FeatureFlag');
const AiThread = require('../src/models/AiThread');
const AiThreadMessage = require('../src/models/AiThreadMessage');

const sse = (ev) => Buffer.from(`data: ${JSON.stringify(ev)}\n\n`);
const usage = () => sse({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, model: 'm' });
const INTERNALS = /old_string|new_string|EditTool|ExitPlanMode|UpdatePlan/;

/**
 * What the agent handler stores for a run (aiController.js, the assistant-turn
 * convergence block), minus the DB write: the same calls in the same order.
 */
function storedRow(tap, { commandRun, commandName = 'faq', streamCompleted = true, revertFinal = false }) {
  const t = tap.snapshot();
  let finalText = tap.finalAssistantText();
  if (streamCompleted || commandRun) {
    finalText = storedCommandReply({
      commandRun, docWrites: t.docWrites, documentChanged: t.documentChanged, stopReason: t.stopReason,
      refusedEdits: t.refusedEdits, refusedReason: t.refusedReason, refusalRule: t.refusalRule,
      interrupted: !streamCompleted, reverted: revertFinal,
    }, finalText);
  }
  const meta = { channel: 'agent', docWrites: revertFinal ? 0 : t.docWrites, stopReason: t.stopReason, turns: tap.turnCount(), runId: 'r1',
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

test('B108: a cut-short command, a stopped-and-reverted command and an interrupted one say how they ended', () => {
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
  assert.strictEqual(storedRow(run(null), { commandRun: true, streamCompleted: false }).text,
    'The run ended before it finished. The AI made 2 edits.');
});

test('B09: plan / freeform narration naming the engine tools is stored without those sentences', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'agent_commentary', textDelta: 'I have updated the plan. I can now call ExitPlanMode.' })); tap.addChunk(usage());
  tap.addChunk(sse({ type: 'complete', fullText: 'x', completion: { stopReason: 'stale', documentChanged: false } }));
  assert.strictEqual(storedRow(tap, { commandRun: false }).text, 'I have updated the plan.');
  // A closing message that is ALL mechanics leaves nothing: the run summary stands in.
  const mech = aiController.makeUsageTap();
  mech.addChunk(sse({ type: 'agent_commentary', textDelta: 'Calling UpdatePlan now.' })); mech.addChunk(usage());
  mech.addChunk(sse({ type: 'complete', completion: { stopReason: 'done', documentChanged: false, finalText: 'Calling UpdatePlan now.' } }));
  assert.strictEqual(mech.finalAssistantText(), '');
});

test('B09: a CHAT reply is kept exactly as it streamed, tool names and all', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'text_delta', textDelta: 'Use a WebFetchTool-style crawler. It reads each page.' }));
  tap.addChunk(sse({ type: 'complete', completion: { stopReason: 'done' } }));
  assert.strictEqual(tap.finalAssistantText(), 'Use a WebFetchTool-style crawler. It reads each page.');
});

test('withoutEngineVocabulary: drops only the sentences that name internals (twin of the frontend)', () => {
  assert.strictEqual(withoutEngineVocabulary('I added a pricing section. I can now call ExitPlanMode.'), 'I added a pricing section.');
  assert.strictEqual(withoutEngineVocabulary('Revenue grew 2.5% in 2024. The `EditTool` failed twice.'), 'Revenue grew 2.5% in 2024.');
  assert.strictEqual(withoutEngineVocabulary('Line one.\nCalled UpdatePlan for the FAQ.\nLine three.'), 'Line one.\nLine three.');
  assert.strictEqual(withoutEngineVocabulary('The old_string was not found.'), '');
  // Text without internals, Thai included, is returned as it is.
  const thai = 'บทความนี้อธิบายวิธีเขียนบรีฟ';
  assert.strictEqual(withoutEngineVocabulary(thai), thai);
  assert.strictEqual(withoutEngineVocabulary('Tool kits help. The toolbar has a Tool menu.'), 'Tool kits help. The toolbar has a Tool menu.');
  assert.strictEqual(namesEngineInternals('the SEOTool app'), true);
  assert.strictEqual(namesEngineInternals('utm_source tags'), false);
});

test('B125: the refusal line names the rule of the last refused edit, and stays free', () => {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'complete', completion: { stopReason: 'edits_refused', documentChanged: false, refusedEdits: 4, refusalRule: 'not_cited' } }));
  assert.strictEqual(tap.snapshot().refusalRule, 'not_cited');
  const row = storedRow(tap, { commandRun: true, commandName: 'facts' });
  assert.strictEqual(row.text, 'The AI could not make this change. Each new fact needs a number and a link to a page the AI read in this run. Nothing was changed and you were not charged.');
  assert.strictEqual(row.meta.refusalRule, 'not_cited');
  assert.strictEqual(threadService.toClientThreadMessage(row).meta.refusalRule, 'not_cited', 'the history chip words the same rule');
  // The rule after some edits landed.
  assert.strictEqual(rulesUnfinishedLine('outside_headings'), 'The AI could not finish this change. Only the headings may change. The edits it did make are kept.');
  // An older engine names no rule but flags the size budget.
  assert.strictEqual(storedCommandReply({ commandRun: true, docWrites: 0, documentChanged: false, stopReason: 'edits_refused', refusedEdits: 2, refusedReason: 'size' }, ''),
    rulesRefusedLine('size'));
  // An unknown rule (an engine newer than this table) gets the generic line.
  assert.strictEqual(rulesRefusedLine('some_new_rule'), RULES_REFUSED_LINE);
  // Only a category name is captured from the stream.
  const odd = aiController.makeUsageTap();
  odd.addChunk(sse({ type: 'complete', completion: { stopReason: 'edits_refused', refusalRule: 'Not applied: <b>x</b>' } }));
  assert.strictEqual(odd.snapshot().refusalRule, '');
  for (const s of Object.values(REFUSAL_REASONS)) {
    assert.ok(!/—/.test(s) && !INTERNALS.test(s), s);
    assert.ok(s.length <= 90, `keep the reason short: ${s}`);
  }
});

test('the reply row keeps refusalRule through the strict schema', () => {
  const doc = new AiThreadMessage({ threadId: new mongoose.Types.ObjectId(), seq: 1, kind: 'assistant', text: 'x', meta: { commandName: 'facts', refusalRule: 'not_cited' } });
  assert.strictEqual(doc.toObject().meta.refusalRule, 'not_cited');
  assert.strictEqual(doc.toObject().meta.commandName, 'facts');
});

// ─── Stored rows from older code, as history and replay read them ─────────

const LEGACY_PROMPT = 'Expand the following text with more detail and depth. Return ONLY the expanded text, no explanation:\n\nShort text.';
const ROWS = [
  { seq: 0, kind: 'user', text: 'You are running /faq. STEP 0 ...', displayText: '/faq', meta: { runId: 'r-faq', channel: 'agent', commandName: 'faq' } },
  { seq: 1, kind: 'assistant', text: 'I was unable to add the last question because old_string and new_string were too similar.', meta: { runId: 'r-faq', channel: 'agent', commandName: '', docWrites: 3, stopReason: 'done' } },
  { seq: 2, kind: 'user', text: LEGACY_PROMPT, displayText: '', meta: { runId: 'r-inline', channel: 'chat' } },
  { seq: 3, kind: 'assistant', text: 'A much longer text with detail.', meta: { runId: 'r-inline', channel: 'chat', docWrites: 0 } },
  { seq: 4, kind: 'user', text: 'Refine the plan', displayText: '', meta: { runId: 'r-plan', channel: 'agent', commandName: '' } },
  { seq: 5, kind: 'assistant', text: 'I added a pricing section. I can now call ExitPlanMode.', meta: { runId: 'r-plan', channel: 'agent', commandName: '', docWrites: 0, stopReason: 'stale' } },
  { seq: 6, kind: 'user', text: 'what is a brief?', displayText: '', meta: { runId: 'r-chat', channel: 'chat' } },
  { seq: 7, kind: 'assistant', text: 'A brief tells the writer what to write. EditTool is not involved.', meta: { runId: 'r-chat', channel: 'chat' } },
  { seq: 8, kind: 'user', text: 'You are running /grammar ...', displayText: '/grammar', meta: { runId: 'r-new', channel: 'agent', commandName: 'grammar' } },
  { seq: 9, kind: 'assistant', text: 'Command complete. The AI made 2 edits.', meta: { runId: 'r-new', channel: 'agent', commandName: 'grammar', docWrites: 2, stopReason: 'done' } },
];

test('presentThreadRows: old command narration becomes the factual line; inline prompts go; chat stays', () => {
  const rows = JSON.parse(JSON.stringify(ROWS));
  const out = threadService.presentThreadRows(rows);
  assert.deepStrictEqual(rows, ROWS, 'the rows passed in are never mutated');
  const bySeq = Object.fromEntries(out.map((m) => [m.seq, m.text]));
  assert.strictEqual(bySeq[1], 'Command complete. The AI made 3 edits.');
  assert.ok(!(2 in bySeq) && !(3 in bySeq), 'the legacy inline prompt and its reply are left out');
  assert.strictEqual(bySeq[5], 'I added a pricing section.');
  assert.strictEqual(bySeq[7], ROWS[7].text, 'a chat reply is untouched');
  assert.strictEqual(bySeq[9], ROWS[9].text, 'a factual row written today passes through');
  // Older stored shapes of a command reply.
  const legacy = (text, meta) => threadService.presentThreadRows([
    { seq: 0, kind: 'user', text: 'goal', meta: { runId: 'x', channel: 'agent', commandName: 'title' } },
    { seq: 1, kind: 'assistant', text, meta: { runId: 'x', channel: 'agent', ...meta } },
  ])[1].text;
  assert.strictEqual(legacy('Done.\n\n(this run was stopped and its changes were reverted)', { docWrites: 0, stopReason: 'user_stopped' }), STOPPED_LINE);
  assert.strictEqual(legacy('(run summary: the run completed with no document changes)', { docWrites: 0, stopReason: 'done' }), 'No changes were made.');
  assert.strictEqual(legacy("The AI could not make this change within the command's rules. Nothing was changed.", { docWrites: 0, stopReason: 'edits_refused' }), RULES_REFUSED_LINE);
  assert.strictEqual(legacy('The title already matches the article, so nothing was changed.', { docWrites: 0, stopReason: 'done' }),
    'The title already matches the article, so nothing was changed.', 'an explanation of a no-change run is kept');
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
  AiThreadMessage.find = (filter) => {
    const asc = rows.slice();
    const chain = {
      _desc: false,
      sort(s) { this._desc = !!(s && s.seq === -1); return chain; },
      skip() { return chain; },
      limit() { return chain; },
      lean: async () => (chain._desc ? asc.slice().reverse() : asc),
    };
    void filter;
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
    // Alternation holds with the inline pair left out.
    payload.messages.forEach((m, i) => { if (i > 0) assert.notStrictEqual(m.role, payload.messages[i - 1].role); });
  } finally { restore(); restoreFlag(); }
});
