'use strict';

// R15: fast inline-edit route + handler.
// Covers (1) route wiring / gate parity with chat and (2) the handler's
// validation, engine-failure fallback (502), success, and no-edit (422) paths
// plus session reuse. DB calls inside setupSession are best-effort try/catch;
// disabling mongoose buffering makes them fail fast instead of hanging.

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const router = require('../src/routes/workspaceRoutes');
const writingEngine = require('../src/services/writingEngine');
const Content = require('../src/models/Content');
const aiController = require('../src/controllers/aiController');

// ─── Route wiring / gate parity ──────────────────────────────

function findRoute(fragment, method = 'post') {
  return router.stack.find(
    (l) => l.route && l.route.path && l.route.path.includes(fragment) && l.route.methods[method],
  );
}

test('inline-edit route is registered as POST with the same gate chain as chat', () => {
  const inline = findRoute('ai/inline-edit');
  const chat = findRoute('ai/chat');
  assert.ok(inline, 'inline-edit route should be registered');
  assert.ok(chat, 'chat route should be registered');
  // rwr, rf('aiChat'), rp('aiChat','use'), rejectIfDone, rc('aiChat', est), handler == 6.
  // Identical count to chat → identical feature/permission/done/credit gating,
  // so user-facing credit behavior is unchanged.
  assert.strictEqual(inline.route.stack.length, 6, 'inline-edit should have 6 handlers');
  assert.strictEqual(
    inline.route.stack.length,
    chat.route.stack.length,
    'inline-edit gate chain must match chat',
  );
});

// ─── Handler paths ───────────────────────────────────────────

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

function mockReq(body) {
  return {
    params: { contentNumber: '1' },
    body,
    workspace: { _id: 'w1' },
    user: { userId: 'u1' },
    creditContext: { deductionEnabled: false }, // credit path exercised separately
  };
}

const fakeContent = {
  _id: { toString: () => 'c1' },
  workspaceId: { toString: () => 'w1' },
  blocks: [],
  contentNumber: 1,
};

const ENGINE_METHODS = [
  'createSession', 'pushDocument', 'pushBrief', 'pushBrandVoice',
  'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig', 'pushContextFiles',
];

function withStubs({ inlineEdit, contentFn } = {}) {
  const savedEngine = {};
  let createSessionCalls = 0;
  for (const m of ENGINE_METHODS) savedEngine[m] = writingEngine[m];
  const savedFindByNumber = Content.findByNumber;
  const savedInlineEdit = writingEngine.inlineEdit;

  for (const m of ENGINE_METHODS) writingEngine[m] = async () => {};
  writingEngine.createSession = async () => { createSessionCalls++; return 'sess-1'; };
  writingEngine.inlineEdit = inlineEdit || (async () => ({ editedText: 'edited', applied: true }));
  Content.findByNumber = contentFn || (async () => fakeContent);

  return {
    calls: () => createSessionCalls,
    restore() {
      for (const m of ENGINE_METHODS) writingEngine[m] = savedEngine[m];
      writingEngine.inlineEdit = savedInlineEdit;
      Content.findByNumber = savedFindByNumber;
    },
  };
}

test('400 when selectedText is missing', async () => {
  const s = withStubs();
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ instruction: 'Rewrite this.' }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /selectedText/);
  } finally { s.restore(); }
});

test('400 when instruction is missing', async () => {
  const s = withStubs();
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ selectedText: 'some text' }), res);
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /instruction/);
  } finally { s.restore(); }
});

test('502 when the engine call throws (client falls back to chat)', async () => {
  const s = withStubs({ inlineEdit: async () => { throw new Error('engine down'); } });
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Rewrite this.' }), res);
    assert.strictEqual(res.statusCode, 502);
  } finally { s.restore(); }
});

test('422 when the engine returns an error / no edit', async () => {
  const s = withStubs({ inlineEdit: async () => ({ error: 'selectedText not found in document' }) });
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Rewrite this.' }), res);
    assert.strictEqual(res.statusCode, 422);
  } finally { s.restore(); }
});

test('200 returns { editedText } on success', async () => {
  const s = withStubs({ inlineEdit: async () => ({ editedText: 'a tighter sentence', applied: true }) });
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Make shorter.' }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, { editedText: 'a tighter sentence' });
  } finally { s.restore(); }
});

