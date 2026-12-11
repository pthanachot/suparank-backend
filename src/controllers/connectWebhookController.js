/**
 * Connected-account webhook — Phase 16 MONEY CORE.
 *
 * A SEPARATE endpoint from the platform webhook (/api/billing/webhooks). It
 * receives events for agencies' Stripe Connect accounts (Connect Standard),
 * verified with its OWN secret (STRIPE_CONNECT_WEBHOOK_SECRET). Connect events
 * carry `event.account` = the connected account id.
 *
 * Guarantees:
 *  - signature verified (constructEvent) — 400 on failure.
 *  - idempotent via ProcessedWebhookEvent, MARK-AFTER-SUCCESS: an event is
 *    recorded only once its handler completes; a handler throw returns 500
 *    (unrecorded) so Stripe retries. Every handler is independently idempotent
 *    (reconcile-from-state, upsert-by-id), so a concurrent duplicate that
 *    reprocesses is harmless — this avoids the "event permanently lost" hole of
 *    mark-first + delete-on-throw.
 *  - ORDER-RESILIENT LOCKING: workspace access is never toggled by a single
 *    event. After any change we RECONCILE the workspace's `clientLocked` from
 *    the CURRENT state of ALL its client subscriptions, so a stale/redelivered
 *    or out-of-order event can never strand a lock on a workspace that a newer
 *    subscription legitimately owns.
 *  - TRUST (D27, SAAS-1): a checkout binds or provisions ONLY from our own
 *    ClientCheckoutIntent (metadata sr_intent). The org is the org whose
 *    stripeConnectAccountId equals event.account; session metadata is never
 *    trusted. The workspace must be a client-billable workspace of that org
 *    (not its default, no other live sub), the plan must be that org's, and
 *    the paid price must be the intent's price.
 *  - REFUSALS (SAAS-7): a refused paid checkout is canceled and refunded on the
 *    connected account, audited, alerted, and the agency owner is told.
 *  - STALE EVENTS (SAAS-5): subscription.updated re-retrieves the current sub;
 *    a row never leaves canceled / incomplete_expired / detached.
 *  - Later events are honored only from the account the sub is bound to.
 *
 * NO application fee anywhere — money is 100% the agency's (Connect Standard).
 * This path never touches the platform credit system. This lock is SEPARATE
 * from the tier-downgrade `locked` flag (downgradeService owns that).
 */

const { stripe, CONNECT_WEBHOOK_SECRET, connectedAccountOptions } = require('../services/stripeService');
const ProcessedWebhookEvent = require('../models/ProcessedWebhookEvent');
const ClientSubscription = require('../models/ClientSubscription');
const ClientCheckoutIntent = require('../models/ClientCheckoutIntent');
const AgencyPlan = require('../models/AgencyPlan');
const Organization = require('../models/Organization');
const Workspace = require('../models/Workspace');
const auditService = require('../services/auditService');
const inviteService = require('../services/inviteService');
const clientBilling = require('../services/clientBilling');

const {
  ACCESS_STATUSES,
  FROZEN_LIFECYCLE,
  mapStatus,
  refId,
  periodEndOf,
  invoiceSubscriptionId,
  priceSnapshot,
  subscriptionPriceId,
  reconcileWorkspaceLock,
} = clientBilling;

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

// Stripe never brings a sub back from these. A stale event can never move a
// row off them (SAAS-5).
const TERMINAL_STATUSES = ['canceled', 'incomplete_expired'];

const _subId = refId;
const _custId = refId;

/** The org that owns this connected account (the ONLY source of the org, D27). */
async function _orgForAccount(account) {
  if (!account) return null;
  return Organization.findOne({ stripeConnectAccountId: account })
    .select('_id ownerId name lifecycleStatus stripeConnectAccountId')
    .lean();
}

