/**
 * BIL-7 / C12: GET /api/org/tier-info for clients, viewers, workspace-scoped
 * ('assigned') members, and pending or locked members returns
 * { redacted: true, tier, config (feature limits only), usage: {} } with no
 * prices, plan name, white-label switches or org-wide usage. Owners and
 * active org-wide admins and editors keep the full payload.
 * Models + tierService monkey-patched; no DB.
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
const tierService = require('../src/services/tierService');
const seatService = require('../src/services/seatService');
const Site = require('../src/models/Site');
const Sitemap = require('../src/models/Sitemap');
const CreditTransaction = require('../src/models/CreditTransaction');

const real = {};
for (const [k, o, m] of [
  ['orgFindById', Organization, 'findById'],
  ['memberFindOne', OrgMember, 'findOne'],
  ['subFindOne', Subscription, 'findOne'],
  ['wsFind', Workspace, 'find'], ['wsCount', Workspace, 'countDocuments'],
  ['avCount', Avatar, 'countDocuments'], ['bvCount', BrandVoice, 'countDocuments'],
  ['usage', UsageTracker, 'getUsage'], ['userUsage', UserUsageTracker, 'getUsage'],
  ['creditFindOne', Credit, 'findOne'], ['userCreditFindOne', UserCredit, 'findOne'],
  ['getOrgTierConfig', tierService, 'getOrgTierConfig'], ['getTierConfig', tierService, 'getTierConfig'],
  ['seatUsage', seatService, 'getSeatUsage'],
  ['siteCount', Site, 'countDocuments'], ['sitemapCount', Sitemap, 'countDocuments'],
  ['ctFind', CreditTransaction, 'find'],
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
const AGENCY = {
  tier: 'agency', displayName: 'Agency', monthlyPrice: 299, yearlyPrice: 2868, extraSeatPrice: 10,
  custom: { whiteLabel: true, saasMode: true },
  creditsPerMonth: 30000, creditLimitType: 'monthly', maxSeats: 15, maxWorkspaces: 10, clientViewers: null,
  maxAiTrackerPlatforms: 4, maxAiTrackerMonitors: 40, aiTrackerRefreshInterval: 'daily',
};

let member;
let subQuery;
beforeEach(() => {
  member = null;
  subQuery = null;
  CreditTransaction.find = () => ({ select: () => ({ lean: async () => [] }) });
  Organization.findById = () => lean({ _id: 'org1', ownerId: { equals: (x) => x === OWNER } });
  OrgMember.findOne = () => lean(member);
  seatService.getSeatUsage = async () => ({ seatsUsed: 14, viewersUsed: 37 });
  Subscription.findOne = (q) => { subQuery = q; return lean({ purchasedExtraSeats: 2 }); };
  Workspace.find = () => ({ distinct: async () => [] });
  Workspace.countDocuments = async () => 10;
  Avatar.countDocuments = async () => 0;
  BrandVoice.countDocuments = async () => 0;
  Site.countDocuments = async () => 0;
  Sitemap.countDocuments = async () => 0;
  UsageTracker.getUsage = async () => ({ creditsUsed: 24800, articlesCreated: 120 });
  UserUsageTracker.getUsage = async () => ({});
  Credit.findOne = () => lean({ subscriptionCredits: 2500, generalCredits: 100 });
  UserCredit.findOne = () => lean({ freeCredits: 200 });
  tierService.getOrgTierConfig = async () => ({ tier: 'agency', config: AGENCY });
  tierService.getTierConfig = async () => ({ maxArticlesPerMonth: 3 });
});

const reqFor = (userId) => ({ user: { userId }, query: { orgId: 'org1' } });

function assertRedacted(body) {
  assert.equal(body.redacted, true);
  assert.equal(body.tier, 'agency', 'the tier id stays (C12)');
  for (const k of ['monthlyPrice', 'yearlyPrice', 'extraSeatPrice', 'displayName', 'custom']) {
    assert.equal(k in body.config, false, `config.${k} must not reach a redacted reader`);
  }
  // Feature limits the app gates on stay.
  assert.equal(body.config.maxAiTrackerPlatforms, 4);
  assert.equal(body.config.aiTrackerRefreshInterval, 'daily');
  assert.equal(body.config.creditsPerMonth, 30000);
  assert.deepEqual(body.usage, {}, 'no org-wide counters');
  assert.equal(body.creditBalance.subscription, null);
  assert.equal(body.creditBalance.userFree, 200, 'own sample pool only');
}

describe('tier-info redaction (BIL-7 / C12)', () => {
  it('client (workspace-scoped) gets the redacted payload', async () => {
    member = { role: 'client', status: 'active', accessScope: 'assigned' };
    const r = res();
    await tierController.getTierInfo(reqFor('clientU'), r);
    assert.equal(r.statusCode, 200);
    assertRedacted(r.body);
  });

  it('org viewer gets the redacted payload', async () => {
    member = { role: 'viewer', status: 'active', accessScope: 'all' };
    const r = res();
    await tierController.getTierInfo(reqFor('viewerU'), r);
    assertRedacted(r.body);
  });

  it("an 'assigned' editor gets the redacted payload", async () => {
    member = { role: 'editor', status: 'active', accessScope: 'assigned' };
    const r = res();
    await tierController.getTierInfo(reqFor('assignedEditor'), r);
    assertRedacted(r.body);
  });

  it('a locked editor gets the redacted payload', async () => {
    member = { role: 'editor', status: 'active', accessScope: 'all', locked: true };
    const r = res();
    await tierController.getTierInfo(reqFor('lockedEditor'), r);
    assertRedacted(r.body);
  });

  it('a pending admin gets the redacted payload', async () => {
    member = { role: 'admin', status: 'pending', accessScope: 'all' };
    const r = res();
    await tierController.getTierInfo(reqFor('pendingAdmin'), r);
    assertRedacted(r.body);
  });

  it('an active org-wide editor keeps the full payload', async () => {
    member = { role: 'editor', status: 'active', accessScope: 'all' };
    const r = res();
    await tierController.getTierInfo(reqFor('editorU'), r);
    assert.equal(r.body.redacted, undefined);
    assert.equal(r.body.config.displayName, 'Agency');
    assert.equal(r.body.usage.workspaces.used, 10);
    assert.equal(r.body.creditBalance.subscription, 2500);
  });

  it('the owner keeps the full payload, extra seats read with the D4 paid rule', async () => {
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.body.redacted, undefined);
    assert.equal(r.body.config.monthlyPrice, 299);
    assert.equal(r.body.usage.seats.limit, 17);
    assert.ok(Array.isArray(subQuery.$or), 'past_due in grace counts for purchased seats');
  });

  it('isRedactedReader fails closed', () => {
    const f = tierController._isRedactedReader;
    assert.equal(f(null), true);
    assert.equal(f({}), true);
    assert.equal(f({ role: 'admin', status: 'active' }), false);
    assert.equal(f({ role: 'owner', status: 'active' }), true, 'unknown roles are redacted');
  });
});
