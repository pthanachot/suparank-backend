'use strict';

// QA R11 C1: Content Audit and Writing Quality returned 503 llm_auth on every
// click while the backend key was refused, and both Run buttons stayed on.
// The backend now remembers a refusal per process (10 minutes, or until a call
// succeeds), answers the next clicks at once without calling the model, and
// tells the panels on load through GET .../review-status.
//
// No network: global.fetch is replaced per test. No database.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiCostLedger = require('../src/models/AiCostLedger');
const Content = require('../src/models/Content');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const { streamAudit } = require('../src/controllers/contentController');
const { createReviewAvailability, DEFAULT_TTL_MS } = require('../src/services/reviewAvailability');
const defaultAvailability = require('../src/services/reviewAvailability');
const { makeGetReviewStatus, getReviewStatus } = require('../src/controllers/reviewStatusController');
const { ERROR_COPY } = require('../src/services/clientPresenter');

const quietLog = () => ({ log() {}, warn() {}, error() {} });

/** An enabled memory with a hand-driven clock and recorded hooks. */
function makeMemory({ probe = { status: 'unchecked', checkedAt: null }, defect = null } = {}) {
  const clock = { t: 1_000_000 };
  const calls = { failure: [], keyDefect: [], success: 0 };
  const memory = createReviewAvailability({
    now: () => clock.t,
    enabled: () => true,
    getKeyDefect: () => (typeof defect === 'function' ? defect() : defect),
    probeStatus: () => (typeof probe === 'function' ? probe() : probe),
    hooks: {
      failure: (f) => calls.failure.push(f),
      keyDefect: (d, detail) => calls.keyDefect.push([d, detail]),
      success: () => { calls.success++; },
    },
    log: quietLog(),
  });
  return { memory, clock, calls };
}

const REFUSED = { code: 'llm_auth', cause: 'key_rejected', line: 'status=401 cause=key_rejected (...)' };
const NO_CREDIT = { code: 'llm_auth', cause: 'no_credit', line: 'status=402 cause=no_credit (...)' };

