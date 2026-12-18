/**
 * px/SPEC.md T1: services/trackerPromptCapacity — units, limits, the pool
 * count (what counts and what does not), the 429 body, the tier-info entry
 * (K4) and the per-org lock under concurrency.
 *
 * Limits are read ONLY through tierService.getOrgTierConfig (contract K2),
 * stubbed here per org. In-memory MongoDB.
 *   node --test tests/trackerPromptCapacity.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Workspace = require('../src/models/Workspace');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const { OrgLock } = require('../src/services/orgLock');
const tierService = require('../src/services/tierService');
const cap = require('../src/services/trackerPromptCapacity');
const { TIERS } = require('../src/scripts/configTiers');

const { ObjectId } = mongoose.Types;
const tierOf = (t) => TIERS.find((x) => x.tier === t);

// ── Per-org tier stub (K2: the only source of limits) ────────────────────
const orgTiers = new Map();
const realGetOrgTierConfig = tierService.getOrgTierConfig;
function setTier(orgId, tier, overrides = {}) {
  orgTiers.set(String(orgId), { tier, config: { ...tierOf(tier), ...overrides } });
}

let n = 840000;
async function seedOrg(tier, overrides) {
  const orgId = new ObjectId();
  setTier(orgId, tier, overrides);
  return orgId;
}
async function seedWs(orgId, extra = {}) {
  const num = n++;
  return Workspace.create({ workspaceNumber: num, userId: new ObjectId(), organizationId: orgId, name: `WS ${num}`, ...extra });
}
async function seedTracker(ws) {
  return AiTracker.create({ workspaceId: ws._id, name: `T ${n++}`, domain: 'example.com', defaultModels: ['chatgpt'] });
}
async function seedPrompts(tracker, specs) {
  const docs = specs.map((s, i) => ({
    trackerId: tracker._id,
    prompt: `${s.prompt || 'prompt'} ${n++} ${i}`,
    frequency: s.frequency || 'Weekly',
    active: s.active !== undefined ? s.active : true,
    locked: !!s.locked,
    pausedBy: s.pausedBy || null,
  }));
  return AiTrackerPrompt.insertMany(docs);
}
const weekly = (k) => Array.from({ length: k }, () => ({ frequency: 'Weekly' }));
const daily = (k) => Array.from({ length: k }, () => ({ frequency: 'Daily' }));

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

describe('units and limits', () => {
  it('Daily = 5 weekly units; Weekly, Bi-weekly, Monthly = 1; unknown = Weekly', () => {
    assert.equal(cap.unitsOf('Daily'), 5);
    assert.equal(cap.unitsOf('Weekly'), 1);
    assert.equal(cap.unitsOf('Bi-weekly'), 1);
    assert.equal(cap.unitsOf('Monthly'), 1);
    assert.equal(cap.unitsOf(undefined), 1);
    assert.equal(cap.UNITS_PER_DAILY, 5);
  });

  it('limits per tier come from the tier config: Standard 25 weekly units (weekly-only), Pro 250, Agency 750; Free has no pool', () => {
    const std = cap.limitsOf({ tier: 'standard', config: tierOf('standard') });
    assert.equal(std.limitDaily, 5);
    assert.equal(std.limitUnits, 25);
    assert.equal(std.dailyAllowed, false);
    const pro = cap.limitsOf({ tier: 'professional', config: tierOf('professional') });
    assert.equal(pro.limitUnits, 250);
    assert.equal(pro.dailyAllowed, true);
    assert.equal(pro.planName, 'Pro');
    const agency = cap.limitsOf({ tier: 'agency', config: tierOf('agency') });
    assert.equal(agency.limitUnits, 750);
    const free = cap.limitsOf({ tier: 'free', config: tierOf('free') });
    assert.equal(free.limitUnits, null);
    assert.equal(cap.limitsOf(null).limitUnits, null);
  });

  it('extra clients and trial caps arrive through the effective config (K2 overlay): the service uses the number as given', () => {
    // Agency + 3 extra clients: 150 + 3 x 10 = 180 daily.
    const plus = cap.limitsOf({ tier: 'agency', config: { ...tierOf('agency'), maxAiTrackerDailyPrompts: 180, effective: { baseTier: 'agency', extraClients: 3, trial: null } } });
    assert.equal(plus.limitUnits, 900);
    assert.equal(plus.effective.extraClients, 3);
    // Pro trial: min(50, 75) = 50; Agency trial: min(150, 75) = 75.
    const trial = cap.limitsOf({ tier: 'agency', config: { ...tierOf('agency'), maxAiTrackerDailyPrompts: 75 } });
    assert.equal(trial.limitUnits, 375);
  });
});

describe('the pool count', () => {
  it('counts active unlocked prompts across every unlocked workspace of the org (one pool)', async () => {
    const org = await seedOrg('professional');
    const t1 = await seedTracker(await seedWs(org));
    const t2 = await seedTracker(await seedWs(org));
    await seedPrompts(t1, [...daily(2), ...weekly(3)]);
    await seedPrompts(t2, [{ frequency: 'Monthly' }, { frequency: 'Bi-weekly' }]);
    const c = await cap.capacity(org);
    assert.equal(c.usedUnits, 2 * 5 + 3 + 1 + 1);
    assert.deepEqual(c.counts, { Daily: 2, Weekly: 3, 'Bi-weekly': 1, Monthly: 1 });
    assert.equal(c.limitUnits, 250);
  });

  it('paused, locked and locked-workspace prompts count 0; client-locked workspaces count; plan-paused are reported', async () => {
    const org = await seedOrg('professional');
    const t = await seedTracker(await seedWs(org));
    await seedPrompts(t, [
      { frequency: 'Daily' },
      { frequency: 'Daily', active: false, pausedBy: 'user' },
      { frequency: 'Daily', active: false, pausedBy: 'plan' },
      { frequency: 'Weekly', active: false, pausedBy: 'plan' },
      { frequency: 'Daily', locked: true },
    ]);
    const lockedWs = await seedTracker(await seedWs(org, { locked: true }));
    await seedPrompts(lockedWs, daily(10));
    const clientLocked = await seedTracker(await seedWs(org, { clientLocked: true }));
    await seedPrompts(clientLocked, weekly(2));
    const otherOrg = await seedOrg('professional');
    await seedPrompts(await seedTracker(await seedWs(otherOrg)), daily(10));

    const c = await cap.capacity(org);
    assert.equal(c.usedUnits, 5 + 2, 'one active Daily + two client-locked Weekly');
    assert.equal(c.pausedByPlan, 2);
  });

  it('check() is a pure read: null while it fits, the 429 body when it does not', async () => {
    const org = await seedOrg('professional');
    await seedPrompts(await seedTracker(await seedWs(org)), [...daily(49), ...weekly(4)]);
    assert.equal(await cap.check(org, 1), null, '249 + 1 fits 250');
    const deny = await cap.check(org, 5);
    assert.equal(deny.status, 429);
    assert.equal(deny.body.code, 'QUOTA_EXCEEDED');
    assert.equal(await AiTrackerPrompt.countDocuments({}), 53, 'nothing written');
  });
});

describe('the deny body (promptcap.md 4.5)', () => {
  it('daily plans: numbers in daily-equivalents plus units; no em dash in the message', async () => {
    const org = await seedOrg('professional');
    await seedPrompts(await seedTracker(await seedWs(org)), [...daily(49), ...weekly(4)]);
    const { body } = await cap.check(org, 5);
    assert.equal(body.error, 'Your Pro plan tracks up to 50 daily prompts (or 250 weekly). 49.8 are in use. Pause a prompt or switch one to weekly to add another.');
    assert.doesNotMatch(body.error, /\u2014/);
    assert.deepEqual(
      { ...body.quota, upgradeHint: undefined },
      {
        limitKey: 'maxAiTrackerDailyPrompts', limitType: 'active', unit: 'daily',
        limit: 50, used: 49.8, requested: 1,
        limitUnits: 250, usedUnits: 249, requestedUnits: 5,
        scope: 'org', tier: 'professional', upgradeHint: undefined,
      },
    );
    assert.equal(body.quota.upgradeHint, 'Upgrade to Agency to track more prompts.');
  });

  it('weekly-only plans (Standard): weekly numbers', async () => {
    const org = await seedOrg('standard');
    await seedPrompts(await seedTracker(await seedWs(org)), weekly(25));
    const { body } = await cap.check(org, 1);
    assert.equal(body.error, 'Your Standard plan tracks up to 25 weekly prompts. 25 are in use. Pause a prompt to add another.');
    assert.equal(body.quota.unit, 'weekly');
    assert.equal(body.quota.limit, 25);
    assert.equal(body.quota.used, 25);
    assert.equal(body.quota.requested, 1);
    assert.doesNotMatch(body.error, /\u2014/);
  });

  it('move refusal body: 409 code PROMPT_LIMIT_ON_MOVE with the numbers', () => {
    const body = cap.moveDenyBody({ ...cap.limitsOf({ tier: 'standard', config: tierOf('standard') }), usedUnits: 20, counts: {}, pausedByPlan: 0 }, 8);
    assert.equal(body.code, 'PROMPT_LIMIT_ON_MOVE');
    assert.equal(body.quota.requestedUnits, 8);
    assert.match(body.error, /needs room for 8 weekly prompts\. The target plan has room for 5\./);
    assert.doesNotMatch(body.error, /\u2014/);
  });
});

describe('usageEntry (tier-info usage.trackedPrompts, K4)', () => {
  it('daily unit on Pro: used to one decimal', async () => {
    const org = await seedOrg('professional');
    await seedPrompts(await seedTracker(await seedWs(org)), [...daily(8), ...weekly(22), { frequency: 'Daily', active: false, pausedBy: 'plan' }]);
    const entry = cap.usageEntry(await cap.capacity(org));
    assert.deepEqual(entry, {
      used: 12.4, limit: 50, limitType: 'active', unit: 'daily',
      usedUnits: 62, limitUnits: 250, unitsPerDaily: 5,
      counts: { Daily: 8, Weekly: 22, 'Bi-weekly': 0, Monthly: 0 },
      pausedByPlan: 1,
    });
  });

  it('weekly unit on Standard: used and limit in weekly prompts', async () => {
    const org = await seedOrg('standard');
    await seedPrompts(await seedTracker(await seedWs(org)), weekly(18));
    const entry = cap.usageEntry(await cap.capacity(org));
    assert.equal(entry.unit, 'weekly');
    assert.equal(entry.used, 18);
    assert.equal(entry.limit, 25);
    assert.equal(entry.limitUnits, 25);
  });
});

describe('withCapacity under concurrency', () => {
  it('10 parallel +1 writes at limit - 1: exactly one succeeds, the rest get 429', async () => {
    const org = await seedOrg('standard');
    const t = await seedTracker(await seedWs(org));
    await seedPrompts(t, weekly(24));
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => cap.withCapacity(org, 1, () => AiTrackerPrompt.create({ trackerId: t._id, prompt: `parallel ${i}` }))));
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.filter((r) => !r.ok && r.status === 429).length, 9);
    assert.equal((await cap.capacity(org)).usedUnits, 25, 'never over the cap');
  });

  it('a delta function runs inside the lock with the fresh capacity; Free runs fn without a pool', async () => {
    const org = await seedOrg('professional');
    const seen = [];
    const r = await cap.withCapacity(org, async (c) => { seen.push(c.limitUnits); return 0; }, async () => 'done');
    assert.deepEqual(seen, [250]);
    assert.equal(r.value, 'done');
    const freeOrg = await seedOrg('free');
    const f = await cap.withCapacity(freeOrg, 999, async () => 'free-ok');
    assert.equal(f.ok, true);
    assert.equal(f.value, 'free-ok');
  });

  it('a busy lock answers 503 LOCK_BUSY instead of throwing', async () => {
    const org = await seedOrg('professional');
    await OrgLock.create({ key: cap.lockKey(org), owner: 'someone', expiresAt: new Date(Date.now() + 60000) });
    const orgLock = require('../src/services/orgLock');
    const realWithLock = orgLock.withLock;
    orgLock.withLock = (key, fn) => realWithLock(key, fn, { waitMs: 100 });
    try {
      const r = await cap.withCapacity(org, 1, async () => 'never');
      assert.equal(r.ok, false);
      assert.equal(r.status, 503);
      assert.equal(r.body.code, 'LOCK_BUSY');
    } finally {
      orgLock.withLock = realWithLock;
    }
  });

  // Review fixes: only the pool's own lock becomes a 503; a pause takes no lock.
  it('a busy lock taken INSIDE fn propagates (the caller keeps its own answer)', async () => {
    const org = await seedOrg('professional');
    const orgLock = require('../src/services/orgLock');
    await assert.rejects(
      cap.withCapacity(org, 1, async () => { throw new orgLock.LockBusyError(`sites-create:${org}`); }),
      (err) => err instanceof orgLock.LockBusyError && /sites-create/.test(err.message),
    );
  });

  it('throwOnBusy: a busy pool lock throws LockBusyError instead of a 503 body', async () => {
    const org = await seedOrg('professional');
    await OrgLock.create({ key: cap.lockKey(org), owner: 'someone', expiresAt: new Date(Date.now() + 60000) });
    const orgLock = require('../src/services/orgLock');
    const realWithLock = orgLock.withLock;
    orgLock.withLock = (key, fn) => realWithLock(key, fn, { waitMs: 100 });
    try {
      await assert.rejects(cap.withCapacity(org, 1, async () => 'never', { throwOnBusy: true }), (err) => err.code === 'LOCK_BUSY');
    } finally {
      orgLock.withLock = realWithLock;
    }
  });

  it('freesOnly (a pause): runs at once while the pool lock is held, with no capacity read', async () => {
    const org = await seedOrg('professional');
    await OrgLock.create({ key: cap.lockKey(org), owner: 'someone', expiresAt: new Date(Date.now() + 60000) });
    const seen = [];
    const started = Date.now();
    const r = await cap.withCapacity(org, async (c) => { seen.push(c); return -1; }, async () => 'paused', { freesOnly: true });
    assert.equal(r.ok, true);
    assert.equal(r.value, 'paused');
    assert.deepEqual(seen, [null]);
    assert.ok(Date.now() - started < 2000, 'did not wait for the lock');
  });
});

describe('move helpers (review fix)', () => {
  it('workspaceUnits: weeklyOnly counts every active prompt as 1 unit', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    await seedPrompts(await seedTracker(ws), [...daily(5), ...weekly(2), { frequency: 'Daily', active: false }]);
    assert.equal(await cap.workspaceUnits(ws), 27);
    assert.equal(await cap.workspaceUnits(ws, { weeklyOnly: true }), 7);
    assert.equal(await cap.workspaceUnits({ ...ws.toObject(), locked: true }, { weeklyOnly: true }), 0);
  });

  it('clampWorkspaceToWeekly: Daily becomes Weekly (active and paused), cadenceBeforeClamp Daily', async () => {
    const org = await seedOrg('standard');
    const ws = await seedWs(org);
    const other = await seedWs(org);
    await seedPrompts(await seedTracker(ws), [...daily(2), { frequency: 'Daily', active: false }, ...weekly(1)]);
    await seedPrompts(await seedTracker(other), daily(1));
    assert.equal(await cap.clampWorkspaceToWeekly(ws), 3);
    assert.equal(await AiTrackerPrompt.countDocuments({ frequency: 'Daily' }), 1, 'other workspaces untouched');
    assert.equal(await AiTrackerPrompt.countDocuments({ cadenceBeforeClamp: 'Daily' }), 3);
  });
});
