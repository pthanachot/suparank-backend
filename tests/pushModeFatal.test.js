'use strict';

// A failed pushMode used to land in `failures[]` as a warning. That was only
// harmless while the engine ignored session mode on the agent path — it does
// not any more. RunFreeformAgent now selects its strategy FROM the mode, so a
// lost push leaves the engine on its default (chat) while Mongo says plan, and
// the run proceeds under the wrong contract: the document is writable when the
// user was promised read-only, and UpdatePlan/ExitPlanMode are denied so no
// plan can ever be produced. Silent, and indistinguishable from the feature
// simply being broken.
//
// So: fatal for a non-chat mode, still non-fatal for chat (the engine's own
// default IS chat, so a lost chat push leaves the session exactly as intended).

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const writingEngine = require('../src/services/writingEngine');
const aiController = require('../src/controllers/aiController');

// Plan mode now ABORTS when CFS is unavailable (see the CFS block below), and
// the test process loads no .env. Without this every plan-mode test here would
// fail on the CFS rule before reaching the pushMode behaviour it is about. The
// CFS tests delete it explicitly and restore it in their own finally.
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key';

const ENGINE_PUSH = ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig'];

function makeContent(id, mode, blocks) {
  return {
    _id: { toString: () => id },
    workspaceId: 'w1',
    contentNumber: 7,
    // QA R9 8: plan mode is only for a new article, so a plan-mode article
    // has no body yet. One with content is given chat mode (see the R9 tests).
    blocks: blocks || (mode === 'plan'
      ? [{ type: 'h1', text: 'A new article' }]
      : [{ type: 'p', text: 'Hello world, this is the document body.' }]),
    mode,
  };
}

function stubEngine({ pushMode, createSession }) {
  const saved = { createSession: writingEngine.createSession };
  for (const m of ENGINE_PUSH) saved[m] = writingEngine[m];
  for (const m of ENGINE_PUSH) writingEngine[m] = async () => {};
  if (pushMode) writingEngine.pushMode = pushMode;
  if (createSession) writingEngine.createSession = createSession;
  return () => {
    writingEngine.createSession = saved.createSession;
    for (const m of ENGINE_PUSH) writingEngine[m] = saved[m];
  };
}

test('a failed pushMode ABORTS setup when the mode is plan', async () => {
  let calls = 0;
  const restore = stubEngine({
    createSession: async () => 'sess-plan',
    pushMode: async () => { calls++; throw new Error('engine refused mode'); },
  });
  try {
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-mode-plan', 'plan')),
      /engine refused mode/,
      'plan-mode setup must not continue with the engine still on chat',
    );
    assert.strictEqual(calls, 1, 'pushMode attempted once (no reuse, so no retry)');
  } finally {
    restore();
  }
});

test('a failed pushMode ABORTS setup when the mode is execute', async () => {
  const restore = stubEngine({
    createSession: async () => 'sess-exec',
    pushMode: async () => { throw new Error('engine refused mode'); },
  });
  try {
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-mode-exec', 'execute')),
      /engine refused mode/,
    );
  } finally {
    restore();
  }
});

// QA R6 (N1): execute mode only for a draft run. Any other run on an article
// in execute mode (a typed question, a command, a chat turn) gets chat mode, so
// the engine never picks ExecuteModeStrategy (write the outline) for it; a lost
// push there is fatal too, since a reused session may still be in execute mode.
test('an article in execute mode gets execute mode for a draft run only, and a lost chat push there is fatal', async () => {
  const pushed = [];
  let restore = stubEngine({ createSession: async () => 'sess-x', pushMode: async (_s, mode) => { pushed.push(mode); } });
  try {
    await aiController.setupSession(makeContent('c-exec-question', 'execute'));
    await aiController.setupSession(makeContent('c-exec-draft', 'execute'), { draftRun: true });
    await aiController.setupSession(makeContent('c-chat-draft', 'chat'), { draftRun: true });
    assert.deepEqual(pushed, ['chat', 'execute', 'chat']);
  } finally {
    restore();
  }
  restore = stubEngine({ createSession: async () => 'sess-y', pushMode: async () => { throw new Error('engine refused mode'); } });
  try {
    await assert.rejects(() => aiController.setupSession(makeContent('c-exec-lost', 'execute')), /engine refused mode/);
  } finally {
    restore();
  }
});

