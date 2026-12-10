/**
 * Client billing for SaaS mode (Stripe Connect client subscriptions). Ships
 * DARK behind saasMode: with no connected accounts there are no client subs,
 * so every function here is a cheap no-op today.
 *
 * CONTRACT C5 (wl-fix/SPEC.md):
 *   cancelForWorkspace(workspaceId, { reason }) -> Promise<{ canceled: boolean, errors: string[] }>
 *   teardownOrg(orgId, { reason })              -> Promise<void>
 *
 * Also the shared helpers the Connect webhook, the Connect controller and the
 * agency console use:
 *   - status mapping (Stripe statuses kept 1:1, D31 / BIL-9),
 *   - current-API field reads (SAAS-8: items.data[0].current_period_end,
 *     invoice.parent.subscription_details.subscription),
 *   - the price snapshot stored on each sub (SAAS-15),
 *   - reconcileWorkspaceLock (moved here from the webhook controller),
 *   - cancel + refund on the connected account (SAAS-7),
 *   - detachWorkspace, the agency's "stop client billing and unlock" action
 *     (SAAS-3 / ISO-5),
 *   - handleAccountDeauthorized (SAAS-10),
 *   - clientLockBlocks, the SAAS-3 access rule permissions.js applies.
 *
 * Emails here go to the AGENCY OWNER about their own client billing. They are
 * platform emails (no orgId, D14), and their copy never names the product.
 */

const stripeService = require('./stripeService');
const ClientSubscription = require('../models/ClientSubscription');
const AgencyPlan = require('../models/AgencyPlan');
const Organization = require('../models/Organization');
const Workspace = require('../models/Workspace');
const auditService = require('./auditService');

// A client subscription grants its workspace access in these statuses.
// past_due is the grace window while Stripe retries (D4 mirrors this).
const ACCESS_STATUSES = ['active', 'trialing', 'past_due'];
// Subs Stripe may still charge or resume. Every cancel path covers all of
// them (a paused sub resumes billing, an incomplete one can still complete,
// an unpaid one keeps its open invoices).
const LIVE_STATUSES = ['active', 'trialing', 'past_due', 'incomplete', 'paused', 'unpaid'];
// Org lifecycle states in which no client workspace may be unlocked.
const FROZEN_LIFECYCLE = ['suspended', 'suspending', 'purging'];

const STRIPE_STATUSES = new Set([
  'trialing', 'active', 'past_due', 'canceled', 'incomplete', 'paused', 'unpaid', 'incomplete_expired',
]);

/** Map a Stripe subscription status to our ClientSubscription enum (1:1). */
function mapStatus(stripeStatus) {
  return STRIPE_STATUSES.has(stripeStatus) ? stripeStatus : 'incomplete';
}

const refId = (ref) => (typeof ref === 'string' ? ref : ref?.id) || null;

/** The subscription's current period end (current API first, legacy shape second). */
function periodEndOf(sub) {
  const item = sub?.items?.data?.[0];
  const ts = item?.current_period_end ?? sub?.current_period_end;
  return typeof ts === 'number' ? new Date(ts * 1000) : null;
}

/** The subscription an invoice belongs to (current API first, legacy second). */
function invoiceSubscriptionId(invoice) {
  return refId(invoice?.parent?.subscription_details?.subscription) || refId(invoice?.subscription);
}

/** Price snapshot from the first subscription item (SAAS-15). {} when absent. */
function priceSnapshot(sub) {
  const item = sub?.items?.data?.[0];
  const price = item?.price;
  if (!price || typeof price !== 'object') return {};
  return {
    priceId: price.id || null,
    unitAmount: typeof price.unit_amount === 'number' ? price.unit_amount : null,
    currency: price.currency ? String(price.currency).toLowerCase() : null,
    interval: price.recurring?.interval || null,
    intervalCount: price.recurring?.interval_count || null,
    quantity: typeof item.quantity === 'number' ? item.quantity : null,
  };
}

