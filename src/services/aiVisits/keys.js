/**
 * AI Visits: site keys and the ingest's key lookup (aiv/SPEC.md D7, section 5).
 *
 *  - Public key  "aiv_pk_" + 24 base62: the visitor tag. Public by design (it
 *    sits in the page HTML); the beacon also checks the page host.
 *  - Server key  "aiv_sk_" + 40 base62: server trackers send it as a Bearer
 *    token. Stored three ways on AiVisitSite: the SHA-256 hex hash (the
 *    lookup), a sealed copy (AES-256-GCM via GscConnection.encrypt, so a
 *    manager can copy it again) and a last-4 hint.
 *
 * lookupBySecret / lookupByPublicKey answer the site context the ingest
 * needs, cached 60 s in an LRU (10000 entries, review C55), misses included,
 * so a tracker posting every few seconds costs no database read and a flood
 * of made-up keys costs one read per key per minute. A key with the wrong
 * shape never reaches the database. peekSecret / peekPublicKey read the cache
 * only. invalidate(siteId) drops a site's entries (rotate, pause, delete,
 * extra hosts).
 *
 * Site context: { siteId, workspaceId, organizationId, host, extraHosts,
 * enabled, dailyCap } (ids are strings; dailyCap is the org plan's
 * aiVisitsDailyEventCap, null = no cap). A site whose workspace no longer
 * exists (a purge that failed half way, review C44) has no context: its keys
 * stop working. A site past the org's maxAiVisitSites (after a downgrade or a
 * workspace move, review C15: sites.overLimitSiteIds) is not enabled, like a
 * paused one. Both are cached with the key, so a change shows within a minute.
 */

const crypto = require('crypto');
const AiVisitSite = require('../../models/AiVisitSite');
const Workspace = require('../../models/Workspace');
const { encrypt, decrypt } = require('../../models/GscConnection');

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const PUBLIC_KEY_PREFIX = 'aiv_pk_';
const SECRET_PREFIX = 'aiv_sk_';
const PUBLIC_KEY_RE = /^aiv_pk_[0-9A-Za-z]{24}$/;
const SECRET_RE = /^aiv_sk_[0-9A-Za-z]{40}$/;

const CACHE_TTL_MS = 60 * 1000;
// A site using the server key and the visitor tag takes two entries.
const CACHE_MAX = 10000;
const SITE_FIELDS = '_id organizationId workspaceId host extraHosts enabled';

/** n characters of base62 from crypto.randomBytes (rejection sampling: no modulo bias). */
function randomBase62(n) {
  let out = '';
  while (out.length < n) {
    const bytes = crypto.randomBytes(Math.ceil((n - out.length) * 1.25) + 4);
    for (const b of bytes) {
      if (b >= 248) continue; // 248 = 62 * 4
      out += BASE62[b % 62];
      if (out.length === n) break;
    }
  }
  return out;
}

function generatePublicKey() {
  return `${PUBLIC_KEY_PREFIX}${randomBase62(24)}`;
}

function generateSecret() {
  return `${SECRET_PREFIX}${randomBase62(40)}`;
}

function isPublicKeyShape(value) {
  return typeof value === 'string' && PUBLIC_KEY_RE.test(value);
}

function isSecretShape(value) {
  return typeof value === 'string' && SECRET_RE.test(value);
}

/** SHA-256 hex of the server key (AiVisitSite.secretHash). */
function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret), 'utf8').digest('hex');
}

/** Sealed copy of the server key. Throws when the encryption key is missing or malformed. */
function sealSecret(secret) {
  return encrypt(String(secret));
}

/** The server key from its sealed copy, or null when it cannot be opened (never throws). */
function openSecret(sealed) {
  if (typeof sealed !== 'string' || !sealed) return null;
  try {
    return decrypt(sealed);
  } catch {
    return null;
  }
}

/**
 * The last 4 characters, so a manager can tell which key is saved. Same rule
 * as services/publish/credentials.hint: under 8 characters gives no hint.
 */
function hint(secret) {
  const s = typeof secret === 'string' ? secret.trim() : '';
  if (s.length < 8) return null;
  return s.slice(-4);
}

// ─── lookup cache ─────────────────────────────────────────────────────────

// cacheKey -> { value: context|null, exp }. Map order = least recently used first.
const cache = new Map();
const inflight = new Map();
// Bumped by invalidate(): a lookup that started before it is not cached.
let generation = 0;

function put(cacheKey, value) {
  cache.delete(cacheKey);
  cache.set(cacheKey, { value, exp: Date.now() + CACHE_TTL_MS });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function cached(cacheKey, load) {
  const hit = cache.get(cacheKey);
  if (hit) {
    cache.delete(cacheKey);
    if (hit.exp > Date.now()) {
      cache.set(cacheKey, hit);
      return Promise.resolve(hit.value);
    }
  }
  const running = inflight.get(cacheKey);
  if (running) return running;
  const startedAt = generation;
  const p = (async () => {
    const value = await load();
    if (startedAt === generation) put(cacheKey, value);
    return value;
  })().finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, p);
  return p;
}

