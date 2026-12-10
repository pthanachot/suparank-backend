/**
 * Data erasure controller (Phase 18C). Hard-deletes a workspace or an entire org
 * for client-erasure / GDPR right-to-erasure requests. Routes are gated behind
 * the dark `dataErasure` feature flag (requireFeature) so this ships inert.
 *
 * Guardrails (this is irreversible):
 *   - Workspace erase: the org OWNER or an org admin with accessScope 'all'
 *     (wl-fix D1 / LIFE-13: the same people who may delete a workspace; a
 *     workspace-scoped admin may not).
 *   - Org erase: the org OWNER only. Personal orgs can be erased too (ORG-5:
 *     every signup's org is personal, so agencies live in one). The platform
 *     subscription is cancelled at once with no proration; the owner gets a
 *     fresh empty org from the self-heal on their next visit.
 *   - Both require a body `confirm` that exactly matches the target's name AND,
 *     for accounts with a password, `currentPassword` (re-auth). Impersonated
 *     sessions are refused at the route (denyImpersonation).
 *   - A partial erasure is never certified (500 partial, retry to complete).
 * Callers should export (Phase 18B) first: erasure does not archive.
 */

const deletionService = require('../services/deletionService');
const orgMemberController = require('./orgMemberController');
const auditService = require('../services/auditService');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const User = require('../models/User');

const PARTIAL_ERROR = 'Erasure incomplete. Some data could not be deleted. Retry to complete.';

/**
 * Re-auth for an irreversible action. Accounts without a password (Google
 * only) are not asked. Returns null when OK, else { status, body }.
 */
async function _reauth(req) {
  const user = await User.findById(req.user?.userId);
  if (!user) return { status: 401, body: { error: 'Sign in again to continue.' } };
  if (typeof user.hasPassword !== 'function' || !user.hasPassword()) return null;
  const pw = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  if (!pw) {
    return { status: 400, body: { error: 'Enter your current password to continue.', code: 'PASSWORD_REQUIRED' } };
  }
  const { verifyPasswordWithBudget, LOCKED_BODY } = require('../services/passwordAttempts');
  const result = await verifyPasswordWithBudget(user, pw);
  if (result === 'locked') return { status: 423, body: { ...LOCKED_BODY } };
  if (result === 'wrong') return { status: 400, body: { error: 'Current password is incorrect', code: 'WRONG_PASSWORD' } };
  return null;
}

/** D1: org owner, or org admin with accessScope 'all'. */
async function _canEraseWorkspace(workspace, userId) {
  if (!workspace?.organizationId || !userId) return false;
  const org = await Organization.findById(workspace.organizationId).select('ownerId').lean();
  if (!org) return false;
  if (org.ownerId && String(org.ownerId) === String(userId)) return true;
  const m = await OrgMember.findMembershipByOrg(workspace.organizationId, userId);
  return !!m && m.role === 'admin' && m.accessScope !== 'assigned';
}

/** DELETE /:workspaceNumber/erase: org owner or full-scope admin, name-confirmed. Runs after rwr. */
async function eraseWorkspace(req, res) {
  try {
    const role = req.workspaceRole;
    if (role !== 'owner' && role !== 'admin') {
      return res.status(403).json({ error: 'Only the organization owner or an organization admin can erase a workspace.' });
    }
    if (!(await _canEraseWorkspace(req.workspace, req.user?.userId))) {
      return res.status(403).json({ error: 'Only the organization owner or an organization admin can erase a workspace.' });
    }

    // Capture identity BEFORE deletion (the record is about to disappear).
    const wsId = req.workspace._id;
    const orgId = req.workspace.organizationId;
    const wsName = req.workspace.name || '';

    const confirm = typeof req.body?.confirm === 'string' ? req.body.confirm.trim() : '';
    if (!confirm || confirm !== wsName) {
      return res.status(400).json({
        error: 'Confirmation required: send { confirm: "<exact workspace name>" } to erase',
      });
    }
    const reauth = await _reauth(req);
    if (reauth) return res.status(reauth.status).json(reauth.body);

    const counts = await deletionService.deleteWorkspaceData(wsId, {}, {
      actorId: req.user?.userId || null,
      reason: 'workspace_erased',
      deleteFiles: true,
    });
    const partial = !!counts.errors;
    auditService.record({
      organizationId: orgId,
      userId: req.user?.userId,
      actorEmail: req.user?.email,
      impersonatedBy: req.user?.impersonatedBy || null,
      action: 'data.workspace_erased',
      resourceId: wsId,
      meta: { workspaceName: wsName, counts, partial },
    });
    if (partial) {
      // Some collections failed to delete: do NOT certify a completed erasure.
      // Deletion is idempotent and the workspace row is kept, so a retry works.
      return res.status(500).json({ erased: false, partial: true, error: PARTIAL_ERROR, counts });
    }
    return res.json({ erased: true, scope: 'workspace', counts });
  } catch (err) {
    console.error('[erasure] workspace erase failed:', err.message);
    return res.status(500).json({ error: 'Erasure failed' });
  }
}

/** DELETE /organizations/:orgId/erase: org OWNER only, name-confirmed. */
async function eraseOrg(req, res) {
  try {
    const result = await orgMemberController.resolveOrgWithAccess(req, res, true);
    if (!result) return; // resolveOrgWithAccess already sent 403/404
    const { org, callerRole } = result;

    // Erasing an entire org is owner-only: an admin (even org-wide) cannot do it.
    if (callerRole !== 'owner') {
      return res.status(403).json({ error: 'Only the organization owner can erase the organization' });
    }

    const confirm = typeof req.body?.confirm === 'string' ? req.body.confirm.trim() : '';
    if (!confirm || confirm !== (org.name || '')) {
      return res.status(400).json({
        error: 'Confirmation required: send { confirm: "<exact organization name>" } to erase',
      });
    }
    const reauth = await _reauth(req);
    if (reauth) return res.status(reauth.status).json(reauth.body);

    const counts = await deletionService.deleteOrgData(org._id, {}, {
      actorId: req.user?.userId || null,
      reason: 'org_erased',
      deleteFiles: true,
    });
    const partial = !!counts.errors;
    auditService.record({
      organizationId: org._id,
      userId: req.user?.userId,
      actorEmail: req.user?.email,
      impersonatedBy: req.user?.impersonatedBy || null,
      action: 'data.org_erased',
      resourceId: org._id,
      meta: { orgName: org.name, personal: !!org.isPersonal, counts, partial },
    });
    if (partial) {
      return res.status(500).json({ erased: false, partial: true, error: PARTIAL_ERROR, counts });
    }
    return res.json({ erased: true, scope: 'organization', personal: !!org.isPersonal, counts });
  } catch (err) {
    console.error('[erasure] org erase failed:', err.message);
    return res.status(500).json({ error: 'Erasure failed' });
  }
}

module.exports = { eraseWorkspace, eraseOrg };
