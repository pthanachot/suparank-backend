'use strict';

// QA D2 (live test 2026-11-22): every error from creditService.preDeduct was
// answered "402 INSUFFICIENT_CREDITS", so a database write conflict told a
// writer holding ~50,000 credits they had run out. This file pins the mapping
// at each HTTP call site of the reservation (aiController chat, agent and
// inline edit):
//   - genuine shortfall      → 402 INSUFFICIENT_CREDITS, credit service text;
//   - CREDITS_BUSY           → 503 credits_busy, "Nothing was charged" copy;
//   - anything else          → the presenter, like any other handler error
//                              (500 internal_error with a reference);
// and that every non-402 answer is logged with the run (or session) id.
//
// Drives the real handlers with collaborators monkey-patched (no network, no
// MongoDB), the same way tests/aiWriterFacingErrors.test.js does.

process.env.SETUP_RETRY_DELAY_MS = '0';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const aiController = require('../src/controllers/aiController');
const writingEngine = require('../src/services/writingEngine');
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

const { MongoServerError } = mongoose.mongo;

const BUSY_COPY = 'Your credits could not be checked just now. Nothing was charged. Please try again.';
const WRITE_CONFLICT_MSG = 'Caused by :: Write conflict during plan execution and yielding is disabled. :: Please retry your operation or multi-document transaction.';
const RAW = /Write conflict|yielding|Caused by|socket hang up|MongoServerError|at .*\.js/;

const writeConflict = () => new MongoServerError({
  message: WRITE_CONFLICT_MSG, code: 112, codeName: 'WriteConflict', errorLabels: ['TransientTransactionError'],
});

// The errors preDeduct can throw (built by hand so the file also fails on the
// pre-fix code, which has no typed errors).
const ERRORS = {
  shortfall: () => { const e = new Error('Insufficient credits'); e.code = 'INSUFFICIENT_CREDITS'; e.status = 402; return e; },
  planCap: () => { const e = new Error('Insufficient credits: client plan monthly limit reached'); e.code = 'INSUFFICIENT_CREDITS'; e.status = 402; return e; },
  busy: () => {
    const e = new Error(BUSY_COPY);
    e.code = 'CREDITS_BUSY'; e.clientCode = 'credits_busy'; e.status = 503; e.retryable = true; e.attempts = 6; e.cause = writeConflict();
    return e;
  },
  rawConflict: writeConflict, // what the pre-fix preDeduct threw after 3 tries
  unknown: () => new Error('socket hang up'),
  // Review: a server message can quote a document's values (here an email).
  dupWithValue: () => new MongoServerError({
    message: 'E11000 duplicate key error collection: suparank.usagetrackers index: email_1 dup key: { email: "writer@example.com" }',
    code: 11000, keyPattern: { email: 1 }, keyValue: { email: 'writer@example.com' },
  }),
  // Review: a COMMIT that was sent and never acknowledged, and could not be read back.
  unconfirmed: () => {
    const e = new Error('Credit reservation outcome unknown');
    e.code = 'CREDITS_UNCONFIRMED'; e.retryable = false; e.groupId = UNCONFIRMED_GROUP;
    e.cause = new mongoose.mongo.MongoNetworkError('connection 7 to 127.0.0.1 closed');
    return e;
  },
};
const UNCONFIRMED_GROUP = '5f0c2a8e-3b1d-4c7e-9a10-2d6f8b4e1c33';

function makeRes() {
  const res = {
    statusCode: 200, jsonBody: null, body: null, headersSent: false, chunks: [], ended: false, writableEnded: false,
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; res.body = b; return res; },
    writeHead(c) { res.statusCode = c; res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() { res.ended = true; res.writableEnded = true; },
    on() {},
  };
  return res;
}

function sseBody(events) {
  const enc = new TextEncoder();
  const chunks = events.map((e) => enc.encode(`data: ${JSON.stringify(e)}\n\n`));
  let i = 0;
  return { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) };
}

let seq = 0;

/**
 * Run one handler with everything stubbed and preDeduct throwing `err`.
 * @param {'agent'|'chat'|'inlineEdit'} handler
 */
