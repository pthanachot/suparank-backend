/**
 * QA Nov 2026 stress pass — credit settlement END TO END through the real
 * aiController.chat() / agent() with a mocked writing-engine SSE stream and a
 * mock LEDGER (not just "the last settle call"). Every scenario asserts the
 * three ledger invariants on top of its own expected charge:
 *
 *   I1  a reservation is closed EXACTLY ONCE (one settle or one refund, never
 *       both, never two) whenever one was opened;
 *   I2  the charge is within [0, reserved] (settle can only refund);
 *   I3  no close is attempted when nothing was reserved.
 *
 * Product rules under test (owner decisions, not relitigated here):
 *   - a run that writes nothing to the document charges 0 (chat and agent,
 *     images included);
 *   - chat is priced on the largest single-turn input (<=8K → 1, else 2);
 *   - an errored run that DID write keeps its class charge (computeSettlement).
 * No DB, no network.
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

const tick = () => new Promise((r) => setImmediate(r));

// ─── fake engine stream ─────────────────────────────────────────

/**
 * script: an array of steps. A step is
 *   - an event object  → one SSE frame
 *   - { raw: '...' }   → raw bytes (malformed lines, split frames)
 *   - { throw: Error } → reader.read() rejects (transport failure)
 *   - { fn: () => {} } → side effect between frames (close the client, abort…)
 * After the script the stream ends ({done:true}) unless a step threw.
 */
function scriptedBody(script, signalRef) {
  let i = 0;
  let cancelled = false;
  return {
    getReader: () => ({
      read: async () => {
        while (i < script.length) {
          const step = script[i++];
          if (step && step.fn) { step.fn(); continue; }
          if (step && step.throw) throw step.throw;
          // A real fetch body errors as soon as its signal aborts.
          if (signalRef.signal?.aborted) {
            const e = new Error('This operation was aborted'); e.name = 'AbortError'; throw e;
          }
          if (cancelled) return { done: true };
          const raw = step && step.raw !== undefined ? step.raw : `data: ${JSON.stringify(step)}\n\n`;
          return { done: false, value: Buffer.from(raw) };
        }
        if (signalRef.signal?.aborted) {
          const e = new Error('This operation was aborted'); e.name = 'AbortError'; throw e;
        }
        return { done: true };
      },
      cancel: async () => { cancelled = true; },
    }),
  };
}

// ─── harness ────────────────────────────────────────────────────

function makeLedger() {
  const calls = [];
  let nextId = 1;
  const txs = new Map();
  return {
    calls,
    txs,
    preDeduct: async (_org, _user, amount) => {
      const id = `tx${nextId++}`;
      txs.set(id, { reserved: amount, status: 'pending', charged: null });
      calls.push({ op: 'preDeduct', id, amount });
      return { transactionId: id };
    },
    settle: async (id, actual) => {
      calls.push({ op: 'settle', id, actual });
      const tx = txs.get(id);
      if (!tx || tx.status !== 'pending') return { refunded: 0 };
      tx.status = 'settled';
      tx.charged = Math.min(actual, tx.reserved);
      return { refunded: tx.reserved - tx.charged };
    },
    refund: async (id) => {
      calls.push({ op: 'refund', id });
      const tx = txs.get(id);
      if (!tx || tx.status !== 'pending') return { refunded: 0 };
      tx.status = 'refunded';
      tx.charged = 0;
      return { refunded: tx.reserved };
    },
  };
}

function assertLedgerInvariants(ledger, label = '') {
  const closes = ledger.calls.filter((c) => c.op === 'settle' || c.op === 'refund');
  if (ledger.txs.size === 0) {
    assert.equal(closes.length, 0, `${label} I3: closed a reservation that was never opened`);
    return;
  }
  for (const [id, tx] of ledger.txs) {
    const mine = closes.filter((c) => c.id === id);
    assert.equal(mine.length, 1, `${label} I1: tx ${id} closed ${mine.length} times (${JSON.stringify(mine)})`);
    assert.notEqual(tx.status, 'pending', `${label} I1: tx ${id} left pending`);
    const cap = Number(tx.reserved) || 0;
    assert.ok(tx.charged >= 0 && tx.charged <= cap, `${label} I2: charged ${tx.charged} of ${tx.reserved}`);
  }
}

const charged = (ledger) => {
  const [tx] = [...ledger.txs.values()];
  return tx ? tx.charged : null;
};

function makeRes() {
  const res = {
    statusCode: 200, jsonBody: null, headersSent: false, chunks: [], ended: false, writableEnded: false,
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; res.ended = true; return res; },
    writeHead(c) { res.statusCode = c; res.headersSent = true; },
    write(c) { if (res.writableEnded) throw new Error('write after end'); res.chunks.push(String(c)); },
    end() { res.ended = true; res.writableEnded = true; },
  };
  return res;
}

const sseEvents = (res) => res.chunks.join('').split('\n')
  .filter((l) => l.startsWith('data: ')).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return { unparsed: l }; } });

let current = null;

async function go(kind, {
  script = [], body = {}, content: contentOver = {}, creditContext = {}, env = {},
  quota = { tier: 'professional', limit: null, limitType: 'monthly', used: 0 },
  disabledCommands, revertIntent = false, ledgerOver = {}, startThrows = null,
} = {}) {
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const ledger = makeLedger();
  Object.assign(ledger, ledgerOver);
  const captured = { engineCalls: 0, appended: [], increments: 0, closeCb: null };
  const savedEnv = {};
  for (const [k, v] of Object.entries({ INTERNAL_API_KEY: 'k', ...env })) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const content = {
    _id: `c-${Math.floor(Math.random() * 1e9)}`, workspaceId: 'w1', contentNumber: 1, blocks: [],
    mode: 'chat', targetKeywords: [], articleGeneratedAt: new Date('2026-01-01'), ...contentOver,
  };

  if (disabledCommands) {
    const real = systemSettings.getSettings();
    stub(systemSettings, 'getSettings', () => ({ ...real, disabledAgentCommands: disabledCommands }));
  }
  stub(Content, 'findByNumber', async () => content);
  stub(Content, 'findByIdAndUpdate', async () => ({}));
  stub(Content, 'findOneAndUpdate', async (filter) => { (captured.claims ||= []).push(filter); return null; });
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ workspaceNumber: 1, organizationId: 'org1' }) }), lean: async () => ({ workspaceNumber: 1 }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null, select: () => ({ lean: async () => null }) }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  stub(Plan, 'findById', async () => null);
  stub(UsageTracker, 'getCount', async () => quota.used);
  stub(UserUsageTracker, 'getCount', async () => quota.used);
  stub(tierService, 'getOrgTierConfig', async () => ({
    tier: quota.tier, config: { maxArticlesPerMonth: quota.limit, articleLimitType: quota.limitType },
  }));
  stub(tierService, 'incrementQuota', async () => { captured.increments++; });
  stub(creditService, 'preDeduct', ledger.preDeduct);
  stub(creditService, 'settle', (...a) => ledger.settle(...a));
  stub(creditService, 'refund', (...a) => ledger.refund(...a));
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
  const startStream = (signal) => {
    captured.engineCalls++;
    signalRef.signal = signal;
    if (revertIntent) {
      const entry = aiController.activeAgentRuns.get(content._id.toString());
      if (entry) entry.revertIntent = true;
    }
    return { body: scriptedBody(script, signalRef) };
  };
  stub(writingEngine, 'sendChatMessageStream', async (_s, _p, signal, _preset, opts) => { captured.engineOpts = opts; return startStream(signal); });
  stub(writingEngine, 'startAgent', async (_s, _g, _t, _m, signal) => {
    if (startThrows) throw startThrows; // QA R9 4: the engine cannot be reached
    return startStream(signal);
  });

  const res = makeRes();
  const req = {
    params: { workspaceNumber: '1', contentNumber: '1' },
    workspace: { _id: 'w1', organizationId: 'org1' },
    user: { userId: 'u1' },
    body: kind === 'chat' ? { prompt: 'hello', ...body } : { goal: 'write it', mode: 'freeform', ...body },
    creditContext: {
      orgId: 'org1', workspaceId: 'w1', deductionEnabled: true, featureKey: kind === 'chat' ? 'aiChat' : 'aiAgent',
      tier: quota.tier, estimatedCredits: kind === 'chat' ? 2 : 10, ...creditContext,
    },
    on: (ev, cb) => { if (ev === 'close') captured.closeCb = cb; },
  };
  // Script steps (clientCloses / explicitStop) reach this run through `current`.
  current = { captured, content };
  try {
    await (kind === 'chat' ? aiController.chat(req, res) : aiController.agent(req, res));
    await tick(); await tick();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  return { res, ledger, captured, content };
}

// Late-bound side effects: the close callback / registry entry exist only once
// the handler is running, so the script steps look them up at call time on the
// run in flight (tests run sequentially within this file).
const clientCloses = () => ({ fn: () => current.captured.closeCb?.() });
const explicitStop = () => ({
  fn: () => {
    // What POST /ai/stop does: abort via the registry entry, then the socket closes.
    const entry = aiController.activeAgentRuns.get(current.content._id.toString());
    entry?.abort();
    current.captured.closeCb?.();
  },
});
// ═══ chat ═══════════════════════════════════════════════════════

const U = (input, output = 50) => ({ type: 'usage', usage: { input_tokens: input, output_tokens: output } });
const DIFF = { type: 'document_diff', patches: [{ op: 'replace' }] };
const DONE = { type: 'complete', completion: { stopReason: 'done' } };

