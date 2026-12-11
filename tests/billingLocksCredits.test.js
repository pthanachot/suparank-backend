/**
 * BE-BIL (white-label production pass): downgrade locks and credit cycles.
 *
 *  - BIL-1: applyLocksForOrg never wipes AI Tracker engine choices
 *    (resetAiTrackerPlatforms removed; the cap is applied at scan time).
 *  - BIL-1 / D4: a past_due org in grace keeps its paid tier, so locks do not
 *    change and purchased extra seats still count.
 *  - BIL-4 / WSP-6: workspaces with a live client subscription, and the client
 *    logins that only use them, are never locked by tier capacity, and they
 *    take their slots before the agency's own extra workspaces.
 *  - BIL-12: monthly credits follow the billing anchor. A subscriber who
 *    starts on the 28th does not get a second allocation on the 1st, and the
 *    switch from calendar keys never grants an extra allocation.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'bil-locks-test-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Subscription = require('../src/models/Subscription');
const TierConfig = require('../src/models/TierConfig');
const Workspace = require('../src/models/Workspace');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const ClientSubscription = require('../src/models/ClientSubscription');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const Credit = require('../src/models/Credit');
const tierService = require('../src/services/tierService');
const downgradeService = require('../src/services/downgradeService');
const creditService = require('../src/services/creditService');

const oid = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  tierService.clearTierCache();
  await TierConfig.collection.insertMany([
    { tier: 'free', displayName: 'Free', maxWorkspaces: 1, maxSeats: 1, clientViewers: 0, maxAiTrackerPlatforms: 2, maxBrandVoices: 1, maxAvatars: 1 },
    { tier: 'agency', displayName: 'Agency', maxWorkspaces: 10, maxSeats: 3, clientViewers: null, maxAiTrackerPlatforms: 4 },
  ]);
});

let wsSeq = 1;
async function workspaces(orgId, n) {
  const owner = oid();
  const docs = [];
  for (let i = 0; i < n; i++) {
    docs.push({
      _id: oid(), organizationId: orgId, userId: owner, name: `W${wsSeq}`, workspaceNumber: wsSeq++,
      isDefault: i === 0, createdAt: new Date(Date.now() - (n - i) * 1000), locked: false,
    });
  }
  await Workspace.collection.insertMany(docs);
  return docs.map((d) => d._id);
}

const lockedIds = async (Model, filter) =>
  (await Model.find({ ...filter, locked: true }).select('_id').lean()).map((d) => String(d._id));

describe('applyLocksForOrg (BIL-1, D4)', () => {
  test('a downgrade to Free keeps every monitor engine and prompt model choice', async () => {
    const org = oid();
    const [ws] = await workspaces(org, 1);
    const trackerId = oid();
    await AiTracker.collection.insertOne({ _id: trackerId, workspaceId: ws, platformId: 'p', domain: 'acme.test', defaultModels: ['a', 'b', 'c', 'd'] });
    await AiTrackerPrompt.collection.insertOne({ trackerId, models: ['a', 'c'], createdOnPlan: 'free' });
    await downgradeService.applyLocksForOrg(org); // no subscription: Free
    const tracker = await AiTracker.findById(trackerId).lean();
    assert.deepEqual(tracker.defaultModels, ['a', 'b', 'c', 'd']);
    const prompt = await AiTrackerPrompt.findOne({ trackerId }).lean();
    assert.deepEqual(prompt.models, ['a', 'c']);
  });

  test('past_due in grace: no workspace or member is locked, extra seats still count', async () => {
    const org = oid();
    await workspaces(org, 4);
    await Subscription.create({
      organizationId: org, planId: 'agency-monthly', status: 'past_due', pastDueSince: new Date(Date.now() - DAY),
      stripeSubscriptionId: 'sub_pd', purchasedExtraSeats: 1,
    });
    // maxSeats 3 + 1 extra = 4 seats: the owner + 3 editors.
    for (let i = 0; i < 3; i++) {
      await OrgMember.collection.insertOne({ organizationId: org, userId: oid(), role: 'editor', status: 'active', createdAt: new Date(Date.now() + i) });
    }
    await downgradeService.applyLocksForOrg(org);
    assert.deepEqual(await lockedIds(Workspace, { organizationId: org }), []);
    assert.deepEqual(await lockedIds(OrgMember, { organizationId: org }), []);
  });
});

describe('client-billed exemptions (BIL-4 / WSP-6)', () => {
  test('a client-billed workspace is never locked and ranks before the agency extras', async () => {
    const org = oid();
    const [def, w2, w3, clientWs] = await workspaces(org, 4);
    await ClientSubscription.collection.insertOne({ organizationId: org, workspaceId: clientWs, status: 'active', agencyPlanId: oid() });
    await downgradeService.applyLocksForOrg(org); // Free: maxWorkspaces 1
    const locked = await lockedIds(Workspace, { organizationId: org });
    assert.equal(locked.includes(String(def)), false, 'default stays open');
    assert.equal(locked.includes(String(clientWs)), false, 'paying client stays open');
    assert.deepEqual(locked.sort(), [String(w2), String(w3)].sort());
  });

  test('a canceled client subscription gives no exemption', async () => {
    const org = oid();
    const [, , clientWs] = await workspaces(org, 3);
    await ClientSubscription.collection.insertOne({ organizationId: org, workspaceId: clientWs, status: 'canceled', agencyPlanId: oid() });
    await downgradeService.applyLocksForOrg(org);
    assert.equal((await lockedIds(Workspace, { organizationId: org })).includes(String(clientWs)), true);
  });

  test("a client's own login is not locked; an agency viewer and an editor still are", async () => {
    const org = oid();
    const [, w2, clientWs] = await workspaces(org, 3);
    await ClientSubscription.collection.insertOne({ organizationId: org, workspaceId: clientWs, status: 'past_due', agencyPlanId: oid() });
    const clientUser = oid();
    const viewerUser = oid();
    const clientMember = oid();
    const agencyViewer = oid();
    const editor = oid();
    await OrgMember.collection.insertMany([
      { _id: agencyViewer, organizationId: org, userId: viewerUser, role: 'viewer', accessScope: 'assigned', status: 'active', createdAt: new Date(1) },
      { _id: clientMember, organizationId: org, userId: clientUser, role: 'viewer', accessScope: 'assigned', status: 'active', createdAt: new Date(2) },
      { _id: editor, organizationId: org, userId: oid(), role: 'editor', accessScope: 'all', status: 'active', createdAt: new Date(3) },
    ]);
    await WorkspaceMember.collection.insertMany([
      { organizationId: org, workspaceId: clientWs, userId: clientUser, role: 'client', status: 'active' },
      { organizationId: org, workspaceId: w2, userId: viewerUser, role: 'viewer', status: 'active' },
    ]);
    await downgradeService.applyLocksForOrg(org); // Free: clientViewers 0, maxSeats 1
    const locked = await lockedIds(OrgMember, { organizationId: org });
    assert.equal(locked.includes(String(clientMember)), false);
    assert.equal(locked.includes(String(agencyViewer)), true);
    assert.equal(locked.includes(String(editor)), true, 'seat caps still apply to staff');
  });
});

describe('billing-anchored credit cycles (BIL-12)', () => {
  test('billingCycle: monthly anniversaries of the anchor, day clamped', () => {
    const anchor = new Date('2026-01-31T10:00:00Z');
    const c = creditService.billingCycle(anchor, new Date('2026-03-05T00:00:00Z'));
    assert.equal(c.start.toISOString(), '2026-02-28T10:00:00.000Z');
    assert.equal(c.end.toISOString(), '2026-03-31T10:00:00.000Z');
    assert.equal(c.rolloverExpiry.toISOString(), '2026-04-30T10:00:00.000Z');
    assert.equal(c.key, 'c2026-02-28');
    const y = creditService.billingCycle(new Date('2026-03-15T00:00:00Z'), new Date('2026-12-14T00:00:00Z'));
    assert.equal(y.start.toISOString(), '2026-11-15T00:00:00.000Z', 'yearly plans cycle monthly on the anchor day');
  });

  test('a subscriber who starts on Dec 28 gets no second grant on Jan 1', async () => {
    const org = oid();
    const anchor = new Date('2026-12-28T15:00:00Z');
    const checkout = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2026-12-28T15:01:00Z') });
    assert.equal(checkout.granted, true);
    const jan1 = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2027-01-01T04:00:00Z') });
    assert.equal(jan1.granted, false, 'the 1st-of-month cron no longer double grants');
    const renewal = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2027-01-28T15:01:00Z') });
    assert.equal(renewal.granted, true);
    const again = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2027-01-29T04:00:00Z') });
    assert.equal(again.granted, false);
  });

  test('the switch from calendar keys never grants an extra allocation', async () => {
    const org = oid();
    // Granted on Dec 1 by the old calendar cron.
    await Credit.collection.insertOne({
      organizationId: org, subscriptionCredits: 30000, generalCredits: 0,
      creditPeriodKey: '2026-12', lastResetAt: new Date('2026-12-01T04:00:00Z'),
      subscriptionCreditsExpireAt: new Date('2027-02-01T00:00:00Z'),
    });
    const anchor = new Date('2026-03-15T00:00:00Z'); // yearly plan anchored on the 15th
    const dec15 = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2026-12-15T04:00:00Z') });
    assert.equal(dec15.granted, false, 'the Dec calendar grant covers the cycle that starts Dec 15');
    const jan15 = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2027-01-15T04:00:00Z') });
    assert.equal(jan15.granted, true);
  });

  test('a plan-change grant stamps the cycle, so the next monthly grant waits for the next cycle', async () => {
    const org = oid();
    const anchor = new Date('2026-12-28T15:00:00Z');
    const now = new Date('2027-01-30T00:00:00Z');
    const cycle = creditService.billingCycle(anchor, now);
    await creditService.grantSubscriptionCredits(org, 27000, cycle.rolloverExpiry, { periodKey: cycle.key });
    const feb1 = await creditService.grantMonthlyCreditsIfDue(org, 30000, { anchor, now: new Date('2027-02-01T04:00:00Z') });
    assert.equal(feb1.granted, false);
  });

  test('no anchor keeps the calendar-month behavior', async () => {
    const org = oid();
    const a = await creditService.grantMonthlyCreditsIfDue(org, 100, { anchor: null, now: new Date('2026-07-05T00:00:00Z') });
    const b = await creditService.grantMonthlyCreditsIfDue(org, 100, { anchor: null, now: new Date('2026-07-20T00:00:00Z') });
    const c = await creditService.grantMonthlyCreditsIfDue(org, 100, { anchor: null, now: new Date('2026-08-01T00:00:00Z') });
    assert.deepEqual([a.granted, b.granted, c.granted], [true, false, true]);
  });

  test('the daily cron (no anchor passed) looks up the subscription anchor', async () => {
    const org = oid();
    await Subscription.create({ organizationId: org, planId: 'agency-monthly', status: 'active', currentPeriodStart: new Date('2026-12-28T15:00:00Z') });
    await creditService.grantMonthlyCreditsIfDue(org, 30000, { now: new Date('2026-12-28T16:00:00Z') });
    const jan1 = await creditService.grantMonthlyCreditsIfDue(org, 30000, { now: new Date('2027-01-01T04:00:00Z') });
    assert.equal(jan1.granted, false);
  });
});