async function run(handler, err) {
  const content = {
    _id: `c-d2-${++seq}`, workspaceId: 'w1', contentNumber: 1, blocks: [{ type: 'p', text: 'Body text.' }],
    mode: 'chat', targetKeywords: ['kw'], articleQuotaState: 'counted',
  };
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const captured = { preDeduct: 0, refunded: 0, settled: 0, startAgent: 0, chatStream: 0, appended: [] };
  const logs = [];
  const con = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...a) => logs.push(a.map(String).join(' '));
  console.warn = (...a) => logs.push(a.map(String).join(' '));
  console.log = (...a) => logs.push(a.map(String).join(' '));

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
  stub(UsageTracker, 'getCount', async () => 0);
  stub(UserUsageTracker, 'getCount', async () => 0);
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'pro', config: { maxArticlesPerMonth: 100, articleLimitType: 'monthly' } }));
  stub(tierService, 'incrementQuota', async () => {});
  stub(creditService, 'preDeduct', async () => { captured.preDeduct++; throw err; });
  stub(creditService, 'settle', async () => { captured.settled++; return { refunded: 0 }; });
  stub(creditService, 'refund', async () => { captured.refunded++; return { refunded: 0 }; });
  stub(systemSettings, 'getSettings', ((real) => () => ({ ...real() }))(systemSettings.getSettings));

  stub(threadService, 'getActiveThreadStamp', async () => null);
  stub(threadService, 'getReplayPayload', async () => null);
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
  stub(writingEngine, 'sendChatMessageStream', async () => { captured.chatStream++; return { body: sseBody([{ type: 'complete' }]) }; });
  stub(writingEngine, 'inlineEdit', async () => ({ editedText: 'Shorter body.' }));

  const body = {
    chat: { prompt: 'make it shorter' },
    agent: { goal: 'write it', mode: 'freeform' },
    inlineEdit: { selectedText: 'Body text.', instruction: 'Rewrite.' },
  }[handler];
  const req = {
    params: { workspaceNumber: '1', contentNumber: '1' },
    workspace: { _id: 'w1', organizationId: 'org1' },
    user: { userId: 'u1' },
    body,
    creditContext: {
      orgId: 'org1', userId: 'u1', workspaceId: 'w1', deductionEnabled: true,
      featureKey: handler === 'agent' ? 'aiAgent' : 'aiChat', tier: 'pro', estimatedCredits: 2,
    },
    on() {},
  };
  const res = makeRes();
  let activeAfter;
  try {
    await aiController[handler](req, res);
    activeAfter = aiController.activeAgentRuns.has(String(content._id));
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, orig] = saved[i]; o[k] = orig; }
    Object.assign(console, con);
    aiController.contentSessionMap.delete(String(content._id));
    aiController.activeAgentRuns.delete(String(content._id));
  }
  return { res, captured, logs, content, activeAfter };
}

const HANDLERS = ['agent', 'chat', 'inlineEdit'];
const failureLog = (logs) => logs.find((l) => l.startsWith('[credit] reservation failed'));
const ID_IN_LOG = {
  agent: /run=[0-9a-f-]{36}/,
  chat: /run=[0-9a-f-]{36}/,
  inlineEdit: /content=c-d2-\d+ session=sess-c-d2-\d+/,
};

