const mongoose = require('mongoose');
const Workspace = require('../models/Workspace');
const Organization = require('../models/Organization');
const User = require('../models/User');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const {
  resolveWorkspaceRole,
  resolveWorkspaceAccess,
  isOutsideTenant,
  TENANT_SCOPE_BODY,
} = require('../middleware/permissions');
const { can } = require('../middleware/permissions.policy');
const tierService = require('../services/tierService');
const auditService = require('../services/auditService');
const gscPurge = require('../services/gscPurge');
// Module objects (not destructured) so tests can stub withLock and the
// teardown / client-billing contracts (wl-fix C5, C6).
const orgLock = require('../services/orgLock');
// px/SPEC.md T1: a moved workspace's tracker prompts join the target org's pool.
const trackerPromptCapacity = require('../services/trackerPromptCapacity');
const orgTeardown = require('../services/orgTeardown');
const clientBilling = require('../services/clientBilling');
const workspaceRehome = require('../services/workspaceRehome');

const { LockBusyError } = orgLock;

// ISO-19: ids that arrive in a request BODY are checked here (route params go
// through validateIdParams). Strict 24-hex: mongoose.isValidObjectId also
// accepts any 12-character string, which then casts to a different id.
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
function isIdString(v) {
  return typeof v === 'string' && OBJECT_ID_RE.test(v);
}

/** Audit shorthand for workspace lifecycle events (fire-and-forget). */
function auditWorkspace(req, organizationId, workspace, action, extraMeta = {}) {
  auditService.record({
    organizationId,
    workspaceId: workspace._id,
    userId: req.user.userId,
    actorEmail: req.user.email,
    impersonatedBy: req.user?.impersonatedBy || null,
    action,
    resourceId: workspace._id,
    meta: { name: workspace.name, ...extraMeta },
    ip: req.ip,
  });
}

// ─── Shared helpers (wl-fix D1, D2, D3, D11) ─────────────────────

const LEGACY_MEMBERS_BODY = Object.freeze({
  error: 'Workspace members are now managed in Settings, Members. Invite people from there.',
  code: 'LEGACY_MEMBERS_RETIRED',
});
const RESOURCE_LOCKED_BODY = Object.freeze({
  error: 'This resource is locked. Upgrade your plan to unlock it.',
  code: 'RESOURCE_LOCKED',
  locked: true,
});
const CLIENT_LOCKED_BODY = Object.freeze({
  error: 'This workspace is suspended pending payment. Contact your agency to restore access.',
  code: 'WORKSPACE_CLIENT_LOCKED',
  locked: true,
});
const MANAGERS_ONLY = 'Only the organization owner or an admin with access to all workspaces can do this.';

function tenantOf(req) {
  return req.user?.tenantOrgId || null;
}

/**
 * The caller's authority over an org (wl-fix D1). `canManage` is true for the
 * owner and for an admin whose accessScope is 'all'. An 'assigned' admin, any
 * other role, or a locked membership can never manage org workspaces.
 */
async function orgAuthority(orgId, userId) {
  if (!orgId || !mongoose.isValidObjectId(orgId)) return { org: null, canManage: false, role: null };
  const org = await Organization.findById(orgId).lean();
  if (!org) return { org: null, canManage: false, role: null };
  if (org.ownerId && org.ownerId.equals(userId)) return { org, canManage: true, role: 'owner' };
  const mem = await OrgMember.findMembershipByOrg(org._id, userId);
  if (!mem) return { org, canManage: false, role: null };
  const canManage = mem.role === 'admin' && mem.accessScope !== 'assigned';
  return { org, canManage, role: mem.role };
}

/**
 * What a workspace response carries. The retired members[] array never leaves
 * the server (it held emails), and the client-billing subscription id is for
 * the agency's managers only (ISO-17).
 */
function presentWorkspace(ws, role) {
  const plain = ws && typeof ws.toObject === 'function' ? ws.toObject() : { ...ws };
  delete plain.members;
  if (role !== 'owner' && role !== 'admin') delete plain.clientProvisionedSubId;
  return role ? { ...plain, role } : plain;
}

function isNameError(error) {
  return error?.code === 11000 && (!error.keyPattern || error.keyPattern.name);
}

function validName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 50;
}

