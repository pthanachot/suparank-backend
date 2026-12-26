'use strict';
/**
 * AI Audits money rules (aud/SPEC.md D1), against a real Mongo: the plan's
 * count first, credits only on request, one give back per audit, and the
 * 30 minute credit orphan sweep that must not undo any of it.
 */
process.env.CREDIT_RETRY_BACKOFF_MS = '0';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../aiTracker/helpers/db');
const { oid, seedTiers, seedOrg, seedAudit } = require('./helpers/world');
const allowance = require('../../src/services/visibilityAudit/allowance');
const config = require('../../src/services/visibilityAudit/config');
const creditService = require('../../src/services/creditService');
const tierService = require('../../src/services/tierService');
const TierConfig = require('../../src/models/TierConfig');
const UsageTracker = require('../../src/models/UsageTracker');
const UserUsageTracker = require('../../src/models/UserUsageTracker');
const CreditTransaction = require('../../src/models/CreditTransaction');
const VisibilityAudit = require('../../src/models/VisibilityAudit');
const User = require('../../src/models/User');
const PublicToolUsage = require('../../src/models/PublicToolUsage');
const { counterKey } = require('../../src/services/publicToolsService');

const KEY = 'visibilityAuditsRun';
const month = () => tierService.getPeriod('monthly');
const orgCount = (orgId, period = month()) => UsageTracker.getCount(orgId, KEY, period);
const balance = async (orgId) => (await creditService.getBalance(String(orgId), null)).total;
const fill = (orgId, n, period = month()) => UsageTracker.increment(orgId, KEY, period, n);
/** Make every open hold look `minutes` old, as the sweep reads it. */
const ageHolds = (minutes = 45) => CreditTransaction.collection.updateMany(
  { status: 'pending' }, { $set: { createdAt: new Date(Date.now() - minutes * 60000) } },
);

before(async () => {
  await db.connect();
  await VisibilityAudit.syncIndexes();
}, { timeout: 180000 });
after(() => db.disconnect());
beforeEach(async () => {
  await db.clear();
  await seedTiers();
});
afterEach(() => {
  allowance.__test.resetDeps();
  tierService.clearTierCache();
});

describe('what the agency sees (getUsage)', () => {
  test('a paid plan: per month, resets on the 1st, credits can pay over it', async () => {
    const org = await seedOrg({ tier: 'professional' });
    await fill(org._id, 3);
    const u = await allowance.getUsage(org._id);
    assert.deepEqual({ ...u, resetsAt: null }, { used: 3, limit: 25, period: 'monthly', resetsAt: null, overflowCredits: 50 });
    const resets = new Date(u.resetsAt);
    assert.equal(resets.getDate(), 1);
    assert.ok(resets > new Date());
  });

  test('December rolls over to January of the next year', () => {
    const next = allowance.__test.nextMonthStart(new Date(2026, 11, 23, 15));
    assert.deepEqual([next.getFullYear(), next.getMonth(), next.getDate()], [2027, 0, 1]);
  });

  test('the shipped numbers: Free 1 for life, Standard 5, Pro 25, Agency 100', async () => {
    const seen = {};
    for (const tier of ['free', 'standard', 'professional', 'agency']) {
      const u = await allowance.getUsage((await seedOrg({ tier }))._id);
      seen[tier] = [u.limit, u.period, u.overflowCredits];
    }
    assert.deepEqual(seen, {
      free: [1, 'lifetime', null],
      standard: [5, 'monthly', 50],
      professional: [25, 'monthly', 50],
      agency: [100, 'monthly', 50],
    });
  });

  test('a trial is capped at 5', async () => {
    const org = await seedOrg({ tier: 'agency', sub: { status: 'trialing', trialStartedAt: new Date(), trialEndsAt: new Date(Date.now() + 5e8) } });
    assert.equal((await allowance.getUsage(org._id)).limit, 5);
  });

  test('an admin override wins, and null means no limit', async () => {
    const org = await seedOrg({ tier: 'agency', org: { entitlementOverrides: { maxVisibilityAuditsPerMonth: null } } });
    const u = await allowance.getUsage(org._id);
    assert.equal(u.limit, null);
    assert.equal(u.overflowCredits, null);
    const r = await allowance.reserve({ orgId: org._id });
    assert.equal(r.ok, true);
    assert.equal(await orgCount(org._id), 1, 'still counted, for the usage line');
  });
});

