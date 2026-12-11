/**
 * Migration: tenant domain hostname claims (D24, white-label production pass).
 *
 * The domains collection had a UNIQUE index on hostname alone (`hostname_1`),
 * so an unverified claim blocked every other org forever. Uniqueness now
 * applies only to VERIFIED rows: a partial unique index on { hostname } where
 * claimed is true, plus a unique { hostname, organizationId } index. This
 * script:
 *
 *   1. Backfills `claimed` from the status on every row (pending_ssl, active,
 *      failed, suspended, removing → true, else false).
 *   2. Backfills `verifiedAt` (= updatedAt) on rows that already passed the
 *      TXT proof (any claimed status), so the 14-day pending purge never
 *      touches a domain that was verified before this field existed.
 *   3. Drops the legacy hostname-only unique index (matched by KEY SHAPE, not
 *      name, and only when it has no partialFilterExpression).
 *   4. Runs Domain.syncIndexes() so the new indexes exist.
 *
 * Idempotent: safe to run multiple times. Run it before (or right after) the
 * deploy that ships the new Domain model. Until it runs, the old global
 * index keeps the old behavior (a pending claim still blocks other orgs).
 *
 * Usage:
 *   node src/scripts/migrateDomainIndexes.js --dry-run   # report only
 *   node src/scripts/migrateDomainIndexes.js             # apply
 */

const mongoose = require('mongoose');
const Domain = require('../models/Domain');

const CLAIMED = Domain.CLAIMED_STATUSES;

/** True for the legacy global unique index on { hostname: 1 }. */
function isLegacyHostnameIndex(index) {
  return Boolean(
    index &&
      index.unique === true &&
      index.key &&
      Object.keys(index.key).length === 1 &&
      index.key.hostname === 1 &&
      !index.partialFilterExpression
  );
}

/**
 * The migration body, separated from the connection so it can be tested with
 * a stubbed model. Returns a report object.
 */
async function runMigration({ model = Domain, dryRun = false, log = console.log } = {}) {
  const report = {
    claimedSet: 0,
    unclaimedSet: 0,
    verifiedAtBackfilled: 0,
    droppedIndexes: [],
    syncDropped: [],
    dryRun,
  };
  const collection = model.collection;

  // 1. claimed backfill
  const claimedFilter = { status: { $in: CLAIMED }, claimed: { $ne: true } };
  const unclaimedFilter = { status: { $nin: CLAIMED }, claimed: { $ne: false } };
  if (dryRun) {
    report.claimedSet = await model.countDocuments(claimedFilter);
    report.unclaimedSet = await model.countDocuments(unclaimedFilter);
  } else {
    report.claimedSet = (await model.updateMany(claimedFilter, { $set: { claimed: true } })).modifiedCount || 0;
    report.unclaimedSet = (await model.updateMany(unclaimedFilter, { $set: { claimed: false } })).modifiedCount || 0;
  }
  log(`claimed=true on ${report.claimedSet} row(s), claimed=false on ${report.unclaimedSet} row(s)`);

  // 2. verifiedAt backfill for rows that were verified before the field existed
  const verifiedFilter = { status: { $in: CLAIMED }, verifiedAt: null };
  if (dryRun) {
    report.verifiedAtBackfilled = await model.countDocuments(verifiedFilter);
  } else {
    const res = await model.updateMany(verifiedFilter, [
      { $set: { verifiedAt: { $ifNull: ['$updatedAt', '$$NOW'] } } },
    ]);
    report.verifiedAtBackfilled = res.modifiedCount || 0;
  }
  log(`verifiedAt backfilled on ${report.verifiedAtBackfilled} row(s)`);

  // 3. legacy index
  let indexes = [];
  try {
    indexes = await collection.indexes();
  } catch (err) {
    log(`Collection not found (${err.message}). Nothing to drop.`);
  }
  log(`Existing indexes: ${indexes.map((i) => i.name).join(', ') || '(none)'}`);
  for (const index of indexes.filter(isLegacyHostnameIndex)) {
    if (dryRun) {
      log(`Would drop legacy index: ${index.name}`);
    } else {
      await collection.dropIndex(index.name);
      log(`Dropped legacy index: ${index.name}`);
    }
    report.droppedIndexes.push(index.name);
  }

  // 4. new indexes
  if (dryRun) {
    log('Would run syncIndexes() to create hostname_claimed_unique and hostname_org_unique.');
  } else {
    report.syncDropped = (await model.syncIndexes()) || [];
    if (report.syncDropped.length) log(`syncIndexes dropped: ${report.syncDropped.join(', ')}`);
    const after = await collection.indexes();
    log(`Indexes now: ${after.map((i) => i.name).join(', ')}`);
  }
  return report;
}

async function main() {
  require('dotenv').config();
  const { connectDB } = require('../config/database');
  const dryRun = process.argv.includes('--dry-run');
  try {
    await connectDB();
    console.log(`\n--- Domain index migration${dryRun ? ' (DRY RUN, no writes)' : ''} ---\n`);
    await runMigration({ dryRun });
    console.log('\n--- Migration complete ---\n');
  } catch (err) {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) main();

module.exports = { runMigration, isLegacyHostnameIndex };
