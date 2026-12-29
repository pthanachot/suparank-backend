const Stripe = require('stripe');
const STRIPE_API_VERSION = require('../config/stripeApiVersion');
const User = require('../models/User');
const Organization = require('../models/Organization');
const Subscription = require('../models/Subscription');
const UsageTracker = require('../models/UsageTracker');
const CreditTransaction = require('../models/CreditTransaction');
const ProcessedWebhookEvent = require('../models/ProcessedWebhookEvent');
const { invalidateOrgEntitlement, getOrgTierConfig, getTierConfig, isUnconvertedTrial, LIVE_STATUSES, TERMINAL_STATUSES } = require('../services/tierService');
const { applyLocksForOrg } = require('../services/downgradeService');
const lifecycleService = require('../services/lifecycleService');
const creditService = require('../services/creditService');
const trackerScheduleService = require('../services/trackerScheduleService');
const { getPlanFromPriceId, EXTRA_SEAT_PRICE_SET } = require('../config/stripePrices');
const { appUrl } = require('../config/appUrl');
const { getPackById } = require('../config/creditPacks');
const priceCatalog = require('../services/billing/priceCatalog');
const trialService = require('../services/billing/trialService');
const foundingService = require('../services/billing/foundingService');
const billingPolicy = require('../config/billingPolicy');

