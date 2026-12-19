'use strict';

/**
 * Pricing launch money review (M1/M2): articles cost 0 credits since P15, so
 * the monthly article counter is the only meter. A paid org's monthly article
 * counter is keyed to its billing cycle (the same cycle credits use), not the
 * calendar month:
 *  - a mid-month checkout does not get a second allowance on the 1st;
 *  - a late-month trial conversion starts a fresh cycle that the 1st does not reset;
 *  - every gate (requireQuota for POST /content, articleQuotaService room and
 *    claim, checkArticleAllowance) reads and writes the same key;
 *  - the release month counts the old calendar rows too (never looser than before).
 * Real in-memory Mongo.
 */

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'money-review-test-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./aiTracker/helpers/db');
const Organization = require('../src/models/Organization');
const Subscription = require('../src/models/Subscription');
const UsageTracker = require('../src/models/UsageTracker');
const Content = require('../src/models/Content');
const { syncTiers } = require('../src/scripts/configTiers');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const articleQuota = require('../src/services/articleQuotaService');
const { requireQuota } = require('../src/middleware/tierEnforcement');
const { checkArticleAllowance } = require('../src/controllers/aiController');

const DAY = 24 * 60 * 60 * 1000;

before(async () => { await db.connect(); }, { timeout: 120_000 });
after(async () => { await db.disconnect(); });
beforeEach(async () => {
  await db.clear();
  await syncTiers();
  tierService.clearTierCache();
});

async function orgWithSub(sub) {
  const org = await Organization.create({ name: 'Acme', slug: `mr-${new mongoose.Types.ObjectId()}`, ownerId: new mongoose.Types.ObjectId(), isPersonal: false });
  if (sub) {
    await Subscription.create({
      organizationId: org._id,
      stripeSubscriptionId: `sub_${new mongoose.Types.ObjectId()}`,
      stripeCustomerId: 'cus_1',
      status: 'active',
      ...sub,
    });
  }
  return org;
}

describe('getArticlePeriod: the billing cycle, not the calendar month', () => {
  test('a Dec 25 checkout counts Dec 25 to Jan 25 as one cycle (no second allowance on Jan 1)', async () => {
    const org = await orgWithSub({
      planId: 'standard-monthly',
      currentPeriodStart: new Date('2026-12-25T10:00:00Z'),
      currentPeriodEnd: new Date('2027-01-25T10:00:00Z'),
    });
    const dec28 = await tierService.getArticlePeriod(org._id, 'monthly', new Date('2026-12-28T12:00:00Z'));
    const jan2 = await tierService.getArticlePeriod(org._id, 'monthly', new Date('2027-01-02T12:00:00Z'));
    assert.equal(dec28, 'c2026-12-25');
    assert.equal(jan2, 'c2026-12-25', 'Jan 1 does not open a new allowance');
    const jan26 = await tierService.getArticlePeriod(org._id, 'monthly', new Date('2027-01-26T12:00:00Z'));
    assert.equal(jan26, 'c2027-01-25', 'the renewal opens the next one');
    // Same key credits use (BIL-12).
    const anchor = creditService.resolveBillingAnchor(new Date('2026-12-25T10:00:00Z'), new Date('2027-01-25T10:00:00Z'));
    assert.equal(creditService.billingCycle(anchor, new Date('2027-01-02T12:00:00Z')).key, jan2);
  });

  test('a late-month trial conversion starts a fresh cycle that the 1st does not reset', async () => {
    // Trial Dec 14 to Dec 28; converted Dec 28: the first paid period is Dec 28 to Jan 28.
    const trial = await orgWithSub({
      planId: 'pro-monthly',
      status: 'trialing',
      trialStartedAt: new Date('2026-12-14T09:00:00Z'),
      trialEndsAt: new Date('2026-12-28T09:00:00Z'),
      currentPeriodStart: new Date('2026-12-14T09:00:00Z'),
      currentPeriodEnd: new Date('2026-12-28T09:00:00Z'),
    });
    const during = await tierService.getArticlePeriod(trial._id, 'monthly', new Date('2026-12-20T00:00:00Z'));
    assert.equal(during, 'c2026-12-14');
    await Subscription.updateOne({ organizationId: trial._id }, {
      $set: {
        status: 'active',
        trialConvertedAt: new Date('2026-12-28T09:00:00Z'),
        currentPeriodStart: new Date('2026-12-28T09:00:00Z'),
        currentPeriodEnd: new Date('2027-01-28T09:00:00Z'),
      },
    });
    tierService.invalidateOrgEntitlement(trial._id);
    const afterConversion = await tierService.getArticlePeriod(trial._id, 'monthly', new Date('2026-12-29T00:00:00Z'));
    const jan3 = await tierService.getArticlePeriod(trial._id, 'monthly', new Date('2027-01-03T00:00:00Z'));
    assert.equal(afterConversion, 'c2026-12-28', 'the trial key is left behind');
    assert.equal(jan3, 'c2026-12-28', 'one allowance for the first paid cycle');
  });

  test('no subscription (or lifetime limits): the calendar key, as before', async () => {
    const free = await orgWithSub(null);
    assert.equal(await tierService.getArticlePeriod(free._id, 'monthly'), tierService.getPeriod('monthly'));
    assert.equal(await tierService.getArticlePeriod(free._id, 'lifetime'), 'lifetime');
    assert.equal(tierService.isCyclePeriod('c2026-12-25'), true);
    assert.equal(tierService.isCyclePeriod('2026-12'), false);
  });
});