test('chat: answer-only run (no document_diff) → refund, 0 charged', async () => {
  const { ledger } = await go('chat', { script: [U(20000), { type: 'text_delta', textDelta: 'answer' }, DONE] });
  assertLedgerInvariants(ledger, 'answer-only');
  assert.equal(charged(ledger), 0);
  assert.equal(ledger.calls.filter((c) => c.op === 'refund').length, 1);
});

test('chat: document_update / draft events are not writes → 0', async () => {
  const { ledger } = await go('chat', { script: [U(100), { type: 'document_update' }, { type: 'draft', blocks: [] }, DONE] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
});

test('chat: a write priced on the largest single turn (two 6K turns → 1; one 9K turn → 2)', async () => {
  const a = await go('chat', { script: [U(6000), DIFF, U(6000), DONE] });
  assertLedgerInvariants(a.ledger);
  assert.equal(charged(a.ledger), 1);
  const b = await go('chat', { script: [U(1000), DIFF, U(9000), DONE] });
  assertLedgerInvariants(b.ledger);
  assert.equal(charged(b.ledger), 2);
});

test('chat: exactly 8K single-turn input is still the small price', async () => {
  const { ledger } = await go('chat', { script: [U(8000), DIFF, DONE] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 1);
});

// ce10 Major 5 (owner rule): a run that could not finish is free, also after a write.
test('chat: in-band engine error AFTER a write could not finish: free; BEFORE any write is free', async () => {
  const after = await go('chat', { script: [U(100), DIFF, { type: 'error', code: 'api_error', error: 'x' }] });
  assertLedgerInvariants(after.ledger);
  assert.equal(charged(after.ledger), 0);
  const turnLimit = await go('chat', { script: [U(100), DIFF, { type: 'complete', completion: { stopReason: 'max_turns' } }] });
  assertLedgerInvariants(turnLimit.ledger);
  assert.equal(charged(turnLimit.ledger), 0);
  const before = await go('chat', { script: [U(100), { type: 'error', code: 'api_error', error: 'x' }] });
  assertLedgerInvariants(before.ledger);
  assert.equal(charged(before.ledger), 0);
});

test('chat: transport failure mid-stream after a write → full refund, SSE error, stream ended', async () => {
  const { ledger, res } = await go('chat', { script: [U(100), DIFF, { throw: new Error('socket hang up') }] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
  assert.equal(res.ended, true);
  assert.ok(sseEvents(res).some((e) => e.type === 'error'));
});

test('chat: client disconnect mid-stream → refund once, no settle, no write after end', async () => {
  const { ledger } = await go('chat', { script: [U(100), DIFF, clientCloses(), { type: 'text_delta', textDelta: 'late' }] });
  assertLedgerInvariants(ledger, 'disconnect');
  assert.equal(charged(ledger), 0);
  assert.equal(ledger.calls.filter((c) => c.op === 'settle').length, 0);
});

test('chat: malformed SSE (garbage, partial JSON, no-space data:, [DONE], CRLF) never throws or double-closes', async () => {
  const { ledger, res } = await go('chat', {
    script: [
      { raw: 'garbage line\n\n' },
      { raw: 'data: {"type":"usage","usage":{"input_tokens":\n\n' }, // truncated JSON
      { raw: 'data: [DONE]\n\n' },
      { raw: 'data:{"type":"document_diff"}\n\n' }, // no space → ignored by the tap
      { raw: 'data: not-json\n\n' },
      { raw: 'event: ping\r\ndata: {"type":"text_delta","textDelta":"ok"}\r\n\r\n' },
      { raw: ': comment\n\n' },
      DONE,
    ],
  });
  assertLedgerInvariants(ledger, 'malformed');
  assert.equal(charged(ledger), 0, 'nothing parsed as a write');
  assert.equal(res.ended, true);
});

test('chat: a document_diff frame split across chunks is still counted (CRLF too)', async () => {
  const { ledger } = await go('chat', {
    script: [
      { raw: 'data: {"type":"usage","usage":{"input_tokens":9500,' },
      { raw: '"output_tokens":5}}\r\n\r\ndata: {"type":"docu' },
      { raw: 'ment_diff","patches":[]}\r\n\r\n' },
      DONE,
    ],
  });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 2, 'diff seen across the split, priced on the 9.5K turn');
});

test('chat: settle/refund that REJECT never escape as unhandled rejections and are not retried', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const failing = makeLedger();
    const { ledger } = await go('chat', {
      script: [U(100), DIFF, DONE],
      ledgerOver: {
        settle: async (id, actual) => { failing.calls.push({ op: 'settle', id, actual }); throw new Error('db down'); },
      },
    });
    await tick();
    assert.equal(unhandled.length, 0);
    assert.equal(ledger.calls.filter((c) => c.op === 'refund').length, 0, 'no fallback refund after a failed settle (the orphan sweep owns it)');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('chat: deduction disabled → no ledger traffic at all', async () => {
  const { ledger } = await go('chat', { script: [U(100), DIFF, DONE], creditContext: { deductionEnabled: false } });
  assertLedgerInvariants(ledger);
  assert.equal(ledger.calls.length, 0);
});

test('chat: estimatedCredits missing → nothing reserved → refunded, never settled above 0', async () => {
  const { ledger } = await go('chat', { script: [U(100), DIFF, DONE], creditContext: { estimatedCredits: undefined } });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
});

test('chat replyOnly: forwarded only when strictly true; a stray diff bills 0', async () => {
  const on = await go('chat', { body: { replyOnly: true }, script: [U(100), DIFF, DONE] });
  assert.deepEqual(on.captured.engineOpts, { replyOnly: true });
  assertLedgerInvariants(on.ledger);
  assert.equal(charged(on.ledger), 0);
  for (const v of [false, 'true', 1, null, undefined]) {
    const off = await go('chat', { body: { replyOnly: v }, script: [U(100), DIFF, DONE] });
    assert.deepEqual(off.captured.engineOpts, { replyOnly: false }, `replyOnly=${JSON.stringify(v)}`);
    assert.equal(charged(off.ledger), 1, `replyOnly=${JSON.stringify(v)} is a normal turn`);
  }
});

test('chat: context_unavailable warning precedes the engine stream; run still billed by its writes', async () => {
  const { res, ledger } = await go('chat', { env: { INTERNAL_API_KEY: undefined }, script: [U(100), DIFF, DONE] });
  const ev = sseEvents(res);
  assert.equal(ev[0].type, 'warning');
  assert.equal(ev[0].code, 'context_unavailable');
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 1);
});

test('chat: plan mode with CFS down → one SSE error, stream closed, no reservation opened', async () => {
  const { res, ledger, captured } = await go('chat', { content: { mode: 'plan' }, env: { INTERNAL_API_KEY: undefined } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.ended, true);
  const ev = sseEvents(res);
  assert.deepEqual(ev.map((e) => [e.type, e.code]), [['error', 'context_unavailable']]);
  assert.equal(captured.engineCalls, 0);
  assertLedgerInvariants(ledger);
  assert.equal(ledger.calls.length, 0);
});

// ═══ agent ══════════════════════════════════════════════════════

test('agent: freeform answer-only (no write) → 0', async () => {
  const { ledger } = await go('agent', { script: [U(100), { type: 'agent_commentary', textDelta: 'thinking' }, DONE] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
});

test('agent: a run that wrote settles at the flat reservation', async () => {
  const { ledger } = await go('agent', { script: [U(100), DIFF, DONE], creditContext: { estimatedCredits: 10 } });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 10);
});

// ce10 Major 5 (owner rule): a run that could not finish is free, also after a write.
test('agent: in-band error after a write could not finish: free; before any write → 0', async () => {
  const after = await go('agent', { script: [U(100), DIFF, { type: 'error', code: 'token_budget', error: 'cap' }] });
  assertLedgerInvariants(after.ledger);
  assert.equal(charged(after.ledger), 0);
  const before = await go('agent', { script: [U(100), { type: 'error', code: 'api_error', error: 'x' }] });
  assertLedgerInvariants(before.ledger);
  assert.equal(charged(before.ledger), 0);
});

test('agent: transport failure after a write (non-image) → full refund, registry freed', async () => {
  const { ledger, content } = await go('agent', { script: [U(100), DIFF, { throw: new Error('ECONNRESET') }] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
  assert.equal(aiController.activeAgentRuns.has(content._id.toString()), false);
});

test('agent: stop-and-revert where the stream completes after a write → inlineAction price', async () => {
  const { ledger } = await go('agent', { script: [U(100), DIFF, DONE], revertIntent: true, creditContext: { estimatedCredits: 10 } });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 2);
});

test('agent: explicit stop (abort) after a write without revert keeps the charge; without a write is free', async () => {
  const wrote = await go('agent', { script: [U(100), DIFF, explicitStop(), U(1)] });
  assertLedgerInvariants(wrote.ledger, 'stop after write');
  assert.equal(charged(wrote.ledger), 10);
  const idle = await go('agent', { script: [U(100), explicitStop(), U(1)] });
  assertLedgerInvariants(idle.ledger, 'stop before write');
  assert.equal(charged(idle.ledger), 0);
});

// Pinned as CURRENT behaviour, flagged in the QA report: an explicit
// stop-and-revert that ABORTS the stream after a write is refunded in full
// (abort path, pre-existing on main), while the same revert landing as the
// stream completes is charged inlineAction (computeSettlement rule 5). A client
// can therefore keep a streamed article for 0 by firing stop-revert after the
// last document_diff. Changing it is a pricing decision, not a bug fix.
test('agent: stop-and-revert that aborts the stream after a write → full refund (pre-existing loophole)', async () => {
  const revertAndStop = {
    fn: () => {
      const entry = aiController.activeAgentRuns.get(current.content._id.toString());
      entry.revertIntent = true;
      entry.abort();
      current.captured.closeCb?.();
    },
  };
  const { ledger } = await go('agent', { script: [U(100), DIFF, revertAndStop, U(1)] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
});

test('agent: passive client detach keeps draining and settles once at the end', async () => {
  const { ledger, res } = await go('agent', { script: [U(100), clientCloses(), DIFF, DONE] });
  assertLedgerInvariants(ledger, 'detach');
  assert.equal(charged(ledger), 10, 'the run finished server-side and wrote');
  assert.equal(res.chunks.some((c) => c.includes('document_diff')), false, 'nothing forwarded after the detach');
});

const IMAGE = { body: { goal: 'illustrate', mode: 'sequential', commandName: 'image' }, disabledCommands: [], creditContext: { estimatedCredits: 42 } };
const imageUsage = (n) => ({ type: 'image_usage', fullText: JSON.stringify({ images: n, model: 'm' }) });

test('agent /image: wrote with 2 images → base + 2 images; no write → 0 even with images bought', async () => {
  const wrote = await go('agent', { ...IMAGE, script: [U(100), imageUsage(2), DIFF, DONE] });
  assertLedgerInvariants(wrote.ledger);
  assert.equal(charged(wrote.ledger), 2 + 2 * 10);
  const none = await go('agent', { ...IMAGE, script: [U(100), imageUsage(3), DONE] });
  assertLedgerInvariants(none.ledger);
  assert.equal(charged(none.ledger), 0);
});

test('agent /image: transport failure after write+images → images kept; without a write → refund', async () => {
  const wrote = await go('agent', { ...IMAGE, script: [U(100), imageUsage(1), DIFF, { throw: new Error('boom') }] });
  assertLedgerInvariants(wrote.ledger);
  assert.equal(charged(wrote.ledger), 12);
  const none = await go('agent', { ...IMAGE, script: [U(100), imageUsage(1), { throw: new Error('boom') }] });
  assertLedgerInvariants(none.ledger);
  assert.equal(charged(none.ledger), 0);
});

test('agent /image: revert after a write with images bought → still pays for the images', async () => {
  const { ledger } = await go('agent', { ...IMAGE, script: [U(100), imageUsage(2), DIFF, DONE], revertIntent: true });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 22);
});

test('agent: context_unavailable warning is sent right after session_init', async () => {
  const { res, ledger } = await go('agent', { env: { INTERNAL_API_KEY: undefined }, script: [U(100), DONE] });
  const ev = sseEvents(res);
  assert.equal(ev[0].type, 'session_init');
  assert.equal(ev[1].type, 'warning');
  assert.equal(ev[1].code, 'context_unavailable');
  assertLedgerInvariants(ledger);
});

test('agent: plan mode with CFS down → SSE error, closed, nothing reserved, and the document is not left busy', async () => {
  const first = await go('agent', { content: { mode: 'plan' }, env: { INTERNAL_API_KEY: undefined } });
  assert.equal(first.res.ended, true);
  assert.deepEqual(sseEvents(first.res).map((e) => [e.type, e.code]), [['error', 'context_unavailable']]);
  assertLedgerInvariants(first.ledger);
  assert.equal(first.ledger.calls.length, 0);
  assert.equal(aiController.activeAgentRuns.has(first.content._id.toString()), false, 'registry slot released');
});

test('agent: a settle that rejects is contained (no unhandled rejection, no second close)', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { ledger } = await go('agent', {
      script: [U(100), DIFF, DONE],
      ledgerOver: { settle: async () => { throw new Error('db down'); } },
    });
    await tick();
    assert.equal(unhandled.length, 0);
    assert.equal(ledger.calls.filter((c) => c.op === 'refund').length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('agent: a late/duplicate settle on a closed reservation is a ledger no-op (no double refund)', async () => {
  const { ledger } = await go('agent', { script: [U(100), DIFF, DONE] });
  const [id] = [...ledger.txs.keys()];
  // e.g. the orphan sweep or a second handler path firing after the close.
  await creditServiceShape(ledger).refund(id);
  await creditServiceShape(ledger).settle(id, 0);
  assert.equal(ledger.txs.get(id).charged, 10, 'the first close stands');
});

function creditServiceShape(ledger) { return { settle: ledger.settle, refund: ledger.refund }; }

// ═══ QA B24 follow-up: uncounted drafts written by chat / freeform ═════
// A never-analyzed draft (articleQuotaState 'pending') must pass the article
// limit before a run that can write it, and count its slot only when the run
// actually wrote. replyOnly chat and counted docs are never gated.

const PENDING = {
  articleQuotaState: 'pending',
  articleQuotaCtx: { orgId: 'org1', userId: 'u1', isUserLevel: true, orgCounted: true, lifetime: true, quotaSource: 'free' },
  articleGeneratedAt: undefined,
};
const FREE_AT_LIMIT = { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 };
const FREE_UNDER = { tier: 'free', limit: 3, limitType: 'lifetime', used: 1 };
const slotClaims = (captured) => (captured.claims || []).filter((f) => f && f.articleQuotaState === 'pending');

test('B24: chat on a pending draft at the limit → 429, no engine call, nothing reserved', async () => {
  const { res, ledger, captured } = await go('chat', { content: PENDING, quota: FREE_AT_LIMIT, script: [DIFF, DONE] });
  assert.equal(res.statusCode, 429);
  assert.equal(res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
  assert.equal(captured.engineCalls, 0);
  assert.equal(ledger.txs.size, 0);
});

test('B24: replyOnly chat on a pending draft at the limit is allowed (it cannot write)', async () => {
  const { res, captured } = await go('chat', { content: PENDING, quota: FREE_AT_LIMIT, body: { replyOnly: true }, script: [DONE] });
  assert.equal(res.statusCode, 200);
  assert.equal(captured.engineCalls, 1);
  assert.equal(slotClaims(captured).length, 0);
});

test('B24: chat that writes a pending draft under the limit claims the slot once', async () => {
  const { res, captured } = await go('chat', { content: PENDING, quota: FREE_UNDER, script: [U(100), DIFF, DONE] });
  assert.equal(res.statusCode, 200);
  assert.equal(slotClaims(captured).length, 1);
});

test('B24: chat that only answers a pending draft does not claim', async () => {
  const { captured } = await go('chat', { content: PENDING, quota: FREE_UNDER, script: [U(100), { type: 'text_delta', textDelta: 'hi' }, DONE] });
  assert.equal(slotClaims(captured).length, 0);
});

test('B24: chat on a COUNTED doc at the limit is not gated', async () => {
  const { res, captured } = await go('chat', { content: { articleQuotaState: 'counted' }, quota: FREE_AT_LIMIT, script: [DIFF, DONE] });
  assert.equal(res.statusCode, 200);
  assert.equal(slotClaims(captured).length, 0);
});

test('B24: chat on a legacy doc (no quota state) at the limit is not gated', async () => {
  const { res } = await go('chat', { quota: FREE_AT_LIMIT, script: [DIFF, DONE] });
  assert.equal(res.statusCode, 200);
});

test('B24: freeform agent on a pending draft at the limit → 429 and the registry slot is freed', async () => {
  const { res, captured, content } = await go('agent', { content: PENDING, quota: FREE_AT_LIMIT, script: [DIFF, DONE] });
  assert.equal(res.statusCode, 429);
  assert.equal(captured.engineCalls, 0);
  assert.equal(aiController.activeAgentRuns.has(content._id.toString()), false);
});

test('B24: freeform agent that writes a pending draft under the limit claims the slot', async () => {
  const { res, captured } = await go('agent', { content: PENDING, quota: FREE_UNDER, script: [U(100), DIFF, DONE] });
  assert.equal(res.statusCode, 200);
  assert.ok(slotClaims(captured).length >= 1);
});

test('B24: freeform agent that writes nothing on a pending draft does not claim', async () => {
  const { captured } = await go('agent', { content: PENDING, quota: FREE_UNDER, script: [U(100), DONE] });
  assert.equal(slotClaims(captured).length, 0);
});

// ═══ QA round 4 (B74, B81, B54): run outcome, net change, deliverable ═══
// Through the real agent handler with an in-memory run ledger. Exact credit
// numbers: a full-document command reserves 25, the small edit fee is 2.

const aiRunLedger = require('../src/services/aiRunLedger');

const REVIEW = {
  body: { goal: 'humanize it', mode: 'sequential', commandName: 'humanize', outcomeAck: true },
  disabledCommands: [], creditContext: { estimatedCredits: 25 },
};
const runIdOf = (res) => sseEvents(res).find((e) => e.type === 'session_init')?.runId;
const closesOf = (ledger) => ledger.calls.filter((c) => c.op === 'settle' || c.op === 'refund');

/** Run `fn` with an in-memory run ledger whose settles land on the run's mock credit ledger. */
async function withRunLedger(fn) {
  const store = aiRunLedger.memoryStore();
  const box = { ledger: null };
  aiRunLedger._setStore(store);
  aiRunLedger._setCreditService({ settle: (...a) => box.ledger.settle(...a), refund: (...a) => box.ledger.refund(...a) });
  try {
    await fn(store, box);
  } finally {
    aiRunLedger._setStore(null);
    aiRunLedger._setCreditService(null);
  }
}
const report = (store, runId, outcome, over = {}) => aiRunLedger.recordOutcome({
  runId, outcome, userId: 'u1', contentId: store.rows.find((r) => r.runId === runId)?.contentId, ...over,
});

test('B74: session_init carries the runId the outcome is reported against', async () => {
  const { res } = await go('agent', { script: [U(100), DIFF, DONE] });
  assert.match(runIdOf(res), /^[0-9a-f-]{36}$/);
});

test('B74: old frontend (no outcomeAck) on a full-document command settles 25 at stream end, exactly as before', async () => {
  await withRunLedger(async (store) => {
    const { ledger, res } = await go('agent', { ...REVIEW, body: { ...REVIEW.body, outcomeAck: undefined }, script: [U(100), DIFF, DONE] });
    assertLedgerInvariants(ledger);
    assert.equal(charged(ledger), 25);
    assert.equal(store.rows.find((r) => r.runId === runIdOf(res)).holdState, '', 'nothing held');
  });
});

test('B74: review run holds the reservation; outcome discarded settles the small fee 2 (was 25), once', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, DONE] });
    box.ledger = ledger;
    const runId = runIdOf(res);
    assert.equal(closesOf(ledger).length, 0, 'not settled at stream end');
    assert.equal([...ledger.txs.values()][0].status, 'pending');

    const r = await report(store, runId, 'discarded');
    assert.deepEqual({ ok: r.ok, recorded: r.recorded, charged: r.charged, fee: r.fee, full: r.full, reduced: r.reduced },
      { ok: true, recorded: true, charged: 2, fee: 2, full: 25, reduced: true });
    assertLedgerInvariants(ledger, 'discarded');
    assert.equal(charged(ledger), 2);

    // Idempotent: a repeat, or a different outcome, changes nothing.
    const again = await report(store, runId, 'discarded');
    assert.equal(again.recorded, false);
    assert.equal(again.charged, 2);
    const flip = await report(store, runId, 'applied');
    assert.equal(flip.recorded, false);
    assert.equal(flip.outcome, 'discarded');
    assert.equal(closesOf(ledger).length, 1, 'still exactly one close');
    assert.equal(charged(ledger), 2);
  });
});

test('B74: outcome save_failed and stopped also settle the small fee 2', async () => {
  for (const outcome of ['save_failed', 'stopped']) {
    await withRunLedger(async (store, box) => {
      const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, DONE] });
      box.ledger = ledger;
      const r = await report(store, runIdOf(res), outcome);
      assert.equal(r.charged, 2, outcome);
      assertLedgerInvariants(ledger, outcome);
      assert.equal(charged(ledger), 2, outcome);
    });
  }
});

test('B74: outcome applied settles the full 25', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, DONE] });
    box.ledger = ledger;
    const r = await report(store, runIdOf(res), 'applied');
    assert.equal(r.charged, 25);
    assert.equal(r.reduced, false);
    assertLedgerInvariants(ledger);
    assert.equal(charged(ledger), 25);
  });
});

