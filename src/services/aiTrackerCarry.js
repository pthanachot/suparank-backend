'use strict';

/**
 * Tracker 2.0 (SPEC T4, tracker2.md 4.5, D5/D6): write-time carry-forward.
 *
 * A scheduled scan asks a prompt only on its due engines
 * (services/aiTrackerCadence). For every other engine of the prompt the scan
 * stores a CARRIED entry: a copy of that engine's last delivered measurement
 * with `carried: true` and `carriedFrom: { scanId, answeredAt }` (the scan
 * that holds the answer, and when the engine gave it). The answer text stays
 * in the source scan (`aiResponse: ''`). So the newest scan again holds every
 * engine, and every reader that takes "the prompt's latest delivered result"
 * (dashboard, report, trend, per-day series) reads a carried day the same way
 * as a fresh day with the same answers.
 *
 * Carried entries are:
 *  - never billed and never "delivered" (aiTrackerView.promptDelivered skips
 *    them: a run where every asked engine failed is not billed, and its
 *    failed engines retry the next day, aiTrackerCadence.engineStateWrites);
 *  - never analysed (runScan appends them after the engine loop);
 *  - never a change against an answer from the same source (computeChanges:
 *    carriedSameAsBefore; over a range they are compared with the start);
 *  - dropped once older than TRACKER_CARRY_MAX_AGE_DAYS (14), or the pair's
 *    interval + 7 days when that is longer (aiTrackerCadence
 *    .carryMaxAgeDaysFor): the engine then leaves the prompt's metrics until
 *    it is asked again.
 * A carried answer that is copied again keeps its original `carriedFrom`, so
 * pointers never chain.
 */

const { carryMaxAgeDays } = require('../config/aiTrackerEngines');

const DAY_MS = 24 * 60 * 60 * 1000;

// What a carried entry copies from the source answer (the measurement, small
// fields only). Not copied: aiResponse and bulky evidence, which stay in the
// source scan (patchCarriedAnswers reads the text back when a view needs it).
// source / provider / answeredAt / fallbackFrom / searchResultsCount / market
// are the tracker2-engines fields: copied when the source has them.
const CARRY_FIELDS = Object.freeze([
  'platformId', 'mentioned', 'position', 'cited', 'citationCount', 'citedUrls', 'brandRanking',
  'sentiment', 'sentimentScore', 'noAnswer', 'fanoutQueries', 'fanoutUnavailable', 'modelVariant',
  'analysisDegraded', 'rankMethod', 'rank', 'rankTotal', 'ownSubjectOnly', 'excludedBrands',
  'source', 'provider', 'answeredAt', 'fallbackFrom', 'searchResultsCount', 'market',
]);

/** True for a carried platform result. */
function isCarried(p) {
  return !!(p && p.carried);
}

/** A plain deep copy without Mongo subdocument ids. */
function plainCopy(v) {
  if (Array.isArray(v)) return v.map(plainCopy);
  if (v instanceof Date) return new Date(v.getTime());
  if (v && typeof v === 'object') {
    if (typeof v.toHexString === 'function') return v; // ObjectId
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === '_id') continue;
      out[k] = plainCopy(x);
    }
    return out;
  }
  return v;
}

/** When the engine gave this answer: carriedFrom, the entry's own time, else its scan's. */
function answeredAtOf(entry, scan) {
  if (entry && entry.carried && entry.carriedFrom && entry.carriedFrom.answeredAt) return new Date(entry.carriedFrom.answeredAt);
  if (entry && entry.answeredAt) return new Date(entry.answeredAt);
  const at = scan && (scan.completedAt || scan.startedAt);
  return at ? new Date(at) : null;
}

/**
 * The carried copy of `entry` (a platform result of `scan`), or null when it
 * cannot be carried (missing, errored).
 */
function composeCarriedEntry(entry, scan) {
  if (!entry || entry.error || !entry.platformId) return null;
  const out = {};
  for (const k of CARRY_FIELDS) {
    if (entry[k] !== undefined) out[k] = plainCopy(entry[k]);
  }
  out.aiResponse = '';
  out.error = false;
  out.carried = true;
  if (entry.carried && entry.carriedFrom && entry.carriedFrom.scanId) {
    out.carriedFrom = {
      scanId: entry.carriedFrom.scanId,
      answeredAt: entry.carriedFrom.answeredAt ? new Date(entry.carriedFrom.answeredAt) : null,
    };
  } else {
    if (!scan || !scan._id) return null;
    out.carriedFrom = { scanId: scan._id, answeredAt: answeredAtOf(entry, scan) };
  }
  return out;
}

