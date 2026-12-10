/**
 * Phase 17 Part C — auto-provisioning on a self-serve client checkout. Updated
 * for wl-fix (D27, SAAS-1/4/7, MEM-6): provisioning runs ONLY for a session
 * backed by our ClientCheckoutIntent with no workspace, and the org is the org
 * that owns event.account (never metadata).
 *
 * Guarantees under test:
 *   - no intent ⇒ nothing provisioned (the old "metadata only" path is gone),
 *   - intent without a workspace ⇒ Workspace + ClientSubscription + client invite,
 *   - idempotent: an already-bound sub is a no-op (just reconcile); a workspace
 *     already tagged with the sub id is reused (no duplicate) on retry,
 *   - {userId,name} collisions suffix the name rather than crashing,
 *   - an account no org owns any more is refused (cancel + refund), not provisioned,
 *   - a failed invite FAILS the delivery (Stripe retries) and the retry finishes
 *     access without a second workspace (intentional change: it used to be
 *     swallowed, which stranded the paying client, MEM-6),
 *   - an existing assigned member gets a direct client grant; a pending client
 *     invite gets the new workspace merged in (never replaced).
 *
 * Models/services monkey-patched; stripe.* patched at runtime on the shared
 * stripeService instance. No DB/network.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const connectWebhook = require('../src/controllers/connectWebhookController');
const stripeService = require('../src/services/stripeService');
const clientBilling = require('../src/services/clientBilling');
const inviteService = require('../src/services/inviteService');
const ClientSubscription = require('../src/models/ClientSubscription');
const ClientCheckoutIntent = require('../src/models/ClientCheckoutIntent');
const AgencyPlan = require('../src/models/AgencyPlan');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Invite = require('../src/models/Invite');
const auditService = require('../src/services/auditService');

const real = {
  retrieve: stripeService.stripe.subscriptions.retrieve,
  cancel: stripeService.stripe.subscriptions.cancel,
  createInvite: inviteService.createInvite,
  csFindOne: ClientSubscription.findOne,
  csFOU: ClientSubscription.findOneAndUpdate,
  csExists: ClientSubscription.exists,
  csUpdateOne: ClientSubscription.updateOne,
  ciFindById: ClientCheckoutIntent.findById,
  ciUpdateOne: ClientCheckoutIntent.updateOne,
  planFindOne: AgencyPlan.findOne,
  orgFindOne: Organization.findOne,
  orgFBI: Organization.findById,
  wsFindOne: Workspace.findOne,
  wsFindById: Workspace.findById,
  wsNext: Workspace.getNextNumber,
  wsCreate: Workspace.create,
  wsFBIU: Workspace.findByIdAndUpdate,
  userFindOne: User.findOne,
  omFindOne: OrgMember.findOne,
  wmUpdateOne: WorkspaceMember.updateOne,
  invFindOne: Invite.findOne,
  invUpdateOne: Invite.updateOne,
  audit: auditService.record,
  alertOps: clientBilling.alertOps,
  notify: clientBilling.notifyAgencyOwner,
  refund: clientBilling.refundInvoice,
};
after(() => {
  stripeService.stripe.subscriptions.retrieve = real.retrieve;
  stripeService.stripe.subscriptions.cancel = real.cancel;
  inviteService.createInvite = real.createInvite;
  ClientSubscription.findOne = real.csFindOne;
  ClientSubscription.findOneAndUpdate = real.csFOU;
  ClientSubscription.exists = real.csExists;
  ClientSubscription.updateOne = real.csUpdateOne;
  ClientCheckoutIntent.findById = real.ciFindById;
  ClientCheckoutIntent.updateOne = real.ciUpdateOne;
  AgencyPlan.findOne = real.planFindOne;
  Organization.findOne = real.orgFindOne;
  Organization.findById = real.orgFBI;
  Workspace.findOne = real.wsFindOne;
  Workspace.findById = real.wsFindById;
  Workspace.getNextNumber = real.wsNext;
  Workspace.create = real.wsCreate;
  Workspace.findByIdAndUpdate = real.wsFBIU;
  User.findOne = real.userFindOne;
  OrgMember.findOne = real.omFindOne;
  WorkspaceMember.updateOne = real.wmUpdateOne;
  Invite.findOne = real.invFindOne;
  Invite.updateOne = real.invUpdateOne;
  auditService.record = real.audit;
  clientBilling.alertOps = real.alertOps;
  clientBilling.notifyAgencyOwner = real.notify;
  clientBilling.refundInvoice = real.refund;
});

const INTENT = '64b000000000000000000002';
const q = (val) => ({ select() { return this; }, sort() { return this; }, lean: async () => val });

let orgDoc, fastBound, wsByProvId, createThrowQueue, inviteThrows, retrievedSub, intent;
let wsCreates, csBinds, inviteCalls, auditCalls, reconcileCalls, cancels, existingUser, existingMember, pendingInvite, wmUpserts, invMerges;

const dupName = () => Object.assign(new Error('E11000 dup key'), { code: 11000, keyPattern: { name: 1 } });

const provSession = (over = {}) => ({
  mode: 'subscription',
  subscription: 'sub_new',
  customer: 'cus_1',
  customer_email: 'client@acme.io',
  customer_details: { name: 'Acme Co', email: 'client@acme.io' },
  metadata: { sr_intent: INTENT, organizationId: 'org1', agencyPlanId: 'plan1', workspaceId: '' },
  ...over,
});

beforeEach(() => {
  orgDoc = { _id: 'org1', ownerId: 'owner1', name: 'Acme Agency', lifecycleStatus: 'active', stripeConnectAccountId: 'acct_1' };
  intent = { _id: INTENT, organizationId: 'org1', workspaceId: null, agencyPlanId: 'plan1', priceId: 'price_1', connectedAccountId: 'acct_1', email: 'client@acme.io', status: 'open' };
  fastBound = null;
  wsByProvId = null;
  createThrowQueue = [];
  inviteThrows = false;
  existingUser = null;
  existingMember = null;
  pendingInvite = null;
  retrievedSub = { status: 'active', customer: 'cus_1', cancel_at_period_end: false, items: { data: [{ current_period_end: 1893456000, price: { id: 'price_1', unit_amount: 4900, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } }, quantity: 1 }] } };
  wsCreates = []; csBinds = []; inviteCalls = []; auditCalls = []; reconcileCalls = []; cancels = []; wmUpserts = []; invMerges = [];

  stripeService.stripe.subscriptions.retrieve = async () => retrievedSub;
  stripeService.stripe.subscriptions.cancel = async (id) => { cancels.push(id); return {}; };
  clientBilling.refundInvoice = async () => 0;
  inviteService.createInvite = async (args) => { inviteCalls.push(args); if (inviteThrows) throw new Error('db down'); };
  ClientSubscription.findOne = () => q(fastBound);
  ClientSubscription.findOneAndUpdate = async (filter, update) => { csBinds.push({ filter, set: update.$set }); fastBound = { workspaceId: update.$set.workspaceId }; return {}; };
  ClientSubscription.exists = async () => true; // reconcile: workspace has access → unlock
  ClientSubscription.updateOne = async () => ({});
  ClientCheckoutIntent.findById = () => q(intent);
  ClientCheckoutIntent.updateOne = async (f, u) => { Object.assign(intent, u.$set); return {}; };
  AgencyPlan.findOne = () => q({ _id: 'plan1', organizationId: 'org1' });
  Organization.findOne = () => q(orgDoc);
  Organization.findById = () => q({ lifecycleStatus: 'active' });
  Workspace.findOne = () => q(wsByProvId);
  Workspace.findById = (id) => q({ _id: id, organizationId: 'org1' });
  Workspace.getNextNumber = async () => 100001;
  Workspace.create = async (doc) => { wsCreates.push(doc); const e = createThrowQueue.shift(); if (e) throw e; const ws = { _id: 'ws_new', ...doc }; wsByProvId = ws; return ws; };
  Workspace.findByIdAndUpdate = async (id) => { reconcileCalls.push(id); return {}; };
  User.findOne = () => q(existingUser);
  OrgMember.findOne = () => q(existingMember);
  WorkspaceMember.updateOne = async (f, u, o) => { wmUpserts.push({ f, u, o }); return {}; };
  Invite.findOne = () => q(pendingInvite);
  Invite.updateOne = async (f, u) => { invMerges.push({ f, u }); return {}; };
  auditService.record = (a) => auditCalls.push(a);
  clientBilling.alertOps = async () => null;
  clientBilling.notifyAgencyOwner = async () => true;
});

describe('auto-provision — no intent', () => {
  it('does NOT provision anything for a session without our intent', async () => {
    await connectWebhook.onCheckoutCompleted(provSession({ metadata: { organizationId: 'org1', agencyPlanId: 'plan1' } }), 'acct_1');
    assert.equal(wsCreates.length, 0);
    assert.equal(csBinds.length, 0);
    assert.equal(inviteCalls.length, 0);
    assert.equal(cancels.length, 0, 'an unrelated sale is never canceled');
  });
});

describe('auto-provision — intent without a workspace', () => {
  it('creates Workspace + ClientSubscription + client invite', async () => {
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');

    assert.equal(wsCreates.length, 1);
    assert.equal(wsCreates[0].userId, 'owner1', 'owned by the agency owner');
    assert.equal(wsCreates[0].organizationId, 'org1');
    assert.equal(wsCreates[0].name, 'Acme Co', 'named from client details');
    assert.equal(wsCreates[0].clientProvisionedSubId, 'sub_new', 'tagged for idempotency');

    assert.equal(csBinds.length, 1);
    assert.equal(csBinds[0].set.workspaceId, 'ws_new');
    assert.equal(csBinds[0].set.status, 'active');
    assert.equal(csBinds[0].set.organizationId, 'org1');
    assert.equal(csBinds[0].set.unitAmount, 4900, 'price snapshot stored');

    assert.equal(inviteCalls.length, 1);
    assert.equal(inviteCalls[0].role, 'client');
    assert.equal(inviteCalls[0].accessScope, 'assigned');
    assert.deepEqual(inviteCalls[0].workspaceIds, ['ws_new']);
    assert.equal(inviteCalls[0].email, 'client@acme.io');
    assert.equal(inviteCalls[0].invitedBy, 'owner1');

    assert.ok(auditCalls.some((a) => a.action === 'billing.client_workspace_provisioned'));
    assert.equal(intent.status, 'completed');
  });

  it('is a no-op when the subscription is already bound (idempotent retry)', async () => {
    fastBound = { workspaceId: 'ws_existing' };
    pendingInvite = { _id: 'inv1', role: 'client', accessScope: 'assigned', workspaceIds: ['ws_existing'], expiresAt: new Date(Date.now() + 1e6) };
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(wsCreates.length, 0, 'no duplicate workspace');
    assert.equal(csBinds.length, 0);
    assert.equal(inviteCalls.length, 0, 'the pending invite already covers it');
    assert.deepEqual(reconcileCalls, ['ws_existing'], 'still reconciles the lock');
  });

  it('reuses a workspace already tagged with the sub id (retry before bind)', async () => {
    wsByProvId = { _id: 'ws_prov' };
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(wsCreates.length, 0, 'reused, not recreated');
    assert.equal(csBinds[0].set.workspaceId, 'ws_prov');
  });

  it('suffixes the name on a {userId,name} collision instead of crashing', async () => {
    createThrowQueue = [dupName()]; // first create clashes, second succeeds
    wsByProvId = null;
    const origFindOne = Workspace.findOne;
    let calls = 0;
    Workspace.findOne = () => q(calls++ < 2 ? null : wsByProvId); // not tagged yet on the first two lookups
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    Workspace.findOne = origFindOne;
    assert.equal(wsCreates.length, 2);
    assert.equal(wsCreates[0].name, 'Acme Co');
    assert.equal(wsCreates[1].name, 'Acme Co (2)');
  });

  it('refuses (cancel, no provisioning) when no org owns the account any more', async () => {
    orgDoc = null;
    await assert.doesNotReject(connectWebhook.onCheckoutCompleted(provSession(), 'acct_1'));
    assert.equal(wsCreates.length, 0);
    assert.equal(csBinds.length, 0);
    assert.deepEqual(cancels, ['sub_new'], 'the paid sub is canceled');
    assert.equal(intent.status, 'refused');
  });

  it('a failed invite fails the delivery; the retry finishes access without a second workspace', async () => {
    inviteThrows = true;
    await assert.rejects(connectWebhook.onCheckoutCompleted(provSession(), 'acct_1'));
    assert.equal(csBinds.length, 1, 'subscription bound before the invite step');
    inviteThrows = false;
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(wsCreates.length, 1, 'no second workspace');
    assert.equal(inviteCalls.length, 2, 'invite retried');
  });

  it('falls back to the email local-part when no client name is present', async () => {
    await connectWebhook.onCheckoutCompleted(
      provSession({ customer_details: { email: 'jane@plumbing.io' }, customer_email: 'jane@plumbing.io' }),
      'acct_1'
    );
    assert.equal(wsCreates[0].name, 'jane');
  });
});

describe('auto-provision — returning clients (MEM-6 / WSP-7)', () => {
  it('an existing assigned member gets a direct client grant, no invite', async () => {
    existingUser = { _id: 'u9', email: 'client@acme.io' };
    existingMember = { accessScope: 'assigned' };
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(inviteCalls.length, 0);
    assert.equal(wmUpserts.length, 1);
    assert.equal(wmUpserts[0].u.$setOnInsert.role, 'client');
    assert.equal(wmUpserts[0].u.$setOnInsert.workspaceId, 'ws_new');
    assert.equal(wmUpserts[0].o.upsert, true);
  });

  it('a pending client invite gets the new workspace merged in (never replaced)', async () => {
    pendingInvite = { _id: 'inv1', role: 'client', accessScope: 'assigned', workspaceIds: ['ws_old'], expiresAt: new Date(Date.now() + 1e6) };
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(inviteCalls.length, 0, 'no replacing invite');
    assert.deepEqual(invMerges[0].u, { $addToSet: { workspaceIds: 'ws_new' } });
  });
});

// ─── integration round: invite delivery (BE-MEM contract, MEM-6, D17) ──

describe('auto-provision — invite delivery', () => {
  let alertCalls, ownerNotices;
  beforeEach(() => {
    alertCalls = [];
    ownerNotices = [];
    clientBilling.alertOps = async (cause, detail) => { alertCalls.push({ cause, detail }); return null; };
    clientBilling.notifyAgencyOwner = async (orgId, msg) => { ownerNotices.push({ orgId, msg }); return true; };
  });

  it('asks inviteService to merge into a pending invite (mergeWorkspaces)', async () => {
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(inviteCalls.length, 1);
    assert.equal(inviteCalls[0].mergeWorkspaces, true);
  });

  it('a pending client invite whose email FAILED is sent again (merged), not just merged silently', async () => {
    pendingInvite = { _id: 'inv1', role: 'client', accessScope: 'assigned', workspaceIds: ['ws_old'], sendFailed: true, expiresAt: new Date(Date.now() + 1e6) };
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(invMerges.length, 0, 'no silent $addToSet on an undelivered invite');
    assert.equal(inviteCalls.length, 1);
    assert.equal(inviteCalls[0].mergeWorkspaces, true);
    assert.deepEqual(inviteCalls[0].workspaceIds, ['ws_new']);
  });

  it('a redelivery re-sends an invite whose first email failed (delivered marker)', async () => {
    fastBound = { workspaceId: 'ws_existing' };
    pendingInvite = { _id: 'inv1', role: 'client', accessScope: 'assigned', workspaceIds: ['ws_existing'], sendFailed: true, expiresAt: new Date(Date.now() + 1e6) };
    await connectWebhook.onCheckoutCompleted(provSession(), 'acct_1');
    assert.equal(wsCreates.length, 0);
    assert.equal(inviteCalls.length, 1, 'the failed send is retried');
  });

  it('a failed send keeps the event processed, alerts ops and tells the owner', async () => {
    inviteService.createInvite = async (args) => { inviteCalls.push(args); return { _id: 'inv9', sendFailed: true, emailSent: false }; };
    await assert.doesNotReject(connectWebhook.onCheckoutCompleted(provSession(), 'acct_1'));
    assert.equal(intent.status, 'completed');
    assert.deepEqual(alertCalls.map((a) => a.cause), ['provision_invite_failed']);
    assert.equal(ownerNotices.length, 1);
    assert.match(ownerNotices[0].msg.paragraphs.join(' '), /resend it from your members settings/);
    const access = auditCalls.find((a) => a.action === 'billing.client_workspace_provisioned');
    assert.equal(access.meta.access, 'invite_send_failed');
  });

  it('an InviteError (invalid address or throttle) never fails the event', async () => {
    for (const [code, status, expect] of [['INVALID_EMAIL', 400, 'invalid_email'], ['INVITE_RATE_LIMITED', 429, 'throttled']]) {
      auditCalls.length = 0;
      alertCalls.length = 0;
      fastBound = null;
      wsByProvId = null;
      intent.status = 'open';
      inviteService.createInvite = async () => { throw new inviteService.InviteError(status, code, 'nope'); };
      await assert.doesNotReject(connectWebhook.onCheckoutCompleted(provSession(), 'acct_1'), code);
      assert.equal(alertCalls[0].cause, 'provision_invite_failed', code);
      assert.match(alertCalls[0].detail, new RegExp(code));
      const access = auditCalls.find((a) => a.action === 'billing.client_workspace_provisioned');
      assert.equal(access.meta.access, expect, code);
    }
    for (const n of ownerNotices) {
      const text = n.msg.paragraphs.join(' ');
      assert.doesNotMatch(text, /[—;]/, 'copy: no em dashes, no semicolons');
      assert.doesNotMatch(text, /SupaRank/);
    }
  });
});