test('a failed pushMode is still NON-fatal for chat', async () => {
  const restore = stubEngine({
    createSession: async () => 'sess-chat',
    pushMode: async () => { throw new Error('engine refused mode'); },
  });
  try {
    // The engine defaults to chat on its own, so the session ends up in the
    // state we wanted anyway. Failing here would break the common path for no
    // gain.
    const res = await aiController.setupSession(makeContent('c-mode-chat', 'chat'));
    assert.strictEqual(res.sessionId, 'sess-chat');
  } finally {
    restore();
  }
});

test('a 404 pushMode on a REUSED session recreates and retries instead of failing', async () => {
  // The regression this guards: pushMode is the only fatal push that is not
  // hash-skippable when the mode changes, so on a reused-but-evicted session
  // with an unchanged document and no brief keyword it can be the ONLY 404
  // anyone sees. If setupSession's recreate-retry does not watch it, entering
  // plan mode on an evicted session hard-fails.
  let createCalls = 0;
  let modeCalls = 0;
  const restore = stubEngine({
    createSession: async () => { createCalls++; return `fresh-sess-${createCalls}`; },
    pushMode: async () => {
      modeCalls++;
      if (modeCalls === 1) { const e = new Error('session gone'); e.status = 404; throw e; }
    },
  });
  try {
    aiController.rememberSession('c-mode-404', 'stale-sess');
    const res = await aiController.setupSession(makeContent('c-mode-404', 'plan'), { reuseSession: true });
    assert.strictEqual(modeCalls, 2, 'mode pushed twice (404, then success on the fresh session)');
    assert.strictEqual(createCalls, 1, 'exactly one fresh session created — on the retry only');
    assert.strictEqual(res.sessionId, 'fresh-sess-1', 'returns the recreated session');
  } finally {
    restore();
  }
});

// QA B73/B36 changed this contract: a 5xx on a fatal push is retried ONCE on
// the SAME session (never a recreate: the session is alive), and what is left
// is a neutral retryable error rather than the raw engine message.
test('a 500 pushMode failure retries once on the same session, never recreates', async () => {
  let createCalls = 0;
  let modeCalls = 0;
  const restore = stubEngine({
    createSession: async () => { createCalls++; return `s-${createCalls}`; },
    pushMode: async () => { modeCalls++; const e = new Error('boom'); e.status = 500; throw e; },
  });
  const savedDelay = process.env.SETUP_RETRY_DELAY_MS;
  process.env.SETUP_RETRY_DELAY_MS = '0';
  try {
    aiController.rememberSession('c-mode-500', 'stale-sess');
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-mode-500', 'plan'), { reuseSession: true }),
      (e) => e.code === 'ai_start_failed' && !/boom/.test(e.message),
    );
    assert.strictEqual(modeCalls, 2, 'one retry of the failed push');
    assert.strictEqual(createCalls, 0, 'a 500 is not a stale session: no recreate');
  } finally {
    if (savedDelay === undefined) delete process.env.SETUP_RETRY_DELAY_MS;
    else process.env.SETUP_RETRY_DELAY_MS = savedDelay;
    restore();
  }
});

test('a failed pushMode does not record its hash, so the next attempt re-pushes', async () => {
  // This is what makes a non-404 failure recoverable without operator action:
  // hashes.mode is assigned only AFTER a successful push, so the session stays
  // in the map with no mode hash and the next request pushes again. If the
  // hash were recorded optimistically, the mode would be skipped forever and
  // the session would be permanently stuck in the wrong mode.
  let modeCalls = 0;
  const restore = stubEngine({
    createSession: async () => 'sess-hash',
    pushMode: async () => {
      modeCalls++;
      if (modeCalls === 1) throw new Error('transient engine blip');
    },
  });
  try {
    const content = makeContent('c-mode-hash', 'plan');
    await assert.rejects(() => aiController.setupSession(content, { reuseSession: true }));
    // Second attempt reuses the same session and must retry the push.
    const res = await aiController.setupSession(content, { reuseSession: true });
    assert.strictEqual(modeCalls, 2, 'mode re-pushed after the failure — hash was not poisoned');
    assert.strictEqual(res.sessionId, 'sess-hash', 'same session reused, now correctly in plan mode');
  } finally {
    restore();
  }
});