test('B74: no outcome before the hold times out settles the full 25; a late discard cannot refund it', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, DONE] });
    box.ledger = ledger;
    const runId = runIdOf(res);
    const exp = await aiRunLedger.expireHold(runId);
    assert.deepEqual(exp, { settled: true, credits: 25 });
    assert.equal(charged(ledger), 25);
    assert.deepEqual(await aiRunLedger.expireHold(runId), { settled: false }, 'second expiry is a no-op');
    const late = await report(store, runId, 'discarded');
    assert.equal(late.recorded, true, 'the outcome is still recorded for the banner');
    assert.equal(late.charged, 25);
    assert.equal(late.reduced, false);
    assertLedgerInvariants(ledger, 'timeout');
    assert.equal(charged(ledger), 25);
  });
});

test('B74: a review run that wrote nothing is still 0 and holds nothing', async () => {
  await withRunLedger(async (store) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DONE] });
    assertLedgerInvariants(ledger);
    assert.equal(charged(ledger), 0);
    assert.equal(store.rows.find((r) => r.runId === runIdOf(res)).holdState, '');
  });
});

// QA R5 E1 (lead review): the detach is real now, and a detached review run is
// held like an attached one. The reopened editor's catch-up reports the
// outcome; this pinned "settles 25 at once", which never happened in
// production (the close listener never fired, so every review run was held).
test('B74: a detached review run is held as before (the reopened editor reports): not settled at stream end; a discard settles the small fee', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), clientCloses(), DIFF, DONE] });
    box.ledger = ledger;
    assert.equal(closesOf(ledger).length, 0, 'not settled at stream end');
    assert.equal(store.rows.find((r) => r.runId === runIdOf(res)).holdState, 'held');
    const r = await report(store, runIdOf(res), 'discarded');
    assert.equal(r.charged, 2);
    assertLedgerInvariants(ledger, 'detached discard');
    assert.equal(charged(ledger), 2);
  });
});

