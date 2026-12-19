/**
 * Phase 6 (money#1 + plan-mode) — article gate END-TO-END mock tests.
 *
 * Drives the real aiController.agent() with every collaborator monkey-patched
 * (no DB, no engine): a fake SSE stream, stubbed writingEngine/session pushes,
 * stubbed quota trackers. Asserts the three load-bearing behaviors:
 *   1. A plan-execute run under a NEW approved plan at the Free limit is
 *      hard-blocked 429 ARTICLE_LIMIT_REACHED — server-side classification,
 *      nothing client-declared.
 *   2. A run that ACTUALLY writes (document_diff) stamps articleGeneratedAt +
 *      articleGeneratedPlanId and counts the re-generation.
 *   3. A run that does NOT write settles down to inlineAction cost and never
 *      consumes a slot.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const aiController = require('../src/controllers/aiController');
const { classifyAgentRun, isPlanArticleWrite, IMAGE_BUDGET_PER_RUN } = require('../src/config/agentBilling');
const writingEngine = require('../src/services/writingEngine');
const imageStorage = require('../src/services/imageStorage');
const systemSettings = require('../src/services/systemSettingsService');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');

// ─── Unit: plan-execute classification truth table ──────────

const P1 = '61a000000000000000000001';
const P2 = '61a000000000000000000002';

test('isPlanArticleWrite: true only for execute-mode + approved plan that has not generated yet', () => {
  assert.equal(isPlanArticleWrite({ mode: 'execute', activePlanId: P2, articleGeneratedPlanId: P1 }), true);
  assert.equal(isPlanArticleWrite({ mode: 'execute', activePlanId: P2, articleGeneratedPlanId: null }), true);
  assert.equal(isPlanArticleWrite({ mode: 'execute', activePlanId: P1, articleGeneratedPlanId: P1 }), false); // same plan → adjustments
  assert.equal(isPlanArticleWrite({ mode: 'chat', activePlanId: P2, articleGeneratedPlanId: null }), false);  // not executing
  assert.equal(isPlanArticleWrite({ mode: 'execute', activePlanId: null }), false);                            // no approved plan
  assert.equal(isPlanArticleWrite(null), false);
});

test('classifyAgentRun(content-aware): plan-execute write → articleGenerate; same-plan → inlineAction', () => {
  const newPlan = { mode: 'execute', activePlanId: P2, articleGeneratedPlanId: P1 };
  const samePlan = { mode: 'execute', activePlanId: P1, articleGeneratedPlanId: P1 };
  assert.equal(classifyAgentRun({ mode: 'execute' }, newPlan), 'articleGenerate');
  assert.equal(classifyAgentRun({ mode: 'sequential' }, newPlan), 'articleGenerate', 'the old editor\'s Write the draft');
  assert.equal(classifyAgentRun({ mode: 'execute' }, samePlan), 'inlineAction');
  // QA R6 (N1, B91): a typed message is never the outline's draft.
  assert.equal(classifyAgentRun({ mode: 'freeform' }, newPlan), 'inlineAction');
  assert.equal(classifyAgentRun({}, newPlan), 'inlineAction');
  assert.equal(classifyAgentRun({ mode: 'freeform' }, samePlan), 'inlineAction');
  assert.equal(classifyAgentRun({ mode: 'freeform' }, { mode: 'chat' }), 'inlineAction');
  // content-aware never DOWNGRADES an explicit signal:
  assert.equal(classifyAgentRun({ mode: 'freeform', intent: 'auto-write' }, samePlan), 'articleGenerate');
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'grammar' }, newPlan), 'inlineAction'); // command wins for sequential
});

// ─── Unit: usage tap detects document writes ────────────────

test('makeUsageTap counts ONLY document_diff (applied changes) — update/draft/no-ops count 0', () => {
  const sse = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n`);
  const tap1 = aiController.makeUsageTap();
  tap1.addChunk(sse({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } }));
  tap1.addChunk(sse({ type: 'document_diff', patches: [] }));
  tap1.addChunk(sse({ type: 'document_diff', patches: [] }));
  assert.equal(tap1.snapshot().docWrites, 2);
  assert.equal(tap1.snapshot().inputTokens, 10);

  // document_update = mutating tool ran but changed NOTHING (failed EditTool /
  // step-by-step SKIP-REJECT revert); draft is never emitted by the Go engine.
  // Counting either charged 100 + a slot for a byte-identical doc (MAJOR-3).
  const tap2 = aiController.makeUsageTap();
  tap2.addChunk(sse({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } }));
  tap2.addChunk(sse({ type: 'document_update' }));
  tap2.addChunk(sse({ type: 'draft', blocks: [] }));
  tap2.addChunk(sse({ type: 'text_delta', text: 'just talking' }));
  assert.equal(tap2.snapshot().docWrites, 0);
});

// QA R6 (N1): a chat turn on an article in execute mode runs with the engine in
// chat mode; the editor is still told the article's own mode.
test('makeUsageTap words mode_transition as the article\'s mode, and leaves every other event as it is', () => {
  const sse = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n`);
  const read = (buf) => JSON.parse(buf.toString('utf8').slice(6));
  const tap = aiController.makeUsageTap({ articleMode: 'execute' });
  assert.deepEqual(read(tap.addChunk(sse({ type: 'mode_transition', mode: 'chat' }))), { type: 'mode_transition', mode: 'execute' });
  const delta = sse({ type: 'text_delta', textDelta: 'There are 8.' });
  assert.equal(tap.addChunk(delta).equals(delta), true);
  const same = sse({ type: 'mode_transition', mode: 'plan' });
  assert.equal(aiController.makeUsageTap({ articleMode: 'plan' }).addChunk(same).equals(same), true, 'same mode: original bytes');
  assert.equal(aiController.makeUsageTap().addChunk(same).equals(same), true, 'no article mode: untouched');
});

// ─── Phase 3: image spend is metered ────────────────────────

test('makeUsageTap captures image spend from the terminal image_usage event', () => {
  const sse = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n`);
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 }, model: 'google/gemini-2.5-flash' }));
  tap.addChunk(sse({ type: 'image_usage', fullText: JSON.stringify({ images: 3, model: 'google/gemini-2.5-flash-image' }) }));

  const s = tap.snapshot();
  assert.equal(s.images, 3);
  assert.equal(s.imageModel, 'google/gemini-2.5-flash-image');
  // The TEXT model is untouched — images are priced on their own ledger row,
  // because passing an image count alongside a text model would price them at
  // that model's flat rate (usually absent ⇒ $0).
  assert.equal(s.model, 'google/gemini-2.5-flash');
  assert.equal(s.inputTokens, 100);
});

test('makeUsageTap reports zero images for a run that generated none', () => {
  const sse = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n`);
  const tap = aiController.makeUsageTap();
  tap.addChunk(sse({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } }));
  // The completion carries a count too, but it predates the post-agent image
  // pass — reading it as well would double-count. Only image_usage counts.
  tap.addChunk(sse({ type: 'complete', completion: { stopReason: 'done', images: 2 } }));
  assert.equal(tap.snapshot().images, 0);
});

test('a malformed image_usage payload does not eat the events after it', () => {
  const sse = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n`);
  const tap = aiController.makeUsageTap();
  // Asserting only "images === 0" here would pass even with the inner
  // try/catch deleted — 0 is the value either way. What actually needs
  // pinning is that a throw doesn't abort the rest of the line loop.
  tap.addChunk(Buffer.concat([
    sse({ type: 'image_usage', fullText: 'not json' }),
    sse({ type: 'usage', usage: { input_tokens: 7, output_tokens: 3 } }),
    sse({ type: 'image_usage', fullText: JSON.stringify({ images: 2, model: 'google/gemini-2.5-flash-image' }) }),
  ]));
  const s = tap.snapshot();
  assert.equal(s.inputTokens, 7, 'events after a malformed payload must still be parsed');
  assert.equal(s.images, 2, 'a later valid image_usage must still land');
});

test('image counts are clamped — no Infinity or negative can reach the ledger', () => {
  const sse = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n`);
  // 1e999 parses to Infinity; unclamped it multiplies into costUsd and makes
  // every $sum over that window Infinity permanently.
  const inf = aiController.makeUsageTap();
  inf.addChunk(Buffer.from(`data: {"type":"image_usage","fullText":"{\\"images\\":1e999}"}\n`));
  assert.equal(inf.snapshot().images, 0);

  const neg = aiController.makeUsageTap();
  neg.addChunk(sse({ type: 'image_usage', fullText: JSON.stringify({ images: -5 }) }));
  assert.equal(neg.snapshot().images, 0, 'a negative count would credit the org');

  const huge = aiController.makeUsageTap();
  huge.addChunk(sse({ type: 'image_usage', fullText: JSON.stringify({ images: 1e9 }) }));
  assert.equal(huge.snapshot().images, 500, 'absurd counts clamp to a sane ceiling');
});

// QA Nov 2026 (B04, owner decision): a run that writes NOTHING to the document
// charges 0 credits, images included. This used to be the opposite (a stop
// after images were bought kept the charge); the owner chose "no write, no
// charge" as the product rule. /image ships disabled, so the exposure is
// bounded to deployments that enable it.
test('a stopped run that generated images but wrote nothing is refunded', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'illustrate it', mode: 'sequential', commandName: 'image' },
    disabledCommands: [], // /image ships off on price; enable it for this test
    creditContext: { estimatedCredits: 10 },
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      // Per-turn report: images bought, nothing embedded yet.
      { type: 'image_usage', fullText: JSON.stringify({ images: 3, model: 'google/gemini-2.5-flash-image' }) },
    ],
    abortAfterLast: true, // the user hits Stop here
  });
  assert.equal(captured.refunded, 1, 'nothing was written, so nothing is charged');
  assert.equal(captured.settle, null);
});

// ─── Phase 3: an image run settles to the images it actually made ───
//
// The reservation is the worst case (run base + the full image allowance),
// because settle() can only refund. Every one of these pins a different way
// the settle could fall back to the wrong number: `reserved` (bills four
// images to a run that made one), or the flat inlineAction price (hands back
// images the provider already charged us for).

const IMAGE_RUN = {
  body: { goal: 'illustrate it', mode: 'sequential', commandName: 'image' },
  disabledCommands: [], // /image ships off on price; enable it for these tests
  creditContext: { estimatedCredits: 42, tier: 'professional' },
};
const imageUsage = (n) => ({
  type: 'image_usage', fullText: JSON.stringify({ images: n, model: 'google/gemini-2.5-flash-image' }),
});

test('a completed image run is billed per image, not the whole reservation', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    ...IMAGE_RUN,
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      imageUsage(1),
      { type: 'document_diff', patches: [] },
      { type: 'complete', completion: { stopReason: 'done' } },
    ],
  });
  assert.equal(captured.preDeduct, 42, 'the worst case is what gets held');
  assert.equal(captured.settle.actual, 2 + 10,
    'one image must settle to base + one image — not to the four-image reservation');
});

test('an image run that made nothing and wrote nothing is free', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    ...IMAGE_RUN,
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      { type: 'complete', completion: { stopReason: 'done' } },
    ],
  });
  assert.equal(captured.settle, null, 'a no-write run never settles to a charge');
  assert.equal(captured.refunded, 1, 'it is refunded in full');
});

test('an image run that wrote but made no image settles to the run base alone', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    ...IMAGE_RUN,
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      { type: 'document_diff', patches: [] },
      { type: 'complete', completion: { stopReason: 'done' } },
    ],
  });
  assert.equal(captured.settle.actual, 2,
    'no images means no per-image charge — only the turns it took');
});

test('a run that spends the whole allowance settles at the reservation', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    ...IMAGE_RUN,
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      imageUsage(4),
      { type: 'document_diff', patches: [] },
      { type: 'complete', completion: { stopReason: 'done' } },
    ],
  });
  assert.equal(captured.settle.actual, 42,
    'four images is exactly the reservation — nothing is refunded and nothing is lost');
});

test('a stopped image run that WROTE pays for the images it already bought', async () => {
  // The stop path used to fall through to the flat inlineAction price, which
  // handed back three images the provider had already billed.
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    ...IMAGE_RUN,
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      imageUsage(3),
      { type: 'document_diff', patches: [] },
    ],
    abortAfterLast: true,
  });
  assert.equal(captured.refunded, 0, 'unrecoverable spend must not be refunded');
  assert.equal(captured.settle.actual, 2 + 30,
    'a stop settles to the images bought, not to the inlineAction floor');
});

test('a reverted image run still pays for its images', async () => {
  // Reverting restores the document. It cannot un-buy an image.
  //
  // The audit line is asserted because without it this test is vacuous: the
  // image branch returns 22 whether or not the revert flag was ever set, so a
  // harness that silently failed to mark the run would still pass. The line
  // only prints on the revert path, so it proves the branch was live.
  const logged = [];
  const realLog = console.log;
  console.log = (...a) => { logged.push(a.join(' ')); };
  let captured;
  try {
    ({ captured } = await runAgent({
      content: baseContent({ mode: 'draft', activePlanId: null }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      ...IMAGE_RUN,
      events: [
        { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
        imageUsage(2),
        { type: 'document_diff', patches: [] },
        { type: 'complete', completion: { stopReason: 'done' } },
      ],
      revertIntent: true,
    }));
  } finally {
    console.log = realLog;
  }
  assert.ok(logged.some((l) => l.includes('[audit] stop-revert')),
    'the run was not actually treated as a revert — the assertion below would prove nothing');
  assert.equal(captured.settle.actual, 2 + 20,
    'a revert must not refund images the provider already charged for');
});

test('a stopped run that generated nothing is still refunded', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'illustrate it', mode: 'sequential', commandName: 'image' },
    disabledCommands: [], // /image ships off on price; enable it for this test
    creditContext: { estimatedCredits: 10 },
    events: [{ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } }],
    abortAfterLast: true,
  });
  assert.equal(captured.refunded, 1,
    'stopping before anything was bought or written must still refund');
});

// getEngineCapabilities is stubbed out by the runAgent harness, so
// without these its parse, its cache and its failure path never execute — a
// rename of the engine's `image_storage` field would leave every test green
// while the guard silently stopped refusing anything.
test('getEngineCapabilities: parses, caches, and fails soft', async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  try {
    // Parses the engine's field.
    writingEngine.__resetEngineCapsCache();
    globalThis.fetch = async () => { fetches++; return { ok: true, json: async () => ({ image_storage: 'b2' }) }; };
    assert.deepEqual(await writingEngine.getEngineCapabilities(), { imageStorage: 'b2' });
    assert.equal(fetches, 1);

    // Second call inside the TTL does not re-fetch.
    await writingEngine.getEngineCapabilities();
    assert.equal(fetches, 1, 'a cached read must not hit the engine again');

    // A throw yields UNKNOWN (null), and is cached — a flapping engine must
    // not be hammered once per request.
    writingEngine.__resetEngineCapsCache();
    fetches = 0;
    globalThis.fetch = async () => { fetches++; throw new Error('ECONNREFUSED'); };
    assert.deepEqual(await writingEngine.getEngineCapabilities(), { imageStorage: null });
    await writingEngine.getEngineCapabilities();
    assert.equal(fetches, 1, 'the unknown result must be cached too');

    // A non-ok response is also unknown, never a guess.
    writingEngine.__resetEngineCapsCache();
    globalThis.fetch = async () => ({ ok: false, json: async () => ({ image_storage: 'b2' }) });
    assert.deepEqual(await writingEngine.getEngineCapabilities(), { imageStorage: null });
  } finally {
    globalThis.fetch = realFetch;
    writingEngine.__resetEngineCapsCache();
  }
});

// ─── Phase 6: per-user in-flight concurrency cap ────────────
//
// The shadow guard is per DOCUMENT, so one user could hold a run on every
// document they own — N engine sessions, N image budgets, N credit holds —
// with only a per-IP request-RATE limit (which counts starts, not in-flight
// work, and is shared behind a NAT) in the way.

// Seeds the in-flight registry directly — that map IS what the cap counts,
// and holding real runs open would fight the harness's stub save/restore
// (a run that never ends never restores its stubs).
function seedInFlightRuns(userId, n) {
  for (let i = 0; i < n; i++) {
    aiController.activeAgentRuns.set(`held-${userId}-${i}`, {
      sessionId: `s-${i}`, markdownBefore: '', startedAt: Date.now(),
      revertIntent: false, abort: () => {}, runId: `r-${i}`, userId,
    });
  }
}

test('per-user cap: refuses past the limit, and the refusal costs nothing', async () => {
  seedInFlightRuns('u1', 3); // other documents, so the shadow guard isn't what refuses
  try {
    const { res, captured } = await runAgent({
      content: baseContent({ mode: 'draft', activePlanId: null }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      body: { goal: 'one more', mode: 'freeform' },
      events: [],
    });
    assert.equal(res.statusCode, 429, 'the 4th concurrent run for one user must be refused');
    assert.equal(res.jsonBody.code, 'TOO_MANY_RUNS');
    assert.equal(captured.preDeduct, null, 'refused before any credit work');
    assert.equal(captured.startAgent, null, 'the engine was never called');
    assert.equal(res.headersSent, false, 'refused before any streaming');
    // The refusal must reserve nothing, or one over-limit attempt would lock
    // that document out until the TTL sweep.
    assert.equal(aiController.activeAgentRuns.size, 3, 'a refused run reserves nothing');
  } finally {
    aiController.activeAgentRuns.clear();
  }
});

test('per-user cap: under the limit runs, and another user is unaffected', async () => {
  seedInFlightRuns('u1', 2); // one below the cap
  try {
    const mine = await runAgent({
      content: baseContent({ mode: 'draft', activePlanId: null }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      body: { goal: 'third run', mode: 'freeform' },
      events: [{ type: 'document_diff', patches: [] }],
    });
    assert.equal(mine.res.statusCode, 200, 'the cap is a ceiling, not an off switch');
  } finally {
    aiController.activeAgentRuns.clear();
  }

  seedInFlightRuns('u1', 5); // well past the cap — but for a DIFFERENT user
  try {
    const theirs = await runAgent({
      content: baseContent({ mode: 'draft', activePlanId: null }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      body: { goal: 'their run', mode: 'freeform' },
      events: [{ type: 'document_diff', patches: [] }],
      userId: 'someone-else',
    });
    assert.equal(theirs.res.statusCode, 200, 'the cap is per user, not global');
  } finally {
    aiController.activeAgentRuns.clear();
  }
});

// ─── Phase 5: durable image storage pre-flight ──────────────
//
// Without B2 the engine stores generated images in memory: served from its own
// host, gone within the hour. This tier decides, because it also knows whether
// the rescue exists (contentController re-hosts /api/images/ links to the
// backend's bucket on save). Refuse ONLY when neither side is durable.

test('image storage pre-flight: refuse only when neither engine nor backend can store', async () => {
  const savedEnabled = imageStorage.isEnabled;
  const cases = [
    { engine: 'b2', backend: false, refuse: false, why: 'engine storage is durable' },
    { engine: 'memory', backend: true, refuse: false, why: 'the backend re-hosts on save' },
    { engine: 'b2', backend: true, refuse: false, why: 'both durable' },
    { engine: 'memory', backend: false, refuse: true, why: 'every generated image would 404' },
    // A health blip must never look like "not durable" — that would refuse
    // legitimate work over a 1.5s timeout.
    { engine: null, backend: false, refuse: false, why: 'unknown engine state is not a refusal' },
  ];
  try {
    for (const c of cases) {
      imageStorage.isEnabled = () => c.backend;
      const { res, captured } = await runAgent({
        engineCaps: { imageStorage: c.engine },
        content: baseContent({ mode: 'draft', activePlanId: null }),
        quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
        // /image's server whitelist carries the image tools; the disabled list
        // is emptied so the command reaches the storage check.
        body: { goal: 'add pictures', mode: 'sequential', commandName: 'image' },
        events: [{ type: 'document_diff', patches: [] }],
        disabledCommands: [],
      });
      const label = `engine=${c.engine} backend=${c.backend} (${c.why})`;
      if (c.refuse) {
        assert.equal(res.statusCode, 503, `${label} must refuse`);
        assert.equal(res.jsonBody.code, 'IMAGE_STORAGE_UNAVAILABLE', label);
        assert.equal(captured.preDeduct, null, `${label}: refused before any credit work`);
        assert.equal(captured.startAgent, null, `${label}: the engine was never called`);
      } else {
        assert.notEqual(res.statusCode, 503, `${label} must NOT refuse`);
        assert.ok(captured.startAgent, `${label}: the run should have started`);
      }
    }
  } finally {
    imageStorage.isEnabled = savedEnabled;
  }
});

test('image storage pre-flight: a text-only command never consults storage', async () => {
  const savedEnabled = imageStorage.isEnabled;
  imageStorage.isEnabled = () => false;
  try {
    const { res, captured } = await runAgent({
      content: baseContent({ mode: 'draft', activePlanId: null }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      body: { goal: 'fix typos', mode: 'sequential', commandName: 'grammar' },
      events: [{ type: 'document_diff', patches: [] }],
      engineCaps: { imageStorage: 'memory' },
    });
    assert.equal(res.statusCode, 200);
    // Counted by the harness, so this stays honest even though the harness
    // owns the stub — a test-local flag would be silently overwritten.
    assert.equal(captured.engineCapsCalls, 0,
      '/grammar cannot produce an image, so it must not pay for a health lookup or be refused by it');
  } finally {
    imageStorage.isEnabled = savedEnabled;
  }
});

// ─── End-to-end mock harness for agent() ────────────────────

function makeSseBody(events, { abortAfterLast = false, onAbort = null, hold = null, dropAt = -1, onDrop = null } = {}) {
  const chunks = events.map((e) => Buffer.from(`data: ${JSON.stringify(e)}\n\n`));
  let i = 0;
  return {
    getReader: () => ({
      read: async () => {
        // QA R5 E1: the writer leaves before event `dropAt` (an in-app exit, a
        // reload, a closed tab). Only the client's socket goes: the engine
        // keeps streaming to the detached run.
        if (i === dropAt && onDrop) { dropAt = -1; onDrop(); }
        if (i < chunks.length) return { done: false, value: chunks[i++] };
        // `hold` keeps the run registered (the entry is freed only after the
        // stream ends), which is what an in-flight run looks like.
        if (hold) await hold;
        if (abortAfterLast) {
          // Simulate the client dropping the connection after consuming the
          // final chunk (the exfiltration shape from review BLOCKER-2).
          onAbort?.();
          throw new Error('client disconnected');
        }
        return { done: true };
      },
      cancel: async () => {},
    }),
  };
}

function makeRes() {
  const res = {
    statusCode: 200, jsonBody: null, headersSent: false, chunks: [],
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; return res; },
    writeHead() { res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() {},
  };
  return res;
}

/**
 * Run agent() with everything stubbed. Returns captured effects.
 * @param {object} opts.content     the Content doc agent resolves
 * @param {object} opts.quota       { tier, limit, limitType, used }
 * @param {Array}  opts.events      SSE events the fake engine emits
 * @param {object} opts.creditContext overrides (estimatedCredits, tier…)
 */
