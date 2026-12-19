/**
 * Migration: clamp every paid org's AI Tracker prompts to the new ACTIVE-prompt
 * pool (px/SPEC.md T1, services/trackerPromptCapacity.reconcile).
 *
 * Per paid org (paidStatusQuery): on a weekly-only plan Daily becomes Weekly;
 * over the cap the newest prompts are paused (pausedBy 'plan', never deleted);
 * under the cap plan-paused prompts resume oldest first. Idempotent.
 *
 * DRY RUN BY DEFAULT: prints per-org units against the new limit and what an
 * apply would change, writes nothing. Run it AFTER the backend deploy (boot
 * runs syncTiers, which stores maxAiTrackerDailyPrompts on the TierConfig
 * documents this script reads) and before the frontend deploy.
 *
 * Usage:
 *   node src/scripts/migrateActivePromptCap.js            # dry run
 *   node src/scripts/migrateActivePromptCap.js --apply    # write
 *   node src/scripts/migrateActivePromptCap.js --apply --no-notify
 *
 * Env: MONGODB_URI, DB_NAME (default 'suparank'), read through dotenv like
 * migrateCreatedOnPlan.js.
 *
 * Rollback (if the backend is reverted): resume what the plan paused:
 *   db.aitrackerprompts.updateMany({ pausedBy: 'plan' },
 *     { $set: { active: true, pausedBy: null, pausedAt: null } })
 */

const mongoose = require('mongoose');

const Subscription = require('../models/Subscription');
const TierConfig = require('../models/TierConfig');
const tierService = require('../services/tierService');
const trackerPromptCapacity = require('../services/trackerPromptCapacity');

/**
 * Run on the current mongoose connection.
 * @param {{ apply?: boolean, notify?: boolean, log?: function }} opts
 * @returns {Promise<{ apply: boolean, orgs: object[], totals: object, warnings: string[] }>}
 */
async function run({ apply = false, notify = true, log = console.log } = {}) {
  const warnings = [];
  const paidTiers = await TierConfig.find({ tier: { $ne: 'free' } }).select('tier maxAiTrackerDailyPrompts').lean();
  for (const t of paidTiers) {
    if (t.maxAiTrackerDailyPrompts == null) {
      warnings.push(`TierConfig '${t.tier}' has no maxAiTrackerDailyPrompts: deploy the backend (syncTiers) first. Its orgs are skipped.`);
    }
  }
  for (const w of warnings) log(`WARNING ${w}`);

  const orgIds = await Subscription.find(tierService.paidStatusQuery()).distinct('organizationId');
  const orgs = [];
  const totals = { orgs: 0, overCap: 0, paused: 0, converted: 0, resumed: 0, restored: 0 };
  log(`${apply ? 'APPLY' : 'DRY RUN'}: ${orgIds.length} paid organization(s)`);

  for (const orgId of orgIds) {
    if (!orgId) continue;
    let before;
    try {
      before = await trackerPromptCapacity.capacity(orgId);
    } catch (err) {
      log(`org ${orgId}: capacity read failed: ${err.message}`);
      continue;
    }
    if (before.limitUnits == null) {
      orgs.push({ orgId: String(orgId), tier: before.tier, skipped: 'no_limit' });
      continue;
    }
    const result = await trackerPromptCapacity.reconcile(orgId, {
      reason: 'migration',
      dryRun: !apply,
      notify: apply && notify,
    });
    const row = {
      orgId: String(orgId),
      tier: before.tier,
      usedUnitsBefore: before.usedUnits,
      limitUnits: before.limitUnits,
      counts: before.counts,
      paused: result.paused,
      converted: result.converted,
      resumed: result.resumed,
      restored: result.restored,
      usedUnitsAfter: result.usedUnits,
      skipped: result.skipped,
    };
    orgs.push(row);
    totals.orgs += 1;
    if (before.usedUnits > before.limitUnits) totals.overCap += 1;
    totals.paused += result.paused;
    totals.converted += result.converted;
    totals.resumed += result.resumed;
    totals.restored += result.restored;
    const verb = apply ? '' : 'would ';
    log(`org ${row.orgId} [${row.tier}] ${row.usedUnitsBefore}/${row.limitUnits} units `
      + `(Daily ${before.counts.Daily}, Weekly ${before.counts.Weekly}, Bi-weekly ${before.counts['Bi-weekly']}, Monthly ${before.counts.Monthly}): `
      + `${verb}pause ${row.paused}, ${verb}convert ${row.converted}, ${verb}resume ${row.resumed}, ${verb}restore ${row.restored}`
      + ` -> ${row.usedUnitsAfter}/${row.limitUnits}${row.skipped ? ` (skipped: ${row.skipped})` : ''}`);
  }

  log(`${apply ? 'Applied' : 'Dry run'}: ${totals.orgs} org(s) with a pool, ${totals.overCap} over the cap; `
    + `paused ${totals.paused}, converted ${totals.converted}, resumed ${totals.resumed}, restored ${totals.restored}`);
  if (!apply) log('Nothing was written. Re-run with --apply to write.');
  return { apply, orgs, totals, warnings };
}

async function main(argv = process.argv.slice(2)) {
  require('dotenv').config();
  const apply = argv.includes('--apply');
  const notify = !argv.includes('--no-notify');
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI not set');
  await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
  try {
    await run({ apply, notify });
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('migrateActivePromptCap failed:', err.message);
    process.exit(1);
  });
}

module.exports = { run, main };
