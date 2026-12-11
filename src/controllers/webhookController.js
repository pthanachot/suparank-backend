const Stripe = require('stripe');
const STRIPE_API_VERSION = require('../config/stripeApiVersion');
const User = require('../models/User');
const Organization = require('../models/Organization');
const Subscription = require('../models/Subscription');
const UsageTracker = require('../models/UsageTracker');
const CreditTransaction = require('../models/CreditTransaction');
const ProcessedWebhookEvent = require('../models/ProcessedWebhookEvent');
const { invalidateOrgEntitlement, getOrgTierConfig, getTierConfig, LIVE_STATUSES, TERMINAL_STATUSES } = require('../services/tierService');
const { applyLocksForOrg } = require('../services/downgradeService');
const lifecycleService = require('../services/lifecycleService');
const creditService = require('../services/creditService');
const trackerScheduleService = require('../services/trackerScheduleService');
const { getPlanFromPriceId, EXTRA_SEAT_PRICE_SET } = require('../config/stripePrices');
const { appUrl } = require('../config/appUrl');
const { getPackById } = require('../config/creditPacks');
const { applyCustomTemplate } = require('./emailPortalController');
const { sendEmail } = require('../utils/emailService');
const { getSettings } = require('../services/systemSettingsService');
const auditService = require('../services/auditService');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION });

// Convert Stripe Unix timestamps (seconds) to Date objects
function parseStripeDate(ts) {
  if (!ts) return undefined;
  const date = new Date(typeof ts === 'number' && ts < 1e12 ? ts * 1000 : ts);
  return isNaN(date.getTime()) ? undefined : date;
}