// Owner-facing copy per refusal reason (simple sentences, no product name).
const REFUSAL_COPY = {
  workspace_gone: 'A client paid for a workspace that no longer exists in your organization.',
  workspace_not_billable: 'A client paid for a workspace that cannot be client billed.',
  duplicate: 'A client paid for a workspace that already has a subscription.',
  org_inactive: 'A client paid while your organization is suspended.',
  plan_missing: 'A client paid for a plan that no longer exists.',
  price_mismatch: 'A client paid a price that does not match the plan.',
  account_unlinked: 'A client paid after Stripe was disconnected from your organization.',
};

/**
 * Refuse a checkout we will not bind (SAAS-1, SAAS-6, SAAS-7). Permanent
 * refusals never throw "so Stripe retries" (a retry cannot succeed): the
 * subscription is canceled and its first invoice refunded ON THE ACCOUNT THAT
 * SENT THE EVENT, the refusal is audited, ops are alerted, and the agency
 * owner is told when the refusal is about their own client. A TRANSIENT Stripe
 * error while canceling or refunding does throw (500, Stripe retries, the
 * refusal runs again idempotently).
 */
async function _refuseCheckout({ session, account, subId, reason, orgId = null, intent = null, cancel = true, notifyOwner = false }) {
  console.error(`[connect-webhook] refusing checkout sub=${subId} acct=${account} reason=${reason}`);
  let canceled = 'skipped';
  let refunded = 0;
  if (cancel && account) {
    try {
      canceled = await clientBilling.cancelStripeSubscription(subId, account);
      refunded = await clientBilling.refundInvoice(refId(session.invoice), account);
    } catch (err) {
      if (!clientBilling.isAccountAccessError(err)) throw err;
      canceled = 'no_access';
    }
  }
  if (intent?._id) {
    await ClientCheckoutIntent.updateOne(
      { _id: intent._id },
      { $set: { status: 'refused', refusedReason: reason, stripeSubscriptionId: subId } }
    );
  }
  auditService.record({
    organizationId: orgId,
    actorEmail: 'stripe',
    action: 'billing.client_checkout_refused',
    resourceId: subId,
    meta: { reason, account, canceled, refunded },
  });
  await clientBilling.alertOps(`checkout_${reason}`, `sub=${subId} acct=${account} canceled=${canceled} refunded=${refunded}`);
  if (notifyOwner && orgId) {
    const email = session.customer_email || session.customer_details?.email || intent?.email || '';
    await clientBilling.notifyAgencyOwner(orgId, {
      subject: 'A client checkout could not be completed',
      paragraphs: [
        REFUSAL_COPY[reason] || 'A client checkout could not be completed.',
        email ? `Client: ${email}.` : '',
        canceled === 'no_access'
          ? 'We could not reach your Stripe account. Cancel and refund this subscription in your Stripe dashboard.'
          : 'We canceled the subscription and refunded the payment.',
      ].filter(Boolean),
    });
  }
}

// ─── Event handlers (each idempotent; each reconciles the lock) ────

/**
 * checkout.session.completed. Binds or provisions ONLY from the server-side
 * ClientCheckoutIntent (sr_intent). The org is the org that owns
 * event.account; session metadata is never trusted (SAAS-1 / ISO-4).
 */
