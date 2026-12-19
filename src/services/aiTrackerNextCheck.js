'use strict';

/**
 * Dec 19 (QA UX #5, manage lane): when each prompt is checked next, for the
 * Manage prompts schedule line ("Next check: Mon (all engines)").
 *
 * Read from the same per-engine schedule the scheduled scans use
 * (services/aiTrackerCadence: max(prompt cadence, engine floor), one anchor
 * per engine). Additive dashboard fields on each active, unlocked prompt:
 *  - nextCheckAt: ISO time of the earliest due (prompt, engine) pair; `now`
 *    when a pair is already due (never asked, or overdue);
 *  - nextCheckEngines: the prompt's engines due within a day of that time.
 * Nothing is added when the plan has no scheduled scans, for a paused or
 * locked prompt, or when no engine of the monitor can run the prompt.
 * The cost guard's slower API cadence is not applied (as updatePrompt's
 * nextDueAt pull-forward), so a guarded engine may read a day early.
 * Review fix: the cron starts a monitor's scheduled scan only at its
 * `nextScanAt`, so a pair due before it (an engine turned on since the last
 * run has no anchor and reads "due now") is asked at that run, not today.
 * Each pair's time is max(its due time, nextScanAt) when nextScanAt is given.
 *
 * Pure: no DB, no clock reads (the caller passes `now`).
 */

const trackerCadence = require('./aiTrackerCadence');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @param {object[]} prompts lean AiTrackerPrompt docs (engineState included)
 * @param {string[]} monitorEngines the monitor's engines this server can run
 * @param {{ now: Date, scheduled?: boolean, nextScanAt?: Date|string|null }} opts
 *   nextScanAt: the monitor's next scheduled run (AiTracker.nextScanAt)
 * @returns {Map<string, { nextCheckAt: string, nextCheckEngines: string[] }>}
 */
function nextChecksByPrompt(prompts, monitorEngines, { now, scheduled = true, nextScanAt = null } = {}) {
  const out = new Map();
  if (!scheduled || !(now instanceof Date)) return out;
  const runAt = nextScanAt ? new Date(nextScanAt) : null;
  const floor = runAt && !Number.isNaN(runAt.getTime()) && runAt > now ? runAt : now;
  for (const p of prompts || []) {
    if (!p || p.active === false || p.locked) continue;
    const engines = trackerCadence.promptEngines(p, monitorEngines);
    if (engines.length === 0) continue;
    const dues = engines.map((e) => {
      const at = trackerCadence.engineDueAt(p, e);
      return { e, at: at && at > floor ? at : floor };
    });
    const first = dues.reduce((a, b) => (b.at < a.at ? b : a));
    const nextCheckEngines = dues.filter((d) => d.at.getTime() - first.at.getTime() < DAY_MS).map((d) => d.e);
    out.set(String(p._id), { nextCheckAt: first.at.toISOString(), nextCheckEngines });
  }
  return out;
}

/** Adds the fields to the dashboard's formatted prompts (by `id`), in place. */
function addNextChecks(formatted, prompts, monitorEngines, opts) {
  const byId = nextChecksByPrompt(prompts, monitorEngines, opts);
  for (const fp of formatted || []) {
    const n = fp && byId.get(String(fp.id));
    if (n) Object.assign(fp, n);
  }
  return formatted;
}

module.exports = { nextChecksByPrompt, addNextChecks };
