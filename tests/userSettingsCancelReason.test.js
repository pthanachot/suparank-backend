/**
 * Security pass fixup (R-BE-7, V-BS-16): Subscription.cancelReason must not
 * outlive the cancel it describes. The Billing page cancel and reactivate, and
 * a Stripe-side resume (webhook), clear it, so cancel-deletion never resumes a
 * plan the user cancelled themselves.
 *
 * Stripe is faked through the require cache (every `new Stripe()` shares one
 * fake), the database is an in-memory MongoDB.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'cancel-reason-test-secret';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const stripeCalls = [];
class FakeStripe {
  constructor() {
    this.subscriptions = {
      update: async (id, params) => { stripeCalls.push({ op: 'update', id, params }); return { id }; },
      retrieve: async (id) => { stripeCalls.push({ op: 'retrieve', id }); return { id, status: 'active', schedule: null }; },
      cancel: async (id) => { stripeCalls.push({ op: 'cancel', id }); return { id, status: 'canceled' }; },
    };
    this.subscriptionSchedules = { release: async () => ({}) };
    this.paymentMethods = { retrieve: async () => ({}) };
    // The test hands the event itself as the "raw body".
    this.webhooks = { constructEvent: (body) => body };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

const emailService = require('../src/utils/emailService');
emailService.sendEmail = async () => ({ messageId: 'test' });

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const Subscription = require('../src/models/Subscription');
const billingController = require('../src/controllers/billingController');
const webhookController = require('../src/controllers/webhookController');

// px/SPEC.md P4: the webhook answers 503 until the v2 price catalog is ready.
require('../src/services/billing/priceCatalog')._setForTests();
const userController = require('../src/controllers/userController');

before(async () => {
  await connect();
});

after(async () => {
  await disconnect();
  try {
    emailService._transporter?.close?.();
  } catch {
    /* ignore */
  }
});

beforeEach(async () => {
  await clear();
  stripeCalls.length = 0;
});

let seq = 7000;
async function pendingDeletionUser() {
  const user = await User.create({
    userId: seq++,
    email: `cr${seq}@example.com`,
    password: 'Correct-horse-1',
    verified: true,
    status: 'pending_deletion',
    profile: { name: 'Jane' },
  });
  const org = await Organization.create({ name: 'Jane Org', slug: `cr-${user._id}`, ownerId: user._id, isPersonal: true });
  // State right after DELETE /api/users/me on a paid plan.
  const sub = await Subscription.create({
    organizationId: org._id,
    userId: user._id,
    planId: 'standard-monthly',
    stripeSubscriptionId: `sub_${seq}`,
    stripeCustomerId: 'cus_1',
    status: 'active',
    cancelAtPeriodEnd: true,
    canceledAt: new Date(),
    cancelReason: 'account_deletion',
    currentPeriodEnd: new Date(Date.now() + 10 * 24 * 3600 * 1000),
  });
  return { user, org, sub };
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

const asOwner = (user, body = {}) => ({ user: { userId: user._id, email: user.email }, body, ip: '127.0.0.1', headers: {} });

test('Billing page reactivate then cancel: cancel-deletion keeps the plan cancelled', async () => {
  const { user, org, sub } = await pendingDeletionUser();

  const re = await run(billingController.reactivateSubscription, asOwner(user, { orgId: String(org._id) }));
  assert.equal(re.status, 200);
  assert.equal((await Subscription.findById(sub._id).lean()).cancelReason, null);

  const cancel = await run(billingController.cancelSubscription, asOwner(user, { orgId: String(org._id) }));
  assert.equal(cancel.status, 200);
  const cancelled = await Subscription.findById(sub._id).lean();
  assert.equal(cancelled.cancelAtPeriodEnd, true);
  assert.equal(cancelled.cancelReason, null, "the user's own cancel carries no deletion reason");

  stripeCalls.length = 0;
  const undo = await run(userController.cancelDeletion, asOwner(user));
  assert.equal(undo.status, 200);
  assert.equal(undo.body.subscriptionReactivated, false);
  assert.equal(undo.body.subscriptionWillCancel, true);
  assert.equal(stripeCalls.filter((c) => c.op === 'update').length, 0, 'Stripe is not asked to resume');
  assert.equal((await Subscription.findById(sub._id).lean()).cancelAtPeriodEnd, true);
});

test('a Billing page cancel while the deletion cancel stands drops the deletion reason', async () => {
  const { user, org, sub } = await pendingDeletionUser();
  const cancel = await run(billingController.cancelSubscription, asOwner(user, { orgId: String(org._id) }));
  assert.equal(cancel.status, 200);
  assert.equal((await Subscription.findById(sub._id).lean()).cancelReason, null);
});

test('a Stripe-side resume (portal) clears the reason; a later cancel is not resumed by cancel-deletion', async () => {
  const { user, sub } = await pendingDeletionUser();
  const event = (cancelAtPeriodEnd) => ({
    type: 'customer.subscription.updated',
    data: {
      object: {
        id: sub.stripeSubscriptionId,
        status: 'active',
        cancel_at_period_end: cancelAtPeriodEnd,
        customer: 'cus_1',
        metadata: {},
        items: { data: [{ price: { id: 'price_not_mapped' } }] },
      },
    },
  });

  const resumed = await run(webhookController.handleWebhook, { headers: { 'stripe-signature': 'x' }, body: event(false) });
  assert.equal(resumed.status, 200);
  const afterResume = await Subscription.findById(sub._id).lean();
  assert.equal(afterResume.cancelAtPeriodEnd, false);
  assert.equal(afterResume.cancelReason, null);

  const cancelled = await run(webhookController.handleWebhook, { headers: { 'stripe-signature': 'x' }, body: event(true) });
  assert.equal(cancelled.status, 200);
  assert.equal((await Subscription.findById(sub._id).lean()).cancelReason, null);

  stripeCalls.length = 0;
  const undo = await run(userController.cancelDeletion, asOwner(user));
  assert.equal(undo.body.subscriptionReactivated, false);
  assert.equal(stripeCalls.filter((c) => c.op === 'update').length, 0);
});

test('the deletion cancel echoed back by Stripe keeps its reason', async () => {
  const { user, sub } = await pendingDeletionUser();
  const echoed = await run(webhookController.handleWebhook, {
    headers: { 'stripe-signature': 'x' },
    body: {
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: sub.stripeSubscriptionId,
          status: 'active',
          cancel_at_period_end: true,
          customer: 'cus_1',
          metadata: {},
          items: { data: [{ price: { id: 'price_not_mapped' } }] },
        },
      },
    },
  });
  assert.equal(echoed.status, 200);
  assert.equal((await Subscription.findById(sub._id).lean()).cancelReason, 'account_deletion');

  const undo = await run(userController.cancelDeletion, asOwner(user));
  assert.equal(undo.body.subscriptionReactivated, true);
});