// Human-readable plan name from a planId like "standard-monthly"
function formatPlanName(planId) {
  if (!planId) return 'Your Plan';
  return planId.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatEmailDate(d) {
  if (!d) return 'N/A';
  return new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// The subscription line item: the item whose price maps to a plan. A seat
// add-on item can sit first in items.data after a plan swap (BIL-10), so
// items.data[0] is not reliable once seats are sold.
function planItem(stripeSub) {
  const items = stripeSub?.items?.data || [];
  return items.find((it) => getPlanFromPriceId(it?.price?.id)) || items[0];
}

// Stripe event time as a Date, or null when the event carries none.
function eventTime(event) {
  return typeof event?.created === 'number' ? new Date(event.created * 1000) : null;
}

// D31 ordering: true when this event is older than the last one applied.
function isStaleEvent(sub, event) {
  const at = eventTime(event);
  return Boolean(at && sub?.lastStripeEventAt && at < new Date(sub.lastStripeEventAt));
}

function markEventApplied(sub, event) {
  const at = eventTime(event);
  if (!at) return;
  if (!sub.lastStripeEventAt || at > new Date(sub.lastStripeEventAt)) sub.lastStripeEventAt = at;
}

// Basil and later API versions moved invoice.subscription under
// parent.subscription_details (BIL-8). Read both.
function invoiceSubscriptionId(invoice) {
  const raw = invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription;
  if (!raw) return null;
  return typeof raw === 'string' ? raw : raw.id || null;
}

// Ops alert for billing states a human must look at. Logged loudly and kept in
// the org's audit trail. Never throws.
function billingAlert(organizationId, kind, meta) {
  console.error(`[billing-alert] ${kind} org=${organizationId || 'unknown'}`, meta);
  if (!organizationId) return;
  try {
    auditService.record({
      organizationId,
      userId: null,
      actorEmail: 'stripe',
      action: 'billing.alert',
      resource: 'billing',
      meta: { kind, ...meta },
    });
  } catch { /* audit must never break the webhook */ }
}

// Send a triggerable-template email to the org owner. Never throws —
// email failure must not break webhook processing. Respects the owner's
// emailNotifications preference and skips if template resolution fails.
//
// D14 / BIL-13: these are SupaRank's own emails about the owner's SupaRank
// plan (payment confirmed, payment failed, subscription canceled). They are
// always platform-branded and sent from the platform sender: no orgId goes to
// applyCustomTemplate or sendEmail, so an agency brand or sender never
// carries SupaRank's receipts and dunning.
async function notifyOrgOwner(organizationId, triggerId, data) {
  try {
    if (getSettings().emailNotificationsEnabled === false) return;
    const org = await Organization.findById(organizationId).lean();
    const owner = org?.ownerId ? await User.findById(org.ownerId).lean() : null;
    if (!owner?.email || owner.preferences?.emailNotifications === false) return;

    const emailOptions = {
      to: owner.email,
      data: { userName: owner.profile?.name || 'there', ...data },
    };
    await applyCustomTemplate(triggerId, emailOptions, null);
    if (!emailOptions.subject) return;
    await sendEmail(emailOptions);
    console.log(`[email] ${triggerId} email sent to ${owner.email} for org=${organizationId}`);
  } catch (err) {
    console.error(`[email] Failed to send ${triggerId} email for org=${organizationId}:`, err.message);
  }
}

/**
 * D19: the scheduled account deletion could not finish at the period end
 * because the user still owns an org that other people use. Platform email
 * (the user owns an org, so D14 resolves to the platform brand). Never throws.
 */
async function notifyDeletionBlocked(owner, orgs) {
  try {
    if (!owner?.email) return;
    const { htmlEscape } = require('../utils/htmlEscape');
    const names = orgs.map((o) => o?.name).filter(Boolean).slice(0, 5);
    const list = names.length
      ? `<ul style="color: #555;">${names.map((n) => `<li>${htmlEscape(n)}</li>`).join('')}</ul>`
      : '';
    await sendEmail({
      to: owner.email,
      subject: 'We could not delete your account',
      html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
            <h2 style="color: #111; margin-bottom: 16px;">Your account was not deleted</h2>
            <p style="color: #555;">Your plan has ended. Your account is still scheduled for deletion.</p>
            <p style="color: #555;">You own an organization that other people still use.</p>
            ${list}
            <p style="color: #555;">Transfer ownership or remove its members. Then delete your account again from Settings.</p>
            <p style="color: #555;">To keep your account, cancel the deletion under Settings, Security.</p>
            <p style="color: #555;"><a href="${appUrl()}/settings">Open Settings</a></p>
          </div>
        `,
    });
  } catch (err) {
    console.error(`[auto-delete] blocked-deletion notice failed for user=${owner?._id}:`, err.message);
  }
}

// ─── WEBHOOK HANDLER ──────────────────────────────────────────

const handleWebhook = async (req, res) => {
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body, // raw body
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }

  // D31 idempotency: an event already processed is acknowledged and skipped.
  // Recorded only AFTER its handler succeeds (mark-after-success, like the
  // Connect webhook): a handler throw answers 500 unrecorded so Stripe retries.
  const eventId = typeof event?.id === 'string' && event.id ? event.id : null;
  if (eventId) {
    try {
      const seen = await ProcessedWebhookEvent.findOne({ eventId }).select('_id').lean();
      if (seen) return res.json({ received: true, duplicate: true });
    } catch (err) {
      // A failed lookup must not drop the event: every handler below is
      // idempotent on its own (upserts by id, ordering guard, deduped history).
      console.error('[webhook] processed-event lookup failed:', err.message);
    }
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutCompleted(event.data.object, event);
        break;

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await handleSubscriptionUpdated(event.data.object, event);
        break;

      case 'customer.subscription.deleted':
        await handleSubscriptionDeleted(event.data.object, event);
        break;

      case 'invoice.payment_succeeded':
        await handlePaymentSucceeded(event.data.object, event);
        break;

      case 'invoice.payment_failed':
        await handlePaymentFailed(event.data.object, event);
        break;

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }
  } catch (error) {
    // A ValidationError is permanent: retrying the same payload fails the
    // same way for 3 days. Acknowledge it and raise an ops alert instead.
    if (error?.name === 'ValidationError') {
      billingAlert(error.organizationId || null, 'webhook_validation_error', {
        eventId, type: event.type, message: error.message,
      });
      await recordProcessed(eventId, event.type);
      return res.json({ received: true, error: 'validation' });
    }
    console.error(`Webhook handler error for ${event.type}:`, error);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }

  await recordProcessed(eventId, event.type);
  res.json({ received: true });
};

async function recordProcessed(eventId, type) {
  if (!eventId) return;
  try {
    await ProcessedWebhookEvent.markProcessed(eventId, type, null);
  } catch (err) {
    // Not fatal: a redelivery reprocesses idempotently.
    console.error('[webhook] failed to record processed event:', err.message);
  }
}

// ─── HELPERS ─────────────────────────────────────────────────

/**
 * Resolve organizationId from session/subscription metadata.
 * Handles both new (organizationId in metadata) and legacy (userId only) checkouts.
 */
async function resolveOrgId(metadata) {
  // New flow: organizationId directly in metadata
  if (metadata?.organizationId) {
    return metadata.organizationId;
  }

  // Legacy fallback: find user's personal org
  if (metadata?.userId) {
    const personalOrg = await Organization.findOne({
      ownerId: metadata.userId,
      isPersonal: true,
    }).lean();

    if (personalOrg) {
      console.warn(`Legacy checkout: resolved org from user's personal org. userId=${metadata.userId} orgId=${personalOrg._id}`);
      return personalOrg._id.toString();
    }
  }

  return null;
}

// ─── EVENT HANDLERS ───────────────────────────────────────────

async function handleCheckoutCompleted(session, event = null) {
  // One-time credit-pack purchase. Branch EARLY and return — this fulfillment
  // path is entirely separate from the subscription path below and must never
  // fall through into subscription logic (no Subscription upsert, no plan credits).
  if (session.mode === 'payment' && session.metadata?.creditPackId) {
    return fulfillCreditPackPurchase(session);
  }

  if (session.mode !== 'subscription') return;

  const organizationId = await resolveOrgId(session.metadata);
  const userId = session.metadata?.userId;

  if (!organizationId) {
    console.error('Checkout completed but could not resolve organizationId. metadata:', session.metadata);
    return;
  }

  const subscriptionId = session.subscription;
  const customerId = session.customer;

  // Store stripeCustomerId on user (backward compat)
  if (userId) {
    await User.findByIdAndUpdate(userId, { stripeCustomerId: customerId });
  }

  // Fetch full subscription from Stripe
  const stripeSub = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['default_payment_method'],
  });

  const subItem = planItem(stripeSub);
  const priceId = subItem?.price?.id;
  const planId = getPlanFromPriceId(priceId);

  if (!planId) {
    console.error('Unknown price ID from checkout:', priceId);
    return;
  }

  const paymentMethod = stripeSub.default_payment_method;

  // BIL-2: never silently replace a different subscription that is still
  // live in Stripe. Checkout refuses a second subscription (SUBSCRIPTION_EXISTS),
  // so reaching this means a race or a session made outside the app. The new,
  // paid subscription is tracked; the old one is flagged for a human, who
  // decides about cancelling or refunding it.
  const existing = await Subscription.findOne({ organizationId }).select('stripeSubscriptionId status').lean();
  if (existing?.stripeSubscriptionId && existing.stripeSubscriptionId !== subscriptionId
      && LIVE_STATUSES.includes(existing.status)) {
    billingAlert(organizationId, 'duplicate_live_subscription', {
      tracked: existing.stripeSubscriptionId,
      trackedStatus: existing.status,
      replacedBy: subscriptionId,
    });
  }

  const checkoutStatus = stripeSub.status;
  const pastDueFields = checkoutStatus === 'past_due'
    ? { pastDueSince: new Date() }
    : { pastDueSince: null };
  // D31 / R3-4: the ordering mark compares customer.subscription.* events of
  // the tracked subscription only. Checkout reads live state, so it never
  // advances the mark (a later-processed, earlier subscription event would be
  // skipped with its side effects). It resets the mark when the row switches
  // to a new subscription.
  const switching = Boolean(existing?.stripeSubscriptionId && existing.stripeSubscriptionId !== subscriptionId);
  const orderingUpdate = switching ? { lastStripeEventAt: null } : null;

  await Subscription.findOneAndUpdate(
    { organizationId },
    {
      $set: {
        organizationId,
        userId: userId || undefined,
        stripeCustomerId: customerId,
        stripeSubscriptionId: subscriptionId,
        planId,
        status: checkoutStatus,
        ...pastDueFields,
        ...(orderingUpdate || {}),
        currentPeriodStart: parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start),
        currentPeriodEnd: parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end),
        cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
        defaultPaymentMethod: paymentMethod?.card
          ? {
              brand: paymentMethod.card.brand,
              last4: paymentMethod.card.last4,
              expMonth: paymentMethod.card.exp_month,
              expYear: paymentMethod.card.exp_year,
            }
          : undefined,
      },
    },
    { upsert: true, new: true }
  );

  // The tier may have changed: tier, host -> entitlement and brand caches go
  // together, so a tenant host follows the new plan at once (D5).
  invalidateOrgEntitlement(organizationId);
  // Re-evaluate resource locks for the new tier (unlocks on upgrade)
  applyLocksForOrg(organizationId).catch((err) =>
    console.error(`[downgradeService] checkout lock error for org=${organizationId}:`, err.message)
  );
  // R3-4: re-arm trackers the Free scan gate unscheduled as soon as the paid
  // plan is active, whatever order the subscription events arrive in.
  // Idempotent and fire-and-forget, like the subscription.updated path.
  if (checkoutStatus === 'active' || checkoutStatus === 'trialing') {
    trackerScheduleService.rearmTrackersForOrg(organizationId).catch((err) =>
      console.error(`[tracker] re-arm error for org=${organizationId}:`, err.message)
    );
  }

  // Grant subscription credits for the new plan. Phase 7: use the idempotent
  // monthly grant (rollover 0 for a brand-new subscriber) so the expiry is the
  // monthly rollover window — not the Stripe period end (a year out on annual
  // plans) — and a redelivered checkout event can't re-grant the same month.
  try {
    const { config } = await getOrgTierConfig(organizationId);
    if (config?.creditsPerMonth) {
      // BIL-12: the grant period follows the billing anchor, not the
      // calendar month, so the 1st-of-month cron does not grant again.
      const anchor = creditService.resolveBillingAnchor(
        parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start),
        parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end),
      );
      const r = await creditService.grantMonthlyCreditsIfDue(organizationId, config.creditsPerMonth, { anchor });
      console.log(`[credits] Checkout grant org=${organizationId}: ${r.granted ? r.amount : r.reason}`);
    }
  } catch (err) {
    console.error(`[credits] Failed to grant on checkout for org=${organizationId}:`, err.message);
  }

  console.log(`Checkout completed: org=${organizationId} plan=${planId}`);
}

