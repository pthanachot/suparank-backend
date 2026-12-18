/**
 * Client-facing (tenant-domain) checkout — Phase 16 MONEY CORE.
 *
 * These endpoints are PUBLIC (no platform auth): they run on an agency's
 * custom tenant domain and let that agency's *clients* subscribe to an
 * AgencyPlan. Money flows to the AGENCY'S connected Stripe account (Connect
 * Standard) with NO application fee — the agency keeps 100%. The platform
 * never takes a cut and this path never touches the platform credit system.
 *
 * Everything ships DARK behind the `saasMode` launch flag AND the org's
 * `custom.saasMode` entitlement. When either is off we return 404 (never
 * leak that a tenant/plan exists).
 *
 * INVARIANT I1: every tenant-facing URL is built from
 * domainService.resolveBaseUrl(orgId) so clients stay on the agency's domain.
 *
 * Production hardening (wl-fix, D27): every session is backed by a
 * ClientCheckoutIntent the Connect webhook binds from (never from metadata);
 * only client-billable workspaces can be billed; one open checkout per
 * workspace; one trial per workspace and client; self-serve signup without a
 * workspace is allowed while the agency has workspace room; per-IP and
 * per-org limits on this public endpoint.
 */

const { stripe, isConfigured, connectedAccountOptions } = require('../services/stripeService');
const flagService = require('../services/flagService');
const featureReadiness = require('../services/featureReadiness');
const brandService = require('../services/brandService');
const domainService = require('../services/domainService');
const AgencyPlan = require('../models/AgencyPlan');
const ClientSubscription = require('../models/ClientSubscription');
const ClientCheckoutIntent = require('../models/ClientCheckoutIntent');
const Organization = require('../models/Organization');
const Workspace = require('../models/Workspace');

