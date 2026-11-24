'use strict';
// Review of the engine's block-locked /humanize run (QA B76 / B45).
//
// The sequences below are the SSE events that run emits, as recorded by the
// engine test TestRunBlockRewrite_WireContractMatchesAgentLoop
// (writing-engine/internal/engine/humanize_blocklock_review_test.go), next to
// the sequence an ordinary /grammar agent run emits. Both are fed to the same
// usage tap and settlement the agent handler uses, to prove the handler needs
// nothing from this run that it does not already get: one document_diff is
// enough, the tool names do not matter, and a run that wrote nothing is free.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { computeSettlement, isErrorStop } = require('../src/services/billing/computeSettlement');
const aiController = require('../src/controllers/aiController');
const { commandDeliverable } = require('../src/config/agentBilling');

const sse = (events) => Buffer.from(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');
const usage = (i, o) => ({ type: 'usage', usage: { input_tokens: i, output_tokens: o }, model: 'google/gemini-2.5-flash' });

const BEFORE = '# Title\n\nA content brief gives the writer everything needed.\n\n1. Decide what the article should achieve.\n';
const AFTER = '# Title\n\nA content brief gives the author everything needed.\n\n1. Decide what the piece should achieve.\n';

// What an agent-loop command run looks like on the wire: two turns, two diffs.
const GRAMMAR_RUN = [
  { type: 'agent_commentary', textDelta: 'Fixing two typos.' },
  { type: 'tool_start', toolName: 'EditTool' },
  usage(4200, 180),
  { type: 'tool_result', toolName: 'EditTool', toolResult: 'Edit applied.' },
  { type: 'document_diff', toolName: 'EditTool', documentContent: BEFORE, documentDiff: { summary: '+1 -1' } },
  { type: 'tool_start', toolName: 'EditTool' },
  usage(4300, 160),
  { type: 'tool_result', toolName: 'EditTool', toolResult: 'Edit applied.' },
  { type: 'document_diff', toolName: 'EditTool', documentContent: AFTER, documentDiff: { summary: '+2 -2' } },
  usage(4400, 60),
  { type: 'complete', fullText: 'Fixed two typos.', completion: { stopReason: 'done', turns: 3, toolCalls: 2, documentChanged: true, finalText: 'Fixed two typos.' } },
];

// The block-locked run that changed something: ONE diff for the whole result.
const SUMMARY = 'Rewrote 2 of 3 passages. 1 was left unchanged. Headings, tables, code, links and images were not touched, and every list kept its items and numbering.';
const BLOCK_RUN_WROTE = [
  { type: 'tool_start', toolName: 'HumanizerTool' },
  usage(900, 400),
  usage(300, 120), // the one retry
  { type: 'tool_result', toolName: 'HumanizerTool', toolResult: 'Rewrote 2 of 3 passages.' },
  { type: 'document_diff', toolName: 'EditTool', documentContent: AFTER, documentDiff: { summary: '+2 -2' } },
  { type: 'complete', fullText: SUMMARY, completion: { stopReason: 'done', turns: 2, toolCalls: 2, documentChanged: true, finalText: SUMMARY } },
];

// Every passage kept or unchanged: no diff, documentChanged false.
const NOTHING = 'Nothing was changed. All 3 passages already read naturally.';
const BLOCK_RUN_NO_WRITE = [
  { type: 'tool_start', toolName: 'HumanizerTool' },
  usage(900, 380),
  { type: 'tool_result', toolName: 'HumanizerTool', toolResult: 'No passages were changed.' },
  { type: 'complete', fullText: NOTHING, completion: { stopReason: 'done', turns: 1, toolCalls: 1, documentChanged: false, finalText: NOTHING } },
];

// Stopped while a model call was in flight: no diff, a terminal complete.
const STOPPED = 'Stopped before the rewrite finished. Nothing was changed.';
const BLOCK_RUN_STOPPED = [
  { type: 'tool_start', toolName: 'HumanizerTool' },
  usage(900, 380),
  { type: 'tool_result', toolName: 'HumanizerTool', toolResult: 'Stopped. Nothing was changed.', toolError: true },
  { type: 'complete', fullText: STOPPED, completion: { stopReason: 'cancelled', turns: 1, toolCalls: 1, documentChanged: false, finalText: STOPPED } },
];

function run(events) {
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse(events));
  return tap;
}

