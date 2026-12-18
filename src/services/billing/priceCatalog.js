/**
 * v2 Stripe price catalog resolver (launch pricing, px/SPEC.md P4).
 *
 * Every entry of stripeCatalog.buildPriceManifest() is resolved to a Stripe
 * price id, in this order:
 *   1. env override `STRIPE_<KEY>_PRICE_ID`, when its Stripe price matches the
 *      manifest (amount, currency, interval, livemode, active). A mismatching
 *      override (for example an old $99 Pro id still in the environment) is
 *      ignored, logged, and the lookup key is used instead;
 *   2. the lookup key `suparank_v2_<key>` (prices.list, 10 keys per call);
 *   3. TEST MODE ONLY (or STRIPE_CATALOG_AUTOCREATE=on): create the product
 *      and price, idempotent by lookup key and by a Stripe idempotency key.
 *      Live mode never creates unless that switch is on: the owner runs
 *      scripts/createStripePrices.js at the live cutover.
 *
 * The last good map is persisted per mode (StripePriceCatalog) and loaded at
 * boot when Stripe cannot be reached, so webhooks keep mapping price ids.
 * `waitReady()` is the gate: the webhook answers 503 until the catalog is
 * ready, so Stripe retries instead of an event being dropped.
 *
 * Old prices resolve through the static LEGACY map (never sellable), and
 * through the RETIRED map: a price id is never forgotten once it resolved.
 * A v2 price replaced by a new one (an archived price whose lookup key moved,
 * a changed amount), a mismatching env override (an old v4.1 id) and the ids
 * of retired env vars (Agency yearly) keep their role and plan, so the
 * subscriptions still on them keep their plan, seats and extra clients. The
 * retired map is kept in memory and persisted with the last good map.
 */

const {
  buildPriceManifest,
  LEGACY_PRICE_IDS,
  RETIRED_PRICE_ENV_VARS,
  stripeKeyMode,
} = require('../../config/stripeCatalog');

const LOOKUP_BATCH = 10; // Stripe's limit for prices.list({ lookup_keys })
const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
// Retries while Stripe answered but auto-create left prices unresolved.
const INCOMPLETE_RETRY_MAX = 6;
const REFRESH_MS = 6 * 60 * 60 * 1000;

const state = {
  entries: new Map(), // key -> { ...manifestEntry, priceId, source }
  byPriceId: new Map(), // priceId -> key
  retired: new Map(), // priceId -> { key, role, planId, source } (never sellable)
  ready: false,
  mode: 'none',
  source: null, // 'stripe' | 'persisted' | 'test'
  problems: [], // [{ key, problem }]
  resolvedAt: null,
  lastError: null,
};
let _readyWaiters = [];
let _listeners = [];
let _retryTimer = null;
let _refreshTimer = null;
let _stripe = null;

function log(...args) { console.log('[price-catalog]', ...args); }
function warn(...args) { console.error('[price-catalog]', ...args); }

function manifest() {
  return buildPriceManifest();
}

function manifestByKey() {
  return new Map(manifest().map((m) => [m.key, m]));
}

function defaultStripe() {
  if (_stripe) return _stripe;
  const Stripe = require('stripe');
  _stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: require('../../config/stripeApiVersion') });
  return _stripe;
}

function intervalOf(price) {
  return price?.recurring?.interval || null;
}

/** Problems of a Stripe price against its manifest entry ([] = it matches). */
function priceProblems(price, m, mode) {
  const problems = [];
  if (!price) return ['missing'];
  if (price.unit_amount !== m.unitAmount) problems.push(`amount ${price.unit_amount} != ${m.unitAmount}`);
  if (String(price.currency || '').toLowerCase() !== m.currency) problems.push(`currency ${price.currency} != ${m.currency}`);
  if (intervalOf(price) !== m.interval) problems.push(`interval ${intervalOf(price) || 'one-time'} != ${m.interval || 'one-time'}`);
  if (mode === 'live' || mode === 'test') {
    const wantLive = mode === 'live';
    if (typeof price.livemode === 'boolean' && price.livemode !== wantLive) problems.push(`livemode ${price.livemode} != ${wantLive}`);
  }
  if (price.active === false) problems.push('inactive');
  return problems;
}

/** A retired-map record for a manifest key (role and plan kept, never sold). */
function retiredRecord(key, m, source) {
  return { key: key || null, role: m?.role || null, planId: m?.planId || null, source };
}