test('W5-a: preview forwards preview:true and returns originalText + diff', async () => {
  let seenArgs = null;
  const s = withStubs({
    inlineEdit: async (_sid, args) => {
      seenArgs = args;
      return { editedText: 'shorter', originalText: 'x long', applied: false, diff: { ops: [] } };
    },
  });
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ selectedText: 'x long', instruction: 'Shorten.', preview: true }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(seenArgs.preview, true, 'preview flag forwarded to the engine');
    assert.strictEqual(res.body.editedText, 'shorter');
    assert.strictEqual(res.body.originalText, 'x long');
    assert.deepStrictEqual(res.body.diff, { ops: [] });
  } finally { s.restore(); }
});

test('reuses the engine session across calls (createSession called once)', async () => {
  // Unique content id so this test owns a fresh entry in the module-global
  // contentSessionMap (prior tests populated 'c1').
  const uniqueContent = { ...fakeContent, _id: { toString: () => 'c-reuse' } };
  const s = withStubs({
    inlineEdit: async () => ({ editedText: 'ok', applied: true }),
    contentFn: async () => uniqueContent,
  });
  try {
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Rewrite.' }), mockRes());
    await aiController.inlineEdit(mockReq({ selectedText: 'y', instruction: 'Rewrite.' }), mockRes());
    assert.strictEqual(s.calls(), 1, 'second call should reuse the shared session (setupSessionLite)');
  } finally { s.restore(); }
});

// QA R9 3 (N20): an inline edit from a second tab while an agent run is in
// flight must not push the stored document into the run's session (the
// primary one): the run would lose its own edits mid-run. It gets a one-shot
// session; the primary is reused again once the run is over.
test('R9 3: while an agent run is in flight, the inline edit uses its own session and never pushes into the run\'s', async () => {
  const uniqueContent = { ...fakeContent, _id: { toString: () => 'c-r9-run' }, blocks: [{ id: 'b1', type: 'paragraph', content: 'Some text.' }] };
  const s = withStubs({ inlineEdit: async () => ({ editedText: 'ok', applied: true }), contentFn: async () => uniqueContent });
  let n = 0;
  const pushedTo = [];
  const usedFor = [];
  writingEngine.createSession = async () => `sess-r9-${++n}`;
  writingEngine.pushDocument = async (sid) => { pushedTo.push(sid); };
  writingEngine.inlineEdit = async (sid) => { usedFor.push(sid); return { editedText: 'ok', applied: true }; };
  try {
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Rewrite.' }), mockRes());
    assert.deepStrictEqual(usedFor, ['sess-r9-1'], 'no run: the shared session');
    aiController.activeAgentRuns.set('c-r9-run', { sessionId: 'sess-r9-1', startedAt: Date.now() });
    try {
      await aiController.inlineEdit(mockReq({ selectedText: 'y', instruction: 'Rewrite.' }), mockRes());
    } finally {
      aiController.activeAgentRuns.delete('c-r9-run');
    }
    assert.strictEqual(usedFor[1], 'sess-r9-2', 'a run in flight: a session of its own');
    assert.ok(!pushedTo.slice(1).includes('sess-r9-1'), 'nothing pushed into the running session');
    await aiController.inlineEdit(mockReq({ selectedText: 'z', instruction: 'Rewrite.' }), mockRes());
    assert.strictEqual(usedFor[2], 'sess-r9-1', 'after the run: the shared (primary) session again');
  } finally { s.restore(); }
});

// ─── B68/B69: self-contained Markdown shape ──────────────────

test('B68: forwards selectionFormat, context and action to the engine', async () => {
  let seen = null;
  const s = withStubs({ inlineEdit: async (_sid, args) => { seen = args; return { editedText: 'ok [a](/b)' }; } });
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({
      selectedText: 'see [a](/b)', instruction: 'Expand.', preview: true,
      selectionFormat: 'markdown', context: 'Intro. see [a](/b) end.', action: 'expand',
    }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(seen.selectionFormat, 'markdown');
    assert.strictEqual(seen.context, 'Intro. see [a](/b) end.');
    assert.strictEqual(seen.action, 'expand');
  } finally { s.restore(); }
});

test('B68: an old client (no selectionFormat) sends the legacy shape unchanged', async () => {
  let seen = null;
  const s = withStubs({ inlineEdit: async (_sid, args) => { seen = args; return { editedText: 'ok' }; } });
  try {
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Rewrite.', context: 'ignored', action: 'rewrite' }), mockRes());
    assert.deepStrictEqual(seen, { selectedText: 'x', instruction: 'Rewrite.', preview: false });
  } finally { s.restore(); }
});