/** True when a carried entry is older than the maximum age (or of unknown age). */
function isStaleCarry(entry, now, { maxAgeDays = carryMaxAgeDays(), timeScale = 1 } = {}) {
  const at = entry && entry.carriedFrom && entry.carriedFrom.answeredAt ? new Date(entry.carriedFrom.answeredAt) : null;
  if (!at || Number.isNaN(at.getTime())) return true;
  return now.getTime() - at.getTime() > (maxAgeDays * DAY_MS) / (timeScale || 1);
}

/** The platform result for (promptId, engine) in a scan document, or null. */
function entryIn(scan, promptId, engineId) {
  for (const r of (scan && scan.results) || []) {
    if (!r || String(r.promptId) !== String(promptId)) continue;
    const p = (r.platforms || []).find((x) => x && x.platformId === engineId && !x.error);
    if (p) return p;
  }
  return null;
}

/**
 * Append carried entries to a run's per-prompt results, in place. `carry` is
 * a Map promptId → [carried entries]. An engine the result already holds
 * (it was asked) is never duplicated. Returns the number appended.
 */
function appendCarried(results, carry) {
  if (!carry || typeof carry.get !== 'function') return 0;
  let n = 0;
  for (const r of results || []) {
    const list = carry.get(String(r.promptId));
    if (!Array.isArray(list) || list.length === 0) continue;
    if (!Array.isArray(r.platforms)) r.platforms = [];
    for (const entry of list) {
      if (!entry || r.platforms.some((p) => p && p.platformId === entry.platformId)) continue;
      r.platforms.push(entry);
      n++;
    }
  }
  return n;
}

const CARRY_SOURCE_PROJECTION = { 'results.platforms.aiResponse': 0 };
const WINDOW_SCANS_CAP = 100;

/**
 * The carried entries of one run: Map promptId → [entries], for every
 * (prompt, engine) in `plan` (Map promptId → planPromptEngines() result) whose
 * engine is carried. The source is the engine's pointer
 * (`engineState[engine].lastScanId`, read with `engineStateOf`); a pair with
 * no pointer, or whose pointed scan lacks the answer, falls back to the
 * newest ready scan inside the carry window that holds a delivered answer of
 * that engine (prompts from before Tracker 2.0, before the migration ran).
 * Stale answers are dropped. Answer text is never read. `Scan` is the
 * AiTrackerScan model (injected for tests; required lazily otherwise).
 * `maxAgeDaysOf(prompt, engine)` (optional, review fix): the pair's own
 * maximum age (aiTrackerCadence.carryMaxAgeDaysFor: never shorter than its
 * interval), else `maxAgeDays` for every pair.
 */
async function loadCarriedEntries({
  trackerId, prompts, plan, now, timeScale = 1, engineStateOf, Scan = null, maxAgeDays = carryMaxAgeDays(), maxAgeDaysOf = null,
} = {}) {
  const out = new Map();
  if (!plan || typeof plan.get !== 'function') return out;
  const needs = [];
  for (const p of prompts || []) {
    const entry = plan.get(String(p._id));
    for (const e of (entry && entry.carry) || []) {
      const st = typeof engineStateOf === 'function' ? engineStateOf(p, e) : null;
      const age = typeof maxAgeDaysOf === 'function' ? Number(maxAgeDaysOf(p, e)) : NaN;
      needs.push({
        pid: String(p._id), engine: e, pointer: st && st.lastScanId ? String(st.lastScanId) : null,
        maxAgeDays: Number.isFinite(age) && age > 0 ? age : maxAgeDays,
      });
    }
  }
  if (needs.length === 0) return out;
  const Model = Scan || require('../models/AiTrackerScan');
  const found = new Map(); // `${pid}:${engine}` → carried entry

  const pointers = [...new Set(needs.map((n) => n.pointer).filter(Boolean))];
  if (pointers.length > 0) {
    const scans = await Model.find({ _id: { $in: pointers }, trackerId }).select(CARRY_SOURCE_PROJECTION).lean();
    const byId = new Map((scans || []).map((s) => [String(s._id), s]));
    for (const n of needs) {
      const scan = n.pointer ? byId.get(n.pointer) : null;
      const c = scan ? composeCarriedEntry(entryIn(scan, n.pid, n.engine), scan) : null;
      if (c) found.set(`${n.pid}:${n.engine}`, c);
    }
  }

  const missing = needs.filter((n) => !found.has(`${n.pid}:${n.engine}`));
  if (missing.length > 0) {
    const windowDays = Math.max(maxAgeDays, ...missing.map((n) => n.maxAgeDays));
    const since = new Date(now.getTime() - (windowDays * DAY_MS) / (timeScale || 1));
    const scans = await Model.find({ trackerId, status: 'ready', completedAt: { $gte: since } })
      .sort({ completedAt: -1 }).limit(WINDOW_SCANS_CAP).select(CARRY_SOURCE_PROJECTION).lean();
    for (const n of missing) {
      for (const scan of scans || []) {
        const c = composeCarriedEntry(entryIn(scan, n.pid, n.engine), scan);
        if (c) {
          found.set(`${n.pid}:${n.engine}`, c);
          break;
        }
      }
    }
  }

  for (const n of needs) {
    const c = found.get(`${n.pid}:${n.engine}`);
    if (!c || isStaleCarry(c, now, { maxAgeDays: n.maxAgeDays, timeScale })) continue;
    if (!out.has(n.pid)) out.set(n.pid, []);
    out.get(n.pid).push(c);
  }
  return out;
}

