/**
 * seatService — the v4.1 seat model (Phase 9).
 *
 * Two distinct membership classes, counted against two distinct tier limits.
 * The split is by ROLE (who can edit), per GEO-PRICING-v4 Table 1 ("Editor
 * seats · free client viewers") and the note that the `client` Viewer role is
 * what counts against the client-viewer allowance:
 *  - EDITOR SEAT (maxSeats, billable, +$10 extra on Pro/Agency): a member who can
 *    EDIT — role admin or editor, whether org-wide (accessScope 'all') or scoped
 *    to specific workspaces (accessScope 'assigned'). The owner is always exactly
 *    one seat (implicit, not an OrgMember row).
 *  - CLIENT VIEWER (clientViewers: 0/3/10/∞, FREE): a read-only member — role
 *    viewer or client (a white-label external client's org row is floored to
 *    'viewer'). A client viewer does NOT consume an editor seat.
 *
 * Counting by role (not accessScope) is deliberate: an accessScope-based split
 * would let an `assigned` member with a workspace-EDITOR role edit content while
 * counting as a free viewer — an editor-seat bypass. `EDITOR_ROLES` = the seat
 * bucket; everything else (viewer/client, incl. floored clients) is a free viewer.
 *
 * ONE rule decides the class everywhere (MEM-5 / BIL-3): `memberConsumesSeat`.
 * Seat counting here, the listMembers lock pass and the invite / role / scope
 * checks all use it, so a member can never count as a seat in one place and a
 * free viewer in another.
 */

const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Workspace = require('../models/Workspace');
const Invite = require('../models/Invite');

const EDITOR_ROLES = ['admin', 'editor'];

/** True if an invited/assigned role consumes an editor SEAT (vs a free viewer). */
function roleConsumesSeat(role) {
  return EDITOR_ROLES.includes(role);
}

/**
 * Effective seat class of one OrgMember row.
 *
 * A member is edit-capable when their org role is admin/editor, OR when they
 * are workspace-scoped ('assigned') and hold any admin/editor grant. Grants of
 * an 'all'-scope member are inert (kept only so switching back restores them,
 * see updateMemberScope) and never make a seat by themselves.
 *
 * @param {{ userId: any, role: string, accessScope?: string }} member
 * @param {Set<string>} editGrantUserIds userIds holding an admin/editor grant
 */
function memberConsumesSeat(member, editGrantUserIds) {
  if (roleConsumesSeat(member.role)) return true;
  if ((member.accessScope || 'all') !== 'assigned') return false;
  return Boolean(editGrantUserIds && editGrantUserIds.has(String(member.userId)));
}

/**
 * MEM-10: a grant is LIVE only while its workspace still exists in the org.
 * A grant left behind by a workspace that was deleted or moved to another org
 * never resolves (WorkspaceMember.findMembership takes the workspace's org), so
 * it must not count as a seat or show on the roster either.
 *
 * @param {*} orgId
 * @param {Array<{ workspaceId: any }>} grants
 * @returns {Promise<Array>} the grants whose workspace is in the org
 */
async function filterLiveGrants(orgId, grants) {
  if (!Array.isArray(grants) || grants.length === 0) return [];
  const wsIds = [...new Set(grants.map((g) => String(g.workspaceId)))];
  const live = await Workspace.find({ _id: { $in: wsIds }, organizationId: orgId }).distinct('_id');
  const liveSet = new Set((live || []).map(String));
  return grants.filter((g) => liveSet.has(String(g.workspaceId)));
}

/** userIds (as strings) holding an active admin/editor grant on a live workspace of the org. */
async function getEditGrantUserIds(orgId) {
  // MEM-10: only grants on workspaces that are still in this org count.
  const liveWorkspaceIds = await Workspace.find({ organizationId: orgId }).distinct('_id');
  if (!liveWorkspaceIds || liveWorkspaceIds.length === 0) return new Set();
  const ids = await WorkspaceMember.find({
    organizationId: orgId,
    workspaceId: { $in: liveWorkspaceIds },
    role: { $in: EDITOR_ROLES },
    status: { $ne: 'inactive' },
  }).distinct('userId');
  return new Set(ids.map((id) => id.toString()));
}

/**
 * Pending invites that hold capacity: unexpired and actually delivered. An
 * invite whose email failed (D17 sendFailed) holds nothing until it is resent.
 */
function capacityInviteFilter(orgId, now = new Date()) {
  return { organizationId: orgId, expiresAt: { $gt: now }, sendFailed: { $ne: true } };
}

/**
 * Live seat/viewer usage for an org, INCLUDING pending (unexpired, delivered)
 * invites so an in-flight invite can't be double-spent past a cap. Locked
 * members (downgrade) don't occupy capacity.
 *
 * @param {*} orgId
 * @param {{ excludeInviteId?: any, excludeEmail?: string }} [opts] leave one
 *   pending invite out of the count, by id or by address (one invite per org +
 *   email). Re-inviting or resending must not count the row it replaces.
 * @returns {Promise<{ seatsUsed: number, viewersUsed: number }>}
 *   seatsUsed  — edit-capable members + admin/editor pending invites + 1 (owner)
 *   viewersUsed — view-only members + viewer/client pending invites (no owner)
 */
async function getSeatUsage(orgId, { excludeInviteId = null, excludeEmail = null } = {}) {
  const base = capacityInviteFilter(orgId);
  if (excludeInviteId) base._id = { $ne: excludeInviteId };
  if (excludeEmail) base.email = { $ne: String(excludeEmail).trim().toLowerCase() };
  const [members, editGrantUserIds, seatInvites, viewerInvites] = await Promise.all([
    OrgMember.find({ organizationId: orgId, locked: { $ne: true } }).select('userId role accessScope').lean(),
    getEditGrantUserIds(orgId),
    Invite.countDocuments({ ...base, role: { $in: EDITOR_ROLES } }),
    Invite.countDocuments({ ...base, role: { $nin: EDITOR_ROLES } }),
  ]);
  let seatMembers = 0;
  let viewerMembers = 0;
  for (const m of members) {
    if (memberConsumesSeat(m, editGrantUserIds)) seatMembers++;
    else viewerMembers++;
  }
  return {
    seatsUsed: seatMembers + seatInvites + 1, // +1: owner is always one seat
    viewersUsed: viewerMembers + viewerInvites,
  };
}

module.exports = {
  getSeatUsage,
  roleConsumesSeat,
  memberConsumesSeat,
  getEditGrantUserIds,
  filterLiveGrants,
  capacityInviteFilter,
  EDITOR_ROLES,
};
