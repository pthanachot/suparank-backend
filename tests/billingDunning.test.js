/**
 * BE-BIL (white-label production pass): platform billing.
 *
 *  - D4: past_due keeps the paid tier during a bounded dunning grace; only
 *    unpaid / canceled / incomplete_expired (and deletion) downgrade.
 *  - D31: the platform webhook is idempotent (event id), order-safe
 *    (event.created per subscription), and stores every Stripe status.
 *  - BIL-8: invoice.payment_failed never forces past_due; it reads the live
 *    status, and sends the dunning email only while money is still owed.
 *  - BIL-13 / D14: SupaRank plan emails are platform-branded (no orgId).
 *  - BIL-2 / C11: checkout refuses with 409 SUBSCRIPTION_EXISTS while any live
 *    subscription exists; events for an untracked subscription are acked.
 *  - C13: GET /billing/subscription shows past_due as `status: 'past_due'`.
 *  - BIL-16: Stripe return URLs stay on the verified tenant host of the org.
 *
 * Stripe is faked through the require cache, the database is in-memory.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'bil-dunning-test-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// ── Fake Stripe (shared by every `new Stripe()`) ──
const stripeState = {
  retrieve: null, // (id) => subscription
  list: [],       // subscriptions.list data
  sessions: [],   // checkout sessions created
  portal: [],
  itemsDeleted: [],
};
class FakeStripe {
  constructor() {
    this.subscriptions = {
      retrieve: async (id) => (stripeState.retrieve ? stripeState.retrieve(id) : { id, status: 'active', items: { data: [] } }),
      list: async () => ({ data: stripeState.list }),
      update: async (id) => ({ id }),
    };
    this.subscriptionSchedules = { release: async () => ({}), retrieve: async () => ({ phases: [] }) };
    this.subscriptionItems = {
      del: async (id) => { stripeState.itemsDeleted.push(id); return { id }; },
      create: async () => ({ id: 'si_new' }),
      update: async () => ({}),
    };
    this.paymentMethods = { retrieve: async () => ({}) };
    this.customers = { create: async () => ({ id: 'cus_new' }) };
    this.checkout = { sessions: { create: async (p) => { stripeState.sessions.push(p); return { id: 'cs_1', url: 'https://stripe.test/cs_1' }; } } };
    this.billingPortal = { sessions: { create: async (p) => { stripeState.portal.push(p); return { url: 'https://stripe.test/portal' }; } }, configurations: { list: async () => ({ data: [], has_more: false }), create: async (p) => ({ id: 'bpc_test_app', ...p }) } };
    this.webhooks = { constructEvent: (body) => body };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

// ── Email capture (stubbed before the controllers destructure them) ──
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

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const Subscription = require('../src/models/Subscription');
const ProcessedWebhookEvent = require('../src/models/ProcessedWebhookEvent');
const tierService = require('../src/services/tierService');
const domainService = require('../src/services/domainService');
const webhookController = require('../src/controllers/webhookController');

// px/SPEC.md P4: the webhook answers 503 until the v2 price catalog is ready.
require('../src/services/billing/priceCatalog')._setForTests();
const billingController = require('../src/controllers/billingController');
const { PRICE_TO_PLAN } = require('../src/config/stripePrices');
const { appUrl } = require('../src/config/appUrl');

const AGENCY_MONTHLY_PRICE = Object.keys(PRICE_TO_PLAN).find((k) => PRICE_TO_PLAN[k] === 'agency-monthly');
const DAY = 24 * 60 * 60 * 1000;

before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  tierService.clearTierCache();
  sent.length = 0;
  templated.length = 0;
  stripeState.retrieve = null;
  stripeState.list = [];
  stripeState.sessions.length = 0;
  stripeState.portal.length = 0;
  stripeState.itemsDeleted.length = 0;
});

let seq = 91000;
async function owner() {
  const user = await User.create({
    userId: seq++, email: `bil${seq}@example.com`, password: 'Correct-horse-1', verified: true, profile: { name: 'Olive' },
  });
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
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const subEvent = (sub, { id = `evt_${seq++}`, type = 'customer.subscription.updated', status = 'active', created, cancel = false } = {}) => ({
  id,
  type,
  ...(created != null ? { created } : {}),
  data: {
    object: {
      id: sub.stripeSubscriptionId,
      status,
      cancel_at_period_end: cancel,
      customer: 'cus_1',
      metadata: { organizationId: String(sub.organizationId) },
      items: { data: [{ id: 'si_plan', price: { id: AGENCY_MONTHLY_PRICE } }] },
    },
  },
});
const hook = (event) => run(webhookController.handleWebhook, { headers: { 'stripe-signature': 'x' }, body: event });
const asOwner = (user, extra = {}) => ({ user: { userId: user._id, email: user.email }, ip: '127.0.0.1', headers: {}, ...extra });

// ─── Model: full Stripe status enum + pastDueSince ───────────────────────────

describe('Subscription model (D31, D4)', () => {
  test('accepts every Stripe status (unpaid, paused, incomplete_expired)', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    for (const status of ['unpaid', 'paused', 'incomplete_expired', 'past_due', 'canceled']) {
      sub.status = status;
      await sub.save(); // used to throw a ValidationError for the first three
      assert.equal((await Subscription.findById(sub._id).lean()).status, status);
    }
  });

  test('pastDueSince is stamped on entering past_due and cleared on leaving it', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    sub.status = 'past_due';
    await sub.save();
    const first = (await Subscription.findById(sub._id).lean()).pastDueSince;
    assert.ok(first instanceof Date);
    sub.status = 'active';
    await sub.save();
    assert.equal((await Subscription.findById(sub._id).lean()).pastDueSince, null);
  });
});

// ─── tierService: the shared paid-status rule (D4) ───────────────────────────

describe('tierService paid-status rule (D4)', () => {
  test('past_due inside the grace keeps the paid tier', async () => {
    const { org } = await owner();
    await paidSub(org, { status: 'past_due', pastDueSince: new Date(Date.now() - 2 * DAY) });
    assert.equal(await tierService.getOrgTier(org._id), 'agency');
  });

  test('past_due beyond the grace falls back to free (bounded)', async () => {
    const { org } = await owner();
    await paidSub(org, { status: 'past_due', pastDueSince: new Date(Date.now() - 45 * DAY) });
    assert.equal(await tierService.getOrgTier(org._id), 'free');
  });

  test('legacy past_due row without pastDueSince uses currentPeriodStart', async () => {
    const { org } = await owner();
    await Subscription.collection.insertOne({
      organizationId: org._id, planId: 'agency-monthly', status: 'past_due',
      currentPeriodStart: new Date(Date.now() - 4 * DAY), createdAt: new Date(), updatedAt: new Date(),
    });
    assert.equal(await tierService.getOrgTier(org._id), 'agency');
  });

  test('unpaid, canceled and incomplete_expired downgrade', async () => {
    for (const status of ['unpaid', 'canceled', 'incomplete_expired', 'paused']) {
      tierService.clearTierCache();
      const { org } = await owner();
      await paidSub(org, { status });
      assert.equal(await tierService.getOrgTier(org._id), 'free', status);
    }
  });

  test('isPaidSubscription mirrors the query and honors BILLING_PAST_DUE_GRACE_DAYS', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    const pd = (days) => ({ status: 'past_due', pastDueSince: new Date(now.getTime() - days * DAY) });
    assert.equal(tierService.isPaidSubscription({ status: 'active' }, now), true);
    assert.equal(tierService.isPaidSubscription({ status: 'trialing' }, now), true);
    assert.equal(tierService.isPaidSubscription(pd(10), now), true);
    assert.equal(tierService.isPaidSubscription(pd(31), now), false);
    assert.equal(tierService.isPaidSubscription({ status: 'past_due' }, now), false, 'no date at all fails closed');
    assert.equal(tierService.isPaidSubscription({ status: 'unpaid' }, now), false);
    const prev = process.env.BILLING_PAST_DUE_GRACE_DAYS;
    process.env.BILLING_PAST_DUE_GRACE_DAYS = '5';
    try {
      assert.equal(tierService.isPaidSubscription(pd(6), now), false);
      assert.equal(tierService.isPaidSubscription(pd(4), now), true);
    } finally {
      if (prev === undefined) delete process.env.BILLING_PAST_DUE_GRACE_DAYS;
      else process.env.BILLING_PAST_DUE_GRACE_DAYS = prev;
    }
  });
});

// ─── Webhook (D31, BIL-8, BIL-2) ─────────────────────────────────────────────

describe('platform webhook', () => {
  test('active -> past_due is stored and the org keeps its paid tier', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const r = await hook(subEvent(sub, { status: 'past_due', created: Math.floor(Date.now() / 1000) }));
    assert.equal(r.status, 200);
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.status, 'past_due');
    assert.ok(row.pastDueSince);
    tierService.clearTierCache();
    assert.equal(await tierService.getOrgTier(org._id), 'agency');
  });

  test('end of dunning as unpaid is stored (no 500) and downgrades', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, { status: 'past_due', pastDueSince: new Date() });
    const r = await hook(subEvent(sub, { status: 'unpaid' }));
    assert.equal(r.status, 200);
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'unpaid');
    tierService.clearTierCache();
    assert.equal(await tierService.getOrgTier(org._id), 'free');
  });

  test('the same event id is processed once', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const ev = subEvent(sub, { id: 'evt_dup', status: 'past_due' });
    const first = await hook(ev);
    assert.equal(first.body.duplicate, undefined);
    // A different payload under the same id must not be applied.
    const replay = subEvent(sub, { id: 'evt_dup', status: 'active' });
    const second = await hook(replay);
    assert.equal(second.body.duplicate, true);
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'past_due');
    assert.equal(await ProcessedWebhookEvent.countDocuments({ eventId: 'evt_dup' }), 1);
  });

  test('a handler failure is not recorded, so a Stripe retry reprocesses it', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const realFindOne = Subscription.findOne;
    Subscription.findOne = () => { throw new Error('db down'); };
    let r;
    try {
      r = await hook(subEvent(sub, { id: 'evt_fail', status: 'past_due' }));
    } finally {
      Subscription.findOne = realFindOne;
    }
    assert.equal(r.status, 500);
    assert.equal(await ProcessedWebhookEvent.countDocuments({ eventId: 'evt_fail' }), 0);
    const retry = await hook(subEvent(sub, { id: 'evt_fail', status: 'past_due' }));
    assert.equal(retry.status, 200);
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'past_due');
  });

  test('an older event never overwrites newer state', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const t = Math.floor(Date.now() / 1000);
    await hook(subEvent(sub, { status: 'active', created: t }));
    await hook(subEvent(sub, { status: 'past_due', created: t - 60 })); // late retry
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'active');
  });

  test('a late update after deletion does not resurrect the subscription', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const t = Math.floor(Date.now() / 1000);
    await hook(subEvent(sub, { type: 'customer.subscription.deleted', status: 'canceled', created: t }));
    await hook(subEvent(sub, { status: 'active', cancel: true, created: t + 5 }));
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'canceled');
  });

  test('an event for a subscription the org does not track is acked, flagged, and changes nothing', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const other = { stripeSubscriptionId: 'sub_orphan', organizationId: org._id };
    const r = await hook(subEvent(other, { status: 'past_due' }));
    assert.equal(r.status, 200, 'used to fail E11000 and return 500 for days');
    const rows = await Subscription.find({ organizationId: org._id }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stripeSubscriptionId, sub.stripeSubscriptionId);
    assert.equal(rows[0].status, 'active');
  });

  test('a new subscription takes over a row whose subscription ended', async () => {
    const { org } = await owner();
    await paidSub(org, { status: 'canceled', stripeSubscriptionId: 'sub_old' });
    const r = await hook(subEvent({ stripeSubscriptionId: 'sub_new', organizationId: org._id }, { status: 'active' }));
    assert.equal(r.status, 200);
    const rows = await Subscription.find({ organizationId: org._id }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stripeSubscriptionId, 'sub_new');
    assert.equal(rows[0].status, 'active');
  });

  test('an unknown status is acknowledged (no 3-day 500 loop)', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const r = await hook(subEvent(sub, { id: 'evt_weird', status: 'some_future_status' }));
    assert.equal(r.status, 200);
    assert.equal(r.body.error, 'validation');
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'active');
  });

  test('payment_failed reads the live status: a recovered card stays active and gets no email', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    stripeState.retrieve = (id) => ({ id, status: 'active' });
    const r = await hook({
      id: 'evt_pf1', type: 'invoice.payment_failed',
      data: { object: { id: 'in_1', subscription: sub.stripeSubscriptionId, amount_due: 29900, hosted_invoice_url: 'https://pay.test/in_1' } },
    });
    assert.equal(r.status, 200);
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.status, 'active', 'invoice events no longer force past_due');
    assert.equal(row.paymentHistory.length, 1);
    assert.equal(sent.length, 0);
  });

  test('payment_failed while still failing: past_due + platform-branded dunning email', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    stripeState.retrieve = (id) => ({ id, status: 'past_due' });
    // Basil+ API shape: the subscription id lives under parent.subscription_details.
    const r = await hook({
      id: 'evt_pf2', type: 'invoice.payment_failed',
      data: { object: { id: 'in_2', parent: { subscription_details: { subscription: sub.stripeSubscriptionId } }, amount_due: 29900 } },
    });
    assert.equal(r.status, 200);
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'past_due');
    assert.equal(templated.length, 1);
    assert.equal(templated[0].triggerId, 'payment_failed');
    assert.equal(templated[0].orgId, null, 'D14: no org brand on SupaRank plan emails');
    assert.equal(templated[0].data.updatePaymentUrl, `${appUrl()}/settings/billing`);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].orgId, undefined, 'D14: platform sender');
  });

  test('invoiceSubscriptionId reads both invoice shapes', () => {
    const f = webhookController.invoiceSubscriptionId;
    assert.equal(f({ subscription: 'sub_a' }), 'sub_a');
    assert.equal(f({ parent: { subscription_details: { subscription: 'sub_b' } } }), 'sub_b');
    assert.equal(f({ subscription: { id: 'sub_c' } }), 'sub_c');
    assert.equal(f({}), null);
  });
});

// ─── billingController (C11, C13, BIL-16, BIL-10) ────────────────────────────

describe('billing endpoints', () => {
  test('checkout is refused with 409 SUBSCRIPTION_EXISTS while a past_due subscription exists', async () => {
    const { user, org } = await owner();
    await paidSub(org, { status: 'past_due', pastDueSince: new Date() });
    const r = await run(billingController.createCheckoutSession, asOwner(user, { body: { plan: 'agency', interval: 'month', orgId: String(org._id) } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'SUBSCRIPTION_EXISTS');
    assert.equal(stripeState.sessions.length, 0);
  });

  test('checkout is refused when Stripe already has a live (unpaid) subscription', async () => {
    const { user, org } = await owner();
    await paidSub(org, { status: 'canceled' });
    stripeState.list = [{ id: 'sub_x', status: 'unpaid' }];
    const r = await run(billingController.createCheckoutSession, asOwner(user, { body: { plan: 'agency', interval: 'month', orgId: String(org._id) } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'SUBSCRIPTION_EXISTS');
  });

  test('checkout proceeds when the only Stripe subscription is incomplete_expired', async () => {
    const { user, org } = await owner();
    await paidSub(org, { status: 'canceled' });
    stripeState.list = [{ id: 'sub_x', status: 'incomplete_expired' }];
    const r = await run(billingController.createCheckoutSession, asOwner(user, { body: { plan: 'agency', interval: 'month', orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(stripeState.sessions[0].success_url.startsWith(appUrl()), true);
  });

  test('C13: a past_due subscription is returned with status past_due, not as Free', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { status: 'past_due', pastDueSince: new Date() });
    sub.paymentHistory.push({ invoiceId: 'in_9', status: 'failed', invoiceUrl: 'https://pay.test/in_9', date: new Date() });
    await sub.save();
    stripeState.retrieve = (id) => ({ id, status: 'past_due', items: { data: [{ price: { id: AGENCY_MONTHLY_PRICE, unit_amount: 29900, currency: 'usd', recurring: { interval: 'month' } } }] } });
    const r = await run(billingController.getSubscription, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.planId, 'agency-monthly');
    assert.equal(r.body.status, 'past_due');
    assert.equal(r.body.subscription.status, 'past_due');
    assert.equal(r.body.paymentFailed, true);
    assert.equal(r.body.paidAccess, true);
    assert.equal(r.body.latestInvoiceUrl, 'https://pay.test/in_9');
  });

  test('BIL-16: Stripe returns to the verified tenant host only when it belongs to the billed org', async () => {
    const { user, org } = await owner();
    const realResolve = domainService.resolveTenantFromRequest;
    try {
      domainService.resolveTenantFromRequest = async () => ({ hostname: 'app.acme.test', orgId: String(org._id) });
      let r = await run(billingController.createCheckoutSession, asOwner(user, { body: { plan: 'agency', interval: 'month', orgId: String(org._id) } }));
      assert.equal(r.status, 200);
      assert.equal(stripeState.sessions[0].success_url, 'https://app.acme.test/settings/billing?session_id={CHECKOUT_SESSION_ID}');
      assert.equal(stripeState.sessions[0].cancel_url, 'https://app.acme.test/settings/billing');

      domainService.resolveTenantFromRequest = async () => ({ hostname: 'app.other.test', orgId: 'someone-else' });
      r = await run(billingController.createCheckoutSession, asOwner(user, { body: { plan: 'agency', interval: 'month', orgId: String(org._id) } }));
      assert.equal(stripeState.sessions[1].success_url.startsWith(appUrl()), true);
      assert.equal(stripeState.sessions[1].cancel_url, `${appUrl()}/pricing`);
    } finally {
      domainService.resolveTenantFromRequest = realResolve;
    }
  });

  test('BIL-10: extra seats can be removed even when the plan has no seat price', async () => {
    const { user, org } = await owner();
    await paidSub(org, { planId: 'standard-monthly', purchasedExtraSeats: 2, stripeExtraSeatItemId: 'si_seat' });
    const TierConfig = require('../src/models/TierConfig');
    await TierConfig.collection.insertOne({ tier: 'standard', displayName: 'Standard', maxSeats: 1, extraSeatPrice: 0 });
    const seatService = require('../src/services/seatService');
    const realUsage = seatService.getSeatUsage;
    seatService.getSeatUsage = async () => ({ seatsUsed: 1, viewersUsed: 0 });
    try {
      const r = await run(billingController.updateExtraSeats, asOwner(user, { body: { orgId: String(org._id), quantity: 0 } }));
      assert.equal(r.status, 200);
      assert.deepEqual(stripeState.itemsDeleted, ['si_seat']);
      const add = await run(billingController.updateExtraSeats, asOwner(user, { body: { orgId: String(org._id), quantity: 1 } }));
      assert.equal(add.status, 400, 'adding is still refused on a plan without seats');
    } finally {
      seatService.getSeatUsage = realUsage;
    }
  });

  test('BIL-10: a yearly plan without a yearly seat price gets a clear code', async () => {
    const { user, org } = await owner();
    await paidSub(org, { planId: 'agency-yearly' });
    const TierConfig = require('../src/models/TierConfig');
    await TierConfig.collection.insertOne({ tier: 'agency', displayName: 'Agency', maxSeats: 15, extraSeatPrice: 10 });
    const r = await run(billingController.updateExtraSeats, asOwner(user, { body: { orgId: String(org._id), quantity: 1 } }));
    if (process.env.STRIPE_AGENCY_EXTRA_SEAT_YEARLY_PRICE_ID) {
      assert.equal(r.status, 200, 'a configured yearly seat price is used');
    } else {
      assert.equal(r.status, 400);
      assert.equal(r.body.code, 'SEATS_YEARLY_UNAVAILABLE');
    }
  });

  test('PLAN_INFO labels Pro and Agency with the pricing page model name', async () => {
    const { user, org } = await owner();
    await paidSub(org);
    stripeState.retrieve = (id) => ({ id, status: 'active', items: { data: [] } });
    const r = await run(billingController.getSubscription, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.body.plan.aiModel, 'Advanced');
    assert.equal(r.body.status, 'active');
    assert.equal(r.body.paymentFailed, false);
  });

  test('BIL-19: cancel preview counts what the Free plan would lock', async () => {
    const { user, org } = await owner();
    await paidSub(org);
    const TierConfig = require('../src/models/TierConfig');
    await TierConfig.collection.insertMany([
      { tier: 'free', displayName: 'Free', maxWorkspaces: 1, maxSeats: 1, clientViewers: 0, maxAiTrackerPlatforms: 2, custom: { whiteLabel: false } },
      { tier: 'agency', displayName: 'Agency', maxWorkspaces: 10, maxSeats: 15, clientViewers: null, custom: { whiteLabel: true } },
    ]);
    const Workspace = require('../src/models/Workspace');
    const OrgMember = require('../src/models/OrgMember');
    await Workspace.collection.insertMany([
      { organizationId: org._id, userId: user._id, name: 'W1', workspaceNumber: 1, isDefault: true, createdAt: new Date() },
      { organizationId: org._id, userId: user._id, name: 'W2', workspaceNumber: 2, createdAt: new Date() },
      { organizationId: org._id, userId: user._id, name: 'W3', workspaceNumber: 3, createdAt: new Date() },
    ]);
    await OrgMember.collection.insertMany([
      { organizationId: org._id, userId: new mongoose.Types.ObjectId(), role: 'editor', status: 'active' },
      { organizationId: org._id, userId: new mongoose.Types.ObjectId(), role: 'viewer', status: 'active' },
    ]);
    const r = await run(billingController.getCancelPreview, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.currentTier, 'agency');
    assert.equal(r.body.whiteLabelLost, true);
    assert.equal(r.body.locks.workspaces, 2);
    assert.equal(r.body.locks.editors, 1);
    assert.equal(r.body.locks.clientViewers, 1);
    assert.equal(r.body.freeEngineCap, 2);
  });
});