/**
 * Read back the answer text of carried entries from their source scans, in
 * place, for views that show or re-measure the text (answer view, change
 * re-measure, report highlights). Only carried entries without text are
 * patched. `Scan` as in loadCarriedEntries. Returns the number patched.
 * Review fix (dashboard reads): a source scan that is itself in `scans` with
 * its text loaded (the dashboard's carry window, after patchAnswers) is used
 * as is; the others are read for the wanted (prompt, engine) pairs only (one
 * aggregation that keeps just those prompts' results and those engines'
 * texts), never every prompt's answers of a source scan. `sources`
 * (optional iterable): more loaded scans to take text from.
 */
async function patchCarriedAnswers(scans, { Scan = null, sources = null } = {}) {
  const wanting = [];
  const loaded = new Map();
  for (const scan of sources || []) if (scan && scan._id) loaded.set(String(scan._id), scan);
  for (const scan of scans || []) {
    if (scan && scan._id) loaded.set(String(scan._id), scan);
    for (const r of (scan && scan.results) || []) {
      for (const p of (r && r.platforms) || []) {
        if (!isCarried(p) || !p.carriedFrom || !p.carriedFrom.scanId) continue;
        if (typeof p.aiResponse === 'string' && p.aiResponse.trim()) continue;
        wanting.push({ promptId: String(r.promptId), p });
      }
    }
  }
  if (wanting.length === 0) return 0;
  const textIn = (src, w) => {
    const r = ((src && src.results) || []).find((x) => x && String(x.promptId) === w.promptId);
    const fp = r && (r.platforms || []).find((x) => x && x.platformId === w.p.platformId && !x.carried && typeof x.aiResponse === 'string');
    return fp && fp.aiResponse ? fp.aiResponse : null;
  };
  let n = 0;
  const toRead = [];
  for (const w of wanting) {
    const text = textIn(loaded.get(String(w.p.carriedFrom.scanId)), w);
    if (text) {
      w.p.aiResponse = text;
      n++;
    } else toRead.push(w);
  }
  if (toRead.length === 0) return n;
  const { Types } = require('mongoose');
  const toId = (v) => (v instanceof Types.ObjectId ? v : (Types.ObjectId.isValid(String(v)) ? new Types.ObjectId(String(v)) : null));
  const promptsBySource = new Map();
  const engines = new Set();
  for (const w of toRead) {
    const sid = String(w.p.carriedFrom.scanId);
    if (!promptsBySource.has(sid)) promptsBySource.set(sid, new Set());
    promptsBySource.get(sid).add(w.promptId);
    engines.add(w.p.platformId);
  }
  const match = [];
  for (const [sid, pids] of promptsBySource) {
    const id = toId(sid);
    const promptIds = [...pids].map(toId).filter(Boolean);
    if (id && promptIds.length) match.push({ _id: id, 'results.promptId': { $in: promptIds } });
  }
  if (match.length === 0) return n;
  const Model = Scan || require('../models/AiTrackerScan');
  const rows = await Model.aggregate([
    { $match: { _id: { $in: match.map((m) => m._id) } } },
    { $project: { 'results.promptId': 1, 'results.platforms.platformId': 1, 'results.platforms.carried': 1, 'results.platforms.aiResponse': 1 } },
    { $unwind: '$results' },
    { $match: { $or: match } },
    {
      $project: {
        promptId: '$results.promptId',
        platforms: {
          $filter: { input: '$results.platforms', as: 'p', cond: { $in: ['$$p.platformId', [...engines]] } },
        },
      },
    },
  ]);
  const bySource = new Map();
  for (const row of rows || []) {
    const sid = String(row._id);
    if (!bySource.has(sid)) bySource.set(sid, { results: [] });
    bySource.get(sid).results.push({ promptId: row.promptId, platforms: row.platforms || [] });
  }
  for (const w of toRead) {
    const text = textIn(bySource.get(String(w.p.carriedFrom.scanId)), w);
    if (text) {
      w.p.aiResponse = text;
      n++;
    }
  }
  return n;
}

module.exports = {
  CARRY_FIELDS,
  isCarried,
  answeredAtOf,
  composeCarriedEntry,
  isStaleCarry,
  entryIn,
  appendCarried,
  loadCarriedEntries,
  patchCarriedAnswers,
};
