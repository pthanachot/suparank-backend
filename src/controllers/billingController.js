const Stripe = require('stripe');
const STRIPE_API_VERSION = require('../config/stripeApiVersion');
const User = require('../models/User');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Subscription = require('../models/Subscription');
const tierService = require('../services/tierService');
const { clearTierCache, invalidateOrgEntitlement, getOrgTierConfig, LIVE_STATUSES, TERMINAL_STATUSES } = tierService;
const { applyLocksForOrg } = require('../services/downgradeService');
const { getPlanFromPriceId, EXTRA_SEAT_PRICES } = require('../config/stripePrices');
const { CREDIT_PACKS, getPackById, PACKS_REQUIRE_PAID_TIER } = require('../config/creditPacks');
const priceCatalog = require('../services/billing/priceCatalog');
const billingPolicy = require('../config/billingPolicy');
const trialService = require('../services/billing/trialService');
const foundingService = require('../services/billing/foundingService');
const planChange = require('../services/billing/planChange');
const portalConfig = require('../services/billing/portalConfig');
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

// ─── LAUNCH PRICING HELPERS (px/SPEC.md P4-P16) ──────────────

// How long a request waits for the v2 price catalog before answering 503.
let CATALOG_WAIT_MS = 3000;

function pricesUnavailable(res, what = 'Prices') {
  return res.status(503).json({
    error: `${what} are not available right now. Please try again in a minute.`,
    code: 'PRICES_UNAVAILABLE',
  });
}

const PUBLIC_PLANS = ['standard', 'pro', 'agency'];
const INTERVALS = ['month', 'year'];

function tierOfPlan(plan) {
  return billingPolicy.PLAN_TO_TIER[plan] || null;
}

function tierOfPlanId(planId) {
  const p = String(planId || '').split('-')[0];
  return p === 'pro' ? 'professional' : p;
}

/** The plan line item of a subscription's items (planItem) and the add-ons. */
function subscriptionItemsByKind(stripeSub) {
  const items = stripeSub?.items?.data || [];
  const plan = planItem(stripeSub);
  const seat = items.find((it) => priceCatalog.addOnKindForPriceId(it?.price?.id) === 'extra-seat') || null;
  const client = items.find((it) => priceCatalog.addOnKindForPriceId(it?.price?.id) === 'extra-client') || null;
  return { plan, seat, client, items };
}

/** Monthly-cycle total of every item (plan + seats + extra clients), in USD. */
function itemsTotal(stripeSub) {
  const items = stripeSub?.items?.data || [];
  let cents = 0;
  for (const it of items) cents += (it?.price?.unit_amount || 0) * (it?.quantity || 1);
  return cents / 100;
}

// ─── Charge-now changes (P6, P9, P10, P11 review fix) ────────
//
// An upgrade, an extra-client or seat increase and an early trial end are
// charged at once (always_invoice). Stripe's default payment_behavior
// (allow_incomplete) applies the change even when that charge fails and marks
// the subscription past_due, which the D4 grace keeps paid for 30 days. These
// calls use pending_if_incomplete instead: the change applies only once the
// invoice is paid. A declined card or a 3DS request leaves a `pending_update`
// on the subscription (Stripe drops it after about 23 hours) and nothing
// changes here; the owner gets the invoice link. Pending updates cannot
// delete an item, so a change that drops one uses error_if_incomplete (a
// failed charge is an error and nothing changes).
const PAY_NOW_PENDING = 'pending_if_incomplete';
const PAY_NOW_STRICT = 'error_if_incomplete';

function hostedInvoiceUrl(stripeSub) {
  const inv = stripeSub?.latest_invoice;
  const url = inv && typeof inv === 'object' ? inv.hosted_invoice_url : null;
  return typeof url === 'string' && /^https:\/\//i.test(url) ? url : null;
}

/** 402 PAYMENT_PENDING: the change waits for the open invoice. */
function paymentPending(res, stripeSub) {
  return res.status(402).json({
    error: 'The payment did not go through, so nothing changed yet. Pay the invoice to finish the change.',
    code: 'PAYMENT_PENDING',
    invoiceUrl: hostedInvoiceUrl(stripeSub),
  });
}

/** A Stripe card or payment error (402), as opposed to a server failure. */
function isPaymentError(err) {
  return Boolean(err && (err.type === 'StripeCardError' || err.statusCode === 402
    || err.code === 'card_declined' || err.code === 'authentication_required'));
}

/** 402 PAYMENT_FAILED: Stripe refused the charge and applied nothing. */
function paymentFailed(res) {
  return res.status(402).json({
    error: 'The payment did not go through, so nothing changed. Update your card and try again.',
    code: 'PAYMENT_FAILED',
  });
}

/** Re-read the subscription with its latest invoice (pending update check). */
async function readPendingUpdate(stripeSubscriptionId) {
  const live = await stripe.subscriptions.retrieve(stripeSubscriptionId, { expand: ['latest_invoice'] });
  return live?.pending_update ? live : null;
}

/** Stable idempotency key per org, minute and request body (P5). */
function checkoutIdempotencyKey(orgId, body, now = Date.now()) {
  const crypto = require('crypto');
  const minute = Math.floor(now / 60000);
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24);
  return `checkout-${String(orgId)}-${minute}-${hash}`;
}

