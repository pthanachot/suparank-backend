/**
 * Boot-time Stripe configuration validation (Phase 13 cutover safety).
 *
 * v2 (px/SPEC.md P4): price ids resolve at boot by lookup key with an env
 * override (services/billing/priceCatalog.js); there are no hardcoded fallback
 * ids any more. This validator still turns the config errors that would lose
 * revenue silently (live key without a webhook secret, a live key pointed at a
 * TEST price id) into a loud boot-time signal. A Stripe outage at boot is NOT
 * an error here: the catalog retries and the webhook answers 503 until ready.
 *
 * Pure over an env object so it is unit-testable (tests/stripeCatalog.test.js).
 * Wiring: index.js calls this at boot; in production a live-mode misconfig is
 * fatal (exit 1); in dev/test it only warns so a sk_test setup is never blocked.
 */

const {
  buildPriceManifest,
  TEST_MODE_FALLBACK_PRICE_IDS,
  OPTIONAL_PRICE_ENV_VARS,
  stripeKeyMode,
} = require('./stripeCatalog');

/**
 * @param {Object} [env=process.env]
 * @returns {{ ok: boolean, mode: 'live'|'test'|'unknown'|'none', errors: string[], warnings: string[] }}
 */
function validateStripeConfig(env = process.env) {
  const errors = [];
  const warnings = [];
  const key = env.STRIPE_SECRET_KEY;
  const mode = stripeKeyMode(key);

  if (mode === 'none') {
    return {
      ok: true, // not fatal — billing simply disabled (dev/CI)
      mode,
      errors,
      warnings: ['STRIPE_SECRET_KEY not set — billing/checkout endpoints will 500 until configured.'],
    };
  }

  if (mode === 'unknown') {
    // Neither _live_ nor _test_ in the key — cannot infer mode, so cannot safely
    // validate the price set. Warn loudly; do not claim the config is verified.
    warnings.push(
      'STRIPE_SECRET_KEY has an unrecognized shape (no _live_/_test_ segment) — cannot infer mode, '
      + 'so price/webhook config was NOT validated. Verify manually.'
    );
    return { ok: true, mode, errors, warnings };
  }

  const manifest = buildPriceManifest();

  if (mode === 'live') {
    // v2 (px/SPEC.md P4): price ids resolve by lookup key at boot
    // (services/billing/priceCatalog.js), so live mode no longer requires every
    // env var. Still fatal: no webhook secret, or an env var that points at a
    // TEST-MODE id (a live key would 404 it and drop the subscription).
    if (!env.STRIPE_WEBHOOK_SECRET) {
      errors.push(
        'Live key set but STRIPE_WEBHOOK_SECRET is missing — every webhook will 400, so '
        + 'subscriptions and credit grants will NEVER be recorded.'
      );
    }
    for (const m of manifest) {
      const val = env[m.envVar];
      if (val && TEST_MODE_FALLBACK_PRICE_IDS.has(val)) {
        errors.push(
          `${m.envVar} points at a TEST-MODE price id (${val}) while STRIPE_SECRET_KEY is LIVE — `
          + 'checkout will fail / the subscription will be dropped. Unset it (the lookup key '
          + `${m.lookupKey} resolves it) or set it to the live price id.`
        );
      }
    }
    // Retired price vars: not read for selling any more, but a stale test id on
    // them still signals a half-done cutover.
    for (const envVar of OPTIONAL_PRICE_ENV_VARS) {
      const val = env[envVar];
      if (val && TEST_MODE_FALLBACK_PRICE_IDS.has(val)) {
        errors.push(
          `${envVar} points at a TEST-MODE price id (${val}) while STRIPE_SECRET_KEY is LIVE — `
          + 'unset it or set it to the live price id.'
        );
      }
    }
    const autoCreate = String(env.STRIPE_CATALOG_AUTOCREATE || '').trim().toLowerCase() === 'on';
    if (!autoCreate) {
      warnings.push(
        'Live mode: prices resolve by lookup key (suparank_v2_*). Run scripts/createStripePrices.js '
        + 'once in live mode before the cutover; missing prices answer 503 at checkout.'
      );
    }
  } else {
    // Test mode: purely informational. Missing v2 prices are created at boot
    // (priceCatalog auto-create) unless STRIPE_CATALOG_AUTOCREATE=off.
    const set = manifest.filter((m) => env[m.envVar]).map((m) => m.envVar);
    if (set.length > 0) {
      warnings.push(
        `Test mode: ${set.length} price env override(s) set. An override whose Stripe price does not `
        + 'match the manifest is ignored and the v2 lookup key is used instead.'
      );
    }
  }

  return { ok: errors.length === 0, mode, errors, warnings };
}

/**
 * Boot wrapper: log the result and, in production, exit(1) on any error so the
 * process manager reports a clear failure instead of silently losing revenue.
 * Never throws in non-production.
 *
 * @param {Object} [opts]
 * @param {Object} [opts.env=process.env]
 * @param {Function} [opts.exit=process.exit]
 * @param {Object} [opts.logger=console]
 */
function assertStripeConfigAtBoot({ env = process.env, exit = process.exit, logger = console } = {}) {
  const { ok, mode, errors, warnings } = validateStripeConfig(env);

  for (const w of warnings) logger.warn(`[stripe-config] ⚠ ${w}`);
  for (const e of errors) logger.error(`[stripe-config] ✗ ${e}`);

  if (ok) {
    if (mode === 'live') logger.log('[stripe-config] LIVE mode — webhook secret set, no test price ids. ✓');
    return { ok, mode };
  }

  // Errors are only ever raised for a LIVE key, so !ok unambiguously means "a
  // live key with broken config" — dangerous in ANY environment (it charges/
  // drops against the real account), not just NODE_ENV=production. Abort boot so
  // the failure is loud, not a silent revenue leak on a mis-labeled env.
  logger.error('');
  logger.error('================================================');
  logger.error('FATAL: Stripe is in LIVE mode but mis-configured.');
  logger.error('Refusing to boot — fix the price env vars and restart.');
  logger.error('Run: node scripts/verifyStripePrices.js for a full report.');
  logger.error('================================================');
  exit(1);
  return { ok, mode };
}

module.exports = { validateStripeConfig, assertStripeConfigAtBoot };