/** The price id of the subscription's first item, or null. */
function subscriptionPriceId(sub) {
  return refId(sub?.items?.data?.[0]?.price);
}

function _isGone(err) {
  return err?.code === 'resource_missing' || err?.statusCode === 404;
}

// Stripe answers 400 invalid_request_error when the object is already in the
// end state we want (sub already canceled, charge already refunded).
function _isAlreadyDone(err) {
  const msg = String(err?.message || '').toLowerCase();
  return err?.code === 'charge_already_refunded'
    || (err?.type === 'StripeInvalidRequestError' && /already (been )?(canceled|cancelled|refunded)/.test(msg));
}

/**
 * Stripe refused because the platform lost access to the connected account.
 * Only an EXPLICIT loss-of-access signal counts (R3-6): code account_invalid
 * or Stripe's "does not have access to account" / "application access may
 * have been revoked" message. A StripeAuthenticationError (401: the platform
 * key is invalid, rolled or expired), a StripePermissionError or a bare 403
 * (a restricted platform key) is the PLATFORM failing for every org at once,
 * never one agency revoking access.
 */
function isAccountAccessError(err) {
  if (!err) return false;
  if (err.code === 'account_invalid') return true;
  const msg = String(err.message || '').toLowerCase();
  return /does not have access to account|application access may have been revoked/.test(msg);
}

/**
 * R3-6: confirm a loss of access before a DESTRUCTIVE reset
 * (handleAccountDeauthorized). True only when `err` is an explicit
 * loss-of-access error AND the platform key itself still works (a cheap
 * platform call without Stripe-Account). Never throws: when the platform key
 * check fails the account stays linked, ops are alerted and the caller
 * answers as a transient error.
 */
async function confirmAccountLost(err) {
  if (!isAccountAccessError(err)) return false;
  try {
    await stripeService.stripe.balance.retrieve();
    return true;
  } catch (probeErr) {
    console.error('[clientBilling] platform key check failed, connected account kept linked:', probeErr?.message);
    alertOps('platform_key_check_failed', String(probeErr?.message || 'unknown').slice(0, 300));
    return false;
  }
}

/**
 * Cancel one subscription on a connected account. Resolves 'canceled' or
 * 'gone' (already canceled or missing). THROWS on a transient Stripe error so
 * the caller can retry.
 */
async function cancelStripeSubscription(subscriptionId, account) {
  if (!subscriptionId || !account) return 'gone';
  try {
    await stripeService.stripe.subscriptions.cancel(
      subscriptionId,
      {},
      stripeService.connectedAccountOptions(account)
    );
    return 'canceled';
  } catch (err) {
    if (_isGone(err) || _isAlreadyDone(err)) return 'gone';
    throw err;
  }
}

/**
 * Refund every paid payment of one invoice on a connected account (SAAS-7: a
 * client who paid for a workspace we refuse to bind gets the money back).
 * Resolves the number of refunds made. THROWS on a transient Stripe error.
 */
async function refundInvoice(invoiceId, account) {
  if (!invoiceId || !account) return 0;
  const opts = stripeService.connectedAccountOptions(account);
  let payments;
  try {
    payments = await stripeService.stripe.invoicePayments.list({ invoice: invoiceId, limit: 10 }, opts);
  } catch (err) {
    if (_isGone(err)) return 0;
    throw err;
  }
  let refunded = 0;
  for (const p of payments?.data || []) {
    if (p.status !== 'paid') continue;
    const pi = refId(p.payment?.payment_intent);
    const charge = refId(p.payment?.charge);
    if (!pi && !charge) continue;
    try {
      await stripeService.stripe.refunds.create(pi ? { payment_intent: pi } : { charge }, opts);
      refunded++;
    } catch (err) {
      if (_isGone(err) || _isAlreadyDone(err)) continue;
      throw err;
    }
  }
  return refunded;
}

