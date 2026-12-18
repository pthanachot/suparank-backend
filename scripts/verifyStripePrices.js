#!/usr/bin/env node
/**
 * Preflight verification for the v2 Stripe catalog (px/SPEC.md P4). Read-only:
 * safe to run any time, in any mode.
 *
 * Checks, for the CURRENT STRIPE_SECRET_KEY:
 *   1) config-level: key mode, webhook secret, no TEST price id on a live key
 *      (delegates to validateStripeConfig),
 *   2) resolution: every manifest price resolves exactly as the backend does at
 *      boot (env override that matches, else the v2 lookup key), and its amount
 *      / currency / interval / livemode / active state match the manifest.
 *      Nothing is created here (auto-create is off for this run).
 *
 * Exit 0 only if config is clean AND every price resolves, so it can gate a
 * deploy step. Run it after scripts/createStripePrices.js.
 *
 * Usage (from backend/):
 *   node scripts/verifyStripePrices.js
 */

require('dotenv').config();
const Stripe = require('stripe');
const { buildPriceManifest, stripeKeyMode } = require('../src/config/stripeCatalog');
const { validateStripeConfig } = require('../src/config/validateStripeConfig');
const priceCatalog = require('../src/services/billing/priceCatalog');
const API_VERSION = require('../src/config/stripeApiVersion');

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

  // 1) Config-level checks.
  console.log(`\nStripe preflight — mode: ${mode.toUpperCase()}\n`);
  const cfg = validateStripeConfig(process.env);
  cfg.warnings.forEach((w) => console.warn(`  ⚠ ${w}`));
  cfg.errors.forEach((e) => console.error(`  ✗ ${e}`));
  if (cfg.warnings.length || cfg.errors.length) console.log('');

  // 2) Resolve like the backend does at boot, without creating anything.
  const stripe = new Stripe(key, { apiVersion: API_VERSION });
  const manifest = buildPriceManifest();
  console.log(`Resolving ${manifest.length} prices against Stripe…\n`);
  const { resolved, problems } = await priceCatalog.resolveAll({
    stripe, env: process.env, mode, autoCreate: false, logger: () => {},
  });

  let failures = 0;
  for (const m of manifest) {
    const r = resolved[m.key];
    if (r) {
      console.log(`✓ ${m.key.padEnd(28)} ${r.priceId}  $${(m.unitAmount / 100).toFixed(2)}${m.interval ? '/' + m.interval : ' one-time'}  (${r.source})`);
    } else {
      failures++;
      const why = problems.filter((p) => p.key === m.key).map((p) => p.problem).join('; ') || 'not resolved';
      console.log(`✗ ${m.key.padEnd(28)} ${why}`);
    }
  }
  // Overrides that were ignored are worth seeing even when the key resolved.
  for (const p of problems.filter((x) => resolved[x.key])) console.log(`  ⚠ ${p.key}: ${p.problem}`);

  const clean = failures === 0 && cfg.ok;
  console.log('');
  if (clean) {
    console.log('✓ ALL GOOD — config clean and every price resolves and matches the manifest.\n');
  } else {
    console.log(`✗ ${failures} price problem(s)${cfg.ok ? '' : ' + config errors'}. Run scripts/createStripePrices.js, fix and re-run.\n`);
  }
  process.exit(clean ? 0 : 1);
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