// px/SPEC.md P4: how long a webhook waits for the v2 price catalog before it
// answers 503 (Stripe then retries; nothing is dropped as an unknown price).
let WEBHOOK_READY_TIMEOUT_MS = 5000;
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

  // P4 ready gate: until the price catalog is resolved (or loaded from its
  // last good map) no event is processed. 503 makes Stripe retry later.
  if (!(await priceCatalog.waitReady(WEBHOOK_READY_TIMEOUT_MS))) {
    console.error(`[webhook] price catalog not ready: answering 503 for ${event?.type} ${event?.id || ''}`);
    return res.status(503).json({ error: 'Billing is starting up. Retry later.' });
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

      // P14: an async payment method settled after checkout completed.
      case 'checkout.session.async_payment_succeeded':
        await handleCheckoutCompleted(event.data.object, event);
        break;

      // P11: 3 days before a trial ends.
      case 'customer.subscription.trial_will_end':
        await handleTrialWillEnd(event.data.object, event);
        break;

      // P12 / P14: refunds, disputes and Radar early fraud warnings.
      case 'charge.refunded':
        await handleChargeRefunded(event.data.object, event);
        break;

      case 'charge.dispute.created':
        await handleDisputeCreated(event.data.object, event);
        break;

      // Money review: a won dispute gives held pack credits back.
      case 'charge.dispute.closed':
        await handleDisputeClosed(event.data.object, event);
        break;

      case 'radar.early_fraud_warning.created':
        await handleEarlyFraudWarning(event.data.object, event);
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

/**
 * P13: claim a founding slot for a paying Agency subscription and lock it on
 * the row. Never throws (a failed claim raises an alert).
 */
async function claimFounding({ organizationId, subscriptionId, planPriceId, caseStudyAgreed }) {
  try {
    const claim = await foundingService.claimFoundingSlot({
      organizationId,
      stripeSubscriptionId: subscriptionId,
      caseStudyAgreed,
    });
    await Subscription.updateOne({ organizationId }, {
      $set: {
        foundingLock: {
          slot: claim.slot,
          claimedAt: new Date(),
          lockedUntil: claim.lockedUntil,
          planPriceId,
          extraClientPriceId: priceCatalog.priceIdFor('agency-extra-client-monthly'),
          caseStudyAgreed: Boolean(caseStudyAgreed),
        },
      },
    });
    try {
      await stripe.subscriptions.update(subscriptionId, {
        metadata: { founding_slot: String(claim.slot), founding_lock_until: claim.lockedUntil.toISOString().slice(0, 10) },
      });
    } catch (err) {
      console.error(`[founding] metadata update failed for sub=${subscriptionId}:`, err.message);
    }
    if (claim.overflow) billingAlert(organizationId, 'founding_overflow', { slot: claim.slot, subscriptionId });
    return claim;
  } catch (err) {
    billingAlert(organizationId, 'founding_claim_failed', { subscriptionId, message: err.message });
    return null;
  }
}

/**
 * P13 review fix: a founding slot held by a subscription that never paid
 * (an unconverted trial) goes back to the pool when it ends. Never throws.
 */
async function releaseUnpaidFounding(sub) {
  if (!sub?.foundingLock?.slot || !isUnconvertedTrial(sub)) return false;
  try {
    const FoundingSlot = require('../models/FoundingSlot');
    await FoundingSlot.deleteOne({ organizationId: sub.organizationId, slot: sub.foundingLock.slot });
    sub.foundingLock = null;
    console.log(`[founding] released the slot of unpaid sub=${sub.stripeSubscriptionId} org=${sub.organizationId}`);
    return true;
  } catch (err) {
    console.error(`[founding] release failed for org=${sub.organizationId}:`, err.message);
    return false;
  }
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
    // Catalog is ready here (gate in handleWebhook), and it never forgets an
    // id it resolved once (retired map): a truly unknown price, made outside
    // the app. Flag it for a human and answer 500 (unrecorded), so Stripe
    // retries for 3 days and the paid subscription is stored once the price
    // is mapped, instead of being acknowledged and lost.
    billingAlert(organizationId, 'unknown_checkout_price', { priceId, subscriptionId });
    const err = new Error(`unknown checkout price ${priceId} for sub=${subscriptionId}`);
    err.code = 'UNKNOWN_PRICE';
    throw err;
  }

  const paymentMethod = stripeSub.default_payment_method;

  // BIL-2: never silently replace a different subscription that is still
  // live in Stripe. Checkout refuses a second subscription (SUBSCRIPTION_EXISTS),
  // so reaching this means a race or a session made outside the app. The new,
  // paid subscription is tracked; the old one is flagged for a human, who
  // decides about cancelling or refunding it.
  const existing = await Subscription.findOne({ organizationId }).select('stripeSubscriptionId status foundingLock').lean();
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

  // P6: extra-client item bought at checkout (Agency).
  const clientItem = (stripeSub.items?.data || []).find((it) => priceCatalog.addOnKindForPriceId(it?.price?.id) === 'extra-client');
  // P11: trial dates.
  const trialing = checkoutStatus === 'trialing';
  // A row taken over by a new subscription drops the old one's trial dates
  // and founding lock (review fix): they belong to that subscription, and an
  // old unconverted trial would read as "never paid" (tierService).
  const trialFields = trialing
    ? {
      trialStartedAt: parseStripeDate(stripeSub.trial_start) || new Date(),
      trialEndsAt: parseStripeDate(stripeSub.trial_end) || null,
      trialConvertedAt: null,
    }
    : switching ? { trialStartedAt: null, trialEndsAt: null, trialConvertedAt: null } : {};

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
        ...trialFields,
        ...(clientItem ? {
          purchasedExtraClients: clientItem.quantity || 0,
          stripeExtraClientItemId: clientItem.id,
          extraClientsUpdatedAt: new Date(),
        } : {}),
        ...pastDueFields,
        ...(orderingUpdate || {}),
        ...(switching ? { foundingLock: null } : {}),
        currentPeriodStart: parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start),
        currentPeriodEnd: parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end),
        cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
        ...(typeof stripeSub.livemode === 'boolean' ? { livemode: stripeSub.livemode } : {}),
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

  // P11: one trial per owner, per org and per card. A card that already had a
  // trial ends this one at once (Stripe charges it now).
  if (trialing) {
    const marked = await trialService.markTrialUsed({ orgId: organizationId, userId: userId || null });
    const guard = await trialService.guardTrialCard({ stripe, stripeSub, organizationId, userId: userId || null });
    if (guard.fingerprint) {
      await Subscription.updateOne({ organizationId }, { $set: { cardFingerprint: guard.fingerprint } });
    }
    if (guard.duplicate) {
      billingAlert(organizationId, 'trial_card_reused', { subscriptionId });
    }
    // Security review: one trial per owner, claimed atomically here. Two trial
    // checkouts for two orgs completed before either webhook both passed the
    // checkout check; the second one to arrive ends its trial now (charged).
    if (marked && marked.ownerDuplicate) {
      if (!guard.ended) {
        try {
          await stripe.subscriptions.update(subscriptionId, { trial_end: 'now', proration_behavior: 'none' });
        } catch (err) {
          console.error(`[trial] could not end the second trial of an owner sub=${subscriptionId}:`, err.message);
        }
      }
      billingAlert(organizationId, 'trial_owner_reused', { subscriptionId, ownerTrialOrgId: marked.ownerTrialOrgId });
    }
  }

  // P13: founding slot claim (Agency, first paid subscription of the org).
  // Review fix: a slot is claimed by a PAYING subscription only. A trial
  // checkout defers the claim to the trial conversion (convertTrial reads the
  // same subscription metadata), so unpaid trials never use up the 50 slots.
  if (session.metadata?.founding === '1' && planId === 'agency-monthly' && !(existing?.foundingLock?.slot && !switching)) {
    if (switching && existing?.stripeSubscriptionId) {
      billingAlert(organizationId, 'founding_refused_previous_subscription', { subscriptionId });
    } else if (trialing) {
      console.log(`[founding] org=${organizationId} sub=${subscriptionId}: claim deferred to the trial conversion`);
    } else {
      await claimFounding({
        organizationId, subscriptionId, planPriceId: priceId, caseStudyAgreed: session.metadata?.case_study === '1',
      });
    }
  }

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
  // P11: a trialing org reads the trial-capped amount (1,000) from the overlay.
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
  // P14: grant only once the money is in. An async payment method completes
  // checkout as 'unpaid' and later sends checkout.session.async_payment_succeeded.
  if (session.payment_status !== 'paid') {
    console.log(`[credits] Credit pack session=${session.id} payment_status=${session.payment_status}: not granted yet`);
    return;
  }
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
    {
      idempotencyKey: session.id,
      userId: session.metadata?.userId || null,
      // paymentIntentId lets charge.refunded find this pack (P14 clawback).
      meta: {
        creditPackId,
        credits,
        ...(session.payment_intent ? { paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id } : {}),
      },
    }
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

