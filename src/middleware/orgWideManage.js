/**
 * Org-wide manager check for Google Search Console actions (SPEC decision 1).
 *
 * The GSC connection is one per organization, so connect, switch account,
 * disconnect, the storage toggle, listing properties and adding a site act on
 * every workspace of the org. Only an org-wide manager may run them:
 *   - the org owner, or
 *   - an active, unlocked OrgMember with accessScope 'all' whose role has
 *     sites:manage.
 * A member with accessScope 'assigned' manages only their own workspaces
 * (they may still delete a site of a workspace they manage), never the org.
 *
 * Must run AFTER resolveWorkspaceWithRole (needs req.workspace + req.user).
 */

const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Permission = require('../models/Permission');

const FORBIDDEN_MESSAGE =
  'Only the organization owner or an admin with access to all workspaces can do this.';

/** True when the Permission grid allows `role` to do resource:action. */
async function roleHasPermission(role, resource, action) {
  if (!role) return false;
  const doc = await Permission.findOne({ role, resource, action }).select('allowed').lean();
  return !!(doc && doc.allowed === true);
}

/** True when userId is an org-wide GSC manager of orgId (decision 1). */
async function isOrgWideManager(orgId, userId) {
  if (!orgId || !userId) return false;
  const org = await Organization.findById(orgId).select('ownerId').lean();
  if (!org) return false;
  if (org.ownerId && String(org.ownerId) === String(userId)) return true;

  const membership = await OrgMember.findMembershipByOrg(orgId, userId).lean();
  if (!membership) return false;
  if ((membership.accessScope || 'all') !== 'all') return false;
  return roleHasPermission(membership.role, 'sites', 'manage');
}

/**
 * Route guard for org-wide GSC actions. Also refuses a locked workspace:
 * resolveWorkspaceWithRole lets every DELETE through a locked workspace (to
 * free a slot), which must not let a locked workspace disconnect the org's
 * Google account (S2).
 */
async function requireOrgWideManage(req, res, next) {
  try {
    const ws = req.workspace;
    if (ws && ws.locked) {
      return res.status(403).json({
        error: 'This workspace is locked. Upgrade your plan to regain access.',
        code: 'WORKSPACE_LOCKED',
        locked: true,
      });
    }
    // SAAS-3 / D27: the client-billing lock blocks the external 'client' role
    // only (clientBilling.clientLockBlocks). Agency staff keep org-wide actions
    // and get the banner flag. Without a resolved role the lock still applies
    // (fail closed). A client never passes isOrgWideManager below anyway.
    const clientLockBlocks = require('../services/clientBilling').clientLockBlocks;
    if (ws && ws.clientLocked && (!req.workspaceRole || clientLockBlocks(ws, req.workspaceRole))) {
      return res.status(403).json({
        error: 'This workspace is suspended pending payment. Contact your agency to restore access.',
        code: 'WORKSPACE_CLIENT_LOCKED',
        locked: true,
      });
    }
    if (ws && ws.clientLocked) req.workspaceClientLocked = true;

    const orgId = ws && ws.organizationId;
    const allowed = orgId
      ? await isOrgWideManager(orgId, req.user && req.user.userId)
      : req.workspaceRole === 'owner'; // personal workspace without an org
    if (!allowed) {
      return res.status(403).json({ error: FORBIDDEN_MESSAGE, code: 'GSC_FORBIDDEN_ORG' });
    }
    return next();
  } catch (err) {
    console.error('[requireOrgWideManage]', err.message);
    return res.status(500).json({ error: 'Permission check failed' });
  }
}

module.exports = {
  requireOrgWideManage,
  isOrgWideManager,
  roleHasPermission,
  FORBIDDEN_MESSAGE,
};
