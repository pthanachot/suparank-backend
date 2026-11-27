/**
 * Phase 7 RBAC — GET /org/tier-info must NOT leak the org credit balance to
 * viewers/clients. tier-info also serves usage info to those roles, so it does
 * NOT 403 them; instead it redacts the org subscription/general balance while
 * still returning the user's own user_free pool. Editor+ see the real balance.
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
  ['orgFindById', Organization, 'findById'], ['orgFindOne', Organization, 'findOne'],
  ['memberFindOne', OrgMember, 'findOne'], ['memberCount', OrgMember, 'countDocuments'],
  ['subFindOne', Subscription, 'findOne'],
  ['wsFind', Workspace, 'find'], ['wsCount', Workspace, 'countDocuments'],
  ['avCount', Avatar, 'countDocuments'], ['bvCount', BrandVoice, 'countDocuments'],
  ['usage', UsageTracker, 'getUsage'], ['userUsage', UserUsageTracker, 'getUsage'],
  ['creditFindOne', Credit, 'findOne'], ['userCreditFindOne', UserCredit, 'findOne'],
  ['getOrgTierConfig', tierService, 'getOrgTierConfig'], ['getTierConfig', tierService, 'getTierConfig'],
  ['seatUsage', seatService, 'getSeatUsage'],
  // getTierInfo also reports site/sitemap meters; without these stubs the real
  // models cast 'org1' to an ObjectId and the handler 500s.
  ['siteCount', Site, 'countDocuments'], ['sitemapCount', Sitemap, 'countDocuments'],
  // QA B112 (R6): the open reservations (creditService.getHeld).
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
const CONFIG = { creditsPerMonth: 3000, creditLimitType: 'monthly', maxSeats: 5, maxBrandVoices: 3, maxAvatars: 3, maxWorkspaces: 3 };

let member;
// Pending reservation rows the held-credits read returns, and the query it sent.
let pendingRows;
let heldQuery;
beforeEach(() => {
  member = null;
  pendingRows = [];
  heldQuery = null;
  CreditTransaction.find = (q) => { heldQuery = q; return { select: () => ({ lean: async () => pendingRows }) }; };
  Organization.findById = () => lean({ _id: 'org1', ownerId: { equals: (x) => x === OWNER } });
  OrgMember.findOne = () => lean(member);
  OrgMember.countDocuments = async () => 1;
  seatService.getSeatUsage = async () => ({ seatsUsed: 1, viewersUsed: 0 });
  Subscription.findOne = () => lean({ purchasedExtraSeats: 0 });
  Workspace.find = () => ({ distinct: async () => [] });
  Workspace.countDocuments = async () => 0;
  Avatar.countDocuments = async () => 0;
  BrandVoice.countDocuments = async () => 0;
  Site.countDocuments = async () => 0;
  Sitemap.countDocuments = async () => 0;
  UsageTracker.getUsage = async () => ({});
  UserUsageTracker.getUsage = async () => ({});
  Credit.findOne = () => lean({ subscriptionCredits: 2500, generalCredits: 100, subscriptionCreditsExpireAt: null });
  UserCredit.findOne = () => lean({ freeCredits: 200 });
  tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: CONFIG });
  tierService.getTierConfig = async () => ({ maxArticlesPerMonth: 3, maxKeywordLookupsPerMonth: 50, maxAiTrackerPromptsPerMonth: 5, maxAuditsPerMonth: 5 });
});

const reqFor = (userId) => ({ user: { userId }, query: { orgId: 'org1' } });

describe('getTierInfo — org credit balance redaction', () => {
  it('owner sees the real org balance', async () => {
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.creditBalance.subscription, 2500);
    assert.equal(r.body.creditBalance.general, 100);
    assert.equal(r.body.creditBalance.userFree, 200);
  });

  it('admin sees the real org balance', async () => {
    member = { role: 'admin', status: 'active' };
    const r = res();
    await tierController.getTierInfo(reqFor('adminU'), r);
    assert.equal(r.body.creditBalance.subscription, 2500);
  });

  it('editor sees the real org balance', async () => {
    member = { role: 'editor', status: 'active' };
    const r = res();
    await tierController.getTierInfo(reqFor('editorU'), r);
    assert.equal(r.body.creditBalance.subscription, 2500);
  });

  it('VIEWER: org balance redacted (null), own userFree still shown', async () => {
    member = { role: 'viewer', status: 'active' };
    const r = res();
    await tierController.getTierInfo(reqFor('viewerU'), r);
    assert.equal(r.statusCode, 200, 'not 403 — viewers still get tier/usage');
    assert.equal(r.body.creditBalance.subscription, null, 'org subscription balance hidden');
    assert.equal(r.body.creditBalance.general, null, 'org general balance hidden');
    assert.equal(r.body.creditBalance.userFree, 200, 'own sample pool still visible');
    assert.equal(r.body.creditBalance.total, 200, 'total reflects only own userFree');
  });

  it('CLIENT: org balance redacted (null)', async () => {
    member = { role: 'client', status: 'active' };
    const r = res();
    await tierController.getTierInfo(reqFor('clientU'), r);
    assert.equal(r.body.creditBalance.subscription, null);
    assert.equal(r.body.creditBalance.general, null);
  });

  it('INACTIVE admin (invited/suspended): org balance redacted', async () => {
    member = { role: 'admin', status: 'invited' };
    const r = res();
    await tierController.getTierInfo(reqFor('pendingAdmin'), r);
    assert.equal(r.body.creditBalance.subscription, null, 'non-active member does not see balance');
  });

  it('non-member → 403', async () => {
    member = null;
    const r = res();
    await tierController.getTierInfo(reqFor('strangerU'), r);
    assert.equal(r.statusCode, 403);
  });
});

// ─── Phase 3: the per-image price shape reaches the client ───────
//
// The editor gates /image on creditCostShapes.imageGenerate.worstCase. If the
// field never made it into the response the UI would silently fall back to the
// flat per-image number and start runs the deduction refuses with a 402 — so
// the arithmetic being right elsewhere is not enough; it has to be PUBLISHED.
describe('getTierInfo — credit cost shapes', () => {
  it('publishes the /image run shape alongside the flat cost map', async () => {
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    const shape = r.body.creditCostShapes?.imageGenerate;
    assert.ok(shape, 'creditCostShapes.imageGenerate must be published');
    assert.equal(shape.unit, 'image');
    assert.equal(shape.worstCase, shape.base + shape.perUnit * shape.max);
    // The flat map still carries the per-image price for the one-shot endpoint.
    assert.equal(r.body.creditCosts.imageGenerate, shape.perUnit);
  });

  it('publishes no shape for flat-priced actions', async () => {
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    for (const flat of ['articleGenerate', 'fullDocPass', 'inlineAction']) {
      assert.equal(r.body.creditCostShapes[flat], undefined,
        `${flat} prices as one number and must not publish a shape`);
    }
  });
});

// ─── QA B112 (R6): a run's reservation is a hold, not a charge ───────
//
// preDeduct takes a run's reservation out of the pools when it starts, so for
// the whole run (and the minutes a command waits for the writer's answer) the
// balance read 25 lower, then went back up when the run settled 0. tier-info
// now reports the hold next to the pools: `total` stays what can be spent, and
// the editor shows total + held.total.
describe('getTierInfo — credits held by a run in progress (B112)', () => {
  it('owner: a pending 25-credit reservation is reported as held, total unchanged', async () => {
    pendingRows = [{ amount: -20, pool: 'subscription' }, { amount: -5, pool: 'user_free' }];
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.body.creditBalance.total, 2500 + 100 + 200, 'total is what can be spent now');
    assert.deepEqual(r.body.creditBalance.held, { subscription: 20, general: 0, userFree: 5, total: 25 });
    assert.equal(heldQuery.status, 'pending');
    assert.equal(heldQuery.type, 'deduction');
    assert.equal(heldQuery.$or.length, 2, 'org pools and the own free pool');
  });

  it('no run in progress: held is 0', async () => {
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.deepEqual(r.body.creditBalance.held, { subscription: 0, general: 0, userFree: 0, total: 0 });
  });

  it('VIEWER: only the own free pool is read (the org balance stays redacted)', async () => {
    member = { role: 'viewer', status: 'active' };
    pendingRows = [{ amount: -2, pool: 'user_free' }];
    const r = res();
    await tierController.getTierInfo(reqFor('viewerU'), r);
    assert.equal(heldQuery.$or.length, 1);
    assert.deepEqual(heldQuery.$or[0], { userId: 'viewerU', pool: 'user_free' });
    assert.equal(r.body.creditBalance.held.total, 2);
    assert.equal(r.body.creditBalance.subscription, null);
  });

  it('a failed read leaves held null and the response intact', async () => {
    CreditTransaction.find = () => ({ select: () => ({ lean: async () => { throw new Error('db down'); } }) });
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.creditBalance.held, null);
    assert.equal(r.body.creditBalance.total, 2800);
  });
});

// ─── QA B81 (R6): /meta-description is labelled with what it is charged ───
describe('getTierInfo — reply-only chat price (B81)', () => {
  it('publishes the reply-only chat price (0) under its own key, next to the chat price', async () => {
    const { REPLY_ONLY_PRICE_KEY } = require('../src/config/creditRules');
    const r = res();
    await tierController.getTierInfo(reqFor(OWNER), r);
    assert.equal(r.body.creditCosts[REPLY_ONLY_PRICE_KEY], 0);
    assert.equal(r.body.creditCosts.aiChatMessage, 2, 'an ordinary chat turn still reserves 2');
  });
});