// ─── GET WORKSPACE (no creation, never outside the caller's access) ──
// wl-fix D3 / WSP-13 / ISO-16: GET /api/workspace never creates orgs or
// workspaces, and only returns a workspace the caller can resolve a role on.
const getWorkspace = async (req, res) => {
  try {
    const userId = req.user.userId;
    const tenantOrgId = tenantOf(req);
    const opts = { tenantOrgId };

    const user = await User.findById(userId, 'activeWorkspaceId').lean();
    if (user?.activeWorkspaceId) {
      const active = await Workspace.findById(user.activeWorkspaceId).lean();
      const role = active ? await resolveWorkspaceRole(active, userId, opts) : null;
      if (role) return res.json({ workspace: presentWorkspace(active, role) });
    }

    // Candidate orgs in order: the tenant org, else owned orgs, else active
    // unlocked memberships.
    let orgIds = [];
    if (tenantOrgId) {
      orgIds = [tenantOrgId];
    } else {
      const owned = await Organization.find({ ownerId: userId }).select('_id').lean();
      const memberships = await OrgMember.find({ userId, status: 'active', locked: { $ne: true } }).lean();
      orgIds = [...owned.map((o) => o._id), ...memberships.map((m) => m.organizationId).filter(Boolean)];
    }
    for (const orgId of orgIds) {
      const candidates = await Workspace.find({ organizationId: orgId })
        .sort({ isDefault: -1, createdAt: 1 })
        .limit(50)
        .lean();
      for (const ws of candidates) {
        const role = await resolveWorkspaceRole(ws, userId, opts);
        if (role) return res.json({ workspace: presentWorkspace(ws, role) });
      }
    }

    return res.status(404).json({ error: 'No workspace found', code: 'NO_WORKSPACE' });
  } catch (err) {
    console.error('getWorkspace error:', err.message);
    res.status(500).json({ error: 'Failed to get workspace' });
  }
};

// ─── LIST WORKSPACES ─────────────────────────────────────────────
// Invariant I2 (WSP-11, ISO-3, ORG-7, MEM-9): the list holds exactly the
// workspaces the detail check (resolveWorkspaceRole) admits, with the same
// role. Roles are computed in memory from preloaded maps (no N+1).
const listWorkspaces = async (req, res) => {
  try {
    const userId = req.user.userId;
    const tenantOrgId = tenantOf(req);

    // Active, UNLOCKED memberships only: a locked member is denied by detail.
    const memberships = await OrgMember.find({
      userId,
      status: 'active',
      locked: { $ne: true },
    }).lean();

    const roleByOrg = {}; // 'all'-scope org memberships
    const memberOrgIds = [];
    const assignedOrgIds = [];
    const roleByOwner = {}; // legacy org-less workspaces only
    const memberOwnerIds = [];
    for (const m of memberships) {
      if (m.accessScope === 'assigned') {
        if (m.organizationId) assignedOrgIds.push(m.organizationId);
        continue;
      }
      if (m.organizationId) {
        roleByOrg[m.organizationId.toString()] = m.role;
        memberOrgIds.push(m.organizationId);
      }
      if (m.ownerId) {
        roleByOwner[m.ownerId.toString()] = m.role;
        memberOwnerIds.push(m.ownerId);
      }
    }

    // Per-workspace grants for 'assigned'-scope memberships
    const grants = assignedOrgIds.length
      ? await WorkspaceMember.find({
          organizationId: { $in: assignedOrgIds },
          userId,
          status: 'active',
          locked: { $ne: true },
        })
          .select('workspaceId role organizationId')
          .lean()
      : [];
    const grantByWorkspaceId = {};
    const grantedWorkspaceIds = grants.map((g) => {
      grantByWorkspaceId[g.workspaceId.toString()] = g;
      return g.workspaceId;
    });

    const ownedOrgs = await Organization.find({ ownerId: userId }).select('_id').lean();
    const ownedOrgIds = ownedOrgs.map((o) => o._id);
    const ownedSet = new Set(ownedOrgIds.map(String));

    // The creator and owner-member clauses reach legacy ORG-LESS workspaces
    // only. On an org workspace the creator is history, not access (D1), and
    // the retired members[] array grants nothing (D2).
    const workspaces = await Workspace.find({
      $or: [
        { organizationId: { $in: ownedOrgIds } },
        { organizationId: { $in: memberOrgIds } },
        { _id: { $in: grantedWorkspaceIds } },
        { organizationId: null, userId },
        { organizationId: null, userId: { $in: memberOwnerIds } },
      ],
    })
      .sort({ isDefault: -1, createdAt: 1 })
      .lean();

    const seen = new Set();
    const enriched = [];
    for (const ws of workspaces) {
      const key = ws._id.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      if (isOutsideTenant(ws.organizationId, tenantOrgId)) continue;

      let role = null;
      if (ws.organizationId) {
        const orgKey = ws.organizationId.toString();
        const grant = grantByWorkspaceId[key];
        if (ownedSet.has(orgKey)) role = 'owner';
        else if (roleByOrg[orgKey]) role = roleByOrg[orgKey];
        else if (grant && String(grant.organizationId) === orgKey) role = grant.role;
      } else if (ws.userId && ws.userId.equals(userId)) {
        role = 'owner';
      } else if (ws.userId && roleByOwner[ws.userId.toString()]) {
        role = roleByOwner[ws.userId.toString()];
      }
      if (role) enriched.push(presentWorkspace(ws, role));
    }

    res.json({ workspaces: enriched });
  } catch (error) {
    console.error('List workspaces error:', error);
    res.status(500).json({ error: 'Failed to list workspaces' });
  }
};

/**
 * The org a new workspace goes into when the body names none (wl-fix D3): the
 * org of the caller's active workspace when they may create there, else an
 * org they own, else an org where they are an admin with access to all
 * workspaces. null when there is none.
 */
