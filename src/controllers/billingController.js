const Stripe = require('stripe');
const STRIPE_API_VERSION = require('../config/stripeApiVersion');
const User = require('../models/User');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Subscription = require('../models/Subscription');
const tierService = require('../services/tierService');
const { clearTierCache, invalidateOrgEntitlement, getOrgTierConfig, LIVE_STATUSES, TERMINAL_STATUSES } = tierService;
const { applyLocksForOrg } = require('../services/downgradeService');
const { getPlanFromPriceId, PRICE_TO_PLAN, EXTRA_SEAT_PRICES } = require('../config/stripePrices');
const { CREDIT_PACKS, getPackById } = require('../config/creditPacks');
const auditService = require('../services/auditService');
const { pinnedOrgId, refuseOutsidePin } = require('../utils/orgPin');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION });

// Phase 10: append-only audit row for owner cash actions. Fire-and-forget —
// auditService.record never throws and must not block the billing response.
function auditBilling(req, org, action, meta = null) {
  auditService.record({
    organizationId: org._id,
    userId: req.user.userId,
    actorEmail: req.user.email,
    action,
    resource: 'billing',
    meta,
    ip: req.ip,
    impersonatedBy: req.user.impersonatedBy || null,
  });
}

const { appUrl } = require('../config/appUrl');

// The canonical app origin (APP_URL, else FRONTEND_URL). Every Stripe
// success/cancel/return URL below is built from it unless the flow started on
// the org's own verified custom domain (see returnBaseUrl).
const APP_URL = appUrl();

/**
 * BIL-16 / DOM-11: where Stripe sends the owner back. Session cookies are
 * host-only, so the owner must return to the host the flow started on: the
 * request's verified tenant host (contract C3) when it belongs to the org
 * being billed, else the platform origin. Never resolveBaseUrl(orgId): an
 * owner who started on the platform host would come back signed out.
 */
async function returnBaseUrl(req, orgId) {
  try {
    const tenant = await require('../services/domainService').resolveTenantFromRequest(req);
    if (tenant?.hostname && tenant.orgId && String(tenant.orgId) === String(orgId)) {
      return `https://${tenant.hostname}`;
    }
  } catch (err) {
    console.error('[billing] tenant return URL lookup failed:', err.message);
  }
  return APP_URL;
}

// C11: one live Stripe subscription per org (D4). A second checkout while one
// exists (including past_due or unpaid) would double-bill the customer.
function subscriptionExists(res, existing = null) {
  return res.status(409).json({
    error: 'This organization already has a subscription. Manage it from the billing page.',
    code: 'SUBSCRIPTION_EXISTS',
    ...(existing ? { existingSubscription: existing } : {}),
  });
}

/**
 * R3-3: the Stripe status of a tracked subscription, or null when Stripe
 * could not be asked. A subscription Stripe no longer has reads as
 * 'canceled'. `prefetched` skips the call when the caller already has it.
 */
async function stripeStatusOf(stripeSubscriptionId, prefetched = undefined) {
  if (prefetched !== undefined) return prefetched?.status || null;
  try {
    const s = await stripe.subscriptions.retrieve(stripeSubscriptionId);
    return s?.status || null;
  } catch (err) {
    if (err?.code === 'resource_missing' || err?.statusCode === 404) return 'canceled';
    console.error(`[billing] could not re-read sub=${stripeSubscriptionId}:`, err.message);
    return null;
  }
}

/**
 * R3-3: a local row in a LIVE status that Stripe has already ended (an
 * incomplete sub Stripe expired, or a past_due row whose update the old enum
 * could not save) used to block checkout forever with SUBSCRIPTION_EXISTS.
 * When Stripe says the subscription is over, store that status here (the
 * save hook clears pastDueSince), re-read the tier and apply the Free locks.
 * Returns true when the row was ended. Any doubt (Stripe unreachable, a live
 * status) leaves the row alone.
 */
async function endIfGoneInStripe(sub, prefetched = undefined) {
  if (!sub?.stripeSubscriptionId) return false;
  const status = await stripeStatusOf(sub.stripeSubscriptionId, prefetched);
  if (!status || !TERMINAL_STATUSES.includes(status)) return false;
  sub.status = status;
  await sub.save();
  console.log(`[billing] stale local row ended: org=${sub.organizationId} sub=${sub.stripeSubscriptionId} status=${status}`);
  invalidateOrgEntitlement(sub.organizationId);
  applyLocksForOrg(sub.organizationId).catch((err) =>
    console.error(`[downgradeService] stale row lock error for org=${sub.organizationId}:`, err.message)
  );
  return true;
}

/**
 * D18d: true while the billing contact changed (an ownership transfer set
 * billingContactChangedAt) and the current owner has not dismissed the
 * notice since. A second transfer shows it again.
 */
function billingContactNoticeDue(sub) {
  const changed = sub?.billingContactChangedAt ? new Date(sub.billingContactChangedAt) : null;
  if (!changed || Number.isNaN(changed.getTime())) return false;
  const seen = sub.billingContactNoticeSeenAt ? new Date(sub.billingContactNoticeSeenAt) : null;
  return !seen || Number.isNaN(seen.getTime()) || seen < changed;
}

// The subscription line item: the one whose price maps to a plan (a seat
// add-on item may come first once seats are sold, BIL-10).
function planItem(stripeSub) {
  const items = stripeSub?.items?.data || [];
  return items.find((it) => getPlanFromPriceId(it?.price?.id)) || items[0];
}

// Convert Stripe Unix timestamps (seconds) to Date objects
function parseStripeDate(ts) {
  if (!ts) return undefined;
  const date = new Date(typeof ts === 'number' && ts < 1e12 ? ts * 1000 : ts);
  return isNaN(date.getTime()) ? undefined : date;
}

