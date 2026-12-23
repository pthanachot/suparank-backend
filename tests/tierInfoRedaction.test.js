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
  maxVisibilityAuditsPerMonth: 100, visibilityAuditLimitType: 'monthly',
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
  UsageTracker.getUsage = async () => ({ creditsUsed: 24800, articlesCreated: 120, visibilityAuditsRun: 7 });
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
  for (const k of ['monthlyPrice', 'yearlyPrice', 'extraSeatPrice', 'displayName', 'custom', 'maxVisibilityAuditsPerMonth', 'visibilityAuditLimitType']) {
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
    assert.equal(r.body.ghostTextEnabled, true, 'pricing launch S5: the editor reads the ghost-text switch here too');
  });

  it('org viewer gets the redacted payload', async () => {
    member = { role: 'viewer', status: 'active', accessScope: 'all' };
    const r = res();
    await tierController.getTierInfo(reqFor('viewerU'), r);
    assertRedacted(r.body);
  });

  it("D35: an 'assigned' editor keeps the spendable balance and quotas, not prices or plan name", async () => {
    member = { role: 'editor', status: 'active', accessScope: 'assigned' };
    const r = res();
    await tierController.getTierInfo(reqFor('assignedEditor'), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.redacted, undefined, 'not the C12 client payload');
    // The editor pre-flight reads creditBalance.total: it must be the org
    // pools plus the user's own pool, not the user's pool alone (R3-1).
    assert.equal(r.body.creditBalance.subscription, 2500);
    assert.equal(r.body.creditBalance.general, 100);
    assert.equal(r.body.creditBalance.total, 2800);
    assert.equal(r.body.usage.creditsUsed.used, 24800, 'quota numbers stay');
    assert.equal('visibilityAuditsRun' in r.body.usage, false, 'AI Audits is for full-access members');
    for (const k of ['monthlyPrice', 'yearlyPrice', 'extraSeatPrice', 'displayName', 'stripePriceIds', 'maxVisibilityAuditsPerMonth']) {
      assert.equal(k in r.body.config, false, `config.${k} must not reach an assigned editor`);
    }
    assert.equal(r.body.config.creditsPerMonth, 30000);
  });

  it("D35: an 'assigned' admin gets the same spend view", async () => {
    member = { role: 'admin', status: 'active', accessScope: 'assigned' };
    const r = res();
    await tierController.getTierInfo(reqFor('assignedAdmin'), r);
    assert.equal(r.body.redacted, undefined);
    assert.equal(r.body.creditBalance.total, 2800);
    assert.equal('monthlyPrice' in r.body.config, false);
  });

  it("D35: an 'assigned' viewer stays redacted", async () => {
    member = { role: 'viewer', status: 'active', accessScope: 'assigned' };
    const r = res();
    await tierController.getTierInfo(reqFor('assignedViewer'), r);
    assertRedacted(r.body);
    assert.equal(r.body.creditBalance.total, 200);
  });

  it("D35: a locked 'assigned' editor stays redacted", async () => {
    member = { role: 'editor', status: 'active', accessScope: 'assigned', locked: true };
    const r = res();
    await tierController.getTierInfo(reqFor('lockedAssigned'), r);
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
    assert.equal(r.body.ghostTextEnabled, true, 'pricing launch S5: ghost text on by default');
    assert.equal(r.body.config.monthlyPrice, 299);
    assert.equal(r.body.usage.seats.limit, 17);
    assert.deepEqual([r.body.usage.visibilityAuditsRun.used, r.body.usage.visibilityAuditsRun.limit], [7, 100]);
    assert.ok(Array.isArray(subQuery.$or), 'past_due in grace counts for purchased seats');
  });

  it('AI Audits on Free: every full-access member reads the count of the OWNER, and a missing limit is 0', async () => {
    const getCount = UserUsageTracker.getCount;
    after(() => { UserUsageTracker.getCount = getCount; });
    const asked = [];
    UserUsageTracker.getCount = async (id, key) => { asked.push([id, key]); return 1; };
    const ownerId = { equals: (x) => x === OWNER };
    Organization.findById = () => lean({ _id: 'org1', ownerId });
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: { tier: 'free', maxVisibilityAuditsPerMonth: 1, visibilityAuditLimitType: 'lifetime' } });
    member = { role: 'admin', status: 'active', accessScope: 'all' };
    let r = res();
    await tierController.getTierInfo(reqFor('adminU'), r);
    assert.deepEqual(asked, [[ownerId, 'visibilityAuditsRun']]);
    assert.deepEqual(r.body.usage.visibilityAuditsRun, { used: 1, limit: 1, limitType: 'lifetime', period: 'lifetime' });

    tierService.getOrgTierConfig = async () => ({ tier: 'agency', config: { tier: 'agency' } });
    r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.body.usage.visibilityAuditsRun.limit, 0);
  });

  it('isRedactedReader fails closed', () => {
    const f = tierController._isRedactedReader;
    assert.equal(f(null), true);
    assert.equal(f({}), true);
    assert.equal(f({ role: 'admin', status: 'active' }), false);
    assert.equal(f({ role: 'owner', status: 'active' }), true, 'unknown roles are redacted');
    assert.equal(f({ role: 'editor', status: 'active', accessScope: 'assigned' }), false, 'D35');
    assert.equal(f({ role: 'viewer', status: 'active', accessScope: 'assigned' }), true);
    assert.equal(f({ role: 'client', status: 'active', accessScope: 'assigned' }), true);
  });
});

describe('tier-info honors the D11 tenant pin (D36)', () => {
  const PIN = 'a'.repeat(24);
  const OTHER = 'b'.repeat(24);
  let lookedUp;
  beforeEach(() => {
    lookedUp = [];
    Organization.findById = (id) => { lookedUp.push(String(id)); return lean({ _id: id, ownerId: { equals: (x) => x === OWNER } }); };
  });

  it('refuses another org the user owns with 403 TENANT_SCOPE before any lookup', async () => {
    const r = res();
    await tierController.getTierInfo({ user: { userId: OWNER, tenantOrgId: PIN }, query: { orgId: OTHER } }, r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'TENANT_SCOPE');
    assert.deepEqual(lookedUp, []);
  });

  it('defaults a missing orgId to the pinned org, not the personal org', async () => {
    const realFindOne = Organization.findOne;
    Organization.findOne = () => { throw new Error('personal-org fallback must not run when pinned'); };
    try {
      const r = res();
      await tierController.getTierInfo({ user: { userId: OWNER, tenantOrgId: PIN }, query: {} }, r);
      assert.equal(r.statusCode, 200);
      assert.deepEqual(lookedUp, [PIN]);
    } finally {
      Organization.findOne = realFindOne;
    }
  });

  it('the pinned org itself is served', async () => {
    const r = res();
    await tierController.getTierInfo({ user: { userId: OWNER, tenantOrgId: PIN }, query: { orgId: PIN } }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.config.monthlyPrice, 299);
  });

  it('an unpinned session is unchanged', async () => {
    const r = res();
    await tierController.getTierInfo({ user: { userId: OWNER }, query: { orgId: OTHER } }, r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(lookedUp, [OTHER]);
  });
});