for (const handler of HANDLERS) {
  test(`${handler}: a genuine shortfall stays 402 INSUFFICIENT_CREDITS with the credit service text`, async () => {
    for (const make of [ERRORS.shortfall, ERRORS.planCap]) {
      const err = make();
      const { res, captured } = await run(handler, err);
      assert.equal(captured.preDeduct, 1, handler);
      assert.equal(res.statusCode, 402, handler);
      assert.deepEqual(res.jsonBody, { error: err.message, code: 'INSUFFICIENT_CREDITS' }, handler);
      assert.equal(captured.refunded, 0, handler);
    }
  });

  test(`${handler}: a busy credit store is 503 credits_busy ("Nothing was charged"), never a 402, and is logged with the id`, async () => {
    const { res, captured, logs, activeAfter } = await run(handler, ERRORS.busy());
    assert.equal(res.statusCode, 503);
    assert.equal(res.jsonBody.code, 'credits_busy');
    assert.equal(res.jsonBody.error, BUSY_COPY);
    assert.equal(res.jsonBody.message, BUSY_COPY);
    assert.equal(res.jsonBody.retryable, true);
    assert.doesNotMatch(JSON.stringify(res.jsonBody), /INSUFFICIENT|insufficient/);
    assert.doesNotMatch(JSON.stringify(res.jsonBody), RAW);
    const line = failureLog(logs);
    assert.ok(line, `${handler}: the failure is logged`);
    assert.match(line, ID_IN_LOG[handler]);
    assert.match(line, /CREDITS_BUSY/);
    assert.match(line, /attempts=6/);
    // Nothing reserved, nothing started, nothing recorded as a turn.
    assert.equal(captured.refunded, 0);
    assert.equal(captured.settled, 0);
    assert.equal(captured.startAgent + captured.chatStream, 0);
    assert.equal(captured.appended.length, 0, 'no phantom thread row');
    if (handler === 'agent') assert.equal(activeAfter, false, 'the run slot is freed');
  });

  test(`${handler}: any other reservation error goes through the presenter like other handler errors (500 + reference), logged with the id`, async () => {
    for (const make of [ERRORS.rawConflict, ERRORS.unknown]) {
      const { res, logs } = await run(handler, make());
      assert.notEqual(res.statusCode, 402, `${handler}: ${make.name} must not read as out of credits`);
      assert.equal(res.statusCode, 500);
      assert.equal(res.jsonBody.code, 'internal_error');
      assert.match(res.jsonBody.ref, /^[0-9a-f]{8}$/);
      assert.match(res.jsonBody.error, new RegExp(`quote reference ${res.jsonBody.ref}`));
      assert.doesNotMatch(JSON.stringify(res.jsonBody), RAW);
      const line = failureLog(logs);
      assert.ok(line, `${handler}: the failure is logged`);
      assert.match(line, ID_IN_LOG[handler]);
      assert.ok(line.includes(`ref=${res.jsonBody.ref}`), 'the log carries the reference the writer sees');
    }
  });

  // Review (logging): one line per failure, ids and codes only. Pre-fix the
  // presenter ALSO dumped the whole error object for any non-busy failure
  // (quiet does not cover its reference path), and both lines printed the raw
  // server message, which for a duplicate key quotes the document's values.
  test(`${handler}: a reservation failure is ONE log line with ids and codes only (no error object, no document values)`, async () => {
    for (const make of [ERRORS.busy, ERRORS.dupWithValue, ERRORS.unconfirmed, ERRORS.unknown]) {
      const { logs } = await run(handler, make());
      const label = `${handler}/${make.name}`;
      assert.equal(logs.filter((l) => l.startsWith('[credit] reservation failed')).length, 1, `${label}: one failure line`);
      assert.equal(logs.filter((l) => l.startsWith('[client-error]')).length, 0, `${label}: no second dump from the presenter`);
      assert.ok(!logs.some((l) => l.includes('writer@example.com')), `${label}: no document value from a server message`);
      assert.ok(!logs.some((l) => /errorResponse|keyValue/.test(l)), `${label}: no error object internals`);
    }
    const { logs } = await run(handler, ERRORS.dupWithValue());
    assert.match(failureLog(logs), /code=11000 .*index=email/, 'the code and the index name are still there to debug it');
  });

  test(`${handler}: an unconfirmed reservation is a 500 with a reference (never 402, never "Nothing was charged"), logged with its group id`, async () => {
    const { res, logs } = await run(handler, ERRORS.unconfirmed());
    assert.equal(res.statusCode, 500);
    assert.equal(res.jsonBody.code, 'internal_error');
    assert.match(res.jsonBody.ref, /^[0-9a-f]{8}$/);
    assert.doesNotMatch(JSON.stringify(res.jsonBody), /Nothing was charged|INSUFFICIENT|insufficient/);
    const line = failureLog(logs);
    assert.ok(line.includes(`ref=${res.jsonBody.ref}`), 'the reference the writer quotes');
    assert.ok(line.includes(`group=${UNCONFIRMED_GROUP}`), 'the group id the operator reconciles by');
    assert.match(line, /CREDITS_UNCONFIRMED/);
  });
}

