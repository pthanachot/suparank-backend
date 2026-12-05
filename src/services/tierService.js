/**
 * Tier resolution & quota-checking service.
 *
 * Central place to answer:
 *   "What tier is this org on?"  →  getOrgTier(orgId)
 *   "What limits apply?"         →  getTierConfig(tier)
 *   "Is quota exhausted?"        →  checkQuota(...)
 *
 * Uses a 5-minute in-memory cache (same strategy as permissions.js).
 */

const Subscription = require('../models/Subscription');
const TierConfig = require('../models/TierConfig');
const UsageTracker = require('../models/UsageTracker');
const UserUsageTracker = require('../models/UserUsageTracker');
const WorkspaceUsageTracker = require('../models/WorkspaceUsageTracker');

// ─── Cache (5 min TTL, shared with this module only) ────────────

const CACHE_TTL = 5 * 60 * 1000;
const _cache = new Map();

function _get(key) {
  const entry = _cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > CACHE_TTL) {
    _cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function _set(key, value) {
  _cache.set(key, { value, ts: Date.now() });
}

function clearTierCache() {
  _cache.clear();
}

// ─── Tier resolution ────────────────────────────────────────────

/**
 * Resolve the tier name for an organisation.
 *
 * org → Subscription (by organizationId) → planId → tier name
 * No subscription → 'free'
 */
async function getOrgTier(orgId) {
  const cacheKey = `tier:${orgId}`;
  let cached = _get(cacheKey);
  if (cached !== undefined) return cached;

  const sub = await Subscription.findOne({
    organizationId: orgId,
    status: { $in: ['active', 'trialing'] },
  })
    .select('planId')
    .lean();

  const tier = sub?.planId ? sub.planId.split('-')[0] : 'free';
  // Normalise legacy alias
  const normalised = tier === 'pro' ? 'professional' : tier;

  _set(cacheKey, normalised);
  return normalised;
}

/**
 * Fetch TierConfig document for a given tier name (cached).
 */
async function getTierConfig(tier) {
  const cacheKey = `tc:${tier}`;
  let cached = _get(cacheKey);
  if (cached !== undefined) return cached;

  const config = await TierConfig.findOne({ tier }).lean();
  _set(cacheKey, config);
  return config;
}

/**
 * Convenience: resolve org → tier → config in one call.
 * @returns {{ tier: string, config: object|null }}
 */
async function getOrgTierConfig(orgId) {
  const tier = await getOrgTier(orgId);
  const config = await getTierConfig(tier);
  return { tier, config };
}

// ─── Quota helpers ──────────────────────────────────────────────

const TIER_ORDER = ['free', 'standard', 'professional', 'agency'];

/**
 * Build a short upgrade hint, e.g. "Upgrade to Professional for 50 articles/month".
 */
function _upgradeHint(currentTier, limitKey) {
  const idx = TIER_ORDER.indexOf(currentTier);
  if (idx < 0 || idx >= TIER_ORDER.length - 1) return null;
  return `Upgrade to ${TIER_ORDER[idx + 1]} for higher limits`;
}

/**
 * Determine the usage period string for a given limit type.
 *   'lifetime' → 'lifetime'
 *   'monthly'  → 'YYYY-MM' (current calendar month)
 */
function getPeriod(limitType) {
  if (limitType === 'lifetime') return 'lifetime';
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * Increment the correct usage tracker based on tierQuota context.
 *
 * Lifetime quotas → UserUsageTracker (user-level)
 * Monthly quotas  → UsageTracker (org-level)
 *
 * @param {object} tierQuota - from req.tierQuota (set by requireQuota middleware)
 */
async function incrementQuota(tierQuota) {
  if (!tierQuota?.counterKey) return;
  if (tierQuota.isUserLevel && tierQuota.userId) {
    await UserUsageTracker.increment(tierQuota.userId, tierQuota.counterKey);
  } else if (tierQuota.orgId && tierQuota.period) {
    await UsageTracker.increment(tierQuota.orgId, tierQuota.counterKey, tierQuota.period);
  }
  // Phase 17 (dark): also count against the client-billed workspace's OWN
  // ceiling. workspaceId/workspacePeriod are set by requireQuota only when
  // saasMode is live AND the workspace has an active ClientSubscription — absent
  // otherwise, making this a no-op on the live (non-SaaS) path.
  if (tierQuota.workspaceId && tierQuota.workspacePeriod) {
    await WorkspaceUsageTracker.increment(
      tierQuota.workspaceId,
      tierQuota.counterKey,
      tierQuota.workspacePeriod
    );
  }
}

/**
 * AI Search re-trace A3: give back one count that incrementQuota made, on the
 * same counters (a paid re-analysis counts its audit when its run is claimed
 * and returns it when the run does not deliver a complete result). Never goes
 * below 0 and never creates a counter document.
 *
 * @param {object} tierQuota - the same shape incrementQuota took
 */
async function decrementQuota(tierQuota) {
  if (!tierQuota?.counterKey) return;
  const key = tierQuota.counterKey;
  const dec = { $inc: { [key]: -1 } };
  if (tierQuota.isUserLevel && tierQuota.userId) {
    await UserUsageTracker.updateOne({ userId: tierQuota.userId, [key]: { $gt: 0 } }, dec);
  } else if (tierQuota.orgId && tierQuota.period) {
    await UsageTracker.updateOne({ organizationId: tierQuota.orgId, period: tierQuota.period, [key]: { $gt: 0 } }, dec);
  }
  if (tierQuota.workspaceId && tierQuota.workspacePeriod) {
    await WorkspaceUsageTracker.updateOne(
      { workspaceId: tierQuota.workspaceId, period: tierQuota.workspacePeriod, [key]: { $gt: 0 } },
      dec
    );
  }
}

/**
 * One conditional, atomic +1 on `Model` (matched by `filter`), applied only
 * while the counter is below `limit`. Creates the counter document when it
 * does not exist yet; a concurrent creator (E11000) falls back to the
 * conditional increment.
 */
async function _conditionalIncrement(Model, filter, key, limit) {
  if (!(limit > 0)) return false;
  const bump = () => Model.findOneAndUpdate(
    { ...filter, [key]: { $lt: limit } },
    { $inc: { [key]: 1 } },
    { new: true }
  ).lean();

  // A few rounds cover the races: a concurrent request may create the
  // document or move the count between our conditional update and the read.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await bump()) return true;

    const doc = await Model.findOne(filter).select(key).lean();
    if (!doc) {
      try {
        await Model.create({ ...filter, [key]: 1 });
        return true;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        continue; // another request created it first: retry the conditional +1
      }
    }
    if (doc[key] == null) {
      // Legacy document without this counter: $lt never matches a missing field.
      const set = await Model.findOneAndUpdate(
        { ...filter, [key]: { $exists: false } },
        { $set: { [key]: 1 } },
        { new: true }
      ).lean();
      if (set) return true;
      continue;
    }
    if (doc[key] >= limit) return false;
    // Below the limit: the count moved under us, so try again.
  }
  return false;
}

/**
 * KR trust fix (F): reserve one count BEFORE the work, atomically, only while
 * the count is below the limit. requireQuota reads the count and the
 * controller used to increment it after success, so concurrent requests at
 * 49/50 all passed the read and all counted (51+/50). Returns true when a
 * count was reserved (or nothing limits this request) and false at the limit.
 * Give a reservation back with decrementQuota when the work delivers nothing.
 *
 * @param {object} tierQuota - from req.tierQuota (set by requireQuota)
 * @returns {Promise<boolean>}
 */
async function reserveQuota(tierQuota) {
  if (!tierQuota?.counterKey) return true;
  const key = tierQuota.counterKey;
  if (tierQuota.limit == null) {
    await incrementQuota(tierQuota);
    return true;
  }
  let Model = null;
  let filter = null;
  if (tierQuota.isUserLevel && tierQuota.userId) {
    Model = UserUsageTracker;
    filter = { userId: tierQuota.userId };
  } else if (tierQuota.orgId && tierQuota.period) {
    Model = UsageTracker;
    filter = { organizationId: tierQuota.orgId, period: tierQuota.period };
  }
  if (!Model) {
    await incrementQuota(tierQuota);
    return true;
  }
  const reserved = await _conditionalIncrement(Model, filter, key, tierQuota.limit);
  if (reserved && tierQuota.workspaceId && tierQuota.workspacePeriod) {
    // Review fix: the org/user count is already reserved. If this secondary
    // per-workspace counter fails, the reservation must still be reported, or
    // the caller would treat it as "not reserved" and never release it.
    try {
      await WorkspaceUsageTracker.increment(tierQuota.workspaceId, key, tierQuota.workspacePeriod);
    } catch (err) {
      console.error('[tierService] workspace counter increment failed:', err.message);
    }
  }
  return reserved;
}

module.exports = {
  getOrgTier,
  getTierConfig,
  getOrgTierConfig,
  getPeriod,
  incrementQuota,
  decrementQuota,
  reserveQuota,
  clearTierCache,
  _upgradeHint,
  TIER_ORDER,
};
