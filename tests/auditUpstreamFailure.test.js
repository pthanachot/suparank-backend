'use strict';

// QA B35: Content Audit / Writing Quality. Every upstream failure used to be
// answered as 502 with the provider's text in the body and nothing in the
// log. Cloudflare replaces a 502 body with its own page, so the writer saw a
// generic "Check failed" and nobody could tell why.
//
// No network: global.fetch is replaced per test.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiCostLedger = require('../src/models/AiCostLedger');
const Content = require('../src/models/Content');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const { streamAudit } = require('../src/controllers/contentController');

let rows = [];
let logs = [];
const real = {
  create: AiCostLedger.create,
  findOneAndUpdate: Content.findOneAndUpdate,
  getOrgTierConfig: tierService.getOrgTierConfig,
  deductForRequest: creditService.deductForRequest,
  fetch: global.fetch,
  error: console.error,
  key: process.env.OPENROUTER_API_KEY,
};
let deducted = 0;

beforeEach(() => {
  rows = [];
  logs = [];
  deducted = 0;
  process.env.OPENROUTER_API_KEY = 'sk-or-test-SECRETKEYMATERIAL';
  AiCostLedger.create = async (doc) => { rows.push(doc); return doc; };
  Content.findOneAndUpdate = async () => ({});
  tierService.getOrgTierConfig = async () => ({ tier: 'professional', config: {} });
  creditService.deductForRequest = async () => { deducted++; };
  console.error = (...a) => logs.push(a.map(String).join(' '));
});