describe('a missing limit is 0, never unlimited', () => {
  test('a tier row written before this feature', async () => {
    await TierConfig.collection.updateMany({}, { $unset: { maxVisibilityAuditsPerMonth: '', visibilityAuditLimitType: '' } });
    const org = await seedOrg({ tier: 'agency' });
    const r = await allowance.reserve({ orgId: org._id });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'allowance');
    assert.equal(r.usage.limit, 0);
    assert.equal(await orgCount(org._id), 0);
  });

  test('the trial cap does not turn a missing limit into 5', async () => {
    await TierConfig.collection.updateMany({}, { $unset: { maxVisibilityAuditsPerMonth: '' } });
    const org = await seedOrg({ tier: 'professional', sub: { status: 'trialing', trialEndsAt: new Date(Date.now() + 5e8) } });
    assert.equal((await allowance.reserve({ orgId: org._id })).ok, false);
  });

  test('a Free row without it has no audits at all', async () => {
    await TierConfig.collection.updateMany({}, { $unset: { maxVisibilityAuditsPerMonth: '' } });
    const org = await seedOrg({ tier: 'free' });
    assert.equal((await allowance.reserve({ orgId: org._id })).reason, 'plan');
  });

  test('junk reads as 0', () => {
    const { readLimit } = allowance.__test;
    assert.deepEqual([undefined, NaN, 'x', -3, 0, '7', 7.9, null].map(readLimit), [0, 0, 0, 0, 0, 7, 7, null]);
  });

  test('both usage models declare the counter (strict mode would drop it)', () => {
    assert.ok(UsageTracker.schema.path(KEY));
    assert.ok(UserUsageTracker.schema.path(KEY));
  });

  test('a plan that cannot be read stops the audit', async () => {
    allowance.__test.setDeps({ tierService: { ...tierService, getOrgTierConfig: async () => { throw new Error('db down'); } } });
    const org = await seedOrg({ tier: 'agency' });
    await assert.rejects(allowance.reserve({ orgId: org._id }), /db down/);
    assert.equal(await orgCount(org._id), 0);
  });

  test('an organization that is gone has none', async () => {
    const r = await allowance.reserve({ orgId: oid() });
    assert.equal(r.ok, false);
  });
});

describe('taking a unit', () => {
  test('ten requests at once for the last unit: one gets it', async () => {
    const org = await seedOrg({ tier: 'standard' });
    await fill(org._id, 4);
    const all = await Promise.all(Array.from({ length: 10 }, () => allowance.reserve({ orgId: org._id })));
    assert.equal(all.filter((r) => r.ok).length, 1);
    assert.ok(all.filter((r) => !r.ok).every((r) => r.reason === 'allowance' && r.usage.overflowCredits === 50));
    assert.equal(await orgCount(org._id), 5);
  });

  test('the funding is written on the audit before anything is paid', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const audit = await seedAudit(org._id);
    const r = await allowance.reserve({ orgId: org._id, auditId: audit._id });
    assert.equal(r.tier, 'standard');
    const row = await VisibilityAudit.findById(audit._id).lean();
    assert.deepEqual(
      [row.funding.kind, row.funding.state, row.funding.period, row.funding.credits, row.tier],
      ['allowance', 'reserved', month(), 0, 'standard'],
    );
  });

  test('the same audit twice, also at the same moment, takes one unit', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const audit = await seedAudit(org._id);
    const [a, b] = await Promise.all([1, 2].map(() => allowance.reserve({ orgId: org._id, auditId: audit._id })));
    const c = await allowance.reserve({ orgId: org._id, auditId: audit._id });
    assert.ok(a.ok && b.ok && c.ok);
    assert.equal(await orgCount(org._id), 1);
  });

  test('without a saved row the caller gets the funding to insert', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const id = oid();
    const r = await allowance.reserve({ orgId: org._id, auditId: id });
    await seedAudit(org._id, { _id: id, funding: r.funding, tier: r.tier });
    assert.equal((await allowance.release(id)).released, true);
    assert.equal(await orgCount(org._id), 0);
  });

  test('a failed funding write gives the unit back', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const audit = await seedAudit(org._id);
    const broken = Object.create(VisibilityAudit, { updateOne: { value: async () => { throw new Error('write failed'); } } });
    allowance.__test.setDeps({ VisibilityAudit: broken });
    await assert.rejects(allowance.reserve({ orgId: org._id, auditId: audit._id }), /write failed/);
    assert.equal(await orgCount(org._id), 0);
  });
});