test('B74: only fullDocPass is held; a small-class review run settles at stream end', async () => {
  await withRunLedger(async () => {
    const { ledger } = await go('agent', {
      body: { goal: 'fix grammar', mode: 'sequential', commandName: 'grammar', outcomeAck: true },
      disabledCommands: [], creditContext: { estimatedCredits: 2 }, script: [U(100), DIFF, DONE],
    });
    assertLedgerInvariants(ledger);
    assert.equal(charged(ledger), 2);
  });
});

const stopWithDiscard = () => ({
  fn: () => {
    // What POST /ai/stop { discard: true } does on the instance that holds the run.
    const entry = aiController.activeAgentRuns.get(current.content._id.toString());
    entry.userStopped = true;
    entry.discardIntent = true;
    entry.abort();
    current.captured.closeCb?.();
  },
});

test('B74: Stop on a review run after a write settles the small fee 2 (was 25) and restores the engine copy', async () => {
  await withRunLedger(async (store) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, stopWithDiscard(), U(1)] });
    assertLedgerInvariants(ledger, 'stop+discard');
    assert.equal(charged(ledger), 2);
    const row = store.rows.find((r) => r.runId === runIdOf(res));
    assert.equal(row.status, 'ended');
    assert.equal(row.aborted, true);
    assert.equal(row.userStopped, true);
    assert.equal(aiRunLedger.shouldOfferCatchUp({ source: 'agent', aborted: row.aborted, docWrites: 1, userStopped: row.userStopped, outcome: row.outcome }), false);
  });
});

test('B74: Stop with discard before any write is still free (0)', async () => {
  await withRunLedger(async () => {
    const { ledger } = await go('agent', { ...REVIEW, script: [U(100), stopWithDiscard(), U(1)] });
    assertLedgerInvariants(ledger);
    assert.equal(charged(ledger), 0);
  });
});

test('B74: discard is NOT honoured on a run that applies edits live (freeform keeps its charge), nor without outcomeAck', async () => {
  await withRunLedger(async () => {
    const free = await go('agent', { script: [U(100), DIFF, stopWithDiscard(), U(1)] });
    assertLedgerInvariants(free.ledger);
    assert.equal(charged(free.ledger), 10, 'freeform: unchanged');
    const old = await go('agent', { ...REVIEW, body: { ...REVIEW.body, outcomeAck: undefined }, script: [U(100), DIFF, stopWithDiscard(), U(1)] });
    assertLedgerInvariants(old.ledger);
    assert.equal(charged(old.ledger), 25, 'no opt-in: unchanged');
  });
});

test('B74: a stop recorded durably (it never reached this process) is honoured at stream end: fee 2, never offered again', async () => {
  await withRunLedger(async (store) => {
    // The stop lands in the run record while the stream is finishing.
    const durableStop = { fn: () => { const row = store.rows[store.rows.length - 1]; row.stopRequestedAt = new Date(); row.stopDiscard = true; row.userStopped = true; } };
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, durableStop, DONE] });
    assertLedgerInvariants(ledger, 'durable stop');
    assert.equal(charged(ledger), 2);
    const row = store.rows.find((r) => r.runId === runIdOf(res));
    assert.equal(row.userStopped, true);
    assert.equal(row.holdState, '', 'nothing left held');
  });
});

test('B74: requestStop marks a running run for abort and flags a finished one as user-stopped', async () => {
  await withRunLedger(async (store) => {
    await aiRunLedger.startRun({ runId: 'run-aaaa-1', contentId: 'c9', userId: 'u1', sessionId: 's9', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
    assert.equal(await aiRunLedger.requestStop({ contentId: 'c9', sessionId: 's9', discard: true }), 'requested');
    assert.deepEqual(await aiRunLedger.readStopRequest('run-aaaa-1'), { discard: true });
    await aiRunLedger.endRun('run-aaaa-1', { aborted: false });
    assert.equal(await aiRunLedger.requestStop({ contentId: 'c9', sessionId: 's9' }), 'marked');
    assert.equal(store.rows[0].userStopped, true);
    assert.equal(await aiRunLedger.requestStop({ contentId: 'c9', sessionId: 'other' }), 'none');
  });
});

test('B74: an outcome is refused for another user, another article, an unknown run, a bad value, or after the window', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, DONE] });
    box.ledger = ledger;
    const runId = runIdOf(res);
    const contentId = store.rows[0].contentId;
    const codes = async (over) => { const r = await aiRunLedger.recordOutcome({ runId, outcome: 'discarded', userId: 'u1', contentId, ...over }); return [r.status, r.code]; };
    assert.deepEqual(await codes({ userId: 'someone-else' }), [403, 'NOT_RUN_OWNER']);
    assert.deepEqual(await codes({ contentId: 'another-article' }), [404, 'RUN_NOT_FOUND']);
    assert.deepEqual(await codes({ runId: 'no-such-run' }), [404, 'RUN_NOT_FOUND']);
    assert.deepEqual(await codes({ outcome: 'free_please' }), [400, 'INVALID_OUTCOME']);
    assert.deepEqual(await codes({ now: Date.now() + aiRunLedger.OUTCOME_WINDOW_MS + 60_000 }), [409, 'OUTCOME_WINDOW_CLOSED']);
    assert.equal(closesOf(ledger).length, 0, 'no refused report touched the reservation');
    await aiRunLedger.expireHold(runId); // close it so nothing is left pending
    assert.equal(charged(ledger), 25);
  });
});

