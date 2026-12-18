'use strict';

/**
 * Launch pricing (px/SPEC.md P4-P16, K2, K3, K5, K6): billing endpoints and
 * platform webhooks against an in-memory Mongo replica set (credit grants use
 * transactions) and a fake Stripe.
 *
 *  - P4 the webhook answers 503 until the v2 price catalog is ready;
 *  - K5 GET /billing/prices shape (Agency monthly only, add-ons, founding, trial, packs);
 *  - P5/P11/P13/P16 checkout: plan body, sellable-only legacy priceId, Agency
 *    yearly refused, extra clients, trial params and eligibility, 3DS on Agency
 *    only, metadata, idempotency key, founding full;
 *  - P6 extra clients endpoint + webhook item sync, K2 overlay through getOrgTierConfig;
 *  - P10 change plan (upgrade now, downgrade by schedule);
 *  - P11 trial checkout (markers, fingerprint guard), conversion, trial_will_end;
 *  - P13 founding slots; P12 refund preview + admin execute; charge.refunded,
 *    disputes, early fraud warnings; P14 pack clawback;
 *  - P7 branded reports and P8 monthly client emails entitlement gates.
 */

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'launch-pricing-test-secret';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_launch';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// ── Fake Stripe (shared by every `new Stripe()`) ──
const S = {};
function resetStripe() {
  Object.assign(S, {
    retrieve: null,
    list: [],
    sessions: [],
    sessionOpts: [],
    subUpdates: [],
    subCancels: [],
    itemsCreated: [],
    itemsUpdated: [],
    itemsDeleted: [],
    schedCreated: [],
    schedUpdated: [],
    schedReleased: [],
    refunds: [],
    customersUpdated: [],
    pm: {},
    charges: {},
  });
}
resetStripe();
class FakeStripe {
  constructor() {
    this.subscriptions = {
      retrieve: async (id) => (S.retrieve ? S.retrieve(id) : { id, status: 'active', items: { data: [] } }),
      list: async () => ({ data: S.list }),
      update: async (id, p) => { S.subUpdates.push({ id, p }); return { id }; },
      cancel: async (id, p) => { S.subCancels.push({ id, p }); return { id, status: 'canceled' }; },
    };
    this.subscriptionItems = {
      create: async (p) => { S.itemsCreated.push(p); return { id: 'si_client_new' }; },
      update: async (id, p) => { S.itemsUpdated.push({ id, p }); return { id }; },
      del: async (id, p) => { S.itemsDeleted.push({ id, p }); return { id }; },
    };
    this.subscriptionSchedules = {
      create: async (p) => { S.schedCreated.push(p); return { id: 'sub_sched_1', phases: [{ start_date: 1_800_000_000, end_date: 1_802_592_000 }] }; },
      update: async (id, p) => { S.schedUpdated.push({ id, p }); return { id }; },
      release: async (id) => { S.schedReleased.push(id); return {}; },
      retrieve: async () => ({ phases: [] }),
    };
    this.paymentMethods = { retrieve: async (id) => S.pm[id] || {} };
    this.customers = {
      create: async () => ({ id: 'cus_new' }),
      update: async (id, p) => { S.customersUpdated.push({ id, p }); return { id }; },
    };
    this.checkout = {
      sessions: {
        create: async (p, o) => { S.sessions.push(p); S.sessionOpts.push(o); return { id: 'cs_1', url: 'https://stripe.test/cs_1' }; },
      },
    };
    this.billingPortal = { sessions: { create: async () => ({ url: 'https://stripe.test/portal' }) } };
    this.refunds = { create: async (p, o) => { S.refunds.push({ p, o }); return { id: `re_${S.refunds.length}` }; } };
    this.charges = { retrieve: async (id) => S.charges[id] || { id } };
    this.invoices = { retrieve: async (id) => ({ id, payments: { data: [{ payment: { payment_intent: 'pi_from_invoice' } }] } }) };
    this.webhooks = { constructEvent: (body) => body };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

// ── Email capture (stubbed before the controllers destructure them) ──
const templated = [];
const emailService = require('../src/utils/emailService');
emailService.sendEmail = async () => ({ messageId: 't' });
const emailPortalController = require('../src/controllers/emailPortalController');
emailPortalController.applyCustomTemplate = async (triggerId, opts) => {
  templated.push({ triggerId, data: { ...opts.data } });
  opts.subject = `subject ${triggerId}`;
  opts.html = '<p>x</p>';
};

const db = require('./aiTracker/helpers/db');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const Subscription = require('../src/models/Subscription');
const Credit = require('../src/models/Credit');
const UsageTracker = require('../src/models/UsageTracker');
const FoundingSlot = require('../src/models/FoundingSlot');
const TrialFingerprint = require('../src/models/TrialFingerprint');
const BrandConfig = require('../src/models/BrandConfig');
const { syncTiers } = require('../src/scripts/configTiers');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const priceCatalog = require('../src/services/billing/priceCatalog');
const webhookController = require('../src/controllers/webhookController');
const billingController = require('../src/controllers/billingController');
const adminController = require('../src/controllers/adminController');
const monthlyReportService = require('../src/services/monthlyReportService');
const brandService = require('../src/services/brandService');

const DAY = 24 * 60 * 60 * 1000;
const P = (key) => priceCatalog.priceIdFor(key);

before(async () => {
  await db.connect();
  webhookController._setReadyWaitMs(50);
  billingController._setCatalogWaitMs(50);
}, { timeout: 120_000 });
after(async () => {
  priceCatalog._resetForTests();
  await db.disconnect();
});
beforeEach(async () => {
  await db.clear();
  await syncTiers();
  tierService.clearTierCache();
  billingController._resetPriceCache();
  priceCatalog._setForTests();
  resetStripe();
  templated.length = 0;
});

let seq = 77000;
async function owner(name = 'Acme') {
  const user = await User.create({
    userId: seq++, email: `lp${seq}@example.com`, password: 'Correct-horse-1', verified: true, profile: { name: 'Olive' },
  });
  const org = await Organization.create({ name, slug: `lp-${user._id}`, ownerId: user._id, isPersonal: false });
  return { user, org };
}

async function paidSub(org, extra = {}) {
  return Subscription.create({
    organizationId: org._id,
    planId: 'agency-monthly',
    stripeSubscriptionId: `sub_${seq++}`,
    stripeCustomerId: `cus_${seq++}`,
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
      set() { return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const asOwner = (user, extra = {}) => ({ user: { userId: user._id, email: user.email }, ip: '127.0.0.1', headers: {}, ...extra });
const hook = (event) => run(webhookController.handleWebhook, { headers: { 'stripe-signature': 'x' }, body: { id: `evt_${seq++}`, ...event } });
const checkout = (user, org, body) => run(billingController.createCheckoutSession, asOwner(user, { body: { orgId: String(org._id), ...body } }));

function stripeSubOf(sub, { status = 'active', items = null, extra = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: sub.stripeSubscriptionId,
    status,
    customer: sub.stripeCustomerId,
    cancel_at_period_end: false,
    metadata: { organizationId: String(sub.organizationId) },
    current_period_start: now - 3 * 86400,
    current_period_end: now + 27 * 86400,
    items: { data: items || [{ id: 'si_plan', price: { id: P(`${sub.planId.split('-')[0]}-${sub.planId.split('-')[1]}`), unit_amount: 29900, currency: 'usd' }, quantity: 1 }] },
    ...extra,
  };
}

// ─── P4 gate, K5 prices ─────────────────────────────────────────

describe('P4 ready gate and K5 prices', () => {
  test('the webhook answers 503 while the price catalog is not ready (Stripe retries)', async () => {
    priceCatalog._resetForTests();
    const r = await hook({ type: 'customer.subscription.updated', data: { object: { id: 'sub_x', items: { data: [] } } } });
    assert.equal(r.status, 503);
  });

  test('checkout answers 503 PRICES_UNAVAILABLE while the catalog is not ready', async () => {
    const { user, org } = await owner();
    priceCatalog._resetForTests();
    const r = await checkout(user, org, { plan: 'pro', interval: 'month' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'PRICES_UNAVAILABLE');
    assert.equal(S.sessions.length, 0);
  });

  test('GET /billing/prices: K5 shape, Agency monthly only, add-ons, founding, trial, packs', async () => {
    const r = await run(billingController.getPrices, {});
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body.plans).sort(), ['agency', 'pro', 'standard']);
    assert.deepEqual(Object.keys(r.body.plans.agency), ['month']);
    assert.equal(r.body.plans.pro.month.amount, 129);
    assert.equal(r.body.plans.pro.year.amount, 1290);
    assert.equal(r.body.plans.standard.year.amount, 290);
    assert.equal(r.body.plans.agency.month.priceId, P('agency-monthly'));
    assert.equal(r.body.addOns.extraClient.month.amount, 19);
    assert.equal(r.body.addOns.extraSeat.month.amount, 10);
    assert.equal(r.body.addOns.extraSeat.year.amount, 120);
    assert.deepEqual(r.body.founding, { total: 50, remaining: 50 });
    assert.deepEqual(r.body.trial, { days: 14, tiers: ['pro', 'agency'] });
    assert.deepEqual(r.body.creditPacks.map((p) => p.credits), [1000, 3000, 10000]);
    const legacy = JSON.stringify(r.body);
    assert.ok(!legacy.includes('price_1Tqg'), 'never a legacy id');
  });
});

// ─── P5 / P11 / P13 / P16 checkout ──────────────────────────────

describe('checkout (P5, P11, P13, P16)', () => {
  test('plan + interval body: the v2 plan price, metadata, no trial, no 3DS on Pro, an idempotency key', async () => {
    const { user, org } = await owner();
    const r = await checkout(user, org, { plan: 'pro', interval: 'year', surface: 'pricing-page' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = S.sessions[0];
    assert.deepEqual(s.line_items, [{ price: P('pro-yearly'), quantity: 1 }]);
    assert.equal(s.payment_method_collection, 'if_required');
    assert.equal(s.payment_method_options, undefined, '3DS is Agency only');
    assert.equal(s.subscription_data.trial_period_days, undefined);
    assert.equal(s.subscription_data.metadata.tier, 'professional');
    assert.equal(s.subscription_data.metadata.organizationId, String(org._id));
    assert.match(S.sessionOpts[0].idempotencyKey, new RegExp(`^checkout-${org._id}-\\d+-[0-9a-f]{24}$`));
    // A double click in the same minute sends the same key.
    await checkout(user, org, { plan: 'pro', interval: 'year', surface: 'pricing-page' });
    assert.equal(S.sessionOpts[1].idempotencyKey, S.sessionOpts[0].idempotencyKey);
  });

  test('a legacy priceId is accepted only when it is a sellable v2 PLAN price (the $99 hole is closed)', async () => {
    const { user, org } = await owner();
    let r = await checkout(user, org, { priceId: P('standard-monthly') });
    assert.equal(r.status, 200);
    assert.equal(S.sessions[0].line_items[0].price, P('standard-monthly'));
    for (const bad of ['price_1TqgFlPViW8Lznb83LUTC8zG', P('pro-extra-seat-monthly'), P('credits-1k'), 'price_unknown']) {
      r = await checkout(user, org, { priceId: bad });
      assert.equal(r.status, 400, bad);
      assert.equal(r.body.code, 'PRICE_NOT_SELLABLE');
    }
    assert.equal(S.sessions.length, 1);
  });

  test('Agency yearly is refused (400 INTERVAL_UNAVAILABLE)', async () => {
    const { user, org } = await owner();
    const r = await checkout(user, org, { plan: 'agency', interval: 'year' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'INTERVAL_UNAVAILABLE');
  });

  test('Agency: extra clients as a second line item, 3DS on the initial payment, tier in customer metadata', async () => {
    const { user, org } = await owner();
    const r = await checkout(user, org, { plan: 'agency', interval: 'month', extraClients: 3 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = S.sessions[0];
    assert.deepEqual(s.line_items, [
      { price: P('agency-monthly'), quantity: 1 },
      { price: P('agency-extra-client-monthly'), quantity: 3 },
    ]);
    assert.deepEqual(s.payment_method_options, { card: { request_three_d_secure: 'any' } });
    assert.equal(s.subscription_data.metadata.extra_clients, '3');
    assert.equal(S.customersUpdated[0].p.metadata.tier, 'agency');
  });

  test('extra clients: above 25 -> 400 EXTRA_CLIENTS_MAX with the sales link; not on Pro', async () => {
    const { user, org } = await owner();
    let r = await checkout(user, org, { plan: 'agency', interval: 'month', extraClients: 26 });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'EXTRA_CLIENTS_MAX');
    assert.match(r.body.salesUrl, /^mailto:sales@suparank\.ai/);
    r = await checkout(user, org, { plan: 'pro', interval: 'month', extraClients: 1 });
    assert.equal(r.body.code, 'EXTRA_CLIENTS_AGENCY_ONLY');
  });

  test('trial: 14 days, card always collected, cancel without a card; no add-ons; eligibility enforced', async () => {
    const { user, org } = await owner();
    let r = await checkout(user, org, { plan: 'pro', interval: 'month', trial: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = S.sessions[0];
    assert.equal(s.subscription_data.trial_period_days, 14);
    assert.equal(s.payment_method_collection, 'always');
    assert.deepEqual(s.subscription_data.trial_settings, { end_behavior: { missing_payment_method: 'cancel' } });
    assert.equal(s.metadata.trial, '1');

    r = await checkout(user, org, { plan: 'agency', interval: 'month', trial: true, extraClients: 2 });
    assert.equal(r.body.code, 'TRIAL_NO_ADDONS');
    r = await checkout(user, org, { plan: 'standard', interval: 'month', trial: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'TRIAL_TIER');

    await User.updateOne({ _id: user._id }, { $set: { trialUsedAt: new Date() } });
    r = await checkout(user, org, { plan: 'pro', interval: 'month', trial: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'TRIAL_NOT_ELIGIBLE');
    assert.equal(r.body.reason, 'OWNER_TRIAL_USED');
  });

  test('an org that already had a subscription gets no trial', async () => {
    const { user, org } = await owner();
    await paidSub(org, { status: 'canceled' });
    const r = await checkout(user, org, { plan: 'pro', interval: 'month', trial: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'PREVIOUS_SUBSCRIPTION');
  });

  test('founding: accepted while slots remain (metadata), 409 FOUNDING_FULL at 50', async () => {
    const { user, org } = await owner();
    let r = await checkout(user, org, { plan: 'agency', interval: 'month', founding: true, caseStudy: true });
    assert.equal(r.status, 200);
    assert.equal(S.sessions[0].subscription_data.metadata.founding, '1');
    assert.equal(S.sessions[0].subscription_data.metadata.case_study, '1');
    r = await checkout(user, org, { plan: 'pro', interval: 'month', founding: true });
    assert.equal(r.body.code, 'FOUNDING_AGENCY_ONLY');
    await FoundingSlot.insertMany(Array.from({ length: 50 }, (_, i) => ({
      slot: i + 1, organizationId: new mongoose.Types.ObjectId(), lockedUntil: new Date(Date.now() + 365 * DAY),
    })));
    r = await checkout(user, org, { plan: 'agency', interval: 'month', founding: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'FOUNDING_FULL');
    billingController._resetPriceCache();
    const prices = await run(billingController.getPrices, {});
    assert.equal(prices.body.founding.remaining, 0);
  });
});

// ─── P6 extra clients + K2 overlay ──────────────────────────────

describe('P6 extra clients and the K2 overlay', () => {
  test('buy, raise, lower and remove: Stripe item with the right proration, overlay follows', async () => {
    const { user, org } = await owner();
    await paidSub(org);
    const call = (quantity) => run(billingController.updateExtraClients, asOwner(user, { body: { orgId: String(org._id), quantity } }));

    let r = await call(3);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(S.itemsCreated[0], { subscription: (await Subscription.findOne({ organizationId: org._id })).stripeSubscriptionId, price: P('agency-extra-client-monthly'), quantity: 3, proration_behavior: 'always_invoice' });
    assert.equal(r.body.effectiveMaxWorkspaces, 18);
    let { config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(config.maxWorkspaces, 18);
    assert.equal(config.maxAiTrackerDailyPrompts, 180);
    assert.equal(config.effective.extraClients, 3);

    r = await call(5);
    assert.equal(S.itemsUpdated[0].p.proration_behavior, 'always_invoice');
    r = await call(1);
    assert.equal(S.itemsUpdated[1].p.proration_behavior, 'create_prorations');
    r = await call(0);
    assert.equal(S.itemsDeleted[0].p.proration_behavior, 'create_prorations');
    ({ config } = await tierService.getOrgTierConfig(org._id));
    assert.equal(config.maxWorkspaces, 15);
    const sub = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(sub.purchasedExtraClients, 0);
    assert.equal(sub.stripeExtraClientItemId, null);
  });

  test('refusals: above 25, a non-Agency plan, a trial, a disputed account', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org);
    const call = (quantity) => run(billingController.updateExtraClients, asOwner(user, { body: { orgId: String(org._id), quantity } }));
    let r = await call(26);
    assert.equal(r.body.code, 'EXTRA_CLIENTS_MAX');
    await Subscription.updateOne({ _id: sub._id }, { $set: { status: 'trialing' } });
    tierService.clearTierCache();
    r = await call(1);
    assert.equal(r.body.code, 'TRIAL_NO_ADDONS');
    await Subscription.updateOne({ _id: sub._id }, { $set: { status: 'active', disputedAt: new Date() } });
    r = await call(1);
    assert.equal(r.body.code, 'ACCOUNT_UNDER_REVIEW');
    await Subscription.updateOne({ _id: sub._id }, { $set: { planId: 'pro-monthly', disputedAt: null } });
    r = await call(1);
    assert.equal(r.body.code, 'EXTRA_CLIENTS_AGENCY_ONLY');
    assert.equal(S.itemsCreated.length, 0);
  });

  test('admin entitlementOverrides and the trial caps flow through getOrgTierConfig', async () => {
    const { org } = await owner();
    await paidSub(org, { status: 'trialing', trialEndsAt: new Date(Date.now() + 10 * DAY) });
    let { config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(config.maxWorkspaces, 3);
    assert.equal(config.creditsPerMonth, 1000);
    assert.ok(config.effective.trial.endsAt instanceof Date);
    await Organization.updateOne({ _id: org._id }, { $set: { entitlementOverrides: { maxWorkspaces: 60 } } });
    tierService.invalidateOrgEntitlement(org._id);
    ({ config } = await tierService.getOrgTierConfig(org._id));
    assert.equal(config.maxWorkspaces, 60);
    const raw = await tierService.getTierConfig('agency');
    assert.equal(raw.maxWorkspaces, 15, 'getTierConfig stays raw');
  });

  test('workspace cap on Agency offers an extra client ($19); one extra client opens a 16th workspace', async () => {
    const Workspace = require('../src/models/Workspace');
    const workspaceController = require('../src/controllers/workspaceController');
    const { user, org } = await owner();
    const sub = await paidSub(org);
    await Workspace.collection.insertMany(Array.from({ length: 15 }, (_, i) => ({
      workspaceNumber: 900000 + seq * 20 + i, name: `Client ${i}`, organizationId: org._id, userId: user._id, members: [],
    })));
    const create = (name) => run(workspaceController.createWorkspace, asOwner(user, { body: { name, organizationId: String(org._id) } }));
    let r = await create('Client 16');
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'QUOTA_EXCEEDED');
    assert.deepEqual(r.body.addOn, { kind: 'extra-client', price: 19, remaining: 25 });
    assert.match(r.body.error, /\$19 a month/);
    await Subscription.updateOne({ _id: sub._id }, { $set: { purchasedExtraClients: 1 } });
    tierService.invalidateOrgEntitlement(org._id);
    r = await create('Client 16');
    assert.equal(r.status, 201, JSON.stringify(r.body));
  });

  test('admin sets entitlementOverrides (validated, audited) and the overlay applies them', async () => {
    const { org } = await owner();
    await paidSub(org);
    const req = (overrides) => ({ params: { orgId: String(org._id) }, body: { overrides }, user: { userId: new mongoose.Types.ObjectId() }, headers: {}, ip: '127.0.0.1' });
    let r = await run(adminController.updateEntitlementOverrides, req({ maxExtraClients: 35, custom: { monthlyClientEmails: true } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await Subscription.updateOne({ organizationId: org._id }, { $set: { purchasedExtraClients: 30 } });
    tierService.invalidateOrgEntitlement(org._id);
    const { config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(config.maxWorkspaces, 45, '15 + 30 extra clients above the 25 default');
    assert.equal((await run(adminController.updateEntitlementOverrides, req({ tier: 'agency' }))).status, 400);
    assert.equal((await run(adminController.updateEntitlementOverrides, req({ maxSeats: -1 }))).status, 400);
    assert.equal((await run(adminController.updateEntitlementOverrides, req({ custom: { saasMode: true } }))).status, 400);
    r = await run(adminController.updateEntitlementOverrides, req(null));
    assert.equal(r.body.entitlementOverrides, null);
    assert.equal((await Organization.findById(org._id).lean()).entitlementOverrides, null);
  });

  test('getSubscription reports the add-ons, the total of every item, trial and founding', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { purchasedExtraClients: 2, foundingLock: { slot: 7, lockedUntil: new Date(Date.now() + 700 * DAY) } });
    S.retrieve = () => stripeSubOf(sub, {
      items: [
        { id: 'si_plan', price: { id: P('agency-monthly'), unit_amount: 29900, currency: 'usd', recurring: { interval: 'month' } }, quantity: 1 },
        { id: 'si_client', price: { id: P('agency-extra-client-monthly'), unit_amount: 1900, currency: 'usd', recurring: { interval: 'month' } }, quantity: 2 },
      ],
    });
    const r = await run(billingController.getSubscription, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.extraClients, 2);
    assert.equal(r.body.maxExtraClients, 25);
    assert.equal(r.body.extraClientPrice, 19);
    assert.equal(r.body.extraClientsPurchasable, true);
    assert.equal(r.body.billing.amount, 299);
    assert.equal(r.body.billing.totalAmount, 337);
    assert.equal(r.body.founding.slot, 7);
    assert.equal(r.body.trial, null);
  });

  test('the Free answer says whether a trial can start', async () => {
    const { user, org } = await owner();
    const r = await run(billingController.getSubscription, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.body.planId, 'free');
    assert.equal(r.body.trialEligible, true);
    assert.equal(r.body.trialDays, 14);
  });
});

// ─── P10 change plan ────────────────────────────────────────────

describe('P10 change plan in-app', () => {
  test('upgrade Pro -> Agency now: plan item swapped, seats moved to the Agency seat price, always_invoice', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { planId: 'pro-monthly', purchasedExtraSeats: 2 });
    S.retrieve = () => stripeSubOf(sub, {
      items: [
        { id: 'si_plan', price: { id: P('pro-monthly') }, quantity: 1 },
        { id: 'si_seat', price: { id: P('pro-extra-seat-monthly') }, quantity: 2 },
      ],
    });
    const r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'agency', interval: 'month' } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.direction, 'upgrade');
    const u = S.subUpdates[0].p;
    assert.equal(u.proration_behavior, 'always_invoice');
    assert.deepEqual(u.items, [
      { id: 'si_plan', price: P('agency-monthly') },
      { id: 'si_seat', price: P('agency-extra-seat-monthly'), quantity: 2 },
    ]);
    assert.equal(u.metadata.tier, 'agency');
  });

  test('downgrade Agency -> Pro at the period end by schedule; the extra-client item is dropped in the next phase', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { purchasedExtraClients: 4 });
    S.retrieve = () => stripeSubOf(sub, {
      items: [
        { id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 },
        { id: 'si_client', price: { id: P('agency-extra-client-monthly') }, quantity: 4 },
      ],
      extra: { schedule: 'sub_sched_old' },
    });
    const r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'pro', interval: 'month' } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.direction, 'downgrade');
    assert.deepEqual(r.body.dropped, { seats: 0, clients: 4 });
    assert.deepEqual(S.schedReleased, ['sub_sched_old']);
    assert.equal(S.schedCreated[0].from_subscription, sub.stripeSubscriptionId);
    const phases = S.schedUpdated[0].p.phases;
    assert.equal(S.schedUpdated[0].p.end_behavior, 'release');
    assert.deepEqual(phases[0].items, [{ price: P('agency-monthly'), quantity: 1 }, { price: P('agency-extra-client-monthly'), quantity: 4 }]);
    assert.deepEqual(phases[1].items, [{ price: P('pro-monthly'), quantity: 1 }]);
    assert.equal(phases[1].start_date, phases[0].end_date);
    assert.equal(S.subUpdates.length, 0, 'nothing changes before the period end');
  });

  test('refusals: same plan, Agency yearly, while trialing', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org);
    const call = (body) => run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), ...body } }));
    assert.equal((await call({ plan: 'agency', interval: 'month' })).body.code, 'SAME_PLAN');
    assert.equal((await call({ plan: 'agency', interval: 'year' })).body.code, 'INTERVAL_UNAVAILABLE');
    await Subscription.updateOne({ _id: sub._id }, { $set: { status: 'trialing' } });
    assert.equal((await call({ plan: 'pro', interval: 'month' })).body.code, 'TRIAL_ACTIVE');
  });

  test('the Stripe portal plan switch is refused for a multi-item subscription (USE_CHANGE_PLAN)', async () => {
    const { user, org } = await owner();
    await paidSub(org, { purchasedExtraClients: 1 });
    const r = await run(billingController.createCustomerPortal, asOwner(user, { body: { orgId: String(org._id), flow: 'subscription_update' } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'USE_CHANGE_PLAN');
  });
});

// ─── P11 trial lifecycle, P13 founding, P6 sync (webhooks) ──────

function checkoutEvent(org, user, subId, metadata = {}) {
  return {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: `cs_${seq++}`, mode: 'subscription', subscription: subId, customer: `cus_${seq++}`,
        metadata: { organizationId: String(org._id), userId: String(user._id), ...metadata },
      },
    },
  };
}

describe('webhooks: trial, founding, extra-client sync', () => {
  test('a trial checkout stores the trial, marks owner + org, records the card and grants the capped 1,000 credits', async () => {
    const { user, org } = await owner();
    const now = Math.floor(Date.now() / 1000);
    S.retrieve = (id) => ({
      id, status: 'trialing', trial_start: now, trial_end: now + 14 * 86400,
      default_payment_method: { id: 'pm_1', card: { brand: 'visa', last4: '4242', exp_month: 1, exp_year: 2030, fingerprint: 'fp_A' } },
      current_period_start: now, current_period_end: now + 14 * 86400,
      items: { data: [{ id: 'si_plan', price: { id: P('pro-monthly') }, quantity: 1 }] },
    });
    const r = await hook(checkoutEvent(org, user, 'sub_trial_1', { trial: '1' }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sub = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(sub.status, 'trialing');
    assert.ok(sub.trialEndsAt instanceof Date);
    assert.equal(sub.cardFingerprint, 'fp_A');
    assert.ok((await User.findById(user._id).lean()).trialUsedAt);
    assert.ok((await Organization.findById(org._id).lean()).trialUsedAt);
    assert.equal(await TrialFingerprint.countDocuments({ fingerprint: 'fp_A' }), 1);
    const credit = await Credit.findOne({ organizationId: org._id }).lean();
    assert.equal(credit.subscriptionCredits, 1000, 'trial grant is capped at 1,000');
    assert.equal(S.subUpdates.length, 0);
  });

  test('a card that already had a trial ends the new trial at once (trial_end now)', async () => {
    await TrialFingerprint.create({ fingerprint: 'fp_B', stripeSubscriptionId: 'sub_earlier' });
    const { user, org } = await owner();
    const now = Math.floor(Date.now() / 1000);
    S.retrieve = (id) => ({
      id, status: 'trialing', trial_end: now + 14 * 86400,
      default_payment_method: { id: 'pm_2', card: { fingerprint: 'fp_B' } },
      items: { data: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }] },
    });
    await hook(checkoutEvent(org, user, 'sub_trial_2'));
    assert.deepEqual(S.subUpdates[0], { id: 'sub_trial_2', p: { trial_end: 'now', proration_behavior: 'none' } });
  });

  test('trial -> active: full month of credits on the new anchor, this month\'s article count reset', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, { status: 'trialing', planId: 'agency-monthly' });
    await creditService.grantSubscriptionCredits(org._id, 1000, null);
    const period = tierService.getPeriod('monthly');
    await UsageTracker.create({ organizationId: org._id, period, articlesCreated: 7 });
    const r = await hook({ type: 'customer.subscription.updated', created: Math.floor(Date.now() / 1000), data: { object: stripeSubOf(sub, { status: 'active' }) } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await Subscription.findById(sub._id).lean();
    assert.equal(after.status, 'active');
    assert.ok(after.trialConvertedAt instanceof Date);
    const credit = await Credit.findOne({ organizationId: org._id }).lean();
    assert.equal(credit.subscriptionCredits, 15000, 'the full Agency month');
    assert.equal((await UsageTracker.findOne({ organizationId: org._id, period }).lean()).articlesCreated, 0);
  });

  test('customer.subscription.trial_will_end emails the owner once per trial end', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, { status: 'trialing', planId: 'pro-monthly' });
    const ev = () => ({ type: 'customer.subscription.trial_will_end', data: { object: stripeSubOf(sub, { status: 'trialing', extra: { trial_end: Math.floor(Date.now() / 1000) + 3 * 86400 } }) } });
    await hook(ev());
    await hook(ev());
    const sent = templated.filter((t) => t.triggerId === 'trial_ending');
    assert.equal(sent.length, 1);
    assert.match(sent[0].data.billingUrl, /\/settings\/billing$/);
    assert.match(sent[0].data.amount, /^\$\d+\.\d\d USD$/);
  });

