const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const Workspace = require('../models/Workspace');
const Subscription = require('../models/Subscription');
const User = require('../models/User');
const orgBootstrap = require('../services/orgBootstrapService');
// The one self-heal rule set (CRT-2, D11, D13), shared with the login paths.
const tenantAccess = require('../services/tenantAccess');
const orgLock = require('../services/orgLock');
const orgTeardown = require('../services/orgTeardown');
const tierService = require('../services/tierService');
const { ORG_CONFIG } = require('../scripts/configOrganization');
const { isOutsideTenant, TENANT_SCOPE_BODY } = require('../middleware/permissions');

// Statuses billingController.cancelSubscription accepts (R1-3).
const CANCELABLE_STATUSES = ['active', 'trialing', 'past_due'];

function tenantOf(req) {
  return req.user?.tenantOrgId || null;
}

// Fields every member may see (ORG-13, ISO-17, MEM-17). Billing, Stripe and
// Connect ids are for the owner only. An admin with access to all workspaces
// also sees the offboarding state and its deadlines (wind-down banner and
// export, LIFE-11). accessScope is always present so the frontend can hide the
// management controls an 'assigned' admin would be refused (MEM-15).
const MEMBER_FIELDS = ['_id', 'name', 'slug', 'ownerId', 'avatar', 'createdAt', 'isPersonal'];
const ADMIN_LIFECYCLE_FIELDS = ['lifecycleStatus', 'suspendAt', 'purgeAt'];

function presentOrg(org, { role, locked = false, accessScope = 'all' }) {
  if (role === 'owner') {
    return { ...org, role: 'owner', locked: false, accessScope: 'all' };
  }
  const out = {};
  for (const key of MEMBER_FIELDS) {
    if (org[key] !== undefined) out[key] = org[key];
  }
  if (out.avatar === undefined) out.avatar = null;
  if (role === 'admin' && accessScope !== 'assigned') {
    for (const key of ADMIN_LIFECYCLE_FIELDS) {
      if (org[key] !== undefined) out[key] = org[key];
    }
  }
  return { ...out, role, locked: Boolean(locked), accessScope: accessScope || 'all' };
}

function validOrgName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 100;
}

// ─── LIST ORGANIZATIONS ──────────────────────────────────────
// Returns orgs the user owns + orgs the user is a member of. On a tenant-pinned
// session (wl-fix D11) only the tenant org is listed.

const listOrganizations = async (req, res) => {
  try {
    const userId = req.user.userId;
    const tenantOrgId = tenantOf(req);

    // Orgs user owns, and orgs user is a member of
    const [owned, memberships] = await Promise.all([
      Organization.find({ ownerId: userId }).lean(),
      OrgMember.find({
        userId,
        status: 'active',
      }).lean(),
    ]);
    let ownedOrgs = owned;

    // Self-heal: this list drives the frontend's "needs org" guard. A
    // self-serve user with none (legacy account, or a signup whose bootstrap
    // failed) gets a default org now. The rules are the login self-heal's
    // (tenantAccess.healOrgOnLogin, CRT-2): never on a tenant host (pinned
    // session, or a request the Next proxy marked with a verified tenant
    // host), never for an account that joined through an invite (wl-fix D13,
    // audit-inferred for older accounts). Those get an empty list and the
    // frontend offers "Create my own workspace".
    if (ownedOrgs.length === 0 && memberships.length === 0) {
      // Strict read (review R1-6): a tenant lookup ERROR must not read as
      // "platform host" and bootstrap a SupaRank org on an agency's domain.
      let tenant = tenantOrgId ? { hostname: '', orgId: String(tenantOrgId) } : null;
      let lookupFailed = false;
      if (!tenant) {
        const strict = await tenantAccess.resolveTenantStrict(req);
        tenant = strict.tenant;
        lookupFailed = strict.failed;
      }
      if (!tenant && !lookupFailed) {
        const userDoc = await User.findById(userId).select('email profile joinedViaInvite').lean();
        if (userDoc) {
          await tenantAccess.healOrgOnLogin({ ...userDoc, _id: userId }, { tenant });
          ownedOrgs = await Organization.find({ ownerId: userId }).lean();
        }
      }
    }
    const memberOrgIds = memberships.map((m) => m.organizationId).filter(Boolean);
    const memberOrgs = memberOrgIds.length
      ? await Organization.find({ _id: { $in: memberOrgIds } }).lean()
      : [];

    const byOrg = {};
    for (const m of memberships) {
      if (m.organizationId) byOrg[m.organizationId.toString()] = m;
    }

    let orgs = [
      ...ownedOrgs.map((o) => presentOrg(o, { role: 'owner' })),
      ...memberOrgs
        .filter((o) => !(o.ownerId && o.ownerId.equals(userId))) // exclude owned (avoid dupes)
        .map((o) => {
          const m = byOrg[o._id.toString()] || {};
          return presentOrg(o, { role: m.role || 'viewer', locked: m.locked || false, accessScope: m.accessScope || 'all' });
        }),
    ];
    if (tenantOrgId) orgs = orgs.filter((o) => !isOutsideTenant(o._id, tenantOrgId));

    res.json({
      organizations: orgs,
      maxOrganizationsPerUser: ORG_CONFIG.maxOrganizationsPerUser,
      canCreateOrganization: !tenantOrgId,
    });
  } catch (error) {
    console.error('List organizations error:', error);
    res.status(500).json({ error: 'Failed to list organizations' });
  }
};

