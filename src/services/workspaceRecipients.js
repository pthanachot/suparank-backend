'use strict';

/**
 * Who hears about a workspace's automated work (wl-fix D1, CRT-1).
 *
 * Workspace.userId is the CREATOR and is kept for history only. It is never a
 * recipient: a removed admin, a former owner after a transfer, or a deleted
 * account would otherwise keep receiving a client's scan results and sitemap
 * changes. The accountable person is resolved from CURRENT access instead:
 *
 *  - Scheduled work (cron): the org owner. A legacy org-less workspace falls
 *    back to its creator, who owns it.
 *  - Work a person started: that person, while they still resolve a role on
 *    the workspace that is not the external 'client' role; else the owner.
 *
 * Only accounts whose status is 'active' receive anything.
 *
 * Every dependency is used through its module object so tests can stub it.
 */

const Organization = require('../models/Organization');
const User = require('../models/User');
const permissions = require('../middleware/permissions');

/** The org owner of an org workspace, the creator of a legacy org-less one. */
async function accountableUserId(ws) {
  if (!ws) return null;
  if (ws.organizationId) {
    const org = await Organization.findById(ws.organizationId).select('ownerId').lean();
    return org?.ownerId || null;
  }
  return ws.userId || null;
}

/**
 * The user id that should receive a notification about `ws`.
 * @param {object} ws               workspace (needs _id, organizationId, userId)
 * @param {object} [opts]
 * @param {any}    [opts.initiatorId] the person who started the work (null for cron)
 * @returns {Promise<any|null>}
 */
async function recipientUserId(ws, { initiatorId = null } = {}) {
  if (!ws) return null;
  if (initiatorId) {
    try {
      const role = await permissions.resolveWorkspaceRole(ws, initiatorId);
      if (role && role !== 'client') return initiatorId;
    } catch (err) {
      console.error('[workspaceRecipients] initiator role lookup failed:', err.message);
    }
  }
  return accountableUserId(ws);
}

/**
 * The recipient's user document (email, profile, preferences, status), or null
 * when there is none or the account is not active.
 */
async function recipientUser(ws, { initiatorId = null, select = 'email profile preferences status' } = {}) {
  const id = await recipientUserId(ws, { initiatorId });
  if (!id) return null;
  const user = await User.findById(id).select(select).lean();
  if (!user) return null;
  if (user.status && user.status !== 'active') return null;
  return user;
}

module.exports = { accountableUserId, recipientUserId, recipientUser };
