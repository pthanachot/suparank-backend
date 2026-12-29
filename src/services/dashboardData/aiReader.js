'use strict';

/**
 * Reads one AI Tracker monitor for the Client Dashboard and the reports'
 * `deep` block. Never starts a scan, never uses a credit.
 *
 * Every number comes from the AI Tracker's own code, so it is the same number
 * on every screen:
 *  - the state at a moment is reportService._loadMonitorView (each active
 *    question's latest answer, hidden rivals out), as in the monthly report;
 *  - rates and ranks are the controller's formulas (metricFormulas), the
 *    score is aiTrackerVisibility;
 *  - a point of a trend is what the full scan recorded when it finished
 *    (`recorded`). Scans from before that, or before today's score, are
 *    counted again from their answers, at most READ_MAX of them; older ones
 *    are a gap, never a guess.
 *
 * "Links to you" is an answer that links to a page of the client's site, the
 * rule of aiTrackerCitations (answersCitingYou). It is not the tracker's
 * citation rate, which counts only answers that also name the brand.
 */

const AiTracker = require('../../models/AiTracker');
const AiTrackerPrompt = require('../../models/AiTrackerPrompt');
const AiTrackerScan = require('../../models/AiTrackerScan');
const { SCORE_VERSION, isMeasured, averagePromptVisibility, trendPointScore } = require('../aiTrackerVisibility');
const view = require('../aiTrackerView');
const { ownCitationTotals } = require('../aiTrackerCitations');
const { runWithTracker, creditOwnDomainsInPlace } = require('../aiTrackerBrandProfile');
const { aggregateCompetitors, extractBrand, isSameBrand, urlMatchesDomain } = require('../aiTrackerScanEngine');

const TRACKER_FIELDS = '_id name domain dismissedCompetitors brandAliases ownDomains ignoreNames ignoreDomains';
const FULL_SCAN = { status: 'ready', trigger: { $ne: 'single' } };
// Scans listed for one window: about 16 months of daily scans.
const LIST_MAX = 500;
// Past scans counted again from their answers for one chart.
const READ_MAX = 31;
// Runs behind them (a question that a scan did not ask keeps its last answer).
const CARRY_MAX = 160;
// A few answers that failed on one side are no other set of questions.
const MISSING_OK = 0.1;
// A scan this many days before the comparison range says nothing about it.
const OLD_SCAN_DAYS = 45;

const reports = () => require('../reportService');
const formulas = () => require('../../controllers/aiTrackerController').metricFormulas;

/**
 * The dashboard's monitor. Null when none is chosen or it was deleted: another
 * monitor of the workspace can be about another website.
 */
async function findMonitor({ workspaceId, monitorId }) {
  if (!workspaceId || !monitorId) return null;
  return AiTracker.findOne({ _id: monitorId, workspaceId }).select(TRACKER_FIELDS).lean();
}

/** Every monitor of a workspace, by name: a report counts them together. */
const listMonitors = (workspaceId, limit) => AiTracker.find({ workspaceId }).sort({ name: 1 }).limit(limit).select(TRACKER_FIELDS).lean();

/** Names the state of a monitor's data: another scan or other hidden rivals make another answer. */
async function stampOf(tracker) {
  const newest = await AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready' }).sort({ completedAt: -1 }).select('completedAt').lean();
  const profile = ['dismissedCompetitors', 'brandAliases', 'ownDomains', 'ignoreNames', 'ignoreDomains'].map((k) => JSON.stringify(tracker[k] || []));
  return [tracker._id, newest?._id, newest?.completedAt ? +new Date(newest.completedAt) : 0, ...profile].join('|');
}

/** Did a scan of this monitor finish on `day` or later? */
const scannedSince = async (tracker, day) => Boolean(await AiTrackerScan.exists({ trackerId: tracker._id, status: 'ready', completedAt: { $gte: day } }));

const hiddenOf = (tracker) => (Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [])
  .filter((h) => typeof h === 'string' && h.trim());

/** (name) => is it a rival the team hid; null when none is hidden. */
function hiddenRule(tracker) {
  const hidden = hiddenOf(tracker);
  return hidden.length > 0 ? (name) => hidden.some((h) => isSameBrand(h, name || '')) : null;
}

/** The answers of one engine only, with the rivals counted again from them. */
function onlyEngine(state, tracker, engine) {
  const results = view.restrictToEngines(state.results, [engine]);
  const own = tracker.domain ? extractBrand(tracker.domain) : null;
  return { ...state, results, competitorResults: aggregateCompetitors(results, own, { isExcluded: hiddenRule(tracker) }).competitorResults };
}

