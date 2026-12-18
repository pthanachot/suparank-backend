/**
 * featureReadiness: env and dependency readiness per launch flag
 * (pricing launch S1, px/SPEC.md; design in px/understand/switchon.md 9.1).
 *
 * A flag can be `implemented: true` in code (scripts/configFeatureFlags.js)
 * while the platform still lacks what the feature needs to work: Cloudflare
 * for custom domains, a live Stripe key and the Connect webhook secret for
 * client billing. Such a feature "opens itself" the moment its env lands,
 * with no code change.
 *
 * WHERE THIS IS READ (entry surfaces only):
 *   - middleware/permissions.requireFeature (route gate, 404 FEATURE_NOT_READY).
 *     Routes that create something (add a domain, onboard to Connect, create
 *     a client plan) always need readiness. Routes that manage what an org
 *     already has (list or delete domains, Connect status and disconnect,
 *     console reads, "Stop client billing") are declared
 *     `{ readiness: 'manage' }` and pass when the org has something set up
 *     (hasExistingSetup), so an env var lost after launch never locks an
 *     agency out of its live domains or billed clients.
 *   - GET /api/org/feature-flags (orgMemberController.listFeatureFlags)
 *   - the public tenant checkout (clientCheckoutController.resolveGatedOrg)
 *   - Stripe Connect onboarding (connectController._gate)
 *   - the admin readiness board (platformAdminService.getWhiteLabelReadiness)
 *
 * NEVER from flagService.isFlagLive or the runtime paths that use it
 * (tenant host resolution, sender identity, lifecycle crons, restore). An env
 * var lost after launch must not de-tenant live agency domains, change the
 * sender of client mail or skip offboarding. Those paths keep reading the
 * flag only.
 *
 * Dependencies:
 *   flags     another flag must be live (enabled && implemented)
 *   features  another feature must be OPEN (live AND ready, recursively)
 * The graph is acyclic (tests/featureReadiness.test.js guards it); a cycle
 * would read as "not ready" rather than loop.
 */

const { stripeKeyMode } = require('../config/stripeCatalog');

const present = (env, name) => typeof env[name] === 'string' && env[name].trim() !== '';

/**
 * Per-feature requirements. `env` entries are groups: every name in a group
 * must be set, and a missing group is reported once with its label (so the
 * admin board keeps its existing wording).
 */
