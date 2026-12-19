'use strict';

/**
 * Pricing launch (SPEC T5): the cost report's one aggregation and the guard's
 * storage against a real (in-memory) MongoDB. Rows go through the real
 * costLedgerService.record, so this also proves the K7 fields persist.
 */

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const AiCostLedger = require('../src/models/AiCostLedger');
const TrackerCostGuard = require('../src/models/TrackerCostGuard');
const costLedger = require('../src/services/costLedgerService');
const report = require('../src/services/trackerCostReport');
const guard = require('../src/services/trackerCostGuard');

before(async () => { await connect(); await AiCostLedger.syncIndexes(); await TrackerCostGuard.syncIndexes(); });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); guard.invalidatePolicy(); });

const ORG = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();

async function seedRefresh({ runId, promptId, trigger = 'cron', org = ORG, trackerId = 't1', engines = ['chatgpt', 'gemini'] }) {
  for (const engine of engines) {
    await costLedger.record({
      action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 1000, tokensOut: 100,
      fees: [{ vendor: 'x', kind: 'search', units: 1, unitUsd: 0.01 }], pricing: 'estimate',
      runId, promptId, organizationId: org,
      metadata: { trackerId, engine, step: 'search', platform: engine, trigger, promptCount: 1, platformCount: engines.length },
    });
  }
  await costLedger.record({
    action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 500, tokensOut: 50, runId, promptId, organizationId: org,
    metadata: { trackerId, engine: 'openai', step: 'analyze', trigger, promptCount: 1, platformCount: engines.length },
  });
}

test('the K7 fields persist and the run index exists', async () => {
  await seedRefresh({ runId: 'scanA', promptId: 'p1' });
  const row = await AiCostLedger.findOne({ 'metadata.step': 'search' }).lean();
  assert.equal(row.runId, 'scanA');
  assert.equal(row.promptId, 'p1');
  assert.equal(row.pricing, 'estimate');
  assert.equal(row.fees.length, 1);
  assert.ok(row.feeUsd > 0 && row.tokenCostUsd > 0);
  const idx = await AiCostLedger.collection.indexes();
  assert.ok(idx.some((i) => i.key.runId === 1 && i.key.promptId === 1 && i.sparse));
});

test('loadRows: window, org, tracker and trigger filters; rows without a run id and other actions are left out', async () => {
  await seedRefresh({ runId: 'scanA', promptId: 'p1' });
  await seedRefresh({ runId: 'scanB', promptId: 'p1', trigger: 'single' });
  await seedRefresh({ runId: 'scanC', promptId: 'p1', org: OTHER, trackerId: 't2' });
  await costLedger.record({ action: 'tracker_scan', model: 'gpt-4o-mini', tokensIn: 10, organizationId: ORG, metadata: { trackerId: 't1', step: 'search', engine: 'chatgpt' } });
  await costLedger.record({ action: 'public_tool', model: 'gpt-4o-mini', tokensIn: 10, runId: 'x', metadata: { step: 'search', engine: 'chatgpt' } });
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const until = new Date(Date.now() + 60 * 1000);

  const all = await report.loadRows({ since, until });
  assert.equal(new Set(all.map((r) => r.runId)).size, 3, 'no-run-id and public_tool rows are not units');
  const units = report.foldUnits(all);
  assert.equal(units.length, 3);
  assert.ok(units.every((u) => u.full), 'both engines searched');
  const a = units.find((u) => u.runId === 'scanA');
  const expected = (2 * (1000 * 0.15 + 100 * 0.6) / 1e6 + 0.02) + (500 * 0.15 + 50 * 0.6) / 1e6;
  assert.ok(Math.abs(a.costUsd - expected) < 1e-12, `unit cost ${a.costUsd} vs ${expected}`);

  assert.equal(new Set((await report.loadRows({ since, until, orgId: String(ORG) })).map((r) => r.runId)).size, 2);
  assert.deepEqual([...new Set((await report.loadRows({ since, until, trackerId: 't2' })).map((r) => r.runId))], ['scanC']);
  assert.deepEqual([...new Set((await report.loadRows({ since, until, triggers: ['single'] })).map((r) => r.runId))], ['scanB']);
  assert.equal((await report.loadRows({ since: new Date(Date.now() - 2 * 3600e3), until: since })).length, 0, 'outside the window');

  const built = await report.buildReport({ days: 1, trigger: 'scheduled' });
  assert.equal(built.refreshes.scheduledFull.n, 2);
  assert.equal(built.gate.verdict, 'INSUFFICIENT');

  // Review fix (low): "assumed fees" are the fee part of estimate rows only
  // (2 x $0.01 per unit), not their measured token cost too.
  assert.ok(Math.abs(a.estimatedUsd - 0.02) < 1e-12, `assumed fees ${a.estimatedUsd}`);
  const cogs = await AiCostLedger.cogsBy('action', { sinceMs: 3600e3 });
  const tracker = cogs.find((r) => r._id === 'tracker_scan');
  assert.ok(Math.abs(tracker.estimatedUsd - 0.06) < 1e-12, `cogs assumed fees ${tracker.estimatedUsd} (3 refreshes x 2 x $0.01)`);
  assert.equal(tracker.estimatedCalls, 6);
});

test('guard storage: one row, evaluation and override persist; policy reads it', async () => {
  const prev = process.env.TRACKER_COST_GUARD;
  process.env.TRACKER_COST_GUARD = 'enforce';
  try {
    const alerts = { raise: async () => null, resolve: async () => false };
    const loadRows = async () => Array.from({ length: 40 }, (_, i) => ({ runId: `s${i}`, promptId: 'p', platform: 'claude', engine: 'claude', step: 'search', costUsd: 0.09, rows: 1, trigger: 'cron', platformCount: 1 }));
    const out = await guard.evaluate({ deps: { alerts, loadRows, log: { log() {}, error() {} } } });
    assert.equal(out.state, 'tripped');
    await guard.evaluate({ deps: { alerts, loadRows, log: { log() {}, error() {} } } });
    assert.equal(await TrackerCostGuard.countDocuments(), 1);
    const doc = await TrackerCostGuard.findOne({ key: 'tracker' }).lean();
    assert.equal(doc.state, 'tripped');
    assert.equal(doc.perPlatform[0].platform, 'claude');
    assert.equal((await guard.policy()).slowApi, true);
    await guard.setOverride('force_normal', { actorEmail: 'admin@x.com' });
    assert.equal((await guard.policy()).slowApi, false, 'the override clears the cached policy');
    assert.equal((await TrackerCostGuard.findOne().lean()).overrideBy, 'admin@x.com');
  } finally {
    if (prev === undefined) delete process.env.TRACKER_COST_GUARD;
    else process.env.TRACKER_COST_GUARD = prev;
  }
});
