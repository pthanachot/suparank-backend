'use strict';
/**
 * QA R5 p9 (review round 1): the command reply row the REAL agent handler
 * stores, end to end, with a scripted engine stream. threadReplyR5.test.js
 * mirrors the handler's convergence block; this file runs the handler itself,
 * so the wiring is pinned too: interrupted = runAborted (N2), the reverted
 * flag (S3), the engine's closing line (M3) and phase p4's clarify_timeout.
 * Harness: a slim copy of qaStressBilling.test.js (no DB, no network).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const aiController = require('../src/controllers/aiController');
const writingEngine = require('../src/services/writingEngine');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const threadService = require('../src/services/threadService');
const systemSettings = require('../src/services/systemSettingsService');
const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const { STOPPED_LINE, QUESTION_TIMEOUT_KEPT_LINE } = require('../src/services/commandRunReply');

const tick = () => new Promise((r) => setImmediate(r));

/**
 * The engine stream. `cleanEndOnAbort`: after an abort the read resolves as a
 * clean end of stream instead of rejecting, as a cancelled fetch read can
 * (B74), so streamCompleted is true although the run was stopped.
 */
function scriptedBody(script, signalRef, cleanEndOnAbort) {
  let i = 0;
  const aborted = () => !!signalRef.signal?.aborted;
  const abortError = () => { const e = new Error('This operation was aborted'); e.name = 'AbortError'; return e; };
  return {
    getReader: () => ({
      read: async () => {
        while (i < script.length) {
          const step = script[i++];
          if (step && step.fn) { step.fn(); continue; }
          if (aborted()) { if (cleanEndOnAbort) return { done: true }; throw abortError(); }
          return { done: false, value: Buffer.from(`data: ${JSON.stringify(step)}\n\n`) };
        }
        if (aborted() && !cleanEndOnAbort) throw abortError();
        return { done: true };
      },
      cancel: async () => {},
    }),
  };
}

let current = null;

async function runCommand({ commandName, script, revertIntent = false, cleanEndOnAbort = false, kind = 'agent', body: bodyOver }) {
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const captured = { appended: [], closeCb: null };
  const savedKey = process.env.INTERNAL_API_KEY;
  process.env.INTERNAL_API_KEY = 'k';
  const content = {
    _id: `c-${Math.floor(Math.random() * 1e9)}`, workspaceId: 'w1', contentNumber: 1, blocks: [],
    mode: 'chat', targetKeywords: [], articleGeneratedAt: new Date('2026-01-01'),
  };
  const real = systemSettings.getSettings();
  stub(systemSettings, 'getSettings', () => ({ ...real, disabledAgentCommands: [] }));
  stub(Content, 'findByNumber', async () => content);
  stub(Content, 'findByIdAndUpdate', async () => ({}));
  stub(Content, 'findOneAndUpdate', async () => null);
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ workspaceNumber: 1, organizationId: 'org1' }) }), lean: async () => ({ workspaceNumber: 1 }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null, select: () => ({ lean: async () => null }) }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  stub(Plan, 'findById', async () => null);
  stub(UsageTracker, 'getCount', async () => 0);
  stub(UserUsageTracker, 'getCount', async () => 0);
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'professional', config: { maxArticlesPerMonth: null, articleLimitType: 'monthly' } }));
  stub(tierService, 'incrementQuota', async () => {});
  stub(creditService, 'preDeduct', async () => ({ transactionId: 'tx1' }));
  stub(creditService, 'settle', async () => ({ refunded: 0 }));
  stub(creditService, 'refund', async () => ({ refunded: 0 }));
  stub(threadService, 'getActiveThreadStamp', async () => null);
  stub(threadService, 'getReplayPayload', async () => null);
  stub(threadService, 'getOrCreateActiveThread', async () => ({ _id: 't1' }));
  stub(threadService, 'appendMessage', async (_t, m) => { captured.appended.push(m); return { seq: captured.appended.length, threadId: 't1' }; });
  stub(threadService, 'recordTurns', async () => {});
  stub(threadService, 'maybeCompactThread', async () => {});
  stub(threadService, 'markSteersApplied', async () => {});
  for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
    stub(writingEngine, m, async () => {});
  }
  stub(writingEngine, 'createSession', async () => `sess-${content._id}`);
  stub(writingEngine, 'getEngineCapabilities', async () => ({ imageStorage: 'b2' }));
  const signalRef = {};
  stub(writingEngine, 'startAgent', async (_s, _g, _t, _m, signal) => {
    signalRef.signal = signal;
    if (revertIntent) {
      const entry = aiController.activeAgentRuns.get(content._id.toString());
      if (entry) entry.revertIntent = true;
    }
    return { body: scriptedBody(script, signalRef, cleanEndOnAbort) };
  });
  stub(writingEngine, 'sendChatMessageStream', async (_s, _p, signal) => {
    signalRef.signal = signal;
    return { body: scriptedBody(script, signalRef, cleanEndOnAbort) };
  });

  const res = {
    statusCode: 200, headersSent: false, writableEnded: false,
    status(c) { res.statusCode = c; return res; },
    json() { res.writableEnded = true; return res; },
    writeHead(c) { res.statusCode = c; res.headersSent = true; },
    write() { return true; },
    end() { res.writableEnded = true; },
  };
  const req = {
    params: { workspaceNumber: '1', contentNumber: '1' },
    workspace: { _id: 'w1', organizationId: 'org1' },
    user: { userId: 'u1' },
    body: bodyOver || { goal: 'run the command', mode: 'sequential', commandName },
    creditContext: kind === 'chat'
      ? { orgId: 'org1', workspaceId: 'w1', deductionEnabled: true, featureKey: 'aiChat', tier: 'professional', estimatedCredits: 2 }
      : { orgId: 'org1', workspaceId: 'w1', deductionEnabled: true, featureKey: 'aiAgent', tier: 'professional', estimatedCredits: 25 },
    on: (ev, cb) => { if (ev === 'close') captured.closeCb = cb; },
  };
  current = { captured, content, req };
  try {
    await (kind === 'chat' ? aiController.chat(req, res) : aiController.agent(req, res));
    await tick(); await tick();
    if (captured.stopCall) await captured.stopCall;
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
    if (savedKey === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = savedKey;
  }
  const reply = captured.appended.find((m) => m.kind === 'assistant');
  assert.ok(reply, 'the run stores an assistant row');
  return reply;
}

