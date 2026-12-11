/**
 * Agency plan builder (Phase 16 — SaaS/agency mode).
 *
 *   GET    /api/org/organizations/:orgId/agency-plans           list the agency's plans
 *   POST   /api/org/organizations/:orgId/agency-plans           create a plan
 *   PUT    /api/org/organizations/:orgId/agency-plans/:planId   update a plan
 *   DELETE /api/org/organizations/:orgId/agency-plans/:planId   soft-delete a plan
 *
 * A plan's Stripe Product + Price are created ON THE AGENCY'S CONNECTED ACCOUNT
 * (Connect Standard) via `connectedAccountOptions(org.stripeConnectAccountId)` —
 * never on the platform account. Clients pay the agency directly.
 *
 * PRICE IMMUTABILITY: a Stripe Price's amount/interval/currency cannot be edited.
 * When those change on updatePlan we create a NEW Price, archive the old one, and
 * repoint `stripePriceId`. Existing ClientSubscriptions keep billing on their old
 * price until they re-subscribe — we intentionally do NOT mutate live subs here.
 *
 * Listing is open to the owner and org-wide admins. Creating, editing and
 * deleting plans sets prices on the agency's connected account (a cash path),
 * so writes are OWNER ONLY (ISO-11 decision; billing.manage is owner-only and
 * the page is owner-only). `saasMode` entitlement gated; routes additionally
 * sit behind the `saasMode` launch flag (requireFeature), so this ships DARK.
 *
 * Plan states (SAAS-9): a deleted plan (deletedAt) is hidden and can never be
 * activated again. A plan whose price lives on an earlier connected account
 * (disconnect, then reconnect) gets a fresh product and price on the current
 * account when it is activated. trialDays is 0 to 730 (Stripe's limit) and
 * editable; it applies to new checkouts only.
 */

const stripeService = require('../services/stripeService');
const brandService = require('../services/brandService');
const auditService = require('../services/auditService');
const orgMemberController = require('./orgMemberController');
const AgencyPlan = require('../models/AgencyPlan');
const ClientSubscription = require('../models/ClientSubscription');
const { LIVE_STATUSES } = require('../services/clientBilling');

// BIL-15: 'maxSeats' is no longer accepted. Nothing enforces a per-plan seat
// count, so selling it would promise something the product does not do. The
// schema field stays for old documents.
const LIMIT_KEYS = [
  'maxArticlesPerMonth',
  'maxAiTrackerPromptsPerMonth',
  'maxKeywordLookupsPerMonth',
  'maxAuditsPerMonth',
  'creditsPerMonth',
];
const MAX_TRIAL_DAYS = 730;
const INTERVALS = ['month', 'year'];
// Stripe-supported currencies vary; we accept a 3-letter ISO code and let
// Stripe reject truly-unsupported ones. This blocks obvious garbage locally
// (parity with the interval/amount validation) rather than round-tripping it.
const CURRENCY_RE = /^[a-z]{3}$/;

/**
 * Shared gate: owner (writes) or owner/org-wide admin (reads), SaaS-mode-entitled
 * org. allowWindDown (BIL-6): listing and deleting plans also work while the
 * org is winding_down, so an agency whose platform plan ended can still see
 * and stop what it sells. Creating and editing still need the entitlement.
 */
async function _gate(req, res, { ownerOnly = false, allowWindDown = false } = {}) {
  const result = await orgMemberController.resolveOrgWithAccess(req, res, true);
  if (!result) return null;
  const { org, callerRole, accessScope } = result;
  if (accessScope === 'assigned' && callerRole !== 'owner') {
    res.status(403).json({ error: 'You do not have access to billing settings' });
    return null;
  }
  if (ownerOnly && callerRole !== 'owner') {
    res.status(403).json({ error: 'Only the organization owner can change client plans.' });
    return null;
  }
  const windingDown = allowWindDown && org.lifecycleStatus === 'winding_down';
  if (!windingDown && !(await brandService.isSaasModeEntitled(org._id))) {
    res.status(403).json({
      error: 'Client billing requires the Agency plan',
      code: 'UPGRADE_REQUIRED',
    });
    return null;
  }
  return org;
}

/** Writes require a live connected account (charges enabled). Returns true if it responded. */
function _refuseIfNotConnectReady(org, res) {
  if (!org.connectChargesEnabled) {
    res.status(409).json({ error: 'Complete Stripe Connect onboarding first' });
    return true;
  }
  return false;
}

function _audit(req, org, action, meta) {
  auditService.record({
    organizationId: org._id,
    userId: req.user.userId,
    actorEmail: req.user.email,
    impersonatedBy: req.user?.impersonatedBy || null,
    action,
    resourceId: org._id,
    meta,
    ip: req.ip,
  });
}

