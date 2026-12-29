const User = require('../models/User');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Workspace = require('../models/Workspace');
const mongoose = require('mongoose');
const Invite = require('../models/Invite');
const AuditLog = require('../models/AuditLog');
const inviteService = require('../services/inviteService');
const auditService = require('../services/auditService');
const connectorDeparture = require('../services/connectorDeparture');

/** Audit shorthand for org-scoped member operations (fire-and-forget). */
function auditOrg(req, org, action, resourceId, meta) {
  auditService.record({
    organizationId: org._id,
    userId: req.user.userId,
    actorEmail: req.user.email,
    action,
    resourceId,
    meta,
    ip: req.ip,
    impersonatedBy: req.user.impersonatedBy || null,
  });
}
const Subscription = require('../models/Subscription');
const Role = require('../models/Role');
const FeatureFlag = require('../models/FeatureFlag');
const featureReadiness = require('../services/featureReadiness');
const tierService = require('../services/tierService');
const seatService = require('../services/seatService');

// wl-fix D11 / C11: same body as permissions.TENANT_SCOPE_BODY.
const TENANT_SCOPE_BODY = Object.freeze({
  error: 'This belongs to another organization. It is not available on this site.',
  code: 'TENANT_SCOPE',
});

/** D11: a tenant-pinned session reaches only its tenant org. */
function isOutsideTenant(req, orgId) {
  const tenantOrgId = req.user?.tenantOrgId;
  if (!tenantOrgId) return false;
  return String(orgId) !== String(tenantOrgId);
}

/** ISO-19: a 24-hex ObjectId string (body ids are cast by Mongoose otherwise → 500). */
function isObjectIdString(value) {
  return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
}

// ─── Helper: resolve org + check caller is owner/admin ──────

async function resolveOrgWithAccess(req, res, requireOwnerOrAdmin = false) {
  const { orgId } = req.params;
  if (!orgId) {
    res.status(400).json({ error: 'Organization ID is required' });
    return null;
  }

  // D11: a tenant-pinned session never reaches another org (checked before
  // any lookup so the answer does not depend on the org existing).
  if (isOutsideTenant(req, orgId)) {
    res.status(403).json({ ...TENANT_SCOPE_BODY });
    return null;
  }

  const org = await Organization.findById(orgId).lean();
  if (!org) {
    res.status(404).json({ error: 'Organization not found' });
    return null;
  }

  const isOwner = org.ownerId.equals(req.user.userId);
  if (isOwner) return { org, callerRole: 'owner' };

  const membership = await OrgMember.findMembershipByOrg(org._id, req.user.userId);
  if (!membership) {
    res.status(403).json({ error: 'You do not have access to this organization' });
    return null;
  }

  const scope = membership.accessScope || 'all';
  if (requireOwnerOrAdmin && (membership.role !== 'admin' || scope === 'assigned')) {
    // Org-wide owner/admin operations (invite, changeRole, remove, scope,
    // workspace assignment, audit log) require FULL-org access. A workspace-
    // scoped ('assigned') admin manages only their assigned workspaces — they
    // must NOT run org-wide member/audit ops or self-escalate their own scope.
    // Mirrors the explicit assigned-caller guards in listMembers/listAuditLog.
    res.status(403).json({ error: 'Only organization owners or full-access admins can perform this action' });
    return null;
  }

  return { org, callerRole: membership.role, accessScope: scope };
}

// ─── Seat helpers ───────────────────────────────────────────────

/** maxSeats + purchased extra seats, or null when the tier has no seat cap. */
async function effectiveMaxSeatsFor(orgId, config) {
  if (config?.maxSeats == null) return null;
  // D4: past_due keeps the paid tier during dunning, so purchased extra seats
  // keep counting (else extra-seat members get locked while the card retries).
  const sub = await Subscription.findOne({
    organizationId: orgId,
    ...tierService.paidStatusQuery(),
  }).lean();
  return config.maxSeats + (sub?.purchasedExtraSeats || 0);
}

function seatCapBody(config, tier, limit, used, extraCopy) {
  return {
    error: `Your ${config?.displayName || tier} plan allows ${limit} seat(s).${extraCopy}`,
    code: 'QUOTA_EXCEEDED',
    quota: { limit, used, tier, limitKey: 'maxSeats' },
  };
}

function viewerCapBody(config, tier, used) {
  return {
    error: `Your ${config?.displayName || tier} plan allows ${config.clientViewers} client viewer(s).`,
    code: 'QUOTA_EXCEEDED',
    quota: { limit: config.clientViewers, used, tier, limitKey: 'clientViewers' },
  };
}

/**
 * Checks there is room for one more member of `role`'s class.
 * Returns null when there is room, else { status, body } for the response.
 */
async function checkCapacityForRole(orgId, role, { excludeInviteId = null, excludeEmail = null, extraCopy } = {}) {
  const { config, tier } = await tierService.getOrgTierConfig(orgId);
  const exclude = {};
  if (excludeInviteId) exclude.excludeInviteId = excludeInviteId;
  if (excludeEmail) exclude.excludeEmail = excludeEmail;
  const { seatsUsed, viewersUsed } = await seatService.getSeatUsage(orgId, exclude);
  if (!seatService.roleConsumesSeat(role)) {
    // Free client viewer — separate cap (null = unlimited, e.g. Agency).
    if (config?.clientViewers != null && viewersUsed >= config.clientViewers) {
      return { status: 429, body: viewerCapBody(config, tier, viewersUsed) };
    }
    return null;
  }
  const effectiveMaxSeats = await effectiveMaxSeatsFor(orgId, config);
  if (effectiveMaxSeats != null && seatsUsed >= effectiveMaxSeats) {
    return {
      status: 429,
      body: seatCapBody(config, tier, effectiveMaxSeats, seatsUsed, extraCopy ?? ' Upgrade or purchase extra seats for more.'),
    };
  }
  return null;
}

/** The member's LIVE WorkspaceMember grants in this org (MEM-10: stale grants dropped). */
async function loadGrants(orgId, userId) {
  const rows = await WorkspaceMember.find({ organizationId: orgId, userId }).select('workspaceId role').lean();
  return seatService.filterLiveGrants(orgId, Array.isArray(rows) ? rows : []);
}

/** A member whose every grant is 'client' (WSP-8: the org row is floored to 'viewer'). */
function isClientMember(member, grants) {
  return (member.accessScope || 'all') === 'assigned' && grants.length > 0 && grants.every((g) => g.role === 'client');
}

/** Phase 10 + MEM-4: an admin is an org admin OR anyone holding a workspace-admin grant. */
function isAdminTarget(member, grants) {
  return member.role === 'admin' || grants.some((g) => g.role === 'admin');
}

/**
 * ISO-16: the lock check on PUT :memberId routes runs here, after the caller
 * is authorized and the member is found in THIS org. As route middleware it
 * ran first, so anyone could probe whether a member id was locked. Same body
 * as lockGuard.rejectIfLocked (RESOURCE_LOCKED). Returns true after writing it.
 */
function rejectLockedMember(res, member) {
  if (!member?.locked) return false;
  res.status(403).json({
    error: 'This resource is locked. Upgrade your plan to unlock it.',
    code: 'RESOURCE_LOCKED',
    locked: true,
  });
  return true;
}

function editSetFor(member, grants) {
  return new Set(grants.some((g) => seatService.roleConsumesSeat(g.role)) ? [String(member.userId)] : []);
}

// ─── LIST MEMBERS ────────────────────────────────────────────────
// GET /api/organizations/:orgId/members
// Returns the org owner + all org members with roles.

