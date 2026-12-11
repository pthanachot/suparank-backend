/**
 * wl-fix admin paths: ORG-6 (admin delete user keeps other orgs' data), D20
 * (admin org delete runs the shared teardown), BIL-18 / LIFE-5 (plan override
 * and reset re-evaluate locks and the lifecycle).
 *
 * In-memory Mongo; C3/C4/C5 stubbed.
 *   node --test tests/adminLifecycleWlFix.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'cd'.repeat(32);
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const BrandVoice = require('../src/models/BrandVoice');
const ReportShare = require('../src/models/ReportShare');
const Subscription = require('../src/models/Subscription');

const adminController = require('../src/controllers/adminController');
const auditService = require('../src/services/auditService');
const adminAuditService = require('../src/services/adminAuditService');
const clientBilling = require('../src/services/clientBilling');
const domainService = require('../src/services/domainService');
const emailIdentityService = require('../src/services/emailIdentityService');
const downgradeService = require('../src/services/downgradeService');
const lifecycleService = require('../src/services/lifecycleService');
const tierService = require('../src/services/tierService');

const { ObjectId } = mongoose.Types;

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

const admin = { userId: new ObjectId(), email: 'ops@platform.test' };
const orig = {};
let calls;

before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  calls = { removeAllForOrg: [], locks: [], reconcile: [] };
  Object.assign(orig, {
    record: auditService.record, fromReq: auditService.fromReq, adminFromReq: adminAuditService.fromReq,
    cancelForWorkspace: clientBilling.cancelForWorkspace, teardownOrg: clientBilling.teardownOrg,
    removeAllForOrg: domainService.removeAllForOrg, removeEmailDomainForOrg: emailIdentityService.removeEmailDomainForOrg,
    locks: downgradeService.applyLocksForOrg, reconcile: lifecycleService.reconcile, tier: tierService.getOrgTierConfig,
  });
  auditService.record = () => {};
  auditService.fromReq = () => {};
  adminAuditService.fromReq = () => {};
  clientBilling.cancelForWorkspace = async () => ({ canceled: false });
  clientBilling.teardownOrg = async () => {};
  domainService.removeAllForOrg = async (id) => { calls.removeAllForOrg.push(String(id)); return { removed: 0, errors: [] }; };
  emailIdentityService.removeEmailDomainForOrg = async () => {};
  downgradeService.applyLocksForOrg = async (id) => { calls.locks.push(String(id)); };
  lifecycleService.reconcile = async (id) => { calls.reconcile.push(String(id)); };
  tierService.getOrgTierConfig = async () => ({ config: { maxWorkspaces: null }, tier: 'test' });
});
afterEach(() => {
  auditService.record = orig.record; auditService.fromReq = orig.fromReq; adminAuditService.fromReq = orig.adminFromReq;
  clientBilling.cancelForWorkspace = orig.cancelForWorkspace; clientBilling.teardownOrg = orig.teardownOrg;
  domainService.removeAllForOrg = orig.removeAllForOrg; emailIdentityService.removeEmailDomainForOrg = orig.removeEmailDomainForOrg;
  downgradeService.applyLocksForOrg = orig.locks; lifecycleService.reconcile = orig.reconcile; tierService.getOrgTierConfig = orig.tier;
});

let n = 0;
async function user(email) {
  n++;
  return User.create({ _id: new ObjectId(), userId: 700 + n, email, password: 'x', status: 'active', tokenVersion: 0 });
}

describe('ORG-6: admin delete user', () => {
  it('deletes the user\'s own org but keeps what they made inside another agency', async () => {
    const s = await user('staff@agency.test');
    const v = await user('owner@agency.test');
    const own = await Organization.create({ name: 'Staff home', slug: `h-${n}`, ownerId: s._id, isPersonal: true });
    const ownWs = await Workspace.create({ workspaceNumber: 1, userId: s._id, organizationId: own._id, name: 'Mine' });
    const agency = await Organization.create({ name: 'Agency', slug: `a-${n}`, ownerId: v._id, isPersonal: true });
    await OrgMember.collection.insertOne({ organizationId: agency._id, ownerId: v._id, userId: s._id, role: 'editor', accessScope: 'all', status: 'active' });
    // S created a client workspace inside the agency and wrote content there.
    const clientWs = await Workspace.create({ workspaceNumber: 2, userId: s._id, organizationId: agency._id, name: 'Client X' });
    await Content.collection.insertMany([
      { workspaceId: clientWs._id, userId: s._id, title: 'agency article' },
      { workspaceId: ownWs._id, userId: s._id, title: 'own article' },
    ]);
    await BrandVoice.collection.insertMany([
      { workspace: clientWs._id, createdBy: s._id, name: 'agency voice' },
      { workspace: ownWs._id, createdBy: s._id, name: 'own voice' },
    ]);
    await ReportShare.collection.insertOne({ reportId: new ObjectId(), workspaceId: ownWs._id, organizationId: own._id, tokenHash: 'own-share', expiresAt: new Date(Date.now() + 86400000) });

    const res = fakeRes();
    await adminController.adminDeleteUser({ params: { userId: String(s.userId) }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));

    assert.equal(await Organization.countDocuments({ _id: own._id }), 0);
    assert.deepEqual(calls.removeAllForOrg, [String(own._id)], 'the shared teardown ran for the owned org');
    assert.equal(await ReportShare.countDocuments({ tokenHash: 'own-share' }), 0, 'public link revoked');
    assert.equal(await Workspace.countDocuments({ _id: clientWs._id }), 1, 'the agency keeps its client workspace');
    assert.equal(await Content.countDocuments({ title: 'agency article' }), 1, 'the agency keeps the article');
    assert.equal(await BrandVoice.countDocuments({ name: 'agency voice' }), 1, 'the agency keeps the brand voice');
    assert.equal(await BrandVoice.countDocuments({ name: 'own voice' }), 0);
    assert.equal(await OrgMember.countDocuments({ userId: s._id }), 0);
    assert.equal(await User.countDocuments({ _id: s._id }), 0);
  });

  it('CRT-3: the agency the user belonged to gets the connector departure notice', async () => {
    const s2 = await user('conn@agency.test');
    const v = await user('boss@agency.test');
    const agency = await Organization.create({ name: 'Agency', slug: `ag-${n}`, ownerId: v._id, isPersonal: false });
    await OrgMember.collection.insertOne({ organizationId: agency._id, ownerId: v._id, userId: s2._id, role: 'editor', accessScope: 'all', status: 'active' });
    const connectorDeparture = require('../src/services/connectorDeparture');
    const origNotice = connectorDeparture.noticeConnectorDeparture;
    const seen = [];
    connectorDeparture.noticeConnectorDeparture = async (p) => { seen.push(p); return { notified: false, connectors: [] }; };
    try {
      const res = fakeRes();
      await adminController.adminDeleteUser({ params: { userId: String(s2.userId) }, user: admin }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    } finally {
      connectorDeparture.noticeConnectorDeparture = origNotice;
    }
    assert.equal(seen.length, 1);
    assert.equal(String(seen[0].organizationId), String(agency._id));
    assert.equal(seen[0].reason, 'account_deleted');
    assert.equal(seen[0].email, 'conn@agency.test');
  });

  it('reports how many other people lost access with the owned org', async () => {
    const o = await user('o@t.test');
    const org = await Organization.create({ name: 'Team', slug: `t-${n}`, ownerId: o._id, isPersonal: true });
    await OrgMember.collection.insertMany([
      { organizationId: org._id, ownerId: o._id, userId: new ObjectId(), role: 'editor', accessScope: 'all', status: 'active' },
      { organizationId: org._id, ownerId: o._id, userId: new ObjectId(), role: 'client', accessScope: 'assigned', status: 'active' },
    ]);
    const res = fakeRes();
    await adminController.adminDeleteUser({ params: { userId: String(o.userId) }, user: admin }, res);
    assert.equal(res.body.deleted.ownedOrgOtherMembers, 2);
  });
});

describe('BIL-18: plan override and reset re-evaluate', () => {
  it('override clears the tier cache, re-applies locks and reconciles the lifecycle', async () => {
    const o = await user('comp@t.test');
    const org = await Organization.create({ name: 'Pilot', slug: `p-${n}`, ownerId: o._id, isPersonal: true });
    const res = fakeRes();
    await adminController.overrideOrgPlan({ params: { orgId: String(org._id) }, body: { planId: 'agency-monthly' }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(calls.locks, [String(org._id)]);
    assert.deepEqual(calls.reconcile, [String(org._id)]);
    assert.equal(res.body.reevaluation.tierCacheCleared, true);
    assert.equal(res.body.stripeManaged, false);
  });

  it('reset to free of a comp (no Stripe id) re-applies locks too', async () => {
    const o = await user('reset@t.test');
    const org = await Organization.create({ name: 'Comp', slug: `c-${n}`, ownerId: o._id, isPersonal: true });
    await Subscription.collection.insertOne({ organizationId: org._id, userId: o._id, planId: 'agency-monthly', status: 'active' });
    const res = fakeRes();
    await adminController.resetOrgToFree({ params: { orgId: String(org._id) }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(calls.locks, [String(org._id)]);
    assert.equal(res.body.summary.reevaluation.lifecycleReconciled, true);
  });

  it('BE-BIL: override to free is refused while a Stripe subscription is live (use reset)', async () => {
    const o = await user('live@t.test');
    const org = await Organization.create({ name: 'Live', slug: `l-${n}`, ownerId: o._id, isPersonal: true });
    await Subscription.collection.insertOne({ organizationId: org._id, userId: o._id, planId: 'agency-monthly', status: 'past_due', stripeSubscriptionId: 'sub_live_1' });
    const res = fakeRes();
    await adminController.overrideOrgPlan({ params: { orgId: String(org._id) }, body: { planId: 'free' }, user: admin }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'STRIPE_SUBSCRIPTION_LIVE');
    const sub = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(sub.status, 'past_due', 'nothing changed');
    assert.equal(sub.planId, 'agency-monthly');
    assert.deepEqual(calls.locks, []);
  });

  it('override to free still works for a comp or an already-canceled Stripe sub', async () => {
    const o = await user('gone@t.test');
    const org = await Organization.create({ name: 'Gone', slug: `g-${n}`, ownerId: o._id, isPersonal: true });
    await Subscription.collection.insertOne({ organizationId: org._id, userId: o._id, planId: 'agency-monthly', status: 'canceled', stripeSubscriptionId: 'sub_gone_1' });
    const res = fakeRes();
    await adminController.overrideOrgPlan({ params: { orgId: String(org._id) }, body: { planId: 'free' }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.subscription.status, 'canceled');
  });

  it('override, reset and a manual sub update drop the entitlement caches of that org', async () => {
    const real = tierService.invalidateOrgEntitlement;
    const seen = [];
    tierService.invalidateOrgEntitlement = (id) => { seen.push(String(id)); };
    try {
      const o = await user('ent@t.test');
      const org = await Organization.create({ name: 'Ent', slug: `e-${n}`, ownerId: o._id, isPersonal: true });
      const res1 = fakeRes();
      await adminController.overrideOrgPlan({ params: { orgId: String(org._id) }, body: { planId: 'agency-monthly' }, user: admin }, res1);
      assert.equal(res1.statusCode, 200, JSON.stringify(res1.body));
      assert.deepEqual(seen, [String(org._id)]);

      const sub = await Subscription.findOne({ organizationId: org._id }).lean();
      const res2 = fakeRes();
      await adminController.updateSubscription({ params: { subId: String(sub._id) }, body: { action: 'cancel_immediately' }, user: admin }, res2);
      assert.equal(res2.statusCode, 200, JSON.stringify(res2.body));
      assert.deepEqual(seen, [String(org._id), String(org._id)]);

      const res3 = fakeRes();
      await adminController.resetOrgToFree({ params: { orgId: String(org._id) }, user: admin }, res3);
      assert.equal(res3.statusCode, 200, JSON.stringify(res3.body));
      assert.deepEqual(seen, [String(org._id), String(org._id), String(org._id)]);
    } finally {
      tierService.invalidateOrgEntitlement = real;
    }
  });

  it('a failing step never fails the override', async () => {
    downgradeService.applyLocksForOrg = async () => { throw new Error('boom'); };
    const o = await user('x@t.test');
    const org = await Organization.create({ name: 'X', slug: `x-${n}`, ownerId: o._id, isPersonal: true });
    const res = fakeRes();
    await adminController.overrideOrgPlan({ params: { orgId: String(org._id) }, body: { planId: 'pro-monthly' }, user: admin }, res);
    assert.equal(res.statusCode, 200);
    assert.match(res.body.reevaluation.errors[0], /locks: boom/);
  });
});

describe('BE-EML: admin releases a sender-domain claim', () => {
  it('runs the C4 removal for the org and reports what was released', async () => {
    const platformAdminController = require('../src/controllers/platformAdminController');
    const EmailSenderDomain = require('../src/models/EmailSenderDomain');
    const o = await user('mail@t.test');
    const org = await Organization.create({ name: 'Mail', slug: `m-${n}`, ownerId: o._id, isPersonal: false });
    await EmailSenderDomain.collection.insertOne({ organizationId: org._id, domain: 'mail.acme.test', status: 'pending' });
    const released = [];
    emailIdentityService.removeEmailDomainForOrg = async (id) => {
      released.push(String(id));
      await EmailSenderDomain.deleteMany({ organizationId: id });
    };
    const audits = [];
    adminAuditService.fromReq = (req, e) => { audits.push(e); };
    const res = fakeRes();
    await platformAdminController.releaseEmailDomain({ params: { orgId: String(org._id) }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(released, [String(org._id)]);
    assert.deepEqual(res.body.released, ['mail.acme.test']);
    assert.deepEqual(res.body.remaining, []);
    assert.equal(audits[0].action, 'admin.email_domain.release');
  });

  it('answers 404 for an unknown org and touches nothing', async () => {
    const platformAdminController = require('../src/controllers/platformAdminController');
    let called = false;
    emailIdentityService.removeEmailDomainForOrg = async () => { called = true; };
    const res = fakeRes();
    await platformAdminController.releaseEmailDomain({ params: { orgId: String(new ObjectId()) }, user: admin }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(called, false);
  });

  it('the route is admin-only', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/adminRoutes.js'), 'utf8');
    assert.match(src, /router\.post\('\/organizations\/:orgId\/email-domain\/release', adminMiddleware, platformAdminController\.releaseEmailDomain\)/);
  });
});