const U = { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } };
const DIFF = { type: 'document_diff', documentContent: '# T\n\nfixed' };
// What POST /ai/stop does without revert: abort via the registry, then the socket closes.
const stop = () => ({
  fn: () => {
    aiController.activeAgentRuns.get(current.content._id.toString())?.abort();
    current.captured.closeCb?.();
  },
});
// The real POST /ai/stop, answered once the run is settled (p9 follow-up, E7).
const userStop = () => ({
  fn: () => {
    const stopRes = {
      statusCode: 200, body: null,
      status(c) { stopRes.statusCode = c; return stopRes; },
      json(b) { stopRes.body = b; return stopRes; },
    };
    current.captured.stopRes = stopRes;
    current.captured.stopCall = aiController.stopRun({
      params: current.req.params, workspace: current.req.workspace, user: current.req.user,
      body: { sessionId: `sess-${current.content._id}` },
    }, stopRes);
    current.captured.closeCb?.();
  },
});
const TYPED = { goal: 'Update the paragraphs', mode: 'freeform' };

test('N2: a stop whose cancelled read resolves as a clean end is stored as an interrupted run', async () => {
  const row = await runCommand({ commandName: 'grammar', script: [U, DIFF, stop(), U], cleanEndOnAbort: true });
  assert.equal(row.text, 'The run ended before it finished. The AI made 1 edit.');
  assert.equal(row.meta.commandName, 'grammar');
});

test('S3: a stopped-and-reverted command row says so and carries meta.reverted', async () => {
  const row = await runCommand({
    commandName: 'grammar', revertIntent: true,
    script: [U, DIFF, { type: 'complete', completion: { stopReason: 'edits_refused', documentChanged: true, refusedEdits: 2, refusalRule: 'not_a_correction' } }],
  });
  assert.equal(row.text, STOPPED_LINE);
  assert.equal(row.meta.reverted, true);
  assert.equal(row.meta.docWrites, 0);
});

test('M3: block-lock /humanize stores the engine closing line, not an edit count', async () => {
  const SUMMARY = 'Rewrote 2 of 3 passages. 1 was left unchanged. This run rewrote only the "FAQs" section. '
    + 'The run reached its time limit before every passage was rewritten. Run the command again to continue with the rest.';
  const row = await runCommand({
    commandName: 'humanize',
    script: [U, DIFF, { type: 'complete', fullText: SUMMARY, completion: { stopReason: 'done', documentChanged: true, finalText: SUMMARY, closingSummary: SUMMARY } }],
  });
  assert.equal(row.text, SUMMARY);
});