const listMembers = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res);
    if (!result) return;
    const { org, callerRole, accessScope } = result;

    // Scoped members (agency clients / restricted staff) must not
    // enumerate the org roster — they only ever see their own membership.
    if (accessScope === 'assigned' && callerRole !== 'owner') {
      return res
        .status(403)
        .json({ error: 'You do not have access to the member list' });
    }

    // None of these needs the answer of another one, so they are read together.
    const withUsers = async () => {
      const rows = await OrgMember.find({ organizationId: org._id })
        .sort({ createdAt: 1 })
        .lean();
      // User info for each member
      const people = await User.find({ _id: { $in: rows.map((m) => m.userId) } })
        .select('email profile.name profile.picture')
        .lean();
      return [rows, people];
    };
    const liveGrants = async () => seatService.filterLiveGrants(
      org._id,
      await WorkspaceMember.find({ organizationId: org._id })
        .select('userId workspaceId role status')
        .lean()
    );
    const seatLimits = async () => {
      const { config } = await tierService.getOrgTierConfig(org._id);
      return [config, await effectiveMaxSeatsFor(org._id, config)];
    };
    const [[members, users], assignments, [config, effectiveMaxSeats], pendingInvites, owner] = await Promise.all([
      withUsers(),
      // Workspace assignments per member (for accessScope 'assigned' rows).
      // MEM-10: grants on a workspace that was deleted or moved out of this org
      // are stale. They grant nothing, so they are not listed or counted.
      liveGrants(),
      seatLimits(),
      // Pending invites (not yet accepted; expired ones are TTL-deleted).
      // sendFailed rows are listed (with a Resend action) but hold no seat.
      Invite.find({
        organizationId: org._id,
        expiresAt: { $gt: new Date() },
      })
        .select('email role accessScope workspaceIds expiresAt createdAt sendFailed lastSentAt')
        .sort({ createdAt: 1 })
        .lean(),
      User.findById(org.ownerId)
        .select('email profile.name profile.picture')
        .lean(),
    ]);
    const assignmentsByUser = {};
    const editGrantUserIds = new Set();
    for (const a of assignments) {
      const key = a.userId.toString();
      if (!assignmentsByUser[key]) assignmentsByUser[key] = [];
      assignmentsByUser[key].push({ workspaceId: a.workspaceId, role: a.role });
      // Same rule as seatService.getEditGrantUserIds (inactive grants edit nothing).
      if (a.status !== 'inactive' && seatService.roleConsumesSeat(a.role)) editGrantUserIds.add(key);
    }

    // ── Enforce seat-based locking based on current tier ──
    // Owner takes 1 seat (implicit, not in OrgMember)
    const memberSlots = effectiveMaxSeats != null ? Math.max(0, effectiveMaxSeats - 1) : null;
    const clientViewersCap = config?.clientViewers; // null/undefined = unlimited

    // Phase 9: lock excess per SEAT CLASS, oldest-first (members are createdAt-
    // asc), independently — editor seats against maxSeats, client viewers
    // against clientViewers. MEM-5 / BIL-3: the class is the member's EFFECTIVE
    // capability (seatService.memberConsumesSeat, the same rule as seat
    // counting): org role admin/editor, or an assigned member holding any
    // admin/editor workspace grant. A free client viewer never counts against an
    // editor seat, and an assigned workspace editor always does.
    const isViewer = (m) => !seatService.memberConsumesSeat(m, editGrantUserIds);
    const lockedIds = new Set();
    let seatIdx = 0;
    let viewerIdx = 0;
    for (const m of members) {
      if (isViewer(m)) {
        if (clientViewersCap != null && viewerIdx >= clientViewersCap) lockedIds.add(m._id.toString());
        viewerIdx++;
      } else {
        if (memberSlots != null && seatIdx >= memberSlots) lockedIds.add(m._id.toString());
        seatIdx++;
      }
    }

    const userMap = {};
    for (const u of users) {
      userMap[u._id.toString()] = u;
    }

    // Persist lock state to DB if it differs from computed state
    {
      const toLock = [];
      const toUnlock = [];
      for (const m of members) {
        const shouldLock = lockedIds.has(m._id.toString());
        if (shouldLock && !m.locked) toLock.push(m._id);
        if (!shouldLock && m.locked) toUnlock.push(m._id);
      }
      if (toLock.length > 0) {
        await OrgMember.updateMany({ _id: { $in: toLock } }, { $set: { locked: true } });
      }
      if (toUnlock.length > 0) {
        await OrgMember.updateMany({ _id: { $in: toUnlock } }, { $set: { locked: false } });
      }
    }

    const enriched = members.map((m) => {
      const u = userMap[m.userId.toString()];
      const locked = lockedIds.has(m._id.toString());
      const grants = assignmentsByUser[m.userId.toString()] || [];
      return {
        _id: m._id,
        userId: m.userId,
        // Prefer the live User.email — OrgMember.email is denormalized at
        // invite time and goes stale when the user later changes their
        // email via Profile settings.
        email: u?.email || m.email,
        name: u?.profile?.name || '',
        picture: u?.profile?.picture || '',
        role: m.role,
        status: m.status,
        locked,
        invitedAt: m.invitedAt,
        accessScope: m.accessScope || 'all',
        workspaceAssignments: grants,
        // WSP-8: a client's org row is floored to 'viewer'; this says what they are.
        isClient: isClientMember(m, grants),
        seatClass: isViewer(m) ? 'viewer' : 'seat',
      };
    });

    res.json({
      organization: { _id: org._id, name: org.name, slug: org.slug },
      invites: pendingInvites.map((i) => ({ ...i, sendFailed: Boolean(i.sendFailed) })),
      owner: {
        userId: org.ownerId,
        email: owner?.email || '',
        name: owner?.profile?.name || '',
        picture: owner?.profile?.picture || '',
        role: 'owner',
      },
      members: enriched,
    });
  } catch (error) {
    console.error('List org members error:', error);
    res.status(500).json({ error: 'Failed to list members' });
  }
};

// ─── INVITE MEMBER ───────────────────────────────────────────────
// POST /api/organizations/:orgId/members
// Body: { email, role, accessScope?, workspaceIds? }
//   accessScope 'all' (default): role applies org-wide.
//   accessScope 'assigned': access limited to workspaceIds (required);
//   role is applied per-workspace via WorkspaceMember rows, and may be
//   'client' (external client access — never valid org-wide).
//
// D17: every invite is a pending invite the person must accept, whether or
// not the address has an account. The answer is the same 201 { invite } shape
// for every address (no account-existence oracle, no name or picture). When the
// email could not be sent the invite is kept with sendFailed: true and the
// answer says so (emailSent: false, warning) instead of failing.

const ORG_WIDE_ROLES = ['admin', 'editor', 'viewer'];
const WORKSPACE_ROLES = ['admin', 'editor', 'viewer', 'client'];

const INVITE_EMAIL_FAILED_WARNING = 'The invite was saved but the email could not be sent. Use Resend to try again.';

/**
 * Validates that every id in workspaceIds is a workspace of this org.
 * Returns the workspace docs, or null after writing the error response.
 */
async function resolveOrgWorkspaces(res, orgId, workspaceIds) {
  if (!Array.isArray(workspaceIds) || workspaceIds.length === 0) {
    res.status(400).json({ error: 'workspaceIds is required for assigned access' });
    return null;
  }
  let workspaces;
  try {
    workspaces = await Workspace.find({
      _id: { $in: workspaceIds },
      organizationId: orgId,
    })
      .select('_id')
      .lean();
  } catch (err) {
    // ISO-19: a malformed id is a bad request, not a server error.
    if (err?.name === 'CastError') {
      res.status(400).json({ error: 'Invalid workspace id' });
      return null;
    }
    throw err;
  }
  if (workspaces.length !== new Set(workspaceIds.map(String)).size) {
    res.status(400).json({ error: 'One or more workspaces do not belong to this organization' });
    return null;
  }
  return workspaces;
}