// Tier order of a planId ('standard-monthly' -> 1), for the unsold-upgrade hold.
const TIER_RANK = { free: 0, standard: 1, pro: 2, professional: 2, agency: 3 };
function tierRank(planId) {
  return TIER_RANK[String(planId || '').split('-')[0]] ?? 0;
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
      // The old subscription's trial dates and founding lock do not carry over.
      row.trialStartedAt = null;
      row.trialEndsAt = null;
      row.trialConvertedAt = null;
      row.foundingLock = null;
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

  // Money/security review: a plan item moved to a price the app does not sell
  // (a v4.1 or closed price picked in a Stripe portal or the Dashboard) that
  // RAISES the tier keeps the previous plan's entitlements and gets no new
  // credits until a human reviews it (billing alert below). The $99 legacy
  // Pro or a closed Agency yearly price never buys the launch tiers.
  const heldUnsoldUpgrade = Boolean(isPlanChange && priceId && !priceCatalog.isSellable(priceId)
    && tierRank(planId) > tierRank(oldPlanId));
  if (planId && !heldUnsoldUpgrade) sub.planId = planId;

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
  if (typeof stripeSub.livemode === 'boolean') sub.livemode = stripeSub.livemode;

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

  // Review fix (P4): an item whose price the app does not know at all (not
  // v2, retired or legacy) may be the seat or client line. Never zero what
  // the customer pays for on a guess: keep the stored numbers and alert.
  const unknownItems = (stripeSub.items?.data || [])
    .filter((item) => item?.price?.id && !priceCatalog.isKnownPriceId(item.price.id));
  let unknownAlerted = false;
  const alertUnknownItems = () => {
    if (unknownAlerted) return;
    unknownAlerted = true;
    billingAlert(sub.organizationId, 'unknown_subscription_item', {
      subscriptionId: stripeSub.id,
      items: unknownItems.map((it) => ({ id: it.id, priceId: it.price.id, quantity: it.quantity || 0 })),
    });
  };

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
    } else if (sub.purchasedExtraSeats > 0 && unknownItems.length) {
      alertUnknownItems();
    } else if (sub.purchasedExtraSeats > 0) {
      // Extra seat item was removed externally (e.g. from Stripe Dashboard)
      sub.purchasedExtraSeats = 0;
      sub.stripeExtraSeatItemId = null;
    }
  }

  // P6: sync extra clients from the items, with its own 30-second guard
  // against a stale event right after a direct update (updateExtraClients).
  const recentClientUpdate =
    sub.extraClientsUpdatedAt && Date.now() - new Date(sub.extraClientsUpdatedAt).getTime() < 30_000;
  if (!recentClientUpdate) {
    const clientItem = (stripeSub.items?.data || []).find((item) => priceCatalog.addOnKindForPriceId(item.price?.id) === 'extra-client');
    if (clientItem) {
      sub.purchasedExtraClients = clientItem.quantity || 0;
      sub.stripeExtraClientItemId = clientItem.id;
    } else if (((sub.purchasedExtraClients || 0) > 0 || sub.stripeExtraClientItemId) && unknownItems.length) {
      alertUnknownItems();
    } else if ((sub.purchasedExtraClients || 0) > 0 || sub.stripeExtraClientItemId) {
      sub.purchasedExtraClients = 0;
      sub.stripeExtraClientItemId = null;
    }
  }

  // P11: trial dates, and the trial -> active conversion.
  if (stripeSub.status === 'trialing') {
    if (stripeSub.trial_start && !sub.trialStartedAt) sub.trialStartedAt = parseStripeDate(stripeSub.trial_start);
    if (stripeSub.trial_end) sub.trialEndsAt = parseStripeDate(stripeSub.trial_end);
  }
  // A trial whose first charge failed (past_due, incomplete) converts when
  // Stripe finally collects: the first payment is what converts it.
  const converted = !repointed && stripeSub.status === 'active' && !sub.trialConvertedAt
    && (prevStatus === 'trialing' || (prevStatus !== 'active' && isUnconvertedTrial(sub)));
  if (converted) sub.trialConvertedAt = new Date();

  try {
    await sub.save();
  } catch (err) {
    if (err?.name === 'ValidationError') err.organizationId = sub.organizationId;
    throw err;
  }
  invalidateOrgEntitlement(sub.organizationId);
  if (converted && sub.organizationId) await convertTrial(sub, stripeSub, subItem);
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

  // P10 review fix: the app sells plan changes in-app only, on v2 prices. A
  // plan item that moved to a price the app does not sell (a v4.1 price
  // picked in a Stripe portal or the Dashboard) is flagged for a human.
  if (isPlanChange && sub.organizationId && priceId && !priceCatalog.isSellable(priceId)) {
    billingAlert(sub.organizationId, 'plan_change_to_unsold_price', {
      subscriptionId: stripeSub.id, from: oldPlanId, to: planId, priceId,
      held: heldUnsoldUpgrade,
    });
  }

  // A plan change Stripe applied without collecting (allow_incomplete from
  // outside the app: the subscription is past_due or incomplete) grants no
  // credits for the new plan. In-app changes are applied only once paid.
  const planChangePaid = ['active', 'trialing'].includes(stripeSub.status);
  if (isPlanChange && sub.organizationId && !planChangePaid) {
    billingAlert(sub.organizationId, 'plan_change_unpaid', {
      subscriptionId: stripeSub.id, from: oldPlanId, to: planId, status: stripeSub.status,
    });
  }

  // Handle credit pro-rating on plan change (never for a held unsold upgrade)
  if (isPlanChange && sub.organizationId && planChangePaid && !heldUnsoldUpgrade) {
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
  sub.purchasedExtraClients = 0;
  sub.stripeExtraClientItemId = null;
  // P13: a never-paid subscription gives its founding slot back.
  await releaseUnpaidFounding(sub);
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

  // Avoid duplicates. An invoice that was declined first and paid later is not
  // one: its only row says "failed" and turns paid below.
  const rows = sub.paymentHistory.filter((p) => p.invoiceId === invoice.id);
  if (rows.some((p) => p.status !== 'failed')) return;

  const payment = {
    invoiceId: invoice.id,
    number: invoice.number || invoice.id,
    amount: (invoice.amount_paid || 0) / 100,
    currency: (invoice.currency || 'usd').toUpperCase(),
    status: 'paid',
    description: invoice.lines?.data?.[0]?.description || 'Subscription',
    invoiceUrl: invoice.hosted_invoice_url || null,
    pdfUrl: invoice.invoice_pdf || null,
    date: parseStripeDate(invoice.created),
    // P12: what a refund and charge.refunded need.
    paymentIntentId: (invoice.amount_paid || 0) > 0 ? await invoicePaymentIntentId(invoice) : null,
    billingReason: invoice.billing_reason || null,
  };
  if (rows.length) {
    // One atomic step: of two deliveries at the same moment only one still
    // finds the row "failed", so the credits and the receipt below go out once.
    const set = {};
    for (const [key, value] of Object.entries(payment)) {
      if (value != null) set[`paymentHistory.$.${key}`] = value; // never erase what the row knows
    }
    const turned = await Subscription.updateOne(
      { _id: sub._id, paymentHistory: { $elemMatch: { invoiceId: invoice.id, status: 'failed' } } },
      { $set: set }
    );
    if (turned.modifiedCount !== 1) return;
  } else {
    sub.paymentHistory.push(payment);
    await sub.save();
  }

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

// ─── LAUNCH PRICING HANDLERS (px/SPEC.md P11-P14) ───────────

/**
 * The PaymentIntent of a paid invoice. Basil and later API versions moved it
 * from invoice.payment_intent to invoice.payments[].payment.payment_intent;
 * when neither is on the payload the invoice is read once with its payments.
 */
async function invoicePaymentIntentId(invoice) {
  const pick = (inv) => {
    const direct = inv?.payment_intent;
    if (direct) return typeof direct === 'string' ? direct : direct.id || null;
    for (const p of inv?.payments?.data || []) {
      const pi = p?.payment?.payment_intent;
      if (pi) return typeof pi === 'string' ? pi : pi.id || null;
    }
    return null;
  };
  const found = pick(invoice);
  if (found || !invoice?.id) return found;
  try {
    if (!stripe.invoices?.retrieve) return null;
    return pick(await stripe.invoices.retrieve(invoice.id, { expand: ['payments'] }));
  } catch (err) {
    console.error(`[webhook] could not read the payment of invoice=${invoice.id}:`, err.message);
    return null;
  }
}

/**
 * P11 trial -> active: swap the capped trial credits for the full month on the
 * new billing anchor, and reset this month's article counter so the trial's
 * articles do not count against the first paid month (D22). Never throws.
 */
async function convertTrial(sub, stripeSub, subItem) {
  const orgId = sub.organizationId;
  try {
    await creditService.expireSubscriptionCredits(orgId);
    // The trial grant is REPLACED, not rolled over: clear the cycle guard so
    // the full month lands even when the trial grant sits inside the new cycle
    // (the cycle key it stamps blocks a second grant from then on).
    await require('../models/Credit').updateOne({ organizationId: orgId }, { $set: { lastResetAt: null, creditPeriodKey: null } });
    const { config } = await getOrgTierConfig(orgId);
    if (config?.creditsPerMonth) {
      const anchor = creditService.resolveBillingAnchor(
        parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start),
        parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end),
      );
      const r = await creditService.grantMonthlyCreditsIfDue(orgId, config.creditsPerMonth, { anchor });
      console.log(`[credits] Trial conversion grant org=${orgId}: ${r.granted ? r.amount : r.reason}`);
    }
  } catch (err) {
    console.error(`[credits] Trial conversion grant failed for org=${orgId}:`, err.message);
  }
  try {
    // Money review: the paid article counter follows the billing cycle, so
    // the first paid cycle (anchored on the conversion) starts on a fresh key
    // and a late-month conversion no longer gets a second allowance on the
    // 1st. Zero both that key and the calendar month (rows counted before
    // the cycle keys, read during the release month; see tierService).
    const now = new Date();
    const calendar = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const cycle = await require('../services/tierService').getArticlePeriod(orgId, 'monthly', now);
    for (const period of new Set([calendar, cycle])) {
      await UsageTracker.updateOne({ organizationId: orgId, period }, { $set: { articlesCreated: 0 } });
    }
  } catch (err) {
    console.error(`[usage] Trial conversion article reset failed for org=${orgId}:`, err.message);
  }
  // P13: a founding claim deferred at the trial checkout lands now, with the
  // first payment (same subscription metadata as the checkout).
  if (stripeSub.metadata?.founding === '1' && sub.planId === 'agency-monthly' && !sub.foundingLock?.slot) {
    await claimFounding({
      organizationId: orgId,
      subscriptionId: stripeSub.id,
      planPriceId: subItem?.price?.id || null,
      caseStudyAgreed: stripeSub.metadata?.case_study === '1',
    });
  }
  applyLocksForOrg(orgId).catch((err) =>
    console.error(`[downgradeService] trial conversion lock error for org=${orgId}:`, err.message)
  );
  auditService.record({
    organizationId: orgId,
    userId: null,
    actorEmail: 'stripe',
    action: 'billing.trial_converted',
    resourceId: stripeSub.id,
    meta: { planId: sub.planId },
  });
}