// "December 31, 2026" (UTC), the date style of the billing emails.
function formatEmailDate(d) {
  return new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/**
 * R6-3: whether the plan can buy extra seats (a seat price exists for its
 * billing interval). When it cannot, the code updateExtraSeats answers with,
 * so the billing page can hide the seat card before the owner tries.
 * Yearly plans have no seat price until the owner creates one
 * (stripePrices.js, STRIPE-LIVE-CUTOVER.md).
 */
function seatPurchaseInfo(planId) {
  if (planId && EXTRA_SEAT_PRICES[planId]) {
    return { extraSeatsPurchasable: true, extraSeatsUnavailableCode: null };
  }
  return {
    extraSeatsPurchasable: false,
    extraSeatsUnavailableCode: String(planId || '').endsWith('-yearly') ? 'SEATS_YEARLY_UNAVAILABLE' : 'SEATS_NOT_CONFIGURED',
  };
}

// Plan metadata (prices filled in after Stripe Dashboard setup)
const PLAN_INFO = {
  free: { name: 'Free', optimizations: 1, aiModel: 'Basic' },
  'standard-monthly': { name: 'Standard', optimizations: 30, aiModel: 'Advanced' },
  'standard-yearly': { name: 'Standard', optimizations: 30, aiModel: 'Advanced' },
  // BIL-19: the pricing page sells these as 'Advanced'.
  'pro-monthly': { name: 'Pro', optimizations: -1, aiModel: 'Advanced' },
  'pro-yearly': { name: 'Pro', optimizations: -1, aiModel: 'Advanced' },
  'agency-monthly': { name: 'Agency', optimizations: -1, aiModel: 'Advanced' },
  'agency-yearly': { name: 'Agency', optimizations: -1, aiModel: 'Advanced' },
};

// ─── HELPERS ─────────────────────────────────────────────────

/**
 * Validate that the authenticated user is the owner of the given org.
 * Returns the org document on success, or sends a 400/403 and returns null.
 */
async function validateOrgOwner(req, res, orgId) {
  if (!orgId) {
    res.status(400).json({ error: 'orgId is required' });
    return null;
  }

  // D36: a tenant-pinned session (D11) manages only the pinned org's billing.
  if (refuseOutsidePin(req, res, orgId)) return null;

  const org = await Organization.findById(orgId).lean();
  if (!org) {
    res.status(404).json({ error: 'Organization not found' });
    return null;
  }

  if (!org.ownerId.equals(req.user.userId)) {
    res.status(403).json({ error: 'Only the organization owner can manage billing' });
    return null;
  }

  return org;
}

/**
 * Reuse the org's existing Stripe customer, or create one if none exists.
 * Shared by the subscription checkout and the credit-pack checkout so both
 * flows attach to the SAME per-organization customer. Behavior is identical
 * to the previously-inline logic in createCheckoutSession.
 */
async function getOrCreateStripeCustomer(org, user, orgId) {
  const existingSub = await Subscription.findOne({ organizationId: orgId });
  // Reuse a customer from either the Subscription (platform sub flow) or the
  // Organization (persisted below). Credit-pack purchases can happen for orgs
  // with no Subscription row, so without persisting we'd mint a duplicate
  // Stripe customer on every purchase and fragment the org's billing history.
  let customerId = existingSub?.stripeCustomerId || org.stripeCustomerId;

  if (!customerId) {
    const customer = await stripe.customers.create({
      email: user.email,
      name: `${org.name} (${user.profile?.name || user.email})`,
      metadata: {
        organizationId: orgId.toString(),
        userId: user._id.toString(),
      },
    });
    customerId = customer.id;
    // Persist on the Organization so future purchases reuse this customer even
    // when there's no Subscription row yet. (The subscription webhook still
    // writes Subscription.stripeCustomerId for the platform sub flow.)
    await Organization.updateOne({ _id: orgId }, { stripeCustomerId: customerId }).catch(() => {});
  }

  return customerId;
}

// ─── GET SUBSCRIPTION ─────────────────────────────────────────

const getSubscription = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.query.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    // BIL-2 / C13: every subscription that still exists in Stripe, with its
    // real status. A past_due subscriber used to get 'Free' here, with no
    // card to update and a checkout button that created a second subscription.
    let sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: LIVE_STATUSES },
      stripeSubscriptionId: { $exists: true, $ne: null },
      planId: { $exists: true, $ne: null },
    });

    // If local record exists but dates are missing, refresh from Stripe
    if (sub && !sub.currentPeriodEnd) {
      try {
        const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
        const subItem = planItem(stripeSub);
        sub.currentPeriodStart = parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start);
        sub.currentPeriodEnd = parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end);
        await sub.save();
        console.log(`Refreshed missing dates from Stripe for org=${orgId}`);
      } catch (err) {
        console.error('Failed to refresh dates from Stripe:', err.message);
      }
    }

    // Fallback: if no local record, check Stripe directly and sync
    let existingSub = null;
    if (!sub) {
      // Check if there's an existing subscription for this org with a Stripe customer
      existingSub = await Subscription.findOne({ organizationId: orgId });
      if (existingSub?.stripeCustomerId) {
        // No status filter: Stripe then lists every subscription that is not
        // canceled. incomplete_expired is dropped here (terminal).
        const stripeSubs = await stripe.subscriptions.list({
          customer: existingSub.stripeCustomerId,
          limit: 10,
          expand: ['data.default_payment_method'],
        });
        const liveSubs = (stripeSubs.data || [])
          .filter((x) => !TERMINAL_STATUSES.includes(x.status))
          .sort((a, b) => (b.created || 0) - (a.created || 0));

        if (liveSubs.length > 0) {
          const stripeSub = liveSubs[0];
          const priceId = planItem(stripeSub)?.price?.id;
          const planId = getPlanFromPriceId(priceId);

          if (planId) {
            const paymentMethod = stripeSub.default_payment_method;
            const subItem = planItem(stripeSub);
            sub = await Subscription.findOneAndUpdate(
              { organizationId: orgId },
              {
                organizationId: orgId,
                userId: req.user.userId,
                stripeCustomerId: existingSub.stripeCustomerId,
                stripeSubscriptionId: stripeSub.id,
                planId,
                status: stripeSub.status,
                // D4: findOneAndUpdate skips the model's save hook.
                pastDueSince: stripeSub.status === 'past_due'
                  ? (existingSub.status === 'past_due' && existingSub.pastDueSince ? existingSub.pastDueSince : new Date())
                  : null,
                currentPeriodStart: parseStripeDate(subItem?.current_period_start || stripeSub.current_period_start),
                currentPeriodEnd: parseStripeDate(subItem?.current_period_end || stripeSub.current_period_end),
                cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
                canceledAt: stripeSub.canceled_at ? parseStripeDate(stripeSub.canceled_at) : undefined,
                defaultPaymentMethod: paymentMethod?.card
                  ? {
                      brand: paymentMethod.card.brand,
                      last4: paymentMethod.card.last4,
                      expMonth: paymentMethod.card.exp_month,
                      expYear: paymentMethod.card.exp_year,
                    }
                  : undefined,
              },
              { upsert: true, new: true }
            );
            console.log(`Synced subscription from Stripe: org=${orgId} plan=${planId} status=${stripeSub.status}`);
            invalidateOrgEntitlement(orgId);
          }
        }
      }
    }

    // D18d: one Subscription row per org, so the live row (or the ended one)
    // carries the billing-contact notice state. Owner only (validateOrgOwner).
    const billingContactChanged = billingContactNoticeDue(sub || existingSub);
    const freeAnswer = () => res.json({
      subscription: null,
      plan: PLAN_INFO.free,
      planId: 'free',
      status: 'active',
      billingContactChanged,
    });

    if (!sub) return freeAnswer();

    const planInfo = PLAN_INFO[sub.planId] || PLAN_INFO.free;

    // Fetch live subscription from Stripe for price info and schedule checks
    let pendingPlanChange = null;
    let billing = null;
    let stripeSub;
    try {
      stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
    } catch (err) {
      // R3-3: a subscription Stripe no longer has is over (stripeStatusOf).
      if (err?.code === 'resource_missing' || err?.statusCode === 404) stripeSub = { status: 'canceled' };
      else console.error('Failed to check subscription schedule:', err.message);
    }
    // R3-3: a stale local row (Stripe already ended it) is written back, so
    // the page shows Free and checkout is offered again.
    if (stripeSub && await endIfGoneInStripe(sub, stripeSub)) return freeAnswer();
    if (stripeSub) try {
      // Extract actual price from Stripe
      const subItem = planItem(stripeSub);
      if (subItem?.price) {
        billing = {
          amount: (subItem.price.unit_amount || 0) / 100,
          currency: (subItem.price.currency || 'usd').toUpperCase(),
          interval: subItem.price.recurring?.interval || 'month',       // "month" | "year"
          intervalCount: subItem.price.recurring?.interval_count || 1,
        };
      }

      if (stripeSub.schedule) {
        const schedule = await stripe.subscriptionSchedules.retrieve(stripeSub.schedule);
        const now = Date.now() / 1000;
        const nextPhase = schedule.phases?.find((p) => p.start_date > now);

        if (nextPhase) {
          const nextPriceId = nextPhase.items?.[0]?.price;
          const priceIdStr = typeof nextPriceId === 'string' ? nextPriceId : nextPriceId?.id;
          const nextPlanId = getPlanFromPriceId(priceIdStr);

          if (nextPlanId && nextPlanId !== sub.planId) {
            const nextPlanInfo = PLAN_INFO[nextPlanId] || {};
            const nextInterval = nextPlanId.includes('yearly') ? 'Yearly' : 'Monthly';
            const currentInterval = sub.planId.includes('yearly') ? 'Yearly' : 'Monthly';
            const isSameTier = nextPlanInfo.name === (PLAN_INFO[sub.planId] || {}).name;
            pendingPlanChange = {
              planId: nextPlanId,
              planName: isSameTier
                ? `${nextPlanInfo.name} ${nextInterval}`
                : nextPlanInfo.name || nextPlanId,
              currentPlanName: isSameTier
                ? `${(PLAN_INFO[sub.planId] || {}).name} ${currentInterval}`
                : undefined,
              effectiveDate: new Date(nextPhase.start_date * 1000).toISOString(),
            };
          }
        }
      }
    } catch (err) {
      console.error('Failed to check subscription schedule:', err.message);
    }

    // C13: past_due (and unpaid) are visible as `status` and
    // `subscription.status`. `paymentFailed` tells the page to show "Payment
    // failed. Update your card." with the portal button, and
    // `latestInvoiceUrl` is the hosted page where the open invoice can be paid.
    const paymentFailed = ['past_due', 'unpaid', 'incomplete'].includes(sub.status);
    let latestInvoiceUrl = null;
    if (paymentFailed) {
      const failed = (sub.paymentHistory || [])
        .filter((p) => p.status === 'failed' && p.invoiceUrl)
        .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
      latestInvoiceUrl = failed[0]?.invoiceUrl || null;
    }

    res.json({
      subscription: {
        planId: sub.planId,
        status: sub.status,
        currentPeriodStart: sub.currentPeriodStart,
        currentPeriodEnd: sub.currentPeriodEnd,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        canceledAt: sub.canceledAt,
        defaultPaymentMethod: sub.defaultPaymentMethod,
      },
      plan: planInfo,
      planId: sub.planId,
      status: sub.status,
      paymentFailed,
      // D4: whether the paid tier still applies (past_due inside the grace).
      paidAccess: tierService.isPaidSubscription(sub),
      latestInvoiceUrl,
      extraSeats: sub.purchasedExtraSeats || 0,
      // R6-3: false on plans that cannot buy seats (yearly today), with the
      // code POST /billing/extra-seats would answer.
      ...seatPurchaseInfo(sub.planId),
      billing,
      pendingPlanChange,
      billingContactChanged,
    });
  } catch (error) {
    console.error('Get subscription error:', error);
    res.status(500).json({ error: 'Failed to get subscription' });
  }
};