/** First free default workspace name for this creator (names are unique per creator). */
async function _createDefaultWorkspace(userId, orgId) {
  const names = ['My Workspace', 'My Workspace 2', 'My Workspace 3', 'My Workspace 4', 'My Workspace 5'];
  let lastErr = null;
  for (const name of names) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const workspaceNumber = await Workspace.getNextNumber();
      try {
        return await Workspace.create({ workspaceNumber, name, userId, organizationId: orgId, isDefault: true });
      } catch (err) {
        lastErr = err;
        if (err?.code !== 11000) throw err;
        if (err.keyPattern?.workspaceNumber) continue; // retry the number
        break; // the name is taken by this creator: try the next name
      }
    }
  }
  throw lastErr || new Error('Could not create the default workspace');
}

// ─── CREATE ORGANIZATION ─────────────────────────────────────

const createOrganization = async (req, res) => {
  try {
    const { name } = req.body || {};
    if (!validOrgName(name)) {
      return res.status(400).json({ error: 'Enter an organization name of 1 to 100 characters.' });
    }
    // wl-fix D11: no new organizations on a tenant host.
    if (tenantOf(req)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    const userId = req.user.userId;

    // ── Block users with pending account deletion ──
    const callingUser = await User.findById(userId).select('status').lean();
    if (callingUser?.status === 'pending_deletion') {
      return res.status(403).json({ error: 'Cannot create organizations while account deletion is pending' });
    }

    // ORG-12: the owned-count check and the create run under one per-user lock.
    const result = await orgLock.withLock(`org-create:${userId}`, async () => {
      // ── Enforce maxOrganizationsPerUser (global limit from configOrganization.js) ──
      const maxOrgs = ORG_CONFIG.maxOrganizationsPerUser;
      if (maxOrgs != null) {
        const ownedCount = await Organization.countDocuments({ ownerId: userId });
        if (ownedCount >= maxOrgs) {
          return { quota: { limit: maxOrgs, used: ownedCount, limitKey: 'maxOrganizationsPerUser' } };
        }
      }

      const slug = await Organization.generateSlug(name.trim(), userId);
      const org = await Organization.create({
        name: name.trim(),
        slug,
        ownerId: userId,
        isPersonal: false,
      });

      // ORG-9: the org never stays behind without its workspace. On any
      // failure below the org is removed again and the error is reported.
      try {
        // Auto-adopt orphan workspaces (created before org system)
        const adoptResult = await Workspace.updateMany(
          { userId, organizationId: null },
          { $set: { organizationId: org._id } }
        );
        const adoptedWorkspaces = adoptResult.modifiedCount || 0;
        if (adoptedWorkspaces === 0) {
          await _createDefaultWorkspace(userId, org._id);
        }
        return { org, adoptedWorkspaces };
      } catch (err) {
        await Workspace.updateMany({ organizationId: org._id }, { $set: { organizationId: null } }).catch(() => {});
        await Organization.deleteOne({ _id: org._id }).catch(() => {});
        err.workspaceStep = true;
        throw err;
      }
    });

    if (result.quota) {
      return res.status(429).json({
        error: `You can own up to ${result.quota.limit} organization(s).`,
        code: 'QUOTA_EXCEEDED',
        quota: result.quota,
      });
    }

    // ORG-11: the same one-time Free sample a bootstrapped org gets
    // (idempotent per user, lifetime).
    await orgBootstrap.grantOrgFreeCredits(userId, result.org._id);

    res.status(201).json({
      organization: { ...result.org.toObject(), role: 'owner' },
      adoptedWorkspaces: result.adoptedWorkspaces,
    });
  } catch (error) {
    if (error instanceof orgLock.LockBusyError) {
      return res.status(409).json({ error: 'Another change is in progress. Try again in a moment.', code: 'BUSY' });
    }
    if (error?.code === 11000 && !error.workspaceStep) {
      return res.status(409).json({ error: 'You already have an organization with that name' });
    }
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ error: 'Enter an organization name of 1 to 100 characters.' });
    }
    console.error('Create organization error:', error);
    res.status(500).json({ error: 'Failed to create organization' });
  }
};