function inviteBody(invite) {
  return {
    _id: invite._id,
    email: invite.email,
    role: invite.role,
    accessScope: invite.accessScope,
    workspaceIds: invite.workspaceIds,
    status: 'invited',
    expiresAt: invite.expiresAt,
    sendFailed: Boolean(invite.sendFailed),
    lastSentAt: invite.lastSentAt || null,
  };
}

/**
 * R2-6: the send failed while the earlier email's link still works, so the
 * service kept that invite exactly as it was (old token, old role, old
 * workspaces). Nothing was saved, so this is not a success: a 409 with its
 * own code. The members page shows `error` and leaves the row as it is.
 */
function inviteUnchangedBody(invite) {
  return {
    error: `The email could not be sent. The earlier ${invite.role} invite still works and was not changed. Try again in a moment.`,
    code: 'INVITE_EMAIL_FAILED_UNCHANGED',
    invite: inviteBody(invite),
    emailSent: false,
  };
}

function sendInviteResponse(res, status, invite) {
  if (invite.unchanged) return res.status(409).json(inviteUnchangedBody(invite));
  const emailSent = invite.emailSent !== false;
  return res.status(status).json({
    invite: inviteBody(invite),
    emailSent,
    ...(!emailSent && { code: 'INVITE_EMAIL_FAILED', warning: INVITE_EMAIL_FAILED_WARNING }),
  });
}

/**
 * ORG-2: while the owner's account is scheduled for deletion the org is about
 * to be torn down (or blocked from it, D19). New invites would only add people
 * to an org that is going away, so they wait until the deletion is canceled.
 * Returns true after writing the 409.
 */
async function rejectIfOwnerPendingDeletion(res, org) {
  const owner = await User.findById(org.ownerId).select('status').lean();
  if (owner?.status !== 'pending_deletion') return false;
  res.status(409).json({
    error: "The owner's account is scheduled for deletion. Invites are paused until the deletion is canceled.",
    code: 'OWNER_PENDING_DELETION',
  });
  return true;
}

function sendInviteError(res, err) {
  if (err instanceof inviteService.InviteError || (err && err.status && err.code)) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  return null;
}

const inviteMember = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    const { role, workspaceIds } = req.body || {};
    const accessScope = req.body?.accessScope === 'assigned' ? 'assigned' : 'all';
    const email = inviteService.normalizeEmail(req.body?.email);
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }
    if (!inviteService.isValidInviteEmail(email)) {
      return res.status(400).json({ error: 'Enter a single valid email address.', code: 'INVALID_EMAIL' });
    }

    const validRoles = accessScope === 'assigned' ? WORKSPACE_ROLES : ORG_WIDE_ROLES;
    if (!validRoles.includes(role)) {
      return res.status(400).json({ error: `Role must be one of: ${validRoles.join(', ')}` });
    }

    // Phase 10 — "Admin grants ≤ Editor": inviting an admin grants the admin role,
    // so it is Owner-only, same as changeRole. A non-owner admin may invite
    // editor/viewer/client but not another admin.
    if (callerRole !== 'owner' && role === 'admin') {
      return res.status(403).json({
        error: 'Only the organization owner can grant the admin role.',
        code: 'OWNER_ONLY',
      });
    }

    // MEM-16: re-inviting an address REPLACES its pending invite. A pending
    // admin invite is the owner's to manage, so a non-owner admin cannot
    // replace it (same rule as revoke and resend).
    if (callerRole !== 'owner' && (await Invite.exists({ organizationId: org._id, email, role: 'admin' }))) {
      return res.status(403).json({
        error: 'Only the organization owner can manage an admin invite.',
        code: 'OWNER_ONLY',
      });
    }

    let grantedWorkspaces = null;
    if (accessScope === 'assigned') {
      grantedWorkspaces = await resolveOrgWorkspaces(res, org._id, workspaceIds);
      if (!grantedWorkspaces) return;
    }

    // The owner and existing members are known to the inviter already (they
    // are on the roster), so these answers reveal nothing new.
    const targetUser = await User.findOne({ email });
    if (targetUser && targetUser._id.equals(org.ownerId)) {
      return res.status(400).json({ error: 'Cannot invite the organization owner' });
    }
    if (targetUser && (await OrgMember.exists({ organizationId: org._id, userId: targetUser._id }))) {
      return res.status(409).json({ error: 'This user is already a member' });
    }
    if (await rejectIfOwnerPendingDeletion(res, org)) return;

    // v4.1 seat model (Phase 9): an admin/editor invite consumes an EDITOR SEAT
    // (maxSeats + purchased extra); a viewer/client invite is a FREE CLIENT
    // VIEWER (clientViewers cap) and does NOT consume a seat. Counts include
    // delivered pending invites, minus the pending invite this one replaces
    // (MEM-12: re-inviting must not count the row it is about to refresh; one
    // invite per org + email, so the address identifies it).
    const capacity = await checkCapacityForRole(org._id, role, { excludeEmail: email });
    if (capacity) return res.status(capacity.status).json(capacity.body);

    const inviter = await User.findById(req.user.userId).select('profile.name email').lean();
    let invite;
    try {
      invite = await inviteService.createInvite({
        org,
        email,
        role,
        accessScope,
        workspaceIds: accessScope === 'assigned' ? grantedWorkspaces.map((ws) => ws._id) : [],
        invitedBy: req.user.userId,
        inviterName: inviter?.profile?.name || inviter?.email,
      });
    } catch (err) {
      if (sendInviteError(res, err)) return;
      throw err;
    }
    auditOrg(req, org, invite.replaced ? 'invite.resend' : 'invite.send', invite._id, {
      email: invite.email,
      // R2-6: an unchanged invite kept its earlier role, so record that one.
      role: invite.unchanged ? invite.role : role,
      accessScope: invite.unchanged ? invite.accessScope : accessScope,
      workspaceCount: (invite.workspaceIds || []).length,
      emailSent: invite.emailSent !== false,
      ...(invite.unchanged && { unchanged: true }),
    });
    return sendInviteResponse(res, 201, invite);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'An invite for this email is already being sent. Try again.' });
    }
    console.error('Invite org member error:', error);
    res.status(500).json({ error: 'Failed to invite member' });
  }
};

// ─── RESEND INVITE ───────────────────────────────────────────────
// POST /api/org/organizations/:orgId/invites/:inviteId/resend
// Rotates the token and emails a fresh link (D17 / MEM-12 / MEM-15). A
// delivered invite already holds its seat, so it is not re-checked. A
// sendFailed or expired invite holds nothing, so it must fit the cap first.

const resendInvite = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    if (!isObjectIdString(req.params.inviteId)) {
      return res.status(400).json({ error: 'Invalid inviteId' });
    }
    const invite = await Invite.findOne({ _id: req.params.inviteId, organizationId: org._id }).lean();
    if (!invite) {
      return res.status(404).json({ error: 'Invite not found' });
    }
    if (callerRole !== 'owner' && invite.role === 'admin') {
      return res.status(403).json({
        error: 'Only the organization owner can manage an admin invite.',
        code: 'OWNER_ONLY',
      });
    }
    if (await rejectIfOwnerPendingDeletion(res, org)) return;

    const holdsCapacity = !invite.sendFailed && new Date(invite.expiresAt) > new Date();
    if (!holdsCapacity) {
      const capacity = await checkCapacityForRole(org._id, invite.role, { excludeInviteId: invite._id });
      if (capacity) return res.status(capacity.status).json(capacity.body);
    }

    const inviter = await User.findById(req.user.userId).select('profile.name email').lean();
    let refreshed;
    try {
      refreshed = await inviteService.resendInvite(invite, {
        org,
        invitedBy: req.user.userId,
        inviterName: inviter?.profile?.name || inviter?.email,
      });
    } catch (err) {
      if (sendInviteError(res, err)) return;
      throw err;
    }
    auditOrg(req, org, 'invite.resend', invite._id, {
      email: invite.email,
      role: invite.role,
      emailSent: refreshed.emailSent !== false,
    });
    return sendInviteResponse(res, 200, refreshed);
  } catch (error) {
    console.error('Resend invite error:', error);
    res.status(500).json({ error: 'Failed to resend invite' });
  }
};

