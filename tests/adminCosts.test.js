/**
 * Pricing launch (SPEC T5): the admin cost endpoints. Handlers with stubbed
 * services (no DB): input clamping and validation, the report + guard
 * payload, the COGS summary totals, and the audited guard override. The
 * routes' admin gate is proven by tests/adminAuthzCoverage.test.js, which
 * walks every adminRoutes route; this file checks the four are registered.
 */

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const ctl = require('../src/controllers/adminCostsController');
const report = require('../src/services/trackerCostReport');
const guard = require('../src/services/trackerCostGuard');
const AiCostLedger = require('../src/models/AiCostLedger');
const adminAudit = require('../src/services/adminAuditService');
const AdminAuditLog = require('../src/models/AdminAuditLog');

const real = { buildReport: report.buildReport, status: guard.status, setOverride: guard.setOverride, cogsBy: AiCostLedger.cogsBy, auditCreate: AdminAuditLog.create };
let calls;
beforeEach(() => {
  calls = { build: [], audit: [], override: [] };
  report.buildReport = async (q) => { calls.build.push(q); return { gate: { verdict: 'INSUFFICIENT' }, refreshes: {}, perEngine: {}, coverage: {}, warnings: [] }; };
  guard.status = async () => ({ config: { mode: 'observe' }, guard: null, policy: { slowApi: false } });
  guard.setOverride = async (v, o) => { calls.override.push([v, o]); return { before: 'auto', after: v }; };
  AdminAuditLog.create = async (doc) => { calls.audit.push(doc); return doc; };
});
afterEach(() => {
  report.buildReport = real.buildReport;
  guard.status = real.status;
  guard.setOverride = real.setOverride;
  AiCostLedger.cogsBy = real.cogsBy;
  AdminAuditLog.create = real.auditCreate;
});

function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

test('GET /costs/tracker clamps days, maps the filters, returns the report with the guard', async () => {
  const r = res();
  await ctl.getTrackerCosts({ query: { days: '500', trigger: 'scheduled', trackerId: '64b000000000000000000001', threshold: '0.03' } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.days, 90);
  assert.equal(calls.build[0].days, 90);
  assert.equal(calls.build[0].trigger, 'scheduled');
  assert.equal(calls.build[0].trackerId, '64b000000000000000000001');
  assert.deepEqual(calls.build[0].gate, { thresholdUsd: 0.03 });
  assert.equal(r.body.gate.verdict, 'INSUFFICIENT');
  assert.equal(r.body.guard.config.mode, 'observe');

  const d = res();
  await ctl.getTrackerCosts({ query: { trigger: 'bogus', threshold: 'x' } }, d);
  assert.equal(d.body.days, 7);
  assert.equal(calls.build[1].trigger, 'all');
  assert.equal(calls.build[1].gate, null);
});

test('GET /costs/tracker rejects a bad org or tracker id', async () => {
  for (const query of [{ orgId: 'x' }, { trackerId: '{"$ne":null}' }, { orgId: '64b00000000000000000000z' }]) {
    const r = res();
    await ctl.getTrackerCosts({ query }, r);
    assert.equal(r.statusCode, 400, JSON.stringify(query));
  }
  assert.equal(calls.build.length, 0);
});

test('GET /costs/tracker answers 500 when the report fails', async () => {
  report.buildReport = async () => { throw new Error('boom'); };
  const r = res();
  await ctl.getTrackerCosts({ query: {} }, r);
  assert.equal(r.statusCode, 500);
});

test('GET /costs/summary totals the fee split and whitelists groupBy', async () => {
  let asked = null;
  AiCostLedger.cogsBy = async (groupBy, opts) => {
    asked = { groupBy, opts };
    return [
      { _id: 'tracker_scan', costUsd: 1, feeUsd: 0.6, tokenCostUsd: 0.4, estimatedUsd: 0.2, calls: 10 },
      { _id: null, costUsd: 0.5, feeUsd: 0, tokenCostUsd: 0.5, estimatedUsd: 0, calls: 5 },
    ];
  };
  const r = res();
  await ctl.getCostSummary({ query: { groupBy: '$where', days: '0' } }, r);
  assert.equal(asked.groupBy, 'action');
  assert.equal(r.body.days, 30, 'days 0 falls back to the default');
  assert.equal(asked.opts.sinceMs, 30 * 24 * 60 * 60 * 1000);
  assert.deepEqual(r.body.totals, { costUsd: 1.5, feeUsd: 0.6, tokenCostUsd: 0.9, estimatedUsd: 0.2, calls: 15 });
  assert.equal(r.body.rows[1].key, '');
});

test('PUT /costs/guard validates the override, stores it and writes an audit row', async () => {
  const bad = res();
  await ctl.updateCostGuard({ body: { override: 'slow_please' }, user: { email: 'a@x.com' } }, bad);
  assert.equal(bad.statusCode, 400);
  assert.equal(calls.override.length, 0);

  const ok = res();
  await ctl.updateCostGuard({ body: { override: 'force_slow' }, user: { userId: 'u1', email: 'a@x.com' }, ip: '1.2.3.4' }, ok);
  await new Promise((r) => setImmediate(r));
  assert.equal(ok.statusCode, 200);
  assert.equal(calls.override[0][0], 'force_slow');
  assert.equal(calls.override[0][1].actorEmail, 'a@x.com');
  assert.equal(calls.audit.length, 1);
  assert.equal(calls.audit[0].action, adminAudit.ACTIONS.TRACKER_COST_GUARD_OVERRIDE);
  assert.equal(calls.audit[0].targetId, 'tracker.cost-guard');
  assert.deepEqual(calls.audit[0].after, { override: 'force_slow' });
});

test('PUT /costs/guard force_slow outside enforce mode is a 400 with the reason, nothing stored, no audit row', async () => {
  // The real setOverride (its mode check runs before any store access).
  guard.setOverride = real.setOverride;
  const prevMode = process.env.TRACKER_COST_GUARD;
  process.env.TRACKER_COST_GUARD = 'observe';
  try {
    const r = res();
    await ctl.updateCostGuard({ body: { override: 'force_slow' }, user: { userId: 'u1', email: 'a@x.com' } }, r);
    await new Promise((done) => setImmediate(done));
    assert.equal(r.statusCode, 400);
    assert.match(r.body.error, /enforce mode only/);
    assert.equal(calls.audit.length, 0);
  } finally {
    if (prevMode === undefined) delete process.env.TRACKER_COST_GUARD;
    else process.env.TRACKER_COST_GUARD = prevMode;
  }
});

test('the four cost routes are registered on the admin router', () => {
  const router = require('../src/routes/adminRoutes');
  const keys = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) keys.push(`${m.toUpperCase()} ${layer.route.path}`);
  }
  for (const k of ['GET /costs/tracker', 'GET /costs/summary', 'GET /costs/guard', 'PUT /costs/guard']) assert.ok(keys.includes(k), k);
});