test('a pushMode failure still propagates when a sibling also failed', async () => {
  // pushPlanModeContext rethrows ONE error out of three concurrent tasks, and
  // this asserts the pushMode one survives alongside an unrelated CFS failure
  // — i.e. the `failures.length > 0` log path does not swallow it.
  //
  // What it does NOT prove: that the selection PREFERS the marked error.
  // modeTask is first in the array, so `rejected[0]` and
  // `rejected.find(fatalStep)` return the same thing today and the two
  // branches are indistinguishable from out here. The preference is defensive
  // — and not hypothetical, because planTask's toGoPlan/JSON.stringify sit
  // outside its try and can genuinely reject on a malformed plan. It cannot be
  // exercised until either that happens or the array is reordered, which is
  // exactly when it would matter. Treat this as a regression guard on the
  // end-to-end behaviour, not as coverage of the tie-break.
  const savedKey = process.env.INTERNAL_API_KEY;
  delete process.env.INTERNAL_API_KEY;
  const savedError = console.error;
  console.error = () => {};
  const restore = stubEngine({
    createSession: async () => 'sess-both',
    pushMode: async () => { throw new Error('the marked one'); },
  });
  try {
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-mode-both', 'plan')),
      /the marked one/,
      'the pushMode error must be the one that propagates',
    );
  } finally {
    console.error = savedError;
    restore();
    if (savedKey !== undefined) process.env.INTERNAL_API_KEY = savedKey;
  }
});

// ─── CFS is load-bearing in plan mode, and only there ─────────────────
//
// Plan mode's whole allowlist is CFS-dependent (registry.go modeRules):
// ListContext/ReadContext/GrepContext are CFS by definition, and UpdatePlan,
// AddSource and ExitPlanMode refuse outright without a config. What is left is
// web search and AskUserTool — nothing that can produce a plan. So a plan run
// without CFS cannot succeed; it can only spend the turn budget finding out.
// Measured: three runs, 5-9 turns each, zero sections, no diagnosis.

test('a missing INTERNAL_API_KEY ABORTS setup in plan mode', async () => {
  const savedKey = process.env.INTERNAL_API_KEY;
  delete process.env.INTERNAL_API_KEY;
  const savedError = console.error;
  console.error = () => {};
  const restore = stubEngine({ createSession: async () => 'sess-nokey' });
  try {
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-cfs-plan', 'plan')),
      /context file system/i,
      'plan mode cannot run without CFS — it must fail loudly, not flail',
    );
  } finally {
    console.error = savedError;
    restore();
    if (savedKey !== undefined) process.env.INTERNAL_API_KEY = savedKey;
  }
});

test('a failed CFS push ABORTS setup in plan mode', async () => {
  const savedKey = process.env.INTERNAL_API_KEY;
  process.env.INTERNAL_API_KEY = 'test-key';
  const savedError = console.error;
  console.error = () => {};
  const restore = stubEngine({ createSession: async () => 'sess-cfsfail' });
  const savedPush = writingEngine.pushCFSConfig;
  writingEngine.pushCFSConfig = async () => { throw new Error('engine refused cfs'); };
  try {
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-cfs-push', 'plan')),
      /context file system/i,
    );
  } finally {
    writingEngine.pushCFSConfig = savedPush;
    console.error = savedError;
    restore();
    if (savedKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = savedKey;
  }
});

test('a 404 CFS push on a REUSED session recreates and retries instead of failing', async () => {
  // Making the CFS push fatal in plan mode without giving its error a status
  // would break the evicted-session path: the recreate-retry keys off
  // reason.status === 404, so a dead session would hard-fail rather than
  // self-heal. CFS is never hash-skipped, so it 404s on EVERY evicted reuse —
  // it is the likeliest of the fatal pushes to be the one that notices.
  let createCalls = 0;
  let cfsCalls = 0;
  const restore = stubEngine({
    createSession: async () => { createCalls++; return `fresh-cfs-${createCalls}`; },
  });
  const savedPush = writingEngine.pushCFSConfig;
  writingEngine.pushCFSConfig = async () => {
    cfsCalls++;
    if (cfsCalls === 1) { const e = new Error('session gone'); e.status = 404; throw e; }
  };
  try {
    aiController.rememberSession('c-cfs-404', 'stale-sess');
    const res = await aiController.setupSession(makeContent('c-cfs-404', 'plan'), { reuseSession: true });
    assert.strictEqual(cfsCalls, 2, 'CFS pushed twice (404, then success on the fresh session)');
    assert.strictEqual(createCalls, 1, 'exactly one fresh session created — on the retry only');
    assert.strictEqual(res.sessionId, 'fresh-cfs-1');
  } finally {
    writingEngine.pushCFSConfig = savedPush;
    restore();
  }
});

