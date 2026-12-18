/**
 * px/SPEC.md contract K4: GET /api/org/tier-info gains usage.trackedPrompts
 * { used, limit, limitType: 'active', unit: 'daily'|'weekly', usedUnits,
 *   limitUnits, unitsPerDaily: 5, counts, pausedByPlan } on paid plans and
 * keeps usage.aiTrackerPromptsCreated (the churn guard) for older frontends.
 * Free keeps its lifetime entry only. Redacted readers get no usage at all.
 * Models + tierService monkey-patched; no DB (mirrors
 * phase7TierInfoCreditRedaction.test.js).
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const tierController = require('../src/controllers/tierController');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Subscription = require('../src/models/Subscription');
const Workspace = require('../src/models/Workspace');
const Avatar = require('../src/models/Avatar');
const BrandVoice = require('../src/models/BrandVoice');
const UsageTracker = require('../src/models/UsageTracker');
const Credit = require('../src/models/Credit');
const UserCredit = require('../src/models/UserCredit');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const tierService = require('../src/services/tierService');
const seatService = require('../src/services/seatService');
const Site = require('../src/models/Site');
const Sitemap = require('../src/models/Sitemap');
const CreditTransaction = require('../src/models/CreditTransaction');
const { TIERS } = require('../src/scripts/configTiers');

const tierOf = (t) => TIERS.find((x) => x.tier === t);

const real = {};
for (const [k, o, m] of [
  ['orgFindById', Organization, 'findById'],
  ['memberFindOne', OrgMember, 'findOne'], ['memberCount', OrgMember, 'countDocuments'],
  ['subFindOne', Subscription, 'findOne'],
  ['wsFind', Workspace, 'find'], ['wsCount', Workspace, 'countDocuments'],
  ['avCount', Avatar, 'countDocuments'], ['bvCount', BrandVoice, 'countDocuments'],
  ['usage', UsageTracker, 'getUsage'], ['userUsage', UserUsageTracker, 'getUsage'],
  ['creditFindOne', Credit, 'findOne'], ['userCreditFindOne', UserCredit, 'findOne'],
  ['getOrgTierConfig', tierService, 'getOrgTierConfig'], ['getTierConfig', tierService, 'getTierConfig'],
  ['seatUsage', seatService, 'getSeatUsage'],
  ['siteCount', Site, 'countDocuments'], ['sitemapCount', Sitemap, 'countDocuments'],
  ['ctFind', CreditTransaction, 'find'],
  ['trackerFind', AiTracker, 'find'], ['promptAggregate', AiTrackerPrompt, 'aggregate'],
]) real[k] = [o, m, o[m]];
after(() => { for (const k in real) { const [o, m, fn] = real[k]; o[m] = fn; } });

const lean = (v) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
const OWNER = 'owner1';
let member;
let tierInfo;
let promptRows;
beforeEach(() => {
  member = null;
  tierInfo = { tier: 'professional', config: tierOf('professional') };
  promptRows = [
    { _id: { f: 'Daily', on: true, plan: false }, n: 8 },
    { _id: { f: 'Weekly', on: true, plan: false }, n: 22 },
    { _id: { f: 'Weekly', on: false, plan: true }, n: 3 },
    { _id: { f: 'Daily', on: false, plan: false }, n: 4 },
  ];
  CreditTransaction.find = () => ({ select: () => ({ lean: async () => [] }) });
  Organization.findById = () => lean({ _id: 'org1', ownerId: { equals: (x) => x === OWNER } });
  OrgMember.findOne = () => lean(member);
  OrgMember.countDocuments = async () => 1;
  seatService.getSeatUsage = async () => ({ seatsUsed: 1, viewersUsed: 0 });
  Subscription.findOne = () => lean({ purchasedExtraSeats: 0 });
  Workspace.find = () => ({ distinct: async () => ['w1'] });
  Workspace.countDocuments = async () => 1;
  AiTracker.find = () => ({ distinct: async () => ['t1'] });
  AiTrackerPrompt.aggregate = async () => promptRows;
  Avatar.countDocuments = async () => 0;
  BrandVoice.countDocuments = async () => 0;
  Site.countDocuments = async () => 0;
  Sitemap.countDocuments = async () => 0;
  UsageTracker.getUsage = async () => ({ aiTrackerPromptsCreated: 7 });
  UserUsageTracker.getUsage = async () => ({ aiTrackerPromptsCreated: 2 });
  Credit.findOne = () => lean({ subscriptionCredits: 100, generalCredits: 0 });
  UserCredit.findOne = () => lean({ freeCredits: 0 });
  tierService.getOrgTierConfig = async () => tierInfo;
  tierService.getTierConfig = async () => tierOf('free');
});

const reqFor = (userId) => ({ user: { userId }, query: { orgId: 'org1' } });

describe('GET /org/tier-info usage.trackedPrompts (K4)', () => {
  it('Pro: daily unit, used to one decimal, counts and plan-paused; the churn-guard entry stays', async () => {
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.usage.trackedPrompts, {
      used: 12.4, limit: 50, limitType: 'active', unit: 'daily',
      usedUnits: 62, limitUnits: 250, unitsPerDaily: 5,
      counts: { Daily: 8, Weekly: 22, 'Bi-weekly': 0, Monthly: 0 },
      pausedByPlan: 3,
    });
    assert.deepEqual(r.body.usage.aiTrackerPromptsCreated.limit, 500);
    assert.equal(r.body.usage.aiTrackerPromptsCreated.used, 7);
  });

  it('Standard: weekly unit (weekly-only plan)', async () => {
    tierInfo = { tier: 'standard', config: tierOf('standard') };
    promptRows = [{ _id: { f: 'Weekly', on: true, plan: false }, n: 18 }];
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    const tp = r.body.usage.trackedPrompts;
    assert.equal(tp.unit, 'weekly');
    assert.equal(tp.used, 18);
    assert.equal(tp.limit, 25);
    assert.equal(tp.limitUnits, 25);
  });

  it('the effective config (K2 overlay) sets the limit: Agency + 2 extra clients = 170 daily', async () => {
    tierInfo = { tier: 'agency', config: { ...tierOf('agency'), maxAiTrackerDailyPrompts: 170 } };
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.body.usage.trackedPrompts.limit, 170);
    assert.equal(r.body.usage.trackedPrompts.limitUnits, 850);
  });

  it('Free: no trackedPrompts, the lifetime entry only', async () => {
    tierInfo = { tier: 'free', config: tierOf('free') };
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.body.usage.trackedPrompts, undefined);
    assert.equal(r.body.usage.aiTrackerPromptsCreated.limitType, 'lifetime');
  });

  it('a viewer (redacted) gets no org usage, so no trackedPrompts', async () => {
    member = { role: 'viewer', status: 'active' };
    const r = res();
    await tierController.getTierInfo(reqFor('viewerU'), r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.usage, {});
  });

  // Review fix (D10): personal free slots cannot add tracker prompts in a
  // paid organization, so that slot is served on Free only.
  it('freeQuotaSlots: the AI Tracker slot only on Free; the other slots everywhere', async () => {
    const paid = res();
    await tierController.getTierInfo(reqFor(OWNER), paid);
    assert.equal(paid.body.freeQuotaSlots.aiTrackerPromptsCreated, undefined);
    assert.ok(paid.body.freeQuotaSlots.articlesCreated);
    assert.ok(paid.body.freeQuotaSlots.auditsRun);
    tierInfo = { tier: 'free', config: tierOf('free') };
    const free = res();
    await tierController.getTierInfo(reqFor(OWNER), free);
    assert.deepEqual(free.body.freeQuotaSlots.aiTrackerPromptsCreated, { used: 2, limit: tierOf('free').maxAiTrackerPromptsPerMonth });
  });

  it('a failed count leaves the entry out, never a 500', async () => {
    AiTrackerPrompt.aggregate = async () => { throw new Error('db down'); };
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.usage.trackedPrompts, undefined);
    assert.ok(r.body.usage.aiTrackerPromptsCreated);
  });
});