// Statuses that count as "occupying" a workspace — a workspace with a sub in
// any of these may not start a second checkout (one-active-sub-per-workspace).
const OCCUPYING_STATUSES = ['trialing', 'active', 'past_due'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

// A checkout session stops accepting payment after this long (Stripe minimum
// is 30 minutes). Short windows keep "two open sessions" rare (SAAS-6).
const SESSION_TTL_MS = 60 * 60 * 1000;
// Stripe Checkout accepts trial_period_days up to 730.
const MAX_TRIAL_DAYS = 730;

// ─── Abuse limits on the PUBLIC checkout endpoint (ISO-5, AUTH-16) ──
// In-memory, per process. Each POST creates a Stripe session on the agency's
// account (and, self-serve, can mint a workspace and a branded invite).
const RATE_LIMITS = {
  ip: { max: 10, windowMs: 15 * 60 * 1000 },
  org: { max: 100, windowMs: 60 * 60 * 1000 },
};
const _hits = new Map();

function _rateLimited(kind, key) {
  const { max, windowMs } = RATE_LIMITS[kind];
  const k = `${kind}:${key}`;
  const now = Date.now();
  const list = (_hits.get(k) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    _hits.set(k, list);
    return true;
  }
  list.push(now);
  _hits.set(k, list);
  if (_hits.size > 10000) {
    for (const [key2, l] of _hits) if (!l.length || now - l[l.length - 1] > 60 * 60 * 1000) _hits.delete(key2);
  }
  return false;
}

/** Test hook: clear the in-memory rate limiter. */
function _resetRateLimits() {
  _hits.clear();
}

/**
 * Resolve the agency org from the X-Tenant-Host header and enforce the dark
 * gate. Returns the orgId (ObjectId) when the flag is live AND the org is
 * SaaS-mode entitled, otherwise null — callers 404 on null (no leak).
 */
async function resolveGatedOrg(req) {
  const host = req.headers['x-tenant-host'];
  const orgId = await domainService.resolveOrgByHost(host);
  if (!orgId) return null;

  const [flagLive, entitled] = await Promise.all([
    flagService.isFlagLive('saasMode'),
    brandService.isSaasModeEntitled(orgId),
  ]);
  if (!flagLive || !entitled) return null;

  // Pricing launch S1: client checkout is an entry surface. It opens only
  // when client billing is set up (live Stripe key, webhook secrets, custom
  // domains open, dataExport live). Same 404 as dark: no leak.
  if (!(await featureReadiness.readiness('saasMode')).ready) return null;

  // Phase 18 (DARK): a winding-down or suspended agency stops accepting NEW
  // clients (existing clients keep access during grace). The lifecycle query
  // only runs on the live+entitled path, so the dark path pays nothing. Treated
  // as 404 (indistinguishable from not-available) — no signup, no plan display.
  // Block only on an EXPLICIT non-active status: a missing field (legacy doc)
  // defaults to active, and every real org defaults to 'active' via the schema.
  const org = await Organization.findById(orgId).lean();
  if (org?.lifecycleStatus && org.lifecycleStatus !== 'active') return null;

  return orgId;
}

/** A plan can be sold only on the account its price lives on (SAAS-9). */
function _planSellable(plan, org) {
  if (!plan || plan.deletedAt || !plan.stripePriceId) return false;
  if (plan.connectedAccountId && plan.connectedAccountId !== org.stripeConnectAccountId) return false;
  return true;
}

/**
 * GET /api/tenant/checkout-context — PUBLIC.
 * Powers the tenant checkout page: the agency's ACTIVE plans (public display
 * fields only) plus the brand-safe org/product name. 404 when not entitled.
 */
async function getCheckoutContext(req, res) {
  try {
    const orgId = await resolveGatedOrg(req);
    if (!orgId) return res.status(404).json({ error: 'Not found' });

    const [plans, { brand }, org] = await Promise.all([
      AgencyPlan.find({ organizationId: orgId, active: true })
        .select('name description amount currency interval trialDays stripePriceId connectedAccountId deletedAt')
        .lean(),
      brandService.getBrandForOrg(orgId),
      Organization.findById(orgId).lean(),
    ]);

    const publicPlans = (plans || [])
      .filter((p) => !p.deletedAt && (!p.connectedAccountId || !org || p.connectedAccountId === org.stripeConnectAccountId))
      .map((p) => ({
        id: String(p._id),
        name: p.name,
        description: p.description || '',
        amount: p.amount,
        currency: p.currency,
        interval: p.interval,
        trialDays: Math.min(p.trialDays || 0, MAX_TRIAL_DAYS),
      }));

    return res.json({ orgName: brand.productName, plans: publicPlans });
  } catch (err) {
    // 404 (not 500) so an internal error on an entitled host is indistinguishable
    // from a non-entitled/unresolved host — no existence oracle for tenants.
    console.error('[client-checkout] getCheckoutContext error:', err.message);
    return res.status(404).json({ error: 'Not found' });
  }
}

/**
 * SAAS-6: close the earlier open checkout for this workspace before a new one
 * starts. Returns true when an earlier session already took a payment (the
 * caller answers 409: that payment binds through the webhook).
 */
async function _closeOpenIntents(workspaceId, org) {
  const open = await ClientCheckoutIntent.find({ workspaceId, status: 'open' }).lean();
  for (const intent of open || []) {
    let paid = false;
    if (intent.sessionId && new Date(intent.expiresAt) > new Date()) {
      try {
        await stripe.checkout.sessions.expire(intent.sessionId, {}, connectedAccountOptions(intent.connectedAccountId || org.stripeConnectAccountId));
      } catch (err) {
        // Not open any more: find out whether it was paid.
        try {
          const s = await stripe.checkout.sessions.retrieve(intent.sessionId, {}, connectedAccountOptions(intent.connectedAccountId || org.stripeConnectAccountId));
          paid = s?.status === 'complete';
        } catch (err2) {
          if (err2?.code !== 'resource_missing' && err2?.statusCode !== 404) throw err2;
        }
      }
    }
    if (paid) return true;
    await ClientCheckoutIntent.updateOne({ _id: intent._id, status: 'open' }, { $set: { status: 'expired' } });
  }
  return false;
}

/** Self-serve capacity (BIL-4 / WSP-6): refuse BEFORE payment, never after. */
async function _hasRoomForNewWorkspace(orgId) {
  const tierService = require('../services/tierService');
  const { config } = await tierService.getOrgTierConfig(orgId);
  const maxWs = config?.maxWorkspaces;
  if (maxWs == null) return true;
  const [wsCount, pending] = await Promise.all([
    Workspace.countDocuments({ organizationId: orgId, locked: { $ne: true } }),
    ClientCheckoutIntent.countDocuments({ organizationId: orgId, workspaceId: null, status: 'open', expiresAt: { $gt: new Date() } }),
  ]);
  return wsCount + pending < maxWs;
}

/**
 * POST /api/tenant/checkout — PUBLIC.
 * Body: { planId, workspaceId?, email }.
 *   - with workspaceId: bill an existing CLIENT-BILLABLE workspace of this
 *     agency (not its default workspace, no live client sub), ISO-5;
 *   - without: self-serve signup, the webhook provisions a new workspace and
 *     invites the client (SAAS-4), only while the agency has workspace room.
 * Records a ClientCheckoutIntent FIRST (the webhook binds only from it), then
 * creates a Stripe Checkout Session ON THE AGENCY'S CONNECTED ACCOUNT with NO
 * application fee / NO transfer_data (agency keeps 100%). Returns { url }.
 */
async function createClientCheckout(req, res) {
  try {
    const orgId = await resolveGatedOrg(req);
    if (!orgId) return res.status(404).json({ error: 'Not found' });

    const { planId, workspaceId, email } = req.body || {};
    if (!planId || !email || !EMAIL_RE.test(String(email)) || String(email).length > 254) {
      return res.status(400).json({ error: 'A valid plan and email are required' });
    }
    if (!OBJECT_ID_RE.test(String(planId)) || (workspaceId && !OBJECT_ID_RE.test(String(workspaceId)))) {
      return res.status(404).json({ error: 'Not found' });
    }

    if (_rateLimited('ip', req.ip || 'unknown') || _rateLimited('org', String(orgId))) {
      return res.status(429).json({ error: 'Too many checkout attempts. Try again later.' });
    }

    if (!isConfigured()) {
      return res.status(503).json({ error: 'Billing is not available right now' });
    }

    // The agency must have finished Connect onboarding (charges enabled) or
    // Stripe would reject the session — surface a clean 503 instead.
    const org = await Organization.findById(orgId).lean();
    if (!org || !org.stripeConnectAccountId || !org.connectChargesEnabled) {
      return res.status(503).json({ error: 'This agency is not ready to accept payments yet' });
    }

    const plan = await AgencyPlan.findOne({ _id: planId, organizationId: orgId, active: true }).lean();
    if (!plan || plan.deletedAt) return res.status(404).json({ error: 'Plan not found' });
    if (!_planSellable(plan, org)) {
      return res.status(503).json({ error: 'This plan is not available right now' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    let ownedWorkspace = null;
    if (workspaceId) {
      // CROSS-TENANT GUARD: the workspaceId comes from an UNAUTHENTICATED
      // request, so it MUST belong to this agency org. ISO-5: and it must be
      // client-billable (never the agency's own default workspace). 404, not
      // 403: never reveal a foreign workspace's existence.
      ownedWorkspace = await Workspace.findOne({ _id: workspaceId, organizationId: orgId })
        .select('_id isDefault')
        .lean();
      if (!ownedWorkspace || ownedWorkspace.isDefault) {
        return res.status(404).json({ error: 'Workspace not found' });
      }
      const existing = await ClientSubscription.findOne({
        workspaceId: ownedWorkspace._id,
        organizationId: orgId,
        status: { $in: OCCUPYING_STATUSES },
      }).lean();
      if (existing) {
        return res.status(409).json({ error: 'This workspace already has an active subscription' });
      }
      if (await _closeOpenIntents(ownedWorkspace._id, org)) {
        return res.status(409).json({ error: 'A payment for this workspace is already being processed' });
      }
    } else if (!(await _hasRoomForNewWorkspace(orgId))) {
      return res.status(409).json({ error: 'This agency cannot take new clients right now' });
    }

    // One trial per workspace and per client email (SAAS-6).
    let trialDays = Math.min(Math.max(Number(plan.trialDays) || 0, 0), MAX_TRIAL_DAYS);
    if (trialDays > 0) {
      const priorFilter = ownedWorkspace
        ? { organizationId: orgId, $or: [{ workspaceId: ownedWorkspace._id }, { clientEmail: normalizedEmail }] }
        : { organizationId: orgId, clientEmail: normalizedEmail };
      if (await ClientSubscription.exists(priorFilter)) trialDays = 0;
    }

    // Intent FIRST: the webhook binds only from it (SAAS-1). Its id rides in
    // the session metadata and client_reference_id.
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    let intent;
    try {
      intent = await ClientCheckoutIntent.create({
        organizationId: orgId,
        workspaceId: ownedWorkspace ? ownedWorkspace._id : null,
        agencyPlanId: plan._id,
        priceId: plan.stripePriceId,
        connectedAccountId: org.stripeConnectAccountId,
        email: normalizedEmail,
        trialDays,
        expiresAt,
      });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({ error: 'A checkout for this workspace is already open. Try again in a minute.' });
      }
      throw err;
    }

    // Invariant I1 — tenant URLs on the agency's own domain.
    const baseUrl = await domainService.resolveBaseUrl(orgId);
    const back = new URLSearchParams({ plan: String(plan._id) });
    if (ownedWorkspace) back.set('workspace', String(ownedWorkspace._id));
    const successParams = ownedWorkspace ? '' : '&new=1';

    const metadata = {
      sr_intent: String(intent._id),
      organizationId: String(orgId),
      agencyPlanId: String(plan._id),
      workspaceId: ownedWorkspace ? String(ownedWorkspace._id) : '',
    };

    let session;
    try {
      session = await stripe.checkout.sessions.create(
        {
          mode: 'subscription',
          line_items: [{ price: plan.stripePriceId, quantity: 1 }],
          customer_email: normalizedEmail,
          client_reference_id: String(intent._id),
          allow_promotion_codes: true,
          expires_at: Math.floor(expiresAt.getTime() / 1000),
          subscription_data: {
            trial_period_days: trialDays || undefined,
            metadata,
          },
          metadata,
          success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}${successParams}`,
          cancel_url: `${baseUrl}/checkout?${back.toString()}`,
          // NO application_fee_percent / NO transfer_data — agency keeps 100%.
        },
        { ...connectedAccountOptions(org.stripeConnectAccountId), idempotencyKey: `client-checkout-${intent._id}` }
      );
    } catch (err) {
      await ClientCheckoutIntent.updateOne({ _id: intent._id }, { $set: { status: 'failed' } }).catch(() => {});
      console.error('[client-checkout] session create failed:', err.message);
      return res.status(503).json({ error: 'This plan is not available right now' });
    }

    await ClientCheckoutIntent.updateOne({ _id: intent._id }, { $set: { sessionId: session.id || null } });
    return res.json({ url: session.url });
  } catch (err) {
    console.error('[client-checkout] createClientCheckout error:', err.message);
    return res.status(500).json({ error: 'Failed to create checkout session' });
  }
}

module.exports = {
  getCheckoutContext,
  createClientCheckout,
  resolveGatedOrg,
  _resetRateLimits,
  RATE_LIMITS,
  MAX_TRIAL_DAYS,
};
