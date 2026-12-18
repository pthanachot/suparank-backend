/**
 * Platform-admin fleet views (Phase 19B) — read-only aggregations for the
 * platform operator (NOT an agency): the tenant list and the white-label health
 * board. Admin-gated (adminMiddleware); not saasMode-gated (a platform tool),
 * though most signals are empty until SaaS mode is live.
 */

const Organization = require('../models/Organization');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const Domain = require('../models/Domain');
const BrandConfig = require('../models/BrandConfig');
const ClientSubscription = require('../models/ClientSubscription');
const { BILLED_STATUSES } = require('./workspaceQuotaService');
const { _primarySub, _monthlyCents, MRR_STATUSES } = require('./agencyConsoleService');

// Escape regex metachars so `search` is matched as a literal substring — never a
// caller-controlled pattern (avoids ReDoS / a malformed pattern 500ing the list).
function _escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Tenant list ────────────────────────────────────────────────

/**
 * Per-org client rollup — REUSES Part A's primary-sub collapse + MRR rules so
 * the fleet view and the per-agency console can never disagree. clientCount =
 * distinct workspaces whose primary sub has access; mrrByCurrency sums only
 * priced, MRR-eligible (paying, non-trial) primaries.
 */
function _summariseOrgClientSubs(subs, planById) {
  if (!subs.length) return { clientCount: 0, mrrByCurrency: {} };
  const byWs = new Map();
  for (const s of subs) {
    const k = String(s.workspaceId);
    if (!byWs.has(k)) byWs.set(k, []);
    byWs.get(k).push(s);
  }
  let clientCount = 0;
  const mrrByCurrency = {};
  for (const wsSubs of byWs.values()) {
    const primary = _primarySub(wsSubs);
    if (BILLED_STATUSES.includes(primary.status)) clientCount++;
    if (MRR_STATUSES.includes(primary.status)) {
      const plan = primary.agencyPlanId ? planById.get(String(primary.agencyPlanId)) : null;
      const cents = plan ? _monthlyCents(plan) : 0;
      if (cents > 0) {
        // Only positive MRR adds a currency key — identical to the console, so a
        // zero-priced plan never makes the two views disagree on key presence.
        const cur = (plan.currency || 'usd').toLowerCase();
        mrrByCurrency[cur] = (mrrByCurrency[cur] || 0) + cents;
      }
    }
  }
  return { clientCount, mrrByCurrency };
}