/**
 * Fulfill a one-time credit-pack purchase (Stripe checkout mode:'payment').
 *
 * MONEY CODE — read the idempotency + retry reasoning before touching this.
 *
 * IDEMPOTENCY (mandatory): Stripe WILL redeliver checkout.session.completed
 * (network retries, at-least-once delivery). grantGeneralCredits() is ADDITIVE,
 * so processing the same event twice would hand out free credits. The dedup key
 * is `session.id`, stored on the purchase-marker CreditTransaction at
 * `metadata.stripeSessionId`. We check for that marker FIRST — if it exists we
 * return without granting again.
 *
 * ORDERING: grantGeneralCredits() logs its own 'general_grant' txn but WITHOUT
 * a stripeSessionId, so it can't serve as the dedup key. We therefore write a
 * distinct 'purchase' marker txn carrying stripeSessionId. Grant happens first,
 * marker second (per spec). The only re-grant window is a crash BETWEEN the grant
 * and the marker write; that window is tiny and favors "granted once, maybe twice
 * on a crash" over "never granted", which is the right trade-off for paid credits.
 *
 * RETRY vs. POISON: transient failures (DB down, grant throws) propagate up so the
 * webhook returns 500 and Stripe RETRIES. Permanent failures (org unresolvable,
 * bad credits amount) are logged loudly and return normally (=> 200) so Stripe
 * STOPS retrying a poisoned event instead of hammering us forever.
 */
