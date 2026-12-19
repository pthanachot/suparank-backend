/**
 * Stripe Connect onboarding (Phase 16 — SaaS/agency mode).
 *
 *   POST   /api/org/organizations/:orgId/connect/onboard    start/continue onboarding
 *   GET    /api/org/organizations/:orgId/connect/status     Connect account status (synced)
 *   POST   /api/org/organizations/:orgId/connect/disconnect unlink the connected account
 *
 * Connect **Standard**: the agency owns its own Stripe account (disputes, tax,
 * payouts). We never delete their account on disconnect — we only unlink locally.
 *
 * Status is readable by the owner and org-wide admins. Onboard and disconnect
 * decide where client payments go, so they are OWNER ONLY and refused under
 * impersonation (SAAS-12 / ISO-11, D29; billing.manage is owner-only). All
 * handlers are `saasMode` entitlement gated and sit behind the `saasMode` launch
 * flag (requireFeature) at the route layer, so this ships DARK.
 */

const stripeService = require('../services/stripeService');
const featureReadiness = require('../services/featureReadiness');
const brandService = require('../services/brandService');
const auditService = require('../services/auditService');
const orgMemberController = require('./orgMemberController');
const Organization = require('../models/Organization');
const ClientSubscription = require('../models/ClientSubscription');
const AgencyPlan = require('../models/AgencyPlan');
const User = require('../models/User');

const clientBilling = require('../services/clientBilling');
const domainService = require('../services/domainService');
const { appUrl } = require('../config/appUrl');

/**
 * SAAS-18: send the owner back to the host they started on. The verified
 * tenant host when it belongs to THIS org, else the platform app URL.
 * Computed per request (never cached at module load).
 */
async function _returnOrigin(req, orgId) {
  try {
    const tenant = await domainService.resolveTenantFromRequest(req);
    if (tenant?.hostname && tenant.orgId && String(tenant.orgId) === String(orgId)) {
      return `https://${tenant.hostname}`;
    }
  } catch (err) {
    console.error('[connect] tenant origin lookup failed:', err.message);
  }
  return appUrl();
}

/**
 * Shared gate: SaaS-mode-entitled org, Stripe configured, and
 *  - ownerOnly=false (status): owner or org-wide admin,
 *  - ownerOnly=true (onboard, disconnect): the owner, never under impersonation.
 * allowWindDown (BIL-6): reading the status and disconnecting also work while
 * the org is winding_down (its platform plan ended, clients keep access for
 * the grace). Starting a new onboarding still needs the entitlement.
 * requireReady (pricing launch S1, onboarding only): client billing must be
 * set up on the platform (featureReadiness 'saasMode': a live Stripe key,
 * both webhook secrets, custom domains open, dataExport live). The route's
 * requireFeature already checks this; onboarding creates a Stripe account,
 * so it checks again here (a test key must never mint connected accounts in
 * production). Status and disconnect rely on the route gate alone.
 * Writes the error response itself and returns the org (lean) or null.
 */
