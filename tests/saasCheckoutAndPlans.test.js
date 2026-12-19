/**
 * wl-fix BE-SAAS: tenant checkout, agency plans and Connect controller
 * hardening (ISO-5, SAAS-4/6/9/12/15/16/17/18, ISO-11, AUTH-15/16, BIL-15).
 *
 * Checkout:
 *   - the default workspace is never billable (404),
 *   - self-serve (no workspace) records an intent without a workspace, marks the
 *     success URL &new=1, keeps the plan in cancel_url, and is refused when the
 *     agency has no workspace room,
 *   - cancel_url keeps plan + workspace, promotion codes are allowed,
 *   - one trial per workspace / client, trial clamped to 730,
 *   - an earlier open checkout for the workspace is expired first; a paid one → 409,
 *   - plans on an earlier connected account are not sold,
 *   - per-IP limit → 429, intent unique race → 409, Stripe failure → 503 + failed intent.
 * Plans:
 *   - writes are owner only; reads stay open to org-wide admins,
 *   - deleted plans are hidden and cannot be edited or re-activated,
 *   - trialDays 0..730 and editable, maxSeats no longer accepted,
 *   - re-activation recreates the price on the current account when needed,
 *   - unsupported currency refused, connectedAccountId + priceHistory stored,
 *   - update returns how many live clients a limit edit affects.
 * Connect:
 *   - onboard / disconnect are owner only and refused under impersonation,
 *   - onboarding returns to the verified tenant host of THIS org, else the app URL,
 *   - lost account access resets the connection instead of a 503 dead end,
 *   - disconnect archives plan prices.
 *
 * Stripe faked via require-cache; models monkey-patched. No DB/network.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const _hadStripeKey = 'STRIPE_SECRET_KEY' in process.env;
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_dummy';
after(() => { if (!_hadStripeKey) delete process.env.STRIPE_SECRET_KEY; });

const S = {};
function resetStripe() {
  Object.assign(S, {
    sessionArgs: null, sessionErr: null, expires: [], expireErr: null, retrievedSession: { status: 'expired' },
    priceCreates: [], productCreates: [], priceUpdates: [], priceRetrieve: { active: true }, priceRetrieveErr: null,
    account: { id: 'acct_1', country: 'US', charges_enabled: true }, accountErr: null, countrySpec: { supported_payment_currencies: ['usd', 'eur'] },
    links: [], linkErr: null, priceUpdateErr: null, balanceErr: null, balanceCalls: 0,
  });
}
resetStripe();
class FakeStripe {
  constructor() {
    this.checkout = {
      sessions: {
        create: async (params, opts) => { if (S.sessionErr) throw S.sessionErr; S.sessionArgs = { params, opts }; return { id: 'cs_1', url: 'https://checkout.stripe/x' }; },
        expire: async (id, p, o) => { if (S.expireErr) throw S.expireErr; S.expires.push({ id, o }); return {}; },
        retrieve: async () => S.retrievedSession,
      },
    };
    this.products = { create: async (p, o) => { S.productCreates.push({ p, o }); return { id: `prod_${S.productCreates.length}` }; } };
    this.prices = {
      create: async (p, o) => { S.priceCreates.push({ p, o }); return { id: `price_new${S.priceCreates.length}` }; },
      update: async (id, p, o) => { if (S.priceUpdateErr) throw S.priceUpdateErr; S.priceUpdates.push({ id, p, o }); return { id }; },
      retrieve: async (id) => { if (S.priceRetrieveErr) throw S.priceRetrieveErr; return { id, ...S.priceRetrieve }; },
    };
    this.accounts = {
      retrieve: async () => { if (S.accountErr) throw S.accountErr; return S.account; },
      create: async (p) => ({ id: 'acct_new', ...p }),
    };
    this.countrySpecs = { retrieve: async () => S.countrySpec };
    this.accountLinks = { create: async (p) => { if (S.linkErr) throw S.linkErr; S.links.push(p); return { url: 'https://connect.stripe/onboard' }; } };
    // Platform call without Stripe-Account (R3-6 platform key check).
    this.balance = { retrieve: async () => { S.balanceCalls++; if (S.balanceErr) throw S.balanceErr; return { object: 'balance' }; } };
  }
}
require.cache[require.resolve('stripe')] = { exports: FakeStripe };

// Pricing launch S1: client checkout and Connect onboarding also need the
// platform's client-billing setup (featureReadiness 'saasMode': live Stripe
// key, webhook secrets, custom domains open, dataExport live). That gate has
// its own suite (featureReadiness.test.js); these flows run behind it.
const featureReadiness = require('../src/services/featureReadiness');
featureReadiness.readiness = async () => ({ ready: true, missing: [] });
const clientCheckout = require('../src/controllers/clientCheckoutController');
const agencyPlan = require('../src/controllers/agencyPlanController');
const connectController = require('../src/controllers/connectController');
const clientBilling = require('../src/services/clientBilling');
const flagService = require('../src/services/flagService');
const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const tierService = require('../src/services/tierService');
const auditService = require('../src/services/auditService');
const orgMemberController = require('../src/controllers/orgMemberController');
const AgencyPlan = require('../src/models/AgencyPlan');
const ClientSubscription = require('../src/models/ClientSubscription');
const ClientCheckoutIntent = require('../src/models/ClientCheckoutIntent');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');

const saved = [];
function patch(obj, key, fn) { saved.push([obj, key, obj[key]]); obj[key] = fn; }
after(() => { for (const [o, k, v] of saved.reverse()) o[k] = v; });

function res() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
const q = (val) => ({ select() { return this; }, sort() { return this; }, lean: async () => val, then(r, j) { return Promise.resolve(val).then(r, j); } });

const PLAN = '64b0000000000000000000a1';
const WS = '64b0000000000000000000b1';
const INTENT_ID = '64b0000000000000000000c1';
let org, plan, workspace, occupying, priorSub, wsCount, openIntents, intentCreates, intentUpdates, intentCreateErr, tierMax, audits;

beforeEach(() => {
  resetStripe();
  clientCheckout._resetRateLimits();
  org = { _id: 'org-1', lifecycleStatus: 'active', stripeConnectAccountId: 'acct_1', connectChargesEnabled: true };
  plan = { _id: PLAN, organizationId: 'org-1', stripePriceId: 'price_1', trialDays: 14, connectedAccountId: 'acct_1', deletedAt: null, active: true };
  workspace = { _id: WS, isDefault: false };
  occupying = null;
  priorSub = null;
  wsCount = 2;
  tierMax = 10;
  openIntents = [];
  intentCreates = [];
  intentUpdates = [];
  intentCreateErr = null;
  audits = [];

  patch(flagService, 'isFlagLive', async () => true);
  patch(brandService, 'isSaasModeEntitled', async () => true);
  patch(brandService, 'getBrandForOrg', async () => ({ brand: { productName: 'Acme' } }));
  patch(domainService, 'resolveOrgByHost', async () => 'org-1');
  patch(domainService, 'resolveBaseUrl', async () => 'https://agency.com');
  patch(Organization, 'findById', () => q(org));
  patch(AgencyPlan, 'findOne', () => q(plan));
  patch(Workspace, 'findOne', () => q(workspace));
  patch(Workspace, 'countDocuments', async () => wsCount);
  patch(ClientSubscription, 'findOne', () => q(occupying));
  patch(ClientSubscription, 'exists', async () => priorSub);
  patch(ClientSubscription, 'countDocuments', async () => 3);
  patch(ClientCheckoutIntent, 'find', () => q(openIntents));
  patch(ClientCheckoutIntent, 'countDocuments', async () => 0);
  patch(ClientCheckoutIntent, 'create', async (doc) => { if (intentCreateErr) throw intentCreateErr; intentCreates.push(doc); return { _id: INTENT_ID, ...doc }; });
  patch(ClientCheckoutIntent, 'updateOne', async (f, u) => { intentUpdates.push({ f, u }); return {}; });
  patch(tierService, 'getOrgTierConfig', async () => ({ tier: 'agency', config: { maxWorkspaces: tierMax } }));
  patch(auditService, 'record', (e) => audits.push(e));
});

const checkoutReq = (body, ip = '9.9.9.9') => ({ headers: { 'x-tenant-host': 'agency.com' }, ip, body: { planId: PLAN, email: 'Client@X.io', ...body } });

// ─── checkout ───────────────────────────────────────────────────

describe('tenant checkout (ISO-5, SAAS-4, SAAS-6, SAAS-16, SAAS-17)', () => {
  it("refuses the agency's default workspace (404, no leak)", async () => {
    workspace = { _id: WS, isDefault: true };
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.statusCode, 404);
    assert.equal(S.sessionArgs, null);
  });

  it('workspace checkout: intent first, metadata, cancel_url keeps plan + workspace, promo codes on', async () => {
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.body.url, 'https://checkout.stripe/x');
    const { params, opts } = S.sessionArgs;
    assert.equal(intentCreates[0].workspaceId, WS);
    assert.equal(intentCreates[0].priceId, 'price_1');
    assert.equal(intentCreates[0].connectedAccountId, 'acct_1');
    assert.equal(intentCreates[0].email, 'client@x.io');
    assert.equal(params.metadata.sr_intent, INTENT_ID);
    assert.equal(params.client_reference_id, INTENT_ID);
    assert.equal(params.allow_promotion_codes, true);
    assert.equal(params.cancel_url, `https://agency.com/checkout?plan=${PLAN}&workspace=${WS}`);
    assert.doesNotMatch(params.success_url, /new=1/);
    assert.ok(params.expires_at > Date.now() / 1000);
    assert.equal(opts.stripeAccount, 'acct_1');
    assert.equal(opts.idempotencyKey, `client-checkout-${INTENT_ID}`);
    assert.deepEqual(intentUpdates.at(-1).u, { $set: { sessionId: 'cs_1' } });
  });

  it('self-serve: no workspace → intent without one, &new=1, plan-only cancel_url', async () => {
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({}), r);
    assert.equal(r.body.url, 'https://checkout.stripe/x');
    assert.equal(intentCreates[0].workspaceId, null);
    assert.match(S.sessionArgs.params.success_url, /&new=1$/);
    assert.equal(S.sessionArgs.params.cancel_url, `https://agency.com/checkout?plan=${PLAN}`);
    assert.equal(S.sessionArgs.params.metadata.workspaceId, '');
  });

  it('self-serve is refused before payment when the agency has no workspace room', async () => {
    wsCount = 10;
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({}), r);
    assert.equal(r.statusCode, 409);
    assert.equal(S.sessionArgs, null);
    assert.equal(intentCreates.length, 0);
  });

  it('one trial per workspace / client: a prior sub drops the trial', async () => {
    priorSub = { _id: 'old' };
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(S.sessionArgs.params.subscription_data.trial_period_days, undefined);
  });

  it('clamps an out-of-range trial to 730 days', async () => {
    plan.trialDays = 1000;
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(S.sessionArgs.params.subscription_data.trial_period_days, 730);
  });

  it('expires an earlier open checkout for the workspace first', async () => {
    openIntents = [{ _id: 'old-intent', sessionId: 'cs_old', connectedAccountId: 'acct_1', expiresAt: new Date(Date.now() + 1e6) }];
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(S.expires[0].id, 'cs_old');
    assert.equal(S.expires[0].o.stripeAccount, 'acct_1');
    assert.ok(intentUpdates.some((u) => u.f._id === 'old-intent' && u.u.$set.status === 'expired'));
    assert.equal(r.body.url, 'https://checkout.stripe/x');
  });

  it('409 when the earlier checkout was already paid', async () => {
    openIntents = [{ _id: 'old-intent', sessionId: 'cs_old', connectedAccountId: 'acct_1', expiresAt: new Date(Date.now() + 1e6) }];
    S.expireErr = new Error('not open');
    S.retrievedSession = { status: 'complete' };
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.statusCode, 409);
    assert.equal(S.sessionArgs, null);
  });

  it('409 when another checkout for the workspace wins the race (unique intent)', async () => {
    intentCreateErr = Object.assign(new Error('dup'), { code: 11000 });
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.statusCode, 409);
  });

  it('a plan whose price lives on an earlier account is not sold (503)', async () => {
    plan.connectedAccountId = 'acct_OLD';
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.statusCode, 503);
    assert.equal(S.sessionArgs, null);
  });

  it('a deleted plan is not found', async () => {
    plan.deletedAt = new Date();
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.statusCode, 404);
  });

  it('a Stripe failure marks the intent failed and answers 503', async () => {
    S.sessionErr = new Error('No such price');
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }), r);
    assert.equal(r.statusCode, 503);
    assert.ok(intentUpdates.some((u) => u.u.$set.status === 'failed'));
  });

  it('limits one IP to 10 checkout attempts per window (429)', async () => {
    for (let i = 0; i < 10; i++) await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }, '7.7.7.7'), res());
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ workspaceId: WS }, '7.7.7.7'), r);
    assert.equal(r.statusCode, 429);
  });

  it('malformed ids are a quiet 404', async () => {
    const r = res();
    await clientCheckout.createClientCheckout(checkoutReq({ planId: 'nope', workspaceId: WS }), r);
    assert.equal(r.statusCode, 404);
  });

  it('checkout context hides deleted plans and plans of an earlier account', async () => {
    patch(AgencyPlan, 'find', () => q([
      { _id: 'a', name: 'Live', amount: 100, currency: 'usd', interval: 'month', connectedAccountId: 'acct_1', deletedAt: null },
      { _id: 'b', name: 'Old acct', amount: 100, currency: 'usd', interval: 'month', connectedAccountId: 'acct_OLD', deletedAt: null },
      { _id: 'c', name: 'Deleted', amount: 100, currency: 'usd', interval: 'month', connectedAccountId: 'acct_1', deletedAt: new Date() },
    ]));
    const r = res();
    await clientCheckout.getCheckoutContext({ headers: { 'x-tenant-host': 'agency.com' } }, r);
    assert.deepEqual(r.body.plans.map((p) => p.name), ['Live']);
  });
});

// ─── agency plans ───────────────────────────────────────────────

describe('agency plans (SAAS-9, SAAS-15, SAAS-17, ISO-11, BIL-15)', () => {
  let role;
  let planDoc;
  beforeEach(() => {
    role = 'owner';
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: { _id: 'org-1', stripeConnectAccountId: 'acct_1', connectChargesEnabled: true }, callerRole: role, accessScope: 'all' }));
    planDoc = {
      _id: PLAN, organizationId: 'org-1', name: 'Growth', description: '', amount: 4900, currency: 'usd', interval: 'month', trialDays: 0,
      stripeProductId: 'prod_old', stripePriceId: 'price_old', connectedAccountId: 'acct_1', priceHistory: ['price_old'], active: false, deletedAt: null, limits: {},
      async save() { this.saved = true; return this; },
    };
    patch(AgencyPlan, 'findOne', async () => planDoc);
  });
  const reqFor = (body = {}, params = { planId: PLAN }) => ({ params, user: { userId: 'u1', email: 'o@x.io' }, body });

  it('an org-wide admin cannot create, edit or delete plans', async () => {
    role = 'admin';
    for (const fn of ['createPlan', 'updatePlan', 'deletePlan']) {
      const r = res();
      await agencyPlan[fn](reqFor({ name: 'X', amount: 100 }), r);
      assert.equal(r.statusCode, 403, fn);
    }
  });

  it('listing stays open to admins, hides deleted plans and flags plans of an earlier account', async () => {
    role = 'admin';
    let filter;
    patch(AgencyPlan, 'find', (f) => { filter = f; return q([{ _id: 'p1', connectedAccountId: 'acct_OLD' }, { _id: 'p2', connectedAccountId: 'acct_1' }]); });
    const r = res();
    await agencyPlan.listPlans(reqFor(), r);
    assert.equal(filter.deletedAt, null);
    assert.deepEqual(r.body.plans.map((p) => p.needsReconnect), [true, false]);
  });

  it('createPlan: trial over 730 → 400, unsupported currency → 400', async () => {
    let r = res();
    await agencyPlan.createPlan(reqFor({ name: 'X', amount: 100, trialDays: 731 }), r);
    assert.equal(r.statusCode, 400);
    r = res();
    await agencyPlan.createPlan(reqFor({ name: 'X', amount: 100, currency: 'jpy' }), r);
    assert.equal(r.statusCode, 400);
    assert.equal(S.productCreates.length, 0);
  });

  it('createPlan stores the account, the price history and drops maxSeats', async () => {
    let created;
    patch(AgencyPlan, 'create', async (doc) => { created = doc; return doc; });
    const r = res();
    await agencyPlan.createPlan(reqFor({ name: 'X', amount: 100, currency: 'eur', trialDays: 7, limits: { maxSeats: 2, maxArticlesPerMonth: 5 } }), r);
    assert.equal(r.statusCode, 201);
    assert.equal(created.connectedAccountId, 'acct_1');
    assert.deepEqual(created.priceHistory, ['price_new1']);
    assert.deepEqual(created.limits, { maxArticlesPerMonth: 5 });
    assert.equal(created.trialDays, 7);
  });

  it('a deleted plan cannot be edited or re-activated', async () => {
    planDoc.deletedAt = new Date();
    const r = res();
    await agencyPlan.updatePlan(reqFor({ active: true }), r);
    assert.equal(r.statusCode, 404);
  });

  it('trialDays is editable (bounded) and the reply says how many live clients a change affects', async () => {
    const r = res();
    await agencyPlan.updatePlan(reqFor({ trialDays: 30 }), r);
    assert.equal(planDoc.trialDays, 30);
    assert.equal(r.body.existingClients, 3);
    const r2 = res();
    await agencyPlan.updatePlan(reqFor({ trialDays: -1 }), r2);
    assert.equal(r2.statusCode, 400);
  });

  it('re-activation keeps an active price on the same account', async () => {
    const r = res();
    await agencyPlan.updatePlan(reqFor({ active: true }), r);
    assert.equal(planDoc.active, true);
    assert.equal(S.productCreates.length, 0);
    assert.equal(planDoc.stripePriceId, 'price_old');
  });

  it('re-activation recreates an archived price', async () => {
    S.priceRetrieve = { active: false };
    const r = res();
    await agencyPlan.updatePlan(reqFor({ active: true }), r);
    assert.equal(S.productCreates.length, 1);
    assert.equal(planDoc.stripePriceId, 'price_new1');
    assert.deepEqual(planDoc.priceHistory, ['price_old', 'price_new1']);
  });

  it('re-activation of a plan from an earlier account recreates product + price on the current one', async () => {
    planDoc.connectedAccountId = 'acct_OLD';
    const r = res();
    await agencyPlan.updatePlan(reqFor({ active: true }), r);
    assert.equal(S.productCreates[0].o.stripeAccount, 'acct_1');
    assert.equal(planDoc.connectedAccountId, 'acct_1');
    assert.equal(planDoc.stripeProductId, 'prod_1');
  });

  it('a price change on a plan from an earlier account makes a new product (never touches the old account)', async () => {
    planDoc.connectedAccountId = 'acct_OLD';
    planDoc.active = true;
    const r = res();
    await agencyPlan.updatePlan(reqFor({ amount: 9900 }), r);
    assert.equal(S.productCreates.length, 1);
    assert.equal(S.priceUpdates.length, 0, 'old price on the old account is left alone');
    assert.equal(planDoc.amount, 9900);
  });

  it('deletePlan marks the plan deleted', async () => {
    patch(ClientSubscription, 'findOne', async () => null);
    planDoc.active = true;
    const r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.equal(r.body.success, true);
    assert.ok(planDoc.deletedAt instanceof Date);
    assert.equal(planDoc.active, false);
  });

  // R3-7: a plan whose price lives on an earlier connected account.
  it('deletePlan deletes a plan of an earlier account without touching Stripe', async () => {
    patch(ClientSubscription, 'findOne', async () => null);
    planDoc.connectedAccountId = 'acct_OLD';
    // The current account would not know the price.
    S.priceUpdateErr = Object.assign(new Error('No such price'), { code: 'resource_missing', statusCode: 404 });
    const r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.success, true);
    assert.ok(planDoc.deletedAt instanceof Date);
    assert.equal(S.priceUpdates.length, 0, 'no archive call on the current account');
  });

  it('deletePlan works with no account linked when the plan is from an earlier account', async () => {
    patch(ClientSubscription, 'findOne', async () => null);
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: { _id: 'org-1', stripeConnectAccountId: null, connectChargesEnabled: false }, callerRole: 'owner', accessScope: 'all' }));
    planDoc.connectedAccountId = 'acct_OLD';
    const r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.equal(r.statusCode, 200);
    assert.ok(planDoc.deletedAt instanceof Date);
  });

  it('deletePlan treats a price missing on the current account as archived', async () => {
    patch(ClientSubscription, 'findOne', async () => null);
    S.priceUpdateErr = Object.assign(new Error('No such price'), { code: 'resource_missing', statusCode: 404 });
    const r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.equal(r.statusCode, 200);
    assert.ok(planDoc.deletedAt instanceof Date);
  });

  it('deletePlan still answers 503 on a transient archive error and keeps the plan', async () => {
    patch(ClientSubscription, 'findOne', async () => null);
    S.priceUpdateErr = Object.assign(new Error('boom'), { statusCode: 500 });
    const r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.equal(planDoc.deletedAt, null);
  });

  it('deletePlan of a plan on the current account still needs Connect ready', async () => {
    patch(ClientSubscription, 'findOne', async () => null);
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: { _id: 'org-1', stripeConnectAccountId: 'acct_1', connectChargesEnabled: false }, callerRole: 'owner', accessScope: 'all' }));
    const r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(planDoc.deletedAt, null);
  });
});

// ─── Connect controller ─────────────────────────────────────────

describe('Connect controller (SAAS-12, ISO-11, SAAS-18, SAAS-10, SAAS-9)', () => {
  let role;
  let connectOrg;
  let orgUpdates;
  let deauth;
  beforeEach(() => {
    role = 'owner';
    connectOrg = { _id: 'org-1', ownerId: 'owner-1', stripeConnectAccountId: 'acct_1' };
    orgUpdates = [];
    deauth = [];
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: connectOrg, callerRole: role, accessScope: 'all' }));
    patch(Organization, 'findByIdAndUpdate', async (id, u) => { orgUpdates.push(u); return {}; });
    patch(AgencyPlan, 'updateMany', async () => ({}));
    patch(AgencyPlan, 'find', () => q([{ _id: 'p1', stripePriceId: 'price_a' }, { _id: 'p2', stripePriceId: null }]));
    patch(ClientSubscription, 'findOne', async () => null);
    patch(User, 'findById', () => q({ email: 'owner@x.io' }));
    patch(clientBilling, 'handleAccountDeauthorized', async (o, opts) => { deauth.push(opts.source); });
    patch(domainService, 'resolveTenantFromRequest', async () => null);
  });
  const reqFor = (user = {}) => ({ params: { orgId: 'org-1' }, headers: {}, user: { userId: 'u1', email: 'a@x.io', ...user }, ip: '1.1.1.1' });

  it('onboard and disconnect are owner only; status stays readable by admins', async () => {
    role = 'admin';
    let r = res();
    await connectController.startConnectOnboarding(reqFor(), r);
    assert.equal(r.statusCode, 403);
    r = res();
    await connectController.disconnect(reqFor(), r);
    assert.equal(r.statusCode, 403);
    r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.connected, true);
  });

  it('onboard and disconnect are refused under impersonation', async () => {
    for (const fn of ['startConnectOnboarding', 'disconnect']) {
      const r = res();
      await connectController[fn](reqFor({ impersonatedBy: 'admin-9' }), r);
      assert.equal(r.statusCode, 403, fn);
      assert.equal(r.body.code, 'IMPERSONATION_FORBIDDEN');
    }
  });

  it('onboarding returns to the verified tenant host of THIS org', async () => {
    patch(domainService, 'resolveTenantFromRequest', async () => ({ hostname: 'app.agency.com', orgId: 'org-1' }));
    const r = res();
    await connectController.startConnectOnboarding(reqFor(), r);
    assert.equal(S.links[0].return_url, 'https://app.agency.com/settings/billing/connect?done=1');
    assert.equal(S.links[0].refresh_url, 'https://app.agency.com/settings/billing/connect?refresh=1');
  });

  it("another org's tenant host is never used as the return host", async () => {
    patch(domainService, 'resolveTenantFromRequest', async () => ({ hostname: 'app.other.com', orgId: 'org-OTHER' }));
    const r = res();
    await connectController.startConnectOnboarding(reqFor(), r);
    assert.doesNotMatch(S.links[0].return_url, /other\.com/);
  });

  it('status resets the connection when the platform lost access to the account', async () => {
    S.accountErr = Object.assign(new Error('The provided key does not have access to account'), { type: 'StripePermissionError', statusCode: 403 });
    const r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.deepEqual(r.body, { connected: false, reset: true });
    assert.deepEqual(deauth, ['status']);
    assert.equal(S.balanceCalls, 1, 'the platform key was confirmed first');
  });

  // R3-6: a platform key failure is never treated as the agency revoking access.
  it('a rolled or invalid platform key (401) is a 503 and never resets the connection', async () => {
    S.accountErr = Object.assign(new Error('Invalid API Key provided: sk_live_****'), { type: 'StripeAuthenticationError', statusCode: 401 });
    const r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.deepEqual(deauth, []);
  });

  it('a restricted platform key (403 permission error) is a 503 and never resets the connection', async () => {
    S.accountErr = Object.assign(
      new Error("The provided key 'rk_live_x' does not have the required permissions for this endpoint on account 'acct_1'."),
      { type: 'StripePermissionError', statusCode: 403 }
    );
    const r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.deepEqual(deauth, []);
  });

  it('an access error while the platform key itself fails is a 503 and never resets', async () => {
    S.accountErr = Object.assign(new Error('The provided key does not have access to account acct_1'), { code: 'account_invalid', statusCode: 403 });
    S.balanceErr = Object.assign(new Error('Expired API Key provided'), { type: 'StripeAuthenticationError', statusCode: 401 });
    const r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.deepEqual(deauth, []);
  });

  it('onboarding with a bad platform key is a 503 and never resets the connection', async () => {
    S.linkErr = Object.assign(new Error('Invalid API Key provided'), { type: 'StripeAuthenticationError', statusCode: 401 });
    const r = res();
    await connectController.startConnectOnboarding(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.deepEqual(deauth, []);
  });

  it('onboarding resets the connection on a confirmed loss of access', async () => {
    S.linkErr = Object.assign(new Error('Application access may have been revoked.'), { code: 'account_invalid', statusCode: 403 });
    const r = res();
    await connectController.startConnectOnboarding(reqFor(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'CONNECT_RESET');
    assert.deepEqual(deauth, ['onboard']);
  });

  it('a transient status error is a 503 without Stripe internals', async () => {
    S.accountErr = Object.assign(new Error('secret internals'), { statusCode: 500 });
    const r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 503);
    assert.doesNotMatch(r.body.error, /secret/);
  });

  it('disconnect archives the plan prices on the account before unlinking', async () => {
    const r = res();
    await connectController.disconnect(reqFor(), r);
    assert.equal(r.body.success, true);
    assert.deepEqual(S.priceUpdates.map((u) => [u.id, u.o.stripeAccount]), [['price_a', 'acct_1']]);
    assert.equal(orgUpdates[0].stripeConnectAccountId, null);
  });
});

// ─── BIL-6: read and stop during the wind-down grace ────────────

describe('wind-down grace: Connect and plans stay readable and stoppable (BIL-6)', () => {
  let windOrg;
  beforeEach(() => {
    windOrg = { _id: 'org-1', ownerId: 'owner-1', lifecycleStatus: 'winding_down', stripeConnectAccountId: 'acct_1', connectChargesEnabled: true };
    patch(orgMemberController, 'resolveOrgWithAccess', async () => ({ org: windOrg, callerRole: 'owner', accessScope: 'all' }));
    // The platform plan ended: the tier no longer grants SaaS mode.
    patch(brandService, 'isSaasModeEntitled', async () => false);
    patch(Organization, 'findByIdAndUpdate', async () => ({}));
    patch(AgencyPlan, 'updateMany', async () => ({}));
    patch(AgencyPlan, 'find', () => q([]));
    patch(ClientSubscription, 'findOne', async () => null);
    patch(domainService, 'resolveTenantFromRequest', async () => null);
  });
  const reqFor = (body = {}, params = { orgId: 'org-1', planId: PLAN }) => ({ params, headers: {}, user: { userId: 'u1', email: 'o@x.io' }, body, ip: '1.1.1.1' });

  it('Connect status and disconnect work, a new onboarding does not', async () => {
    let r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 200);
    r = res();
    await connectController.disconnect(reqFor(), r);
    assert.equal(r.body.success, true);
    r = res();
    await connectController.startConnectOnboarding(reqFor(), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'UPGRADE_REQUIRED');
  });

  it('plans can be listed and deleted, not created or edited', async () => {
    const planDoc = { _id: PLAN, organizationId: 'org-1', stripePriceId: 'price_1', active: true, deletedAt: null, async save() { return this; } };
    patch(AgencyPlan, 'findOne', async () => planDoc);
    let r = res();
    await agencyPlan.listPlans(reqFor(), r);
    assert.equal(r.statusCode, 200);
    assert.ok(Array.isArray(r.body.plans));
    for (const fn of ['createPlan', 'updatePlan']) {
      r = res();
      await agencyPlan[fn](reqFor({ name: 'X', amount: 100 }), r);
      assert.equal(r.statusCode, 403, fn);
    }
    r = res();
    await agencyPlan.deletePlan(reqFor(), r);
    assert.notEqual(r.statusCode, 403);
  });

  it('an org that is not winding down still needs the entitlement to read', async () => {
    windOrg.lifecycleStatus = 'active';
    const r = res();
    await connectController.getConnectStatus(reqFor(), r);
    assert.equal(r.statusCode, 403);
  });
});