/** customer.subscription.trial_will_end: tell the owner the card is charged soon. */
async function handleTrialWillEnd(stripeSub) {
  const sub = await Subscription.findOne({ stripeSubscriptionId: stripeSub.id });
  if (!sub?.organizationId) return;
  const endsAt = parseStripeDate(stripeSub.trial_end) || sub.trialEndsAt;
  if (!endsAt) return;
  if (sub.trialEndingNotifiedFor && new Date(sub.trialEndingNotifiedFor).getTime() === endsAt.getTime()) return;
  let cents = 0;
  for (const it of stripeSub.items?.data || []) cents += (it?.price?.unit_amount || 0) * (it?.quantity || 1);
  await notifyOrgOwner(sub.organizationId, 'trial_ending', {
    planName: formatPlanName(sub.planId),
    endDate: formatEmailDate(endsAt),
    amount: `$${(cents / 100).toFixed(2)} ${(stripeSub.currency || 'usd').toUpperCase()}`,
    billingUrl: `${appUrl()}/settings/billing`,
  });
  sub.trialEndingNotifiedFor = endsAt;
  if (!sub.trialEndsAt) sub.trialEndsAt = endsAt;
  await sub.save();
}

function idOf(x) {
  if (!x) return null;
  return typeof x === 'string' ? x : x.id || null;
}

