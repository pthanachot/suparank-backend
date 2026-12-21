/**
 * UX lane 2 (#1): the PDF capability check. One cached Chrome launch probe
 * per process, never blocking a caller for long, and an honest answer the
 * editor, the reports list and the client link read before they offer
 * Download PDF.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { createPdfCapability, FAILED_RETRY_MS } = require('../src/services/reportPdfCapability');

function fakePuppeteer({ fail = false, delayMs = 0 } = {}) {
  const calls = { launch: 0, close: 0, args: null };
  return {
    calls,
    launch: (opts) => {
      calls.launch += 1;
      calls.args = opts.args;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (fail) reject(new Error('libnss3.so: cannot open shared object file'));
          else resolve({ close: async () => { calls.close += 1; } });
        }, delayMs);
      });
    },
  };
}

function make({ configured = true, binary = true, puppeteer = fakePuppeteer(), now = () => 1000, probeTimeoutMs } = {}) {
  return {
    puppeteer,
    cap: createPdfCapability({
      isAvailable: async () => binary,
      loadPuppeteer: () => puppeteer,
      isConfigured: () => configured,
      launchArgs: ['--no-sandbox'],
      now,
      ...(probeTimeoutMs ? { probeTimeoutMs } : {}),
    }),
  };
}

test('no app origin: not available, no launch', async () => {
  const { cap, puppeteer } = make({ configured: false });
  assert.deepEqual(await cap.status(), { available: false, checking: false, reason: 'not_configured' });
  assert.equal(puppeteer.calls.launch, 0);
});

test('no Chrome binary (the Railway case): not available, no launch', async () => {
  const { cap, puppeteer } = make({ binary: false });
  assert.deepEqual(await cap.status(), { available: false, checking: false, reason: 'no_browser' });
  assert.equal(puppeteer.calls.launch, 0);
});

test('Chrome starts: available, the probe closes it and runs once per process', async () => {
  const { cap, puppeteer } = make();
  assert.deepEqual(await cap.status(), { available: true, checking: false, reason: null });
  assert.deepEqual(await cap.status(), { available: true, checking: false, reason: null });
  assert.equal(puppeteer.calls.launch, 1);
  assert.equal(puppeteer.calls.close, 1);
  assert.deepEqual(puppeteer.calls.args, ['--no-sandbox'], 'the probe starts Chrome like a render');
});

test('Chrome is there but cannot start (missing system libraries): not available', async () => {
  const { cap } = make({ puppeteer: fakePuppeteer({ fail: true }) });
  assert.deepEqual(await cap.status(), { available: false, checking: false, reason: 'launch_failed' });
});

test('a failure is probed again after the retry window, a success is kept', async () => {
  let t = 1000;
  const puppeteer = fakePuppeteer({ fail: true });
  const { cap } = make({ puppeteer, now: () => t });
  assert.equal((await cap.status()).available, false);
  t += FAILED_RETRY_MS - 1;
  assert.equal((await cap.status()).available, false);
  assert.equal(puppeteer.calls.launch, 1, 'cached inside the window');
  t += 2;
  await cap.status();
  assert.equal(puppeteer.calls.launch, 2, 'probed again after it');
});

test('a slow probe never blocks: waitMs 0 answers at once (optimistic, checking)', async () => {
  const puppeteer = fakePuppeteer({ delayMs: 80 });
  const { cap } = make({ puppeteer });
  const started = Date.now();
  assert.deepEqual(await cap.status({ waitMs: 0 }), { available: true, checking: true, reason: null });
  assert.ok(Date.now() - started < 50);
  // Callers in the meantime share the one probe.
  await cap.status({ waitMs: 0 });
  assert.equal(puppeteer.calls.launch, 1);
  // Once it settles the answer is final.
  assert.deepEqual(await cap.status({ waitMs: 500 }), { available: true, checking: false, reason: null });
  assert.equal(puppeteer.calls.launch, 1);
});

test('a probe that hangs times out as launch_failed and closes the late browser', async () => {
  const puppeteer = fakePuppeteer({ delayMs: 120 });
  const { cap } = make({ puppeteer, probeTimeoutMs: 30 });
  assert.deepEqual(await cap.status({ waitMs: 500 }), { available: false, checking: false, reason: 'launch_failed' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(puppeteer.calls.close, 1, 'the Chrome that started late is closed');
});

test('a real render records its launch result', async () => {
  const { cap, puppeteer } = make();
  cap.record(false, 'launch_failed');
  assert.deepEqual(await cap.status(), { available: false, checking: false, reason: 'launch_failed' });
  assert.equal(puppeteer.calls.launch, 0, 'no probe needed');
  cap.record(true);
  assert.equal((await cap.status()).available, true);
});

test('a render that cannot start Chrome does not hide a working renderer for 10 minutes (EXP-5)', async () => {
  const puppeteer = fakePuppeteer();
  const { cap } = make({ puppeteer });
  assert.equal((await cap.status()).available, true);
  assert.equal(puppeteer.calls.launch, 1);
  // A passing launch failure in a real render (ENOMEM under load).
  cap.renderLaunchFailed();
  assert.deepEqual(await cap.status(), { available: true, checking: false, reason: null }, 'a fresh probe answers');
  assert.equal(puppeteer.calls.launch, 2, 'probed again, not cached as a failure');
});

test('a render launch failure that is real is confirmed by the next probe', async () => {
  const puppeteer = fakePuppeteer({ fail: true });
  const { cap } = make({ puppeteer });
  cap.renderLaunchFailed();
  assert.deepEqual(await cap.status(), { available: false, checking: false, reason: 'launch_failed' });
  assert.equal(puppeteer.calls.launch, 1);
});

test('the renderer drops the cached answer on a launch failure instead of recording one', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'reportPdfService.js'), 'utf8');
  assert.match(src, /capability\.renderLaunchFailed\(\)/);
  assert.doesNotMatch(src, /capability\.record\(false/);
});

test('a check that throws answers unavailable, never an error', async () => {
  const cap = createPdfCapability({
    isAvailable: async () => {
      throw new Error('boom');
    },
    loadPuppeteer: () => null,
    isConfigured: () => true,
    launchArgs: [],
  });
  assert.deepEqual(await cap.status(), { available: false, checking: false, reason: 'error' });
});

test('the renderer exposes pdfStatus and shares its launch flags with the probe', () => {
  const svc = require('../src/services/reportPdfService');
  assert.equal(typeof svc.pdfStatus, 'function');
  assert.ok(svc.LAUNCH_ARGS.includes('--no-sandbox'));
  assert.equal(typeof svc._pdfCapability.record, 'function');
});

test('the controller answers { available, checking, reason } with no-store', async () => {
  const svc = require('../src/services/reportPdfService');
  const original = svc.pdfStatus;
  svc.pdfStatus = async () => ({ available: false, checking: false, reason: 'no_browser' });
  try {
    const { pdfStatus } = require('../src/controllers/reportController');
    const headers = {};
    let body = null;
    const res = {
      setHeader: (k, v) => {
        headers[k] = v;
      },
      json: (b) => {
        body = b;
      },
    };
    await pdfStatus({}, res);
    assert.deepEqual(body, { available: false, checking: false, reason: 'no_browser' });
    assert.equal(headers['Cache-Control'], 'no-store');
  } finally {
    svc.pdfStatus = original;
  }
});

test('.puppeteerrc.cjs keeps the Chrome download inside the app on a deploy only (and git ignores it)', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const file = path.join(root, '.puppeteerrc.cjs');
  const keys = ['RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_PROJECT_ID', 'PUPPETEER_IN_APP_CACHE'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const load = (env) => {
    keys.forEach((k) => delete process.env[k]);
    Object.assign(process.env, env);
    delete require.cache[require.resolve(file)];
    return require(file);
  };
  try {
    // A dev machine: no cacheDirectory, so puppeteer keeps ~/.cache/puppeteer (EXP-4).
    assert.equal(load({}).cacheDirectory, undefined);
    assert.equal(load({ RAILWAY_ENVIRONMENT_NAME: 'production' }).cacheDirectory, path.join(root, '.cache', 'puppeteer'));
    assert.equal(load({ RAILWAY_PROJECT_ID: 'p' }).cacheDirectory, path.join(root, '.cache', 'puppeteer'));
    assert.equal(load({ PUPPETEER_IN_APP_CACHE: '1' }).cacheDirectory, path.join(root, '.cache', 'puppeteer'));
    assert.deepEqual(Object.keys(load({ RAILWAY_ENVIRONMENT: 'x' })), ['cacheDirectory'], 'only puppeteer options are enumerable');
  } finally {
    keys.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
    delete require.cache[require.resolve(file)];
  }
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /^\/\.cache\/$/m);
});

test('the status route is declared with the read gate', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  assert.match(src, /router\.get\('\/:workspaceNumber\/report-pdf-status', rwr, rp\('analysis', 'read'\), reportController\.pdfStatus\)/);
});