async function _gate(req, res, { ownerOnly = false, allowWindDown = false, requireReady = false } = {}) {
  if (ownerOnly && req.user?.impersonatedBy) {
    res.status(403).json({ error: 'This action is not available while impersonating.', code: 'IMPERSONATION_FORBIDDEN' });
    return null;
  }
  const result = await orgMemberController.resolveOrgWithAccess(req, res, true);
  if (!result) return null;
  const { org, callerRole, accessScope } = result;
  if (accessScope === 'assigned' && callerRole !== 'owner') {
    res.status(403).json({ error: 'You do not have access to billing settings' });
    return null;
  }
  if (ownerOnly && callerRole !== 'owner') {
    res.status(403).json({ error: 'Only the organization owner can manage client billing.' });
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
  if (!stripeService.isConfigured()) {
    res.status(503).json({ error: 'Stripe is not configured on this platform yet' });
    return null;
  }
  if (requireReady && !(await featureReadiness.readiness('saasMode')).ready) {
    res.status(404).json({ ...featureReadiness.NOT_READY_BODY });
    return null;
  }
  return org;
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

// ─── POST onboard: create/continue a Standard onboarding link ─────

const startConnectOnboarding = async (req, res) => {
  try {
    const org = await _gate(req, res, { ownerOnly: true, requireReady: true });
    if (!org) return;

    try {
      let accountId = org.stripeConnectAccountId;
      if (!accountId) {
        // Bill/notify the agency OWNER, not necessarily the acting admin.
        const owner = await User.findById(org.ownerId).select('email').lean();
        const account = await stripeService.stripe.accounts.create({
          type: 'standard',
          email: owner?.email || req.user.email,
          metadata: { organizationId: String(org._id) },
        });
        // Atomic claim: adopt this account only if the org still has none, so a
        // concurrent onboarding (double-click / two tabs) can't create two
        // accounts and clobber the first. If we lost the race, keep the winner's
        // account (ours is an orphan in Stripe — logged for manual cleanup).
        const claimed = await Organization.findOneAndUpdate(
          { _id: org._id, $or: [{ stripeConnectAccountId: null }, { stripeConnectAccountId: { $exists: false } }] },
          { stripeConnectAccountId: account.id },
          { new: true }
        );
        if (claimed && claimed.stripeConnectAccountId === account.id) {
          accountId = account.id;
        } else {
          const fresh = await Organization.findById(org._id).select('stripeConnectAccountId').lean();
          accountId = (fresh && fresh.stripeConnectAccountId) || account.id;
          console.error(`[connect] onboarding race — created orphan account ${account.id}, using existing ${accountId}`);
        }
      }

      const origin = await _returnOrigin(req, org._id);
      const link = await stripeService.stripe.accountLinks.create({
        account: accountId,
        refresh_url: `${origin}/settings/billing/connect?refresh=1`,
        return_url: `${origin}/settings/billing/connect?done=1`,
        type: 'account_onboarding',
      });

      _audit(req, org, 'billing.connect_onboarding_started', { accountId });
      return res.json({ url: link.url });
    } catch (err) {
      console.error('[connect] onboarding link failed:', err.message);
      // R3-6: only a confirmed loss of access (explicit Stripe signal AND a
      // working platform key) resets the link. A bad platform key is a 503.
      if (org.stripeConnectAccountId && (await clientBilling.confirmAccountLost(err))) {
        // SAAS-10: the agency removed the platform from this account. Reset the
        // link so the next click starts a fresh onboarding.
        await clientBilling.handleAccountDeauthorized(org, { source: 'onboard' });
        return res.status(409).json({ error: 'Your Stripe account is no longer connected. Click again to connect Stripe.', code: 'CONNECT_RESET' });
      }
      return res.status(503).json({ error: 'Stripe is not responding. Try again in a minute.' });
    }
  } catch (error) {
    console.error('Start connect onboarding error:', error);
    return res.status(500).json({ error: 'Failed to start Stripe Connect onboarding' });
  }
};

// ─── GET status: retrieve + sync the connected account ────────────

const getConnectStatus = async (req, res) => {
  try {
    const org = await _gate(req, res, { allowWindDown: true });
    if (!org) return;

    if (!org.stripeConnectAccountId) {
      return res.json({ connected: false });
    }

    let account;
    try {
      account = await stripeService.stripe.accounts.retrieve(org.stripeConnectAccountId);
    } catch (err) {
      console.error('[connect] account retrieve failed:', err.message);
      if (await clientBilling.confirmAccountLost(err)) {
        // SAAS-10: we lost access (the agency removed the platform). Reset
        // locally so the page offers a fresh connect instead of a dead end.
        // R3-6: a platform key failure (401, restricted key 403) never gets
        // here: confirmAccountLost needs an explicit signal and a working key.
        await clientBilling.handleAccountDeauthorized(org, { source: 'status' });
        return res.json({ connected: false, reset: true });
      }
      return res.status(503).json({ error: 'Stripe is not responding. Try again in a minute.' });
    }

    const chargesEnabled = Boolean(account.charges_enabled);
    const payoutsEnabled = Boolean(account.payouts_enabled);
    const detailsSubmitted = Boolean(account.details_submitted);

    const update = {
      connectChargesEnabled: chargesEnabled,
      connectPayoutsEnabled: payoutsEnabled,
      connectDetailsSubmitted: detailsSubmitted,
    };
    // Stamp the first time charges go live and keep it stable thereafter.
    if (chargesEnabled && !org.connectOnboardedAt) {
      update.connectOnboardedAt = new Date();
    }
    await Organization.findByIdAndUpdate(org._id, update);

    return res.json({
      connected: true,
      chargesEnabled,
      payoutsEnabled,
      detailsSubmitted,
      onboardedAt: update.connectOnboardedAt || org.connectOnboardedAt || null,
      requirements: account.requirements?.currently_due || [],
    });
  } catch (error) {
    console.error('Get connect status error:', error);
    return res.status(500).json({ error: 'Failed to load Stripe Connect status' });
  }
};

// ─── POST disconnect: unlink locally (never delete the account) ───

const disconnect = async (req, res) => {
  try {
    const org = await _gate(req, res, { ownerOnly: true, allowWindDown: true });
    if (!org) return;

    // Refuse if any client is mid-billing — unlinking would orphan live subs
    // (the connected account keeps charging while we've lost the routing).
    // past_due counts: Stripe is still retrying and the sub can recover.
    // paused, unpaid and incomplete subs can still bill or resume, so they
    // count as live too (SAAS-2).
    const liveSub = await ClientSubscription.findOne({
      organizationId: org._id,
      status: { $in: clientBilling.LIVE_STATUSES },
    });
    if (liveSub) {
      return res.status(409).json({
        error:
          'Stripe cannot be disconnected while clients have live subscriptions. Stop client billing for those workspaces first.',
      });
    }

    // SAAS-9: archive the plan prices while we still have access, so a plan can
    // never be sold on this account again. Best effort (the account may
    // already be unreachable). Plans keep connectedAccountId: activating one
    // later recreates its product and price on the new account.
    if (org.stripeConnectAccountId) {
      const plans = await AgencyPlan.find({ organizationId: org._id, deletedAt: null }).select('stripePriceId').lean();
      const opts = stripeService.connectedAccountOptions(org.stripeConnectAccountId);
      for (const plan of plans || []) {
        if (!plan.stripePriceId) continue;
        await stripeService.stripe.prices
          .update(plan.stripePriceId, { active: false }, opts)
          .catch((err) => console.error(`[connect] price archive on disconnect failed for ${plan.stripePriceId}:`, err.message));
      }
    }

    // Standard accounts belong to the agency — only unlink locally, never delete.
    await Organization.findByIdAndUpdate(org._id, {
      stripeConnectAccountId: null,
      connectChargesEnabled: false,
      connectPayoutsEnabled: false,
      connectDetailsSubmitted: false,
      connectOnboardedAt: null,
    });
    // Deactivate the agency's plans — they can't sell without a connected account.
    await AgencyPlan.updateMany({ organizationId: org._id }, { active: false });

    _audit(req, org, 'billing.connect_disconnected', { accountId: org.stripeConnectAccountId || null });
    return res.json({ success: true });
  } catch (error) {
    console.error('Disconnect connect error:', error);
    return res.status(500).json({ error: 'Failed to disconnect Stripe Connect' });
  }
};

module.exports = { startConnectOnboarding, getConnectStatus, disconnect };