test('D2 review: 11000 is transient only on the usage-counter key (the first-of-period upsert race)', () => {
  const t = creditService.isTransientReserveError;
  const dup = (keyPattern, index, extra = {}) => new MongoServerError({
    message: `E11000 duplicate key error collection: suparank.x index: ${index} dup key: { }`,
    code: 11000, ...(keyPattern ? { keyPattern } : {}), ...extra,
  });
  assert.equal(t(dup({ organizationId: 1, period: 1 }, 'organizationId_1_period_1')), true, 'UsageTracker{organizationId, period}');
  assert.equal(t(dup({ workspaceId: 1, period: 1 }, 'workspaceId_1_period_1')), true, 'WorkspaceUsageTracker{workspaceId, period}');
  assert.equal(t(dup(null, 'organizationId_1_period_1')), true, 'a server that names only the index');
  assert.equal(t(dup({ email: 1 }, 'email_1')), false, 'any other unique index is a real violation');
  assert.equal(t(dup({ period: 1, legacyKey: 1 }, 'period_1_legacyKey_1')), false, 'a stale unique index on the counter collection');
  assert.equal(t(dup({ organizationId: 1 }, 'organizationId_1')), false, 'the Credit row key is not a counter');
  assert.equal(t(new MongoServerError({ message: 'E11000 duplicate key error', code: 11000 })), false, 'an unnamed duplicate is not assumed to be the race');
  assert.equal(t(dup({ email: 1 }, 'email_1', { errorLabels: ['TransientTransactionError'] })), false,
    'a non-counter duplicate is permanent whatever its labels');
});

test('presenter: credits_busy copy is a 503, retryable, with no em dash', () => {
  const { ERROR_COPY } = require('../src/services/clientPresenter');
  assert.deepEqual(ERROR_COPY.credits_busy, { message: BUSY_COPY, retryable: true, status: 503 });
  assert.doesNotMatch(BUSY_COPY, /—/);
});

test('creditService classifiers: only the shortfall is insufficient; busy is typed 503', () => {
  assert.equal(creditService.isInsufficientCreditsError(creditService.insufficientCreditsError()), true);
  assert.equal(creditService.isInsufficientCreditsError(new Error('Insufficient credits')), true, 'untyped legacy wording');
  assert.equal(creditService.isInsufficientCreditsError(writeConflict()), false);
  assert.equal(creditService.isInsufficientCreditsError(new Error('socket hang up')), false);
  const busy = creditService.creditsBusyError(writeConflict(), 6);
  assert.equal(creditService.isInsufficientCreditsError(busy), false);
  assert.equal(creditService.isCreditsBusyError(busy), true);
  assert.equal(busy.status, 503);
  assert.equal(busy.retryable, true);
  assert.equal(busy.message, BUSY_COPY);
});

test('creditService transient classifier: code 112, both labels, and the message; not a shortfall or an unknown error', () => {
  const t = creditService.isTransientReserveError;
  assert.equal(t(writeConflict()), true);
  assert.equal(t(new MongoServerError({ message: 'x', code: 112 })), true, 'code 112 without a label');
  assert.equal(t(new MongoServerError({ message: 'x', code: 251, errorLabels: ['TransientTransactionError'] })), true);
  assert.equal(t(new MongoServerError({ message: 'x', code: 6, errorLabels: ['UnknownTransactionCommitResult'] })), true);
  assert.equal(t(new Error(WRITE_CONFLICT_MSG)), true, 'message only');
  assert.equal(t(creditService.insufficientCreditsError()), false);
  assert.equal(t(new Error('socket hang up')), false);
  assert.equal(t(null), false);
});

test('creditService backoff: exponential, jittered, capped at 250 ms, worst case well under 1.5 s', () => {
  let worst = 0;
  for (let retry = 0; retry < creditService.RESERVE_MAX_ATTEMPTS - 1; retry++) {
    const ceiling = Math.min(250, 15 * 2 ** retry);
    for (let i = 0; i < 200; i++) {
      const d = creditService.reserveBackoffMs(retry);
      assert.ok(d >= 5 && d <= ceiling, `retry ${retry}: ${d} outside [5, ${ceiling}]`);
    }
    worst += ceiling;
  }
  assert.equal(creditService.RESERVE_MAX_ATTEMPTS, 6);
  assert.ok(worst <= 500, `worst-case total wait ${worst} ms`);
});