// An audit that fails or has no score gives its unit back, but the AI services
// were paid for it: without a cap one Free account could start them all day.
describe('starts per day', () => {
  const again = async (org, userId, times) => {
    const out = [];
    for (let i = 0; i < times; i += 1) {
      const audit = await seedAudit(org._id);
      try {
        await allowance.reserve({ orgId: org._id, userId, auditId: audit._id });
        await allowance.release(audit._id);
        out.push('ok');
      } catch (e) { out.push(`${e.status} ${e.code}`); }
    }
    return out;
  };

  test('Free: 3 a day for one owner, in every organization, and the unit stays theirs', async () => {
    const ownerId = oid();
    const [a, b] = [await seedOrg({ tier: 'free', ownerId }), await seedOrg({ tier: 'free', ownerId })];
    assert.deepEqual(await again(a, ownerId, 2), ['ok', 'ok']);
    assert.deepEqual(await again(b, ownerId, 2), ['ok', '429 TOO_MANY_TODAY']);
    assert.equal((await allowance.getUsage(a._id)).used, 0);
  });

  test('paid: a full list of 25 and a few more, or twice the month', async () => {
    const day = new Date().toISOString().slice(0, 10);
    for (const [tier, most] of [['standard', 30], ['agency', 200]]) {
      const org = await seedOrg({ tier });
      await PublicToolUsage.create({ key: counterKey(`org:${org._id}`, 'visibility-audit-own', day), count: most - 1, expiresAt: new Date(Date.now() + 9e7) });
      assert.deepEqual(await again(org, oid(), 2), ['ok', '429 TOO_MANY_TODAY'], tier);
      assert.equal(await orgCount(org._id), 0);
    }
  });

  test('credits are given back too, and visitors are not counted here', async () => {
    const org = await seedOrg({ tier: 'standard', credits: 100 });
    await fill(org._id, 5);
    allowance.__test.setDeps({ publicTools: { consumeRateLimit: async () => ({ allowed: false }) } });
    await assert.rejects(allowance.reserve({ orgId: org._id, userId: oid(), useCredits: true }), { code: 'TOO_MANY_TODAY' });
    assert.equal(await balance(org._id), 100);
    const other = await seedOrg({ tier: 'standard' });
    assert.equal((await allowance.reserve({ orgId: other._id })).ok, true);
  });

  test('a counter that cannot be read starts nothing', async () => {
    const org = await seedOrg({ tier: 'standard' });
    allowance.__test.setDeps({ publicTools: { consumeRateLimit: async () => { throw new Error('db down'); } } });
    await assert.rejects(allowance.reserve({ orgId: org._id, userId: oid() }), /db down/);
    assert.equal(await orgCount(org._id), 0);
  });
});

describe('Free: one audit in total', () => {
  test('counts on the owner for life, whoever asks and in every organization they own', async () => {
    const ownerId = oid();
    const org = await seedOrg({ tier: 'free', ownerId });
    const second = await seedOrg({ tier: 'free', ownerId });
    const r = await allowance.reserve({ orgId: org._id, userId: oid() });
    assert.equal(r.ok, true);
    assert.equal(r.funding.period, 'lifetime');
    assert.equal(String(r.funding.counterUserId), String(ownerId));
    assert.equal(await UserUsageTracker.getCount(ownerId, KEY), 1);
    for (const id of [org._id, second._id]) {
      const again = await allowance.reserve({ orgId: id, userId: ownerId, useCredits: true });
      assert.deepEqual([again.ok, again.reason, again.usage.used, again.usage.overflowCredits], [false, 'allowance', 1, null]);
    }
  });

  test('a failed audit gives it back to the same person after a change of owner', async () => {
    const ownerId = oid();
    const org = await seedOrg({ tier: 'free', ownerId });
    const audit = await seedAudit(org._id);
    await allowance.reserve({ orgId: org._id, auditId: audit._id });
    org.ownerId = oid();
    await org.save();
    await allowance.release(audit._id);
    assert.equal(await UserUsageTracker.getCount(ownerId, KEY), 0);
  });

  test('a repeat signup without the Free bundle has none', async () => {
    const ownerId = oid();
    await User.collection.insertOne({ _id: ownerId, email: 'a@example.com', userId: 990001, freeBundleWithheld: true });
    const org = await seedOrg({ tier: 'free', ownerId });
    const r = await allowance.reserve({ orgId: org._id });
    assert.deepEqual([r.ok, r.reason, r.usage.limit], [false, 'plan', 0]);
  });
});

