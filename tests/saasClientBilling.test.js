/**
 * wl-fix BE-SAAS: client billing service (contract C5) and the data side of
 * SaaS mode hardening.
 *
 *   - status mapping is 1:1 and current-API fields are read (BIL-9, SAAS-8),
 *   - SAAS-3 lock rule: a client-billing lock blocks only the 'client' role,
 *   - reconcileWorkspaceLock: a never-paid sub locks nothing (ISO-5), detached
 *     rows and other orgs' rows never count (WSP-5), frozen orgs stay locked,
 *   - cancelForWorkspace / teardownOrg (C5): cancel on the connected account,
 *     detach, email the owner; a Stripe failure is reported, never thrown,
 *   - detachWorkspace (agency unlock) and handleAccountDeauthorized (SAAS-10),
 *   - refundInvoice refunds paid invoice payments only,
 *   - workspace quota: org-scoped limits, foreign plans ignored, atomic
 *     reservation (SAAS-11),
 *   - console roster: detached and moved rows, snapshot MRR, tier lock status,
 *   - console detach action: owner only, never under impersonation.
 *
 * Stripe faked via require-cache; models monkey-patched. No DB/network.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const stripeState = {};
function resetStripe() {
  Object.assign(stripeState, { cancels: [], cancelErr: null, priceUpdates: [], payments: [], refunds: [], refundErr: null, balanceErr: null });
}
resetStripe();
class FakeStripe {
  constructor() {
    this.subscriptions = {
      cancel: async (id, params, opts) => {
        if (stripeState.cancelErr) throw stripeState.cancelErr;
        stripeState.cancels.push({ id, opts });
        return { id, status: 'canceled' };
      },
    };
    this.prices = { update: async (id, p, o) => { stripeState.priceUpdates.push({ id, p, o }); return { id }; } };
    this.invoicePayments = { list: async () => ({ data: stripeState.payments }) };
    this.balance = { retrieve: async () => { if (stripeState.balanceErr) throw stripeState.balanceErr; return { object: 'balance' }; } };
    this.refunds = {
      create: async (p, o) => {
        if (stripeState.refundErr) throw stripeState.refundErr;
        stripeState.refunds.push({ p, o });
        return {};
      },
    };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

const clientBilling = require('../src/services/clientBilling');
const workspaceQuota = require('../src/services/workspaceQuotaService');
const agencyConsoleService = require('../src/services/agencyConsoleService');
const agencyConsoleController = require('../src/controllers/agencyConsoleController');
const orgMemberController = require('../src/controllers/orgMemberController');
const flagService = require('../src/services/flagService');
const opsAlert = require('../src/services/opsAlert');
const emailService = require('../src/utils/emailService');
const auditService = require('../src/services/auditService');
const creditService = require('../src/services/creditService');
const ClientSubscription = require('../src/models/ClientSubscription');
const AgencyPlan = require('../src/models/AgencyPlan');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const WorkspaceUsageTracker = require('../src/models/WorkspaceUsageTracker');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportShare = require('../src/models/ReportShare');
const User = require('../src/models/User');

const saved = [];
function patch(obj, key, fn) {
  saved.push([obj, key, obj[key]]);
  obj[key] = fn;
}
after(() => { for (const [o, k, v] of saved.reverse()) o[k] = v; });

// ── in-memory stores + a tiny matcher ──
function matchCond(value, cond) {
  const v = value === undefined ? null : value;
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
    if ('$in' in cond && !cond.$in.map(String).includes(String(v))) return false;
    if ('$nin' in cond && cond.$nin.map(String).includes(String(v))) return false;
    if ('$ne' in cond && (cond.$ne === null ? v === null : String(v) === String(cond.$ne))) return false;
    if ('$lt' in cond && !(v !== null && v < cond.$lt)) return false;
    if ('$gt' in cond && !(v !== null && v > cond.$gt)) return false;
    if ('$exists' in cond && (cond.$exists ? v === null : v !== null)) return false;
    return true;
  }
  if (cond === null) return v === null;
  return String(v) === String(cond);
}
const matches = (doc, filter) => Object.entries(filter).every(([k, c]) => matchCond(doc[k], c));
const q = (val) => ({
  select() { return this; },
  sort() { return this; },
  lean: async () => (Array.isArray(val) ? val.map((d) => ({ ...d })) : val ? { ...val } : val),
  then(r, j) { return Promise.resolve(val).then(r, j); },
});

let subs, workspaces, orgs, plans, usage, audits, alerts, emails;

beforeEach(() => {
  resetStripe();
  subs = [];
  workspaces = [];
  orgs = [{ _id: 'org1', ownerId: 'owner1', name: 'Agency', lifecycleStatus: 'active', stripeConnectAccountId: 'acct_1' }];
  plans = [];
  usage = [];
  audits = [];
  alerts = [];
  emails = [];

  patch(ClientSubscription, 'find', (f) => q(subs.filter((d) => matches(d, f))));
  patch(ClientSubscription, 'exists', async (f) => (subs.some((d) => matches(d, f)) ? { _id: 'x' } : null));
  patch(ClientSubscription, 'updateOne', async (f, u) => { const d = subs.find((x) => matches(x, f)); if (d) Object.assign(d, u.$set); return {}; });
  patch(ClientSubscription, 'distinct', async (field, f) => [...new Set(subs.filter((d) => matches(d, f)).map((d) => d[field]))]);
  patch(ClientSubscription, 'findOne', (f) => q(subs.find((d) => matches(d, f)) || null));
  patch(Workspace, 'findById', (id) => q(workspaces.find((w) => String(w._id) === String(id)) || null));
  patch(Workspace, 'findOne', (f) => q(workspaces.find((w) => matches(w, f)) || null));
  patch(Workspace, 'find', (f) => q(workspaces.filter((w) => matches(w, f))));
  patch(Workspace, 'findByIdAndUpdate', async (id, u) => { const w = workspaces.find((x) => String(x._id) === String(id)); if (w) Object.assign(w, u); return w; });
  patch(Organization, 'findById', (id) => q(orgs.find((o) => String(o._id) === String(id)) || null));
  patch(Organization, 'findByIdAndUpdate', async (id, u) => { const o = orgs.find((x) => String(x._id) === String(id)); if (o) Object.assign(o, u); return o; });
  patch(AgencyPlan, 'find', (f) => q(plans.filter((p) => matches(p, f))));
  patch(AgencyPlan, 'findById', (id) => q(plans.find((p) => String(p._id) === String(id)) || null));
  patch(AgencyPlan, 'updateMany', async (f, u) => { plans.filter((p) => matches(p, f)).forEach((p) => Object.assign(p, u.$set)); return {}; });
  patch(User, 'findById', () => q({ email: 'owner@agency.io' }));
  patch(emailService, 'sendEmail', async (m) => { emails.push(m); });
  patch(opsAlert, 'raise', async (a) => { alerts.push(a); return null; });
  patch(auditService, 'record', (e) => audits.push(e));
  patch(flagService, 'isFlagLive', async () => true);
  patch(WorkspaceUsageTracker, 'find', () => q(usage));
  patch(ReportSnapshot, 'aggregate', async () => []);
  patch(ReportShare, 'find', () => q([]));
  patch(creditService, 'getBalance', async () => null);
});

// ─── pure helpers ───────────────────────────────────────────────

describe('status mapping and current-API fields', () => {
  it('maps Stripe statuses 1:1 (unpaid and incomplete_expired kept distinct)', () => {
    for (const s of ['trialing', 'active', 'past_due', 'canceled', 'incomplete', 'paused', 'unpaid', 'incomplete_expired']) {
      assert.equal(clientBilling.mapStatus(s), s);
    }
    assert.equal(clientBilling.mapStatus('weird'), 'incomplete');
  });

  it('reads current_period_end from the first item, falling back to the legacy field', () => {
    assert.equal(clientBilling.periodEndOf({ items: { data: [{ current_period_end: 1893456000 }] } }).getTime(), 1893456000000);
    assert.equal(clientBilling.periodEndOf({ current_period_end: 1893456000 }).getTime(), 1893456000000);
    assert.equal(clientBilling.periodEndOf({}), null);
  });

  it('reads the invoice subscription from parent.subscription_details, then the legacy field', () => {
    assert.equal(clientBilling.invoiceSubscriptionId({ parent: { subscription_details: { subscription: 'sub_new' } } }), 'sub_new');
    assert.equal(clientBilling.invoiceSubscriptionId({ subscription: { id: 'sub_old' } }), 'sub_old');
    assert.equal(clientBilling.invoiceSubscriptionId({}), null);
  });

  it('snapshots the subscribed price', () => {
    const snap = clientBilling.priceSnapshot({ items: { data: [{ quantity: 2, price: { id: 'price_1', unit_amount: 4900, currency: 'EUR', recurring: { interval: 'year', interval_count: 1 } } }] } });
    assert.deepEqual(snap, { priceId: 'price_1', unitAmount: 4900, currency: 'eur', interval: 'year', intervalCount: 1, quantity: 2 });
    assert.deepEqual(clientBilling.priceSnapshot({}), {});
  });
});

describe('SAAS-3 lock rule', () => {
  it('blocks only the client role; agency roles keep access', () => {
    const ws = { clientLocked: true };
    assert.equal(clientBilling.clientLockBlocks(ws, 'client'), true);
    for (const role of ['owner', 'admin', 'editor', 'viewer']) assert.equal(clientBilling.clientLockBlocks(ws, role), false, role);
    assert.equal(clientBilling.clientLockBlocks({ clientLocked: false }, 'client'), false);
  });
});

// ─── reconcileWorkspaceLock ─────────────────────────────────────

describe('reconcileWorkspaceLock', () => {
  beforeEach(() => { workspaces = [{ _id: 'ws1', organizationId: 'org1', clientLocked: false }]; });

  it('a sub that never granted access locks nothing (ISO-5)', async () => {
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'incomplete_expired', accessGrantedAt: null }];
    await clientBilling.reconcileWorkspaceLock('ws1');
    assert.equal(workspaces[0].clientLocked, false);
  });

  it('a sub that granted access and lapsed locks the workspace', async () => {
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'canceled', accessGrantedAt: new Date() }];
    await clientBilling.reconcileWorkspaceLock('ws1');
    assert.equal(workspaces[0].clientLocked, true);
  });

  it('detached rows and rows of another org never lock (WSP-5)', async () => {
    workspaces[0].clientLocked = true;
    subs = [
      { _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'detached', accessGrantedAt: new Date() },
      { _id: 's2', workspaceId: 'ws1', organizationId: 'org-OLD', status: 'canceled', accessGrantedAt: new Date() },
    ];
    await clientBilling.reconcileWorkspaceLock('ws1');
    assert.equal(workspaces[0].clientLocked, false, 'unlocked');
  });

  it('an access-granting sub of a frozen org never unlocks', async () => {
    orgs[0].lifecycleStatus = 'suspended';
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', accessGrantedAt: new Date() }];
    await clientBilling.reconcileWorkspaceLock('ws1');
    assert.equal(workspaces[0].clientLocked, true);
  });
});

// ─── C5 cancelForWorkspace / teardownOrg ────────────────────────

describe('C5 cancelForWorkspace', () => {
  it('cancels the live sub on its connected account, detaches every row and emails the owner', async () => {
    subs = [
      { _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1', clientEmail: 'c@x.io' },
      { _id: 's0', workspaceId: 'ws1', organizationId: 'org1', status: 'canceled', stripeSubscriptionId: 'sub_0', connectedAccountId: 'acct_1' },
    ];
    const out = await clientBilling.cancelForWorkspace('ws1', { reason: 'workspace_deleted' });
    assert.equal(out.canceled, true);
    assert.deepEqual(out.errors, []);
    assert.deepEqual(stripeState.cancels.map((c) => c.id), ['sub_1'], 'only the live sub hits Stripe');
    assert.equal(stripeState.cancels[0].opts.stripeAccount, 'acct_1', 'on the connected account');
    assert.ok(subs.every((s) => s.status === 'detached' && s.endedReason === 'workspace_deleted'));
    assert.equal(stripeState.refunds.length, 0, 'no automatic refund');
    assert.equal(emails.length, 1, 'agency owner emailed');
    assert.match(emails[0].text, /No refund was issued/);
    assert.equal(emails[0].orgId, undefined, 'platform email (D14)');
    assert.ok(audits.some((a) => a.action === 'billing.client_subscription_canceled'));
  });

  it('a sub already canceled in Stripe counts as done', async () => {
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1' }];
    stripeState.cancelErr = Object.assign(new Error('No such subscription'), { code: 'resource_missing', statusCode: 404 });
    const out = await clientBilling.cancelForWorkspace('ws1', { reason: 'workspace_moved' });
    assert.deepEqual(out.errors, []);
    assert.equal(subs[0].status, 'detached');
  });

  it('a transient Stripe failure leaves the sub live, reports it and alerts (never throws)', async () => {
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1' }];
    stripeState.cancelErr = Object.assign(new Error('rate limited'), { statusCode: 429 });
    const out = await clientBilling.cancelForWorkspace('ws1');
    assert.equal(out.canceled, false);
    assert.equal(out.errors.length, 1);
    assert.equal(subs[0].status, 'active', 'still live, a retry finds it');
    assert.equal(alerts[0].key, 'connect.client-billing');
  });

  it('falls back to the org account when the row has none', async () => {
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'trialing', stripeSubscriptionId: 'sub_1', connectedAccountId: null }];
    await clientBilling.cancelForWorkspace('ws1');
    assert.equal(stripeState.cancels[0].opts.stripeAccount, 'acct_1');
  });

  it('no billing rows → { canceled: false } and nothing else', async () => {
    const out = await clientBilling.cancelForWorkspace('ws1');
    assert.deepEqual(out, { canceled: false, errors: [] });
    assert.equal(emails.length, 0);
  });
});

describe('C5 teardownOrg', () => {
  it('cancels every client sub, archives plan prices and marks plans deleted', async () => {
    subs = [
      { _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1' },
      { _id: 's2', workspaceId: 'ws2', organizationId: 'org1', status: 'paused', stripeSubscriptionId: 'sub_2', connectedAccountId: 'acct_1' },
    ];
    plans = [{ _id: 'p1', organizationId: 'org1', stripePriceId: 'price_1', connectedAccountId: 'acct_1', active: true, deletedAt: null }];
    await clientBilling.teardownOrg('org1');
    assert.deepEqual(stripeState.cancels.map((c) => c.id).sort(), ['sub_1', 'sub_2'], 'paused subs are canceled too');
    assert.deepEqual(stripeState.priceUpdates[0], { id: 'price_1', p: { active: false }, o: { stripeAccount: 'acct_1' } });
    assert.equal(plans[0].active, false);
    assert.ok(plans[0].deletedAt instanceof Date);
    assert.ok(subs.every((s) => s.status === 'detached'));
  });

  it('never touches a client sub of a workspace that moved to another org', async () => {
    workspaces = [
      { _id: 'ws1', organizationId: 'org1' },
      { _id: 'wsMoved', organizationId: 'org-OTHER' },
    ];
    subs = [
      { _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1' },
      { _id: 'sM', workspaceId: 'wsMoved', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_M', connectedAccountId: 'acct_1' },
    ];
    await clientBilling.teardownOrg('org1');
    assert.deepEqual(stripeState.cancels.map((c) => c.id), ['sub_1']);
    assert.equal(subs[0].status, 'detached');
    assert.equal(subs[1].status, 'active', 'the moved workspace sub is left alone');
  });
});

// ─── R3-6: loss of access vs a platform key failure ─────────────

describe('isAccountAccessError / confirmAccountLost (R3-6)', () => {
  const err = (props) => Object.assign(new Error(props.message || 'x'), props);

  it('an explicit loss-of-access signal counts', () => {
    assert.equal(clientBilling.isAccountAccessError(err({ code: 'account_invalid', statusCode: 403 })), true);
    assert.equal(clientBilling.isAccountAccessError(err({ message: "The provided key 'sk_live_x' does not have access to account 'acct_1' (or that account does not exist). Application access may have been revoked.", type: 'StripePermissionError', statusCode: 403 })), true);
  });

  it('a platform key failure never counts', () => {
    assert.equal(clientBilling.isAccountAccessError(err({ message: 'Invalid API Key provided: sk_live_****', type: 'StripeAuthenticationError', statusCode: 401 })), false);
    assert.equal(clientBilling.isAccountAccessError(err({ message: 'Expired API Key provided', type: 'StripeAuthenticationError', statusCode: 401 })), false);
    assert.equal(clientBilling.isAccountAccessError(err({ message: "The provided key 'rk_live_x' does not have the required permissions for this endpoint on account 'acct_1'.", type: 'StripePermissionError', statusCode: 403 })), false);
    assert.equal(clientBilling.isAccountAccessError(err({ message: 'Forbidden', statusCode: 403 })), false);
    assert.equal(clientBilling.isAccountAccessError(null), false);
  });

  it('confirmAccountLost needs the platform key to work', async () => {
    const lost = err({ code: 'account_invalid', statusCode: 403 });
    assert.equal(await clientBilling.confirmAccountLost(lost), true);
    stripeState.balanceErr = err({ message: 'Invalid API Key provided', type: 'StripeAuthenticationError', statusCode: 401 });
    assert.equal(await clientBilling.confirmAccountLost(lost), false);
    assert.equal(alerts.length, 1, 'ops alerted about the platform key');
    assert.equal(await clientBilling.confirmAccountLost(err({ type: 'StripeAuthenticationError', statusCode: 401 })), false);
  });
});

// ─── detach + deauthorize ───────────────────────────────────────

describe('detachWorkspace (agency unlock)', () => {
  it('refuses a workspace of another org', async () => {
    workspaces = [{ _id: 'ws1', organizationId: 'org-OTHER' }];
    const out = await clientBilling.detachWorkspace('ws1', { orgId: 'org1' });
    assert.equal(out.found, false);
  });

  it('cancels, detaches and unlocks', async () => {
    workspaces = [{ _id: 'ws1', organizationId: 'org1', clientLocked: true }];
    subs = [{ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'past_due', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1', accessGrantedAt: new Date() }];
    const out = await clientBilling.detachWorkspace('ws1', { orgId: 'org1' });
    assert.equal(out.found, true);
    assert.equal(out.canceled, true);
    assert.equal(subs[0].status, 'detached');
    assert.equal(workspaces[0].clientLocked, false, 'lock lifted');
  });
});

describe('handleAccountDeauthorized (SAAS-10)', () => {
  it('unlinks the account, deactivates plans, detaches billing rows and unlocks', async () => {
    workspaces = [{ _id: 'ws1', organizationId: 'org1', clientLocked: true }];
    subs = [
      { _id: 's1', workspaceId: 'ws1', organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', accessGrantedAt: new Date() },
      { _id: 's0', workspaceId: 'ws1', organizationId: 'org1', status: 'canceled', stripeSubscriptionId: 'sub_0', accessGrantedAt: new Date() },
    ];
    plans = [{ _id: 'p1', organizationId: 'org1', active: true }];
    await clientBilling.handleAccountDeauthorized(orgs[0], { source: 'webhook' });
    assert.equal(orgs[0].stripeConnectAccountId, null);
    assert.equal(orgs[0].connectChargesEnabled, false);
    assert.equal(plans[0].active, false);
    assert.ok(subs.every((s) => s.status === 'detached' && s.endedReason === 'account_deauthorized'));
    assert.equal(workspaces[0].clientLocked, false);
    assert.ok(audits.some((a) => a.action === 'billing.connect_deauthorized'));
    assert.equal(alerts.length, 1);
    assert.equal(emails.length, 1, 'owner told live subs may still bill');
    assert.equal(stripeState.cancels.length, 0, 'never calls Stripe (no access)');
  });
});

describe('refundInvoice', () => {
  it('refunds paid payments only, on the connected account', async () => {
    stripeState.payments = [
      { status: 'paid', payment: { payment_intent: 'pi_1' } },
      { status: 'open', payment: { payment_intent: 'pi_2' } },
      { status: 'paid', payment: { charge: 'ch_3' } },
    ];
    const n = await clientBilling.refundInvoice('in_1', 'acct_1');
    assert.equal(n, 2);
    assert.deepEqual(stripeState.refunds.map((r) => r.p), [{ payment_intent: 'pi_1' }, { charge: 'ch_3' }]);
    assert.equal(stripeState.refunds[0].o.stripeAccount, 'acct_1');
  });

  it('tolerates an already-refunded payment', async () => {
    stripeState.payments = [{ status: 'paid', payment: { payment_intent: 'pi_1' } }];
    stripeState.refundErr = Object.assign(new Error('already refunded'), { code: 'charge_already_refunded' });
    assert.equal(await clientBilling.refundInvoice('in_1', 'acct_1'), 0);
  });

  it('throws on a transient error so the webhook retries', async () => {
    stripeState.payments = [{ status: 'paid', payment: { payment_intent: 'pi_1' } }];
    stripeState.refundErr = Object.assign(new Error('api down'), { statusCode: 500 });
    await assert.rejects(clientBilling.refundInvoice('in_1', 'acct_1'));
  });
});

// ─── workspace quota ────────────────────────────────────────────

describe('workspace quota (ISO-4, WSP-5, SAAS-11)', () => {
  // resolveWorkspacePlanLimits reads the workspace's current org when the
  // caller does not pass it (WSP-5).
  beforeEach(() => { workspaces = [{ _id: 'ws1', organizationId: 'org1' }]; });

  it('scopes the billing lookup to the workspace org when given', async () => {
    let seen;
    patch(ClientSubscription, 'findOne', (f) => { seen = f; return q(null); });
    await workspaceQuota.resolveWorkspacePlanLimits('ws1', { organizationId: 'org1' });
    assert.equal(seen.organizationId, 'org1');
  });

  it('ignores a plan that belongs to another org', async () => {
    subs = [{ workspaceId: 'ws1', organizationId: 'org1', status: 'active', agencyPlanId: 'p1' }];
    plans = [{ _id: 'p1', organizationId: 'org-ATTACKER', limits: { maxArticlesPerMonth: 0 } }];
    assert.deepEqual(await workspaceQuota.resolveWorkspacePlanLimits('ws1'), {});
  });

  it('reserveWorkspaceCount is conditional: refuses at the limit, reserves below it', async () => {
    const docs = { ws1: { workspaceId: 'ws1', period: '2026-12', articlesCreated: 5 } };
    patch(WorkspaceUsageTracker, 'findOneAndUpdate', (f, u) => q((() => {
      const d = docs[f.workspaceId];
      if (!d || !matchCond(d.articlesCreated, f.articlesCreated)) return null;
      d.articlesCreated += u.$inc.articlesCreated;
      return d;
    })()));
    patch(WorkspaceUsageTracker, 'findOne', (f) => q(docs[f.workspaceId] || null));
    assert.equal(await workspaceQuota.reserveWorkspaceCount('ws1', 'articlesCreated', '2026-12', 5), false, 'at 5/5');
    assert.equal(docs.ws1.articlesCreated, 5, 'no overshoot');
    assert.equal(await workspaceQuota.reserveWorkspaceCount('ws1', 'articlesCreated', '2026-12', 6), true);
    assert.equal(docs.ws1.articlesCreated, 6);
  });

  it('workspaceRoom reports the plan cap for a counter', async () => {
    subs = [{ workspaceId: 'ws1', organizationId: 'org1', status: 'active', agencyPlanId: 'p1' }];
    plans = [{ _id: 'p1', organizationId: 'org1', limits: { maxArticlesPerMonth: 5 } }];
    patch(WorkspaceUsageTracker, 'getCount', async () => 5);
    assert.deepEqual(await workspaceQuota.workspaceRoom('ws1', 'articlesCreated', '2026-12'), { limit: 5, used: 5, hasRoom: false });
    assert.equal(await workspaceQuota.workspaceRoom('ws1', 'keywordSearches', '2026-12'), null, 'no limit → null');
  });
});

// ─── console roster ─────────────────────────────────────────────

describe('agency console roster (WSP-5, WSP-6, SAAS-15)', () => {
  const sub = (o) => ({ _id: 's1', workspaceId: 'ws1', organizationId: 'org1', agencyPlanId: 'p1', status: 'active', createdAt: new Date('2026-01-01'), ...o });
  beforeEach(() => {
    plans = [{ _id: 'p1', name: 'Growth', amount: 9900, currency: 'usd', interval: 'month', limits: {} }];
    workspaces = [{ _id: 'ws1', name: 'Client A', organizationId: 'org1', clientLocked: false, locked: false }];
  });

  it('excludes detached rows', async () => {
    subs = [sub({ status: 'detached' })];
    const r = await agencyConsoleService.getClientRoster('org1', '2026-12');
    assert.equal(r.clients.length, 0);
  });

  it('drops a non-live row whose workspace moved away, flags a live one', async () => {
    workspaces[0].organizationId = 'org-NEW';
    subs = [sub({ status: 'canceled' })];
    let r = await agencyConsoleService.getClientRoster('org1', '2026-12');
    assert.equal(r.clients.length, 0);
    subs = [sub({ status: 'active' })];
    r = await agencyConsoleService.getClientRoster('org1', '2026-12');
    assert.equal(r.clients.length, 1);
    assert.equal(r.clients[0].workspaceMissing, true);
  });

  it('MRR comes from the sub price snapshot, not the edited plan price', async () => {
    subs = [sub({ unitAmount: 4900, currency: 'usd', interval: 'month', intervalCount: 1, quantity: 1 })];
    const r = await agencyConsoleService.getClientRoster('org1', '2026-12');
    assert.equal(r.clients[0].mrrCents, 4900);
    assert.deepEqual(r.summary.mrrByCurrency, { usd: 4900 });
  });

  it('a tier-locked client workspace shows as locked', async () => {
    workspaces[0].locked = true;
    subs = [sub()];
    const r = await agencyConsoleService.getClientRoster('org1', '2026-12');
    assert.equal(r.clients[0].status, 'locked');
    assert.equal(r.clients[0].locked, true);
  });
});

// ─── console detach action ──────────────────────────────────────

describe('agency console detach action', () => {
  const WS = '64b0000000000000000000d1';
  function res() {
    return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  }
  const reqFor = (over = {}) => ({ params: { orgId: 'org1', workspaceId: WS }, user: { userId: 'u1', email: 'o@x.io' }, ip: '1.1.1.1', ...over });

  it('is refused under impersonation', async () => {
    const r = res();
    await agencyConsoleController.detachClient(reqFor({ user: { userId: 'u1', impersonatedBy: 'admin1' } }), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'IMPERSONATION_FORBIDDEN');
  });

  it('is owner only', async () => {
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: { _id: 'org1' }, callerRole: 'admin', accessScope: 'all' }));
    const r = res();
    await agencyConsoleController.detachClient(reqFor(), r);
    assert.equal(r.statusCode, 403);
  });

  it('detaches and audits for the owner', async () => {
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: { _id: 'org1' }, callerRole: 'owner', accessScope: 'all' }));
    workspaces = [{ _id: WS, organizationId: 'org1', clientLocked: true }];
    subs = [{ _id: 's1', workspaceId: WS, organizationId: 'org1', status: 'canceled', stripeSubscriptionId: 'sub_1', accessGrantedAt: new Date() }];
    const r = res();
    await agencyConsoleController.detachClient(reqFor(), r);
    assert.equal(r.body.success, true);
    assert.equal(workspaces[0].clientLocked, false);
    assert.ok(audits.some((a) => a.action === 'billing.client_billing_detached'));
  });

  it('answers 503 with a code when Stripe does not cancel (no 502: Cloudflare eats the body)', async () => {
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: { _id: 'org1' }, callerRole: 'owner', accessScope: 'all' }));
    workspaces = [{ _id: WS, organizationId: 'org1', clientLocked: false }];
    subs = [{ _id: 's1', workspaceId: WS, organizationId: 'org1', status: 'active', stripeSubscriptionId: 'sub_1', connectedAccountId: 'acct_1' }];
    stripeState.cancelErr = Object.assign(new Error('down'), { statusCode: 500 });
    const r = res();
    await agencyConsoleController.detachClient(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.code, 'CLIENT_BILLING_CANCEL_FAILED');
    assert.equal(typeof r.body.error, 'string');
    assert.equal(subs[0].status, 'active');
  });
});