afterEach(() => {
  AiCostLedger.create = real.create;
  Content.findOneAndUpdate = real.findOneAndUpdate;
  tierService.getOrgTierConfig = real.getOrgTierConfig;
  creditService.deductForRequest = real.deductForRequest;
  global.fetch = real.fetch;
  console.error = real.error;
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
const ARGS = {
  prompt: 'audit this', contentHash: 'h1', contentId: { toString: () => 'c1' },
  dbField: 'audits', errorPrefix: 'AI audit failed', tierQuota: null,
};

function upstream(status, message) {
  return async () => ({
    ok: false,
    status,
    body: null,
    text: async () => JSON.stringify({ error: { code: status, message } }),
  });
}

const CASES = [
  [401, 'User not found.', 'llm_auth'],
  [403, 'Key limit exceeded', 'llm_auth'],
  [402, 'Insufficient credits', 'llm_auth'],
  [404, 'No endpoints found for moonshotai/kimi-k2-0905.', 'llm_model_unavailable'],
  [429, 'Rate limit exceeded', 'llm_rate_limited'],
  [503, 'Provider returned error', 'llm_unreachable'],
];

for (const [status, providerText, code] of CASES) {
  test(`upstream ${status} answers 503 ${code}, logs the status, hides provider text`, async () => {
    global.fetch = upstream(status, providerText);
    const res = makeRes();
    await streamAudit(makeReq(), res, ARGS);
    await settle();

    assert.equal(res._status, 503, 'never 502/504: Cloudflare replaces those bodies');
    assert.equal(res._body.code, code);
    assert.equal(typeof res._body.message, 'string');
    assert.equal(res._body.error, res._body.message, 'old panels read `error`');
    assert.ok(!JSON.stringify(res._body).includes(providerText), 'provider text stays out of the body');
    assert.ok(!/—/.test(res._body.message), 'no em dash in copy');
    assert.equal(res.headersWritten, false, 'the stream never starts');

    const line = logs.find((l) => l.includes(`status=${status}`));
    assert.ok(line, `one log line carries the upstream status (got: ${logs.join(' || ')})`);
    assert.ok(line.includes(providerText), 'the body summary is in the log');
    assert.ok(line.includes(`code=${code}`) && line.includes(`provider_code=${status}`) && line.includes('cause='),
      'the client code, the provider code and a plain cause are in the log');
    assert.ok(!logs.join('\n').includes('SECRETKEYMATERIAL'), 'no key material in logs');
    assert.equal(deducted, 0, 'nothing charged');
    assert.equal(rows.length, 0);
  });
}

// R8 decision: no credit is the operator's problem, like a refused key. It
// answered llm_model_unavailable, whose copy says "Try again in a few minutes".
test('a 402 (no credit) answers llm_auth: no promise of a quick recovery, no claim that anyone was notified, the log says no_credit', async () => {
  global.fetch = upstream(402, 'Insufficient credits. Add more using https://openrouter.ai/settings/credits');
  const res = makeRes();
  await streamAudit(makeReq(), res, ARGS);
  assert.equal(res._status, 503);
  assert.equal(res._body.code, 'llm_auth');
  assert.equal(res._body.retryable, false);
  assert.match(res._body.message, /problem on our side\. You were not charged\.$/);
  assert.doesNotMatch(res._body.message, /few minutes|notified|insufficient|openrouter/i);
  const line = logs.find((l) => l.includes('status=402'));
  assert.ok(line && line.includes('code=llm_auth') && line.includes('cause=no_credit ('), logs.join(' || '));
  assert.equal(deducted, 0);
});

test('a network failure answers 503 llm_unreachable with a log line', async () => {
  global.fetch = async () => { const e = new TypeError('fetch failed'); throw e; };
  const res = makeRes();
  await streamAudit(makeReq(), res, ARGS);
  assert.equal(res._status, 503);
  assert.equal(res._body.code, 'llm_unreachable');
  assert.ok(!res._body.message.includes('fetch failed'));
  assert.ok(logs.some((l) => l.includes('upstream request failed') && l.includes('fetch failed')));
});

// R8: a blank value used to pass the `!apiKey` check and go out as an empty
// bearer (a provider 401), while /health reported the key as missing. A value
// with a line break inside made fetch throw with the whole header in the error
// text: the key was logged and the writer was told to try again.
const NO_USABLE_KEY = [
  ['missing', undefined, 'key_missing'],
  ['blank', '  \n', 'key_missing'],
  ['broken by a line break', 'sk-or-v1-abc\nSECRETKEYMATERIAL', 'key_malformed'],
  ['holding a pasted zero-width space', 'sk-or-v1-abc\u200bSECRETKEYMATERIAL', 'key_malformed'],
];
for (const [label, value, cause] of NO_USABLE_KEY) {
  test(`a key that is ${label} answers 503 llm_auth without calling or naming the provider, and the log says ${cause}`, async () => {
    if (value === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = value;
    let called = false;
    // What fetch does with a header it cannot send.
    global.fetch = async (url, opts) => { called = true; throw new TypeError(`Headers.append: "${opts.headers.Authorization}" is an invalid header value.`); };
    const res = makeRes();
    await streamAudit(makeReq(), res, ARGS);
    assert.equal(called, false);
    assert.equal(res._status, 503);
    assert.equal(res._body.code, 'llm_auth');
    assert.ok(!/openrouter/i.test(JSON.stringify(res._body)));
    assert.ok(logs.some((l) => l.includes('no usable OPENROUTER_API_KEY') && l.includes(`cause=${cause} (`)), logs.join(' || '));
    assert.ok(!logs.join('\n').includes('SECRETKEYMATERIAL'), 'no key material in logs');
  });
}

test('a key with stray whitespace is sent trimmed', async () => {
  process.env.OPENROUTER_API_KEY = ' sk-or-test-SECRETKEYMATERIAL\n';
  let auth = null;
  global.fetch = async (url, opts) => { auth = opts.headers.Authorization; return upstream(401, 'User not found.')(); };
  await streamAudit(makeReq(), makeRes(), ARGS);
  assert.equal(auth, 'Bearer sk-or-test-SECRETKEYMATERIAL');
});

// R8: the provider reports a failure after the 200 as a chunk with a top-level
// `error`. It was skipped, so the audit ended as an uncoded "AI returned
// invalid response." with only a JSON parse error in the log.
test('a provider error inside the stream is logged with its code and message, and the writer gets the coded error', async () => {
  let cancelled = false;
  global.fetch = async () => {
    const chunks = [
      'data: {"model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"{\\"overallScore\\": 7"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":""},"finish_reason":"error"}],"error":{"code":502,"message":"Provider returned an empty response","metadata":{"provider_name":"Google AI Studio"}}}\n\n',
      'data: {"choices":[{"delta":{"content":"never read"}}]}\n\n',
    ];
    let i = 0;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: Buffer.from(chunks[i++]) } : { done: true }),
        cancel: async () => { cancelled = true; },
      }) },
    };
  };
  const res = makeRes();
  await streamAudit(makeReq(), res, ARGS);
  await settle();

  const errEvt = res.written.find((w) => w.includes('"type":"error"'));
  assert.ok(errEvt && errEvt.includes('"code":"llm_stream_failed"'), 'a coded error, not "AI returned invalid response."');
  assert.ok(errEvt.includes('You were not charged'));
  assert.ok(!errEvt.includes('empty response') && !errEvt.includes('Google AI Studio'), 'provider text stays out of the event');
  assert.equal(res.ended, true);
  const line = logs.find((l) => l.includes('provider error inside the stream'));
  assert.ok(line, `logged (got: ${logs.join(' || ')})`);
  assert.ok(line.includes('status=200') && line.includes('provider_code=502') && line.includes('Provider returned an empty response'));
  assert.ok(line.includes('model=google/gemini-2.5-flash') && line.includes('provider=Google AI Studio'));
  assert.ok(!logs.join('\n').includes('SECRETKEYMATERIAL'));
  assert.ok(!logs.some((l) => l.includes('final JSON parse error')), 'not reported as a parse error');
  assert.equal(cancelled, true, 'the upstream reader is released');
  assert.equal(rows.length, 1, 'the tokens spent are recorded');
  assert.equal(deducted, 0, 'the writer is not charged');
});