/** Add `retired` (priceId -> record) to the in-memory retired map. */
function mergeRetired(retired) {
  for (const [priceId, r] of Object.entries(retired || {})) {
    if (!priceId || !r || !r.role) continue;
    if (!state.retired.has(priceId)) state.retired.set(priceId, { key: r.key || null, role: r.role, planId: r.planId || null, source: r.source || 'retired' });
  }
}

function setEntries(resolved, { source, mode, problems = [], retired = null }) {
  const byKey = manifestByKey();
  const previous = state.byPriceId;
  const previousEntries = state.entries;
  state.entries = new Map();
  state.byPriceId = new Map();
  for (const [key, r] of Object.entries(resolved || {})) {
    const m = byKey.get(key);
    if (!m || !r?.priceId) continue;
    state.entries.set(key, { ...m, priceId: r.priceId, source: r.source || source });
    state.byPriceId.set(r.priceId, key);
  }
  // Never forget a price id that resolved before (review fix, P4): the old
  // id of a key that now resolves to another price is retired.
  for (const [priceId, key] of previous) {
    if (!state.byPriceId.has(priceId)) {
      mergeRetired({ [priceId]: retiredRecord(key, previousEntries.get(key) || byKey.get(key), 'replaced') });
    }
  }
  mergeRetired(retired);
  for (const priceId of state.byPriceId.keys()) state.retired.delete(priceId);
  state.mode = mode;
  state.source = source;
  state.problems = problems;
  state.resolvedAt = new Date();
  state.ready = true;
  const waiters = _readyWaiters;
  _readyWaiters = [];
  for (const w of waiters) w(true);
  for (const fn of _listeners) {
    try { fn(); } catch (err) { warn('listener failed:', err.message); }
  }
}

// ─── Stripe helpers (shared with scripts/createStripePrices.js) ──────

async function ensureProduct(stripe, product, { dryRun = false, logger = null } = {}) {
  for await (const prod of stripe.products.list({ active: true, limit: 100 })) {
    if (prod.metadata && prod.metadata.suparank_product === product.key) {
      logger?.(`product  ${product.key.padEnd(14)} reuse   ${prod.id}`);
      return prod;
    }
  }
  if (dryRun) {
    logger?.(`product  ${product.key.padEnd(14)} CREATE  (dry-run) "${product.name}"`);
    return { id: `dryrun_prod_${product.key}` };
  }
  const created = await stripe.products.create(
    { name: product.name, metadata: { suparank_product: product.key } },
    { idempotencyKey: `suparank-product-${product.key}` }
  );
  logger?.(`product  ${product.key.padEnd(14)} create  ${created.id}`);
  return created;
}

async function createPrice(stripe, m, productId) {
  return stripe.prices.create(
    {
      product: productId,
      currency: m.currency,
      unit_amount: m.unitAmount,
      ...(m.interval ? { recurring: { interval: m.interval } } : {}),
      lookup_key: m.lookupKey,
      // Reclaim the key if an archived or stale price still holds it.
      transfer_lookup_key: true,
      nickname: m.nickname,
      metadata: {
        suparank_price: m.key,
        suparank_catalog: 'v2',
        ...(m.packCredits ? { credits: String(m.packCredits) } : {}),
      },
    },
    { idempotencyKey: `suparank-price-${m.lookupKey}-${m.unitAmount}-${m.interval || 'once'}` }
  );
}

/** prices.list by lookup key, 10 keys per call. Returns lookupKey -> price. */
async function listByLookupKeys(stripe, lookupKeys) {
  const found = new Map();
  for (let i = 0; i < lookupKeys.length; i += LOOKUP_BATCH) {
    const batch = lookupKeys.slice(i, i + LOOKUP_BATCH);
    const res = await stripe.prices.list({ lookup_keys: batch, active: true, limit: 100 });
    for (const p of res?.data || []) {
      if (p.lookup_key && !found.has(p.lookup_key)) found.set(p.lookup_key, p);
    }
  }
  return found;
}

/**
 * Resolve the whole manifest against Stripe. Throws on a Stripe/network
 * failure (the caller then falls back to the persisted map).
 *
 * @returns {{ resolved: Object, problems: Array, retired: Object }}
 *   retired: priceId -> { key, role, planId, source } for prices that exist in
 *   Stripe but are not used (a mismatching env override, a mismatching price
 *   holding the lookup key). They stay mapped, never sellable.
 */
