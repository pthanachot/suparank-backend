'use strict';

// QA B09/B81: one presentation boundary for errors at the backend edge.
// Whatever a handler caught, the client gets a stable code and plain copy;
// the raw cause (service name, status, engine body) goes to the log with a
// reference id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const p = require('../src/services/clientPresenter');

const LEAKS = /Writing Engine|\(\d{3}\)|push (brief|document|mode)|ECONNREFUSED|at \/|\.go:\d+|old_string|HumanizerTool/;

function engineErr(what, status, body = '') {
  const e = new Error(`Writing Engine: ${what} failed (${status})${body ? `: ${body}` : ''}`);
  e.status = status;
  return e;
}
const silent = { log: () => {} };

test('engine client errors never reach the client as text', () => {
  const cases = [
    [engineErr('push brief', 500), 'engine_unavailable'],
    [engineErr('push document', 500), 'engine_unavailable'],
    [engineErr('start agent', 500, 'failed to persist brief: stream is closed'), 'engine_unavailable'],
    [engineErr('start agent', 409, 'session busy'), 'busy'],
    [engineErr('stop', 404, 'session not found'), 'run_not_found'],
    [engineErr('clarify', 400, 'no pending question for tool_use_id abc'), 'request_rejected'],
  ];
  for (const [err, code] of cases) {
    const out = p.presentError(err, { scope: 'test', ...silent });
    assert.equal(out.code, code, err.message);
    assert.doesNotMatch(out.message, LEAKS, `leak in: ${out.message}`);
    assert.doesNotMatch(out.message, /—/, 'no em dash in copy');
    assert.notEqual(out.status, 502);
    assert.notEqual(out.status, 504);
  }
});

test('an unknown error gets generic copy and a reference id that is logged with the cause', () => {
  const lines = [];
  const err = new TypeError("Cannot read properties of undefined (reading 'blocks')");
  const out = p.presentError(err, { scope: 'ai.agent', log: (...a) => lines.push(a) });
  assert.equal(out.code, 'internal_error');
  assert.match(out.ref, /^[0-9a-f]{8}$/);
  assert.ok(out.message.includes(out.ref), 'the writer can quote the reference');
  assert.ok(!out.message.includes('blocks'), 'the cause is not shown');
  assert.equal(lines.length, 1);
  assert.ok(String(lines[0][0]).includes(`ref=${out.ref}`) && String(lines[0][0]).includes('scope=ai.agent'));
  assert.strictEqual(lines[0][1], err, 'the raw error is logged next to the reference');
});

test('a coded error keeps its code, copy and retryable flag', () => {
  const cause = engineErr('push brief', 500);
  const err = p.codedError('ai_start_failed', cause);
  const out = p.presentError(err, { scope: 'test', ...silent });
  assert.deepEqual(
    { code: out.code, message: out.message, retryable: out.retryable, status: out.status },
    { code: 'ai_start_failed', message: 'The AI could not start. Nothing was charged. Try again.', retryable: true, status: 503 },
  );
  assert.equal(out.ref, undefined);
  assert.strictEqual(err.cause, cause, 'the cause stays attached for logs');
});

test('network failures to the engine read as unavailable', () => {
  const e = new TypeError('fetch failed');
  e.cause = { code: 'ECONNREFUSED' };
  assert.equal(p.presentError(e, silent).code, 'engine_unavailable');
  const t = new Error('The operation was aborted due to timeout');
  t.name = 'TimeoutError';
  assert.equal(p.presentError(t, silent).code, 'engine_unavailable');
});

test('sendError: JSON body shape, keepStatus keeps an engine 4xx but never 502/504', () => {
  const mk = () => ({ status(c) { this.c = c; return this; }, json(b) { this.b = b; return this; } });

  const a = mk();
  p.sendError(a, engineErr('push brief', 500), { scope: 't', ...silent });
  assert.equal(a.c, 503);
  assert.deepEqual(Object.keys(a.b).sort(), ['code', 'error', 'message', 'retryable']);
  assert.equal(a.b.error, a.b.message, 'old clients read `error`');
  assert.doesNotMatch(JSON.stringify(a.b), LEAKS);

  const b = mk();
  p.sendError(b, engineErr('steer', 404, 'session not found'), { scope: 't', keepStatus: true, engine4xxCode: 'request_rejected', ...silent });
  assert.equal(b.c, 404, 'the client branches on the engine status');
  assert.equal(b.b.code, 'request_rejected');
  assert.doesNotMatch(JSON.stringify(b.b), LEAKS);

  const c = mk();
  p.sendError(c, engineErr('clarify', 502), { scope: 't', keepStatus: true, ...silent });
  assert.equal(c.c, 503);
  const d = mk();
  p.sendError(d, engineErr('clarify', 504), { scope: 't', keepStatus: true, ...silent });
  assert.equal(d.c, 503);
});

test('sseErrorEvent keeps the event shape the editor already reads', () => {
  const evt = p.sseErrorEvent(p.presentError(engineErr('start agent', 500, 'boom'), silent));
  assert.equal(evt.type, 'error');
  assert.equal(evt.code, 'engine_unavailable');
  assert.equal(typeof evt.error, 'string');
  assert.doesNotMatch(JSON.stringify(evt), LEAKS);
});

test('no copy in the table uses an em dash or names an internal service', () => {
  for (const [code, c] of Object.entries(p.ERROR_COPY)) {
    assert.doesNotMatch(c.message, /—/, code);
    assert.doesNotMatch(c.message, /Writing Engine|OpenRouter|engine session|Turso/i, code);
    assert.ok(![502, 504].includes(c.status), `${code} must not use a status Cloudflare replaces`);
  }
});

// R8 (B35): the llm_auth copy ended "Our team has been notified." Nothing
// notifies anyone: the only signal is a log line. It now says what is true.
test('no copy claims a notification nobody gets; llm_auth says what is true', () => {
  for (const [code, c] of Object.entries(p.ERROR_COPY)) {
    assert.doesNotMatch(c.message, /notified|been alerted|been informed/i, code);
  }
  const { message, retryable } = p.ERROR_COPY.llm_auth;
  assert.equal(message, 'This review is unavailable right now because of a problem on our side. You were not charged.');
  assert.doesNotMatch(message, /few minutes|in a minute/, 'no promise of a quick recovery');
  assert.equal(retryable, false, 'an immediate retry cannot succeed');
});

// QA R10 C1: the copy said "Try again later" while retryable was false, so
// writers retried a review that could not run. It no longer asks for a retry.
test('a non-retryable llm_auth does not tell the writer to try again', () => {
  const { message, retryable } = p.ERROR_COPY.llm_auth;
  assert.equal(retryable, false);
  assert.doesNotMatch(message, /try again|retry/i);
  assert.match(message, /You were not charged\./);
});

test('aiController no longer answers a catch block with the raw err.message', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'controllers', 'aiController.js'), 'utf8');
  const raw = src.match(/\.json\(\{\s*error:\s*err\.message(?!\s*,\s*code:\s*'INVALID_IMAGE_URL')/g) || [];
  assert.deepEqual(raw, [], 'every handler answers through clientPresenter');
  assert.ok(!/type: 'error', error: err\.message/.test(src), 'no SSE error event carries err.message');
});
