/**
 * wl-fix BE-SAAS: Connect webhook trust model (D27, SAAS-1 / ISO-4 / ISO-5 /
 * SAAS-5 / SAAS-6 / SAAS-7 / SAAS-8 / SAAS-10).
 *
 *   - the org is the org that owns event.account; metadata never decides,
 *   - a session naming another org without our intent is refused, recorded and
 *     alerted, and nothing on Stripe is touched; unrelated sales are ignored,
 *   - foreign-account / foreign-org / tampered sessions never bind,
 *   - a refused PAID checkout is canceled and refunded on the connected
 *     account, the intent is marked refused, the owner is told,
 *   - only client-billable workspaces bind (never the default workspace, never
 *     one with another live sub), the plan must be the org's own, the paid
 *     price must match the intent,
 *   - a transient Stripe error while refusing → 500 (retry),
 *   - subscription.updated re-retrieves: a stale event never revives a
 *     canceled sub; a detached row stays detached,
 *   - events from an account other than the bound one are ignored,
 *   - current-API invoice shape is read,
 *   - account.application.deauthorized resets the org,
 *   - a permanent ValidationError is acknowledged and alerted, not retried.
 *
 * Stripe faked via require-cache; models monkey-patched. No DB/network.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const stripeState = {};
class FakeStripe {
  constructor() {
    this.webhooks = { constructEvent: () => stripeState.event };
    this.subscriptions = {
      retrieve: async (id) => {
        if (stripeState.retrieveErr) throw stripeState.retrieveErr;
        return stripeState.subs[id] || { id, status: 'active', items: { data: [{ current_period_end: 1893456000, price: { id: 'price_1', unit_amount: 4900, currency: 'usd', recurring: { interval: 'month' } }, quantity: 1 }] } };
      },
      cancel: async (id, p, o) => {
        if (stripeState.cancelErr) throw stripeState.cancelErr;
        stripeState.cancels.push({ id, acct: o?.stripeAccount });
        return {};
      },
    };
    this.invoicePayments = { list: async () => ({ data: [{ status: 'paid', payment: { payment_intent: 'pi_1' } }] }) };
    this.refunds = { create: async (p, o) => { stripeState.refunds.push({ p, acct: o?.stripeAccount }); return {}; } };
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

const saved = [];
function patch(obj, key, fn) { saved.push([obj, key, obj[key]]); obj[key] = fn; }
after(() => { for (const [o, k, v] of saved.reverse()) o[k] = v; });

function matchCond(value, cond) {
  const v = value === undefined ? null : value;
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
    if ('$in' in cond && !cond.$in.map(String).includes(String(v))) return false;
    if ('$nin' in cond && cond.$nin.map(String).includes(String(v))) return false;
    if ('$ne' in cond && (cond.$ne === null ? v === null : String(v) === String(cond.$ne))) return false;
    return true;
  }
  if (cond === null) return v === null;
  return String(v) === String(cond);
}
const matches = (doc, f) => Object.entries(f).every(([k, c]) => matchCond(doc[k], c));
const q = (val) => ({ select() { return this; }, sort() { return this; }, lean: async () => (val ? { ...val } : val), then(r, j) { return Promise.resolve(val).then(r, j); } });

const INTENT = '64b000000000000000000011';
let subs, intents, orgByAccount, workspaces, plans, audits, alerts, owners, processed, deauthCalls;

beforeEach(() => {
  Object.assign(stripeState, { event: null, subs: {}, retrieveErr: null, cancelErr: null, cancels: [], refunds: [] });
  subs = [];
  orgByAccount = {
    acct_A: { _id: 'orgA', ownerId: 'ownerA', name: 'Agency A', lifecycleStatus: 'active', stripeConnectAccountId: 'acct_A' },
    acct_V: { _id: 'orgV', ownerId: 'ownerV', name: 'Victim', lifecycleStatus: 'active', stripeConnectAccountId: 'acct_V' },
  };
  intents = {
    [INTENT]: { _id: INTENT, organizationId: 'orgV', workspaceId: 'wsV', agencyPlanId: 'planV', priceId: 'price_1', connectedAccountId: 'acct_V', email: 'c@x.io', status: 'open', sessionId: 'cs_V' },
  };
  workspaces = [
    { _id: 'wsV', organizationId: 'orgV', isDefault: false, clientLocked: false },
    { _id: 'wsVdefault', organizationId: 'orgV', isDefault: true, clientLocked: false },
  ];
  plans = [{ _id: 'planV', organizationId: 'orgV' }, { _id: 'planA', organizationId: 'orgA' }];
  audits = []; alerts = []; owners = []; processed = new Set(); deauthCalls = [];

  patch(ProcessedWebhookEvent, 'findOne', () => q(null));
  patch(ProcessedWebhookEvent, 'markProcessed', async (id) => { processed.add(id); });
  patch(ClientSubscription, 'findOne', (f) => q(subs.find((d) => matches(d, f)) || null));
  patch(ClientSubscription, 'exists', async (f) => (subs.some((d) => matches(d, f)) ? { _id: 'x' } : null));
  patch(ClientSubscription, 'updateOne', async (f, u) => { const d = subs.find((x) => matches(x, f)); if (d) Object.assign(d, u.$set); return {}; });
  patch(ClientSubscription, 'findOneAndUpdate', async (f, u) => {
    let d = subs.find((x) => x.stripeSubscriptionId === f.stripeSubscriptionId);
    if (!d) { d = { _id: `cs${subs.length}`, stripeSubscriptionId: f.stripeSubscriptionId, accessGrantedAt: null }; subs.push(d); }
    Object.assign(d, u.$set);
    return d;
  });
  patch(ClientCheckoutIntent, 'findById', (id) => q(intents[id] || null));
  patch(ClientCheckoutIntent, 'updateOne', async (f, u) => { if (intents[f._id]) Object.assign(intents[f._id], u.$set); return {}; });
  patch(AgencyPlan, 'findOne', (f) => q(plans.find((p) => matches(p, f)) || null));
  patch(Organization, 'findOne', (f) => q(orgByAccount[f.stripeConnectAccountId] || null));
  patch(Organization, 'findById', (id) => q(Object.values(orgByAccount).find((o) => o._id === id) || null));
  patch(Workspace, 'findOne', (f) => q(workspaces.find((w) => matches(w, f)) || null));
  patch(Workspace, 'findById', (id) => q(workspaces.find((w) => w._id === id) || null));
  patch(Workspace, 'findByIdAndUpdate', async (id, u) => { const w = workspaces.find((x) => x._id === id); if (w) Object.assign(w, u); return w; });
  patch(auditService, 'record', (e) => audits.push(e));
  patch(clientBilling, 'alertOps', async (cause, detail) => { alerts.push({ cause, detail }); });
  patch(clientBilling, 'notifyAgencyOwner', async (orgId, m) => { owners.push({ orgId, ...m }); return true; });
  patch(clientBilling, 'handleAccountDeauthorized', async (org, o) => { deauthCalls.push({ org, o }); });
});

const session = (over = {}) => ({
  id: 'cs_V', mode: 'subscription', subscription: 'sub_new', invoice: 'in_1', customer_email: 'c@x.io',
  metadata: { sr_intent: INTENT, organizationId: 'orgV', agencyPlanId: 'planV', workspaceId: 'wsV' },
  ...over,
});
const sub = (id) => subs.find((s) => s.stripeSubscriptionId === id);

async function deliver(event) {
  stripeState.event = event;
  const r = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await connectWebhook.handleConnectWebhook({ headers: { 'stripe-signature': 's' }, body: Buffer.from('{}') }, r);
  return r;
}

describe('SAAS-1 / ISO-4: the org comes from event.account', () => {
  it('a session naming another org without our intent: refused, recorded, alerted, Stripe untouched', async () => {
    await connectWebhook.onCheckoutCompleted(
      session({ metadata: { organizationId: '64b0000000000000000000ee', workspaceId: 'wsV', agencyPlanId: 'planA' } }),
      'acct_A'
    );
    assert.equal(subs.length, 0, 'nothing bound');
    assert.equal(alerts[0].cause, 'checkout_metadata_mismatch');
    assert.ok(audits.some((a) => a.action === 'billing.client_checkout_refused' && a.organizationId === 'orgA'));
    assert.equal(stripeState.cancels.length, 0);
  });

  it('an unrelated sale (no metadata of ours) is ignored quietly', async () => {
    await connectWebhook.onCheckoutCompleted(session({ metadata: {}, client_reference_id: '64b000000000000000000011' }), 'acct_A');
    assert.equal(subs.length, 0);
    assert.equal(alerts.length, 0);
    assert.equal(stripeState.cancels.length, 0, 'client_reference_id is never used as our key');
  });

  it("another agency reusing a victim's intent id is refused on ITS account; the intent is untouched", async () => {
    await connectWebhook.onCheckoutCompleted(session(), 'acct_A');
    assert.equal(subs.length, 0);
    assert.deepEqual(stripeState.cancels, [{ id: 'sub_new', acct: 'acct_A' }], 'canceled on the sending account only');
    assert.equal(intents[INTENT].status, 'open', 'victim intent not poisoned');
    assert.equal(alerts[0].cause, 'checkout_account_mismatch');
  });

  it('metadata naming a different org than the intent is refused', async () => {
    await connectWebhook.onCheckoutCompleted(session({ metadata: { sr_intent: INTENT, organizationId: 'orgA' } }), 'acct_V');
    assert.equal(subs.length, 0);
    assert.equal(alerts[0].cause, 'checkout_metadata_mismatch');
  });

  it('a session id that is not the intent session is refused', async () => {
    await connectWebhook.onCheckoutCompleted(session({ id: 'cs_forged' }), 'acct_V');
    assert.equal(subs.length, 0);
    assert.equal(alerts[0].cause, 'checkout_session_mismatch');
  });

  it('a plan of another org is refused (plan_missing), canceled and refunded, owner told', async () => {
    intents[INTENT].agencyPlanId = 'planA';
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(subs.length, 0);
    assert.deepEqual(stripeState.cancels, [{ id: 'sub_new', acct: 'acct_V' }]);
    assert.deepEqual(stripeState.refunds, [{ p: { payment_intent: 'pi_1' }, acct: 'acct_V' }]);
    assert.equal(intents[INTENT].status, 'refused');
    assert.equal(owners[0].orgId, 'orgV');
  });

  it('binds from the intent when everything matches', async () => {
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(sub('sub_new').organizationId, 'orgV');
    assert.equal(sub('sub_new').workspaceId, 'wsV');
    assert.equal(sub('sub_new').connectedAccountId, 'acct_V');
    assert.equal(sub('sub_new').priceId, 'price_1');
    assert.equal(intents[INTENT].status, 'completed');
  });
});

describe('ISO-5 / SAAS-6 / SAAS-7: bindable workspaces and refusals', () => {
  it("never binds the agency's default workspace", async () => {
    intents[INTENT].workspaceId = 'wsVdefault';
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(subs.length, 0);
    assert.equal(alerts[0].cause, 'checkout_workspace_not_billable');
  });

  it('a workspace deleted before payment: canceled + refunded + owner emailed', async () => {
    workspaces = workspaces.filter((w) => w._id !== 'wsV');
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(stripeState.cancels.length, 1);
    assert.equal(stripeState.refunds.length, 1);
    assert.match(owners[0].paragraphs.join(' '), /no longer exists/);
  });

  it('a second live sub for the same workspace is refused and refunded (the newer one)', async () => {
    subs.push({ _id: 'old', stripeSubscriptionId: 'sub_old', workspaceId: 'wsV', organizationId: 'orgV', status: 'active' });
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(sub('sub_new'), undefined);
    assert.deepEqual(stripeState.cancels.map((c) => c.id), ['sub_new']);
    assert.equal(alerts[0].cause, 'checkout_duplicate');
  });

  it('a paid price that is not the intent price is refused', async () => {
    stripeState.subs.sub_new = { id: 'sub_new', status: 'active', items: { data: [{ price: { id: 'price_cheap' } }] } };
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(subs.length, 0);
    assert.equal(alerts[0].cause, 'checkout_price_mismatch');
  });

  it('a suspended org refuses the bind (no bind-then-lock)', async () => {
    orgByAccount.acct_V.lifecycleStatus = 'suspended';
    await connectWebhook.onCheckoutCompleted(session(), 'acct_V');
    assert.equal(subs.length, 0);
    assert.equal(alerts[0].cause, 'checkout_org_inactive');
  });

  it('a transient Stripe error while refusing → 500 (Stripe retries), intent left open', async () => {
    intents[INTENT].workspaceId = 'wsVdefault';
    stripeState.cancelErr = Object.assign(new Error('api down'), { statusCode: 500 });
    const r = await deliver({ id: 'e1', type: 'checkout.session.completed', account: 'acct_V', data: { object: session() } });
    assert.equal(r.statusCode, 500);
    assert.equal(processed.has('e1'), false);
    assert.equal(intents[INTENT].status, 'open');
  });
});

describe('SAAS-5: stale subscription events', () => {
  it('a stale "active" update never revives a canceled sub (re-retrieve + terminal guard)', async () => {
    subs.push({ _id: 'c1', stripeSubscriptionId: 'sub_c', workspaceId: 'wsV', organizationId: 'orgV', status: 'canceled', connectedAccountId: 'acct_V', accessGrantedAt: new Date() });
    stripeState.subs.sub_c = { id: 'sub_c', status: 'canceled' };
    await connectWebhook.onSubscriptionUpdated({ id: 'sub_c', status: 'active' }, 'acct_V');
    assert.equal(sub('sub_c').status, 'canceled');
    assert.equal(workspaces[0].clientLocked, true, 'still locked');
  });

  it('the stored status is the CURRENT one from Stripe, not the payload', async () => {
    subs.push({ _id: 'c1', stripeSubscriptionId: 'sub_c', workspaceId: 'wsV', organizationId: 'orgV', status: 'active', connectedAccountId: 'acct_V' });
    stripeState.subs.sub_c = { id: 'sub_c', status: 'past_due', items: { data: [{ current_period_end: 1893456000, price: { id: 'price_2', unit_amount: 9900, currency: 'usd', recurring: { interval: 'month' } } }] } };
    await connectWebhook.onSubscriptionUpdated({ id: 'sub_c', status: 'active' }, 'acct_V');
    assert.equal(sub('sub_c').status, 'past_due');
    assert.equal(sub('sub_c').currentPeriodEnd.getTime(), 1893456000000, 'period end from the item (SAAS-8)');
    assert.equal(sub('sub_c').unitAmount, 9900, 'price snapshot refreshed');
  });

  it('a detached row stays detached on later Stripe events', async () => {
    subs.push({ _id: 'c1', stripeSubscriptionId: 'sub_d', workspaceId: 'wsV', organizationId: 'orgV', status: 'detached', connectedAccountId: 'acct_V' });
    await connectWebhook.onSubscriptionDeleted({ id: 'sub_d' }, 'acct_V');
    assert.equal(sub('sub_d').status, 'detached');
    assert.equal(workspaces[0].clientLocked, false);
  });

  it('an event from an account other than the bound one is ignored', async () => {
    subs.push({ _id: 'c1', stripeSubscriptionId: 'sub_x', workspaceId: 'wsV', organizationId: 'orgV', status: 'active', connectedAccountId: 'acct_V' });
    await connectWebhook.onSubscriptionDeleted({ id: 'sub_x' }, 'acct_A');
    assert.equal(sub('sub_x').status, 'active');
    assert.equal(alerts[0].cause, 'event_account_mismatch');
  });

  it('reads the current-API invoice shape (parent.subscription_details)', async () => {
    subs.push({ _id: 'c1', stripeSubscriptionId: 'sub_i', workspaceId: 'wsV', organizationId: 'orgV', status: 'canceled', connectedAccountId: 'acct_V', accessGrantedAt: new Date() });
    await connectWebhook.onPaymentFailed({ parent: { subscription_details: { subscription: 'sub_i' } }, next_payment_attempt: null }, 'acct_V');
    assert.ok(audits.some((a) => a.action === 'billing.client_payment_failed'));
  });
});

describe('SAAS-10 and permanent errors', () => {
  it('account.application.deauthorized resets the org that owns event.account', async () => {
    await deliver({ id: 'e_d', type: 'account.application.deauthorized', account: 'acct_V', data: { object: { id: 'ca_123', object: 'application' } } });
    assert.equal(deauthCalls.length, 1);
    assert.equal(deauthCalls[0].org._id, 'orgV');
  });

  it('a ValidationError is acknowledged (200) and alerted instead of retried for days', async () => {
    patch(ClientSubscription, 'findOne', () => { throw Object.assign(new Error('bad enum'), { name: 'ValidationError' }); });
    const r = await deliver({ id: 'e_v', type: 'customer.subscription.updated', account: 'acct_V', data: { object: { id: 'sub_z' } } });
    assert.equal(r.statusCode, 200);
    assert.ok(processed.has('e_v'));
    assert.equal(alerts[0].cause, 'event_invalid');
  });
});
