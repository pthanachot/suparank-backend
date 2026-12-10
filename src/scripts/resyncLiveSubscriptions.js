/**
 * One-off: re-sync every platform Subscription row in a LIVE status with
 * Stripe (review R3-3, white-label production pass).
 *
 * Before this pass the Subscription.status enum lacked 'incomplete_expired',
 * 'unpaid' and 'paused', so the webhook update that ended a subscription
 * could throw and the row stayed 'incomplete' or 'past_due'. Checkout now
 * refuses while a LIVE row exists (D4), and the billing endpoints repair a
 * stale row lazily when the owner opens Billing or starts a checkout. This
 * script repairs every row at deploy instead, so no org keeps a paid tier or
 * a blocked checkout from a subscription Stripe already ended.
 *
 * For each row with a LIVE status (tierService.LIVE_STATUSES) and a Stripe
 * subscription id it reads the subscription from Stripe:
 *   - Stripe no longer has it (resource_missing) -> 'canceled'
 *   - Stripe status differs -> Stripe's status (the save hook stamps or
 *     clears pastDueSince)
 *   - a row that ends here gets the Free-tier locks (applyLocksForOrg)
 * Rows Stripe cannot be asked about are reported and left alone.
 *
 * Dry run by default (report only). Idempotent.
 *
 * Usage:
 *   node src/scripts/resyncLiveSubscriptions.js           # report only
 *   node src/scripts/resyncLiveSubscriptions.js --apply   # write
 *
 * Running servers keep tier caches for a few minutes. Restart them (or wait
 * for the cache TTL) after --apply.
 */

const mongoose = require('mongoose');
const Subscription = require('../models/Subscription');
const { LIVE_STATUSES, TERMINAL_STATUSES } = require('../services/tierService');

async function stripeStatus(stripe, id) {
  try {
    const s = await stripe.subscriptions.retrieve(id);
    return { status: s?.status || null };
  } catch (err) {
    if (err?.code === 'resource_missing' || err?.statusCode === 404) return { status: 'canceled' };
    return { error: err.message };
  }
}

/**
 * The re-sync body, separated from the connection so it can be tested with a
 * fake Stripe client. Returns a report object.
 */
async function runResync({
  stripe,
  model = Subscription,
  apply = false,
  applyLocks = (orgId) => require('../services/downgradeService').applyLocksForOrg(orgId),
  log = console.log,
} = {}) {
  const report = { checked: 0, unchanged: 0, changed: [], unreachable: [], apply };
  const rows = await model.find({
    status: { $in: LIVE_STATUSES },
    stripeSubscriptionId: { $exists: true, $ne: null },
  });
  for (const row of rows) {
    report.checked += 1;
    const { status, error } = await stripeStatus(stripe, row.stripeSubscriptionId);
    if (!status) {
      report.unreachable.push({ org: String(row.organizationId), sub: row.stripeSubscriptionId, error: error || 'no status' });
      continue;
    }
    if (status === row.status) {
      report.unchanged += 1;
      continue;
    }
    const change = { org: String(row.organizationId), sub: row.stripeSubscriptionId, from: row.status, to: status };
    report.changed.push(change);
    log(`${apply ? 'Updating' : 'Would update'} org=${change.org} sub=${change.sub}: ${change.from} -> ${change.to}`);
    if (!apply) continue;
    row.status = status;
    await row.save();
    if (TERMINAL_STATUSES.includes(status) && row.organizationId) {
      await Promise.resolve(applyLocks(row.organizationId)).catch((err) =>
        log(`Lock update failed for org=${change.org}: ${err.message}`)
      );
    }
  }
  log(`Checked ${report.checked}, unchanged ${report.unchanged}, ${apply ? 'updated' : 'to update'} ${report.changed.length}, Stripe unreachable ${report.unreachable.length}`);
  return report;
}

async function main() {
  require('dotenv').config();
  const Stripe = require('stripe');
  const STRIPE_API_VERSION = require('../config/stripeApiVersion');
  const { connectDB } = require('../config/database');
  const apply = process.argv.includes('--apply');
  try {
    await connectDB();
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION });
    console.log(`\n--- Live subscription re-sync${apply ? '' : ' (DRY RUN, no writes)'} ---\n`);
    await runResync({ stripe, apply });
    console.log('\n--- Done ---\n');
  } catch (err) {
    console.error('Re-sync failed:', err);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) main();

module.exports = { runResync };