// ─── CHANGE ROLE ─────────────────────────────────────────────────
// PUT /api/organizations/:orgId/members/:memberId/role
// Body: { role }
//
// MEM-4 / BIL-3: for a workspace-scoped ('assigned') member the effective role
// lives on their WorkspaceMember grants, so the new role is written to EVERY
// grant they hold in this org (one role across their workspaces), and
// OrgMember.role follows it ('client' floors to 'viewer', as at invite). The
// role 'client' is accepted for assigned members only. The seat cap is checked
// whenever the change makes a free viewer able to edit.

const changeRole = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    const { memberId } = req.params;
    const { role } = req.body || {};

    const member = await OrgMember.findOne({
      _id: memberId,
      organizationId: org._id,
    });
    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }
    if (rejectLockedMember(res, member)) return;

    const scope = member.accessScope || 'all';
    const validRoles = scope === 'assigned' ? WORKSPACE_ROLES : ORG_WIDE_ROLES;
    if (!validRoles.includes(role)) {
      if (role === 'client') {
        return res.status(400).json({
          error: 'Client is a workspace role. Limit this member to specific workspaces first.',
          code: 'CLIENT_NEEDS_ASSIGNED_SCOPE',
        });
      }
      return res.status(400).json({ error: `Role must be one of: ${validRoles.join(', ')}` });
    }

    const grants = scope === 'assigned' ? await loadGrants(org._id, member.userId) : [];

    // Phase 10 — "Admin grants ≤ Editor": ADMIN management is Owner-only. A
    // non-owner admin may assign editor/viewer but must NOT grant the admin role
    // (privilege escalation) nor modify an existing admin (incl. demoting a peer
    // or the owner-appointed admin). Only the Owner administers admins. MEM-4: a
    // member holding a workspace-admin grant counts as an admin here too.
    if (callerRole !== 'owner' && (role === 'admin' || isAdminTarget(member, grants))) {
      return res.status(403).json({
        error: 'Only the organization owner can grant or modify the admin role.',
        code: 'OWNER_ONLY',
      });
    }

    // Phase 9: PROMOTING a free viewer/client to an editor seat consumes a seat —
    // enforce the same cap as invite, else the seat limit is trivially bypassed
    // (invite cheap as viewer → promote to editor for free). The current class
    // is the EFFECTIVE one (seatService.memberConsumesSeat), so an assigned
    // member who already edits through a grant is not re-checked.
    const wasSeat = seatService.memberConsumesSeat(member, editSetFor(member, grants));
    if (seatService.roleConsumesSeat(role) && !wasSeat && !member.locked) {
      const capacity = await checkCapacityForRole(org._id, role, {
        extraCopy: ' Purchase an extra seat or free one before promoting.',
      });
      if (capacity) return res.status(capacity.status).json(capacity.body);
    }

    if (scope === 'assigned' && grants.length > 0) {
      await WorkspaceMember.updateMany(
        { organizationId: org._id, userId: member.userId },
        { $set: { role } }
      );
    }

    member.role = role === 'client' ? 'viewer' : role;
    await member.save();

    auditOrg(req, org, 'member.change_role', member.userId, { email: member.email, role, accessScope: scope });
    res.json({
      member: {
        _id: member._id,
        userId: member.userId,
        role: member.role,
        accessScope: scope,
        ...(scope === 'assigned' && {
          workspaceRole: role,
          isClient: role === 'client' && grants.length > 0,
          workspaceAssignments: grants.map((g) => ({ workspaceId: g.workspaceId, role })),
        }),
      },
    });
  } catch (error) {
    console.error('Change role error:', error);
    res.status(500).json({ error: 'Failed to change role' });
  }
};

// ─── REMOVE MEMBER ───────────────────────────────────────────────
// DELETE /api/organizations/:orgId/members/:memberId

const removeMember = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    const { memberId } = req.params;

    const member = await OrgMember.findOne({
      _id: memberId,
      organizationId: org._id,
    });
    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }

    // Phase 10 — "only the Owner administers admins": removing an admin is a
    // strictly-more-destructive form of modifying one, so a non-owner admin may
    // not remove an admin peer (mirrors the changeRole guard). MEM-4: holders of
    // a workspace-admin grant count as admins.
    const grants =
      callerRole !== 'owner' && member.role !== 'admin' && (member.accessScope || 'all') === 'assigned'
        ? await loadGrants(org._id, member.userId)
        : [];
    if (callerRole !== 'owner' && isAdminTarget(member, grants)) {
      return res.status(403).json({
        error: 'Only the organization owner can remove an admin.',
        code: 'OWNER_ONLY',
      });
    }

    await member.deleteOne();

    // Remove any per-workspace grants along with the membership
    await WorkspaceMember.deleteMany({
      organizationId: org._id,
      userId: member.userId,
    });

    auditOrg(req, org, 'member.remove', member.userId, { email: member.email });
    // CRT-3: tell the owner when the removed person connected GSC / GA4 / Bing.
    connectorDeparture.noticeConnectorDeparture({
      organizationId: org._id,
      userId: member.userId,
      email: member.email,
      reason: 'removed',
      actorId: req.user.userId,
    });
    res.json({ message: 'Member removed' });
  } catch (error) {
    console.error('Remove org member error:', error);
    res.status(500).json({ error: 'Failed to remove member' });
  }
};

// ─── REVOKE INVITE ───────────────────────────────────────────────
// DELETE /api/org/organizations/:orgId/invites/:inviteId

const revokeInvite = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    if (!isObjectIdString(req.params.inviteId)) {
      return res.status(400).json({ error: 'Invalid inviteId' });
    }

    // Only the owner administers admins: that includes a pending admin invite.
    const filter = { _id: req.params.inviteId, organizationId: org._id };
    if (callerRole !== 'owner') filter.role = { $ne: 'admin' };
    const invite = await Invite.findOneAndDelete(filter);
    if (!invite) {
      if (callerRole !== 'owner' && (await Invite.exists({ _id: req.params.inviteId, organizationId: org._id }))) {
        return res.status(403).json({
          error: 'Only the organization owner can manage an admin invite.',
          code: 'OWNER_ONLY',
        });
      }
      return res.status(404).json({ error: 'Invite not found' });
    }

    auditOrg(req, org, 'invite.revoke', invite._id, { email: invite.email });
    res.json({ message: 'Invite revoked' });
  } catch (error) {
    console.error('Revoke invite error:', error);
    res.status(500).json({ error: 'Failed to revoke invite' });
  }
};

// ─── Assignment helpers (shared by scope + workspaces) ──────────

/**
 * Validates an assignments body. Returns the de-duplicated list, or null after
 * writing a 400. Ids must be ObjectIds (ISO-19) and roles workspace roles.
 */
