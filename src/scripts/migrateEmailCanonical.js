/**
 * Backfill User.emailCanonical (P17, px/SPEC.md; billing map 3.10 D17).
 *
 * New accounts get emailCanonical at signup. Older accounts need it so a new
 * signup with a dotted or "+tag" spelling of their address is recognised as a
 * repeat and gets no Free bundle (services/freeBundle.js). Nothing else
 * changes: no account is withheld, renamed or merged by this script.
 *
 * DRY RUN BY DEFAULT: prints what it would write and how many existing
 * accounts already share a canonical address. Pass --apply to write.
 * Re-running is safe: rows whose value is already right are skipped.
 *
 * The emailCanonical index is a plain partial index (not unique), so shared
 * canonical addresses among old accounts are allowed. Mongoose builds it at
 * boot (autoIndex); run this after the deploy.
 *
 * Usage:  node src/scripts/migrateEmailCanonical.js [--apply] [--batch=500]
 */

const mongoose = require('mongoose');

const User = require('../models/User');
const { canonicalizeEmail } = require('../utils/emailCanonical');

/**
 * @param {{ apply?: boolean, log?: Console, batchSize?: number }} [opts]
 * @returns {Promise<{ scanned, changed, unchanged, invalid, sharedGroups, sharedAccounts }>}
 */
async function runMigration({ apply = false, log = console, batchSize = 500 } = {}) {
  log.log(`${apply ? 'APPLY' : 'DRY RUN'}: backfilling User.emailCanonical...`);
  const r = { scanned: 0, changed: 0, unchanged: 0, invalid: 0, sharedGroups: 0, sharedAccounts: 0 };
  const counts = new Map();
  let ops = [];

  const flush = async () => {
    if (apply && ops.length) await User.bulkWrite(ops, { ordered: false });
    ops = [];
  };

  const cursor = User.find({}).select('_id email emailCanonical').lean().cursor();
  for await (const user of cursor) {
    r.scanned++;
    const canonical = canonicalizeEmail(user.email);
    if (!canonical) {
      r.invalid++;
      continue;
    }
    counts.set(canonical, (counts.get(canonical) || 0) + 1);
    if (user.emailCanonical === canonical) {
      r.unchanged++;
      continue;
    }
    r.changed++;
    ops.push({ updateOne: { filter: { _id: user._id }, update: { $set: { emailCanonical: canonical } } } });
    if (ops.length >= batchSize) await flush();
  }
  await flush();

  for (const n of counts.values()) {
    if (n > 1) {
      r.sharedGroups++;
      r.sharedAccounts += n;
    }
  }

  log.log('\nemailCanonical backfill complete:');
  log.log(`  Users scanned:        ${r.scanned}`);
  log.log(`  ${apply ? 'Written' : 'Would write'}:          ${r.changed}`);
  log.log(`  Already right:        ${r.unchanged}`);
  log.log(`  No usable address:    ${r.invalid}`);
  log.log(`  Shared canonical addresses: ${r.sharedGroups} (${r.sharedAccounts} accounts). Kept as they are.`);
  if (!apply) log.log('  Nothing was written. Re-run with --apply to write.');
  return r;
}

async function main() {
  require('dotenv').config();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI not set');
  await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
  console.log('Connected to MongoDB');
  const batchArg = process.argv.find((a) => a.startsWith('--batch='));
  const batchSize = batchArg ? Math.max(1, Number(batchArg.split('=')[1]) || 500) : 500;
  await runMigration({ apply: process.argv.includes('--apply'), batchSize });
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('emailCanonical backfill failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