describe('giving it back', () => {
  test('release twice, and five at once, gives back once', async () => {
    const org = await seedOrg({ tier: 'standard' });
    await fill(org._id, 2);
    const audit = await seedAudit(org._id);
    await allowance.reserve({ orgId: org._id, auditId: audit._id });
    const all = await Promise.all(Array.from({ length: 5 }, () => allowance.release(audit._id)));
    await allowance.release(audit._id);
    assert.equal(all.filter((r) => r.released).length, 1);
    assert.equal(await orgCount(org._id), 2);
  });

  test('a run that crosses midnight on the 1st goes back to its own month', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const audit = await seedAudit(org._id);
    allowance.__test.setDeps({ tierService: { ...tierService, getPeriod: () => '2026-11' } });
    await allowance.reserve({ orgId: org._id, auditId: audit._id });
    allowance.__test.resetDeps();
    await fill(org._id, 3, '2026-12');
    await allowance.release(audit._id);
    assert.equal(await orgCount(org._id, '2026-11'), 0);
    assert.equal(await orgCount(org._id, '2026-12'), 3);
  });

  test('a delivered audit is never given back, a settled one neither', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const audit = await seedAudit(org._id);
    await allowance.reserve({ orgId: org._id, auditId: audit._id });
    await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { status: 'done' } });
    assert.equal((await allowance.release(audit._id)).released, false);
    assert.equal((await allowance.settle(audit._id)).settled, true);
    assert.equal((await allowance.settle(audit._id)).settled, false);
    assert.equal((await allowance.release(audit._id)).released, false);
    assert.equal(await orgCount(org._id), 1);
  });

  const NO_SCORE = { headline: 'not_enough', score: { value: null, level: null, named: 0, measured: 12 } };

  test('a report without a score is free, once, also through reconcile (M1)', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const old = new Date(Date.now() - 3600000);
    const rows = [];
    for (let i = 0; i < 2; i += 1) {
      const audit = await seedAudit(org._id);
      await allowance.reserve({ orgId: org._id, auditId: audit._id });
      await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { status: 'done', finishedAt: old, result: NO_SCORE } });
      rows.push(audit);
    }
    assert.equal(await orgCount(org._id), 2);
    const all = await Promise.all([1, 2, 3].map(() => allowance.settle(rows[0]._id)));
    assert.equal(all.filter((r) => r.released).length, 1);
    assert.ok(all.every((r) => !r.settled));
    assert.equal(await orgCount(org._id), 1);
    assert.deepEqual(await allowance.reconcile(), { settled: 0, released: 1 });
    assert.deepEqual(await allowance.reconcile(), { settled: 0, released: 0 });
    assert.equal(await orgCount(org._id), 0);
  });

  test('an audit that lost the insert race: the reservation goes back once', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const id = oid();
    const r = await allowance.reserve({ orgId: org._id, auditId: id });
    const lost = { orgId: org._id, funding: r.funding };
    assert.equal((await allowance.release(id, lost)).released, true);
    assert.equal((await allowance.release(id, lost)).released, false);
    assert.equal((await allowance.release(null, lost)).released, false);
    assert.equal(await orgCount(org._id), 0);
  });

  test('a counter that cannot be written is tried again by reconcile', async () => {
    const org = await seedOrg({ tier: 'standard' });
    const audit = await seedAudit(org._id, { status: 'failed', finishedAt: new Date(Date.now() - 3600000) });
    await allowance.reserve({ orgId: org._id, auditId: audit._id });
    allowance.__test.setDeps({ tierService: { ...tierService, decrementQuota: async () => { throw new Error('busy'); } } });
    assert.equal((await allowance.release(audit._id)).released, false);
    allowance.__test.resetDeps();
    assert.equal(await orgCount(org._id), 1);
    assert.deepEqual(await allowance.reconcile(), { settled: 0, released: 1 });
    assert.deepEqual(await allowance.reconcile(), { settled: 0, released: 0 });
    assert.equal(await orgCount(org._id), 0);
  });

  test('reconcile closes a delivered audit and leaves young and running ones', async () => {
    const org = await seedOrg({ tier: 'agency' });
    const old = new Date(Date.now() - 3600000);
    const done = await seedAudit(org._id, { status: 'done', finishedAt: old });
    const young = await seedAudit(org._id, { status: 'failed', finishedAt: new Date() });
    const running = await seedAudit(org._id, { status: 'running' });
    for (const a of [done, young, running]) await allowance.reserve({ orgId: org._id, auditId: a._id });
    assert.deepEqual(await allowance.reconcile(), { settled: 1, released: 0 });
    const states = await Promise.all([done, young, running].map(async (a) => (await VisibilityAudit.findById(a._id).lean()).funding.state));
    assert.deepEqual(states, ['settled', 'reserved', 'reserved']);
    assert.equal(await orgCount(org._id), 3);
  });
});

