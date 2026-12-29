/**
 * RBAC Permission & Feature Flag middleware.
 *
 * Provides three Express middleware functions:
 *   resolveWorkspaceWithRole  — sets req.workspace + req.workspaceRole
 *   requirePermission(r, a)   — checks Permission model (needs req.workspaceRole)
 *   requireFeature(key)       — checks FeatureFlag model (works with or without workspace)
 *
 * All DB lookups are cached in-memory with a 5-minute TTL.
 */

const Workspace = require('../models/Workspace');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Permission = require('../models/Permission');
const FeatureFlag = require('../models/FeatureFlag');
const Subscription = require('../models/Subscription');
// D4: a past_due subscription inside the dunning grace keeps its plan. Only
// models are loaded by tierService, so this require adds no cycle.
const tierService = require('../services/tierService');
// Pricing launch S1: env + dependency readiness on entry surfaces. Loads only
// config at require time (flagService is required lazily inside it).
const featureReadiness = require('../services/featureReadiness');

// SAAS-3 / D27 rule, owned by clientBilling (C5). Loaded lazily: clientBilling
// pulls in the Stripe and audit services, which must not load with this file.
function clientLockBlocks(workspace, role) {
  return require('../services/clientBilling').clientLockBlocks(workspace, role);
}

// ─── In-memory cache (5-minute TTL) ─────────────────────────────

const CACHE_TTL = 5 * 60 * 1000;
const _cache = new Map();