async function onCheckoutCompleted(session, account) {
  if (!session || session.mode !== 'subscription') return;
  const subId = _subId(session.subscription);
  if (!subId) return;
  const md = session.metadata || {};
  // Only OUR namespaced key. client_reference_id is never used as the key: an
  // agency may set it on its own unrelated sales, which we must not touch.
  const intentId = typeof md.sr_intent === 'string' ? md.sr_intent : null;

  if (!intentId || !OBJECT_ID_RE.test(intentId)) {
    // No intent: an agency's own unrelated sale on its Stripe account, which
    // we ignore quietly. A session that names ANOTHER org in metadata is an
    // attempt to bind into that org (SAAS-1): record and alert, touch nothing.
    if (typeof md.organizationId === 'string' && OBJECT_ID_RE.test(md.organizationId)) {
      const accountOrg = await _orgForAccount(account);
      if (!accountOrg || String(accountOrg._id) !== md.organizationId) {
        await _refuseCheckout({ session, account, subId, reason: 'metadata_mismatch', orgId: accountOrg?._id || null, cancel: false });
      }
    }
    return;
  }

  const [intent, accountOrg] = await Promise.all([
    ClientCheckoutIntent.findById(intentId).lean(),
    _orgForAccount(account),
  ]);

  if (!intent) {
    return _refuseCheckout({ session, account, subId, reason: 'unknown_intent', orgId: accountOrg?._id || null });
  }
  // The session must come from the account we created it on. A foreign
  // account reusing an intent id is refused WITHOUT touching the intent.
  if (String(intent.connectedAccountId) !== String(account)) {
    return _refuseCheckout({ session, account, subId, reason: 'account_mismatch', orgId: accountOrg?._id || null });
  }
  if (intent.sessionId && session.id && intent.sessionId !== session.id) {
    return _refuseCheckout({ session, account, subId, reason: 'session_mismatch', orgId: accountOrg?._id || null });
  }
  if (md.organizationId && String(md.organizationId) !== String(intent.organizationId)) {
    return _refuseCheckout({ session, account, subId, reason: 'metadata_mismatch', orgId: accountOrg?._id || null });
  }
  if (!accountOrg) {
    // Our session, but the org unlinked this account since (local disconnect).
    return _refuseCheckout({ session, account, subId, reason: 'account_unlinked', orgId: intent.organizationId, intent, notifyOwner: true });
  }
  if (String(accountOrg._id) !== String(intent.organizationId)) {
    return _refuseCheckout({ session, account, subId, reason: 'account_mismatch', orgId: accountOrg._id });
  }
  const org = accountOrg;

  // Idempotent fast path: already bound on an earlier delivery.
  const bound = await ClientSubscription.findOne({ stripeSubscriptionId: subId }).select('workspaceId').lean();
  if (bound?.workspaceId) {
    if (!intent.workspaceId) {
      // Self-serve: finish the access step if an earlier delivery failed it.
      await _ensureClientAccess(org, bound.workspaceId, session.customer_email || session.customer_details?.email || intent.email);
    }
    await reconcileWorkspaceLock(bound.workspaceId);
    await ClientCheckoutIntent.updateOne({ _id: intent._id }, { $set: { status: 'completed', stripeSubscriptionId: subId } });
    return;
  }
  if (intent.status === 'refused') return; // handled on an earlier delivery
  if (intent.status === 'completed' && intent.stripeSubscriptionId && intent.stripeSubscriptionId !== subId) {
    return _refuseCheckout({ session, account, subId, reason: 'duplicate', orgId: org._id, notifyOwner: true });
  }

  if (FROZEN_LIFECYCLE.includes(org.lifecycleStatus)) {
    return _refuseCheckout({ session, account, subId, reason: 'org_inactive', orgId: org._id, intent, notifyOwner: true });
  }
  const plan = await AgencyPlan.findOne({ _id: intent.agencyPlanId, organizationId: org._id }).lean();
  if (!plan) {
    return _refuseCheckout({ session, account, subId, reason: 'plan_missing', orgId: org._id, intent, notifyOwner: true });
  }

  // Authoritative state from the connected account. A failed retrieve THROWS
  // (500, Stripe retries) rather than storing a guessed status.
  const sub = await stripe.subscriptions.retrieve(subId, connectedAccountOptions(account));
  const paidPrice = subscriptionPriceId(sub);
  if (paidPrice && paidPrice !== intent.priceId) {
    return _refuseCheckout({ session, account, subId, reason: 'price_mismatch', orgId: org._id, intent, notifyOwner: true });
  }

  if (intent.workspaceId) {
    // ISO-5: bind only to a client-billable workspace of THIS org.
    const ws = await Workspace.findOne({ _id: intent.workspaceId, organizationId: org._id }).select('_id isDefault').lean();
    if (!ws) {
      return _refuseCheckout({ session, account, subId, reason: 'workspace_gone', orgId: org._id, intent, notifyOwner: true });
    }
    if (ws.isDefault) {
      return _refuseCheckout({ session, account, subId, reason: 'workspace_not_billable', orgId: org._id, intent, notifyOwner: true });
    }
    // SAAS-6: one live subscription per workspace. The newer one is refunded.
    const other = await ClientSubscription.findOne({
      workspaceId: ws._id,
      organizationId: org._id,
      status: { $in: ACCESS_STATUSES },
      stripeSubscriptionId: { $ne: subId },
    }).select('_id').lean();
    if (other) {
      return _refuseCheckout({ session, account, subId, reason: 'duplicate', orgId: org._id, intent, notifyOwner: true });
    }

    const status = await _bindClientSubscription({ session, account, sub, workspaceId: ws._id, subId, org, plan, intent });
    await ClientCheckoutIntent.updateOne({ _id: intent._id }, { $set: { status: 'completed', stripeSubscriptionId: subId } });
    auditService.record({
      organizationId: org._id,
      actorEmail: 'stripe',
      action: 'billing.client_subscription_created',
      resourceId: subId,
      meta: { workspaceId: String(ws._id), agencyPlanId: String(plan._id), status },
    });
    return;
  }

  await _autoProvisionClientWorkspace({ session, account, sub, subId, org, plan, intent });
  await ClientCheckoutIntent.updateOne({ _id: intent._id }, { $set: { status: 'completed', stripeSubscriptionId: subId } });
}

