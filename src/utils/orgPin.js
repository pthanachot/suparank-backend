/**
 * wl-fix D36: org-scoped billing, tier-info and credits endpoints honor the
 * D11 tenant pin exactly like orgMemberController.resolveOrgWithAccess.
 *
 * - pinnedOrgId: a missing orgId defaults to the pinned org when the session
 *   is pinned (req.user.tenantOrgId). Unpinned sessions keep the given value.
 * - refuseOutsidePin: answers 403 TENANT_SCOPE (C11 body) and returns true
 *   when the org is outside the pin. Checked before any lookup, so the answer
 *   does not depend on the org existing.
 *
 * With no pin (every platform-host session) both are no-ops.
 */

const { isOutsideTenant, TENANT_SCOPE_BODY } = require('../middleware/permissions');

function pinnedOrgId(req, orgId) {
  if (orgId) return orgId;
  const pin = req.user?.tenantOrgId;
  return pin ? String(pin) : orgId;
}

function refuseOutsidePin(req, res, orgId) {
  if (!isOutsideTenant(orgId, req.user?.tenantOrgId)) return false;
  res.status(403).json({ ...TENANT_SCOPE_BODY });
  return true;
}

module.exports = { pinnedOrgId, refuseOutsidePin };