// ─── BILLING CONTACT NOTICE (D18d) ───────────────────────────

/**
 * POST /billing/billing-contact-notice/seen { orgId } — the owner dismissed
 * the one-time "Billing contact changed. Check the payment method." notice.
 * Owner only. Impersonation is refused upstream (C7, mutating /api/billing).
 */
const markBillingContactNoticeSeen = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    await Subscription.updateOne(
      { organizationId: orgId, billingContactChangedAt: { $ne: null } },
      { $set: { billingContactNoticeSeenAt: new Date() } }
    );
    res.json({ billingContactChanged: false });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid orgId' });
    console.error('Billing contact notice error:', error);
    res.status(500).json({ error: 'Failed to update the notice' });
  }
};

// ─── CREATE CHECKOUT SESSION ──────────────────────────────────

const createCheckoutSession = async (req, res) => {
  try {
    const { priceId } = req.body;
    const orgId = pinnedOrgId(req, req.body?.orgId);

    if (!priceId) {
      return res.status(400).json({ error: 'Price ID is required' });
    }

    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Create or retrieve Stripe customer per organization
    const customerId = await getOrCreateStripeCustomer(org, user, orgId);

    // D4 / BIL-2: refuse while the org has any subscription that still exists
    // in Stripe (active, trialing, past_due, unpaid, paused, incomplete). A
    // past_due owner used to be sold a second subscription while Stripe kept
    // retrying the first one (double billing). 409 SUBSCRIPTION_EXISTS.
    const liveSub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: LIVE_STATUSES },
      stripeSubscriptionId: { $exists: true, $ne: null },
    });

    // R3-3: unless Stripe says that subscription is already over (a stale
    // local row), in which case the row is ended and checkout goes on.
    if (liveSub && !(await endIfGoneInStripe(liveSub))) {
      return subscriptionExists(res, { planId: liveSub.planId, status: liveSub.status });
    }

    // Also check Stripe directly (the webhook may not have run yet). No status
    // filter: Stripe lists every subscription that is not canceled.
    const stripeSubscriptions = await stripe.subscriptions.list({
      customer: customerId,
      limit: 10,
    });
    const liveInStripe = (stripeSubscriptions.data || []).find((x) => !TERMINAL_STATUSES.includes(x.status));

    if (liveInStripe) {
      return subscriptionExists(res, { status: liveInStripe.status });
    }

    // Wave 1 (§4c-9): the upgrade surface that led here, threaded into Stripe
    // metadata so a completed subscription can be attributed to the surface
    // that sold it — client events alone stop at checkout-start. Strictly
    // sanitized: client-supplied, and Stripe metadata is forever.
    const surface = typeof req.body?.surface === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(req.body.surface)
      ? req.body.surface
      : null;

    // BIL-16: return to the host the owner started on. On a tenant host the
    // marketing /pricing page does not exist, so cancel goes to billing.
    const base = await returnBaseUrl(req, orgId);
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      payment_method_types: ['card'],
      payment_method_collection: 'if_required',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${base}/settings/billing?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: base === APP_URL ? `${APP_URL}/pricing` : `${base}/settings/billing`,
      metadata: {
        organizationId: orgId.toString(),
        userId: user._id.toString(),
        ...(surface ? { surface } : {}),
      },
      subscription_data: {
        metadata: {
          organizationId: orgId.toString(),
          userId: user._id.toString(),
          ...(surface ? { surface } : {}),
        },
      },
    });

    auditBilling(req, org, 'billing.checkout_started', { priceId, plan: PRICE_TO_PLAN[priceId] || null, surface });

    // Wave 5 (§9 P3-1): recorded SERVER-side. The client also emits this, but
    // only from /pricing and /settings/billing — routes with no
    // /workspace/<n>/ segment, so the ingest path (which derives org from the
    // workspace and correctly refuses to trust a client-supplied one) leaves
    // organizationId null and the org-denominated funnel stage reads zero.
    // Here the org is already resolved AND ownership-checked, and it is the
    // same id that goes into Stripe metadata above — so this stage and the
    // subscription stage denominate identically.
    try {
      const { recordObservation } = require('./observeController');
      recordObservation(
        'checkout_started',
        { orgId, surface, plan: PRICE_TO_PLAN[priceId] || null },
        req.user?.userId,
        req.user?.impersonatedBy
      );
    } catch { /* telemetry must never break a checkout */ }

    res.json({ url: session.url, sessionId: session.id });
  } catch (error) {
    console.error('Create checkout session error:', error);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
};

