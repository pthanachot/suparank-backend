/**
 * P17 / K8: middleware/turnstile.js and its use on the three paid public
 * tools. siteverify is stubbed on globalThis.fetch; no network.
 */
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { requireTurnstile, isTurnstileConfigured, turnstileFrontendMismatchSeen, _resetForTests } = require('../src/middleware/turnstile');
const { configStatus } = require('../src/config/configStatus');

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
  _resetForTests();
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
  it('exports the K8 functions (plus the /health probes and a test reset)', () => {
    const mod = require('../src/middleware/turnstile');
    assert.deepEqual(Object.keys(mod).sort(), ['_resetForTests', 'isTurnstileConfigured', 'requireTurnstile', 'testSecretInProduction', 'turnstileFrontendMismatchSeen']);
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

  // Review fix: Cloudflare's own failure is not the visitor's fault.
  it('internal-error (Cloudflare side, retryable) is unavailable: signup passes, tool answers 503', async () => {
    answer = () => json({ success: false, 'error-codes': ['internal-error'] });
    const s = await run('signup', { body: { turnstileToken: 't' } });
    assert.equal(s.passed, true);
    assert.deepEqual(s.req.turnstile, { verified: false, skipped: 'unavailable' });
    const t = await run('tool', { body: { turnstileToken: 't' } });
    assert.equal(t.status, 503);
    assert.equal(t.body.code, 'TURNSTILE_UNAVAILABLE');
  });

  // Review fix: a token solved on the other gate's widget is refused.
  it('the reported action must match the mode', async () => {
    answer = () => json({ success: true, action: 'tool', hostname: 'suparank.ai' });
    const s = await run('signup', { body: { turnstileToken: 't' } });
    assert.equal(s.status, 403);
    assert.equal(s.body.code, 'TURNSTILE_FAILED');
    assert.equal((await run('tool', { body: { turnstileToken: 't' } })).passed, true);

    answer = () => json({ success: true, action: 'signup' });
    assert.equal((await run('tool', { body: { turnstileToken: 't' } })).body.code, 'TURNSTILE_FAILED');
    assert.equal((await run('signup', { body: { turnstileToken: 't' } })).passed, true);

    answer = () => json({ success: true, action: '' });
    assert.equal((await run('signup', { body: { turnstileToken: 't' } })).status, 403, 'a widget without an action is not ours');
  });

  it('the action check is skipped for Cloudflare dummy test secrets and when no action is reported', async () => {
    answer = () => json({ success: true, action: '', hostname: 'example.com' });
    process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
    assert.equal((await run('signup', { body: { turnstileToken: 'XXXX.DUMMY.TOKEN.XXXX' } })).passed, true);
    process.env.TURNSTILE_SECRET_KEY = 'secret-1';
    answer = () => json({ success: true });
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

// Security review: Cloudflare's dummy TEST secrets accept any token. In
// production they count as not configured (paid tools paused), logged once
// and shown on /health.
describe('a Cloudflare test secret in production', () => {
  it('is not configured in production: tools answer 503 paused and /health says why; outside production it works', async () => {
    const { isTurnstileConfigured, testSecretInProduction } = require('../src/middleware/turnstile');
    process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
    process.env.NODE_ENV = 'test';
    assert.equal(isTurnstileConfigured(), true, 'staging and dev may use the dummy secret');
    process.env.NODE_ENV = 'production';
    const logged = [];
    const realError = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      assert.equal(isTurnstileConfigured(), false);
      assert.equal(testSecretInProduction(), true);
      assert.equal(configStatus().turnstileConfigured, false);
      assert.equal(configStatus().turnstileTestSecretInProduction, true);
      const r = await run('tool', { body: { turnstileToken: 'XXXX.DUMMY.TOKEN.XXXX' } });
      assert.equal(r.status, 503);
      assert.equal(r.body.code, 'TURNSTILE_NOT_CONFIGURED');
      isTurnstileConfigured();
      assert.equal(logged.filter((l) => l.includes('TEST secret')).length, 1, 'logged once');
    } finally {
      console.error = realError;
    }
    process.env.TURNSTILE_SECRET_KEY = 'real-secret';
    assert.equal(isTurnstileConfigured(), true);
    assert.equal(testSecretInProduction(), false);
  });
});

// Review fix (rollout order): a signup page built without a site key while the
// backend secret is set refuses every self-serve signup. Visible, never trusted.
describe('frontend/backend mismatch signal', () => {
  it('a tokenless signup from a page without a widget is logged and shows on /health; the verdict is unchanged', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret-1';
    const logged = [];
    const realError = console.error;
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      assert.equal(turnstileFrontendMismatchSeen(), false);
      assert.equal(configStatus().turnstileFrontendMismatch, false);
      const r = await run('signup', { headers: { 'x-turnstile-site': 'off' } });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, 'TURNSTILE_REQUIRED', 'the client report never lets a request through');
      assert.equal(turnstileFrontendMismatchSeen(), true);
      assert.equal(configStatus().turnstileFrontendMismatch, true);
      await run('signup', { body: { turnstileSite: 'off' } });
      assert.equal(logged.filter((l) => l.includes('MISMATCH')).length, 1, 'logged at most every 10 minutes');
      assert.equal(turnstileFrontendMismatchSeen(Date.now() + 61 * 60 * 1000), false, 'clears after an hour');
      delete process.env.TURNSTILE_SECRET_KEY;
      assert.equal(turnstileFrontendMismatchSeen(), false, 'never without a secret');
    } finally {
      console.error = realError;
    }
  });

  it('no signal for a page with a widget, for a token, or on the tool gate', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret-1';
    await run('signup', { headers: { 'x-turnstile-site': 'on' } });
    await run('signup', { headers: { 'x-turnstile-site': 'off', 'cf-turnstile-response': 't' } });
    await run('tool', { headers: { 'x-turnstile-site': 'off' } });
    assert.equal(turnstileFrontendMismatchSeen(), false);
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

  // Close the server AND its keep-alive sockets before the next test: a
  // pooled connection to the previous server (same port reused under load)
  // must never answer the next request.
  afterEach(async () => {
    if (!server) return;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((r) => server.close(() => r()));
    server = null;
  });

  // Integrated order (switch-on lane): toolGate runs first, then Turnstile.
  // Bodies name a real tool (visibility-check picks its tool by engine), so the
  // tool gate matches; with no tool matched it would skip to Turnstile.
  const BODIES = {
    'visibility-check': { engine: 'claude' },
    'content-brief': {},
    'share-of-voice': {},
  };
  for (const tool of ['visibility-check', 'content-brief', 'share-of-voice']) {
    it(`${tool}: production without a secret answers 404 TOOL_PAUSED before any guard work`, async () => {
      process.env.NODE_ENV = 'production';
      const res = await realFetch(`${base}/api/public/tools/${tool}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(BODIES[tool]),
      });
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.code, 'TOOL_PAUSED');
      assert.equal(body.paused, true);
    });

    it(`${tool}: with a secret, no token is 403 TURNSTILE_REQUIRED`, async () => {
      process.env.TURNSTILE_SECRET_KEY = 'secret-1';
      const res = await realFetch(`${base}/api/public/tools/${tool}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(BODIES[tool]),
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'TURNSTILE_REQUIRED');
    });
  }

  it('visibility-check with no known engine skips the tool gate and Turnstile still fails closed', async () => {
    process.env.NODE_ENV = 'production';
    const res = await realFetch(`${base}/api/public/tools/visibility-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'TURNSTILE_NOT_CONFIGURED');
  });

  it('the status route stays open (no gate)', () => {
    const router = require('../src/routes/publicToolsRoutes');
    const status = router.stack.find((l) => l.route && l.route.path === '/status');
    assert.ok(status, 'status route exists');
    assert.equal(status.route.stack.length, 1, 'only its handler');
    for (const path of ['/visibility-check', '/content-brief', '/share-of-voice']) {
      const layer = router.stack.find((l) => l.route && l.route.path === path);
      assert.deepEqual(
        layer.route.stack.map((l) => l.handle.name).slice(0, 2),
        ['toolGate', 'turnstileGate'],
        `${path} starts with the tool gate, then Turnstile`,
      );
    }
  });
});
