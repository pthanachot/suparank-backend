/**
 * P17 / K8: middleware/turnstile.js and its use on the three paid public
 * tools. siteverify is stubbed on globalThis.fetch; no network.
 */
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { requireTurnstile, isTurnstileConfigured } = require('../src/middleware/turnstile');

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const realFetch = globalThis.fetch;
const realEnv = { secret: process.env.TURNSTILE_SECRET_KEY, node: process.env.NODE_ENV, timeout: process.env.TURNSTILE_TIMEOUT_MS, tools: process.env.PUBLIC_TOOLS_ENABLED };

let calls = [];
let answer = null; // (url, opts) => Response | Promise<Response> | throws

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

globalThis.fetch = async (url, opts) => {
  if (String(url) === SITEVERIFY) {
    calls.push({ url: String(url), opts });
    return answer(url, opts);
  }
  return realFetch(url, opts);
};

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

after(() => {
  globalThis.fetch = realFetch;
  restoreEnv('TURNSTILE_SECRET_KEY', realEnv.secret);
  restoreEnv('NODE_ENV', realEnv.node);
  restoreEnv('TURNSTILE_TIMEOUT_MS', realEnv.timeout);
  restoreEnv('PUBLIC_TOOLS_ENABLED', realEnv.tools);
});

beforeEach(() => {
  calls = [];
  answer = () => json({ success: true });
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.TURNSTILE_TIMEOUT_MS;
  process.env.NODE_ENV = 'test';
});

/** Run the gate on a fake req/res. Resolves { passed, status, body, req }. */
async function run(mode, { headers = {}, body = {} } = {}) {
  const gate = requireTurnstile({ mode });
  const req = { headers, body };
  const out = { passed: false, status: null, body: null, req };
  const res = {
    headersSent: false,
    status(code) { out.status = code; return this; },
    json(b) { out.body = b; this.headersSent = true; return this; },
  };
  await gate(req, res, () => { out.passed = true; });
  return out;
}

describe('requireTurnstile: configuration', () => {
  it('exports exactly the K8 functions', () => {
    const mod = require('../src/middleware/turnstile');
    assert.deepEqual(Object.keys(mod).sort(), ['isTurnstileConfigured', 'requireTurnstile']);
  });

  it('refuses an unknown mode at setup', () => {
    assert.throws(() => requireTurnstile({ mode: 'login' }), /unknown mode/);
    assert.throws(() => requireTurnstile(), /unknown mode/);
  });

  it('isTurnstileConfigured follows TURNSTILE_SECRET_KEY (blank = unset)', () => {
    assert.equal(isTurnstileConfigured(), false);
    process.env.TURNSTILE_SECRET_KEY = '   ';
    assert.equal(isTurnstileConfigured(), false);
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    assert.equal(isTurnstileConfigured(), true);
  });
});

describe('requireTurnstile: secret unset', () => {
  for (const mode of ['signup', 'tool']) {
    it(`${mode}: skipped outside production, no siteverify call`, async () => {
      const r = await run(mode);
      assert.equal(r.passed, true);
      assert.deepEqual(r.req.turnstile, { verified: false, skipped: 'unconfigured' });
      assert.equal(calls.length, 0);
    });
  }

  it('production signup: skipped (with a warning log)', async () => {
    process.env.NODE_ENV = 'production';
    const r = await run('signup');
    assert.equal(r.passed, true);
    assert.equal(calls.length, 0);
  });

  it('production tool: 503 TURNSTILE_NOT_CONFIGURED (fail closed)', async () => {
    process.env.NODE_ENV = 'production';
    const r = await run('tool', { headers: { 'cf-turnstile-response': 'tok' } });
    assert.equal(r.passed, false);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'TURNSTILE_NOT_CONFIGURED');
    assert.equal(r.body.paused, true);
    assert.equal(calls.length, 0);
  });
});