async function fulfillCreditPackPurchase(session) {
  const creditPackId = session.metadata?.creditPackId;
  const credits = parseInt(session.metadata?.credits, 10);
  const organizationId = await resolveOrgId(session.metadata);

  // Permanent failures — nothing to retry. Log loudly, return (=> 200) so
  // Stripe stops redelivering a poisoned event.
  if (!organizationId) {
    console.error(`[credits] Credit pack purchase could not resolve org. session=${session.id} metadata:`, session.metadata);
    return;
  }
  if (!Number.isFinite(credits) || credits <= 0) {
    console.error(`[credits] Credit pack purchase has invalid credits="${session.metadata?.credits}" session=${session.id}`);
    return;
  }

  const pack = getPackById(creditPackId);
  const label = pack?.label || `${credits} credits`;

  // Atomic + idempotent: grant and the session-keyed marker commit together in
  // one transaction, so a crash, error, or Stripe redelivery can never
  // double-grant. A transient DB error throws out of here → 500 → Stripe
  // retries cleanly (the aborted txn granted nothing).
  const result = await creditService.grantGeneralCreditsIdempotent(
    organizationId,
    credits,
    `Credit pack: ${label}`,
    { idempotencyKey: session.id, userId: session.metadata?.userId || null, meta: { creditPackId, credits } }
  );

  if (result.alreadyFulfilled) {
    console.log(`[credits] Credit pack already fulfilled for session=${session.id} — skipping (Stripe redelivery)`);
    return;
  }

  auditService.record({
    organizationId,
    userId: session.metadata?.userId || null,
    actorEmail: 'stripe',
    action: 'billing.credits_purchased',
    resourceId: session.id,
    meta: { credits, packId: creditPackId, sessionId: session.id },
  });

  console.log(`[credits] Credit pack fulfilled: org=${organizationId} pack=${creditPackId} credits=${credits} session=${session.id}`);
}

/**
 * Sanitise the acquisition surface arriving from Stripe metadata (Wave 5 §9 F4).
 * Same shape the checkout writer enforces; anything else becomes null rather
 * than seeding an attribution table with arbitrary strings from a webhook body.
 */
function cleanSurface(raw) {
  return typeof raw === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(raw) ? raw : null;
}

