/**
 * BE-BIL final fix round (white-label production pass, review round).
 *
 *  - D36 (R1-1 / R3-5): billing and credits endpoints honor the D11 tenant
 *    pin like resolveOrgWithAccess. Another org the user owns -> 403
 *    TENANT_SCOPE before any lookup or Stripe call; no orgId -> the pinned org.
 *  - R3-2: a monthly subscriber anchored on the 29th to 31st gets exactly one
 *    allocation per billing period, whatever order the daily cron, the
 *    subscription.updated write and the renewal invoice run in.
 *  - R3-3: a local LIVE row that Stripe already ended no longer blocks
 *    checkout with 409 SUBSCRIPTION_EXISTS; the billing page shows Free.
 *  - R3-4: checkout and invoice events never advance the D31 ordering mark,
 *    so an earlier subscription event processed later is still applied.
 *  - R4-7: cancelSubscription sends subscription_cancel_scheduled
 *    (platform mail, no orgId, billingUrl set).
 *  - R6-3: GET /billing/subscription says whether extra seats can be bought
 *    (extraSeatsPurchasable / extraSeatsUnavailableCode).
 *
 * Stripe is faked through the require cache, the database is in-memory.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'bil-final-test-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// ── Fake Stripe (shared by every `new Stripe()`) ──
const stripeState = {
  retrieve: null, // (id, options) => subscription, may throw
  schedule: null, // what subscriptionSchedules.retrieve answers
  list: [],
  sessions: [],
  portal: [],
  updates: [],
  calls: 0,
};
class FakeStripe {
  constructor() {
    const count = (fn) => async (...a) => { stripeState.calls += 1; return fn(...a); };
    this.subscriptions = {
      retrieve: count(async (id, opts) => (stripeState.retrieve ? stripeState.retrieve(id, opts) : { id, status: 'active', items: { data: [] } })),
      list: count(async () => ({ data: stripeState.list })),
      update: count(async (id, p) => { stripeState.updates.push({ id, ...p }); return { id }; }),
    };
    this.subscriptionSchedules = { release: count(async () => ({})), retrieve: count(async () => stripeState.schedule || { phases: [] }) };
    this.subscriptionItems = { del: count(async (id) => ({ id })), create: count(async () => ({ id: 'si_new' })), update: count(async () => ({})) };
    this.paymentMethods = { retrieve: count(async () => ({})) };
    this.customers = { create: count(async () => ({ id: 'cus_new' })) };
    this.checkout = { sessions: { create: count(async (p) => { stripeState.sessions.push(p); return { id: 'cs_1', url: 'https://stripe.test/cs_1' }; }) } };
    this.billingPortal = { sessions: { create: count(async (p) => { stripeState.portal.push(p); return { url: 'https://stripe.test/portal' }; }) }, configurations: { list: async () => ({ data: [], has_more: false }), create: async (p) => ({ id: 'bpc_test_app', ...p }) } };
    this.webhooks = { constructEvent: (body) => body };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

// ── Email capture (stubbed before the controllers read them) ──
const sent = [];
const templated = [];
const emailService = require('../src/utils/emailService');
emailService.sendEmail = async (opts) => { sent.push(opts); return { messageId: 't' }; };
const emailPortalController = require('../src/controllers/emailPortalController');
emailPortalController.applyCustomTemplate = async (triggerId, opts, orgId) => {
  templated.push({ triggerId, orgId, data: { ...opts.data }, optsOrgId: opts.orgId });
  opts.subject = `subject ${triggerId}`;
  opts.html = '<p>x</p>';
};
const systemSettingsService = require('../src/services/systemSettingsService');
systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: true });

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Subscription = require('../src/models/Subscription');
const Credit = require('../src/models/Credit');
const TierConfig = require('../src/models/TierConfig');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const trackerScheduleService = require('../src/services/trackerScheduleService');
const webhookController = require('../src/controllers/webhookController');

// px/SPEC.md P4: the webhook answers 503 until the v2 price catalog is ready.
require('../src/services/billing/priceCatalog')._setForTests();
const billingController = require('../src/controllers/billingController');
const creditController = require('../src/controllers/creditController');
const { PRICE_TO_PLAN } = require('../src/config/stripePrices');
const { appUrl } = require('../src/config/appUrl');

const AGENCY_MONTHLY_PRICE = Object.keys(PRICE_TO_PLAN).find((k) => PRICE_TO_PLAN[k] === 'agency-monthly');
const DAY = 24 * 60 * 60 * 1000;

const rearmed = [];
const realRearm = trackerScheduleService.rearmTrackersForOrg;
trackerScheduleService.rearmTrackersForOrg = async (orgId) => { rearmed.push(String(orgId)); };

before(async () => { await connect(); });
after(async () => {
  trackerScheduleService.rearmTrackersForOrg = realRearm;
  await disconnect();
});
beforeEach(async () => {
  await clear();
  tierService.clearTierCache();
  billingController._resetTopupCooldown();
  sent.length = 0;
  templated.length = 0;
  rearmed.length = 0;
  stripeState.retrieve = null;
  stripeState.schedule = null;
  stripeState.list = [];
  stripeState.sessions.length = 0;
  stripeState.portal.length = 0;
  stripeState.updates.length = 0;
  stripeState.calls = 0;
  await TierConfig.collection.insertMany([
    { tier: 'free', displayName: 'Free', maxWorkspaces: 1, maxSeats: 1, clientViewers: 0 },
    { tier: 'agency', displayName: 'Agency', maxWorkspaces: 10, maxSeats: 3, clientViewers: null, extraSeatPrice: 10 },
  ]);
});

let seq = 95000;
async function makeUser(name = 'Olive') {
  return User.create({
    userId: seq++, email: `bilfin${seq}@example.com`, password: 'Correct-horse-1', verified: true, profile: { name },
  });
}
async function orgOf(user, name = 'Acme', extra = {}) {
  return Organization.create({ name, slug: `${name.toLowerCase()}-${seq++}`, ownerId: user._id, isPersonal: false, ...extra });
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
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const as = (user, extra = {}, pin = null) => ({
  user: { userId: user._id, email: user.email, ...(pin ? { tenantOrgId: String(pin) } : {}) },
  ip: '127.0.0.1',
  headers: {},
  query: {},
  body: {},
  ...extra,
});

// ─── D36: the tenant pin on billing and credits ─────────────────────────────

describe('D36: billing and credits honor the D11 tenant pin', () => {
  // U owns their own paid org B and is pinned to agency org A (which U also
  // owns here, so only the pin can refuse).
  async function setup() {
    const user = await makeUser();
    const pinned = await orgOf(user, 'Agency');
    const other = await orgOf(user, 'Own');
    await paidSub(other);
    await paidSub(pinned);
    return { user, pinned, other };
  }

  const cases = [
    ['extra seats', 'updateExtraSeats', (o) => ({ body: { orgId: String(o._id), quantity: 50 } })],
    ['cancel', 'cancelSubscription', (o) => ({ body: { orgId: String(o._id) } })],
    ['customer portal', 'createCustomerPortal', (o) => ({ body: { orgId: String(o._id) } })],
    ['subscription', 'getSubscription', (o) => ({ query: { orgId: String(o._id) } })],
    ['checkout', 'createCheckoutSession', (o) => ({ body: { orgId: String(o._id), plan: 'agency', interval: 'month' } })],
    ['reactivate', 'reactivateSubscription', (o) => ({ body: { orgId: String(o._id) } })],
    ['invoices', 'getInvoices', (o) => ({ query: { orgId: String(o._id) } })],
    ['cancel preview', 'getCancelPreview', (o) => ({ query: { orgId: String(o._id) } })],
  ];
  for (const [label, handler, reqFor] of cases) {
    test(`${label}: another org the user owns -> 403 TENANT_SCOPE, Stripe untouched`, async () => {
      const { user, pinned, other } = await setup();
      const r = await run(billingController[handler], as(user, reqFor(other), pinned._id));
      assert.equal(r.status, 403);
      assert.equal(r.body.code, 'TENANT_SCOPE');
      assert.equal(stripeState.calls, 0);
      assert.equal(stripeState.updates.length, 0);
    });
  }

  test('a pinned session with no orgId reads the pinned org', async () => {
    const { user, pinned } = await setup();
    const r = await run(billingController.getSubscription, as(user, { query: {} }, pinned._id));
    assert.equal(r.status, 200);
    assert.equal(r.body.planId, 'agency-monthly');
  });

  test('the pinned org itself is managed as before', async () => {
    const { user, pinned } = await setup();
    const r = await run(billingController.createCustomerPortal, as(user, { body: { orgId: String(pinned._id) } }, pinned._id));
    assert.equal(r.status, 200);
    assert.equal(stripeState.portal.length, 1);
  });

  test('an unpinned session is unchanged', async () => {
    const { user, other } = await setup();
    const r = await run(billingController.createCustomerPortal, as(user, { body: { orgId: String(other._id) } }));
    assert.equal(r.status, 200);
  });

  test('top-up request: outside the pin -> 403 TENANT_SCOPE', async () => {
    const { pinned, other } = await setup();
    const editor = await makeUser('Eddie');
    await OrgMember.collection.insertOne({ organizationId: other._id, userId: editor._id, ownerId: other.ownerId, email: editor.email, role: 'editor', status: 'active' });
    const r = await run(billingController.requestTopup, as(editor, { body: { orgId: String(other._id), amount: 100 } }, pinned._id));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'TENANT_SCOPE');
    assert.equal(sent.length, 0);
  });

  test('credits: another org -> 403 TENANT_SCOPE; no orgId -> the pinned org', async () => {
    const { user, pinned, other } = await setup();
    await Credit.create({ organizationId: pinned._id, subscriptionCredits: 700, generalCredits: 0 });
    await Credit.create({ organizationId: other._id, subscriptionCredits: 9000, generalCredits: 0 });
    let r = await run(creditController.getCredits, as(user, { query: { orgId: String(other._id) } }, pinned._id));
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'TENANT_SCOPE');
    r = await run(creditController.getCredits, as(user, { query: {} }, pinned._id));
    assert.equal(r.status, 200);
    assert.equal(r.body.balance.subscription, 700);
    r = await run(creditController.getCreditHistory, as(user, { query: { orgId: String(other._id) } }, pinned._id));
    assert.equal(r.status, 403);
  });
});

// ─── R3-2: one allocation per billing period for anchors on the 29th-31st ───

describe('R3-2: anchored monthly grants follow Stripe periods', () => {
  test('resolveBillingAnchor recovers a clamped anchor day and leaves other periods alone', () => {
    const f = creditService.resolveBillingAnchor;
    const d = (s) => new Date(s);
    assert.equal(f(d('2026-04-30T10:00:00Z'), d('2026-05-31T10:00:00Z')).toISOString(), '2026-03-31T10:00:00.000Z');
    assert.equal(f(d('2026-02-28T10:00:00Z'), d('2026-03-31T10:00:00Z')).toISOString(), '2026-01-31T10:00:00.000Z');
    assert.equal(f(d('2026-02-28T10:00:00Z'), d('2026-03-30T10:00:00Z')).toISOString(), '2026-01-30T10:00:00.000Z');
    assert.equal(f(d('2026-04-30T10:00:00Z'), d('2026-05-30T10:00:00Z')).toISOString(), '2026-04-30T10:00:00.000Z', 'a real day-30 anchor');
    assert.equal(f(d('2026-01-31T10:00:00Z'), d('2026-02-28T10:00:00Z')).toISOString(), '2026-01-31T10:00:00.000Z');
    assert.equal(f(d('2026-03-01T10:00:00Z'), d('2026-03-15T10:00:00Z')).toISOString(), '2026-03-01T10:00:00.000Z', 'a trial is not a month');
    assert.equal(f(d('2026-03-15T00:00:00Z'), d('2027-03-15T00:00:00Z')).toISOString(), '2026-03-15T00:00:00.000Z', 'yearly');
    assert.equal(f(d('2026-03-15T00:00:00Z'), null).toISOString(), '2026-03-15T00:00:00.000Z');
    assert.equal(f(null, null), null);
  });

  /**
   * Replays a monthly subscription: the checkout grant, a daily 04:00 cron
   * (anchor looked up from the row, as index.js does), and at each renewal
   * the subscription.updated write and the renewal-invoice grant (anchor
   * resolved from the row, as handlePaymentSucceeded does), in either order.
   */
  async function replay(periodStarts, { invoiceFirst }) {
    const org = new mongoose.Types.ObjectId();
    const AMOUNT = 1000;
    const starts = periodStarts.map((s) => new Date(s));
    await Subscription.collection.insertOne({
      organizationId: org, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: `sub_${seq++}`,
      currentPeriodStart: starts[0], currentPeriodEnd: starts[1],
    });
    const events = [];
    events.push({ at: new Date(starts[0].getTime() + 1000), kind: 'checkout' });
    for (let i = 1; i < starts.length - 1; i++) {
      const t = starts[i].getTime();
      events.push({ at: new Date(t + (invoiceFirst ? 2000 : 1000)), kind: 'update', start: starts[i], end: starts[i + 1] });
      events.push({ at: new Date(t + (invoiceFirst ? 1000 : 2000)), kind: 'invoice' });
    }
    const last = starts[starts.length - 2].getTime() + 3 * DAY;
    const firstDay = Date.UTC(starts[0].getUTCFullYear(), starts[0].getUTCMonth(), starts[0].getUTCDate());
    for (let day = firstDay; day <= last; day += DAY) events.push({ at: new Date(day + 4 * 3600 * 1000), kind: 'cron' });
    events.sort((a, b) => a.at - b.at);

    const grants = [];
    for (const ev of events) {
      if (ev.at < starts[0]) continue;
      const row = await Subscription.findOne({ organizationId: org }).lean();
      let r = null;
      if (ev.kind === 'update') {
        await Subscription.updateOne({ organizationId: org }, { $set: { currentPeriodStart: ev.start, currentPeriodEnd: ev.end } });
      } else if (ev.kind === 'cron') {
        r = await creditService.grantMonthlyCreditsIfDue(org, AMOUNT, { now: ev.at });
      } else {
        // The webhook's anchor (checkout and renewal). Before R3-2 it was the
        // bare currentPeriodStart; the fallback lets this replay show that.
        const anchor = creditService.resolveBillingAnchor
          ? creditService.resolveBillingAnchor(row.currentPeriodStart, row.currentPeriodEnd)
          : row.currentPeriodStart;
        r = await creditService.grantMonthlyCreditsIfDue(org, AMOUNT, { now: ev.at, anchor });
      }
      if (r?.granted) grants.push({ kind: ev.kind, period: r.period, at: ev.at.toISOString() });
    }
    return grants;
  }

  const year2026 = ['2026-01-31T10:00:00Z', '2026-02-28T10:00:00Z', '2026-03-31T10:00:00Z', '2026-04-30T10:00:00Z', '2026-05-31T10:00:00Z', '2026-06-30T10:00:00Z'];
  const leap2028 = ['2028-01-31T10:00:00Z', '2028-02-29T10:00:00Z', '2028-03-31T10:00:00Z', '2028-04-30T10:00:00Z', '2028-05-31T10:00:00Z', '2028-06-30T10:00:00Z'];
  const keys = (starts) => starts.slice(0, -1).map((s) => `c${s.slice(0, 10)}`);

  for (const [label, starts] of [['Jan 31 2026 (Feb 28)', year2026], ['Jan 31 2028 (Feb 29)', leap2028]]) {
    for (const invoiceFirst of [false, true]) {
      test(`${label}, ${invoiceFirst ? 'invoice before' : 'update before'} the renewal write: one grant per period`, async () => {
        const grants = await replay(starts, { invoiceFirst });
        assert.deepEqual(grants.map((g) => g.period), keys(starts), JSON.stringify(grants));
        assert.deepEqual(grants.map((g) => g.kind), ['checkout', 'invoice', 'invoice', 'invoice', 'invoice']);
      });
    }
  }

  test('a day-30 anchor keeps its own cycle (Apr 30 -> May 30)', async () => {
    const starts = ['2026-03-30T10:00:00Z', '2026-04-30T10:00:00Z', '2026-05-30T10:00:00Z', '2026-06-30T10:00:00Z'];
    const grants = await replay(starts, { invoiceFirst: false });
    assert.deepEqual(grants.map((g) => g.period), keys(starts));
  });
});

