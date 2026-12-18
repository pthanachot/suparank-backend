'use strict';

/**
 * v2 Stripe price catalog (launch pricing, px/SPEC.md P3, P4, P9, P14).
 *
 * The manifest is derived from configTiers + creditPacks (no drift), lives in
 * the `suparank_v2_*` lookup-key namespace, has no Agency yearly price, and
 * carries the extra-client add-on and the Pro yearly seat. validateStripeConfig
 * no longer requires every env var in live mode (prices resolve by lookup key
 * at boot); it still fails on a missing webhook secret or a TEST id on a live key.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildPriceManifest, TEST_MODE_FALLBACK_PRICE_IDS, LEGACY_PRICE_IDS, stripeKeyMode, envVarFor, lookupKeyFor,
} = require('../src/config/stripeCatalog');
const { validateStripeConfig, assertStripeConfigAtBoot } = require('../src/config/validateStripeConfig');
const { TIERS } = require('../src/scripts/configTiers');
const { CREDIT_PACKS } = require('../src/config/creditPacks');

// ─── Manifest is derived from the SSOT (no drift) ──────────────────────────

test('manifest has the 12 v2 prices with the correct env var names', () => {
  const m = buildPriceManifest();
  const byEnv = Object.fromEntries(m.map((x) => [x.envVar, x]));
  const expectedEnv = [
    'STRIPE_STANDARD_MONTHLY_PRICE_ID',
    'STRIPE_STANDARD_YEARLY_PRICE_ID',
    'STRIPE_PRO_MONTHLY_PRICE_ID',
    'STRIPE_PRO_YEARLY_PRICE_ID',
    'STRIPE_AGENCY_MONTHLY_PRICE_ID',
    'STRIPE_AGENCY_EXTRA_CLIENT_MONTHLY_PRICE_ID',
    'STRIPE_PRO_EXTRA_SEAT_MONTHLY_PRICE_ID',
    'STRIPE_PRO_EXTRA_SEAT_YEARLY_PRICE_ID',
    'STRIPE_AGENCY_EXTRA_SEAT_MONTHLY_PRICE_ID',
    'STRIPE_CREDITS_1K_PRICE_ID',
    'STRIPE_CREDITS_3K_PRICE_ID',
    'STRIPE_CREDITS_10K_PRICE_ID',
  ];
  assert.strictEqual(m.length, 12);
  assert.deepStrictEqual(Object.keys(byEnv).sort(), [...expectedEnv].sort());
  for (const x of m) assert.strictEqual(x.envVar, envVarFor(x.key));
});

test('P3: no Agency yearly price and no Agency yearly seat (annual closed)', () => {
  const keys = buildPriceManifest().map((x) => x.key);
  assert.ok(!keys.includes('agency-yearly'));
  assert.ok(!keys.includes('agency-extra-seat-yearly'));
  assert.strictEqual(TIERS.find((t) => t.tier === 'agency').yearlyPrice, null);
});

test('subscription amounts match configTiers monthly/yearly prices', () => {
  const m = buildPriceManifest();
  const byKey = Object.fromEntries(m.map((x) => [x.key, x]));
  const tier = (k) => TIERS.find((t) => t.tier === k);

  const cases = [
    ['standard-monthly', tier('standard').monthlyPrice, 'month'],
    ['standard-yearly', tier('standard').yearlyPrice, 'year'],
    ['pro-monthly', tier('professional').monthlyPrice, 'month'],
    ['pro-yearly', tier('professional').yearlyPrice, 'year'],
    ['agency-monthly', tier('agency').monthlyPrice, 'month'],
  ];
  for (const [key, usd, interval] of cases) {
    assert.ok(byKey[key], `missing ${key}`);
    assert.strictEqual(byKey[key].unitAmount, Math.round(usd * 100), `${key} amount`);
    assert.strictEqual(byKey[key].interval, interval, `${key} interval`);
    assert.strictEqual(byKey[key].currency, 'usd');
    assert.strictEqual(byKey[key].role, 'plan');
    assert.strictEqual(byKey[key].sellable, true);
  }
});

test('concrete expected cents match launch pricing (guards against config edits)', () => {
  const byKey = Object.fromEntries(buildPriceManifest().map((x) => [x.key, x.unitAmount]));
  // Launch pricing (px/SPEC.md P1): $29/$290, $129/$1,290, Agency $299 monthly only.
  assert.strictEqual(byKey['standard-monthly'], 2900);
  assert.strictEqual(byKey['standard-yearly'], 29000);
  assert.strictEqual(byKey['pro-monthly'], 12900);
  assert.strictEqual(byKey['pro-yearly'], 129000);
  assert.strictEqual(byKey['agency-monthly'], 29900);
  assert.strictEqual(byKey['agency-extra-client-monthly'], 1900);
});

test('P3: yearly = 10 x monthly (2 months free) on Standard and Pro', () => {
  for (const t of ['standard', 'professional']) {
    const cfg = TIERS.find((x) => x.tier === t);
    assert.strictEqual(cfg.yearlyPrice, cfg.monthlyPrice * 10, t);
  }
});

test('P9: extra-seat prices: $10/mo on Pro and Agency, $120/yr on Pro yearly, none on Standard', () => {
  const byKey = Object.fromEntries(buildPriceManifest().map((x) => [x.key, x]));
  const pro = byKey['pro-extra-seat-monthly'];
  const proYear = byKey['pro-extra-seat-yearly'];
  const agy = byKey['agency-extra-seat-monthly'];
  assert.strictEqual(pro.unitAmount, TIERS.find((t) => t.tier === 'professional').extraSeatPrice * 100);
  assert.strictEqual(agy.unitAmount, TIERS.find((t) => t.tier === 'agency').extraSeatPrice * 100);
  assert.strictEqual(pro.interval, 'month');
  assert.strictEqual(agy.interval, 'month');
  assert.strictEqual(pro.unitAmount, 1000);
  assert.strictEqual(proYear.unitAmount, 12000);
  assert.strictEqual(proYear.interval, 'year');
  assert.strictEqual(proYear.planId, 'pro-yearly');
  assert.ok(!byKey['standard-extra-seat-monthly']);
  for (const x of [pro, proYear, agy]) assert.strictEqual(x.role, 'extra-seat');
});

test('P6: the extra-client add-on is Agency monthly, $19, its own product', () => {
  const e = buildPriceManifest().find((x) => x.key === 'agency-extra-client-monthly');
  assert.strictEqual(e.role, 'extra-client');
  assert.strictEqual(e.planId, 'agency-monthly');
  assert.strictEqual(e.interval, 'month');
  assert.strictEqual(e.product.key, 'extra-client');
  assert.strictEqual(e.unitAmount, TIERS.find((t) => t.tier === 'agency').extraClientPrice * 100);
});

test('credit packs are one-time and match creditPacks priceUsd + credits', () => {
  const byKey = Object.fromEntries(buildPriceManifest().map((x) => [x.key, x]));
  for (const p of CREDIT_PACKS) {
    const entry = byKey[p.id];
    assert.ok(entry, `missing pack ${p.id}`);
    assert.strictEqual(entry.interval, null, `${p.id} must be one-time`);
    assert.strictEqual(entry.unitAmount, p.priceUsd * 100, `${p.id} amount`);
    assert.strictEqual(entry.packCredits, p.credits, `${p.id} credits`);
    assert.strictEqual(entry.role, 'pack');
  }
});

test('every entry has a unique lookup_key in the suparank_v2_ namespace', () => {
  const m = buildPriceManifest();
  const keys = m.map((x) => x.lookupKey);
  assert.strictEqual(new Set(keys).size, keys.length, 'lookup keys must be unique');
  for (const k of keys) assert.match(k, /^suparank_v2_[a-z0-9_]+$/);
  for (const x of m) assert.strictEqual(x.lookupKey, lookupKeyFor(x.key));
});

test('legacy ids are a static map (old test subscriptions resolve), never in the manifest', () => {
  assert.strictEqual(TEST_MODE_FALLBACK_PRICE_IDS.size, 11);
  assert.deepStrictEqual([...TEST_MODE_FALLBACK_PRICE_IDS].sort(), Object.keys(LEGACY_PRICE_IDS).sort());
  assert.strictEqual(LEGACY_PRICE_IDS.price_1TqgFlPViW8Lznb83LUTC8zG.planId, 'pro-monthly'); // old $99 Pro
  assert.strictEqual(LEGACY_PRICE_IDS.price_1TWnQNPViW8Lznb8af18ejPg.role, 'extra-seat');
});

// ─── validateStripeConfig ──────────────────────────────────────────────────

const LIVE = 'sk_live_abc';
const TEST = 'sk_test_abc';

// A live env with every override set to plausible live ids.
function liveEnvAllSet(overrides = {}) {
  const env = { STRIPE_SECRET_KEY: LIVE, STRIPE_WEBHOOK_SECRET: 'whsec_live', NODE_ENV: 'production' };
  for (const m of buildPriceManifest()) env[m.envVar] = `price_live_${m.key}`;
  return { ...env, ...overrides };
}

test('no key → ok with a warning (billing disabled, not fatal)', () => {
  const r = validateStripeConfig({});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mode, 'none');
  assert.strictEqual(r.warnings.length, 1);
});

test('test mode → ok with price vars unset (resolved by lookup key / auto-create)', () => {
  const r = validateStripeConfig({ STRIPE_SECRET_KEY: TEST });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mode, 'test');
  assert.strictEqual(r.errors.length, 0);
});

test('test mode with overrides set → informational warning only', () => {
  const r = validateStripeConfig({ STRIPE_SECRET_KEY: TEST, STRIPE_PRO_MONTHLY_PRICE_ID: 'price_x' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.warnings.some((w) => /Test mode/.test(w)));
});

test('unrecognized key shape (no _live_/_test_) → unknown, not validated', () => {
  const r = validateStripeConfig({ STRIPE_SECRET_KEY: 'garbagekey123' });
  assert.strictEqual(r.mode, 'unknown');
  assert.strictEqual(r.ok, true);
  assert.ok(r.warnings.some((w) => /unrecognized shape/.test(w)));
});

test('restricted LIVE key (rk_live_) is treated as live and validated', () => {
  const r = validateStripeConfig({ STRIPE_SECRET_KEY: 'rk_live_abc' }); // no webhook secret
  assert.strictEqual(r.mode, 'live');
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /STRIPE_WEBHOOK_SECRET/.test(e)));
});

test('restricted TEST key (rk_test_) is treated as test', () => {
  const r = validateStripeConfig({ STRIPE_SECRET_KEY: 'rk_test_abc' });
  assert.strictEqual(r.mode, 'test');
  assert.strictEqual(r.ok, true);
});

test('P4: live + webhook secret and NO price env vars → ok (lookup keys resolve at boot)', () => {
  const r = validateStripeConfig({ STRIPE_SECRET_KEY: LIVE, STRIPE_WEBHOOK_SECRET: 'whsec_live' });
  assert.strictEqual(r.ok, true, r.errors.join('; '));
  assert.ok(r.warnings.some((w) => /createStripePrices/.test(w)));
});

test('live + a retired var (old pack / agency yearly) set to a test id → error', () => {
  const env = liveEnvAllSet({ STRIPE_AGENCY_YEARLY_PRICE_ID: [...TEST_MODE_FALLBACK_PRICE_IDS][0] });
  const r = validateStripeConfig(env);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /STRIPE_AGENCY_YEARLY_PRICE_ID/.test(e)));
});

test('live + fully wired → ok', () => {
  const r = validateStripeConfig(liveEnvAllSet());
  assert.strictEqual(r.ok, true, r.errors.join('; '));
  assert.strictEqual(r.mode, 'live');
  assert.strictEqual(r.errors.length, 0);
});

test('live + missing webhook secret → error', () => {
  const env = liveEnvAllSet();
  delete env.STRIPE_WEBHOOK_SECRET;
  const r = validateStripeConfig(env);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /STRIPE_WEBHOOK_SECRET/.test(e)));
});

test('live + a price var still set to a TEST fallback id → error', () => {
  const testId = [...TEST_MODE_FALLBACK_PRICE_IDS][0];
  const env = liveEnvAllSet({ STRIPE_STANDARD_MONTHLY_PRICE_ID: testId });
  const r = validateStripeConfig(env);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => /TEST-MODE price id/.test(e) && e.includes('STRIPE_STANDARD_MONTHLY_PRICE_ID')));
});

// ─── stripeKeyMode ─────────────────────────────────────────────────────────

test('stripeKeyMode classifies sk_/rk_ live/test and none/unknown', () => {
  assert.strictEqual(stripeKeyMode('sk_live_x'), 'live');
  assert.strictEqual(stripeKeyMode('rk_live_x'), 'live');
  assert.strictEqual(stripeKeyMode('sk_test_x'), 'test');
  assert.strictEqual(stripeKeyMode('rk_test_x'), 'test');
  assert.strictEqual(stripeKeyMode(''), 'none');
  assert.strictEqual(stripeKeyMode(undefined), 'none');
  assert.strictEqual(stripeKeyMode('whatever'), 'unknown');
});

// ─── assertStripeConfigAtBoot (boot gate) ──────────────────────────────────

function fakeLogger() { return { warn() {}, error() {}, log() {} }; }

test('boot: live without a webhook secret exits(1) even when NODE_ENV is NOT production', () => {
  let code = null;
  assertStripeConfigAtBoot({
    env: { STRIPE_SECRET_KEY: 'sk_live_x', NODE_ENV: 'staging' },
    exit: (c) => { code = c; },
    logger: fakeLogger(),
  });
  assert.strictEqual(code, 1);
});

test('boot: fully-wired live does NOT exit', () => {
  let code = null;
  assertStripeConfigAtBoot({ env: liveEnvAllSet(), exit: (c) => { code = c; }, logger: fakeLogger() });
  assert.strictEqual(code, null);
});

test('boot: test mode never exits (dev/CI safe)', () => {
  let code = null;
  assertStripeConfigAtBoot({ env: { STRIPE_SECRET_KEY: 'sk_test_x' }, exit: (c) => { code = c; }, logger: fakeLogger() });
  assert.strictEqual(code, null);
});

// ─── Drift guards ─────────────────────────────────────────────────────────

test('D20: stripePrices.js and creditPacks.js hold NO hardcoded price ids or env fallbacks', () => {
  const cfgDir = path.join(__dirname, '..', 'src', 'config');
  for (const f of ['stripePrices.js', 'creditPacks.js']) {
    const src = fs.readFileSync(path.join(cfgDir, f), 'utf8');
    assert.ok(!/'price_[A-Za-z0-9]+'/.test(src), `${f} must not hardcode a price id`);
    assert.ok(!/process\.env\.STRIPE_/.test(src), `${f} must not read price env vars (the catalog does)`);
  }
});

test('the legacy map holds exactly the old hardcoded literals (frozen history)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'config', 'stripeCatalog.js'), 'utf8');
  const literals = new Set((src.match(/\b(price_1[A-Za-z0-9]{20,})\b/g) || []));
  assert.deepStrictEqual([...TEST_MODE_FALLBACK_PRICE_IDS].sort(), [...literals].sort());
});

test('the Stripe scripts are committed (not ignored) and hold no secrets', () => {
  const root = path.join(__dirname, '..');
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  for (const f of ['createStripePrices.js', 'verifyStripePrices.js']) {
    assert.ok(ignore.includes(`!/scripts/${f}`), `${f} must be re-included in .gitignore`);
    const src = fs.readFileSync(path.join(root, 'scripts', f), 'utf8');
    assert.ok(!/sk_(live|test)_[A-Za-z0-9]{8,}/.test(src), `${f} must not hold a key`);
    assert.ok(!/whsec_[A-Za-z0-9]{8,}/.test(src), `${f} must not hold a webhook secret`);
  }
});

// ─── Deploy review: an incomplete auto-create is retried, a bounded number of times ──

test('start(): a healthy init with unresolved auto-create prices retries (bounded); live without auto-create does not loop', () => {
  const { retryDecision, INCOMPLETE_RETRY_MAX } = require('../src/services/billing/priceCatalog');
  assert.strictEqual(retryDecision({ ok: false, source: 'stripe', allResolved: false, autoCreate: true }), 'retry');
  assert.strictEqual(retryDecision({ ok: true, source: 'persisted', allResolved: true, autoCreate: false }), 'retry', 'a persisted map keeps retrying Stripe');
  assert.strictEqual(retryDecision({ ok: true, source: 'stripe', allResolved: false, autoCreate: true, incompleteRetries: 0 }), 'incomplete');
  assert.strictEqual(retryDecision({ ok: true, source: 'stripe', allResolved: false, autoCreate: true, incompleteRetries: INCOMPLETE_RETRY_MAX }), 'done', 'capped');
  assert.strictEqual(retryDecision({ ok: true, source: 'stripe', allResolved: false, autoCreate: false }), 'done', 'live mode never auto-creates by default');
  assert.strictEqual(retryDecision({ ok: true, source: 'stripe', allResolved: true, autoCreate: true }), 'done');
});

test('a catalog change clears the cached GET /billing/prices answer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'controllers', 'billingController.js'), 'utf8');
  assert.match(src, /priceCatalog\.onChange\(\(\) => \{ _priceCache = null; _priceCacheExpiry = 0; \}\)/);
});
