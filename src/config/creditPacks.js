/**
 * Credit top-up packs (launch pricing, px/SPEC.md P14).
 *
 * One-time purchases (Stripe `mode: 'payment'`) that add non-expiring
 * GENERAL credits to an organization. Paid plans only (PACKS_REQUIRE_PAID_TIER).
 *
 * Invariant (tests/creditPacksInvariant.test.js): a pack never sells a credit
 * for less than the highest paid plan's monthly price per credit, so buying
 * packs is never cheaper than upgrading.
 *
 * Stripe price ids come from the v2 price catalog (services/billing/
 * priceCatalog.js): an env override `STRIPE_<KEY>_PRICE_ID` (for example
 * STRIPE_CREDITS_1K_PRICE_ID) wins, otherwise the lookup key
 * `suparank_v2_credits_1k` resolves it. Until the catalog has a price the id
 * is null and checkout answers 503 (see billingController.createCreditPackCheckout).
 *
 * Fulfilment reads `metadata.credits` on the checkout session, so sessions
 * opened for the old packs (credits-5k / 15k / 50k) still fulfil.
 */

// ─── Pack catalog ───────────────────────────────────────────────

const PACK_DEFS = [
  { id: 'credits-1k', label: '1,000 credits', credits: 1000, priceUsd: 25 },
  { id: 'credits-3k', label: '3,000 credits', credits: 3000, priceUsd: 69 },
  { id: 'credits-10k', label: '10,000 credits', credits: 10000, priceUsd: 219 },
];

// Packs are sold to paid plans only (403 PACKS_PAID_ONLY on Free).
const PACKS_REQUIRE_PAID_TIER = true;

function catalogPriceId(id) {
  try {
    // Lazy: priceCatalog -> stripeCatalog -> creditPacks would be a cycle.
    return require('../services/billing/priceCatalog').priceIdFor(id) || null;
  } catch {
    return null;
  }
}

const CREDIT_PACKS = PACK_DEFS.map((def) => {
  const pack = { ...def, requiresPaidTier: PACKS_REQUIRE_PAID_TIER };
  // Not enumerable: the id is never serialised to the client by accident.
  Object.defineProperty(pack, 'stripePriceId', {
    get: () => catalogPriceId(def.id),
    enumerable: false,
  });
  return Object.freeze(pack);
});

function getPackById(id) {
  return CREDIT_PACKS.find((p) => p.id === id) || null;
}

/** Stripe price ids of the packs that are resolved right now. */
function creditPackPriceIds() {
  return new Set(CREDIT_PACKS.map((p) => p.stripePriceId).filter(Boolean));
}

module.exports = {
  CREDIT_PACKS,
  PACKS_REQUIRE_PAID_TIER,
  getPackById,
  creditPackPriceIds,
};