  test('extra-client item sync on subscription.updated (and removal), seats untouched', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    const withItems = (items) => ({ type: 'customer.subscription.updated', data: { object: stripeSubOf(sub, { items }) } });
    await hook(withItems([
      { id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 },
      { id: 'si_client', price: { id: P('agency-extra-client-monthly') }, quantity: 4 },
    ]));
    let row = await Subscription.findById(sub._id).lean();
    assert.equal(row.purchasedExtraClients, 4);
    assert.equal(row.stripeExtraClientItemId, 'si_client');
    await hook(withItems([{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }]));
    row = await Subscription.findById(sub._id).lean();
    assert.equal(row.purchasedExtraClients, 0);
    assert.equal(row.purchasedExtraSeats, 0);
  });

  test('founding: the first Agency checkouts claim slots 1, 2 and lock 24 months; remaining drops', async () => {
    const claims = [];
    for (let i = 0; i < 2; i++) {
      const { user, org } = await owner(`Agency ${i}`);
      S.retrieve = (id) => ({ id, status: 'active', items: { data: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }] } });
      const r = await hook(checkoutEvent(org, user, `sub_found_${i}`, { founding: '1', case_study: '1' }));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      claims.push(await Subscription.findOne({ organizationId: org._id }).lean());
    }
    assert.deepEqual(claims.map((c) => c.foundingLock.slot), [1, 2]);
    const months = (claims[0].foundingLock.lockedUntil - claims[0].foundingLock.claimedAt) / (30.4 * DAY);
    assert.ok(months > 23.5 && months < 24.5, `~24 months (${months})`);
    assert.equal(claims[0].foundingLock.caseStudyAgreed, true);
    assert.equal(claims[0].foundingLock.extraClientPriceId, P('agency-extra-client-monthly'));
    assert.ok(S.subUpdates.some((u) => u.p.metadata?.founding_slot === '1'));
    billingController._resetPriceCache();
    const prices = await run(billingController.getPrices, {});
    assert.equal(prices.body.founding.remaining, 48);
  });

  test('invoice.payment_succeeded stores the payment intent (basil invoice.payments shape)', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await hook({
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_1', amount_paid: 29900, currency: 'usd', created: Math.floor(Date.now() / 1000), billing_reason: 'subscription_create', parent: { subscription_details: { subscription: sub.stripeSubscriptionId } } } },
    });
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.paymentHistory[0].paymentIntentId, 'pi_from_invoice');
    assert.equal(row.paymentHistory[0].billingReason, 'subscription_create');
  });
});

