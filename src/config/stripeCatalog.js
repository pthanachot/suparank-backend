/**
 * Stripe price catalog — the single source of truth for the platform's live
 * price set (Phase 13 cutover tooling).
 *
 * The amounts are DERIVED from the tier configs (configTiers.js) and the credit
 * packs (creditPacks.js) so they can never drift from what the app charges and
 * entitles. `scripts/createStripePrices.js` uses this to create the prices,
 * `scripts/verifyStripePrices.js` uses it to preflight them, and
 * `validateStripeConfig.js` uses it to fail-fast on a half-configured cutover.
 *
 * This file does NOT talk to Stripe — it is pure config so it can be unit-tested
 * without a key or network (see tests/stripeCatalog.test.js).
 *
 * v2 (launch pricing, px/SPEC.md P4): services/billing/priceCatalog.js
 * resolves every manifest entry at boot (env override, else lookup_key, else
 * test-mode auto-create) and stripePrices.js is a facade over it.
 */

const { TIERS } = require('../scripts/configTiers');
const { CREDIT_PACKS } = require('./creditPacks');

const CURRENCY = 'usd';

/**
 * Classify a Stripe secret key by MODE, robust to both secret keys (sk_live_/
 * sk_test_) AND restricted keys (rk_live_/rk_test_ — which Stripe recommends).
 * Detection keys off the `_live_` / `_test_` segment, not the `sk_` prefix, so a
 * live restricted key is correctly treated as live (the earlier `sk_`-only check
 * left rk_live_ deploys unvalidated). Key random suffixes are alphanumeric with
 * no underscores, so the segment match is unambiguous.
 *
 * @returns {'live'|'test'|'unknown'|'none'}
 */
function stripeKeyMode(key) {
  if (!key) return 'none';
  if (key.includes('_live_')) return 'live';
  if (key.includes('_test_')) return 'test';
  return 'unknown';
}

/**
 * Catalog namespace (px/SPEC.md P4). v2 lookup keys are `suparank_v2_<key>`:
 * a fresh namespace, so no v2 key ever collides with an immutable v1 price
 * (for example the $99 Pro price that holds `suparank_pro_monthly`).
 */
const PRICE_VERSION = 'v2';
const LOOKUP_PREFIX = `suparank_${PRICE_VERSION}_`;

/** `pro-extra-seat-monthly` -> `STRIPE_PRO_EXTRA_SEAT_MONTHLY_PRICE_ID`. */
function envVarFor(key) {
  return `STRIPE_${String(key).toUpperCase().replace(/-/g, '_')}_PRICE_ID`;
}

/** `pro-extra-seat-monthly` -> `suparank_v2_pro_extra_seat_monthly`. */
function lookupKeyFor(key) {
  return `${LOOKUP_PREFIX}${String(key).replace(/-/g, '_')}`;
}

/**
 * Price env vars the runtime used to read that are no longer part of the v2
 * manifest. Live validation still rejects a stale TEST id on them.
 */
const OPTIONAL_PRICE_ENV_VARS = [
  'STRIPE_AGENCY_YEARLY_PRICE_ID',
  'STRIPE_AGENCY_EXTRA_SEAT_YEARLY_PRICE_ID',
  'STRIPE_CREDIT_PACK_SMALL_PRICE_ID',
  'STRIPE_CREDIT_PACK_MEDIUM_PRICE_ID',
  'STRIPE_CREDIT_PACK_LARGE_PRICE_ID',
];

/**
 * Price env vars of products v2 no longer sells, with what their ids mapped
 * to before v2 (the old stripePrices.js mapped every env id). An id still set
 * there keeps resolving as a RETIRED (never sellable) price, so a subscription
 * on it keeps its plan and its seat item still syncs.
 */
const RETIRED_PRICE_ENV_VARS = Object.freeze({
  STRIPE_AGENCY_YEARLY_PRICE_ID: { planId: 'agency-yearly', role: 'plan' },
  STRIPE_AGENCY_EXTRA_SEAT_YEARLY_PRICE_ID: { planId: 'agency-yearly', role: 'extra-seat' },
});