/**
 * What the AI answers say at a moment: { results, competitorResults, questions,
 * at } (at = the newest scan before `before`). Null when there is no scan or
 * no answer. Call inside `inScope`.
 */
async function loadState(tracker, before, { engine = null } = {}) {
  const latest = await AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready', completedAt: { $lt: before } })
    .sort({ completedAt: -1 }).select('completedAt trigger competitorResults').lean();
  if (!latest) return null;
  const loaded = await reports()._loadMonitorView(tracker, latest, hiddenOf(tracker), { end: before });
  if (!loaded.view || loaded.view.results.length === 0) return null;
  const state = {
    results: loaded.view.results,
    competitorResults: loaded.view.competitorResults || [],
    questions: loaded.activeIds ? loaded.activeIds.size : loaded.view.results.length,
    at: latest.completedAt,
  };
  return engine ? onlyEngine(state, tracker, engine) : state;
}

const measuredOf = (results) => (results || []).flatMap((r) => r.platforms || []).filter(isMeasured);
const share = (x, n) => (n > 0 ? Math.round((x / n) * 100) : null);

/** Every `ai.*` metric of a state, plus the counts behind the rates. Null: nothing was measured. */
function metricsOf(state, tracker) {
  if (!state) return null;
  const answers = measuredOf(state.results);
  if (answers.length === 0) return null;
  const pooled = formulas().pooledMetrics(state.results, state.competitorResults, tracker.domain);
  const named = answers.filter((p) => p.mentioned).length;
  const linked = pooled.answersCitingYou;
  return {
    'ai.visibility': averagePromptVisibility(state.results).score,
    'ai.mentionRate': pooled.mentionRate,
    'ai.shareOfVoice': pooled.shareOfVoice,
    'ai.linkRate': share(linked, answers.length),
    'ai.averageRank': pooled.averagePosition,
    'ai.sentiment': pooled.avgSentiment,
    'ai.answers': answers.length,
    'ai.mentions': named,
    'ai.links': linked,
    'ai.prompts': state.questions,
  };
}

/** The same metrics from a scan's `recorded` block; a value it lacks is undefined. */
function metricsOfRecorded(rec, engine) {
  const rows = Array.isArray(rec.byEngine) ? rec.byEngine : null;
  if (engine) {
    const row = rows && rows.find((e) => e.id === engine);
    if (!rows) return {};
    if (!row) return { 'ai.visibility': null, 'ai.mentionRate': null, 'ai.linkRate': null, 'ai.averageRank': null, 'ai.answers': 0, 'ai.mentions': 0, 'ai.links': 0, 'ai.prompts': rec.promptCount };
    return {
      'ai.visibility': row.visibility,
      'ai.mentionRate': share(row.named, row.answers),
      'ai.linkRate': share(row.linked, row.answers),
      'ai.averageRank': row.rank,
      'ai.answers': row.answers,
      'ai.mentions': row.named,
      'ai.links': row.linked,
      'ai.prompts': rec.promptCount,
    };
  }
  const n = rec.answersMeasured;
  // Nothing measured (Google showed no AI answer): a gap, never a 0.
  const known = (v) => (n === 0 ? null : v);
  return {
    'ai.visibility': rec.visibility,
    'ai.mentionRate': known(rec.mentionRate),
    'ai.shareOfVoice': known(rec.shareOfVoice),
    'ai.linkRate': Number.isFinite(rec.answersCitingYou) && Number.isFinite(n) ? share(rec.answersCitingYou, n) : undefined,
    'ai.averageRank': rec.averagePosition,
    'ai.sentiment': rec.avgSentiment,
    'ai.answers': n,
    'ai.mentions': rows ? rows.reduce((s, e) => s + (e.named || 0), 0) : undefined,
    'ai.links': rec.answersCitingYou,
    'ai.prompts': rec.promptCount,
  };
}

/** Full scans that finished in [start, end), oldest first, without their answers. */
async function listScans(tracker, start, end) {
  const scans = await AiTrackerScan.find({ trackerId: tracker._id, ...FULL_SCAN, completedAt: { $gte: start, $lt: end } })
    .select('completedAt trigger recorded engines').sort({ completedAt: -1 }).limit(LIST_MAX).lean();
  return scans.reverse();
}

