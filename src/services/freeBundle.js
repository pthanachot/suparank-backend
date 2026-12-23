/**
 * The Free bundle, given once per device and canonical email (P17,
 * px/SPEC.md; billing map 3.10 D17).
 *
 * The Free bundle is the one-time 50-credit sample pool seeded at org
 * bootstrap plus the lifetime Free allowances (2 articles, 20 keyword
 * searches, 5 audits, 5 tracker prompts, 1 AI Audit of a prospect). Free counters are keyed by user, so
 * a fresh account used to mean a fresh bundle. Now:
 *
 *  - At signup the account records its canonical email, the browser's
 *    `sr_did` device id and a hashed IP (signalsFromRequest).
 *  - At org bootstrap (orgBootstrapService.grantOrgFreeCredits) decide()
 *    looks for ANOTHER account with the same canonical email or device id
 *    that received a bundle. When there is one, this account is marked
 *    `User.freeBundleWithheld`: the sample is not seeded and the five Free
 *    allowances resolve to 0 through the free-quota path
 *    (applyToFreeConfig, used by requireQuota, the article claim re-check,
 *    the AI article gate and the tracker prompt checks).
 *  - The account still works. Paid plans and trials are not affected. GET
 *    /api/org/tier-info exposes `freeBundleWithheld` so the app can offer a
 *    trial or an upgrade.
 *
 * Never retroactive: an account that already holds its sample grant is never
 * withheld. The hashed IP is stored for review only (shared IPs are common).
 * Every lookup fails OPEN (no withholding) on an error, like the quota checks.
 *
 * Deleted accounts (services/accountDeletion.js) keep no readable address:
 * the plain emailCanonical and the IP hash are removed and an HMAC of the
 * canonical address (emailCanonicalHash) is kept, with the device id, so a
 * delete-and-sign-up-again still gets no second bundle. Both go 12 months
 * after deletion (Privacy page; accountDeletion.purgeExpiredDeletedAccountSignals).
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const { canonicalizeEmail } = require('../utils/emailCanonical');

/** The TierConfig limits that make up the Free allowance. */
const FREE_BUNDLE_LIMIT_KEYS = Object.freeze([
  'maxArticlesPerMonth',
  'maxKeywordLookupsPerMonth',
  'maxAuditsPerMonth',
  'maxAiTrackerPromptsPerMonth',
  'maxVisibilityAuditsPerMonth',
]);

/** tier-info usage keys -> their limit key. */
const USAGE_LIMIT_KEYS = Object.freeze({
  articlesCreated: 'maxArticlesPerMonth',
  keywordSearches: 'maxKeywordLookupsPerMonth',
  auditsRun: 'maxAuditsPerMonth',
  aiTrackerPromptsCreated: 'maxAiTrackerPromptsPerMonth',
  visibilityAuditsRun: 'maxVisibilityAuditsPerMonth',
});

// Shown in the app (rendered copy rules: plain words, one idea per sentence,
// no em dashes).
const WITHHELD_ERROR = 'This account does not include the Free plan allowance. This device or email already used it. Start a 14-day trial or pick a plan to continue.';

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DEVICE_HEADER = 'x-sr-did';
const DEVICE_COOKIE = 'sr_did';

function cookieValue(cookieHeader, name) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  return null;
}

/** The `sr_did` device id from the x-sr-did header or the sr_did cookie, or null. */
function deviceIdFrom(req) {
  const headers = (req && req.headers) || {};
  const fromHeader = headers[DEVICE_HEADER];
  const candidate = typeof fromHeader === 'string' && fromHeader.trim()
    ? fromHeader.trim()
    : cookieValue(headers.cookie, DEVICE_COOKIE);
  return typeof candidate === 'string' && DEVICE_ID_RE.test(candidate) ? candidate : null;
}

