/**
 * Platform marketing audience rule (wl-fix D30 / RBR-10).
 *
 * SupaRank's own bulk email must not reach the clients of white-label
 * agencies: a user is EXCLUDED when every membership they have is a client
 * seat (OrgMember role 'client', or role 'viewer' with accessScope
 * 'assigned', or a WorkspaceMember role 'client' without an org row) in an
 * org that is white-label entitled. A user who owns any org is a direct
 * customer and is never excluded. A user with no membership at all is kept.
 *
 * The admin can include them explicitly (includeWhiteLabelClients).
 */

const User = require('../models/User');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');

const isClientSeat = (m) => m.role === 'client' || (m.role === 'viewer' && m.accessScope === 'assigned');

/**
 * @param {Array<{ _id }>} users
 * @param {{ isEntitled?: (orgId) => Promise<boolean> }} [deps]
 * @returns {Promise<Set<string>>} ids (string) of users to exclude
 */
async function whiteLabelClientIds(users, deps = {}) {
  const isEntitled = deps.isEntitled || ((id) => require('./brandService').isWhiteLabelEntitled(id));
  const ids = (users || []).map((u) => u._id).filter(Boolean);
  if (!ids.length) return new Set();

  const [owners, orgRows, wsRows] = await Promise.all([
    Organization.find({ ownerId: { $in: ids } }).select('ownerId').lean(),
    OrgMember.find({ userId: { $in: ids }, status: 'active' }).select('userId organizationId role accessScope').lean(),
    WorkspaceMember.find({ userId: { $in: ids } }).select('userId organizationId role').lean(),
  ]);
  const ownerSet = new Set(owners.map((o) => String(o.ownerId)));

  const byUser = new Map();
  const add = (uid, m) => {
    const k = String(uid);
    if (!byUser.has(k)) byUser.set(k, []);
    byUser.get(k).push(m);
  };
  // R2-9: one Set of user+org keys, so each grant is an O(1) lookup (the
  // nested scan was rows x rows of synchronous CPU on every admin send).
  const orgRowKeys = new Set();
  for (const m of orgRows) {
    add(m.userId, { orgId: String(m.organizationId), client: isClientSeat(m) });
    orgRowKeys.add(`${String(m.userId)}:${String(m.organizationId)}`);
  }
  for (const w of wsRows) {
    // A workspace grant only counts on its own when there is no org row for
    // that org (legacy); otherwise the org row already decides.
    const hasOrgRow = orgRowKeys.has(`${String(w.userId)}:${String(w.organizationId)}`);
    if (!hasOrgRow && w.organizationId) add(w.userId, { orgId: String(w.organizationId), client: w.role === 'client' });
  }

  const entitled = new Map();
  const entitledOf = async (orgId) => {
    if (!entitled.has(orgId)) {
      let v = false;
      try { v = await isEntitled(orgId); } catch { v = false; }
      entitled.set(orgId, v);
    }
    return entitled.get(orgId);
  };

  const excluded = new Set();
  for (const [uid, memberships] of byUser) {
    if (ownerSet.has(uid) || !memberships.length) continue;
    let allClient = true;
    for (const m of memberships) {
      if (!m.client || !(await entitledOf(m.orgId))) { allClient = false; break; }
    }
    if (allClient) excluded.add(uid);
  }
  return excluded;
}

/**
 * Split a list of email addresses into { kept, excluded } by the rule.
 * Addresses that are not users are kept (the admin typed them).
 */
async function filterEmails(emails, deps = {}) {
  const list = (Array.isArray(emails) ? emails : []).filter((e) => typeof e === 'string');
  const lower = [...new Set(list.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!lower.length) return { kept: list, excluded: [] };
  const users = await User.find({ email: { $in: lower } }).select('_id email').lean();
  const out = await whiteLabelClientIds(users, deps);
  const excludedEmails = new Set(users.filter((u) => out.has(String(u._id))).map((u) => String(u.email).toLowerCase()));
  return {
    kept: list.filter((e) => !excludedEmails.has(e.trim().toLowerCase())),
    excluded: list.filter((e) => excludedEmails.has(e.trim().toLowerCase())),
  };
}

module.exports = { whiteLabelClientIds, filterEmails, isClientSeat };