describe('every article gate reads and writes the cycle key', () => {
  async function standardOrgMidCycle() {
    const now = Date.now();
    const org = await orgWithSub({
      planId: 'standard-monthly',
      currentPeriodStart: new Date(now - 7 * DAY),
      currentPeriodEnd: new Date(now + 23 * DAY),
    });
    const period = await tierService.getArticlePeriod(org._id, 'monthly');
    assert.ok(tierService.isCyclePeriod(period), period);
    return { org, period };
  }

  test('claimArticleSlot counts on the cycle key; the room check refuses at the plan limit', async () => {
    const { org, period } = await standardOrgMidCycle();
    const { config } = await tierService.getOrgTierConfig(org._id);
    const limit = config.maxArticlesPerMonth;
    assert.equal(limit, 10);
    const ctx = { orgId: String(org._id), userId: 'u1', isUserLevel: false, orgCounted: true, lifetime: false, quotaSource: null, workspaceId: null };
    const content = await Content.create({
      title: 'A', userId: new mongoose.Types.ObjectId(), workspaceId: new mongoose.Types.ObjectId(),
      contentNumber: 900001, articleQuotaState: 'pending', articleQuotaCtx: ctx,
    });
    const r = await articleQuota.claimArticleSlot(content);
    assert.equal(r.counted, true);
    assert.equal(await UsageTracker.getCount(org._id, 'articlesCreated', period), 1, 'counted on the cycle key');
    assert.equal(await UsageTracker.getCount(org._id, 'articlesCreated', tierService.getPeriod('monthly')), 0, 'not on the calendar key');
    await UsageTracker.increment(org._id, 'articlesCreated', period, limit - 1);
    const room = await articleQuota.checkRoom(ctx);
    assert.equal(room.ok, false);
    assert.equal(room.payload.code, 'ARTICLE_LIMIT_REACHED');
    assert.equal(room.payload.quota.used, limit);
  });

  test('requireQuota (POST /content) refuses on the cycle count', async () => {
    const { org, period } = await standardOrgMidCycle();
    await UsageTracker.increment(org._id, 'articlesCreated', period, 10);
    const req = { workspace: { _id: new mongoose.Types.ObjectId(), organizationId: org._id }, user: { userId: 'u1' }, body: {} };
    const out = await new Promise((resolve) => {
      const res = { status(c) { this.c = c; return this; }, json(b) { resolve({ status: this.c, body: b }); return this; } };
      requireQuota('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType')(req, res, () => resolve({ next: true, tierQuota: req.tierQuota }));
    });
    assert.equal(out.status, 429, JSON.stringify(out));
    assert.equal(out.body.quota.used, 10);
  });

  test('requireQuota passes below the limit and hands the cycle key to the counter', async () => {
    const { org, period } = await standardOrgMidCycle();
    await UsageTracker.increment(org._id, 'articlesCreated', period, 3);
    const req = { workspace: { _id: new mongoose.Types.ObjectId(), organizationId: org._id }, user: { userId: 'u1' }, body: {} };
    const out = await new Promise((resolve) => {
      const res = { status(c) { this.c = c; return this; }, json(b) { resolve({ status: this.c, body: b }); return this; } };
      requireQuota('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType')(req, res, () => resolve({ next: true, tierQuota: req.tierQuota }));
    });
    assert.equal(out.next, true);
    assert.equal(out.tierQuota.period, period);
    assert.equal(out.tierQuota.used, 3);
  });

  test('checkArticleAllowance blocks a regeneration at the cycle limit', async () => {
    const { org, period } = await standardOrgMidCycle();
    await UsageTracker.increment(org._id, 'articlesCreated', period, 10);
    const gate = await checkArticleAllowance(
      { creditContext: { orgId: String(org._id) }, user: { userId: 'u1' } },
      { articleGeneratedAt: new Date(), articleQuotaState: 'counted' },
    );
    assert.equal(gate.blocked, true);
    assert.equal(gate.quotaCtx.period, period);
    assert.equal(gate.payload.quota.used, 10);
  });

  test('release month: rows counted on the calendar key before the change still count', async () => {
    const { org, period } = await standardOrgMidCycle();
    await UsageTracker.increment(org._id, 'articlesCreated', tierService.getPeriod('monthly'), 6);
    await UsageTracker.increment(org._id, 'articlesCreated', period, 4);
    assert.equal(await tierService.getArticleCount(org._id, period), 10);
    const ctx = { orgId: String(org._id), userId: 'u1', isUserLevel: false, orgCounted: true, lifetime: false, quotaSource: null, workspaceId: null };
    assert.equal((await articleQuota.checkRoom(ctx)).ok, false, 'never looser than the calendar rule');
  });
});