// Security review: the HMAC key of the signup IP hash and the deleted-account
// email hash. SIGNUP_HASH_SECRET is the key. Without it, a key DERIVED from
// the token secret (HKDF, its own label, never the token secret itself);
// rotating that secret then breaks repeat matching for stored hashes. Never
// a constant in production (the repo is public: a known key lets anyone
// reverse every IPv4 hash); with no secret at all, nothing is hashed there.
const HASH_KEY_LABEL = 'suparank-signup-hash-v1';
const DEV_HASH_KEY = 'suparank-signup-hash-dev-only';
let warnedHashKey = false;

function warnHashKeyOnce(message) {
  if (warnedHashKey) return;
  warnedHashKey = true;
  console.error(`[free-bundle] ${message}`);
}

function hashKey() {
  const own = String(process.env.SIGNUP_HASH_SECRET || '').trim();
  if (own) return own;
  const base = String(process.env.REFRESH_TOKEN_SECRET || process.env.ACCESS_TOKEN_SECRET || '').trim();
  const production = process.env.NODE_ENV === 'production';
  if (base) {
    if (production) warnHashKeyOnce('SIGNUP_HASH_SECRET is not set: signup hashes use a key derived from the token secret. Set SIGNUP_HASH_SECRET (rotating the token secret would break repeat matching).');
    return Buffer.from(crypto.hkdfSync('sha256', base, '', HASH_KEY_LABEL, 32));
  }
  if (production) {
    warnHashKeyOnce('SIGNUP_HASH_SECRET is not set and there is no token secret: signup IPs and deleted-account emails are not hashed.');
    return null;
  }
  return DEV_HASH_KEY; // development and tests only
}

/**
 * HMAC-SHA256 of an IP. Keyed so the stored value cannot be reversed by
 * hashing the whole IPv4 space (the backend repo is public). null without a key.
 */
function hashIp(ip) {
  const s = String(ip == null ? '' : ip).trim().toLowerCase();
  if (!s) return null;
  const key = hashKey();
  if (!key) return null;
  return crypto.createHmac('sha256', key).update(s).digest('hex');
}

/**
 * HMAC-SHA256 of a canonical address (same key as hashIp, its own prefix),
 * kept on a DELETED account instead of the plain address. Changing the key
 * (SIGNUP_HASH_SECRET) means deleted accounts hashed before stop matching.
 */
function hashCanonicalEmail(canonical) {
  const s = String(canonical == null ? '' : canonical).trim().toLowerCase();
  if (!s) return null;
  const key = hashKey();
  if (!key) return null;
  return crypto.createHmac('sha256', key).update(`email:${s}`).digest('hex');
}

/** True when this limit is 0 only because the Free bundle was withheld. */
function isWithheldLimit(config, limitKey) {
  return !!(config && config.freeBundleWithheld === true && config[limitKey] === 0);
}

/** The User fields to store on an account being created. */
function signalsFromRequest(req, email) {
  const out = {};
  const canonical = canonicalizeEmail(email);
  if (canonical) out.emailCanonical = canonical;
  const deviceId = deviceIdFrom(req);
  if (deviceId) out.signupDeviceId = deviceId;
  const ipHash = hashIp(req && req.ip);
  if (ipHash) out.signupIpHash = ipHash;
  return out;
}

// Production is always connected. A query on a closed connection would sit
// in Mongoose's buffer (10 s) before failing open anyway, so skip it.
const dbReady = () => mongoose.connection.readyState === 1;

/**
 * Decide (once) whether this account gets the Free bundle. Persists the
 * verdict when withheld. Resolves true when withheld.
 */