describe('the refusal memory', () => {
  test('an llm_auth refusal blocks calls for 10 minutes, then lets the next one through', () => {
    const { memory, clock, calls } = makeMemory();
    assert.equal(memory.blocker(), null);
    memory.noteFailure(REFUSED);
    assert.deepEqual(memory.blocker(), { cause: 'key_rejected', until: 1_000_000 + DEFAULT_TTL_MS });
    assert.equal(DEFAULT_TTL_MS, 10 * 60 * 1000);
    assert.equal(calls.failure.length, 1, 'the key re-check and alert hooks ran');
    clock.t += DEFAULT_TTL_MS - 1;
    assert.ok(memory.blocker(), 'still inside the window');
    clock.t += 1;
    assert.equal(memory.blocker(), null, 'the window ended: the next Run goes to the model');
    assert.equal(memory.blocker(), null);
  });

  test('a refusal inside the window starts a new one', () => {
    const { memory, clock } = makeMemory();
    memory.noteFailure(REFUSED);
    clock.t += 9 * 60 * 1000;
    memory.noteFailure(NO_CREDIT);
    clock.t += 5 * 60 * 1000;
    assert.equal(memory.blocker().cause, 'no_credit');
  });

  test('a successful call ends it at once', () => {
    const { memory, calls } = makeMemory();
    memory.noteFailure(NO_CREDIT);
    memory.noteSuccess();
    assert.equal(memory.blocker(), null);
    assert.equal(calls.success, 1, 'the alert success hook ran');
  });

  test('a moderation refusal of one text and every other code are not remembered', () => {
    const { memory, calls } = makeMemory();
    memory.noteFailure({ code: 'llm_auth', cause: 'input_flagged', line: '' });
    assert.equal(memory.blocker(), null);
    assert.equal(calls.failure.length, 1, 'the hooks still see it (opsAlert drops input_flagged itself)');
    for (const code of ['llm_rate_limited', 'llm_unreachable', 'llm_model_unavailable', 'llm_timeout']) {
      memory.noteFailure({ code, cause: 'x', line: '' });
    }
    memory.noteFailure(null);
    assert.equal(memory.blocker(), null);
    assert.equal(calls.failure.length, 1, 'non-llm_auth failures reach no hook');
  });

  test('the free key check reading ok after a rejected key ends it; it cannot end a no-credit refusal', () => {
    let probe = { status: 'invalid', checkedAt: new Date(1_000_500).toISOString() };
    const { memory, clock } = makeMemory({ probe: () => probe });
    memory.noteFailure(REFUSED);
    assert.ok(memory.blocker(), 'the check still says invalid');
    probe = { status: 'ok', checkedAt: new Date(999_000).toISOString() };
    assert.ok(memory.blocker(), 'an ok from before the refusal proves nothing');
    clock.t += 1000;
    probe = { status: 'ok', checkedAt: new Date(clock.t).toISOString() };
    assert.equal(memory.blocker(), null, 'an ok after the refusal ends it');

    memory.noteFailure(NO_CREDIT);
    clock.t += 1000;
    probe = { status: 'ok', checkedAt: new Date(clock.t).toISOString() };
    assert.ok(memory.blocker(), 'the key check passes while a no-credit account still fails');
  });

  // Review fix: production's key check read `invalid` for days. With only the
  // 10 minute memory, every page load after the window (or on a fresh process
  // or another replica) showed Run on again, and the first click failed.
  test('a key check that rejects the key blocks on its own, with no refusal seen and no end time', () => {
    for (const status of ['invalid', 'limit_reached']) {
      const { memory } = makeMemory({ probe: { status, checkedAt: new Date(999_000).toISOString() } });
      assert.deepEqual(memory.blocker(), { cause: `key_check_${status}`, until: null });
      const s = memory.status();
      assert.equal(s.available, false);
      assert.equal(s.code, 'llm_auth');
      assert.equal(s.checkAgainAt, null, 'it lasts until the key check accepts the key');
      assert.ok(!JSON.stringify(s).includes('key_check'), 'the cause stays in the log');
    }
  });

  test('a key check that says nothing about the key does not block', () => {
    for (const status of ['ok', 'unreachable', 'unchecked', 'missing']) {
      const { memory } = makeMemory({ probe: { status, checkedAt: status === 'unchecked' || status === 'missing' ? null : new Date(999_000).toISOString() } });
      assert.equal(memory.blocker(), null, status);
      assert.deepEqual(memory.status(), { available: true }, status);
    }
    const { memory } = makeMemory({ probe: { status: 'invalid', checkedAt: null } });
    assert.equal(memory.blocker(), null, 'a verdict with no time is not trusted');
  });

  test('after the 10 minute window the key check still keeps the reviews off while it rejects the key', () => {
    let probe = { status: 'unchecked', checkedAt: null };
    const { memory, clock } = makeMemory({ probe: () => probe });
    memory.noteFailure(REFUSED);
    probe = { status: 'invalid', checkedAt: new Date(clock.t + 500).toISOString() };
    clock.t += DEFAULT_TTL_MS;
    assert.deepEqual(memory.blocker(), { cause: 'key_check_invalid', until: null });
    clock.t += 5 * 60 * 1000;
    probe = { status: 'ok', checkedAt: new Date(clock.t).toISOString() };
    assert.equal(memory.blocker(), null, 'the key was fixed at the provider: on again without a restart');
  });

  test('a call that completed after the verdict outranks it; a newer verdict counts again', () => {
    let probe = { status: 'invalid', checkedAt: new Date(999_000).toISOString() };
    const { memory, clock } = makeMemory({ probe: () => probe });
    assert.ok(memory.blocker());
    memory.noteSuccess();
    assert.equal(memory.blocker(), null);
    clock.t += 5 * 60 * 1000;
    probe = { status: 'invalid', checkedAt: new Date(clock.t).toISOString() };
    assert.ok(memory.blocker());
  });

  test('off (the default under test): nothing is remembered, the hooks still run', () => {
    const calls = [];
    const memory = createReviewAvailability({
      enabled: () => false, getKeyDefect: () => null, log: quietLog(),
      hooks: { failure: (f) => calls.push(f), keyDefect() {}, success() {} },
    });
    memory.noteFailure(REFUSED);
    assert.equal(memory.blocker(), null);
    assert.equal(calls.length, 1);
    assert.equal(defaultAvailability.blocker(), null, 'the shared instance is off under test');
  });

  test('never throws, even when a hook or the key check does', () => {
    const memory = createReviewAvailability({
      enabled: () => true, getKeyDefect: () => null, log: quietLog(),
      probeStatus: () => { throw new Error('boom'); },
      hooks: { failure() { throw new Error('boom'); }, keyDefect() { throw new Error('boom'); }, success() { throw new Error('boom'); } },
    });
    assert.doesNotThrow(() => memory.noteFailure(REFUSED));
    assert.doesNotThrow(() => memory.noteKeyDefect('key_missing', 'x'));
    assert.doesNotThrow(() => memory.noteSuccess());
    assert.doesNotThrow(() => memory.blocker());
  });
});

