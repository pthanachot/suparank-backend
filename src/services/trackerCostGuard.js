/**
 * trackerCostGuard: slows scheduled AI Tracker scans on API engines when a
 * refresh gets too expensive (pricing launch, SPEC T5).
 *
 * Once a day (the 03:00 UTC cron in index.js, before the due-tracker query)
 * evaluate() reads the scheduled refreshes of the last few days from the cost
 * ledger (trackerCostReport), takes their p90, and moves a two-state machine
 * with hysteresis:
 *   normal  -> tripped  when p90 >  trip  ($0.05)
 *   tripped -> normal   when p90 <= clear ($0.035)
 *   fewer than minRefreshes (30) measured scheduled refreshes: no change.
 *   (Split units, a scan total divided across its prompts, never count.)
 * A trip raises the ops alert 'tracker.cost-guard' (once per incident); a
 * clear resolves it.
 *
 * Modes, env TRACKER_COST_GUARD:
 *   observe (default)  measure and alert, never change a cadence
 *   enforce            while tripped, scheduled Daily prompts whose engines
 *                      are all API-path run at TRACKER_COST_GUARD_SLOW_FREQUENCY
 *                      (Weekly). Manual refreshes are never slowed.
 *   off                no measuring, no alert, no slowing
 * Admin override (Admin > Costs, audited): auto | force_slow | force_normal.
 * Overrides act in enforce mode only; force_slow cannot be set in another
 * mode, and one set under enforce is ignored once the mode changes.
 *
 * The scheduler side is the pure effectiveFrequency()/scheduleView() pair:
 * executeScan maps each prompt through scheduleView(p, await policy(), engines)
 * before its due test, tolerance, no-due date, timer advance and next-due
 * date (see NOTES of the ledger lane for the exact call sites). Tracker 2.0's
 * per-engine cadence reads engineMinFrequency() instead.
 *
 * Every exported async function catches its own errors: the guard is a side
 * system and must never stop a scan.
 */

const report = require('./trackerCostReport');
const { SEARCH_ENGINES } = require('../config/vendorFees');

const KEY = 'tracker.cost-guard';
const MODES = Object.freeze(['off', 'observe', 'enforce']);
const OVERRIDES = Object.freeze(['auto', 'force_slow', 'force_normal']);
const FREQ_ORDER = Object.freeze(['Daily', 'Weekly', 'Bi-weekly', 'Monthly']);
const POLICY_TTL_MS = 60 * 1000;

function envNum(name, def, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : def;
}

/** Live settings from env (SPEC T5 defaults). */
function guardConfig() {
  const raw = String(process.env.TRACKER_COST_GUARD || '').trim().toLowerCase();
  const mode = MODES.includes(raw) ? raw : 'observe';
  const tripUsd = envNum('TRACKER_COST_GUARD_TRIP_P90_USD', 0.05);
  // A clear price above the trip price would flap every day: cap it.
  const clearUsd = Math.min(envNum('TRACKER_COST_GUARD_CLEAR_P90_USD', 0.035), tripUsd);
  const slow = String(process.env.TRACKER_COST_GUARD_SLOW_FREQUENCY || '').trim();
  return {
    mode,
    tripUsd,
    clearUsd,
    windowDays: Math.round(envNum('TRACKER_COST_GUARD_WINDOW_DAYS', 3, { min: 1 })),
    minRefreshes: Math.round(envNum('TRACKER_COST_GUARD_MIN_REFRESHES', 30, { min: 1 })),
    slowFrequency: FREQ_ORDER.includes(slow) && slow !== 'Daily' ? slow : 'Weekly',
  };
}

/**
 * The state machine. Pure. `prev` is 'normal' | 'tripped' (anything else
 * reads as normal). Returns { state, reason } where reason is 'tripped',
 * 'cleared', 'held' or 'insufficient'.
 */
function nextState(prev, { p90, n }, cfg) {
  const state = prev === 'tripped' ? 'tripped' : 'normal';
  if (!(n >= cfg.minRefreshes) || p90 == null || !Number.isFinite(p90)) return { state, reason: 'insufficient' };
  if (state === 'normal' && p90 > cfg.tripUsd) return { state: 'tripped', reason: 'tripped' };
  if (state === 'tripped' && p90 <= cfg.clearUsd) return { state: 'normal', reason: 'cleared' };
  return { state, reason: 'held' };
}

