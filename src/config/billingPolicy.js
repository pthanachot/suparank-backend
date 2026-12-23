/**
 * Platform billing policy constants (launch pricing, px/SPEC.md P5-P16).
 *
 * Pure config: no Stripe, no database. Every number here is a decision made
 * for the owner on 2026-12-18 and is changeable in one place.
 */

// ─── Trial (P11) ────────────────────────────────────────────────
const TRIAL_DAYS = 14;
// Internal tier names. Pro trials on monthly and yearly; Agency is monthly only.
const TRIAL_TIERS = Object.freeze(['professional', 'agency']);
// Caps while a subscription is `trialing`. Each is min(plan, cap).
// maxAiTrackerDailyPrompts is in daily-equivalents (75 daily = 375 weekly units).
const TRIAL_CAPS = Object.freeze({
  maxWorkspaces: 3,
  maxArticlesPerMonth: 10,
  maxAiTrackerDailyPrompts: 75,
  creditsPerMonth: 1000,
  maxVisibilityAuditsPerMonth: 5,
});
// Limits whose ABSENCE means none, not unlimited (each unit is a paid scan):
// the trial overlay never turns a missing value into its cap.
const MISSING_MEANS_NONE = Object.freeze(['maxVisibilityAuditsPerMonth']);

// ─── Extra clients (P6) ─────────────────────────────────────────
// New tracked prompts per month each extra client adds (churn guard, K2).
const EXTRA_CLIENT_MONTHLY_PROMPTS = 100;
// Above this many clients in total (base workspaces + extras) the UI offers
// "Talk to sales" and an admin sets Organization.entitlementOverrides.
const SALES_CLIENT_THRESHOLD = 40;
// Review fix: one mailbox for "Talk to sales" everywhere (the pricing page's
// SALES_HREF uses support@; no sales@ mailbox is known to exist).
const SALES_CONTACT_URL = 'mailto:support@suparank.ai?subject=More%20than%2040%20clients';

// ─── Refunds (P12) ──────────────────────────────────────────────
const REFUND_FULL_BELOW = 0.2; // usage share under which the last invoice is refunded in full
const REFUND_WINDOW_DAYS = 30; // counted from the first paid invoice

// ─── Founding offer (P13) ───────────────────────────────────────
const FOUNDING_SLOTS = 50;
const FOUNDING_LOCK_MONTHS = 24;
const FOUNDING_TIERS = Object.freeze(['agency']);

// ─── Checkout risk (P16) ────────────────────────────────────────
// 3DS is requested on the INITIAL checkout of these tiers only (never on
// renewals, where it would push off-session invoices into requires_action).
const THREE_DS_TIERS = Object.freeze(['agency']);

// ─── Test-mode Stripe key in production (deploy review) ─────────
// Production runs a TEST Stripe key until the live cutover. A test card
// (4242) must not buy real vendor spend (credit packs), Agency features
// (white-label email, client emails) or plans there: checkout, packs, extra
// clients, extra seats and upgrades answer 503 BILLING_TEST_MODE unless the
// owner's email or the org id is on BILLING_TEST_CHECKOUT_ALLOWLIST
// (comma-separated; '*' lifts the guard for everyone).
const TEST_MODE_CHECKOUT_BODY = Object.freeze({
  error: 'Checkout is not open yet. Contact support to get access.',
  code: 'BILLING_TEST_MODE',
});

/**
 * True when a paid change must be refused: NODE_ENV production, a test
 * Stripe key, and neither the email nor the org id is allowlisted. Pure.
 */
function testModeCheckoutBlocked({ env = process.env, email = null, orgId = null } = {}) {
  if (env.NODE_ENV !== 'production') return false;
  const key = String(env.STRIPE_SECRET_KEY || '');
  if (!(key.startsWith('sk_test_') || key.startsWith('rk_test_'))) return false;
  const allow = String(env.BILLING_TEST_CHECKOUT_ALLOWLIST || '')
    .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (allow.includes('*')) return false;
  if (email && allow.includes(String(email).trim().toLowerCase())) return false;
  if (orgId && allow.includes(String(orgId).trim().toLowerCase())) return false;
  return true;
}

/** True on a LIVE Stripe key (sk_live_ / rk_live_). Pure. */
function stripeLive(env = process.env) {
  const key = String(env.STRIPE_SECRET_KEY || '');
  return key.startsWith('sk_live_') || key.startsWith('rk_live_');
}

// ─── Plan keys ──────────────────────────────────────────────────
// Public plan name (checkout body, prices API) <-> internal tier name.
const PLAN_TO_TIER = Object.freeze({ standard: 'standard', pro: 'professional', agency: 'agency' });
const TIER_TO_PLAN = Object.freeze({ standard: 'standard', professional: 'pro', agency: 'agency' });

module.exports = {
  TRIAL_DAYS,
  TRIAL_TIERS,
  TRIAL_CAPS,
  MISSING_MEANS_NONE,
  EXTRA_CLIENT_MONTHLY_PROMPTS,
  SALES_CLIENT_THRESHOLD,
  SALES_CONTACT_URL,
  REFUND_FULL_BELOW,
  REFUND_WINDOW_DAYS,
  FOUNDING_SLOTS,
  FOUNDING_LOCK_MONTHS,
  FOUNDING_TIERS,
  THREE_DS_TIERS,
  TEST_MODE_CHECKOUT_BODY,
  testModeCheckoutBlocked,
  stripeLive,
  PLAN_TO_TIER,
  TIER_TO_PLAN,
};