for (const mode of ['chat', 'execute']) {
  test(`a missing INTERNAL_API_KEY is NON-fatal in ${mode} mode`, async () => {
    // Both keep their write/edit tools when CFS is down — chat denies only the
    // plan-edit tools, execute only the plan tools — so they degrade rather
    // than break. Failing them would take the common paths down over context
    // that merely enriches them.
    const savedKey = process.env.INTERNAL_API_KEY;
    delete process.env.INTERNAL_API_KEY;
    const savedError = console.error;
    console.error = () => {};
    const restore = stubEngine({ createSession: async () => `sess-${mode}-nokey` });
    try {
      const res = await aiController.setupSession(makeContent(`c-cfs-${mode}`, mode));
      assert.strictEqual(res.sessionId, `sess-${mode}-nokey`);
    } finally {
      console.error = savedError;
      restore();
      if (savedKey !== undefined) process.env.INTERNAL_API_KEY = savedKey;
    }
  });
}

test('the aggregate failure log prints instead of throwing ReferenceError', async () => {
  // `mode` was declared inside modeTask but read by the log at the bottom of
  // pushPlanModeContext, so every failure path threw a ReferenceError in place
  // of logging — and setupSession swallowed the rejection, hiding that too.
  // The CFS-misconfiguration error line this code exists to emit had never
  // once been printed.
  const savedKey = process.env.INTERNAL_API_KEY;
  delete process.env.INTERNAL_API_KEY; // makes cfsTask push a failure
  const lines = [];
  const savedError = console.error;
  console.error = (...args) => lines.push(args);
  const restore = stubEngine({ createSession: async () => 'sess-log' });
  try {
    const res = await aiController.setupSession(makeContent('c-mode-log', 'chat'));
    assert.strictEqual(res.sessionId, 'sess-log', 'a CFS misconfiguration stays non-fatal');
    const hit = lines.find(([msg]) => String(msg).includes('plan-mode push had failures'));
    assert.ok(hit, 'the failure line was logged');
    assert.strictEqual(hit[1].mode, 'chat', 'and `mode` resolves rather than throwing');
    assert.ok(
      hit[1].failures.some((f) => f.step === 'cfsConfig'),
      'the CFS failure is in the payload',
    );
  } finally {
    console.error = savedError;
    restore();
    if (savedKey !== undefined) process.env.INTERNAL_API_KEY = savedKey;
  }
});

// ─── QA R9 8: plan mode is only for new articles ─────────────────────
const R9_BODY = [{ type: 'h1', text: 'AI search optimization' }, { type: 'p', text: 'This article already has content.' }];

test('QA R9 8: an article with content in plan mode is given chat mode, and a lost push there is fatal', async () => {
  const pushed = [];
  let restore = stubEngine({ createSession: async () => 'sess-r9', pushMode: async (_s, mode) => { pushed.push(mode); } });
  try {
    await aiController.setupSession(makeContent('c-r9-body', 'plan', R9_BODY));
    await aiController.setupSession(makeContent('c-r9-new', 'plan'));
    assert.deepEqual(pushed, ['chat', 'plan'], 'chat for the article with content, plan for the new one');
  } finally {
    restore();
  }
  restore = stubEngine({ createSession: async () => 'sess-r9-lost', pushMode: async () => { throw new Error('engine refused mode'); } });
  try {
    await assert.rejects(() => aiController.setupSession(makeContent('c-r9-lost', 'plan', R9_BODY)), /engine refused mode/);
  } finally {
    restore();
  }
});

test('QA R9 8: a lost chat push on a reused session that was last pushed plan mode is fatal', async () => {
  let calls = 0;
  const restore = stubEngine({
    createSession: async () => 'sess-r9-reuse',
    pushMode: async () => { calls++; if (calls > 1) throw new Error('engine refused mode'); },
  });
  try {
    // A new article being planned: its session is in plan mode.
    await aiController.setupSession(makeContent('c-r9-reuse', 'plan'), { reuseSession: true });
    // Its plan was closed (the article has content now) and the article is in
    // chat mode. The same session still says plan, so a lost chat push there
    // would plan an article with content.
    await assert.rejects(
      () => aiController.setupSession(makeContent('c-r9-reuse', 'chat', R9_BODY), { reuseSession: true }),
      /engine refused mode/,
    );
    assert.strictEqual(calls, 2);
  } finally {
    restore();
  }
});