async function getTenantList({ page = 1, limit = 50, search = '', kind = '' } = {}) {
  const pg = Math.max(1, parseInt(page, 10) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

  const filter = {};
  // LIFE-17: 'agency' = orgs with a live Agency-tier platform subscription
  // (the white-label tenants), instead of every signup's personal org.
  if (kind === 'agency') {
    const ids = await Subscription.distinct('organizationId', {
      planId: { $regex: '^agency-' },
      status: { $in: ['active', 'trialing', 'past_due'] },
    });
    filter._id = { $in: ids || [] };
  }
  if (search) {
    const safe = _escapeRegex(search);
    filter.$or = [
      { name: { $regex: safe, $options: 'i' } },
      { slug: { $regex: safe, $options: 'i' } },
    ];
  }

  const [orgs, total] = await Promise.all([
    Organization.find(filter)
      .sort({ createdAt: -1 })
      .skip((pg - 1) * lim)
      .limit(lim)
      .select('name slug ownerId isPersonal lifecycleStatus stripeConnectAccountId connectChargesEnabled connectPayoutsEnabled createdAt')
      .lean(),
    Organization.countDocuments(filter),
  ]);

  const pagination = { page: pg, limit: lim, total, pages: Math.ceil(total / lim) };
  if (!orgs.length) return { tenants: [], pagination };

  const orgIds = orgs.map((o) => o._id);
  const ownerIds = orgs.map((o) => o.ownerId).filter(Boolean);

  const [owners, platformSubs, domains, clientSubs] = await Promise.all([
    User.find({ _id: { $in: ownerIds } }).select('email').lean(),
    Subscription.find({ organizationId: { $in: orgIds }, status: { $in: ['active', 'trialing', 'past_due'] } })
      .select('organizationId planId status').lean(),
    Domain.find({ organizationId: { $in: orgIds } }).select('organizationId status').lean(),
    // Only billed subs: clientCount/MRR count billed statuses only, so fetching
    // just those bounds memory AND yields the SAME primary-per-workspace as the
    // console (billed always wins in _primarySub). createdAt is REQUIRED — it is
    // _primarySub's tiebreak; omitting it silently disables the sort (NaN compare)
    // and could pick a different primary than the console does.
    ClientSubscription.find({ organizationId: { $in: orgIds }, status: { $in: BILLED_STATUSES } })
      .select('organizationId workspaceId agencyPlanId status createdAt').lean(),
  ]);

  const planIds = [...new Set(clientSubs.map((s) => s.agencyPlanId).filter(Boolean).map(String))];
  const plans = planIds.length
    ? await require('../models/AgencyPlan').find({ _id: { $in: planIds } }).select('amount currency interval').lean()
    : [];
  const planById = new Map(plans.map((p) => [String(p._id), p]));

  const ownerById = new Map(owners.map((u) => [String(u._id), u]));

  // One platform sub per org, chosen DETERMINISTICALLY by status rank (so `tier`
  // never flaps between requests if an org somehow has two live subs).
  const SUB_RANK = { active: 0, trialing: 1, past_due: 2 };
  const subByOrg = new Map();
  for (const s of platformSubs) {
    const k = String(s.organizationId);
    const cur = subByOrg.get(k);
    if (!cur || (SUB_RANK[s.status] ?? 9) < (SUB_RANK[cur.status] ?? 9)) subByOrg.set(k, s);
  }

  // Domains grouped by org + coarse status bucket. LIFE-17: a domain torn
  // down by offboarding is 'suspended', not pending.
  const domByOrg = new Map();
  const suspendedByOrg = new Map();
  for (const d of domains) {
    const k = String(d.organizationId);
    const e = domByOrg.get(k) || { total: 0, active: 0, failed: 0, pending: 0 };
    e.total++;
    if (d.status === 'active') e.active++;
    else if (d.status === 'failed') e.failed++;
    else if (d.status === 'suspended') suspendedByOrg.set(k, (suspendedByOrg.get(k) || 0) + 1);
    else e.pending++; // pending_dns / pending_ssl
    domByOrg.set(k, e);
  }

  // Client subs grouped by org.
  const csByOrg = new Map();
  for (const s of clientSubs) {
    const k = String(s.organizationId);
    if (!csByOrg.has(k)) csByOrg.set(k, []);
    csByOrg.get(k).push(s);
  }

  const tenants = orgs.map((org) => {
    const k = String(org._id);
    const { clientCount, mrrByCurrency } = _summariseOrgClientSubs(csByOrg.get(k) || [], planById);
    const psub = subByOrg.get(k);
    return {
      id: org._id,
      name: org.name,
      slug: org.slug,
      owner: ownerById.get(String(org.ownerId))?.email || 'Unknown',
      isPersonal: !!org.isPersonal,
      lifecycleStatus: org.lifecycleStatus || 'active',
      tier: psub?.planId?.split('-')[0] || 'free',
      platformSubStatus: psub?.status || 'none',
      connect: {
        connected: !!org.stripeConnectAccountId,
        chargesEnabled: !!org.connectChargesEnabled,
        payoutsEnabled: !!org.connectPayoutsEnabled,
      },
      domains: domByOrg.get(k) || { total: 0, active: 0, failed: 0, pending: 0 },
      domainsSuspended: suspendedByOrg.get(k) || 0,
      // SaaS clients (client subscriptions). clientMembers (enrichTenants)
      // counts invited clients, which is what non-SaaS agencies have.
      clientCount,
      mrrByCurrency,
      createdAt: org.createdAt,
    };
  });

  return { tenants, pagination };
}

/**
 * LIFE-17: add the EFFECTIVE white-label entitlement (the tier rule brand
 * resolution uses, not the raw planId) and the invited-client count to a
 * page of tenants. Kept separate so the list query stays cheap to test.
 */
async function enrichTenants(tenants) {
  if (!Array.isArray(tenants) || !tenants.length) return tenants;
  const brandService = require('./brandService');
  const OrgMember = require('../models/OrgMember');
  const ids = tenants.map((t) => t.id);
  let counts = [];
  try {
    counts = await OrgMember.aggregate([
      { $match: { organizationId: { $in: ids }, status: 'active', $or: [{ role: 'client' }, { role: 'viewer', accessScope: 'assigned' }] } },
      { $group: { _id: '$organizationId', n: { $sum: 1 } } },
    ]);
  } catch (err) {
    console.error('[platformAdmin] client member counts failed:', err.message);
  }
  const byOrg = new Map(counts.map((c) => [String(c._id), c.n]));
  await Promise.all(tenants.map(async (t) => {
    t.clientMembers = byOrg.get(String(t.id)) || 0;
    try {
      t.whiteLabelEntitled = await brandService.isWhiteLabelEntitled(t.id);
    } catch {
      t.whiteLabelEntitled = false;
    }
  }));
  return tenants;
}

// ─── Health board ───────────────────────────────────────────────

const HEALTH_ITEM_CAP = 100; // items returned per signal; `count` is the true total

const OFFBOARDING_STATES = ['winding_down', 'suspending', 'suspended', 'restoring', 'purging'];

// Publish provider monitor alerts (pub/SPEC.md D17): opsAlert keys
// publish.<provider>.<reasonId>. They get their own card, not "Provider keys".
const PUBLISH_ALERT_KEY = /^publish\./;
const isPublishAlert = (a) => !!a && typeof a.key === 'string' && PUBLISH_ALERT_KEY.test(a.key);
const PUBLISH_LEVEL_RANK = { ok: 0, watch: 1, action_required: 2 };

/**
 * The publishing card: the exact count of open publish.* alerts and the
 * provider monitor levels ({ provider, level, lastRunAt }, worst first is
 * `worstLevel`, null before the first run). A watch or action_required
 * level from the 10 minute checks (status page, connections) counts before
 * the first full run: it comes with an open alert. Both reads only with a
 * live database connection: without one a query waits for it and never ends.
 */
async function _publishingSignal(publishAlerts) {
  const mongoose = require('mongoose');
  const out = { count: publishAlerts.length, items: publishAlerts, worstLevel: null, providers: [] };
  if (mongoose.connection.readyState !== 1) return out;
  try {
    const [count, rows] = await Promise.all([
      require('../models/OpsAlert').countDocuments({ status: 'open', key: PUBLISH_ALERT_KEY }),
      require('../models/PublishProviderStatus').find({}).select('provider level lastRunAt').lean(),
    ]);
    out.count = count;
    out.providers = (rows || [])
      .filter((r) => r && typeof r.provider === 'string')
      .map((r) => ({ provider: r.provider, level: PUBLISH_LEVEL_RANK[r.level] !== undefined ? r.level : 'ok', lastRunAt: r.lastRunAt || null }));
    const ranLevels = out.providers.filter((p) => p.lastRunAt || p.level !== 'ok').map((p) => p.level);
    out.worstLevel = ranLevels.length
      ? ranLevels.reduce((w, l) => (PUBLISH_LEVEL_RANK[l] > PUBLISH_LEVEL_RANK[w] ? l : w), 'ok')
      : null;
  } catch (e) {
    console.error(`[health-board] publishing signal failed (non-fatal): ${e && e.message}`);
  }
  return out;
}

/**
 * White-label health board: the platform-wide problem signals an operator needs
 * to watch. Each signal returns an EXACT `count` (countDocuments, unbounded) and
 * a capped `items` sample — so a truncated list never reads as "all clear".
 */
async function getHealthBoard() {
  const failedDomainQ = { status: 'failed' };
  // BE-DOM: a deleted domain whose Cloudflare hostname could not be removed
  // stays 'removing' until the daily cron succeeds. Many, or old ones, mean
  // Cloudflare access is broken.
  const removingDomainQ = { status: 'removing' };
  const unverifiedEmailQ = {
    organizationId: { $ne: null },
    'emailDomain.domain': { $nin: [null, ''] },
    'emailDomain.status': { $ne: 'verified' },
  };
  // Only genuine dunning (past_due) — 'incomplete' is the DEFAULT status of every
  // abandoned checkout, so including it would accrete permanent noise that dwarfs
  // real failing payments.
  const clientPayQ = { status: 'past_due' };
  const agencyPayQ = { status: 'past_due' };
  // LIFE-17: purged orgs stay 'suspended' forever; they are history, not a
  // signal. Newest wind-down first so today's case is never cut off.
  const offboardingQ = { lifecycleStatus: { $in: OFFBOARDING_STATES }, purgedAt: null };
  const purgedQ = { purgedAt: { $ne: null } };

  const [
    failedDomains, nFailedDomains,
    removingDomains, nRemovingDomains,
    unverifiedEmail, nUnverifiedEmail,
    clientPay, nClientPay,
    agencyPay, nAgencyPay,
    offboarding, nOffboarding, nPurged,
    openAlerts,
  ] = await Promise.all([
    Domain.find(failedDomainQ).select('hostname organizationId statusDetail lastCheckedAt').limit(HEALTH_ITEM_CAP).lean(),
    Domain.countDocuments(failedDomainQ),
    Domain.find(removingDomainQ).select('hostname organizationId statusDetail updatedAt').limit(HEALTH_ITEM_CAP).lean(),
    Domain.countDocuments(removingDomainQ),
    BrandConfig.find(unverifiedEmailQ).select('organizationId emailDomain').limit(HEALTH_ITEM_CAP).lean(),
    BrandConfig.countDocuments(unverifiedEmailQ),
    ClientSubscription.find(clientPayQ).select('organizationId workspaceId clientEmail status currentPeriodEnd').limit(HEALTH_ITEM_CAP).lean(),
    ClientSubscription.countDocuments(clientPayQ),
    Subscription.find(agencyPayQ).select('organizationId planId status').limit(HEALTH_ITEM_CAP).lean(),
    Subscription.countDocuments(agencyPayQ),
    Organization.find(offboardingQ, null, { sort: { windDownStartedAt: -1 } }).select('name lifecycleStatus lifecycleReason windDownStartedAt suspendAt purgeAt purgedAt').limit(HEALTH_ITEM_CAP).lean(),
    Organization.countDocuments(offboardingQ),
    Organization.countDocuments(purgedQ),
    // QA R9 item 2: open ops alerts (never throws, [] without a database).
    require('./opsAlert').listOpen(),
  ]);
  const credentialAlerts = openAlerts.filter((a) => !isPublishAlert(a));
  const publishingIntegrations = await _publishingSignal(openAlerts.filter(isPublishAlert));

  return {
    generatedAt: new Date(),
    itemCap: HEALTH_ITEM_CAP,
    failedDomains: { count: nFailedDomains, items: failedDomains },
    domainsPendingRemoval: { count: nRemovingDomains, items: removingDomains },
    unverifiedEmailDomains: {
      count: nUnverifiedEmail,
      items: unverifiedEmail.map((b) => ({
        organizationId: b.organizationId,
        domain: b.emailDomain?.domain || null,
        status: b.emailDomain?.status || null,
      })),
    },
    failingClientPayments: { count: nClientPay, items: clientPay },
    failingAgencyPayments: { count: nAgencyPay, items: agencyPay },
    agenciesOffboarding: { count: nOffboarding, items: offboarding },
    agenciesPurged: { count: nPurged },
    // QA R9 item 2: AI provider keys refused or failing (services/opsAlert),
    // plus the backend key check's own verdict. Causes and counts only.
    // Publishing monitor alerts are left out: they have their own card.
    providerCredentials: {
      count: credentialAlerts.length,
      items: credentialAlerts,
      backendOpenRouter: require('./credentialProbe').openRouterProbe.getStatus(),
    },
    // Publish provider monitor (pub/SPEC.md D17): open publish.* alerts and
    // the worst provider level. Details on the admin Publishing page.
    publishingIntegrations,
  };
}

// ─── White-label launch readiness (D30, LIFE-18) ──────────────────

const WL_FLAGS = ['whiteLabel', 'customDomains', 'whiteLabelEmail', 'saasMode', 'dataExport', 'dataErasure'];

/**
 * Admin-only (not on the public /health): which white-label prerequisites are
 * configured, which flags are live, and what each dark flag still needs
 * before it can launch (launch order in scripts/configFeatureFlags.js).
 */
async function getWhiteLabelReadiness() {
  const present = (n) => typeof process.env[n] === 'string' && process.env[n].trim() !== '';
  const { configStatus } = require('../config/configStatus');
  const status = configStatus();
  const flagService = require('./flagService');
  const flags = {};
  for (const key of WL_FLAGS) {
    try {
      flags[key] = await flagService.isFlagLive(key);
    } catch {
      flags[key] = false;
    }
  }
  const env = {
    cloudflareConfigured: status.cloudflareConfigured,
    cfFallbackOriginConfigured: status.cfFallbackOriginConfigured,
    brevoApiConfigured: status.brevoApiConfigured,
    smtpConfigured: status.smtpConfigured,
    stripeConfigured: status.stripeConfigured,
    stripeWebhookSecretConfigured: status.stripeWebhookSecretConfigured,
    connectWebhookSecretConfigured: status.connectWebhookSecretConfigured,
    appUrlConfigured: status.appUrlConfigured,
    // TENANT_EDGE_SECRET is checked by the FRONTEND middleware (D9). The
    // backend only sees it when the same value is set here too.
    tenantEdgeSecretVisibleToBackend: present('TENANT_EDGE_SECRET'),
  };
  const need = (pairs) => pairs.filter(([ok]) => !ok).map(([, label]) => label);
  // Pricing launch S1: the flags whose entry surfaces open on readiness read
  // their "missing" list from featureReadiness (one map for the route gate,
  // the flag listing, checkout, onboarding and this board). Flag reads go
  // through the same isFlagLive the board uses above.
  const featureReadiness = require('./featureReadiness');
  const fromReadiness = async (key) => (await featureReadiness.readiness(key, { isFlagLive: (k) => flagService.isFlagLive(k) })).missing;
  const launch = {
    customDomains: await fromReadiness('customDomains'),
    // Templates and the agency display name need nothing new.
    whiteLabelEmail: await fromReadiness('whiteLabelEmail'),
    // Verified sender DOMAINS (part of whiteLabelEmail) wait for Brevo; the
    // card answers 503 until then.
    emailSenderDomains: need([
      [env.brevoApiConfigured, 'BREVO_API_KEY'],
      [env.smtpConfigured, 'SMTP (EMAIL_HOST, EMAIL_USER, EMAIL_PASSWORD)'],
    ]),
    saasMode: await fromReadiness('saasMode'),
    dataErasure: need([
      [flags.dataExport, 'dataExport flag (launch it first)'],
    ]),
  };
  const launchReady = Object.fromEntries(Object.entries(launch).map(([k, missing]) => [k, { ready: missing.length === 0, missing }]));
  return {
    env,
    flags,
    impersonationEnabled: process.env.IMPERSONATION_ENABLED === 'true',
    launch: launchReady,
    frontendChecklist: [
      'NEXT_PUBLIC_TENANT_DOMAINS_ENABLED=true on the frontend before customDomains',
      'TENANT_EDGE_SECRET on the frontend, equal to the Cloudflare Transform Rule header',
    ],
  };
}

module.exports = { getTenantList, enrichTenants, getHealthBoard, getWhiteLabelReadiness, _summariseOrgClientSubs, HEALTH_ITEM_CAP };