// ─── P12 refunds, disputes, fraud; P14 pack clawback ────────────

describe('refunds, disputes, fraud warnings, pack clawback', () => {
  async function fulfilPack(org, pi = 'pi_pack_1') {
    await webhookController.fulfillCreditPackPurchase({
      id: `cs_pack_${seq++}`, mode: 'payment', payment_status: 'paid', payment_intent: pi,
      metadata: { organizationId: String(org._id), creditPackId: 'credits-1k', credits: '1000' },
    });
  }

  test('a fully refunded pack claws back only what is unspent (idempotent per refund)', async () => {
    const { org } = await owner();
    await fulfilPack(org);
    await Credit.updateOne({ organizationId: org._id }, { $set: { generalCredits: 700 } }); // 300 spent
    const charge = { id: 'ch_pack', payment_intent: 'pi_pack_1', amount: 2500, amount_refunded: 2500, refunded: true, customer: 'cus_x' };
    await hook({ type: 'charge.refunded', data: { object: charge } });
    await hook({ type: 'charge.refunded', data: { object: charge } }); // a different event id, same refund
    const credit = await Credit.findOne({ organizationId: org._id }).lean();
    assert.equal(credit.generalCredits, 0);
  });

  test('a half refund claws back half the pack, from the unspent balance', async () => {
    const { org } = await owner();
    await fulfilPack(org, 'pi_pack_2');
    await hook({ type: 'charge.refunded', data: { object: { id: 'ch_half', payment_intent: 'pi_pack_2', amount: 2500, amount_refunded: 1250, refunded: false } } });
    assert.equal((await Credit.findOne({ organizationId: org._id }).lean()).generalCredits, 500);
  });

  test('charge.refunded on a subscription invoice marks the payment refunded and records the refund', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, {
      paymentHistory: [{ invoiceId: 'in_9', amount: 299, status: 'paid', paymentIntentId: 'pi_sub_9', date: new Date() }],
    });
    await hook({
      type: 'charge.refunded',
      data: { object: { id: 'ch_9', payment_intent: 'pi_sub_9', customer: sub.stripeCustomerId, amount: 29900, amount_refunded: 29900, refunded: true, currency: 'usd', refunds: { data: [{ id: 're_9', amount: 29900, metadata: { suparank_reason: 'usage_policy' } }] } } },
    });
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.paymentHistory[0].status, 'refunded');
    assert.equal(row.paymentHistory[0].amountRefunded, 299);
    assert.equal(row.refunds[0].refundId, 're_9');
    assert.equal(row.refunds[0].reason, 'usage_policy');
  });

  test('a dispute flags the account; an early fraud warning refunds in full and cancels at once', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    S.charges.ch_d = { id: 'ch_d', customer: sub.stripeCustomerId, refunded: false };
    await hook({ type: 'charge.dispute.created', data: { object: { id: 'dp_1', charge: 'ch_d', amount: 29900, reason: 'fraudulent' } } });
    let row = await Subscription.findById(sub._id).lean();
    assert.ok(row.disputedAt instanceof Date);
    assert.equal(row.riskFlag, 'dispute');

    await hook({ type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', charge: 'ch_d' } } });
    assert.deepEqual(S.refunds[0].p, { charge: 'ch_d', reason: 'fraudulent', metadata: { suparank_reason: 'early_fraud_warning' } });
    assert.equal(S.refunds[0].o.idempotencyKey, 'efw-refund-issfr_1');
    assert.deepEqual(S.subCancels[0], { id: sub.stripeSubscriptionId, p: { prorate: false } });
    row = await Subscription.findById(sub._id).lean();
    assert.equal(row.riskFlag, 'early_fraud_warning');
  });
});