// ─── CREATE CUSTOMER PORTAL ───────────────────────────────────

const createCustomerPortal = async (req, res) => {
  try {
    const { flow } = req.body || {};
    const orgId = pinnedOrgId(req, req.body?.orgId);

    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const sub = await Subscription.findOne({
      organizationId: orgId,
      stripeCustomerId: { $exists: true, $ne: null },
    });

    if (!sub?.stripeCustomerId) {
      return res.status(400).json({ error: 'No billing account found for this organization' });
    }

    const portalParams = {
      customer: sub.stripeCustomerId,
      return_url: `${await returnBaseUrl(req, orgId)}/settings/billing`,
    };

    // If flow is 'subscription_update', go directly to plan switching
    if (flow === 'subscription_update') {
      const activeSub = await Subscription.findOne({
        organizationId: orgId,
        status: { $in: ['active', 'trialing'] },
        stripeSubscriptionId: { $exists: true, $ne: null },
      });

      if (activeSub) {
        // Release any pending schedule first — Stripe blocks flow_data when a schedule exists
        try {
          const stripeSub = await stripe.subscriptions.retrieve(activeSub.stripeSubscriptionId);
          if (stripeSub.schedule) {
            await stripe.subscriptionSchedules.release(stripeSub.schedule);
            console.log(`Released schedule ${stripeSub.schedule} before portal update flow`);
          }
        } catch (err) {
          console.error('Failed to release schedule before portal:', err.message);
        }

        portalParams.flow_data = {
          type: 'subscription_update',
          subscription_update: {
            subscription: activeSub.stripeSubscriptionId,
          },
        };
      }
    }

    const session = await stripe.billingPortal.sessions.create(portalParams);

    auditBilling(req, org, 'billing.portal_opened', { flow: flow || 'manage' });
    res.json({ url: session.url });
  } catch (error) {
    console.error('Create customer portal error:', error);
    res.status(500).json({ error: 'Failed to create customer portal' });
  }
};

// ─── REVOKE SCHEDULED CHANGE ─────────────────────────────────

const revokeScheduledChange = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing', 'past_due'] },
      stripeSubscriptionId: { $exists: true, $ne: null },
    });

    if (!sub) {
      return res.status(404).json({ error: 'No active subscription found' });
    }

    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
    if (!stripeSub.schedule) {
      return res.status(400).json({ error: 'No pending plan change to revoke' });
    }

    // Release the schedule — keeps current plan, removes the pending change
    await stripe.subscriptionSchedules.release(stripeSub.schedule);

    auditBilling(req, org, 'billing.plan_change_revoked');
    res.json({ message: 'Pending plan change revoked' });
  } catch (error) {
    console.error('Revoke scheduled change error:', error);
    res.status(500).json({ error: 'Failed to revoke scheduled change' });
  }
};

// ─── CANCEL SUBSCRIPTION ─────────────────────────────────────

