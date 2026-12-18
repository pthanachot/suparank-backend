#!/usr/bin/env node
/**
 * Create (or reuse) the platform's v2 Stripe products + prices for the CURRENT
 * STRIPE_SECRET_KEY's mode (px/SPEC.md P4). LIVE when the key is a live key.
 *
 * Idempotent:
 *   - products are matched by a `metadata.suparank_product` tag,
 *   - prices are matched by their v2 Stripe `lookup_key` (suparank_v2_<key>),
 *   - every create carries a Stripe idempotency key.
 * Re-running never duplicates. Stripe prices are IMMUTABLE: when an active
 * price already holds a v2 lookup key with a different amount or interval the
 * script reports a mismatch and does not create a second one (archive it in
 * Stripe and re-run; the new price takes the key over).
 *
 * The backend resolves prices by lookup key at boot (services/billing/
 * priceCatalog.js), so NO env vars need pasting. The env block printed at the
 * end is optional (overrides only).
 *
 * Usage (from backend/):
 *   node scripts/createStripePrices.js                    # create/reuse
 *   node scripts/createStripePrices.js --dry-run          # show what WOULD be created
 *   node scripts/createStripePrices.js --archive-legacy   # also LIST (dry run) the old
 *                                                         # SupaRank prices still active
 *   node scripts/createStripePrices.js --archive-legacy --apply-archive
 *                                                         # archive them (never v2 ones)
 *
 * Prereq: STRIPE_SECRET_KEY set in the shell (never committed). Run once in
 * TEST mode (staging), then once in LIVE mode at the cutover, then run
 * scripts/verifyStripePrices.js.
 */

require('dotenv').config();
const Stripe = require('stripe');
const { buildPriceManifest, stripeKeyMode, LOOKUP_PREFIX } = require('../src/config/stripeCatalog');
const priceCatalog = require('../src/services/billing/priceCatalog');
const API_VERSION = require('../src/config/stripeApiVersion');

const DRY = process.argv.includes('--dry-run');
const ARCHIVE_LEGACY = process.argv.includes('--archive-legacy');
const APPLY_ARCHIVE = process.argv.includes('--apply-archive');

function fmt(m) {
  return `$${(m.unitAmount / 100).toFixed(2)}${m.interval ? '/' + m.interval : ' one-time'}`;
}

/**
 * Old SupaRank prices still active: prices on a SupaRank product
 * (metadata.suparank_product) whose lookup key is not a v2 key. The owner
 * archives them so the $99 Pro price (and friends) can never be sold again.
 */
async function legacyPrices(stripe) {
  const products = new Set();
  for await (const prod of stripe.products.list({ active: true, limit: 100 })) {
    if (prod.metadata && prod.metadata.suparank_product) products.add(prod.id);
  }
  const out = [];
  for await (const price of stripe.prices.list({ active: true, limit: 100 })) {
    const productId = typeof price.product === 'string' ? price.product : price.product?.id;
    if (!products.has(productId)) continue;
    if (price.lookup_key && price.lookup_key.startsWith(LOOKUP_PREFIX)) continue;
    out.push(price);
  }
  return out;
}

async function main() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error('STRIPE_SECRET_KEY not set. Aborting.');
    process.exit(1);
  }
  const mode = stripeKeyMode(key); // 'live' | 'test' | 'unknown'
  if (mode === 'unknown') {
    console.error('STRIPE_SECRET_KEY has no _live_/_test_ segment — cannot infer mode. Aborting.');
    process.exit(1);
  }

  const stripe = new Stripe(key, { apiVersion: API_VERSION });
  const manifest = buildPriceManifest();

  console.log(`\nStripe v2 price setup — mode: ${mode.toUpperCase()}${DRY ? '  (dry-run, nothing will be written)' : ''}`);
  console.log(`Prices in manifest: ${manifest.length}\n`);

  // 1) Ensure the (deduped) products.
  const productByKey = {};
  const uniqueProducts = [...new Map(manifest.map((m) => [m.product.key, m.product])).values()];
  for (const p of uniqueProducts) {
    productByKey[p.key] = await priceCatalog.ensureProduct(stripe, p, { dryRun: DRY, logger: console.log });
  }
  console.log('');

  // 2) Ensure the prices (looked up 10 keys per call).
  const existing = await priceCatalog.listByLookupKeys(stripe, manifest.map((m) => m.lookupKey));
  const envLines = [];
  const mismatches = [];
  for (const m of manifest) {
    const ex = existing.get(m.lookupKey);
    if (ex) {
      const problems = priceCatalog.priceProblems(ex, m, mode);
      if (problems.length) {
        mismatches.push({ m, problems, id: ex.id });
        console.log(`price    ${m.key.padEnd(28)} reuse   ${ex.id}  ⚠ MISMATCH (${problems.join(', ')}): archive it and re-run`);
      } else {
        console.log(`price    ${m.key.padEnd(28)} reuse   ${ex.id}  ${fmt(m)}`);
      }
      envLines.push(`# ${m.envVar}=${ex.id}`);
      continue;
    }
    if (DRY) {
      console.log(`price    ${m.key.padEnd(28)} CREATE  (dry-run) ${fmt(m)}  ${m.lookupKey}`);
      continue;
    }
    const created = await priceCatalog.createPrice(stripe, m, productByKey[m.product.key].id);
    console.log(`price    ${m.key.padEnd(28)} create  ${created.id}  ${fmt(m)}`);
    envLines.push(`# ${m.envVar}=${created.id}`);
  }

  console.log('\n─── Nothing to paste: the backend resolves these by lookup key at boot. ───');
  console.log('Optional overrides (only if you need to pin an id):\n');
  console.log(envLines.join('\n') || '# (none)');
  console.log('\n# Required on the server: STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (from the Stripe Dashboard).');

  if (mismatches.length > 0) {
    console.log('\n⚠⚠⚠  DO NOT SHIP AS-IS  ⚠⚠⚠');
    console.log(`${mismatches.length} price(s) hold a v2 lookup key at the WRONG amount/interval (prices are immutable):`);
    for (const { m, id } of mismatches) console.log(`  - ${m.key} (${id}) should be ${fmt(m)}`);
    console.log('Archive each in the Stripe Dashboard, then re-run this script to recreate them.');
  }

  // 3) Old SupaRank prices (v1 lookup keys or none) still active.
  if (ARCHIVE_LEGACY) {
    const legacy = await legacyPrices(stripe);
    console.log(`\nLegacy SupaRank prices still active: ${legacy.length}`);
    for (const p of legacy) {
      const amount = p.unit_amount != null ? `$${(p.unit_amount / 100).toFixed(2)}` : '?';
      const interval = p.recurring?.interval ? `/${p.recurring.interval}` : ' one-time';
      if (APPLY_ARCHIVE && !DRY) {
        await stripe.prices.update(p.id, { active: false });
        console.log(`  archived ${p.id}  ${amount}${interval}  ${p.lookup_key || ''}`);
      } else {
        console.log(`  would archive ${p.id}  ${amount}${interval}  ${p.lookup_key || ''}`);
      }
    }
    if (!APPLY_ARCHIVE) console.log('(dry run: add --apply-archive to archive them. Existing subscriptions keep working.)');
  }

  console.log('\nThen verify with:  node scripts/verifyStripePrices.js\n');
  if (DRY) console.log('(dry-run: no products or prices were created)\n');
  process.exit(mismatches.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('\nFAILED:', e.message);
  process.exit(1);
});
