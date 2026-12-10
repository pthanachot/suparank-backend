/**
 * Tests for the connected-account webhook — Phase 16 money core (post-review),
 * updated for the wl-fix trust model (D27): a checkout binds only from our
 * ClientCheckoutIntent, the org comes from event.account, and
 * subscription.updated re-retrieves the current subscription.
 *
 * Validates the hardened behavior:
 *   - signature failure → 400,
 *   - idempotency is MARK-AFTER-SUCCESS: a duplicate (already-recorded) event is
 *     skipped; a handler throw is NOT recorded (so Stripe retries),
 *   - workspace access is RECONCILED from all of a workspace's subscriptions
 *     (order-resilient): a stale cancel for an old sub does not lock a workspace
 *     a newer active sub owns; a reordered payment event can't resurrect access,
 *   - past_due keeps access (grace); canceled/unpaid/paused withdraw it,
 *   - checkout binds only to a workspace that belongs to the account's org,
 *   - a failed subscription retrieve THROWS (→ retry), never strands a lock,
 *   - account.updated syncs the Organization connect flags.
 *
 * Stripe faked via require-cache; models/services monkey-patched. No DB/network.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const stripeState = { event: null, subs: {}, retrieveThrows: false, cancels: [], refunds: [] };
class FakeStripe {
  constructor() {
    this.webhooks = {
      constructEvent: () => {
        if (stripeState.event === 'BAD_SIG') throw new Error('bad signature');
        return stripeState.event;
      },
    };
    this.subscriptions = {
      retrieve: async (id) => {
        if (stripeState.retrieveThrows) throw new Error('stripe retrieve failed');
        return stripeState.subs[id] || { id, status: 'active', items: { data: [{ current_period_end: 1893456000, price: { id: 'price_1' } }] } };
      },
      cancel: async (id) => { stripeState.cancels.push(id); return { id, status: 'canceled' }; },
    };
    this.invoicePayments = { list: async () => ({ data: [] }) };
    this.refunds = { create: async (p) => { stripeState.refunds.push(p); return {}; } };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

const connectWebhook = require('../src/controllers/connectWebhookController');
const clientBilling = require('../src/services/clientBilling');
const ProcessedWebhookEvent = require('../src/models/ProcessedWebhookEvent');
const ClientSubscription = require('../src/models/ClientSubscription');
const ClientCheckoutIntent = require('../src/models/ClientCheckoutIntent');
const AgencyPlan = require('../src/models/AgencyPlan');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const auditService = require('../src/services/auditService');

const real = {
  pweFindOne: ProcessedWebhookEvent.findOne,
  pweMark: ProcessedWebhookEvent.markProcessed,
  csFindOneAndUpdate: ClientSubscription.findOneAndUpdate,
  csFindOne: ClientSubscription.findOne,
  csExists: ClientSubscription.exists,
  csUpdateOne: ClientSubscription.updateOne,
  ciFindById: ClientCheckoutIntent.findById,
  ciUpdateOne: ClientCheckoutIntent.updateOne,
  planFindOne: AgencyPlan.findOne,
  wsFindOne: Workspace.findOne,
  wsUpdate: Workspace.findByIdAndUpdate,
  wsFindById: Workspace.findById,
  orgFindOne: Organization.findOne,
  orgFindById: Organization.findById,
  audit: auditService.record,
  alertOps: clientBilling.alertOps,
  notify: clientBilling.notifyAgencyOwner,
};
after(() => {
  ProcessedWebhookEvent.findOne = real.pweFindOne;
  ProcessedWebhookEvent.markProcessed = real.pweMark;
  ClientSubscription.findOneAndUpdate = real.csFindOneAndUpdate;
  ClientSubscription.findOne = real.csFindOne;
  ClientSubscription.exists = real.csExists;
  ClientSubscription.updateOne = real.csUpdateOne;
  ClientCheckoutIntent.findById = real.ciFindById;
  ClientCheckoutIntent.updateOne = real.ciUpdateOne;
  AgencyPlan.findOne = real.planFindOne;
  Workspace.findOne = real.wsFindOne;
  Workspace.findByIdAndUpdate = real.wsUpdate;
  Workspace.findById = real.wsFindById;
  Organization.findOne = real.orgFindOne;
  Organization.findById = real.orgFindById;
  auditService.record = real.audit;
  clientBilling.alertOps = real.alertOps;
  clientBilling.notifyAgencyOwner = real.notify;
});

// ── tiny matcher for the filters the handlers use ──
function matchCond(value, cond) {
  const v = value === undefined ? null : value;
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
    if ('$in' in cond && !cond.$in.includes(v)) return false;
    if ('$nin' in cond && cond.$nin.includes(v)) return false;
    if ('$ne' in cond && (cond.$ne === null ? v === null : String(v) === String(cond.$ne))) return false;
    return true;
  }
  if (cond === null) return v === null;
  return String(v) === String(cond);
}
const matches = (doc, filter) => Object.entries(filter).every(([k, c]) => matchCond(doc[k], c));
const q = (val) => ({ select() { return this; }, sort() { return this; }, lean: async () => (val ? { ...val } : val), then(r, j) { return Promise.resolve(val).then(r, j); } });

const INTENT = '64b000000000000000000001';
let processed, csStore, ownedWs, wsLocks, orgSaved, auditCalls, orgLifecycle, intents, alerts, orgByAccount;

function res() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
const req = () => ({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') });

beforeEach(() => {
  processed = new Set();
  csStore = [];
  ownedWs = new Map();
  wsLocks = {};
  orgSaved = [];
  auditCalls = [];
  alerts = [];
  orgLifecycle = 'active';
  stripeState.retrieveThrows = false;
  stripeState.subs = {};
  stripeState.cancels = [];
  stripeState.refunds = [];
  orgByAccount = { acct_1: { _id: 'org-1', ownerId: 'owner-1', name: 'Agency', lifecycleStatus: 'active', stripeConnectAccountId: 'acct_1' } };
  intents = {
    [INTENT]: { _id: INTENT, organizationId: 'org-1', workspaceId: 'ws-1', agencyPlanId: 'plan-1', priceId: 'price_1', connectedAccountId: 'acct_1', email: 'c@x.io', status: 'open' },
  };

  ProcessedWebhookEvent.findOne = () => ({ select: () => ({ lean: async () => (processed.has(_pendingId) ? { _id: 'x' } : null) }) });
  ProcessedWebhookEvent.markProcessed = async (eventId) => { processed.add(eventId); return { firstTime: true }; };

  ClientSubscription.findOneAndUpdate = async (filter, update) => {
    let doc = csStore.find((d) => d.stripeSubscriptionId === filter.stripeSubscriptionId);
    if (!doc) { doc = { _id: `cs_${csStore.length + 1}`, stripeSubscriptionId: filter.stripeSubscriptionId, accessGrantedAt: null }; csStore.push(doc); }
    Object.assign(doc, update.$set);
    return doc;
  };
  ClientSubscription.findOne = (filter) => q(csStore.find((d) => matches(d, filter)) || null);
  ClientSubscription.exists = async (filter) => (csStore.some((d) => matches(d, filter)) ? { _id: 'exists' } : null);
  ClientSubscription.updateOne = async (filter, update) => {
    const doc = csStore.find((d) => matches(d, filter));
    if (doc) Object.assign(doc, update.$set);
    return { modifiedCount: doc ? 1 : 0 };
  };
  ClientCheckoutIntent.findById = (id) => q(intents[id] || null);
  ClientCheckoutIntent.updateOne = async (filter, update) => { const i = intents[filter._id]; if (i) Object.assign(i, update.$set); return {}; };
  AgencyPlan.findOne = (filter) => q(String(filter.organizationId) === 'org-1' ? { _id: filter._id, organizationId: 'org-1' } : null);

  Workspace.findOne = (filter) => q(String(ownedWs.get(String(filter._id))) === String(filter.organizationId) ? { _id: filter._id, isDefault: false } : null);
  Workspace.findByIdAndUpdate = async (id, update) => { wsLocks[String(id)] = update.clientLocked === true; return {}; };
  Workspace.findById = (id) => q({ _id: id, organizationId: ownedWs.get(String(id)) || 'org-1', clientLocked: false });
  Organization.findById = () => q({ lifecycleStatus: orgLifecycle });

  Organization.findOne = (filter) => {
    if ('stripeConnectAccountId' in filter && orgByAccount[filter.stripeConnectAccountId]) {
      const doc = { ...orgByAccount[filter.stripeConnectAccountId], connectChargesEnabled: false, connectOnboardedAt: null };
      doc.save = async function () { orgSaved.push({ ...this }); };
      return q(doc);
    }
    return q(null);
  };
  auditService.record = (e) => auditCalls.push(e);
  clientBilling.alertOps = async (cause, detail) => { alerts.push({ cause, detail }); };
  clientBilling.notifyAgencyOwner = async () => true;
});

// The seen-check reads the CURRENT event id; expose it to the findOne stub.
let _pendingId = null;
async function deliver(event) {
  _pendingId = event && event.id;
  stripeState.event = event;
  const r = res();
  await connectWebhook.handleConnectWebhook(req(), r);
  return r;
}

function seedSub(subId, workspaceId, organizationId, status, extra = {}) {
  csStore.push({ _id: `seed_${subId}`, stripeSubscriptionId: subId, workspaceId, organizationId, status, connectedAccountId: 'acct_1', accessGrantedAt: new Date('2026-01-01'), ...extra });
}
const csOf = (subId) => csStore.find((d) => d.stripeSubscriptionId === subId);
const checkout = (subId, md = {}) => ({ mode: 'subscription', subscription: subId, customer: 'cus_9', customer_email: 'c@x.io', metadata: { sr_intent: INTENT, organizationId: 'org-1', agencyPlanId: 'plan-1', workspaceId: 'ws-1', ...md } });

// ── signature + idempotency ────────────────────────────────────

describe('connect webhook — signature + idempotency (mark-after-success)', () => {
  it('bad signature → 400', async () => {
    const r = await deliver('BAD_SIG');
    assert.equal(r.statusCode, 400);
  });

  it('records the event only after a clean handle, and skips a redelivery', async () => {
    ownedWs.set('ws-1', 'org-1');
    const ev = { id: 'evt_1', type: 'checkout.session.completed', account: 'acct_1', data: { object: checkout('sub_1') } };
    const r1 = await deliver(ev);
    assert.equal(r1.body.received, true);
    assert.ok(processed.has('evt_1'), 'marked processed after success');
    const r2 = await deliver(ev);
    assert.equal(r2.body.duplicate, true, 'redelivery skipped');
  });

  it('a handler throw is NOT recorded (Stripe will retry)', async () => {
    ownedWs.set('ws-1', 'org-1');
    stripeState.retrieveThrows = true; // onCheckoutCompleted throws on retrieve
    const r = await deliver({ id: 'evt_boom', type: 'checkout.session.completed', account: 'acct_1', data: { object: checkout('sub_x') } });
    assert.equal(r.statusCode, 500);
    assert.equal(processed.has('evt_boom'), false, 'not marked → retryable');
  });
});

// ── checkout binding + ownership ───────────────────────────────

describe('connect webhook — checkout binding', () => {
  it('binds the sub and unlocks the workspace when it belongs to the org', async () => {
    ownedWs.set('ws-1', 'org-1');
    await deliver({ id: 'evt_co', type: 'checkout.session.completed', account: 'acct_1', data: { object: checkout('sub_9') } });
    assert.equal(csOf('sub_9').status, 'active');
    assert.ok(csOf('sub_9').accessGrantedAt, 'access recorded');
    assert.equal(wsLocks['ws-1'], false, 'unlocked');
    assert.equal(intents[INTENT].status, 'completed');
  });

  it('REFUSES to bind a workspace that does not belong to the account org (cross-tenant guard)', async () => {
    ownedWs.set('ws-1', 'org-OTHER'); // belongs to a different org now (moved)
    await deliver({ id: 'evt_ct', type: 'checkout.session.completed', account: 'acct_1', data: { object: checkout('sub_ct') } });
    assert.equal(csOf('sub_ct'), undefined, 'no subscription bound');
    assert.equal(wsLocks['ws-1'], undefined, 'foreign workspace never touched');
    assert.deepEqual(stripeState.cancels, ['sub_ct'], 'the paid sub is canceled on the connected account');
  });

  it('throws (→500) when the subscription retrieve fails, rather than storing incomplete', async () => {
    ownedWs.set('ws-1', 'org-1');
    stripeState.retrieveThrows = true;
    const r = await deliver({ id: 'evt_rf', type: 'checkout.session.completed', account: 'acct_1', data: { object: checkout('sub_rf') } });
    assert.equal(r.statusCode, 500);
    assert.equal(csOf('sub_rf'), undefined);
  });
});

// ── reconcile-based lock (order resilience) ────────────────────

describe('connect webhook — reconcile lock', () => {
  it('past_due keeps access (grace); canceled withdraws it', async () => {
    seedSub('sub_pd', 'ws-pd', 'org-1', 'active');
    stripeState.subs.sub_pd = { id: 'sub_pd', status: 'past_due' };
    await deliver({ id: 'e_pd', type: 'customer.subscription.updated', account: 'acct_1', data: { object: { id: 'sub_pd', status: 'past_due' } } });
    assert.equal(wsLocks['ws-pd'], false, 'past_due = grace, still unlocked');

    stripeState.subs.sub_pd = { id: 'sub_pd', status: 'canceled' };
    await deliver({ id: 'e_c', type: 'customer.subscription.updated', account: 'acct_1', data: { object: { id: 'sub_pd', status: 'canceled' } } });
    assert.equal(wsLocks['ws-pd'], true, 'canceled → locked');
  });

  // Intentional change (wl-fix SAAS-5 / BIL-9): Stripe 'unpaid' is now kept as
  // its own status (it can return to active once the invoice is paid) instead
  // of being folded into 'canceled'. It still withdraws access.
  it('maps Stripe unpaid/paused to a locked state (unpaid kept distinct)', async () => {
    seedSub('sub_up', 'ws-up', 'org-1', 'active');
    stripeState.subs.sub_up = { id: 'sub_up', status: 'unpaid' };
    await deliver({ id: 'e_up', type: 'customer.subscription.updated', account: 'acct_1', data: { object: { id: 'sub_up', status: 'unpaid' } } });
    assert.equal(wsLocks['ws-up'], true);
    assert.equal(csOf('sub_up').status, 'unpaid');

    seedSub('sub_ps', 'ws-ps', 'org-1', 'active');
    stripeState.subs.sub_ps = { id: 'sub_ps', status: 'paused' };
    await deliver({ id: 'e_ps', type: 'customer.subscription.updated', account: 'acct_1', data: { object: { id: 'sub_ps', status: 'paused' } } });
    assert.equal(wsLocks['ws-ps'], true);
  });

  it('a stale cancel for an OLD sub does NOT lock a workspace a newer active sub owns', async () => {
    seedSub('sub_A', 'ws-W', 'org-1', 'canceled');
    seedSub('sub_B', 'ws-W', 'org-1', 'active');
    await deliver({ id: 'e_stale', type: 'customer.subscription.deleted', account: 'acct_1', data: { object: { id: 'sub_A', status: 'canceled' } } });
    assert.equal(wsLocks['ws-W'], false, 'new active sub keeps the workspace unlocked');
  });

  it('a reordered/old payment_succeeded does NOT resurrect access for a canceled sub', async () => {
    seedSub('sub_dead', 'ws-dead', 'org-1', 'canceled');
    await deliver({ id: 'e_ps_old', type: 'invoice.payment_succeeded', account: 'acct_1', data: { object: { subscription: 'sub_dead', amount_paid: 4900 } } });
    assert.equal(csOf('sub_dead').status, 'canceled');
    assert.equal(wsLocks['ws-dead'], true);
  });

  it('subscription.deleted cancels + locks (no other sub)', async () => {
    seedSub('sub_d', 'ws-d', 'org-1', 'active');
    await deliver({ id: 'e_del', type: 'customer.subscription.deleted', account: 'acct_1', data: { object: { id: 'sub_d', status: 'canceled' } } });
    assert.equal(csOf('sub_d').status, 'canceled');
    assert.equal(wsLocks['ws-d'], true);
  });
});

// ── account.updated ────────────────────────────────────────────

describe('connect webhook — account.updated', () => {
  it('syncs the Organization connect flags', async () => {
    await deliver({ id: 'e_acct', type: 'account.updated', account: 'acct_1', data: { object: { id: 'acct_1', charges_enabled: true, payouts_enabled: true, details_submitted: true } } });
    assert.equal(orgSaved.length, 1);
    assert.equal(orgSaved[0].connectChargesEnabled, true);
    assert.ok(orgSaved[0].connectOnboardedAt);
  });
});
