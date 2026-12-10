/**
 * Tenant pinning and account-email context for the auth flows
 * (wl-fix SPEC.md D11, D12, D13, D14; BE-AUTH lane).
 *
 *  - resolveTenant(req)          C3 wrapper: { hostname, orgId } | null, never throws.
 *  - resolveTenantStrict(req)    same, plus `failed` when the lookup errored (D11b).
 *  - hasTenantAccess(user, org)  owner, active member, or holder of a pending
 *                                (delivered) invite for that org.
 *  - isInviteJoined(user)        D13: the account came from an org invite.
 *  - healOrgOnLogin(user, opts)  the login self-heal call site (CRT-2): never
 *                                bootstraps a personal org on a tenant host or
 *                                for an invite-joined account.
 *  - accountEmailContext(user)   D14: { orgId, baseUrl } an ACCOUNT email to
 *                                this user is branded and linked with.
 *
 * Every dependency is used through its module object so tests can stub it.
 */
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Invite = require('../models/Invite');
const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const domainService = require('./domainService');
const flagService = require('./flagService');
const brandService = require('./brandService');
const orgBootstrapService = require('./orgBootstrapService');
const { appUrl } = require('../config/appUrl');

const idOf = (v) => (v ? String(v) : null);

/**
 * Contract C3, normalised: the verified tenant behind this request, or null on
 * the platform host. A lookup failure is treated as the platform host (the
 * same degradation resolveTenantFromRequest itself applies).
 */
async function resolveTenant(req) {
  try {
    const tenant = await domainService.resolveTenantFromRequest(req);
    if (!tenant || !tenant.orgId) return null;
    return { hostname: String(tenant.hostname || ''), orgId: idOf(tenant.orgId) };
  } catch (err) {
    console.error('[tenantAccess] tenant lookup failed:', err.message);
    return null;
  }
}

/**
 * D11b: the same lookup, but a FAILED lookup is reported instead of being
 * treated as the platform host. Auth endpoints that mint or refresh a session
 * use it to answer 503 TENANT_LOOKUP_FAILED rather than mint an unpinned
 * session on an agency's domain.
 *
 * C3 (resolveTenantFromRequest) swallows its own errors and returns null. So a
 * null for a request that names a host is re-checked with the uncached-on-error
 * resolveOrgByHost: a database error there is a failure, a clean null is "no
 * tenant". No header (every platform-host request) costs nothing extra.
 *
 * @returns {Promise<{ tenant: { hostname: string, orgId: string } | null, failed: boolean }>}
 *   never throws
 */
async function resolveTenantStrict(req) {
  let raw = req && req.headers ? req.headers['x-tenant-host'] : '';
  if (Array.isArray(raw)) raw = raw[0];
  if (!String(raw || '').trim()) return { tenant: null, failed: false };
  try {
    const tenant = await domainService.resolveTenantFromRequest(req);
    if (tenant && tenant.orgId) {
      return { tenant: { hostname: String(tenant.hostname || ''), orgId: idOf(tenant.orgId) }, failed: false };
    }
    const hostname = domainService.normalizeHostInput(raw);
    if (!hostname) return { tenant: null, failed: false };
    // A flag read that failed with no last good value reads as "off" in C3.
    await flagService.isFlagLive('customDomains', { strict: true });
    // Cached on success, so this is a cache hit unless C3's lookup errored.
    await domainService.resolveOrgByHost(hostname);
    return { tenant: null, failed: false };
  } catch (err) {
    console.error('[tenantAccess] tenant lookup failed:', err.message);
    return { tenant: null, failed: true };
  }
}

/**
 * D11: may this user hold a session on the tenant host of `orgId`? The owner
 * (no OrgMember row), an active member, or someone with a live, delivered
 * invite to that org (they log in first, then accept). Throws on a database
 * error so callers fail closed.
 */
async function hasTenantAccess(user, orgId) {
  if (!user?._id || !orgId) return false;
  const email = String(user.email || '').trim().toLowerCase();
  const [owner, member, invite] = await Promise.all([
    Organization.exists({ _id: orgId, ownerId: user._id }),
    OrgMember.exists({ organizationId: orgId, userId: user._id, status: 'active' }),
    email
      ? Invite.exists({
          organizationId: orgId,
          email,
          expiresAt: { $gt: new Date() },
          sendFailed: { $ne: true },
        })
      : null,
  ]);
  return Boolean(owner || member || invite);
}