async function decide(userId) {
  if (!userId || !mongoose.isValidObjectId(userId) || !dbReady()) return false;
  try {
    const user = await User.findById(userId)
      .select('email emailCanonical signupDeviceId freeBundleWithheld')
      .lean();
    if (!user) return false;
    if (user.freeBundleWithheld === true) return true;

    const canonical = user.emailCanonical || canonicalizeEmail(user.email);
    // Never retroactive: an account that already has its sample keeps it.
    const UserCredit = require('../models/UserCredit');
    if (await UserCredit.exists({ userId: user._id, grantedAt: { $ne: null } })) return false;

    const or = [];
    const canonicalHash = canonical ? hashCanonicalEmail(canonical) : null;
    if (canonical) or.push({ emailCanonical: canonical }, { emailCanonicalHash: canonicalHash });
    if (user.signupDeviceId) or.push({ signupDeviceId: user.signupDeviceId });
    if (or.length === 0) return false;

    // A prior account "received a bundle" unless it was withheld itself or
    // was created through an invite (those never get a personal Free org).
    const prior = await User.findOne({
      _id: { $ne: user._id },
      $or: or,
      freeBundleWithheld: { $ne: true },
      joinedViaInvite: { $ne: true },
    }).select('_id emailCanonical emailCanonicalHash').lean();

    const fill = user.emailCanonical || !canonical ? {} : { emailCanonical: canonical };
    if (!prior) {
      if (fill.emailCanonical) await User.updateOne({ _id: user._id }, { $set: fill });
      return false;
    }
    const sameEmail = canonical && (prior.emailCanonical === canonical || prior.emailCanonicalHash === canonicalHash);
    const reason = sameEmail ? 'email' : 'device';
    await User.updateOne(
      { _id: user._id },
      { $set: { ...fill, freeBundleWithheld: true, freeBundleWithheldReason: reason, freeBundleWithheldAt: new Date() } }
    );
    console.warn(`[freeBundle] withheld user=${user._id} reason=${reason} prior=${prior._id}`);
    return true;
  } catch (err) {
    console.error(`[freeBundle] decide failed user=${userId} (fail open):`, err.message);
    return false;
  }
}

/**
 * Is this user's Free bundle withheld? Reads the authenticated user document
 * already loaded by authenticateToken when there is one (no extra query).
 * @param {{ req?: object, userId?: any }} who
 */
async function isWithheld({ req = null, userId = null } = {}) {
  const doc = req && req._authUserDoc;
  if (doc && typeof doc.freeBundleWithheld === 'boolean') return doc.freeBundleWithheld;
  const id = userId || (req && req.user && req.user.userId);
  if (!id || !mongoose.isValidObjectId(id) || !dbReady()) return false;
  try {
    const u = await User.findById(id).select('freeBundleWithheld').lean();
    return !!(u && u.freeBundleWithheld === true);
  } catch (err) {
    console.error(`[freeBundle] lookup failed user=${id} (fail open):`, err.message);
    return false;
  }
}

/** A copy of a Free tier config with the Free allowance at 0. */
function withheldConfig(config) {
  const out = { ...(config || {}), freeBundleWithheld: true };
  for (const key of FREE_BUNDLE_LIMIT_KEYS) out[key] = 0;
  return out;
}

/**
 * The free-quota path: call with the FREE tier config a check is about to
 * use. Returns it unchanged, or withheldConfig(config) for a withheld user.
 */
async function applyToFreeConfig(config, who = {}) {
  if (!config) return config;
  if (!(await isWithheld(who))) return config;
  return withheldConfig(config);
}

/**
 * tier-info: a withheld user's Free allowance reads 0. `usage` is only
 * touched on a Free org; `freeQuotaSlots` (the free-slot selector paid users
 * see) always.
 */
function zeroWithheldUsage(usage, freeQuotaSlots, tier) {
  for (const [usageKey] of Object.entries(USAGE_LIMIT_KEYS)) {
    if (tier === 'free' && usage && usage[usageKey]) usage[usageKey].limit = 0;
    if (freeQuotaSlots && freeQuotaSlots[usageKey]) freeQuotaSlots[usageKey].limit = 0;
  }
}

module.exports = {
  FREE_BUNDLE_LIMIT_KEYS,
  USAGE_LIMIT_KEYS,
  WITHHELD_ERROR,
  DEVICE_ID_RE,
  DEVICE_HEADER,
  DEVICE_COOKIE,
  deviceIdFrom,
  hashIp,
  hashCanonicalEmail,
  _hashKeyForTests: hashKey,
  _resetHashKeyWarning: () => { warnedHashKey = false; },
  isWithheldLimit,
  signalsFromRequest,
  decide,
  isWithheld,
  withheldConfig,
  applyToFreeConfig,
  zeroWithheldUsage,
};
