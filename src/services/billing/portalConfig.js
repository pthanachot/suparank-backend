'use strict';

/**
 * Stripe customer portal configuration (pricing launch money/security review).
 *
 * A portal session without `configuration` uses the Dashboard's default
 * configuration. That one had plan switching on (the old app opened the
 * subscription_update flow with the v4.1 products), so the plain portal
 * ("Update" card button, past_due banner) still let a Standard subscriber
 * switch to a legacy $99 Pro or a closed Agency yearly price. Plan changes
 * happen in the app only (POST /billing/change-plan, P10).
 *
 * The app now owns its configuration: found by metadata
 * (suparank_portal=v2) or created once, with plan switching OFF and card
 * update, invoice history, customer details and cancel (at period end) ON.
 * Every billingPortal.sessions.create passes its id. Env
 * STRIPE_PORTAL_CONFIGURATION_ID overrides the lookup (an owner-made
 * configuration). The id is cached per Stripe key mode.
 */

const TAG_KEY = 'suparank_portal';
const TAG_VALUE = 'v2';

let _cached = null; // { mode, id }
let _inflight = null;

function _mode(env = process.env) {
  const key = String(env.STRIPE_SECRET_KEY || '');
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) return 'live';
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return 'test';
  return 'none';
}

/** The parameters of the app's configuration (pure, exported for tests). */
function configurationParams({ appUrl = '' } = {}) {
  const params = {
    features: {
      subscription_update: { enabled: false },
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ['email', 'address', 'tax_id'] },
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
    },
    metadata: { [TAG_KEY]: TAG_VALUE },
  };
  const base = String(appUrl || '').replace(/\/+$/, '');
  if (/^https:\/\//.test(base)) {
    params.business_profile = {
      privacy_policy_url: `${base}/privacy`,
      terms_of_service_url: `${base}/terms`,
    };
  }
  if (/^https?:\/\//.test(base)) params.default_return_url = `${base}/settings/billing`;
  return params;
}

/** True for a configuration this module made (and plan switching is off). */
function isOurs(cfg) {
  return Boolean(cfg && cfg.active !== false && cfg.metadata && cfg.metadata[TAG_KEY] === TAG_VALUE
    && !(cfg.features && cfg.features.subscription_update && cfg.features.subscription_update.enabled));
}

async function _findExisting(stripe) {
  let startingAfter = null;
  for (let page = 0; page < 10; page++) {
    const res = await stripe.billingPortal.configurations.list({
      active: true, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const data = (res && res.data) || [];
    const hit = data.find(isOurs);
    if (hit) return hit;
    if (!res || !res.has_more || !data.length) return null;
    startingAfter = data[data.length - 1].id;
  }
  return null;
}

/**
 * The configuration id for portal sessions. Finds or creates it once per key
 * mode. Throws when Stripe cannot give one: the caller must NOT open the
 * default portal then (it would offer the plan picker).
 *
 * @param {object} stripe  a Stripe client
 * @param {object} [opts]
 * @param {string} [opts.appUrl]
 * @param {object} [opts.env]
 * @returns {Promise<string>}
 */
async function ensurePortalConfiguration(stripe, { appUrl = '', env = process.env } = {}) {
  const override = typeof env.STRIPE_PORTAL_CONFIGURATION_ID === 'string' ? env.STRIPE_PORTAL_CONFIGURATION_ID.trim() : '';
  if (override) return override;
  const mode = _mode(env);
  if (_cached && _cached.mode === mode) return _cached.id;
  if (_inflight) return _inflight;
  _inflight = (async () => {
    try {
      let cfg = await _findExisting(stripe);
      if (!cfg) {
        cfg = await stripe.billingPortal.configurations.create(
          configurationParams({ appUrl }),
          { idempotencyKey: `suparank-portal-${TAG_VALUE}-${mode}` },
        );
        console.log(`[billing] created the customer portal configuration ${cfg.id} (${mode}, plan switching off)`);
      }
      if (!cfg || !cfg.id) throw new Error('Stripe returned no portal configuration');
      _cached = { mode, id: cfg.id };
      return cfg.id;
    } finally {
      _inflight = null;
    }
  })();
  return _inflight;
}

function _resetForTests() {
  _cached = null;
  _inflight = null;
}

module.exports = {
  ensurePortalConfiguration,
  configurationParams,
  isOurs,
  TAG_KEY,
  TAG_VALUE,
  _resetForTests,
};
