'use strict';

// Phase 6 review (QA B09/B81): the AI routes now answer a caught error through
// clientPresenter, which replaces unknown text with generic copy. This file
// pins the other half of that contract: every refusal our own code words for
// the writer still arrives with ITS text and ITS status code, and "Nothing was
// charged" is true when the run could not start.
//
// Drives the real aiController.agent()/chat()/uploadImage() with collaborators
// monkey-patched (no network, no MongoDB).

process.env.SETUP_RETRY_DELAY_MS = '0';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const aiController = require('../src/controllers/aiController');
const clientPresenter = require('../src/services/clientPresenter');
const writingEngine = require('../src/services/writingEngine');
const imageStorage = require('../src/services/imageStorage');
const systemSettings = require('../src/services/systemSettingsService');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const threadService = require('../src/services/threadService');
const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const { rejectIfDone } = require('../src/middleware/lockGuard');

const RAW = /Writing Engine|\(\d{3}\)|push (brief|document)|ECONN|stack|at .*\.js/;

function makeRes() {
  const res = {
    statusCode: 200, jsonBody: null, headersSent: false, chunks: [], ended: false, writableEnded: false,
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; return res; },
    writeHead(c) { res.statusCode = c; res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() { res.ended = true; res.writableEnded = true; },
    on() {},
  };
  return res;
}

function sseEvents(res) {
  return res.chunks
    .flatMap((c) => c.split('\n'))
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
}

function sseBody(events) {
  const enc = new TextEncoder();
  const chunks = events.map((e) => enc.encode(`data: ${JSON.stringify(e)}\n\n`));
  let i = 0;
  return { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) };
}

let seq = 0;
const makeContent = (over = {}) => ({
  _id: `c-wfe-${++seq}`, workspaceId: 'w1', contentNumber: 1, blocks: [{ type: 'p', text: 'Body text.' }],
  mode: 'chat', targetKeywords: ['kw'], articleQuotaState: 'counted', ...over,
});

/**
 * Run a handler with everything stubbed.
 * @param {'agent'|'chat'|'uploadImage'} handler
 */
async function run(handler, { content = makeContent(), body, engine = {}, credit = {}, quota = { tier: 'pro', limit: 100, used: 0 }, thread = {}, disabledCommands, userId = 'u1' } = {}) {
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const captured = { preDeduct: 0, refunded: 0, settled: 0, startAgent: 0, appended: [] };
  const logs = [];
  const con = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...a) => logs.push(a.map(String).join(' '));
  console.warn = (...a) => logs.push(a.map(String).join(' '));
  console.log = (...a) => logs.push(a.map(String).join(' '));

  if (disabledCommands) {
    const real = systemSettings.getSettings();
    stub(systemSettings, 'getSettings', () => ({ ...real, disabledAgentCommands: disabledCommands }));
  }
  stub(Content, 'findByNumber', async () => content);
  stub(Content, 'findByIdAndUpdate', async () => ({}));
  stub(Content, 'findOneAndUpdate', async () => null);
  stub(Content, 'updateOne', async () => ({ modifiedCount: 0, matchedCount: 0 }));
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1', workspaceNumber: 1 }), workspaceNumber: 1 }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  stub(Plan, 'findById', async () => null);
  stub(UsageTracker, 'getCount', async () => quota.used);
  stub(UserUsageTracker, 'getCount', async () => quota.used);
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: quota.tier, config: { maxArticlesPerMonth: quota.limit, articleLimitType: quota.limitType || 'monthly' } }));
  stub(tierService, 'incrementQuota', async () => {});
  stub(creditService, 'preDeduct', credit.preDeduct || (async (_o, _u, amount) => { captured.preDeduct++; return { transactionId: amount > 0 ? 'tx1' : null }; }));
  stub(creditService, 'settle', async () => { captured.settled++; return { refunded: 0 }; });
  stub(creditService, 'refund', async () => { captured.refunded++; return { refunded: 0 }; });

  stub(threadService, 'getActiveThreadStamp', thread.getActiveThreadStamp || (async () => null));
  stub(threadService, 'getReplayPayload', thread.getReplayPayload || (async () => null));
  stub(threadService, 'getOrCreateActiveThread', async () => null);
  stub(threadService, 'appendMessage', async (_t, row) => { captured.appended.push(row); return null; });
  stub(threadService, 'recordTurns', async () => {});
  stub(threadService, 'maybeCompactThread', async () => {});

  for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig', 'seedMessages']) {
    stub(writingEngine, m, async () => {});
  }
  stub(writingEngine, 'createSession', async () => `sess-${content._id}`);
  stub(writingEngine, 'getEngineCapabilities', async () => ({ imageStorage: 'b2' }));
  stub(writingEngine, 'startAgent', async () => { captured.startAgent++; return { body: sseBody([{ type: 'complete' }]) }; });
  stub(writingEngine, 'sendChatMessageStream', async () => ({ body: sseBody([{ type: 'complete' }]) }));
  for (const [k, fn] of Object.entries(engine)) stub(writingEngine, k, fn);

  const req = {
    params: { workspaceNumber: '1', contentNumber: '1' },
    workspace: { _id: 'w1', organizationId: 'org1' },
    user: { userId },
    body: body || (handler === 'chat' ? { prompt: 'make it shorter' } : { goal: 'write it', mode: 'freeform' }),
    creditContext: { orgId: 'org1', userId, workspaceId: 'w1', deductionEnabled: true, featureKey: handler === 'chat' ? 'aiChat' : 'aiAgent', tier: quota.tier, estimatedCredits: 2 },
    on() {},
  };
  const res = makeRes();
  try {
    await aiController[handler](req, res);
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, orig] = saved[i]; o[k] = orig; }
    Object.assign(console, con);
    aiController.contentSessionMap.delete(String(content._id));
    aiController.activeAgentRuns.delete(String(content._id));
  }
  return { res, captured, logs };
}

