/**
 * Pricing launch (SPEC T5): the AI Tracker cost guard. State machine with
 * hysteresis, modes and overrides, the scheduler helpers (and their effect on
 * the controller's own due/advance helpers), and evaluate() with an injected
 * store, alert service and ledger loader. No DB.
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../src/services/trackerCostGuard');
const { alertCopy, KEYS } = require('../src/services/opsAlert');

const ENV = ['TRACKER_COST_GUARD', 'TRACKER_COST_GUARD_TRIP_P90_USD', 'TRACKER_COST_GUARD_CLEAR_P90_USD', 'TRACKER_COST_GUARD_WINDOW_DAYS', 'TRACKER_COST_GUARD_MIN_REFRESHES', 'TRACKER_COST_GUARD_SLOW_FREQUENCY'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => { for (const k of ENV) delete process.env[k]; guard.invalidatePolicy(); });
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  guard.invalidatePolicy();
});

const CFG = { mode: 'enforce', tripUsd: 0.05, clearUsd: 0.035, windowDays: 3, minRefreshes: 30, slowFrequency: 'Weekly' };

test('guardConfig: SPEC defaults, env overrides, junk ignored, clear never above trip', () => {
  assert.deepEqual(guard.guardConfig(), { mode: 'observe', tripUsd: 0.05, clearUsd: 0.035, windowDays: 3, minRefreshes: 30, slowFrequency: 'Weekly' });
  process.env.TRACKER_COST_GUARD = 'ENFORCE';
  process.env.TRACKER_COST_GUARD_TRIP_P90_USD = '0.03';
  process.env.TRACKER_COST_GUARD_WINDOW_DAYS = 'x';
  process.env.TRACKER_COST_GUARD_SLOW_FREQUENCY = 'Daily';
  const c = guard.guardConfig();
  assert.equal(c.mode, 'enforce');
  assert.equal(c.tripUsd, 0.03);
  assert.equal(c.clearUsd, 0.03, 'clear capped at trip');
  assert.equal(c.windowDays, 3);
  assert.equal(c.slowFrequency, 'Weekly', 'Daily is not a slow cadence');
  process.env.TRACKER_COST_GUARD = 'banana';
  assert.equal(guard.guardConfig().mode, 'observe');
});

test('nextState: trips above $0.05, holds between, clears at or under $0.035, holds on a small sample', () => {
  assert.deepEqual(guard.nextState('normal', { p90: 0.051, n: 30 }, CFG), { state: 'tripped', reason: 'tripped' });
  assert.deepEqual(guard.nextState('normal', { p90: 0.05, n: 30 }, CFG), { state: 'normal', reason: 'held' }, 'at the trip price is not over it');
  assert.deepEqual(guard.nextState('tripped', { p90: 0.04, n: 100 }, CFG), { state: 'tripped', reason: 'held' }, 'no flap between clear and trip');
  assert.deepEqual(guard.nextState('tripped', { p90: 0.035, n: 100 }, CFG), { state: 'normal', reason: 'cleared' });
  assert.deepEqual(guard.nextState('normal', { p90: 0.2, n: 29 }, CFG), { state: 'normal', reason: 'insufficient' });
  assert.deepEqual(guard.nextState('tripped', { p90: 0.001, n: 29 }, CFG), { state: 'tripped', reason: 'insufficient' });
  assert.deepEqual(guard.nextState(undefined, { p90: null, n: 50 }, CFG), { state: 'normal', reason: 'insufficient' });
});

test('computePolicy: only enforce + tripped slows; overrides pin it in enforce only; observe and off never slow', () => {
  const tripped = { state: 'tripped', override: 'auto' };
  assert.equal(guard.computePolicy({ ...CFG, mode: 'observe' }, tripped).slowApi, false);
  assert.equal(guard.computePolicy(CFG, tripped).slowApi, true);
  assert.equal(guard.computePolicy(CFG, { state: 'normal' }).slowApi, false);
  assert.equal(guard.computePolicy(CFG, { ...tripped, override: 'force_normal' }).slowApi, false);
  assert.equal(guard.computePolicy(CFG, { state: 'normal', override: 'force_slow' }).slowApi, true);
  assert.equal(guard.computePolicy(CFG, { state: 'normal', override: 'force_slow' }).overrideActive, true);
  // Review fix: observe is "alert only". A force_slow left over from enforce
  // (or written straight to the row) never slows a cadence there.
  const observeSlow = guard.computePolicy({ ...CFG, mode: 'observe' }, { state: 'tripped', override: 'force_slow' });
  assert.equal(observeSlow.slowApi, false);
  assert.equal(observeSlow.override, 'force_slow', 'the stored override is still reported');
  assert.equal(observeSlow.overrideActive, false, 'but it is not in effect');
  assert.equal(guard.computePolicy({ ...CFG, mode: 'off' }, { state: 'tripped', override: 'force_slow' }).slowApi, false);
  assert.deepEqual(guard.computePolicy(CFG, null), { mode: 'enforce', state: 'normal', override: 'auto', overrideActive: false, slowApi: false, minFrequency: 'Weekly' });
});

test('effectiveFrequency: Daily on API engines goes Weekly; slower cadences and mixed engines keep theirs', () => {
  const slow = { slowApi: true, minFrequency: 'Weekly' };
  const api = ['chatgpt', 'gemini', 'claude', 'perplexity'];
  assert.equal(guard.effectiveFrequency({ frequency: 'Daily' }, slow, api), 'Weekly');
  assert.equal(guard.effectiveFrequency({ frequency: 'Monthly' }, slow, api), 'Monthly');
  assert.equal(guard.effectiveFrequency({ frequency: 'Bi-weekly' }, slow, api), 'Bi-weekly');
  assert.equal(guard.effectiveFrequency({ frequency: 'Daily' }, { slowApi: false, minFrequency: 'Weekly' }, api), 'Daily');
  assert.equal(guard.effectiveFrequency({ frequency: 'Daily' }, null, api), 'Daily');
  assert.equal(guard.effectiveFrequency({ frequency: 'Daily' }, slow, [...api, 'ai_overview']), 'Daily', 'a non-API engine keeps the prompt on its cadence (v1)');
  assert.equal(guard.effectiveFrequency({ frequency: 'Daily', models: ['chatgpt'] }, slow, [...api, 'ai_overview']), 'Weekly', 'the prompt runs on API engines only');
  assert.equal(guard.effectiveFrequency({ frequency: 'Daily' }, slow, []), 'Daily');
  assert.equal(guard.enginePath('chatgpt'), 'api');
  assert.equal(guard.enginePath('ai_mode'), 'vendor');
  assert.equal(guard.engineMinFrequency('claude', slow), 'Weekly');
  assert.equal(guard.engineMinFrequency('ai_overview', slow), null);
  assert.equal(guard.engineMinFrequency('claude', { slowApi: false }), null);
});

test('scheduleView: never mutates the prompt; a slowed Daily prompt is due once a week by the controller helpers', () => {
  const { isPromptDue, advanceLastScannedAt, cronToleranceMs } = require('../src/controllers/aiTrackerController').__test;
  const slow = { slowApi: true, minFrequency: 'Weekly' };
  const engines = ['chatgpt', 'gemini'];
  const p = { _id: 'p1', frequency: 'Daily', lastScannedAt: new Date('2026-12-01T03:00:00Z') };
  const view = guard.scheduleView(p, slow, engines);
  assert.equal(p.frequency, 'Daily', 'the document is untouched');
  assert.equal(view.frequency, 'Weekly');
  assert.equal(guard.scheduleView(p, { slowApi: false }, engines), p, 'unchanged policy: the same object');
  const tol = cronToleranceMs([view], 1);
  let due = 0;
  let last = p.lastScannedAt;
  for (let d = 1; d <= 21; d++) {
    const tick = new Date(Date.UTC(2026, 11, 1 + d, 3, 0, 0));
    const v = guard.scheduleView({ ...p, lastScannedAt: last }, slow, engines);
    if (isPromptDue(v, tick, 1, tol)) {
      due++;
      last = advanceLastScannedAt(v, { scanStart: tick, now: tick, timeScale: 1 });
      assert.ok(last <= tick, 'lastScannedAt never moves into the future');
    }
  }
  assert.equal(due, 3, 'three runs in three weeks');
});

function memStore(initial = null) {
  let doc = initial ? { ...initial } : null;
  return {
    get: async () => (doc ? { ...doc } : null),
    save: async (patch) => { doc = { override: 'auto', ...(doc || {}), ...patch }; return { ...doc }; },
    peek: () => doc,
  };
}

function fakeAlerts() {
  const calls = { raise: [], resolve: [] };
  return { calls, raise: async (a) => { calls.raise.push(a); return {}; }, resolve: async (k, o) => { calls.resolve.push([k, o]); return true; } };
}

/** Grouped ledger rows for n scheduled refreshes costing `cost` each. */
function rowsFor(n, cost) {
  return Array.from({ length: n }, (_, i) => ({ runId: `s${i}`, promptId: 'p', platform: 'gemini', engine: 'gemini', step: 'search', costUsd: cost, rows: 1, trigger: 'cron', platformCount: 1, at: new Date() }));
}