function _escape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/**
 * Email the agency owner about their client billing. Never throws. Platform
 * branded on purpose (no orgId): this is about the agency's own Stripe account.
 */
async function notifyAgencyOwner(orgId, { subject, paragraphs = [] } = {}) {
  try {
    if (!orgId || !subject) return false;
    const org = await Organization.findById(orgId).select('ownerId name').lean();
    if (!org?.ownerId) return false;
    const User = require('../models/User');
    const owner = await User.findById(org.ownerId).select('email').lean();
    if (!owner?.email) return false;
    const text = paragraphs.join('\n\n');
    const html = `<div style="font-family: Arial, sans-serif; max-width: 560px;">${paragraphs.map((p) => `<p>${_escape(p)}</p>`).join('')}</div>`;
    await require('../utils/emailService').sendEmail({ to: owner.email, subject, html, text });
    return true;
  } catch (err) {
    console.error('[clientBilling] agency owner email failed (non-fatal):', err.message);
    return false;
  }
}

/** Raise an ops alert. Never throws. */
function alertOps(cause, detail) {
  try {
    const opsAlert = require('./opsAlert');
    return Promise.resolve(opsAlert.raise({ key: 'connect.client-billing', cause, detail })).catch(() => null);
  } catch (err) {
    return Promise.resolve(null);
  }
}

/**
 * Recompute a workspace's client-billing lock from the CURRENT state of all of
 * its client subscriptions. Idempotent and order-independent.
 *
 *  - Only subs of the workspace's CURRENT org count (a moved workspace is
 *    never locked or unlocked by its old org's billing, WSP-5).
 *  - Detached subs never count.
 *  - Unlocked when at least one sub grants access (and the org is not frozen).
 *  - Locked only when some sub once granted access (accessGrantedAt) and none
 *    does now. A checkout that never got paid locks nothing (ISO-5).
 *  - A frozen org (suspended / suspending / purging) never unlocks.
 */
async function reconcileWorkspaceLock(workspaceId) {
  if (!workspaceId) return;
  const ws = await Workspace.findById(workspaceId).select('organizationId clientLocked').lean();
  if (!ws) return; // deleted: nothing to lock
  const scope = { workspaceId, organizationId: ws.organizationId };

  let frozen = false;
  if (ws.organizationId) {
    const org = await Organization.findById(ws.organizationId).select('lifecycleStatus').lean();
    frozen = FROZEN_LIFECYCLE.includes(org?.lifecycleStatus);
  }

  const hasAccess = await ClientSubscription.exists({ ...scope, status: { $in: ACCESS_STATUSES } });
  let lock;
  if (hasAccess) {
    lock = frozen;
  } else {
    const everGranted = await ClientSubscription.exists({
      ...scope,
      status: { $nin: [...ACCESS_STATUSES, 'detached'] },
      accessGrantedAt: { $ne: null },
    });
    lock = Boolean(everGranted) || (frozen && Boolean(ws.clientLocked));
  }

  await Workspace.findByIdAndUpdate(
    workspaceId,
    lock
      ? { clientLocked: true, ...(ws.clientLocked ? {} : { clientLockedAt: new Date() }) }
      : { clientLocked: false, clientLockedAt: null }
  );
}

/**
 * SAAS-3 access rule (BE-TEN applies it in permissions.js, lockGuard.js and
 * orgWideManage.js): a client-billing lock blocks ONLY a user whose resolved
 * role in that workspace is 'client'. Owners, admins, editors and viewers keep
 * full access; the caller should flag the request (for example
 * req.workspaceClientLocked = true) so the frontend can show a banner.
 */
function clientLockBlocks(workspace, role) {
  return Boolean(workspace?.clientLocked) && role === 'client';
}