async function resolveAll({ stripe, env = process.env, mode, autoCreate = false, logger = log } = {}) {
  const items = manifest();
  const resolved = {};
  const problems = [];
  const retired = {};

  // 1. env overrides
  for (const m of items) {
    const id = env[m.envVar];
    if (!id) continue;
    let price = null;
    try {
      price = await stripe.prices.retrieve(id);
    } catch (err) {
      if (err?.statusCode === 404 || err?.code === 'resource_missing') {
        problems.push({ key: m.key, problem: `${m.envVar}=${id} does not exist in Stripe (${mode}); ignored` });
        continue;
      }
      throw err;
    }
    const bad = priceProblems(price, m, mode);
    if (bad.length) {
      problems.push({ key: m.key, problem: `${m.envVar}=${id} ignored: ${bad.join(', ')}` });
      // Not sold, but still mapped: subscriptions may sit on it (old v4.1 id).
      if (price?.id) retired[price.id] = retiredRecord(m.key, m, 'env-ignored');
      continue;
    }
    resolved[m.key] = { priceId: price.id, source: 'env' };
  }

  // 2. lookup keys
  const pending = items.filter((m) => !resolved[m.key]);
  const byLookup = await listByLookupKeys(stripe, pending.map((m) => m.lookupKey));
  const missing = [];
  for (const m of pending) {
    const price = byLookup.get(m.lookupKey);
    if (!price) { missing.push(m); continue; }
    const bad = priceProblems(price, m, mode);
    if (bad.length) {
      problems.push({ key: m.key, problem: `lookup ${m.lookupKey} (${price.id}) mismatch: ${bad.join(', ')}` });
      retired[price.id] = retiredRecord(m.key, m, 'lookup-mismatch');
      missing.push(m);
      continue;
    }
    resolved[m.key] = { priceId: price.id, source: 'lookup' };
  }

  // 3. auto-create (test mode, or the explicit live switch)
  if (missing.length && autoCreate) {
    const products = new Map();
    for (const m of missing) {
      try {
        if (!products.has(m.product.key)) products.set(m.product.key, await ensureProduct(stripe, m.product));
        const created = await createPrice(stripe, m, products.get(m.product.key).id);
        resolved[m.key] = { priceId: created.id, source: 'created' };
        logger(`created ${m.key} ${created.id} (${m.lookupKey}, ${mode} mode)`);
      } catch (err) {
        problems.push({ key: m.key, problem: `auto-create failed: ${err.message}` });
      }
    }
  } else {
    for (const m of missing) {
      if (!problems.some((p) => p.key === m.key)) {
        problems.push({ key: m.key, problem: `no active price with lookup key ${m.lookupKey}` });
      }
    }
  }

  // A key that resolved after all carries no problem.
  for (const r of Object.values(resolved)) delete retired[r.priceId];
  return { resolved, problems: problems.filter((p) => !resolved[p.key]), retired };
}

/** Ids of retired env vars (Agency yearly), mapped as before v2. No Stripe call. */
function envRetired(env = process.env) {
  const out = {};
  for (const [envVar, r] of Object.entries(RETIRED_PRICE_ENV_VARS)) {
    const id = typeof env[envVar] === 'string' ? env[envVar].trim() : '';
    if (id) out[id] = { key: null, role: r.role, planId: r.planId, source: 'env-retired' };
  }
  return out;
}

function autoCreateAllowed(mode, env = process.env) {
  if (String(env.STRIPE_CATALOG_AUTOCREATE || '').trim().toLowerCase() === 'on') return true;
  if (String(env.STRIPE_CATALOG_AUTOCREATE || '').trim().toLowerCase() === 'off') return false;
  return mode === 'test';
}

function retiredObject() {
  const out = {};
  for (const [priceId, r] of state.retired) out[priceId] = { ...r };
  return out;
}