const engineErr = (what, status) => {
  const e = new Error(`Writing Engine: ${what} failed (${status})`);
  e.status = status;
  return e;
};

// ── Refusals our own code words for the writer keep text and status ────────

test('done lock: 409 ARTICLE_DONE with the reopen copy (route guard, before the handler)', async () => {
  const saved = Content.findOne;
  Content.findOne = async () => ({ status: 'done' });
  try {
    const res = makeRes();
    let nexted = false;
    await rejectIfDone()({ workspace: { _id: 'w1' }, params: { contentNumber: '1' } }, res, () => { nexted = true; });
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 409);
    assert.equal(res.jsonBody.code, 'ARTICLE_DONE');
    assert.equal(res.jsonBody.error, 'This article is marked done. Reopen it as a draft to use the AI on it.');
  } finally {
    Content.findOne = saved;
  }
});

test('locked content: 403 with the upgrade copy', async () => {
  const { res } = await run('agent', { content: makeContent({ locked: true }) });
  assert.equal(res.statusCode, 403);
  assert.equal(res.jsonBody.error, 'This content is locked. Upgrade your plan to regain access.');
  assert.equal(res.jsonBody.locked, true);
});

test('out of credits: 402 INSUFFICIENT_CREDITS with the credit service text (agent and chat)', async () => {
  const preDeduct = async () => { throw new Error('Not enough credits. You need 10 and have 3.'); };
  for (const handler of ['agent', 'chat']) {
    const { res, captured } = await run(handler, { credit: { preDeduct } });
    assert.equal(res.statusCode, 402, handler);
    assert.equal(res.jsonBody.code, 'INSUFFICIENT_CREDITS', handler);
    assert.equal(res.jsonBody.error, 'Not enough credits. You need 10 and have 3.', handler);
    assert.equal(captured.refunded, 0, handler);
  }
});