describe('credits over the allowance', () => {
  async function fullOrg(credits, extra = {}) {
    const org = await seedOrg({ tier: 'standard', credits, ...extra });
    await fill(org._id, 5);
    return org;
  }

  test('only when asked for', async () => {
    const org = await fullOrg(200);
    const r = await allowance.reserve({ orgId: org._id });
    assert.deepEqual([r.ok, r.reason], [false, 'allowance']);
    assert.equal(await balance(org._id), 200);
  });

  test('the allowance is used first, even with useCredits', async () => {
    const org = await seedOrg({ tier: 'standard', credits: 200 });
    const r = await allowance.reserve({ orgId: org._id, useCredits: true });
    assert.equal(r.funding.kind, 'allowance');
    assert.equal(await balance(org._id), 200);
  });

  test('held at the start, kept when delivered, the monthly count does not move', async () => {
    const org = await fullOrg(120);
    const audit = await seedAudit(org._id);
    const r = await allowance.reserve({ orgId: org._id, useCredits: true, auditId: audit._id });
    assert.deepEqual([r.funding.kind, r.funding.credits], ['credits', 50]);
    assert.equal(await balance(org._id), 70);
    const tx = await CreditTransaction.findById(r.funding.transactionId).lean();
    assert.equal(tx.metadata.feature, 'visibilityAudit');
    assert.equal(tx.metadata.workspaceId, undefined, 'never booked to a client');
    assert.deepEqual(await allowance.settle(audit._id), { settled: true, credits: 50 });
    assert.equal(await balance(org._id), 70);
    assert.equal(await orgCount(org._id), 5);
    assert.equal((await CreditTransaction.findById(tx._id).lean()).status, 'settled');
  });

  test('a failed audit refunds all of it, once', async () => {
    const org = await fullOrg(120);
    const audit = await seedAudit(org._id);
    await allowance.reserve({ orgId: org._id, useCredits: true, auditId: audit._id });
    await Promise.all([allowance.release(audit._id), allowance.release(audit._id)]);
    assert.equal(await balance(org._id), 120);
    assert.equal(await orgCount(org._id), 5);
  });

  test('too little left: nothing is taken', async () => {
    const org = await fullOrg(49);
    const r = await allowance.reserve({ orgId: org._id, useCredits: true });
    assert.deepEqual([r.ok, r.reason, r.usage.used], [false, 'credits', 5]);
    assert.equal(await balance(org._id), 49);
  });

  test('a busy credit store is an error, not a refusal', async () => {
    const org = await fullOrg(100);
    allowance.__test.setDeps({ creditService: { ...creditService, preDeduct: async () => { throw creditService.creditsBusyError(new Error('conflict'), 3); } } });
    await assert.rejects(allowance.reserve({ orgId: org._id, useCredits: true }), (e) => creditService.isCreditsBusyError(e));
  });
});