const settle = (snap, extra = {}) => computeSettlement({
  kind: 'agent', billingClass: 'fullDocPass', reserved: 15, stopReason: snap.stopReason,
  wrote: snap.docWrites > 0, images: snap.images || 0, documentChanged: snap.documentChanged, ...extra,
});

test('a block-locked run that wrote is read by the tap exactly like an agent run that wrote', () => {
  const grammar = run(GRAMMAR_RUN).snapshot();
  const tap = run(BLOCK_RUN_WROTE);
  const block = tap.snapshot();

  // Same fields populated, same kinds of values.
  assert.deepEqual(Object.keys(block).sort(), Object.keys(grammar).sort());
  assert.equal(block.stopReason, 'done');
  assert.equal(block.documentChanged, true);
  assert.equal(block.docWrites, 1, 'one document_diff is one write; nothing needs more');
  assert.ok(grammar.docWrites > 1, 'the agent run fixture really has several diffs');
  // Usage for the cost ledger: every model call counted, model captured.
  assert.equal(block.inputTokens, 1200);
  assert.equal(block.outputTokens, 520);
  assert.equal(block.maxTurnInputTokens, 900);
  assert.equal(block.model, 'google/gemini-2.5-flash');
  assert.equal(tap.turnCount(), 2);
  // The thread record gets the honest summary, not narration.
  assert.equal(tap.finalAssistantText(), SUMMARY);
  // The last full document, for the deliverable check and the catch-up apply.
  assert.equal(tap.lastDocumentContent(), AFTER);

  // Settlement: both keep the reservation.
  assert.deepEqual(settle(block), settle(grammar));
  assert.equal(settle(block).credits, 15);
  assert.equal(isErrorStop(block.stopReason), false);
  // /humanize has no deliverable rule that could cut the charge.
  assert.equal(commandDeliverable('humanize', BEFORE, AFTER), null);
});

test('a block-locked run that changed nothing charges 0', () => {
  const tap = run(BLOCK_RUN_NO_WRITE);
  const snap = tap.snapshot();
  assert.equal(snap.docWrites, 0);
  assert.equal(snap.documentChanged, false);
  assert.equal(snap.stopReason, 'done');
  assert.deepEqual(settle(snap), { credits: 0, reason: 'no_write', errored: false });
  // Tokens are still recorded for the cost ledger (the run cost real money).
  assert.equal(snap.inputTokens, 900);
  // The writer is told why nothing happened.
  assert.equal(tap.finalAssistantText(), NOTHING);
});

test('a stopped block-locked run wrote nothing, charges 0 and is not an engine error', () => {
  const tap = run(BLOCK_RUN_STOPPED);
  const snap = tap.snapshot();
  assert.equal(snap.docWrites, 0);
  assert.equal(snap.stopReason, 'cancelled');
  assert.equal(isErrorStop(snap.stopReason), false);
  assert.deepEqual(settle(snap), { credits: 0, reason: 'no_write', errored: false });
  // Even when the handler treats the stop as a discard (review run), a run
  // that wrote nothing stays free.
  assert.equal(settle(snap, { reverted: true }).credits, 0);
});

test('a stream cut by the durable Stop before the terminal event still settles to 0', () => {
  // The handler aborts the engine stream when the stop flag is read, so the
  // tap usually never sees `complete`. Nothing was written, so nothing is owed.
  const tap = run(BLOCK_RUN_STOPPED.slice(0, 2));
  const snap = tap.snapshot();
  assert.equal(snap.docWrites, 0);
  assert.equal(snap.documentChanged, null);
  assert.equal(settle(snap).credits, 0);
});