// ─── GET ORGANIZATION ────────────────────────────────────────

const getOrganization = async (req, res) => {
  try {
    const { orgId } = req.params;
    const org = await Organization.findById(orgId).lean();
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    // Check access
    const isOwner = org.ownerId.equals(req.user.userId);
    let membership = null;
    if (!isOwner) {
      membership = await OrgMember.findMembershipByOrg(org._id, req.user.userId);
      if (!membership) {
        return res.status(403).json({ error: 'You do not have access to this organization' });
      }
    }
    if (isOutsideTenant(org._id, tenantOf(req))) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    if (!isOwner) {
      return res.json({
        organization: presentOrg(org, { role: membership.role, locked: membership.locked, accessScope: membership.accessScope }),
      });
    }

    res.json({ organization: presentOrg(org, { role: 'owner' }) });
  } catch (error) {
    console.error('Get organization error:', error);
    res.status(500).json({ error: 'Failed to get organization' });
  }
};

// ─── UPDATE ORGANIZATION ─────────────────────────────────────

const updateOrganization = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { name, avatar } = req.body || {};

    const org = await Organization.findById(orgId);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }
    if (!org.ownerId.equals(req.user.userId)) {
      return res.status(403).json({ error: 'Only the organization owner can update it' });
    }
    if (isOutsideTenant(org._id, tenantOf(req))) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    // ORG-8: validate before touching the document (a non-string name or one
    // over 100 characters used to answer 500).
    if (name !== undefined && !validOrgName(name)) {
      return res.status(400).json({ error: 'Enter an organization name of 1 to 100 characters.' });
    }
    if (avatar !== undefined && avatar !== null && (typeof avatar !== 'string' || avatar.length > 2048)) {
      return res.status(400).json({ error: 'avatar must be a string' });
    }

    const changed = [];
    if (name !== undefined && name.trim() !== org.name) {
      org.name = name.trim();
      org.slug = await Organization.generateSlug(name.trim(), req.user.userId);
      changed.push('name');
    }
    if (avatar !== undefined && avatar !== org.avatar) {
      org.avatar = avatar;
      changed.push('avatar');
    }

    await org.save();
    if (changed.length > 0) {
      require('../services/auditService').record({
        organizationId: org._id,
        userId: req.user.userId,
        actorEmail: req.user.email,
        action: 'org.update',
        resourceId: org._id,
        meta: { name: org.name, changed },
        ip: req.ip,
        impersonatedBy: req.user.impersonatedBy || null,
      });
    }
    res.json({ organization: { ...org.toObject(), role: 'owner' } });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'You already have an organization with that name' });
    }
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ error: 'Enter an organization name of 1 to 100 characters.' });
    }
    console.error('Update organization error:', error);
    res.status(500).json({ error: 'Failed to update organization' });
  }
};

// ─── DELETE ORGANIZATION ─────────────────────────────────────

