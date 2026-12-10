/**
 * Platform-admin console (Phase 19B). All routes are behind adminMiddleware
 * (authenticateToken + validateAdmin), so req.user is a verified platform admin
 * and never an impersonated session (validateAdmin rejects those).
 *
 *   GET  /api/admin/tenants?page&limit&search&kind  — fleet list (kind=agency: white-label tenants)
 *   GET  /api/admin/health-board                   — WL health signals
 *   GET  /api/admin/impersonations                 — live impersonation sessions
 *   POST /api/admin/organizations/:orgId/impersonate  — start "login as" owner
 *   POST /api/admin/impersonate/:sessionId/stop       — end an impersonation
 *
 * Impersonation is OPT-IN: dark unless IMPERSONATION_ENABLED==='true'.
 */

const platformAdminService = require('../services/platformAdminService');
const impersonationService = require('../services/impersonationService');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');

const impersonationEnabled = () => process.env.IMPERSONATION_ENABLED === 'true';

// Expected refusal codes → HTTP status + message.
const IMPERSONATE_ERRORS = {
  org_not_found: [404, 'Organization not found'],
  no_owner: [404, 'Organization has no owner to impersonate'],
  org_busy: [409, 'Organization is mid-lifecycle (suspending/purging/restoring); try again later'],
  self: [400, 'You cannot impersonate yourself'],
  target_is_admin: [403, 'Cannot impersonate a platform admin'],
  target_inactive: [409, 'Target account is not active'],
  not_found: [404, 'Impersonation session not found'],
};

const getTenants = async (req, res) => {
  try {
    const { page, limit, search, kind } = req.query;
    const out = await platformAdminService.getTenantList({ page, limit, search: search || '', kind: kind === 'agency' ? 'agency' : '' });
    // LIFE-17: effective white-label entitlement + invited client count.
    await platformAdminService.enrichTenants(out.tenants);
    res.json(out);
  } catch (error) {
    console.error('[admin] getTenants error:', error.message);
    res.status(500).json({ error: 'Failed to load tenant list' });
  }
};

const getHealthBoard = async (req, res) => {
  try {
    const board = await platformAdminService.getHealthBoard();
    // D30: white-label launch readiness (admin only, never on public /health).
    try {
      board.whiteLabelReadiness = await platformAdminService.getWhiteLabelReadiness();
    } catch (err) {
      console.error('[admin] white-label readiness failed:', err.message);
      board.whiteLabelReadiness = null;
    }
    res.json(board);
  } catch (error) {
    console.error('[admin] getHealthBoard error:', error.message);
    res.status(500).json({ error: 'Failed to load health board' });
  }
};

const listImpersonations = async (req, res) => {
  if (!impersonationEnabled()) return res.status(404).json({ error: 'Not found' });
  try {
    res.json({ sessions: await impersonationService.listActiveImpersonations() });
  } catch (error) {
    console.error('[admin] listImpersonations error:', error.message);
    res.status(500).json({ error: 'Failed to list impersonations' });
  }
};

const startImpersonation = async (req, res) => {
  if (!impersonationEnabled()) return res.status(404).json({ error: 'Not found' });
  try {
    const result = await impersonationService.startImpersonation({
      adminUser: req.user,
      orgId: req.params.orgId,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    if (result.error) {
      const [status, message] = IMPERSONATE_ERRORS[result.error] || [400, 'Cannot start impersonation'];
      return res.status(status).json({ error: message });
    }
    adminAudit.fromReq(req, { action: AUDIT.IMPERSONATE_START, targetType: 'impersonation', targetId: result.sessionId, meta: { orgId: req.params.orgId, targetEmail: result.target?.email } });
    res.json(result);
  } catch (error) {
    console.error('[admin] startImpersonation error:', error.message);
    res.status(500).json({ error: 'Failed to start impersonation' });
  }
};

const stopImpersonation = async (req, res) => {
  if (!impersonationEnabled()) return res.status(404).json({ error: 'Not found' });
  try {
    const result = await impersonationService.stopImpersonation({
      adminUser: req.user,
      sessionId: req.params.sessionId,
      ip: req.ip,
    });
    if (result.error) {
      const [status, message] = IMPERSONATE_ERRORS[result.error] || [400, 'Cannot stop impersonation'];
      return res.status(status).json({ error: message });
    }
    adminAudit.fromReq(req, { action: AUDIT.IMPERSONATE_STOP, targetType: 'impersonation', targetId: req.params.sessionId });
    res.json(result);
  } catch (error) {
    console.error('[admin] stopImpersonation error:', error.message);
    res.status(500).json({ error: 'Failed to stop impersonation' });
  }
};

/**
 * BE-EML follow-up: release an org's sender-domain claim (a stuck or disputed
 * claim on the shared Brevo account). Runs the same C4 path as the org
 * teardown: the Brevo domain is deleted only when this org created it (D25),
 * the claim rows go and the brand's sender fields are cleared. Never throws.
 */
const releaseEmailDomain = async (req, res) => {
  try {
    const Organization = require('../models/Organization');
    const EmailSenderDomain = require('../models/EmailSenderDomain');
    const { orgId } = req.params;
    const org = await Organization.findById(orgId).select('_id').lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });
    const before = await EmailSenderDomain.find({ organizationId: orgId }).select('domain status').lean();
    await require('../services/emailIdentityService').removeEmailDomainForOrg(orgId);
    const left = await EmailSenderDomain.find({ organizationId: orgId }).select('domain status').lean();
    const domains = before.map((d) => d.domain);
    adminAudit.fromReq(req, {
      action: AUDIT.EMAIL_DOMAIN_RELEASE,
      targetType: 'org',
      targetId: String(orgId),
      meta: { domains, left: left.map((d) => ({ domain: d.domain, status: d.status })) },
    });
    res.json({ released: domains, remaining: left.map((d) => ({ domain: d.domain, status: d.status })) });
  } catch (error) {
    console.error('[admin] releaseEmailDomain error:', error.message);
    res.status(500).json({ error: 'Failed to release the sender domain' });
  }
};

module.exports = { getTenants, getHealthBoard, listImpersonations, startImpersonation, stopImpersonation, releaseEmailDomain };