test('evaluate: trips once with an ops alert, holds quietly, clears and resolves', async () => {
  process.env.TRACKER_COST_GUARD = 'enforce';
  const store = memStore();
  const alerts = fakeAlerts();
  const log = { log() {}, error() {}, warn() {} };
  const now = new Date('2026-12-18T03:00:00Z');
  const seen = [];
  const rearmed = [];
  const rearm = async (at) => { rearmed.push(at); return 3; };
  const loadRows = (cost, n = 40) => async (q) => { seen.push(q); return rowsFor(n, cost); };

  const t = await guard.evaluate({ now, deps: { store, alerts, log, rearm, loadRows: loadRows(0.09) } });
  assert.equal(t.state, 'tripped');
  assert.equal(t.reason, 'tripped');
  assert.equal(t.policy.slowApi, true);
  assert.equal(alerts.calls.raise.length, 1);
  assert.equal(alerts.calls.raise[0].key, 'tracker.cost-guard');
  assert.equal(alerts.calls.raise[0].cause, 'p90_over_enforce');
  assert.match(alerts.calls.raise[0].detail, /\$0\.0900/);
  assert.deepEqual(seen[0].triggers, ['cron'], 'scheduled refreshes only');
  assert.equal(seen[0].since.toISOString(), '2026-12-15T03:00:00.000Z', '3-day window');
  assert.ok(store.peek().trippedAt);

  const h = await guard.evaluate({ now, deps: { store, alerts, log, rearm, loadRows: loadRows(0.04) } });
  assert.equal(h.state, 'tripped');
  assert.equal(h.reason, 'held');
  assert.equal(alerts.calls.raise.length, 1, 'no repeat alert while tripped');

  const few = await guard.evaluate({ now, deps: { store, alerts, log, rearm, loadRows: loadRows(0.001, 5) } });
  assert.equal(few.state, 'tripped');
  assert.equal(few.reason, 'insufficient');

  const c = await guard.evaluate({ now, deps: { store, alerts, log, rearm, loadRows: loadRows(0.02) } });
  assert.equal(c.state, 'normal');
  assert.equal(c.reason, 'cleared');
  assert.deepEqual(alerts.calls.resolve, [['tracker.cost-guard', undefined]]);
  assert.equal(c.policy.slowApi, false);
  assert.deepEqual(rearmed, [now], 'monitors re-armed once, when slowing stopped');
});

