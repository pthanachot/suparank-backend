'use strict';

// Brand Voice round 4 (agency report, 8 Dec 2026), the AI-route side:
//  - M9: a typed run the engine put back (its new text still broke the
//    voice's Never-use list after the repair) is charged 0, keeps its
//    voiceReverted flag on the way to the editor, and counts as nothing
//    written.
//  - Run voice: session_init carries the rules the server used.
//  - On/off like voices: the writer the ARTICLE chose is used even when
//    switched off; one a run sends without an article choice must be on.

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const aiController = require('../src/controllers/aiController');
const { computeSettlement } = require('../src/services/billing/computeSettlement');

const AVATAR_D = '64b0000000000000000000d1';
const WS = '64b0000000000000000000ff';

function lean(value) {
  return { lean: async () => value, select() { return this; }, sort() { return this; } };
}

function stub(obj, key, fn) {
  const saved = obj[key];
  obj[key] = fn;
  return () => { obj[key] = saved; };
}

const wire = (events) => Buffer.from(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), 'utf8');
const parse = (buf) => buf.toString('utf8').split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));

function relay(events) {
  const tap = aiController.makeUsageTap();
  const orig = console.error;
  console.error = () => {};
  let out;
  try {
    out = Buffer.concat([tap.addChunk(wire(events)), tap.flush()]);
  } finally {
    console.error = orig;
  }
  return { tap, events: parse(out) };
}

const BEFORE = '# CRM\n\nOld text.\n';
const DRAFT = `${BEFORE}\n## How Can Small Teams Measure CRM ROI?\n\nIt is crucial to set goals for your CRM.\n`;

test('M9: a voice-reverted error ending changes nothing: documentChanged false, flag kept for the editor', () => {
  const r = relay([
    { type: 'session_init', sessionId: 's1', runId: 'r1' },
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT },
    { type: 'document_diff', toolName: 'EditTool', documentContent: BEFORE },
    { type: 'error', code: 'api_error', error: 'The AI service is temporarily unavailable. Please try again.', voiceReverted: true },
  ]);
  const snap = r.tap.snapshot();
  assert.strictEqual(snap.voiceReverted, true);
  assert.strictEqual(snap.documentChanged, false);
  assert.strictEqual(snap.stopReason, 'api_error');
  const err = r.events.find((e) => e.type === 'error');
  assert.strictEqual(err.voiceReverted, true, 'the flag reaches the editor');
  // The settlement the agent route computes from it: wrote is false.
  const wrote = snap.docWrites > 0 && !snap.voiceReverted;
  const s = computeSettlement({ kind: 'agent', billingClass: 'aiAgent', reserved: 2, stopReason: snap.stopReason, wrote, documentChanged: snap.documentChanged });
  assert.strictEqual(s.credits, 0);
});

test('M9: a complete or document_diff after the reverted error never makes it a change', () => {
  const r = relay([
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT },
    { type: 'error', code: 'repeated_tool_failure', error: 'x', voiceReverted: true },
    { type: 'complete', fullText: '', completion: { stopReason: 'repeated_tool_failure', documentChanged: true } },
    { type: 'document_diff', toolName: 'EditTool', documentContent: BEFORE },
  ]);
  assert.strictEqual(r.tap.snapshot().documentChanged, false);
});

test('M9: a plain error ending (no revert) is unchanged: it changed the article', () => {
  const r = relay([
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT },
    { type: 'error', code: 'api_error', error: 'x' },
  ]);
  const snap = r.tap.snapshot();
  assert.strictEqual(snap.voiceReverted, false);
  assert.notStrictEqual(snap.documentChanged, false);
  assert.ok(snap.docWrites > 0);
});

test('loadSessionVoice: the article writer is used when switched off; a run-sent writer must be on', async () => {
  const queries = [];
  const r1 = stub(BrandVoice, 'findOne', () => lean(null));
  const r2 = stub(Avatar, 'findOne', (q) => { queries.push(q); return lean({ _id: q._id, name: 'Dana', active: false }); });
  try {
    const chosen = { _id: 'c1', workspaceId: WS, contentNumber: 1, voiceChoice: { voice: 'workspace', avatarChosen: true, avatarId: AVATAR_D } };
    const a = await aiController.loadSessionVoice(chosen, undefined);
    assert.strictEqual(String(a.avatar._id), AVATAR_D);
    assert.strictEqual(queries[0].active, undefined, 'no active:true for the article writer');
    assert.deepStrictEqual(queries[0].locked, { $ne: true }, 'a locked writer is never used');

    const notChosen = { _id: 'c2', workspaceId: WS, contentNumber: 2 };
    await aiController.loadSessionVoice(notChosen, AVATAR_D);
    assert.strictEqual(queries[1].active, true, 'a run-sent writer must be switched on');
  } finally {
    r1();
    r2();
  }
});