async function persist(mode, resolved) {
  try {
    // No connection (a unit test, a boot without Mongo): nothing to write, and
    // no 10-second mongoose buffer wait.
    if (require('mongoose').connection.readyState !== 1) return;
    const StripePriceCatalog = require('../../models/StripePriceCatalog');
    const byKey = manifestByKey();
    const prices = {};
    for (const [key, r] of Object.entries(resolved)) {
      const m = byKey.get(key);
      prices[key] = {
        priceId: r.priceId,
        source: r.source,
        role: m?.role ?? null,
        planId: m?.planId ?? null,
        unitAmount: m?.unitAmount ?? null,
        currency: m?.currency ?? null,
        interval: m?.interval ?? null,
        lookupKey: m?.lookupKey ?? null,
      };
    }
    await StripePriceCatalog.updateOne(
      { mode },
      { $set: { mode, version: 'v2', prices, retired: retiredObject(), resolvedAt: new Date() } },
      { upsert: true }
    );
  } catch (err) {
    warn('could not persist the price map:', err.message);
  }
}

/**
 * The persisted map: entries that still match today's manifest (trusted for
 * a Stripe outage) and, as retired, every other id it ever held (a price
 * whose amount changed, the stored retired map).
 * @returns {Promise<{ resolved: Object, retired: Object }|null>}
 */
async function loadPersistedMap(mode) {
  const StripePriceCatalog = require('../../models/StripePriceCatalog');
  const doc = await StripePriceCatalog.findOne({ mode }).lean();
  if (!doc) return null;
  const byKey = manifestByKey();
  const resolved = {};
  const retired = { ...(doc.retired || {}) };
  for (const [key, r] of Object.entries(doc.prices || {})) {
    if (!r?.priceId) continue;
    const m = byKey.get(key);
    const matches = m
      && (r.unitAmount == null || r.unitAmount === m.unitAmount)
      && (r.interval ?? null) === (m.interval ?? null);
    if (matches) resolved[key] = { priceId: r.priceId, source: 'persisted' };
    else retired[r.priceId] = retiredRecord(key, m || { role: r.role, planId: r.planId }, 'persisted');
  }
  return { resolved, retired };
}

async function loadPersisted(mode) {
  const map = await loadPersistedMap(mode);
  return map ? map.resolved : null;
}

/** The persisted map for a refresh, or null without a database. Never throws. */
async function priorPersisted(mode) {
  try {
    if (require('mongoose').connection.readyState !== 1) return null;
    return await loadPersistedMap(mode);
  } catch (err) {
    warn('persisted map read failed:', err.message);
    return null;
  }
}

/**
 * Resolve the catalog once. Resolves to true when the catalog is ready.
 * Never throws.
 */
async function init({ stripe = null, env = process.env } = {}) {
  const mode = stripeKeyMode(env.STRIPE_SECRET_KEY);
  if (mode === 'none') {
    state.mode = 'none';
    state.lastError = 'STRIPE_SECRET_KEY not set';
    return false;
  }
  const client = stripe || defaultStripe();
  const storeMode = mode === 'live' ? 'live' : 'test';
  try {
    const { resolved, problems, retired } = await resolveAll({
      stripe: client, env, mode: storeMode, autoCreate: autoCreateAllowed(storeMode, env),
    });
    for (const p of problems) warn(`[billing-alert] ${p.key}: ${p.problem}`);
    // Every id the persisted map held stays mapped (retired) when it no
    // longer resolves: a restart must not forget a replaced price.
    const prior = await priorPersisted(storeMode);
    const priorIds = {};
    for (const [key, r] of Object.entries(prior?.resolved || {})) {
      priorIds[r.priceId] = retiredRecord(key, manifestByKey().get(key), 'persisted');
    }
    setEntries(resolved, {
      source: 'stripe',
      mode: storeMode,
      problems,
      retired: { ...(prior?.retired || {}), ...priorIds, ...envRetired(env), ...retired },
    });
    state.lastError = null;
    await persist(storeMode, resolved);
    log(`ready (${storeMode}): ${Object.keys(resolved).length}/${manifest().length} prices resolved`
      + (problems.length ? `, ${problems.length} problem(s)` : ''));
    return true;
  } catch (err) {
    state.lastError = err.message;
    warn('Stripe resolve failed:', err.message);
    if (state.ready) return true; // keep the map we already have
    try {
      const map = await loadPersistedMap(storeMode);
      const persisted = map?.resolved || null;
      if (persisted && Object.keys(persisted).length) {
        setEntries(persisted, {
          source: 'persisted',
          mode: storeMode,
          problems: [{ key: '*', problem: `using the persisted price map: ${err.message}` }],
          retired: { ...(map.retired || {}), ...envRetired(env) },
        });
        warn(`[billing-alert] using the persisted price map (${Object.keys(persisted).length} prices)`);
        return true;
      }
    } catch (loadErr) {
      warn('persisted map load failed:', loadErr.message);
    }
    return false;
  }
}