test('B74: the catch-up banner is offered only for an unreported, unstopped, completed run that wrote', () => {
  const base = { source: 'agent', aborted: false, docWrites: 3, outcome: '', userStopped: false };
  assert.equal(aiRunLedger.shouldOfferCatchUp(base), true);
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, outcome: 'applied' }), false, 'already applied');
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, outcome: 'discarded' }), false);
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, outcome: 'stopped' }), false);
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, userStopped: true }), false, 'stop landed late');
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, aborted: true }), false);
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, docWrites: 0 }), false);
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...base, source: 'chat' }), false);
  assert.equal(aiRunLedger.shouldOfferCatchUp(null), false);
});

const DONE_NET = (changed) => ({ type: 'complete', completion: { stopReason: 'done', documentChanged: changed } });
const GRAMMAR = { body: { goal: 'proofread', mode: 'sequential', commandName: 'grammar' }, disabledCommands: [], creditContext: { estimatedCredits: 2 } };

test('B81: /grammar whose edits net out to no change charges 0 (was 2); a net change still charges 2', async () => {
  const zero = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, DIFF, DONE_NET(false)] });
  assertLedgerInvariants(zero.ledger);
  assert.equal(charged(zero.ledger), 0);
  const changed = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, DONE_NET(true)] });
  assertLedgerInvariants(changed.ledger);
  assert.equal(charged(changed.ledger), 2);
  const silent = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, DONE] });
  assert.equal(charged(silent.ledger), 2, 'an engine that does not report the flag bills as before');
});

test('B81: a write after the net verdict (image pass) overrides documentChanged=false', async () => {
  const { ledger } = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, DONE_NET(false), DIFF] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 2);
});

test('B81: chat turn whose edits net out to no change charges 0 (was 1)', async () => {
  const { ledger } = await go('chat', { script: [U(100), DIFF, DONE_NET(false)] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 0);
});

const EXT = { body: { goal: 'add links', mode: 'sequential', commandName: 'external-link' }, disabledCommands: [], creditContext: { estimatedCredits: 25 } };
const diffDoc = (md) => ({ type: 'document_diff', patches: [{ op: 'replace' }], documentContent: md });

test('B54: /external-link that changed the text but added no new link settles the small fee 2 (was 25)', async () => {
  const { ledger } = await go('agent', { ...EXT, script: [U(100), diffDoc('Reworded sentence about Google guidance.'), DONE_NET(true)] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 2);
});

test('B54: /external-link that added a new external link keeps the full 25; unknown document keeps 25', async () => {
  const added = await go('agent', { ...EXT, script: [U(100), diffDoc('See [the guide](https://example.org/guide) for more.'), DONE_NET(true)] });
  assertLedgerInvariants(added.ledger);
  assert.equal(charged(added.ledger), 25);
  const unknown = await go('agent', { ...EXT, script: [U(100), DIFF, DONE_NET(true)] });
  assertLedgerInvariants(unknown.ledger);
  assert.equal(charged(unknown.ledger), 25, 'no document text streamed: the rule does not fire');
});

test('B54: the deliverable rule is per command; /humanize with no links is not judged by it', async () => {
  const { ledger } = await go('agent', { ...REVIEW, body: { ...REVIEW.body, outcomeAck: undefined }, script: [U(100), diffDoc('No links here.'), DONE_NET(true)] });
  assertLedgerInvariants(ledger);
  assert.equal(charged(ledger), 25);
});

// ═══ QA round 4 REVIEW: abuse cap, save-landed, restart recovery, races ═══

const heldRun = async (store, box) => {
  const { ledger, res } = await go('agent', { ...REVIEW, script: [U(100), DIFF, DONE] });
  box.ledger = ledger;
  return { ledger, runId: runIdOf(res), row: store.rows.find((r) => r.runId === runIdOf(res)) };
};

test('REVIEW abuse: the reduced charge is capped at 8 per user per rolling day; the 9th discard settles the full 25', async () => {
  assert.equal(aiRunLedger.reducedPerDay(), 8);
  await withRunLedger(async (store, box) => {
    const paid = [];
    for (let i = 0; i < 8; i++) {
      const { ledger, runId } = await heldRun(store, box);
      const r = await report(store, runId, 'discarded');
      assert.equal(r.reduced, true, 'discard ' + (i + 1));
      assertLedgerInvariants(ledger, 'discard ' + (i + 1));
      paid.push(charged(ledger));
    }
    assert.deepEqual(paid, [2, 2, 2, 2, 2, 2, 2, 2]);

    const ninth = await heldRun(store, box);
    const r9 = await report(store, ninth.runId, 'discarded');
    assert.deepEqual({ recorded: r9.recorded, outcome: r9.outcome, charged: r9.charged, reduced: r9.reduced, limited: r9.limited, note: r9.note },
      { recorded: true, outcome: 'discarded', charged: 25, reduced: false, limited: true, note: 'daily_limit' });
    assert.equal(r9.message, aiRunLedger.LIMIT_MESSAGE);
    assert.ok(!r9.message.includes('\u2014'), 'no em dash in user copy');
    assertLedgerInvariants(ninth.ledger, 'ninth');
    assert.equal(charged(ninth.ledger), 25);
    assert.equal(store.rows.filter((x) => x.reduced).length, 8, 'the refused run does not hold a slot');
    // A repeat of the refused report says the same thing and settles nothing more.
    const again = await report(store, ninth.runId, 'discarded');
    assert.equal(again.recorded, false);
    assert.equal(again.limited, true);
    assert.equal(closesOf(ninth.ledger).length, 1);

    // Stop on a streaming review run shares the counter: 25, what a plain Stop cost before.
    const stopped = await go('agent', { ...REVIEW, script: [U(100), DIFF, stopWithDiscard(), U(1)] });
    assertLedgerInvariants(stopped.ledger, 'stop over the cap');
    assert.equal(charged(stopped.ledger), 25);

    // Another user is not affected.
    const other = await heldRun(store, box);
    other.row.userId = 'u2';
    const ro = await aiRunLedger.recordOutcome({ runId: other.runId, outcome: 'discarded', userId: 'u2', contentId: other.row.contentId });
    assert.equal(ro.charged, 2);

    // Rolling window: a reduced settlement older than 24 hours frees a slot.
    store.rows.find((x) => x.reduced && x.userId === 'u1').reducedAt = new Date(Date.now() - aiRunLedger.REDUCED_WINDOW_MS - 60_000);
    const next = await heldRun(store, box);
    const rn = await report(store, next.runId, 'discarded');
    assert.equal(rn.charged, 2);
    assert.equal(charged(next.ledger), 2);
  });
});

test('REVIEW abuse: the cap is configurable; 0 turns the reduced charge off; applied never uses a slot', async () => {
  await withRunLedger(async (store, box) => {
    process.env.AI_REDUCED_SETTLEMENTS_PER_DAY = '1';
    try {
      const a = await heldRun(store, box);
      assert.equal((await report(store, a.runId, 'applied')).charged, 25);
      assert.equal(store.rows.filter((x) => x.reduced).length, 0);
      const b = await heldRun(store, box);
      assert.equal((await report(store, b.runId, 'save_failed')).charged, 2);
      const c = await heldRun(store, box);
      assert.equal((await report(store, c.runId, 'stopped')).charged, 25);
      process.env.AI_REDUCED_SETTLEMENTS_PER_DAY = '0';
      store.rows.length = 0;
      const d = await heldRun(store, box);
      assert.equal((await report(store, d.runId, 'discarded')).charged, 25);
      assertLedgerInvariants(d.ledger);
    } finally {
      delete process.env.AI_REDUCED_SETTLEMENTS_PER_DAY;
    }
  });
});

test('REVIEW abuse: once the owner save of the changed body landed, a later discarded or save_failed settles the full 25', async () => {
  for (const outcome of ['discarded', 'save_failed', 'stopped']) {
    await withRunLedger(async (store, box) => {
      const { ledger, runId } = await heldRun(store, box);
      await aiRunLedger.noteOwnerSave(runId);
      const r = await report(store, runId, outcome);
      assert.deepEqual({ charged: r.charged, reduced: r.reduced, note: r.note, limited: r.limited },
        { charged: 25, reduced: false, note: 'save_landed', limited: false }, outcome);
      assert.equal(r.message, aiRunLedger.SAVED_MESSAGE);
      assertLedgerInvariants(ledger, outcome);
      assert.equal(charged(ledger), 25, outcome);
      assert.equal(store.rows.filter((x) => x.reduced).length, 0, 'no slot used');
    });
  }
});

test('REVIEW hold: outcome, a second outcome and the timeout racing each other close the reservation exactly once', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, runId } = await heldRun(store, box);
    const results = await Promise.all([
      report(store, runId, 'discarded'), report(store, runId, 'applied'), report(store, runId, 'discarded'),
      aiRunLedger.expireHold(runId),
    ]);
    assert.equal(closesOf(ledger).length, 1, JSON.stringify(ledger.calls));
    assertLedgerInvariants(ledger, 'race');
    assert.equal(results.slice(0, 3).filter((r) => r.recorded).length, 1, 'exactly one report is recorded');
    assert.ok([2, 25].includes(charged(ledger)));
  });
});

