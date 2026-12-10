/**
 * Backfill: OrgMember.ownerId must equal Organization.ownerId (wl-fix D18 /
 * ORG-3, BE-MEM).
 *
 * OrgMember.ownerId is denormalized from Organization.ownerId and is read by
 * OrgMember.findMembership(ownerId, userId) (permissions.js). Before the D18
 * fix, transferOwnership moved Organization.ownerId but left every other
 * member row pointing at the OLD owner, so those members could fail
 * ownerId-keyed access checks after a transfer. The transfer now re-points
 * every row in its transaction. This script repairs orgs transferred before.
 *
 * For every organization:
 *  - member rows whose ownerId differs from the org's ownerId are re-pointed;
 *  - a member row for the org's current owner is removed (the owner is
 *    implicit and must not also hold a member row: it would count a second
 *    seat), together with that owner's WorkspaceMember grants in the org.
 *
 * Every change is printed. Dry run by default. Idempotent.
 *
 * Usage:
 *   node src/scripts/backfillOrgMemberOwner.js           # dry run, report only
 *   node src/scripts/backfillOrgMemberOwner.js --apply   # write
 */

const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');

/**
 * @param {object} [opts]
 * @param {boolean} [opts.apply=false] write changes (default: report only)
 * @param {function} [opts.log=console.log]
 * @returns {Promise<{ orgs: number, repointed: number, ownerRowsRemoved: number, rows: object[] }>}
 */
async function backfillOrgMemberOwner({ apply = false, log = console.log } = {}) {
  const out = { orgs: 0, repointed: 0, ownerRowsRemoved: 0, rows: [] };
  const cursor = Organization.find({}).select('_id ownerId name').lean().cursor();

  for await (const org of cursor) {
    out.orgs++;
    if (!org.ownerId) continue;

    const stale = await OrgMember.find({ organizationId: org._id, ownerId: { $ne: org.ownerId } })
      .select('_id userId email ownerId')
      .lean();
    for (const m of stale) {
      out.rows.push({ org: String(org._id), member: String(m._id), email: m.email, action: 'repoint', from: String(m.ownerId) });
      log(`[backfillOrgMemberOwner] org ${org._id} member ${m._id} (${m.email}): ownerId ${m.ownerId} -> ${org.ownerId}`);
    }
    if (apply && stale.length > 0) {
      const r = await OrgMember.updateMany(
        { organizationId: org._id, ownerId: { $ne: org.ownerId } },
        { $set: { ownerId: org.ownerId } }
      );
      out.repointed += r.modifiedCount || 0;
    } else {
      out.repointed += stale.length;
    }

    const ownerRow = await OrgMember.findOne({ organizationId: org._id, userId: org.ownerId }).select('_id email').lean();
    if (ownerRow) {
      out.rows.push({ org: String(org._id), member: String(ownerRow._id), email: ownerRow.email, action: 'remove_owner_row' });
      log(`[backfillOrgMemberOwner] org ${org._id}: the owner also has member row ${ownerRow._id}, removing it`);
      if (apply) {
        await OrgMember.deleteOne({ _id: ownerRow._id });
        await WorkspaceMember.deleteMany({ organizationId: org._id, userId: org.ownerId });
      }
      out.ownerRowsRemoved++;
    }
  }

  log(
    `[backfillOrgMemberOwner] ${apply ? 'APPLIED' : 'DRY RUN'}: ${out.orgs} orgs, ` +
      `${out.repointed} member rows re-pointed, ${out.ownerRowsRemoved} owner rows removed`
  );
  return out;
}

module.exports = { backfillOrgMemberOwner };

if (require.main === module) {
  // eslint-disable-next-line global-require
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../config/database');
  const apply = process.argv.includes('--apply');
  (async () => {
    try {
      await connectDB();
      await backfillOrgMemberOwner({ apply });
    } catch (err) {
      console.error('Backfill failed:', err);
      process.exitCode = 1;
    } finally {
      await mongoose.connection.close();
    }
  })();
}
