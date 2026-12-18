/**
 * px/SPEC.md T1: trackerPromptCapacity.reconcile in both directions, the
 * hooks that call it (downgradeService.applyLocksForOrg, the 03:00 cron's
 * reconcileForTrackers) and scripts/migrateActivePromptCap.js (dry run by
 * default, --apply writes).
 *
 * Limits come only from tierService.getOrgTierConfig (K2), stubbed per org.
 * In-memory MongoDB.
 *   node --test tests/promptCapReconcile.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Subscription = require('../src/models/Subscription');
const TierConfig = require('../src/models/TierConfig');
const Workspace = require('../src/models/Workspace');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const Notification = require('../src/models/Notification');
const { OrgLock } = require('../src/services/orgLock');
const tierService = require('../src/services/tierService');
const cap = require('../src/services/trackerPromptCapacity');
const { TIERS } = require('../src/scripts/configTiers');

const { ObjectId } = mongoose.Types;
const tierOf = (t) => TIERS.find((x) => x.tier === t);

const orgTiers = new Map();
const realGetOrgTierConfig = tierService.getOrgTierConfig;
function setTier(orgId, tier, overrides = {}) {
  orgTiers.set(String(orgId), { tier, config: { ...tierOf(tier), ...overrides } });
}

let n = 850000;
async function seedOrg(tier, overrides) {
  const ownerId = new ObjectId();
  const org = await Organization.create({ name: `Org ${n}`, slug: `org-${n++}`, ownerId });
  setTier(org._id, tier, overrides);
  return org;
}
async function seedWs(orgId, extra = {}) {
  const num = n++;
  return Workspace.create({ workspaceNumber: num, userId: new ObjectId(), organizationId: orgId, name: `WS ${num}`, ...extra });
}
async function seedTracker(ws, extra = {}) {
  return AiTracker.create({ workspaceId: ws._id, name: `T ${n++}`, domain: 'example.com', defaultModels: ['chatgpt'], ...extra });
}
// Prompts created one by one with increasing createdAt (oldest first).
const base = Date.now() - 100 * 86400000;
let clock = 0;
async function seedPrompts(tracker, specs) {
  const out = [];
  for (const s of specs) {
    clock += 1;
    const at = new Date(base + clock * 60000);
    const doc = await AiTrackerPrompt.create({
      trackerId: tracker._id,
      prompt: `${s.tag || 'p'} ${n++}`,
      frequency: s.frequency || 'Weekly',
      active: s.active !== undefined ? s.active : true,
      pausedBy: s.pausedBy || null,
      cadenceBeforeClamp: s.cadenceBeforeClamp || null,
    });
    await AiTrackerPrompt.collection.updateOne({ _id: doc._id }, { $set: { createdAt: at } });
    out.push(doc);
  }
  return out;
}
const weekly = (k, tag) => Array.from({ length: k }, () => ({ frequency: 'Weekly', tag }));
const daily = (k, tag) => Array.from({ length: k }, () => ({ frequency: 'Daily', tag }));
const fresh = (id) => AiTrackerPrompt.findById(id).lean();

before(async () => {
  await connect();
  await Promise.all([OrgLock.init(), AiTrackerPrompt.init()]);
}, { timeout: 120000 });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  orgTiers.clear();
  tierService.getOrgTierConfig = async (orgId) => orgTiers.get(String(orgId)) || { tier: 'free', config: tierOf('free') };
});
afterEach(() => { tierService.getOrgTierConfig = realGetOrgTierConfig; });

describe('reconcile: over the cap', () => {
  it('Agency -> Pro: pauses the newest first with pausedBy plan until it fits; history kept', async () => {
    const org = await seedOrg('professional');
    const t = await seedTracker(await seedWs(org._id));
    const older = await seedPrompts(t, daily(48, 'old'));
    const newer = await seedPrompts(t, daily(4, 'new')); // 52 daily = 260 units > 250
    const r = await cap.reconcile(org._id, { reason: 'test' });
    assert.equal(r.paused, 2);
    assert.equal(r.usedUnits, 250);
    for (const p of newer.slice(2)) {
      const d = await fresh(p._id);
      assert.equal(d.active, false);
      assert.equal(d.pausedBy, 'plan');
      assert.ok(d.pausedAt instanceof Date);
    }
    for (const p of [...older, ...newer.slice(0, 2)]) assert.equal((await fresh(p._id)).active, true);
    assert.equal(await AiTrackerPrompt.countDocuments({}), 52, 'never deletes');
  });

  it('Pro -> Standard: Daily becomes Weekly (cadenceBeforeClamp Daily), then newest paused to 25 weekly', async () => {
    const org = await seedOrg('standard');
    const t = await seedTracker(await seedWs(org._id));
    const ds = await seedPrompts(t, daily(10));
    const ws = await seedPrompts(t, weekly(20));
    const pausedDaily = await seedPrompts(t, [{ frequency: 'Daily', active: false, pausedBy: 'user' }]);
    const r = await cap.reconcile(org._id);
    assert.equal(r.converted, 11, 'active and paused Daily prompts');
    assert.equal(r.paused, 5);
    assert.equal(r.usedUnits, 25);
    const d0 = await fresh(ds[0]._id);
    assert.equal(d0.frequency, 'Weekly');
    assert.equal(d0.cadenceBeforeClamp, 'Daily');
    assert.equal((await fresh(pausedDaily[0]._id)).frequency, 'Weekly');
    assert.equal((await fresh(ws[19]._id)).pausedBy, 'plan', 'the newest paused');
    assert.equal(await AiTrackerPrompt.countDocuments({ frequency: 'Daily' }), 0);
  });

  it('locked workspaces drop out of the count; client-locked ones stay in', async () => {
    const org = await seedOrg('standard');
    await seedPrompts(await seedTracker(await seedWs(org._id, { locked: true })), weekly(30));
    await seedPrompts(await seedTracker(await seedWs(org._id, { clientLocked: true })), weekly(26));
    const r = await cap.reconcile(org._id);
    assert.equal(r.paused, 1);
    assert.equal(await AiTrackerPrompt.countDocuments({ pausedBy: 'plan' }), 1);
  });

  it('idempotent: a second run changes nothing and notifies once', async () => {
    const org = await seedOrg('standard');
    await seedPrompts(await seedTracker(await seedWs(org._id)), weekly(30));
    const first = await cap.reconcile(org._id);
    assert.equal(first.paused, 5);
    const second = await cap.reconcile(org._id);
    assert.deepEqual([second.paused, second.resumed, second.converted, second.restored], [0, 0, 0, 0]);
    const notes = await Notification.find({ type: 'tracker.prompts_paused' }).lean();
    assert.equal(notes.length, 1, 'one notification, to the owner');
    assert.equal(String(notes[0].userId), String(org.ownerId));
    assert.equal(notes[0].title, '5 tracked prompts were paused');
    assert.doesNotMatch(notes[0].body, /\u2014/);
  });

  // Review fix: pausing a Daily prompt (5 units) can free more than needed.
  // The same run fills that room back, so the next run changes nothing.
  it('idempotent with mixed cadences: Weekly x6, Daily, Weekly on a 10-unit cap', async () => {
    const org = await seedOrg('professional', { maxAiTrackerDailyPrompts: 2 }); // 10 units, Daily allowed
    const t = await seedTracker(await seedWs(org._id));
    const old = await seedPrompts(t, weekly(6));
    const [d] = await seedPrompts(t, daily(1));
    const [w] = await seedPrompts(t, weekly(1)); // newest; 6 + 5 + 1 = 12 > 10
    const dry = await cap.reconcile(org._id, { dryRun: true });
    assert.deepEqual([dry.paused, dry.resumed, dry.usedUnits], [1, 0, 7], 'the dry run plans the same');
    const first = await cap.reconcile(org._id);
    assert.deepEqual([first.paused, first.resumed, first.converted, first.restored], [1, 0, 0, 0]);
    assert.equal(first.usedUnits, 7);
    assert.equal((await fresh(d._id)).pausedBy, 'plan', 'the Daily prompt is paused');
    const wDoc = await fresh(w._id);
    assert.equal(wDoc.active, true, 'the newest Weekly fits back and keeps running');
    assert.equal(wDoc.pausedBy, null);
    for (const p of old) assert.equal((await fresh(p._id)).active, true);
    const second = await cap.reconcile(org._id);
    assert.deepEqual([second.paused, second.resumed, second.converted, second.restored], [0, 0, 0, 0]);
    assert.equal((await cap.capacity(org._id)).usedUnits, 7);
    const notes = await Notification.find({ type: 'tracker.prompts_paused' }).lean();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].title, '1 tracked prompt was paused');
  });

  it('the room a Daily pause frees goes to the oldest plan-paused prompt in the same run', async () => {
    const org = await seedOrg('professional', { maxAiTrackerDailyPrompts: 2 }); // 10 units
    const t = await seedTracker(await seedWs(org._id));
    const [earlier] = await seedPrompts(t, [{ frequency: 'Weekly', active: false, pausedBy: 'plan' }]);
    await seedPrompts(t, weekly(6));
    const [d] = await seedPrompts(t, daily(1)); // newest; 6 + 5 = 11 > 10
    const first = await cap.reconcile(org._id);
    // Pause D (6 used), then the oldest plan-paused Weekly fits (7).
    assert.deepEqual([first.paused, first.resumed, first.usedUnits], [1, 1, 7]);
    assert.equal((await fresh(d._id)).pausedBy, 'plan');
    assert.equal((await fresh(earlier._id)).active, true);
    const second = await cap.reconcile(org._id);
    assert.deepEqual([second.paused, second.resumed, second.converted, second.restored], [0, 0, 0, 0]);
  });

  it('Free is left alone (no pool)', async () => {
    const org = await seedOrg('free');
    await seedPrompts(await seedTracker(await seedWs(org._id)), weekly(30));
    const r = await cap.reconcile(org._id);
    assert.equal(r.skipped, 'no_limit');
    assert.equal(await AiTrackerPrompt.countDocuments({ active: false }), 0);
  });
});

describe('reconcile: under the cap', () => {
  it('upgrade resumes plan-paused prompts oldest first while they fit; user-paused stay paused; monitors are kicked', async () => {
    const org = await seedOrg('standard');
    const t = await seedTracker(await seedWs(org._id), { scanStatus: 'idle', nextScanAt: null });
    await seedPrompts(t, weekly(20));
    const planPaused = await seedPrompts(t, Array.from({ length: 8 }, () => ({ frequency: 'Weekly', active: false, pausedBy: 'plan' })));
    const userPaused = await seedPrompts(t, [{ frequency: 'Weekly', active: false, pausedBy: 'user' }]);
    const r = await cap.reconcile(org._id);
    assert.equal(r.resumed, 5, '20 + 5 = 25');
    for (const p of planPaused.slice(0, 5)) {
      const d = await fresh(p._id);
      assert.equal(d.active, true);
      assert.equal(d.pausedBy, null);
    }
    for (const p of planPaused.slice(5)) assert.equal((await fresh(p._id)).pausedBy, 'plan');
    assert.equal((await fresh(userPaused[0]._id)).active, false, 'a user pause is never undone');
    const tr = await AiTracker.findById(t._id).lean();
    assert.equal(tr.scanStatus, 'ready');
    assert.ok(tr.nextScanAt instanceof Date);
  });

  it('Standard -> Pro: everything plan-paused resumes, then clamped Daily cadences come back oldest first while they fit', async () => {
    const org = await seedOrg('professional', { maxAiTrackerDailyPrompts: 3 }); // 15 units, small to test the fit
    const t = await seedTracker(await seedWs(org._id));
    const clamped = await seedPrompts(t, Array.from({ length: 3 }, () => ({ frequency: 'Weekly', cadenceBeforeClamp: 'Daily' })));
    await seedPrompts(t, [{ frequency: 'Weekly', active: false, pausedBy: 'plan' }]);
    const r = await cap.reconcile(org._id);
    assert.equal(r.resumed, 1);
    // used 4 -> restore +4 each: 8, 12, (16 > 15 stops)
    assert.equal(r.restored, 2);
    assert.equal(r.usedUnits, 12);
    assert.equal((await fresh(clamped[0]._id)).frequency, 'Daily');
    assert.equal((await fresh(clamped[1]._id)).frequency, 'Daily');
    const last = await fresh(clamped[2]._id);
    assert.equal(last.frequency, 'Weekly');
    assert.equal(last.cadenceBeforeClamp, 'Daily');
  });

  it('tracker review: an upgrade that only restores Daily cadences kicks the monitor (no wait for the old weekly date)', async () => {
    const org = await seedOrg('professional');
    const weekOut = new Date(Date.now() + 6 * 86400000);
    const t = await seedTracker(await seedWs(org._id), { scanStatus: 'ready', nextScanAt: weekOut });
    const other = await seedTracker(await seedWs(org._id), { scanStatus: 'ready', nextScanAt: weekOut });
    await seedPrompts(t, Array.from({ length: 3 }, () => ({ frequency: 'Weekly', cadenceBeforeClamp: 'Daily' })));
    await seedPrompts(other, weekly(2));
    const before = Date.now();
    const r = await cap.reconcile(org._id);
    assert.equal(r.resumed, 0);
    assert.equal(r.restored, 3);
    const tr = await AiTracker.findById(t._id).lean();
    assert.ok(tr.nextScanAt.getTime() <= Date.now() && tr.nextScanAt.getTime() >= before - 1000, 'due now');
    const untouched = await AiTracker.findById(other._id).lean();
    assert.equal(untouched.nextScanAt.getTime(), weekOut.getTime(), 'a monitor with nothing restored keeps its date');
  });

  it('a resumed prompt whose Daily cadence was clamped gets it back in the same run (no second-run change)', async () => {
    const org = await seedOrg('professional', { maxAiTrackerDailyPrompts: 3 }); // 15 units
    const t = await seedTracker(await seedWs(org._id));
    await seedPrompts(t, weekly(1));
    const [p] = await seedPrompts(t, [{ frequency: 'Weekly', active: false, pausedBy: 'plan', cadenceBeforeClamp: 'Daily' }]);
    const first = await cap.reconcile(org._id);
    assert.deepEqual([first.resumed, first.restored, first.usedUnits], [1, 1, 6]);
    const doc = await fresh(p._id);
    assert.equal(doc.active, true);
    assert.equal(doc.frequency, 'Daily');
    assert.equal(doc.cadenceBeforeClamp, null);
    const second = await cap.reconcile(org._id);
    assert.deepEqual([second.paused, second.resumed, second.converted, second.restored], [0, 0, 0, 0]);
  });

  it('a resume respects the per-monitor cap', async () => {
    const org = await seedOrg('professional', { maxAiTrackerPromptsPerMonitor: 3 });
    const t = await seedTracker(await seedWs(org._id));
    await seedPrompts(t, weekly(2));
    await seedPrompts(t, Array.from({ length: 3 }, () => ({ frequency: 'Weekly', active: false, pausedBy: 'plan' })));
    const r = await cap.reconcile(org._id);
    assert.equal(r.resumed, 1);
  });
});

describe('hooks', () => {
  it('applyLocksForOrg (any paid tier change) reconciles the pool at the end', async () => {
    const org = await seedOrg('standard');
    await seedPrompts(await seedTracker(await seedWs(org._id)), [...daily(2), ...weekly(24)]);
    await require('../src/services/downgradeService').applyLocksForOrg(org._id);
    const c = await cap.capacity(org._id);
    assert.equal(c.usedUnits, 25);
    assert.equal(c.counts.Daily, 0);
    assert.equal(await AiTrackerPrompt.countDocuments({ pausedBy: 'plan' }), 1);
  });

  it('cron: reconcileForTrackers reconciles each due org once', async () => {
    const a = await seedOrg('standard');
    const b = await seedOrg('standard');
    const ta1 = await seedTracker(await seedWs(a._id));
    const ta2 = await seedTracker(await seedWs(a._id));
    const tb = await seedTracker(await seedWs(b._id));
    await seedPrompts(ta1, weekly(20));
    await seedPrompts(ta2, weekly(10));
    await seedPrompts(tb, weekly(3));
    // One result per org (two due monitors of org A reconcile it once).
    const out = await cap.reconcileForTrackers([ta1, ta2, tb], { reason: 'cron' });
    assert.equal(out.size, 2);
    assert.equal(out.get(String(a._id)).paused, 5);
    assert.equal(out.get(String(b._id)).paused, 0);
    assert.equal(await AiTrackerPrompt.countDocuments({ pausedBy: 'plan' }), 5);
  });

  it('cron: a failing org is logged and skipped, never thrown', async () => {
    const a = await seedOrg('standard');
    const ta = await seedTracker(await seedWs(a._id));
    tierService.getOrgTierConfig = async () => { throw new Error('boom'); };
    const out = await cap.reconcileForTrackers([ta]);
    assert.equal(out.size, 0);
  });
});

describe('scripts/migrateActivePromptCap.js', () => {
  async function seedPaidOrg(tier, planId) {
    const org = await seedOrg(tier);
    await Subscription.create({ organizationId: org._id, planId, status: 'active', stripeSubscriptionId: `sub_test_${n++}` });
    return org;
  }

  it('dry run by default: reports per org, writes nothing; --apply writes', async () => {
    for (const t of ['standard', 'professional', 'agency']) await TierConfig.create({ ...tierOf(t) });
    const std = await seedPaidOrg('standard', 'standard-monthly');
    const t = await seedTracker(await seedWs(std._id));
    await seedPrompts(t, [...daily(3), ...weekly(20)]); // 35 units -> convert 3, 23 weekly fits
    const pro = await seedPaidOrg('professional', 'professional-monthly');
    await seedPrompts(await seedTracker(await seedWs(pro._id)), daily(52)); // 260 > 250
    const freeOrg = await seedOrg('free');
    await seedPrompts(await seedTracker(await seedWs(freeOrg._id)), weekly(40));

    const { run } = require('../src/scripts/migrateActivePromptCap');
    const lines = [];
    const dry = await run({ log: (l) => lines.push(l) });
    assert.equal(dry.apply, false);
    assert.equal(dry.totals.orgs, 2, 'paid orgs only');
    const stdRow = dry.orgs.find((o) => o.orgId === String(std._id));
    assert.equal(stdRow.usedUnitsBefore, 35);
    assert.equal(stdRow.converted, 3);
    assert.equal(stdRow.paused, 0);
    const proRow = dry.orgs.find((o) => o.orgId === String(pro._id));
    assert.equal(proRow.paused, 2);
    assert.ok(lines.some((l) => /would pause 2/.test(l)));
    assert.ok(lines.some((l) => /Nothing was written/.test(l)));
    assert.equal(await AiTrackerPrompt.countDocuments({ frequency: 'Daily' }), 55, 'dry run wrote nothing');
    assert.equal(await AiTrackerPrompt.countDocuments({ active: false }), 0);
    assert.deepEqual(dry.warnings, []);

    const applied = await run({ apply: true, notify: false, log: () => {} });
    assert.equal(applied.totals.paused, 2);
    assert.equal(applied.totals.converted, 3);
    assert.equal(await AiTrackerPrompt.countDocuments({ pausedBy: 'plan' }), 2);
    assert.equal(await Notification.countDocuments({}), 0, '--no-notify');
    const again = await run({ apply: true, log: () => {} });
    assert.equal(again.totals.paused + again.totals.converted + again.totals.resumed, 0, 'idempotent');
  });

  it('warns when the TierConfig documents predate the deploy', async () => {
    await TierConfig.create({ ...tierOf('standard'), maxAiTrackerDailyPrompts: null });
    const { run } = require('../src/scripts/migrateActivePromptCap');
    const out = await run({ log: () => {} });
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /deploy the backend/);
  });
});