test('REVIEW restart: a hold whose timer died is settled from the durable row, never left for a blanket refund', async () => {
  const stale = (row) => { row.holdUntil = new Date(Date.now() - aiRunLedger.RECOVERY_MARGIN_MS - 1000); };
  await withRunLedger(async (store, box) => {
    // Not stale yet: the live timer owns it.
    const live = await heldRun(store, box);
    assert.deepEqual(await aiRunLedger.recoverHolds(), { scanned: 0, full: 0, reduced: 0, refunded: 0 });
    assert.equal(closesOf(live.ledger).length, 0);
    // The owner's changed body was saved after the run: full price.
    stale(live.row);
    await aiRunLedger.noteOwnerSave(live.runId);
    assert.deepEqual(await aiRunLedger.recoverHolds(), { scanned: 1, full: 1, reduced: 0, refunded: 0 });
    assertLedgerInvariants(live.ledger, 'recovered saved');
    assert.equal(charged(live.ledger), 25);
    assert.deepEqual(await aiRunLedger.recoverHolds(), { scanned: 0, full: 0, reduced: 0, refunded: 0 }, 'idempotent');
    assert.deepEqual(await aiRunLedger.expireHold(live.runId), { settled: false });
    assert.equal(closesOf(live.ledger).length, 1);
  });
  await withRunLedger(async (store, box) => {
    // No outcome and no save seen: refunded (our outage may have lost the report).
    const lost = await heldRun(store, box);
    stale(lost.row);
    assert.deepEqual(await aiRunLedger.recoverHolds(), { scanned: 1, full: 0, reduced: 0, refunded: 1 });
    assertLedgerInvariants(lost.ledger, 'recovered refund');
    assert.equal(charged(lost.ledger), 0);
    assert.equal(lost.row.settleNote, 'recovery_refund');
    // A report after the recovery records the outcome and moves no credits.
    const late = await report(store, lost.runId, 'applied');
    assert.equal(late.recorded, true);
    assert.equal(closesOf(lost.ledger).length, 1);
  });
  await withRunLedger(async (store, box) => {
    // The process died between recording the outcome and settling it.
    const applied = await heldRun(store, box);
    applied.row.outcome = 'applied'; stale(applied.row);
    assert.deepEqual(await aiRunLedger.recoverHolds(), { scanned: 1, full: 1, reduced: 0, refunded: 0 });
    assert.equal(charged(applied.ledger), 25);
    const disc = await heldRun(store, box);
    disc.row.outcome = 'discarded'; stale(disc.row);
    assert.deepEqual(await aiRunLedger.recoverHolds(), { scanned: 1, full: 0, reduced: 1, refunded: 0 });
    assertLedgerInvariants(disc.ledger, 'recovered discard');
    assert.equal(charged(disc.ledger), 2);
  });
});

test('REVIEW hold: an outcome that lands before the hold is placed settles to it (2), not the full price', async () => {
  await withRunLedger(async (store) => {
    // The report arrives with the last stream event: recorded, but after the late-stop read.
    const early = { fn: () => { const row = store.rows[store.rows.length - 1]; row.outcome = 'discarded'; row.outcomeAt = new Date(); } };
    const { ledger } = await go('agent', { ...REVIEW, script: [U(100), DIFF, early, DONE] });
    assertLedgerInvariants(ledger, 'early outcome');
    assert.equal(charged(ledger), 2);
  });
});

test('REVIEW catch-up: stopped, discarded, applied and save_failed runs are never re-offered; a legacy row is', () => {
  const legacy = { source: 'agent', aborted: false, docWrites: 2 }; // AgentUsageLog row with no run record
  assert.equal(aiRunLedger.shouldOfferCatchUp({ ...legacy, outcome: '', userStopped: false }), true);
  assert.equal(aiRunLedger.shouldOfferCatchUp(legacy), true, 'legacy: offered exactly as before');
  for (const outcome of ['stopped', 'discarded', 'applied', 'save_failed']) {
    assert.equal(aiRunLedger.shouldOfferCatchUp({ ...legacy, outcome }), false, outcome);
  }
});

test('REVIEW B81: a later complete saying "no change" cannot erase an earlier "changed" in the same stream; absent means unknown', async () => {
  const twice = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, DONE_NET(true), DONE_NET(false)] });
  assertLedgerInvariants(twice.ledger);
  assert.equal(charged(twice.ledger), 2);
  const absent = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, { type: 'complete', completion: { stopReason: 'done' } }] });
  assert.equal(charged(absent.ledger), 2, 'no documentChanged field: charged as before, never 0');
  const junk = await go('agent', { ...GRAMMAR, script: [U(100), DIFF, { type: 'complete', completion: { stopReason: 'done', documentChanged: 0 } }] });
  assert.equal(charged(junk.ledger), 2, 'a non-boolean is not a verdict');
});

test('REVIEW B54: /external-link deliverable counts new link targets only (slash, fragment and case are the same target)', () => {
  const { commandDeliverable } = require('../src/config/agentBilling');
  const before = 'See [the guide](https://Example.org/guide) and [home](/pricing).';
  const d = (after) => commandDeliverable('external-link', before, after);
  assert.equal(d('See [the guide](https://example.org/guide/) and [home](/pricing).'), 0, 'trailing slash');
  assert.equal(d('See [the guide](https://example.org/guide#top) and [home](/pricing).'), 0, 'fragment');
  assert.equal(d('See [the guide](https://example.org/guide) and [home](/pricing) and [more](/blog/x).'), 0, 'a relative internal link is not external');
  assert.equal(d('See [a study](https://other.org/study) and [home](/pricing).'), 1, 'one link replaced by another');
  assert.equal(d('See [the guide](https://example.org/guide), [b](https://b.org) and [c](https://c.org/x).'), 2);
  assert.equal(commandDeliverable('faq', before, before), null, 'no rule: never changes a price');
  assert.equal(commandDeliverable('external-link', before, ''), null, 'unknown document: never changes a price');
});

// ═══ QA R6 (set F item 2): a review command that wrote, then hit an engine error ═══
// The editor holds a slash command's edits until the stream ends and stops at
// an engine error, so those edits never reach the article. The run settled
// `reserved_errored` at the full 25 under "Edits already made are kept".
const STUCK = { type: 'error', code: 'repeated_tool_failure', error: 'The AI got stuck on actions that keep failing, so the run was stopped. old_string not found' };
const STUCK_DONE = { type: 'complete', completion: { stopReason: 'repeated_tool_failure' } };

// QA R9 4 (SPEC-R9 G2): nothing reached the article, as the server saw it, so
// the run is free and its lines say so. It was the small fee 2, which a
// 2-credit command took in full and never named (N23).
test('R6 F2 + R9 4: a review command that wrote and then hit an engine error is free, is never offered again, and says so', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...REVIEW, script: [U(100), DIFF, STUCK, STUCK_DONE] });
    box.ledger = ledger;
    assertLedgerInvariants(ledger, 'undelivered');
    assert.equal(charged(ledger), 0, 'nothing reached the article: free (R9 G2), not the fee 2');
    const events = sseEvents(res);
    const err = events.find((e) => e.type === 'error');
    assert.match(err.error, /Nothing from this run was applied\./);
    assert.doesNotMatch(err.error, /Edits already made are kept/);
    assert.deepEqual(events.filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 0, full: 25, reason: 'free' }]);
    assert.equal(events.some((e) => e.type === 'run_end'), false, 'an older editor (no runEndAck) gets no run_end');
    const run = store.rows.find((r) => r.runId === runIdOf(res));
    assert.equal(run.outcome, 'discarded', 'recorded as not received: the catch-up banner never offers it');
    assert.equal(run.holdState, '', 'settled at stream end, not held');
    const late = await report(store, runIdOf(res), 'applied');
    assert.equal(late.recorded, false, 'a later report changes nothing');
    assert.equal(charged(ledger), 0);
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.text, 'The command stopped on an error before its edits were applied. Nothing was changed and you were not charged.');
    assert.equal(row.meta.docWrites, 0);
    assert.equal(row.meta.reverted, true);
  });
});

test('R6 F2: edits that netted out before the error: 0, and the free event', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...REVIEW, script: [U(100), DIFF, STUCK, { type: 'complete', completion: { stopReason: 'repeated_tool_failure', documentChanged: false } }] });
    box.ledger = ledger;
    assert.equal(charged(ledger), 0);
    assert.deepEqual(sseEvents(res).filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 0, full: 25, reason: 'free' }]);
    assert.equal(captured.appended.find((m) => m.kind === 'assistant').text, 'The command stopped on an error before its edits were applied. Nothing was changed and you were not charged.');
  });
});

// ce10 Major 5: a typed run that applied live and then could not finish is free now (owner rule).
test('R6 F2 unchanged: a truncation (the editor applies the edits) is not undelivered; a typed run that applied live and could not finish is free (ce10)', async () => {
  await withRunLedger(async (store, box) => {
    const cut = await go('agent', { ...REVIEW, script: [U(100), DIFF, { type: 'complete', completion: { stopReason: 'max_iterations' } }, { type: 'error', code: 'max_iterations', error: 'cap' }] });
    box.ledger = cut.ledger;
    assert.equal(sseEvents(cut.res).some((e) => e.type === 'run_settled' && e.reason === 'undelivered'), false);
    assert.notEqual(store.rows.find((r) => r.runId === runIdOf(cut.res)).outcome, 'discarded');
  });
  const typed = await go('agent', { script: [U(100), DIFF, STUCK, STUCK_DONE] });
  assertLedgerInvariants(typed.ledger);
  assert.equal(charged(typed.ledger), 0, 'freeform edits were applied live, but the run could not finish: free (ce10)');
  assert.match(sseEvents(typed.res).find((e) => e.type === 'error').error, /Edits already made are kept\./);
});