function parseAssignments(res, assignments) {
  if (!Array.isArray(assignments)) {
    res.status(400).json({ error: 'assignments must be an array' });
    return null;
  }
  const byWorkspace = new Map();
  for (const a of assignments) {
    if (!a?.workspaceId || !WORKSPACE_ROLES.includes(a.role)) {
      res.status(400).json({
        error: `Each assignment needs a workspaceId and a role (one of: ${WORKSPACE_ROLES.join(', ')})`,
      });
      return null;
    }
    byWorkspace.set(String(a.workspaceId), { workspaceId: String(a.workspaceId), role: a.role });
  }
  return [...byWorkspace.values()];
}

/**
 * WSP-8: a client stays a client. Mixing 'client' with team roles is refused,
 * and turning a client into a team member needs an explicit convertClient.
 * Returns true after writing the error response.
 */
function rejectClientMix(res, currentGrants, member, list, convertClient) {
  const hasClient = list.some((a) => a.role === 'client');
  const hasTeam = list.some((a) => a.role !== 'client');
  if (hasClient && hasTeam) {
    res.status(400).json({
      error: 'A client cannot also have a team role. Give every workspace the Client role, or make them a team member.',
      code: 'MIXED_CLIENT_ROLES',
    });
    return true;
  }
  if (hasTeam && isClientMember(member, currentGrants) && convertClient !== true) {
    res.status(409).json({
      error: 'This member is a client. Confirm to make them a team member.',
      code: 'CLIENT_ROLE_CHANGE',
    });
    return true;
  }
  return false;
}

/** Replace-all write of the member's grants (upsert the list, remove the rest). */
async function writeAssignments(org, member, list, invitedBy) {
  const keepIds = list.map((a) => a.workspaceId);
  await WorkspaceMember.deleteMany({
    organizationId: org._id,
    userId: member.userId,
    workspaceId: { $nin: keepIds },
  });
  for (const a of list) {
    await WorkspaceMember.updateOne(
      { workspaceId: a.workspaceId, userId: member.userId },
      {
        $set: { role: a.role, status: 'active' },
        $setOnInsert: {
          organizationId: org._id,
          email: member.email,
          invitedBy,
        },
      },
      { upsert: true }
    );
  }
}

// ─── UPDATE MEMBER SCOPE ─────────────────────────────────────────
// PUT /api/organizations/:orgId/members/:memberId/scope
// Body: { accessScope: 'all' | 'assigned', assignments?, convertClient? }
// Switching to 'all' keeps any WorkspaceMember rows (inert but preserved,
// so switching back restores the previous assignments).
//
// MEM-5: switching to 'assigned' activates the member's grants, so it is seat
// checked when that makes a free viewer able to edit. `assignments` (optional,
// with 'assigned') sets the grants in the SAME request, so a seat refusal
// cannot leave the scope flipped without its grants (the old two-request save).
// WSP-8: a member holding a 'client' grant cannot become org-wide without
// convertClient: true (409 CLIENT_SCOPE).

const updateMemberScope = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    const { memberId } = req.params;
    const { accessScope, assignments, convertClient } = req.body || {};
    if (!['all', 'assigned'].includes(accessScope)) {
      return res.status(400).json({ error: "accessScope must be 'all' or 'assigned'" });
    }
    if (assignments !== undefined && accessScope !== 'assigned') {
      return res.status(400).json({ error: "assignments can only be sent with accessScope 'assigned'" });
    }
    let list = null;
    if (assignments !== undefined) {
      list = parseAssignments(res, assignments);
      if (!list) return;
    }

    const member = await OrgMember.findOne({ _id: memberId, organizationId: org._id });
    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }
    if (rejectLockedMember(res, member)) return;
    if (callerRole !== 'owner' && member.role === 'admin') {
      return res.status(403).json({
        error: 'Only the organization owner can change an admin\'s access scope.',
        code: 'OWNER_ONLY',
      });
    }
    const grants = await loadGrants(org._id, member.userId);

    // Phase 10 — "only the Owner administers admins": re-scoping an admin is
    // modifying an admin. Critically, flipping an assigned admin to 'all' would
    // undo the assigned-admin isolation guard — so it is Owner-only.
    if (callerRole !== 'owner' && (isAdminTarget(member, grants) || (list || []).some((a) => a.role === 'admin'))) {
      return res.status(403).json({
        error: 'Only the organization owner can change an admin\'s access scope.',
        code: 'OWNER_ONLY',
      });
    }

    if (accessScope === 'all' && grants.some((g) => g.role === 'client') && convertClient !== true) {
      return res.status(409).json({
        error: 'This member is a client. Clients see only the workspaces you give them. Confirm to make them a team member with access to every workspace.',
        code: 'CLIENT_SCOPE',
      });
    }

    let syncedRole = member.role;
    if (accessScope === 'assigned') {
      if (list && list.length > 0) {
        const valid = await resolveOrgWorkspaces(res, org._id, list.map((a) => a.workspaceId));
        if (!valid) return;
      }
      if (list && rejectClientMix(res, grants, member, list, convertClient)) return;

      const effective = list || grants;
      const grantsEdit = effective.some((a) => seatService.roleConsumesSeat(a.role));
      const wasSeat = seatService.memberConsumesSeat(member, editSetFor(member, grants));
      const willBeSeat = seatService.roleConsumesSeat(member.role) || grantsEdit;
      if (willBeSeat && !wasSeat && !member.locked) {
        const capacity = await checkCapacityForRole(org._id, 'editor', {
          extraCopy: ' Purchase an extra seat or free one first.',
        });
        if (capacity) return res.status(capacity.status).json(capacity.body);
      }
      // Keep OrgMember.role on the member's seat class (see setMemberWorkspaces).
      if (grantsEdit && !seatService.roleConsumesSeat(member.role)) syncedRole = 'editor';
      else if (list && !grantsEdit && seatService.roleConsumesSeat(member.role)) syncedRole = 'viewer';

      if (list) await writeAssignments(org, member, list, req.user.userId);
    }

    member.accessScope = accessScope;
    if (syncedRole !== member.role) member.role = syncedRole;
    await member.save();

    auditOrg(req, org, 'member.change_scope', member.userId, {
      email: member.email,
      accessScope,
      ...(list && { workspaceCount: list.length }),
      ...(accessScope === 'all' && convertClient === true && { convertedClient: true }),
    });
    res.json({
      member: {
        _id: member._id,
        userId: member.userId,
        role: member.role,
        accessScope,
        ...(list && { workspaceAssignments: list }),
      },
    });
  } catch (error) {
    console.error('Update member scope error:', error);
    res.status(500).json({ error: 'Failed to update member scope' });
  }
};

// ─── SET MEMBER WORKSPACES ───────────────────────────────────────
// PUT /api/organizations/:orgId/members/:memberId/workspaces
// Body: { assignments: [{ workspaceId, role }], convertClient? }
// Replace-all semantics: grants not in the list are removed.

