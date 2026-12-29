'use strict';

/**
 * AI Tracker scan progress (QA 19 Dec 2026, M5 + UX #1): the one place that
 * says how far a scan is and how long it has left.
 *
 * How a scan runs (aiTrackerScanEngine.runScan): every engine asks the run's
 * prompts one after another, and the engines run side by side. So a scan of
 * 5 prompts on 6 engines is 30 checks, and it takes about as long as its
 * slowest engine needs for 5 checks (not 6 x 5 checks in a row). A scan that
 * a person started asks each engine a few prompts at once
 * (aiTrackerScanSlots): then it is 5 checks shared by that many.
 *
 * runScan writes, per engine (platformStatuses[]):
 *   cells         one letter per prompt, in run order: q queued, r running,
 *                 d done, f failed, n no answer (Google showed none),
 *                 s skipped (not asked this run: the prompt is off for this
 *                 engine, or the engine is not due and its last answer is
 *                 carried). Skipped checks are not counted.
 *   busyMs        time spent on this engine's finished checks
 *   runningSince  when its current check started (null between checks); of
 *                 several, the one that started last
 *   atOnce        checks it has on its way at the same time (only written in
 *                 a scan that asks several at once)
 *
 * Everything here is pure, so the estimate is unit-tested directly.
 */

/** Seconds one check takes on each engine (answer plus analysis), before
 *  the run has timed any. Calibrated on the 19 Dec 2026 QA scan: 5 prompts
 *  on 6 engines took about 6.5 min, the ChatGPT app being the slowest. */
const CHECK_SECONDS = Object.freeze({
  chatgpt: 75,
  gemini: 60,
  perplexity: 30,
  claude: 45,
  ai_overview: 25,
  ai_mode: 40,
});
const DEFAULT_CHECK_SECONDS = 60;
/** Saving results and the score after the last answer. */
const TAIL_SECONDS = 15;

const CELL_STATES = Object.freeze({ q: 'queued', r: 'running', d: 'done', f: 'failed', n: 'no_answer', s: 'skipped' });
const FINISHED = new Set(['d', 'f', 'n']);

function priorSeconds(engine) {
  return CHECK_SECONDS[engine] || DEFAULT_CHECK_SECONDS;
}

/** The engine's letters, or ones derived from `completed` (an engine row
 *  written without cells: done up to `completed`, then the running one). */
function cellsOfStatus(status, promptCount) {
  if (status && typeof status.cells === 'string' && status.cells.length > 0) return status.cells.slice(0, promptCount || status.cells.length);
  const done = status && Number.isFinite(status.completed) ? Math.max(0, status.completed) : 0;
  let out = '';
  for (let i = 0; i < promptCount; i += 1) {
    if (i < done) out += 'd';
    else if (i === done && status && status.status === 'scanning') out += 'r';
    else out += 'q';
  }
  return out;
}

/** A number of checks at the same time: a whole number, 1 when unknown. */
function atOnceOf(n) {
  return Number.isFinite(n) && n > 1 ? Math.floor(n) : 1;
}

/**
 * Seconds left in the run from its engines' rows at `now` (ms).
 * Per engine: the checks left (shared by the ones it runs at once) times its
 * pace, less what its current check
 * has already used. The pace starts at the engine's prior and moves toward
 * the observed mean as checks finish (one prior check of weight, so one odd
 * check cannot swing it). The run ends with its slowest engine.
 */
function secondsLeft(statuses, promptCount, now) {
  let worst = 0;
  let any = false;
  for (const s of Array.isArray(statuses) ? statuses : []) {
    if (!s || !s.platformId) continue;
    const cells = cellsOfStatus(s, promptCount);
    let finished = 0;
    let left = 0;
    for (const c of cells) {
      if (FINISHED.has(c)) finished += 1;
      else if (c === 'q' || c === 'r') left += 1;
    }
    if (left === 0) continue;
    any = true;
    const prior = priorSeconds(s.platformId);
    const busy = Number.isFinite(s.busyMs) && s.busyMs > 0 ? s.busyMs / 1000 : 0;
    const pace = (busy + prior) / (finished + 1);
    const since = s.runningSince ? new Date(s.runningSince).getTime() : NaN;
    const running = Number.isFinite(since) ? Math.max(0, (now - since) / 1000) : 0;
    // A check past its pace still has some time left (never a negative or a 0).
    const used = Math.min(running, pace * 0.9);
    worst = Math.max(worst, Math.ceil(left / atOnceOf(s.atOnce)) * pace - used);
  }
  return any ? Math.round(worst + TAIL_SECONDS) : TAIL_SECONDS;
}

