/**
 * wl-fix erasure safety: LIFE-4 (moved workspaces survive the source org's
 * erasure), LIFE-13 (a failed Stripe cancel keeps the row and blocks the
 * certificate; a partial purge is retried), LIFE-16 (manual erasure removes
 * stored files, the purge does not).
 *
 * In-memory Mongo; Stripe, Cloudflare, C3/C4/C5 and B2 stubbed.
 *   node --test tests/deletionSafety.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const ReportShare = require('../src/models/ReportShare');
const ReportSchedule = require('../src/models/ReportSchedule');
const ClientSubscription = require('../src/models/ClientSubscription');
const Sitemap = require('../src/models/Sitemap');
const Content = require('../src/models/Content');

const deletion = require('../src/services/deletionService');
const stripeService = require('../src/services/stripeService');
const cloudflareService = require('../src/services/cloudflareService');
const clientBilling = require('../src/services/clientBilling');
const domainService = require('../src/services/domainService');
const emailIdentityService = require('../src/services/emailIdentityService');
const brandService = require('../src/services/brandService');
const auditService = require('../src/services/auditService');
const flagService = require('../src/services/flagService');
const imageStorage = require('../src/services/imageStorage');
const tierService = require('../src/services/tierService');

const { ObjectId } = mongoose.Types;
const FUTURE = new Date(Date.now() + 7 * 86400000);

let calls;
let cancelImpl;
const orig = {};

before(async () => { await connect(); });
after(async () => { await disconnect(); });

beforeEach(async () => {
  await clear();
  calls = { cancels: [], audits: [], prefixes: [] };
  cancelImpl = async () => ({});
  Object.assign(orig, {
    stripe: stripeService.stripe, opts: stripeService.connectedAccountOptions, cf: cloudflareService.isConfigured,
    cancelForWorkspace: clientBilling.cancelForWorkspace, teardownOrg: clientBilling.teardownOrg,
    removeAllForOrg: domainService.removeAllForOrg, clearDomainCache: domainService.clearDomainCache,
    removeEmailDomainForOrg: emailIdentityService.removeEmailDomainForOrg, clearBrandCache: brandService.clearBrandCache,
    record: auditService.record, flag: flagService.isFlagLive, b2on: imageStorage.isEnabled, b2del: imageStorage.deleteAllWithPrefix,
    tier: tierService.getOrgTierConfig,
  });
  stripeService.stripe = { subscriptions: { cancel: async (id, o) => { calls.cancels.push(id); return cancelImpl(id, o); } } };
  stripeService.connectedAccountOptions = (acct) => ({ stripeAccount: acct });
  cloudflareService.isConfigured = () => false;
  // Behaves like C5: cancels the workspace's live subs on Stripe (through the
  // stubbed client) and detaches them; a failed cancel stays live in `errors`.
  clientBilling.cancelForWorkspace = async (workspaceId) => {
    const out = { canceled: false, errors: [] };
    const subs = await ClientSubscription.find({ workspaceId, status: { $in: clientBilling.LIVE_STATUSES } }).lean();
    for (const cs of subs) {
      try {
        calls.cancels.push(cs.stripeSubscriptionId);
        await cancelImpl(cs.stripeSubscriptionId, { stripeAccount: cs.connectedAccountId }).catch((err) => {
          if (err.code !== 'resource_missing' && err.statusCode !== 404) throw err; // already gone = done
        });
        await ClientSubscription.updateOne({ _id: cs._id }, { $set: { status: 'detached' } });
        out.canceled = true;
      } catch (err) {
        out.errors.push(`${cs.stripeSubscriptionId}: ${err.message}`);
      }
    }
    return out;
  };
  clientBilling.teardownOrg = async () => {};
  domainService.removeAllForOrg = async () => ({ removed: 0, errors: [] });
  domainService.clearDomainCache = () => {};
  emailIdentityService.removeEmailDomainForOrg = async () => {};
  brandService.clearBrandCache = () => {};
  auditService.record = (e) => { calls.audits.push(e); };
  flagService.isFlagLive = async () => true;
  imageStorage.isEnabled = () => true;
  imageStorage.deleteAllWithPrefix = async (p) => { calls.prefixes.push(p); return 2; };
  tierService.getOrgTierConfig = async () => ({ config: {}, tier: 'free' });
});

afterEach(() => {
  stripeService.stripe = orig.stripe; stripeService.connectedAccountOptions = orig.opts; cloudflareService.isConfigured = orig.cf;
  clientBilling.cancelForWorkspace = orig.cancelForWorkspace; clientBilling.teardownOrg = orig.teardownOrg;
  domainService.removeAllForOrg = orig.removeAllForOrg; domainService.clearDomainCache = orig.clearDomainCache;
  emailIdentityService.removeEmailDomainForOrg = orig.removeEmailDomainForOrg; brandService.clearBrandCache = orig.clearBrandCache;
  auditService.record = orig.record; flagService.isFlagLive = orig.flag;
  imageStorage.isEnabled = orig.b2on; imageStorage.deleteAllWithPrefix = orig.b2del;
  tierService.getOrgTierConfig = orig.tier;
});

let n = 0;
async function seedOrg(extra = {}) {
  n++;
  const ownerId = new ObjectId();
  const org = await Organization.create({ name: `Org ${n}`, slug: `o-${n}`, ownerId, isPersonal: false, stripeConnectAccountId: 'acct_1', ...extra });
  const ws = await Workspace.create({ workspaceNumber: 200 + n, userId: ownerId, organizationId: org._id, name: `W ${n}` });
  return { orgId: org._id, ownerId, wsId: ws._id };
}

async function seedRows(wsId, orgId) {
  await ReportShare.collection.insertOne({ reportId: new ObjectId(), workspaceId: wsId, organizationId: orgId, tokenHash: `t-${wsId}`, expiresAt: FUTURE });
  await ReportSchedule.collection.insertOne({ workspaceId: wsId, organizationId: orgId, enabled: true });
  await WorkspaceMember.collection.insertOne({ workspaceId: wsId, organizationId: orgId, userId: new ObjectId(), email: 'c@x.test', role: 'client' });
  await ClientSubscription.collection.insertOne({ workspaceId: wsId, organizationId: orgId, status: 'active', stripeSubscriptionId: `sub_${wsId}`, connectedAccountId: 'acct_1' });
  await Sitemap.collection.insertOne({ workspaceId: wsId, organizationId: orgId, url: 'https://x.test/sitemap.xml' });
}

describe('LIFE-4: erasing an org never touches a workspace that moved away', () => {
  it('keeps the moved workspace\'s links, schedule, grants, client sub and sitemaps', async () => {
    const a = await seedOrg();
    const b = await seedOrg();
    const moved = await Workspace.create({ workspaceNumber: 900, userId: a.ownerId, organizationId: a.orgId, name: 'Moved' });
    await seedRows(moved._id, a.orgId); // rows stamped with A
    await seedRows(a.wsId, a.orgId);
    await Workspace.updateOne({ _id: moved._id }, { $set: { organizationId: b.orgId } }); // moved to B

    const counts = await deletion.deleteOrgData(a.orgId);
    assert.equal(counts.errorCount || 0, 0, JSON.stringify(counts.errors));
    assert.equal(await Organization.countDocuments({ _id: a.orgId }), 0);
    for (const Model of [ReportShare, ReportSchedule, WorkspaceMember, ClientSubscription, Sitemap]) {
      assert.equal(await Model.countDocuments({ workspaceId: moved._id }), 1, `${Model.modelName} of the moved workspace kept`);
      assert.equal(await Model.countDocuments({ workspaceId: a.wsId }), 0, `${Model.modelName} of A's own workspace erased`);
    }
    assert.ok(!calls.cancels.includes(`sub_${moved._id}`), 'the moved workspace\'s client sub is not cancelled');
    assert.ok(calls.cancels.includes(`sub_${a.wsId}`));
  });
});

describe('LIFE-13: a failed Stripe cancel is an error', () => {
  it('keeps the ClientSubscription row and the workspace, and reports the failure', async () => {
    const a = await seedOrg();
    await seedRows(a.wsId, a.orgId);
    await Content.collection.insertOne({ workspaceId: a.wsId, userId: a.ownerId, title: 'x' });
    cancelImpl = async () => { const e = new Error('Stripe 503'); e.statusCode = 503; throw e; };

    const counts = await deletion.deleteWorkspaceData(a.wsId);
    assert.match(counts.errors.clientSubCancel, /Stripe 503/);
    assert.equal(await ClientSubscription.countDocuments({ workspaceId: a.wsId }), 1, 'the retry handle is kept');
    assert.equal(await Workspace.countDocuments({ _id: a.wsId }), 1, 'the workspace row is kept for the retry');
    assert.equal(await Content.countDocuments({ workspaceId: a.wsId }), 0, 'everything else is erased');
    assert.equal(counts.workspacesKept, 1);
  });

  it('an already-gone sub (404) counts as cancelled', async () => {
    const a = await seedOrg();
    await seedRows(a.wsId, a.orgId);
    cancelImpl = async () => { const e = new Error('No such subscription'); e.code = 'resource_missing'; throw e; };
    const counts = await deletion.deleteWorkspaceData(a.wsId);
    assert.equal(counts.errorCount || 0, 0);
    assert.equal(await ClientSubscription.countDocuments({ workspaceId: a.wsId }), 0);
    assert.equal(await Workspace.countDocuments({ _id: a.wsId }), 0);
  });

  it('org erasure keeps the Organization row while anything failed', async () => {
    const a = await seedOrg();
    await seedRows(a.wsId, a.orgId);
    cancelImpl = async () => { throw new Error('network'); };
    const counts = await deletion.deleteOrgData(a.orgId);
    assert.equal(counts.organizationKept, true);
    assert.equal(await Organization.countDocuments({ _id: a.orgId }), 1);
  });

  it('a partial retention purge goes back to suspended with purgeAt kept, and audits it', async () => {
    const due = new Date(Date.now() - 1000);
    const a = await seedOrg({ lifecycleStatus: 'suspended', purgeAt: due });
    await Workspace.updateOne({ _id: a.wsId }, { $set: { clientProvisionedSubId: 'cs_1' } });
    await seedRows(a.wsId, a.orgId);
    cancelImpl = async () => { throw new Error('network'); };

    const r = await deletion.runDuePurges(new Date());
    assert.equal(r.purged, 0);
    const org = await Organization.findById(a.orgId).lean();
    assert.equal(org.lifecycleStatus, 'suspended');
    assert.equal(org.purgeAt.getTime(), due.getTime(), 'purgeAt kept: the next run retries');
    assert.ok(!org.purgedAt);
    assert.ok(calls.audits.some((e) => e.action === 'lifecycle.purge_incomplete'));
    assert.deepEqual(calls.prefixes, [], 'the automatic purge never deletes stored files');
  });
});

describe('R2-11: the retention purge keeps the agency\'s domains', () => {
  it('a complete purge erases client data but never calls removeAllForOrg or deletes Domain rows', async () => {
    const Domain = require('../src/models/Domain');
    const due = new Date(Date.now() - 1000);
    const a = await seedOrg({ lifecycleStatus: 'suspended', purgeAt: due });
    await Workspace.updateOne({ _id: a.wsId }, { $set: { clientProvisionedSubId: 'cs_1' } });
    await seedRows(a.wsId, a.orgId);
    await Domain.collection.insertOne({ organizationId: a.orgId, hostname: 'reports.client.test', status: 'suspended', cloudflareId: 'cf_1' });
    let removeAllCalls = 0;
    domainService.removeAllForOrg = async () => { removeAllCalls++; return { removed: 0, errors: [] }; };

    const r = await deletion.runDuePurges(new Date());
    assert.equal(r.purged, 1);
    assert.equal(await Workspace.countDocuments({ _id: a.wsId }), 0, 'client workspace erased');
    assert.ok((await Organization.findById(a.orgId).lean()).purgedAt);
    // Restore after a purge re-activates these (D5), so the purge keeps them.
    assert.equal(removeAllCalls, 0);
    assert.equal(await Domain.countDocuments({ organizationId: a.orgId }), 1);
  });
});

describe('LIFE-16: manual erasure removes stored files', () => {
  it('deletes the workspace image and brand-voice prefixes when asked', async () => {
    const a = await seedOrg();
    const counts = await deletion.deleteWorkspaceData(a.wsId, {}, { deleteFiles: true });
    assert.deepEqual(calls.prefixes, [`images/${a.wsId}/`, `brand-voice/${a.wsId}/`]);
    assert.equal(counts.storedFiles, 4);
  });
});
