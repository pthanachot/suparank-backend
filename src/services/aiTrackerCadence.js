'use strict';

/**
 * Tracker 2.0 (SPEC T4, tracker2.md 4.4, D7/D8): per-engine cadence.
 *
 * A prompt has one cadence (Daily, Weekly, ...) and each engine has a floor
 * (config/aiTrackerEngines ENGINE_FLOOR_DAYS: ChatGPT, Gemini, AI Overviews
 * and AI Mode 1 = follow the prompt; Claude and Perplexity 7). The interval
 * of one (prompt, engine) pair is max(prompt cadence, engine floor), so a
 * Daily prompt asks Claude once a week and a Weekly prompt asks every engine
 * weekly. The cost guard's slow cadence for API engines (trackerCostGuard
 * engineMinFrequency) is a third floor, passed in as `minFrequency`.
 *
 * Each pair has its own schedule anchor, `AiTrackerPrompt.engineState[engine]
 * = { lastScannedAt, lastAnsweredAt, lastScanId }`. `lastScannedAt` is the
 * fixed-rate anchor (as the prompt's own lastScannedAt was);
 * `lastAnsweredAt` / `lastScanId` point at the engine's last delivered answer,
 * which scans carry forward on the days the engine is not asked
 * (services/aiTrackerCarry).
 *
 * Anchor rules (engineAnchor):
 *  - the pair's own lastScannedAt when stored;
 *  - a prompt with NO engine state at all (written before Tracker 2.0, the
 *    migration not run yet): the prompt's lastScannedAt, when every engine
 *    was asked, moved back by the engine's stagger for a slow engine (D8);
 *  - otherwise (a prompt with state, but not for this engine: an engine
 *    turned on later): no anchor, due now.
 * D8 stagger: an engine slower than its prompt (floor > prompt days) is
 * spread over its floor by hash(promptId + engine) % floor days, so the
 * weekly engines of a monitor's Daily prompts do not all run on one day.
 *
 * Pure: no DB, no clock reads (the caller passes scanStart / now).
 */

const crypto = require('crypto');
const { engineFloorDays, carryMaxAgeDays } = require('../config/aiTrackerEngines');

// Same table as aiTrackerController FREQ_DAYS (a test pins them equal).
const FREQ_DAYS = Object.freeze({ Daily: 1, Weekly: 7, 'Bi-weekly': 14, Monthly: 30 });

function freqDaysOf(frequency) {
  return FREQ_DAYS[frequency] || 7;
}

/** Days as ms at the dev time scale, the same expression as freqMsOf. */
function daysMs(days, timeScale) {
  return (days / (timeScale || 1)) * 24 * 60 * 60 * 1000;
}

/**
 * The engines a prompt runs on: `engines` (the monitor's engines that can
 * run on this server) narrowed by the prompt's own list, when it has one.
 */
function promptEngines(prompt, engines) {
  const list = Array.isArray(engines) ? engines : [];
  const own = prompt && Array.isArray(prompt.models) && prompt.models.length > 0 ? prompt.models : null;
  return own ? list.filter((e) => own.includes(e)) : [...list];
}

/** The stored state of one engine (Mongoose Map or lean object), or null. */
function engineStateOf(prompt, engineId) {
  const s = prompt && prompt.engineState;
  if (!s || typeof s !== 'object') return null;
  const v = typeof s.get === 'function' ? s.get(engineId) : s[engineId];
  return v && typeof v === 'object' ? v : null;
}

/** True when the prompt stores state for at least one engine. */
function hasEngineState(prompt) {
  const s = prompt && prompt.engineState;
  if (!s || typeof s !== 'object') return false;
  if (typeof s.get === 'function' && typeof s.size === 'number') return s.size > 0;
  return Object.keys(s).length > 0;
}

/**
 * The pair's interval in days: max(prompt cadence, engine floor, the cost
 * guard's floor). `minFrequency` (a frequency name or null) is the guard's.
 */
function engineIntervalDays(prompt, engineId, { minFrequency = null } = {}) {
  const guard = minFrequency && FREQ_DAYS[minFrequency] ? FREQ_DAYS[minFrequency] : 0;
  return Math.max(freqDaysOf(prompt && prompt.frequency), engineFloorDays(engineId), guard);
}

function engineIntervalMs(prompt, engineId, timeScale = 1, opts = {}) {
  return daysMs(engineIntervalDays(prompt, engineId, opts), timeScale);
}