/** Whitelist + coerce the limits object. null/absent = unlimited for that dimension. */
function _sanitizeLimits(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of LIMIT_KEYS) {
    if (!(key in raw)) continue;
    const v = raw[key];
    if (v === null || v === '') {
      out[key] = null;
    } else {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) out[key] = Math.floor(n);
    }
  }
  return out;
}

/** trialDays: an integer from 0 to 730, or undefined when invalid. */
function _parseTrialDays(raw) {
  const n = raw == null || raw === '' ? 0 : Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= MAX_TRIAL_DAYS ? n : undefined;
}

/**
 * SAAS-17: the currencies the connected account can charge in. Best effort:
 * null when Stripe cannot tell us (the regex check still applies and Stripe
 * rejects the rest).
 */
async function _supportedCurrencies(org) {
  try {
    const acct = await stripeService.stripe.accounts.retrieve(org.stripeConnectAccountId);
    if (!acct?.country) return null;
    const spec = await stripeService.stripe.countrySpecs.retrieve(acct.country);
    const list = spec?.supported_payment_currencies;
    return Array.isArray(list) && list.length ? list.map((c) => String(c).toLowerCase()) : null;
  } catch (err) {
    console.error('[agencyPlan] currency lookup failed (non-fatal):', err.message);
    return null;
  }
}

/** Create a product + recurring price for `plan` on the org's CURRENT account. */
async function _createStripeObjects(org, { name, description, amount, currency, interval }) {
  const opts = stripeService.connectedAccountOptions(org.stripeConnectAccountId);
  const product = await stripeService.stripe.products.create(
    { name, ...(description ? { description } : {}) },
    opts
  );
  const price = await stripeService.stripe.prices.create(
    { product: product.id, unit_amount: amount, currency, recurring: { interval } },
    opts
  );
  return { product, price };
}

/**
 * SAAS-9: before a plan goes on sale again, make sure its price is active on
 * the org's CURRENT connected account. Recreates the product and price when the
 * plan was made on an earlier account or its price was archived. Mutates
 * `plan` (not saved). Throws on a Stripe failure.
 */
async function _ensureSellable(org, plan) {
  const opts = stripeService.connectedAccountOptions(org.stripeConnectAccountId);
  let ok = Boolean(plan.stripePriceId) && (!plan.connectedAccountId || plan.connectedAccountId === org.stripeConnectAccountId);
  if (ok) {
    try {
      const price = await stripeService.stripe.prices.retrieve(plan.stripePriceId, opts);
      ok = Boolean(price?.active);
    } catch (err) {
      if (err?.code !== 'resource_missing' && err?.statusCode !== 404) throw err;
      ok = false;
    }
  }
  if (ok) {
    if (!plan.connectedAccountId) plan.connectedAccountId = org.stripeConnectAccountId;
    return false;
  }
  const { product, price } = await _createStripeObjects(org, plan);
  plan.stripeProductId = product.id;
  plan.stripePriceId = price.id;
  plan.connectedAccountId = org.stripeConnectAccountId;
  plan.priceHistory = [...new Set([...(plan.priceHistory || []), price.id])];
  return true;
}

// ─── GET: list this agency's plans ────────────────────────────────

const listPlans = async (req, res) => {
  try {
    const org = await _gate(req, res, { allowWindDown: true });
    if (!org) return;
    const plans = await AgencyPlan.find({ organizationId: org._id, deletedAt: null }).sort({ createdAt: -1 }).lean();
    // needsReconnect: the plan's price lives on an earlier Stripe account. It
    // gets a new price on the current account when it is activated.
    return res.json({
      plans: (plans || []).map((p) => ({
        ...p,
        needsReconnect: Boolean(p.connectedAccountId && p.connectedAccountId !== org.stripeConnectAccountId),
      })),
    });
  } catch (error) {
    console.error('List agency plans error:', error);
    return res.status(500).json({ error: 'Failed to load agency plans' });
  }
};

// ─── POST: create a plan (Product + recurring Price on the connected account) ──