/** Counts scans again from their answers. Returns Map(scan id -> metrics | null). */
async function readScans(tracker, scans, engine) {
  const r = reports();
  // `recorded` whole: MongoDB refuses a parent next to its own fields.
  const base = r.SCAN_METRICS_PROJECTION.replace(/\brecorded\.\S+\s*/g, '');
  const projection = `${base} results.platforms.citedUrls results.platforms.rank results.platforms.rankTotal `
    + 'results.platforms.analysisDegraded recorded engines';
  const [full, prompts] = await Promise.all([
    AiTrackerScan.find({ _id: { $in: scans.map((s) => s._id) } }).select(projection).lean(),
    AiTrackerPrompt.find({ trackerId: tracker._id, locked: { $ne: true } }).select('_id active').limit(500).lean(),
  ]);
  const active = new Set(prompts.filter((p) => p.active !== false).map((p) => String(p._id)));
  const kept = new Set(prompts.map((p) => String(p._id)));
  const newest = full.reduce((max, s) => (!max || s.completedAt > max ? s.completedAt : max), null);
  if (!newest) return new Map();
  // The order of reportService._aggregateTracker: repair, read the answer
  // texts the old scans need, repair, then today's names and rules.
  const repair = require('../aiTrackerAnswerRepair').repairScansInPlace;
  const own = tracker.domain ? extractBrand(tracker.domain) : null;
  const carry = await r._loadTrendCarry(tracker, full, { end: new Date(newest.getTime() + 1), projection, limit: CARRY_MAX });
  repair(carry);
  if (own) {
    await r._patchAnswerText(carry, view.legacySubjectOnlyScanIds(carry, own));
    repair(carry, { ownBrand: own });
    view.normalizeScansInPlace(carry, own);
  }
  creditOwnDomainsInPlace(carry, urlMatchesDomain);

  const isHidden = hiddenRule(tracker);
  const out = new Map();
  for (const scan of full) {
    const asOf = (ids) => view.resultsAsOf(carry, (pid) => ids.has(pid), scan.completedAt).map((e) => e.result);
    let state = { results: asOf(active), questions: active.size };
    const asked = state.results.length;
    // From the answers of this moment, as on the AI Tracker page: the rows a
    // scan stored leave out the questions it did not ask. They are the fallback
    // for scans from before the brand lists.
    const counted = aggregateCompetitors(state.results, own, { isExcluded: isHidden }).competitorResults;
    state.competitorResults = counted.some((c) => !c.isOwn) ? counted
      : r._cleanCompetitorRows(scan, own).filter((c) => c.isOwn || !isHidden || !isHidden(c.name));
    if (engine) state = onlyEngine(state, tracker, engine);
    const m = metricsOf(state, tracker);
    // The score of a past point is the tracker chart's own (paused questions
    // still count, so pausing one never rewrites the past).
    if (m && !engine) m['ai.visibility'] = trendPointScore(scan.recorded, asOf(kept));
    if (m) m.asked = asked;
    out.set(String(scan._id), m);
  }
  return out;
}

/** An engine set of a scan is only known when the scan stored it. */
const knownEngines = (scan) => (Array.isArray(scan.engines) && scan.engines.length > 0 ? scan : null);

/**
 * True when the numbers of two scans do not compare without a word: an engine
 * was added or its answers now come another way (app or API). An engine that
 * was switched off keeps the line, as on the AI Tracker's chart.
 */
function isBreak(scan, before) {
  if (!scan || !before || !knownEngines(scan) || !knownEngines(before)) return false;
  const cmp = view.compareEngineSets(scan, before);
  return !!cmp && (cmp.newBaseline || cmp.excluded.some((x) => x.reason !== 'removed'));
}

/**
 * Metrics for chosen scans (oldest first): [{ scan, at, metrics | null, break }].
 * `cut` is true when older scans had to stay a gap.
 */
async function pointsOf(tracker, scans, metrics, { engine = null } = {}) {
  const fromRecorded = (s) => {
    if (!s.recorded || s.recorded.scoreVersion !== SCORE_VERSION) return null;
    const m = metricsOfRecorded(s.recorded, engine);
    return metrics.every((k) => m[k] !== undefined || (engine && k === 'ai.shareOfVoice') || k === 'ai.sentiment') ? m : null;
  };
  const ready = new Map(scans.map((s) => [String(s._id), fromRecorded(s)]));
  const open = scans.filter((s) => !ready.get(String(s._id)));
  const toRead = open.slice(-READ_MAX);
  if (toRead.length > 0) for (const [id, m] of await readScans(tracker, toRead, engine)) ready.set(id, m);
  return {
    cut: open.length > toRead.length,
    points: scans.map((scan, i) => ({
      scan, at: scan.completedAt, metrics: ready.get(String(scan._id)) || null, break: isBreak(scan, scans[i - 1]),
    })),
  };
}

/**
 * Two states side by side, only over the engines both have in the same way
 * (the AI Tracker's rule). { newBaseline, engines | null, now, then }: with
 * other engines the change is counted over the shared ones.
 */
