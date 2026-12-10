/**
 * Migration: no org-less workspaces (wl-fix SPEC D3, WSP-2, MEM-3).
 *
 * The credit, quota and feature gates now refuse a workspace without an
 * organizationId (403 ORG_REQUIRED). This script moves the legacy ones home:
 *
 *  - The creator owns an org: the workspace is adopted into it (their
 *    personal org first, else the oldest org they own). This is what
 *    bootstrapNewUser and createOrganization already do for orphans.
 *  - The creator owns no org (an invite signup, or a former owner after a
 *    transfer): the workspace is LEFT org-less and reported. It is never
 *    adopted into the inviting agency, which did not create it. It is not
 *    locked either (R1-7): the gates already refuse it (ORG_REQUIRED) and the
 *    app hides it, and a lock would follow it into the org the user creates
 *    later (self-heal or "Create my own workspace" adopt it as is).
 *
 * Dry run by default. Idempotent.
 *
 * Usage:
 *   node src/scripts/migrateOrglessWorkspaces.js           # dry run, report only
 *   node src/scripts/migrateOrglessWorkspaces.js --apply   # write
 */

const Workspace = require('../models/Workspace');
const Organization = require('../models/Organization');

async function migrateOrglessWorkspaces({ apply = false, log = console.log } = {}) {
  const rows = [];
  const counts = { total: 0, adopted: 0, left: 0 };
  const orphans = await Workspace.find({ organizationId: null }).lean();
  counts.total = orphans.length;
  const homeByUser = new Map();

  for (const ws of orphans) {
    const key = String(ws.userId);
    if (!homeByUser.has(key)) {
      const personal = await Organization.findOne({ ownerId: ws.userId, isPersonal: true }).select('_id').lean();
      const any = personal || await Organization.findOne({ ownerId: ws.userId }).sort({ createdAt: 1 }).select('_id').lean();
      homeByUser.set(key, any ? any._id : null);
    }
    const home = homeByUser.get(key);
    if (home) {
      rows.push({ workspaceNumber: ws.workspaceNumber, userId: key, action: `adopt into ${home}` });
      counts.adopted++;
      if (apply) {
        await Workspace.updateOne({ _id: ws._id, organizationId: null }, { $set: { organizationId: home, isDefault: false } });
      }
    } else {
      // No write: adopted later if the creator makes an org.
      rows.push({ workspaceNumber: ws.workspaceNumber, userId: key, action: 'left org-less (creator owns no org)' });
      counts.left++;
    }
  }

  log(`\nOrg-less workspaces${apply ? '' : ' (DRY RUN, no writes)'}`);
  for (const r of rows) log(`  ws #${r.workspaceNumber} creator=${r.userId}  ->  ${r.action}`);
  log(`Total: ${counts.total}, adopted: ${counts.adopted}, left org-less: ${counts.left}`);
  return { rows, counts };
}

module.exports = { migrateOrglessWorkspaces };

if (require.main === module) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../config/database');
  const apply = process.argv.includes('--apply');
  (async () => {
    try {
      await connectDB();
      await migrateOrglessWorkspaces({ apply });
    } catch (err) {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    } finally {
      await mongoose.connection.close();
    }
  })();
}