/**
 * P14: claw back the UNSPENT part of a refunded credit pack (never more than
 * the general balance). Idempotent per (charge, refunded amount) through the
 * unique metadata.stripeSessionId index. Returns true when the charge was a pack.
 */
async function clawBackPack(charge) {
  const piId = idOf(charge.payment_intent);
  if (!piId) return false;
  const purchase = await CreditTransaction.findOne({ type: 'purchase', 'metadata.paymentIntentId': piId }).lean();
  if (!purchase) return false;
  const orgId = purchase.organizationId;
  const packCredits = Number(purchase.metadata?.credits || purchase.amount) || 0;
  const amount = Number(charge.amount) || 0;
  const refunded = Number(charge.amount_refunded) || 0;
  const fraction = amount > 0 ? Math.min(1, refunded / amount) : 1;
  const already = await CreditTransaction.aggregate([
    { $match: { organizationId: orgId, type: 'adjustment', 'metadata.packRefundOf': piId } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  const clawedSoFar = Math.abs(already[0]?.total || 0);
  const target = Math.floor(packCredits * fraction);
  const want = Math.max(0, target - clawedSoFar);

  const Credit = require('../models/Credit');
  const credit = await Credit.findOne({ organizationId: orgId }).select('generalCredits').lean();
  const take = Math.min(want, Math.max(0, credit?.generalCredits || 0));
  const key = `pack_refund:${charge.id}:${refunded}`;
  if (take > 0) {
    const mongoose = require('mongoose');
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const updated = await Credit.findOneAndUpdate(
          { organizationId: orgId, generalCredits: { $gte: take } },
          { $inc: { generalCredits: -take } },
          { new: true, session }
        );
        if (!updated) throw Object.assign(new Error('balance moved'), { code: 'BALANCE_MOVED' });
        await CreditTransaction.create([{
          organizationId: orgId,
          type: 'adjustment',
          amount: -take,
          pool: 'general',
          description: 'Credit pack refunded: unspent credits removed',
          metadata: { stripeSessionId: key, packRefundOf: piId, chargeId: charge.id, refundedCents: refunded },
          balanceAfter: updated.generalCredits,
          status: 'confirmed',
        }], { session });
      });
    } catch (err) {
      if (!require('../utils/mongoErrors').isDuplicateKeyError(err)) throw err;
    } finally {
      session.endSession();
    }
  }
  auditService.record({
    organizationId: orgId,
    userId: null,
    actorEmail: 'stripe',
    action: 'billing.credit_pack_refunded',
    resourceId: charge.id,
    meta: { paymentIntentId: piId, packCredits, clawedBack: take, wanted: want },
  });
  if (take < want) billingAlert(orgId, 'pack_refund_credits_spent', { paymentIntentId: piId, wanted: want, clawedBack: take });
  return true;
}