function comparable(now, then, tracker) {
  if (!now || !then) return { newBaseline: false, changed: false, now, then };
  const cmp = view.compareEngineSets(
    { engines: view.deriveEngineSet(now.results) },
    { engines: view.deriveEngineSet(then.results) },
  );
  if (!cmp || !cmp.changed) return { newBaseline: false, changed: false, now, then };
  if (cmp.newBaseline) return { newBaseline: true, changed: true, now: null, then: null };
  const own = tracker.domain ? extractBrand(tracker.domain) : null;
  const cut = (state) => {
    const results = view.restrictToEngines(state.results, cmp.engines);
    return { ...state, results, competitorResults: aggregateCompetitors(results, own, { isExcluded: hiddenRule(tracker) }).competitorResults };
  };
  return { newBaseline: false, changed: true, now: cut(now), then: cut(then) };
}

const answerKeys = (results, use) => new Set((results || []).flatMap((r) => (r.platforms || [])
  .filter((p) => p && p.platformId && use(p)).map((p) => `${r.promptId}:${p.platformId}`)));

/**
 * The part of two states that a change may be counted over: engines that answer
 * the same way (comparable) and, of those, the questions that both sides have.
 * Ten new questions that nobody names the brand for are no loss of ten answers.
 *
 * { now, then, engines, questions, newBaseline, old }: `engines` / `questions`
 * say what was left out. now and then are null when there is nothing fair to
 * compare: no scan before, one from long before `since` (`old`), or other
 * engines or mostly new questions (`newBaseline`).
 */
function fairPair(now, then, tracker, { since = null } = {}) {
  const none = { now: null, then: null, engines: false, questions: false, newBaseline: false, old: false };
  if (!now || !then) return none;
  if (since && Date.parse(`${since}T00:00:00Z`) - +new Date(then.at) > OLD_SCAN_DAYS * 864e5) return { ...none, old: true };
  const pair = comparable(now, then, tracker);
  if (pair.newBaseline) return { ...none, newBaseline: true };
  const whole = { ...none, now: pair.now, then: pair.then, engines: pair.changed };

  const [a, b] = [pair.now, pair.then].map((s) => answerKeys(s.results, isMeasured));
  const both = new Set([...a].filter((k) => b.has(k)));
  const [askedNow, askedThen] = [pair.now, pair.then].map((s) => answerKeys(s.results, () => true));
  const sameQuestions = askedNow.size === askedThen.size && [...askedNow].every((k) => askedThen.has(k));
  const missing = a.size + b.size - 2 * both.size;
  if (sameQuestions && missing <= (a.size + b.size) * MISSING_OK) return whole;
  if (both.size === 0 || both.size * 2 < a.size) return { ...none, newBaseline: true };

  const own = tracker.domain ? extractBrand(tracker.domain) : null;
  const cut = (state) => {
    const results = state.results
      .map((r) => ({ ...r, platforms: (r.platforms || []).filter((p) => p && both.has(`${r.promptId}:${p.platformId}`)) }))
      .filter((r) => r.platforms.length > 0);
    return { ...state, results, competitorResults: aggregateCompetitors(results, own, { isExcluded: hiddenRule(tracker) }).competitorResults };
  };
  return { ...whole, now: cut(pair.now), then: cut(pair.then), questions: true };
}

/** True when one count of questions is clearly not the other: the line starts again. */
const otherCount = (a, b) => a > 0 && b > 0 && Math.abs(a - b) > Math.max(a, b) * MISSING_OK;

/** How many questions stood behind a point: `ai.prompts` of a scan counted again is today's number. */
const askedOf = (metrics) => metrics?.asked ?? metrics?.['ai.prompts'];

/** The same for two scans that recorded how many questions they asked. */
const otherQuestions = (scan, before) => otherCount(scan?.recorded?.promptCount, before?.recorded?.promptCount);

module.exports = {
  LIST_MAX, READ_MAX,
  findMonitor, listMonitors, stampOf, scannedSince, loadState, metricsOf, metricsOfRecorded, listScans, pointsOf, isBreak, comparable, fairPair, askedOf, otherCount, otherQuestions, measuredOf, share,
  engineRows: (results, domain) => formulas().engineMetrics(results, domain),
  realRankOf: (p) => formulas().realRankOf(p),
  linksToSite: (p, domain) => ownCitationTotals([p], domain).answersCitingYou === 1,
  /** Runs `fn` with the monitor's brand profile in scope, as every tracker read does. */
  inScope: (tracker, fn) => runWithTracker(tracker, fn),
};