test('B68: the 422 body carries the engine error text', async () => {
  const s = withStubs({ inlineEdit: async () => ({ error: 'edit dropped a link from the selection' }) });
  try {
    const res = mockRes();
    await aiController.inlineEdit(mockReq({ selectedText: 'x', instruction: 'Rewrite.' }), res);
    assert.strictEqual(res.statusCode, 422);
    assert.strictEqual(res.body.error, 'edit dropped a link from the selection');
  } finally { s.restore(); }
});

// ─── B81 + owner rule: one price, never more than before ─────
//
// Before this pass (tag pre-qa-r4) the route reserved the chat estimate (2)
// and settled aiChatMessage on real tokens: at most 8K tokens = 1, above = 2,
// under a "~2" label. Now: reserve 1, settle 1, label 1, in every case.

const creditService = require('../src/services/creditService');
const { resolveCredits, inlineEditCredits, INLINE_EDIT_PRICE_KEY } = require('../src/config/creditRules');

/** What the route charged at pre-qa-r4 for the same call. */
const priceBefore = (tier, tokens) => Math.min(
  resolveCredits('aiChatMessage', { tier, tokens }),
  resolveCredits('aiChatMessage', { tier, tokens: 8001 }),
);

/** Run the handler with the credit path on; report every ledger call. */
async function runCharged({ body, inlineEdit, tier = 'pro' }) {
  const savedPre = creditService.preDeduct;
  const savedSettle = creditService.settle;
  const ledger = { reserved: [], settled: [] };
  creditService.preDeduct = async (_o, _u, amount) => { ledger.reserved.push(amount); return { transactionId: 'tx1' }; };
  creditService.settle = async (_tx, amount) => { ledger.settled.push(amount); };
  const s = withStubs({ inlineEdit });
  try {
    const req = mockReq(body);
    req.creditContext = { deductionEnabled: true, orgId: 'o1', tier, estimatedCredits: inlineEditCredits({ tier }), featureKey: 'aiChat', workspaceId: 'w1' };
    const res = mockRes();
    await aiController.inlineEdit(req, res);
    return { res, ledger };
  } finally {
    s.restore();
    creditService.preDeduct = savedPre;
    creditService.settle = savedSettle;
  }
}

test('price: the inline edit is 1 credit on every tier, and the key is published as inlineEdit', () => {
  assert.strictEqual(aiController.INLINE_EDIT_COST_ACTION, 'inlineEdit');
  assert.strictEqual(INLINE_EDIT_PRICE_KEY, 'inlineEdit');
  for (const tier of ['free', 'starter', 'pro', 'agency', undefined]) {
    assert.strictEqual(inlineEditCredits({ tier }), 1, `tier ${tier}`);
  }
});

test('price: never more than the route charged before, for small and large token counts', async () => {
  for (const tokens of [0, 70, 7999, 8000, 8001, 20000]) {
    const input = Math.floor(tokens / 2);
    const { res, ledger } = await runCharged({
      body: { selectedText: 'x', instruction: 'Rewrite.' },
      inlineEdit: async () => ({ editedText: 'ok', usage: { input_tokens: input, output_tokens: tokens - input } }),
    });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(ledger.reserved, [1], `reserved at ${tokens} tokens`);
    assert.deepStrictEqual(ledger.settled, [1], `settled at ${tokens} tokens`);
    assert.ok(ledger.settled[0] <= priceBefore('pro', tokens), `${tokens} tokens: 1 must not exceed the old ${priceBefore('pro', tokens)}`);
  }
  assert.strictEqual(priceBefore('pro', 70), 1);
  assert.strictEqual(priceBefore('pro', 20000), 2);
});

test('price: the route reserves the same function the handler settles', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/workspaceRoutes.js'), 'utf8');
  const line = src.split('\n').find((l) => l.includes("ai/inline-edit'"));
  assert.match(line, /rc\('aiChat', estInlineEdit\)/);
  assert.match(src, /const estInlineEdit = \(_req, \{ tier \}\) => inlineEditCredits\(\{ tier \}\);/);
  const tierSrc = fs.readFileSync(path.join(__dirname, '../src/controllers/tierController.js'), 'utf8');
  assert.match(tierSrc, /creditCosts\[INLINE_EDIT_PRICE_KEY\] = inlineEditCredits\(\{ tier \}\)/, 'tier-info publishes the label number');
});

// ─── Failures cost 0 ─────────────────────────────────────────

const MD = { instruction: 'Expand.', preview: true, selectionFormat: 'markdown', action: 'expand' };