// ─── R3-3: a stale local LIVE row ───────────────────────────────────────────

describe('R3-3: a local live row Stripe already ended does not block checkout', () => {
  const checkout = (user, org) => run(billingController.createCheckoutSession, as(user, { body: { plan: 'agency', interval: 'month', orgId: String(org._id) } }));

  test('incomplete row, Stripe says incomplete_expired: the row is ended and checkout goes on', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org, { status: 'incomplete' });
    stripeState.retrieve = (id) => ({ id, status: 'incomplete_expired', items: { data: [] } });
    stripeState.list = [{ id: sub.stripeSubscriptionId, status: 'incomplete_expired' }];
    const r = await checkout(user, org);
    assert.equal(r.status, 200);
    assert.equal(stripeState.sessions.length, 1);
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.status, 'incomplete_expired');
  });

  test('past_due row Stripe no longer has: ended as canceled, pastDueSince cleared', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org, { status: 'past_due', pastDueSince: new Date() });
    stripeState.retrieve = () => { const e = new Error('No such subscription'); e.code = 'resource_missing'; e.statusCode = 404; throw e; };
    const r = await checkout(user, org);
    assert.equal(r.status, 200);
    const row = await Subscription.findById(sub._id).lean();
    assert.equal(row.status, 'canceled');
    assert.equal(row.pastDueSince, null);
  });

  test('still live in Stripe -> 409 SUBSCRIPTION_EXISTS, row untouched', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org, { status: 'past_due', pastDueSince: new Date() });
    stripeState.retrieve = (id) => ({ id, status: 'past_due', items: { data: [] } });
    const r = await checkout(user, org);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'SUBSCRIPTION_EXISTS');
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'past_due');
  });

  test('Stripe unreachable -> 409 (fails safe), row untouched', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org, { status: 'incomplete' });
    stripeState.retrieve = () => { throw new Error('ECONNRESET'); };
    const r = await checkout(user, org);
    assert.equal(r.status, 409);
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'incomplete');
  });

  test('the billing page shows Free for a stale row and writes the status back', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org, { status: 'incomplete' });
    stripeState.retrieve = (id) => ({ id, status: 'incomplete_expired', items: { data: [] } });
    const r = await run(billingController.getSubscription, as(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.planId, 'free');
    assert.equal(r.body.subscription, null);
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'incomplete_expired');
  });
});