function _getCached(key) {
  const entry = _cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > CACHE_TTL) {
    _cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function _setCache(key, value) {
  _cache.set(key, { value, ts: Date.now() });
}

function clearPermissionCache() {
  _cache.clear();
}

// ─── Plan tier helpers ──────────────────────────────────────────

const PLAN_LEVELS = {
  free: 0,
  standard: 1,
  pro: 2,            // Legacy alias for professional
  professional: 2,
  agency: 3,
  enterprise: 3,     // Legacy alias for agency
};

function _getPlanTier(planId) {
  if (!planId) return null;
  return planId.split('-')[0]; // 'pro-monthly' → 'pro'
}

function _meetsMinimumPlan(userPlanId, minimumPlan) {
  if (!minimumPlan) return true;
  const userTier = _getPlanTier(userPlanId);
  const userLevel = PLAN_LEVELS[userTier] || 0;
  const requiredLevel = PLAN_LEVELS[minimumPlan] || 0;
  return userLevel >= requiredLevel;
}

// ─── resolveWorkspaceWithRole ───────────────────────────────────
//
// Replaces the inline resolveWorkspace() from contentController.js.
//
// 1. Finds workspace by req.params.workspaceNumber
// 2. Org workspace: org owner → 'owner';
//    OrgMember accessScope 'all'      → org-wide role;
//    OrgMember accessScope 'assigned' → WorkspaceMember role for THIS
//    workspace, or 403 (no fall-through to legacy paths — an assigned
//    member's access is exactly their grants, nothing more)
// 3. Legacy org-less workspace: creator → 'owner'
// 4. Fallback (org-less only): OrgMember.findMembership(workspace.userId, user),
//    never for accessScope 'assigned'
// 5. Workspace.members[] is retired and grants nothing (wl-fix D2)
// 6. Tenant-pinned sessions reach only the tenant org (403 TENANT_SCOPE, D11)
// 7. Sets req.workspace + req.workspaceRole, or 403
//

// ─── Shared error bodies (wl-fix contract C11) ──────────────────

const ORG_REQUIRED_BODY = Object.freeze({
  error: 'This workspace is not part of an organization. Move it into an organization to continue.',
  code: 'ORG_REQUIRED',
});
const TENANT_SCOPE_BODY = Object.freeze({
  error: 'This belongs to another organization. It is not available on this site.',
  code: 'TENANT_SCOPE',
});

/**
 * wl-fix D11: a session minted on a verified tenant host carries
 * req.user.tenantOrgId. Anything outside that org is out of scope. An org-less
 * (legacy) workspace is never inside a tenant. No tenant pin = never outside.
 */
function isOutsideTenant(organizationId, tenantOrgId) {
  if (!tenantOrgId) return false;
  if (!organizationId) return true;
  return String(organizationId) !== String(tenantOrgId);
}

/** Starts a read before it is known to be needed. Its error is told only to who awaits it. */
function readAhead(read) {
  const job = Promise.resolve().then(read);
  job.catch(() => {});
  return job;
}

// resolveWorkspaceRole(workspace, userId, { tenantOrgId }) — the role-resolution
// CORE of resolveWorkspaceWithRole, given an ALREADY-FETCHED workspace document.
// Returns the role string ('owner' | org/ws role) or null when the user has no
// access. Extracted (F1/B1) so routes NOT keyed by workspaceNumber — notably
// workspaceController, keyed by workspace _id — share the SAME resolution.
//
// wl-fix D1/D2: authority comes from the ORG only. Workspace.userId (the
// creator) grants nothing on an org workspace, and the retired
// Workspace.members[] array grants nothing anywhere. With a tenant pin, a
// workspace outside the tenant org resolves to null (fail closed).
//
// resolveWorkspaceAccess: the same resolution, plus `orgWide`: true for the
// org owner and for an OrgMember with accessScope 'all' (never for a
// per-workspace grant). The export lock exemption (LIFE-3) needs it.
async function resolveWorkspaceAccess(workspace, userId, { tenantOrgId = null } = {}) {
  const none = { role: null, orgWide: false };
  if (!workspace || !userId) return none;
  if (isOutsideTenant(workspace.organizationId, tenantOrgId)) return none;

  if (workspace.organizationId) {
    const readMember = () => OrgMember.findMembershipByOrg(workspace.organizationId, userId);
    const readGrant = () => WorkspaceMember.findMembership(workspace._id, userId, workspace.organizationId);
    // The three rows are read together, and the decision below takes them one
    // by one. Who made the workspace is nearly always the owner, who needs only
    // the first one. That is a guess about the reads, it grants nothing.
    const guessOwner = Boolean(workspace.userId) && String(workspace.userId) === String(userId);
    const memberAhead = guessOwner ? null : readAhead(readMember);
    const grantAhead = guessOwner ? null : readAhead(readGrant);

    const org = await Organization.findById(workspace.organizationId, 'ownerId').lean();
    if (!org) return none;
    // Org owner = workspace owner
    if (org.ownerId && org.ownerId.equals(userId)) {
      return { role: 'owner', orgWide: true };
    }
    const membership = await (memberAhead || readMember());
    if (!membership) return none;
    if (membership.accessScope === 'assigned') {
      // Scoped member: role comes from the per-workspace grant of THIS org
      // (a grant left behind by another org never resolves, MEM-10). No grant
      // for this workspace = no access.
      const wsMembership = await (grantAhead || readGrant());
      return wsMembership ? { role: wsMembership.role, orgWide: false } : none;
    }
    // accessScope 'all' (default): org-wide role
    return { role: membership.role, orgWide: true };
  }

  // Legacy org-less workspace: the creator is the owner.
  if (workspace.userId && workspace.userId.equals(userId)) {
    return { role: 'owner', orgWide: true };
  }

  // Legacy fallback: OrgMember by ownerId (pre-multi-org records, org-less
  // workspaces only). An 'assigned' member never widens to this (ISO-3).
  const membership = await OrgMember.findMembership(
    workspace.userId, // ownerId
    userId
  );
  if (membership && membership.accessScope !== 'assigned') {
    return { role: membership.role, orgWide: true };
  }

  return none;
}

async function resolveWorkspaceRole(workspace, userId, opts = {}) {
  return (await resolveWorkspaceAccess(workspace, userId, opts)).role;
}

/**
 * LIFE-3 / LIFE-11 / WSP-9: may this caller export a locked workspace? The
 * org owner and an admin with access to all workspaces may take their data out
 * of a downgrade-locked or client-locked workspace. Everyone else keeps the
 * lock (a viewer must not read locked content through the export).
 */
function canExportLocked({ role, orgWide }) {
  return role === 'owner' || (role === 'admin' && orgWide === true);
}

function makeResolveWorkspaceWithRole({ exportLockExempt = false } = {}) {
  return async function resolveWorkspaceWithRole(req, res, next) {
    try {
      const { workspaceNumber } = req.params;
      if (!workspaceNumber) {
        return res.status(400).json({ error: 'Workspace number is required' });
      }

      const workspace = await Workspace.findOne({
        workspaceNumber: Number(workspaceNumber),
      });

      if (!workspace) {
        return res.status(404).json({ error: 'Workspace not found' });
      }

      const access = await resolveWorkspaceAccess(workspace, req.user.userId);
      const { role } = access;
      if (role === null) {
        return res
          .status(403)
          .json({ error: 'You do not have access to this workspace' });
      }

      // wl-fix D11: a tenant-pinned session reaches only the tenant org. Checked
      // after role resolution, so a non-member still gets the generic answer.
      if (isOutsideTenant(workspace.organizationId, req.user?.tenantOrgId)) {
        return res.status(403).json({ ...TENANT_SCOPE_BODY });
      }

      // B4: a locked workspace is inaccessible until it's restored. There are two
      // independent locks, BOTH of which the Workspace model documents as required-
      // clear for access. Checked AFTER role resolution (a non-member still gets a
      // generic "no access" and never learns the lock state) and EXEMPTING DELETE —
      // mirroring lockGuard's "delete a locked resource to free a slot" rule — so a
      // member can still erase/clean up a locked workspace; every other method blocks.
      // LIFE-3: the export route also lets the org owner and 'all' admins take
      // their data out of a locked workspace (GET only).
      const exportExempt = exportLockExempt && req.method === 'GET' && canExportLocked(access);
      if (req.method !== 'DELETE' && !exportExempt) {
        // Downgrade lock (downgradeService owns it): the org's tier dropped below
        // what this workspace needs. Cleared by upgrading the plan.
        if (workspace.locked) {
          return res.status(403).json({
            error: 'This workspace is locked. Upgrade your plan to regain access.',
            code: 'WORKSPACE_LOCKED',
            locked: true,
          });
        }
        // Client-billing lock (Phase 16): the agency-billed ClientSubscription went
        // past_due/canceled. Cleared automatically by the Connect webhook when the
        // client pays. wl-fix D27 (clientBilling.clientLockBlocks): the lock blocks
        // the external 'client' role only. Agency staff (owner, admin, editor,
        // viewer) keep access and see a banner (req.workspaceClientLocked, and
        // clientLocked in the workspace list). Distinct code so the FE can show a
        // billing CTA rather than an upgrade CTA.
        if (clientLockBlocks(workspace, role)) {
          return res.status(403).json({
            error: 'This workspace is suspended pending payment. Contact your agency to restore access.',
            code: 'WORKSPACE_CLIENT_LOCKED',
            locked: true,
          });
        }
      }

      req.workspace = workspace;
      req.workspaceRole = role;
      req.workspaceClientLocked = Boolean(workspace.clientLocked);
      // The owner or an 'all' admin (LIFE-3): the export may include locked
      // content bodies for them.
      req.workspaceCanExportLocked = canExportLocked(access);
      return next();
    } catch (err) {
      console.error('[resolveWorkspaceWithRole]', err.message);
      return res.status(500).json({ error: 'Failed to resolve workspace' });
    }
  };
}

const resolveWorkspaceWithRole = makeResolveWorkspaceWithRole();
// GET /:workspaceNumber/export only (LIFE-3, LIFE-11, WSP-9).
const resolveWorkspaceForExport = makeResolveWorkspaceWithRole({ exportLockExempt: true });

// ─── requirePermission(resource, action) ────────────────────────
//
// Must come AFTER resolveWorkspaceWithRole (needs req.workspaceRole).
// Loads all permissions for the role (cached), checks resource:action.
//

function requirePermission(resource, action) {
  return async (req, res, next) => {
    try {
      const role = req.workspaceRole;
      if (!role) {
        return res.status(403).json({ error: 'No workspace role resolved' });
      }

      // Load all permissions for this role (cached by role name)
      const cacheKey = `perms:${role}`;
      let perms = _getCached(cacheKey);
      if (perms === undefined) {
        const docs = await Permission.find({ role }).lean();
        perms = {};
        for (const doc of docs) {
          perms[`${doc.resource}:${doc.action}`] = doc.allowed;
        }
        _setCache(cacheKey, perms);
      }

      if (perms[`${resource}:${action}`] === true) {
        return next();
      }

      return res.status(403).json({ error: 'Insufficient permissions' });
    } catch (err) {
      console.error('[requirePermission]', err.message);
      return res.status(500).json({ error: 'Permission check failed' });
    }
  };
}

// ─── requireFeature(featureKey) ─────────────────────────────────
//
// Can be used with or without resolveWorkspaceWithRole.
//   With workspace context  → checks allowedRoles against req.workspaceRole
//   Without workspace context → skips allowedRoles check
//
// Checks: enabled → implemented → readiness (featureReadiness, 404
// FEATURE_NOT_READY) → minimumPlan → allowedRoles
// Stores the flag on req.featureFlag for downstream use.
//
// opts.readiness (pricing launch S1):
//   'entry' (default)  the route creates something: it needs the platform
//                      setup (Cloudflare, live Stripe, ...).
//   'manage'           the route reads or winds down what the org already
//                      has (list/delete domains, Connect status/disconnect,
//                      console, detach): it passes while not ready when the
//                      org has something set up (req.params.orgId,
//                      featureReadiness.hasExistingSetup). An org with nothing
//                      set up still gets FEATURE_NOT_READY ("not set up yet").
//

/** True when the user owns the org or is an active, unlocked member. Never throws. */
async function callerInOrg(userId, orgId) {
  try {
    if (!userId || !orgId || !require('mongoose').isValidObjectId(orgId)) return false;
    const org = await Organization.findById(orgId).select('ownerId').lean();
    if (!org) return false;
    if (org.ownerId && String(org.ownerId) === String(userId)) return true;
    return !!(await OrgMember.findMembershipByOrg(orgId, userId).select('_id').lean());
  } catch {
    return false;
  }
}

function requireFeature(featureKey, { readiness: readinessMode = 'entry' } = {}) {
  if (readinessMode !== 'entry' && readinessMode !== 'manage') {
    throw new Error(`requireFeature: unknown readiness mode "${readinessMode}"`);
  }
  const gate = async (req, res, next) => {
    try {
      // Load feature flag (cached by key)
      const cacheKey = `ff:${featureKey}`;
      let flag = _getCached(cacheKey);
      if (flag === undefined) {
        flag = await FeatureFlag.findOne({ key: featureKey }).lean();
        _setCache(cacheKey, flag);
      }

      if (!flag || !flag.enabled) {
        return res.status(404).json({ error: 'Feature not available' });
      }

      if (!flag.implemented) {
        return res.status(404).json({ error: 'Feature coming soon' });
      }

      // Pricing launch S1: a feature built and switched on in code still
      // waits for its platform setup (Cloudflare, live Stripe, ...). Entry
      // surface only: runtime paths read flagService.isFlagLive, never this.
      // A 'manage' route lets an org that already has domains or billed
      // clients keep managing them if the setup drops out after launch.
      if (featureReadiness.hasRequirements(featureKey)) {
        const { ready } = await featureReadiness.readiness(featureKey);
        if (!ready) {
          // Security review: the setup lookup runs only for a caller who
          // belongs to the org (owner or active member). Anyone else gets
          // the same answer as an org with nothing set up, so the route is
          // no existence check on other orgs' domains or Connect accounts.
          const orgId = req.params && req.params.orgId;
          const keepManaging = readinessMode === 'manage'
            && await callerInOrg(req.user && req.user.userId, orgId)
            && await featureReadiness.hasExistingSetup(featureKey, orgId);
          if (!keepManaging) return res.status(404).json({ ...featureReadiness.NOT_READY_BODY });
        }
      }

      // wl-fix D3: a feature used inside a workspace needs that workspace's org
      // (plan, credits, quotas). A legacy org-less workspace fails CLOSED here,
      // which covers every feature-gated AI route, including the ones with no
      // credit gate in front of them.
      if (req.workspace && !req.workspace.organizationId) {
        return res.status(403).json({ ...ORG_REQUIRED_BODY });
      }

      const { conditions } = flag;

      // minimumPlan — check the org's subscription
      if (conditions?.minimumPlan) {
        let subscription;
        const orgId = req.workspace?.organizationId;
        if (orgId) {
          // Org workspace: look up subscription by organizationId
          const subCacheKey = `sub:org:${orgId}`;
          subscription = _getCached(subCacheKey);
          if (subscription === undefined) {
            subscription = await Subscription.findOne({
              organizationId: orgId,
              ...tierService.paidStatusQuery(),
            }).lean();
            _setCache(subCacheKey, subscription);
          }
        } else {
          // Non-org workspace: resolve owner's personal org, then look up by organizationId
          const ownerId = req.workspace ? req.workspace.userId : req.user.userId;
          const subCacheKey = `sub:personal:${ownerId}`;
          subscription = _getCached(subCacheKey);
          if (subscription === undefined) {
            const personalOrg = await Organization.findOne({ ownerId, isPersonal: true }).select('_id').lean();
            subscription = personalOrg
              ? await Subscription.findOne({
                  organizationId: personalOrg._id,
                  ...tierService.paidStatusQuery(),
                }).lean()
              : null;
            _setCache(subCacheKey, subscription);
          }
        }

        if (!_meetsMinimumPlan(subscription?.planId, conditions.minimumPlan)) {
          return res.status(403).json({
            error: 'Plan upgrade required',
            requiredPlan: conditions.minimumPlan,
          });
        }
      }

      // allowedRoles — check against workspace role or org ownership
      if (conditions?.allowedRoles?.length > 0) {
        if (req.workspaceRole) {
          // Workspace context exists — check workspace role
          if (!conditions.allowedRoles.includes(req.workspaceRole)) {
            return res
              .status(403)
              .json({ error: 'Feature not available for your role' });
          }
        } else {
          // No workspace context (e.g. billing routes).
          // If 'owner' is in allowedRoles, verify the user owns at least one org.
          if (conditions.allowedRoles.includes('owner')) {
            // D11/D36: a tenant-pinned session counts only the pinned org.
            const tenantOrgId = req.user?.tenantOrgId;
            const ownsOrg = await Organization.exists({
              ownerId: req.user.userId,
              ...(tenantOrgId && { _id: tenantOrgId }),
            });
            if (!ownsOrg) {
              return res
                .status(403)
                .json({ error: 'Feature not available for your role' });
            }
          } else {
            // Non-owner role required but no workspace context — deny
            return res
              .status(403)
              .json({ error: 'Feature not available for your role' });
          }
        }
      }

      // Attach flag to req for downstream use (e.g., custom conditions)
      req.featureFlag = flag;

      return next();
    } catch (err) {
      console.error('[requireFeature]', err.message);
      return res.status(500).json({ error: 'Feature check failed' });
    }
  };
  // Lets tests read a route's gate (tests/featureReadiness.test.js).
  gate.featureKey = featureKey;
  gate.readinessMode = readinessMode;
  return gate;
}

module.exports = {
  resolveWorkspaceWithRole,
  resolveWorkspaceForExport,
  resolveWorkspaceRole,
  resolveWorkspaceAccess,
  canExportLocked,
  requirePermission,
  requireFeature,
  clearPermissionCache,
  isOutsideTenant,
  ORG_REQUIRED_BODY,
  TENANT_SCOPE_BODY,
};
