/**
 * Migration: retire the legacy Workspace.members[] array (wl-fix SPEC D2).
 *
 * members[] no longer grants anything (permissions.js, listWorkspaces). This
 * script turns the entries that are still stored into real memberships so the
 * owner can see (and remove) them, then empties every array:
 *
 *  - ORG workspace entry, user exists, user is not the org owner and has no
 *    OrgMember row in that org: create OrgMember (role 'editor', accessScope
 *    'assigned') + WorkspaceMember 'editor' for that workspace. That is
 *    exactly the access the array used to give, now visible in Settings,
 *    Members, counted as a seat, and removable.
 *  - ORG workspace entry whose user already has an OrgMember row in the org
 *    (any scope or status), or is the org owner: nothing to create (their
 *    real membership already decides their access).
 *  - Entries of a legacy ORG-LESS workspace, entries without a user, entries
 *    whose user no longer exists, or whose org is gone: reported and dropped.
 *
 * Every entry is printed (workspace, org, user, email, action) so owners can
 * review grants that may have been planted by removed admins before this fix.
 *
 * Dry run by default. Idempotent.
 *
 * Usage:
 *   node src/scripts/migrateLegacyWorkspaceMembers.js           # dry run, report only
 *   node src/scripts/migrateLegacyWorkspaceMembers.js --apply   # write
 */

const Workspace = require('../models/Workspace');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const User = require('../models/User');

/**
 * @param {object} [opts]
 * @param {boolean} [opts.apply=false] write changes (default: report only)
 * @param {function} [opts.log=console.log]
 * @returns {Promise<{ workspaces: number, entries: object[], counts: object }>}
 */
async function migrateLegacyWorkspaceMembers({ apply = false, log = console.log } = {}) {
  const counts = {
    workspaces: 0,
    entries: 0,
    converted: 0,
    alreadyMember: 0,
    owner: 0,
    dropped: 0,
    cleared: 0,
  };
  const entries = [];

  const workspaces = await Workspace.find({ 'members.0': { $exists: true } }).lean();
  counts.workspaces = workspaces.length;

  for (const ws of workspaces) {
    const org = ws.organizationId ? await Organization.findById(ws.organizationId).lean() : null;
    for (const legacy of ws.members || []) {
      counts.entries++;
      const row = {
        workspaceId: String(ws._id),
        workspaceNumber: ws.workspaceNumber,
        organizationId: ws.organizationId ? String(ws.organizationId) : null,
        userId: legacy.userId ? String(legacy.userId) : null,
        email: legacy.email || '',
        action: '',
      };
      entries.push(row);

      if (!ws.organizationId) { row.action = 'drop:org-less workspace'; counts.dropped++; continue; }
      if (!org) { row.action = 'drop:org missing'; counts.dropped++; continue; }
      if (!legacy.userId) { row.action = 'drop:no user id'; counts.dropped++; continue; }
      const user = await User.findById(legacy.userId).select('email status').lean();
      if (!user || user.status === 'deleted') { row.action = 'drop:user missing'; counts.dropped++; continue; }
      if (org.ownerId && org.ownerId.equals(legacy.userId)) { row.action = 'skip:org owner'; counts.owner++; continue; }
      const existing = await OrgMember.findOne({ organizationId: org._id, userId: legacy.userId }).lean();
      if (existing) { row.action = `skip:already member (${existing.role}, ${existing.accessScope || 'all'})`; counts.alreadyMember++; continue; }

      row.action = 'convert:assigned editor';
      counts.converted++;
      if (!apply) continue;
      const email = String(user.email || legacy.email || '').toLowerCase();
      try {
        await OrgMember.create({
          organizationId: org._id,
          ownerId: org.ownerId,
          userId: legacy.userId,
          email,
          role: 'editor',
          accessScope: 'assigned',
          status: 'active',
        });
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
      try {
        await WorkspaceMember.create({
          workspaceId: ws._id,
          organizationId: org._id,
          userId: legacy.userId,
          email,
          role: 'editor',
          status: 'active',
        });
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
    }
    if (apply) {
      await Workspace.updateOne({ _id: ws._id }, { $set: { members: [] } });
      counts.cleared++;
    }
  }

  log(`\nLegacy workspace members${apply ? '' : ' (DRY RUN, no writes)'}`);
  for (const e of entries) {
    log(`  ws #${e.workspaceNumber} org=${e.organizationId || '-'} user=${e.userId || '-'} ${e.email}  ->  ${e.action}`);
  }
  log(`Workspaces with entries: ${counts.workspaces}`);
  log(`Entries: ${counts.entries}`);
  log(`Converted to assigned editor: ${counts.converted}${apply ? '' : ' (would convert)'}`);
  log(`Already members: ${counts.alreadyMember}`);
  log(`Org owners: ${counts.owner}`);
  log(`Dropped: ${counts.dropped}`);
  log(`Arrays emptied: ${apply ? counts.cleared : '0 (dry run)'}`);
  if (counts.converted > 0) {
    log('Review the converted entries with each org owner: they may include grants a removed admin added.');
  }
  return { workspaces: counts.workspaces, entries, counts };
}

module.exports = { migrateLegacyWorkspaceMembers };

if (require.main === module) {
  // eslint-disable-next-line global-require
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../config/database');
  const apply = process.argv.includes('--apply');
  (async () => {
    try {
      await connectDB();
      await migrateLegacyWorkspaceMembers({ apply });
    } catch (err) {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    } finally {
      await mongoose.connection.close();
    }
  })();
}