test('R6 F2 old editor (no outcomeAck): settled at stream end as before (free: it could not finish, ce10)', async () => {
  const { ledger } = await go('agent', { ...REVIEW, body: { ...REVIEW.body, outcomeAck: undefined }, script: [U(100), DIFF, STUCK, STUCK_DONE] });
  assert.equal(charged(ledger), 0);
});

// ═══ QA R9 4 (N22, N23): an editor that reads the run's last message (runEndAck) ═══
// One run_end event after settlement, stored as the row's text; the engine's
// error is not forwarded, so the editor applies what landed; nothing received
// is free within the daily cap, the small fee past it, never the full price.
const RUN_END = { ...REVIEW, body: { ...REVIEW.body, runEndAck: true } };
const runEndOf = (res) => sseEvents(res).find((e) => e.type === 'run_end');
const discardStop = () => ({
  fn: () => {
    // What POST /ai/stop {discard: true} does to a review run in flight.
    const entry = aiController.activeAgentRuns.get(current.content._id.toString());
    if (entry) { entry.userStopped = true; entry.discardIntent = true; entry.abort(); }
  },
});

// ce10 Major 5: the run could not finish, so it is free and settled at stream end (not held).
test('R9 4: an engine error after a write is not forwarded; the run is free (ce10) and ends partial with one message, stored as shown', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...RUN_END, script: [U(100), DIFF, STUCK, STUCK_DONE] });
    box.ledger = ledger;
    assert.equal(sseEvents(res).some((e) => e.type === 'error'), false, 'the engine error is absorbed: run_end says it');
    const end = runEndOf(res);
    assert.equal(end.state, 'partial');
    assert.equal(end.text, "Rewrite to sound natural: the AI made 1 edit. Its edits kept failing the command's checks. You were not charged. Run the command again to finish.");
    assert.deepEqual({ held: end.held, charged: end.charged }, { held: false, charged: 0 });
    const run = store.rows.find((r) => r.runId === runIdOf(res));
    assert.equal(run.outcome, '', 'not marked undelivered: the editor applies it');
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.text, end.text, 'the stored row is the message the chat showed');
    assert.equal(row.meta.runEnd.state, 'partial');
    assert.equal(row.meta.runState, 'pending');
    assert.equal(row.meta.docWrites, 1);
    await report(store, runIdOf(res), 'applied');
    assert.equal(charged(ledger), 0, 'partial work that could not finish: free (ce10)');
  });
});

test('R9 4: held edits the writer discarded are free within the daily cap', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...RUN_END, script: [U(100), DIFF, DONE] });
    box.ledger = ledger;
    assert.equal(runEndOf(res).text, 'Command complete. The AI made 1 edit. You were charged 25 credits.');
    const r = await report(store, runIdOf(res), 'discarded');
    assert.equal(r.charged, 0);
    assertLedgerInvariants(ledger, 'discarded');
    assert.equal(charged(ledger), 0);
  });
});

test('R9 4: a 2-credit command is held too, and a save that failed is free (N19, N23)', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res } = await go('agent', { ...GRAMMAR, body: { ...GRAMMAR.body, outcomeAck: true, runEndAck: true }, script: [U(100), DIFF, DONE] });
    box.ledger = ledger;
    assert.equal(closesOf(ledger).length, 0, '/grammar is held for a runEndAck editor');
    assert.equal(runEndOf(res).ifApplied, 2);
    const r = await report(store, runIdOf(res), 'save_failed');
    assert.equal(r.charged, 0);
    assert.equal(charged(ledger), 0);
  });
  // An older editor: settled at stream end, as before.
  const old = await go('agent', { ...GRAMMAR, body: { ...GRAMMAR.body, outcomeAck: true }, script: [U(100), DIFF, DONE] });
  assert.equal(charged(old.ledger), 2);
});

test('R9 4: a Stop of a run whose edits were held is free within the daily cap, and its message says so', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...RUN_END, script: [U(100), DIFF, discardStop(), DONE] });
    box.ledger = ledger;
    assertLedgerInvariants(ledger, 'stopped');
    assert.equal(charged(ledger), 0);
    const end = runEndOf(res);
    assert.equal(end.state, 'stopped');
    assert.equal(end.text, 'Stopped. Nothing was changed. You were not charged.');
    assert.equal(captured.appended.find((m) => m.kind === 'assistant').text, end.text);
  });
});

// QA R9 final review bill-01: G2 keeps base plus images for an /image run
// that bought images, also when the writer stops it on a runEndAck editor.
test('R9 final review: a Stop of an /image run that bought images keeps base plus images, stated', async () => {
  await withRunLedger(async (store, box) => {
    const IMAGE_RUN_END = { ...IMAGE, body: { ...IMAGE.body, outcomeAck: true, runEndAck: true } };
    const { ledger, res } = await go('agent', { ...IMAGE_RUN_END, script: [U(100), imageUsage(2), DIFF, discardStop(), DONE] });
    box.ledger = ledger;
    assertLedgerInvariants(ledger, 'stopped');
    assert.equal(charged(ledger), 2 + 2 * 10, 'base plus the 2 images bought');
    assert.match(runEndOf(res).text, /You were charged 22 credits\./);
  });
});

test('R9 4: a run whose edits all failed ends with the five-part message and is free', async () => {
  await withRunLedger(async (store, box) => {
    const FACTS = { body: { goal: 'facts', mode: 'sequential', commandName: 'facts', outcomeAck: true, runEndAck: true }, disabledCommands: [], creditContext: { estimatedCredits: 25 } };
    const failed = { type: 'complete', completion: {
      stopReason: 'edits_failed', documentChanged: false, refusedEdits: 3, refusalRule: 'fact_figure_not_on_page',
      outcome: { kind: 'facts', requested: 2, done: 0, failedEdits: 3, reasonCode: 'fact_figure_not_on_page' },
    } };
    const { ledger, res, captured } = await go('agent', { ...FACTS, script: [U(100), failed] });
    box.ledger = ledger;
    assert.equal(charged(ledger), 0);
    const end = runEndOf(res);
    assert.equal(end.state, 'failed');
    assert.equal(end.text, "Add 2 statistics: 0 of 2 added. The figure wasn't on the page the AI read. You were not charged. Try asking for 1 statistic.");
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.text, end.text);
    assert.equal(row.meta.runState, 'not_applied');
  });
});

test('R9 4: no run_end for a typed run or an older editor, and their errors still reach the editor', async () => {
  const typed = await go('agent', { body: { runEndAck: true }, script: [U(100), DIFF, STUCK, STUCK_DONE] });
  assert.equal(runEndOf(typed.res), undefined);
  assert.ok(sseEvents(typed.res).some((e) => e.type === 'error'));
  await withRunLedger(async (store, box) => {
    const old = await go('agent', { ...REVIEW, script: [U(100), DIFF, STUCK, STUCK_DONE] });
    box.ledger = old.ledger;
    assert.equal(runEndOf(old.res), undefined);
    assert.ok(sseEvents(old.res).some((e) => e.type === 'error'));
  });
});

test('R9 4: a thrown stream stores a minimal failed row for a runEndAck command and tells the editor', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...RUN_END, script: [U(100), { throw: new Error('socket hang up') }] });
    box.ledger = ledger;
    assert.equal(charged(ledger), 0);
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.text, "Rewrite to sound natural: nothing was changed. The AI service stopped responding. You were not charged. Try again in a minute.");
    assert.equal(row.meta.runState, 'not_applied');
    assert.equal(runEndOf(res).text, row.text);
  });
});

test('R9 4: a failure before the stream began answers with an error and stores no row, as before', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...RUN_END, startThrows: new Error('engine unreachable') });
    box.ledger = ledger;
    assert.equal(charged(ledger), 0);
    assert.equal(res.headersSent, false);
    assert.ok(res.statusCode >= 400);
    assert.equal(captured.appended.filter((m) => m.kind === 'assistant').length, 0, 'no row the editor never saw');
  });
});

test('R9 4: /ai/chat tells the editor its run id (Undo is stored against it)', async () => {
  const { res } = await go('chat', { script: [U(100), DIFF, DONE] });
  const info = sseEvents(res).find((e) => e.type === 'run_info');
  assert.match(info.runId, /^[0-9a-f-]{36}$/);
});

// ═══ QA R9 4 review ═══

test('R9 4 review: a run that bounced off the engine busy lock gets no run_end, so the editor keeps its busy notice', async () => {
  await withRunLedger(async (store, box) => {
    const BUSY = { type: 'error', code: 'busy', error: 'another agent run is already in flight for this session' };
    const { ledger, res, captured } = await go('agent', { ...RUN_END, script: [BUSY] });
    box.ledger = ledger;
    assert.equal(charged(ledger), 0);
    assert.equal(runEndOf(res), undefined, 'no run message: the run never started');
    assert.ok(sseEvents(res).some((e) => e.type === 'error' && e.code === 'busy'), 'the busy error still reaches the editor');
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.ok(!row || !row.meta.runEnd, 'no stored run message either');
  });
});