/** charge.refunded: a pack clawback, or mark the subscription invoice refunded. */
async function handleChargeRefunded(charge) {
  if (await clawBackPack(charge)) return;
  const customerId = idOf(charge.customer);
  const piId = idOf(charge.payment_intent);
  const sub = customerId ? await Subscription.findOne({ stripeCustomerId: customerId }) : null;
  if (!sub) {
    console.log(`[webhook] charge.refunded ${charge.id}: no platform subscription for customer ${customerId}`);
    return;
  }
  const row = (sub.paymentHistory || []).find((p) => (piId && p.paymentIntentId === piId) || p.chargeId === charge.id);
  const refundedUsd = (Number(charge.amount_refunded) || 0) / 100;
  if (row) {
    row.chargeId = charge.id;
    row.amountRefunded = refundedUsd;
    if (charge.refunded || refundedUsd >= (Number(row.amount) || 0)) row.status = 'refunded';
  } else {
    billingAlert(sub.organizationId, 'refund_unmatched', { chargeId: charge.id, paymentIntentId: piId, refundedUsd });
  }
  // Review fix: Charge.refunds is not on webhook payloads with this API
  // version (includable, never expanded in events), so the refunds are listed
  // by charge. Every refund not recorded yet is added (Dashboard, Radar, us).
  for (const refund of await refundsOfCharge(charge)) {
    if (!refund?.id || (sub.refunds || []).some((r) => r.refundId === refund.id)) continue;
    if (refund.status && !['succeeded', 'pending'].includes(refund.status)) continue;
    sub.refunds.push({
      refundId: refund.id,
      invoiceId: row?.invoiceId || null,
      paymentIntentId: piId,
      amount: (Number(refund.amount) || 0) / 100,
      currency: (refund.currency || charge.currency || 'usd').toUpperCase(),
      reason: refund.metadata?.suparank_reason || 'stripe',
    });
  }
  await sub.save();
}