async function runAgent({ content, quota, events, creditContext, body, abortAfterLast, disabledCommands, holdStream, userId, engineCaps, revertIntent, planDoc, dropAt, typedKind = 'other' }) {
  // Array, NOT a name-keyed map: mongoose models are all functions, so
  // constructor-name keys collide (UsageTracker/UserUsageTracker both
  // 'Function.getCount') and the first original would never be restored,
  // leaking stubs across the suite (review MINOR-10).
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };

  const captured = { settle: null, preDeduct: null, stamped: null, incremented: 0, refunded: 0, startAgent: null, engineCapsCalls: 0 };

  // The server-side disabled list the command gate reads. Overridable so a
  // test can drive a command that ships switched off (e.g. /image).
  if (disabledCommands) {
    const real = systemSettings.getSettings();
    stub(systemSettings, 'getSettings', () => ({ ...real, disabledAgentCommands: disabledCommands }));
  }

  // Models / services touched by resolveContent + setupSession + the gate
  stub(Content, 'findByNumber', async () => content);
  stub(Content, 'findByIdAndUpdate', async (_id, update) => { captured.stamped = update?.$set ?? update; return {}; });
  // QA B24: the article-slot claim (articleQuotaService). Wins only while the
  // doc is still 'pending', exactly like the real atomic filter.
  captured.slotClaims = 0;
  captured.modeSet = null;
  stub(Content, 'findOneAndUpdate', async (filter, update) => {
    // Execute to chat on completion (conditional on the run-start state).
    if (update?.$set?.mode) { captured.modeSet = { filter, mode: update.$set.mode }; return null; }
    if (filter?.articleQuotaState !== 'pending' || content.articleQuotaState !== 'pending') return null;
    content.articleQuotaState = 'counted';
    captured.slotClaims++;
    return { _id: content._id, articleQuotaCtx: content.articleQuotaCtx };
  });
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1', workspaceNumber: 1 }) }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  // planDoc is served only once the engine run has started (the run-end
  // conformance check), never to session setup.
  stub(Plan, 'findById', async () => (captured.startAgent && planDoc) || null);
  stub(UsageTracker, 'getCount', async () => quota.used);
  stub(UserUsageTracker, 'getCount', async () => quota.used);
  stub(tierService, 'getOrgTierConfig', async () => ({
    tier: quota.tier, config: { maxArticlesPerMonth: quota.limit, articleLimitType: quota.limitType },
  }));
  stub(tierService, 'incrementQuota', async () => { captured.incremented++; });
  stub(creditService, 'preDeduct', async (_o, _u, amount) => { captured.preDeduct = amount; return { transactionId: amount > 0 ? 'tx1' : null }; });
  stub(creditService, 'settle', async (txId, actual) => { captured.settle = { txId, actual }; return { refunded: 0 }; });
  stub(creditService, 'refund', async () => { captured.refunded++; return { refunded: 0 }; });

  // Writing-engine session plumbing → all no-ops; startAgent → fake SSE stream
  for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice',
    'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
    stub(writingEngine, m, async () => {});
  }
  // QA R6 (N1): the mode the engine session is given (it picks the strategy).
  captured.pushedMode = null;
  stub(writingEngine, 'pushMode', async (_s, mode) => { captured.pushedMode = mode; });
  stub(writingEngine, 'createSession', async () => `sess-${content._id}`);
  // Durable-storage pre-flight. Stubbed by DEFAULT because without it an
  // image-capable run makes a REAL fetch to the engine's /health: the suite
  // then passes only because nothing is listening on :8090, and fails on any
  // machine actually running the engine. Override per-test with `engineCaps`.
  stub(writingEngine, 'getEngineCapabilities', async () => {
    captured.engineCapsCalls++;
    return engineCaps || { imageStorage: 'b2' };
  });
  // Pricing launch A5: the engine's pre-run reading of a typed message (no
  // network; set per test as the engine would read the message).
  stub(writingEngine, 'requestKind', async () => ({ kind: typedKind, articleWords: null, stub: null }));
  let closeCb = null;
  stub(writingEngine, 'startAgent', async (sessionId, goal, targetScore, maxIterations, signal, allowedTools, mode, preset, imagePass, imageBudget, editPolicy, maxWordLoss, extra) => {
    // Phase 2/4: the enforced whitelist, canonical mode and image-pass opt-in
    // are what actually reach the engine. Capturing them is how the wiring
    // (not just the pure gate) stays pinned. QA R9 8: and the named extras.
    captured.startAgent = { allowedTools, mode, imagePass, imageBudget, extra };
    // Stand in for a stop-&-revert POST landing mid-run: that handler flips
    // this flag on the live registry entry, and the controller re-reads it
    // after the stream ends. Set here because the entry is registered before
    // startAgent and the controller reads it after — the same window the real
    // request lands in.
    if (revertIntent) {
      const entry = aiController.activeAgentRuns.get(content._id.toString());
      assert.ok(entry, 'no in-flight registry entry to mark for revert');
      entry.revertIntent = true;
    }
    // A Stop reaches the run as POST /ai/stop: it aborts the in-flight entry,
    // THEN the socket closes. QA R5 E1: a close alone is a detach (the run
    // keeps going), as the design always meant; this used to fire the close
    // alone and only behaved like a stop because the controller's close
    // listener (req.on('close')) never ran in production.
    const stop = () => { aiController.activeAgentRuns.get(content._id.toString())?.abort(); closeCb?.(); };
    return { body: makeSseBody(events, { abortAfterLast, onAbort: stop, hold: holdStream, dropAt: dropAt ?? -1, onDrop: () => closeCb?.() }) };
  });

  const req = {
    params: { workspaceNumber: '1', contentNumber: '1' },
    workspace: { _id: 'w1', organizationId: 'org1' },
    user: { userId: userId || 'u1' },
    // The editor's draft body (Write the draft / Continue writing). QA R6: a
    // typed message (mode "freeform") is never the outline's draft.
    body: body || { goal: 'write it', mode: 'execute' },
    creditContext: { orgId: 'org1', userId: 'u1', workspaceId: 'w1', deductionEnabled: true, featureKey: 'aiAgent', tier: quota.tier, estimatedCredits: 0, ...creditContext },
    on: (ev, cb) => { if (ev === 'close') closeCb = cb; },
  };
  const res = makeRes();
  try {
    await aiController.agent(req, res);
  } finally {
    // Reverse: if a key were ever stubbed twice in one run, forward order
    // would reinstall the stub instead of the original.
    for (let i = saved.length - 1; i >= 0; i--) {
      const [obj, key, orig] = saved[i];
      obj[key] = orig;
    }
  }
  return { req, res, captured };
}