/**
 * The scheduler policy from settings + the stored row. Pure. Only enforce
 * mode ever slows a cadence: observe and off ignore every override, so a
 * force_slow set under enforce stops when the env moves to observe (and
 * evaluate() re-arms the monitors). `overrideActive` says whether the stored
 * override is in effect under the current mode.
 */
function computePolicy(cfg, doc) {
  const state = doc && doc.state === 'tripped' ? 'tripped' : 'normal';
  const override = doc && OVERRIDES.includes(doc.override) ? doc.override : 'auto';
  const enforce = cfg.mode === 'enforce';
  let slowApi = false;
  if (enforce) {
    if (override === 'force_slow') slowApi = true;
    else if (override === 'force_normal') slowApi = false;
    else slowApi = state === 'tripped';
  }
  return { mode: cfg.mode, state, override, overrideActive: enforce && override !== 'auto', slowApi, minFrequency: cfg.slowFrequency };
}

/**
 * 'api' when the engine's tracker search goes straight to the vendor's API
 * (ChatGPT, Gemini, Claude, Perplexity today), else 'vendor' (the Google
 * surfaces through DataForSEO). Tracker 2.0 moves ChatGPT and Gemini to the
 * DataForSEO scraper: it changes this one function so both lanes agree.
 */
function enginePath(platformId) {
  // Tracker 2.0 (tracker2-engines): ChatGPT / Gemini asked through the LLM
  // Scraper first are 'vendor' (their API is only the capped fallback).
  if (require('../config/aiTrackerEngines').scraperOnFor(platformId)) return 'vendor';
  return SEARCH_ENGINES.includes(platformId) ? 'api' : 'vendor';
}

/** The slower of two cadences (Daily < Weekly < Bi-weekly < Monthly). */
function slower(a, b) {
  const ia = FREQ_ORDER.indexOf(a);
  const ib = FREQ_ORDER.indexOf(b);
  if (ia < 0) return a;
  if (ib < 0) return a;
  return ib > ia ? b : a;
}

function enginesOf(prompt, monitorEngines) {
  const monitor = Array.isArray(monitorEngines) ? monitorEngines : [];
  const own = prompt && Array.isArray(prompt.models) && prompt.models.length ? prompt.models : null;
  if (!own) return monitor;
  return monitor.length ? own.filter((e) => monitor.includes(e)) : own;
}

/**
 * The cadence the SCHEDULER uses for a prompt. Unchanged unless the policy
 * slows API engines and every engine the prompt runs on is API-path (v1 is
 * prompt-level: a prompt that also runs on a non-API engine keeps its cadence,
 * since slowing it would slow the cheap engine too).
 */
function effectiveFrequency(prompt, policy, monitorEngines) {
  const f = prompt ? prompt.frequency : undefined;
  if (!policy || !policy.slowApi) return f;
  const engines = enginesOf(prompt, monitorEngines);
  if (!engines.length || engines.some((e) => enginePath(e) !== 'api')) return f;
  return slower(f, policy.minFrequency);
}

/**
 * What executeScan's scheduling helpers should read for a prompt
 * (isPromptDue, cronToleranceMs, advanceLastScannedAt, the next-due date):
 * the prompt itself, or a plain copy with the slowed frequency. Never mutates
 * the prompt (a Mongoose document must not be saved with the slowed value).
 */
function scheduleView(prompt, policy, monitorEngines) {
  const f = effectiveFrequency(prompt, policy, monitorEngines);
  if (!prompt || f === prompt.frequency) return prompt;
  return { _id: prompt._id, lastScannedAt: prompt.lastScannedAt, frequency: f, models: prompt.models };
}

/** Per-engine floor for Tracker 2.0's per-engine cadence: a frequency, or null. */
function engineMinFrequency(platformId, policy) {
  return policy && policy.slowApi && enginePath(platformId) === 'api' ? policy.minFrequency : null;
}

// ─── Storage ─────────────────────────────────────────────────────────────