async function pickDefaultOrgForCreate(userId) {
  const user = await User.findById(userId, 'activeWorkspaceId').lean();
  if (user?.activeWorkspaceId) {
    const active = await Workspace.findById(user.activeWorkspaceId).select('organizationId').lean();
    if (active?.organizationId) {
      const auth = await orgAuthority(active.organizationId, userId);
      if (auth.canManage) return auth.org._id;
    }
  }
  const owned = await Organization.findOne({ ownerId: userId }).sort({ createdAt: 1 }).select('_id').lean();
  if (owned) return owned._id;
  const admins = await OrgMember.find({
    userId,
    status: 'active',
    locked: { $ne: true },
    role: 'admin',
    accessScope: { $ne: 'assigned' },
  }).lean();
  return admins[0]?.organizationId || null;
}

// ─── CREATE WORKSPACE ────────────────────────────────────────────
const createWorkspace = async (req, res) => {
  try {
    const { name, color, organizationId } = req.body || {};
    if (!validName(name)) {
      return res.status(400).json({ error: 'Enter a workspace name of 1 to 50 characters.' });
    }
    if (color !== undefined && typeof color !== 'string') {
      return res.status(400).json({ error: 'color must be a string' });
    }
    if (organizationId !== undefined && organizationId !== null && organizationId !== '' && !isIdString(organizationId)) {
      return res.status(400).json({ error: 'That organization id is not valid.', code: 'INVALID_ID' });
    }
    const userId = req.user.userId;
    const tenantOrgId = tenantOf(req);

    // wl-fix D3: every workspace belongs to an org. No org -> 400.
    const orgId = organizationId || tenantOrgId || (await pickDefaultOrgForCreate(userId));
    if (!orgId) {
      return res.status(400).json({ error: 'Choose an organization for this workspace.', code: 'ORG_REQUIRED' });
    }
    if (isOutsideTenant(orgId, tenantOrgId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    const auth = await orgAuthority(orgId, userId);
    if (!auth.org) return res.status(404).json({ error: 'Organization not found' });
    // WSP-12 / MEM-16: owner or accessScope 'all' admin only.
    if (!auth.canManage) {
      return res.status(403).json({ error: 'Only org owners or admins with access to all workspaces can create workspaces' });
    }

    // Count and create under one per-org lock (WSP-12: count-then-insert race).
    const result = await orgLock.withLock(`workspace-create:${auth.org._id}`, async () => {
      const { config, tier } = await tierService.getOrgTierConfig(auth.org._id);
      const maxWs = config?.maxWorkspaces;
      if (maxWs != null) {
        const wsCount = await Workspace.countDocuments({ organizationId: auth.org._id, locked: { $ne: true } });
        if (wsCount >= maxWs) {
          // px/SPEC.md P6: on Agency, offer an extra client workspace ($19/mo)
          // while extras remain (not during a trial: no add-ons then).
          const extras = config.effective?.extraClients || 0;
          const maxExtra = Number(config.maxExtraClients) || 0;
          const addOn = tier === 'agency' && maxExtra > 0 && !config.effective?.trial
            ? { kind: 'extra-client', price: Number(config.extraClientPrice) || 0, remaining: Math.max(0, maxExtra - extras) }
            : null;
          return { quota: { limit: maxWs, used: wsCount, tier, limitKey: 'maxWorkspaces' }, displayName: config.displayName || tier, addOn };
        }
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const workspaceNumber = await Workspace.getNextNumber();
        try {
          const workspace = await Workspace.create({
            workspaceNumber,
            name: name.trim(),
            userId, // creator, history only (D1)
            organizationId: auth.org._id,
            color: color || '#6366F1',
          });
          return { workspace };
        } catch (err) {
          // A workspaceNumber collision is retried; a name clash is the user's.
          if (err?.code === 11000 && err.keyPattern?.workspaceNumber && attempt < 2) continue;
          throw err;
        }
      }
      return null;
    });
    if (result?.quota) {
      const addOn = result.addOn || null;
      const n = result.quota.limit;
      let error = `Your ${result.displayName} plan allows ${n} workspace${n === 1 ? '' : 's'}. Upgrade for more.`;
      if (addOn && addOn.remaining > 0) error = `Your ${result.displayName} plan has ${result.quota.limit} workspaces. Add a client workspace for $${addOn.price} a month.`;
      else if (addOn) error = `Your ${result.displayName} plan has ${result.quota.limit} workspaces. Talk to sales for more clients.`;
      return res.status(429).json({
        error,
        code: 'QUOTA_EXCEEDED',
        quota: result.quota,
        ...(addOn ? { addOn } : {}),
      });
    }
    const workspace = result.workspace;
    auditWorkspace(req, auth.org._id, workspace, 'workspace.create');
    res.status(201).json({ workspace: presentWorkspace(workspace, auth.role === 'owner' ? 'owner' : 'admin') });
  } catch (error) {
    if (isNameError(error)) {
      return res.status(409).json({ error: 'A workspace with this name already exists' });
    }
    if (error instanceof LockBusyError) {
      return res.status(409).json({ error: 'Another change to this organization is in progress. Try again in a moment.', code: 'BUSY' });
    }
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ error: 'Enter a workspace name of 1 to 50 characters.' });
    }
    console.error('Create workspace error:', error);
    res.status(500).json({ error: 'Failed to create workspace' });
  }
};