// D8 spreads a slow engine over at most a week (a 30-day floor is spread over
// 7 days too), which also bounds the first carry window (carryMaxAgeDaysFor).
const STAGGER_MAX_DAYS = 7;
// Review fix: a due pair whose ask failed stays due (the next daily tick
// retries it), at most MAX_FAILED_ASKS failed asks in a row; then it waits
// its full interval.
const MAX_FAILED_ASKS = 3;

/** D8: hash(promptId + engine) % span, a whole number of days. */
function staggerDays(promptId, engineId, spanDays = 7) {
  const span = Math.max(1, Math.floor(spanDays));
  const h = crypto.createHash('sha1').update(`${String(promptId)}:${engineId}`).digest();
  return h.readUInt32BE(0) % span;
}

/**
 * The stagger of a slow engine (its floor is longer than the prompt's
 * cadence), else 0. `baseFrequency` (set by a scheduler view that slowed the
 * prompt, e.g. the cost guard) is the prompt's stored cadence, so the stagger
 * never moves while a guard is on.
 */
function staggerMs(prompt, engineId, timeScale = 1) {
  const floor = engineFloorDays(engineId);
  if (!prompt || !(floor > freqDaysOf(prompt.baseFrequency || prompt.frequency))) return 0;
  return daysMs(staggerDays(prompt._id, engineId, Math.min(floor, STAGGER_MAX_DAYS)), timeScale);
}

/** The pair's schedule anchor (see the module note), or null = due now. */
function engineAnchor(prompt, engineId, timeScale = 1) {
  const st = engineStateOf(prompt, engineId);
  if (st && st.lastScannedAt) return new Date(st.lastScannedAt);
  if (hasEngineState(prompt)) return null;
  if (!prompt || !prompt.lastScannedAt) return null;
  return new Date(new Date(prompt.lastScannedAt).getTime() - staggerMs(prompt, engineId, timeScale));
}

/** When the pair is due next (a Date), or null when it is due now (never asked). */
function engineDueAt(prompt, engineId, { timeScale = 1, minFrequency = null } = {}) {
  const anchor = engineAnchor(prompt, engineId, timeScale);
  if (!anchor) return null;
  return new Date(anchor.getTime() + engineIntervalMs(prompt, engineId, timeScale, { minFrequency }));
}

/** Is the pair due at scanStart (with the cron tolerance, like isPromptDue)? */
function isEngineDue(prompt, engineId, scanStart, timeScale = 1, toleranceMs = 0, { minFrequency = null } = {}) {
  const at = engineDueAt(prompt, engineId, { timeScale, minFrequency });
  return !at || scanStart.getTime() + (toleranceMs || 0) >= at.getTime();
}

const guardOf = (minFrequencyOf, engineId) => (typeof minFrequencyOf === 'function' ? minFrequencyOf(engineId) || null : null);

/**
 * What one run does with one prompt's engines (`engines`: promptEngines()).
 *  - single (one-prompt refresh): every engine asked, every timer reset;
 *  - force (refresh all): every engine asked, timers reset for the due ones;
 *  - scheduled: only the due engines asked; the others are carried.
 * Returns { engines, ask, due, carry } (engine id arrays, in `engines` order).
 */
function planPromptEngines(prompt, engines, {
  scanStart, timeScale = 1, toleranceMs = 0, force = false, singlePrompt = false, minFrequencyOf = null,
} = {}) {
  const list = Array.isArray(engines) ? [...engines] : [];
  const due = singlePrompt
    ? list
    : list.filter((e) => isEngineDue(prompt, e, scanStart, timeScale, toleranceMs, { minFrequency: guardOf(minFrequencyOf, e) }));
  const ask = singlePrompt || force ? list : due;
  const carry = list.filter((e) => !ask.includes(e));
  return { engines: list, ask, due, carry };
}

/**
 * The pair's new anchor after it delivered on a run where it was due
 * (advanceLastScannedAt's rules, per engine): a one-prompt refresh anchors to
 * now; a past anchor jumps to the latest interval boundary at or before
 * scanStart; no anchor (first answer) is now PLUS the stagger for a slow
 * engine (D8, review fix: forward, so the second ask comes 7 + s days after
 * the first and never sooner than the weekly floor; only the legacy anchor in
 * engineAnchor staggers back, where the engine really was asked daily); a
 * future anchor (clock skew) normalizes to now.
 */