const cancelSubscription = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    // D4: a past_due owner may cancel too (Stripe keeps retrying until then).
    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing', 'past_due'] },
    });

    if (!sub) {
      return res.status(404).json({ error: 'No active subscription found' });
    }

    // If there's a pending schedule (e.g. downgrade), release it first
    let stripePeriodEnd = null;
    try {
      const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
      const item = planItem(stripeSub);
      stripePeriodEnd = parseStripeDate(item?.current_period_end || stripeSub?.current_period_end) || null;
      if (stripeSub.schedule) {
        await stripe.subscriptionSchedules.release(stripeSub.schedule);
        console.log(`Released schedule ${stripeSub.schedule} before cancellation`);
      }
    } catch (err) {
      console.error('Failed to release schedule before cancel:', err.message);
    }

    // Always cancel at period end — user keeps access until billing period expires
    await stripe.subscriptions.update(sub.stripeSubscriptionId, {
      cancel_at_period_end: true,
    });
    sub.cancelAtPeriodEnd = true;
    sub.canceledAt = new Date();
    // The user's own cancel: cancel-deletion must not resume it (V-BS-16).
    sub.cancelReason = null;
    await sub.save();

    clearTierCache();

    auditBilling(req, org, 'billing.subscription_canceled', { cancelAtPeriodEnd: true });

    // BIL-19 / R4-7: tell the owner what ends and when. SupaRank's own
    // billing mail (D14): platform brand and sender, platform billing link.
    // Best effort: notifyOwner never throws.
    const endsAt = sub.currentPeriodEnd || stripePeriodEnd;
    if (endsAt) {
      await notifyOwner(orgId, 'subscription_cancel_scheduled', {
        planName: (PLAN_INFO[sub.planId] || {}).name || 'paid',
        endDate: formatEmailDate(endsAt),
        billingUrl: `${APP_URL}/settings/billing`,
      });
    } else {
      console.error(`[email] subscription_cancel_scheduled skipped for org=${orgId}: no period end`);
    }

    res.json({ message: 'Subscription will cancel at end of billing period' });
  } catch (error) {
    console.error('Cancel subscription error:', error);
    res.status(500).json({ error: 'Failed to cancel subscription' });
  }
};

// ─── CANCEL PREVIEW (BIL-19) ─────────────────────────────────

/**
 * GET /billing/cancel-preview?orgId= — read-only dry run of what the Free
 * plan locks when the subscription ends, so the cancel dialog can say it
 * before the owner confirms. Counts mirror downgradeService.applyLocksForOrg
 * (client-billed workspaces and their client logins are exempt).
 * Owner only, like every billing read.
 */
const getCancelPreview = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.query.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const Workspace = require('../models/Workspace');
    const Content = require('../models/Content');
    const AiTracker = require('../models/AiTracker');
    const seatService = require('../services/seatService');
    const downgradeService = require('../services/downgradeService');

    const { tier, config } = await getOrgTierConfig(orgId);
    const free = (await tierService.getTierConfig('free')) || {};
    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: LIVE_STATUSES },
    }).select('currentPeriodEnd planId').lean();

    const exemptWs = await downgradeService.getClientBilledWorkspaceIds(orgId).catch(() => new Set());
    const exemptMembers = await downgradeService.getClientBilledMemberIds(orgId, exemptWs).catch(() => new Set());

    const workspaces = await Workspace.find({ organizationId: orgId }).select('_id').lean();
    const wsIds = workspaces.map((w) => w._id);
    const countedWs = workspaces.filter((w) => !exemptWs.has(String(w._id))).length;

    // MEM-5 / BIL-3: the seat class comes from the one shared rule
    // (seatService.memberConsumesSeat), like downgradeService.lockMembers.
    const [members, editGrantUserIds] = await Promise.all([
      OrgMember.find({ organizationId: orgId }).select('_id userId role accessScope').lean(),
      seatService.getEditGrantUserIds(orgId),
    ]);
    const isSeat = (m) => seatService.memberConsumesSeat(m, editGrantUserIds);
    const editors = members.filter(isSeat).length;
    const viewers = members.filter((m) => !isSeat(m) && !exemptMembers.has(String(m._id))).length;

    const over = (count, limit, offset = 0) => (limit == null ? 0 : Math.max(0, count - Math.max(0, limit - offset)));
    const lockableWsIds = wsIds.filter((id) => !exemptWs.has(String(id)));

    const [paidContent, monitorsOverCap] = await Promise.all([
      lockableWsIds.length
        ? Content.countDocuments({ workspaceId: { $in: lockableWsIds }, createdOnPlan: 'paid', locked: { $ne: true } })
        : 0,
      wsIds.length && free.maxAiTrackerPlatforms != null
        ? AiTracker.countDocuments({
          workspaceId: { $in: wsIds },
          $expr: { $gt: [{ $size: { $ifNull: ['$defaultModels', []] } }, free.maxAiTrackerPlatforms] },
        })
        : 0,
    ]);

    res.json({
      currentTier: tier,
      targetTier: 'free',
      accessUntil: sub?.currentPeriodEnd || null,
      whiteLabelLost: Boolean(config?.custom?.whiteLabel) && !free?.custom?.whiteLabel,
      locks: {
        workspaces: over(countedWs, free.maxWorkspaces),
        editors: over(editors, free.maxSeats, 1), // the owner takes one seat
        clientViewers: over(viewers, free.clientViewers),
        paidContent,
      },
      // Monitors with more engines than Free allows keep their settings, but
      // scans run only the first engines Free allows until the next upgrade.
      monitorsOverEngineCap: monitorsOverCap,
      freeEngineCap: free.maxAiTrackerPlatforms ?? null,
    });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid orgId' });
    console.error('Cancel preview error:', error);
    res.status(500).json({ error: 'Failed to load cancel preview' });
  }
};

// ─── REACTIVATE SUBSCRIPTION ──────────────────────────────────

const reactivateSubscription = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing', 'past_due'] },
      cancelAtPeriodEnd: true,
    });

    if (!sub) {
      return res.status(404).json({ error: 'No canceled subscription found' });
    }

    // Verify the subscription still exists and is active on Stripe
    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
    if (stripeSub.status === 'canceled') {
      // Stripe already deleted it — clean up local record
      sub.status = 'canceled';
      sub.cancelAtPeriodEnd = false;
      await sub.save();
      return res.status(404).json({ error: 'Subscription has already been canceled and cannot be reactivated' });
    }

    await stripe.subscriptions.update(sub.stripeSubscriptionId, {
      cancel_at_period_end: false,
    });

    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = undefined;
    sub.cancelReason = null;
    await sub.save();

    invalidateOrgEntitlement(orgId);
    // Re-evaluate resource locks — reactivation restores the paid tier
    applyLocksForOrg(orgId).catch((err) =>
      console.error(`[downgradeService] reactivation lock error for org=${orgId}:`, err.message)
    );

    auditBilling(req, org, 'billing.subscription_reactivated');
    res.json({ message: 'Subscription reactivated' });
  } catch (error) {
    console.error('Reactivate subscription error:', error);
    res.status(500).json({ error: 'Failed to reactivate subscription' });
  }
};

