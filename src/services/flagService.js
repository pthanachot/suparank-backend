/**
 * Shared launch-flag reads for dark-shipped features.
 *
 * `isFlagLive(key)` = FeatureFlag.enabled && FeatureFlag.implemented,
 * cached 5 min, FAIL-CLOSED (missing flag → false).
 *
 * Lookup errors (BRD-11 / EML-7): a failed read is NOT cached as "off" for
 * the full TTL any more. On an error the last value this process read
 * successfully is served (so a Mongo blip does not flip whiteLabel off and
 * de-brand every agency's client mail for 5 minutes), and when there is no
 * known-good value the answer is false (fail closed). Either way the error
 * result is cached for ERROR_TTL only, so the next read after the blip goes
 * back to the database. A successful read always wins, so the ops kill
 * switch still takes effect on the first good read.
 *
 * `isFlagLive(key, { strict: true })` throws (err.code 'FLAG_LOOKUP_FAILED')
 * instead of answering false when the read failed and there is no
 * known-good value. Client-facing sends use it so they can retry rather than
 * ship with the wrong identity.
 *
 * Caches are per process (BRD-16): there is no cross-instance invalidation
 * and clearFlagCache has no production caller, so flag flips propagate by
 * TTL. Move flag, tier, brand and permission caches to a shared channel
 * together before running more than one backend process.
 *
 * This is deliberately narrower than middleware/permissions.requireFeature
 * (which also enforces minimumPlan/allowedRoles per request): flag-live is
 * a deploy-level switch consulted from services (host resolution, email
 * identity) where there is no req context. Route-level gating should keep
 * using requireFeature; both read the same FeatureFlag documents.
 */

const FeatureFlag = require('../models/FeatureFlag');

const CACHE_TTL = 5 * 60 * 1000;
const ERROR_TTL = 10 * 1000;
const _cache = new Map(); // key → { value, ts, ttl, error }
const _lastGood = new Map(); // key → boolean (last successful read)

function _flagLookupError(key, cause) {
  const err = new Error(`Feature flag lookup failed for ${key}`);
  err.code = 'FLAG_LOOKUP_FAILED';
  err.retryable = true;
  if (cause) err.cause = cause;
  return err;
}

/**
 * Three-state read: { live, error, stale }.
 *   error=false            → live is the fresh (or cached) database value
 *   error=true, stale=true → the read failed; live is the last known-good value
 *   error=true, stale=false→ the read failed and nothing is known; live=false
 */
async function getFlagState(key) {
  const entry = _cache.get(key);
  if (entry && Date.now() - entry.ts <= entry.ttl) {
    return { live: entry.value, error: entry.error, stale: entry.stale };
  }

  try {
    const flag = await FeatureFlag.findOne({ key }).select('enabled implemented').lean();
    const live = Boolean(flag?.enabled && flag?.implemented);
    _cache.set(key, { value: live, ts: Date.now(), ttl: CACHE_TTL, error: false, stale: false });
    _lastGood.set(key, live);
    return { live, error: false, stale: false };
  } catch (err) {
    console.error(`[flags] lookup failed for ${key}:`, err.message);
    const known = _lastGood.has(key);
    const live = known ? _lastGood.get(key) : false;
    _cache.set(key, { value: live, ts: Date.now(), ttl: ERROR_TTL, error: true, stale: known });
    return { live, error: true, stale: known };
  }
}

async function isFlagLive(key, { strict = false } = {}) {
  const state = await getFlagState(key);
  if (strict && state.error && !state.stale) throw _flagLookupError(key);
  return state.live;
}

/** Test hook / cache bust after admin flag edits. */
function clearFlagCache() {
  _cache.clear();
  _lastGood.clear();
}

module.exports = { isFlagLive, getFlagState, clearFlagCache, CACHE_TTL, ERROR_TTL };