async function handleSubscriptionUpdated(stripeSub, event = null) {
  let sub = await Subscription.findOne({
    stripeSubscriptionId: stripeSub.id,
  });

  const priceId = planItem(stripeSub)?.price?.id;
  const planId = getPlanFromPriceId(priceId);

  if (sub) {
    // D31 ordering: an older event (Stripe retry or reordering) must not
    // overwrite newer state.
    if (isStaleEvent(sub, event)) {
      console.log(`[webhook] skipped stale ${event?.type} for sub=${stripeSub.id}`);
      return;
    }
    // A canceled Stripe subscription never comes back. A late update that
    // still says active must not resurrect the paid tier.
    if (TERMINAL_STATUSES.includes(sub.status) && !TERMINAL_STATUSES.includes(stripeSub.status)) {
      console.log(`[webhook] ignored ${stripeSub.status} update for ended sub=${stripeSub.id}`);
      return;
    }
  }

  // No row tracks this subscription id: find the org's row (by metadata, else
  // by Stripe customer) and decide whether this subscription may take it.
  let repointed = false;
  if (!sub) {
    const organizationId = await resolveOrgId(stripeSub.metadata);
    const customerId = typeof stripeSub.customer === 'string' ? stripeSub.customer : stripeSub.customer?.id;
    if (!planId) return;
    const row = organizationId
      ? await Subscription.findOne({ organizationId })
      : await Subscription.findOne({ stripeCustomerId: customerId });
    if (!row && !organizationId) return;

    if (row && row.stripeSubscriptionId && row.stripeSubscriptionId !== stripeSub.id) {
      // BIL-2: the org row already tracks another subscription. Only a new,
      // live subscription may take over a row whose subscription ended.
      // Anything else is acknowledged and flagged (it used to build a second
      // row, fail on the unique organizationId index and return 500 for days).
      if (LIVE_STATUSES.includes(row.status) || TERMINAL_STATUSES.includes(stripeSub.status)) {
        billingAlert(row.organizationId, 'untracked_subscription_event', {
          tracked: row.stripeSubscriptionId,
          trackedStatus: row.status,
          eventSubscription: stripeSub.id,
          eventStatus: stripeSub.status,
        });
        return;
      }
      console.log(`Re-pointing subscription row org=${row.organizationId} ${row.stripeSubscriptionId} -> ${stripeSub.id}`);
      row.stripeSubscriptionId = stripeSub.id;
      row.lastStripeEventAt = null;
      row.canceledAt = undefined;
      if (customerId) row.stripeCustomerId = customerId;
      sub = row;
      repointed = true;
    } else if (row) {
      row.stripeSubscriptionId = stripeSub.id;
      if (customerId && !row.stripeCustomerId) row.stripeCustomerId = customerId;
      sub = row;
      console.log(`Matched subscription row: org=${sub.organizationId} sub=${stripeSub.id}`);
    } else {
      sub = new Subscription({
        organizationId,
        stripeCustomerId: customerId,
        stripeSubscriptionId: stripeSub.id,
        planId,
        status: stripeSub.status,
        surface: cleanSurface(stripeSub.metadata?.surface),
      });
      console.log(`Creating missing subscription record: org=${organizationId} sub=${stripeSub.id}`);
    }
  }

  // Detect plan change for credit pro-rating. A row taken over by a new
  // subscription is a new start, not a plan change (checkout grants it).
  const oldPlanId = repointed ? null : sub.planId;
  const isPlanChange = planId && oldPlanId && planId !== oldPlanId;
  // Snapshot pre-update values so the audit entry only records meaningful
  // transitions (Stripe fires this event on renewals, seat syncs, and
  // payment-method changes too — those must not flood the activity feed).
  const prevStatus = sub.status;
  const prevCancelAtPeriodEnd = sub.cancelAtPeriodEnd;

  if (planId) sub.planId = planId;

  // Acquisition surface is write-once: fill it if we never captured one (a doc
  // created before this field existed, or by a path without metadata), but never
  // let a later plan change rewrite where the customer originally came from.
  if (!sub.surface) {
    const s = cleanSurface(stripeSub.metadata?.surface);
    if (s) sub.surface = s;
  }

  const subItem = planItem(stripeSub);
  // D31: every Stripe status is stored as is (the enum accepts them all).
  // D4: past_due keeps the paid tier during the dunning grace (tierService).
  sub.status = stripeSub.status;
  markEventApplied(sub, event);
  sub.currentPeriodStart = parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start);
  sub.currentPeriodEnd = parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end);
  sub.cancelAtPeriodEnd = stripeSub.cancel_at_period_end;

  if (stripeSub.cancel_at_period_end && !sub.canceledAt) {
    sub.canceledAt = new Date();
  } else if (!stripeSub.cancel_at_period_end) {
    sub.canceledAt = undefined;
    // Resumed (Billing page or Stripe portal): no cancel left to attribute,
    // so cancel-deletion must not resume a later cancel (V-BS-16).
    sub.cancelReason = null;
  }

  // Update payment method if available
  if (stripeSub.default_payment_method) {
    try {
      const pm = await stripe.paymentMethods.retrieve(
        typeof stripeSub.default_payment_method === 'string'
          ? stripeSub.default_payment_method
          : stripeSub.default_payment_method.id
      );
      if (pm.card) {
        sub.defaultPaymentMethod = {
          brand: pm.card.brand,
          last4: pm.card.last4,
          expMonth: pm.card.exp_month,
          expYear: pm.card.exp_year,
        };
      }
    } catch (err) {
      console.error('Failed to fetch payment method:', err.message);
    }
  }

  // Sync extra seats from Stripe subscription items.
  // Skip if a direct update via updateExtraSeats happened within the last 30s
  // to prevent stale webhook events from overwriting the correct value.
  const recentDirectUpdate =
    sub.extraSeatsUpdatedAt && Date.now() - new Date(sub.extraSeatsUpdatedAt).getTime() < 30_000;

  if (!recentDirectUpdate) {
    const seatItem = stripeSub.items.data.find((item) => {
      const pid = item.price?.id;
      return pid && EXTRA_SEAT_PRICE_SET.has(pid);
    });
    if (seatItem) {
      sub.purchasedExtraSeats = seatItem.quantity || 0;
      sub.stripeExtraSeatItemId = seatItem.id;
    } else if (sub.purchasedExtraSeats > 0) {
      // Extra seat item was removed externally (e.g. from Stripe Dashboard)
      sub.purchasedExtraSeats = 0;
      sub.stripeExtraSeatItemId = null;
    }
  }

  try {
    await sub.save();
  } catch (err) {
    if (err?.name === 'ValidationError') err.organizationId = sub.organizationId;
    throw err;
  }
  invalidateOrgEntitlement(sub.organizationId);
  // Re-evaluate resource locks for the new tier (locks on downgrade, unlocks on
  // upgrade). D4: active -> past_due resolves to the same paid tier, so this
  // changes nothing during dunning.
  if (sub.organizationId) {
    applyLocksForOrg(sub.organizationId).catch((err) =>
      console.error(`[downgradeService] subscription update lock error for org=${sub.organizationId}:`, err.message)
    );
    // Phase 18 (DARK): re-evaluate tenant lifecycle from the new entitlement —
    // start wind-down if the agency lost saasMode, or recover if it came back.
    // Inert unless saasMode is live.
    lifecycleService.reconcile(sub.organizationId).catch((err) =>
      console.error(`[lifecycle] reconcile error for org=${sub.organizationId}:`, err.message)
    );
    // Phase 11 review follow-up: once the org is active on a PAID tier, re-arm any
    // trackers the Free-tier scan gate unscheduled (nextScanAt=null) so automated
    // scans resume without a manual refresh. Idempotent + fire-and-forget (a
    // scheduling side-effect must never fail the billing webhook).
    const activePaid = (sub.status === 'active' || sub.status === 'trialing')
      && sub.planId && sub.planId.split('-')[0] !== 'free';
    if (activePaid) {
      trackerScheduleService.rearmTrackersForOrg(sub.organizationId).catch((err) =>
        console.error(`[tracker] re-arm error for org=${sub.organizationId}:`, err.message)
      );
    }
  }

  // Handle credit pro-rating on plan change
  if (isPlanChange && sub.organizationId) {
    try {
      await creditService.expireSubscriptionCredits(sub.organizationId);

      const newTier = planId.split('-')[0] === 'pro' ? 'professional' : planId.split('-')[0];
      const newConfig = await getTierConfig(newTier);

      if (newConfig?.creditsPerMonth) {
        const periodEnd = parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end);
        const periodStart = parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start);

        if (periodEnd && periodStart) {
          // BIL-12: pro-rate over the current MONTHLY credit cycle (monthly
          // anniversaries of the billing anchor), not the whole Stripe period
          // (a year on yearly plans), and stamp that cycle so the monthly
          // grant does not add a second allocation days later.
          const now = new Date();
          const cycle = creditService.billingCycle(creditService.resolveBillingAnchor(periodStart, periodEnd), now);
          const totalMs = Math.max(1, cycle.end - cycle.start);
          const remainingMs = Math.max(0, cycle.end - now);
          const proRatedCredits = Math.ceil(newConfig.creditsPerMonth * (remainingMs / totalMs));
          await creditService.grantSubscriptionCredits(sub.organizationId, proRatedCredits, cycle.rolloverExpiry, {
            periodKey: cycle.key,
          });
          console.log(`[credits] Plan change: granted ${proRatedCredits} pro-rated credits for org=${sub.organizationId}`);
        } else {
          await creditService.grantSubscriptionCredits(sub.organizationId, newConfig.creditsPerMonth, periodEnd || null);
          console.log(`[credits] Plan change: granted ${newConfig.creditsPerMonth} full credits for org=${sub.organizationId}`);
        }
      }
    } catch (err) {
      console.error(`[credits] Plan change credit error for org=${sub.organizationId}:`, err.message);
    }
  }

  // Audit only meaningful lifecycle transitions — plan change, status
  // change, or cancellation scheduled/undone. Renewals, seat syncs, and
  // payment-method updates fire this webhook too and are noise here.
  const meaningful =
    isPlanChange ||
    sub.status !== prevStatus ||
    sub.cancelAtPeriodEnd !== prevCancelAtPeriodEnd;
  if (sub.organizationId && meaningful) {
    auditService.record({
      organizationId: sub.organizationId,
      userId: null, // system actor
      actorEmail: 'stripe',
      action: isPlanChange ? 'billing.plan_change' : 'billing.subscription_updated',
      resourceId: stripeSub.id,
      meta: { planId: sub.planId, status: sub.status, cancelAtPeriodEnd: sub.cancelAtPeriodEnd },
    });
  }

  console.log(`Subscription updated: sub=${stripeSub.id} status=${stripeSub.status}`);
}