test('evaluate: observe mode alerts but never slows; off mode measures nothing and closes quietly', async () => {
  const store = memStore();
  const alerts = fakeAlerts();
  const log = { log() {}, error() {} };
  const o = await guard.evaluate({ deps: { store, alerts, log, loadRows: async () => rowsFor(40, 0.2) } });
  assert.equal(o.mode, 'observe');
  assert.equal(o.state, 'tripped');
  assert.equal(o.policy.slowApi, false);
  assert.equal(alerts.calls.raise[0].cause, 'p90_over_observe');

  process.env.TRACKER_COST_GUARD = 'off';
  let loaded = false;
  const off = await guard.evaluate({ deps: { store, alerts, log, loadRows: async () => { loaded = true; return []; } } });
  assert.equal(loaded, false);
  assert.equal(off.state, 'normal');
  assert.equal(off.reason, 'off');
  assert.deepEqual(alerts.calls.resolve[0], ['tracker.cost-guard', { quiet: true }]);
});

test('evaluate never throws', async () => {
  const out = await guard.evaluate({ deps: { store: { get: async () => { throw new Error('db down'); } }, alerts: fakeAlerts(), log: { log() {}, error() {} } } });
  assert.equal(out, null);
});

test('policy: cached for 60 s, falls back to no slowing on a read error', async () => {
  process.env.TRACKER_COST_GUARD = 'enforce';
  let reads = 0;
  const store = { get: async () => { reads++; return { state: 'tripped', override: 'auto' }; } };
  const a = await guard.policy({ now: 1000, store });
  const b = await guard.policy({ now: 2000, store });
  assert.equal(a.slowApi, true);
  assert.equal(b, a);
  assert.equal(reads, 1);
  await guard.policy({ now: 1000 + 61000, store });
  assert.equal(reads, 2);
  guard.invalidatePolicy();
  const failed = await guard.policy({ now: 0, store: { get: async () => { throw new Error('x'); } } });
  assert.equal(failed.slowApi, false);
});

