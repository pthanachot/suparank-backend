/**
 * BE-BIL integration round (white-label production pass).
 *
 *  - D18d: GET /billing/subscription exposes `billingContactChanged` after an
 *    ownership transfer until the owner dismisses it with
 *    POST /billing/billing-contact-notice/seen (owner only).
 *  - D5 / BE-DOM: a subscription change clears the tier, host and brand caches
 *    together (tierService.invalidateOrgEntitlement) from the webhook and the
 *    billing paths.
 *  - MEM-5 / BIL-3: downgradeService.lockMembers and the cancel preview use the
 *    shared seat rule (seatService.memberConsumesSeat + edit grants).
 *  - BIL-17: request-topup has a server-side cooldown per requester and org,
 *    and its email is platform-branded (BIL-13).
 *  - WSP-5: preDeduct passes the charged org to resolveWorkspacePlanLimits.
 *  - D19: a scheduled deletion that the guard blocks at period end emails the
 *    owner and leaves an ops alert instead of failing silently.
 *
 * Stripe is faked through the require cache, the database is in-memory.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'bil-int-test-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// ── Fake Stripe ──
const stripeState = { retrieve: null };
class FakeStripe {
  constructor() {
    this.subscriptions = {
      retrieve: async (id) => (stripeState.retrieve ? stripeState.retrieve(id) : { id, status: 'active', items: { data: [] } }),
      list: async () => ({ data: [] }),
      update: async (id) => ({ id }),
    };
    this.subscriptionSchedules = { release: async () => ({}), retrieve: async () => ({ phases: [] }) };
    this.paymentMethods = { retrieve: async () => ({}) };
    this.webhooks = { constructEvent: (body) => body };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

// ── Email capture ──
const sent = [];
const templated = [];
const emailService = require('../src/utils/emailService');
emailService.sendEmail = async (opts) => { sent.push(opts); return { messageId: 't' }; };
const emailPortalController = require('../src/controllers/emailPortalController');
emailPortalController.applyCustomTemplate = async (triggerId, opts, orgId) => {
  templated.push({ triggerId, orgId, data: { ...opts.data } });
  opts.subject = `subject ${triggerId}`;
  opts.html = '<p>x</p>';
};
const systemSettingsService = require('../src/services/systemSettingsService');
systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: true });

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const Subscription = require('../src/models/Subscription');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const TierConfig = require('../src/models/TierConfig');
const AuditLog = require('../src/models/AuditLog');
const tierService = require('../src/services/tierService');
const domainService = require('../src/services/domainService');
const brandService = require('../src/services/brandService');
const seatService = require('../src/services/seatService');
const downgradeService = require('../src/services/downgradeService');
const workspaceQuotaService = require('../src/services/workspaceQuotaService');
const creditService = require('../src/services/creditService');
const accountDeletion = require('../src/services/accountDeletion');
const webhookController = require('../src/controllers/webhookController');

// px/SPEC.md P4: the webhook answers 503 until the v2 price catalog is ready.
require('../src/services/billing/priceCatalog')._setForTests();
const billingController = require('../src/controllers/billingController');
const { PRICE_TO_PLAN } = require('../src/config/stripePrices');

const AGENCY_MONTHLY_PRICE = Object.keys(PRICE_TO_PLAN).find((k) => PRICE_TO_PLAN[k] === 'agency-monthly');
const DAY = 24 * 60 * 60 * 1000;
const oid = () => new mongoose.Types.ObjectId();

// Cache-clear spies (tierService calls them through the module objects).
const cacheCalls = { domain: 0, brand: [] };
const realClearDomain = domainService.clearDomainCache;
const realClearBrand = brandService.clearBrandCache;
domainService.clearDomainCache = () => { cacheCalls.domain += 1; return realClearDomain(); };
brandService.clearBrandCache = (orgId = null) => { cacheCalls.brand.push(orgId == null ? null : String(orgId)); return realClearBrand(orgId); };

before(async () => { await connect(); });
after(async () => {
  domainService.clearDomainCache = realClearDomain;
  brandService.clearBrandCache = realClearBrand;
  await disconnect();
});
beforeEach(async () => {
  await clear();
  tierService.clearTierCache();
  billingController._resetTopupCooldown();
  sent.length = 0;
  templated.length = 0;
  stripeState.retrieve = null;
  cacheCalls.domain = 0;
  cacheCalls.brand.length = 0;
  await TierConfig.collection.insertMany([
    { tier: 'free', displayName: 'Free', maxWorkspaces: 1, maxSeats: 1, clientViewers: 0, maxAiTrackerPlatforms: 2 },
    { tier: 'agency', displayName: 'Agency', maxWorkspaces: 10, maxSeats: 3, clientViewers: null, maxAiTrackerPlatforms: 4, custom: { whiteLabel: true } },
  ]);
});

let seq = 93000;
async function makeUser(name = 'Olive') {
  return User.create({
    userId: seq++, email: `bilint${seq}@example.com`, password: 'Correct-horse-1', verified: true, profile: { name },
  });
}
async function owner() {
  const user = await makeUser();
  const org = await Organization.create({ name: 'Acme', slug: `acme-${user._id}`, ownerId: user._id, isPersonal: false });
  return { user, org };
}
async function paidSub(org, extra = {}) {
  return Subscription.create({
    organizationId: org._id,
    planId: 'agency-monthly',
    stripeSubscriptionId: `sub_${seq++}`,
    stripeCustomerId: 'cus_1',
    status: 'active',
    currentPeriodStart: new Date(Date.now() - 3 * DAY),
    currentPeriodEnd: new Date(Date.now() + 27 * DAY),
    ...extra,
  });
}

function run(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headers: {},
      status(code) { this.statusCode = code; return this; },
      set(k, v) { this.headers[k] = v; return this; },
      json(body) { resolve({ status: this.statusCode, body, headers: this.headers }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const as = (user, extra = {}) => ({ user: { userId: user._id, email: user.email }, ip: '127.0.0.1', headers: {}, ...extra });
const hook = (event) => run(webhookController.handleWebhook, { headers: { 'stripe-signature': 'x' }, body: event });
const subEvent = (sub, { type = 'customer.subscription.updated', status = 'active' } = {}) => ({
  id: `evt_${seq++}`,
  type,
  data: {
    object: {
      id: sub.stripeSubscriptionId,
      status,
      cancel_at_period_end: false,
      customer: 'cus_1',
      metadata: { organizationId: String(sub.organizationId) },
      items: { data: [{ id: 'si_plan', price: { id: AGENCY_MONTHLY_PRICE } }] },
    },
  },
});
const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
};

// ─── D18d: billing contact notice ───────────────────────────────────────────

describe('D18d billing contact notice', () => {
  // The exact write BE-MEM's transfer does (orgMemberController.transferOwnership).
  async function transfer(org, newOwner) {
    await Organization.updateOne({ _id: org._id }, { $set: { ownerId: newOwner._id } });
    await Subscription.updateMany(
      { organizationId: org._id },
      { $set: { userId: newOwner._id, billingContactChangedAt: new Date() } },
      { strict: false }
    );
  }
  const getSub = (user, org) => run(billingController.getSubscription, as(user, { query: { orgId: String(org._id) } }));
  const markSeen = (user, org) => run(billingController.markBillingContactNoticeSeen, as(user, { body: { orgId: String(org._id) } }));

  test('no transfer: the notice is off', async () => {
    const { user, org } = await owner();
    await paidSub(org);
    const r = await getSub(user, org);
    assert.equal(r.status, 200);
    assert.equal(r.body.billingContactChanged, false);
  });

  test('after a transfer the new owner sees it until they dismiss it', async () => {
    const { org } = await owner();
    await paidSub(org);
    const successor = await makeUser('Sam');
    await transfer(org, successor);

    let r = await getSub(successor, org);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'active');
    assert.equal(r.body.billingContactChanged, true);

    const seen = await markSeen(successor, org);
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body, { billingContactChanged: false });
    const row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.ok(row.billingContactNoticeSeenAt instanceof Date);

    r = await getSub(successor, org);
    assert.equal(r.body.billingContactChanged, false);
  });

  test('a later transfer shows the notice again', async () => {
    const { org } = await owner();
    await paidSub(org);
    const a = await makeUser('A');
    await transfer(org, a);
    await markSeen(a, org);
    await Subscription.updateOne({ organizationId: org._id }, { $set: { billingContactNoticeSeenAt: new Date(Date.now() - 60000) } });
    const b = await makeUser('B');
    await transfer(org, b);
    const r = await getSub(b, org);
    assert.equal(r.body.billingContactChanged, true);
  });

  test('the old owner (now an admin) cannot read or dismiss it', async () => {
    const { user: oldOwner, org } = await owner();
    await paidSub(org);
    const successor = await makeUser('Sam');
    await transfer(org, successor);
    const r = await markSeen(oldOwner, org);
    assert.equal(r.status, 403);
    const g = await getSub(oldOwner, org);
    assert.equal(g.status, 403);
    const row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(row.billingContactNoticeSeenAt, null);
  });

  test('with no live plan the free response still carries the flag', async () => {
    const { org } = await owner();
    await paidSub(org, { status: 'canceled', stripeCustomerId: null });
    const successor = await makeUser('Sam');
    await transfer(org, successor);
    const r = await getSub(successor, org);
    assert.equal(r.body.planId, 'free');
    assert.equal(r.body.billingContactChanged, true);
  });

  test('marking seen with no subscription row is a no-op 200; a bad orgId is 400', async () => {
    const { user, org } = await owner();
    const r = await markSeen(user, org);
    assert.equal(r.status, 200);
    assert.equal(await Subscription.countDocuments({}), 0, 'never creates a row');
    const bad = await run(billingController.markBillingContactNoticeSeen, as(user, { body: { orgId: 'nope' } }));
    assert.equal(bad.status, 400);
  });
});

// ─── Entitlement caches follow tier changes ─────────────────────────────────

describe('tier change clears tier, host and brand caches (D5)', () => {
  test('invalidateOrgEntitlement clears all three and never throws', async () => {
    const { org } = await owner();
    assert.equal(await tierService.getOrgTier(org._id), 'free');
    await paidSub(org);
    assert.equal(await tierService.getOrgTier(org._id), 'free', 'cached');
    domainService.clearDomainCache = () => { cacheCalls.domain += 1; throw new Error('boom'); };
    try {
      tierService.invalidateOrgEntitlement(org._id);
    } finally {
      domainService.clearDomainCache = () => { cacheCalls.domain += 1; return realClearDomain(); };
    }
    assert.equal(await tierService.getOrgTier(org._id), 'agency', 'tier cache cleared');
    assert.equal(cacheCalls.domain, 1);
    assert.deepEqual(cacheCalls.brand, [String(org._id)], 'brand cache still cleared after a domain error');
  });

  test('webhook subscription.updated (unpaid: dunning over) clears them for the org', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const r = await hook(subEvent(sub, { status: 'unpaid' }));
    assert.equal(r.status, 200);
    assert.ok(cacheCalls.domain >= 1);
    assert.ok(cacheCalls.brand.includes(String(org._id)));
    assert.equal(await tierService.getOrgTier(org._id), 'free');
  });

  test('webhook subscription.deleted clears them for the org', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const r = await hook(subEvent(sub, { type: 'customer.subscription.deleted', status: 'canceled' }));
    assert.equal(r.status, 200);
    assert.ok(cacheCalls.domain >= 1);
    assert.ok(cacheCalls.brand.includes(String(org._id)));
  });

  test('reactivate clears them for the org', async () => {
    const { user, org } = await owner();
    await paidSub(org, { cancelAtPeriodEnd: true });
    const r = await run(billingController.reactivateSubscription, as(user, { body: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.ok(cacheCalls.domain >= 1);
    assert.ok(cacheCalls.brand.includes(String(org._id)));
  });
});

// ─── MEM-5 / BIL-3: one seat rule in the lock pass ──────────────────────────

describe('lockMembers uses the shared seat rule (MEM-5 / BIL-3)', () => {
  async function seedMembers(org) {
    const ids = {
      e1: oid(), assignedEditor: oid(), e2: oid(), allViewer: oid(), viewer: oid(),
    };
    const users = { assignedEditor: oid(), allViewer: oid() };
    const ws = oid();
    // A live workspace of the org: grants on a gone workspace never count (MEM-10).
    await Workspace.collection.insertOne({
      _id: ws, organizationId: org._id, userId: oid(), name: `W${seq}`, workspaceNumber: seq++, isDefault: true, locked: false,
    });
    await OrgMember.collection.insertMany([
      { _id: ids.e1, organizationId: org._id, userId: oid(), role: 'editor', accessScope: 'all', status: 'active', createdAt: new Date(1000) },
      // Workspace-scoped viewer with an editor grant: a seat (no free-editor bypass).
      { _id: ids.assignedEditor, organizationId: org._id, userId: users.assignedEditor, role: 'viewer', accessScope: 'assigned', status: 'active', createdAt: new Date(2000) },
      { _id: ids.e2, organizationId: org._id, userId: oid(), role: 'editor', accessScope: 'all', status: 'active', createdAt: new Date(3000) },
      // 'all'-scope viewer whose editor grant is inert: a free viewer.
      { _id: ids.allViewer, organizationId: org._id, userId: users.allViewer, role: 'viewer', accessScope: 'all', status: 'active', createdAt: new Date(4000) },
      { _id: ids.viewer, organizationId: org._id, userId: oid(), role: 'viewer', accessScope: 'assigned', status: 'active', createdAt: new Date(5000) },
    ]);
    await WorkspaceMember.collection.insertMany([
      { organizationId: org._id, workspaceId: ws, userId: users.assignedEditor, role: 'editor', status: 'active' },
      { organizationId: org._id, workspaceId: ws, userId: users.allViewer, role: 'editor', status: 'active' },
    ]);
    return ids;
  }
  const lockedSet = async (org) =>
    new Set((await OrgMember.find({ organizationId: org._id, locked: true }).select('_id').lean()).map((m) => String(m._id)));

  test('an assigned workspace editor takes a seat, so the newest org editor locks', async () => {
    const { org } = await owner();
    await paidSub(org); // agency: maxSeats 3 -> owner + 2 members; viewers unlimited
    const ids = await seedMembers(org);
    await downgradeService.applyLocksForOrg(org._id);
    const locked = await lockedSet(org);
    assert.deepEqual([...locked], [String(ids.e2)]);
  });

  test('the lock pass and getSeatUsage classify every member the same way', async () => {
    const { org } = await owner();
    await paidSub(org);
    await seedMembers(org);
    const { seats, viewers } = await downgradeService.classifyMembers(org._id);
    const usage = await seatService.getSeatUsage(org._id);
    assert.equal(seats.length + 1, usage.seatsUsed);
    assert.equal(viewers.length, usage.viewersUsed);
  });

  test('unlimited seats unlock every seat-class member, including grant seats', async () => {
    const { org } = await owner();
    const ids = await seedMembers(org);
    await OrgMember.updateMany({ organizationId: org._id }, { $set: { locked: true } });
    await downgradeService.lockMembers(org._id, null, null);
    assert.equal((await lockedSet(org)).size, 0);
    assert.ok(ids.assignedEditor);
  });

  test('the cancel preview counts the same seat classes', async () => {
    const { user, org } = await owner();
    await paidSub(org);
    await seedMembers(org);
    const r = await run(billingController.getCancelPreview, as(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    // Free: maxSeats 1 (owner only) -> 3 seat members lock; clientViewers 0 -> 2 viewers lock.
    assert.equal(r.body.locks.editors, 3);
    assert.equal(r.body.locks.clientViewers, 2);
    assert.equal(r.body.whiteLabelLost, true);
  });
});

// ─── BIL-17: request-topup cooldown ─────────────────────────────────────────

describe('request-topup server cooldown (BIL-17) and platform email (BIL-13)', () => {
  async function setup() {
    const { user: own, org } = await owner();
    const admin = await makeUser('Ada');
    const editor = await makeUser('Ed');
    await OrgMember.collection.insertMany([
      { organizationId: org._id, userId: admin._id, role: 'admin', accessScope: 'all', status: 'active' },
      { organizationId: org._id, userId: editor._id, role: 'editor', accessScope: 'all', status: 'active' },
    ]);
    return { own, org, admin, editor };
  }
  const ask = (user, org) =>
    run(billingController.requestTopup, as(user, { body: { orgId: String(org._id), amount: '500', note: 'low' } }));

  test('a second request by the same person within the hour is refused with 429', async () => {
    const { org, admin, editor } = await setup();
    const first = await ask(admin, org);
    assert.equal(first.status, 200);
    const second = await ask(admin, org);
    assert.equal(second.status, 429);
    assert.equal(second.body.code, 'TOPUP_REQUEST_COOLDOWN');
    assert.ok(second.body.retryAfterSeconds > 0);
    assert.match(second.body.error, /^You already asked for a top-up\. You can ask again in \d+ minutes?\.$/);
    assert.ok(second.headers['Retry-After']);
    // Another member is not blocked by it.
    assert.equal((await ask(editor, org)).status, 200);
    assert.equal(templated.filter((t) => t.triggerId === 'topup_requested').length, 2, 'one email per allowed request');
  });

  test('the cooldown also holds across instances through the audit trail', async () => {
    const { org, admin } = await setup();
    await AuditLog.collection.insertOne({
      organizationId: org._id, userId: admin._id, action: 'billing.topup_requested', createdAt: new Date(Date.now() - 10 * 60000),
    });
    const r = await ask(admin, org);
    assert.equal(r.status, 429);
    assert.ok(r.body.retryAfterSeconds <= 50 * 60 + 1 && r.body.retryAfterSeconds > 49 * 60);
  });

  test('an audit row older than the window does not block', async () => {
    const { org, admin } = await setup();
    await AuditLog.collection.insertOne({
      organizationId: org._id, userId: admin._id, action: 'billing.topup_requested', createdAt: new Date(Date.now() - 2 * 60 * 60000),
    });
    assert.equal((await ask(admin, org)).status, 200);
  });

  test('the top-up email is platform-branded (no org on template or sender)', async () => {
    const { org, admin } = await setup();
    await ask(admin, org);
    const t = templated.find((x) => x.triggerId === 'topup_requested');
    assert.equal(t.orgId, null);
    assert.ok(t.data.billingUrl.endsWith('/settings/billing'));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].orgId, undefined);
  });
});

// ─── WSP-5: preDeduct scopes client billing to the charged org ──────────────

describe('preDeduct passes the charged org to resolveWorkspacePlanLimits (WSP-5)', () => {
  test('organizationId is the charged org', async () => {
    const real = workspaceQuotaService.resolveWorkspacePlanLimits;
    const calls = [];
    workspaceQuotaService.resolveWorkspacePlanLimits = async (wsId, opts) => {
      calls.push({ wsId, opts });
      throw new Error('stop-here');
    };
    try {
      const orgId = oid();
      const wsId = oid();
      await assert.rejects(() => creditService.preDeduct(orgId, oid(), 5, 'aiChat', { workspaceId: wsId }), /stop-here/);
      assert.equal(calls.length, 1);
      assert.equal(String(calls[0].wsId), String(wsId));
      assert.equal(String(calls[0].opts.organizationId), String(orgId));
    } finally {
      workspaceQuotaService.resolveWorkspacePlanLimits = real;
    }
  });
});

// ─── D19: blocked deletion at period end ────────────────────────────────────

describe('subscription.deleted with a blocked scheduled deletion (D19)', () => {
  test('the owner is emailed and an ops alert is kept; the account stays', async () => {
    const { user, org } = await owner();
    await User.updateOne({ _id: user._id }, { $set: { status: 'pending_deletion' } });
    const sub = await paidSub(org);
    const real = accountDeletion.finalizeAccountDeletion;
    accountDeletion.finalizeAccountDeletion = async () => {
      const err = new Error(accountDeletion.OWNS_ORGANIZATIONS_MESSAGE);
      err.code = 'OWNS_ORGANIZATIONS';
      err.status = 409;
      err.orgs = [{ id: org._id, name: 'Acme <Agency>', reasons: ['members'] }];
      throw err;
    };
    try {
      const r = await hook(subEvent(sub, { type: 'customer.subscription.deleted', status: 'canceled' }));
      assert.equal(r.status, 200);
    } finally {
      accountDeletion.finalizeAccountDeletion = real;
    }
    const notice = sent.find((m) => m.to === user.email && m.subject === 'We could not delete your account');
    assert.ok(notice, 'owner emailed');
    assert.equal(notice.orgId, undefined, 'platform sender');
    assert.ok(notice.html.includes('Acme &lt;Agency&gt;'), 'org name escaped');
    const text = notice.html.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/g, '');
    assert.ok(!/[—;]/.test(text), 'no em dash or semicolon in copy');
    const alert = await waitFor(() => AuditLog.findOne({ organizationId: org._id, action: 'billing.alert' }).lean());
    assert.equal(alert?.meta?.kind, 'account_deletion_blocked');
    const still = await User.findById(user._id).lean();
    assert.equal(still.status, 'pending_deletion');
  });

  test('any other finalize error is still only logged (no notice)', async () => {
    const { user, org } = await owner();
    await User.updateOne({ _id: user._id }, { $set: { status: 'pending_deletion' } });
    const sub = await paidSub(org);
    const real = accountDeletion.finalizeAccountDeletion;
    accountDeletion.finalizeAccountDeletion = async () => { throw new Error('db down'); };
    try {
      const r = await hook(subEvent(sub, { type: 'customer.subscription.deleted', status: 'canceled' }));
      assert.equal(r.status, 200);
    } finally {
      accountDeletion.finalizeAccountDeletion = real;
    }
    assert.equal(sent.filter((m) => m.subject === 'We could not delete your account').length, 0);
  });
});