async function _orgAccount(orgId, cache) {
  const key = String(orgId || '');
  if (!key) return null;
  if (cache.has(key)) return cache.get(key);
  const org = await Organization.findById(orgId).select('stripeConnectAccountId').lean();
  const acct = org?.stripeConnectAccountId || null;
  cache.set(key, acct);
  return acct;
}

/**
 * End the billing link of every sub in `subs`: cancel live ones on Stripe and
 * mark every row `nextStatus` with `reason`. A sub whose Stripe cancel fails
 * stays live (so a retry still finds it) and its error is returned.
 */
async function _endSubs(subs, { reason, nextStatus }) {
  const cache = new Map();
  const errors = [];
  let canceled = false;
  for (const cs of subs) {
    const live = LIVE_STATUSES.includes(cs.status);
    if (live && cs.stripeSubscriptionId) {
      const acct = cs.connectedAccountId || (await _orgAccount(cs.organizationId, cache));
      if (!acct) {
        errors.push(`${cs.stripeSubscriptionId}: no connected account`);
        continue;
      }
      try {
        await cancelStripeSubscription(cs.stripeSubscriptionId, acct);
        canceled = true;
      } catch (err) {
        errors.push(`${cs.stripeSubscriptionId}: ${err.message}`);
        continue;
      }
    }
    const set = { status: nextStatus, endedReason: reason, canceledAt: cs.canceledAt || new Date() };
    try {
      await ClientSubscription.updateOne({ _id: cs._id }, { $set: set });
    } catch (err) {
      errors.push(`${cs.stripeSubscriptionId || cs._id}: ${err.message}`);
    }
  }
  return { canceled, errors };
}

/**
 * CONTRACT C5. The workspace is being deleted or moved (D21, D27): cancel its
 * client subscription now on the connected account (no automatic refund),
 * detach every billing row from it so it never locks again, and email the
 * agency owner. Never throws: Stripe failures come back in `errors` (the sub
 * stays live locally and an ops alert is raised) so the caller decides.
 */
async function cancelForWorkspace(workspaceId, { reason = 'workspace_removed' } = {}) {
  const out = { canceled: false, errors: [] };
  if (!workspaceId) return out;
  let subs;
  try {
    subs = await ClientSubscription.find({ workspaceId, status: { $ne: 'detached' } }).lean();
  } catch (err) {
    out.errors.push(err.message);
    alertOps('workspace_cancel_failed', `ws=${workspaceId} ${err.message}`);
    return out;
  }
  if (!subs || !subs.length) return out;

  const liveSubs = subs.filter((s) => LIVE_STATUSES.includes(s.status));
  const { canceled, errors } = await _endSubs(subs, { reason, nextStatus: 'detached' });
  out.canceled = canceled;
  out.errors = errors;

  if (errors.length) {
    console.error(`[clientBilling] cancelForWorkspace ${workspaceId} left ${errors.length} sub(s) live: ${errors.join('; ')}`);
    alertOps('workspace_cancel_failed', `ws=${workspaceId} ${errors.join('; ')}`.slice(0, 300));
  }

  for (const cs of liveSubs) {
    if (errors.some((e) => e.startsWith(`${cs.stripeSubscriptionId}:`))) continue;
    auditService.record({
      organizationId: cs.organizationId,
      actorEmail: 'system',
      action: 'billing.client_subscription_canceled',
      resourceId: cs.stripeSubscriptionId,
      meta: { workspaceId: String(workspaceId), reason },
    });
  }

  if (canceled) {
    const orgId = liveSubs[0]?.organizationId;
    const emails = [...new Set(liveSubs.map((s) => s.clientEmail).filter(Boolean))];
    await notifyAgencyOwner(orgId, {
      subject: 'A client subscription was canceled',
      paragraphs: [
        reason === 'workspace_moved'
          ? 'A client workspace was moved to another organization, so its client subscription was canceled.'
          : 'A client workspace was deleted, so its client subscription was canceled.',
        emails.length ? `Client: ${emails.join(', ')}.` : '',
        'The cancel took effect right away. No refund was issued. You can refund the client from your Stripe dashboard.',
      ].filter(Boolean),
    });
  }
  return out;
}