/** The refunds of a charge: listed from Stripe, else whatever the payload holds. */
async function refundsOfCharge(charge) {
  const inline = charge?.refunds?.data || [];
  if (!charge?.id || !stripe.refunds?.list) return inline;
  try {
    const out = [];
    const listed = stripe.refunds.list({ charge: charge.id, limit: 100 });
    if (listed && typeof listed[Symbol.asyncIterator] === 'function') {
      for await (const r of listed) out.push(r); // auto-pagination
    } else {
      out.push(...((await listed)?.data || []));
    }
    return out.length ? out : inline;
  } catch (err) {
    console.error(`[webhook] could not list the refunds of charge=${charge.id}:`, err.message);
    return inline;
  }
}

/**
 * Money review: move unspent credits of a pack between the general balance and
 * a dispute hold, in one transaction with its ledger row. `amount` < 0 holds,
 * > 0 gives back. Idempotent through the unique metadata.stripeSessionId.
 * Returns the credits moved (absolute).
 */
async function movePackDisputeCredits({ orgId, piId, disputeId, chargeId, amount, key, description }) {
  if (!amount) return 0;
  const Credit = require('../models/Credit');
  const mongoose = require('mongoose');
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const filter = amount < 0
        ? { organizationId: orgId, generalCredits: { $gte: -amount } }
        : { organizationId: orgId };
      const updated = await Credit.findOneAndUpdate(filter, { $inc: { generalCredits: amount } }, { new: true, session });
      if (!updated) throw Object.assign(new Error('balance moved'), { code: 'BALANCE_MOVED' });
      await CreditTransaction.create([{
        organizationId: orgId,
        type: 'adjustment',
        amount,
        pool: 'general',
        description,
        metadata: { stripeSessionId: key, packRefundOf: piId, packDisputeOf: disputeId, chargeId },
        balanceAfter: updated.generalCredits,
        status: 'confirmed',
      }], { session });
    });
    return Math.abs(amount);
  } catch (err) {
    if (require('../utils/mongoErrors').isDuplicateKeyError(err)) return 0;
    throw err;
  } finally {
    session.endSession();
  }
}

/**
 * Money review: a disputed credit-pack charge holds the pack's unspent
 * credits (like a refund clawback, fraction 1) until the dispute closes; a
 * won dispute gives them back (handleDisputeClosed). Returns true for a pack.
 */
