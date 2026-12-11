/**
 * Backfill: ensure every user has at least one organization + workspace.
 *
 * Fixes accounts created before auto-provisioning existed, or whose signup
 * bootstrap failed: users with zero owned orgs and no active membership,
 * who would otherwise hit the org-creation dead-end on next login.
 *
 * Delegates to orgBootstrapService.ensureUserHasOrg, so behavior is identical
 * to live signup/login self-heal (which also skips invited users, D13).
 *
 * DRY RUN BY DEFAULT (wl-fix ORG-15): prints what it would do. Pass --apply
 * to write. Re-running is safe: a healed user owns an org afterwards.
 *
 * The old "promote the sole owned org to isPersonal" step only applies to the
 * cohort it was written for: orgs created by the pre-2026-06-14 signup
 * bootstrap (isPersonal:false), with no members. Every isPersonal:false org
 * created since then came from POST /api/organizations (an invited user's own
 * org, or a new org after a transfer), and must NOT be promoted: a personal
 * org cannot be deleted and was exempt from the account-deletion guard.
 *
 * Usage:  node src/scripts/backfillUserOrgs.js [--apply]
 */

const mongoose = require('mongoose');

const User = require('../models/User');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');

// The day signup started creating isPersonal:true orgs (commit 4e74b0e).
const BOOTSTRAP_PERSONAL_SINCE = new Date('2026-06-14T00:00:00Z');

/**
 * @param {{ apply?: boolean, log?: Console, ensureUserHasOrg?: Function }} [opts]
 * @returns {Promise<{ scanned, healed, promoted, skipped, failed, wouldHeal, wouldPromote }>}
 */
async function runBackfill({ apply = false, log = console, ensureUserHasOrg = null } = {}) {
  const ensure = ensureUserHasOrg || require('../services/orgBootstrapService').ensureUserHasOrg;
  // Skip accounts pending deletion or deleted: they must not get fresh orgs.
  const users = await User.find({ status: { $nin: ['pending_deletion', 'deleted'] } })
    .select('email profile.name joinedViaInvite')
    .lean();
  log.log(`${apply ? 'APPLY' : 'DRY RUN'}: scanning ${users.length} users...`);

  const r = { scanned: users.length, healed: 0, promoted: 0, skipped: 0, failed: 0, wouldHeal: 0, wouldPromote: 0 };

  for (const user of users) {
    try {
      const ownedOrgs = await Organization.find({ ownerId: user._id })
        .select('_id isPersonal createdAt')
        .lean();

      if (ownedOrgs.length === 0) {
        if (!apply) {
          r.wouldHeal++;
          log.log(`  ? would heal ${user.email} (ensureUserHasOrg decides: members and invited users are skipped)`);
          continue;
        }
        const result = await ensure(user);
        if (result?.org) {
          r.healed++;
          log.log(`  + healed ${user.email} -> org "${result.org.name}" (${result.org._id})`);
        } else {
          r.skipped++; // member of someone else's org, invited user, or provisioning failed (logged)
        }
        continue;
      }

      const sole = ownedOrgs.length === 1 && ownedOrgs[0].isPersonal !== true ? ownedOrgs[0] : null;
      const bootstrapEra = sole && sole.createdAt && new Date(sole.createdAt) < BOOTSTRAP_PERSONAL_SINCE;
      if (sole && bootstrapEra) {
        const members = await OrgMember.countDocuments({ organizationId: sole._id });
        if (members > 0) {
          r.skipped++;
          log.log(`  - kept ${user.email} org ${sole._id} as a team org (it has members)`);
          continue;
        }
        if (!apply) {
          r.wouldPromote++;
          log.log(`  ? would promote ${user.email} -> org ${sole._id} isPersonal=true`);
          continue;
        }
        await Organization.updateOne({ _id: sole._id, isPersonal: { $ne: true } }, { $set: { isPersonal: true } });
        r.promoted++;
        log.log(`  ^ promoted ${user.email} -> org ${sole._id} isPersonal=true`);
        continue;
      }
      r.skipped++;
    } catch (err) {
      r.failed++;
      log.error(`  ! failed ${user.email}: ${err.message}`);
    }
  }

  log.log('\nBackfill complete:');
  log.log(`  Users scanned:    ${r.scanned}`);
  if (apply) {
    log.log(`  Orgs created:     ${r.healed}`);
    log.log(`  Orgs promoted:    ${r.promoted}`);
  } else {
    log.log(`  Would heal:       ${r.wouldHeal}`);
    log.log(`  Would promote:    ${r.wouldPromote}`);
    log.log('  Nothing was written. Re-run with --apply to write.');
  }
  log.log(`  Already OK:       ${r.skipped}`);
  log.log(`  Failed:           ${r.failed}`);
  return r;
}

async function main() {
  require('dotenv').config();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI not set');
  await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
  console.log('Connected to MongoDB');
  await runBackfill({ apply: process.argv.includes('--apply') });
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
  });
}

module.exports = { runBackfill, BOOTSTRAP_PERSONAL_SINCE };