/**
 * CONTRACT C5. The org is being torn down (D20): cancel every client
 * subscription on its connected account, archive its plan prices and mark its
 * plans deleted. The connected Standard account itself belongs to the agency
 * and is never deleted. Once no client sub is left live, the account is also
 * UNLINKED locally, so a later event from it maps to no org (checkouts are
 * refused, nothing binds). There is no Stripe-side deauthorize: the account
 * was created by accounts.create (no OAuth grant, no client id to revoke),
 * and Stripe does not let a platform delete a live Standard account.
 * Best effort: failures are logged and alerted, never thrown.
 */
async function teardownOrg(orgId, { reason = 'org_teardown' } = {}) {
  if (!orgId) return;
  let subsSettled = false;
  try {
    // A sub of a workspace that moved to another org is not this org's to end
    // (LIFE-4, same rule as orgTeardown's live-sub check). Lazy require: the
    // teardown module requires this one.
    const scope = await require('./orgTeardown').orgScopedFilter(orgId, ClientSubscription);
    const subs = await ClientSubscription.find({ ...scope, status: { $ne: 'detached' } }).lean();
    subsSettled = true;
    if (subs && subs.length) {
      const { errors } = await _endSubs(subs, { reason, nextStatus: 'detached' });
      if (errors.length) {
        subsSettled = false;
        console.error(`[clientBilling] teardownOrg ${orgId}: ${errors.join('; ')}`);
        alertOps('org_teardown_cancel_failed', `org=${orgId} ${errors.join('; ')}`.slice(0, 300));
      }
    }
  } catch (err) {
    console.error(`[clientBilling] teardownOrg ${orgId} subs failed:`, err.message);
    alertOps('org_teardown_cancel_failed', `org=${orgId} ${err.message}`);
  }

  try {
    const org = await Organization.findById(orgId).select('stripeConnectAccountId').lean();
    const plans = await AgencyPlan.find({ organizationId: orgId, deletedAt: null }).lean();
    for (const plan of plans || []) {
      const acct = plan.connectedAccountId || org?.stripeConnectAccountId;
      if (plan.stripePriceId && acct) {
        await stripeService.stripe.prices
          .update(plan.stripePriceId, { active: false }, stripeService.connectedAccountOptions(acct))
          .catch((err) => console.error(`[clientBilling] teardownOrg price archive failed for ${plan.stripePriceId}:`, err.message));
      }
    }
    await AgencyPlan.updateMany({ organizationId: orgId, deletedAt: null }, { $set: { active: false, deletedAt: new Date() } });
  } catch (err) {
    console.error(`[clientBilling] teardownOrg ${orgId} plans failed:`, err.message);
  }

  // Unlink the account only when every sub ended: a retry of a failed cancel
  // falls back to the org's account for rows that never stored one.
  if (subsSettled) {
    try {
      await Organization.findByIdAndUpdate(orgId, {
        stripeConnectAccountId: null,
        connectChargesEnabled: false,
        connectPayoutsEnabled: false,
        connectDetailsSubmitted: false,
      });
    } catch (err) {
      console.error(`[clientBilling] teardownOrg ${orgId} unlink failed:`, err.message);
    }
  }
}

/**
 * Agency action (SAAS-3 / ISO-5): stop client billing on a workspace and lift
 * its client lock. Cancels any live sub on the connected account, marks every
 * billing row detached, and reconciles (which unlocks). The workspace must
 * belong to `orgId`. Returns { found, canceled, errors }.
 */