test('the request carries a fallback models list and the answering model is recorded', async () => {
  let sent = null;
  const auditJson = JSON.stringify({ overallScore: 70, summary: 'ok', criteria: [] });
  global.fetch = async (url, opts) => {
    sent = JSON.parse(opts.body);
    const chunks = [
      `data: ${JSON.stringify({ model: 'moonshotai/kimi-k2.6', choices: [{ delta: { content: auditJson } }] })}\n\n`,
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ];
    let i = 0;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: Buffer.from(chunks[i++]) } : { done: true }) }) },
    };
  };
  const res = makeRes();
  await streamAudit(makeReq(), res, ARGS);
  await settle();

  assert.ok(Array.isArray(sent.models) && sent.models.length >= 2, 'a fallback list is sent');
  assert.equal(sent.models[0], sent.model, 'the primary leads the list');
  assert.equal(sent.model, 'moonshotai/kimi-k2.5');
  // Models lane (SPEC M3): Kimi thinks by default; the audit turns it off
  // with OpenRouter's nested reasoning object (never the flat field).
  assert.deepEqual(sent.reasoning, { enabled: false });
  assert.equal(sent.reasoning_effort, undefined);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model, 'moonshotai/kimi-k2.6', 'ledger records the model that answered');
  const complete = res.written.find((w) => w.includes('"type":"complete"'));
  assert.ok(complete && complete.includes('"model":"moonshotai/kimi-k2.6"'), 'stored audit names the model that answered');
});

test('a stream that dies part way logs, records cost and sends a coded error', async () => {
  global.fetch = async () => {
    let n = 0;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => {
        if (n++ === 0) return { done: false, value: Buffer.from('data: {"choices":[{"delta":{"content":"{"}}]}\n\n') };
        throw new Error('socket hang up from provider novita');
      } }) },
    };
  };
  const res = makeRes();
  await streamAudit(makeReq(), res, ARGS);
  await settle();

  const errEvt = res.written.find((w) => w.includes('"type":"error"'));
  assert.ok(errEvt, 'an error event is sent');
  assert.ok(errEvt.includes('"code":"llm_stream_failed"'));
  assert.ok(!errEvt.includes('socket hang up'), 'raw cause is not sent to the client');
  assert.ok(logs.some((l) => l.includes('stream failed mid-response') && l.includes('socket hang up')));
  assert.equal(rows.length, 1, 'tokens spent on a dead stream are still recorded');
  assert.equal(deducted, 0);
});

test('a stream that stalls after its first byte ends on the idle timeout: coded error, cost recorded, no charge', async () => {
  let cancelled = false;
  global.fetch = async () => {
    let n = 0;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({
        read: () => {
          if (n++ === 0) return Promise.resolve({ done: false, value: Buffer.from('data: {"model":"moonshotai/kimi-k2.5","choices":[{"delta":{"content":"{"}}]}\n\n') });
          return new Promise(() => {}); // the upstream goes silent and never closes
        },
        cancel: async () => { cancelled = true; },
      }) },
    };
  };
  const res = makeRes();
  const t0 = Date.now();
  await streamAudit(makeReq(), res, { ...ARGS, idleTimeoutMs: 60 });
  const took = Date.now() - t0;
  await settle();

  assert.ok(took >= 50 && took < 2000, 'ended by the idle timeout, took ' + took + 'ms');
  assert.equal(res.ended, true, 'the response is closed, not left hanging');
  const errEvt = res.written.find((w) => w.includes('"type":"error"'));
  assert.ok(errEvt, 'an error event is sent');
  assert.ok(errEvt.includes('"code":"llm_stream_failed"'));
  assert.ok(errEvt.includes('You were not charged'));
  assert.ok(!errEvt.includes('—'), 'no em dash');
  assert.ok(logs.some((l) => l.includes('stream idle for 60ms')));
  assert.equal(rows.length, 1, 'the cost of the partial stream is recorded');
  assert.equal(rows[0].model, 'moonshotai/kimi-k2.5');
  assert.equal(deducted, 0, 'the writer is not charged');
  assert.equal(cancelled, true, 'the upstream reader is cancelled');
});

test('chunks that keep arriving re-arm the idle timeout (a slow but live stream completes)', async () => {
  const body = JSON.stringify({ overallScore: 80, summary: 'ok', criteria: [] });
  const parts = [body.slice(0, 10), body.slice(10, 25), body.slice(25)];
  global.fetch = async () => {
    let n = 0;
    return {
      ok: true, status: 200,
      body: { getReader: () => ({
        read: async () => {
          await new Promise((r) => setTimeout(r, 40)); // each gap is under the 100ms idle limit, the total is over it
          if (n < parts.length) return { done: false, value: Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[n++] } }] }) + '\n\n') };
          return { done: true };
        },
        cancel: async () => {},
      }) },
    };
  };
  const res = makeRes();
  await streamAudit(makeReq(), res, { ...ARGS, idleTimeoutMs: 100 });
  await settle();
  assert.ok(res.written.some((w) => w.includes('"type":"complete"')), 'the audit completes');
  assert.ok(!res.written.some((w) => w.includes('"type":"error"')));
  assert.equal(deducted, 1);
});