async function handleSubscriptionDeleted(stripeSub, event = null) {
  const sub = await Subscription.findOne({
    stripeSubscriptionId: stripeSub.id,
  });
  if (!sub) return;

  // Deletion is terminal and always applies, even when an update event with
  // a later timestamp was processed first.
  sub.status = 'canceled';
  markEventApplied(sub, event);
  sub.canceledAt = sub.canceledAt || new Date();
  sub.purchasedExtraSeats = 0;
  sub.stripeExtraSeatItemId = null;
  await sub.save();

  invalidateOrgEntitlement(sub.organizationId);
  // Lock excess resources — org falls back to free tier
  applyLocksForOrg(sub.organizationId).catch((err) =>
    console.error(`[downgradeService] subscription delete lock error for org=${sub.organizationId}:`, err.message)
  );
  // Phase 18 (DARK): agency lost its subscription entirely → start wind-down if
  // it has live client assets. Inert unless saasMode is live.
  lifecycleService.reconcile(sub.organizationId).catch((err) =>
    console.error(`[lifecycle] reconcile error for org=${sub.organizationId}:`, err.message)
  );

  // Expire remaining subscription credits
  try {
    await creditService.expireSubscriptionCredits(sub.organizationId);
    console.log(`[credits] Expired credits for canceled org=${sub.organizationId}`);
  } catch (err) {
    console.error(`[credits] Failed to expire on cancel for org=${sub.organizationId}:`, err.message);
  }

  auditService.record({
    organizationId: sub.organizationId,
    userId: null, // system actor
    actorEmail: 'stripe',
    action: 'billing.subscription_canceled',
    resourceId: stripeSub.id,
    meta: { planId: sub.planId },
  });

  // Reset monthly usage counters — org has no free tier, so stale counters
  // would block the user when they re-subscribe to a new paid plan.
  try {
    const now = new Date();
    const currentPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    await UsageTracker.deleteMany({ organizationId: sub.organizationId, period: currentPeriod });
    console.log(`[usage] Reset monthly counters for canceled org=${sub.organizationId}`);
  } catch (err) {
    console.error(`[usage] Failed to reset counters for org=${sub.organizationId}:`, err.message);
  }

  // Cancellation email via triggerable template — notifyOrgOwner handles the
  // kill-switch, owner lookup, opt-out check, and never throws.
  await notifyOrgOwner(sub.organizationId, 'subscription_canceled', {
    planName: formatPlanName(sub.planId),
    endDate: formatEmailDate(sub.currentPeriodEnd),
  });

  // Auto-delete user account if they requested deletion while subscription was active
  try {
    const org = await Organization.findById(sub.organizationId).lean();
    if (org?.ownerId) {
      const owner = await User.findById(org.ownerId);
      if (owner && owner.status === 'pending_deletion') {
        try {
          // Same scrub as an immediate self-service deletion (D5, V-BS-11).
          await require('../services/accountDeletion').finalizeAccountDeletion(owner);
          console.log(`[auto-delete] Account deleted for pending_deletion user=${owner._id} org=${sub.organizationId}`);
        } catch (err) {
          if (err?.code !== 'OWNS_ORGANIZATIONS') throw err;
          // D19: people joined one of the owner's orgs while the deletion
          // waited for the period end. Nothing was deleted. Tell the owner
          // and keep a trail for support.
          billingAlert(sub.organizationId, 'account_deletion_blocked', {
            userId: String(owner._id),
            orgs: (err.orgs || []).map((o) => ({ id: String(o.id), reasons: o.reasons })),
          });
          await notifyDeletionBlocked(owner, err.orgs || []);
        }
      }
    }
  } catch (err) {
    console.error(`[auto-delete] Failed for org=${sub.organizationId}:`, err.message);
  }

  console.log(`Subscription deleted: sub=${stripeSub.id}`);
}

