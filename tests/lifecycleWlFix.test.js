/**
 * wl-fix lifecycle: LIFE-5 (entitlement re-check before suspend), LIFE-6
 * (lost Stripe account, retry cap, restore takeover), LIFE-12 / BIL-6 /
 * EML-5 / RBR-12 / BRD-14 (branded notices to clients and the agency).
 *
 * In-memory Mongo; Stripe, mail, flags and the entitlement check stubbed.
 *   node --test tests/lifecycleWlFix.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const ClientSubscription = require('../src/models/ClientSubscription');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const OrgMember = require('../src/models/OrgMember');
const BrandConfig = require('../src/models/BrandConfig');
const AuditLog = require('../src/models/AuditLog');

const lifecycle = require('../src/services/lifecycleService');
const restoreService = require('../src/services/restoreService');
const clientBilling = require('../src/services/clientBilling');
const stripeService = require('../src/services/stripeService');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');
const auditService = require('../src/services/auditService');
const emailService = require('../src/utils/emailService');
const cloudflareService = require('../src/services/cloudflareService');

const { ObjectId } = mongoose.Types;
const DAY = 86400000;

let calls, entitled, cancelImpl, retrieveImpl;
const orig = {};

before(async () => { await connect(); });
after(async () => { await disconnect(); });

beforeEach(async () => {
  await clear();
  calls = { cancels: [], emails: [], audits: [], deauth: [], restores: [], alerts: [] };
  entitled = false;
  cancelImpl = async () => ({});
  retrieveImpl = async () => ({ id: 'acct_1' });
  Object.assign(orig, {
    connected: lifecycle.notifier.connected, stripe: stripeService.stripe, opts: stripeService.connectedAccountOptions,
    ent: brandService.isSaasModeEntitled, brand: brandService.getBrandForOrg, flag: flagService.isFlagLive,
    record: auditService.record, send: emailService.sendEmail, deauth: clientBilling.handleAccountDeauthorized,
    alert: clientBilling.alertOps, restore: restoreService.restoreSuspendedOrg, cf: cloudflareService.isConfigured,
  });
  lifecycle.notifier.connected = () => true;
  stripeService.stripe = {
    subscriptions: { cancel: async (id, o) => { calls.cancels.push(id); return cancelImpl(id, o); } },
    accounts: { retrieve: async (a) => retrieveImpl(a) },
  };
  stripeService.connectedAccountOptions = (acct) => ({ stripeAccount: acct });
  brandService.isSaasModeEntitled = async () => entitled;
  brandService.getBrandForOrg = async (id) => {
    const config = await BrandConfig.findOne({ organizationId: id }).lean();
    // The RESOLVED brand is the platform's (entitlement lost): never used for the name.
    return { brand: { productName: 'SupaRank', supportEmail: 'support@suparank.ai' }, config };
  };
  flagService.isFlagLive = async () => true;
  auditService.record = (e) => { calls.audits.push(e); return Promise.resolve(); };
  emailService.sendEmail = async (m) => { calls.emails.push(m); return {}; };
  clientBilling.handleAccountDeauthorized = async (org) => { calls.deauth.push(String(org._id)); };
  clientBilling.alertOps = (cause) => { calls.alerts.push(cause); };
  restoreService.restoreSuspendedOrg = async (id) => { calls.restores.push(String(id)); return { restored: true }; };
  cloudflareService.isConfigured = () => false;
});

afterEach(() => {
  lifecycle.notifier.connected = orig.connected;
  stripeService.stripe = orig.stripe; stripeService.connectedAccountOptions = orig.opts;
  brandService.isSaasModeEntitled = orig.ent; brandService.getBrandForOrg = orig.brand;
  flagService.isFlagLive = orig.flag; auditService.record = orig.record; emailService.sendEmail = orig.send;
  clientBilling.handleAccountDeauthorized = orig.deauth; clientBilling.alertOps = orig.alert;
  restoreService.restoreSuspendedOrg = orig.restore; cloudflareService.isConfigured = orig.cf;
});

let n = 0;
async function seed({ status = 'winding_down', suspendAt = new Date(Date.now() - 1000), brand = true } = {}) {
  n++;
  const ownerId = new ObjectId();
  await User.create({ _id: ownerId, userId: 5000 + n, email: `owner${n}@acme.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({
    name: `Acme Org ${n}`, slug: `acme-${n}`, ownerId, isPersonal: true, stripeConnectAccountId: 'acct_1',
    lifecycleStatus: status, suspendAt, windDownStartedAt: new Date(Date.now() - 31 * DAY),
  });
  const ws = await Workspace.create({ workspaceNumber: 7000 + n, userId: ownerId, organizationId: org._id, name: `Client ${n}`, clientProvisionedSubId: 'x' });
  await ClientSubscription.collection.insertOne({
    organizationId: org._id, workspaceId: ws._id, agencyPlanId: new ObjectId(), status: 'active', stripeSubscriptionId: `sub_${n}`,
    connectedAccountId: 'acct_1', clientEmail: `payer${n}@client.test`,
  });
  if (brand) {
    await BrandConfig.collection.insertOne({ scopeKey: `org:${org._id}`, organizationId: org._id, productName: 'Acme & Co <SEO>', supportEmail: 'help@acme.test' });
  }
  return { org, orgId: org._id, ownerId, ws };
}

describe('LIFE-5: suspend re-checks entitlement', () => {
  it('a winding-down org that is entitled again is recovered, nothing is cancelled', async () => {
    const t = await seed();
    entitled = true;
    const r = await lifecycle.suspend(t.orgId);
    assert.equal(r, null);
    assert.equal((await Organization.findById(t.orgId).lean()).lifecycleStatus, 'active');
    assert.deepEqual(calls.cancels, []);
  });

  it('a held suspending org that is entitled again stops tearing down and goes to restore', async () => {
    const t = await seed({ status: 'suspending' });
    entitled = true;
    await lifecycle.reconcile(t.orgId); // reconcile hands 'suspending' + entitled to suspend()
    const org = await Organization.findById(t.orgId).lean();
    assert.equal(org.lifecycleStatus, 'suspended');
    assert.deepEqual(calls.restores, [String(t.orgId)]);
    assert.deepEqual(calls.cancels, []);
    assert.ok(calls.audits.some((a) => a.action === 'lifecycle.suspend_aborted_entitled'));
  });
});

describe('LIFE-6: suspension can never wedge', () => {
  it('a connected account the platform lost is detached and the suspension finalizes', async () => {
    const t = await seed();
    cancelImpl = async () => { throw Object.assign(new Error('no access'), { statusCode: 403, type: 'StripePermissionError' }); };
    retrieveImpl = async () => { throw Object.assign(new Error('no access'), { statusCode: 403 }); };
    const r = await lifecycle.suspend(t.orgId);
    assert.equal(r.lifecycleStatus, 'suspended');
    assert.deepEqual(calls.deauth, [String(t.orgId)]);
    const cs = await ClientSubscription.findOne({ organizationId: t.orgId }).lean();
    assert.equal(cs.status, 'active', 'never marked canceled locally: it may still bill on the agency account');
  });

  it('a 401 (the platform key) stays transient and holds', async () => {
    const t = await seed();
    cancelImpl = async () => { throw Object.assign(new Error('bad key'), { statusCode: 401, type: 'StripeAuthenticationError' }); };
    const r = await lifecycle.suspend(t.orgId);
    assert.equal(r, null);
    assert.equal((await Organization.findById(t.orgId).lean()).lifecycleStatus, 'suspending');
    assert.deepEqual(calls.deauth, []);
  });

  it('after the retry cap the suspension finalizes, flags the sub and alerts ops', async () => {
    const t = await seed({ status: 'suspending', suspendAt: new Date(Date.now() - (lifecycle.SUSPEND_RETRY_DAYS + 1) * DAY) });
    cancelImpl = async () => { throw Object.assign(new Error('rate limited'), { statusCode: 429 }); };
    const r = await lifecycle.suspend(t.orgId);
    assert.equal(r.lifecycleStatus, 'suspended');
    const cs = await ClientSubscription.findOne({ organizationId: t.orgId }).lean();
    assert.equal(cs.endedReason, 'manual_cancel_required');
    assert.ok(calls.audits.some((a) => a.action === 'lifecycle.suspend_retry_exhausted'));
    assert.deepEqual(calls.alerts, ['suspend_retry_exhausted']);
  });

  it('an operator can take over a held suspending org with allowSuspending', async () => {
    restoreService.restoreSuspendedOrg = orig.restore;
    const t = await seed({ status: 'suspending' });
    const refused = await restoreService.restoreSuspendedOrg(t.orgId);
    assert.equal(refused.reason, 'not_suspended');
    const r = await restoreService.restoreSuspendedOrg(t.orgId, { allowSuspending: true });
    assert.equal(r.restored, true);
    assert.equal(r.interruptedSuspension, true);
    assert.equal((await Organization.findById(t.orgId).lean()).lifecycleStatus, 'active');
  });
});

describe('R2-12: restore lists the client subs this suspension cancelled', () => {
  it('a sub cancelled just before suspendedAt is listed, one cancelled before the wind-down is not', async () => {
    restoreService.restoreSuspendedOrg = orig.restore;
    const t = await seed({ status: 'suspended', suspendAt: null });
    const suspendedAt = new Date();
    await Organization.updateOne({ _id: t.orgId }, { $set: { suspendedAt, purgeAt: new Date(Date.now() + 90 * DAY) } });
    // suspend() cancels the subs, then stamps suspendedAt a moment later.
    await ClientSubscription.updateOne({ organizationId: t.orgId }, { $set: { status: 'canceled', canceledAt: new Date(suspendedAt.getTime() - 15) } });
    // A client who left long before the wind-down started.
    await ClientSubscription.collection.insertOne({
      organizationId: t.orgId, workspaceId: new ObjectId(), agencyPlanId: new ObjectId(), status: 'canceled',
      stripeSubscriptionId: 'sub_old', connectedAccountId: 'acct_1', clientEmail: 'left@client.test', canceledAt: new Date(Date.now() - 60 * DAY),
    });
    const r = await restoreService.restoreSuspendedOrg(t.orgId);
    assert.equal(r.restored, true);
    assert.deepEqual(r.clientSubsNeedingResubscribe.map((s) => s.clientEmail), [`payer${n}@client.test`]);
  });
});

describe('LIFE-12: wind-down notices', () => {
  it('clients get the agency name and its support Reply-To, the owner gets a platform notice', async () => {
    const t = await seed({ status: 'active', suspendAt: null });
    // A client-role member without a subscription is told too.
    const clientId = new ObjectId();
    await User.create({ _id: clientId, userId: 9100 + n, email: 'member@client.test', password: 'x', status: 'active', tokenVersion: 0 });
    await WorkspaceMember.collection.insertOne({ workspaceId: t.ws._id, organizationId: t.orgId, userId: clientId, email: 'member@client.test', role: 'client' });
    // A staff editor is not a client.
    const staffId = new ObjectId();
    await User.create({ _id: staffId, userId: 9200 + n, email: 'staff@acme.test', password: 'x', status: 'active', tokenVersion: 0 });
    await OrgMember.collection.insertOne({ organizationId: t.orgId, ownerId: t.ownerId, userId: staffId, role: 'editor', status: 'active', accessScope: 'all' });

    const org = await Organization.findById(t.orgId).lean();
    org.suspendAt = new Date('2027-01-15T00:00:00Z');
    await lifecycle._notifyWindDown(org);

    const toClients = calls.emails.filter((m) => /client\.test$/.test(m.to)).sort((a, b) => a.to.localeCompare(b.to));
    assert.deepEqual(toClients.map((m) => m.to), ['member@client.test', `payer${n}@client.test`]);
    for (const m of toClients) {
      assert.equal(m.subject, 'Important: changes to your Acme & Co <SEO> account');
      assert.equal(m.replyTo, 'help@acme.test');
      assert.equal(m.fromName, 'Acme & Co <SEO>');
      assert.equal(String(m.orgId), String(t.orgId));
      assert.ok(m.html.includes('Acme &amp; Co &lt;SEO&gt;'), 'name escaped in HTML');
      assert.ok(!/Your provider|SupaRank/.test(m.subject + m.html));
      assert.ok(!/—|;/.test(m.html.replace(/&[a-z]+;|&#\d+;/g, '')));
    }
    assert.ok(!calls.emails.some((m) => m.to === 'staff@acme.test'), 'staff are not clients');

    const toOwner = calls.emails.find((m) => m.to === `owner${n}@acme.test`);
    assert.ok(toOwner, 'the agency owner is told');
    assert.equal(toOwner.orgId, undefined, 'platform-branded (D14)');
    assert.match(toOwner.html, /Export your data/);
  });

  it('without a support email, replies go to the owner, and the org name stands in for a missing brand', async () => {
    const t = await seed({ status: 'active', suspendAt: null, brand: false });
    const org = await Organization.findById(t.orgId).lean();
    await lifecycle._notifyWindDown(org);
    const m = calls.emails.find((x) => x.to === `payer${n}@client.test`);
    assert.equal(m.replyTo, `owner${n}@acme.test`);
    assert.equal(m.subject, `Important: changes to your Acme Org ${n} account`);
    assert.match(m.html, /Reply to this email/, 'the reply line stays while a Reply-To exists');
  });

  it('BE-EML: with no Reply-To address at all, the "Reply to this email" line is left out', async () => {
    const t = await seed({ status: 'active', suspendAt: null, brand: false });
    await User.updateOne({ _id: t.ownerId }, { $set: { email: '' } });
    const org = await Organization.findById(t.orgId).lean();
    await lifecycle._notifyWindDown(org);
    const m = calls.emails.find((x) => x.to === `payer${n}@client.test`);
    assert.ok(m, 'the client is still told');
    assert.equal(m.replyTo, undefined);
    assert.doesNotMatch(m.html, /Reply to this email/);
  });

  it('suspension notifies clients and the owner', async () => {
    const t = await seed();
    await lifecycle.suspend(t.orgId);
    for (let i = 0; i < 40 && calls.emails.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(calls.emails.some((m) => m.to === `payer${n}@client.test` && /is now closed/.test(m.subject)));
    assert.ok(calls.emails.some((m) => m.to === `owner${n}@acme.test` && /locked/.test(m.subject)));
  });

  it('pre-purge notice goes out once, only when the purge can run', async () => {
    const t = await seed({ status: 'suspended', suspendAt: null });
    await Organization.updateOne({ _id: t.orgId }, { $set: { purgeAt: new Date(Date.now() + 3 * DAY), suspendedAt: new Date(Date.now() - 80 * DAY) } });
    auditService.record = (e) => { calls.audits.push(e); return AuditLog.collection.insertOne({ organizationId: e.organizationId, action: e.action, createdAt: new Date() }); };

    flagService.isFlagLive = async (k) => k !== 'dataErasure';
    assert.equal((await lifecycle.runPrePurgeNotices()).skipped, 'dark');

    flagService.isFlagLive = async () => true;
    const first = await lifecycle.runPrePurgeNotices();
    await new Promise((r) => setTimeout(r, 50));
    const second = await lifecycle.runPrePurgeNotices();
    assert.equal(first.notified, 1);
    assert.equal(second.notified, 0);
    assert.equal(calls.emails.filter((m) => m.to === `owner${n}@acme.test`).length, 1);
  });
});

describe('LIFE-5: reconcileMismatched', () => {
  it('reconciles offboarding orgs and active orgs with live clients', async () => {
    const wd = await seed();
    entitled = true; // both are entitled again
    const r = await lifecycle.reconcileMismatched();
    assert.equal(r.checked, 1);
    assert.equal((await Organization.findById(wd.orgId).lean()).lifecycleStatus, 'active');
  });
});