async function detachWorkspace(workspaceId, { orgId, reason = 'agency_detached' } = {}) {
  const ws = await Workspace.findOne({ _id: workspaceId, organizationId: orgId }).select('_id').lean();
  if (!ws) return { found: false, canceled: false, errors: [] };
  const subs = await ClientSubscription.find({ workspaceId, organizationId: orgId, status: { $ne: 'detached' } }).lean();
  const { canceled, errors } = await _endSubs(subs || [], { reason, nextStatus: 'detached' });
  if (!errors.length) await reconcileWorkspaceLock(workspaceId);
  return { found: true, canceled, errors };
}

/**
 * SAAS-10: the agency removed the platform from its Stripe account (or the
 * platform lost access to it). We can no longer see or cancel its client
 * subscriptions, so: unlink the account, detach every client sub (no client
 * gets locked by billing we cannot observe), deactivate the plans (they must
 * be recreated on a new account), alert ops and tell the owner. Idempotent.
 */
async function handleAccountDeauthorized(org, { source = 'webhook' } = {}) {
  if (!org?._id) return;
  const account = org.stripeConnectAccountId || null;
  await Organization.findByIdAndUpdate(org._id, {
    stripeConnectAccountId: null,
    connectChargesEnabled: false,
    connectPayoutsEnabled: false,
    connectDetailsSubmitted: false,
    connectOnboardedAt: null,
  });
  await AgencyPlan.updateMany({ organizationId: org._id, active: true }, { $set: { active: false } });

  // Detach EVERY billing row of the org (not only live ones): an older
  // canceled row would otherwise keep locking a workspace whose billing we can
  // no longer observe.
  const rows = await ClientSubscription.find({ organizationId: org._id, status: { $ne: 'detached' } }).lean();
  const live = (rows || []).filter((cs) => LIVE_STATUSES.includes(cs.status));
  const workspaceIds = new Set();
  for (const cs of rows || []) {
    await ClientSubscription.updateOne(
      { _id: cs._id },
      { $set: { status: 'detached', endedReason: 'account_deauthorized' } }
    );
    if (cs.workspaceId) workspaceIds.add(String(cs.workspaceId));
  }
  for (const wsId of workspaceIds) await reconcileWorkspaceLock(wsId);

  auditService.record({
    organizationId: org._id,
    actorEmail: 'stripe',
    action: 'billing.connect_deauthorized',
    resourceId: account,
    meta: { source, detachedSubs: live.length },
  });
  alertOps('account_deauthorized', `org=${org._id} acct=${account} subs=${live.length}`);
  if (live.length) {
    await notifyAgencyOwner(org._id, {
      subject: 'Stripe is no longer connected',
      paragraphs: [
        'Your Stripe account is no longer connected, so we cannot see or manage your client subscriptions.',
        `${live.length} client subscription(s) may still be billing in Stripe. Review them in your Stripe dashboard.`,
        'Connect Stripe again in billing settings to sell client plans.',
      ],
    });
  }
}

/**
 * Workspace ids of an org that are client-billed right now (a sub of this org
 * in an access status). For capacity locks (BIL-4 / WSP-6): downgradeService
 * should rank these first in the unlocked set.
 */
async function clientBilledWorkspaceIds(orgId) {
  if (!orgId) return [];
  const ids = await ClientSubscription.distinct('workspaceId', { organizationId: orgId, status: { $in: ACCESS_STATUSES } });
  return (ids || []).map(String);
}

module.exports = {
  // C5
  cancelForWorkspace,
  teardownOrg,
  // shared
  ACCESS_STATUSES,
  LIVE_STATUSES,
  FROZEN_LIFECYCLE,
  mapStatus,
  refId,
  periodEndOf,
  invoiceSubscriptionId,
  priceSnapshot,
  subscriptionPriceId,
  isAccountAccessError,
  confirmAccountLost,
  cancelStripeSubscription,
  refundInvoice,
  notifyAgencyOwner,
  alertOps,
  reconcileWorkspaceLock,
  clientLockBlocks,
  detachWorkspace,
  handleAccountDeauthorized,
  clientBilledWorkspaceIds,
};
