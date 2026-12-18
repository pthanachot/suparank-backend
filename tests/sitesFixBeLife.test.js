/**
 * Sites fix pass 2026-12-10, group BE-LIFE: deletion and purge of Search
 * Console data (SPEC decisions 5 and 19; issues L1, L2, N2, C3 purge helper).
 *
 *   L1  self-service account delete and the Stripe auto-delete remove the Site,
 *       GscPeriodStat, GscConnection and GSC-derived rows, and revoke the token.
 *   L2  admin org/user delete, erasure (deletionService) and workspace delete
 *       do the same for what they remove.
 *   N2  moving a workspace to another org moves its sites and period rows and
 *       locks the sites the target org's Google account cannot read.
 *   C3  purgeOrgGscData / purgeWorkspaceGscData strip every stored GSC metric.
 *
 * In-memory Mongo, googleapis faked (no network).
 * Run: node --test tests/sitesFixBeLife.test.js
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'cid.apps.test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'csecret';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_belife_dummy';
process.env.STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_belife_dummy';
// Keep nodemailer's startup verify() off the network.
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

// ─── fake googleapis (must be installed before gscService loads) ─────────
const gapi = require('googleapis');

const google = { revoked: [], queries: 0, propertiesByToken: {} };
class FakeOAuth2 {
  constructor() { this.creds = {}; }
  setCredentials(c) { this.creds = c; }
  on() {}
  async revokeToken(t) { google.revoked.push(t); return { data: {} }; }
  generateAuthUrl() { return 'https://accounts.google.invalid/o/oauth2'; }
}
gapi.google.auth.OAuth2 = FakeOAuth2;
gapi.google.searchconsole = ({ auth }) => ({
  searchanalytics: {
    query: async () => { google.queries++; return { data: { rows: [] } }; },
  },
  sites: {
    list: async () => ({
      data: { siteEntry: google.propertiesByToken[auth.creds.refresh_token] || [] },
    }),
  },
});

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Stripe = require('stripe');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const Subscription = require('../src/models/Subscription');
const Site = require('../src/models/Site');
const GscConnection = require('../src/models/GscConnection');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Opportunity = require('../src/models/Opportunity');
const ContentOutcome = require('../src/models/ContentOutcome');
const Content = require('../src/models/Content');
const gscService = require('../src/services/gscService');
const gscPurge = require('../src/services/gscPurge');
const deletionService = require('../src/services/deletionService');
const auditService = require('../src/services/auditService');
const tierService = require('../src/services/tierService');
const userController = require('../src/controllers/userController');
const webhookController = require('../src/controllers/webhookController');

// px/SPEC.md P4: the webhook answers 503 until the v2 price catalog is ready.
require('../src/services/billing/priceCatalog')._setForTests();
const adminController = require('../src/controllers/adminController');
const workspaceController = require('../src/controllers/workspaceController');

const { ObjectId } = mongoose.Types;

function fakeRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

let counter = 900000;

/** An org (owner user + one workspace) with an optional GSC connection and one
 *  site carrying stored GSC data in every place decision 5 lists. */