const deleteOrganization = async (req, res) => {
  try {
    const { orgId } = req.params;
    const org = await Organization.findById(orgId);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }
    if (!org.ownerId.equals(req.user.userId)) {
      return res.status(403).json({ error: 'Only the organization owner can delete it' });
    }
    if (isOutsideTenant(org._id, tenantOf(req))) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }

    // Personal orgs are auto-created (legacy migration) and are referenced by
    // multiple middleware paths (tierEnforcement, permissions, creditGate) via
    // `findOne({ ownerId, isPersonal: true })`. Allowing them to be deleted
    // would silently break those paths for the user.
    if (org.isPersonal) {
      // wl-fix D20: the personal org goes with the account.
      return res.status(400).json({
        error: 'This is your personal organization. Delete your account to remove it.',
        code: 'PERSONAL_ORG',
      });
    }

    // Active subscriptions tied to this org would be orphaned (continued
    // Stripe billing with no UI to manage). Force the owner to cancel first.
    // R1-3: every Stripe status that is still open blocks (D31 now stores
    // unpaid, paused and incomplete). The cancel endpoint takes only active,
    // trialing and past_due, so the other open statuses point to the portal.
    const liveStatuses = tierService.LIVE_STATUSES || CANCELABLE_STATUSES.concat(['unpaid', 'paused', 'incomplete']);
    const activeSub = await Subscription.findOne({
      organizationId: org._id,
      status: { $in: liveStatuses },
      stripeSubscriptionId: { $exists: true, $ne: null },
    }).select('_id planId status').lean();
    if (activeSub) {
      const cancelable = !activeSub.status || CANCELABLE_STATUSES.includes(activeSub.status);
      return res.status(400).json({
        error: cancelable
          ? 'Cancel your subscription before deleting this organization.'
          : 'Your subscription is still open. Cancel it in the billing portal before deleting this organization.',
        code: 'ACTIVE_SUBSCRIPTION',
        planId: activeSub.planId,
      });
    }

    // Check for workspaces
    const wsCount = await Workspace.countDocuments({ organizationId: org._id });
    if (wsCount > 0) {
      return res.status(400).json({
        error: `Cannot delete organization with ${wsCount} workspace(s). Move or delete them first.`,
      });
    }

    // wl-fix D20: the one org teardown (contract C6): custom domains, sender
    // domain, tenant templates, brand, agency plans, client subscriptions,
    // report shares, invites. A failed teardown stops the delete, so nothing
    // (a live domain, a billing client) is left pointing at a deleted org.
    let teardown;
    try {
      teardown = await orgTeardown.teardownOrganization(org._id, {
        actorId: req.user.userId,
        reason: 'org_deleted',
      });
    } catch (err) {
      console.error('Delete organization teardown error:', err.message);
      teardown = { ok: false };
    }
    if (!teardown || teardown.ok === false) {
      return res.status(500).json({
        error: 'We could not finish deleting this organization. Try again.',
        code: 'TEARDOWN_FAILED',
      });
    }

    // GA4 / Bing connections and links, IndexNow rows (ints SPEC decision 12). Never throws.
    await require('../services/integrationsPurge').deleteOrgIntegrations(org._id);
    // L2: revoke the org's Google Search Console grant and delete its
    // GscConnection, Sites and period rows. Never throws.
    await require('../services/gscPurge').deleteOrgGscData(org._id);

    // Cascade: members + non-active subscription rows (canceled history)
    await OrgMember.deleteMany({ organizationId: org._id });
    await Subscription.deleteMany({ organizationId: org._id });
    // Report Builder agency templates are org-scoped (no workspace left to hold them).
    await require('../models/OrgReportTemplate').deleteMany({ organizationId: org._id });
    await org.deleteOne();

    // Phase 10: record the deletion AFTER the cascade succeeds (only on the
    // success path — a failed cascade must not leave a spurious "deleted" row).
    // AuditLog is not part of the cascade, so the row survives and TTL-expires on
    // its own schedule — a durable "who deleted this org" trail.
    require('../services/auditService').record({
      organizationId: org._id,
      userId: req.user.userId,
      actorEmail: req.user.email,
      action: 'org.delete',
      resource: 'org',
      resourceId: org._id,
      ip: req.ip,
      impersonatedBy: req.user.impersonatedBy || null,
    });

    res.json({ message: 'Organization deleted' });
  } catch (error) {
    console.error('Delete organization error:', error);
    res.status(500).json({ error: 'Failed to delete organization' });
  }
};

module.exports = {
  listOrganizations,
  createOrganization,
  getOrganization,
  updateOrganization,
  deleteOrganization,
};