test('M6: a typed run that changed the article stores only what it said after its last tool call', () => {
  const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  const toDo = [
    { type: 'agent_commentary', textDelta: 'I will add the section now.' }, usage,
    { type: 'tool_start', toolName: 'EditTool' },
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT }, usage,
    { type: 'agent_commentary', textDelta: 'I need to fix you/your, crucial and 10% in the new section.' }, usage,
    { type: 'tool_start', toolName: 'EditTool' },
    { type: 'document_diff', toolName: 'EditTool', documentContent: `${DRAFT}\nFixed.\n` }, usage,
    { type: 'complete', fullText: '', completion: { stopReason: 'stale', documentChanged: true } },
  ];
  assert.strictEqual(relay(toDo).tap.finalAssistantText(), '', 'run #13: the mid-run to-do list is not the reply');

  const closing = [...toDo.slice(0, -1),
    { type: 'agent_commentary', textDelta: 'Added "How Can Small Teams Measure CRM ROI?" before the FAQ.' }, usage,
    { type: 'complete', fullText: '', completion: { stopReason: 'nudges_exhausted', documentChanged: true } },
  ];
  assert.strictEqual(relay(closing).tap.finalAssistantText(), 'Added "How Can Small Teams Measure CRM ROI?" before the FAQ.');

  // A run that wrote nothing keeps its joined text as before (a question answered in chat).
  const noWrite = [
    { type: 'agent_commentary', textDelta: 'Let me read the article.' }, usage,
    { type: 'tool_start', toolName: 'ReadFile' }, usage,
    { type: 'agent_commentary', textDelta: 'The intro has 3 sentences.' }, usage,
    { type: 'complete', fullText: '', completion: { stopReason: 'stale', documentChanged: false } },
  ];
  assert.match(relay(noWrite).tap.finalAssistantText(), /The intro has 3 sentences\./);
});

test('round 4 trace: an edits_failed run put back says so on its complete: charged 0', () => {
  const r = relay([
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT },
    { type: 'document_diff', toolName: 'EditTool', documentContent: BEFORE },
    { type: 'complete', fullText: '', completion: { stopReason: 'edits_failed', documentChanged: false, voiceReverted: true } },
  ]);
  const snap = r.tap.snapshot();
  assert.strictEqual(snap.voiceReverted, true);
  assert.strictEqual(snap.documentChanged, false);
  const wrote = snap.docWrites > 0 && !snap.voiceReverted;
  assert.strictEqual(computeSettlement({ kind: 'agent', billingClass: 'aiAgent', reserved: 2, stopReason: snap.stopReason, wrote, documentChanged: snap.documentChanged }).credits, 0);
});

test('M6: a closing text the engine pruned away (run #13 to-do list) stores no reply, even with text after the last tool', () => {
  const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  const r = relay([
    { type: 'tool_start', toolName: 'EditTool' },
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT }, usage,
    { type: 'agent_commentary', textDelta: 'I need to fix "you/your", "crucial" and the 10% figure.' }, usage,
    { type: 'complete', fullText: '', completion: { stopReason: 'done', documentChanged: true, closingPruned: true } },
  ]);
  assert.strictEqual(r.tap.finalAssistantText(), '');
});

test('M6 reload: a typed run that changed the article stores the engine checked closing text on any stop', () => {
  const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  const r = relay([
    { type: 'tool_start', toolName: 'EditTool' },
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT }, usage,
    { type: 'agent_commentary', textDelta: 'Added the ROI section. I\'ll split it into two paragraphs.' }, usage,
    // The engine pruned "I'll split it" from its closing text.
    { type: 'complete', fullText: 'Added the ROI section.', completion: { stopReason: 'stale', documentChanged: true, finalText: 'Added the ROI section.' } },
  ]);
  assert.strictEqual(r.tap.finalAssistantText(), 'Added the ROI section.');
});

test('low pass (O1): an error ending whose voice step rewrote the article stores no reply from before it', () => {
  const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  const events = (flag) => [
    { type: 'tool_start', toolName: 'EditTool' },
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT }, usage,
    { type: 'agent_commentary', textDelta: 'I need to fix "you/your" and "crucial".' }, usage,
    { type: 'document_diff', toolName: 'EditTool', documentContent: DRAFT.replace('your', 'the') },
    { type: 'error', code: 'api_error', error: 'Provider failed', ...(flag ? { closingPruned: true } : {}) },
  ];
  assert.strictEqual(relay(events(true)).tap.finalAssistantText(), '');
  // Without the flag the text after the last tool call stays the reply.
  assert.match(relay(events(false)).tap.finalAssistantText(), /I need to fix/);
});