const REQUIREMENTS = Object.freeze({
  // Cloudflare for SaaS + the neutral CNAME target. The frontend half
  // (NEXT_PUBLIC_TENANT_DOMAINS_ENABLED, TENANT_EDGE_SECRET) is not visible
  // here; the admin board lists it as a frontend checklist item.
  customDomains: {
    env: [
      { names: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ZONE_ID'], label: 'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID' },
      { names: ['CF_FALLBACK_ORIGIN'], label: 'CF_FALLBACK_ORIGIN' },
    ],
    flags: [{ key: 'whiteLabel', label: 'whiteLabel flag' }],
  },
  // Tenant templates and the "Agency name <platform address>" sender need
  // nothing new. Sender DOMAINS wait for BREVO_API_KEY, and that card already
  // answers 503 on its own (emailDomainController), so it is not gated here.
  whiteLabelEmail: {},
  // Client billing through Stripe Connect. Money moves on the agency's
  // account, so a test key never opens it in production (a client would get
  // access with a test card). Checkout is tenant-host only, so it also needs
  // custom domains open, and the offboarding promise needs dataExport.
  saasMode: {
    env: [
      { names: ['STRIPE_SECRET_KEY'], label: 'STRIPE_SECRET_KEY' },
      { names: ['STRIPE_WEBHOOK_SECRET'], label: 'STRIPE_WEBHOOK_SECRET' },
      { names: ['STRIPE_CONNECT_WEBHOOK_SECRET'], label: 'STRIPE_CONNECT_WEBHOOK_SECRET' },
    ],
    stripeLive: true,
    flags: [{ key: 'dataExport', label: 'dataExport flag (launch it first)' }],
    features: [{ key: 'customDomains', label: 'customDomains open (live and set up)' }],
  },
  dataExport: {},
});

const STRIPE_LIVE_LABEL = 'a live Stripe key (STRIPE_SECRET_KEY is not a live key)';

/**
 * Outside production only, SAAS_ALLOW_TEST_STRIPE=true lets a test key open
 * client billing (local and staging rigs). Production always needs live.
 */
function _testStripeAllowed(env) {
  return env.NODE_ENV !== 'production' && String(env.SAAS_ALLOW_TEST_STRIPE || '').trim().toLowerCase() === 'true';
}

/** Env-only missing labels (sync, no database). Unknown keys need nothing. */
function envMissing(key, env = process.env) {
  const req = REQUIREMENTS[key];
  if (!req) return [];
  const missing = [];
  for (const group of req.env || []) {
    if (!group.names.every((n) => present(env, n))) missing.push(group.label);
  }
  if (req.stripeLive && present(env, 'STRIPE_SECRET_KEY')) {
    const mode = stripeKeyMode(env.STRIPE_SECRET_KEY.trim());
    if (mode !== 'live' && !_testStripeAllowed(env)) missing.push(STRIPE_LIVE_LABEL);
  }
  return missing;
}

function _defaultIsFlagLive() {
  // Lazy: flagService pulls in mongoose models, keep this module cheap to load.
  return require('./flagService').isFlagLive;
}

/**
 * Full readiness for one feature: env plus dependency flags/features.
 * Does NOT include the feature's own flag (see isOpen).
 *
 * @returns {Promise<{ ready: boolean, missing: string[] }>}
 */
async function readiness(key, { env = process.env, isFlagLive = _defaultIsFlagLive(), _seen = new Set() } = {}) {
  if (_seen.has(key)) return { ready: false, missing: [`dependency cycle at ${key}`] };
  const seen = new Set(_seen).add(key);
  const req = REQUIREMENTS[key] || {};
  const missing = envMissing(key, env);
  for (const f of req.flags || []) {
    let live = false;
    try {
      live = await isFlagLive(f.key);
    } catch {
      live = false; // fail closed: an entry surface stays shut on a lookup error
    }
    if (!live) missing.push(f.label);
  }
  for (const dep of req.features || []) {
    const open = await isOpen(dep.key, { env, isFlagLive, _seen: seen });
    if (!open) missing.push(dep.label);
  }
  return { ready: missing.length === 0, missing };
}

/** Feature flag live AND ready. */
async function isOpen(key, { env = process.env, isFlagLive = _defaultIsFlagLive(), _seen } = {}) {
  let live = false;
  try {
    live = await isFlagLive(key);
  } catch {
    live = false;
  }
  if (!live) return false;
  const r = await readiness(key, { env, isFlagLive, _seen });
  return r.ready;
}

/** True when the key has readiness requirements of any kind. */
function hasRequirements(key) {
  const req = REQUIREMENTS[key];
  if (!req) return false;
  return Boolean((req.env && req.env.length) || req.stripeLive || (req.flags && req.flags.length) || (req.features && req.features.length));
}

/**
 * Does the org already have something under this feature that it must be
 * able to see and wind down, whatever the platform setup says?
 *   customDomains  any Domain row (any status)
 *   saasMode       a Connect account, an agency plan, a client subscription
 *                  (any status) or a client-provisioned workspace
 * Other keys: false. A bad id or a lookup error: false (the route then stays
 * on "not set up yet", which is what an org with nothing set up sees anyway).
 * Read only by requireFeature's 'manage' routes, and only while not ready.
 */
async function hasExistingSetup(key, orgId) {
  if (key !== 'customDomains' && key !== 'saasMode') return false;
  // Lazy: models pull in mongoose; keep this module cheap to load.
  const mongoose = require('mongoose');
  if (!orgId || !mongoose.isValidObjectId(orgId)) return false;
  const one = (q) => q.select('_id').lean();
  try {
    if (key === 'customDomains') {
      const Domain = require('../models/Domain');
      return !!(await one(Domain.findOne({ organizationId: orgId })));
    }
    const Organization = require('../models/Organization');
    const AgencyPlan = require('../models/AgencyPlan');
    const ClientSubscription = require('../models/ClientSubscription');
    const Workspace = require('../models/Workspace');
    if (await one(Organization.findOne({ _id: orgId, stripeConnectAccountId: { $type: 'string', $ne: '' } }))) return true;
    if (await one(AgencyPlan.findOne({ organizationId: orgId }))) return true;
    if (await one(ClientSubscription.findOne({ organizationId: orgId }))) return true;
    return !!(await one(Workspace.findOne({ organizationId: orgId, clientProvisionedSubId: { $type: 'string' } })));
  } catch (err) {
    console.error(`[featureReadiness] hasExistingSetup(${key}) failed:`, err && err.message);
    return false;
  }
}

/** Error body for a gated entry surface. 404 keeps older frontends on their "coming soon" card. */
const NOT_READY_BODY = Object.freeze({ error: 'Feature not set up yet', code: 'FEATURE_NOT_READY' });

module.exports = {
  REQUIREMENTS,
  STRIPE_LIVE_LABEL,
  NOT_READY_BODY,
  envMissing,
  readiness,
  isOpen,
  hasRequirements,
  hasExistingSetup,
};