test('phase p4 clarify_timeout after an edit: stored as a cut-short ending, edits kept', async () => {
  const row = await runCommand({
    commandName: 'research', // /faq no longer asks (QA R8 B53)
    script: [U, DIFF, { type: 'agent_commentary', textDelta: 'Should the section cover pricing?' }, { type: 'complete', completion: { stopReason: 'clarify_timeout', documentChanged: true } }],
  });
  assert.equal(row.text, QUESTION_TIMEOUT_KEPT_LINE);
});

// p9 verify V8 and V5 through the real handler and its real settlement.
const NET_ZERO_REFUSED = { type: 'complete', completion: { stopReason: 'edits_refused', documentChanged: false, refusedEdits: 2, refusalRule: 'not_a_correction' } };

test('V8: edits that cancelled out are "not charged" only when the run settles at 0', async () => {
  const free = await runCommand({ commandName: 'grammar', script: [U, DIFF, DIFF, NET_ZERO_REFUSED] });
  assert.match(free.text, /Nothing was changed and you were not charged\.$/);
  assert.equal(free.meta.documentChanged, false, 'V5: the history knows the edits cancelled out');
  // A run that bought an image is charged although its edits cancelled out.
  const bought = await runCommand({
    commandName: 'grammar',
    script: [U, { type: 'image_usage', fullText: JSON.stringify({ images: 1, model: 'img' }) }, DIFF, DIFF, NET_ZERO_REFUSED],
  });
  assert.match(bought.text, /Nothing was changed\.$/);
  assert.doesNotMatch(bought.text, /not charged/);
  // An /image run is billed per image and run.
  const image = await runCommand({ commandName: 'image', script: [U, DIFF, DIFF, NET_ZERO_REFUSED] });
  assert.doesNotMatch(image.text, /not charged/);
});

test('V5: a run whose edits landed stores documentChanged true', async () => {
  const row = await runCommand({ commandName: 'grammar', script: [U, DIFF, { type: 'complete', completion: { stopReason: 'done', documentChanged: true } }] });
  assert.equal(row.meta.documentChanged, true);
  assert.equal(row.text, 'Command complete. The AI made 1 edit.');
});

// ─── p9 follow-up round (E2E stage 2 E7, integration review N4) ─────────

test('E7: a typed run the writer stopped after an edit: kept, charged, said live and stored', async () => {
  const row = await runCommand({ script: [U, DIFF, userStop(), U], body: TYPED });
  const stopAnswer = current.captured.stopRes.body;
  assert.equal(stopAnswer.status, 'ok');
  assert.equal(stopAnswer.kept, true);
  assert.ok(stopAnswer.charged > 0, 'a run that wrote is charged');
  // p9 last round (Y5): reported speech for the model; the history builds the
  // writer's line from meta (stopped, charged).
  assert.equal(row.text, '(run summary: stopped by the writer; 1 document edit was kept)');
  assert.equal(row.meta.stopped, 'kept');
  assert.equal(row.meta.charged, stopAnswer.charged);
  assert.doesNotMatch(row.text, /interrupted/);
});

test('E7: a typed run stopped before any edit: nothing changed, not charged', async () => {
  const row = await runCommand({ script: [U, userStop(), U], body: TYPED });
  assert.deepEqual(current.captured.stopRes.body, { status: 'ok', charged: 0, kept: false });
  assert.equal(row.text, '(run summary: stopped by the writer before any document change)');
  assert.equal(row.meta.stopped, 'nothing');
  assert.equal(row.meta.charged, 0);
});

test('E7: a slash command keeps its own stopped line (unchanged)', async () => {
  const row = await runCommand({ commandName: 'grammar', script: [U, DIFF, userStop(), U] });
  assert.match(row.text, /^The run ended before it finished\./);
});

test('N4: agent and chat rows store what the run was settled at', async () => {
  const done = await runCommand({ script: [U, DIFF, { type: 'complete', completion: { stopReason: 'done', documentChanged: true } }], body: TYPED });
  assert.equal(typeof done.meta.charged, 'number');
  assert.ok(done.meta.charged > 0);
  const asked = await runCommand({ script: [U, { type: 'complete', completion: { stopReason: 'clarify_timeout', documentChanged: false } }], body: TYPED });
  assert.equal(asked.meta.charged, 0, 'nothing written: refunded');
  assert.match(asked.text, /^\(run summary: /, 'model memory unchanged; the editor shows the chip line instead');
  const chat = await runCommand({ kind: 'chat', script: [{ type: 'text_delta', textDelta: 'Fixed it.' }, U, DIFF, { type: 'complete', completion: { stopReason: 'done', documentChanged: true } }], body: { prompt: 'fix the typo' } });
  assert.equal(chat.meta.channel, 'chat');
  assert.equal(typeof chat.meta.charged, 'number');
});