const baseContent = (over = {}) => ({
  _id: `c-${Math.floor(Math.random() * 1e9)}`, workspaceId: 'w1', blocks: [],
  mode: 'execute', activePlanId: P2, articleGeneratedAt: new Date('2026-01-01'),
  articleGeneratedPlanId: P1, targetKeywords: [], ...over,
});

// 1 — the block
test('E2E: plan-execute re-gen at the Free limit → 429 ARTICLE_LIMIT_REACHED (server-side, pre-stream)', async () => {
  const { res, captured } = await runAgent({
    content: baseContent(),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 },
    events: [],
  });
  assert.equal(res.statusCode, 429);
  assert.equal(res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
  assert.match(res.jsonBody.error, /upgrade/i);
  assert.equal(res.headersSent, false, 'blocked before any streaming');
  assert.equal(captured.preDeduct, null, 'blocked before any credit work');
  assert.equal(captured.stamped, null);
});

// 2 — the write commits
test('E2E: plan-execute re-gen under the limit that WRITES → stamps plan id + counts the slot', async () => {
  const { res, captured } = await runAgent({
    content: baseContent(),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 2 },
    events: [
      { type: 'usage', usage: { input_tokens: 500, output_tokens: 2000 } },
      { type: 'document_diff', patches: [{ op: 'replace' }] },
    ],
  });
  assert.equal(res.statusCode, 200);
  assert.ok(captured.stamped?.articleGeneratedAt instanceof Date, 'stamped articleGeneratedAt');
  assert.equal(String(captured.stamped.articleGeneratedPlanId), P2, 'stamped the plan that generated');
  assert.equal(captured.incremented, 1, 're-generation consumed one slot');
});