describe('R3-3: the one-off live-row re-sync script', () => {
  const { runResync } = require('../src/scripts/resyncLiveSubscriptions');
  async function rows() {
    const user = await makeUser();
    const a = await paidSub(await orgOf(user, 'A'), { status: 'incomplete' });
    const b = await paidSub(await orgOf(user, 'B'), { status: 'past_due', pastDueSince: new Date() });
    const c = await paidSub(await orgOf(user, 'C'), { status: 'active' });
    const d = await paidSub(await orgOf(user, 'D'), { status: 'active' });
    const stripe = {
      subscriptions: {
        retrieve: async (id) => {
          if (id === a.stripeSubscriptionId) return { id, status: 'incomplete_expired' };
          if (id === b.stripeSubscriptionId) { const e = new Error('No such subscription'); e.code = 'resource_missing'; throw e; }
          if (id === d.stripeSubscriptionId) throw new Error('ECONNRESET');
          return { id, status: 'active' };
        },
      },
    };
    return { a, b, c, d, stripe };
  }

  test('dry run reports and writes nothing', async () => {
    const { a, stripe } = await rows();
    const locks = [];
    const r = await runResync({ stripe, log: () => {}, applyLocks: async (o) => locks.push(String(o)) });
    assert.equal(r.checked, 4);
    assert.equal(r.changed.length, 2);
    assert.equal(r.unreachable.length, 1);
    assert.equal((await Subscription.findById(a._id).lean()).status, 'incomplete');
    assert.equal(locks.length, 0);
  });

  test('--apply writes Stripe status, clears pastDueSince and applies locks to ended rows', async () => {
    const { a, b, c, d, stripe } = await rows();
    const locks = [];
    await runResync({ stripe, apply: true, log: () => {}, applyLocks: async (o) => locks.push(String(o)) });
    assert.equal((await Subscription.findById(a._id).lean()).status, 'incomplete_expired');
    const rb = await Subscription.findById(b._id).lean();
    assert.equal(rb.status, 'canceled');
    assert.equal(rb.pastDueSince, null);
    assert.equal((await Subscription.findById(c._id).lean()).status, 'active');
    assert.equal((await Subscription.findById(d._id).lean()).status, 'active', 'unreachable rows are left alone');
    assert.deepEqual(locks.sort(), [String(a.organizationId), String(b.organizationId)].sort());
  });
});