const setMemberWorkspaces = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole } = result;

    const { memberId } = req.params;
    const { convertClient } = req.body || {};
    // Phase 10 — "Admin grants ≤ Editor" at workspace scope too: a per-workspace
    // 'admin' grant makes the member resolve as workspaceRole 'admin' there
    // (unlocking admin-tier actions), so granting it is Owner-only — mirrors the
    // changeRole/inviteMember guard, which would otherwise be bypassable here.
    if (callerRole !== 'owner' && Array.isArray(req.body?.assignments) && req.body.assignments.some((a) => a?.role === 'admin')) {
      return res.status(403).json({
        error: 'Only the organization owner can grant the admin role.',
        code: 'OWNER_ONLY',
      });
    }
    const list = parseAssignments(res, req.body?.assignments);
    if (!list) return;

    const member = await OrgMember.findOne({ _id: memberId, organizationId: org._id });
    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }
    if (rejectLockedMember(res, member)) return;
    const grants = callerRole !== 'owner' && member.role === 'admin' ? [] : await loadGrants(org._id, member.userId);

    // Phase 10 — "only the Owner administers admins": setting an admin's workspace
    // grants IS modifying an admin. Without this, a non-owner admin could pass an
    // empty/viewer-only assignment list for an assigned-scope admin target — the
    // guard above only inspects the assignments, not the target — and the seat sync
    // below would demote OrgMember.role admin→viewer while deleteMany strips every
    // grant, locking the admin peer out. Owner-only, mirroring the sibling handlers.
    // MEM-4: a holder of an owner-granted workspace-admin grant is an admin too.
    if (callerRole !== 'owner' && isAdminTarget(member, grants)) {
      return res.status(403).json({
        error: 'Only the organization owner can change an admin\'s workspace assignments.',
        code: 'OWNER_ONLY',
      });
    }

    if (list.length > 0) {
      const valid = await resolveOrgWorkspaces(
        res,
        org._id,
        list.map((a) => a.workspaceId)
      );
      if (!valid) return;
    }

    if (rejectClientMix(res, grants, member, list, convertClient)) return;

    // Phase 9: an assigned member's SEAT CLASS follows their workspace grants —
    // any admin/editor grant makes them edit-capable (an editor seat); all
    // view-only grants (viewer/client) keep them a free client viewer. Keep
    // OrgMember.role in sync so seat counting stays accurate, and enforce the
    // seat cap when this PROMOTES a free member into a seat — otherwise the seat
    // limit is bypassable by assigning a cheap viewer an editor workspace role.
    // Grants of an 'all'-scope member are inert (seatService ignores them); the
    // check runs when updateMemberScope activates them.
    let syncedRole = member.role;
    if ((member.accessScope || 'all') === 'assigned') {
      const grantsEdit = list.some((a) => seatService.roleConsumesSeat(a.role));
      const wasSeat = seatService.memberConsumesSeat(member, editSetFor(member, grants));
      if (grantsEdit && !wasSeat) {
        if (!member.locked) {
          const capacity = await checkCapacityForRole(org._id, 'editor', {
            extraCopy: ' Purchase an extra seat or free one first.',
          });
          if (capacity) return res.status(capacity.status).json(capacity.body);
        }
      }
      if (grantsEdit && !seatService.roleConsumesSeat(member.role)) {
        syncedRole = 'editor';
      } else if (!grantsEdit && seatService.roleConsumesSeat(member.role)) {
        syncedRole = 'viewer'; // no longer edit-capable → frees the seat
      }
    }

    await writeAssignments(org, member, list, req.user.userId);

    // Persist the synced seat class (see above) so OrgMember.role tracks the
    // member's effective edit capability for seat counting.
    if (syncedRole !== member.role) {
      member.role = syncedRole;
      await member.save();
    }

    auditOrg(req, org, 'member.set_workspaces', member.userId, {
      email: member.email,
      workspaceCount: list.length,
    });
    res.json({
      member: {
        _id: member._id,
        userId: member.userId,
        role: member.role,
        accessScope: member.accessScope || 'all',
        workspaceAssignments: list,
        isClient: (member.accessScope || 'all') === 'assigned' && list.length > 0 && list.every((a) => a.role === 'client'),
      },
    });
  } catch (error) {
    console.error('Set member workspaces error:', error);
    res.status(500).json({ error: 'Failed to update workspace assignments' });
  }
};

// ─── AUDIT LOG ───────────────────────────────────────────────────
// GET /api/org/organizations/:orgId/audit-log
//   ?limit=&before=&beforeId=&action=&workspaceId=
// Owner or org-wide admin only — scoped ('assigned') members must not
// see other clients' activity. Cursor pagination via (before, beforeId)
// from the last entry of the previous page; _id breaks same-millisecond
// ties so no entry is ever skipped. `action` without a dot filters by
// resource ('member' → all member.*), with a dot matches exactly.

const listAuditLog = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole, accessScope } = result;

    // Same isolation rule as listMembers: assigned-scope members —
    // even admins — must not read org-wide data across client workspaces.
    if (accessScope === 'assigned' && callerRole !== 'owner') {
      return res
        .status(403)
        .json({ error: 'You do not have access to the activity log' });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);

    const filter = { organizationId: org._id };

    // Cursor: strictly-older createdAt, OR same createdAt with smaller _id
    if (req.query.before) {
      const before = new Date(req.query.before);
      if (!Number.isNaN(before.getTime())) {
        const beforeId = req.query.beforeId;
        if (beforeId && mongoose.Types.ObjectId.isValid(String(beforeId))) {
          filter.$or = [
            { createdAt: { $lt: before } },
            { createdAt: before, _id: { $lt: new mongoose.Types.ObjectId(String(beforeId)) } },
          ];
        } else {
          filter.createdAt = { $lt: before };
        }
      }
    }

    if (req.query.action) {
      const action = String(req.query.action);
      if (action.includes('.')) {
        filter.action = action; // exact match, e.g. 'member.add'
      } else {
        // Category filter — every entry's resource equals its action prefix
        filter.resource = action;
      }
    }

    if (req.query.workspaceId) {
      const wsId = String(req.query.workspaceId);
      if (!mongoose.Types.ObjectId.isValid(wsId)) {
        return res.status(400).json({ error: 'Invalid workspaceId' });
      }
      filter.workspaceId = wsId;
    }

    // Fetch one extra to compute hasMore without a count query
    const entries = await AuditLog.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = entries.length > limit;
    if (hasMore) entries.pop();

    res.json({ entries, hasMore });
  } catch (error) {
    console.error('List audit log error:', error);
    res.status(500).json({ error: 'Failed to load activity' });
  }
};

// ─── LIST ROLES ──────────────────────────────────────────────────
// GET /api/org/roles — returns available roles for assignment

const listRoles = async (req, res) => {
  try {
    const roles = await Role.find({ isSystem: true })
      .sort({ level: 1 })
      .select('name displayName description level')
      .lean();
    // Exclude 'owner' — it's implicit, not assignable
    res.json({ roles: roles.filter((r) => r.name !== 'owner') });
  } catch (error) {
    console.error('List roles error:', error);
    res.status(500).json({ error: 'Failed to list roles' });
  }
};

// ─── LIST FEATURE FLAGS ─────────────────────────────────────────
// GET /api/org/feature-flags — returns enabled flags for frontend
//
// Pricing launch S1: `implemented` here means "usable now" = built in code
// AND its platform setup is ready (featureReadiness), so an older frontend
// keeps hiding a feature that is not set up. Two extra fields:
//   ready         env + dependencies are in place
//   setupPending  built and switched on in code, waiting for platform setup
//                 (the settings pages show a "not set up yet" state for it)
// Missing env NAMES are never sent here (admin board only).

async function shapeFeatureFlags(flags, { readinessFn = featureReadiness.readiness } = {}) {
  return Promise.all(
    flags.map(async (f) => {
      let ready = true;
      if (f.implemented && featureReadiness.hasRequirements(f.key)) {
        try {
          ready = (await readinessFn(f.key)).ready;
        } catch {
          ready = false; // fail closed on an entry surface
        }
      }
      return {
        ...f,
        implemented: Boolean(f.implemented) && ready,
        ready,
        setupPending: Boolean(f.implemented) && !ready,
      };
    })
  );
}

const listFeatureFlags = async (req, res) => {
  try {
    const raw = await FeatureFlag.find({ enabled: true })
      .select('key displayName description implemented conditions')
      .lean();
    const flags = await shapeFeatureFlags(raw);
    res.json({ flags });
  } catch (error) {
    console.error('List feature flags error:', error);
    res.status(500).json({ error: 'Failed to list feature flags' });
  }
};