const createPlan = async (req, res) => {
  try {
    const org = await _gate(req, res, { ownerOnly: true });
    if (!org) return;
    if (_refuseIfNotConnectReady(org, res)) return;

    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'A plan name is required' });

    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be a positive integer (in cents)' });
    }

    const currency = (typeof body.currency === 'string' && body.currency.trim()
      ? body.currency
      : 'usd'
    ).toLowerCase();
    if (!CURRENCY_RE.test(currency)) {
      return res.status(400).json({ error: 'currency must be a 3-letter ISO code' });
    }

    const interval = body.interval || 'month';
    if (!INTERVALS.includes(interval)) {
      return res.status(400).json({ error: "interval must be 'month' or 'year'" });
    }

    const trialDays = _parseTrialDays(body.trialDays);
    if (trialDays === undefined) {
      return res.status(400).json({ error: 'Trial days must be a whole number from 0 to 730.' });
    }

    const supported = await _supportedCurrencies(org);
    if (supported && !supported.includes(currency)) {
      return res.status(400).json({ error: 'Your Stripe account cannot charge in this currency.' });
    }

    const description = typeof body.description === 'string' ? body.description : '';
    const limits = _sanitizeLimits(body.limits);

    let product;
    let price;
    try {
      ({ product, price } = await _createStripeObjects(org, { name, description, amount, currency, interval }));
    } catch (err) {
      console.error('[agencyPlan] Stripe product/price create failed:', err.message);
      return res.status(503).json({ error: `Stripe error: ${err.message}` });
    }

    const plan = await AgencyPlan.create({
      organizationId: org._id,
      name,
      description,
      amount,
      currency,
      interval,
      trialDays,
      limits,
      stripeProductId: product.id,
      stripePriceId: price.id,
      priceHistory: [price.id],
      connectedAccountId: org.stripeConnectAccountId,
      createdBy: req.user.userId,
    });

    _audit(req, org, 'billing.agency_plan_created', {
      planId: plan._id,
      name,
      amount,
      currency,
      interval,
    });
    return res.status(201).json({ plan });
  } catch (error) {
    console.error('Create agency plan error:', error);
    return res.status(500).json({ error: 'Failed to create agency plan' });
  }
};

// ─── PUT: update a plan (rotate the Stripe Price if pricing changes) ──

const updatePlan = async (req, res) => {
  try {
    const org = await _gate(req, res, { ownerOnly: true });
    if (!org) return;
    if (_refuseIfNotConnectReady(org, res)) return;

    const plan = await AgencyPlan.findOne({
      _id: req.params.planId,
      organizationId: org._id,
    });
    if (!plan || plan.deletedAt) return res.status(404).json({ error: 'Plan not found' });

    const body = req.body || {};
    const wasActive = plan.active !== false;

    // ── Freely-editable metadata ──
    if (typeof body.name === 'string') {
      const name = body.name.trim();
      if (!name) return res.status(400).json({ error: 'A plan name is required' });
      plan.name = name;
    }
    if (typeof body.description === 'string') plan.description = body.description;
    if (body.limits !== undefined) {
      plan.limits = { ...(plan.limits?.toObject?.() || plan.limits), ..._sanitizeLimits(body.limits) };
    }
    if (typeof body.active === 'boolean') plan.active = body.active;
    if (body.trialDays !== undefined) {
      const trialDays = _parseTrialDays(body.trialDays);
      if (trialDays === undefined) {
        return res.status(400).json({ error: 'Trial days must be a whole number from 0 to 730.' });
      }
      plan.trialDays = trialDays; // new checkouts only
    }

    // ── Pricing (immutable in Stripe → rotate the Price) ──
    const nextAmount = body.amount == null ? plan.amount : Number(body.amount);
    const nextInterval = body.interval == null ? plan.interval : body.interval;
    const nextCurrency = body.currency == null ? plan.currency : String(body.currency).toLowerCase();

    const pricingChanged =
      nextAmount !== plan.amount ||
      nextInterval !== plan.interval ||
      nextCurrency !== plan.currency;

    let recreated = false;
    if (pricingChanged) {
      if (!Number.isInteger(nextAmount) || nextAmount <= 0) {
        return res.status(400).json({ error: 'amount must be a positive integer (in cents)' });
      }
      if (!INTERVALS.includes(nextInterval)) {
        return res.status(400).json({ error: "interval must be 'month' or 'year'" });
      }
      if (!CURRENCY_RE.test(nextCurrency)) {
        return res.status(400).json({ error: 'currency must be a 3-letter ISO code' });
      }

      const opts = stripeService.connectedAccountOptions(org.stripeConnectAccountId);
      // A plan made on an earlier connected account has no product here: make
      // a new product and price on the current account, and leave the old
      // account's price alone (we may no longer reach it).
      const onEarlierAccount = Boolean(plan.connectedAccountId && plan.connectedAccountId !== org.stripeConnectAccountId);
      let oldPriceId = onEarlierAccount ? null : plan.stripePriceId;
      try {
        let newPrice;
        if (onEarlierAccount) {
          const created = await _createStripeObjects(org, {
            name: plan.name, description: plan.description, amount: nextAmount, currency: nextCurrency, interval: nextInterval,
          });
          plan.stripeProductId = created.product.id;
          newPrice = created.price;
          recreated = true;
        } else {
          newPrice = await stripeService.stripe.prices.create(
            {
              product: plan.stripeProductId,
              unit_amount: nextAmount,
              currency: nextCurrency,
              recurring: { interval: nextInterval },
            },
            opts
          );
        }
        plan.stripePriceId = newPrice.id;
        plan.priceHistory = [...new Set([...(plan.priceHistory || []), newPrice.id])];
        plan.connectedAccountId = org.stripeConnectAccountId;
        plan.amount = nextAmount;
        plan.interval = nextInterval;
        plan.currency = nextCurrency;
        // Persist the repoint BEFORE archiving the old price. If save fails, the
        // old price is still active and the (unsaved) plan still points to it —
        // consistent, just an orphaned unused new price. Archiving after the
        // save can never strand the plan on an archived price.
        await plan.save();
        if (oldPriceId) {
          await stripeService.stripe.prices
            .update(oldPriceId, { active: false }, opts)
            .catch((err) => console.error('[agencyPlan] old price archive failed (harmless):', err.message));
        }
      } catch (err) {
        console.error('[agencyPlan] Stripe price rotation failed:', err.message);
        return res.status(503).json({ error: `Stripe error: ${err.message}` });
      }
    } else {
      if (plan.active && !wasActive) {
        // Re-activation: the price must be live on the CURRENT account.
        try {
          recreated = await _ensureSellable(org, plan);
        } catch (err) {
          console.error('[agencyPlan] re-activation price check failed:', err.message);
          return res.status(503).json({ error: `Stripe error: ${err.message}` });
        }
      }
      await plan.save();
    }
    // SAAS-15: limit edits apply to current clients right away (limits are
    // read live). Tell the caller how many so the form can say so.
    let existingClients = 0;
    try {
      existingClients = await ClientSubscription.countDocuments({
        organizationId: org._id,
        agencyPlanId: plan._id,
        status: { $in: LIVE_STATUSES },
      });
    } catch (err) {
      existingClients = 0;
    }
    _audit(req, org, 'billing.agency_plan_updated', {
      planId: plan._id,
      pricingChanged,
      recreated,
    });
    return res.json({ plan, existingClients });
  } catch (error) {
    console.error('Update agency plan error:', error);
    return res.status(500).json({ error: 'Failed to update agency plan' });
  }
};