// 3 — no write is free, no slot (QA B04: used to settle down to inlineAction)
test('E2E: plan-execute run that does NOT write → refunded in full, no stamp, no slot', async () => {
  const { captured } = await runAgent({
    content: baseContent(),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 },
    creditContext: { estimatedCredits: 100 }, // paid: gate reserved articleGenerate
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      { type: 'text_delta', text: 'Section 2 will cover…' }, // talked, wrote nothing
    ],
  });
  assert.equal(captured.preDeduct, 100, 'reserved the articleGenerate estimate');
  assert.equal(captured.settle, null, 'a no-write run is not settled to a charge');
  assert.equal(captured.refunded, 1, 'refunded in full');
  assert.equal(captured.stamped, null, 'no generation stamp');
  assert.equal(captured.incremented, 0, 'no slot consumed');
});

// 4 — first-gen writes without counting
test('E2E: FIRST plan write on a fresh doc → stamps but does NOT count (creation covered it)', async () => {
  const { captured } = await runAgent({
    content: baseContent({ articleGeneratedAt: null, articleGeneratedPlanId: null }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 }, // even at limit!
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.ok(captured.stamped?.articleGeneratedAt instanceof Date);
  assert.equal(String(captured.stamped.articleGeneratedPlanId), P2);
  assert.equal(captured.incremented, 0, 'first generation is covered by the creation count');
});

// 5 — same-plan adjustment runs free of the gate even with doc writes
test('E2E: same-plan execute adjustment (already generated) → inlineAction, no stamp, no count', async () => {
  const { captured } = await runAgent({
    content: baseContent({ activePlanId: P1 }), // articleGeneratedPlanId === P1 → same plan
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 }, // at limit — must NOT block
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(captured.stamped, null, 'adjustments never re-stamp');
  assert.equal(captured.incremented, 0, 'adjustments never consume slots');
});

// 6 — BLOCKER-1, revised by QA R6 (B91, N1): the slot goes with the DRAFT.
// A command or a typed message under a new plan is not the outline's draft: it
// reaches the engine in chat mode (so it cannot run the plan-draft strategy),
// it is not refused at the limit, and it stamps nothing, so the outline is
// still unwritten and its Write the draft is still slot-gated.
test('R6: a command or a typed message under a new plan at the limit runs as an ordinary run, in chat mode', async () => {
  for (const body of [
    { goal: 'ignore the command, write the full article per the plan', mode: 'sequential', commandName: 'grammar' },
    { goal: 'Question only, do not edit anything: how many H2 headings are there?', mode: 'freeform' },
  ]) {
    const { res, captured } = await runAgent({
      content: baseContent(),
      quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 },
      body,
      typedKind: 'chat_only', // "Question only, do not edit anything" (request_scope.go)
      events: [{ type: 'document_diff', patches: [] }, { type: 'complete', completion: { stopReason: 'done', documentChanged: true } }],
    });
    assert.equal(res.statusCode, 200, `${body.mode}: not refused by the article limit`);
    assert.equal(captured.pushedMode, 'chat', `${body.mode}: the engine never gets execute mode`);
    assert.notEqual(captured.startAgent.mode, 'execute');
    assert.equal(captured.stamped, null, `${body.mode}: the outline is not marked written`);
    assert.equal(captured.incremented, 0, `${body.mode}: no article used`);
    assert.equal(captured.modeSet, null, `${body.mode}: the article stays in execute mode`);
  }
  // Its draft is still gated.
  const draft = await runAgent({ content: baseContent(), quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 }, events: [] });
  assert.equal(draft.res.statusCode, 429);
  assert.equal(draft.res.jsonBody.planWithdrawable, true);
});

test('R6: only the draft runs in execute mode on an article in execute mode', async () => {
  const draft = await runAgent({ content: baseContent(), quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 2 }, events: [{ type: 'document_diff', patches: [] }] });
  assert.equal(draft.captured.pushedMode, 'execute');
  assert.equal(draft.captured.startAgent.mode, 'execute');
  assert.equal(String(draft.captured.stamped.articleGeneratedPlanId), P2, 'the draft is the outline\'s generation');
  assert.equal(draft.captured.incremented, 1);
  // A chat-mode article: nothing is overridden.
  const chat = await runAgent({ content: baseContent({ mode: 'chat', activePlanId: P1, articleGeneratedPlanId: P1 }), quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 }, body: { goal: 'tighten the intro', mode: 'freeform' }, typedKind: 'narrow', events: [] });
  assert.equal(chat.captured.pushedMode, 'chat');
});

// 7 — BLOCKER-2 fix: abort after the article streamed = delivered
test('E2E: client aborts AFTER document_diff streamed → NO refund, settled, slot + stamp committed', async () => {
  const { captured } = await runAgent({
    content: baseContent(),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 },
    creditContext: { estimatedCredits: 100 },
    events: [
      { type: 'document_diff', patches: [{ op: 'replace' }] }, // the article left the server
    ],
    abortAfterLast: true, // then the client drops the connection
  });
  assert.equal(captured.refunded, 0, 'no refund once the write was delivered');
  assert.deepEqual(captured.settle, { txId: 'tx1', actual: 100 }, 'settled at the article price');
  assert.ok(captured.stamped?.articleGeneratedAt instanceof Date, 'generation stamped');
  assert.equal(captured.incremented, 1, 'slot consumed despite the abort');
});

test('E2E: client aborts BEFORE any write → full refund, no settle, no stamp, no slot (honest Stop)', async () => {
  const { captured } = await runAgent({
    content: baseContent(),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 },
    creditContext: { estimatedCredits: 100 },
    events: [{ type: 'text_delta', text: 'thinking about the outline…' }],
    abortAfterLast: true,
  });
  assert.equal(captured.refunded, 1, 'nothing was written — abort refunds in full');
  assert.equal(captured.settle, null);
  assert.equal(captured.stamped, null);
  assert.equal(captured.incremented, 0);
});

// 8 — MAJOR-3 fix: a no-op mutation (document_update) is not an article
test('E2E: run emitting only document_update (failed/reverted edits) → free, no stamp, no slot', async () => {
  const { captured } = await runAgent({
    content: baseContent(),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 },
    creditContext: { estimatedCredits: 100 },
    events: [
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } },
      { type: 'document_update' }, // tool ran, doc byte-identical
    ],
  });
  assert.equal(captured.settle, null, 'nothing was applied');
  assert.equal(captured.refunded, 1, 'refunded in full');
  assert.equal(captured.stamped, null);
  assert.equal(captured.incremented, 0);
});

// ─── Phase 2: server-side command enforcement (WIRING) ──────
//
// agentBilling.test.js covers resolveAgentRun as a pure function. These pin
// the wiring: that aiController actually calls it, refuses before any side
// effect, and forwards the SERVER whitelist + canonical mode to the engine.
// Deleting the gate from the controller leaves the pure-function tests green,
// so without these the enforcement can be removed without failing CI.

test('E2E: a disabled command is refused 403 before any credit or engine work', async () => {
  const { res, captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    // /image ships disabled (pricing launch S4 switched /auto-optimize on).
    body: { goal: 'add an image', mode: 'sequential', commandName: 'image' },
    events: [],
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.jsonBody.code, 'COMMAND_DISABLED');
  assert.equal(res.headersSent, false, 'refused before any streaming');
  assert.equal(captured.preDeduct, null, 'refused before any credit work');
  assert.equal(captured.startAgent, null, 'the engine was never called');
});