describe('the 30 minute credit orphan sweep', () => {
  async function heldAudit(fields = {}, { credits = 100 } = {}) {
    const org = await seedOrg({ tier: 'standard', credits });
    await fill(org._id, 5);
    const audit = await seedAudit(org._id);
    const r = await allowance.reserve({ orgId: org._id, useCredits: true, auditId: audit._id });
    if (Object.keys(fields).length) await VisibilityAudit.updateOne({ _id: audit._id }, { $set: fields });
    await ageHolds();
    return { org, audit, funding: r.funding };
  }
  const sweep = () => creditService.sweepOrphanedPendingCredits({ logPrefix: '[test]' });
  const stateOf = async (a) => (await VisibilityAudit.findById(a._id).lean()).funding.state;

  test('an audit still in the queue or running keeps its hold', async () => {
    for (const status of ['queued', 'running']) {
      const { org, audit } = await heldAudit({ status });
      const r = await sweep();
      assert.equal(r.skippedLive, 1, status);
      assert.equal(await balance(org._id), 50);
      await allowance.settle(audit._id);
      assert.equal(await balance(org._id), 50);
    }
  });

  test('a delivered audit is settled, not refunded', async () => {
    const { org, audit } = await heldAudit({ status: 'done' });
    const r = await sweep();
    assert.equal(r.settledDelivered, 1);
    assert.equal(await balance(org._id), 50);
    assert.equal(await stateOf(audit), 'settled');
  });

  test('a delivered audit without a score is refunded, once (M1)', async () => {
    const { org, audit } = await heldAudit({ status: 'done', result: { score: { value: null } } });
    await sweep();
    assert.equal(await balance(org._id), 100);
    assert.equal(await stateOf(audit), 'released');
    await allowance.settle(audit._id);
    await sweep();
    assert.equal(await balance(org._id), 100);
  });

  test('settled on the audit but not in the ledger (every settle try failed)', async () => {
    const { org, audit } = await heldAudit({ status: 'done' });
    allowance.__test.setDeps({ creditService: { ...creditService, settle: async () => { throw new Error('down'); } } });
    await allowance.settle(audit._id);
    allowance.__test.resetDeps();
    await sweep();
    assert.equal(await balance(org._id), 50);
    assert.equal(await CreditTransaction.countDocuments({ status: 'pending' }), 0);
  });

  test('a failed audit and a deleted one are refunded', async () => {
    const failed = await heldAudit({ status: 'failed' });
    await sweep();
    assert.equal(await balance(failed.org._id), 100);
    assert.equal(await stateOf(failed.audit), 'released');
    await allowance.release(failed.audit._id);
    assert.equal(await balance(failed.org._id), 100, 'not a second time');

    const gone = await heldAudit();
    await VisibilityAudit.deleteOne({ _id: gone.audit._id });
    await sweep();
    assert.equal(await balance(gone.org._id), 100);
  });

  test('a hold split over two credit pools is read as one', async () => {
    const org = await seedOrg({ tier: 'standard', credits: 30 });
    await creditService.grantSubscriptionCredits(String(org._id), 30, new Date(Date.now() + 5e8));
    await fill(org._id, 5);
    const audit = await seedAudit(org._id);
    await allowance.reserve({ orgId: org._id, useCredits: true, auditId: audit._id });
    await ageHolds();
    assert.equal(await CreditTransaction.countDocuments({ status: 'pending' }), 2);
    await sweep();
    assert.equal(await balance(org._id), 10, 'live: both pools stay held');
    await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { status: 'done' } });
    await sweep();
    assert.equal(await balance(org._id), 10);
    assert.equal(await CreditTransaction.countDocuments({ status: 'pending' }), 0);
  });

  test('when the audit cannot be read the hold waits for the next sweep', async () => {
    const { org } = await heldAudit({ status: 'done' });
    allowance.__test.setDeps({ VisibilityAudit: { findOne: () => { throw new Error('db down'); } } });
    const r = await sweep();
    assert.equal(r.skippedLive, 1);
    assert.equal(r.refundedGroups, 0);
    allowance.__test.resetDeps();
    await sweep();
    assert.equal(await balance(org._id), 50);
  });
});