/**
 * Upsert (idempotent, keyed by stripeSubscriptionId) the ClientSubscription
 * for `workspaceId` from the retrieved subscription, then reconcile the lock.
 * Everything comes from the intent, the account's org and Stripe, never from
 * session metadata. Returns the mapped status.
 */
async function _bindClientSubscription({ session, account, sub, workspaceId, subId, org, plan, intent }) {
  const status = mapStatus(sub?.status || 'incomplete');
  await ClientSubscription.findOneAndUpdate(
    { stripeSubscriptionId: subId },
    {
      $set: {
        organizationId: org._id,
        workspaceId,
        agencyPlanId: plan._id,
        stripeCustomerId: _custId(session.customer) || _custId(sub?.customer),
        connectedAccountId: account,
        clientEmail: session.customer_email || session.customer_details?.email || intent?.email || null,
        status,
        currentPeriodEnd: periodEndOf(sub),
        cancelAtPeriodEnd: Boolean(sub?.cancel_at_period_end),
        checkoutIntentId: intent?._id || null,
        ...priceSnapshot(sub),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  if (ACCESS_STATUSES.includes(status)) {
    await ClientSubscription.updateOne(
      { stripeSubscriptionId: subId, accessGrantedAt: null },
      { $set: { accessGrantedAt: new Date() } }
    );
  }
  await reconcileWorkspaceLock(workspaceId);
  return status;
}

// ─── Phase 17 auto-provisioning (self-serve client checkout, ships DARK) ──

/** Derive a friendly workspace name from the checkout's client details. */
function _provisionWorkspaceName(session) {
  const name = session.customer_details?.name?.trim();
  if (name) return name.slice(0, 50);
  const email = session.customer_email || session.customer_details?.email || '';
  const local = email.split('@')[0];
  return (local || 'Client workspace').slice(0, 50);
}

/**
 * Create (or idempotently reuse) the workspace for a self-serve client checkout.
 * Tagged with clientProvisionedSubId (sparse-unique) so a redelivery / concurrent
 * delivery reuses the same workspace rather than leaking a duplicate. Handles the
 * {userId,name} unique index by suffixing the name, and workspaceNumber races by
 * retrying with a fresh number.
 */
async function _provisionWorkspace(org, baseName, stripeSubscriptionId) {
  const existing = await Workspace.findOne({ clientProvisionedSubId: stripeSubscriptionId }).lean();
  if (existing) return existing;

  let suffix = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const name = (suffix === 0 ? baseName : `${baseName} (${suffix + 1})`).slice(0, 50);
    try {
      const workspaceNumber = await Workspace.getNextNumber();
      return await Workspace.create({
        workspaceNumber,
        name,
        userId: org.ownerId,
        organizationId: org._id,
        color: '#6366F1',
        clientProvisionedSubId: stripeSubscriptionId,
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
      // A concurrent delivery may have just provisioned it — reuse the winner.
      const raced = await Workspace.findOne({ clientProvisionedSubId: stripeSubscriptionId }).lean();
      if (raced) return raced;
      // Otherwise a {userId,name} or workspaceNumber collision. ALWAYS advance the
      // name to guarantee forward progress — we don't depend on err.keyPattern
      // being populated (some driver/wrapper error shapes omit it, which would
      // otherwise spin 12× on the same name → throw → 500 → Stripe retry storm →
      // stranded paid client). A workspaceNumber race just gets a fresh number
      // next iteration anyway, so an extra suffix in that rare case is harmless.
      suffix++;
    }
  }
  throw new Error(`auto-provision: exhausted workspace creation retries for sub ${stripeSubscriptionId}`);
}

/**
 * Give the paying client access to a provisioned workspace. Idempotent, so it
 * also runs on a redelivery (MEM-6 / WSP-7):
 *  - the org owner or an org-wide member already sees every workspace,
 *  - an existing assigned member gets a 'client' grant directly ($setOnInsert,
 *    never changing an existing grant's role),
 *  - a pending 'client' invite whose email went out gets this workspace
 *    merged in (never replaced, so the client keeps the workspaces it already
 *    paid for),
 *  - a pending 'client' invite whose email FAILED (Invite.sendFailed, the
 *    delivered marker) is sent again with this workspace merged in, so a
 *    redelivered event finishes a send that failed the first time,
 *  - anyone else gets a new 'client' invite (mergeWorkspaces, MEM-6).
 * A refused invite (invalid address, D17 throttle) or a failed send never
 * fails the event: the row is kept for Resend, ops are alerted and the
 * agency owner is told. THROWS on a database error (500, Stripe retries,
 * this runs again).
 */
async function _ensureClientAccess(org, workspaceId, rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email || !workspaceId) return 'no_email';
  const User = require('../models/User');
  const OrgMember = require('../models/OrgMember');
  const WorkspaceMember = require('../models/WorkspaceMember');
  const Invite = require('../models/Invite');

  const user = await User.findOne({ email }).select('_id email').lean();
  if (user) {
    if (String(org.ownerId) === String(user._id)) return 'owner';
    const member = await OrgMember.findOne({ organizationId: org._id, userId: user._id }).select('accessScope').lean();
    if (member?.accessScope === 'all') return 'org_wide';
    if (member) {
      await WorkspaceMember.updateOne(
        { workspaceId, userId: user._id },
        {
          $setOnInsert: {
            workspaceId,
            userId: user._id,
            organizationId: org._id,
            email: user.email,
            role: 'client',
            status: 'active',
            invitedBy: org.ownerId,
          },
        },
        { upsert: true }
      );
      return 'granted';
    }
  }

  const pending = await Invite.findOne({ organizationId: org._id, email }).lean();
  if (pending && (!pending.expiresAt || new Date(pending.expiresAt) > new Date())) {
    if (pending.role === 'client' && pending.accessScope === 'assigned') {
      if (!pending.sendFailed) {
        await Invite.updateOne({ _id: pending._id }, { $addToSet: { workspaceIds: workspaceId } });
        return 'merged';
      }
      // The earlier email never arrived: send it again (new token, merged).
      return _sendClientInvite(org, workspaceId, email);
    }
    // A different pending invite (for example as an editor). Do not replace
    // it: the agency decides. Ops and the owner are told.
    await clientBilling.alertOps('provision_invite_conflict', `org=${org._id} ws=${workspaceId}`);
    await clientBilling.notifyAgencyOwner(org._id, {
      subject: 'A new client needs access',
      paragraphs: [
        `A client paid and a new workspace was created for ${email}.`,
        'This person already has a pending invite with another role, so no client invite was sent.',
        'Give them access to the new workspace from your members settings.',
      ],
    });
    return 'conflict';
  }

  return _sendClientInvite(org, workspaceId, email);
}

/** Tell ops and the agency owner that a paying client got no working invite. */
async function _inviteProblem(org, workspaceId, email, cause, line) {
  await clientBilling.alertOps('provision_invite_failed', `org=${org._id} ws=${workspaceId} cause=${cause}`);
  await clientBilling.notifyAgencyOwner(org._id, {
    subject: 'A new client needs access',
    paragraphs: [
      `A client paid and a new workspace was created for ${email}.`,
      line,
      'Give them access to the new workspace from your members settings.',
    ],
  });
}

/**
 * Create (or re-send) the client invite through inviteService (D17 rules).
 * InviteError and a failed send are reported, never thrown: retrying the
 * event cannot fix an invalid address and the throttle outlasts Stripe's
 * quick retries. Other errors (database) throw so Stripe retries.
 */
async function _sendClientInvite(org, workspaceId, email) {
  let invite;
  try {
    invite = await inviteService.createInvite({
      org,
      email,
      role: 'client',
      accessScope: 'assigned',
      workspaceIds: [workspaceId],
      invitedBy: org.ownerId,
      inviterName: org.name,
      mergeWorkspaces: true,
    });
  } catch (err) {
    if (!(err instanceof inviteService.InviteError)) throw err;
    console.error(`[connect-webhook] client invite refused for org ${org._id}: ${err.code}`);
    await _inviteProblem(
      org, workspaceId, email, err.code,
      err.code === 'INVALID_EMAIL'
        ? 'The checkout email is not a valid address, so no invite was sent.'
        : 'Too many invites were sent today, so no invite was sent.'
    );
    return err.code === 'INVALID_EMAIL' ? 'invalid_email' : 'throttled';
  }
  if (invite?.sendFailed) {
    await _inviteProblem(org, workspaceId, email, 'send_failed', 'The invite email could not be sent. You can resend it from your members settings.');
    return 'invite_send_failed';
  }
  return 'invited';
}

/**
 * Self-serve checkout (intent without a workspace): provision a Workspace,
 * bind the ClientSubscription and give the client access. Idempotent: the
 * workspace is keyed by clientProvisionedSubId and the sub by
 * stripeSubscriptionId. Capacity (maxWorkspaces) was checked before the
 * session was created; a paid client is never stranded here.
 */
async function _autoProvisionClientWorkspace({ session, account, sub, subId, org, plan, intent }) {
  const workspace = await _provisionWorkspace(org, _provisionWorkspaceName(session), subId);
  const status = await _bindClientSubscription({ session, account, sub, workspaceId: workspace._id, subId, org, plan, intent });

  const clientEmail = session.customer_email || session.customer_details?.email || intent?.email || null;
  const access = await _ensureClientAccess(org, workspace._id, clientEmail);

  auditService.record({
    organizationId: org._id,
    actorEmail: 'stripe',
    action: 'billing.client_workspace_provisioned',
    resourceId: subId,
    meta: { workspaceId: String(workspace._id), clientEmail, status, access },
  });
}

/** Ignore (and alert on) an event for a sub bound to a different account. */
function _accountMismatch(cs, account, subId) {
  if (account && cs.connectedAccountId && String(cs.connectedAccountId) !== String(account)) {
    console.error(`[connect-webhook] event for sub ${subId} came from ${account}, bound to ${cs.connectedAccountId}: ignored`);
    clientBilling.alertOps('event_account_mismatch', `sub=${subId} acct=${account}`);
    return true;
  }
  return false;
}

/**
 * customer.subscription.updated. The payload can be stale (a retried old
 * event): we re-retrieve the CURRENT subscription and store that (SAAS-5).
 * A row never leaves a Stripe-terminal status (canceled, incomplete_expired)
 * and a detached row keeps 'detached'; both rules are atomic filters.
 */
async function onSubscriptionUpdated(sub, account) {
  const cs = await ClientSubscription.findOne({ stripeSubscriptionId: sub.id }).lean();
  if (!cs) return; // not ours yet: checkout.session.completed creates it
  if (_accountMismatch(cs, account, sub.id)) return;

  let fresh = sub;
  try {
    fresh = await stripe.subscriptions.retrieve(sub.id, connectedAccountOptions(cs.connectedAccountId || account));
  } catch (err) {
    if (err?.code === 'resource_missing' || err?.statusCode === 404) {
      fresh = { ...sub, status: 'canceled' };
    } else if (clientBilling.isAccountAccessError(err)) {
      fresh = sub; // we lost access: the payload is the best we have
    } else {
      throw err; // transient: 500, Stripe retries
    }
  }

  const status = mapStatus(fresh?.status);
  const snapshot = {
    cancelAtPeriodEnd: Boolean(fresh?.cancel_at_period_end),
    ...priceSnapshot(fresh),
  };
  const periodEnd = periodEndOf(fresh);
  if (periodEnd) snapshot.currentPeriodEnd = periodEnd;
  // Legacy rows bound before accessGrantedAt existed: an access status now or
  // before means the sub did grant access.
  if (!cs.accessGrantedAt && (ACCESS_STATUSES.includes(status) || ACCESS_STATUSES.includes(cs.status))) {
    snapshot.accessGrantedAt = new Date();
  }
  await ClientSubscription.updateOne({ _id: cs._id }, { $set: snapshot });

  const statusSet = { status };
  if (TERMINAL_STATUSES.includes(status)) statusSet.canceledAt = cs.canceledAt || new Date();
  await ClientSubscription.updateOne(
    { _id: cs._id, status: { $nin: ['detached', ...TERMINAL_STATUSES] } },
    { $set: statusSet }
  );
  await reconcileWorkspaceLock(cs.workspaceId);
}

async function onSubscriptionDeleted(sub, account) {
  const cs = await ClientSubscription.findOne({ stripeSubscriptionId: sub.id }).lean();
  if (!cs) return;
  if (_accountMismatch(cs, account, sub.id)) return;
  // Stripe deletion is final. A detached row stays detached.
  await ClientSubscription.updateOne(
    { _id: cs._id, status: { $ne: 'detached' } },
    { $set: { status: 'canceled', canceledAt: cs.canceledAt || new Date() } }
  );
  await reconcileWorkspaceLock(cs.workspaceId);

  auditService.record({
    organizationId: cs.organizationId,
    actorEmail: 'stripe',
    action: 'billing.client_subscription_canceled',
    resourceId: sub.id,
    meta: { workspaceId: cs.workspaceId },
  });
}

// Invoice events do NOT mutate `status` (customer.subscription.updated is the
// status authority, which is what makes a stale or redelivered invoice event
// harmless). They only reconcile the lock and audit.
async function onPaymentFailed(invoice, account) {
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return;
  const cs = await ClientSubscription.findOne({ stripeSubscriptionId: subId }).select('workspaceId organizationId connectedAccountId').lean();
  if (!cs) return;
  if (_accountMismatch(cs, account, subId)) return;
  await reconcileWorkspaceLock(cs.workspaceId);
  if (!invoice.next_payment_attempt) {
    // Stripe has exhausted retries; the subscription moves to canceled or
    // unpaid through subscription.updated, which locks. Audit the event.
    auditService.record({
      organizationId: cs.organizationId,
      actorEmail: 'stripe',
      action: 'billing.client_payment_failed',
      resourceId: subId,
      meta: { workspaceId: cs.workspaceId, retriesExhausted: true },
    });
  }
}

async function onPaymentSucceeded(invoice, account) {
  if ((invoice.amount_paid || 0) <= 0) return; // skip $0 / trial invoices
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return;
  const cs = await ClientSubscription.findOne({ stripeSubscriptionId: subId }).select('workspaceId connectedAccountId').lean();
  if (!cs) return;
  if (_accountMismatch(cs, account, subId)) return;
  await reconcileWorkspaceLock(cs.workspaceId);
}

async function onAccountUpdated(acct, account) {
  if (account && acct?.id && acct.id !== account) return;
  const org = await Organization.findOne({ stripeConnectAccountId: acct.id });
  if (!org) return;
  org.connectChargesEnabled = Boolean(acct.charges_enabled);
  org.connectPayoutsEnabled = Boolean(acct.payouts_enabled);
  org.connectDetailsSubmitted = Boolean(acct.details_submitted);
  if (acct.charges_enabled && !org.connectOnboardedAt) {
    org.connectOnboardedAt = new Date();
  }
  await org.save();
}

/**
 * account.application.deauthorized (SAAS-10). data.object is the Application
 * (ca_...), so the org comes from event.account.
 */
async function onApplicationDeauthorized(account) {
  const org = await _orgForAccount(account);
  if (!org) return;
  await clientBilling.handleAccountDeauthorized(org, { source: 'webhook' });
}

// ─── Entry point ──────────────────────────────────────────────────

async function _dispatch(event, account) {
  const obj = event.data?.object;
  switch (event.type) {
    case 'checkout.session.completed':
      return onCheckoutCompleted(obj, account);
    case 'customer.subscription.updated':
      return onSubscriptionUpdated(obj, account);
    case 'customer.subscription.deleted':
      return onSubscriptionDeleted(obj, account);
    case 'invoice.payment_failed':
      return onPaymentFailed(obj, account);
    case 'invoice.payment_succeeded':
      return onPaymentSucceeded(obj, account);
    case 'account.updated':
      return onAccountUpdated(obj, account);
    case 'account.application.deauthorized':
      return onApplicationDeauthorized(account);
    default:
      console.log(`[connect-webhook] unhandled event type: ${event.type}`);
  }
}

async function handleConnectWebhook(req, res) {
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      CONNECT_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('[connect-webhook] signature verification failed:', err.message);
    return res.status(400).json({ error: 'Invalid signature' });
  }

  const account = event.account || null;

  // Dedup fast-path: skip an event already fully processed. (Handlers are
  // idempotent, so a concurrent duplicate that slips past this reprocesses
  // harmlessly.)
  const seen = await ProcessedWebhookEvent.findOne({ eventId: event.id }).select('_id').lean();
  if (seen) {
    return res.json({ received: true, duplicate: true });
  }

  try {
    await _dispatch(event, account);
  } catch (err) {
    console.error(`[connect-webhook] handler error for ${event.type}:`, err.message);
    if (err?.name === 'ValidationError' || err?.name === 'CastError') {
      // Permanent: a retry fails the same way. Acknowledge and alert instead
      // of three days of 500s (BIL-9).
      await clientBilling.alertOps('event_invalid', `${event.type} ${event.id}: ${err.message}`.slice(0, 300));
    } else {
      // NOT recorded as processed → Stripe retries and reprocesses idempotently.
      return res.status(500).json({ error: 'processing error' });
    }
  }

  // Record only AFTER a clean handle. markProcessed swallows a concurrent
  // duplicate's 11000, so this is safe under a rare same-id race.
  try {
    await ProcessedWebhookEvent.markProcessed(event.id, event.type, account);
  } catch (err) {
    console.error('[connect-webhook] failed to record processed event:', err.message);
  }
  return res.json({ received: true });
}

module.exports = {
  handleConnectWebhook,
  onCheckoutCompleted,
  onSubscriptionUpdated,
  onSubscriptionDeleted,
  onPaymentFailed,
  onPaymentSucceeded,
  onAccountUpdated,
  onApplicationDeauthorized,
  reconcileWorkspaceLock,
  mapStatus,
};