// ─── GET INVOICES ─────────────────────────────────────────────

const getInvoices = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.query.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const sub = await Subscription.findOne({ organizationId: orgId });

    // No subscription at all
    if (!sub) {
      return res.json({ invoices: [] });
    }

    // If paymentHistory is empty but org has a Stripe customer, backfill once from Stripe
    if (sub.paymentHistory.length === 0 && sub.stripeCustomerId) {
      try {
        const stripeInvoices = await stripe.invoices.list({
          customer: sub.stripeCustomerId,
          limit: 24,
        });

        for (const inv of stripeInvoices.data) {
          sub.paymentHistory.push({
            invoiceId: inv.id,
            number: inv.number || inv.id,
            amount: (inv.amount_paid || 0) / 100,
            currency: (inv.currency || 'usd').toUpperCase(),
            status: inv.status === 'paid' ? 'paid' : inv.status === 'void' ? 'refunded' : inv.status,
            description: inv.lines?.data?.[0]?.description || 'Subscription',
            invoiceUrl: inv.hosted_invoice_url || null,
            pdfUrl: inv.invoice_pdf || null,
            date: new Date(inv.created * 1000),
          });
        }

        if (sub.paymentHistory.length > 0) {
          await sub.save();
          console.log(`Backfilled ${sub.paymentHistory.length} invoices from Stripe for org=${orgId}`);
        }
      } catch (err) {
        console.error('Failed to backfill invoices from Stripe:', err.message);
      }
    }

    // Sort by date descending and return
    const invoices = sub.paymentHistory
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .map((inv) => ({
        id: inv.number || inv.invoiceId,
        date: inv.date?.toISOString(),
        description: inv.description,
        amount: inv.amount?.toFixed(2),
        currency: inv.currency || 'USD',
        status: inv.status,
        invoiceUrl: inv.invoiceUrl,
        pdfUrl: inv.pdfUrl,
      }));

    res.json({ invoices });
  } catch (error) {
    console.error('Get invoices error:', error);
    res.status(500).json({ error: 'Failed to get invoices' });
  }
};

// ─── UPDATE EXTRA SEATS ─────────────────────────────────────

const updateExtraSeats = async (req, res) => {
  try {
    const { quantity } = req.body;
    const orgId = pinnedOrgId(req, req.body?.orgId);

    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const qty = parseInt(quantity, 10);
    if (isNaN(qty) || qty < 0) {
      return res.status(400).json({ error: 'Quantity must be a non-negative integer' });
    }

    // Must have an active subscription
    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing'] },
      stripeSubscriptionId: { $exists: true, $ne: null },
    });

    if (!sub) {
      return res.status(400).json({ error: 'No active subscription found' });
    }

    // Validate tier supports extra seats. BIL-10: removing seats (quantity 0)
    // is always allowed, so a seat line never keeps billing after a move to a
    // plan without extra seats.
    const { config, tier } = await getOrgTierConfig(orgId);
    const removingAll = qty === 0;
    if (!removingAll && (!config || !config.extraSeatPrice || config.extraSeatPrice <= 0)) {
      return res.status(400).json({
        error: `Extra seats are not available on the ${config?.displayName || tier} plan.`,
      });
    }

    // Get the correct extra seat price ID for this plan's billing interval
    const seatPriceId = EXTRA_SEAT_PRICES[sub.planId];
    if (!seatPriceId && !removingAll) {
      const { extraSeatsUnavailableCode: code } = seatPurchaseInfo(sub.planId);
      return res.status(400).json({
        error: code === 'SEATS_YEARLY_UNAVAILABLE'
          ? 'Extra seats are not available on yearly plans yet. Contact support to add seats.'
          : 'Extra seat pricing is not configured for this plan. Please contact support.',
        code,
      });
    }

    // If reducing seats, ensure we don't go below currently occupied extra seats.
    // Phase 9: count EDITOR seats only (org-wide members + owner + pending
    // org-wide invites) — free client viewers must not inflate seat occupancy.
    if (qty < (sub.purchasedExtraSeats || 0)) {
      const { seatsUsed } = await require('../services/seatService').getSeatUsage(orgId);
      const baseSeats = config?.maxSeats || 0;
      const occupiedExtraSeats = Math.max(0, seatsUsed - baseSeats);

      if (qty < occupiedExtraSeats) {
        return res.status(400).json({
          error: `Cannot reduce to ${qty} extra seat(s). You currently have ${occupiedExtraSeats} member(s) using extra seats. Remove members first.`,
          occupiedExtraSeats,
        });
      }
    }

    // Apply changes to Stripe subscription.
    // 'always_invoice' charges immediately when adding/increasing seats,
    // preventing free usage if the card later declines.
    // Removals use 'create_prorations' (credit applied to next invoice).
    if (qty > 0 && !sub.stripeExtraSeatItemId) {
      // Create new subscription item — charge immediately
      const item = await stripe.subscriptionItems.create({
        subscription: sub.stripeSubscriptionId,
        price: seatPriceId,
        quantity: qty,
        proration_behavior: 'always_invoice',
      });
      sub.stripeExtraSeatItemId = item.id;
    } else if (qty > 0 && sub.stripeExtraSeatItemId) {
      // Update existing subscription item — charge immediately if increasing
      await stripe.subscriptionItems.update(sub.stripeExtraSeatItemId, {
        quantity: qty,
        proration_behavior: qty > (sub.purchasedExtraSeats || 0) ? 'always_invoice' : 'create_prorations',
      });
    } else if (qty === 0 && sub.stripeExtraSeatItemId) {
      // Remove subscription item — credit on next invoice
      await stripe.subscriptionItems.del(sub.stripeExtraSeatItemId, {
        proration_behavior: 'create_prorations',
      });
      sub.stripeExtraSeatItemId = null;
    }

    const prevSeats = sub.purchasedExtraSeats || 0;
    sub.purchasedExtraSeats = qty;
    sub.extraSeatsUpdatedAt = new Date();
    await sub.save();

    clearTierCache();
    applyLocksForOrg(orgId).catch((err) =>
      console.error(`[downgradeService] extra seats lock error for org=${orgId}:`, err.message)
    );

    // Attribute the seat change to the acting admin — the Stripe webhook
    // that follows is filtered out as a sync, not a lifecycle event.
    require('../services/auditService').record({
      organizationId: orgId,
      userId: req.user.userId,
      actorEmail: req.user.email,
      action: 'billing.seats_updated',
      resourceId: sub.stripeSubscriptionId,
      meta: { extraSeats: qty, previousExtraSeats: prevSeats },
      ip: req.ip,
      impersonatedBy: req.user.impersonatedBy || null,
    });

    res.json({
      extraSeats: qty,
      // null `maxSeats` means unlimited — preserve it so the frontend doesn't
      // mis-render a finite cap. Mirrors the same handling in tierController.
      effectiveMaxSeats: config?.maxSeats != null ? config.maxSeats + qty : null,
      pricePerSeat: config?.extraSeatPrice || 0,
      monthlyCost: (config?.extraSeatPrice || 0) * qty,
    });
  } catch (error) {
    console.error('Update extra seats error:', error);
    res.status(500).json({ error: 'Failed to update extra seats' });
  }
};