describe('the plan table of the feature (config.js)', () => {
  test('who gets the public page and which brand', async () => {
    const seen = {};
    for (const tier of ['free', 'standard', 'professional', 'agency']) {
      const p = config.planOf(await tierService.getOrgTierConfig((await seedOrg({ tier }))._id));
      seen[tier] = [p.name, p.publicPage, p.branding];
    }
    assert.deepEqual(seen, {
      free: ['Free', false, 'platform'],
      standard: ['Standard', false, 'platform'],
      professional: ['Pro', true, 'report'],
      agency: ['Agency', true, 'full'],
    });
    assert.deepEqual(config.planOf({}), { tier: 'free', name: 'Free', publicPage: false, branding: 'platform', dailyCap: 3 });
  });

  test('36 answers: 8 questions to four engines and 4 to Claude', () => {
    assert.deepEqual(config.ENGINE_IDS, ['chatgpt', 'gemini', 'ai_overview', 'perplexity', 'claude']);
    assert.equal(config.ENGINES.reduce((n, e) => n + e.questions, 0), 36);
    assert.equal(config.CREDITS_PER_AUDIT, 50);
  });

  test('directories, by whole name and by host', () => {
    for (const n of ['Yelp', 'yelp', 'HOME ADVISOR', "Angie's List", 'Angies List', 'Which? Trusted Traders', 'BBB']) assert.ok(config.isDirectoryName(n), n);
    for (const n of ['Yelp Roofing', 'Smith Plumbing', '', null, '!!']) assert.ok(!config.isDirectoryName(n), String(n));
    for (const h of ['yelp.com', 'm.yelp.com', 'WWW.YELP.COM', 'trustedtraders.which.co.uk', 'en.wikipedia.org']) assert.ok(config.isDirectoryHost(h), h);
    for (const h of ['notyelp.com', 'yelp.com.evil.io', 'which.co.uk', 'com', '', null]) assert.ok(!config.isDirectoryHost(h), String(h));
  });

  test('the default daily cap follows the plan; one agency has a tenth of the platform (SEC-4)', async () => {
    const seen = {};
    const orgs = {
      pro: { tier: 'professional' }, agency: { tier: 'agency' },
      trial: { tier: 'agency', sub: { status: 'trialing', trialStartedAt: new Date(), trialEndsAt: new Date(Date.now() + 5e8) } },
      noLimit: { tier: 'agency', org: { entitlementOverrides: { maxVisibilityAuditsPerMonth: null } } },
    };
    for (const [name, o] of Object.entries(orgs)) {
      const plan = await tierService.getOrgTierConfig((await seedOrg(o))._id);
      seen[name] = [config.dailyCapOf({ publicDailyCap: null }, plan), config.dailyCapOf({ publicDailyCap: 12 }, plan), config.dailyCapOf({ publicDailyCap: 200 }, plan)];
    }
    assert.deepEqual(seen, { pro: [3, 12, 30], agency: [10, 12, 30], trial: [3, 12, 30], noLimit: [10, 12, 30] });
  });

  test('audits stop when the engines that are left cannot give a score (M1)', (t) => {
    const evidence = require('../../src/services/aiSearchClusters/evidence');
    const real = evidence.engineAvailable;
    t.after(() => { evidence.engineAvailable = real; });
    const withOnly = (...ids) => { evidence.engineAvailable = (id) => ids.includes(id); return config.available(); };
    assert.equal(withOnly('perplexity', 'claude'), false);
    assert.equal(withOnly('chatgpt', 'perplexity', 'claude'), false, '20 answers at most');
    assert.equal(withOnly('chatgpt', 'gemini', 'perplexity'), true);
  });

  test('env switches: junk means the default, never "no limit"', (t) => {
    const set = (k, v) => { process.env[k] = v; t.after(() => { delete process.env[k]; }); };
    assert.deepEqual([config.enabled(), config.maxPublicRunsPerDay(), config.dailyBudgetUsd(), config.apiFallback(), config.callSlots()], [true, 300, 60, false, 12]);
    set('VISIBILITY_AUDIT_ENABLED', 'off');
    set('VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY', '0');
    set('VISIBILITY_AUDIT_DAILY_BUDGET_USD', '12.5');
    set('VISIBILITY_AUDIT_API_FALLBACK', 'on');
    set('VISIBILITY_AUDIT_CALL_SLOTS', '999');
    assert.deepEqual([config.enabled(), config.maxPublicRunsPerDay(), config.dailyBudgetUsd(), config.apiFallback(), config.callSlots()], [false, 0, 12.5, true, 40]);
    assert.equal(config.available(), false);
    for (const junk of ['lots', '-5', 'Infinity', 'NaN']) {
      set('VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY', junk);
      set('VISIBILITY_AUDIT_DAILY_BUDGET_USD', junk);
      assert.deepEqual([config.maxPublicRunsPerDay(), config.dailyBudgetUsd()], [300, 60], junk);
    }
  });
});