// The 'professional' tier is sold to customers as "Pro"; its plan-id prefix is
// `pro-*` (matches the planId values stored on Subscription and the frontend).
function tierCfg(key) {
  const t = TIERS.find((x) => x.tier === key);
  if (!t) throw new Error(`stripeCatalog: no tier config for '${key}'`);
  return t;
}

/**
 * Static LEGACY map (px/SPEC.md P4, D20). The test-mode ids that used to be
 * hardcoded fallbacks in stripePrices.js, plus three archived ids. They are
 * NEVER sellable again: they only resolve so old (test) subscriptions keep
 * their plan and their seat items still sync. Frozen historical ids.
 */
const LEGACY_PRICE_IDS = Object.freeze({
  // archived (v1 launch prices)
  price_1TCaUDPViW8Lznb8599QuBfr: { planId: 'pro-monthly', role: 'plan' }, // old $59/mo
  price_1TCaUDPViW8Lznb86MXvgr4Z: { planId: 'pro-yearly', role: 'plan' }, // old $564/yr
  price_1TXcfBPViW8Lznb8647tzgfh: { planId: 'agency-yearly', role: 'plan' }, // old $2,988/yr
  // v4.1 test fallbacks
  price_1TCaMYPViW8Lznb8OykrDOqY: { planId: 'standard-monthly', role: 'plan' },
  price_1TCaMYPViW8Lznb8SOYEOsk2: { planId: 'standard-yearly', role: 'plan' },
  price_1TqgFlPViW8Lznb83LUTC8zG: { planId: 'pro-monthly', role: 'plan' }, // $99/mo
  price_1TqgGgPViW8Lznb8WHz3pPqE: { planId: 'pro-yearly', role: 'plan' }, // $948/yr
  price_1TWnXePViW8Lznb8eesFJjnR: { planId: 'agency-monthly', role: 'plan' },
  price_1TqgGgPViW8Lznb8DwXr03Jq: { planId: 'agency-yearly', role: 'plan' }, // $2,868/yr
  // v4.1 extra-seat test fallbacks
  price_1TWnQNPViW8Lznb8af18ejPg: { planId: 'pro-monthly', role: 'extra-seat' },
  price_1TWnYAPViW8Lznb8it4FshGA: { planId: 'agency-monthly', role: 'extra-seat' },
});

/**
 * The same legacy ids as a Set. validateStripeConfig uses it to detect a live
 * key still pointed at a test price (the silent-drop failure mode).
 */
const TEST_MODE_FALLBACK_PRICE_IDS = new Set(Object.keys(LEGACY_PRICE_IDS));

/**
 * Build the v2 price manifest. Pure: reads only the tier/pack configs.
 *
 * Each entry:
 *   key         internal price key (`pro-monthly`, `agency-extra-client-monthly`, `credits-1k`)
 *   role        'plan' | 'extra-seat' | 'extra-client' | 'pack'
 *   planId      the plan the price belongs to (plans and add-ons), e.g. 'pro-monthly'
 *   tier        internal tier name for plan prices ('standard'|'professional'|'agency')
 *   sellable    true: checkout may put this price on a session
 *   envVar      optional override `STRIPE_<KEY>_PRICE_ID`
 *   product     { key, name } logical product grouping (metadata.suparank_product)
 *   unitAmount  integer cents (from the tier/pack config)
 *   currency    'usd'
 *   interval    'month' | 'year' | null (null = one-time payment)
 *   lookupKey   `suparank_v2_<key>`: idempotent create + resolve
 *   nickname    human label set on the Stripe price
 *   packCredits (packs only) credits granted, echoed to price metadata
 *
 * Agency has no yearly price (yearlyPrice null, P3) so it has no yearly entry
 * and no yearly seat. Standard has no extra seats (extraSeatPrice 0).
 */