// ─── GET PLAN PRICES (public, cached) ────────────────────────

let _priceCache = null;
let _priceCacheExpiry = 0;
const PRICE_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

const getPrices = async (_req, res) => {
  try {
    if (_priceCache && Date.now() < _priceCacheExpiry) {
      return res.json(_priceCache);
    }

    // Fetch all plan prices from Stripe in parallel
    const priceIds = Object.keys(PRICE_TO_PLAN);
    const stripeResults = await Promise.all(
      priceIds.map((id) => stripe.prices.retrieve(id).catch(() => null))
    );

    const plans = {};
    for (let i = 0; i < priceIds.length; i++) {
      const sp = stripeResults[i];
      if (!sp) continue;
      const planId = PRICE_TO_PLAN[priceIds[i]]; // e.g. "standard-monthly"
      const tier = planId.split('-')[0];          // e.g. "standard"
      const interval = planId.includes('yearly') ? 'year' : 'month';

      if (!plans[tier]) plans[tier] = {};
      plans[tier][interval] = {
        priceId: sp.id,
        amount: (sp.unit_amount || 0) / 100,
        currency: (sp.currency || 'usd').toUpperCase(),
        interval,
      };
    }

    const result = { plans };
    _priceCache = result;
    _priceCacheExpiry = Date.now() + PRICE_CACHE_TTL;

    res.json(result);
  } catch (error) {
    console.error('Get prices error:', error);
    res.status(500).json({ error: 'Failed to fetch prices' });
  }
};

// ─── CREDIT PACKS (one-time top-up purchases) ────────────────

/**
 * Return the credit-pack catalog for the UI. Display fields only —
 * the Stripe price ID is never exposed to the client.
 */
const getCreditPacks = async (_req, res) => {
  res.json({
    packs: CREDIT_PACKS.map((p) => ({
      id: p.id,
      label: p.label,
      credits: p.credits,
      priceUsd: p.priceUsd,
    })),
  });
};

/**
 * Create a one-time Stripe Checkout Session for a credit top-up pack.
 * mode:'payment' (NOT subscription) — fulfillment happens in the
 * checkout.session.completed webhook (webhookController.fulfillCreditPackPurchase).
 */
const createCreditPackCheckout = async (req, res) => {
  try {
    const { packId } = req.body;
    const orgId = pinnedOrgId(req, req.body?.orgId);

    if (!packId) {
      return res.status(400).json({ error: 'packId is required' });
    }

    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const pack = getPackById(packId);
    if (!pack) {
      return res.status(400).json({ error: 'Invalid credit pack' });
    }

    // Dark-ship friendly: the pack exists in the catalog but its Stripe
    // one-time Price hasn't been wired up yet. Let the UI render it but
    // refuse checkout instead of creating a broken session.
    if (!pack.stripePriceId) {
      return res.status(503).json({ error: 'Credit packs are not configured yet' });
    }

    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Reuse the same per-org Stripe customer as the subscription checkout.
    const customerId = await getOrCreateStripeCustomer(org, user, orgId);

    const base = await returnBaseUrl(req, orgId); // BIL-16
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'payment', // one-time charge, NOT a subscription
      payment_method_types: ['card'],
      line_items: [{ price: pack.stripePriceId, quantity: 1 }],
      success_url: `${base}/settings/billing?credit_purchase=success`,
      cancel_url: `${base}/settings/billing`,
      // credits + creditPackId are the webhook's fulfillment inputs; the
      // webhook branches on `mode === 'payment' && metadata.creditPackId`.
      metadata: {
        organizationId: orgId.toString(),
        userId: user._id.toString(),
        creditPackId: pack.id,
        credits: String(pack.credits),
      },
    });

    auditBilling(req, org, 'billing.credit_pack_checkout', { creditPackId: pack.id, credits: pack.credits });
    res.json({ url: session.url, sessionId: session.id });
  } catch (error) {
    console.error('Create credit pack checkout error:', error);
    res.status(500).json({ error: 'Failed to create credit pack checkout' });
  }
};

/**
 * Notify an org's owner via a triggerable email template. Mirrors
 * webhookController.notifyOrgOwner (kept local to avoid a controller↔controller
 * import). Best-effort — never throws into the request path.
 *
 * D14 / BIL-13: these are SupaRank's own billing emails to the owner, so no
 * orgId goes to applyCustomTemplate or sendEmail (platform brand and sender).
 */
async function notifyOwner(organizationId, triggerId, data) {
  try {
    const { getSettings } = require('../services/systemSettingsService');
    if (getSettings().emailNotificationsEnabled === false) return;
    const { applyCustomTemplate } = require('./emailPortalController');
    const { sendEmail } = require('../utils/emailService');
    const org = await Organization.findById(organizationId).lean();
    const owner = org?.ownerId ? await User.findById(org.ownerId).lean() : null;
    if (!owner?.email || owner.preferences?.emailNotifications === false) return;

    const { htmlEscape, subjectSafe } = require('../utils/htmlEscape');
    const emailOptions = {
      to: owner.email,
      data: { userName: htmlEscape(owner.profile?.name || 'there'), ...data },
    };
    await applyCustomTemplate(triggerId, emailOptions, null);
    if (!emailOptions.subject) return; // template resolved to nothing — skip
    // Escaped values reach the Subject too, and a Subject is plain text —
    // "Top-up requested by O&#39;Brien" is not acceptable. See subjectSafe.
    emailOptions.subject = subjectSafe(emailOptions.subject);
    await sendEmail(emailOptions);
    console.log(`[email] ${triggerId} email sent to owner of org=${organizationId}`);
  } catch (err) {
    console.error(`[email] Failed to send ${triggerId} for org=${organizationId}:`, err.message);
  }
}

