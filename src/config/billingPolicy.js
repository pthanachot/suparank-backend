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
});

// ─── Extra clients (P6) ─────────────────────────────────────────
// New tracked prompts per month each extra client adds (churn guard, K2).
const EXTRA_CLIENT_MONTHLY_PROMPTS = 100;
// Above this many clients in total (base workspaces + extras) the UI offers
// "Talk to sales" and an admin sets Organization.entitlementOverrides.
const SALES_CLIENT_THRESHOLD = 40;
const SALES_CONTACT_URL = 'mailto:sales@suparank.ai?subject=More%20than%2040%20clients';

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

// ─── Plan keys ──────────────────────────────────────────────────
// Public plan name (checkout body, prices API) <-> internal tier name.
const PLAN_TO_TIER = Object.freeze({ standard: 'standard', pro: 'professional', agency: 'agency' });
const TIER_TO_PLAN = Object.freeze({ standard: 'standard', professional: 'pro', agency: 'agency' });

module.exports = {
  TRIAL_DAYS,
  TRIAL_TIERS,
  TRIAL_CAPS,
  EXTRA_CLIENT_MONTHLY_PROMPTS,
  SALES_CLIENT_THRESHOLD,
  SALES_CONTACT_URL,
  REFUND_FULL_BELOW,
  REFUND_WINDOW_DAYS,
  FOUNDING_SLOTS,
  FOUNDING_LOCK_MONTHS,
  FOUNDING_TIERS,
  THREE_DS_TIERS,
  PLAN_TO_TIER,
  TIER_TO_PLAN,
};