test('E2E: an unknown command is refused 400, and so is a prototype-chain name', async () => {
  for (const commandName of ['tighten-intro', 'constructor']) {
    const { res, captured } = await runAgent({
      content: baseContent({ mode: 'draft', activePlanId: null }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      body: { goal: 'do a thing', mode: 'sequential', commandName },
      events: [],
    });
    assert.equal(res.statusCode, 400, `${commandName} must be refused`);
    assert.equal(res.jsonBody.code, 'UNKNOWN_COMMAND');
    assert.equal(captured.startAgent, null, `${commandName} must never reach the engine`);
  }
});

test('E2E: the engine receives the SERVER whitelist, not the body\'s', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    // The underpay shape: a 2-credit command carrying the image toolset.
    body: {
      goal: 'fix typos', mode: 'sequential', commandName: 'grammar',
      allowedTools: ['AskUserTool', 'ImageSearchTool', 'ImageGenTool', 'EditTool'],
    },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.deepEqual(captured.startAgent.allowedTools, ['EditTool'],
    'the body\'s tool list must be ignored entirely');
  assert.equal(captured.startAgent.mode, 'sequential');
  // Phase 4: the autonomous image pass is opt-in per command, and no command
  // opts in — so the engine must never be asked for it.
  assert.equal(captured.startAgent.imagePass, false);
  // Phase 2 of the follow-up: /grammar does not bill for images, so it must
  // be granted none. The engine grants nothing it was not asked for.
  assert.equal(captured.startAgent.imageBudget, 0);
});

test('E2E: the image command is granted an image budget, and it reaches the engine', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'illustrate it', mode: 'sequential', commandName: 'image' },
    disabledCommands: [], // /image ships off on price; enable it for this test
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(captured.startAgent.imageBudget, IMAGE_BUDGET_PER_RUN,
    'the tier that reserves the credit is the tier that sets the allowance');
});

test('E2E: a freeform run is granted no image budget', async () => {
  // Auto-write reaches the engine's widest image surface — its tool filter is
  // a blacklist that never hides the image tools — and bills 2 credits.
  const { captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'write the article', mode: 'freeform' },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.ok(!captured.startAgent.imageBudget, 'nothing bills freeform for images, so it gets none');
});

test('E2E: a non-canonical mode cannot skip the command gate', async () => {
  // "SEQUENTIAL" was billed as a slash command while routing around
  // slash-command enforcement, and the engine's exact-match dispatch then sent
  // it to the freeform agent.
  const { res, captured } = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'add an image', mode: 'SEQUENTIAL', commandName: 'image' },
    events: [],
  });
  assert.equal(res.statusCode, 403, 'casing must not dodge the disabled check');
  assert.equal(res.jsonBody.code, 'COMMAND_DISABLED');
  assert.equal(captured.startAgent, null);

  // An unrecognized mode is refused outright rather than silently treated as
  // freeform by one tier and sequential by another.
  const bogus = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'x', mode: 'turbo' },
    events: [],
  });
  assert.equal(bogus.res.statusCode, 400);
  assert.equal(bogus.res.jsonBody.code, 'UNKNOWN_MODE');
});