/**
 * What start() does after one init (pure): 'retry' (Stripe did not answer),
 * 'incomplete' (deploy review: Stripe answered but some auto-creates failed,
 * e.g. a transient prices.create error on first boot; retried with the same
 * backoff a bounded number of times instead of a 6-hour wait with 503s on the
 * missing plans; live mode never auto-creates by default, so an unresolved
 * live key does not loop) or 'done'.
 */
function retryDecision({ ok, source, allResolved, autoCreate, incompleteRetries = 0 }) {
  const healthy = Boolean(ok) && source === 'stripe';
  if (!healthy) return 'retry';
  if (!allResolved && autoCreate && incompleteRetries < INCOMPLETE_RETRY_MAX) return 'incomplete';
  return 'done';
}

/**
 * Boot entry: init, retry with backoff until ready, then refresh every 6 hours
 * (an owner-run script is picked up without a redeploy). Never throws.
 */
function start(opts = {}) {
  let attempt = 0;
  let incompleteRetries = 0;
  const run = async () => {
    _retryTimer = null;
    const ok = await init(opts);
    if (state.mode === 'none') return;
    const decision = retryDecision({
      ok,
      source: state.source,
      allResolved: status().allResolved,
      autoCreate: autoCreateAllowed(state.mode, opts.env || process.env),
      incompleteRetries,
    });
    if (decision !== 'done') {
      if (decision === 'incomplete') incompleteRetries += 1;
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt++, 6));
      _retryTimer = setTimeout(run, delay);
      _retryTimer.unref?.();
    } else {
      attempt = 0;
    }
  };
  if (!_refreshTimer) {
    _refreshTimer = setInterval(() => { init(opts).catch(() => {}); }, REFRESH_MS);
    _refreshTimer.unref?.();
  }
  return run();
}

function stop() {
  if (_retryTimer) clearTimeout(_retryTimer);
  if (_refreshTimer) clearInterval(_refreshTimer);
  _retryTimer = null;
  _refreshTimer = null;
}

// ─── Readers ────────────────────────────────────────────────────

function isReady() {
  return state.ready;
}

function ready() {
  if (state.ready) return Promise.resolve(true);
  return new Promise((resolve) => _readyWaiters.push(resolve));
}

/** true when ready within `timeoutMs`, else false. */
function waitReady(timeoutMs = 5000) {
  if (state.ready) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      _readyWaiters = _readyWaiters.filter((w) => w !== finish);
      resolve(false);
    }, timeoutMs);
    // Not unref'd: a caller is awaiting this answer (a few seconds at most).
    function finish(v) {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(v);
    }
    _readyWaiters.push(finish);
  });
}

/** The Stripe price id of a manifest key, or null when it is not resolved. */
function priceIdFor(key) {
  return state.entries.get(key)?.priceId || null;
}

/** The manifest entry (with priceId) behind a resolved v2 price id. */
function entryForPriceId(priceId) {
  const key = priceId ? state.byPriceId.get(priceId) : null;
  return key ? state.entries.get(key) : null;
}

/**
 * planId ('pro-monthly' ...) of a PLAN price: resolved v2 plan prices first,
 * then the static legacy map. Add-on and pack prices are not plans.
 */
/**
 * { role, planId } of any price id the app ever knew: resolved v2 first,
 * then the retired map, then the static legacy map. null when unknown.
 */
function recordForPriceId(priceId) {
  if (!priceId) return null;
  const e = entryForPriceId(priceId);
  if (e) return { role: e.role, planId: e.planId || null, sellable: Boolean(e.sellable) };
  const r = state.retired.get(priceId) || LEGACY_PRICE_IDS[priceId];
  return r ? { role: r.role, planId: r.planId || null, sellable: false } : null;
}

function planForPriceId(priceId) {
  const r = recordForPriceId(priceId);
  return r && r.role === 'plan' ? r.planId : null;
}

/** 'extra-seat' | 'extra-client' | null for an add-on price (v2, retired or legacy). */
function addOnKindForPriceId(priceId) {
  const r = recordForPriceId(priceId);
  return r && (r.role === 'extra-seat' || r.role === 'extra-client') ? r.role : null;
}