// ─── UPDATE WORKSPACE ────────────────────────────────────────────
// wl-fix D1: rename/update by the org owner, an org admin, or a WorkspaceMember
// 'admin' of this workspace. Never by the creator as such.
const updateWorkspace = async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { name, color } = req.body || {};
    const workspace = await Workspace.findById(workspaceId);
    const role = workspace ? await resolveWorkspaceRole(workspace, req.user.userId) : null;
    if (!role) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    if (isOutsideTenant(workspace.organizationId, tenantOf(req))) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    if (role !== 'owner' && role !== 'admin') {
      return res.status(403).json({ error: 'Only the organization owner or an admin can change this workspace.' });
    }
    // Lock check AFTER authorization (ISO-16: outsiders never learn lock state).
    if (workspace.locked) {
      return res.status(403).json({ ...RESOURCE_LOCKED_BODY });
    }
    // Guard the type before .trim(): a `{name:null}` (or non-string) body
    // previously passed the `!== undefined` check and threw on null.trim() → 500.
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'name must be a non-empty string' });
      }
      if (name.trim().length > 50) {
        return res.status(400).json({ error: 'Enter a workspace name of 1 to 50 characters.' });
      }
      workspace.name = name.trim();
    }
    if (color !== undefined) {
      if (typeof color !== 'string') return res.status(400).json({ error: 'color must be a string' });
      workspace.color = color;
    }
    await workspace.save();
    auditWorkspace(req, workspace.organizationId, workspace, 'workspace.update');
    res.json({ workspace: presentWorkspace(workspace, role) });
  } catch (error) {
    if (isNameError(error)) {
      return res.status(409).json({ error: 'A workspace with this name already exists' });
    }
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ error: 'Enter a workspace name of 1 to 50 characters.' });
    }
    console.error('Update workspace error:', error);
    res.status(500).json({ error: 'Failed to update workspace' });
  }
};