test('R9 4 review: a run cut short on the server (no Stop, no complete) is worded unfinished, never "Command complete"', async () => {
  await withRunLedger(async (store, box) => {
    // A server-side abort with no Stop from the writer (the run-time limit).
    const serverAbort = { fn: () => { aiController.activeAgentRuns.get(current.content._id.toString())?.abort(); } };
    const { ledger, res, captured } = await go('agent', { ...RUN_END, script: [U(100), DIFF, serverAbort, DONE] });
    box.ledger = ledger;
    const end = runEndOf(res);
    assert.equal(end.state, 'partial');
    assert.doesNotMatch(end.text, /Command complete/);
    assert.match(end.text, /It stopped before it finished\./);
    assert.equal(captured.appended.find((m) => m.kind === 'assistant').text, end.text);
  });
  await withRunLedger(async (store, box) => {
    // The engine's stream ended with no complete and no error.
    const { ledger, res } = await go('agent', { ...RUN_END, script: [U(100), DIFF] });
    box.ledger = ledger;
    const end = runEndOf(res);
    assert.equal(end.state, 'partial');
    assert.doesNotMatch(end.text, /Command complete/);
    assert.match(end.text, /It stopped before it finished\./);
  });
});

test('R9 4 review: a throw after the run was settled sends no second run_end and stores no "not charged" row', async () => {
  await withRunLedger(async (store, box) => {
    const realEndRun = aiRunLedger.endRun;
    aiRunLedger.endRun = async () => { throw new Error('ledger write failed'); };
    let out;
    try {
      out = await go('agent', { ...RUN_END, script: [U(100), DIFF, DONE] });
    } finally {
      aiRunLedger.endRun = realEndRun;
    }
    box.ledger = out.ledger;
    const ends = sseEvents(out.res).filter((e) => e.type === 'run_end');
    assert.equal(ends.length, 1, 'only the run\'s own message');
    assert.equal(ends[0].state, 'done');
    assert.equal(out.captured.appended.filter((m) => m.kind === 'assistant' && m.meta.stopReason === 'internal_error').length, 0);
  });
});

// ═══ QA R9 3 (N20): a command whose fix landed, then the provider failed ═══
// The engine ends such a run like a truncation: complete first, then an error
// with a kept-edits code (engine kept_edits.go). A runEndAck editor applies
// the held fix; an older editor does not know the code, stops at it and drops
// the fix, so the run is not received and free.
const KEPT_COMPLETE = { type: 'complete', completion: {
  stopReason: 'api_error_after_edits', documentChanged: true,
  outcome: { kind: 'fixes', done: 1, failedEdits: 0, reasonCode: 'service_error' },
} };
const KEPT_ERROR = { type: 'error', code: 'api_error_after_edits', error: 'The AI service is temporarily unavailable. Please try again.' };
const clientPresenter = require('../src/services/clientPresenter');
const GRAMMAR_RUN_END = { ...GRAMMAR, body: { ...GRAMMAR.body, outcomeAck: true, runEndAck: true } };
const GRAMMAR_OLD_EDITOR = { ...GRAMMAR, body: { ...GRAMMAR.body, outcomeAck: true } };

// ce10 Major 5: the run could not finish, so it is free and settled at stream end (not held).
test('R9 3: a /grammar fix that landed before the provider failed reaches the editor as a truncation, is free (ce10: could not finish) and says what happened', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...GRAMMAR_RUN_END, script: [U(100), DIFF, KEPT_COMPLETE, KEPT_ERROR] });
    box.ledger = ledger;
    const err = sseEvents(res).find((e) => e.type === 'error');
    assert.equal(err.code, 'api_error_after_edits', 'forwarded as a truncation: the editor applies the held fix');
    assert.doesNotMatch(err.error, /Nothing from this run was applied/);
    const end = runEndOf(res);
    assert.equal(end.state, 'partial');
    assert.equal(end.text, 'Fix grammar: the AI made 1 edit. The AI service stopped responding. You were not charged. Try again in a minute.');
    assert.deepEqual({ held: end.held, charged: end.charged }, { held: false, charged: 0 });
    assert.equal(store.rows.find((r) => r.runId === runIdOf(res)).outcome, '', 'not marked undelivered');
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.text, end.text, 'the stored row is the message the chat showed');
    assert.equal(row.meta.docWrites, 1);
    await report(store, runIdOf(res), 'applied');
    assert.equal(charged(ledger), 0, 'a later report changes nothing');
  });
});

test('R9 3: an older editor stops at the kept-edits code, so the run is not received, free, and its lines say so', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...GRAMMAR_OLD_EDITOR, script: [U(100), DIFF, KEPT_COMPLETE, KEPT_ERROR] });
    box.ledger = ledger;
    assertLedgerInvariants(ledger, 'older editor');
    assert.equal(charged(ledger), 0);
    const events = sseEvents(res);
    // The engine's own service sentence, as for api_error today; never a claim
    // that the edits were kept.
    const line = events.find((e) => e.type === 'error').error;
    assert.equal(line, 'The AI service is temporarily unavailable. Please try again.');
    const held = clientPresenter.presentEngineEvent({ type: 'error', code: 'api_error_after_edits', error: 'raw engine text' }, { holdsEdits: true, log: () => {} });
    assert.match(held.error, /Nothing from this run was applied\./, 'any other engine text gets the held line');
    assert.deepEqual(events.filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 0, full: 2, reason: 'free' }]);
    assert.equal(store.rows.find((r) => r.runId === runIdOf(res)).outcome, 'discarded', 'never offered again');
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.text, 'The command stopped on an error before its edits were applied. Nothing was changed and you were not charged.');
    assert.equal(row.meta.reverted, true);
  });
});

// N23: the old fee for this case was inlineAction (2), equal to /grammar's
// price, so no run_settled was sent and the line never named the charge.
test('R9 3 (N23): an older editor\'s /grammar that wrote and then ended on api_error settles at 0, and the editor is told', async () => {
  await withRunLedger(async (store, box) => {
    const API_ERROR = { type: 'error', code: 'api_error', error: 'The AI service is temporarily unavailable. Please try again.' };
    const { ledger, res } = await go('agent', { ...GRAMMAR_OLD_EDITOR, script: [U(100), DIFF, API_ERROR] });
    box.ledger = ledger;
    assertLedgerInvariants(ledger, 'grammar api_error');
    assert.equal(charged(ledger), 0);
    assert.deepEqual(sseEvents(res).filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 0, full: 2, reason: 'free' }]);
  });
});

// ═══ ce10 B-fee (lead decision): a big run cut by a limit pays the small chat fee ═══
const LIMIT_COMPLETE = (stop) => ({ type: 'complete', completion: { stopReason: stop } });
const LIMIT_ERROR = (stop) => ({ type: 'error', code: stop, error: 'cap' });

test('ce10 B-fee: a 25-credit command that wrote and hit max_iterations settles at the fee 2, says so, and is not held', async () => {
  await withRunLedger(async (store, box) => {
    const { ledger, res, captured } = await go('agent', { ...RUN_END, script: [U(100), DIFF, LIMIT_COMPLETE('max_iterations'), LIMIT_ERROR('max_iterations')] });
    box.ledger = ledger;
    assertLedgerInvariants(ledger, 'limit fee');
    assert.equal(charged(ledger), 2, 'the small fee, not 25 and not 0');
    const events = sseEvents(res);
    assert.deepEqual(events.filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 2, full: 25, reason: 'unfinished_fee' }]);
    const end = runEndOf(res);
    assert.deepEqual({ held: end.held, charged: end.charged }, { held: false, charged: 2 });
    assert.match(end.text, /You were charged a small fee of 2 credits, not 25, because the run could not finish\./);
    assert.doesNotMatch(end.text, /not charged/);
    assert.equal(store.rows.find((r) => r.runId === runIdOf(res)).holdState, '', 'settled at stream end, not held');
    const row = captured.appended.find((m) => m.kind === 'assistant');
    assert.equal(row.meta.charged, 2);
    assert.equal(row.meta.chargeWhy, 'unfinished_fee');
    assert.equal(row.meta.chargedFull, 25);
  });
});

test('ce10 B-fee: the same command on a provider error is 0', async () => {
  await withRunLedger(async (store, box) => {
    const API_ERROR = { type: 'error', code: 'api_error', error: 'The AI service is temporarily unavailable. Please try again.' };
    const { ledger, res } = await go('agent', { ...RUN_END, script: [U(100), DIFF, API_ERROR] });
    box.ledger = ledger;
    assert.equal(charged(ledger), 0);
    assert.equal(sseEvents(res).some((e) => e.reason === 'unfinished_fee'), false);
  });
});

test('ce10 B-fee: an Auto-write run that wrote and hit max_turns settles at the fee 2 and tells the editor', async () => {
  const { ledger, res, captured } = await go('agent', {
    body: { goal: 'Write the article', mode: 'freeform', intent: 'auto-write' },
    creditContext: { estimatedCredits: 100 },
    script: [U(100), DIFF, LIMIT_COMPLETE('max_turns'), LIMIT_ERROR('max_turns')],
  });
  assertLedgerInvariants(ledger, 'auto-write limit fee');
  assert.equal(charged(ledger), 2);
  assert.deepEqual(sseEvents(res).filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 2, full: 100, reason: 'unfinished_fee' }]);
  const row = captured.appended.find((m) => m.kind === 'assistant');
  assert.equal(row.meta.chargeWhy, 'unfinished_fee');
});

test('ce10 B-fee: a typed run that wrote and hit max_turns stays free and says so', async () => {
  const { ledger, res, captured } = await go('agent', {
    creditContext: { estimatedCredits: 2 },
    script: [U(100), DIFF, LIMIT_COMPLETE('max_turns'), LIMIT_ERROR('max_turns')],
  });
  assert.equal(charged(ledger), 0);
  assert.deepEqual(sseEvents(res).filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 0, full: 2, reason: 'free' }]);
  assert.equal(captured.appended.find((m) => m.kind === 'assistant').meta.chargeWhy, undefined);
});