async function handlePaymentSucceeded(invoice) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return;

  const sub = await Subscription.findOne({
    stripeSubscriptionId: subscriptionId,
  });
  if (!sub) return;

  // Avoid duplicates
  const exists = sub.paymentHistory.some((p) => p.invoiceId === invoice.id);
  if (exists) return;

  sub.paymentHistory.push({
    invoiceId: invoice.id,
    number: invoice.number || invoice.id,
    amount: (invoice.amount_paid || 0) / 100,
    currency: (invoice.currency || 'usd').toUpperCase(),
    status: 'paid',
    description: invoice.lines?.data?.[0]?.description || 'Subscription',
    invoiceUrl: invoice.hosted_invoice_url || null,
    pdfUrl: invoice.invoice_pdf || null,
    date: parseStripeDate(invoice.created),
  });
  await sub.save();

  // Grant credits on subscription renewal (not initial checkout). Phase 7:
  // ROLL OVER instead of expire+replace — grantMonthlyCreditsIfDue carries up to
  // one month's unused credits into the new period (idempotent per calendar month
  // so the monthly cron never double-grants the same renewal). For a MONTHLY plan
  // this fires each cycle; a YEARLY plan renews here once/year and the cron fills
  // the other 11 months.
  if (invoice.billing_reason === 'subscription_cycle') {
    try {
      const { config } = await getOrgTierConfig(sub.organizationId);
      if (config?.creditsPerMonth) {
        // Expiry is the monthly rollover window computed inside the service — NOT
        // the invoice period end (which for a yearly plan is a year out).
        // BIL-12: anchored on the billing cycle, like checkout and the cron.
        const r = await creditService.grantMonthlyCreditsIfDue(
          sub.organizationId,
          config.creditsPerMonth,
          { anchor: creditService.resolveBillingAnchor(sub.currentPeriodStart, sub.currentPeriodEnd) },
        );
        console.log(`[credits] Renewal grant org=${sub.organizationId}: ${r.granted ? `${r.amount} (+${r.rolledOver} rollover)` : r.reason}`);
      }
    } catch (err) {
      console.error(`[credits] Failed to renew credits for org=${sub.organizationId}:`, err.message);
    }
  }

  // Payment confirmation email via triggerable template. Skip $0 invoices
  // (trials, 100% coupons, proration credit) — "you paid $0.00" reads as a bug.
  if ((invoice.amount_paid || 0) > 0) {
    await notifyOrgOwner(sub.organizationId, 'payment_confirmation', {
      planName: formatPlanName(sub.planId),
      amount: `$${(invoice.amount_paid / 100).toFixed(2)} ${(invoice.currency || 'usd').toUpperCase()}`,
      nextBillingDate: formatEmailDate(
        parseStripeDate(invoice.lines?.data?.[0]?.period?.end) || sub.currentPeriodEnd
      ),
    });
  }

  console.log(`Invoice saved: ${invoice.id} for sub=${subscriptionId}`);
}