function mongoStore() {
  const M = () => require('../models/TrackerCostGuard');
  return {
    async get() {
      return M().findOne({ key: 'tracker' }).lean();
    },
    async save(patch) {
      const write = () => M().findOneAndUpdate({ key: 'tracker' }, { $set: patch }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
      // Two replicas creating the row at once: the loser's retry updates it.
      return write().catch((e) => {
        if (e && e.code === 11000) return write();
        throw e;
      });
    },
  };
}

/**
 * Scans were slowed and no longer are: bring every scheduled monitor's next
 * date forward to now, so Daily prompts resume at this tick instead of
 * waiting out the weekly date they were given while slowed. A monitor with
 * nothing due just recomputes its next date (executeScan step 3c).
 */
async function rearmScheduled(now) {
  const AiTracker = require('../models/AiTracker');
  const r = await AiTracker.updateMany({ nextScanAt: { $gt: now } }, { $set: { nextScanAt: now } });
  return (r && r.modifiedCount) || 0;
}

let policyCache = null;
function invalidatePolicy() {
  policyCache = null;
}

/** The scheduler policy, cached 60 s. Falls back to "no slowing" on any error. */
async function policy({ now = Date.now(), store = null } = {}) {
  if (policyCache && policyCache.until > now) return policyCache.value;
  const cfg = guardConfig();
  let doc = null;
  // Off never slows, and with no database connection there is nothing to
  // read (a buffered query would hold executeScan for 10 s): no slowing.
  const connected = !!store || require('mongoose').connection.readyState === 1;
  if (cfg.mode !== 'off' && connected) {
    try {
      doc = await (store || mongoStore()).get();
    } catch (e) {
      console.warn('[cost-guard] policy read failed, scans keep their cadence:', e.message);
    }
  }
  const value = computePolicy(cfg, doc);
  policyCache = { until: now + POLICY_TTL_MS, value };
  return value;
}

function usd(v) {
  return Number.isFinite(v) ? `$${v.toFixed(4)}` : 'n/a';
}

/**
 * The daily evaluation. Never throws. Returns the stored evaluation (plus the
 * policy) or null on error. deps: { store, alerts, loadRows, log }.
 */
async function evaluate({ now = new Date(), deps = {} } = {}) {
  const log = deps.log || console;
  try {
    const cfg = guardConfig();
    const store = deps.store || mongoStore();
    const alerts = deps.alerts || require('./opsAlert');
    const prev = (await store.get()) || {};
    // Were scans slowed under the mode of the last evaluation? (The env mode
    // may have changed since: enforce to observe or off also ends slowing.)
    const wasSlow = computePolicy({ ...cfg, mode: MODES.includes(prev.mode) ? prev.mode : cfg.mode }, prev).slowApi;
    const rearmIfStopped = async (nowSlow) => {
      if (!wasSlow || nowSlow) return;
      try {
        const n = await (deps.rearm || rearmScheduled)(now);
        log.log(`[cost-guard] scans no longer slowed: ${n} monitor(s) re-armed`);
      } catch (e) {
        log.error('[cost-guard] re-arm failed (non-fatal):', e && e.message);
      }
    };

    if (cfg.mode === 'off') {
      if (prev.state === 'tripped') await alerts.resolve(KEY, { quiet: true });
      const saved = await store.save({ mode: 'off', state: 'normal', evaluatedAt: now, reason: 'off' });
      invalidatePolicy();
      await rearmIfStopped(false);
      log.log('[cost-guard] mode=off: nothing measured');
      return { ...(saved || {}), policy: computePolicy(cfg, saved) };
    }

    const since = new Date(now.getTime() - cfg.windowDays * report.DAY_MS);
    const rows = await (deps.loadRows || report.loadRows)({ since, until: now, triggers: ['cron'] });
    const folded = report.foldUnits(rows);
    // Split units (a scan total divided evenly across its prompts) are not
    // measurements: they flatten the p90 and one big scan would meet the
    // refresh floor alone. Same rule as the launch gate.
    const units = report.measuredUnits(folded);
    const splitExcluded = folded.length - units.length;
    const values = units.map((u) => u.costUsd);
    const p90 = report.percentile(values, 90);
    const p50 = report.percentile(values, 50);
    const perPlatform = Object.entries(report.perEngine(units))
      .map(([platform, s]) => ({ platform, p90Usd: s.p90, refreshes: s.n }))
      .sort((a, b) => (b.p90Usd || 0) - (a.p90Usd || 0));
    const next = nextState(prev.state, { p90, n: units.length }, cfg);
    const patch = {
      state: next.state,
      mode: cfg.mode,
      p50Usd: p50,
      p90Usd: p90,
      refreshes: units.length,
      tripUsd: cfg.tripUsd,
      clearUsd: cfg.clearUsd,
      windowDays: cfg.windowDays,
      minRefreshes: cfg.minRefreshes,
      evaluatedAt: now,
      reason: next.reason,
      perPlatform,
    };
    if (next.reason === 'tripped') patch.trippedAt = now;
    if (next.reason === 'cleared') patch.clearedAt = now;
    const saved = await store.save(patch);
    invalidatePolicy();
    const nowPolicy = computePolicy(cfg, saved || patch);
    await rearmIfStopped(nowPolicy.slowApi);

    if (next.reason === 'tripped') {
      const top = perPlatform.find((p) => p.platform !== 'analyzer') || perPlatform[0];
      const topText = top ? ` Most expensive engine: ${top.platform} at ${usd(top.p90Usd)} p90.` : '';
      await alerts.raise({
        key: KEY,
        // Whether scans slowed rides in the cause code (alertCopy only sees
        // key, cause and detail): enforce = slowed, override = enforce held
        // normal by an admin, observe = alert only.
        cause: nowPolicy.slowApi ? 'p90_over_enforce' : cfg.mode === 'enforce' ? 'p90_over_override' : 'p90_over_observe',
        detail: `p90 per scheduled refresh ${usd(p90)}, limit ${usd(cfg.tripUsd)}, ${units.length} refreshes in ${cfg.windowDays} days.${topText}`,
      });
    } else if (next.reason === 'cleared') {
      await alerts.resolve(KEY);
    }
    log.log(`[cost-guard] mode=${cfg.mode} state=${next.state} reason=${next.reason} p90=${usd(p90)} refreshes=${units.length} splitExcluded=${splitExcluded} window=${cfg.windowDays}d`);
    return { ...patch, splitExcluded, override: (saved && saved.override) || 'auto', policy: nowPolicy };
  } catch (e) {
    log.error('[cost-guard] evaluation failed (non-fatal):', e && e.message);
    return null;
  }
}

/** Admin: set the override. Returns { before, after } or throws on a bad value. */
async function setOverride(value, { actorEmail = '', store = null, now = new Date(), rearm = rearmScheduled } = {}) {
  if (!OVERRIDES.includes(value)) {
    const err = new Error(`override must be one of ${OVERRIDES.join(', ')}`);
    err.status = 400;
    throw err;
  }
  const cfg = guardConfig();
  // Observe promises "alert only": nothing may slow a cadence outside enforce.
  if (value === 'force_slow' && cfg.mode !== 'enforce') {
    const err = new Error(`Force slow works in enforce mode only. The guard is in ${cfg.mode} mode (env TRACKER_COST_GUARD).`);
    err.status = 400;
    throw err;
  }
  const s = store || mongoStore();
  const prev = (await s.get()) || {};
  const saved = await s.save({ override: value, overrideBy: String(actorEmail || '').slice(0, 200), overrideAt: now });
  invalidatePolicy();
  if (computePolicy(cfg, prev).slowApi && !computePolicy(cfg, saved).slowApi) {
    try { await rearm(now); } catch (e) { console.warn('[cost-guard] re-arm after override failed:', e.message); }
  }
  return { before: prev.override || 'auto', after: (saved && saved.override) || value };
}

/** Admin: settings, the stored row and the live policy. Never throws. */
async function status({ store = null } = {}) {
  const cfg = guardConfig();
  let doc = null;
  try {
    doc = await (store || mongoStore()).get();
  } catch (e) {
    console.warn('[cost-guard] status read failed:', e.message);
  }
  return { config: cfg, guard: doc || null, policy: computePolicy(cfg, doc) };
}

module.exports = {
  KEY,
  MODES,
  OVERRIDES,
  FREQ_ORDER,
  guardConfig,
  nextState,
  computePolicy,
  enginePath,
  slower,
  effectiveFrequency,
  scheduleView,
  engineMinFrequency,
  policy,
  invalidatePolicy,
  evaluate,
  setOverride,
  status,
  mongoStore,
  rearmScheduled,
};
