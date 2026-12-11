/**
 * Agency console (Phase 19) — READ-ONLY endpoints powering an agency's client
 * roster + overview. Owner or org-wide admin only (same gate as usage reporting).
 * Routes are behind requireFeature('saasMode'), so this ships inert until SaaS
 * mode launches (no client subs exist while dark → empty anyway).
 *
 *   GET  /api/org/organizations/:orgId/console/roster?period=YYYY-MM
 *   GET  /api/org/organizations/:orgId/console/overview?period=YYYY-MM
 *   POST /api/org/organizations/:orgId/console/clients/:workspaceId/detach
 *        (owner only, not under impersonation) stop client billing on a
 *        workspace: cancel its live client sub on the connected account (no
 *        refund) and lift its client lock (SAAS-3 / ISO-5).
 */

const agencyConsoleService = require('../services/agencyConsoleService');
const clientBilling = require('../services/clientBilling');
const auditService = require('../services/auditService');
const reportService = require('../services/reportService');
const orgMemberController = require('./orgMemberController');

/** Shared gate: owner or org-wide admin (scoped clients/staff can't see it). */
async function _gate(req, res) {
  const result = await orgMemberController.resolveOrgWithAccess(req, res, true);
  if (!result) return null;
  const { org, callerRole, accessScope } = result;
  if (accessScope === 'assigned' && callerRole !== 'owner') {
    res.status(403).json({ error: 'You do not have access to the agency console' });
    return null;
  }
  return org;
}

/** Validate ?period= up front (absent → service default = current month). */
function _period(req, res) {
  const period = req.query.period;
  if (period !== undefined && !reportService.isValidPeriod(period)) {
    res.status(400).json({ error: 'Invalid period: expected YYYY-MM' });
    return { bad: true };
  }
  return { period };
}

const getRoster = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;
    const { bad, period } = _period(req, res);
    if (bad) return;
    res.json(await agencyConsoleService.getClientRoster(org._id, period));
  } catch (error) {
    console.error('Agency console roster error:', error);
    res.status(500).json({ error: 'Failed to load client roster' });
  }
};

const getOverview = async (req, res) => {
  try {
    const org = await _gate(req, res);
    if (!org) return;
    const { bad, period } = _period(req, res);
    if (bad) return;
    res.json(await agencyConsoleService.getAgencyOverview(org._id, period));
  } catch (error) {
    console.error('Agency console overview error:', error);
    res.status(500).json({ error: 'Failed to load agency overview' });
  }
};

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

const detachClient = async (req, res) => {
  try {
    if (req.user?.impersonatedBy) {
      return res.status(403).json({ error: 'This action is not available while impersonating.', code: 'IMPERSONATION_FORBIDDEN' });
    }
    const result = await orgMemberController.resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;
    if (callerRole !== 'owner') {
      return res.status(403).json({ error: 'Only the organization owner can stop client billing.' });
    }
    const { workspaceId } = req.params;
    if (!OBJECT_ID_RE.test(String(workspaceId || ''))) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const out = await clientBilling.detachWorkspace(workspaceId, { orgId: org._id, reason: 'agency_detached' });
    if (!out.found) return res.status(404).json({ error: 'Workspace not found' });
    if (out.errors.length) {
      console.error('[agency-console] detach failed:', out.errors.join('; '));
      // 503, not 502: Cloudflare swaps a 502 body for its own page (QA B35).
      return res.status(503).json({
        error: 'Stripe did not cancel the subscription. Try again in a minute.',
        code: 'CLIENT_BILLING_CANCEL_FAILED',
      });
    }
    auditService.record({
      organizationId: org._id,
      userId: req.user.userId,
      actorEmail: req.user.email,
      action: 'billing.client_billing_detached',
      resourceId: String(workspaceId),
      meta: { canceled: out.canceled },
      ip: req.ip,
    });
    return res.json({ success: true, canceled: out.canceled });
  } catch (error) {
    console.error('Agency console detach error:', error);
    return res.status(500).json({ error: 'Failed to stop client billing' });
  }
};

module.exports = { getRoster, getOverview, detachClient };