function advanceEngineScannedAt(prompt, engineId, { scanStart, now, timeScale = 1, singlePrompt = false, minFrequency = null }) {
  if (singlePrompt) return now;
  const anchor = engineAnchor(prompt, engineId, timeScale);
  if (anchor && anchor <= scanStart) {
    const ms = engineIntervalMs(prompt, engineId, timeScale, { minFrequency });
    const intervals = Math.max(1, Math.floor((scanStart.getTime() - anchor.getTime()) / ms));
    return new Date(anchor.getTime() + intervals * ms);
  }
  if (anchor) return now;
  return new Date(now.getTime() + staggerMs(prompt, engineId, timeScale));
}

/**
 * The oldest carried answer of this pair a scan keeps, in days: the carry max
 * age (14), or the pair's interval plus the longest D8 stagger when that is
 * longer (TRACKER_ENGINE_FLOOR_DAYS {"claude":30}, or the cost guard's Monthly
 * floor): a carry is never dropped between two planned asks.
 */
function carryMaxAgeDaysFor(prompt, engineId, { minFrequency = null } = {}) {
  return Math.max(carryMaxAgeDays(), engineIntervalDays(prompt, engineId, { minFrequency }) + STAGGER_MAX_DAYS);
}

/**
 * The earliest due date over the prompt's engines (`scanStart` for an engine
 * never asked), or null when the prompt runs on no engine.
 */
function nextPromptDueAt(prompt, engines, { scanStart, timeScale = 1, minFrequencyOf = null } = {}) {
  let best = null;
  for (const e of engines || []) {
    const at = engineDueAt(prompt, e, { timeScale, minFrequency: guardOf(minFrequencyOf, e) }) || scanStart;
    if (!best || at < best) best = at;
  }
  return best;
}

/**
 * Tracker review (D8): "a Weekly prompt asks all engines the same day". The
 * stagger applies only while an engine's floor is longer than the prompt's
 * cadence. After a cadence change (Daily -> Weekly by the user, a downgrade
 * clamp, a migration order) a slow engine kept its staggered phase, so a
 * Weekly monitor ran (and emailed) on up to 3 days a week. When such an
 * engine (no stagger now) delivers on a due ask, its new anchor is the
 * prompt's fast-engine anchor (the latest of the floor-1 engines), so both
 * come due together from then on. Only when that anchor is on schedule (its
 * next due date is after this run), so a failing fast engine never drags the
 * slow one into daily asks. Mutates `set`.
 */
function realignUnstaggered(prompt, plan, set, { scanStart, timeScale = 1, singlePrompt = false, path, delivered }) {
  if (singlePrompt || !scanStart) return;
  const engines = plan.engines || [];
  let ref = null;
  for (const f of engines) {
    if (engineFloorDays(f) > 1) continue;
    const raw = set[path(f, 'lastScannedAt')] || (engineStateOf(prompt, f) || {}).lastScannedAt;
    if (!raw) continue;
    const at = new Date(raw);
    if (!Number.isNaN(at.getTime()) && (!ref || at > ref)) ref = at;
  }
  if (!ref) return;
  for (const e of plan.ask || []) {
    if (!delivered.has(e) || engineFloorDays(e) <= 1 || staggerMs(prompt, e, timeScale) !== 0) continue;
    const mine = set[path(e, 'lastScannedAt')];
    if (!mine || new Date(mine).getTime() === ref.getTime()) continue;
    if (ref.getTime() + engineIntervalMs(prompt, e, timeScale) <= scanStart.getTime()) continue;
    set[path(e, 'lastScannedAt')] = new Date(ref);
  }
}

/**
 * The `$set` paths a finished run writes for one prompt (empty object when
 * nothing changes). `result` is the prompt's result of this run, `plan` its
 * planPromptEngines() entry.
 *  - an asked engine that delivered (answer or Google noAnswer; not an error,
 *    not carried): lastAnsweredAt (the answer's answeredAt, else `now`) and
 *    lastScanId = this scan (the carry pointer); lastScannedAt advances when
 *    the engine was due (every engine on a one-prompt refresh);
 *  - an asked engine that failed: no pointer change. When it was due (review
 *    fix): `failedAsks` + 1 and it stays due, so the next daily tick retries
 *    it; a no-retry error (`errorNoRetry` on the entry: a refusal, 401/402/
 *    403, a rejected task, which a retry cannot fix and may bill again) or the
 *    MAX_FAILED_ASKS-th failure in a row advances its anchor a full interval
 *    (as a delivery would) and resets the count. A delivery resets it too. A
 *    transient platform failure (`errorTransient`: the daily API fallback cap,
 *    a DataForSEO account/funds problem) stays due with no strike. A
 *    one-prompt refresh leaves a failed engine as it was;
 *  - a carried engine with no stored pointer: the pointer of the answer it
 *    carried (so the next run reads it directly);
 *  - a prompt with no engine state yet: every other engine's anchor is
 *    written as it reads now (engineAnchor), so a slow engine keeps its
 *    staggered date instead of sliding with the prompt's own anchor.
 */