describe('requireTurnstile: secret set', () => {
  beforeEach(() => { process.env.TURNSTILE_SECRET_KEY = 'secret-1'; });

  for (const mode of ['signup', 'tool']) {
    it(`${mode}: no token -> 403 TURNSTILE_REQUIRED, no siteverify call`, async () => {
      const r = await run(mode);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, 'TURNSTILE_REQUIRED');
      assert.equal(calls.length, 0);
    });
  }

  it('reads the token from the cf-turnstile-response header and posts it with the secret', async () => {
    const r = await run('tool', { headers: { 'cf-turnstile-response': 'tok-header' } });
    assert.equal(r.passed, true);
    assert.deepEqual(r.req.turnstile, { verified: true });
    assert.equal(calls.length, 1);
    const sent = new URLSearchParams(calls[0].opts.body);
    assert.equal(sent.get('secret'), 'secret-1');
    assert.equal(sent.get('response'), 'tok-header');
    assert.equal(calls[0].opts.method, 'POST');
    assert.ok(calls[0].opts.signal, 'the call carries a timeout signal');
  });

  it('reads the token from body.turnstileToken; the header wins when both are sent', async () => {
    let r = await run('signup', { body: { turnstileToken: 'tok-body' } });
    assert.equal(r.passed, true);
    assert.equal(new URLSearchParams(calls[0].opts.body).get('response'), 'tok-body');
    r = await run('signup', { headers: { 'cf-turnstile-response': 'h' }, body: { turnstileToken: 'b' } });
    assert.equal(new URLSearchParams(calls[1].opts.body).get('response'), 'h');
  });

  it('a token over 2048 chars is refused without a call', async () => {
    const r = await run('tool', { body: { turnstileToken: 'x'.repeat(2049) } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'TURNSTILE_FAILED');
    assert.equal(calls.length, 0);
  });

  for (const mode of ['signup', 'tool']) {
    it(`${mode}: Cloudflare says no -> 403 TURNSTILE_FAILED`, async () => {
      answer = () => json({ success: false, 'error-codes': ['timeout-or-duplicate'] });
      const r = await run(mode, { body: { turnstileToken: 'used' } });
      assert.equal(r.passed, false);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, 'TURNSTILE_FAILED');
    });
  }

  it('unreachable: signup lets the request through, tool answers 503', async () => {
    answer = () => { throw new TypeError('fetch failed'); };
    const s = await run('signup', { body: { turnstileToken: 't' } });
    assert.equal(s.passed, true);
    assert.deepEqual(s.req.turnstile, { verified: false, skipped: 'unavailable' });
    const t = await run('tool', { body: { turnstileToken: 't' } });
    assert.equal(t.passed, false);
    assert.equal(t.status, 503);
    assert.equal(t.body.code, 'TURNSTILE_UNAVAILABLE');
  });

  it('a non-200 answer or bad JSON counts as unavailable', async () => {
    answer = () => new Response('oops', { status: 500 });
    assert.equal((await run('tool', { body: { turnstileToken: 't' } })).status, 503);
    answer = () => new Response('not json', { status: 200 });
    assert.equal((await run('tool', { body: { turnstileToken: 't' } })).status, 503);
    assert.equal((await run('signup', { body: { turnstileToken: 't' } })).passed, true);
  });

  it('our secret refused (invalid-input-secret) is our config, not the visitor: unavailable', async () => {
    answer = () => json({ success: false, 'error-codes': ['invalid-input-secret'] });
    assert.equal((await run('tool', { body: { turnstileToken: 't' } })).body.code, 'TURNSTILE_UNAVAILABLE');
    assert.equal((await run('signup', { body: { turnstileToken: 't' } })).passed, true);
  });

  it('times out after TURNSTILE_TIMEOUT_MS', async () => {
    process.env.TURNSTILE_TIMEOUT_MS = '50';
    answer = (_url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
    });
    const started = Date.now();
    // AbortSignal.timeout's timer is unref'd; a server keeps the loop alive in
    // production, this timer does it here.
    const keepAlive = setTimeout(() => {}, 5000);
    const r = await run('tool', { body: { turnstileToken: 't' } });
    clearTimeout(keepAlive);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'TURNSTILE_UNAVAILABLE');
    assert.ok(Date.now() - started < 2000, 'bounded by the timeout');
  });
});

describe('the three paid public tools carry the tool gate', () => {
  let server;
  let base;

  beforeEach(async () => {
    process.env.PUBLIC_TOOLS_ENABLED = 'true';
    const app = express();
    app.use(express.json());
    app.use('/api/public/tools', require('../src/routes/publicToolsRoutes'));
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(() => { server && server.close(); });

  for (const tool of ['visibility-check', 'content-brief', 'share-of-voice']) {
    it(`${tool}: production without a secret answers 503 paused before any guard work`, async () => {
      process.env.NODE_ENV = 'production';
      const res = await realFetch(`${base}/api/public/tools/${tool}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.code, 'TURNSTILE_NOT_CONFIGURED');
    });

    it(`${tool}: with a secret, no token is 403 TURNSTILE_REQUIRED`, async () => {
      process.env.TURNSTILE_SECRET_KEY = 'secret-1';
      const res = await realFetch(`${base}/api/public/tools/${tool}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'TURNSTILE_REQUIRED');
    });
  }

  it('the status route stays open (no gate)', () => {
    const router = require('../src/routes/publicToolsRoutes');
    const status = router.stack.find((l) => l.route && l.route.path === '/status');
    assert.ok(status, 'status route exists');
    assert.equal(status.route.stack.length, 1, 'only its handler');
    for (const path of ['/visibility-check', '/content-brief', '/share-of-voice']) {
      const layer = router.stack.find((l) => l.route && l.route.path === path);
      assert.equal(layer.route.stack[0].handle.name, 'turnstileGate', `${path} starts with the gate`);
    }
  });
});