// ─── R3-4: only subscription events move the ordering mark ──────────────────

describe('R3-4: checkout and invoice events do not advance the D31 mark', () => {
  const T = Math.floor(Date.now() / 1000) - 600;
  const stripeSubFor = (org, id, status = 'active') => ({
    id,
    status,
    customer: 'cus_1',
    cancel_at_period_end: false,
    current_period_start: T,
    current_period_end: T + 30 * 86400,
    metadata: { organizationId: String(org._id), surface: 'pricing-page' },
    items: { data: [{ id: 'si_plan', price: { id: AGENCY_MONTHLY_PRICE }, current_period_start: T, current_period_end: T + 30 * 86400 }] },
  });

  test('checkout handled first, then an earlier subscription event: still applied', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const subId = `sub_${seq++}`;
    stripeState.retrieve = () => stripeSubFor(org, subId);
    await webhookController.handleCheckoutCompleted(
      { mode: 'subscription', subscription: subId, customer: 'cus_1', metadata: { organizationId: String(org._id), userId: String(user._id) } },
      { id: 'evt_co', type: 'checkout.session.completed', created: T + 2 },
    );
    let row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(row.lastStripeEventAt, null, 'checkout leaves the mark alone');
    assert.ok(rearmed.includes(String(org._id)), 'checkout re-arms trackers on an active plan');

    rearmed.length = 0;
    await webhookController.handleSubscriptionUpdated(stripeSubFor(org, subId), { id: 'evt_sc', type: 'customer.subscription.created', created: T });
    row = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(row.surface, 'pricing-page', 'the subscription event ran (surface filled)');
    assert.equal(row.lastStripeEventAt.getTime(), T * 1000);
    assert.ok(rearmed.includes(String(org._id)));
  });

  test('an invoice.payment_failed processed first does not make an earlier subscription event stale', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org, { lastStripeEventAt: new Date((T - 100) * 1000) });
    stripeState.retrieve = (id) => ({ id, status: 'past_due', items: { data: [] } });
    await webhookController.handlePaymentFailed(
      { id: 'in_1', subscription: sub.stripeSubscriptionId, amount_due: 100, currency: 'usd' },
      { id: 'evt_pf', type: 'invoice.payment_failed', created: T + 5 },
    );
    let row = await Subscription.findById(sub._id).lean();
    assert.equal(row.lastStripeEventAt.getTime(), (T - 100) * 1000, 'the invoice event leaves the mark alone');
    await webhookController.handleSubscriptionUpdated(stripeSubFor(org, sub.stripeSubscriptionId, 'unpaid'), { id: 'evt_su', type: 'customer.subscription.updated', created: T + 2 });
    row = await Subscription.findById(sub._id).lean();
    assert.equal(row.status, 'unpaid');
    assert.equal(row.lastStripeEventAt.getTime(), (T + 2) * 1000);
  });

  test('subscription events still order among themselves', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    const sub = await paidSub(org);
    await webhookController.handleSubscriptionUpdated(stripeSubFor(org, sub.stripeSubscriptionId, 'active'), { type: 'customer.subscription.updated', created: T + 10 });
    await webhookController.handleSubscriptionUpdated(stripeSubFor(org, sub.stripeSubscriptionId, 'past_due'), { type: 'customer.subscription.updated', created: T + 5 });
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'active');
  });
});