async function holdDisputedPack(dispute, charge) {
  const piId = idOf(charge?.payment_intent);
  if (!piId) return false;
  const purchase = await CreditTransaction.findOne({ type: 'purchase', 'metadata.paymentIntentId': piId }).lean();
  if (!purchase) return false;
  const orgId = purchase.organizationId;
  const packCredits = Number(purchase.metadata?.credits || purchase.amount) || 0;
  const already = await CreditTransaction.aggregate([
    { $match: { organizationId: orgId, type: 'adjustment', 'metadata.packRefundOf': piId } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  const want = Math.max(0, packCredits - Math.abs(Math.min(0, already[0]?.total || 0)));
  const Credit = require('../models/Credit');
  const credit = await Credit.findOne({ organizationId: orgId }).select('generalCredits').lean();
  const take = Math.min(want, Math.max(0, credit?.generalCredits || 0));
  const held = await movePackDisputeCredits({
    orgId, piId, disputeId: dispute.id, chargeId: charge.id, amount: -take,
    key: `pack_dispute:${dispute.id}`, description: 'Credit pack disputed: unspent credits held',
  });
  auditService.record({
    organizationId: orgId,
    userId: null,
    actorEmail: 'stripe',
    action: 'billing.credit_pack_disputed',
    resourceId: charge.id,
    meta: { paymentIntentId: piId, disputeId: dispute.id, packCredits, held, wanted: want },
  });
  if (held < want) billingAlert(orgId, 'pack_dispute_credits_spent', { paymentIntentId: piId, disputeId: dispute.id, wanted: want, held });
  return true;
}

/** charge.dispute.closed: a won dispute gives held pack credits back and lifts the flag. */
async function handleDisputeClosed(dispute) {
  const won = dispute.status === 'won' || dispute.status === 'warning_closed';
  const holds = await CreditTransaction.find({ type: 'adjustment', 'metadata.packDisputeOf': dispute.id })
    .select('organizationId amount metadata').lean();
  if (won && holds.length) {
    const orgId = holds[0].organizationId;
    const net = holds.reduce((n, h) => n + (Number(h.amount) || 0), 0);
    if (net < 0) {
      await movePackDisputeCredits({
        orgId, piId: holds[0].metadata?.packRefundOf || null, disputeId: dispute.id, chargeId: holds[0].metadata?.chargeId || null,
        amount: -net, key: `pack_dispute_won:${dispute.id}`, description: 'Credit pack dispute won: credits returned',
      });
    }
  }
  let customerId = null;
  try {
    const chargeId = idOf(dispute.charge);
    const charge = chargeId && stripe.charges?.retrieve ? await stripe.charges.retrieve(chargeId) : null;
    customerId = idOf(charge?.customer);
  } catch (err) {
    console.error(`[webhook] dispute ${dispute.id}: charge read failed:`, err.message);
  }
  const sub = customerId ? await Subscription.findOne({ stripeCustomerId: customerId }) : null;
  billingAlert(sub?.organizationId || holds[0]?.organizationId || null, 'dispute_closed', {
    disputeId: dispute.id, status: dispute.status, customerId, packCreditsReturned: won && holds.length > 0,
  });
  if (sub && won && sub.riskFlag === 'dispute') {
    sub.riskFlag = null;
    sub.disputedAt = null;
    await sub.save();
    invalidateOrgEntitlement(sub.organizationId);
  }
}

/** charge.dispute.created: flag the account, alert, hold new paid add-ons. */
async function handleDisputeCreated(dispute) {
  let customerId = null;
  let charge = null;
  try {
    const chargeId = idOf(dispute.charge);
    charge = chargeId && stripe.charges?.retrieve ? await stripe.charges.retrieve(chargeId) : null;
    customerId = idOf(charge?.customer);
  } catch (err) {
    console.error(`[webhook] dispute ${dispute.id}: charge read failed:`, err.message);
  }
  // A disputed credit pack: its unspent credits are held until the dispute closes.
  if (charge) {
    try {
      await holdDisputedPack(dispute, charge);
    } catch (err) {
      console.error(`[webhook] dispute ${dispute.id}: pack hold failed:`, err.message);
      billingAlert(null, 'pack_dispute_hold_failed', { disputeId: dispute.id, message: err.message });
    }
  }
  const sub = customerId ? await Subscription.findOne({ stripeCustomerId: customerId }) : null;
  billingAlert(sub?.organizationId || null, 'dispute_created', {
    disputeId: dispute.id, amount: dispute.amount, reason: dispute.reason, customerId,
  });
  if (!sub) return;
  sub.disputedAt = sub.disputedAt || new Date();
  sub.riskFlag = 'dispute';
  await sub.save();
  invalidateOrgEntitlement(sub.organizationId);
}

/**
 * radar.early_fraud_warning.created: refund the charge in full and cancel the
 * subscription at once (Stripe's recommendation: a refund avoids the dispute).
 */
async function handleEarlyFraudWarning(efw) {
  const chargeId = idOf(efw.charge);
  let charge = null;
  try {
    charge = chargeId && stripe.charges?.retrieve ? await stripe.charges.retrieve(chargeId) : null;
  } catch (err) {
    console.error(`[webhook] EFW ${efw.id}: charge read failed:`, err.message);
  }
  const customerId = idOf(charge?.customer);
  const sub = customerId ? await Subscription.findOne({ stripeCustomerId: customerId }) : null;
  billingAlert(sub?.organizationId || null, 'early_fraud_warning', { efwId: efw.id, chargeId, customerId });

  if (chargeId && !(charge && charge.refunded)) {
    await stripe.refunds.create(
      { charge: chargeId, reason: 'fraudulent', metadata: { suparank_reason: 'early_fraud_warning' } },
      { idempotencyKey: `efw-refund-${efw.id}` }
    );
  }
  if (sub?.stripeSubscriptionId && LIVE_STATUSES.includes(sub.status)) {
    try {
      await stripe.subscriptions.cancel(sub.stripeSubscriptionId, { prorate: false });
    } catch (err) {
      if (!(err?.code === 'resource_missing' || err?.statusCode === 404)) throw err;
    }
  }
  if (sub) {
    sub.riskFlag = 'early_fraud_warning';
    await sub.save();
  }
}

module.exports = {
  handleWebhook,
  handleCheckoutCompleted,
  fulfillCreditPackPurchase,
  // exported for tests
  handleSubscriptionUpdated,
  handleSubscriptionDeleted,
  handleDisputeClosed,
  handlePaymentFailed,
  handlePaymentSucceeded,
  handleTrialWillEnd,
  handleChargeRefunded,
  handleDisputeCreated,
  handleEarlyFraudWarning,
  invoiceSubscriptionId,
  invoicePaymentIntentId,
  _stripe: stripe,
  _setReadyWaitMs: (ms) => { WEBHOOK_READY_TIMEOUT_MS = ms; },
};