test('article limit: 429 ARTICLE_LIMIT_REACHED with the plan copy', async () => {
  const P1 = new mongoose.Types.ObjectId();
  const P2 = new mongoose.Types.ObjectId();
  const { res, captured } = await run('agent', {
    content: makeContent({ mode: 'execute', activePlanId: P2, articleGeneratedAt: new Date('2026-01-01'), articleGeneratedPlanId: P1, blocks: [] }),
    quota: { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 },
    // The new outline's draft (Write the draft); QA R6: a typed message is not slot-gated.
    body: { goal: 'Write the full draft from the approved plan.', mode: 'execute' },
  });
  assert.equal(res.statusCode, 429);
  assert.equal(res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
  assert.match(res.jsonBody.error, /upgrade/i);
  assert.equal(captured.preDeduct, 0);
});

test('a live run on the document: 409 busy with its own sentence', async () => {
  const content = makeContent();
  aiController.activeAgentRuns.set(String(content._id), { runId: 'other', sessionId: 's', userId: 'someone' });
  const { res } = await run('agent', { content });
  assert.equal(res.statusCode, 409);
  assert.equal(res.jsonBody.code, 'busy');
  assert.equal(res.jsonBody.error, 'Another AI run is still working on this document. Wait for it to finish (or stop it), then try again.');
});

test('a switched-off command: 403 COMMAND_DISABLED with the command copy', async () => {
  const { res } = await run('agent', {
    body: { goal: 'x', mode: 'sequential', commandName: 'grammar' },
    disabledCommands: ['grammar'],
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.jsonBody.code, 'COMMAND_DISABLED');
  assert.match(res.jsonBody.error, /^\/grammar is switched off at the moment/);
});

test('validation: 400 keeps its own text', async () => {
  const a = await run('agent', { body: { goal: '' } });
  assert.equal(a.res.statusCode, 400);
  assert.equal(a.res.jsonBody.error, 'goal is required');
  const c = await run('chat', { body: { prompt: '   ' } });
  assert.equal(c.res.statusCode, 400);
  assert.equal(c.res.jsonBody.error, 'prompt is required');
});

test('plan mode without context: the SSE error keeps the plan copy and code', async () => {
  const saved = process.env.INTERNAL_API_KEY;
  process.env.INTERNAL_API_KEY = 'test-internal-key';
  try {
    const { res, captured } = await run('agent', {
      // QA R9 8: plan mode is only for a new article (no body yet).
      content: makeContent({ mode: 'plan', blocks: [{ type: 'h1', text: 'A new article' }] }),
      engine: { pushCFSConfig: async () => { throw engineErr('push cfs', 400); } },
    });
    assert.equal(res.statusCode, 200);
    const [ev] = sseEvents(res);
    assert.equal(ev.type, 'error');
    assert.equal(ev.code, 'context_unavailable');
    assert.match(ev.error, /^Plan mode is unavailable right now/);
    assert.equal(captured.preDeduct, 0);
  } finally {
    if (saved === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = saved;
  }
});

test('a busy warm session (seed 409): the SSE busy event, not a red error', async () => {
  for (const handler of ['agent', 'chat']) {
    const { res } = await run(handler, {
      thread: {
        getActiveThreadStamp: async () => ({ threadId: 't1', lastSeq: 2 }),
        getReplayPayload: async () => ({ threadId: 't1', lastSeq: 2, messages: [{ role: 'user', content: 'hi' }] }),
      },
      engine: { seedMessages: async () => { throw engineErr('seed messages', 409); } },
    });
    assert.equal(res.statusCode, 200, handler);
    const [ev] = sseEvents(res);
    assert.equal(ev.code, 'busy', handler);
    assert.match(ev.error, /^Another AI run is still working on this document/, handler);
  }
});

test('an unreadable SVG upload keeps a writer-facing reason and a 4xx', async () => {
  const saved = [imageStorage.isEnabled, imageStorage.uploadFromDataUri];
  imageStorage.isEnabled = () => true;
  imageStorage.uploadFromDataUri = async () => { throw new Error('Invalid SVG image'); };
  try {
    const { res } = await run('uploadImage', { body: { dataUri: 'data:image/svg+xml;base64,AAAA' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.jsonBody.code, 'INVALID_IMAGE');
    assert.match(res.jsonBody.error, /SVG/);
    assert.doesNotMatch(res.jsonBody.error, /reference/);
  } finally {
    [imageStorage.isEnabled, imageStorage.uploadFromDataUri] = saved;
  }
});

// ── The run could not start: neutral copy, and nothing is charged ──────────

test('setup fails twice on a 5xx: 503 ai_start_failed, no credit was ever reserved, no thread row', async () => {
  for (const handler of ['agent', 'chat']) {
    let briefCalls = 0;
    const { res, captured, logs } = await run(handler, {
      engine: { pushBrief: async () => { briefCalls++; throw engineErr('push brief', 500); } },
    });
    assert.equal(briefCalls, 2, `${handler}: exactly one retry`);
    assert.equal(res.statusCode, 503, handler);
    assert.equal(res.jsonBody.code, 'ai_start_failed', handler);
    assert.equal(res.jsonBody.error, 'The AI could not start. Nothing was charged. Try again.', handler);
    assert.equal(res.jsonBody.retryable, true, handler);
    assert.doesNotMatch(JSON.stringify(res.jsonBody), RAW, handler);
    assert.equal(captured.preDeduct, 0, `${handler}: "Nothing was charged" means no reservation was made`);
    assert.equal(captured.settled, 0, handler);
    assert.equal(captured.appended.length, 0, `${handler}: no phantom user turn`);
    assert.ok(logs.some((l) => /push brief failed \(500\)/.test(l)), `${handler}: the cause is in the log`);
  }
});

test('setup rejected by the engine with a 4xx: still "could not start", never "run is no longer active"', async () => {
  for (const status of [400, 404, 413]) {
    const { res, captured } = await run('agent', {
      engine: { pushDocument: async () => { throw engineErr('push document', status); } },
    });
    assert.equal(res.statusCode, 503, String(status));
    assert.equal(res.jsonBody.code, 'ai_start_failed', String(status));
    assert.doesNotMatch(JSON.stringify(res.jsonBody), RAW, String(status));
    assert.equal(captured.preDeduct, 0, String(status));
  }
});

test('the engine refuses the run after the reservation: the reservation is refunded in full', async () => {
  const boom = async () => { throw new Error('Writing Engine: agent start failed (500): boom at handler.go:12'); };
  const a = await run('agent', { engine: { startAgent: boom } });
  assert.equal(a.captured.preDeduct, 1);
  assert.equal(a.captured.refunded, 1, 'agent reservation refunded');
  assert.equal(a.captured.settled, 0);
  assert.equal(a.res.statusCode, 503);
  assert.equal(a.res.jsonBody.retryable, true);
  assert.doesNotMatch(JSON.stringify(a.res.jsonBody), RAW);

  const c = await run('chat', { engine: { sendChatMessageStream: async () => { throw new Error('Writing Engine chat failed (502): bad gateway'); } } });
  assert.equal(c.captured.preDeduct, 1);
  assert.equal(c.captured.refunded, 1, 'chat reservation refunded');
  assert.equal(c.res.statusCode, 503);
  assert.doesNotMatch(JSON.stringify(c.res.jsonBody), RAW);
});

// ── The presenter itself ───────────────────────────────────────────────────

test('presentError: an error that carries clientMessage keeps it, with its own code and status', () => {
  const e = new Error('internal detail: row 42');
  e.clientMessage = 'This article is marked done. Reopen it as a draft to use the AI on it.';
  e.clientCode = 'ARTICLE_DONE';
  e.status = 409;
  const p = clientPresenter.presentError(e, { log: () => {} });
  assert.equal(p.message, e.clientMessage);
  assert.equal(p.code, 'ARTICLE_DONE');
  assert.equal(p.status, 409);
  assert.equal(p.retryable, false);
  assert.equal(p.ref, undefined, 'no support reference is glued onto deliberate copy');

  // No code given: still the writer's sentence, never the generic one.
  const bare = new Error('x');
  bare.clientMessage = 'You have used all 3 articles on the free plan.';
  const q = clientPresenter.presentError(bare, { log: () => {} });
  assert.equal(q.message, bare.clientMessage);
  assert.equal(q.status, 400);

  const res = makeRes();
  clientPresenter.sendError(res, e, { log: () => {} });
  assert.equal(res.statusCode, 409);
  assert.equal(res.jsonBody.error, e.clientMessage);
  assert.equal(res.jsonBody.code, 'ARTICLE_DONE');
});

test('presentError: an err.code that names an Object.prototype member is not a copy entry', () => {
  for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const e = new Error('x');
    e.code = code;
    const p = clientPresenter.presentError(e, { log: () => {} });
    assert.equal(p.code, 'internal_error', code);
    assert.equal(typeof p.message, 'string', code);
    assert.equal(p.status, 500, code);
  }
});