test('cost 0: engine validation failure (422) reserves and settles nothing', async () => {
  const { res, ledger } = await runCharged({
    body: { ...MD, selectedText: 'see [a](/b)', context: 'see [a](/b) end.' },
    inlineEdit: async () => ({ error: 'edit dropped a link from the selection', usage: { input_tokens: 900, output_tokens: 300 } }),
  });
  assert.strictEqual(res.statusCode, 422);
  assert.deepStrictEqual(ledger, { reserved: [], settled: [] });
});

test('cost 0: engine unreachable (502) reserves and settles nothing', async () => {
  const { res, ledger } = await runCharged({
    body: { selectedText: 'x', instruction: 'Rewrite.' },
    inlineEdit: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.strictEqual(res.statusCode, 502);
  assert.deepStrictEqual(ledger, { reserved: [], settled: [] });
});

test('cost 0: 400 and oversize 422 reserve and settle nothing', async () => {
  const a = await runCharged({ body: { instruction: 'Rewrite.' } });
  assert.strictEqual(a.res.statusCode, 400);
  assert.deepStrictEqual(a.ledger, { reserved: [], settled: [] });
  const b = await runCharged({ body: { selectedText: 'x'.repeat(6001), instruction: 'Rewrite.' } });
  assert.strictEqual(b.res.statusCode, 422);
  assert.deepStrictEqual(b.ledger, { reserved: [], settled: [] });
});

// A reply the EDITOR's validator refuses must never have been charged: the
// server runs the same check first. One case per client-side problem, with an
// engine that did not validate (an older engine).
const CLIENT_REJECTS = [
  ['link dropped', 'Read the [guide](/guide) and the [docs](https://x.test/docs).', 'Read the [guide](/guide) and the docs in full detail.', 'edit dropped a link from the selection'],
  ['commentary (B68)', 'Read the [guide](/guide) and the [docs](https://x.test/docs).', 'The internal and external links have been updated with more detail.', 'model returned commentary instead of replacement text'],
  ['whole-selection bold (B69)', '**Start with the goal.** Write one sentence.', '**Begin with the goal and write a single sentence.**', 'edit changed the formatting of the whole selection'],
  ['paragraph breaks', 'One line here.', 'One line here.\n\nAnd a second paragraph.', 'edit added paragraph breaks to an inline selection'],
];
for (const [name, selected, edited, error] of CLIENT_REJECTS) {
  test(`cost 0: a reply the editor would refuse (${name}) is a 422 and is not charged`, async () => {
    const { res, ledger } = await runCharged({
      body: { ...MD, selectedText: selected, context: selected },
      inlineEdit: async () => ({ editedText: edited, usage: { input_tokens: 900, output_tokens: 300 } }),
    });
    assert.strictEqual(res.statusCode, 422);
    assert.strictEqual(res.body.error, error);
    assert.deepStrictEqual(ledger, { reserved: [], settled: [] });
  });
}

test('charged 1: a good Markdown reply that keeps both links', async () => {
  const { res, ledger } = await runCharged({
    body: { ...MD, selectedText: 'Read the [guide](/guide) and the [docs](https://x.test/docs).', context: 'Intro. Read the [guide](/guide) and the [docs](https://x.test/docs).' },
    inlineEdit: async () => ({ editedText: 'Read the full [guide](/guide), then the reference [docs](https://x.test/docs) for detail.' }),
  });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(ledger, { reserved: [1], settled: [1] });
});

test('free-text instruction may drop a link ("remove the links") and is charged 1', async () => {
  const { res, ledger } = await runCharged({
    body: { ...MD, action: 'custom', instruction: 'remove the links', selectedText: 'Read the [guide](/guide).', context: 'Read the [guide](/guide).' },
    inlineEdit: async () => ({ editedText: 'Read the guide.' }),
  });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(ledger, { reserved: [1], settled: [1] });
});

test('legacy shape (old tab): reply is not re-validated, charged 1 (was 1 or 2)', async () => {
  const { res, ledger } = await runCharged({
    body: { selectedText: 'Read the guide.', instruction: 'Rewrite.' },
    inlineEdit: async () => ({ editedText: '**Have a look at the guide.**' }),
  });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(ledger, { reserved: [1], settled: [1] });
});

test('402 when the balance vanished: nothing settled', async () => {
  const savedPre = creditService.preDeduct;
  const savedSettle = creditService.settle;
  let settled = 0;
  creditService.preDeduct = async () => { throw new Error('Insufficient credits'); };
  creditService.settle = async () => { settled++; };
  const s = withStubs({ inlineEdit: async () => ({ editedText: 'ok' }) });
  try {
    const req = mockReq({ selectedText: 'x', instruction: 'Rewrite.' });
    req.creditContext = { deductionEnabled: true, orgId: 'o1', tier: 'pro', estimatedCredits: 1, featureKey: 'aiChat', workspaceId: 'w1' };
    const res = mockRes();
    await aiController.inlineEdit(req, res);
    assert.strictEqual(res.statusCode, 402);
    assert.strictEqual(settled, 0);
  } finally { s.restore(); creditService.preDeduct = savedPre; creditService.settle = savedSettle; }
});

// ─── QA R6 N11: a reply that only repeats the words around the selection ───
//
// Expand on the fragment "There are" in "There are two errors in this
// sentence." returned "two errors in this sentence.", the words that follow.
// The editor (set D) drops repeated neighbour words and changes nothing when
// none are left; the route charged 1 for it. It now decides first, on the
// plain text around the selection the editor sends.
const { trimRepeatedNeighbours, repeatsOnlySurroundings, REPEAT_ONLY_ERROR } = require('../src/services/inlineEditValidation');

test('N11: trimRepeatedNeighbours is the editor\'s rule (set D\'s qaR6EditorD cases)', () => {
  const after = ' two errors in this sentence.';
  assert.strictEqual(trimRepeatedNeighbours('two errors in this sentence.', '', after), '');
  assert.strictEqual(trimRepeatedNeighbours('There are clearly two errors in this sentence.', '', after), 'There are clearly');
  assert.strictEqual(trimRepeatedNeighbours('In this text, there are', 'Note: in this text,', ' two errors'), 'there are');
  assert.strictEqual(trimRepeatedNeighbours('There are, in fact, two', '', after), 'There are, in fact, two');
  assert.strictEqual(trimRepeatedNeighbours('There are **two errors**', '', ' two errors here'), 'There are **two errors**');
  assert.strictEqual(trimRepeatedNeighbours('There are several', '', after), 'There are several');
});

test('N11: only an all-repeat reply counts; no surroundings (an older editor) decides nothing', () => {
  assert.strictEqual(repeatsOnlySurroundings('two errors in this sentence.', '', ' two errors in this sentence.'), true);
  assert.strictEqual(repeatsOnlySurroundings('There are clearly two errors in this sentence.', '', ' two errors in this sentence.'), false);
  assert.strictEqual(repeatsOnlySurroundings('two errors in this sentence.', undefined, undefined), false);
  assert.strictEqual(repeatsOnlySurroundings('two errors in this sentence.', '', ''), false);
  assert.strictEqual(repeatsOnlySurroundings('two errors', 'x'.repeat(8001), ' two errors'), false, 'oversized surroundings are not read');
});

test('N11 cost 0: an Expand reply that only repeats the next words is a 422 and is not charged', async () => {
  const { res, ledger } = await runCharged({
    body: { ...MD, selectedText: 'There are', context: 'There are two errors in this sentence.', textBefore: '', textAfter: ' two errors in this sentence.' },
    inlineEdit: async () => ({ editedText: 'two errors in this sentence.', usage: { input_tokens: 900, output_tokens: 30 } }),
  });
  assert.strictEqual(res.statusCode, 422);
  assert.strictEqual(res.body.error, REPEAT_ONLY_ERROR);
  assert.strictEqual(res.body.code, 'repeat_only');
  assert.deepStrictEqual(ledger, { reserved: [], settled: [] });
});

test('N11 charged 1: a reply that expands and runs into the next words still changes the text', async () => {
  const { res, ledger } = await runCharged({
    body: { ...MD, selectedText: 'There are', context: 'There are two errors in this sentence.', textBefore: '', textAfter: ' two errors in this sentence.' },
    inlineEdit: async () => ({ editedText: 'There are clearly two errors in this sentence.' }),
  });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.editedText, 'There are clearly two errors in this sentence.', 'the reply is returned as is; the editor trims it');
  assert.deepStrictEqual(ledger, { reserved: [1], settled: [1] });
});

test('N11 old editor: the same repeat with no surroundings sent is charged as before', async () => {
  const { res, ledger } = await runCharged({
    body: { ...MD, selectedText: 'There are', context: 'There are two errors in this sentence.' },
    inlineEdit: async () => ({ editedText: 'two errors in this sentence.' }),
  });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(ledger, { reserved: [1], settled: [1] });
});