// ─── DELETE WORKSPACE ────────────────────────────────────────────
// wl-fix D1: org owner or accessScope 'all' admin (creator for a legacy
// org-less workspace). D21: the workspace teardown (contract C6) runs first:
// report shares revoked, schedules and deliveries, grants, invite references
// and the client subscription. A failed teardown stops the delete.
const deleteWorkspace = async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const workspace = await Workspace.findById(workspaceId);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    if (workspace.organizationId) {
      const auth = await orgAuthority(workspace.organizationId, req.user.userId);
      if (!auth.canManage) {
        return res.status(403).json({ error: 'Only the organization owner or an admin with access to all workspaces can delete workspaces' });
      }
    } else if (!workspace.userId.equals(req.user.userId)) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    if (isOutsideTenant(workspace.organizationId, tenantOf(req))) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }

    let teardown;
    try {
      teardown = await orgTeardown.teardownWorkspace(workspace._id, {
        actorId: req.user.userId,
        reason: 'workspace_deleted',
      });
    } catch (err) {
      console.error('Delete workspace teardown error:', err.message);
      teardown = { ok: false };
    }
    if (!teardown || teardown.ok === false) {
      return res.status(500).json({
        error: 'We could not finish deleting this workspace. Try again.',
        code: 'TEARDOWN_FAILED',
      });
    }

    // Cascade-delete all workspace content
    const trackerIds = [];
    const AiTracker = mongoose.models.AiTracker;
    if (AiTracker) {
      const trackers = await AiTracker.find({ workspaceId }, '_id').lean();
      trackerIds.push(...trackers.map(t => t._id));
    }
    if (trackerIds.length > 0) {
      const AiTrackerPrompt = mongoose.models.AiTrackerPrompt;
      const AiTrackerCompetitor = mongoose.models.AiTrackerCompetitor;
      const AiTrackerScan = mongoose.models.AiTrackerScan;
      if (AiTrackerPrompt) await AiTrackerPrompt.deleteMany({ trackerId: { $in: trackerIds } });
      if (AiTrackerCompetitor) await AiTrackerCompetitor.deleteMany({ trackerId: { $in: trackerIds } });
      if (AiTrackerScan) await AiTrackerScan.deleteMany({ trackerId: { $in: trackerIds } });
      // Action Items' done / dismissed states (UX audit H7) go with the monitor.
      const AiTrackerActionState = mongoose.models.AiTrackerActionState || require('../models/AiTrackerActionState');
      await AiTrackerActionState.deleteMany({ trackerId: { $in: trackerIds } });
      await AiTracker.deleteMany({ workspaceId });
    }
    // Sitemap children (CrawlPage is scoped by sitemapId, not workspaceId) must
    // be collected and deleted BEFORE the sitemaps, mirroring deletionService.
    // Omitting these orphaned every crawl page on workspace deletion.
    const Sitemap = mongoose.models.Sitemap;
    const CrawlPage = mongoose.models.CrawlPage;
    if (Sitemap) {
      const sitemapIds = (await Sitemap.find({ workspaceId }, '_id').lean()).map((s) => s._id);
      if (CrawlPage && sitemapIds.length) await CrawlPage.deleteMany({ sitemapId: { $in: sitemapIds } });
      // Each run snapshot lists every URL of the client's site.
      if (sitemapIds.length) await require('../models/SitemapRunSnapshot').deleteMany({ sitemapId: { $in: sitemapIds } });
      await Sitemap.deleteMany({ workspaceId });
    }
    const cascadeModels = [
      { model: 'Content',                filter: { workspaceId } },
      { model: 'KeywordResearchHistory', filter: { workspaceId } },
      { model: 'BrandVoice',             filter: { workspace: workspaceId } },
      { model: 'Avatar',                 filter: { workspace: workspaceId } },
    ];
    for (const { model: name, filter } of cascadeModels) {
      const Model = mongoose.models[name];
      if (Model) await Model.deleteMany(filter);
    }
    // AI Search Clusters runs (topics, user prompts, brand domain, cited
    // sites). A direct require, so the model is never skipped because it is
    // not registered yet. A run still active gets its credit hold back.
    await require('../services/aiSearchClusters/runner').purgeRuns({ workspaceId: workspace._id });
    // GA4 / Bing links and IndexNow rows of its sites (ints SPEC decision 12). Never throws.
    await require('../services/integrationsPurge').deleteWorkspaceIntegrations([workspace._id]);
    // Search Console rows: Site, GscPeriodStat and the GSC-derived Opportunity
    // and ContentOutcome rows of this workspace (decision 19).
    await gscPurge.deleteWorkspaceGscData([workspace._id]);
    // If deleting the default workspace, promote the next oldest in the same org
    if (workspace.isDefault) {
      const filter = workspace.organizationId
        ? { organizationId: workspace.organizationId, _id: { $ne: workspace._id } }
        : { userId: workspace.userId, _id: { $ne: workspace._id } };
      await Workspace.findOneAndUpdate(filter, { $set: { isDefault: true } }, { sort: { createdAt: 1 } });
    }
    await workspace.deleteOne();
    // Every user pointing at it, not just the caller (MEM-10, ISO-16).
    await User.updateMany(
      { activeWorkspaceId: workspace._id },
      { $set: { activeWorkspaceId: null } }
    );
    auditWorkspace(req, workspace.organizationId, workspace, 'workspace.delete');
    res.json({ message: 'Workspace deleted' });
  } catch (error) {
    console.error('Delete workspace error:', error);
    res.status(500).json({ error: 'Failed to delete workspace' });
  }
};

// ─── SET ACTIVE WORKSPACE ────────────────────────────────────────
// ISO-16 / WSP-13: the same role check as every detail route (accessScope and
// grants honored), the tenant pin, then the locks (after authorization).
const setActiveWorkspace = async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const workspace = await Workspace.findById(workspaceId);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const role = await resolveWorkspaceRole(workspace, req.user.userId);
    if (!role) {
      return res.status(403).json({ error: 'You do not have access to this workspace' });
    }
    if (isOutsideTenant(workspace.organizationId, tenantOf(req))) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    if (workspace.locked) {
      return res.status(403).json({ ...RESOURCE_LOCKED_BODY });
    }
    // D27: the client-billing lock blocks the external client role only.
    if (clientBilling.clientLockBlocks(workspace, role)) {
      return res.status(403).json({ ...CLIENT_LOCKED_BODY });
    }

    await User.updateOne(
      { _id: req.user.userId },
      { $set: { activeWorkspaceId: workspace._id } }
    );
    res.json({ activeWorkspaceId: workspaceId });
  } catch (error) {
    console.error('Set active workspace error:', error);
    res.status(500).json({ error: 'Failed to set active workspace' });
  }
};