describe('P12 refund by usage: preview and admin execute', () => {
  async function subWithInvoice(org, { firstPaidDaysAgo = 5, amount = 299 } = {}) {
    return paidSub(org, {
      currentPeriodStart: new Date(Date.now() - firstPaidDaysAgo * DAY),
      paymentHistory: [{ invoiceId: 'in_first', amount, status: 'paid', paymentIntentId: 'pi_first', date: new Date(Date.now() - firstPaidDaysAgo * DAY) }],
    });
  }

  test('owner preview: no usage -> full refund; half the credits used -> half back; window passed -> none', async () => {
    const { user, org } = await owner();
    const sub = await subWithInvoice(org);
    const preview = () => run(billingController.getRefundPreview, asOwner(user, { query: { orgId: String(org._id) } }));
    let r = await preview();
    assert.equal(r.status, 200);
    assert.equal(r.body.eligible, true);
    assert.equal(r.body.fullRefund, true);
    assert.equal(r.body.refundAmount, 299);

    const CreditTransaction = require('../src/models/CreditTransaction');
    await CreditTransaction.create({ organizationId: org._id, type: 'deduction', amount: -7500, pool: 'subscription', status: 'confirmed' });
    r = await preview();
    assert.equal(r.body.usage.credits.share, 0.5);
    assert.equal(r.body.fullRefund, false);
    assert.equal(r.body.refundAmount, 149.5);

    await Subscription.updateOne({ _id: sub._id }, { $set: { 'paymentHistory.0.date': new Date(Date.now() - 31 * DAY) } });
    r = await preview();
    assert.equal(r.body.eligible, false);
    assert.equal(r.body.reason, 'WINDOW_PASSED');
  });

  test('admin execute: refunds the last invoice by its payment intent, cancels, records, refuses a second time', async () => {
    const { org } = await owner();
    const sub = await subWithInvoice(org, { amount: 129 });
    const req = (body) => ({ params: { subId: String(sub._id) }, body, user: { userId: new mongoose.Types.ObjectId() }, headers: {}, ip: '127.0.0.1' });
    let r = await run(adminController.refundSubscription, req({}));
    assert.equal(r.body.executed, false);
    assert.equal(r.body.preview.refundAmount, 129);
    assert.equal(S.refunds.length, 0);

    r = await run(adminController.refundSubscription, req({ confirm: true }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.executed, true);
    assert.equal(S.refunds[0].p.payment_intent, 'pi_first');
    assert.equal(S.refunds[0].p.amount, 12900);
    assert.equal(S.refunds[0].p.metadata.suparank_reason, 'usage_policy');
    assert.deepEqual(S.subCancels[0], { id: sub.stripeSubscriptionId, p: { prorate: false } });
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.refunds[0].reason, 'usage_policy');

    r = await run(adminController.refundSubscription, req({ confirm: true }));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'ALREADY_REFUNDED');
  });
});