function finiteCap(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

// orgId -> { exp, promise of { dailyCap, over } }: one plan read per org and
// minute, shared by every key of the org's sites.
const ORG_PLAN_MAX = 5000;
const orgPlans = new Map();

function orgPlan(orgId) {
  const key = String(orgId);
  const hit = orgPlans.get(key);
  if (hit && hit.exp > Date.now()) return hit.promise;
  const entry = { exp: Date.now() + CACHE_TTL_MS, promise: null };
  entry.promise = (async () => {
    const sites = require('./sites');
    const plan = await sites.planLimits(orgId);
    const over = await sites.overLimitSiteIds(orgId, plan.maxSites);
    return { dailyCap: finiteCap(plan.dailyEventCap), over };
  })();
  // A failed read is not kept.
  entry.promise.catch(() => {
    if (orgPlans.get(key) === entry) orgPlans.delete(key);
  });
  orgPlans.delete(key);
  orgPlans.set(key, entry);
  while (orgPlans.size > ORG_PLAN_MAX) orgPlans.delete(orgPlans.keys().next().value);
  return entry.promise;
}

/**
 * The org plan as the ingest needs it: the daily cap and whether this site is
 * past maxAiVisitSites. Plan defaults are the ones the Setup tab shows
 * (sites.planLimits). A failed lookup counts with no cap and no limit: the
 * ingest never stops on a plan read error.
 */
async function planFor(site) {
  try {
    const plan = await orgPlan(site.organizationId);
    return { dailyCap: plan.dailyCap, overLimit: plan.over.has(String(site._id)) };
  } catch (err) {
    console.error('[aiVisits] plan lookup for the ingest failed:', err.message);
    return { dailyCap: null, overLimit: false };
  }
}

async function contextFor(site) {
  if (!site) return null;
  const [workspaceLive, plan] = await Promise.all([
    Workspace.exists({ _id: site.workspaceId }),
    planFor(site),
  ]);
  // A tracked site of a deleted workspace: nothing may collect for it.
  if (!workspaceLive) return null;
  return Object.freeze({
    siteId: String(site._id),
    workspaceId: String(site.workspaceId),
    organizationId: String(site.organizationId),
    host: String(site.host || ''),
    extraHosts: Object.freeze(Array.isArray(site.extraHosts) ? site.extraHosts.map(String) : []),
    enabled: site.enabled !== false && !plan.overLimit,
    dailyCap: plan.dailyCap,
  });
}

/**
 * Site context for a server key, or null (wrong shape, unknown key).
 * Throws only when the database read fails.
 */
function lookupBySecret(secret) {
  if (!isSecretShape(secret)) return Promise.resolve(null);
  const hash = hashSecret(secret);
  return cached(`sk:${hash}`, async () => contextFor(await AiVisitSite.findOne({ secretHash: hash }).select(SITE_FIELDS).lean()));
}

/** Site context for a public key, or null. Throws only when the database read fails. */
function lookupByPublicKey(publicKey) {
  if (!isPublicKeyShape(publicKey)) return Promise.resolve(null);
  return cached(`pk:${publicKey}`, async () => contextFor(await AiVisitSite.findOne({ publicKey }).select(SITE_FIELDS).lean()));
}

function peek(cacheKey) {
  const hit = cache.get(cacheKey);
  if (!hit || hit.exp <= Date.now()) return { hit: false, value: undefined };
  cache.delete(cacheKey);
  cache.set(cacheKey, hit);
  return { hit: true, value: hit.value };
}

/**
 * The cached answer for a server key without touching the database:
 * { hit: true, value: context|null } or { hit: false }. The ingest uses it to
 * let known keys (and known misses) through before its per-IP gate on
 * database reads.
 */
function peekSecret(secret) {
  if (!isSecretShape(secret)) return { hit: true, value: null };
  return peek(`sk:${hashSecret(secret)}`);
}

/** The cached answer for a public key without touching the database (see peekSecret). */
function peekPublicKey(publicKey) {
  if (!isPublicKeyShape(publicKey)) return { hit: true, value: null };
  return peek(`pk:${publicKey}`);
}

/**
 * Drop every cached entry of a site (call after rotate, pause, delete, host
 * edits). The org plans go too: a deleted site can bring another one back
 * inside the plan limit.
 */
function invalidate(siteId) {
  const id = String(siteId);
  generation += 1;
  orgPlans.clear();
  for (const [k, entry] of cache) {
    if (entry.value && entry.value.siteId === id) cache.delete(k);
  }
}

function _reset() {
  cache.clear();
  inflight.clear();
  orgPlans.clear();
  generation += 1;
}

function _cacheSize() {
  return cache.size;
}

module.exports = {
  generatePublicKey,
  generateSecret,
  isPublicKeyShape,
  isSecretShape,
  hashSecret,
  sealSecret,
  openSecret,
  hint,
  lookupBySecret,
  lookupByPublicKey,
  peekSecret,
  peekPublicKey,
  invalidate,
  PUBLIC_KEY_RE,
  SECRET_RE,
  CACHE_TTL_MS,
  CACHE_MAX,
  _reset,
  _cacheSize,
};