/** Extra-client facts for getSubscription and the endpoint. */
function extraClientInfo(sub, config) {
  const max = Number(config?.maxExtraClients) || 0;
  const onAgencyMonthly = sub?.planId === 'agency-monthly';
  const trialing = sub?.status === 'trialing';
  return {
    extraClients: sub?.purchasedExtraClients || 0,
    maxExtraClients: max,
    extraClientPrice: Number(config?.extraClientPrice) || 0,
    extraClientsPurchasable: Boolean(onAgencyMonthly && max > 0 && !trialing),
    extraClientsUnavailableCode: !onAgencyMonthly ? 'EXTRA_CLIENTS_AGENCY_ONLY' : trialing ? 'TRIAL_NO_ADDONS' : max > 0 ? null : 'EXTRA_CLIENTS_UNAVAILABLE',
    salesThreshold: billingPolicy.SALES_CLIENT_THRESHOLD,
    salesUrl: billingPolicy.SALES_CONTACT_URL,
  };
}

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
    const freeAnswer = async () => {
      // P11: whether a Pro / Agency trial can be started from this org.
      const trial = await trialService.trialEligibility({ orgId, userId: req.user.userId, tier: 'professional' })
        .catch(() => ({ eligible: false, reason: null }));
      return res.json({
        subscription: null,
        plan: PLAN_INFO.free,
        planId: 'free',
        status: 'active',
        billingContactChanged,
        trialEligible: trial.eligible,
        trialDays: billingPolicy.TRIAL_DAYS,
      });
    };

    if (!sub) return await freeAnswer();

    const planInfo = PLAN_INFO[sub.planId] || PLAN_INFO.free;
    // Raw plan config (no overlay) for the add-on facts below.
    const rawConfig = await tierService.getTierConfig(tierOfPlanId(sub.planId)).catch(() => null);

    // Fetch live subscription from Stripe for price info and schedule checks
    let pendingPlanChange = null;
    let billing = null;
    let stripeSub;
    try {
      // The planned change comes along, so Stripe is asked once.
      stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId, { expand: ['schedule'] });
    } catch (err) {
      // R3-3: a subscription Stripe no longer has is over (stripeStatusOf).
      if (err?.code === 'resource_missing' || err?.statusCode === 404) stripeSub = { status: 'canceled' };
      else console.error('Failed to check subscription schedule:', err.message);
    }
    // R3-3: a stale local row (Stripe already ended it) is written back, so
    // the page shows Free and checkout is offered again.
    if (stripeSub && await endIfGoneInStripe(sub, stripeSub)) return await freeAnswer();
    if (stripeSub) try {
      // Extract actual price from Stripe
      const subItem = planItem(stripeSub);
      if (subItem?.price) {
        billing = {
          amount: (subItem.price.unit_amount || 0) / 100,
          currency: (subItem.price.currency || 'usd').toUpperCase(),
          interval: subItem.price.recurring?.interval || 'month',       // "month" | "year"
          intervalCount: subItem.price.recurring?.interval_count || 1,
          // P6: the plan plus every add-on item (seats, extra clients).
          totalAmount: itemsTotal(stripeSub),
        };
      }

      if (stripeSub.schedule) {
        const schedule = typeof stripeSub.schedule === 'string'
          ? await stripe.subscriptionSchedules.retrieve(stripeSub.schedule)
          : stripeSub.schedule;
        const now = Date.now() / 1000;
        const nextPhase = schedule.phases?.find((p) => p.start_date > now);

        if (nextPhase) {
          // P10: a phase may hold seat and client items too: read the plan item.
          const priceIdOf = (it) => (typeof it?.price === 'string' ? it.price : it?.price?.id);
          const nextPlanItem = (nextPhase.items || []).find((it) => getPlanFromPriceId(priceIdOf(it))) || nextPhase.items?.[0];
          const priceIdStr = priceIdOf(nextPlanItem);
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
      // R6-3: false on plans that cannot buy seats, with the code
      // POST /billing/extra-seats would answer.
      ...seatPurchaseInfo(sub.planId),
      // P6: extra client workspaces (Agency monthly).
      ...extraClientInfo(sub, rawConfig),
      // P11: the trial end while trialing, and when it converted.
      trial: sub.status === 'trialing'
        ? { endsAt: sub.trialEndsAt || sub.currentPeriodEnd || null, days: billingPolicy.TRIAL_DAYS }
        : null,
      trialConvertedAt: sub.trialConvertedAt || null,
      // P13: the founding price lock, when the org holds one.
      founding: sub.foundingLock?.slot
        ? { slot: sub.foundingLock.slot, lockedUntil: sub.foundingLock.lockedUntil || null }
        : null,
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

/**
 * POST /billing/create-checkout-session (px/SPEC.md P5, P11, P13, P16).
 *
 * Body: { orgId, plan: 'standard'|'pro'|'agency', interval: 'month'|'year',
 *         extraClients?: 0..25, trial?: bool, founding?: bool, caseStudy?: bool,
 *         surface? }
 * A legacy `priceId` is accepted only when it is a SELLABLE v2 plan price
 * (closes the old $99 Pro hole: legacy and add-on ids answer 400).
 */
const createCheckoutSession = async (req, res) => {
  try {
    const body = req.body || {};
    const orgId = pinnedOrgId(req, body.orgId);

    // ── Which plan ──
    let plan = typeof body.plan === 'string' ? body.plan.trim().toLowerCase() : null;
    if (plan === 'professional') plan = 'pro';
    let interval = typeof body.interval === 'string' ? body.interval.trim().toLowerCase() : null;
    if (interval === 'monthly') interval = 'month';
    if (interval === 'yearly') interval = 'year';

    if (!plan && !body.priceId) {
      return res.status(400).json({ error: 'Choose a plan.', code: 'PLAN_REQUIRED' });
    }

    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;
    if (refuseTestModeCheckout(req, res, orgId)) return;

    const ready = await priceCatalog.waitReady(CATALOG_WAIT_MS);
    if (!plan && body.priceId) {
      // Legacy body: only a sellable v2 PLAN price.
      if (!ready) return pricesUnavailable(res);
      const entry = priceCatalog.entryForPriceId(String(body.priceId));
      if (!entry || !entry.sellable || entry.role !== 'plan') {
        return res.status(400).json({ error: 'This price is not for sale.', code: 'PRICE_NOT_SELLABLE' });
      }
      [plan] = entry.planId.split('-');
      interval = entry.interval;
    }
    if (!PUBLIC_PLANS.includes(plan)) {
      return res.status(400).json({ error: 'Unknown plan.', code: 'PLAN_INVALID' });
    }
    if (!interval) interval = 'month';
    if (!INTERVALS.includes(interval)) {
      return res.status(400).json({ error: 'Unknown billing interval.', code: 'INTERVAL_INVALID' });
    }
    if (plan === 'agency' && interval === 'year') {
      return res.status(400).json({ error: 'Agency is billed monthly only.', code: 'INTERVAL_UNAVAILABLE' });
    }
    const tier = tierOfPlan(plan);

    // ── Options ──
    const wantsTrial = body.trial === true || body.trial === 'true' || body.trial === 1;
    const wantsFounding = body.founding === true || body.founding === 'true' || body.founding === 1;
    const caseStudy = body.caseStudy === true || body.caseStudy === 'true';
    const extraClients = body.extraClients == null || body.extraClients === '' ? 0 : Number(body.extraClients);
    if (!Number.isInteger(extraClients) || extraClients < 0) {
      return res.status(400).json({ error: 'Extra clients must be a whole number of 0 or more.', code: 'EXTRA_CLIENTS_INVALID' });
    }
    const rawCfg = await tierService.getTierConfig(tier).catch(() => null);
    const maxExtra = Number(rawCfg?.maxExtraClients) || 0;
    if (extraClients > 0 && plan !== 'agency') {
      return res.status(400).json({ error: 'Extra clients are part of the Agency plan.', code: 'EXTRA_CLIENTS_AGENCY_ONLY' });
    }
    if (extraClients > maxExtra) {
      return res.status(400).json({
        error: `Agency includes up to ${maxExtra} extra clients. Talk to sales for more.`,
        code: 'EXTRA_CLIENTS_MAX',
        maxExtraClients: maxExtra,
        salesUrl: billingPolicy.SALES_CONTACT_URL,
      });
    }
    if (wantsTrial && extraClients > 0) {
      return res.status(400).json({ error: 'Add extra clients after the trial ends.', code: 'TRIAL_NO_ADDONS' });
    }
    if (wantsFounding && !billingPolicy.FOUNDING_TIERS.includes(tier)) {
      return res.status(400).json({ error: 'The founding offer is for the Agency plan.', code: 'FOUNDING_AGENCY_ONLY' });
    }

    // ── Prices (v2 catalog) ──
    if (!ready) return pricesUnavailable(res);
    const planPriceId = priceCatalog.planPriceId(plan, interval);
    if (!planPriceId) return pricesUnavailable(res, 'This plan');
    const clientPriceId = extraClients > 0 ? priceCatalog.priceIdFor('agency-extra-client-monthly') : null;
    if (extraClients > 0 && !clientPriceId) return pricesUnavailable(res, 'Extra clients');

    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (wantsTrial) {
      const elig = await trialService.trialEligibility({ orgId, userId: user._id, tier, interval });
      if (!elig.eligible) {
        return res.status(409).json({
          error: 'A free trial is not available for this account. You can still subscribe.',
          code: 'TRIAL_NOT_ELIGIBLE',
          reason: elig.reason,
        });
      }
    }
    if (wantsFounding) {
      const remaining = await foundingService.foundingRemaining();
      if (remaining <= 0) {
        return res.status(409).json({ error: 'The founding offer is full.', code: 'FOUNDING_FULL' });
      }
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
    const surface = typeof body.surface === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(body.surface)
      ? body.surface
      : null;
    const planId = `${plan}-${interval === 'year' ? 'yearly' : 'monthly'}`;

    // P16: tier / founding / trial in subscription + customer metadata, so the
    // owner's Radar rules can target Agency.
    const riskMeta = {
      tier,
      plan,
      interval,
      ...(wantsTrial ? { trial: '1' } : {}),
      ...(wantsFounding ? { founding: '1', case_study: caseStudy ? '1' : '0' } : {}),
      ...(extraClients > 0 ? { extra_clients: String(extraClients) } : {}),
    };
    const baseMeta = {
      organizationId: orgId.toString(),
      userId: user._id.toString(),
      ...(surface ? { surface } : {}),
    };

    const lineItems = [{ price: planPriceId, quantity: 1 }];
    if (extraClients > 0) lineItems.push({ price: clientPriceId, quantity: extraClients });

    // BIL-16: return to the host the owner started on. On a tenant host the
    // marketing /pricing page does not exist, so cancel goes to billing.
    const base = await returnBaseUrl(req, orgId);
    const params = {
      customer: customerId,
      mode: 'subscription',
      payment_method_types: ['card'],
      // P11: a trial always collects a card.
      payment_method_collection: wantsTrial ? 'always' : 'if_required',
      line_items: lineItems,
      success_url: `${base}/settings/billing?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: base === APP_URL ? `${APP_URL}/pricing` : `${base}/settings/billing`,
      metadata: { ...baseMeta, ...riskMeta },
      subscription_data: {
        metadata: { ...baseMeta, ...riskMeta },
        ...(wantsTrial ? {
          trial_period_days: billingPolicy.TRIAL_DAYS,
          trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
        } : {}),
      },
    };
    // P16 / D21: 3DS on the INITIAL Agency payment only (renewals stay off-session).
    if (billingPolicy.THREE_DS_TIERS.includes(tier)) {
      params.payment_method_options = { card: { request_three_d_secure: 'any' } };
    }

    // Customer metadata for Radar (best effort: never blocks checkout).
    try {
      if (stripe.customers?.update) await stripe.customers.update(customerId, { metadata: riskMeta });
    } catch (err) {
      console.error(`[billing] customer metadata update failed for org=${orgId}:`, err.message);
    }

    // P5: a double click within the same minute reuses the same session.
    const session = await stripe.checkout.sessions.create(params, {
      idempotencyKey: checkoutIdempotencyKey(orgId, { plan, interval, extraClients, wantsTrial, wantsFounding, caseStudy, surface }),
    });

    auditBilling(req, org, 'billing.checkout_started', {
      priceId: planPriceId, plan: planId, surface, trial: wantsTrial, founding: wantsFounding, extraClients,
      live: billingPolicy.stripeLive(), // the funnel counts real checkouts only
    });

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
        { orgId, surface, plan: planId },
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

    // P10 review fix: plan changes happen in the app only
    // (POST /billing/change-plan). Stripe's plan picker lists whatever prices
    // the Dashboard portal configuration holds, which still includes the v4.1
    // prices ($99 Pro, Agency yearly), and it cannot change a subscription
    // with add-on items. The plain portal (card, invoices) stays.
    if (flow === 'subscription_update') {
      const liveSub = await Subscription.findOne({
        organizationId: orgId,
        status: { $in: LIVE_STATUSES },
        stripeSubscriptionId: { $exists: true, $ne: null },
      }).select('_id').lean();
      if (liveSub) {
        return res.status(409).json({
          error: 'Change your plan on the Billing page.',
          code: 'USE_CHANGE_PLAN',
        });
      }
    }

    // Money/security review: the plain portal must not fall back to the
    // Dashboard default configuration, which had plan switching on (legacy
    // $99 Pro, closed Agency yearly). The app's own configuration has it off.
    // No configuration, no portal: the default one would reopen the hole.
    try {
      portalParams.configuration = await portalConfig.ensurePortalConfiguration(stripe, { appUrl: APP_URL });
    } catch (err) {
      console.error('[billing-alert] customer portal configuration unavailable:', err.message);
      return res.status(503).json({
        error: 'The billing portal is not available right now. Try again in a few minutes.',
        code: 'PORTAL_UNAVAILABLE',
      });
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

// Money review: a scheduled plan change (changePlan downgrade) freezes the
// next phase's items, seats and extra clients included. A direct item change
// while it exists is overwritten when that phase starts (Stripe: "might be
// overwritten by the subscription schedule when the next phase is entered"):
// removed seats come back and are billed, bought ones disappear. So seat and
// extra-client changes wait until the scheduled change is cancelled.
const PLAN_CHANGE_SCHEDULED_BODY = Object.freeze({
  error: 'You have a plan change scheduled. Cancel the scheduled plan change first, then change this.',
  code: 'PLAN_CHANGE_SCHEDULED',
});

/** The schedule id on the live Stripe subscription, or null. */
async function liveScheduleId(stripeSubscriptionId) {
  const live = await stripe.subscriptions.retrieve(stripeSubscriptionId);
  const schedule = live && live.schedule;
  if (!schedule) return null;
  return typeof schedule === 'string' ? schedule : schedule.id || null;
}

/**
 * Deploy review: production on a TEST Stripe key sells nothing to strangers
 * (a 4242 card would buy credit packs, Agency features and plans). Answers
 * 503 BILLING_TEST_MODE and returns true when refused (allowlist:
 * BILLING_TEST_CHECKOUT_ALLOWLIST, see billingPolicy).
 */
function refuseTestModeCheckout(req, res, orgId) {
  if (!billingPolicy.testModeCheckoutBlocked({ email: req.user?.email || null, orgId })) return false;
  console.warn(`[billing] refused a paid change in production on a TEST Stripe key (org=${orgId})`);
  res.status(503).json({ ...billingPolicy.TEST_MODE_CHECKOUT_BODY });
  return true;
}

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

    // P11: no add-ons while trialing (removing is always allowed).
    if (sub.status === 'trialing' && qty > (sub.purchasedExtraSeats || 0)) {
      return res.status(409).json({ error: 'Add seats after the trial ends.', code: 'TRIAL_NO_ADDONS' });
    }
    if (qty > (sub.purchasedExtraSeats || 0) && refuseTestModeCheckout(req, res, orgId)) return;

    // Get the correct extra seat price ID for this plan's billing interval
    // (v2 catalog: $10/mo on Pro and Agency monthly, $120/yr on Pro yearly).
    await priceCatalog.waitReady(CATALOG_WAIT_MS);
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

    if (qty !== (sub.purchasedExtraSeats || 0) && await liveScheduleId(sub.stripeSubscriptionId)) {
      return res.status(409).json({ ...PLAN_CHANGE_SCHEDULED_BODY });
    }

    // Apply changes to Stripe subscription.
    // 'always_invoice' charges immediately when adding/increasing seats, and
    // pending_if_incomplete applies the increase only once that charge is
    // paid (a declined card gets no seats; see PAY_NOW_PENDING).
    // Removals use 'create_prorations' (credit applied to next invoice).
    const seatIncrease = qty > (sub.purchasedExtraSeats || 0);
    try {
      if (qty > 0 && !sub.stripeExtraSeatItemId) {
        // Create new subscription item — charge immediately
        const item = await stripe.subscriptionItems.create({
          subscription: sub.stripeSubscriptionId,
          price: seatPriceId,
          quantity: qty,
          proration_behavior: 'always_invoice',
          payment_behavior: PAY_NOW_PENDING,
        });
        const pending = await readPendingUpdate(sub.stripeSubscriptionId);
        if (pending) return paymentPending(res, pending);
        sub.stripeExtraSeatItemId = item.id;
      } else if (qty > 0 && sub.stripeExtraSeatItemId) {
        // Update existing subscription item — charge immediately if increasing
        await stripe.subscriptionItems.update(sub.stripeExtraSeatItemId, {
          quantity: qty,
          proration_behavior: seatIncrease ? 'always_invoice' : 'create_prorations',
          ...(seatIncrease ? { payment_behavior: PAY_NOW_PENDING } : {}),
        });
        if (seatIncrease) {
          const pending = await readPendingUpdate(sub.stripeSubscriptionId);
          if (pending) return paymentPending(res, pending);
        }
      }
    } catch (err) {
      if (isPaymentError(err)) return paymentFailed(res);
      throw err;
    }
    if (qty === 0 && sub.stripeExtraSeatItemId) {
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

// ─── EXTRA CLIENTS (px/SPEC.md P6) ───────────────────────────

/**
 * POST /billing/extra-clients { orgId, quantity } — Agency only, 0..25.
 * Stripe subscription item: always_invoice on an increase, create_prorations
 * on a decrease. A reduction is allowed: the newest workspaces over the new
 * cap lock read-only (downgradeService.lockWorkspaces reads the overlay).
 */
const updateExtraClients = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    const qty = Number(req.body?.quantity);
    if (!Number.isInteger(qty) || qty < 0) {
      return res.status(400).json({ error: 'Quantity must be a whole number of 0 or more.', code: 'EXTRA_CLIENTS_INVALID' });
    }

    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing'] },
      stripeSubscriptionId: { $exists: true, $ne: null },
    });
    if (!sub) return res.status(400).json({ error: 'No active subscription found', code: 'NO_SUBSCRIPTION' });

    const current = sub.purchasedExtraClients || 0;
    if (sub.planId !== 'agency-monthly' && qty > 0) {
      return res.status(400).json({ error: 'Extra clients are part of the Agency plan.', code: 'EXTRA_CLIENTS_AGENCY_ONLY' });
    }
    if (sub.status === 'trialing' && qty > current) {
      return res.status(409).json({ error: 'Add extra clients after the trial ends.', code: 'TRIAL_NO_ADDONS' });
    }
    if (sub.disputedAt && qty > current) {
      return res.status(409).json({ error: 'Your account is under review. Contact support to add clients.', code: 'ACCOUNT_UNDER_REVIEW' });
    }
    if (qty > current && refuseTestModeCheckout(req, res, orgId)) return;

    const { config } = await getOrgTierConfig(orgId);
    const rawCfg = await tierService.getTierConfig('agency').catch(() => null);
    const maxExtra = Math.max(Number(rawCfg?.maxExtraClients) || 0, Number(config?.maxExtraClients) || 0);
    if (qty > maxExtra) {
      return res.status(400).json({
        error: `Agency includes up to ${maxExtra} extra clients. Talk to sales for more.`,
        code: 'EXTRA_CLIENTS_MAX',
        maxExtraClients: maxExtra,
        salesUrl: billingPolicy.SALES_CONTACT_URL,
      });
    }

    // P13: a valid founding lock keeps the extra-client price it was sold at.
    let priceId = null;
    if (qty > 0) {
      await priceCatalog.waitReady(CATALOG_WAIT_MS);
      priceId = (foundingService.foundingLockActive(sub) && sub.foundingLock?.extraClientPriceId)
        || priceCatalog.extraClientPriceIdForPlan(sub.planId);
      if (!priceId) return pricesUnavailable(res, 'Extra clients');
    }

    if (qty !== current && await liveScheduleId(sub.stripeSubscriptionId)) {
      return res.status(409).json({ ...PLAN_CHANGE_SCHEDULED_BODY });
    }

    // An increase is charged now and applied only once paid (PAY_NOW_PENDING):
    // a declined card gets no extra clients and nothing is written here.
    try {
      if (qty > 0 && !sub.stripeExtraClientItemId) {
        const item = await stripe.subscriptionItems.create({
          subscription: sub.stripeSubscriptionId,
          price: priceId,
          quantity: qty,
          proration_behavior: 'always_invoice',
          payment_behavior: PAY_NOW_PENDING,
        });
        const pending = await readPendingUpdate(sub.stripeSubscriptionId);
        if (pending) return paymentPending(res, pending);
        sub.stripeExtraClientItemId = item.id;
      } else if (qty > 0 && sub.stripeExtraClientItemId && qty !== current) {
        const increase = qty > current;
        await stripe.subscriptionItems.update(sub.stripeExtraClientItemId, {
          quantity: qty,
          proration_behavior: increase ? 'always_invoice' : 'create_prorations',
          ...(increase ? { payment_behavior: PAY_NOW_PENDING } : {}),
        });
        if (increase) {
          const pending = await readPendingUpdate(sub.stripeSubscriptionId);
          if (pending) return paymentPending(res, pending);
        }
      }
    } catch (err) {
      if (isPaymentError(err)) return paymentFailed(res);
      throw err;
    }
    if (qty === 0 && sub.stripeExtraClientItemId) {
      await stripe.subscriptionItems.del(sub.stripeExtraClientItemId, { proration_behavior: 'create_prorations' });
      sub.stripeExtraClientItemId = null;
    }

    sub.purchasedExtraClients = qty;
    sub.extraClientsUpdatedAt = new Date();
    await sub.save();

    invalidateOrgEntitlement(orgId);
    applyLocksForOrg(orgId).catch((err) =>
      console.error(`[downgradeService] extra clients lock error for org=${orgId}:`, err.message)
    );

    auditBilling(req, org, 'billing.extra_clients_updated', { extraClients: qty, previousExtraClients: current });

    const baseWorkspaces = Number(rawCfg?.maxWorkspaces) || 0;
    const price = Number(rawCfg?.extraClientPrice) || 0;
    res.json({
      extraClients: qty,
      maxExtraClients: maxExtra,
      pricePerClient: price,
      monthlyCost: price * qty,
      effectiveMaxWorkspaces: baseWorkspaces + qty,
    });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid orgId' });
    console.error('Update extra clients error:', error);
    res.status(500).json({ error: 'Failed to update extra clients' });
  }
};

// ─── CHANGE PLAN IN-APP (px/SPEC.md P10) ─────────────────────

/**
 * POST /billing/change-plan { orgId, plan, interval }. Upgrade now
 * (always_invoice), downgrade at the period end (subscription schedule).
 * Leaving Agency drops the extra-client item; a plan without extra seats
 * drops the seat item; seat items move to the new interval's seat price.
 */
const changePlan = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;

    let plan = typeof req.body?.plan === 'string' ? req.body.plan.trim().toLowerCase() : '';
    if (plan === 'professional') plan = 'pro';
    const interval = req.body?.interval === 'year' ? 'year' : req.body?.interval === 'month' || req.body?.interval == null ? 'month' : null;
    if (!PUBLIC_PLANS.includes(plan) || !interval) {
      return res.status(400).json({ error: 'Choose a plan and a billing interval.', code: 'PLAN_INVALID' });
    }
    if (plan === 'agency' && interval === 'year') {
      return res.status(400).json({ error: 'Agency is billed monthly only.', code: 'INTERVAL_UNAVAILABLE' });
    }

    const sub = await Subscription.findOne({
      organizationId: orgId,
      status: { $in: ['active', 'trialing'] },
      stripeSubscriptionId: { $exists: true, $ne: null },
    });
    if (!sub) return res.status(400).json({ error: 'No active subscription found', code: 'NO_SUBSCRIPTION' });
    if (sub.status === 'trialing') {
      return res.status(409).json({ error: 'End the trial first, or cancel it and choose another plan.', code: 'TRIAL_ACTIVE' });
    }

    const toPlanId = `${plan}-${interval === 'year' ? 'yearly' : 'monthly'}`;
    const direction = planChange.changeDirection(sub.planId, toPlanId);
    if (direction === 'same') return res.status(400).json({ error: 'You are already on this plan.', code: 'SAME_PLAN' });
    if (direction === 'upgrade' && refuseTestModeCheckout(req, res, orgId)) return;

    if (!(await priceCatalog.waitReady(CATALOG_WAIT_MS))) return pricesUnavailable(res);
    const toPriceId = priceCatalog.planPriceId(plan, interval);
    if (!toPriceId) return pricesUnavailable(res, 'This plan');

    const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
    const { plan: planLine, items } = subscriptionItemsByKind(stripeSub);
    if (!planLine?.id) return res.status(409).json({ error: 'Could not read the current plan. Try again.', code: 'PLAN_ITEM_MISSING' });

    const founding = foundingService.foundingLockActive(sub) && sub.foundingLock?.extraClientPriceId;
    const toClientPriceId = toPlanId === 'agency-monthly'
      ? (founding || priceCatalog.extraClientPriceIdForPlan(toPlanId))
      : null;
    const { updateItems, phaseItems, dropped } = planChange.itemChanges({
      items,
      planItemId: planLine.id,
      toPlanId,
      toPriceId,
      kindOf: priceCatalog.addOnKindForPriceId,
      toSeatPriceId: priceCatalog.seatPriceIdForPlan(toPlanId),
      toClientPriceId,
    });
    const tier = tierOfPlanId(toPlanId);
    const meta = { tier, plan, interval };

    // A pending change is replaced by this one.
    if (stripeSub.schedule) {
      const scheduleId = typeof stripeSub.schedule === 'string' ? stripeSub.schedule : stripeSub.schedule.id;
      await stripe.subscriptionSchedules.release(scheduleId);
    }

    let effectiveAt = null;
    if (direction === 'upgrade') {
      // Charged now, applied only once paid (PAY_NOW_PENDING). Pending updates
      // cannot delete an item, so an upgrade that drops one fails hard instead.
      //
      // Money review: an upgrade starts a NEW billing cycle
      // (billing_cycle_anchor 'now'). The customer pays the full new month
      // minus a credit for the unused old time, which matches what the
      // webhook grants (a full cycle of credits) and the article counter,
      // keyed to the billing cycle (tierService.getArticlePeriod). Keeping
      // the old anchor sold a full month of the higher plan's 0-credit
      // articles for a prorated few dollars a day before renewal.
      const dropsItem = updateItems.some((it) => it.deleted);
      let updated;
      try {
        updated = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
          items: updateItems,
          billing_cycle_anchor: 'now',
          proration_behavior: 'always_invoice',
          payment_behavior: dropsItem ? PAY_NOW_STRICT : PAY_NOW_PENDING,
          expand: ['latest_invoice'],
        });
      } catch (err) {
        if (isPaymentError(err)) return paymentFailed(res);
        throw err;
      }
      if (updated?.pending_update) return paymentPending(res, updated);
      // Metadata (Radar rules, P16) in its own call: pending updates do not
      // take every parameter, and it must only change once the plan did.
      try {
        await stripe.subscriptions.update(sub.stripeSubscriptionId, { metadata: meta });
      } catch (err) {
        console.error(`[billing] plan metadata update failed for sub=${sub.stripeSubscriptionId}:`, err.message);
      }
      effectiveAt = new Date();
    } else {
      const schedule = await stripe.subscriptionSchedules.create({ from_subscription: sub.stripeSubscriptionId });
      const phase = (schedule.phases || [])[0] || {};
      const currentItems = items.map((it) => ({ price: it.price?.id || it.price, quantity: it.quantity || 1 }));
      const start = phase.start_date;
      const end = phase.end_date || Math.floor(new Date(sub.currentPeriodEnd || Date.now()).getTime() / 1000);
      await stripe.subscriptionSchedules.update(schedule.id, {
        end_behavior: 'release',
        phases: [
          { items: currentItems, start_date: start, end_date: end },
          {
            items: phaseItems,
            start_date: end,
            end_date: planChange.addInterval(end, interval),
            proration_behavior: 'none',
            metadata: meta,
          },
        ],
      });
      effectiveAt = new Date(end * 1000);
    }

    auditBilling(req, org, 'billing.plan_change_requested', {
      from: sub.planId, to: toPlanId, direction, droppedSeats: dropped.seats, droppedClients: dropped.clients,
    });

    res.json({
      direction,
      planId: toPlanId,
      effectiveAt,
      dropped,
      message: direction === 'upgrade'
        ? 'Your plan changed. Your new billing month starts today. We charged the new plan, less the unused time on your old plan.'
        : 'Your plan changes at the end of this billing period.',
    });
  } catch (error) {
    console.error('Change plan error:', error);
    res.status(500).json({ error: 'Failed to change the plan' });
  }
};

// ─── END TRIAL NOW (px/SPEC.md P11) ──────────────────────────

/** POST /billing/end-trial { orgId } — charge now and lift the trial caps. */
const endTrial = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.body?.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;
    const sub = await Subscription.findOne({ organizationId: orgId, status: 'trialing', stripeSubscriptionId: { $ne: null } });
    if (!sub) return res.status(400).json({ error: 'There is no trial to end.', code: 'NO_TRIAL' });
    // PAY_NOW_PENDING: a declined card keeps the trial running (the trial is
    // not lost to a failed early charge, and no unpaid past_due starts).
    let updated;
    try {
      updated = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
        trial_end: 'now',
        proration_behavior: 'none',
        payment_behavior: PAY_NOW_PENDING,
        expand: ['latest_invoice'],
      });
    } catch (err) {
      if (isPaymentError(err)) return paymentFailed(res);
      throw err;
    }
    if (updated?.pending_update) return paymentPending(res, updated);
    auditBilling(req, org, 'billing.trial_ended_early');
    res.json({ message: 'Your trial ended. Your plan now has its full limits.' });
  } catch (error) {
    console.error('End trial error:', error);
    res.status(500).json({ error: 'Failed to end the trial' });
  }
};

// ─── REFUND PREVIEW (px/SPEC.md P12) ─────────────────────────

/**
 * GET /billing/refund-preview?orgId= — read-only. What a refund would be now
 * under the usage policy. A platform admin executes it
 * (POST /api/admin/subscriptions/:subId/refund).
 */
const getRefundPreview = async (req, res) => {
  try {
    const orgId = pinnedOrgId(req, req.query.orgId);
    const org = await validateOrgOwner(req, res, orgId);
    if (!org) return;
    const preview = await require('../services/billing/refundPolicy').computeRefund(orgId);
    res.json(preview);
  } catch (error) {
    if (error?.name === 'CastError') return res.status(400).json({ error: 'Invalid orgId' });
    console.error('Refund preview error:', error);
    res.status(500).json({ error: 'Failed to load the refund preview' });
  }
};

// ─── GET PLAN PRICES (public, cached) ────────────────────────

let _priceCache = null;
let _priceCacheExpiry = 0;
const PRICE_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
// A catalog change (a retry that resolved a missing price, a refresh) must
// not wait out the cache: a partial plan list would hide a plan for 10 min.
priceCatalog.onChange(() => { _priceCache = null; _priceCacheExpiry = 0; });

/**
 * GET /billing/prices (public, K5). Served from the v2 catalog only (never a
 * legacy id). The amounts are the manifest amounts the catalog verified
 * against Stripe, so no Stripe call happens here.
 *
 * { plans: { standard: {month, year}, pro: {month, year}, agency: {month} },
 *   addOns: { extraClient: { month }, extraSeat: { month, year } },
 *   founding: { total, remaining }, trial: { days, tiers }, creditPacks: [...] }
 * The frontend renders a tier from whatever intervals exist (Agency monthly).
 */
const getPrices = async (_req, res) => {
  try {
    const ready = await priceCatalog.waitReady(CATALOG_WAIT_MS);
    if (!(_priceCache && Date.now() < _priceCacheExpiry)) {
      const plans = {};
      const addOns = { extraClient: {}, extraSeat: {} };
      if (ready) {
        for (const e of priceCatalog.resolvedEntries()) {
          const price = {
            priceId: e.priceId,
            amount: e.unitAmount / 100,
            currency: (e.currency || 'usd').toUpperCase(),
            ...(e.interval ? { interval: e.interval } : {}),
          };
          if (e.role === 'plan') {
            const [plan] = e.planId.split('-');
            if (!plans[plan]) plans[plan] = {};
            plans[plan][e.interval] = price;
          } else if (e.role === 'extra-client') {
            addOns.extraClient[e.interval] = price;
          } else if (e.role === 'extra-seat') {
            // Pro and Agency seats cost the same: one entry per interval.
            if (!addOns.extraSeat[e.interval]) addOns.extraSeat[e.interval] = price;
          }
        }
      }
      const result = {
        plans,
        addOns,
        trial: {
          days: billingPolicy.TRIAL_DAYS,
          tiers: billingPolicy.TRIAL_TIERS.map((t) => billingPolicy.TIER_TO_PLAN[t] || t),
        },
        creditPacks: CREDIT_PACKS.map((p) => ({ id: p.id, label: p.label, credits: p.credits, priceUsd: p.priceUsd })),
      };
      if (!ready) return res.json({ ...result, founding: { total: billingPolicy.FOUNDING_SLOTS, remaining: 0 }, pricesReady: false });
      _priceCache = result;
      _priceCacheExpiry = Date.now() + PRICE_CACHE_TTL;
    }

    // Founding slots change with every claim: never cached.
    const remaining = await foundingService.foundingRemaining().catch(() => 0);
    res.json({ ..._priceCache, founding: { total: billingPolicy.FOUNDING_SLOTS, remaining } });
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
    if (refuseTestModeCheckout(req, res, orgId)) return;
    // Money review: an account with an open dispute or a fraud warning buys
    // no more packs (a disputed pack keeps its credits until the dispute ends).
    const riskSub = await Subscription.findOne({
      organizationId: orgId,
      $or: [{ disputedAt: { $ne: null } }, { riskFlag: { $nin: [null, ''] } }],
    }, '_id');
    if (riskSub) {
      return res.status(409).json({ error: 'Your account is under review. Contact support to buy credits.', code: 'ACCOUNT_UNDER_REVIEW' });
    }

    // P14: packs are sold to paid plans only.
    if (PACKS_REQUIRE_PAID_TIER && (await tierService.getOrgTier(orgId)) === 'free') {
      return res.status(403).json({
        error: 'Credit packs are for paid plans. Upgrade to buy more credits.',
        code: 'PACKS_PAID_ONLY',
        upgradeUrl: '/pricing',
      });
    }
    await priceCatalog.waitReady(CATALOG_WAIT_MS);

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
      // P14: the same facts on the payment, so a refund can find the pack.
      payment_intent_data: {
        metadata: {
          organizationId: orgId.toString(),
          creditPackId: pack.id,
          credits: String(pack.credits),
        },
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
  updateExtraClients,
  changePlan,
  endTrial,
  getRefundPreview,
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
  _resetPriceCache: () => { _priceCache = null; _priceCacheExpiry = 0; },
  _setCatalogWaitMs: (ms) => { CATALOG_WAIT_MS = ms; },
  checkoutIdempotencyKey,
  TOPUP_REQUEST_COOLDOWN_MS,
};