// ─── GET MEMBERS ──────────────────────────────────────────────
// wl-fix D2: answers from the real membership model (OrgMember 'all'-scope
// members plus this workspace's WorkspaceMember grants), never members[].
// MEM-17: needs members.view (clients and viewers are refused).
// R1-2: the roster is org-wide data. An 'assigned' member (per-workspace
// grant) is refused, exactly like orgMemberController.listMembers.
const getMembers = async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const workspace = await Workspace.findById(workspaceId);
    // 404 (not 403) on no-access preserves the IDOR contract.
    const { role, orgWide } = workspace
      ? await resolveWorkspaceAccess(workspace, req.user.userId, { tenantOrgId: tenantOf(req) })
      : { role: null, orgWide: false };
    if (!role) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    if (!can(role, 'members.view')) {
      return res.status(403).json({ error: 'You do not have permission to view members' });
    }
    if (!orgWide) {
      return res.status(403).json({ error: 'You do not have access to the member list' });
    }
    // For org workspaces, the real owner is Organization.ownerId (not
    // workspace.userId, which is the creator).
    let ownerId = workspace.userId;
    let members = [];
    if (workspace.organizationId) {
      const org = await Organization.findById(workspace.organizationId).lean();
      if (org) ownerId = org.ownerId;
      const orgRows = await OrgMember.find({
        organizationId: workspace.organizationId,
        status: 'active',
        locked: { $ne: true },
      }).lean();
      const grants = await WorkspaceMember.find({
        workspaceId: workspace._id,
        organizationId: workspace.organizationId,
        status: 'active',
        locked: { $ne: true },
      }).lean();
      const assigned = new Set();
      for (const m of orgRows || []) {
        if (m.accessScope === 'assigned') {
          assigned.add(String(m.userId));
          continue;
        }
        members.push({ userId: m.userId, email: m.email, role: m.role, accessScope: 'all', addedAt: m.invitedAt || m.createdAt || null });
      }
      for (const g of grants || []) {
        if (!assigned.has(String(g.userId))) continue; // a grant only counts for an assigned member
        members.push({ userId: g.userId, email: g.email, role: g.role, accessScope: 'assigned', addedAt: g.createdAt || null });
      }
    }
    const owner = await User.findById(ownerId).select('email profile.name profile.picture').lean();
    res.json({
      owner: {
        userId: ownerId,
        email: owner?.email || '',
        name: owner?.profile?.name || '',
        picture: owner?.profile?.picture || '',
      },
      members,
      isOwner: ownerId.equals(req.user.userId),
    });
  } catch (error) {
    console.error('Get members error:', error);
    res.status(500).json({ error: 'Failed to get members' });
  }
};

// ─── LEGACY ADD / REMOVE MEMBER (retired, wl-fix D2) ───────────
// The embedded members[] array granted hidden, seat-free, unaudited editor
// access and leaked account existence. Both writes answer 410.
const addMember = async (_req, res) => res.status(410).json({ ...LEGACY_MEMBERS_BODY });
const removeMember = async (_req, res) => res.status(410).json({ ...LEGACY_MEMBERS_BODY });

/**
 * Re-home or remove the org-keyed side records of a moved workspace (WSP-10,
 * MEM-10, BRD-12, LIFE-4). Grants follow the workspace only for people who are
 * members of the target org; other grants and the source org's invite
 * references go. Report and sitemap rows follow the workspace (services/
 * workspaceRehome). GA4/Bing/IndexNow links (tied to the source org's OAuth
 * connections) are removed. Best effort per step: logged, never thrown, so the
 * move itself (already saved) is not undone. scripts/migrateMovedWorkspaceRows.js
 * repairs anything a failed step leaves behind.
 */
async function _rehomeMovedWorkspace(workspace, sourceOrgId, targetOrgId) {
  const wsId = workspace._id;
  const logErr = (name, err) => console.error(`[workspace.move] re-home ${name} failed for ${wsId}:`, err.message);
  const steps = [
    ['WorkspaceMember', () => workspaceRehome.rehomeGrants(wsId, targetOrgId)],
    ['Invite', () => (sourceOrgId
      ? require('../models/Invite').updateMany({ organizationId: sourceOrgId, workspaceIds: wsId }, { $pull: { workspaceIds: wsId } })
      : null)],
    ['rows', () => workspaceRehome.rehomeRows(wsId, targetOrgId, { onError: logErr })],
    // Publish rows and AI Visits sites (with their day and page rows) follow the
    // workspace; AiVisitSite.organizationId moves with the 'rows' step above.
    ['integrations', () => require('../services/integrationsPurge').deleteWorkspaceIntegrations([wsId], {}, { keepPublish: true, keepAiVisits: true })],
  ];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (err) {
      logErr(name, err);
    }
  }
}