// ─── R4-7: the cancel-scheduled email ───────────────────────────────────────

describe('R4-7: cancelSubscription emails the owner', () => {
  test('subscription_cancel_scheduled goes out as platform mail with a billing link', async () => {
    const user = await makeUser('Olive');
    const org = await orgOf(user);
    await paidSub(org, { currentPeriodEnd: new Date('2027-01-15T10:00:00Z') });
    const r = await run(billingController.cancelSubscription, as(user, { body: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    const t = templated.find((x) => x.triggerId === 'subscription_cancel_scheduled');
    assert.ok(t, 'the template was applied');
    assert.equal(t.orgId, null, 'platform brand (D14)');
    assert.equal(t.data.billingUrl, `${appUrl()}/settings/billing`);
    assert.equal(t.data.planName, 'Agency');
    assert.equal(t.data.endDate, 'January 15, 2027');
    assert.equal(t.data.userName, 'Olive');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, user.email);
    assert.equal(sent[0].orgId, undefined);
  });

  test('an owner who opted out of email gets none, the cancel still works', async () => {
    const user = await makeUser();
    await User.updateOne({ _id: user._id }, { $set: { 'preferences.emailNotifications': false } }, { strict: false });
    const org = await orgOf(user);
    await paidSub(org);
    const r = await run(billingController.cancelSubscription, as(user, { body: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(sent.length, 0);
  });
});

// ─── R6-3: extra seats on yearly plans ──────────────────────────────────────

describe('R6-3: the subscription endpoint says whether seats can be bought', () => {
  test('agency-yearly: extraSeatsPurchasable false with SEATS_YEARLY_UNAVAILABLE; the seat call agrees', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    await paidSub(org, { planId: 'agency-yearly' });
    const r = await run(billingController.getSubscription, as(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.status, 200);
    assert.equal(r.body.extraSeatsPurchasable, false);
    assert.equal(r.body.extraSeatsUnavailableCode, 'SEATS_YEARLY_UNAVAILABLE');
    const s = await run(billingController.updateExtraSeats, as(user, { body: { orgId: String(org._id), quantity: 2 } }));
    assert.equal(s.status, 400);
    assert.equal(s.body.code, 'SEATS_YEARLY_UNAVAILABLE');
  });

  test('agency-monthly: extraSeatsPurchasable true', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    await paidSub(org);
    const r = await run(billingController.getSubscription, as(user, { query: { orgId: String(org._id) } }));
    assert.equal(r.body.extraSeatsPurchasable, true);
    assert.equal(r.body.extraSeatsUnavailableCode, null);
  });
});

// ─── The planned change comes with the subscription ─────────────────────────

describe('getSubscription: a planned plan change', () => {
  test('one call to Stripe, and the same answer as with the schedule read on its own', async () => {
    const user = await makeUser();
    const org = await orgOf(user);
    await paidSub(org, { planId: 'agency-monthly' });
    const nextPrice = Object.keys(PRICE_TO_PLAN).find((k) => PRICE_TO_PLAN[k] === 'pro-monthly');
    const start = Math.floor(Date.now() / 1000) + 10 * 24 * 3600;
    const schedule = { id: 'sub_sched_1', phases: [{ start_date: 1, items: [{ price: AGENCY_MONTHLY_PRICE }] }, { start_date: start, items: [{ price: nextPrice }] }] };
    const ask = () => run(billingController.getSubscription, as(user, { query: { orgId: String(org._id) } }));
    const base = (id) => ({ id, status: 'active', items: { data: [{ id: 'si_1', quantity: 1, price: { id: AGENCY_MONTHLY_PRICE, unit_amount: 29900, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } }] } });

    let options = null;
    stripeState.retrieve = (id, opts) => { options = opts; return { ...base(id), schedule }; };
    stripeState.calls = 0;
    const joined = await ask();
    assert.deepEqual(options, { expand: ['schedule'] });
    assert.equal(stripeState.calls, 1);
    assert.equal(joined.body.pendingPlanChange.planId, 'pro-monthly');
    assert.equal(joined.body.pendingPlanChange.effectiveDate, new Date(start * 1000).toISOString());

    // Only its id came: it is read on its own.
    stripeState.schedule = schedule;
    stripeState.retrieve = (id) => ({ ...base(id), schedule: 'sub_sched_1' });
    stripeState.calls = 0;
    assert.deepEqual((await ask()).body, joined.body);
    assert.equal(stripeState.calls, 2);

    stripeState.retrieve = (id) => ({ ...base(id), schedule: null });
    assert.equal((await ask()).body.pendingPlanChange, null);
  });
});