// ─── P7 / P8 entitlement gates ──────────────────────────────────

describe('P7 branded reports and P8 monthly client emails', () => {
  test('monthly client emails: Agency yes; Pro and Standard no (schedules kept, not sent); Free no', async () => {
    const a = await owner('A');
    await paidSub(a.org, { planId: 'agency-monthly' });
    const p = await owner('P');
    await paidSub(p.org, { planId: 'pro-monthly' });
    const f = await owner('F');
    assert.equal(await monthlyReportService.orgAllowsMonthlyEmails(a.org._id), true);
    assert.equal(await monthlyReportService.orgAllowsMonthlyEmails(p.org._id), false);
    assert.equal(await monthlyReportService.orgAllowsMonthlyEmails(f.org._id), false);
  });

  test('branded reports: Pro gets its name, logo and colour as "Prepared by"; Standard does not', async () => {
    const p = await owner('Pro Co');
    await paidSub(p.org, { planId: 'pro-monthly' });
    await BrandConfig.create({
      scopeKey: BrandConfig.scopeKeyFor(p.org._id), organizationId: p.org._id,
      productName: 'Pro Agency', logoUrl: 'https://cdn.example.com/logo.png', primaryColor: '#112233',
    });
    const rb = await brandService.getReportBrandForOrg(p.org._id);
    assert.deepEqual(rb, { preparedBy: 'Pro Agency', logoUrl: 'https://cdn.example.com/logo.png', logoIconUrl: '', primaryColor: '#112233' });
    assert.equal(await brandService.isBrandedReportsEntitled(p.org._id), true);
    assert.equal(await brandService.isWhiteLabelEntitled(p.org._id), false, 'full white-label stays Agency');

    const s = await owner('Std Co');
    await paidSub(s.org, { planId: 'standard-monthly' });
    await BrandConfig.create({ scopeKey: BrandConfig.scopeKeyFor(s.org._id), organizationId: s.org._id, productName: 'Std' });
    assert.equal(await brandService.getReportBrandForOrg(s.org._id), null);
  });

  test('credit packs: Free is refused with PACKS_PAID_ONLY', async () => {
    const { user, org } = await owner();
    const r = await run(billingController.createCreditPackCheckout, asOwner(user, { body: { orgId: String(org._id), packId: 'credits-1k' } }));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'PACKS_PAID_ONLY');
  });
});