/**
 * D13: true when the account was created through an org invite. The field is
 * authoritative. Accepted invites are deleted (inviteService.acceptInvite), so
 * accounts that predate the field are inferred from the member.join audit row
 * acceptInvite writes (meta.via 'invite'; 180-day TTL, so older joins are not
 * found and keep the old self-heal).
 */
async function isInviteJoined(user) {
  if (!user?._id) return false;
  if (user.joinedViaInvite === true) return true;
  return Boolean(await AuditLog.exists({ userId: user._id, action: 'member.join', 'meta.via': 'invite' }));
}

/**
 * The login self-heal call site (CRT-2, D11, D13). Gives the user a personal
 * Free org only when they have no org at all AND:
 *  - the login did not happen on a tenant host (never mint SupaRank orgs on an
 *    agency's domain), and
 *  - the account did not come from an invite (a removed client gets an empty
 *    org list and the "not part of any organization" page, not a SupaRank
 *    Free account).
 * Never throws; returns ensureUserHasOrg's result or null.
 */
async function healOrgOnLogin(user, { tenant = null } = {}) {
  if (!user?._id) return null;
  if (tenant) return null;
  if (user.joinedViaInvite === true) return null;
  try {
    if (await Organization.exists({ ownerId: user._id })) return null;
    if (await OrgMember.exists({ userId: user._id, status: 'active' })) return null;
    if (await isInviteJoined(user)) {
      // Backfill so the next login skips the audit lookup.
      User.updateOne({ _id: user._id }, { $set: { joinedViaInvite: true } }).catch(() => {});
      return null;
    }
  } catch (err) {
    // Skip the heal this time rather than risk giving an invitee a Free org.
    console.error(`[tenantAccess] self-heal check failed user=${user._id}:`, err.message);
    return null;
  }
  return orgBootstrapService.ensureUserHasOrg(user);
}

/** resolveBaseUrl that never throws (platform URL on any failure). */
async function baseUrlForOrg(orgId) {
  if (!orgId) return appUrl();
  try {
    return (await domainService.resolveBaseUrl(orgId)) || appUrl();
  } catch (err) {
    console.error('[tenantAccess] base URL lookup failed:', err.message);
    return appUrl();
  }
}

/**
 * D14: the org whose brand (and sender) an ACCOUNT email to `user` carries, and
 * the base URL for its links. The request's verified tenant org counts only
 * when this user may be there (owner, member or pending invite): otherwise
 * anyone could make the platform send any user mail branded as some agency.
 *
 * @param {object} user  needs _id and email
 * @param {object} [opts]
 * @param {object} [opts.req]          unauthenticated request (tenant from C3)
 * @param {string} [opts.tenantOrgId]  an already-validated pin (req.user.tenantOrgId)
 * @returns {Promise<{ orgId: string|null, baseUrl: string }>} never throws
 */
async function accountEmailContext(user, { req = null, tenantOrgId = null } = {}) {
  let pinned = idOf(tenantOrgId);
  let hostname = null;
  if (!pinned && req) {
    const tenant = await resolveTenant(req);
    if (tenant) {
      try {
        if (await hasTenantAccess(user, tenant.orgId)) {
          pinned = tenant.orgId;
          hostname = tenant.hostname;
        }
      } catch (err) {
        console.error('[tenantAccess] tenant access check failed:', err.message);
      }
    }
  }

  let orgId = null;
  try {
    orgId = idOf(await brandService.resolveAccountBrandOrg(user._id, { tenantOrgId: pinned }));
  } catch (err) {
    console.error('[tenantAccess] account brand lookup failed:', err.message);
    orgId = pinned;
  }

  let baseUrl;
  if (orgId && hostname && orgId === pinned) baseUrl = `https://${hostname}`;
  else baseUrl = await baseUrlForOrg(orgId);
  return { orgId, baseUrl };
}

module.exports = {
  resolveTenant,
  resolveTenantStrict,
  hasTenantAccess,
  isInviteJoined,
  healOrgOnLogin,
  baseUrlForOrg,
  accountEmailContext,
};
