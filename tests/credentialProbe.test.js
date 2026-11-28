'use strict';

// QA B35 / health: /health reported that a key is PRESENT, never that it
// WORKS. The probe is cached, runs in the background, and never calls the
// provider under test (a fake fetch is injected here; nothing leaves the box).

const test = require('node:test');
const assert = require('node:assert/strict');

const { createCredentialProbe, probeOpenRouterKey, credentialStatus, OPENROUTER_KEY_URL } = require('../src/services/credentialProbe');

const SECRET = 'sk-or-v1-SUPERSECRETVALUE';
const quietLog = () => {
  const lines = [];
  const push = (...a) => lines.push(a.map(String).join(' '));
  return { lines, log: push, warn: push, error: push };
};
const jsonRes = (status, body) => ({ status, json: async () => body });

test('probe verdicts: ok, invalid, unreachable', async () => {
  const seen = [];
  const f = (status, body) => async (url, opts) => { seen.push({ url, opts }); return jsonRes(status, body); };

  assert.equal((await probeOpenRouterKey(SECRET, f(200, { data: { label: 'x' } }))).status, 'ok');
  assert.equal((await probeOpenRouterKey(SECRET, f(401, {}))).status, 'invalid');
  assert.equal((await probeOpenRouterKey(SECRET, f(403, {}))).status, 'invalid');
  assert.equal((await probeOpenRouterKey(SECRET, f(429, {}))).status, 'unreachable');
  assert.equal((await probeOpenRouterKey(SECRET, f(503, {}))).status, 'unreachable');
  // A 200 that is not a key response (proxy page) is not a confident ok.
  assert.equal((await probeOpenRouterKey(SECRET, async () => ({ status: 200, json: async () => { throw new Error('html'); } }))).status, 'unreachable');
  assert.equal((await probeOpenRouterKey(SECRET, async () => { throw new TypeError('fetch failed'); })).status, 'unreachable');

  assert.equal(seen[0].url, OPENROUTER_KEY_URL, 'the free key endpoint');
  assert.equal(seen[0].opts.method, 'GET');
  assert.equal(seen[0].opts.redirect, 'manual', 'never follow a redirect with the key attached');
});

// R8 (B35): a key over its own spend limit is accepted by GET /key (200)
// while every completion answers 403 "Key limit exceeded". /health said "ok".
test('a key whose spend limit is used up reads limit_reached, not ok', async () => {
  const f = (data) => async () => jsonRes(200, { data });
  assert.equal((await probeOpenRouterKey(SECRET, f({ limit: 10, usage: 10.02, limit_remaining: -0.02 }))).status, 'limit_reached');
  assert.equal((await probeOpenRouterKey(SECRET, f({ limit: 10, usage: 10 }))).status, 'limit_reached', 'derived when limit_remaining is absent');
  assert.equal((await probeOpenRouterKey(SECRET, f({ limit: 10, usage: 2.05, limit_remaining: 7.95 }))).status, 'ok');
  assert.equal((await probeOpenRouterKey(SECRET, f({ limit: null, usage: 400, limit_remaining: null }))).status, 'ok', 'no limit on the key');

  const log = quietLog();
  const probe = createCredentialProbe({ getKey: () => SECRET, fetchImpl: f({ limit: 10, usage: 10, limit_remaining: 0 }), enabled: () => true, log });
  probe.getStatus();
  await probe._settle();
  assert.equal(probe.getStatus().status, 'limit_reached');
  assert.ok(log.lines.some((l) => l.includes('ERROR') && l.includes('spend limit is used up')));
  assert.ok(!log.lines.join('\n').includes('SUPERSECRET'), 'no key material in logs');
});

test('getStatus never waits on the provider and caches the verdict for the TTL', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  let t = 1_000_000;
  const log = quietLog();
  const probe = createCredentialProbe({
    getKey: () => SECRET,
    fetchImpl: async () => { calls++; await gate; return jsonRes(200, { data: {} }); },
    now: () => t,
    ttlMs: 5 * 60 * 1000,
    enabled: () => true,
    log,
  });

  const first = probe.getStatus(); // returns at once although the fetch is still pending
  assert.deepEqual(first, { status: 'unchecked', checkedAt: null });
  probe.getStatus();
  assert.equal(calls, 1, 'one probe in flight, not one per /health request');

  release();
  await probe._settle();
  const second = probe.getStatus();
  assert.equal(second.status, 'ok');
  assert.ok(second.checkedAt);

  t += 4 * 60 * 1000;
  probe.getStatus();
  await probe._settle();
  assert.equal(calls, 1, 'within the TTL the cache answers');

  t += 2 * 60 * 1000;
  probe.getStatus();
  await probe._settle();
  assert.equal(calls, 2, 'after the TTL a background refresh runs');
});

test('a rejected key reads invalid while still being present, and no key material is logged or returned', async () => {
  const log = quietLog();
  const probe = createCredentialProbe({
    getKey: () => SECRET,
    fetchImpl: async () => jsonRes(401, { error: { message: 'User not found.' } }),
    enabled: () => true,
    log,
  });
  probe.getStatus();
  await probe._settle();
  const s = probe.getStatus();
  assert.equal(s.status, 'invalid');
  assert.ok(!JSON.stringify(s).includes('SUPERSECRET'));
  assert.ok(log.lines.some((l) => l.includes('REJECTED')));
  assert.ok(!log.lines.join('\n').includes('SUPERSECRET'), 'no key material in logs');
});

test('markSuspect forces a fresh check inside the TTL', async () => {
  let status = 200;
  let calls = 0;
  const probe = createCredentialProbe({
    getKey: () => SECRET,
    fetchImpl: async () => { calls++; return jsonRes(status, { data: {} }); },
    enabled: () => true,
    log: quietLog(),
  });
  probe.getStatus();
  await probe._settle();
  assert.equal(probe.getStatus().status, 'ok');
  status = 401;
  probe.markSuspect();
  await probe._settle();
  assert.equal(calls, 2);
  assert.equal(probe.getStatus().status, 'invalid');
});

test('the probe is skipped when no key is set and under test', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes(200, { data: {} }); };

  const noKey = createCredentialProbe({ getKey: () => '', fetchImpl, enabled: () => true, log: quietLog() });
  assert.deepEqual(noKey.getStatus(), { status: 'missing', checkedAt: null });
  noKey.markSuspect();

  // Default `enabled`: this file runs under node --test, so it must not probe.
  const underTest = createCredentialProbe({ getKey: () => SECRET, fetchImpl, log: quietLog() });
  assert.deepEqual(underTest.getStatus(), { status: 'unchecked', checkedAt: null });
  underTest.markSuspect();

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 0);
});

test('/health shape: validity is reported separately from presence', () => {
  const saved = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = SECRET;
  try {
    const { configStatus } = require('../src/config/configStatus');
    const out = credentialStatus();
    assert.equal(configStatus().openRouterKeyConfigured, true, 'presence');
    assert.deepEqual(out, { openRouterKey: { status: 'unchecked', checkedAt: null } }, 'validity, unchecked under test');
    assert.ok(!JSON.stringify(out).includes('SUPERSECRET'));
  } finally {
    if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = saved;
  }
});