// Statuses where the subscription still owes money (the dunning email is due).
const STILL_FAILING = ['past_due', 'unpaid', 'incomplete'];

async function handlePaymentFailed(invoice, event = null) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return;

  const sub = await Subscription.findOne({
    stripeSubscriptionId: subscriptionId,
  });
  if (!sub) return;

  // BIL-8: an invoice event no longer forces 'past_due'. A retried or late
  // payment_failed used to flip a recovered subscription back to past_due.
  // The current status is read from Stripe instead (reconcile from state);
  // customer.subscription.updated carries the transition too.
  let liveStatus = null;
  try {
    const stripeSub = await stripe.subscriptions.retrieve(subscriptionId);
    liveStatus = stripeSub?.status || null;
  } catch (err) {
    console.error(`[webhook] could not re-read sub=${subscriptionId} on payment_failed:`, err.message);
  }
  if (liveStatus && !(TERMINAL_STATUSES.includes(sub.status) && !TERMINAL_STATUSES.includes(liveStatus))) {
    sub.status = liveStatus;
  }
  // R3-4: an invoice event never advances the D31 ordering mark (only
  // customer.subscription.* events compare against it).

  // Save failed invoice to history
  const exists = sub.paymentHistory.some((p) => p.invoiceId === invoice.id);
  if (!exists) {
    sub.paymentHistory.push({
      invoiceId: invoice.id,
      number: invoice.number || invoice.id,
      amount: (invoice.amount_due || 0) / 100,
      currency: (invoice.currency || 'usd').toUpperCase(),
      status: 'failed',
      description: invoice.lines?.data?.[0]?.description || 'Subscription',
      invoiceUrl: invoice.hosted_invoice_url || null,
      pdfUrl: invoice.invoice_pdf || null,
      date: parseStripeDate(invoice.created),
    });
  }

  await sub.save();
  // unpaid (dunning over) drops the paid tier, so entitlement caches go too.
  invalidateOrgEntitlement(sub.organizationId);

  // The dunning email goes out only while the subscription still owes money
  // (a recovered card gets no "Payment failed" mail). When Stripe could not be
  // read, send it: a missed dunning notice costs more than a late one.
  if (liveStatus && !STILL_FAILING.includes(liveStatus)) {
    console.log(`Payment failed but sub=${subscriptionId} is ${liveStatus} now: no dunning email`);
    return;
  }

  // D14 / BIL-13: platform-branded email about the SupaRank plan, so the link
  // is the platform billing page (FRONTEND_URL), not the agency's domain.
  await notifyOrgOwner(sub.organizationId, 'payment_failed', {
    planName: formatPlanName(sub.planId),
    retryDate: invoice.next_payment_attempt
      ? formatEmailDate(parseStripeDate(invoice.next_payment_attempt))
      : 'soon',
    updatePaymentUrl: `${appUrl()}/settings/billing`,
  });

  console.log(`Payment failed: sub=${subscriptionId}`);
}

module.exports = {
  handleWebhook,
  handleCheckoutCompleted,
  fulfillCreditPackPurchase,
  // exported for tests
  handleSubscriptionUpdated,
  handleSubscriptionDeleted,
  handlePaymentFailed,
  handlePaymentSucceeded,
  invoiceSubscriptionId,
  _stripe: stripe,
};
