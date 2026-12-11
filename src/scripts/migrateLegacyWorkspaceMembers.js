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
 *  - Later ORG workspace entries of a user THIS RUN converted in the same org
 *    (R1-4): add the WorkspaceMember 'editor' grant for that workspace too, so
 *    a user listed on several workspaces of one org keeps every one of them.
 *  - ORG workspace entry whose user already had an OrgMember row in the org
 *    before this run (any scope or status), or is the org owner: nothing to
 *    create (their real membership already decides their access).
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

/** WorkspaceMember 'editor' grant; an existing grant is kept (idempotent). */
async function _createGrant(workspaceId, organizationId, userId, email) {
  try {
    await WorkspaceMember.create({
      workspaceId,
      organizationId,
      userId,
      email,
      role: 'editor',
      status: 'active',
    });
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
}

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
    granted: 0,
    alreadyMember: 0,
    owner: 0,
    dropped: 0,
    cleared: 0,
  };
  const entries = [];
  // R1-4: `${org}:${user}` pairs this run converted (simulated in a dry run),
  // and `${workspace}:${user}` grants it made, so later entries are not
  // mistaken for memberships that existed before the run.
  const convertedPairs = new Set();
  const grantedPairs = new Set();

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
      const pairKey = `${org._id}:${legacy.userId}`;
      const grantKey = `${ws._id}:${legacy.userId}`;
      if (grantedPairs.has(grantKey)) { row.action = 'skip:duplicate entry'; counts.dropped++; continue; }
      const email = String(user.email || legacy.email || '').toLowerCase();
      if (convertedPairs.has(pairKey)) {
        row.action = 'convert:grant';
        counts.granted++;
        grantedPairs.add(grantKey);
        if (apply) await _createGrant(ws._id, org._id, legacy.userId, email);
        continue;
      }
      const existing = await OrgMember.findOne({ organizationId: org._id, userId: legacy.userId }).lean();
      if (existing) { row.action = `skip:already member (${existing.role}, ${existing.accessScope || 'all'})`; counts.alreadyMember++; continue; }

      row.action = 'convert:assigned editor';
      counts.converted++;
      convertedPairs.add(pairKey);
      grantedPairs.add(grantKey);
      if (!apply) continue;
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
      await _createGrant(ws._id, org._id, legacy.userId, email);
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
  log(`Extra workspace grants for converted users: ${counts.granted}${apply ? '' : ' (would grant)'}`);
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