test('setOverride validates and stores; status reports config, row and policy', async () => {
  const store = memStore({ state: 'tripped' });
  await assert.rejects(() => guard.setOverride('slow', { store }), /override must be one of/);
  const r = await guard.setOverride('force_normal', { store, actorEmail: 'admin@x.com', rearm: async () => { throw new Error('not slowed: must not re-arm'); } });
  assert.deepEqual(r, { before: 'auto', after: 'force_normal' });
  assert.equal(store.peek().overrideBy, 'admin@x.com');
  const s = await guard.status({ store });
  assert.equal(s.guard.override, 'force_normal');
  assert.equal(s.policy.slowApi, false);
  assert.equal(s.config.mode, 'observe');
});

test('ops alert copy for the guard: plain sentences, mode-aware impact, Costs link', () => {
  assert.equal(KEYS.TRACKER_COST_GUARD, 'tracker.cost-guard');
  const enforce = alertCopy(KEYS.TRACKER_COST_GUARD, 'p90_over_enforce', { detail: 'p90 per scheduled refresh $0.0600, limit $0.0500.' });
  assert.equal(enforce.title, 'AI Tracker refresh cost is over its limit');
  assert.match(enforce.body, /now run weekly/);
  assert.match(enforce.body, /Admin > Costs/);
  const observe = alertCopy(KEYS.TRACKER_COST_GUARD, 'p90_over_observe', {});
  assert.match(observe.body, /observe mode/);
  for (const c of [enforce, observe]) {
    for (const text of [c.title, c.body, c.inAppBody, c.resolvedBody]) assert.equal(/\u2014/.test(text), false, 'no em dash in alert copy');
  }
});

test('setOverride: leaving force_slow re-arms the monitors; observe mode never slowed, so no re-arm', async () => {
  process.env.TRACKER_COST_GUARD = 'enforce';
  const store = memStore({ state: 'normal', override: 'force_slow' });
  const calls = [];
  await guard.setOverride('auto', { store, rearm: async (at) => { calls.push(at); return 1; } });
  assert.equal(calls.length, 1);
  process.env.TRACKER_COST_GUARD = 'observe';
  const tripped = memStore({ state: 'tripped', override: 'auto' });
  await guard.setOverride('force_normal', { store: tripped, rearm: async () => { calls.push('x'); } });
  assert.equal(calls.length, 1);
  // A force_slow stored under enforce has no effect in observe: clearing it
  // there re-arms nothing either.
  const leftover = memStore({ state: 'normal', override: 'force_slow' });
  await guard.setOverride('auto', { store: leftover, rearm: async () => { calls.push('y'); } });
  assert.equal(calls.length, 1);
});