function engineStateWrites(prompt, result, plan, { scanId, scanStart, now, timeScale = 1, singlePrompt = false, minFrequencyOf = null } = {}) {
  const set = {};
  if (!prompt || !plan) return set;
  const platforms = result && Array.isArray(result.platforms) ? result.platforms : [];
  const path = (e, field) => `engineState.${e}.${field}`;
  const written = new Set();
  const delivered = new Set();
  for (const e of plan.ask || []) {
    const entry = platforms.find((p) => p && p.platformId === e && !p.carried && !p.error);
    if (!entry) {
      // Review fix: a due engine that failed stays due (the next daily tick
      // retries it) at most MAX_FAILED_ASKS times in a row; a no-retry error
      // or the last strike waits its full interval (pointer unchanged).
      const failed = platforms.find((p) => p && p.platformId === e && !p.carried && p.error);
      if (failed && !singlePrompt && (plan.due || []).includes(e)) {
        written.add(e);
        // Tracker review: a platform-level condition (today's API fallback
        // cap used up, a DataForSEO account or funds problem) is not this
        // pair's fault and clears on its own (the cap resets at the next UTC
        // day, an owner top-up). The pair stays due with no strike, so the
        // next daily tick asks it again instead of waiting 7 to 30 days.
        if (failed.errorTransient === true) continue;
        const st = engineStateOf(prompt, e);
        const fails = (st && Number(st.failedAsks)) || 0;
        if (failed.errorNoRetry === true || fails + 1 >= MAX_FAILED_ASKS) {
          set[path(e, 'lastScannedAt')] = advanceEngineScannedAt(prompt, e, {
            scanStart, now, timeScale, minFrequency: guardOf(minFrequencyOf, e),
          });
          set[path(e, 'failedAsks')] = 0;
        } else {
          set[path(e, 'failedAsks')] = fails + 1;
        }
      }
      continue;
    }
    written.add(e);
    delivered.add(e);
    const st = engineStateOf(prompt, e);
    if (st && Number(st.failedAsks) > 0) set[path(e, 'failedAsks')] = 0;
    set[path(e, 'lastAnsweredAt')] = entry.answeredAt ? new Date(entry.answeredAt) : now;
    set[path(e, 'lastScanId')] = scanId;
    if (singlePrompt || (plan.due || []).includes(e)) {
      set[path(e, 'lastScannedAt')] = advanceEngineScannedAt(prompt, e, {
        scanStart, now, timeScale, singlePrompt, minFrequency: guardOf(minFrequencyOf, e),
      });
    }
  }
  realignUnstaggered(prompt, plan, set, { scanStart, timeScale, singlePrompt, path, delivered });
  for (const p of platforms) {
    if (!p || !p.carried || !p.carriedFrom || !p.carriedFrom.scanId || written.has(p.platformId)) continue;
    const st = engineStateOf(prompt, p.platformId);
    if (st && st.lastScanId) continue;
    set[path(p.platformId, 'lastScanId')] = p.carriedFrom.scanId;
    if (p.carriedFrom.answeredAt) set[path(p.platformId, 'lastAnsweredAt')] = new Date(p.carriedFrom.answeredAt);
  }
  if (!hasEngineState(prompt)) {
    for (const e of plan.engines || []) {
      if (set[path(e, 'lastScannedAt')]) continue;
      const anchor = engineAnchor(prompt, e, timeScale);
      if (anchor) set[path(e, 'lastScannedAt')] = anchor;
    }
  }
  return set;
}

module.exports = {
  FREQ_DAYS,
  freqDaysOf,
  promptEngines,
  engineStateOf,
  hasEngineState,
  engineIntervalDays,
  engineIntervalMs,
  staggerDays,
  staggerMs,
  engineAnchor,
  engineDueAt,
  isEngineDue,
  planPromptEngines,
  advanceEngineScannedAt,
  carryMaxAgeDaysFor,
  STAGGER_MAX_DAYS,
  MAX_FAILED_ASKS,
  nextPromptDueAt,
  engineStateWrites,
};
