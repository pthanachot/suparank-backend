/**
 * Pricing launch (SPEC T5): the cost guard end to end through executeScan,
 * offline (replica-set memory Mongo + vendorMock), and the scan's ledger rows.
 *
 *  - enforce + tripped: a Daily prompt on API engines that is 2 days old is
 *    not due (its scheduled cadence is Weekly); no scan runs and the next
 *    scan date is a week after its last scan.
 *  - normal: the same prompt is due and scanned; every ledger row of the
 *    scan carries runId = the scan id, the prompt id and trigger 'cron'.
 *  - observe + tripped: no cadence change.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./helpers/db');
const vendorMock = require('./helpers/vendorMock');

const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');

process.env.CHATGPT_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.PERPLEXITY_API_KEY;

const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiCostLedger = require('../../src/models/AiCostLedger');
const Subscription = require('../../src/models/Subscription');
const TrackerCostGuard = require('../../src/models/TrackerCostGuard');
const aiTrackerController = require('../../src/controllers/aiTrackerController');
const trackerCostGuard = require('../../src/services/trackerCostGuard');

const DAY = 24 * 60 * 60 * 1000;
const realMode = process.env.TRACKER_COST_GUARD;
let wsCounter = 996100;

async function seed() {
  const orgId = new mongoose.Types.ObjectId();
  await Subscription.create({ organizationId: orgId, planId: 'standard-monthly', status: 'active' });
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++,
    userId: new mongoose.Types.ObjectId(),
    organizationId: orgId,
    name: `Guard WS ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id,
    domain: 'suparank.com',
    name: `Guard Monitor ${wsCounter}`,
    defaultModels: ['chatgpt'],
    scanStatus: 'ready',
  });
  const lastScannedAt = new Date(Date.now() - 2 * DAY);
  const prompt = await AiTrackerPrompt.create({
    trackerId: tracker._id,
    prompt: `guard prompt ${wsCounter}`,
    models: ['chatgpt'],
    frequency: 'Daily',
    active: true,
    lastScannedAt,
  });
  return { tracker, prompt, lastScannedAt };
}

async function setGuard(mode, state) {
  process.env.TRACKER_COST_GUARD = mode;
  await TrackerCostGuard.findOneAndUpdate({ key: 'tracker' }, { $set: { state, override: 'auto' } }, { upsert: true });
  trackerCostGuard.invalidatePolicy();
}

function happyVendors() {
  vendorMock.script({
    chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
    kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
  });
}

async function ledgerRowsOf(runId, want) {
  for (let i = 0; i < 50; i++) {
    const rows = await AiCostLedger.find({ runId }).lean();
    if (rows.length >= want) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  return AiCostLedger.find({ runId }).lean();
}

before(async () => {
  await db.connect();
  await db.clear();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  if (realMode === undefined) delete process.env.TRACKER_COST_GUARD;
  else process.env.TRACKER_COST_GUARD = realMode;
  trackerCostGuard.invalidatePolicy();
  await db.disconnect();
});

beforeEach(() => happyVendors());

describe('cost guard in executeScan', () => {
  it('enforce + tripped: a 2-day-old Daily prompt on API engines waits for its weekly date', { timeout: 60_000 }, async () => {
    const { tracker, lastScannedAt } = await seed();
    await setGuard('enforce', 'tripped');
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    assert.equal(await AiTrackerScan.countDocuments({ trackerId: tracker._id }), 0, 'nothing due, nothing scanned');
    const after = await AiTracker.findById(tracker._id).lean();
    assert.equal(after.nextScanAt.getTime(), lastScannedAt.getTime() + 7 * DAY, 'next date is one week after the last scan');
  });

  it('normal: the prompt is due and scanned; the ledger rows carry the scan id, prompt id and trigger', { timeout: 60_000 }, async () => {
    const { tracker, prompt, lastScannedAt } = await seed();
    await setGuard('enforce', 'normal');
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id }).lean();
    assert.ok(scan, 'scanned');
    const p = await AiTrackerPrompt.findById(prompt._id).lean();
    assert.equal(p.lastScannedAt.getTime(), lastScannedAt.getTime() + 2 * DAY, 'fixed-rate Daily advance');
    assert.equal(p.frequency, 'Daily', 'the stored cadence is never changed');

    const rows = await ledgerRowsOf(String(scan._id), 2);
    assert.ok(rows.length >= 2, `ledger rows: ${rows.length}`);
    for (const r of rows) {
      assert.equal(r.runId, String(scan._id));
      assert.equal(r.promptId, String(prompt._id));
      assert.equal(r.metadata.trigger, 'cron');
      assert.equal(r.metadata.platformCount, 1);
    }
    const search = rows.find((r) => r.metadata.step === 'search');
    assert.equal(search.metadata.platform, 'chatgpt');
    assert.ok(search.feeUsd > 0, 'the search row carries the web search fee');
  });

  it('observe + tripped: no cadence change', { timeout: 60_000 }, async () => {
    const { tracker } = await seed();
    await setGuard('observe', 'tripped');
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    assert.equal(await AiTrackerScan.countDocuments({ trackerId: tracker._id }), 1);
  });
});