// BIL-17: one top-up request per requester per org per window. The window is
// kept in memory (this instance) and checked against the audit trail (every
// instance, when the database is connected), so a refresh or a second tab
// cannot email the owner again and again.
const TOPUP_REQUEST_COOLDOWN_MS = 60 * 60 * 1000;
const _topupRequests = new Map(); // `${orgId}:${userId}` -> ms of the last request

function _topupKey(orgId, userId) {
  return `${String(orgId)}:${String(userId)}`;
}

async function topupCooldownRemainingMs(orgId, userId, now = Date.now()) {
  const last = _topupRequests.get(_topupKey(orgId, userId));
  if (last && now - last < TOPUP_REQUEST_COOLDOWN_MS) return TOPUP_REQUEST_COOLDOWN_MS - (now - last);
  if (last) _topupRequests.delete(_topupKey(orgId, userId));
  if (require('mongoose').connection.readyState !== 1) return 0;
  try {
    const AuditLog = require('../models/AuditLog');
    const row = await AuditLog.findOne({
      organizationId: orgId,
      userId,
      action: 'billing.topup_requested',
      createdAt: { $gte: new Date(now - TOPUP_REQUEST_COOLDOWN_MS) },
    }).sort({ createdAt: -1 }).select('createdAt').lean();
    if (!row?.createdAt) return 0;
    return Math.max(0, TOPUP_REQUEST_COOLDOWN_MS - (now - new Date(row.createdAt).getTime()));
  } catch (err) {
    // The in-memory window still applies. A failed lookup must not block.
    console.error('[billing] top-up cooldown lookup failed:', err.message);
    return 0;
  }
}

/**
 * POST /billing/request-topup — Phase 7. A non-owner member (Admin/Editor) asks
 * the org owner to buy more credits. RBAC: billing.requestTopup = Admin/Editor
 * ONLY (owners buy directly via billing.manage — validated here, not via rp
 * middleware, matching the rest of billing). Notifies the owner with the
 * requested amount + context.
 */
const requestTopup = async (req, res) => {
  try {
    const { amount, note } = req.body;
    const orgId = pinnedOrgId(req, req.body?.orgId);
    if (!orgId) return res.status(400).json({ error: 'orgId is required' });
    // D36: a tenant-pinned session asks only within the pinned org.
    if (refuseOutsidePin(req, res, orgId)) return;

    const org = await Organization.findById(orgId).lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    // Owners don't "request" — they purchase directly.
    if (org.ownerId.equals(req.user.userId)) {
      return res.status(400).json({ error: 'As the owner you can purchase credits directly from billing.' });
    }
    // Must be an active Admin or Editor of this org.
    const member = await OrgMember.findOne({
      organizationId: orgId,
      userId: req.user.userId,
      status: 'active',
    }).lean();
    if (!member || (member.role !== 'admin' && member.role !== 'editor')) {
      return res.status(403).json({ error: 'Only admins and editors can request a top-up.' });
    }

    // BIL-17: server-side cooldown per requester and org.
    const waitMs = await topupCooldownRemainingMs(orgId, req.user.userId);
    if (waitMs > 0) {
      const minutes = Math.max(1, Math.ceil(waitMs / 60000));
      res.set?.('Retry-After', String(Math.ceil(waitMs / 1000)));
      return res.status(429).json({
        error: `You already asked for a top-up. You can ask again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        code: 'TOPUP_REQUEST_COOLDOWN',
        retryAfterSeconds: Math.ceil(waitMs / 1000),
      });
    }
    // Claimed before the email goes out, so two quick requests send one email.
    if (_topupRequests.size > 5000) {
      const cutoff = Date.now() - TOPUP_REQUEST_COOLDOWN_MS;
      for (const [k, at] of _topupRequests) if (at < cutoff) _topupRequests.delete(k);
    }
    _topupRequests.set(_topupKey(orgId, req.user.userId), Date.now());

    const requester = await User.findById(req.user.userId).lean();
    // Escaped for the same reason as inviteService.createInvite: these are
    // free text the REQUESTER controls, substituted raw into a template that
    // is delivered to someone else (the org owner). `note` especially — it is
    // 500 characters of arbitrary input. See utils/htmlEscape.
    const { htmlEscape } = require('../utils/htmlEscape');
    const requesterName = htmlEscape(requester?.profile?.name || requester?.email || 'A team member');
    // amount is free-form context (credits or $), not a charge — sanitize to a short string.
    const amountStr = htmlEscape(amount != null ? String(amount).slice(0, 40) : 'unspecified');
    const noteStr = htmlEscape(typeof note === 'string' ? note.slice(0, 500) : '');

    // DOM-11: an email link uses the org's own domain when it has one (the
    // email itself carries the org brand).
    // (Skipped when email is off: notifyOwner sends nothing then.)
    const emailOff = require('../services/systemSettingsService').getSettings().emailNotificationsEnabled === false;
    const emailBase = emailOff ? APP_URL : await require('../services/domainService').resolveBaseUrl(orgId);
    await notifyOwner(orgId, 'topup_requested', {
      requesterName,
      requesterEmail: htmlEscape(requester?.email || ''),
      amount: amountStr,
      note: noteStr,
      billingUrl: `${emailBase}/settings/billing`,
    });

    auditBilling(req, org, 'billing.topup_requested', { amount: amountStr });
    res.json({ success: true, message: 'Your top-up request was sent to the organization owner.' });
  } catch (err) {
    console.error('requestTopup error:', err.message);
    res.status(500).json({ error: 'Failed to send top-up request' });
  }
};

module.exports = {
  getSubscription,
  markBillingContactNoticeSeen,
  createCheckoutSession,
  createCustomerPortal,
  revokeScheduledChange,
  cancelSubscription,
  getCancelPreview,
  reactivateSubscription,
  getInvoices,
  updateExtraSeats,
  getPrices,
  getCreditPacks,
  createCreditPackCheckout,
  requestTopup,
  // tests
  _resetTopupCooldown: () => _topupRequests.clear(),
  TOPUP_REQUEST_COOLDOWN_MS,
};