/** Seconds a scan of `promptCount` prompts on `engines` takes before it
 *  starts (the confirm dialog and a queued scan): the slowest engine's
 *  checks in a row (`atOnce` of them at a time), plus the tail. */
function estimateScanSeconds(engines, promptCount, atOnce = 1) {
  const n = Math.max(0, Math.round(Number(promptCount) || 0));
  const ids = Array.isArray(engines) ? engines : [];
  if (n === 0 || ids.length === 0) return 0;
  return Math.round(Math.max(...ids.map((id) => priorSeconds(id))) * Math.ceil(n / atOnceOf(atOnce)) + TAIL_SECONDS);
}

/**
 * The next "expected end" of a running scan (ms epoch): now plus the seconds
 * left, never later than the one served before (`prevEtaAt`), so the time
 * left only goes down during a run.
 */
function nextEtaAt(statuses, promptCount, now, prevEtaAt) {
  const at = now + secondsLeft(statuses, promptCount, now) * 1000;
  const prev = prevEtaAt ? new Date(prevEtaAt).getTime() : NaN;
  return Number.isFinite(prev) ? Math.min(prev, at) : at;
}

/**
 * The progress the scan status and the dashboard serve while a scan is
 * pending or running, else null:
 *   { checksDone, checksTotal, etaSeconds, cells: [{ promptId, engine, state }] }
 * `engines` are the engines of a queued run (no engine rows yet); its
 * `scanAtOnce` is how many prompts each will be asked at the same time.
 */
function checksProgressOf(doc, now = Date.now(), engines = null) {
  if (!doc || (doc.scanStatus !== 'scanning' && doc.scanStatus !== 'pending')) return null;
  const promptIds = Array.isArray(doc.scanPromptIds) ? doc.scanPromptIds.map((id) => String(id)) : [];
  if (promptIds.length === 0) return null;
  let statuses = Array.isArray(doc.platformStatuses) ? doc.platformStatuses.filter((s) => s && s.platformId) : [];
  const queued = statuses.length === 0;
  if (queued) {
    const ids = Array.isArray(engines) ? engines : Array.isArray(doc.defaultModels) ? doc.defaultModels : [];
    statuses = ids.map((platformId) => ({ platformId, status: 'queued', cells: 'q'.repeat(promptIds.length) }));
  }
  const cells = [];
  let checksDone = 0;
  let checksTotal = 0;
  for (const s of statuses) {
    let letters = cellsOfStatus(s, promptIds.length);
    // An engine still at work is always on its next queued check (the run
    // writes "running" with the next answer, so between two writes it reads q).
    if (!queued && doc.scanStatus === 'scanning' && s.status !== 'completed' && !letters.includes('r')) {
      const i = letters.indexOf('q');
      if (i >= 0) letters = `${letters.slice(0, i)}r${letters.slice(i + 1)}`;
    }
    promptIds.forEach((promptId, i) => {
      const c = letters[i] || 'q';
      cells.push({ promptId, engine: s.platformId, state: CELL_STATES[c] || 'queued' });
      if (c === 's') return;
      checksTotal += 1;
      if (FINISHED.has(c)) checksDone += 1;
    });
  }
  let etaSeconds;
  const etaAt = doc.scanEtaAt ? new Date(doc.scanEtaAt).getTime() : NaN;
  if (!queued && doc.scanStatus === 'scanning' && Number.isFinite(etaAt)) {
    etaSeconds = Math.max(0, Math.round((etaAt - now) / 1000));
  } else if (queued) {
    etaSeconds = estimateScanSeconds(statuses.map((s) => s.platformId), promptIds.length, doc.scanAtOnce);
  } else {
    etaSeconds = secondsLeft(statuses, promptIds.length, now);
  }
  return { checksDone, checksTotal, etaSeconds, cells };
}

/** Percent of checks finished (0-100), the scan's `scanProgress`. */
function checksPercent(done, total) {
  if (!(total > 0)) return 100;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

module.exports = {
  CHECK_SECONDS,
  TAIL_SECONDS,
  CELL_STATES,
  priorSeconds,
  cellsOfStatus,
  secondsLeft,
  estimateScanSeconds,
  nextEtaAt,
  checksProgressOf,
  checksPercent,
};