/** true for any price id the app knows (any role), sellable or not. */
function isKnownPriceId(priceId) {
  return Boolean(recordForPriceId(priceId));
}

/** true only for resolved v2 prices (never a legacy id). */
function isSellable(priceId) {
  const e = entryForPriceId(priceId);
  return Boolean(e && e.sellable);
}

/** The v2 plan price id for a public plan ('standard'|'pro'|'agency') and interval. */
function planPriceId(plan, interval) {
  const suffix = interval === 'year' ? 'yearly' : 'monthly';
  return priceIdFor(`${plan}-${suffix}`);
}

/** The extra-seat price id for a planId (v2 key `<plan>-extra-seat-<suffix>`). */
function seatPriceIdForPlan(planId) {
  if (!planId) return null;
  return priceIdFor(`${String(planId).replace(/-(monthly|yearly)$/, '')}-extra-seat-${planId.endsWith('-yearly') ? 'yearly' : 'monthly'}`);
}

/** The extra-client price id for a planId (Agency monthly only). */
function extraClientPriceIdForPlan(planId) {
  return planId === 'agency-monthly' ? priceIdFor('agency-extra-client-monthly') : null;
}

/** Resolved entries (manifest fields + priceId), in manifest order. */
function resolvedEntries() {
  return manifest()
    .filter((m) => state.entries.has(m.key))
    .map((m) => state.entries.get(m.key));
}

/** Retired ids: [[priceId, { key, role, planId, source }]] (never sellable). */
function retiredEntries() {
  return [...state.retired.entries()].map(([id, r]) => [id, { ...r }]);
}

/** Health/status summary (booleans and counts only, safe for /health). */
function status() {
  const total = manifest().length;
  return {
    ready: state.ready,
    mode: state.mode,
    source: state.source,
    resolved: state.entries.size,
    total,
    allResolved: state.ready && state.entries.size === total,
    problems: state.problems.length,
    retired: state.retired.size,
  };
}

function problems() {
  return state.problems.slice();
}

function onChange(fn) {
  _listeners.push(fn);
  return () => { _listeners = _listeners.filter((x) => x !== fn); };
}

// ─── Tests ──────────────────────────────────────────────────────

/**
 * Seed a resolved catalog without Stripe. `map` is key -> priceId; omitted
 * keys get `price_test_v2_<key>`. Pass `{}` with `all: false` for an empty map.
 */
function _setForTests(map = null, { all = true, mode = 'test' } = {}) {
  const resolved = {};
  if (all) {
    for (const m of manifest()) resolved[m.key] = { priceId: `price_test_v2_${m.key.replace(/-/g, '_')}`, source: 'test' };
  }
  for (const [k, v] of Object.entries(map || {})) {
    if (v == null) delete resolved[k];
    else resolved[k] = { priceId: v, source: 'test' };
  }
  // A fresh map: test seeds never retire each other's ids.
  state.entries = new Map();
  state.byPriceId = new Map();
  state.retired = new Map();
  setEntries(resolved, { source: 'test', mode });
}

function _resetForTests() {
  stop();
  state.entries = new Map();
  state.byPriceId = new Map();
  state.retired = new Map();
  state.ready = false;
  state.mode = 'none';
  state.source = null;
  state.problems = [];
  state.resolvedAt = null;
  state.lastError = null;
  _readyWaiters = [];
  _stripe = null;
  for (const fn of _listeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

module.exports = {
  init,
  start,
  stop,
  ready,
  isReady,
  waitReady,
  priceIdFor,
  planPriceId,
  seatPriceIdForPlan,
  extraClientPriceIdForPlan,
  planForPriceId,
  addOnKindForPriceId,
  recordForPriceId,
  isKnownPriceId,
  entryForPriceId,
  isSellable,
  resolvedEntries,
  retiredEntries,
  status,
  problems,
  onChange,
  // shared with scripts/createStripePrices.js and verifyStripePrices.js
  resolveAll,
  listByLookupKeys,
  ensureProduct,
  createPrice,
  priceProblems,
  autoCreateAllowed,
  retryDecision,
  INCOMPLETE_RETRY_MAX,
  envRetired,
  LOOKUP_BATCH,
  // tests
  _setForTests,
  _resetForTests,
};