async function seedTenant(tag, {
  personal = false, connected = true, refreshToken = `rt-${tag}`, googleSub = null,
  property = `https://${tag}.example/`, persistData = true,
} = {}) {
  const n = counter++;
  const ownerId = new ObjectId();
  const user = await User.create({
    _id: ownerId, userId: n, email: `${tag}-${n}@belife.test`, password: 'x', status: 'active', tokenVersion: 0,
  });
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${n}`, ownerId, isPersonal: personal });
  const ws = await Workspace.create({ workspaceNumber: n, userId: ownerId, organizationId: org._id, name: `WS ${tag}` });
  if (connected) {
    await GscConnection.create({
      organizationId: org._id, googleEmail: `${tag}@gmail.test`, googleSub,
      accessToken: GscConnection.encrypt(`at-${tag}`), refreshToken: GscConnection.encrypt(refreshToken),
      persistData,
    });
  }
  const site = await seedSite(org._id, ws._id, property);
  return { user, userId: ownerId, org, orgId: org._id, ws, site };
}

async function seedSite(orgId, wsId, property, extra = {}) {
  const site = await Site.create({
    organizationId: orgId, workspaceId: wsId, url: property, gscPropertyId: property,
    verified: true, syncFrequency: 'weekly', lastSyncAt: new Date(Date.now() - 8 * 86400000),
    snapshotStats: { clicks: 120, impressions: 4000, ctr: 3, position: 9.1, updatedAt: new Date() },
    syncStatus: 'error', syncError: 'Google said no.',
    ...extra,
  });
  for (const period of ['2026-10', '2026-11']) {
    await GscPeriodStat.create({
      siteId: site._id, workspaceId: wsId, organizationId: orgId, period, clicks: 50,
      topQueries: [{ query: 'secret client query', clicks: 5 }],
    });
  }
  await Opportunity.create({
    workspaceId: wsId, source: 'gsc_striking', query: `crm pricing ${property}`, status: 'applied',
    metrics: { position: 14, impressions: 500, clicks: 3, opportunity: 350, potentialClicks: 22 },
  });
  const contentId = new ObjectId();
  await Content.collection.insertOne({
    _id: contentId, contentNumber: counter++, workspaceId: wsId, title: 'Draft', targetPageUrl: property,
    strikingSnapshot: { positionAtStart: 12.4, siteId: site._id, dateRange: '28d', snapshotAt: new Date() },
  });
  await ContentOutcome.create({
    contentId, workspaceId: wsId, date: new Date('2026-11-20T00:00:00Z'),
    overallScore: 71, gscPosition: 12.3, gscClicks: 5, gscImpressions: 200,
  });
  return site;
}

async function residue(orgId, wsId) {
  return {
    sites: await Site.countDocuments({ organizationId: orgId }),
    conns: await GscConnection.countDocuments({ organizationId: orgId }),
    periodRows: await GscPeriodStat.countDocuments({ $or: [{ organizationId: orgId }, { workspaceId: wsId }] }),
    opportunities: await Opportunity.countDocuments({ workspaceId: wsId }),
    outcomes: await ContentOutcome.countDocuments({ workspaceId: wsId }),
  };
}
const NOTHING_LEFT = { sites: 0, conns: 0, periodRows: 0, opportunities: 0, outcomes: 0 };

const origAuditRecord = auditService.record;
const origAuditFromReq = auditService.fromReq;
const origTier = tierService.getOrgTierConfig;

before(async () => {
  await connect();
  auditService.record = () => {};
  auditService.fromReq = () => {};
  tierService.getOrgTierConfig = async () => ({ config: { maxWorkspaces: null }, tier: 'test' });
}, { timeout: 120000 });
after(async () => {
  auditService.record = origAuditRecord;
  auditService.fromReq = origAuditFromReq;
  tierService.getOrgTierConfig = origTier;
  await disconnect();
});
beforeEach(async () => {
  await clear();
  google.revoked.length = 0;
  google.queries = 0;
  google.propertiesByToken = {};
});

// ─── L1: account deletion ─────────────────────────────────────────────────

describe('L1 account deletion removes GSC data and revokes the grant', () => {
  test('self-service delete (Free user): nothing left, token revoked, sweep finds nothing', async () => {
    const t = await seedTenant('lone', { personal: true, refreshToken: 'rt-lone' });
    const res = fakeRes();
    // Main's security pass requires the current password to delete an account.
    await userController.deleteAccount({ user: { userId: t.userId.toString() }, body: { currentPassword: 'x' } }, res);
    assert.equal(res.body?.status, 'deleted');

    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
    assert.deepEqual(google.revoked, ['rt-lone']);
    assert.equal(await Content.countDocuments({ 'strikingSnapshot.siteId': t.site._id }), 1,
      'content itself is out of scope for this path (unchanged behaviour)');

    const sweep = await gscService.sweepDueSiteStats();
    assert.equal(sweep.due, 0);
    assert.equal(google.queries, 0, 'no Google query with the deleted user token');
  });

  test('Stripe auto-delete for a pending_deletion user does the same', async () => {
    const t = await seedTenant('paid', { personal: true, refreshToken: 'rt-paid' });
    await User.updateOne({ _id: t.userId }, { $set: { status: 'pending_deletion' } });
    await Subscription.create({
      organizationId: t.orgId, userId: t.userId, planId: 'standard-monthly',
      status: 'active', stripeSubscriptionId: 'sub_BELIFE_L1', cancelAtPeriodEnd: true,
    });
    const payload = JSON.stringify({
      id: 'evt_BELIFE_L1', object: 'event', type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_BELIFE_L1', object: 'subscription' } },
    });
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const sig = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const res = fakeRes();
    await webhookController.handleWebhook({ headers: { 'stripe-signature': sig }, body: Buffer.from(payload) }, res);
    assert.equal(res.statusCode, 200);

    const user = await User.findById(t.userId).lean();
    assert.equal(user.status, 'deleted');
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
    assert.deepEqual(google.revoked, ['rt-paid']);
  });
});

// ─── L2: org deletion paths ───────────────────────────────────────────────

describe('L2 org deletion paths remove GSC data and revoke the grant', () => {
  const admin = { userId: new ObjectId(), email: 'admin@belife.test' };

  test('admin deletes an organization', async () => {
    const t = await seedTenant('admorg');
    const other = await seedTenant('bystander');
    const res = fakeRes();
    await adminController.adminDeleteOrganization({ params: { orgId: t.orgId.toString() }, user: admin }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.deleted.gscGrantRevoked, true);
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
    assert.deepEqual(google.revoked, ['rt-admorg']);
    // another tenant is untouched
    const kept = await residue(other.orgId, other.ws._id);
    assert.deepEqual(kept, { sites: 1, conns: 1, periodRows: 2, opportunities: 1, outcomes: 1 });
  });

  test('admin deletes the user who owns the org', async () => {
    const t = await seedTenant('admusr');
    const res = fakeRes();
    await adminController.adminDeleteUser({ params: { userId: String(t.user.userId) }, user: admin }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
    assert.deepEqual(google.revoked, ['rt-admusr']);
  });

  test('erasure (deletionService.deleteOrgData) revokes before deleting the token row', async () => {
    const t = await seedTenant('erase');
    const counts = await deletionService.deleteOrgData(t.orgId);
    assert.equal(counts.gscGrantRevoked, true);
    assert.equal(counts.errors, undefined);
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
    assert.deepEqual(google.revoked, ['rt-erase']);
  });

  test('erasure of one workspace removes its Opportunity and ContentOutcome rows', async () => {
    const t = await seedTenant('wserase');
    const counts = await deletionService.deleteWorkspaceData(t.ws._id);
    assert.equal(counts.opportunities, 1);
    assert.equal(counts.contentOutcomes, 1);
    assert.equal(await Opportunity.countDocuments({ workspaceId: t.ws._id }), 0);
    assert.equal(await ContentOutcome.countDocuments({ workspaceId: t.ws._id }), 0);
    assert.equal(await GscConnection.countDocuments({ organizationId: t.orgId }), 1, 'org connection stays');
  });

  test('owner deletes a workspace: its GSC rows go, the other workspace keeps them', async () => {
    const t = await seedTenant('wsdel');
    const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.userId, organizationId: t.orgId, name: 'Second' });
    await seedSite(t.orgId, ws2._id, 'https://second.example/');
    const res = fakeRes();
    await workspaceController.deleteWorkspace({ params: { workspaceId: String(t.ws._id) }, user: { userId: t.userId } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      {
        sites: await Site.countDocuments({ workspaceId: t.ws._id }),
        periodRows: await GscPeriodStat.countDocuments({ workspaceId: t.ws._id }),
        opportunities: await Opportunity.countDocuments({ workspaceId: t.ws._id }),
        outcomes: await ContentOutcome.countDocuments({ workspaceId: t.ws._id }),
      },
      { sites: 0, periodRows: 0, opportunities: 0, outcomes: 0 },
    );
    const kept = await residue(t.orgId, ws2._id);
    assert.deepEqual(kept, { sites: 1, conns: 1, periodRows: 2, opportunities: 1, outcomes: 1 });
    assert.equal(google.revoked.length, 0, 'deleting a workspace does not revoke the org grant');
  });

  test('deleteOrgGscData delegates the revoke to gscService.revokeConnectionGrant (one shared-account rule)', async () => {
    const t = await seedTenant('delegate', { googleSub: 'sub-delegate' });
    const orig = gscService.revokeConnectionGrant;
    const calls = [];
    gscService.revokeConnectionGrant = async (orgId, conn) => {
      calls.push({ orgId: String(orgId), googleSub: conn.googleSub, googleEmail: conn.googleEmail, hasToken: !!conn.refreshToken });
      return { revoked: true };
    };
    try {
      const counts = await gscPurge.deleteOrgGscData(t.orgId);
      assert.equal(counts.gscGrantRevoked, true);
    } finally {
      gscService.revokeConnectionGrant = orig;
    }
    assert.deepEqual(calls, [{ orgId: String(t.orgId), googleSub: 'sub-delegate', googleEmail: 'delegate@gmail.test', hasToken: true }]);
    assert.equal(await GscConnection.countDocuments({ organizationId: t.orgId }), 0);
  });

  test('a disconnected org (preference row kept, no token) has nothing to revoke', async () => {
    const t = await seedTenant('discon');
    await GscConnection.updateOne({ organizationId: t.orgId }, { $unset: { refreshToken: 1, accessToken: 1 } });
    const counts = await gscPurge.deleteOrgGscData(t.orgId);
    assert.equal(counts.gscGrantRevoked, true);
    assert.deepEqual(google.revoked, []);
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
  });

  test('Google refusing the revoke is reported, and the rows still go', async () => {
    const t = await seedTenant('googlefail');
    const orig = FakeOAuth2.prototype.revokeToken;
    FakeOAuth2.prototype.revokeToken = async () => { throw new Error('invalid_token'); };
    try {
      const counts = await gscPurge.deleteOrgGscData(t.orgId);
      assert.equal(counts.gscGrantRevoked, false);
      assert.equal(counts.errors, undefined);
    } finally {
      FakeOAuth2.prototype.revokeToken = orig;
    }
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
  });

  test('a workspace moved away before the fix keeps its own rows when the old org is deleted', async () => {
    const oldOrg = await seedTenant('oldorg');
    const newOrg = await seedTenant('neworg');
    // pre-fix move: workspace now in newOrg, its site still on oldOrg
    await Workspace.updateOne({ _id: oldOrg.ws._id }, { $set: { organizationId: newOrg.orgId } });
    await gscPurge.deleteOrgGscData(oldOrg.orgId);
    assert.equal(await Site.countDocuments({ organizationId: oldOrg.orgId }), 0, 'nothing left on the old org');
    assert.equal(await GscConnection.countDocuments({ organizationId: oldOrg.orgId }), 0);
    assert.equal(await Opportunity.countDocuments({ workspaceId: oldOrg.ws._id }), 1, 'rows of the moved workspace stay');
    assert.equal(await ContentOutcome.countDocuments({ workspaceId: oldOrg.ws._id }), 1);
    // R4-7: the moved workspace's site and period rows are re-homed, not deleted
    const moved = await Site.findById(oldOrg.site._id).lean();
    assert.ok(moved, 'site of the moved workspace kept');
    assert.equal(String(moved.organizationId), String(newOrg.orgId));
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: oldOrg.ws._id, organizationId: newOrg.orgId }), 2);
    assert.deepEqual(await residue(newOrg.orgId, newOrg.ws._id), { sites: 2, conns: 1, periodRows: 4, opportunities: 1, outcomes: 1 });
  });

  test('a failing revoke never blocks the deletion', async () => {
    const t = await seedTenant('revokefail');
    const orig = gscService.revokeConnectionGrant;
    gscService.revokeConnectionGrant = async () => { throw new Error('google down'); };
    try {
      const counts = await gscPurge.deleteOrgGscData(t.orgId);
      assert.equal(counts.gscGrantRevoked, false);
    } finally {
      gscService.revokeConnectionGrant = orig;
    }
    assert.deepEqual(await residue(t.orgId, t.ws._id), NOTHING_LEFT);
  });

  // Decision 7: another org on the same Google account keeps working. The
  // rule lives in gscService.revokeConnectionGrant (BE-B).
  test('deleting one of two orgs that share a Google account does not revoke at Google', async () => {
      const a = await seedTenant('sharea', { refreshToken: 'rt-shared-a', googleSub: 'sub-shared' });
      const b = await seedTenant('shareb', { refreshToken: 'rt-shared-b', googleSub: 'sub-shared' });
      await gscPurge.deleteOrgGscData(a.orgId);
      assert.deepEqual(google.revoked, [], 'org B still uses this Google account');
      await gscPurge.deleteOrgGscData(b.orgId);
      assert.deepEqual(google.revoked, ['rt-shared-b'], 'the last org revokes');
    });

  test('legacy connections without googleSub are matched by email (any case)', async () => {
    const a = await seedTenant('mail-a', { refreshToken: 'rt-mail-a' });
    const b = await seedTenant('mail-b', { refreshToken: 'rt-mail-b' });
    await GscConnection.updateOne({ organizationId: a.orgId }, { $set: { googleEmail: 'Owner@Agency.test' } });
    await GscConnection.updateOne({ organizationId: b.orgId }, { $set: { googleEmail: 'owner@agency.test' } });
    const counts = await deletionService.deleteOrgData(a.orgId);
    assert.equal(counts.gscGrantRevoked, true);
    assert.deepEqual(google.revoked, [], 'org B still uses this Google account');
    assert.equal(await GscConnection.countDocuments({ organizationId: a.orgId }), 0);
    assert.equal(await GscConnection.countDocuments({ organizationId: b.orgId }), 1);
  });
});

// ─── C3: storage opt-out purge ────────────────────────────────────────────

describe('C3 purge helpers strip every stored GSC metric', () => {
  test('purgeOrgGscData blanks metrics and keeps sites, connection and lifecycle state', async () => {
    const t = await seedTenant('purge');
    const other = await seedTenant('purgeother');
    // a legacy period row without organizationId
    await GscPeriodStat.create({ siteId: t.site._id, workspaceId: t.ws._id, organizationId: null, period: '2026-09', clicks: 9 });

    const counts = await gscPurge.purgeOrgGscData(t.orgId);
    assert.equal(counts.errors, undefined);

    const site = await Site.findById(t.site._id).lean();
    assert.equal(site.snapshotStats, null);
    assert.equal(site.syncError, null);
    assert.equal(site.syncStatus, 'idle');
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: t.ws._id }), 0, 'legacy row too');
    assert.equal(await GscConnection.countDocuments({ organizationId: t.orgId }), 1);

    const opp = await Opportunity.findOne({ workspaceId: t.ws._id }).lean();
    assert.equal(opp.status, 'applied', 'lifecycle state kept');
    assert.deepEqual(opp.metrics, { position: null, impressions: null, clicks: null, opportunity: null, potentialClicks: null });

    const outcome = await ContentOutcome.findOne({ workspaceId: t.ws._id }).lean();
    assert.equal(outcome.overallScore, 71, 'content score kept');
    assert.equal(outcome.gscPosition, null);
    assert.equal(outcome.gscClicks, null);
    assert.equal(outcome.gscImpressions, null);

    const content = await Content.collection.findOne({ workspaceId: t.ws._id });
    assert.equal(content.strikingSnapshot.positionAtStart, null);

    // the other org is untouched
    const kept = await Site.findById(other.site._id).lean();
    assert.equal(kept.snapshotStats.clicks, 120);
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: other.orgId }), 2);
    assert.equal((await Opportunity.findOne({ workspaceId: other.ws._id }).lean()).metrics.position, 14);
    assert.equal((await ContentOutcome.findOne({ workspaceId: other.ws._id }).lean()).gscClicks, 5);
  });

  test('purgeWorkspaceGscData touches only that workspace', async () => {
    const t = await seedTenant('wspurge');
    const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.userId, organizationId: t.orgId, name: 'Second' });
    const site2 = await seedSite(t.orgId, ws2._id, 'https://second-purge.example/');
    await gscPurge.purgeWorkspaceGscData(t.ws._id);
    assert.equal((await Site.findById(t.site._id).lean()).snapshotStats, null);
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: t.ws._id }), 0);
    assert.equal((await ContentOutcome.findOne({ workspaceId: t.ws._id }).lean()).gscClicks, null);
    assert.equal((await Site.findById(site2._id).lean()).snapshotStats.clicks, 120);
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: ws2._id }), 2);
    assert.equal((await ContentOutcome.findOne({ workspaceId: ws2._id }).lean()).gscClicks, 5);
  });

  test('a failing step still runs the others, then throws GSC_PURGE_FAILED', async () => {
    const t = await seedTenant('purgefail');
    const orig = Opportunity.updateMany;
    Opportunity.updateMany = async () => { throw new Error('boom'); };
    let thrown = null;
    try {
      await gscPurge.purgeOrgGscData(t.orgId);
    } catch (err) {
      thrown = err;
    } finally {
      Opportunity.updateMany = orig;
    }
    assert.equal(thrown?.code, 'GSC_PURGE_FAILED');
    assert.equal(thrown.counts.errors.opportunitiesBlanked, 'boom');
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal((await ContentOutcome.findOne({ workspaceId: t.ws._id }).lean()).gscClicks, null);
  });
});

// ─── N2: workspace move ───────────────────────────────────────────────────

describe('N2 moving a workspace moves its sites and locks what the target cannot read', () => {
  async function move(t, target) {
    const res = fakeRes();
    await workspaceController.moveWorkspace({
      params: { workspaceId: String(t.ws._id) }, body: { targetOrgId: String(target.orgId) },
      user: { userId: t.userId, email: t.user.email },
    }, res);
    return res;
  }

  /** A second org owned by the same user (move requires owning both). */
  async function seedTargetOrg(owner, tag, { connected = true, persistData = true } = {}) {
    const n = counter++;
    const org = await Organization.create({ name: `Target ${tag}`, slug: `target-${tag}-${n}`, ownerId: owner.userId });
    if (connected) {
      await GscConnection.create({
        organizationId: org._id, googleEmail: `${tag}@gmail.test`,
        accessToken: GscConnection.encrypt(`at-${tag}`), refreshToken: GscConnection.encrypt(`rt-${tag}`),
        persistData,
      });
    }
    return { org, orgId: org._id, refreshToken: `rt-${tag}` };
  }

  test('target account has one of the two properties: that one unlocked, the other locked', async () => {
    const t = await seedTenant('mover', { property: 'https://kept.example/' });
    const siteB = await seedSite(t.orgId, t.ws._id, 'sc-domain:lost.example');
    const target = await seedTargetOrg(t, 'tgt');
    google.propertiesByToken[target.refreshToken] = [
      { siteUrl: 'https://KEPT.example/', permissionLevel: 'siteOwner' }, // case differs: same property
      { siteUrl: 'sc-domain:lost.example', permissionLevel: 'siteUnverifiedUser' }, // not usable
    ];

    const res = await move(t, target);
    assert.equal(res.statusCode, 200);
    assert.equal(String(res.body.workspace.organizationId), String(target.orgId));

    const a = await Site.findById(t.site._id).lean();
    const b = await Site.findById(siteB._id).lean();
    assert.equal(String(a.organizationId), String(target.orgId));
    assert.equal(String(b.organizationId), String(target.orgId));
    assert.equal(a.locked, false);
    assert.equal(b.locked, true);
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: t.ws._id, organizationId: target.orgId }), 4);
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(a.snapshotStats.clicks, 120, 'stored data kept when the target stores data');
  });

  test('target org not connected: every moved site is locked', async () => {
    const t = await seedTenant('mover2');
    const target = await seedTargetOrg(t, 'tgt2', { connected: false });
    const res = await move(t, target);
    assert.equal(res.statusCode, 200);
    const s = await Site.findById(t.site._id).lean();
    assert.equal(String(s.organizationId), String(target.orgId));
    assert.equal(s.locked, true);
  });

  test('target org stores no GSC data: moved data is purged', async () => {
    const t = await seedTenant('mover3');
    const target = await seedTargetOrg(t, 'tgt3', { persistData: false });
    google.propertiesByToken[target.refreshToken] = [{ siteUrl: t.site.gscPropertyId, permissionLevel: 'siteOwner' }];
    const res = await move(t, target);
    assert.equal(res.statusCode, 200);
    const s = await Site.findById(t.site._id).lean();
    assert.equal(s.locked, false);
    assert.equal(s.snapshotStats, null);
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: t.ws._id }), 0);
    assert.equal((await Opportunity.findOne({ workspaceId: t.ws._id }).lean()).metrics.clicks, null);
  });

  test('the property is already added in the target org: 409 SITE_EXISTS and nothing moves', async () => {
    const t = await seedTenant('mover4', { property: 'https://dup.example/' });
    const target = await seedTargetOrg(t, 'tgt4');
    const targetWs = await Workspace.create({ workspaceNumber: counter++, userId: t.userId, organizationId: target.orgId, name: 'T' });
    await Site.create({ organizationId: target.orgId, workspaceId: targetWs._id, url: 'https://dup.example/', gscPropertyId: 'https://DUP.example/' });

    const res = await move(t, target);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'SITE_EXISTS');
    assert.ok(!/[–—]/.test(res.body.error), 'no dashes in copy');
    const ws = await Workspace.findById(t.ws._id).lean();
    assert.equal(String(ws.organizationId), String(t.orgId), 'workspace stays');
    assert.equal(String((await Site.findById(t.site._id).lean()).organizationId), String(t.orgId), 'site stays');
  });
});

// ─── L1 follow-up: orphans left by deletions made before the fix ───────────

describe('cleanupOrphanGscData', () => {
  test('dry run reports, apply revokes and deletes orphans only', async () => {
    const live = await seedTenant('alive');
    const dead = await seedTenant('ghost', { refreshToken: 'rt-ghost' });
    // the pre-fix account delete: org and workspace gone, GSC rows left behind
    await Workspace.deleteOne({ _id: dead.ws._id });
    await Organization.deleteOne({ _id: dead.orgId });

    const dry = await gscPurge.cleanupOrphanGscData();
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.deadOrgs, [String(dead.orgId)]);
    assert.deepEqual(dry.deadWorkspaces, [String(dead.ws._id)]);
    assert.equal(await Site.countDocuments({ organizationId: dead.orgId }), 1, 'dry run deletes nothing');
    assert.equal(google.revoked.length, 0);

    const applied = await gscPurge.cleanupOrphanGscData({ dryRun: false });
    assert.equal(applied.dryRun, false);
    assert.deepEqual(await residue(dead.orgId, dead.ws._id), NOTHING_LEFT);
    assert.deepEqual(google.revoked, ['rt-ghost']);
    assert.deepEqual(await residue(live.orgId, live.ws._id), { sites: 1, conns: 1, periodRows: 2, opportunities: 1, outcomes: 1 });
  });

  test('finishes a workspace move made before the fix, even when the old org is gone', async () => {
    const t = await seedTenant('premove', { property: 'https://readable.example/' });
    const siteB = await seedSite(t.orgId, t.ws._id, 'sc-domain:unreadable.example');
    const n = counter++;
    const target = await Organization.create({ name: 'Target premove', slug: `target-premove-${n}`, ownerId: t.userId });
    await GscConnection.create({
      organizationId: target._id, googleEmail: 'target-premove@gmail.test',
      refreshToken: GscConnection.encrypt('rt-target-premove'), persistData: true,
    });
    google.propertiesByToken['rt-target-premove'] = [{ siteUrl: 'https://readable.example/', permissionLevel: 'siteFullUser' }];
    // the pre-fix move, then the old org deleted before the fix too
    await Workspace.updateOne({ _id: t.ws._id }, { $set: { organizationId: target._id } });
    await Organization.deleteOne({ _id: t.orgId });

    // a clash: another workspace whose property is already in its org
    const clash = await seedTenant('clash', { property: 'https://clash.example/' });
    const clashTarget = await seedTenant('clashtarget', { property: 'https://CLASH.example/' });
    await Workspace.updateOne({ _id: clash.ws._id }, { $set: { organizationId: clashTarget.orgId } });

    const dry = await gscPurge.cleanupOrphanGscData();
    const pending = Object.fromEntries(dry.movedWorkspaces.map((m) => [m.workspaceId, m]));
    assert.equal(pending[String(t.ws._id)].sites, 2);
    assert.equal(pending[String(t.ws._id)].status, 'pending');
    assert.equal(String((await Site.findById(t.site._id).lean()).organizationId), String(t.orgId), 'dry run moves nothing');

    const applied = await gscPurge.cleanupOrphanGscData({ dryRun: false });
    const status = Object.fromEntries(applied.movedWorkspaces.map((m) => [m.workspaceId, m.status]));
    assert.equal(status[String(t.ws._id)], 'moved');
    assert.equal(status[String(clash.ws._id)], 'conflict');

    const a = await Site.findById(t.site._id).lean();
    const b = await Site.findById(siteB._id).lean();
    assert.equal(String(a.organizationId), String(target._id), 'kept, not deleted with the old org');
    assert.equal(a.locked, false);
    assert.equal(String(b.organizationId), String(target._id));
    assert.equal(b.locked, true, 'the target account cannot read it');
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: t.ws._id, organizationId: target._id }), 4);
    assert.equal(await Opportunity.countDocuments({ workspaceId: t.ws._id }), 2, 'the live workspace keeps its rows');
    assert.equal(String((await Site.findById(clash.site._id).lean()).organizationId), String(clash.orgId), 'conflict left as is');
  });
});

// ─── round 4 ──────────────────────────────────────────────────────────────

describe('R4-6 the GSC purge does not move updatedAt', () => {
  const OLD = new Date('2026-01-01T00:00:00Z');
  async function ageRows(wsId) {
    await Content.collection.updateMany({ workspaceId: wsId }, { $set: { updatedAt: OLD } });
    await Opportunity.collection.updateMany({ workspaceId: wsId }, { $set: { updatedAt: OLD } });
    await ContentOutcome.collection.updateMany({ workspaceId: wsId }, { $set: { updatedAt: OLD } });
    await Site.collection.updateMany({ workspaceId: wsId }, { $set: { updatedAt: OLD } });
  }
  async function assertAged(wsId) {
    const content = await Content.collection.findOne({ workspaceId: wsId });
    assert.equal(content.strikingSnapshot.positionAtStart, null, 'start position blanked');
    assert.equal(content.updatedAt.toISOString(), OLD.toISOString(), 'article "last edited" unchanged');
    const opp = await Opportunity.collection.findOne({ workspaceId: wsId });
    assert.equal(opp.metrics.position, null);
    assert.equal(opp.updatedAt.toISOString(), OLD.toISOString());
    const outcome = await ContentOutcome.collection.findOne({ workspaceId: wsId });
    assert.equal(outcome.gscPosition, null);
    assert.equal(outcome.updatedAt.toISOString(), OLD.toISOString());
    const site = await Site.collection.findOne({ workspaceId: wsId });
    assert.equal(site.snapshotStats, null);
    assert.equal(site.updatedAt.toISOString(), OLD.toISOString());
  }

  test('purgeOrgGscData', async () => {
    const t = await seedTenant('r46org');
    await ageRows(t.ws._id);
    await gscPurge.purgeOrgGscData(t.orgId);
    await assertAged(t.ws._id);
  });

  test('purgeWorkspaceGscData', async () => {
    const t = await seedTenant('r46ws');
    await ageRows(t.ws._id);
    await gscPurge.purgeWorkspaceGscData(t.ws._id);
    await assertAged(t.ws._id);
  });
});

describe('R4-7 org deletion keeps the sites of workspaces moved to another org', () => {
  const organizationController = require('../src/controllers/organizationController');
  const admin = { userId: new ObjectId(), email: 'admin-r47@belife.test' };

  /** Org A with no workspace left: its workspace was moved to org B before the
   *  N2 fix, so the site and period rows still say org A. */
  async function seedMovedAway(tag, { targetProperty } = {}) {
    const a = await seedTenant(`${tag}a`);
    const b = await seedTenant(`${tag}b`, targetProperty ? { property: targetProperty } : {});
    await Workspace.updateOne({ _id: a.ws._id }, { $set: { organizationId: b.orgId } });
    return { a, b };
  }

  async function assertRehomed(a, b) {
    const site = await Site.findById(a.site._id).lean();
    assert.ok(site, 'site of the moved workspace kept');
    assert.equal(String(site.organizationId), String(b.orgId), 're-homed to the workspace org');
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: a.ws._id, organizationId: b.orgId }), 2,
      'monthly history kept and re-homed');
    assert.equal(await Site.countDocuments({ organizationId: a.orgId }), 0);
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: a.orgId }), 0);
    assert.deepEqual(await residue(b.orgId, b.ws._id), { sites: 2, conns: 1, periodRows: 4, opportunities: 1, outcomes: 1 });
  }

  test('owner deletes the empty org: moved workspace keeps its site and history', async () => {
    const { a, b } = await seedMovedAway('r47own');
    const res = fakeRes();
    await organizationController.deleteOrganization(
      { params: { orgId: String(a.orgId), id: String(a.orgId) }, user: { userId: a.userId, _id: a.userId } }, res,
    );
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await Organization.countDocuments({ _id: a.orgId }), 0);
    await assertRehomed(a, b);
  });

  test('admin deletes the org: same', async () => {
    const { a, b } = await seedMovedAway('r47adm');
    const res = fakeRes();
    await adminController.adminDeleteOrganization({ params: { orgId: String(a.orgId) }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    await assertRehomed(a, b);
  });

  test('erasure (deletionService.deleteOrgData): same', async () => {
    const { a, b } = await seedMovedAway('r47era');
    await deletionService.deleteOrgData(a.orgId, {});
    await assertRehomed(a, b);
  });

  test('property already added in the new org: rows kept as they are, not deleted', async () => {
    const { a, b } = await seedMovedAway('r47dup', { targetProperty: 'https://r47dupa.example/' });
    const counts = await gscPurge.deleteOrgGscData(a.orgId);
    assert.equal(counts.workspacesKept, 1);
    const site = await Site.findById(a.site._id).lean();
    assert.ok(site, 'conflicting site kept for the cleanup report');
    assert.equal(String(site.organizationId), String(a.orgId));
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: a.ws._id }), 2);
    assert.equal(await Site.countDocuments({ organizationId: b.orgId }), 1, 'new org untouched');
  });

  test('rows whose workspace is gone, or has no org, are still deleted', async () => {
    const t = await seedTenant('r47gone');
    const goneWs = new ObjectId();
    await seedSite(t.orgId, goneWs, 'https://r47gone-orphan.example/');
    const n = counter++;
    const personalWs = await Workspace.create({ workspaceNumber: n, userId: t.userId, organizationId: null, name: 'legacy' });
    await seedSite(t.orgId, personalWs._id, 'https://r47gone-legacy.example/');
    const counts = await gscPurge.deleteOrgGscData(t.orgId);
    assert.equal(counts.workspacesRehomed || 0, 0);
    assert.equal(await Site.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: t.orgId }), 0);
  });

  test('cleanupOrphanGscData: a dead org keeps a conflicting moved site', async () => {
    const { a, b } = await seedMovedAway('r47cln', { targetProperty: 'https://r47clna.example/' });
    await Organization.deleteOne({ _id: a.orgId });
    const applied = await gscPurge.cleanupOrphanGscData({ dryRun: false });
    const status = Object.fromEntries(applied.movedWorkspaces.map((m) => [m.workspaceId, m.status]));
    assert.equal(status[String(a.ws._id)], 'conflict');
    assert.ok(await Site.findById(a.site._id).lean(), 'not deleted with the dead org');
    assert.equal(await GscConnection.countDocuments({ organizationId: a.orgId }), 0, 'dead org connection still removed');
    assert.equal(await Site.countDocuments({ organizationId: b.orgId }), 1);
  });
});
