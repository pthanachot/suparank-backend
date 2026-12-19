/**
 * Shared Stripe price configuration: a thin facade over the v2 price catalog
 * (services/billing/priceCatalog.js, px/SPEC.md P4).
 *
 * The exports keep their old names so callers do not change:
 *   - getPlanFromPriceId(id): resolved v2 plan prices, then the static legacy
 *     map (old test subscriptions still resolve). Never sellable.
 *   - PRICE_TO_PLAN: a LIVE view of the same mapping (legacy ids first, then
 *     the resolved v2 plan prices). Rebuilt whenever the catalog changes.
 *   - EXTRA_SEAT_PRICES[planId]: the v2 seat price for that plan (getter).
 *   - EXTRA_SEAT_PRICE_SET.has(id): true for any seat price, v2 or legacy.
 *
 * There are NO hardcoded fallback ids here any more (D20): a price that is not
 * resolved is null, and checkout answers 503 for it.
 */

const catalog = require('../services/billing/priceCatalog');
const { LEGACY_PRICE_IDS } = require('./stripeCatalog');

// ─── Plan prices ────────────────────────────────────────────────

const PRICE_TO_PLAN = {};

function rebuildPriceToPlan() {
  for (const k of Object.keys(PRICE_TO_PLAN)) delete PRICE_TO_PLAN[k];
  for (const [id, legacy] of Object.entries(LEGACY_PRICE_IDS)) {
    if (legacy.role === 'plan') PRICE_TO_PLAN[id] = legacy.planId;
  }
  // Retired v2 / env ids (never sellable) keep their plan too.
  for (const [id, r] of catalog.retiredEntries()) {
    if (r.role === 'plan' && r.planId) PRICE_TO_PLAN[id] = r.planId;
  }
  for (const e of catalog.resolvedEntries()) {
    if (e.role === 'plan') PRICE_TO_PLAN[e.priceId] = e.planId;
  }
}
rebuildPriceToPlan();
catalog.onChange(rebuildPriceToPlan);

function getPlanFromPriceId(priceId) {
  return catalog.planForPriceId(priceId);
}

// ─── Extra seat prices ──────────────────────────────────────────

const EXTRA_SEAT_PRICES = {};
for (const planId of ['standard-monthly', 'standard-yearly', 'pro-monthly', 'pro-yearly', 'agency-monthly', 'agency-yearly']) {
  Object.defineProperty(EXTRA_SEAT_PRICES, planId, {
    get: () => catalog.seatPriceIdForPlan(planId),
    enumerable: true,
  });
}

// Set-like: `has(id)` for webhook lookups (v2 seat prices and legacy seat ids).
const EXTRA_SEAT_PRICE_SET = Object.freeze({
  has: (priceId) => catalog.addOnKindForPriceId(priceId) === 'extra-seat',
});

module.exports = {
  PRICE_TO_PLAN,
  getPlanFromPriceId,
  EXTRA_SEAT_PRICES,
  EXTRA_SEAT_PRICE_SET,
};