// ─── MOVE WORKSPACE TO ANOTHER ORG ──────────────────────────
// wl-fix D1: the caller must be the owner, or an admin with accessScope 'all',
// of the SOURCE org AND of the TARGET org. Workspace.userId (the creator) is
// never a credential. A legacy org-less workspace may be adopted by its
// creator into an org they manage. D27: a client subscription on the workspace
// is canceled (contract C5) before anything moves.
const moveWorkspace = async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const { targetOrgId } = req.body || {};
    if (!targetOrgId) {
      return res.status(400).json({ error: 'targetOrgId is required' });
    }
    if (!isIdString(targetOrgId)) {
      return res.status(400).json({ error: 'That organization id is not valid.', code: 'INVALID_ID' });
    }
    const userId = req.user.userId;
    const tenantOrgId = tenantOf(req);

    const workspace = await Workspace.findById(workspaceId);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    if (workspace.organizationId) {
      const source = await orgAuthority(workspace.organizationId, userId);
      if (!source.role) {
        return res.status(404).json({ error: 'Workspace not found' });
      }
      if (!source.canManage) {
        return res.status(403).json({ error: MANAGERS_ONLY });
      }
    } else if (!workspace.userId.equals(userId)) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const target = await orgAuthority(targetOrgId, userId);
    if (!target.org) {
      return res.status(404).json({ error: 'Target organization not found' });
    }
    if (!target.canManage) {
      return res.status(403).json({ error: 'You must own the target organization or be an admin there with access to all workspaces' });
    }
    const targetOrg = target.org;
    if (isOutsideTenant(workspace.organizationId, tenantOrgId) || isOutsideTenant(targetOrg._id, tenantOrgId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }

    // No-op if the workspace is already in the target org.
    if (workspace.organizationId && workspace.organizationId.equals(targetOrg._id)) {
      return res.json({ workspace: presentWorkspace(workspace, target.role === 'owner' ? 'owner' : 'admin') });
    }

    const sourceOrgId = workspace.organizationId;

    // Fixed lock order: workspace-create:<target>, then sites-create:<target>.
    const moved = await orgLock.withLock(`workspace-create:${targetOrg._id}`, async () => {
      // Enforce target org's tier maxWorkspaces inside the lock (WSP-12).
      const { config, tier } = await tierService.getOrgTierConfig(targetOrg._id);
      const maxWs = config?.maxWorkspaces;
      if (maxWs != null) {
        const wsCount = await Workspace.countDocuments({
          organizationId: targetOrg._id,
          locked: { $ne: true },
        });
        if (wsCount >= maxWs) {
          return { quota: { limit: maxWs, used: wsCount, tier, limitKey: 'maxWorkspaces' }, displayName: config.displayName || tier };
        }
      }

      // Sites move with the workspace (decision 19). Under the target org's
      // sites-create lock so a site added there meanwhile cannot collide: a GSC
      // property can be attached to only one workspace per org (decision 2).
      const moveUnderSitesLock = () => orgLock.withLock(`sites-create:${targetOrg._id}`, async () => {
        const conflicts = await gscPurge.findMoveConflicts(workspace._id, targetOrg._id);
        if (conflicts.length) return { conflicts };
        // D27: stop the client's billing before the workspace leaves the org.
        // Nothing has moved yet, so a failure here leaves everything in place.
        // C5 never throws: a Stripe failure comes back in `errors` and that
        // sub stays live, so the move must stop (a live client sub would keep
        // billing on the old org's Connect account for a workspace it lost).
        try {
          const cancel = await clientBilling.cancelForWorkspace(workspace._id, { reason: 'workspace_moved' });
          if (cancel && Array.isArray(cancel.errors) && cancel.errors.length) {
            console.error('[workspace.move] client billing cancel left live subs:', cancel.errors.join('; '));
            return { billingFailed: true };
          }
        } catch (err) {
          console.error('[workspace.move] client billing cancel failed:', err.message);
          return { billingFailed: true };
        }
        let siteMove;
        try {
          siteMove = await gscPurge.moveWorkspaceSites(workspace._id, targetOrg._id);
        } catch (err) {
          if (err.code === 'SITE_EXISTS') return { conflicts: [err] };
          throw err;
        }
        const wasDefault = Boolean(workspace.isDefault);
        workspace.organizationId = targetOrg._id;
        // The target org keeps its own default (WSP-10).
        workspace.isDefault = false;
        try {
          await workspace.save();
        } catch (err) {
          await gscPurge.restoreMovedSites(workspace._id, siteMove.previous, sourceOrgId);
          if (isNameError(err)) return { nameClash: true };
          throw err;
        }
        return { conflicts: [], wasDefault };
      });

      // px/SPEC.md T1 (promptcap D6): the workspace's active tracker prompts
      // join the target org's prompt pool. Refused (409 PROMPT_LIMIT_ON_MOVE)
      // when they do not fit; nothing moves. Lock order: workspace-create,
      // then tracker-prompts (inside withCapacity), then sites-create.
      // On a weekly-only target its Daily prompts count (and become) Weekly,
      // as reconcile would make them before any scan. A busy pool lock
      // throws like the other two locks here (409 BUSY below).
      const pooled = await trackerPromptCapacity.withCapacity(
        targetOrg._id,
        // Counted only when the target plan has a pool (cap null = none).
        (cap) => (cap ? trackerPromptCapacity.workspaceUnits(workspace, { weeklyOnly: !cap.dailyAllowed }) : 0),
        async (cap) => {
          const out = await moveUnderSitesLock();
          const movedOk = out && Array.isArray(out.conflicts) && out.conflicts.length === 0;
          if (movedOk && cap && !cap.dailyAllowed) {
            try {
              await trackerPromptCapacity.clampWorkspaceToWeekly(workspace);
            } catch (err) {
              // The 03:00 reconcile converts them anyway.
              console.error('[workspace.move] Daily to Weekly clamp failed (non-fatal):', err.message);
            }
          }
          return out;
        },
        {
          deny: (cap, units) => ({ status: 409, body: trackerPromptCapacity.moveDenyBody(cap, units) }),
          req,
          action: 'workspaceMove',
          throwOnBusy: true,
        },
      );
      if (!pooled.ok) return { promptLimit: { status: pooled.status, body: pooled.body } };
      return pooled.value;
    });
    if (moved?.quota) {
      return res.status(429).json({
        error: `Your ${moved.displayName} plan allows ${moved.quota.limit} workspace(s) in the target organization. Upgrade or remove a workspace first.`,
        code: 'QUOTA_EXCEEDED',
        quota: moved.quota,
      });
    }
    if (moved?.promptLimit) {
      return res.status(moved.promptLimit.status).json(moved.promptLimit.body);
    }
    if (moved?.billingFailed) {
      // 503, never 502: the edge replaces a 502 body with its own page (QA B35).
      return res.status(503).json({
        error: 'We could not stop the client billing for this workspace. Nothing was moved. Try again.',
        code: 'CLIENT_BILLING_CANCEL_FAILED',
      });
    }
    if (moved?.nameClash) {
      return res.status(409).json({ error: 'A workspace with this name already exists. Rename it first.' });
    }
    if (moved.conflicts.length) {
      return res.status(409).json({
        error: 'A site in this workspace is already added in the target organization. Remove one of them first.',
        code: 'SITE_EXISTS',
      });
    }
    // Lock moved sites the target org's Google account cannot read (all of them
    // when it is not connected); purge stored data if it opted out. Never throws.
    await gscPurge.syncMovedSiteLocks(workspace._id, targetOrg._id);

    await _rehomeMovedWorkspace(workspace, sourceOrgId, targetOrg._id);
    if (moved.wasDefault && sourceOrgId) {
      try {
        await Workspace.findOneAndUpdate(
          { organizationId: sourceOrgId, _id: { $ne: workspace._id } },
          { $set: { isDefault: true } },
          { sort: { createdAt: 1 } }
        );
      } catch (err) {
        console.error('[workspace.move] default promotion failed:', err.message);
      }
    }
    // Publish connections, records and jobs follow the workspace to its new
    // organization (the org purge and audits key on it). The move is done:
    // a failure here is logged, not returned.
    try {
      await require('../services/publish/connectionService').moveWorkspaceRows(workspace._id, targetOrg._id);
    } catch (err) {
      console.error('Move workspace: publish rows not moved:', err && err.message);
    }

    auditWorkspace(req, sourceOrgId, workspace, 'workspace.move_out', {
      targetOrgId: String(targetOrg._id),
    });
    auditWorkspace(req, targetOrg._id, workspace, 'workspace.move_in', {
      sourceOrgId: sourceOrgId ? String(sourceOrgId) : null,
    });
    res.json({ workspace: presentWorkspace(workspace, target.role === 'owner' ? 'owner' : 'admin') });
  } catch (error) {
    if (error instanceof LockBusyError) {
      return res.status(409).json({ error: 'Another change to this organization is in progress. Try again in a moment.', code: 'BUSY' });
    }
    console.error('Move workspace error:', error);
    res.status(500).json({ error: 'Failed to move workspace' });
  }
};