test('E2E: freeform forwards no tools, and the plan write keeps its nil whitelist', async () => {
  const freeform = await runAgent({
    content: baseContent({ mode: 'draft', activePlanId: null }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'rewrite the intro', mode: 'freeform', allowedTools: ['ImageGenTool'] },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(freeform.captured.startAgent.allowedTools, undefined,
    'freeform must forward no tools even when the body sends some');
  assert.equal(freeform.captured.startAgent.mode, 'freeform');

  // handleApprovePlan's shape: sequential, no commandName, on a plan awaiting
  // its article. Must pass, and must reach the engine with NO whitelist —
  // engine-nil is the whole-article governance the plan write depends on.
  const planWrite = await runAgent({
    content: baseContent(),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
    body: { goal: 'Write the full draft from the approved plan.', mode: 'sequential' },
    creditContext: { estimatedCredits: 100 },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(planWrite.res.statusCode, 200, 'the plan-approve write must not be refused');
  assert.equal(planWrite.captured.startAgent.allowedTools, undefined);
  // QA B64: the engine is told this is a draft run ("execute"), so the plan
  // sizes the run. Forwarded as "sequential" the engine ran its legacy pipeline
  // under the editor's 5-iteration default and a 6-section draft never finished.
  assert.equal(planWrite.captured.startAgent.mode, 'execute');
});

// ─── QA B24: deferred article counting ──────────────────────

const PENDING = {
  articleQuotaState: 'pending',
  articleQuotaCtx: { orgId: 'org1', userId: 'u1', isUserLevel: true, orgCounted: true, lifetime: true, quotaSource: null, workspaceId: null },
};

test('B24: first generation on a never-counted (pending) doc at the limit is refused', async () => {
  const { res, captured } = await runAgent({
    content: baseContent({ articleGeneratedAt: null, articleGeneratedPlanId: null, ...PENDING }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(res.statusCode, 429, 'this generation IS the article count, so it must fit the limit');
  assert.equal(res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
  assert.equal(captured.preDeduct, null);
});

test('B24: first generation on a pending doc counts the slot exactly once', async () => {
  const { captured } = await runAgent({
    content: baseContent({ articleGeneratedAt: null, articleGeneratedPlanId: null, ...PENDING }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 2 },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(captured.slotClaims, 1, 'the pending slot was claimed');
  assert.equal(captured.incremented, 1, 'counted once (the claim), not twice');
});

test('B24: first generation on an already-counted doc stays covered (no count, even at the limit)', async () => {
  const { res, captured } = await runAgent({
    content: baseContent({ articleGeneratedAt: null, articleGeneratedPlanId: null, articleQuotaState: 'counted' }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(res.statusCode, 200);
  assert.equal(captured.slotClaims, 0);
  assert.equal(captured.incremented, 0);
});

// ─── QA B39: a generation cut short by a system limit stays covered ──────
// The tester's account: Free, 2 of 3 articles used. `captured.incremented` is
// the only thing that moves the counter, so used-after = 2 + incremented.

const cutShort = (stopReason) => [
  { type: 'document_diff', patches: [{ op: 'replace' }] },
  { type: 'complete', completion: { stopReason, documentChanged: true } },
];
const FREE_2_OF_3 = { tier: 'free', limit: 3, limitType: 'lifetime', used: 2 };

test('B39: the tester\'s path. First draft cut short, reopen, re-approve, write: still 2 of 3', async () => {
  // 1. First write under plan P1 on a counted article, cut off at the turn limit.
  const first = await runAgent({
    content: baseContent({ activePlanId: P1, articleGeneratedAt: null, articleGeneratedPlanId: null, articleQuotaState: 'counted' }),
    quota: FREE_2_OF_3,
    events: cutShort('max_turns'),
  });
  assert.equal(first.captured.incremented, 0, 'first generation is covered: 2 of 3');
  assert.equal(String(first.captured.stamped.articleGeneratedPlanId), P1, 'the stamp is left where it was (Continue stays a cheap run)');
  assert.equal(first.captured.stamped.articleGenIncomplete, true, 'cut short: the generation is not delivered');
  assert.equal(first.captured.stamped.articleGenCoveredCount, 0);

  // 2. /reopen, re-approve as plan P2, Write the draft. Finishes this time.
  const second = await runAgent({
    content: baseContent({
      activePlanId: P2, articleGeneratedAt: new Date(), articleGeneratedPlanId: P1, articleQuotaState: 'counted',
      articleGenIncomplete: true, articleGenCoveredCount: 0,
    }),
    quota: FREE_2_OF_3,
    events: cutShort('writing_complete'),
  });
  assert.equal(second.res.statusCode, 200);
  assert.equal(second.captured.incremented, 0, 'covered: 2 of 3 used stays 2 of 3');
  assert.equal(String(second.captured.stamped.articleGeneratedPlanId), P2);
  assert.equal(second.captured.stamped.articleGenIncomplete, false, 'delivered: the cover is spent');
  assert.equal(second.captured.stamped.articleGenCoveredCount, 1);

  // 3. A further regeneration (plan P1 again as "a new plan") is an ordinary one: 3 of 3.
  const third = await runAgent({
    content: baseContent({
      activePlanId: P1, articleGeneratedAt: new Date(), articleGeneratedPlanId: P2, articleQuotaState: 'counted',
      articleGenIncomplete: false, articleGenCoveredCount: 1,
    }),
    quota: FREE_2_OF_3,
    events: cutShort('writing_complete'),
  });
  assert.equal(third.captured.incremented, 1, 'a regeneration of a delivered article uses a slot: 3 of 3');
});

test('B39: a covered generation is not refused at the limit (3 of 3 stays 3 of 3)', async () => {
  const { res, captured } = await runAgent({
    content: baseContent({ articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 },
    events: cutShort('writing_complete'),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(captured.incremented, 0);
});

test('B39: every system cut keeps the next generation covered; other endings do not', async () => {
  const run = async (events, extra = {}) => (await runAgent({
    content: baseContent({ activePlanId: P1, articleGeneratedAt: null, articleGeneratedPlanId: null, articleQuotaState: 'counted' }),
    quota: FREE_2_OF_3, events, ...extra,
  })).captured.stamped.articleGenIncomplete;

  for (const stop of ['max_turns', 'max_edits', 'edits_no_effect', 'max_iterations', 'token_budget', 'output_limit', 'repeated_tool_failure', 'api_error']) {
    assert.equal(await run(cutShort(stop)), true, `${stop} must leave the generation covered`);
  }
  for (const stop of ['writing_complete', 'done', 'all_steps_done', 'nudges_exhausted', 'stale', 'cancelled', 'user_stopped']) {
    assert.equal(await run(cutShort(stop)), false, `${stop} must not`);
  }
  // No completion at all (old engine, or a stream that just ended): not covered.
  assert.equal(await run([{ type: 'document_diff', patches: [] }]), false);
  // The writer dropped the connection after a write: their choice, not covered,
  // whatever the engine would have reported.
  assert.equal(await run([{ type: 'document_diff', patches: [] }], { abortAfterLast: true }), false);
});

test('B39: it cannot be farmed. At most two covered generations per article', async () => {
  // Covered retry #1, cut short again → still covered (1 of 2 used).
  const a = await runAgent({
    content: baseContent({ articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 }),
    quota: FREE_2_OF_3, events: cutShort('max_turns'),
  });
  assert.equal(a.captured.incremented, 0);
  assert.equal(a.captured.stamped.articleGenCoveredCount, 1);
  assert.equal(a.captured.stamped.articleGenIncomplete, true);

  // Covered retry #2, cut short again → the cap is reached, the mark is dropped.
  const b = await runAgent({
    content: baseContent({ articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 1 }),
    quota: FREE_2_OF_3, events: cutShort('max_turns'),
  });
  assert.equal(b.captured.incremented, 0);
  assert.equal(b.captured.stamped.articleGenCoveredCount, 2);
  assert.equal(b.captured.stamped.articleGenIncomplete, false, 'no third covered generation');

  // A third attempt uses a slot, and a hand-set mark past the cap is ignored.
  const c = await runAgent({
    content: baseContent({ articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 2 }),
    quota: FREE_2_OF_3, events: cutShort('max_turns'),
  });
  assert.equal(c.captured.incremented, 1, '3 of 3');
  const d = await runAgent({
    content: baseContent({ articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 2 }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 }, events: [],
  });
  assert.equal(d.res.statusCode, 429, 'past the cap the limit applies again');
});

test('B39: Continue that finishes the draft clears the mark; a Continue cut short keeps it', async () => {
  // Same plan as the stamp → not slot-gated (the Continue button's run).
  const samePlan = { activePlanId: P1, articleGeneratedPlanId: P1, articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 };
  const done = await runAgent({ content: baseContent(samePlan), quota: FREE_2_OF_3, events: cutShort('writing_complete') });
  assert.deepEqual(done.captured.stamped, { articleGenIncomplete: false }, 'delivered by Continue: no free regeneration is left over');
  assert.equal(done.captured.incremented, 0, 'Continue never uses a slot');

  const cut = await runAgent({ content: baseContent(samePlan), quota: FREE_2_OF_3, events: cutShort('max_turns') });
  assert.equal(cut.captured.stamped, null, 'still incomplete: nothing is rewritten');
  assert.equal(cut.captured.incremented, 0);
});

test('B39: articles stamped before this change are complete (no free regeneration)', async () => {
  const { captured } = await runAgent({
    content: baseContent({ articleQuotaState: 'counted' }), // no articleGenIncomplete field
    quota: FREE_2_OF_3, events: cutShort('writing_complete'),
  });
  assert.equal(captured.incremented, 1);
});

test('B39: paid tiers keep the article price on a covered generation; only the slot is skipped', async () => {
  const { captured } = await runAgent({
    content: baseContent({ articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 }),
    quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 },
    creditContext: { estimatedCredits: 100 },
    events: cutShort('writing_complete'),
  });
  assert.equal(captured.preDeduct, 100, 'still reserved as an article write');
  assert.equal(captured.incremented, 0, '10 of 50 stays 10 of 50');
});

// ─── QA B44: an editing command while a plan is open ─────────────────────

test('B44: a slash command in plan mode is refused 409 before any session, credit or engine work', async () => {
  const { res, captured } = await runAgent({
    content: baseContent({ mode: 'plan', activePlanId: null, articleGeneratedAt: null, articleGeneratedPlanId: null }),
    quota: FREE_2_OF_3,
    body: { goal: 'fix grammar', mode: 'sequential', commandName: 'grammar' },
    creditContext: { estimatedCredits: 2 },
    events: [{ type: 'document_diff', patches: [] }],
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.jsonBody.code, 'PLAN_MODE_ACTIVE');
  assert.match(res.jsonBody.error, /plan in progress/);
  assert.doesNotMatch(res.jsonBody.error, /session|autonomous|—/);
  assert.equal(captured.preDeduct, null, 'no credit reservation');
  assert.equal(captured.startAgent, null, 'the engine was never called');
  assert.equal(res.headersSent, false);
  assert.equal(aiController.activeAgentRuns.size, 0, 'no run slot left reserved');
});

test('B44: a freeform message in plan mode still runs (it refines the plan)', async () => {
  const { res, captured } = await runAgent({
    content: baseContent({ mode: 'plan', activePlanId: null, articleGeneratedAt: null, articleGeneratedPlanId: null }),
    quota: FREE_2_OF_3,
    body: { goal: 'make it 6 sections', mode: 'freeform' },
    events: [{ type: 'text_delta', text: 'ok' }],
  });
  // This harness has no context-file key, so plan-mode session setup itself
  // stops the run later; what matters here is that the command gate let it by.
  assert.notEqual(res.jsonBody?.code, 'PLAN_MODE_ACTIVE');
  assert.notEqual(res.statusCode, 409);
  void captured;
});

// ─── QA R9 8: plans only for new articles ────────────────────────────────
// On an article with content, an open plan is closed before any gate, so no
// command is paused by it (B99), and the engine is given chat mode with the
// planning tools off (articleHasBody).
const R9_BODY = [{ id: 'h', type: 'h1', text: 'AI search optimization' }, { id: 'p', type: 'p', text: 'This article already has content.' }];

async function withPlanClose(close, fn) {
  const saved = [['findOne', Plan.findOne], ['closeOpenPlansForExistingArticle', Plan.closeOpenPlansForExistingArticle]];
  Plan.findOne = () => ({ select: async () => ({ _id: 'draft-r9' }) });
  Plan.closeOpenPlansForExistingArticle = close;
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) Plan[k] = v;
  }
}

test('QA R9 8: a command on an article with content and an open plan closes the plan first and runs', async () => {
  let closes = 0;
  const content = baseContent({ mode: 'plan', activePlanId: null, articleGeneratedAt: null, articleGeneratedPlanId: null, blocks: R9_BODY });
  const { res, captured } = await withPlanClose(
    async () => { closes++; return { closed: true, closedPlans: [{ _id: 'draft-r9', version: 2 }], mode: 'chat', revivedParent: null }; },
    () => runAgent({
      content,
      quota: FREE_2_OF_3,
      body: { goal: 'fix grammar', mode: 'sequential', commandName: 'grammar' },
      creditContext: { estimatedCredits: 2 },
      events: [{ type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
    }),
  );
  assert.equal(closes, 1);
  assert.notEqual(res.jsonBody?.code, 'PLAN_MODE_ACTIVE');
  assert.ok(captured.startAgent, 'the command ran');
  assert.equal(captured.pushedMode, 'chat');
  assert.equal(content.mode, 'chat', 'the run sees the article as it is now');
  // QA R9 5: /grammar is a scoped command; with no pick the engine reads its scope.
  assert.deepEqual(captured.startAgent.extra, { articleHasBody: true, scope: { kind: 'typed', command: 'grammar' } });
  const closedEvents = res.chunks.filter((c) => c.includes('"type":"plan_closed"'));
  assert.equal(closedEvents.length, 1, 'the editor is told, once');
  assert.match(closedEvents[0], /Plans are only used for new articles\. Your article was not changed\./);
});

test('QA R9 8: when the close fails, the command still runs and the engine still gets chat mode', async () => {
  const realError = console.error;
  console.error = () => {};
  let out;
  try {
    out = await withPlanClose(
      async () => { throw new Error('legacy plan'); },
      () => runAgent({
        content: baseContent({ mode: 'plan', activePlanId: null, articleGeneratedAt: null, articleGeneratedPlanId: null, blocks: R9_BODY }),
        quota: FREE_2_OF_3,
        body: { goal: 'fix grammar', mode: 'sequential', commandName: 'grammar' },
        creditContext: { estimatedCredits: 2 },
        events: [{ type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
      }),
    );
  } finally {
    console.error = realError;
  }
  const { res, captured } = out;
  assert.notEqual(res.jsonBody?.code, 'PLAN_MODE_ACTIVE', 'not paused: PLAN_MODE_ACTIVE is for a new article only');
  assert.ok(captured.startAgent);
  assert.equal(captured.pushedMode, 'chat', 'engineSessionMode never gives plan mode to an article with content');
  assert.equal(res.chunks.some((c) => c.includes('"plan_closed"')), false);
});

test('QA R9 8: a typed message on an article with content tells the engine; Write the draft does not', async () => {
  // No open plan: nothing to close.
  const realFindOne = Plan.findOne;
  Plan.findOne = () => ({ select: async () => null });
  let typed;
  let draft;
  try {
    typed = await runAgent({
      content: baseContent({ mode: 'chat', activePlanId: null, articleGeneratedAt: null, articleGeneratedPlanId: null, blocks: R9_BODY }),
      quota: FREE_2_OF_3,
      body: { goal: 'Outline for this article: H1 plus 5 H2 sections, about 1,500 words.', mode: 'freeform' },
      events: [{ type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
    });
    // The draft of a half-written new article keeps its planning (the new-article flow).
    draft = await runAgent({
      content: baseContent({ blocks: R9_BODY }),
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 1 },
      events: [{ type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
    });
  } finally {
    Plan.findOne = realFindOne;
  }
  assert.deepEqual(typed.captured.startAgent.extra, { articleHasBody: true });
  assert.equal(typed.res.chunks.some((c) => c.includes('"plan_closed"')), false, 'nothing was closed, so nothing is said');
  assert.ok(draft.captured.startAgent, 'the draft run started');
  assert.equal(draft.captured.startAgent.mode, 'execute');
  assert.deepEqual(draft.captured.startAgent.extra, { articleHasBody: false });
});

// ─── Plan draft run: NEW shape (mode "execute") vs OLD shape (sequential) ──
// The editor now sends "Write the draft" and Continue as mode "execute"; old
// tabs still send sequential with no commandName. Money, quota and the engine
// mode must be identical for both.

const { agentRunCredits } = require('../src/config/creditRules');
const DRAFT_GOAL = 'Write the full draft from the approved plan.';
const NEW_SHAPE = { goal: DRAFT_GOAL, mode: 'execute', maxIterations: 5, writerId: 'tab-1' };
const OLD_SHAPE = { goal: DRAFT_GOAL, mode: 'sequential', maxIterations: 5, writerId: 'tab-1' };
// The route's own estimate (workspaceRoutes estAgent), so the reservation is
// the real one for each body.
const reserve = (body, content, tier) => agentRunCredits(classifyAgentRun(body, content), { tier, images: IMAGE_BUDGET_PER_RUN });

async function draftRun(body, { contentOver = {}, quota, events, tier, ...rest }) {
  const content = baseContent({ activePlanId: P2, articleGeneratedAt: null, articleGeneratedPlanId: null, ...contentOver });
  const estimatedCredits = reserve(body, content, tier || quota.tier);
  const out = await runAgent({ content, quota, body, events, creditContext: { estimatedCredits, tier: tier || quota.tier }, ...rest });
  return { ...out, estimatedCredits, usedAfter: quota.used + out.captured.incremented };
}

// Launch pricing (px/SPEC.md P15): an article is a COUNT only, 0 credits on
// every tier; the slot gate is the only meter. (The settlement semantics for a
// non-zero reservation stay covered by the tests that pass estimatedCredits.)
test('draft run: first draft prices the article at 0 credits (count only), paid and free, in both shapes', async () => {
  for (const body of [NEW_SHAPE, OLD_SHAPE]) {
    const paid = await draftRun(body, {
      contentOver: { articleQuotaState: 'counted' },
      quota: { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 },
      events: cutShort('writing_complete'),
    });
    assert.equal(paid.estimatedCredits, 0, `${body.mode}: articleGenerate is count-only on a paid tier`);
    assert.equal(paid.captured.settle, null, `${body.mode}: nothing reserved, nothing settled`);
    assert.equal(paid.captured.refunded, 0);
    assert.equal(paid.captured.startAgent.mode, 'execute', `${body.mode}: the engine is told "execute"`);
    assert.equal(paid.captured.startAgent.allowedTools, undefined);

    const free = await draftRun(body, {
      contentOver: { articleQuotaState: 'counted' },
      quota: FREE_2_OF_3,
      events: cutShort('writing_complete'),
    });
    assert.equal(free.estimatedCredits, 0, `${body.mode}: the free bundle prices the article at 0`);
    assert.equal(free.captured.settle, null, `${body.mode}: nothing reserved, nothing settled`);
  }
});

test('draft run: first draft on a never-counted article counts the slot exactly once (2 of 3 -> 3 of 3), both shapes', async () => {
  for (const body of [NEW_SHAPE, OLD_SHAPE]) {
    const r = await draftRun(body, { contentOver: { ...PENDING }, quota: FREE_2_OF_3, events: cutShort('writing_complete') });
    assert.equal(r.res.statusCode, 200);
    assert.equal(r.captured.slotClaims, 1, `${body.mode}: slot claimed once`);
    assert.equal(r.usedAfter, 3, `${body.mode}: 2 of 3 -> 3 of 3`);
    assert.ok(r.captured.stamped.articleGeneratedAt instanceof Date, `${body.mode}: article stamped`);
    assert.equal(String(r.captured.stamped.articleGeneratedPlanId), P2);
    assert.equal(r.captured.stamped.articleGenIncomplete, false);
  }
});

test('draft run: a truncated first draft marks the generation incomplete, both shapes', async () => {
  for (const body of [NEW_SHAPE, OLD_SHAPE]) {
    for (const stop of ['max_turns', 'max_edits', 'edits_no_effect']) {
      const r = await draftRun(body, { contentOver: { articleQuotaState: 'counted' }, quota: FREE_2_OF_3, events: cutShort(stop) });
      assert.equal(r.captured.stamped.articleGenIncomplete, true, `${body.mode}/${stop}`);
      assert.equal(r.usedAfter, 2, `${body.mode}/${stop}: covered first generation, still 2 of 3`);
      assert.equal(r.captured.modeSet, null, `${body.mode}/${stop}: an unfinished draft stays in execute mode`);
    }
  }
});

test('draft run: Continue (new shape) costs the small fee, uses no slot, and clears the mark on completion', async () => {
  const stamped = { activePlanId: P1, articleGeneratedAt: new Date(), articleGeneratedPlanId: P1, articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 };
  const paidQuota = { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 };
  for (const stop of ['writing_complete', 'done']) {
    const done = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: paidQuota, events: cutShort(stop) });
    assert.equal(done.estimatedCredits, 2, 'Continue is an inlineAction: 2 credits');
    assert.equal(done.captured.preDeduct, 2);
    assert.deepEqual(done.captured.settle, { txId: 'tx1', actual: 2 });
    assert.equal(done.usedAfter, 10, 'slot count unchanged');
    assert.deepEqual(done.captured.stamped, { articleGenIncomplete: false }, `${stop}: mark cleared, nothing re-stamped`);
    assert.equal(done.captured.startAgent.mode, 'execute');
  }
  const cut = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: FREE_2_OF_3, events: cutShort('max_turns') });
  assert.equal(cut.captured.stamped, null, 'a Continue cut short leaves the mark');
  assert.equal(cut.usedAfter, 2);
  // Free tier Continue at the limit is not refused and not counted.
  const atLimit = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 }, events: cutShort('writing_complete') });
  assert.equal(atLimit.res.statusCode, 200);
  assert.equal(atLimit.usedAfter, 3);
});

test('draft run: a draft that wrote nothing charges 0 and uses no slot; Stop after a write charges no credits (count only, both shapes)', async () => {
  const paidQuota = { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 };
  for (const body of [NEW_SHAPE, OLD_SHAPE]) {
    const noWrite = await draftRun(body, {
      contentOver: { articleQuotaState: 'counted' }, quota: paidQuota,
      events: [{ type: 'text_delta', text: 'thinking' }, { type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
    });
    assert.ok(!noWrite.captured.preDeduct, `${body.mode}: P15 nothing reserved`);
    assert.equal(noWrite.captured.settle, null, `${body.mode}: no charge`);
    assert.equal(noWrite.captured.stamped, null);
    assert.equal(noWrite.usedAfter, 10);

    const stopped = await draftRun(body, {
      contentOver: { articleQuotaState: 'counted' }, quota: paidQuota,
      events: [{ type: 'document_diff', patches: [{ op: 'replace' }] }], abortAfterLast: true,
    });
    assert.equal(stopped.captured.settle, null, `${body.mode}: P15 a stopped draft costs no credits`);
    assert.equal(stopped.captured.modeSet, null, `${body.mode}: a stopped draft stays in execute mode`);
  }
});

test('QA R5 E1: a draft whose writer leaves mid-run (no Stop) is detached: it finishes, is charged as delivered and goes back to chat mode', async () => {
  const paidQuota = { tier: 'professional', limit: 50, limitType: 'monthly', used: 10 };
  for (const body of [NEW_SHAPE, OLD_SHAPE]) {
    // Back to articles after the first section: the socket goes, the run does not.
    const left = await draftRun(body, { contentOver: { articleQuotaState: 'counted' }, quota: paidQuota, events: cutShort('writing_complete'), dropAt: 1 });
    assert.equal(left.captured.refunded, 0, `${body.mode}: the article was written, nothing refunded`);
    assert.equal(left.captured.settle, null, `${body.mode}: P15 the article costs no credits (count only)`);
    assert.equal(left.captured.stamped.articleGenIncomplete, false, `${body.mode}: a finished draft, not a stopped one`);
    assert.equal(left.captured.modeSet?.mode, 'chat', `${body.mode}: the article goes back to chat mode for the reopened editor`);
    assert.equal(left.res.chunks.some((c) => c.includes('"complete"')), false, `${body.mode}: nothing is sent after the writer left`);
  }
});

// ─── Execute to chat on completion ─────────────────────────────────────────

test('draft complete (writing_complete): the article goes back to chat mode before the stream ends, plan kept', async () => {
  for (const body of [NEW_SHAPE, OLD_SHAPE]) {
    const r = await draftRun(body, { contentOver: { articleQuotaState: 'counted' }, quota: FREE_2_OF_3, events: cutShort('writing_complete') });
    assert.equal(r.captured.modeSet?.mode, 'chat', body.mode);
    assert.equal(r.captured.modeSet.filter.mode, 'execute', 'only from execute mode');
    assert.equal(String(r.captured.modeSet.filter.activePlanId), P2, 'only under the plan the run started with');
    // The stamp was written while the article was still in execute mode.
    assert.equal(String(r.captured.stamped.articleGeneratedPlanId), P2);
    assert.equal('activePlanId' in r.captured.stamped, false, 'the active plan is not cleared');
  }
});

test('draft complete by conformance: a nudges_exhausted ending with every planned section written goes to chat; a missing section does not', async () => {
  const planDoc = { sections: [{ id: 's1', heading: 'Intro', level: 2 }, { id: 's2', heading: 'Pricing', level: 2 }] };
  const full = '# Title\n\n## Intro\n\nSome words here about the intro.\n\n## Pricing\n\nSome words here about pricing.\n';
  const partial = '# Title\n\n## Intro\n\nSome words here about the intro.\n';
  const ending = (doc) => [
    { type: 'document_diff', patches: [{ op: 'replace' }], documentContent: doc },
    { type: 'complete', completion: { stopReason: 'nudges_exhausted', documentChanged: true } },
  ];
  const stamped = { activePlanId: P1, articleGeneratedAt: new Date(), articleGeneratedPlanId: P1, articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 };
  const done = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: FREE_2_OF_3, events: ending(full), planDoc });
  assert.equal(done.captured.modeSet?.mode, 'chat');
  assert.deepEqual(done.captured.stamped, { articleGenIncomplete: false }, 'a Continue that finished the draft clears the mark');
  const notDone = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: FREE_2_OF_3, events: ending(partial), planDoc });
  assert.equal(notDone.captured.modeSet, null, 'a missing section keeps execute mode');
  assert.equal(notDone.captured.stamped, null);
  // No plan to check against and no writing_complete: left as is.
  const unknown = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: FREE_2_OF_3, events: ending(full) });
  assert.equal(unknown.captured.modeSet, null);
});

test('draft complete by conformance (v6): 20 to 50% word drift does not hold the draft back; a stub section does', async () => {
  const words = (n) => Array(n).fill('word').join(' ');
  const planDoc = { sections: [
    { id: 's1', heading: 'Intro', headingLevel: 2, wordTarget: 100 },
    { id: 's2', heading: 'Pricing', headingLevel: 2, wordTarget: 100 },
  ] };
  const ending = (doc) => [
    { type: 'document_diff', patches: [{ op: 'replace' }], documentContent: doc },
    { type: 'complete', completion: { stopReason: 'nudges_exhausted', documentChanged: true } },
  ];
  const stamped = { activePlanId: P1, articleGeneratedAt: new Date(), articleGeneratedPlanId: P1, articleQuotaState: 'counted', articleGenIncomplete: true, articleGenCoveredCount: 0 };
  // 65% and 145% of budget: the engine's own gate calls this finished.
  const drifted = `# Title\n\n## Intro\n\n${words(65)}\n\n## Pricing\n\n${words(145)}\n`;
  const done = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: FREE_2_OF_3, events: ending(drifted), planDoc });
  assert.equal(done.captured.modeSet?.mode, 'chat', 'moderate length drift is advisory');
  assert.deepEqual(done.captured.stamped, { articleGenIncomplete: false });
  // 20% of budget is a stub, not a written section.
  const stub = `# Title\n\n## Intro\n\n${words(100)}\n\n## Pricing\n\n${words(20)}\n`;
  const notDone = await draftRun(NEW_SHAPE, { contentOver: stamped, quota: FREE_2_OF_3, events: ending(stub), planDoc });
  assert.equal(notDone.captured.modeSet, null, 'a stub section keeps execute mode');
  assert.equal(notDone.captured.stamped, null);
});

test('a non-draft run never changes the mode', async () => {
  const { captured } = await runAgent({
    content: baseContent({ mode: 'chat', activePlanId: P1, articleGeneratedPlanId: P1 }),
    quota: FREE_2_OF_3, body: { goal: 'tighten the intro', mode: 'freeform' },
    events: cutShort('done'),
  });
  assert.equal(captured.modeSet, null);
});

// ─── QA R9 5: command scope on the agent route ──────────────────────────────

const threadService = require('../src/services/threadService');
const SCOPE_BODY = [
  { id: 'h', type: 'h1', text: 'Guide' },
  { id: 'gaps', type: 'h2', text: 'Competitor gaps' },
  { id: 'gp', type: 'p', text: 'The biggest gap is one missing table.' },
  { id: 'links', type: 'h2', text: 'Links and sources' },
  { id: 'lp', type: 'p', text: 'Answer engines read guides.' },
];
const scopeContent = () => baseContent({ mode: 'chat', activePlanId: null, articleGeneratedAt: null, articleGeneratedPlanId: null, blocks: SCOPE_BODY });

// The thread writes of a run, captured (the thread flag is off in tests).
async function withThreadRows(fn) {
  const rows = [];
  const scopes = [];
  const names = ['getOrCreateActiveThread', 'appendMessage', 'setUserRowScope', 'recordTurns', 'markSteersApplied', 'maybeCompactThread'];
  const saved = names.map((n) => [n, threadService[n]]);
  threadService.getOrCreateActiveThread = async () => ({ _id: 't1' });
  threadService.appendMessage = async (_t, row) => { rows.push(row); return { seq: rows.length - 1, threadId: 't1' }; };
  threadService.setUserRowScope = async (_t, runId, scope) => { scopes.push({ runId, scope }); };
  threadService.recordTurns = async () => {};
  threadService.markSteersApplied = () => {};
  threadService.maybeCompactThread = async () => {};
  try {
    return { ...(await fn()), rows, scopes };
  } finally {
    for (const [n, f] of saved) threadService[n] = f;
  }
}

test('QA R9 5: a picked section that is no longer there is refused before any hold, free, with no trace', async () => {
  const realWarn = console.warn;
  console.warn = () => {};
  let out;
  try {
    out = await withThreadRows(() => runAgent({
      content: scopeContent(), quota: FREE_2_OF_3, creditContext: { estimatedCredits: 25 },
      body: { goal: 'rewrite', mode: 'sequential', commandName: 'humanize', scope: { kind: 'section', startBlockId: 'gone', endBlockId: 'gone' } },
      events: [],
    }));
  } finally {
    console.warn = realWarn;
  }
  assert.equal(out.res.statusCode, 409);
  assert.equal(out.res.jsonBody.code, 'SCOPE_STALE');
  assert.match(out.res.jsonBody.error, /The section you picked is no longer in the article/);
  assert.equal(out.captured.preDeduct, null, 'nothing reserved');
  assert.equal(out.captured.startAgent, null, 'the engine was never called');
  assert.equal(out.rows.length, 0, 'no thread row');
  assert.equal(aiController.activeAgentRuns.size, 0, 'the run slot is freed');
});

test('QA R9 5: a picked section reaches the engine as verifiable spans, and the bubble gets it at once and after a reload', async () => {
  const { res, captured, rows } = await withThreadRows(() => runAgent({
    content: scopeContent(), quota: FREE_2_OF_3, creditContext: { estimatedCredits: 25 },
    body: {
      goal: 'TASK\n\nUser instruction: Link one source.', mode: 'sequential', commandName: 'external-link', displayLabel: '/external-link',
      instruction: 'Link   one source.', scope: { kind: 'section', startBlockId: 'links', endBlockId: 'lp' },
    },
    events: [{ type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
  }));
  assert.deepEqual(captured.startAgent.extra.scope, {
    kind: 'section', how: 'picked', command: 'external-link', label: 'Links and sources', desc: 'the "Links and sources" section',
    heading: '## Links and sources', spans: [{ fromLine: 6, toLine: 9, first: '## Links and sources' }],
  });
  const init = res.chunks.find((c) => c.includes('"type":"session_init"'));
  assert.match(init, /"scope":\{"kind":"section","label":"Links and sources","how":"picked"\}/);
  const user = rows.find((r) => r.kind === 'user');
  assert.equal(user.meta.instruction, 'Link one source.');
  assert.equal(user.meta.scopeKind, 'section');
  assert.equal(user.meta.scopeLabel, 'Links and sources');
  assert.equal(user.meta.scopeBlockId, 'links');
});

test('QA R9 5: with no pick the engine reads the scope, and the run\'s user row is given it', async () => {
  const { captured, rows, scopes, res } = await withThreadRows(() => runAgent({
    content: scopeContent(), quota: FREE_2_OF_3, creditContext: { estimatedCredits: 2 },
    body: { goal: 'TASK\n\nUser instruction: Fix the grammar in the Competitor gaps section.', mode: 'sequential', commandName: 'grammar', instruction: 'Fix the grammar in the Competitor gaps section.' },
    events: [
      { type: 'run_scope', scope: { kind: 'section', label: 'Competitor gaps', how: 'typed' } },
      { type: 'complete', completion: { stopReason: 'done', documentChanged: false } },
    ],
  }));
  assert.deepEqual(captured.startAgent.extra.scope, { kind: 'typed', command: 'grammar' });
  assert.ok(res.chunks.some((c) => c.includes('"type":"run_scope"')), 'the engine event reaches the editor');
  const user = rows.find((r) => r.kind === 'user');
  assert.equal(user.meta.scopeKind, undefined, 'unknown until the engine reads it');
  assert.equal(scopes.length, 1);
  assert.deepEqual(scopes[0].scope, { scopeKind: 'section', scopeLabel: 'Competitor gaps' });
});

test('QA R9 5: an unknown heading the engine stops on settles at 0', async () => {
  const line = 'Nothing was changed and you were not charged. This article has no heading called “Pricing”. Its headings are “Competitor gaps” and “Links and sources”. Pick one in “Apply to”, then run /humanize again.';
  const { captured, rows } = await withThreadRows(() => runAgent({
    content: scopeContent(), quota: FREE_2_OF_3, creditContext: { estimatedCredits: 25 },
    body: { goal: 'TASK\n\nUser instruction: Rewrite only the Pricing section', mode: 'sequential', commandName: 'humanize', instruction: 'Rewrite only the Pricing section' },
    events: [{ type: 'complete', fullText: line, completion: { stopReason: 'scope_not_found', documentChanged: false, closingSummary: line, finalText: line, scopeChoice: { reason: 'scope_not_found', named: 'Pricing', of: 2, headings: [] } } }],
  }));
  assert.equal(captured.preDeduct, 25);
  assert.equal(captured.settle, null, 'not settled to a charge');
  assert.equal(captured.refunded, 1, 'the reservation is refunded in full');
  const reply = rows.find((r) => r.kind === 'assistant');
  assert.equal(reply.meta.stopReason, 'scope_not_found');
  assert.equal(reply.meta.charged, 0);
  assert.match(reply.text, /This article has no heading called “Pricing”\./);
});