describe('status (GET .../review-status)', () => {
  test('available, then the llm_auth copy with when a Run goes to the model again, never the cause', () => {
    const { memory } = makeMemory();
    assert.deepEqual(memory.status(), { available: true });
    memory.noteFailure(REFUSED);
    const s = memory.status();
    assert.deepEqual(s, {
      available: false,
      code: 'llm_auth',
      message: ERROR_COPY.llm_auth.message,
      retryable: false,
      checkAgainAt: new Date(1_000_000 + DEFAULT_TTL_MS).toISOString(),
    });
    assert.ok(!JSON.stringify(s).includes('key_rejected'), 'the provider cause stays in the log');
    assert.ok(!/—/.test(s.message), 'no em dash in copy');
  });

  test('a missing or malformed key is unavailable with no time: only the operator can fix it', () => {
    for (const defect of ['key_missing (the variable is unset or blank on this service)', 'key_malformed (the value holds ...)']) {
      const { memory } = makeMemory({ defect });
      const s = memory.status();
      assert.equal(s.available, false);
      assert.equal(s.code, 'llm_auth');
      assert.equal(s.checkAgainAt, null);
    }
  });

  test('the handler answers the status with no-store and no paid call', () => {
    const { memory } = makeMemory();
    memory.noteFailure(NO_CREDIT);
    const realFetch = global.fetch;
    let fetched = false;
    global.fetch = async () => { fetched = true; throw new Error('no network in this test'); };
    try {
      const res = { headers: {}, body: null, set(k, v) { this.headers[k] = v; return this; }, json(b) { this.body = b; return this; } };
      makeGetReviewStatus(memory)({}, res);
      assert.equal(res.headers['Cache-Control'], 'no-store');
      assert.equal(res.body.available, false);
      assert.equal(res.body.code, 'llm_auth');
      assert.equal(fetched, false);
    } finally {
      global.fetch = realFetch;
    }
  });

  test('route: GET .../review-status behind workspace + content:read, then the handler', () => {
    const router = require('../src/routes/workspaceRoutes');
    const layer = router.stack.find((l) => l.route && l.route.path === '/:workspaceNumber/content/:contentNumber/review-status' && l.route.methods.get);
    assert.ok(layer, 'route exists');
    assert.equal(layer.route.stack.length, 3, 'rwr, content:read, handler: no credit, quota or feature gate');
    assert.equal(layer.route.stack[2].handle, getReviewStatus);
  });
});

// ─── streamAudit with the memory on ────────────────────────────