// ─── TRANSFER OWNERSHIP ─────────────────────────────────────────
// POST /api/organizations/:orgId/transfer-ownership
// Body: { newOwnerMemberId }
// Only the current owner can transfer ownership (denyImpersonation on the route).
//
// D18 (wl-fix SPEC):
//  - the successor must be an active, unlocked member whose account is active;
//  - one transaction (plus an org lock against double submits): conditional
//    Organization.ownerId swap, the successor's OrgMember row and grants
//    removed (the owner is implicit), every OrgMember.ownerId re-pointed, the
//    old owner re-added as admin with accessScope 'all' (a seat) or as viewer
//    when no seat is free, Subscription.userId moved to the new owner;
//  - billing stays on the org's Stripe customer: its email and name move to the
//    new owner (best effort, logged), Subscription.billingContactChangedAt
//    drives the one-time "Billing contact changed" notice;
//  - audit event, email to both people.
// `selfRole` from older clients is ignored: D18 fixes the old owner's role.

class TransferConflict extends Error {
  constructor() {
    super('Ownership changed while this request ran. Reload and try again.');
    this.code = 'TRANSFER_CONFLICT';
  }
}

// D18c (C11 style body).
const CONNECT_LINKED_BODY = Object.freeze({
  error: 'Disconnect Stripe in Client billing before transferring ownership.',
  code: 'CONNECT_LINKED',
});

class ConnectLinked extends Error {
  constructor() {
    super(CONNECT_LINKED_BODY.error);
    this.code = 'CONNECT_LINKED';
  }
}

function oneLine(s) {
  return String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
}

/** R2-5: a duplicate key on the Organization { ownerId, name } unique index. */
function isOrgNameTaken(error) {
  if (error?.code !== 11000) return false;
  if (error.keyPattern && typeof error.keyPattern === 'object') {
    return 'name' in error.keyPattern && 'ownerId' in error.keyPattern;
  }
  return /ownerId_1_name_1/.test(String(error.message || ''));
}

async function runTransferWrites({ org, callerId, successor, oldOwnerEmail, oldOwnerRole, oldOwnerLocked }) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // D18c: `stripeConnectAccountId: null` also matches a missing field, so a
      // Connect link made after the pre-check stops the swap here.
      // D18e / R2-4: a transferred personal org becomes a regular org in the
      // same write. The new owner keeps exactly one personal org, and this one
      // follows the normal rules (deletable, erasable).
      const moved = await Organization.updateOne(
        { _id: org._id, ownerId: callerId, stripeConnectAccountId: null },
        { $set: { ownerId: successor.userId, isPersonal: false } },
        { session }
      );
      if (!moved?.matchedCount) {
        const now = await Organization.findById(org._id).select('ownerId stripeConnectAccountId').session(session).lean();
        if (now?.stripeConnectAccountId && String(now.ownerId) === String(callerId)) throw new ConnectLinked();
        throw new TransferConflict();
      }

      const removed = await OrgMember.deleteOne(
        { _id: successor._id, organizationId: org._id, status: 'active', locked: { $ne: true } },
        { session }
      );
      if (!removed?.deletedCount) throw new TransferConflict();

      // The owner needs no grants; leftovers would resurface on a later transfer.
      await WorkspaceMember.deleteMany({ organizationId: org._id, userId: successor.userId }, { session });

      // OrgMember.ownerId is denormalized from Organization.ownerId.
      await OrgMember.updateMany({ organizationId: org._id }, { $set: { ownerId: successor.userId } }, { session });

      await OrgMember.updateOne(
        { organizationId: org._id, userId: callerId },
        {
          $set: {
            ownerId: successor.userId,
            email: oldOwnerEmail,
            role: oldOwnerRole,
            accessScope: 'all',
            status: 'active',
            locked: oldOwnerLocked,
          },
          $setOnInsert: { invitedAt: new Date() },
        },
        { upsert: true, session }
      );

      // D18d: billingContactChangedAt drives the one-time "Billing contact
      // changed" notice on the new owner's billing page (BE-BIL exposes it as
      // billingContactChanged until POST /api/billing/billing-contact-notice/seen).
      // A previous dismissal is cleared so a second transfer shows it again.
      await Subscription.updateMany(
        { organizationId: org._id },
        { $set: { userId: successor.userId, billingContactChangedAt: new Date(), billingContactNoticeSeenAt: null } },
        { session }
      );
    });
  } finally {
    await session.endSession();
  }
}

/** Best effort: the org's Stripe customer now names the new owner. */
async function handOverStripeCustomer(org, newOwner) {
  try {
    const stripeService = require('../services/stripeService');
    if (!stripeService.isConfigured()) return { updated: false, reason: 'stripe_not_configured' };
    const sub = await Subscription.findOne({ organizationId: org._id }).select('stripeCustomerId').lean();
    const customerId = sub?.stripeCustomerId || org.stripeCustomerId;
    if (!customerId) return { updated: false, reason: 'no_customer' };
    await stripeService.stripe.customers.update(customerId, {
      email: newOwner.email,
      name: `${org.name} (${newOwner.profile?.name || newOwner.email})`,
      metadata: { organizationId: String(org._id), userId: String(newOwner._id) },
    });
    return { updated: true };
  } catch (err) {
    console.error(`[transfer] Stripe customer update failed for org ${org._id}:`, err.message);
    return { updated: false, reason: 'stripe_error' };
  }
}

/** Best effort emails to both people (platform sender: this is about the account owner's plan). */
async function sendTransferEmails(org, oldOwner, newOwner, oldOwnerRole) {
  const { sendEmail } = require('../utils/emailService');
  const { htmlEscape } = require('../utils/htmlEscape');
  let baseUrl = '';
  try {
    baseUrl = await require('../services/domainService').resolveBaseUrl(org._id);
  } catch {
    baseUrl = '';
  }
  const orgName = htmlEscape(org.name);
  const oldName = htmlEscape(oldOwner?.profile?.name || oldOwner?.email || 'The previous owner');
  const newName = htmlEscape(newOwner.profile?.name || newOwner.email);
  const billingUrl = baseUrl ? htmlEscape(`${baseUrl}/settings/billing`) : '';
  const wrap = (inner) => `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">${inner}</div>`;

  const sends = [];
  if (newOwner.email) {
    sends.push(
      sendEmail({
        to: newOwner.email,
        subject: oneLine(`You now own ${org.name}`),
        html: wrap(`
          <h2 style="color: #111; margin-bottom: 16px;">You are the new owner</h2>
          <p style="color: #555;">${oldName} made you the owner of ${orgName}.</p>
          <p style="color: #555; margin-top: 16px;">You now manage members, settings and billing. The plan keeps the payment method on file. Check it on the billing page.</p>
          ${billingUrl ? `<a href="${billingUrl}" style="display: inline-block; margin-top: 16px; padding: 14px 32px; background-color: #111; color: white; text-decoration: none; border-radius: 12px; font-weight: bold; font-size: 14px;">Open billing</a>` : ''}
        `),
      })
    );
  }
  if (oldOwner?.email) {
    sends.push(
      sendEmail({
        to: oldOwner.email,
        subject: oneLine(`You transferred ${org.name}`),
        html: wrap(`
          <h2 style="color: #111; margin-bottom: 16px;">Ownership transferred</h2>
          <p style="color: #555;">${newName} is now the owner of ${orgName}.</p>
          <p style="color: #555; margin-top: 16px;">You stay in the organization as ${oldOwnerRole === 'admin' ? 'an admin' : 'a viewer'}. Billing is now managed by the new owner.</p>
          <p style="color: #555; margin-top: 16px;">If you did not do this, contact the new owner right away.</p>
        `),
      })
    );
  }
  const results = await Promise.allSettled(sends);
  for (const r of results) {
    if (r.status === 'rejected') console.error('[transfer] notice email failed:', r.reason?.message);
  }
}