// ─── CONTENT SUMMARY (counts for delete confirmation) ───────────────
const getContentSummary = async (req, res) => {
  try {
    const { workspaceId } = req.params;
    const workspace = await Workspace.findById(workspaceId).lean();
    if (!workspace) return res.status(404).json({ error: 'Workspace not found' });

    // Access control: without this, any authenticated user could read another
    // tenant's content counts by _id (cross-tenant IDOR). Share the SAME
    // resolution as rwr / getMembers via the extracted helper (F1/B1). The
    // hand-rolled mirror here previously OMITTED the OrgMember-by-ownerId
    // fallback, 404'ing a class of pre-multi-org teammates that every rwr
    // route grants. 404 (not 403) on no-access preserves the IDOR contract.
    if (!(await resolveWorkspaceRole(workspace, req.user.userId, { tenantOrgId: tenantOf(req) }))) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const counts = {};
    const items = [
      { model: 'Content',              filter: { workspaceId },            key: 'articles' },
      { model: 'AiTracker',            filter: { workspaceId },            key: 'monitors' },
      { model: 'KeywordResearchHistory', filter: { workspaceId },          key: 'keywordSearches' },
      { model: 'BrandVoice',           filter: { workspace: workspaceId }, key: 'brandVoices' },
      { model: 'Avatar',               filter: { workspace: workspaceId }, key: 'avatars' },
      { model: 'Site',                 filter: { workspaceId },            key: 'sites' },
    ];
    for (const { model: name, filter, key } of items) {
      const Model = mongoose.models[name];
      counts[key] = Model ? await Model.countDocuments(filter) : 0;
    }
    res.json(counts);
  } catch (error) {
    console.error('Content summary error:', error);
    res.status(500).json({ error: 'Failed to fetch content summary' });
  }
};

module.exports = {
  getWorkspace,
  listWorkspaces,
  createWorkspace,
  updateWorkspace,
  deleteWorkspace,
  setActiveWorkspace,
  getMembers,
  addMember,
  removeMember,
  moveWorkspace,
  getContentSummary,
  // exported for tests
  _orgAuthority: orgAuthority,
  _presentWorkspace: presentWorkspace,
};