describe('POST audit / writing-quality while the key is refused', () => {
  let logs = [];
  let deducted = 0;
  let rows = [];
  const real = {
    create: AiCostLedger.create,
    findOneAndUpdate: Content.findOneAndUpdate,
    getOrgTierConfig: tierService.getOrgTierConfig,
    deductForRequest: creditService.deductForRequest,
    fetch: global.fetch,
    error: console.error,
    warn: console.warn,
    key: process.env.OPENROUTER_API_KEY,
  };

  beforeEach(() => {
    logs = [];
    deducted = 0;
    rows = [];
    process.env.OPENROUTER_API_KEY = 'sk-or-test-SECRETKEYMATERIAL';
    AiCostLedger.create = async (doc) => { rows.push(doc); return doc; };
    Content.findOneAndUpdate = async () => ({});
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: {} });
    creditService.deductForRequest = async () => { deducted++; };
    console.error = (...a) => logs.push(a.map(String).join(' '));
    console.warn = (...a) => logs.push(a.map(String).join(' '));
  });
  afterEach(() => {
    AiCostLedger.create = real.create;
    Content.findOneAndUpdate = real.findOneAndUpdate;
    tierService.getOrgTierConfig = real.getOrgTierConfig;
    creditService.deductForRequest = real.deductForRequest;
    global.fetch = real.fetch;
    console.error = real.error;
    console.warn = real.warn;
    if (real.key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = real.key;
  });

  const settle = () => new Promise((r) => setTimeout(r, 20));
  function makeRes() {
    return {
      _status: 200, _body: null, written: [], ended: false, headersWritten: false, writableEnded: false,
      writeHead() { this.headersWritten = true; },
      write(d) { this.written.push(String(d)); },
      end() { this.ended = true; this.writableEnded = true; },
      status(c) { this._status = c; return this; },
      json(b) { this._body = b; return this; },
      on() {},
    };
  }
  const makeReq = () => ({ on() {}, creditContext: { orgId: 'org1' }, user: { userId: 'u1' }, workspace: { _id: 'ws1' } });
  const args = (availability, dbField = 'audits') => ({
    prompt: 'audit this', contentHash: 'h1', contentId: { toString: () => 'c1' },
    dbField, errorPrefix: 'AI audit failed', tierQuota: null, availability,
  });
  const refused = (status, message) => async () => ({
    ok: false, status, body: null, text: async () => JSON.stringify({ error: { code: status, message } }),
  });
  function completes() {
    const auditJson = JSON.stringify({ overallScore: 70, summary: 'ok', criteria: [] });
    return async () => {
      const chunks = [`data: ${JSON.stringify({ choices: [{ delta: { content: auditJson } }] })}\n\n`, 'data: [DONE]\n\n'];
      let i = 0;
      return { ok: true, status: 200, body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: Buffer.from(chunks[i++]) } : { done: true }) }) } };
    };
  }

  test('after one refusal both tools answer the same 503 at once, without calling the model or charging', async () => {
    const { memory, calls } = makeMemory();
    let fetches = 0;
    const upstream = refused(401, 'User not found.');
    global.fetch = async (...a) => { fetches++; return upstream(...a); };

    const first = makeRes();
    await streamAudit(makeReq(), first, args(memory));
    assert.equal(first._status, 503);
    assert.equal(first._body.code, 'llm_auth');
    assert.equal(fetches, 1);
    assert.equal(calls.failure.length, 1, 'the key re-check and ops alert ran once');

    for (const dbField of ['audits', 'writingQualityAudits', 'audits']) {
      const res = makeRes();
      await streamAudit(makeReq(), res, args(memory, dbField));
      assert.equal(res._status, 503);
      assert.deepEqual(res._body, first._body, 'the same answer as a real refusal');
      assert.equal(res.headersWritten, false);
    }
    assert.equal(fetches, 1, 'no model call while the refusal is remembered');
    assert.equal(calls.failure.length, 1, 'a skipped call is not a new failure');
    assert.equal(deducted, 0, 'never charged');
    assert.equal(rows.length, 0, 'no cost recorded');
    assert.ok(logs.some((l) => l.includes('the provider was not called') && l.includes('cause=key_rejected')), logs.join(' || '));
    assert.ok(!logs.join('\n').includes('SECRETKEYMATERIAL'));
  });

  test('after the window one call goes through; a success turns the reviews back on', async () => {
    const { memory, clock } = makeMemory();
    let fetches = 0;
    let upstream = refused(402, 'Insufficient credits');
    global.fetch = async (...a) => { fetches++; return upstream(...a); };
    await streamAudit(makeReq(), makeRes(), args(memory));
    assert.equal(memory.status().available, false);

    clock.t += DEFAULT_TTL_MS;
    upstream = completes();
    const res = makeRes();
    await streamAudit(makeReq(), res, args(memory));
    await settle();
    assert.equal(fetches, 2);
    assert.ok(res.written.some((w) => w.includes('"type":"complete"')));
    assert.equal(deducted, 1);
    assert.deepEqual(memory.status(), { available: true });
  });

  test('a retryable failure (rate limit, outage) is not remembered: the next click calls the model', async () => {
    const { memory } = makeMemory();
    let fetches = 0;
    const upstream = refused(429, 'Rate limit exceeded');
    global.fetch = async (...a) => { fetches++; return upstream(...a); };
    await streamAudit(makeReq(), makeRes(), args(memory));
    await streamAudit(makeReq(), makeRes(), args(memory));
    assert.equal(fetches, 2);
    assert.deepEqual(memory.status(), { available: true });
  });

  test('a credit refusal inside the stream is remembered too', async () => {
    const { memory } = makeMemory();
    global.fetch = async () => {
      const chunks = ['data: {"choices":[{"delta":{"content":""},"finish_reason":"error"}],"error":{"code":402,"message":"Insufficient credits"}}\n\n'];
      let i = 0;
      return { ok: true, status: 200, body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: Buffer.from(chunks[i++]) } : { done: true }), cancel: async () => {} }) } };
    };
    const res = makeRes();
    await streamAudit(makeReq(), res, args(memory));
    await settle();
    assert.ok(res.written.some((w) => w.includes('"code":"llm_stream_failed"')), 'the writer copy for a broken stream is unchanged');
    assert.equal(memory.blocker().cause, 'no_credit');
    assert.equal(deducted, 0);
  });

  test('the key check rejects the key: no model call, no charge, even before any refusal', async () => {
    const { memory } = makeMemory({ probe: { status: 'invalid', checkedAt: new Date(999_000).toISOString() } });
    let fetches = 0;
    global.fetch = async () => { fetches++; throw new Error('never'); };
    for (const dbField of ['audits', 'writingQualityAudits']) {
      const res = makeRes();
      await streamAudit(makeReq(), res, args(memory, dbField));
      assert.equal(res._status, 503);
      assert.equal(res._body.code, 'llm_auth');
      assert.equal(res._body.retryable, false);
    }
    assert.equal(fetches, 0);
    assert.equal(deducted, 0);
    assert.equal(rows.length, 0);
    const line = logs.find((l) => l.includes('the provider was not called'));
    assert.ok(line && line.includes('cause=key_check_invalid') && line.includes('until=the key check accepts the key'), logs.join(' || '));
    assert.ok(!logs.join('\n').includes('1970'), 'no epoch date for a block with no end time');
  });

  test('no usable key: the key-defect hook runs and no model call is made', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const { memory, calls } = makeMemory();
    let fetches = 0;
    global.fetch = async () => { fetches++; throw new Error('never'); };
    const res = makeRes();
    await streamAudit(makeReq(), res, args(memory));
    assert.equal(res._status, 503);
    assert.equal(res._body.code, 'llm_auth');
    assert.equal(fetches, 0);
    assert.equal(calls.keyDefect.length, 1);
    assert.match(calls.keyDefect[0][0], /^key_missing/);
  });
});