function buildPriceManifest() {
  const tiers = [
    ['standard', tierCfg('standard')],
    ['pro', tierCfg('professional')],
    ['agency', tierCfg('agency')],
  ];
  const out = [];
  const entry = (e) => out.push({
    currency: CURRENCY,
    sellable: true,
    envVar: envVarFor(e.key),
    lookupKey: lookupKeyFor(e.key),
    ...e,
  });

  for (const [planKey, cfg] of tiers) {
    for (const interval of ['month', 'year']) {
      const amountUsd = interval === 'year' ? cfg.yearlyPrice : cfg.monthlyPrice;
      if (amountUsd == null || !(amountUsd > 0)) continue; // not sold on this interval
      const suffix = interval === 'year' ? 'yearly' : 'monthly';
      entry({
        key: `${planKey}-${suffix}`,
        role: 'plan',
        planId: `${planKey}-${suffix}`,
        tier: cfg.tier,
        product: { key: planKey, name: `SupaRank ${cfg.displayName}` },
        unitAmount: Math.round(amountUsd * 100),
        interval,
        nickname: `${cfg.displayName} (${suffix}, ${PRICE_VERSION})`,
      });
    }
  }

  // Extra clients (P6): Agency monthly only.
  const agy = tierCfg('agency');
  if (agy.extraClientPrice > 0) {
    entry({
      key: 'agency-extra-client-monthly',
      role: 'extra-client',
      planId: 'agency-monthly',
      product: { key: 'extra-client', name: 'SupaRank Extra Client Workspace' },
      unitAmount: Math.round(agy.extraClientPrice * 100),
      interval: 'month',
      nickname: `Extra client workspace, Agency (monthly, ${PRICE_VERSION})`,
    });
  }

  // Extra seats (P9): $10/mo on Pro and Agency monthly, $120/yr on Pro yearly.
  for (const [planKey, cfg] of tiers) {
    if (!(cfg.extraSeatPrice > 0)) continue;
    for (const interval of ['month', 'year']) {
      const planSold = interval === 'year' ? (cfg.yearlyPrice != null && cfg.yearlyPrice > 0) : cfg.monthlyPrice > 0;
      if (!planSold) continue;
      const suffix = interval === 'year' ? 'yearly' : 'monthly';
      entry({
        key: `${planKey}-extra-seat-${suffix}`,
        role: 'extra-seat',
        planId: `${planKey}-${suffix}`,
        product: { key: 'extra-seat', name: 'SupaRank Extra Editor Seat' },
        unitAmount: Math.round(cfg.extraSeatPrice * (interval === 'year' ? 12 : 1) * 100),
        interval,
        nickname: `Extra editor seat, ${cfg.displayName} (${suffix}, ${PRICE_VERSION})`,
      });
    }
  }

  // Credit packs (P14): one-time.
  for (const p of CREDIT_PACKS) {
    entry({
      key: p.id,
      role: 'pack',
      product: { key: 'credit-pack', name: 'SupaRank Credit Pack' },
      unitAmount: Math.round(p.priceUsd * 100),
      interval: null,
      nickname: `${p.label} top-up (${PRICE_VERSION})`,
      packCredits: p.credits,
    });
  }

  return out;
}

/**
 * Kept for the old call sites and tests: the yearly seat prices are now part
 * of the main manifest (Pro only; Agency has no yearly plan). Returns [].
 */
function buildOptionalPriceManifest() {
  return [];
}

module.exports = {
  buildPriceManifest,
  buildOptionalPriceManifest,
  TEST_MODE_FALLBACK_PRICE_IDS,
  LEGACY_PRICE_IDS,
  OPTIONAL_PRICE_ENV_VARS,
  RETIRED_PRICE_ENV_VARS,
  PRICE_VERSION,
  LOOKUP_PREFIX,
  envVarFor,
  lookupKeyFor,
  stripeKeyMode,
  CURRENCY,
};