test('setOverride: force_slow is refused outside enforce (400), accepted in enforce', async () => {
  for (const mode of ['observe', 'off', '']) {
    if (mode) process.env.TRACKER_COST_GUARD = mode;
    else delete process.env.TRACKER_COST_GUARD;
    const store = memStore({ state: 'tripped' });
    await assert.rejects(
      () => guard.setOverride('force_slow', { store }),
      (e) => e.status === 400 && /enforce mode only/.test(e.message) && !/\u2014/.test(e.message),
      `refused in ${mode || 'default (observe)'} mode`,
    );
    assert.equal(store.peek().override, undefined, 'nothing stored');
  }
  process.env.TRACKER_COST_GUARD = 'enforce';
  const store = memStore({ state: 'normal' });
  const r = await guard.setOverride('force_slow', { store });
  assert.deepEqual(r, { before: 'auto', after: 'force_slow' });
  assert.equal((await guard.status({ store })).policy.slowApi, true);
});

test('evaluate: enforce to observe with force_slow stored stops slowing and re-arms the monitors', async () => {
  const store = memStore({ state: 'normal', mode: 'enforce', override: 'force_slow' });
  process.env.TRACKER_COST_GUARD = 'observe';
  const calls = [];
  const out = await guard.evaluate({ deps: { store, alerts: fakeAlerts(), log: { log() {}, error() {} }, loadRows: async () => rowsFor(40, 0.01), rearm: async (at) => { calls.push(at); return 2; } } });
  assert.equal(out.policy.slowApi, false);
  assert.equal(out.policy.overrideActive, false);
  assert.equal(calls.length, 1, 'slowing stopped: monitors re-armed');
});

test('evaluate: enforce held normal by force_normal raises the override alert copy, not "now run weekly"', async () => {
  process.env.TRACKER_COST_GUARD = 'enforce';
  const store = memStore({ state: 'normal', override: 'force_normal' });
  const alerts = fakeAlerts();
  const out = await guard.evaluate({ deps: { store, alerts, log: { log() {}, error() {} }, loadRows: async () => rowsFor(40, 0.2) } });
  assert.equal(out.state, 'tripped');
  assert.equal(out.policy.slowApi, false);
  assert.equal(alerts.calls.raise[0].cause, 'p90_over_override');
  const copy = alertCopy(KEYS.TRACKER_COST_GUARD, 'p90_over_override', {});
  assert.match(copy.body, /force normal/);
  assert.doesNotMatch(copy.body, /weekly/);
});

test('evaluate: split units (a multi-prompt scan total divided evenly) never count toward the 30-refresh floor or the p90', async () => {
  process.env.TRACKER_COST_GUARD = 'enforce';
  const store = memStore();
  const alerts = fakeAlerts();
  const log = { log() {}, error() {} };
  // One 40-prompt scheduled scan whose rows carry no promptId: folds into 40
  // split units of the scan mean. Before the review fix that alone met the
  // floor and tripped on the mean.
  const scanLevel = [
    { runId: 'big', promptId: null, platform: 'chatgpt', engine: 'chatgpt', step: 'search', costUsd: 4, rows: 40, trigger: 'cron', promptCount: 40, platformCount: 1, at: new Date() },
  ];
  const out = await guard.evaluate({ deps: { store, alerts, log, loadRows: async () => scanLevel } });
  assert.equal(out.reason, 'insufficient');
  assert.equal(out.refreshes, 0);
  assert.equal(out.splitExcluded, 40);
  assert.equal(out.p90Usd, null);
  assert.equal(alerts.calls.raise.length, 0);
});

test('evaluate: switching enforce to off while slowed re-arms the monitors', async () => {
  const store = memStore({ state: 'tripped', mode: 'enforce', override: 'auto' });
  process.env.TRACKER_COST_GUARD = 'off';
  const calls = [];
  const out = await guard.evaluate({ deps: { store, alerts: fakeAlerts(), log: { log() {}, error() {} }, rearm: async (at) => { calls.push(at); return 2; } } });
  assert.equal(out.reason, 'off');
  assert.equal(calls.length, 1);
});