const transferOwnership = async (req, res) => {
  try {
    const { orgId } = req.params;
    const { newOwnerMemberId } = req.body || {};

    if (isOutsideTenant(req, orgId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    // ISO-19: a malformed id is a 400, not a CastError 500.
    if (!isObjectIdString(newOwnerMemberId)) {
      return res.status(400).json({ error: 'Choose a member to make the new owner.', code: 'INVALID_MEMBER' });
    }

    const org = await Organization.findById(orgId).lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    // Only current owner can transfer
    if (!org.ownerId.equals(req.user.userId)) {
      return res.status(403).json({ error: 'Only the owner can transfer ownership' });
    }

    const callerId = org.ownerId;
    const oldOwner = await User.findById(callerId).select('email status profile.name').lean();
    // ORG-3: a pending account deletion is resolved through the owner. Moving
    // the org away mid-deletion strands it, so cancel the deletion first.
    if (oldOwner?.status === 'pending_deletion') {
      return res.status(409).json({
        error: 'Your account is scheduled for deletion. Cancel the deletion before you transfer ownership.',
        code: 'OWNER_PENDING_DELETION',
      });
    }

    // Find the successor member: active, unlocked, active account.
    const successor = await OrgMember.findOne({ _id: newOwnerMemberId, organizationId: org._id }).lean();
    if (!successor) return res.status(404).json({ error: 'Successor member not found' });
    if (successor.status !== 'active' || successor.locked) {
      return res.status(400).json({
        error: 'The new owner must be an active member of this organization.',
        code: 'SUCCESSOR_NOT_ACTIVE',
      });
    }
    const successorUser = await User.findById(successor.userId).select('email status profile.name').lean();
    if (!successorUser || successorUser.status !== 'active') {
      return res.status(400).json({
        error: 'The new owner must have an active account.',
        code: 'SUCCESSOR_NOT_ACTIVE',
      });
    }

    // D18b: maxOrganizationsPerUser limits CREATING orgs only. Receiving
    // ownership by transfer is never refused because the successor already
    // owns an org (most accounts own a personal org).

    // D18c: a linked Stripe Connect account belongs to the current owner's
    // Stripe identity. It must be disconnected before the org changes hands.
    // (Re-checked inside the transaction so a link made meanwhile also stops it.)
    if (org.stripeConnectAccountId) {
      return res.status(409).json(CONNECT_LINKED_BODY);
    }

    // D18: the old owner becomes an admin (a seat) when a seat is free after
    // the swap, else a viewer. The successor leaves their class and takes the
    // owner's implicit seat. Over the viewer cap too: the row starts locked.
    const { config } = await tierService.getOrgTierConfig(org._id);
    const effectiveMaxSeats = await effectiveMaxSeatsFor(org._id, config);
    const { seatsUsed, viewersUsed } = await seatService.getSeatUsage(org._id);
    const successorGrants =
      (successor.accessScope || 'all') === 'assigned' ? await loadGrants(org._id, successor.userId) : [];
    const successorIsSeat = seatService.memberConsumesSeat(successor, editSetFor(successor, successorGrants));
    let oldOwnerRole = 'admin';
    let oldOwnerLocked = false;
    if (effectiveMaxSeats != null && seatsUsed - (successorIsSeat ? 1 : 0) + 1 > effectiveMaxSeats) {
      oldOwnerRole = 'viewer';
      const viewersAfter = viewersUsed - (successorIsSeat ? 0 : 1) + 1;
      if (config?.clientViewers != null && viewersAfter > config.clientViewers) oldOwnerLocked = true;
    }

    const { withLock } = require('../services/orgLock');
    await withLock(
      `org-transfer:${org._id}`,
      () =>
        runTransferWrites({
          org,
          callerId,
          successor,
          oldOwnerEmail: oldOwner?.email || '',
          oldOwnerRole,
          oldOwnerLocked,
        }),
      { ttlMs: 30000, waitMs: 5000 }
    );

    const stripe = await handOverStripeCustomer(org, successorUser);
    auditOrg(req, org, 'org.transfer_ownership', successor.userId, {
      newOwnerEmail: successorUser.email,
      oldOwnerRole,
      oldOwnerLocked,
      stripeCustomerUpdated: stripe.updated,
    });
    sendTransferEmails(org, oldOwner, successorUser, oldOwnerRole).catch((err) =>
      console.error('[transfer] notice emails failed:', err.message)
    );

    res.json({
      message: 'Ownership transferred successfully',
      newOwner: { userId: successor.userId, email: successorUser.email },
      oldOwnerRole,
      oldOwnerLocked,
    });
  } catch (error) {
    if (error?.code === 'CONNECT_LINKED') {
      return res.status(409).json({ ...CONNECT_LINKED_BODY });
    }
    if (error?.code === 'TRANSFER_CONFLICT' || error?.code === 'LOCK_BUSY') {
      return res.status(409).json({
        error: 'Ownership changed while this request ran. Reload and try again.',
        code: 'TRANSFER_CONFLICT',
      });
    }
    // R2-5: Organization has a unique { ownerId, name } index, so the swap
    // fails when the new owner already owns an org with this exact name. The
    // transaction rolled back, so nothing changed.
    if (isOrgNameTaken(error)) {
      return res.status(409).json({
        error: 'The new owner already has an organization with this name. Rename this organization first, then try again.',
        code: 'ORG_NAME_TAKEN',
      });
    }
    console.error('Transfer ownership error:', error);
    res.status(500).json({ error: 'Failed to transfer ownership' });
  }
};

// ─── LEAVE ORGANIZATION ─────────────────────────────────────
// POST /api/organizations/:orgId/leave (denyImpersonation on the route)
// Any member may leave, locked or not. The owner must transfer first.

const leaveOrganization = async (req, res) => {
  try {
    const { orgId } = req.params;
    if (isOutsideTenant(req, orgId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    const org = await Organization.findById(orgId).lean();
    if (!org) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    // Owner cannot leave — must transfer ownership first
    if (org.ownerId.equals(req.user.userId)) {
      return res.status(400).json({
        error: 'As the owner, you must transfer ownership before leaving the organization.',
        code: 'OWNER_CANNOT_LEAVE',
      });
    }

    const membership = await OrgMember.findOne({
      organizationId: org._id,
      userId: req.user.userId,
    });
    if (!membership) {
      return res.status(404).json({ error: 'You are not a member of this organization' });
    }

    await OrgMember.findByIdAndDelete(membership._id);
    await WorkspaceMember.deleteMany({
      organizationId: org._id,
      userId: req.user.userId,
    });
    auditOrg(req, org, 'member.leave', req.user.userId, { email: membership.email });
    // CRT-3: tell the owner when the person leaving connected GSC / GA4 / Bing.
    connectorDeparture.noticeConnectorDeparture({
      organizationId: org._id,
      userId: membership.userId,
      email: membership.email,
      reason: 'left',
      actorId: req.user.userId,
    });
    res.json({ message: 'You have left the organization' });
  } catch (error) {
    console.error('Leave organization error:', error);
    res.status(500).json({ error: 'Failed to leave organization' });
  }
};

module.exports = {
  resolveOrgWithAccess,
  listMembers,
  inviteMember,
  resendInvite,
  changeRole,
  removeMember,
  revokeInvite,
  updateMemberScope,
  setMemberWorkspaces,
  listAuditLog,
  listRoles,
  listFeatureFlags,
  shapeFeatureFlags,
  transferOwnership,
  leaveOrganization,
  // R2-7: inviteService.acceptInvite re-checks capacity for a sendFailed invite.
  checkCapacityForRole,
};
