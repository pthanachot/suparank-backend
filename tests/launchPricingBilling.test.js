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
// The trial card guard runs in live mode only (deploy review); these tests
// exercise it on a test key.
process.env.TRIAL_CARD_GUARD_TEST = 'on';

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
    refundLists: {},
    customersUpdated: [],
    pm: {},
    charges: {},
    // Review fix tests: what a charge-now call does (null = paid at once).
    updateResult: null, // (id, params) => subscription | throws
    pendingAfterItems: null, // subscription returned by the re-read after an item change
    itemError: null, // error thrown by subscriptionItems.create/update
    portalSessions: [],
    portalConfigs: [],
    portalConfigsCreated: [],
    portalConfigError: null,
  });
}
resetStripe();
class FakeStripe {
  constructor() {
    this.subscriptions = {
      retrieve: async (id, opts) => {
        if (S.pendingAfterItems && opts?.expand?.includes('latest_invoice')) return S.pendingAfterItems;
        return S.retrieve ? S.retrieve(id) : { id, status: 'active', items: { data: [] } };
      },
      list: async () => ({ data: S.list }),
      update: async (id, p) => { S.subUpdates.push({ id, p }); return S.updateResult ? S.updateResult(id, p) : { id }; },
      cancel: async (id, p) => { S.subCancels.push({ id, p }); return { id, status: 'canceled' }; },
    };
    this.subscriptionItems = {
      create: async (p) => { S.itemsCreated.push(p); if (S.itemError) throw S.itemError; return { id: 'si_client_new' }; },
      update: async (id, p) => { S.itemsUpdated.push({ id, p }); if (S.itemError) throw S.itemError; return { id }; },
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
    this.billingPortal = {
      sessions: { create: async (p) => { S.portalSessions.push(p); return { url: 'https://stripe.test/portal' }; } },
      configurations: {
        list: async () => { if (S.portalConfigError) throw S.portalConfigError; return { data: S.portalConfigs, has_more: false }; },
        create: async (p, o) => { S.portalConfigsCreated.push({ p, o }); const c = { id: `bpc_${S.portalConfigsCreated.length}`, active: true, ...p }; S.portalConfigs.push(c); return c; },
      },
    };
    this.refunds = {
      create: async (p, o) => { S.refunds.push({ p, o }); return { id: `re_${S.refunds.length}` }; },
      list: async (p) => ({ data: S.refundLists[p.charge] || [] }),
    };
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
    assert.match(r.body.salesUrl, /^mailto:support@suparank\.ai/, 'one sales mailbox (the pricing page uses support@)');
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
    assert.deepEqual(S.itemsCreated[0], {
      subscription: (await Subscription.findOne({ organizationId: org._id })).stripeSubscriptionId,
      price: P('agency-extra-client-monthly'),
      quantity: 3,
      proration_behavior: 'always_invoice',
      payment_behavior: 'pending_if_incomplete',
    });
    assert.equal(r.body.effectiveMaxWorkspaces, 18);
    let { config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(config.maxWorkspaces, 18);
    assert.equal(config.maxAiTrackerDailyPrompts, 180);
    assert.equal(config.effective.extraClients, 3);

    r = await call(5);
    assert.equal(S.itemsUpdated[0].p.proration_behavior, 'always_invoice');
    assert.equal(S.itemsUpdated[0].p.payment_behavior, 'pending_if_incomplete', 'an increase applies only once paid');
    r = await call(1);
    assert.equal(S.itemsUpdated[1].p.proration_behavior, 'create_prorations');
    assert.equal(S.itemsUpdated[1].p.payment_behavior, undefined, 'a decrease charges nothing');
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
    // aud/SPEC.md D1: a deal can carry more AI Audits.
    assert.equal((await run(adminController.updateEntitlementOverrides, req({ maxVisibilityAuditsPerMonth: 400 }))).status, 200);
    assert.equal((await tierService.getOrgTierConfig(org._id)).config.maxVisibilityAuditsPerMonth, 400);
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
    assert.equal(u.billing_cycle_anchor, 'now', 'money review: an upgrade starts a new billing cycle');
    assert.equal(u.payment_behavior, 'pending_if_incomplete', 'applied only once the proration is paid');
    assert.deepEqual(u.expand, ['latest_invoice']);
    assert.equal(u.metadata, undefined, 'metadata goes in its own call');
    assert.deepEqual(u.items, [
      { id: 'si_plan', price: P('agency-monthly') },
      { id: 'si_seat', price: P('agency-extra-seat-monthly'), quantity: 2 },
    ]);
    assert.deepEqual(S.subUpdates[1].p, { metadata: { tier: 'agency', plan: 'agency', interval: 'month' } });
  });

  test('review fix: a declined upgrade stays pending (402 PAYMENT_PENDING with the invoice link); nothing else changes', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { planId: 'standard-monthly' });
    S.retrieve = () => stripeSubOf(sub, { items: [{ id: 'si_plan', price: { id: P('standard-monthly') }, quantity: 1 }] });
    S.updateResult = (id) => ({
      id, status: 'active',
      pending_update: { expires_at: Math.floor(Date.now() / 1000) + 23 * 3600, subscription_items: [{ id: 'si_plan', price: P('agency-monthly') }] },
      latest_invoice: { id: 'in_pending', hosted_invoice_url: 'https://invoice.stripe.com/i/in_pending' },
    });
    const r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'agency', interval: 'month' } }));
    assert.equal(r.status, 402, JSON.stringify(r.body));
    assert.equal(r.body.code, 'PAYMENT_PENDING');
    assert.equal(r.body.invoiceUrl, 'https://invoice.stripe.com/i/in_pending');
    assert.equal(S.subUpdates.length, 1, 'no metadata change while the plan did not change');
    assert.equal((await Subscription.findById(sub._id).lean()).planId, 'standard-monthly');

    // A card error that Stripe raises instead (error_if_incomplete path).
    S.updateResult = () => { throw Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', statusCode: 402, code: 'card_declined' }); };
    const r2 = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'pro', interval: 'month' } }));
    assert.equal(r2.status, 402);
    assert.equal(r2.body.code, 'PAYMENT_FAILED');
  });

  test('review fix: an upgrade that drops an item uses error_if_incomplete (pending updates cannot delete items)', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { planId: 'standard-monthly', purchasedExtraSeats: 1 });
    // A legacy seat line on Standard (no seats on v2 Standard): dropped by a move to Standard yearly.
    S.retrieve = () => stripeSubOf(sub, {
      items: [
        { id: 'si_plan', price: { id: P('standard-monthly') }, quantity: 1 },
        { id: 'si_seat', price: { id: 'price_1TWnQNPViW8Lznb8af18ejPg' }, quantity: 1 },
      ],
    });
    const r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'standard', interval: 'year' } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(S.subUpdates[0].p.payment_behavior, 'error_if_incomplete');
    assert.ok(S.subUpdates[0].p.items.some((it) => it.deleted));
  });

  test('review fix: extra clients and seats bought with a declined card stay pending; the row is unchanged', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org);
    S.pendingAfterItems = {
      id: sub.stripeSubscriptionId, status: 'active',
      pending_update: { subscription_items: [{ price: P('agency-extra-client-monthly'), quantity: 2 }] },
      latest_invoice: { id: 'in_p2', hosted_invoice_url: 'https://invoice.stripe.com/i/in_p2' },
    };
    let r = await run(billingController.updateExtraClients, asOwner(user, { body: { orgId: String(org._id), quantity: 2 } }));
    assert.equal(r.status, 402, JSON.stringify(r.body));
    assert.equal(r.body.code, 'PAYMENT_PENDING');
    assert.equal(r.body.invoiceUrl, 'https://invoice.stripe.com/i/in_p2');
    let row = await Subscription.findById(sub._id).lean();
    assert.equal(row.purchasedExtraClients, 0);
    assert.equal(row.stripeExtraClientItemId, null);
    assert.equal(row.extraClientsUpdatedAt, null, 'no 30 s guard: the webhook syncs the item once paid');
    const { config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(config.maxWorkspaces, 15);

    r = await run(billingController.updateExtraSeats, asOwner(user, { body: { orgId: String(org._id), quantity: 1 } }));
    assert.equal(r.status, 402);
    assert.equal(S.itemsCreated.at(-1).payment_behavior, 'pending_if_incomplete');
    row = await Subscription.findById(sub._id).lean();
    assert.equal(row.purchasedExtraSeats, 0);

    S.pendingAfterItems = null;
    S.itemError = Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', statusCode: 402 });
    r = await run(billingController.updateExtraClients, asOwner(user, { body: { orgId: String(org._id), quantity: 2 } }));
    assert.equal(r.status, 402);
    assert.equal(r.body.code, 'PAYMENT_FAILED');
  });

  test('review fix: end trial now waits for the payment; a declined card keeps the trial', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { status: 'trialing', trialStartedAt: new Date(), trialEndsAt: new Date(Date.now() + 10 * DAY) });
    S.updateResult = (id) => ({ id, status: 'trialing', pending_update: { trial_end: Math.floor(Date.now() / 1000) }, latest_invoice: { hosted_invoice_url: 'https://invoice.stripe.com/i/t' } });
    let r = await run(billingController.endTrial, asOwner(user, { body: { orgId: String(org._id) } }));
    assert.equal(r.status, 402);
    assert.equal(r.body.code, 'PAYMENT_PENDING');
    assert.deepEqual(S.subUpdates[0], {
      id: sub.stripeSubscriptionId,
      p: { trial_end: 'now', proration_behavior: 'none', payment_behavior: 'pending_if_incomplete', expand: ['latest_invoice'] },
    });
    S.updateResult = null;
    r = await run(billingController.endTrial, asOwner(user, { body: { orgId: String(org._id) } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });

  test('review fix: a plan change Stripe applied without payment (past_due) grants no credits and alerts', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, { planId: 'standard-monthly' });
    const before = await Credit.findOne({ organizationId: org._id }).lean();
    const r = await hook({
      type: 'customer.subscription.updated',
      data: { object: stripeSubOf(sub, { status: 'past_due', items: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }] }) },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await Credit.findOne({ organizationId: org._id }).lean();
    assert.equal(after?.subscriptionCredits || 0, before?.subscriptionCredits || 0, 'no Agency credits for an unpaid change');

    // Control: the same change, paid (active), grants the pro-rated Agency credits.
    const paid = await owner('Paid');
    const sub2 = await paidSub(paid.org, { planId: 'standard-monthly' });
    await hook({
      type: 'customer.subscription.updated',
      data: { object: stripeSubOf(sub2, { status: 'active', items: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }] }) },
    });
    const granted = await Credit.findOne({ organizationId: paid.org._id }).lean();
    assert.ok((granted?.subscriptionCredits || 0) > 0, 'a paid plan change grants credits');
  });

  test('money review: an upgrade one day before renewal pays for and gets a full new cycle, never a cheap full month of articles', async () => {
    const { user, org } = await owner();
    // Standard, renewing tomorrow, 10 of 10 articles used this cycle.
    const sub = await paidSub(org, {
      planId: 'standard-monthly',
      currentPeriodStart: new Date(Date.now() - 29 * DAY),
      currentPeriodEnd: new Date(Date.now() + 1 * DAY),
    });
    const oldPeriod = await tierService.getArticlePeriod(org._id, 'monthly');
    await UsageTracker.increment(org._id, 'articlesCreated', oldPeriod, 10);
    S.retrieve = () => stripeSubOf(sub, { items: [{ id: 'si_plan', price: { id: P('standard-monthly') }, quantity: 1 }] });
    const r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'agency', interval: 'month' } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(S.subUpdates[0].p.billing_cycle_anchor, 'now', 'Stripe bills the full Agency month minus the unused Standard day');

    // Stripe's update event: the period now starts today.
    const now = Math.floor(Date.now() / 1000);
    await hook({
      type: 'customer.subscription.updated',
      data: { object: stripeSubOf(sub, {
        items: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1, current_period_start: now, current_period_end: now + 30 * 86400 }],
        extra: { current_period_start: now, current_period_end: now + 30 * 86400 },
      }) },
    });
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.planId, 'agency-monthly');
    // The article allowance belongs to the new, fully paid cycle.
    const newPeriod = await tierService.getArticlePeriod(org._id, 'monthly');
    assert.notEqual(newPeriod, oldPeriod);
    const { config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(config.maxArticlesPerMonth, 150);
    // A full cycle of credits (the webhook prorates over the cycle that just started).
    const credit = await Credit.findOne({ organizationId: org._id }).lean();
    assert.ok(credit.subscriptionCredits >= config.creditsPerMonth - 1, `full grant, got ${credit.subscriptionCredits}`);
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

  test('deploy review: production on a TEST Stripe key refuses checkout, packs, add-ons and upgrades unless allowlisted', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { planId: 'standard-monthly' });
    S.retrieve = () => stripeSubOf(sub, { items: [{ id: 'si_plan', price: { id: P('standard-monthly') }, quantity: 1 }] });
    const prev = { node: process.env.NODE_ENV, allow: process.env.BILLING_TEST_CHECKOUT_ALLOWLIST };
    process.env.NODE_ENV = 'production';
    delete process.env.BILLING_TEST_CHECKOUT_ALLOWLIST;
    try {
      const other = await owner('Fresh');
      let r = await checkout(other.user, other.org, { plan: 'pro', interval: 'month' });
      assert.equal(r.status, 503, JSON.stringify(r.body));
      assert.equal(r.body.code, 'BILLING_TEST_MODE');
      r = await run(billingController.createCreditPackCheckout, asOwner(user, { body: { orgId: String(org._id), packId: 'credits-1k' } }));
      assert.equal(r.body.code, 'BILLING_TEST_MODE');
      r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'agency', interval: 'month' } }));
      assert.equal(r.body.code, 'BILLING_TEST_MODE');
      assert.equal(S.sessions.length + S.subUpdates.length, 0, 'nothing reached Stripe');

      // The owner's QA account is allowlisted by email (or org id).
      process.env.BILLING_TEST_CHECKOUT_ALLOWLIST = ` ${other.user.email.toUpperCase()} , someone@else.io`;
      r = await checkout(other.user, other.org, { plan: 'pro', interval: 'month' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      process.env.BILLING_TEST_CHECKOUT_ALLOWLIST = String(org._id);
      r = await run(billingController.changePlan, asOwner(user, { body: { orgId: String(org._id), plan: 'agency', interval: 'month' } }));
      assert.equal(r.status, 200, JSON.stringify(r.body));
    } finally {
      if (prev.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev.node;
      if (prev.allow === undefined) delete process.env.BILLING_TEST_CHECKOUT_ALLOWLIST; else process.env.BILLING_TEST_CHECKOUT_ALLOWLIST = prev.allow;
    }
  });

  test('money review: seats and extra clients wait while a downgrade is scheduled (the next phase would undo them)', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, { purchasedExtraSeats: 5, stripeExtraSeatItemId: 'si_seat', purchasedExtraClients: 2, stripeExtraClientItemId: 'si_client' });
    S.retrieve = () => stripeSubOf(sub, { extra: { schedule: 'sub_sched_1' } });
    let r = await run(billingController.updateExtraSeats, asOwner(user, { body: { orgId: String(org._id), quantity: 0 } }));
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'PLAN_CHANGE_SCHEDULED');
    r = await run(billingController.updateExtraClients, asOwner(user, { body: { orgId: String(org._id), quantity: 4 } }));
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'PLAN_CHANGE_SCHEDULED');
    assert.equal(S.itemsDeleted.length + S.itemsUpdated.length + S.itemsCreated.length, 0, 'no item touched');
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.purchasedExtraSeats, 5);
    assert.equal(row.purchasedExtraClients, 2);

    // No schedule: the same removal goes through.
    S.retrieve = () => stripeSubOf(sub);
    r = await run(billingController.updateExtraSeats, asOwner(user, { body: { orgId: String(org._id), quantity: 0 } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(S.itemsDeleted.length, 1);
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

  test('review fix: the Stripe portal plan switch is refused for every subscription (USE_CHANGE_PLAN); the plain portal opens', async () => {
    const { user, org } = await owner();
    await paidSub(org, { purchasedExtraClients: 1 });
    const portal = (body) => run(billingController.createCustomerPortal, asOwner(user, { body: { orgId: String(org._id), ...body } }));
    let r = await portal({ flow: 'subscription_update' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'USE_CHANGE_PLAN');

    const single = await owner('Single');
    await paidSub(single.org, { planId: 'standard-monthly' });
    r = await run(billingController.createCustomerPortal, asOwner(single.user, { body: { orgId: String(single.org._id), flow: 'subscription_update' } }));
    assert.equal(r.status, 409, 'a single-item subscription too: the portal would list the v4.1 prices');
    assert.equal(r.body.code, 'USE_CHANGE_PLAN');

    r = await portal({});
    assert.equal(r.status, 200);
    assert.equal(r.body.url, 'https://stripe.test/portal');
  });

  test('money review: every portal session uses the app configuration with plan switching off (created once, then reused)', async () => {
    require('../src/services/billing/portalConfig')._resetForTests();
    const { user, org } = await owner();
    await paidSub(org, { planId: 'standard-monthly' });
    const portal = () => run(billingController.createCustomerPortal, asOwner(user, { body: { orgId: String(org._id) } }));
    let r = await portal();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(S.portalConfigsCreated.length, 1);
    const made = S.portalConfigsCreated[0];
    assert.equal(made.p.features.subscription_update.enabled, false, 'no Stripe plan picker');
    assert.equal(made.p.features.payment_method_update.enabled, true);
    assert.equal(made.p.features.invoice_history.enabled, true);
    assert.equal(made.p.features.subscription_cancel.enabled, true);
    assert.equal(made.p.metadata.suparank_portal, 'v2');
    assert.ok(made.o.idempotencyKey);
    assert.equal(S.portalSessions[0].configuration, 'bpc_1');
    r = await portal();
    assert.equal(r.status, 200);
    assert.equal(S.portalConfigsCreated.length, 1, 'cached, not created again');
    assert.equal(S.portalSessions[1].configuration, 'bpc_1');

    // A restart finds the tagged configuration instead of creating another.
    require('../src/services/billing/portalConfig')._resetForTests();
    r = await portal();
    assert.equal(S.portalConfigsCreated.length, 1);
    assert.equal(S.portalSessions[2].configuration, 'bpc_1');

    // Stripe cannot give one: no portal (the default one has the plan picker).
    require('../src/services/billing/portalConfig')._resetForTests();
    S.portalConfigError = new Error('stripe down');
    r = await portal();
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'PORTAL_UNAVAILABLE');
    assert.equal(S.portalSessions.length, 3, 'no session on the default configuration');
    require('../src/services/billing/portalConfig')._resetForTests();
  });

  test('money review: a move to an unsold legacy price that raises the tier keeps the old plan and grants nothing', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, { planId: 'standard-monthly' });
    const before = await Credit.findOne({ organizationId: org._id }).lean();
    // v4.1 $99 Pro monthly: mapped as legacy, not sellable.
    const legacyPro = 'price_1TqgFlPViW8Lznb83LUTC8zG';
    assert.equal(priceCatalog.isSellable(legacyPro), false);
    assert.equal(require('../src/config/stripePrices').getPlanFromPriceId(legacyPro), 'pro-monthly');
    const r = await hook({
      type: 'customer.subscription.updated',
      data: { object: stripeSubOf(sub, { items: [{ id: 'si_plan', price: { id: legacyPro }, quantity: 1 }] }) },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.planId, 'standard-monthly', 'held on the plan the app sold');
    const after = await Credit.findOne({ organizationId: org._id }).lean();
    assert.equal(after?.subscriptionCredits || 0, before?.subscriptionCredits || 0, 'no Pro credits');
    tierService.clearTierCache();
    assert.equal((await tierService.getOrgTierConfig(org._id)).tier, 'standard');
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

  test('security review: a second trial for the same owner (another org, before either webhook) ends at once', async () => {
    const { user, org } = await owner();
    const second = await Organization.create({ name: 'Second', slug: `lp-2-${user._id}`, ownerId: user._id, isPersonal: false });
    const now = Math.floor(Date.now() / 1000);
    S.retrieve = (id) => ({
      id, status: 'trialing', trial_start: now, trial_end: now + 14 * 86400,
      default_payment_method: { id: `pm_${id}`, card: { fingerprint: `fp_${id}` } },
      current_period_start: now, current_period_end: now + 14 * 86400,
      items: { data: [{ id: 'si_plan', price: { id: P('pro-monthly') }, quantity: 1 }] },
    });
    await hook(checkoutEvent(org, user, 'sub_owner_1', { trial: '1' }));
    assert.equal(S.subUpdates.length, 0, 'the first trial runs');
    await hook(checkoutEvent(org, user, 'sub_owner_1', { trial: '1' })); // a redelivery of the same org's checkout
    assert.equal(S.subUpdates.length, 0, 'same org: not a second trial');
    await hook(checkoutEvent(second, user, 'sub_owner_2', { trial: '1' }));
    assert.deepEqual(S.subUpdates[0], { id: 'sub_owner_2', p: { trial_end: 'now', proration_behavior: 'none' } });
    assert.equal(String((await User.findById(user._id).lean()).trialOrgId), String(org._id));
  });

  test('deploy review: test-mode trials and founding claims do not count on a live key; the card guard is live-only', async () => {
    const trialService = require('../src/services/billing/trialService');
    const foundingService = require('../src/services/billing/foundingService');
    const { user, org } = await owner();
    await User.updateOne({ _id: user._id }, { $set: { trialUsedAt: new Date() } }); // a test-mode trial (no trialUsedLive)
    await Organization.updateOne({ _id: org._id }, { $set: { trialUsedAt: new Date() } });
    await FoundingSlot.create({ slot: 1, organizationId: org._id, lockedUntil: new Date(Date.now() + 700 * DAY) });
    await TrialFingerprint.create({ fingerprint: 'fp_test', stripeSubscriptionId: 'sub_test_old' });
    assert.equal((await trialService.trialEligibility({ orgId: org._id, userId: user._id, tier: 'professional' })).reason, 'OWNER_TRIAL_USED');
    assert.equal(await foundingService.foundingRemaining(), 49);

    const prev = { key: process.env.STRIPE_SECRET_KEY, guard: process.env.TRIAL_CARD_GUARD_TEST };
    process.env.STRIPE_SECRET_KEY = 'sk_live_launch_test';
    try {
      assert.deepEqual(await trialService.trialEligibility({ orgId: org._id, userId: user._id, tier: 'professional' }), { eligible: true, reason: null });
      assert.equal(await foundingService.foundingRemaining(), 50, 'test claims leave the live 50 alone');
      const claim = await foundingService.claimFoundingSlot({ organizationId: org._id });
      assert.equal(claim.created, true, 'the live claim replaces the test one');
      assert.equal(claim.overflow, false);
      assert.equal(await foundingService.foundingRemaining(), 49);
      const marked = await trialService.markTrialUsed({ orgId: org._id, userId: user._id });
      assert.equal(marked.ownerDuplicate, false);
      assert.equal((await User.findById(user._id).lean()).trialUsedLive, true);
      // A live trial on a card that only had a test-mode trial is not a duplicate.
      const fakeStripe = { paymentMethods: { retrieve: async () => ({ card: { fingerprint: 'fp_test' } }) }, subscriptions: { update: async () => { throw new Error('must not end'); } } };
      const g = await trialService.guardTrialCard({ stripe: fakeStripe, stripeSub: { id: 'sub_live_new', default_payment_method: 'pm_x' }, organizationId: org._id });
      assert.equal(g.duplicate, false);
    } finally {
      process.env.STRIPE_SECRET_KEY = prev.key;
      process.env.TRIAL_CARD_GUARD_TEST = prev.guard;
    }
    // Test mode without the switch: the card guard does not run (4242 has one fingerprint).
    delete process.env.TRIAL_CARD_GUARD_TEST;
    try {
      const skipped = await trialService.guardTrialCard({ stripe: {}, stripeSub: { id: 's', default_payment_method: { card: { fingerprint: 'fp_test' } } }, organizationId: org._id });
      assert.equal(skipped.skipped, 'test_mode');
    } finally {
      process.env.TRIAL_CARD_GUARD_TEST = 'on';
    }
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

  test('review fix: trial -> past_due (first charge failed) drops to Free at once; paying later converts the trial', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, {
      status: 'trialing', planId: 'agency-monthly',
      trialStartedAt: new Date(Date.now() - 14 * DAY), trialEndsAt: new Date(),
    });
    let { tier, config } = await tierService.getOrgTierConfig(org._id);
    assert.equal(tier, 'agency');
    assert.equal(config.maxWorkspaces, 3, 'trial caps');
    const t0 = Math.floor(Date.now() / 1000);
    let r = await hook({ type: 'customer.subscription.updated', created: t0, data: { object: stripeSubOf(sub, { status: 'past_due' }) } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ({ tier, config } = await tierService.getOrgTierConfig(org._id));
    assert.equal(tier, 'free', 'no dunning grace (and no full Agency) for a trial that never paid');
    let row = await Subscription.findById(sub._id).lean();
    assert.equal(row.status, 'past_due');
    assert.equal(row.trialConvertedAt, null);
    assert.equal(tierService.isPaidSubscription(row), false);
    const page = await run(billingController.getSubscription, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(page.body.paymentFailed, true);
    assert.equal(page.body.paidAccess, false);

    // The owner fixes the card and Stripe collects: past_due -> active converts.
    await creditService.grantSubscriptionCredits(org._id, 1000, null);
    r = await hook({ type: 'customer.subscription.updated', created: t0 + 10, data: { object: stripeSubOf(sub, { status: 'active' }) } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    row = await Subscription.findById(sub._id).lean();
    assert.ok(row.trialConvertedAt instanceof Date, 'the first payment converts the trial');
    ({ tier, config } = await tierService.getOrgTierConfig(org._id));
    assert.equal(tier, 'agency');
    assert.equal(config.maxWorkspaces, 15);
    assert.equal((await Credit.findOne({ organizationId: org._id }).lean()).subscriptionCredits, 15000);

    // Converted: a later failed renewal keeps the D4 grace.
    await hook({ type: 'customer.subscription.updated', created: t0 + 20, data: { object: stripeSubOf(sub, { status: 'past_due' }) } });
    ({ tier } = await tierService.getOrgTierConfig(org._id));
    assert.equal(tier, 'agency');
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

  test('review fix: a trial checkout with founding claims no slot; the trial conversion claims it', async () => {
    const { user, org } = await owner();
    const now = Math.floor(Date.now() / 1000);
    const meta = { organizationId: String(org._id), founding: '1', case_study: '1', trial: '1' };
    S.retrieve = (id) => ({
      id, status: 'trialing', trial_start: now, trial_end: now + 14 * 86400, metadata: meta,
      current_period_start: now, current_period_end: now + 14 * 86400,
      items: { data: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }] },
    });
    let r = await hook(checkoutEvent(org, user, 'sub_ft_1', { founding: '1', case_study: '1', trial: '1' }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await FoundingSlot.countDocuments(), 0, 'an unpaid trial holds no slot');
    let row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(row.foundingLock, null);

    r = await hook({
      type: 'customer.subscription.updated',
      created: now + 5,
      data: { object: stripeSubOf(row, { status: 'active', items: [{ id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 }], extra: { metadata: meta } }) },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(row.foundingLock.slot, 1, 'claimed with the first payment');
    assert.equal(row.foundingLock.caseStudyAgreed, true);
    assert.equal(row.foundingLock.planPriceId, P('agency-monthly'));
    assert.equal(await FoundingSlot.countDocuments(), 1);
  });

  test('review fix: a founding slot held by a never-paid trial is released when it ends; a paid one is kept', async () => {
    const lockedUntil = new Date(Date.now() + 700 * DAY);
    const a = await owner('Unpaid');
    const unpaid = await paidSub(a.org, {
      status: 'trialing', trialStartedAt: new Date(), trialEndsAt: new Date(Date.now() + 10 * DAY),
      foundingLock: { slot: 1, lockedUntil },
    });
    await FoundingSlot.create({ slot: 1, organizationId: a.org._id, lockedUntil });
    const b = await owner('Paid');
    const paidRow = await paidSub(b.org, { foundingLock: { slot: 2, lockedUntil } });
    await FoundingSlot.create({ slot: 2, organizationId: b.org._id, lockedUntil });

    await hook({ type: 'customer.subscription.deleted', data: { object: stripeSubOf(unpaid, { status: 'canceled' }) } });
    await hook({ type: 'customer.subscription.deleted', data: { object: stripeSubOf(paidRow, { status: 'canceled' }) } });
    assert.deepEqual((await FoundingSlot.find().lean()).map((s) => s.slot), [2]);
    assert.equal((await Subscription.findById(unpaid._id).lean()).foundingLock, null);
    billingController._resetPriceCache();
    assert.equal((await run(billingController.getPrices, {})).body.founding.remaining, 49);
  });

  test('review fix: a new subscription taking the row drops the old founding lock and trial dates', async () => {
    const { user, org } = await owner();
    await paidSub(org, {
      stripeSubscriptionId: 'sub_old_ended', status: 'canceled',
      trialStartedAt: new Date(Date.now() - 40 * DAY), trialEndsAt: new Date(Date.now() - 26 * DAY),
      foundingLock: { slot: 3, lockedUntil: new Date(Date.now() + 600 * DAY) },
    });
    S.retrieve = (id) => ({ id, status: 'active', items: { data: [{ id: 'si_plan', price: { id: P('pro-monthly') }, quantity: 1 }] } });
    const r = await hook(checkoutEvent(org, user, 'sub_new_paid'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(row.stripeSubscriptionId, 'sub_new_paid');
    assert.equal(row.foundingLock, null);
    assert.equal(row.trialStartedAt, null);
    assert.equal(row.trialEndsAt, null);
    assert.equal(tierService.isUnconvertedTrial(row), false);
  });

  test('review fix: an item whose price the app does not know keeps the stored seats and clients', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, { purchasedExtraClients: 4, stripeExtraClientItemId: 'si_client', purchasedExtraSeats: 2, stripeExtraSeatItemId: 'si_seat' });
    const r = await hook({
      type: 'customer.subscription.updated',
      data: {
        object: stripeSubOf(sub, {
          items: [
            { id: 'si_plan', price: { id: P('agency-monthly') }, quantity: 1 },
            { id: 'si_client', price: { id: 'price_mystery_client' }, quantity: 4 },
            { id: 'si_seat', price: { id: 'price_mystery_seat' }, quantity: 2 },
          ],
        }),
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.purchasedExtraClients, 4, 'not zeroed on a guess');
    assert.equal(row.purchasedExtraSeats, 2);
  });

  test('review fix: an unknown checkout price answers 500 and is not recorded, so Stripe retries', async () => {
    const ProcessedWebhookEvent = require('../src/models/ProcessedWebhookEvent');
    const { user, org } = await owner();
    S.retrieve = (id) => ({ id, status: 'active', items: { data: [{ id: 'si_plan', price: { id: 'price_mystery_plan' }, quantity: 1 }] } });
    const r = await run(webhookController.handleWebhook, {
      headers: { 'stripe-signature': 'x' },
      body: { id: 'evt_unknown_price', ...checkoutEvent(org, user, 'sub_mystery') },
    });
    assert.equal(r.status, 500);
    assert.equal(await ProcessedWebhookEvent.countDocuments({ eventId: 'evt_unknown_price' }), 0);
    assert.equal(await Subscription.countDocuments({ organizationId: org._id }), 0);
  });

  test('review fix: the retired price map is persisted, so a restart still maps a replaced price', async () => {
    const StripePriceCatalog = require('../src/models/StripePriceCatalog');
    const { buildPriceManifest } = require('../src/config/stripeCatalog');
    const manifest = buildPriceManifest();
    const prices = manifest.map((m) => ({
      id: `price_db_${m.key.replace(/-/g, '_')}`, lookup_key: m.lookupKey, unit_amount: m.unitAmount, currency: 'usd',
      recurring: m.interval ? { interval: m.interval } : null, livemode: false, active: true,
    }));
    const fake = { prices: { list: async (p) => ({ data: prices.filter((x) => p.lookup_keys.includes(x.lookup_key)) }), retrieve: async () => { throw Object.assign(new Error('nope'), { statusCode: 404 }); } } };
    const env = { STRIPE_SECRET_KEY: 'sk_test_launch' };
    priceCatalog._resetForTests();
    await priceCatalog.init({ stripe: fake, env });
    const oldClient = priceCatalog.priceIdFor('agency-extra-client-monthly');
    prices.find((p) => p.id === oldClient).id = 'price_db_client_new';
    await priceCatalog.init({ stripe: fake, env });
    assert.equal(priceCatalog.addOnKindForPriceId(oldClient), 'extra-client');
    const doc = await StripePriceCatalog.findOne({ mode: 'test' }).lean();
    assert.equal(doc.retired[oldClient].role, 'extra-client');

    priceCatalog._resetForTests(); // a restart: memory is gone
    await priceCatalog.init({ stripe: fake, env });
    assert.equal(priceCatalog.priceIdFor('agency-extra-client-monthly'), 'price_db_client_new');
    assert.equal(priceCatalog.addOnKindForPriceId(oldClient), 'extra-client', 'still mapped after the restart');
    assert.equal(priceCatalog.isSellable(oldClient), false);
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

// ─── An invoice that was declined first and paid later ──────────

describe('a declined invoice that is paid later', () => {
  const CREATED = Math.floor(Date.now() / 1000) - 2 * 86400;
  const invoiceOf = (sub, extra = {}) => ({
    id: 'in_retry', number: 'INV-0007', currency: 'usd', created: CREATED, billing_reason: 'subscription_cycle',
    amount_due: 29900, amount_paid: 0, hosted_invoice_url: 'https://pay.test/in_retry',
    parent: { subscription_details: { subscription: sub.stripeSubscriptionId } },
    ...extra,
  });
  const failed = (sub, live = 'past_due') => {
    S.retrieve = (id) => ({ id, status: live, items: { data: [] } });
    return hook({ type: 'invoice.payment_failed', data: { object: invoiceOf(sub) } });
  };
  const paid = (sub, extra = {}) => hook({
    type: 'invoice.payment_succeeded', data: { object: invoiceOf(sub, { amount_paid: 29900, ...extra }) },
  });
  const rowsOf = async (sub) => (await Subscription.findById(sub._id).lean()).paymentHistory;
  const creditsOf = async (org) => (await Credit.findOne({ organizationId: org._id }).lean())?.subscriptionCredits || 0;
  const mails = (id) => templated.filter((t) => t.triggerId === id).length;

  test('its failed row turns paid, with one receipt and one month of credits', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await failed(sub);
    assert.deepEqual((await rowsOf(sub)).map((p) => p.status), ['failed']);
    assert.equal(mails('payment_failed'), 1);

    // A part came from the customer balance: the amount is what was paid.
    const r = await paid(sub, { amount_paid: 25000, invoice_pdf: 'https://pay.test/in_retry.pdf' });
    assert.equal(r.status, 200);
    const rows = await rowsOf(sub);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'paid');
    assert.equal(rows[0].amount, 250);
    assert.equal(rows[0].date.getTime(), CREATED * 1000);
    assert.equal(rows[0].number, 'INV-0007');
    assert.equal(rows[0].paymentIntentId, 'pi_from_invoice', 'a refund can find the payment');
    assert.equal(rows[0].billingReason, 'subscription_cycle');
    assert.equal(rows[0].invoiceUrl, 'https://pay.test/in_retry');
    assert.equal(rows[0].pdfUrl, 'https://pay.test/in_retry.pdf');
    assert.equal(mails('payment_confirmation'), 1);
    assert.equal(await creditsOf(org), 15000);
  });

  test('repeated and simultaneous paid events change nothing more', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await failed(sub);
    await Promise.all([paid(sub), paid(sub), paid(sub)]);
    await paid(sub);
    assert.deepEqual((await rowsOf(sub)).map((p) => [p.status, p.amount]), [['paid', 299]]);
    assert.equal(mails('payment_confirmation'), 1);
    assert.equal(await creditsOf(org), 15000);
  });

  test('credits the monthly job already gave for this cycle are not given again', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await failed(sub);
    await creditService.grantMonthlyCreditsIfDue(org._id, 15000);
    await paid(sub);
    assert.equal((await rowsOf(sub))[0].status, 'paid');
    assert.equal(await creditsOf(org), 15000);
  });

  test('an invoice that is no renewal gives no credits', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await failed(sub);
    await paid(sub, { billing_reason: 'subscription_update' });
    assert.equal((await rowsOf(sub))[0].status, 'paid');
    assert.equal(await creditsOf(org), 0);
  });

  test('paid after dunning ended: no smaller grant takes the place of the full month', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await failed(sub, 'unpaid');
    await paid(sub); // Stripe may send this before the subscription is active again
    assert.equal((await rowsOf(sub))[0].status, 'paid');
    assert.equal(await creditsOf(org), 0, 'still on Free at this moment');

    await hook({ type: 'customer.subscription.updated', data: { object: stripeSubOf(sub) } });
    const { config } = await tierService.getOrgTierConfig(org._id);
    await creditService.grantMonthlyCreditsIfDue(org._id, config.creditsPerMonth); // the daily job
    assert.equal(await creditsOf(org), 15000);
  });

  for (const first of ['paid', 'active']) {
    test(`a trial whose first charge was declined gets one full month when it is paid (${first} event first)`, async () => {
      const { org } = await owner();
      const sub = await paidSub(org, {
        status: 'trialing', trialStartedAt: new Date(Date.now() - 17 * DAY), trialEndsAt: new Date(Date.now() - 3 * DAY),
      });
      await creditService.grantSubscriptionCredits(org._id, 1000, null);
      await failed(sub);
      const active = () => hook({ type: 'customer.subscription.updated', data: { object: stripeSubOf(sub) } });
      if (first === 'paid') { await paid(sub); await active(); } else { await active(); await paid(sub); }
      assert.deepEqual((await rowsOf(sub)).map((p) => [p.status, p.amount]), [['paid', 299]]);
      assert.equal(await creditsOf(org), 15000);
      assert.equal(mails('payment_confirmation'), 1);
    });
  }

  test('a late failed event does not turn a paid invoice back', async () => {
    const { org } = await owner();
    const sub = await paidSub(org);
    await failed(sub);
    await paid(sub);
    await failed(sub, 'active');
    assert.deepEqual((await rowsOf(sub)).map((p) => [p.status, p.amount]), [['paid', 299]]);
    assert.equal(mails('payment_failed'), 1, 'only the first decline was mailed');
  });

  test('a refunded invoice stays refunded when its paid event comes again', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, {
      paymentHistory: [{ invoiceId: 'in_retry', amount: 299, status: 'refunded', paymentIntentId: 'pi_r', date: new Date() }],
    });
    await paid(sub);
    assert.deepEqual((await rowsOf(sub)).map((p) => p.status), ['refunded']);
    assert.equal(mails('payment_confirmation'), 0);
    assert.equal(await creditsOf(org), 0);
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

  test('money review: a disputed pack holds its unspent credits; a won dispute gives them back; new packs wait', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org);
    await fulfilPack(org, 'pi_pack_d');
    await Credit.updateOne({ organizationId: org._id }, { $set: { generalCredits: 800 } }); // 200 spent
    S.charges.ch_pack_d = { id: 'ch_pack_d', payment_intent: 'pi_pack_d', amount: 2500, customer: sub.stripeCustomerId };
    await hook({ type: 'charge.dispute.created', data: { object: { id: 'dp_pack', charge: 'ch_pack_d', amount: 2500, reason: 'fraudulent' } } });
    await hook({ type: 'charge.dispute.created', data: { object: { id: 'dp_pack', charge: 'ch_pack_d', amount: 2500, reason: 'fraudulent' } } });
    assert.equal((await Credit.findOne({ organizationId: org._id }).lean()).generalCredits, 0, 'unspent 800 held once');
    let row = await Subscription.findById(sub._id).lean();
    assert.equal(row.riskFlag, 'dispute');

    // While disputed: no new packs.
    const r = await run(billingController.createCreditPackCheckout, asOwner(user, { body: { orgId: String(org._id), packId: 'credits-1k' } }));
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'ACCOUNT_UNDER_REVIEW');

    await hook({ type: 'charge.dispute.closed', data: { object: { id: 'dp_pack', charge: 'ch_pack_d', status: 'won' } } });
    await hook({ type: 'charge.dispute.closed', data: { object: { id: 'dp_pack', charge: 'ch_pack_d', status: 'won' } } });
    assert.equal((await Credit.findOne({ organizationId: org._id }).lean()).generalCredits, 800, 'given back once');
    row = await Subscription.findById(sub._id).lean();
    assert.equal(row.riskFlag, null);
    assert.equal(row.disputedAt, null);
  });

  test('money review: a lost dispute keeps the pack credits held', async () => {
    const { org } = await owner();
    await fulfilPack(org, 'pi_pack_l');
    S.charges.ch_pack_l = { id: 'ch_pack_l', payment_intent: 'pi_pack_l', amount: 2500, customer: 'cus_none' };
    await hook({ type: 'charge.dispute.created', data: { object: { id: 'dp_lost', charge: 'ch_pack_l', amount: 2500, reason: 'fraudulent' } } });
    await hook({ type: 'charge.dispute.closed', data: { object: { id: 'dp_lost', charge: 'ch_pack_l', status: 'lost' } } });
    assert.equal((await Credit.findOne({ organizationId: org._id }).lean()).generalCredits, 0);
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

  test('review fix: charge.refunded lists the refunds (the payload has none) and records each once', async () => {
    const { org } = await owner();
    const sub = await paidSub(org, {
      paymentHistory: [{ invoiceId: 'in_7', amount: 299, status: 'paid', paymentIntentId: 'pi_7', date: new Date() }],
    });
    S.refundLists.ch_7 = [
      { id: 're_dash', amount: 10000, currency: 'usd', status: 'succeeded', metadata: {} },
      { id: 're_two', amount: 5000, currency: 'usd', status: 'succeeded', metadata: {} },
      { id: 're_failed', amount: 100, currency: 'usd', status: 'failed', metadata: {} },
    ];
    const charge = { id: 'ch_7', payment_intent: 'pi_7', customer: sub.stripeCustomerId, amount: 29900, amount_refunded: 15000, refunded: false, currency: 'usd' };
    await hook({ type: 'charge.refunded', data: { object: charge } });
    await hook({ type: 'charge.refunded', data: { object: charge } });
    const row = await Subscription.findById(sub._id).lean();
    assert.deepEqual(row.refunds.map((r) => [r.refundId, r.amount, r.reason]), [['re_dash', 100, 'stripe'], ['re_two', 50, 'stripe']]);
    assert.equal(row.paymentHistory[0].amountRefunded, 150);
    assert.equal(row.paymentHistory[0].status, 'paid', 'a partial refund leaves the payment paid');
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

  test('money review: scheduled tracker scans are usage (a month of full tracking is not a full refund)', async () => {
    const { user, org } = await owner();
    await subWithInvoice(org, { amount: 299 });
    const Workspace = require('../src/models/Workspace');
    const AiTracker = require('../src/models/AiTracker');
    const AiTrackerScan = require('../src/models/AiTrackerScan');
    const ws = await Workspace.create({ name: 'W', organizationId: org._id, workspaceNumber: seq++, ownerId: user._id }).catch(async () => {
      const _id = new mongoose.Types.ObjectId();
      await Workspace.collection.insertOne({ _id, name: 'W', organizationId: org._id, workspaceNumber: seq++ });
      return { _id };
    });
    const trackerId = new mongoose.Types.ObjectId();
    await AiTracker.collection.insertOne({ _id: trackerId, workspaceId: ws._id, name: 'T', domain: 'acme.com' });
    const { config } = await tierService.getOrgTierConfig(org._id);
    const allowance = config.maxAiTrackerDailyPrompts * 30;
    // Scheduled scans that answered: 60% of a month of daily scans for the pool.
    const promptsPerScan = 50;
    const scans = Math.round((allowance * 0.6) / promptsPerScan);
    const answered = { platformId: 'chatgpt', mentioned: true };
    const results = Array.from({ length: promptsPerScan }, (_, i) => ({ promptId: new mongoose.Types.ObjectId(), prompt: `p${i}`, platforms: [answered, { platformId: 'claude', carried: true }] }));
    const docs = Array.from({ length: scans }, () => ({ trackerId, status: 'ready', trigger: 'cron', completedAt: new Date(Date.now() - DAY), results }));
    // Carried-only and manual scans do not count.
    docs.push({ trackerId, status: 'ready', trigger: 'cron', completedAt: new Date(Date.now() - DAY), results: [{ promptId: new mongoose.Types.ObjectId(), prompt: 'c', platforms: [{ platformId: 'claude', carried: true }] }] });
    docs.push({ trackerId, status: 'ready', trigger: 'refresh_all', completedAt: new Date(Date.now() - DAY), results });
    await AiTrackerScan.insertMany(docs);
    const r = await run(billingController.getRefundPreview, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.usage.tracker.used, scans * promptsPerScan);
    assert.equal(r.body.usage.tracker.allowance, allowance);
    assert.ok(Math.abs(r.body.usage.tracker.share - 0.6) < 0.02, String(r.body.usage.tracker.share));
    assert.equal(r.body.fullRefund, false);
    assert.ok(r.body.refundAmount < 299 * 0.45, `partial refund only, got ${r.body.refundAmount}`);
  });

  test('money review: a full refund of everything paid gives the founding slot back', async () => {
    const { org } = await owner();
    const sub = await subWithInvoice(org, { amount: 299 });
    await FoundingSlot.create({ slot: 7, organizationId: org._id, stripeSubscriptionId: sub.stripeSubscriptionId, lockedUntil: new Date(Date.now() + 700 * DAY) });
    await Subscription.updateOne({ _id: sub._id }, { $set: { foundingLock: { slot: 7, claimedAt: new Date(), lockedUntil: new Date(Date.now() + 700 * DAY) } } });
    const req = { params: { subId: String(sub._id) }, body: { confirm: true }, user: { userId: new mongoose.Types.ObjectId() }, headers: {}, ip: '127.0.0.1' };
    const r = await run(adminController.refundSubscription, req);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.preview.fullRefund, true);
    assert.equal(await FoundingSlot.countDocuments({ organizationId: org._id }), 0, 'slot released');
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.foundingLock, null);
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

  test('review fix: a later proration does not shrink the refund; the plan and the proration are refunded, one refund each', async () => {
    const { user, org } = await owner();
    const sub = await paidSub(org, {
      currentPeriodStart: new Date(Date.now() - 5 * DAY),
      paymentHistory: [
        { invoiceId: 'in_plan', amount: 299, status: 'paid', paymentIntentId: 'pi_plan', date: new Date(Date.now() - 5 * DAY), billingReason: 'subscription_create' },
        { invoiceId: 'in_client', amount: 12.26, status: 'paid', paymentIntentId: 'pi_client', date: new Date(Date.now() - DAY), billingReason: 'subscription_update' },
      ],
    });
    const p = await run(billingController.getRefundPreview, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(p.body.fullRefund, true);
    assert.equal(p.body.refundAmount, 311.26);
    assert.equal(p.body.paidThisPeriod, 311.26);
    assert.equal(p.body.invoice.invoiceId, 'in_plan', 'the plan invoice, not the newest one');

    const req = (body) => ({ params: { subId: String(sub._id) }, body, user: { userId: new mongoose.Types.ObjectId() }, headers: {}, ip: '127.0.0.1' });
    const r = await run(adminController.refundSubscription, req({ confirm: true }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(S.refunds.map((x) => [x.p.payment_intent, x.p.amount]), [['pi_plan', 29900], ['pi_client', 1226]]);
    assert.deepEqual(S.refunds.map((x) => x.o.idempotencyKey), [`usage-refund-${sub._id}-in_plan`, `usage-refund-${sub._id}-in_client`]);
    assert.equal(S.subCancels.length, 1);
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.refunds.length, 2);
    assert.ok(row.refunds.every((x) => x.reason === 'usage_policy'));
  });

  test('money review: on a yearly plan a used month is kept at the monthly list price (1,290 - 129 x 0.5)', async () => {
    const { user, org } = await owner();
    await paidSub(org, {
      planId: 'pro-yearly',
      currentPeriodStart: new Date(Date.now() - 5 * DAY),
      currentPeriodEnd: new Date(Date.now() + 360 * DAY),
      paymentHistory: [{ invoiceId: 'in_y', amount: 1290, status: 'paid', paymentIntentId: 'pi_y', date: new Date(Date.now() - 5 * DAY), billingReason: 'subscription_create' }],
    });
    const CreditTransaction = require('../src/models/CreditTransaction');
    await CreditTransaction.create({ organizationId: org._id, type: 'deduction', amount: -3000, pool: 'subscription', status: 'confirmed' });
    const p = await run(billingController.getRefundPreview, asOwner(user, { query: { orgId: String(org._id) } }));
    assert.equal(p.body.usage.share, 0.5, 'half of one month of Pro credits (6,000)');
    assert.equal(p.body.usage.periodMonths, 12);
    assert.equal(p.body.fullRefund, false);
    assert.equal(p.body.usage.monthlyListPrice, 129);
    assert.equal(p.body.refundAmount, 1225.5);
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