// ─── DELETE: soft-delete + archive the Stripe Price ───────────────

const deletePlan = async (req, res) => {
  try {
    const org = await _gate(req, res, { ownerOnly: true, allowWindDown: true });
    if (!org) return;

    const plan = await AgencyPlan.findOne({
      _id: req.params.planId,
      organizationId: org._id,
    });
    if (!plan || plan.deletedAt) return res.status(404).json({ error: 'Plan not found' });

    // R3-7: a plan whose price lives on an earlier connected account (or with
    // no account linked now) has nothing to archive here: disconnect already
    // archived it, and the current account never had it. Only a price on the
    // CURRENT account is archived, and only that needs Connect to be ready.
    const archiveHere = Boolean(
      plan.stripePriceId
      && org.stripeConnectAccountId
      && (!plan.connectedAccountId || plan.connectedAccountId === org.stripeConnectAccountId)
    );
    if (archiveHere && _refuseIfNotConnectReady(org, res)) return;

    // Refuse while any client is live on this plan — including past_due, which
    // is still billing (Stripe mid-retry): deleting would archive the price out
    // from under a recoverable subscription.
    const liveSub = await ClientSubscription.findOne({
      organizationId: org._id,
      agencyPlanId: plan._id,
      status: { $in: LIVE_STATUSES },
    });
    if (liveSub) {
      return res.status(409).json({
        error: 'This plan has clients with live subscriptions. It cannot be deleted. Deactivate it instead.',
      });
    }

    if (archiveHere) {
      const opts = stripeService.connectedAccountOptions(org.stripeConnectAccountId);
      try {
        await stripeService.stripe.prices.update(plan.stripePriceId, { active: false }, opts);
      } catch (err) {
        // A price that is not on this account is already unsellable here.
        if (!(err?.code === 'resource_missing' || err?.statusCode === 404)) {
          console.error('[agencyPlan] Stripe price archive failed:', err.message);
          return res.status(503).json({ error: `Stripe error: ${err.message}` });
        }
      }
    }

    plan.active = false;
    plan.deletedAt = new Date();
    await plan.save();

    _audit(req, org, 'billing.agency_plan_deleted', { planId: plan._id });
    return res.json({ success: true });
  } catch (error) {
    console.error('Delete agency plan error:', error);
    return res.status(500).json({ error: 'Failed to delete agency plan' });
  }
};

module.exports = { listPlans, createPlan, updatePlan, deletePlan, LIMIT_KEYS, MAX_TRIAL_DAYS };
