/**
 * Monthly workspace reporting engine (Phase 14).
 *
 * generateSnapshot aggregates data that already lives in Mongo (GA4, Bing
 * and `deep`, at the end of this list, are the only API reads):
 *   - Content:        score / wordCount / status / title / contentNumber
 *   - AiTracker(+Scan): per-monitor scans-in-period + current-view metrics
 *                       (visibility / mentionRate / shareOfVoice over each
 *                       active prompt's latest delivered answer, hidden
 *                       competitors left out: the dashboard's view, via
 *                       services/aiTrackerView + aiTrackerVisibility),
 *                       plus a workspace roll-up merged across every
 *                       monitor's view
 *   - GSC:            GscPeriodStat rows (per-site per-calendar-month, written
 *                       by the GSC sync + daily cron sweep) — the named month's
 *                       real numbers. Falls back to Site.snapshotStats
 *                       (trailing-28d-at-last-sync) flagged approximate: true.
 *                       This block NEVER calls Google APIs — no local
 *                       data at all → gsc: null.
 *   - AI Visits:      the AiVisitDay / AiVisitPage rollups of the workspace's
 *                       tracked sites (services/aiVisitReportService). Key
 *                       absent when no site is tracked; null with
 *                       aiVisitsReason when tracking covers no day of the month.
 *   - GA4 and Bing (crq M13): read from the provider's API
 *                       at generation time (nothing stores a calendar month
 *                       of them in Mongo). One GA4 property and one Bing site
 *                       per workspace; a failure is a status with null
 *                       numbers (_aggregateGa4, _aggregateBing).
 *   - Manual values (crq M13): leads and revenue typed in by the agency,
 *                       carried across regenerates like the commentary.
 *   - deep:           the detail behind the full reports (services/reportDeep):
 *                       months, searches, pages, channels, engines, work. It
 *                       asks Google beside the other sources, for at most 15
 *                       seconds; a part that does not come is null.
 *
 * Each source is wrapped individually: a failing source lands as null with
 * a note in data.sourceErrors, never a thrown partial.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const ReportSnapshot = require('../models/ReportSnapshot');
const ReportShare = require('../models/ReportShare');
const Workspace = require('../models/Workspace');
const Content = require('../models/Content');
const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTrackerScan = require('../models/AiTrackerScan');
const Site = require('../models/Site');
const GscPeriodStat = require('../models/GscPeriodStat');
const GscConnection = require('../models/GscConnection');
const Opportunity = require('../models/Opportunity');
const Ga4SiteLink = require('../models/Ga4SiteLink');
const BingSiteLink = require('../models/BingSiteLink');
// Read by services that load inside a report. A model makes its collection when it
// loads, and a preview must not make any.
require('../models/AiVisitPage');
require('../models/PublishJob');
const siteResolver = require('./gscSiteResolver');
const brandService = require('./brandService');
// The display-safe brand of a public page (shared with services/visibilityAudit).
const { publicReportBrand: _publicReportBrand } = require('./publicReportBrand');
// What a report shows, and so what may reach its client link.
const { docReads, pickDeep, withoutEarlier, changeNotes } = require('./reportReads');
// Brand/URL matching reused from the scan engine so report numbers dedup
// and attribute exactly like the AI-tracker dashboard.
const { isSameBrand, extractBrand, urlMatchesDomain, isPublisherName, canonicalBrandName, aggregateCompetitors } = require('./aiTrackerScanEngine');
// isMeasured (Google surfaces): an errored OR noAnswer engine result is left
// out of every report metric (no AI Overview shown is not "not mentioned").
const {
  promptVisibility, averagePromptVisibility, averageAnswerVisibility, trendPointScore, isMeasured,
} = require('./aiTrackerVisibility');
const { PLATFORM_IDS, platformFullName } = require('../config/aiTrackerEngines');
// Tracker 2.0 (T4): carried answers' text, read back from their source scans.
const { patchCarriedAnswers } = require('./aiTrackerCarry');
// The dashboard's read-side view (QA retest 2, N7): the report describes the
// same answers the AI Tracker page shows, each active prompt's latest
// delivered result minus hidden competitors, never the latest scan document
// alone (a one-prompt refresh made the report describe one prompt).
const {
  promptDelivered, buildEffectiveScan, brandDisplayName, isBrandedPrompt, normalizeScansInPlace,
  legacySubjectOnlyScanIds, resultsAsOf, TREND_CARRY_MS,
  // Review pass (issue 11): the dashboard's engine comparison.
  deriveEngineSet, compareEngineSets, restrictToEngines,
} = require('./aiTrackerView');

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DEFAULT_SHARE_TTL_DAYS = 90;
// Phase 5: freelancer-written narrative on the report cover. Plain text,
// bounded — it ships to the logged-out public page and the PDF.
const COMMENTARY_MAX_LENGTH = 1500;

// ─── Period helpers ─────────────────────────────────────────────

function isValidPeriod(period) {
  return typeof period === 'string' && PERIOD_RE.test(period);
}

/** UTC [start, end) bounds of a 'YYYY-MM' period. */
function periodBounds(period) {
  const [year, month] = period.split('-').map(Number);
  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  };
}

function _formatPeriod(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Current calendar month as 'YYYY-MM' (UTC). */
function currentPeriod(now = new Date()) {
  return _formatPeriod(now);
}

/** Previous calendar month as 'YYYY-MM' (UTC). */
function previousPeriod(now = new Date()) {
  return _formatPeriod(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
}

/**
 * Human-readable label for a 'YYYY-MM' period, e.g. '2026-06' → 'June 2026'.
 * For client-facing surfaces (emails); falls back to the raw string if the
 * input isn't a well-formed period.
 */
function formatPeriodLabel(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!m) return String(period || '');
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

// ─── Source aggregators (each returns its section or throws) ────

async function _aggregateContent(workspaceId, { start, end }) {
  // Library-as-of-period-end semantics: total / avgScore / scoredCount /
  // topContent are bounded by createdAt < periodEnd so a historical report
  // stops mutating when content is created later. They are intentionally
  // NOT bounded by periodStart — scoring is a library health metric, not a
  // this-month-only metric (the UI copy says "library, as of this period").
  //
  // score: { $gt: 0 } — Content.score defaults to 0, so an unscored article
  // is indistinguishable from a genuine 0/100. Excluding 0 deliberately
  // treats default-0 as "not scored yet"; a real zero score is vanishingly
  // rare and would otherwise drag averages with unscored noise.
  const asOfPeriodEnd = { $lt: end };
  const [total, createdInPeriod, scoredAgg, top] = await Promise.all([
    Content.countDocuments({ workspaceId, createdAt: asOfPeriodEnd }),
    Content.countDocuments({ workspaceId, createdAt: { $gte: start, $lt: end } }),
    Content.aggregate([
      { $match: { workspaceId, createdAt: asOfPeriodEnd, score: { $gt: 0 } } },
      { $group: { _id: null, avgScore: { $avg: '$score' }, count: { $sum: 1 } } },
    ]),
    Content.find({ workspaceId, createdAt: asOfPeriodEnd, score: { $gt: 0 } })
      .select('contentNumber title score wordCount')
      .sort({ score: -1 })
      .limit(10)
      .lean(),
  ]);

  const scored = (scoredAgg && scoredAgg[0]) || { avgScore: 0, count: 0 };
  return {
    total,
    createdInPeriod,
    avgScore: scored.count > 0 ? Math.round(scored.avgScore) : 0,
    scoredCount: scored.count,
    topContent: (top || []).map((c) => ({
      contentNumber: c.contentNumber,
      title: c.title,
      score: c.score,
      wordCount: c.wordCount,
    })),
  };
}

/**
 * The visibility score from stored platform results, the dashboard's own
 * method (services/aiTrackerVisibility) so report numbers match it: the
 * average of the prompt scores (UX audit D1; each result is one prompt).
 * Mention rate stays pooled over every answer.
 * Google surfaces: errored and noAnswer results are left out (isMeasured).
 * With no measured answer at all the 0s are flagged `noData: true` (additive;
 * the callers below skip such a view, see _hasMeasured).
 */
function _computeScanMetrics(scan, isHidden = null) {
  const platforms = (scan.results || []).flatMap((r) => r.platforms || []);
  const valid = platforms.filter(isMeasured);
  if (valid.length === 0) return { visibility: 0, mentionRate: 0, shareOfVoice: 0, noData: true };

  const mentioned = valid.filter((p) => p.mentioned);
  const mentionRate = (mentioned.length / valid.length) * 100;
  const visibility = averagePromptVisibility(scan.results || []).score ?? 0;

  // Share of voice: own mentions vs all brand mentions in competitorResults.
  // Denominator construction keeps the ratio bounded in [0,1] even when the
  // scan predates own-brand competitor rows (see aiTrackerController F6-01).
  // Hidden competitors (the monitor's dismissedCompetitors) never count.
  const competitorResults = (scan.competitorResults || []).filter(
    (cr) => cr.isOwn || !isHidden || !isHidden(cr.name)
  );
  const ownRow = competitorResults.find((cr) => cr.isOwn);
  const ownMentions = ownRow ? ownRow.mentions || 0 : mentioned.length;
  const allCompMentions = competitorResults.reduce((s, cr) => s + (cr.mentions || 0), 0);
  const denom = ownRow ? allCompMentions : allCompMentions + ownMentions;
  const shareOfVoice = denom > 0 ? Math.round((ownMentions / denom) * 100) : 0;

  return { visibility, mentionRate: Math.round(mentionRate), shareOfVoice };
}

/**
 * Google surfaces: does any result carry a measured answer? A noAnswer result
 * counts as delivered (buildEffectiveScan keeps it as the prompt's state), so
 * a view can hold results with nothing to score; that is "no data", never a
 * 0% headline, trend point or baseline.
 */
function _hasMeasured(results) {
  return (results || []).some((r) => (r && r.platforms || []).some(isMeasured));
}

// ─── Phase 4: trend series + deltas + recommendations ───────────

// Trend/baseline scans only need metric fields — this projection drops
// aiResponse / citedUrls / fanoutQueries / prompt text, which dominate scan
// document size (a month of daily scans would otherwise pull tens of MB).
// QA retest 4 (U14): results.promptId is required. _scanTrendPoint and the
// baseline roll-up keep only the monitor's active prompts by id; without the
// id every result was dropped, so a report generated or refreshed after
// 7 Dec had no trend points, no baseline and no deltas ("Visibility Trend"
// disappeared on refresh).
// UX audit review (C2/D2 parity): results.prompt lets the trend find the
// pre-Dec-8 scans whose subject-only answers need their text read back
// (legacySubjectOnlyScanIds); the text itself is read for those scans only.
// Google surfaces: results.platforms.noAnswer so the trend leaves those
// results out like errored ones (and legacySubjectOnlyScanIds skips them).
const SCAN_METRICS_PROJECTION =
  'completedAt trigger results.promptId results.prompt results.platforms.platformId results.platforms.mentioned ' +
  'results.platforms.cited results.platforms.position results.platforms.error results.platforms.noAnswer ' +
  'results.platforms.brandRanking results.platforms.excludedBrands results.platforms.sentimentScore ' +
  'results.platforms.ownSubjectOnly competitorResults recorded.visibility recorded.scoreVersion ' +
  // Tracker 2.0 (T4): a carried answer is not a delivery (promptDelivered).
  'results.platforms.carried ' +
  // Review pass (issue 11): how each answer was read (app or API), for the
  // engine comparison of the baseline view (_baselineEngineComparison).
  'results.platforms.source';

// The carry-forward behind each trend point reaches TREND_CARRY_MS (shared
// with the dashboard, aiTrackerView) before the oldest point (a monthly
// prompt's last answer).
const TREND_CARRY_CAP = 500;

// Defensive cap: real cadences produce ≤31 in-period scans, but the dev
// time-scale can flood a month with hundreds. monitorsDetail.scansInPeriod
// carries the true count, so the cap is never silent.
const TREND_POINTS_CAP = 31;

/**
 * One trend point from one scan. Every point is a REAL scan — a week with
 * no scan simply has no point (the date axis carries the gap). "No scan"
 * must never be synthesized as visibility 0.
 */
function _scanTrendPoint(scan, { activeIds = null, isHidden = null, carryDesc = null, recordedIds = null } = {}) {
  // Only the monitor's active prompts count (paused, deleted and locked
  // prompts drop out, like the headline), when the active set is known.
  // UX audit review (C2 parity): with `carryDesc` (every ready run of the
  // monitor, newest first) each prompt counts with its latest delivered
  // answer at this scan, the dashboard's carry-forward (computeTrendData),
  // so a run that skipped or failed a prompt is not scored without it.
  const inSet = (ids) => (pid) => !ids || ids.has(pid);
  const results = carryDesc
    ? resultsAsOf(carryDesc, inSet(activeIds), scan.completedAt || null).map((e) => e.result)
    : activeIds
      ? (scan.results || []).filter((r) => activeIds.has(String(r.promptId)))
      : scan.results || [];
  // The score counts every non-deleted prompt (paused included), like the
  // dashboard chart's recordedValue (T13: pausing never rewrites a point).
  const scoreResults = carryDesc && recordedIds
    ? resultsAsOf(carryDesc, inSet(recordedIds), scan.completedAt || null).map((e) => e.result)
    : results;
  // A scan that answered none of the active prompts says nothing about them:
  // no point (never a synthesized 0).
  if (activeIds && results.length === 0) return null;
  const valid = results.flatMap((r) => r.platforms || []).filter(isMeasured);
  // Google surfaces: a scan with no measured answer at all (every engine
  // errored, or Google showed no AI answer for any prompt of a Google-only
  // monitor) says nothing either: no point, never a synthesized 0. The date
  // axis carries the gap, like the dashboard's gap point.
  if (valid.length === 0) return null;
  const metrics = _computeScanMetrics({ results, competitorResults: scan.competitorResults }, isHidden);
  const mentioned = valid.filter((p) => p.mentioned);
  const cited = valid.filter((p) => p.cited);
  const citationRate = mentioned.length > 0 ? Math.round((cited.length / mentioned.length) * 100) : 0;
  const scores = mentioned.filter((p) => p.sentimentScore != null).map((p) => p.sentimentScore);
  const sentiment = scores.length > 0 ? Math.round(scores.reduce((s, v) => s + v, 0) / scores.length) : null;
  // QA retest 3 (T13 parity): the score the full scan recorded when it
  // finished, the value the dashboard chart and Scan History show ("66/100"),
  // so pausing a prompt later never rewrites a past point. UX audit (D1): a
  // score recorded with an older method (no scoreVersion) is recomputed from
  // the answers. trendPointScore is the dashboard's own rule, so both agree.
  // Null (no prompt scored) stays 0 for older report renderers, flagged.
  const score = trendPointScore(scan.recorded, scoreResults);
  return {
    date: scan.completedAt ? scan.completedAt.toISOString() : null,
    visibility: score ?? 0,
    ...(score == null ? { notScored: true } : {}),
    mentionRate: metrics.mentionRate,
    shareOfVoice: metrics.shareOfVoice,
    citationRate,
    sentiment,
  };
}

/**
 * Merge each monitor's latest scan into one pseudo-scan for the workspace
 * roll-up. A single scan passes through untouched so the one-monitor path
 * stays bit-identical to the pre-monitorsDetail behavior. Multi-monitor:
 * platform results concatenate (rates weight by prompt volume) and
 * competitor rows merge by lowercased name, with own-brand rows (isOwn)
 * summed into ONE row — _computeScanMetrics finds a single own row, so
 * leaving one per monitor would undercount share-of-voice's numerator.
 */
function _mergeLatestScans(scans) {
  if (scans.length === 1) return scans[0];

  const ownRow = { name: '', isOwn: true, mentions: 0 };
  let hasOwn = false;
  const byName = new Map();
  for (const scan of scans) {
    for (const cr of scan.competitorResults || []) {
      if (cr.isOwn) {
        hasOwn = true;
        if (!ownRow.name) ownRow.name = cr.name;
        ownRow.mentions += cr.mentions || 0;
        continue;
      }
      const key = String(cr.name || '').trim().toLowerCase();
      const existing = byName.get(key);
      if (existing) existing.mentions += cr.mentions || 0;
      else byName.set(key, { name: cr.name, mentions: cr.mentions || 0 });
    }
  }

  return {
    results: scans.flatMap((s) => s.results || []),
    competitorResults: [...(hasOwn ? [ownRow] : []), ...byName.values()],
  };
}

/**
 * Low fix (L5): a scan's stored competitor totals filtered the way the
 * dashboard filters them (aiTrackerController.mergedCompetitorTotals):
 * publishers and review sites (isPublisherName) out; when the scan's brand
 * lists are present (normalized on read, so integration partners are gone),
 * only names that are a brand in those lists stay; rows of one brand merge.
 */
function _cleanCompetitorRows(scan, ownBrand = null) {
  if (!scan || !Array.isArray(scan.competitorResults)) return [];
  const ranked = [];
  let hasRankings = false;
  for (const r of scan.results || []) {
    for (const p of r?.platforms || []) {
      if (!isMeasured(p) || !Array.isArray(p.brandRanking) || p.brandRanking.length === 0) continue;
      hasRankings = true;
      for (const b of p.brandRanking) {
        if (b && !b.isTargetBrand && typeof b.brandName === 'string' && b.brandName.trim()) ranked.push(b.brandName);
      }
    }
  }
  const isCompetitor = (raw, canonical) => {
    if (isPublisherName(raw, ownBrand) || isPublisherName(canonical, ownBrand)) return false;
    if (!hasRankings) return true;
    return ranked.some((n) => isSameBrand(n, canonical) || isSameBrand(n, raw));
  };
  const merged = [];
  for (const c of scan.competitorResults) {
    if (!c || typeof c.name !== 'string' || !c.name.trim()) continue;
    const name = canonicalBrandName(c.name) || c.name;
    if (!c.isOwn && !isCompetitor(c.name, name)) continue;
    const same = merged.find((m) => m.isOwn === !!c.isOwn && (isSameBrand(m.name, name) || isSameBrand(m.name, c.name)));
    if (same) {
      same.mentions += Number(c.mentions) || 0;
      same.citations += Number(c.citations) || 0;
    } else {
      merged.push({ name, isOwn: !!c.isOwn, mentions: Number(c.mentions) || 0, citations: Number(c.citations) || 0 });
    }
  }
  return merged;
}

/**
 * Low fix (L5): for a refresh-only monitor, a function that turns each run
 * (fed oldest first) into the view at that run: every prompt's latest
 * delivered result so far, with the competitor totals of the runs that
 * hold them. The recorded score is dropped (a refresh records none for the
 * whole view).
 */
function _carryForward() {
  const latestByPrompt = new Map(); // promptId -> { result, scan }
  return (scan) => {
    for (const r of scan.results || []) {
      const pid = r?.promptId != null ? String(r.promptId) : null;
      if (pid && promptDelivered(r)) latestByPrompt.set(pid, { result: r, scan });
    }
    const holders = [...new Set([...latestByPrompt.values()].map((v) => v.scan))];
    const merged = holders.length > 0 ? _mergeLatestScans(holders) : { competitorResults: [] };
    return {
      completedAt: scan.completedAt,
      results: [...latestByPrompt.values()].map((v) => v.result),
      competitorResults: merged.competitorResults || [],
    };
  };
}

/**
 * UX audit review (C2 parity): every ready run of the monitor (single
 * refreshes included, like the dashboard's carryScans) from TREND_CARRY_MS
 * before the oldest trend point to the period end, newest first, in the
 * metrics projection. The trend/baseline scan objects themselves are reused
 * (they are already in hand and get normalized and cleaned with the rest).
 */
async function _loadTrendCarry(tracker, metricScans, { end, projection = SCAN_METRICS_PROJECTION, limit = TREND_CARRY_CAP }) {
  if (!metricScans || metricScans.length === 0) return [];
  const oldest = metricScans.reduce((min, s) => (s.completedAt && (!min || s.completedAt < min) ? s.completedAt : min), null);
  let runs = [];
  if (oldest) {
    runs = await AiTrackerScan.find({
      trackerId: tracker._id,
      status: 'ready',
      completedAt: { $gte: new Date(new Date(oldest).getTime() - TREND_CARRY_MS), $lt: end },
    })
      .sort({ completedAt: -1 })
      .limit(limit)
      .select(projection)
      .lean();
  }
  const byId = new Map();
  for (const s of metricScans) if (s && s._id) byId.set(String(s._id), s);
  const out = (runs || []).map((s) => (s && s._id && byId.get(String(s._id))) || s);
  const seen = new Set(out);
  for (const s of metricScans) if (s && !seen.has(s)) out.push(s);
  return out.sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0));
}

/** Read back the answer text of `scanIds` into the matching lean scans
 *  (results and platforms matched by index, promptId and platformId). */
async function _patchAnswerText(scans, scanIds) {
  if (!scanIds || scanIds.size === 0) return;
  const withAnswers = await AiTrackerScan.find({ _id: { $in: [...scanIds] } })
    .select(VIEW_ANSWERS_PROJECTION)
    .lean();
  const full = new Map((withAnswers || []).map((s) => [s._id.toString(), s]));
  for (const scan of scans || []) {
    const f = scan && scan._id ? full.get(scan._id.toString()) : null;
    if (!f) continue;
    (scan.results || []).forEach((r, i) => {
      const fr = f.results?.[i];
      if (!fr || String(fr.promptId) !== String(r.promptId)) return;
      (r.platforms || []).forEach((pl, j) => {
        const fp = fr.platforms?.[j];
        if (fp && fp.platformId === pl.platformId && typeof fp.aiResponse === 'string') pl.aiResponse = fp.aiResponse;
      });
    });
  }
}

// ─── Phase 3: tracker enrichment (engines / funnel / competitors /
//     citations / highlights / prompt detail) ──────────────────────
//
// Everything below ships verbatim to the logged-out public report page and
// the A4 PDF, so it is bounded by design: query-level detail caps at 60
// rows (the full reports list the questions that need work, so those without
// a mention are kept too), answer text NEVER lands whole — ±200-char excerpts
// only, max one highlight per kind.

const PROMPT_ROWS_CAP = 60;
// Of a longer list: the questions with the weakest answers for the brand, those
// without its name first. The rest are the best ones.
const WEAK_ROWS_MIN = 20;
const COMPETITORS_CAP = 10; // non-own rows; the own row is always included
const CITATIONS_CAP = 50; // pages, the most linked first
const EXCERPT_RADIUS = 200;
// One engine list (config/aiTrackerEngines), so the Google surfaces
// (ai_overview, ai_mode) sort after the four chat engines like the dashboard.
const ENGINE_ORDER = [...PLATFORM_IDS];

// ─── Answer text → plain quote (QA retest 4, U14) ──────────────────
//
// The report quotes AI answers on the client-facing page and PDF, where
// markdown shows raw ("**cloud-based CRM platform**") and the engines'
// source links read as part of the answer ("Pipedrive Reviews 2026 | G2").
// A quote is plain prose: emphasis, headings, list and table markup go; a
// link keeps its text only when it is prose ("according to [G2](...)");
// citation chips, page titles, bare URLs and reference markers go.

// [text](url "title"): the url may hold one level of parentheses.
const MD_LINK_SRC = String.raw`\[([^\[\]\n]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"\n]*")?\s*\)`;
const MD_LINK_BARE_SRC = String.raw`\[[^\[\]\n]*\]\(\s*(?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"\n]*")?\s*\)`;
// "([g2.com](...))", "([A](...), [B](...))": a chip that only lists sources.
const MD_CHIP_GROUP_RE = new RegExp(String.raw`\(\s*${MD_LINK_BARE_SRC}(?:\s*[,;]\s*${MD_LINK_BARE_SRC})*\s*\)`, 'g');
// A line that is nothing but links (a "Sources" list entry). Review round
// (#6): each run of blanks has one way to match (no "[ \t]*[,;]?[ \t]*", which
// split a long run of spaces quadratically: 1.6 s for 20k spaces).
const MD_LINK_ONLY_LINE_RE = new RegExp(
  String.raw`^[ \t]*(?:[-*+•][ \t]+|\d{1,3}[.)][ \t]+)?${MD_LINK_BARE_SRC}(?:[ \t]*(?:[,;][ \t]*)?${MD_LINK_BARE_SRC})*[ \t]*(?:[.,;][ \t]*)?$`,
  'gm'
);
const MD_LINK_RE = new RegExp(MD_LINK_SRC, 'g');
const SOURCES_HEADING_RE = /^[ \t]*(?:#{1,6}[ \t]*)?[*_]{0,3}(?:sources?|references?|citations?|further reading)[*_]{0,3}[ \t]*:?[ \t]*[*_]{0,3}[ \t]*$/gim;
// Common TLDs only, so "(Node.js)" or "(v2.0)" never reads as a domain chip.
const CHIP_TLD = '(?:com|org|net|io|co|ai|app|dev|gov|edu|info|biz|me|tv|us|uk|ca|au|de|fr|nl|se|es|it|in|eu|jp|br)';
const DOMAIN_SRC = String.raw`(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.${CHIP_TLD}(?:\/[^\s()]*)?`;
// Chips already flattened to text (snapshots stored before this fix kept the
// link text): "(g2.com)", "(g2.com, capterra.com)", "(Pipedrive Reviews | G2)".
const FLAT_DOMAIN_CHIP_RE = new RegExp(String.raw`\(\s*${DOMAIN_SRC}(?:\s*[,;]\s*${DOMAIN_SRC})*\s*\)`, 'gi');
const FLAT_TITLE_CHIP_RE = /\([^()\n]*\s\|\s[^()\n]*\)/g;
const DOMAIN_ONLY_RE = new RegExp(`^${DOMAIN_SRC}$`, 'i');
const TERMINAL_PUNCT_RE = /[.!?:;,…]$/;

function _hostBrand(url) {
  try {
    return url ? extractBrand(String(url)) : '';
  } catch {
    return '';
  }
}

/** True when `name` (a title's last part) is the site the url points at. */
function _namesHost(name, host) {
  const n = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return !!(host && n && (n.startsWith(host) || host.startsWith(n)));
}

/**
 * True when a markdown link names a source rather than reading as prose.
 * `inProse`: the link sits mid-sentence (a word on each side).
 */
function _isSourceLink(text, url, inProse = false) {
  const t = String(text || '').replace(/[*_`]/g, '').trim();
  if (!t) return true;
  if (/^(?:https?:\/\/|www\.)/i.test(t)) return true; // the URL as text
  if (DOMAIN_ONLY_RE.test(t)) return true; // "g2.com"
  if (/^\d+$/.test(t)) return true; // [1](url)
  const host = _hostBrand(url);
  // Page title "Pipedrive Reviews 2026 | G2": the last part names the site,
  // or the link stands apart from the sentence (a chip). Low fix (L5): a
  // link inside a sentence whose text holds "|" ("the [CRM | sales tool](...)
  // teams love") is prose and keeps its text; dropping it broke the sentence.
  if (t.includes('|')) {
    if (_namesHost(t.split('|').pop(), host) || !inProse) return true;
  }
  // "Best CRMs of 2026 - Forbes Advisor": a title ending in the site's name.
  const site = /\s[-–—:]\s+([^-–—:]+)$/.exec(t);
  if (site && _namesHost(site[1], host)) return true;
  return false;
}

/** True when the match at [offset, offset+length) has a word on both sides. */
function _inProse(whole, offset, length) {
  const before = whole.slice(Math.max(0, offset - 40), offset);
  const after = whole.slice(offset + length, offset + length + 40);
  return /[\p{L}\p{N}][ \t]+$/u.test(before) && /^[ \t]+[\p{L}\p{N}]/u.test(after);
}

/**
 * Low fix (L5): "Monday CRM (monday.com)" names the brand's own site, which
 * is part of the sentence; "popular (g2.com)" is a citation chip. True when
 * the one domain in `chip` belongs to the name written right before it
 * (one to three words, the first a capital or a digit).
 */
function _chipNamesPrecedingBrand(before, chip) {
  const inner = chip.replace(/^\(\s*|\s*\)$/g, '');
  if (/[,;\s/]/.test(inner)) return false; // a list or a page path: a chip
  const label = _hostBrand(inner);
  if (!label) return false;
  const words = before.replace(/\s+$/, '').split(/\s+/).slice(-3);
  for (let k = 1; k <= words.length; k += 1) {
    const span = words.slice(-k);
    if (!/^[\p{Lu}\p{N}]/u.test(span[0])) continue;
    const cand = span.join('').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!cand) continue;
    if (cand === label || cand.startsWith(label) || (cand.length >= 3 && label.startsWith(cand))) return true;
  }
  return false;
}

/** Markdown emphasis, inline code and strike-through markers removed. */
function _stripEmphasis(s) {
  return s
    .replace(/\*\*\*(?=\S)([^*\n]+?)\*\*\*/g, '$1')
    .replace(/\*\*(?=\S)([^\n]+?)\*\*/g, '$1')
    .replace(/(^|[^\w])__(?=\S)([^\n]+?)__(?!\w)/g, '$1$2')
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, '$1$2')
    .replace(/~~(?=\S)([^\n]+?)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    // Unpaired leftovers: "**", "__", a lone "*" between spaces.
    .replace(/\*{2,}|(^|\s)_{2,}(?=\s|$)/g, '$1')
    // Low fix (L5): a "*" between two numbers is arithmetic ("5 * 6 = 30").
    .replace(/(^|\s)\*(?=\s|$)/g, (m, pre, off, str) => (
      // A short window each side keeps this linear on long answers.
      /[\d)]\s*$/.test(str.slice(Math.max(0, off + pre.length - 16), off + pre.length))
        && /^\s*[\d(]/.test(str.slice(off + m.length, off + m.length + 16)) ? m : pre
    ));
}

/**
 * One line of an answer without its block markup. Returns the text and
 * whether the line was a block of its own (heading, list item, table row),
 * which ends a sentence when lines are joined.
 */
function _plainLine(raw) {
  let line = raw;
  let block = false;
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return { text: '', block: true }; // ---
  if (/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) return { text: '', block: true }; // |---|
  const row = /^\s*\|(.*)\|\s*$/.exec(line);
  if (row) {
    line = row[1].split('|').map((c) => c.trim()).filter(Boolean).join(', ');
    block = true;
  }
  const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
  if (heading) {
    line = heading[1];
    block = true;
  }
  line = line.replace(/^\s*(?:>\s?)+/, '');
  const list = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+/.exec(line);
  if (list) {
    line = line.slice(list[0].length);
    block = true;
  }
  return { text: _stripEmphasis(line).trim(), block };
}

/**
 * AI answer text (markdown, sometimes HTML) as a plain quote: one line of
 * prose, no markup and no source links (see the note above). Safe to run on
 * text it already cleaned.
 */
function _cleanAnswerText(text) {
  let s = String(text || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(MD_LINK_ONLY_LINE_RE, '')
    .replace(SOURCES_HEADING_RE, '')
    .replace(MD_CHIP_GROUP_RE, '')
    .replace(MD_LINK_RE, (m, linkText, url, offset, whole) => (
      _isSourceLink(linkText, url, _inProse(whole, offset, m.length)) ? '' : linkText
    ))
    // Low fix (L5): a URL may hold one level of parentheses
    // ("https://en.wikipedia.org/wiki/Pipedrive_(software)"); it goes whole.
    .replace(/\(\s*<?https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+>?\s*\)/gi, '')
    .replace(/<?https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))*(?:\([^\s<>()]*\)|[^\s<>().,;:!?'"])>?/gi, '')
    .replace(/\[\^?\d+(?:\s*[,–-]\s*\d+)*\]/g, '') // [1], [^2], [1, 3]
    .replace(/【[^】\n]*】/g, '');

  // Block markup per line; a heading, list item or paragraph that ends
  // without punctuation gets a period so the joined quote still reads.
  const lines = s.split(/\r?\n/).map((l) => (l.trim() ? _plainLine(l) : null));
  let lastText = -1;
  lines.forEach((l, i) => {
    if (l && l.text) lastText = i;
  });
  const parts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const cur = lines[i];
    if (!cur || !cur.text) continue;
    let j = i + 1;
    while (j < lines.length && lines[j] && !lines[j].text) j += 1;
    const next = j < lines.length ? lines[j] : undefined; // null: a blank line
    const endsSentence = cur.block || next === null || (next && next.block);
    parts.push(i < lastText && endsSentence && !TERMINAL_PUNCT_RE.test(cur.text) ? `${cur.text}.` : cur.text);
  }
  s = parts.join(' ');

  return s
    .replace(/(^|\s)#{1,6}\s+/g, '$1') // heading markers in text flattened before this fix
    .replace(FLAT_DOMAIN_CHIP_RE, (m, off, str) => (
      _chipNamesPrecedingBrand(str.slice(Math.max(0, off - 80), off), m) ? m : ''
    ))
    .replace(FLAT_TITLE_CHIP_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+([.,;:!?…])/g, '$1')
    // "sales. ." left by a removed chip; a real "..." stays.
    .replace(/(^|[^.])\.\.(?!\.)/g, '$1.')
    .replace(/([,;:!?])\1+/g, '$1')
    .trim();
}

function _truncate(s, n) {
  const str = String(s || '');
  return str.length > n ? `${str.slice(0, n - 1).trimEnd()}…` : str;
}

/**
 * Wave 4: a highlight quote as the client sees it. Client copy never carries
 * an em dash or a semicolon, so each becomes a comma; every word stays the
 * answer's own. No comma is added at the start, after an opening mark,
 * before other punctuation or at the end, and none next to a comma already
 * there. Text without either is returned as is (same string).
 */
const QUOTE_MARK = '\uE000'; // private use: where a dash or semicolon was
function _quotePunctuation(text) {
  if (typeof text !== 'string' || !/[—;]/.test(text)) return text;
  return text
    .replace(/(?:\s*[—;])+\s*/g, QUOTE_MARK)
    .replace(new RegExp(`(^|[(“…])${QUOTE_MARK}`, 'g'), '$1')
    .replace(new RegExp(`${QUOTE_MARK}(?=[,.!?:…)”]|$)`, 'g'), '')
    .replace(new RegExp(`,\\s*${QUOTE_MARK}`, 'g'), ', ')
    .replace(new RegExp(QUOTE_MARK, 'g'), ', ')
    .trim();
}

/**
 * ±`radius` chars around the first case-insensitive occurrence of
 * `needle` in the cleaned answer text; null when the needle is absent.
 */
function _excerptAround(text, needle, radius = EXCERPT_RADIUS) {
  const clean = _cleanAnswerText(text);
  if (!clean || !needle) return null;
  const idx = clean.toLowerCase().indexOf(String(needle).toLowerCase());
  if (idx === -1) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(clean.length, idx + String(needle).length + radius);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end).trim()}${end < clean.length ? '…' : ''}`;
}

/** The score of ONE prompt's platform results, or null when it is not scored
 *  (every answer names the brand only as the subject: UX audit D2). */
function _promptVisibility(platforms) {
  return promptVisibility(platforms);
}

/** Sort key for a prompt score: a not-scored prompt sorts below every score. */
const _visKey = (v) => (v == null ? -1 : v);

// ─── What's next: AI-visibility actions (QA retest 2, N7) ────────
//
// The report used to reuse the dashboard's per-prompt on-page SEO tips
// ("Use clear H2/H3 headings", "Add FAQ schema") for the weakest prompt,
// without naming it. A client needs to know WHICH question the brand is
// missing from and WHO is named instead. Deterministic: built from the
// stored answers only, no LLM call.

const ACTIONS_CAP = 3;
// The labels read in client-facing sentences ("not mentioned by ChatGPT or
// Google AI Overviews"), so the Google surfaces use their full name.
const PLATFORM_LABELS = Object.fromEntries(PLATFORM_IDS.map((id) => [id, platformFullName(id)]));

function _platformLabel(id) {
  return PLATFORM_LABELS[id] || String(id || 'an AI engine');
}

/** "ChatGPT", "ChatGPT or Gemini", "ChatGPT, Gemini or Claude". */
function _joinEngines(ids, word = 'or') {
  const labels = ids.map(_platformLabel);
  if (labels.length <= 1) return labels[0] || '';
  return `${labels.slice(0, -1).join(', ')} ${word} ${labels[labels.length - 1]}`;
}

function _engineSort(a, b) {
  const ra = ENGINE_ORDER.indexOf(a.platformId);
  const rb = ENGINE_ORDER.indexOf(b.platformId);
  return (ra === -1 ? ENGINE_ORDER.length : ra) - (rb === -1 ? ENGINE_ORDER.length : rb);
}

/**
 * The first brand named in one answer that is neither the own brand nor a
 * hidden competitor (brandRanking is stored in answer order).
 */
function _firstRival(p, e) {
  return (p.brandRanking || []).find((b) =>
    b && !b.isTargetBrand && typeof b.brandName === 'string' && b.brandName.trim() &&
    !(e.ownBrand && isSameBrand(b.brandName, e.ownBrand)) &&
    !(e.isHidden && e.isHidden(b.brandName))
  ) || null;
}

/**
 * Who a question names instead of the brand: the rival that comes first in
 * most of the answers without the brand, and in how many of them. The engine
 * order decides a tie. null when none of those answers names a rival.
 */
function _namedInstead(e) {
  const rows = [];
  for (const p of [...e.platforms].sort(_engineSort)) {
    const rival = p.mentioned ? null : _firstRival(p, e);
    if (!rival) continue;
    const name = rival.brandName.trim();
    const row = rows.find((r) => isSameBrand(r.name, name));
    if (row) row.answers += 1;
    else rows.push({ name: _truncate(name, 80), answers: 1 });
  }
  return rows.reduce((best, r) => (best && best.answers >= r.answers ? best : r), null);
}

/**
 * Up to ACTIONS_CAP client-facing actions, one per prompt, most urgent
 * first: absent everywhere while a rival is named, absent everywhere, named
 * by some engines only, named after a rival, named but never linked.
 * Branded prompts (the question names the brand) are left out: a mention
 * there is expected, so it says nothing about visibility.
 */
function _aiVisibilityActions(scored) {
  const cands = [];
  for (const { e, vis } of scored) {
    if (!e.prompt || !e.ownBrand) continue;
    if (isBrandedPrompt(e.prompt, e.domain)) continue;
    const brand = e.ownBrand;
    const q = `“${_truncate(e.prompt, 120)}”`;
    const platforms = [...e.platforms].sort(_engineSort);
    const named = platforms.filter((p) => p.mentioned);
    const missing = platforms.filter((p) => !p.mentioned);

    if (named.length === 0) {
      const withRival = missing.map((p) => ({ p, r: _firstRival(p, e) })).find((x) => x.r);
      const engines = missing.length > 2 ? `any of the ${missing.length} AI engines checked` : _joinEngines(missing.map((p) => p.platformId));
      if (withRival) {
        const rival = withRival.r.brandName.trim();
        cands.push({
          tier: 0, vis, prompt: e.prompt,
          // Wave 4: separate sentences (no semicolon in client copy).
          text: `${brand} is not mentioned by ${engines} for ${q}. ${rival} is named first there. ` +
            `Next step: publish a page that answers this question directly and compares ${brand} with ${rival}.`,
        });
      } else {
        cands.push({
          tier: 1, vis, prompt: e.prompt,
          text: `${brand} is not mentioned by ${engines} for ${q}. ` +
            `Next step: publish a page that answers this question directly. AI answers then have a source that names ${brand}.`,
        });
      }
      continue;
    }

    if (missing.length > 0) {
      const withRival = missing.map((p) => ({ p, r: _firstRival(p, e) })).find((x) => x.r);
      // Wave 4: the rival is its own sentence (no semicolon in client copy).
      const rivalPart = withRival
        ? ` ${_platformLabel(withRival.p.platformId)} names ${withRival.r.brandName.trim()} first.`
        : '';
      cands.push({
        tier: 2, vis, prompt: e.prompt,
        text: `${brand} is named by ${_joinEngines(named.map((p) => p.platformId), 'and')} but not by ` +
          `${_joinEngines(missing.map((p) => p.platformId))} for ${q}.${rivalPart} ` +
          `Next step: make the page that answers this question easy to quote, with a direct answer and current facts about ${brand}.`,
      });
      continue;
    }

    // Named everywhere: is a rival named before the brand on every engine?
    const behind = named.map((p) => {
      const ranking = p.brandRanking || [];
      const ownIdx = ranking.findIndex((b) => b && b.isTargetBrand);
      if (ownIdx <= 0) return null;
      const r = _firstRival({ brandRanking: ranking.slice(0, ownIdx) }, e);
      return r ? { p, r } : null;
    });
    if (behind.every(Boolean)) {
      const first = behind[0];
      cands.push({
        tier: 3, vis, prompt: e.prompt,
        text: `${brand} is named after ${first.r.brandName.trim()} by ${_joinEngines(named.map((p) => p.platformId), 'and')} for ${q}. ` +
          `Next step: start the page that answers this question with what sets ${brand} apart from ${first.r.brandName.trim()}.`,
      });
      continue;
    }

    if (!named.some((p) => p.cited)) {
      cands.push({
        tier: 4, vis, prompt: e.prompt,
        text: `${brand} is named but not linked for ${q}. ` +
          `Next step: publish a page on ${e.domain || 'your site'} that answers this question. AI answers can then cite it.`,
      });
    }
  }
  cands.sort((a, b) => a.tier - b.tier || _visKey(a.vis) - _visKey(b.vis) || a.prompt.localeCompare(b.prompt));
  const seen = new Set();
  const out = [];
  for (const c of cands) {
    const key = c.prompt.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c.text);
    if (out.length >= ACTIONS_CAP) break;
  }
  return out;
}

// ─── Report builder: the domains AI answers cite (tracker.sources) ───
//
// Read from the same answers as the rest of the enrichment: each active
// prompt's latest delivered answer per engine. The view reads keep
// citedUrls (VIEW_SCAN_PROJECTION drops only answer text and fan-out
// queries). Hostnames only: never a URL, never answer text.

const SOURCES_CAP = 10;
// A brand's own hosts (its site, blog or docs) that fall outside the top
// rows follow them, at most this many, so the client always finds its own
// site in the table.
const SOURCES_OWN_EXTRA_CAP = 3;

/** A cited URL's host, lower case, without a leading "www."; null unless http(s). */
function _sourceHost(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

/** Engine ids in the report's engine order: ChatGPT, Gemini, Claude, Perplexity, then A to Z. */
function _compareEngineIds(a, b) {
  return _engineSort({ platformId: a }, { platformId: b }) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * tracker.sources: which domains the AI answers cite, and how often.
 *  - Per successful answer (one prompt on one engine; errored answers are
 *    already out of `entries`): the hosts of its cited URLs, each counted
 *    once however many of its pages the answer links. A URL that does not
 *    parse is skipped.
 *  - isOwn: citationsWon's matcher (urlMatchesDomain against the answer's
 *    monitor domain), so a host is own exactly when citationsWon would
 *    list its pages.
 *  - rows: answers desc, then domain A to Z. The top SOURCES_CAP, then the
 *    own hosts that fall outside them.
 * Returns null when no answer cited anything (the key stays absent).
 */
function _trackerSources(entries, { cap = SOURCES_CAP, ownExtra = SOURCES_OWN_EXTRA_CAP } = {}) {
  let totalAnswers = 0;
  let answersWithSources = 0;
  const byHost = new Map(); // host -> { answers, prompts: Set, engines: Set, isOwn }
  entries.forEach((e, promptIndex) => {
    for (const p of e.platforms || []) {
      totalAnswers += 1;
      const hosts = new Map(); // host -> on the monitor's own domain
      for (const url of Array.isArray(p.citedUrls) ? p.citedUrls : []) {
        const host = _sourceHost(url);
        if (host) hosts.set(host, hosts.get(host) || urlMatchesDomain(url, e.domain));
      }
      if (hosts.size === 0) continue;
      answersWithSources += 1;
      for (const [host, own] of hosts) {
        let row = byHost.get(host);
        if (!row) {
          row = { answers: 0, prompts: new Set(), engines: new Set(), isOwn: false };
          byHost.set(host, row);
        }
        row.answers += 1;
        row.prompts.add(promptIndex);
        if (typeof p.platformId === 'string') row.engines.add(p.platformId);
        if (own) row.isOwn = true;
      }
    }
  });
  if (answersWithSources === 0) return null;

  const ranked = [...byHost]
    .map(([domain, r]) => ({
      domain,
      answers: r.answers,
      prompts: r.prompts.size,
      engines: [...r.engines].sort(_compareEngineIds),
      isOwn: r.isOwn,
    }))
    .sort((a, b) => b.answers - a.answers || (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  const rows = ranked.slice(0, cap);
  rows.push(...ranked.slice(cap).filter((r) => r.isOwn).slice(0, ownExtra));
  return { answersWithSources, totalAnswers, rows };
}

/**
 * tracker.rivalSites: [{ name, site }], the rivals whose own website the
 * answers link to, from ALL cited hosts (tracker.sources keeps the top ones
 * only). For the logos: siteIcons.withSiteIcons reads it and takes it out, so
 * it never leaves the server. A list, because a name may hold a dot.
 */
function _rivalSites(names, entries) {
  const { citedSite } = require('./siteIcons');
  const { brandKey } = require('./siteIcons/domains');
  const hosts = new Set();
  for (const e of entries) {
    for (const p of e.platforms || []) {
      for (const url of Array.isArray(p.citedUrls) ? p.citedUrls : []) {
        const host = _sourceHost(url);
        if (host && !urlMatchesDomain(url, e.domain)) hosts.add(host);
      }
    }
  }
  const cited = [...hosts];
  return names
    .map((name) => ({ name, site: name ? citedSite(brandKey(name), cited, null) : null }))
    .filter((r) => r.site);
}

/**
 * Report Builder v2: per-engine counts of a (merged) view, the way
 * _trackerEnrichment counts tracker.engines for the current view: one row
 * per engine, `prompts` = the answers it gave, errored answers left out
 * (an outage is not "not named"), and Google surfaces' noAnswer results too
 * (no AI answer shown is not "not named"), sorted by ENGINE_ORDER then id. The caller
 * passes results already filtered to the monitor's active prompts.
 * Display-safe (ids and counts only): it ships to the public payload.
 */
function _baselineEngines(scan) {
  const byEngine = new Map();
  for (const r of (scan && scan.results) || []) {
    for (const p of (r && r.platforms) || []) {
      if (!isMeasured(p) || typeof p.platformId !== 'string' || !p.platformId) continue;
      let row = byEngine.get(p.platformId);
      if (!row) {
        row = { platformId: p.platformId, prompts: 0, mentioned: 0, cited: 0 };
        byEngine.set(p.platformId, row);
      }
      row.prompts += 1;
      if (p.mentioned) row.mentioned += 1;
      if (p.cited) row.cited += 1;
    }
  }
  const rank = (id) => {
    const i = ENGINE_ORDER.indexOf(id);
    return i === -1 ? ENGINE_ORDER.length : i;
  };
  return [...byEngine.values()].sort((a, b) => rank(a.platformId) - rank(b.platformId) || a.platformId.localeCompare(b.platformId));
}

/**
 * Per engine, the questions it answered (errored answers out) in a list of
 * views, one per monitor: "<monitor index>:<promptId>" keys, sorted.
 * Google surfaces: a noAnswer is not an answered question either, so an AI
 * Overview that showed then and not now breaks "same questions" (no baseline
 * row for that engine) instead of counting as "not named".
 */
function _engineQuestions(views) {
  const byEngine = new Map();
  views.forEach((v, i) => {
    for (const r of (v && v.results) || []) {
      const pid = r && r.promptId != null ? String(r.promptId) : '';
      for (const p of (r && r.platforms) || []) {
        if (!isMeasured(p) || typeof p.platformId !== 'string' || !p.platformId) continue;
        if (!byEngine.has(p.platformId)) byEngine.set(p.platformId, []);
        byEngine.get(p.platformId).push(`${i}:${pid}`);
      }
    }
  });
  for (const keys of byEngine.values()) keys.sort();
  return byEngine;
}

/**
 * Report Builder v2 (review #22): tracker.baseline.engines, comparable with
 * tracker.engines question for question. `views` and `baseViews` are
 * index-aligned, one per monitor: the current view and the view right after
 * the monitor's baseline scan (null when it has none). An engine's baseline
 * row is kept only when that engine answered exactly the same questions
 * then as now. So "now names you" never sets 6 of 24 questions against 0 of
 * 4 (a cron scan that asked only the due prompts), nor counts a question or
 * a monitor added this month, nor one an engine failed to answer on one
 * side. Null when no engine compares exactly: the key then stays absent
 * and the builder skips the rule.
 */
function _comparableBaselineEngines(views, baseViews) {
  const now = _engineQuestions(views);
  const then = _engineQuestions(baseViews);
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((k, i) => k === b[i]);
  const rows = _baselineEngines({ results: baseViews.flatMap((v) => (v && v.results) || []) })
    .filter((row) => same(now.get(row.platformId), then.get(row.platformId)));
  return rows.length > 0 ? rows : null;
}

/**
 * Review pass (issue 11): the AI Tracker's like-for-like rule for the
 * change against the baseline scan, the one the dashboard's comparison, the
 * monitor card and the scan-ready email use. Per monitor, the engines of its
 * view now and of its view at the baseline scan, with how each answered (app
 * or API): aiTrackerView.compareEngineSets over the two views' engine sets.
 * The change compared every engine of both sides, so a monitor that went
 * from 2 engines to 6 in the month read "Visibility -2" while the dashboard
 * said "New baseline".
 * Null when no monitor's engines changed (the plain change stands).
 * Otherwise { changed: true, newBaseline, baselineReason, engines, excluded,
 * now?, then? }: `now` / `then` are { visibility, mentionRate, shareOfVoice }
 * over the engines each monitor shares on both sides (a monitor that shares
 * none is left out of both); `newBaseline` when no monitor shares an engine
 * (then no change at all). `withBaselines`: the monitors with a baseline,
 * their baselineScan.results being the view at it.
 */
function _baselineEngineComparison(withBaselines) {
  const rows = (withBaselines || [])
    .filter((m) => m && m.view && Array.isArray(m.view.results) && _hasMeasured(m.view.results))
    .map((m) => ({
      m,
      cmp: compareEngineSets(
        { engines: deriveEngineSet(m.view.results) },
        { engines: deriveEngineSet(m.baselineScan.results) },
      ),
    }));
  if (!rows.some((x) => x.cmp && x.cmp.changed)) return null;
  const nowScans = [];
  const thenScans = [];
  const engines = new Set();
  const excluded = new Map();
  for (const { m, cmp } of rows) {
    for (const x of (cmp && cmp.excluded) || []) excluded.set(`${x.id}:${x.reason}`, x);
    if (cmp && cmp.newBaseline) continue;
    // A monitor whose engines did not change compares on all of them.
    const ids = cmp ? cmp.engines : deriveEngineSet(m.view.results).map((e) => e.id);
    const nowResults = restrictToEngines(m.view.results, ids);
    const thenResults = restrictToEngines(m.baselineScan.results, ids);
    if (!_hasMeasured(nowResults) || !_hasMeasured(thenResults)) continue;
    const ownBrand = m.tracker && m.tracker.domain ? extractBrand(m.tracker.domain) : null;
    // Share of voice from the same answers on both sides (hidden names out).
    const scanOf = (results) => ({
      results,
      competitorResults: aggregateCompetitors(results, ownBrand, { isExcluded: m.isHidden || null }).competitorResults,
    });
    nowScans.push(scanOf(nowResults));
    thenScans.push(scanOf(thenResults));
    for (const id of ids) engines.add(id);
  }
  const excludedList = [...excluded.values()];
  const out = {
    changed: true,
    newBaseline: nowScans.length === 0,
    baselineReason: excludedList.some((x) => x.reason === 'method_changed') ? 'method_changed' : 'engines_changed',
    engines: [...engines].sort(_compareEngineIds),
    excluded: excludedList,
  };
  if (nowScans.length > 0) {
    const pick = (mx) => ({ visibility: mx.visibility, mentionRate: mx.mentionRate, shareOfVoice: mx.shareOfVoice });
    out.now = pick(_computeScanMetrics(_mergeLatestScans(nowScans)));
    out.then = pick(_computeScanMetrics(_mergeLatestScans(thenScans)));
  }
  return out;
}

/**
 * How many measured answers of all monitors name each listed brand, and that
 * share of them: sets `answers` and `visibility` (percent) on the rows. An
 * answer counts once, however often it says the name (`mentions` counts every
 * time). Two monitors with 8 of 10 and 2 of 10 answers give 10 and 50%, never
 * the better one's 80%.
 * Scans from before the brand lists only have a stored share per monitor:
 * those are weighted by their answers, and no `answers` is set.
 */
function _countBrandAnswers(brands, monitors) {
  const own = brands.find((b) => b.isOwn);
  const rivals = brands.filter((b) => !b.isOwn);
  const named = new Map(brands.map((b) => [b, 0]));
  const rowOf = new Map(); // a name as the answers spell it -> its row, or null
  const find = (name) => {
    if (!rowOf.has(name)) {
      const canonical = canonicalBrandName(name) || name;
      rowOf.set(name, rivals.find((r) => isSameBrand(r.name, canonical) || isSameBrand(r.name, name)) || null);
    }
    return rowOf.get(name);
  };
  let total = 0;
  let exact = true;
  for (const m of monitors) {
    const answers = m.view.results.flatMap((r) => (r.platforms || []).filter(isMeasured));
    total += answers.length;
    if (answers.some((p) => Array.isArray(p.brandRanking) && p.brandRanking.length > 0)) {
      for (const p of answers) {
        const ranking = Array.isArray(p.brandRanking) ? p.brandRanking : [];
        const here = new Set();
        if (own && (p.mentioned || ranking.some((b) => b && b.isTargetBrand))) here.add(own);
        for (const b of ranking) {
          if (b && !b.isTargetBrand && typeof b.brandName === 'string' && b.brandName.trim()) here.add(find(b.brandName));
        }
        for (const row of here) if (row) named.set(row, named.get(row) + 1);
      }
      continue;
    }
    exact = false;
    const ownBrand = m.tracker.domain ? extractBrand(m.tracker.domain) : null;
    for (const cr of m.view.competitorResults || []) {
      const isOwn = cr.isOwn === true || (ownBrand && isSameBrand(cr.name || '', ownBrand));
      const row = isOwn ? own : find(cr.name || '');
      if (row) named.set(row, named.get(row) + ((cr.visibility || 0) / 100) * answers.length);
    }
  }
  for (const [row, n] of named) {
    row.visibility = total > 0 ? Math.min(100, Math.round((n / total) * 100)) : 0;
    if (exact) row.answers = n;
  }
}

/**
 * Build the enriched tracker sections from each monitor's current view
 * (each active prompt's latest delivered answer, hidden competitors left
 * out). Returns null when no monitor has an answer (keys stay absent,
 * legacy-safe). Google surfaces: when no answer was measured but Google
 * showed no AI answer, only `{ engines: [], noAnswerEngines }`.
 */
function _trackerEnrichment(perMonitor) {
  const withScans = perMonitor.filter((m) => m.view && m.view.results.length > 0);
  if (withScans.length === 0) return null;
  const multi = perMonitor.length > 1;

  // Flatten to per-prompt entries carrying their monitor context. Errored
  // platform results are excluded everywhere (S71 convention) — and a
  // prompt whose EVERY engine errored is dropped entirely: it has no data,
  // and counting it in the funnel would present a vendor outage as "not
  // mentioned" (data absence masquerading as brand absence). Google surfaces:
  // a noAnswer result (no AI Overview / AI Mode answer shown) is left out the
  // same way (isMeasured), so a prompt with no measured answer is dropped too;
  // it is counted per engine in `noAnswer` (coverage, D16).
  const entries = [];
  const noAnswerByEngine = new Map(); // platformId -> prompts with no AI answer
  for (const m of withScans) {
    for (const r of m.view.results) {
      for (const p of r.platforms || []) {
        if (p && !p.error && p.noAnswer && typeof p.platformId === 'string') {
          noAnswerByEngine.set(p.platformId, (noAnswerByEngine.get(p.platformId) || 0) + 1);
        }
      }
      const platforms = (r.platforms || []).filter(isMeasured);
      if (platforms.length === 0) continue;
      entries.push({
        monitorName: m.tracker.name || m.tracker.domain,
        domain: m.tracker.domain,
        ownBrand: m.brandName || null,
        isHidden: m.isHidden,
        prompt: r.prompt || '',
        platforms,
      });
    }
  }
  const engineRank = (id) => {
    const i = ENGINE_ORDER.indexOf(id);
    return i === -1 ? ENGINE_ORDER.length : i;
  };
  // Google surfaces: an engine that showed no AI answer for ANY prompt has no
  // numbers (no `engines` row); listed apart so the report can say so.
  const noAnswerEnginesOf = (byEngine) => [...noAnswerByEngine.entries()]
    .filter(([id]) => !byEngine.has(id))
    .sort((a, b) => engineRank(a[0]) - engineRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([platformId, n]) => ({ platformId, noAnswer: n }));
  if (entries.length === 0) {
    // Review fix (D16): nothing was measured, but Google showed no AI answer
    // (e.g. a Google-only monitor): a minimal enrichment, so the report's
    // engine section can still say "no AI answer on N prompts". The other
    // keys stay absent (their sections drop out, as before). Null otherwise.
    const noAnswerOnly = noAnswerEnginesOf(new Map());
    return noAnswerOnly.length > 0 ? { engines: [], noAnswerEngines: noAnswerOnly } : null;
  }

  // ── Engines: per-platform roll-up (never a blended-only score) ──
  const byEngine = new Map();
  for (const e of entries) {
    for (const p of e.platforms) {
      if (!byEngine.has(p.platformId)) byEngine.set(p.platformId, []);
      byEngine.get(p.platformId).push(p);
    }
  }
  const engines = [...byEngine.entries()]
    .sort((a, b) => engineRank(a[0]) - engineRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([platformId, ps]) => ({
      platformId,
      prompts: ps.length,
      mentioned: ps.filter((p) => p.mentioned).length,
      cited: ps.filter((p) => p.cited).length,
      // UX audit (D1): the average of this engine's prompt scores.
      visibility: averageAnswerVisibility(ps).score ?? 0,
      // Google surfaces (D16, additive): prompts where Google showed no AI
      // answer, left out of every count above ("shown for X of Y prompts":
      // X = prompts, Y = prompts + noAnswer).
      ...(noAnswerByEngine.has(platformId) ? { noAnswer: noAnswerByEngine.get(platformId) } : {}),
    }));
  const noAnswerEngines = noAnswerEnginesOf(byEngine);

  // ── Funnel: prompt-level mention → citation (named vs linked) ──
  const funnel = {
    prompts: entries.length,
    mentioned: entries.filter((e) => e.platforms.some((p) => p.mentioned)).length,
    cited: entries.filter((e) => e.platforms.some((p) => p.cited)).length,
  };

  // ── Competitors: own row + alias-deduped rivals (dashboard parity) ──
  // isOwn is persisted on new scans (Phase 3 schema fix); older scans need
  // the isSameBrand name fallback — same dual check the dashboard uses.
  const own = { name: '', mentions: 0, citations: 0, visibility: 0, isOwn: true };
  let ownFound = false;
  const rivals = [];
  for (const m of withScans) {
    const ownBrand = m.tracker.domain ? extractBrand(m.tracker.domain) : null;
    // The view's rows are rebuilt from the delivered answers with hidden
    // competitors already left out (buildEffectiveScan).
    for (const cr of m.view.competitorResults || []) {
      const name = cr.name || '';
      if (cr.isOwn === true || (ownBrand && isSameBrand(name, ownBrand))) {
        ownFound = true;
        // The answers' own spelling ("Pipedrive"), not the lower-cased
        // domain label the scan engine stores on the own row.
        if (!own.name) own.name = m.brandName || name || ownBrand;
        own.mentions += cr.mentions || 0;
        own.citations += cr.citations || 0;
        continue;
      }
      const existing = rivals.find((d) => isSameBrand(d.name, name));
      if (existing) {
        existing.mentions += cr.mentions || 0;
        existing.citations += cr.citations || 0;
        if (name.length > existing.name.length) existing.name = name; // keep longest alias
      } else {
        rivals.push({
          name,
          mentions: cr.mentions || 0,
          citations: cr.citations || 0,
          visibility: 0,
          isOwn: false,
        });
      }
    }
  }
  if (!ownFound) {
    // Legacy scans with no identifiable own row: approximate own presence
    // from platform results — same fallback semantic as _computeScanMetrics.
    own.name = entries[0].ownBrand || 'You';
    own.mentions = entries.reduce((s, e) => s + e.platforms.filter((p) => p.mentioned).length, 0);
    own.citations = entries.reduce((s, e) => s + e.platforms.filter((p) => p.cited).length, 0);
    own.visibility = Math.round(
      (entries.filter((e) => e.platforms.some((p) => p.mentioned)).length / entries.length) * 100
    );
  }
  rivals.sort((a, b) => b.mentions - a.mentions || a.name.localeCompare(b.name));
  const competitors = [own, ...rivals.slice(0, COMPETITORS_CAP)];
  _countBrandAnswers(ownFound ? competitors : competitors.slice(1), withScans);
  // Report builder: the brands cut by the cap, as one aggregate, so a share
  // chart can show "Other brands" instead of overstating every listed share.
  const cutRivals = rivals.slice(COMPETITORS_CAP);
  const competitorsOther =
    cutRivals.length > 0
      ? { brands: cutRivals.length, mentions: cutRivals.reduce((s, r) => s + (r.mentions || 0), 0) }
      : null;

  // ── Citations won: the client's OWN pages the AI actually linked ──
  // One row per page (tracking parts and a closing slash make no other page),
  // with the number of answers that link to it. The question and the engine
  // are those of the first of them.
  const { pageKey } = require('./dashboardData/pageKey');
  const linkedPages = new Map();
  for (const e of entries) {
    for (const p of e.platforms) {
      const inAnswer = new Set();
      for (const url of p.citedUrls || []) {
        if (!urlMatchesDomain(url, e.domain)) continue;
        const key = pageKey(url) || url;
        if (inAnswer.has(key)) continue;
        inAnswer.add(key);
        const row = linkedPages.get(key) || { url, prompt: _truncate(e.prompt, 120), platformId: p.platformId, answers: 0 };
        row.answers += 1;
        linkedPages.set(key, row);
      }
    }
  }
  const citationsWon = [...linkedPages.values()].sort((a, b) => b.answers - a.answers);

  // ── Highlights: max one per kind, deterministic picks ──
  const scored = entries.map((e) => ({ e, vis: _promptVisibility(e.platforms) }));
  const highlights = [];

  // win: best-visibility prompt where an engine mentioned AND cited us
  const wins = scored
    .filter(({ e }) => e.platforms.some((p) => p.mentioned && p.cited && p.aiResponse))
    .sort((a, b) => _visKey(b.vis) - _visKey(a.vis) || a.e.prompt.localeCompare(b.e.prompt));
  for (const { e } of wins) {
    const p = e.platforms.find((pl) => pl.mentioned && pl.cited && pl.aiResponse);
    const excerpt = e.ownBrand ? _excerptAround(p.aiResponse, e.ownBrand) : null;
    if (excerpt) {
      highlights.push({ kind: 'win', prompt: _truncate(e.prompt, 160), platformId: p.platformId, excerpt: _quotePunctuation(excerpt) });
      break;
    }
  }

  // competitor: we're absent but a rival is named — ranked by rival prominence
  let competitorEntry = null;
  const compCands = scored
    .filter(({ e }) => !e.platforms.some((p) => p.mentioned))
    .map(({ e }) => {
      for (const p of e.platforms) {
        const top = _firstRival(p, e);
        if (top && p.aiResponse) {
          const excerpt = _excerptAround(p.aiResponse, top.brandName);
          if (excerpt) return { e, p, top, excerpt };
        }
      }
      return null;
    })
    .filter(Boolean)
    .sort((a, b) => (b.top.mentionCount || 0) - (a.top.mentionCount || 0) || a.e.prompt.localeCompare(b.e.prompt));
  if (compCands.length > 0) {
    const c = compCands[0];
    competitorEntry = c.e;
    highlights.push({
      kind: 'competitor',
      prompt: _truncate(c.e.prompt, 160),
      platformId: c.p.platformId,
      competitor: c.top.brandName,
      excerpt: _quotePunctuation(c.excerpt),
    });
  }

  // absence: nothing mentioned — show what the AI says instead (opening of
  // the longest answer). Skips the entry already used as the competitor pick.
  const absCands = scored
    .filter(({ e }) => e !== competitorEntry && !e.platforms.some((p) => p.mentioned))
    .map(({ e }) => {
      const p = [...e.platforms]
        .filter((pl) => pl.aiResponse)
        .sort((a, b) => (b.aiResponse || '').length - (a.aiResponse || '').length)[0];
      return p ? { e, p, clean: _cleanAnswerText(p.aiResponse) } : null;
    })
    .filter((c) => c && c.clean)
    .sort((a, b) => b.clean.length - a.clean.length || a.e.prompt.localeCompare(b.e.prompt));
  if (absCands.length > 0) {
    const c = absCands[0];
    highlights.push({
      kind: 'absence',
      prompt: _truncate(c.e.prompt, 160),
      platformId: c.p.platformId,
      excerpt: _quotePunctuation(_truncate(c.clean, EXCERPT_RADIUS * 2)),
    });
  }

  // ── Prompt detail: capped table, best-visibility first, never silent ──
  const { realRankOf } = require('./dashboardData/aiReader');
  const ranked = [...scored].sort((a, b) => _visKey(b.vis) - _visKey(a.vis) || a.e.prompt.localeCompare(b.e.prompt));
  // No engine names the brand: where a rival is named comes first, as in the
  // highlights. A subject-only question (no score) is not one of them.
  const rivalFirst = new Map(compCands.map((c, i) => [c.e, i]));
  const unnamed = ranked.filter(({ e, vis }) => vis != null && !e.platforms.some((p) => p.mentioned))
    .sort((a, b) => (rivalFirst.get(a.e) ?? Infinity) - (rivalFirst.get(b.e) ?? Infinity) || 0);
  const weakest = [...unnamed, ...ranked.filter((s) => s.vis != null && !unnamed.includes(s)).reverse()];
  const keptPrompts = new Set(ranked.length > PROMPT_ROWS_CAP ? weakest.slice(0, WEAK_ROWS_MIN) : []);
  for (const s of ranked) if (keptPrompts.size < PROMPT_ROWS_CAP) keptPrompts.add(s);
  const rows = ranked
    .filter((s) => keptPrompts.has(s))
    .map(({ e, vis }) => ({
      prompt: _truncate(e.prompt, 200),
      ...(multi ? { monitor: e.monitorName } : {}),
      // UX audit (D2): null + notScored when every answer names the brand
      // only as the subject of the question (left out of every average).
      visibility: vis,
      ...(vis == null ? { notScored: true } : {}),
      engines: e.platforms.map((p) => ({
        platformId: p.platformId,
        mentioned: !!p.mentioned,
        cited: !!p.cited,
        // `position` is the place scaled to 1..10 for the score. `rank` is
        // the place itself, among `rankTotal` brands: what a report prints.
        position: p.position ?? null,
        ...realRankOf(p),
      })),
      instead: _namedInstead(e),
    }));

  // ── What's next: AI-visibility actions that name the prompt (and the
  // rival named first in that answer). Deterministic, no LLM call. The key
  // keeps its old name so old snapshots and clients render unchanged.
  const promptSuggestions = _aiVisibilityActions(scored);

  // ── Sources: the domains the answers cite (report builder) ──
  const sources = _trackerSources(entries);
  const rivalSites = _rivalSites(rivals.map((r) => r.name), entries);

  return {
    engines,
    ...(noAnswerEngines.length > 0 ? { noAnswerEngines } : {}),
    funnel,
    competitors,
    ...(competitorsOther ? { competitorsOther } : {}),
    citationsWon: citationsWon.slice(0, CITATIONS_CAP),
    ...(citationsWon.length > CITATIONS_CAP ? { citationsWonCut: true } : {}),
    highlights,
    promptsDetail: { totalTracked: entries.length, unnamed: unnamed.length, rows },
    ...(promptSuggestions.length > 0 ? { promptSuggestions } : {}),
    ...(sources ? { sources } : {}),
    ...(rivalSites.length > 0 ? { rivalSites } : {}),
  };
}

// ─── The monitor's current view (QA retest 2, N7) ───────────────
//
// Same read the dashboard makes (aiTrackerController.buildDashboardResponse
// + loadDashboardScans): the active, unlocked prompts; ready scans since the
// oldest active prompt's lastScannedAt (clamped to 90 days) plus the 12 most
// recent; each prompt's latest DELIVERED result picked by buildEffectiveScan;
// answer text loaded only for the scans that hold those results. Everything
// is bounded by the period end, so a June report never absorbs July scans.

const VIEW_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const VIEW_RECENT_SCANS = 12;
const VIEW_SCANS_CAP = 500; // defensive: dev time-scale can flood a window
const VIEW_PROMPTS_CAP = 500;
const VIEW_SCAN_PROJECTION = { 'results.platforms.aiResponse': 0, 'results.platforms.fanoutQueries': 0 };
const VIEW_ANSWERS_PROJECTION = 'results.promptId results.platforms.platformId results.platforms.aiResponse';
// The view at the baseline scan feeds engine counts only
// (_comparableBaselineEngines): which prompt, which engine, and whether it
// answered, named or cited the brand. Nothing else is read for it.
// Google surfaces: noAnswer too, so a "no AI answer" at the baseline is not
// an answered question (_engineQuestions).
const VIEW_BASELINE_PROJECTION =
  'completedAt results.promptId results.platforms.platformId results.platforms.mentioned ' +
  'results.platforms.cited results.platforms.error results.platforms.noAnswer ' +
  // Tracker 2.0 (T4): a carried answer is not a delivery (promptDelivered).
  'results.platforms.carried';

/**
 * Ids of the scans holding each active prompt's latest delivered result
 * (the same pick buildEffectiveScan makes), newest-first input.
 */
function _viewScanIds(scansDesc, activeIds) {
  const seen = new Set();
  const ids = new Set();
  for (const scan of scansDesc) {
    for (const r of scan.results || []) {
      const pid = r.promptId?.toString();
      if (!pid || seen.has(pid) || !activeIds.has(pid) || !promptDelivered(r)) continue;
      seen.add(pid);
      if (scan._id) ids.add(scan._id.toString());
    }
  }
  return ids;
}

/**
 * The monitor's view as of the period end: { results, competitorResults }
 * from buildEffectiveScan, plus the active prompt ids (null when the
 * monitor has no ready scan at all, so no extra reads are made).
 *
 * Report Builder v2 (review #22): with `baselineAt` (the monitor's baseline
 * scan time), also `baseView`, the view right after that scan: each active
 * prompt's latest delivered answer at or before it, the carry-forward the AI
 * Tracker draws for a past scan (computeTrendData). It feeds
 * tracker.baseline.engines only. Regression review (finding 14): the window
 * read covers the current view's own window again (the baseline once
 * widened it to ~120 days of full scans), and the 90 days before the
 * baseline scan come from one slim read (VIEW_BASELINE_PROJECTION), made
 * only when the monitor has a baseline. The current view is unchanged.
 */
async function _loadMonitorView(tracker, latestScan, hidden, { end, baselineAt = null }) {
  if (!latestScan) return { view: null, activeIds: null, recordedIds: null, baseView: null };
  // UX audit review (C2 parity): paused prompts are read too. The trend's
  // score counts every non-deleted prompt (the dashboard chart's
  // recordedValue, T13), everything else the active ones.
  const unlocked = await AiTrackerPrompt.find({
    trackerId: tracker._id,
    locked: { $ne: true },
  })
    .select('_id active lastScannedAt corrections') // v3 review (lane E): the "Wrong?" corrections, applied below
    .limit(VIEW_PROMPTS_CAP)
    .lean();
  const prompts = (unlocked || []).filter((p) => p.active !== false);
  const activeIds = new Set(prompts.map((p) => String(p._id)));
  const recordedIds = new Set((unlocked || []).map((p) => String(p._id)));

  // Window anchor: the oldest active prompt's lastScannedAt, so a slow
  // (monthly) prompt's last answer is always found. lastScannedAt is the
  // prompt's CURRENT schedule anchor: for a past period it can lie after
  // the period end, then the 90-day floor is used.
  const floor = new Date(end.getTime() - VIEW_WINDOW_MS);
  let oldest = null;
  for (const p of prompts || []) {
    const at = p.lastScannedAt ? new Date(p.lastScannedAt) : null;
    if (at && !Number.isNaN(at.getTime()) && (!oldest || at < oldest)) oldest = at;
  }
  let windowStart = oldest && oldest < end ? oldest : floor;
  if (windowStart < floor) windowStart = floor;

  // Review #22: the view at the baseline scan needs the 90 days before it,
  // the scan itself included ($lte, as atOrBefore). Refreshes count, as in
  // the current view. Newest first and capped like the window.
  const baseAt = baselineAt ? new Date(baselineAt) : null;
  const hasBase = !!baseAt && !Number.isNaN(baseAt.getTime()) && baseAt < end;

  // Ready scans of this monitor in `completedAt`, newest first.
  const scansIn = (completedAt, limit, projection) =>
    AiTrackerScan.find({ trackerId: tracker._id, status: 'ready', completedAt })
      .sort({ completedAt: -1 })
      .limit(limit)
      .select(projection)
      .lean();
  const [windowScans, recentScans, baseScans] = await Promise.all([
    scansIn({ $gte: windowStart, $lt: end }, VIEW_SCANS_CAP, VIEW_SCAN_PROJECTION),
    scansIn({ $lt: end }, VIEW_RECENT_SCANS, VIEW_SCAN_PROJECTION),
    hasBase
      ? scansIn({ $gte: new Date(baseAt.getTime() - VIEW_WINDOW_MS), $lte: baseAt }, VIEW_SCANS_CAP, VIEW_BASELINE_PROJECTION)
      : null,
  ]);
  const byId = new Map();
  for (const s of [...(windowScans || []), ...(recentScans || [])]) {
    const key = s._id ? s._id.toString() : s;
    if (!byId.has(key)) byId.set(key, s);
  }
  const carryScans = [...byId.values()].sort(
    (a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0)
  );

  // Answer text only for the scans that hold the view's results (the
  // highlights quote them); the window read above skips it.
  const needAnswers = _viewScanIds(carryScans, activeIds);
  if (needAnswers.size > 0) {
    const withAnswers = await AiTrackerScan.find({ _id: { $in: [...needAnswers] } })
      .select(VIEW_ANSWERS_PROJECTION)
      .lean();
    const full = new Map((withAnswers || []).map((s) => [s._id.toString(), s]));
    for (const scan of carryScans) {
      const f = scan._id ? full.get(scan._id.toString()) : null;
      if (!f) continue;
      (scan.results || []).forEach((r, i) => {
        const fr = f.results?.[i];
        if (!fr || String(fr.promptId) !== String(r.promptId)) return;
        (r.platforms || []).forEach((pl, j) => {
          const fp = fr.platforms?.[j];
          if (fp && fp.platformId === pl.platformId && typeof fp.aiResponse === 'string') pl.aiResponse = fp.aiResponse;
        });
      });
    }
    // Tracker 2.0 (T4): a carried answer's text lives in its source scan
    // (the highlights quote it like a fresh one).
    await patchCarriedAnswers(carryScans.filter((sc) => sc._id && needAnswers.has(sc._id.toString())), { sources: carryScans });
  }

  const ownBrand = tracker.domain ? extractBrand(tracker.domain) : null;
  // QA retest 3 (T4): the same read-time names as the dashboard: canonical
  // and merged ("Zoho CRM" → "Zoho", "HubSpot" + "HubSpot CRM" one row),
  // review sites and integration partners dropped (the answers are loaded
  // for the view's results). A report built from older scans named brands
  // the way those scans stored them ("TechRadar", "Salesforce Sales Cloud").
  require('./aiTrackerAnswerRepair').repairScansInPlace(carryScans, { ownBrand }); // Test report Dec 19: stored answers read clean (same as the dashboard); v3 C2
  if (ownBrand) normalizeScansInPlace(carryScans, ownBrand);
  // v3 review (lane E, contract 1): the team's answer corrections and the
  // subject-only rule with the brand aliases, as the dashboard reads them,
  // so a client report agrees with the dashboard after "Not my brand".
  require('./aiTrackerPromptRules').applyReadRules(carryScans, { tracker, prompts: unlocked || [] });
  // v3 review (lane G): answers citing another own domain cite the client
  // (the profile in scope: _aggregateTracker runs each monitor inside it).
  require('./aiTrackerBrandProfile').creditOwnDomainsInPlace(carryScans, urlMatchesDomain);
  const view = buildEffectiveScan(carryScans, activeIds, ownBrand, hidden, {
    legacyCompetitors: latestScan.competitorResults || null,
  });

  // The view at the baseline scan: the slim baseline read, plus the scans
  // the current view already holds (no extra read; the 12 most recent can
  // carry a slow prompt's older answer, as they do for the current view).
  // Only engine counts read it, and read-time names never change
  // `mentioned`, `cited` or `error`, so the slim scans are not normalized.
  // Null when no active prompt had an answer by then.
  let baseView = null;
  if (hasBase) {
    const history = new Map(byId);
    for (const s of baseScans || []) {
      const key = s._id ? s._id.toString() : s;
      if (!history.has(key)) history.set(key, s);
    }
    const historyDesc = [...history.values()].sort(
      (a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0)
    );
    baseView = buildEffectiveScan(historyDesc, activeIds, ownBrand, hidden, { atOrBefore: baseAt });
  }
  return { view, activeIds, recordedIds, baseView };
}

// `monitorId` (services/dashboardData): one monitor of the workspace only.
async function _aggregateTracker(workspaceId, { start, end }, { monitorId = null } = {}) {
  // Sorted by name so monitorsDetail ordering is deterministic across
  // regenerations (stable PDF/page ordering; find() natural order is not).
  const trackers = await AiTracker.find({ workspaceId, ...(monitorId ? { _id: monitorId } : {}) })
    // v3 review (lane G): + the brand profile (aliases, own domains, look-alikes).
    .select('_id name domain dismissedCompetitors brandAliases ownDomains ignoreNames ignoreDomains')
    .sort({ name: 1 })
    .lean();
  if (!trackers || trackers.length === 0) return null;

  // Per-monitor aggregation. Pre-fix this was one findOne across every
  // trackerId — a multi-monitor workspace reported whichever monitor
  // happened to scan last while claiming `monitors: N` coverage.
  // completedAt < periodEnd on the latest scan keeps historical reports
  // stable: a June report must never absorb July scans.
  const perMonitor = await Promise.all(
    // v3 review (lane G): each monitor is read with its own brand profile in
    // scope (AsyncLocalStorage, so monitors read in parallel never mix).
    trackers.map((t) => require('./aiTrackerBrandProfile').runWithTracker(t, async () => {
      let [scansInPeriod, latestScan, baselineScan, trendScans] = await Promise.all([
        // QA retest 4 (U14): full scans only, the rule Scan History uses
        // (aiTrackerController FULL_SCAN). A single-prompt refresh re-asks
        // one prompt: it is not a scan of the monitor, so "N scans this
        // period" no longer counts it.
        AiTrackerScan.countDocuments({
          trackerId: t._id,
          status: 'ready',
          trigger: { $ne: 'single' },
          completedAt: { $gte: start, $lt: end },
        }),
        AiTrackerScan.findOne({
          trackerId: t._id,
          status: 'ready',
          completedAt: { $lt: end },
        })
          .sort({ completedAt: -1 })
          // Only the scan time and the stored competitor totals (the
          // legacy fallback): the answers come from the view below.
          .select('completedAt trigger competitorResults')
          .lean(),
        // Phase 4 baseline: the last FULL scan before the period, the anchor
        // point trend charts and deltas compare against. A single-prompt
        // refresh (trigger 'single') describes one prompt, so it is never a
        // trend point or a baseline (QA retest 2, N7/N22).
        AiTrackerScan.findOne({
          trackerId: t._id,
          status: 'ready',
          trigger: { $ne: 'single' },
          completedAt: { $lt: start },
        })
          .sort({ completedAt: -1 })
          .select(SCAN_METRICS_PROJECTION)
          .lean(),
        // Phase 4 trend: every in-period FULL scan, slim projection
        // (metrics only, no answers). Newest-first + cap, reversed to
        // ascending.
        AiTrackerScan.find({
          trackerId: t._id,
          status: 'ready',
          trigger: { $ne: 'single' },
          completedAt: { $gte: start, $lt: end },
        })
          .sort({ completedAt: -1 })
          .limit(TREND_POINTS_CAP)
          .select(SCAN_METRICS_PROJECTION)
          .lean(),
      ]);
      // Low fix (L5): the dashboard's fallback (aiTrackerController
      // loadDashboardScans): a monitor whose only delivered runs are single
      // refreshes (its first scan failed) lists every run. No full scan in
      // the period and none before it means none before the period end, so
      // the report counts every run and charts them (carried forward below)
      // instead of "0 scans this period" and no trend.
      let allRuns = false;
      if (latestScan && scansInPeriod === 0 && !baselineScan && (trendScans || []).length === 0) {
        allRuns = true;
        const anyRun = { trackerId: t._id, status: 'ready' };
        [scansInPeriod, baselineScan, trendScans] = await Promise.all([
          AiTrackerScan.countDocuments({ ...anyRun, completedAt: { $gte: start, $lt: end } }),
          AiTrackerScan.findOne({ ...anyRun, completedAt: { $lt: start } })
            .sort({ completedAt: -1 })
            .select(SCAN_METRICS_PROJECTION)
            .lean(),
          AiTrackerScan.find({ ...anyRun, completedAt: { $gte: start, $lt: end } })
            .sort({ completedAt: -1 })
            .limit(TREND_POINTS_CAP)
            .select(SCAN_METRICS_PROJECTION)
            .lean(),
        ]);
      }
      const hidden = (Array.isArray(t.dismissedCompetitors) ? t.dismissedCompetitors : [])
        .filter((h) => typeof h === 'string' && h.trim());
      const isHidden = hidden.length > 0 ? (name) => hidden.some((h) => isSameBrand(h, name || '')) : null;
      // Report Builder v2 (review #22): also the view at the baseline scan,
      // for tracker.baseline.engines (a refresh-only monitor's baseline run
      // too).
      const { view, activeIds, recordedIds, baseView } = await _loadMonitorView(t, latestScan, hidden, {
        start, end, baselineAt: baselineScan ? baselineScan.completedAt : null,
      });
      const brandName = brandDisplayName(view ? view.results : [], t.domain);
      // Low fix (L5): trend points and the baseline count the competitor
      // totals the dashboard counts (review sites and integration partners
      // out), not the totals as older scans stored them.
      const ownBrand = t.domain ? extractBrand(t.domain) : null;
      const metricScans = [baselineScan, ...(trendScans || [])].filter(Boolean);
      // UX audit review (C2/D2 parity): the runs each point carries forward
      // from, and the answer text of the pre-Dec-8 scans whose subject-only
      // answers need it (normalizeScansInPlace derives the flag from it).
      const carryDesc = await _loadTrendCarry(t, metricScans, { end });
      require('./aiTrackerAnswerRepair').repairScansInPlace(carryDesc); // Test report Dec 19 (C1)
      if (ownBrand) {
        await _patchAnswerText(carryDesc, legacySubjectOnlyScanIds(carryDesc, ownBrand));
        require('./aiTrackerAnswerRepair').repairScansInPlace(carryDesc, { ownBrand }); // Test report Dec 19: the text just read, repaired as the dashboard does (patch, then repair); v3 C2
        normalizeScansInPlace(carryDesc, ownBrand);
      }
      require('./aiTrackerBrandProfile').creditOwnDomainsInPlace(carryDesc, urlMatchesDomain); // v3 review (lane G)
      for (const s of metricScans) s.competitorResults = _cleanCompetitorRows(s, ownBrand);
      return {
        tracker: t, scansInPeriod, latestScan, baselineScan, trendScans, view, baseView, activeIds, recordedIds,
        carryDesc, hidden, isHidden, brandName, allRuns,
      };
    }))
  );

  // Display-safe rows — no ObjectIds. Everything in `data` ships verbatim
  // to the logged-out public report page via resolvePublicReport.
  // `latest` describes the monitor's current view (each active prompt's
  // latest delivered answer, hidden competitors left out), the same answers
  // the AI Tracker dashboard shows.
  const monitorsDetail = perMonitor.map((m) => ({
    name: m.tracker.name || m.tracker.domain,
    domain: m.tracker.domain,
    ...(m.brandName ? { brandName: m.brandName } : {}),
    scansInPeriod: m.scansInPeriod,
    // _hasMeasured (Google surfaces): a view whose answers are all "no AI
    // answer" has no numbers to show, like a monitor with no answer yet.
    latest: m.latestScan && m.view && m.view.results.length > 0 && _hasMeasured(m.view.results)
      ? {
          ..._computeScanMetrics(m.view),
          scannedAt: m.latestScan.completedAt || null,
        }
      : null,
  }));

  // Workspace roll-up across every monitor's view (not just the most
  // recently scanned monitor). scannedAt keeps its old semantic: the newest
  // completedAt as of period end.
  const withScans = perMonitor.filter((m) => m.latestScan && m.view && m.view.results.length > 0 && _hasMeasured(m.view.results));
  let latest = null;
  if (withScans.length > 0) {
    const merged = _mergeLatestScans(withScans.map((m) => m.view));
    const scannedAt = withScans.reduce((max, m) => {
      const c = m.latestScan.completedAt;
      return c && (!max || c > max) ? c : max;
    }, null);
    latest = { ..._computeScanMetrics(merged), scannedAt };
  }

  // Phase 3 enrichment — absent (not empty) when no monitor has a scan,
  // so legacy rendering and old-snapshot comparisons stay unchanged.
  const enrichment = _trackerEnrichment(perMonitor);

  // Phase 4 trend: flat point list, monitor-attributed when multi. Every
  // point is a real scan; the baseline (pre-period anchor) sorts first by
  // date and is flagged so charts can style it distinctly.
  const multi = trackers.length > 1;
  const trendPoints = [];
  for (const m of perMonitor) {
    const monitorName = m.tracker.name || m.tracker.domain;
    const pts = [];
    // UX audit review (C2 parity): every point is the view at its scan (each
    // prompt's latest delivered answer by then, refreshes included), the
    // dashboard's carry-forward, and its score follows the dashboard's rule.
    const opts = {
      activeIds: m.activeIds, isHidden: m.isHidden, recordedIds: m.recordedIds,
      carryDesc: m.carryDesc && m.carryDesc.length > 0 ? m.carryDesc : null,
    };
    // A refresh-only monitor (allRuns): each run re-asks one prompt, so a
    // point is the view at that run (every prompt's latest answer so far),
    // never one prompt alone; its competitor totals merge the runs that hold
    // those answers.
    const carry = m.allRuns ? _carryForward() : (s) => s;
    const basePoint = m.baselineScan ? _scanTrendPoint(carry(m.baselineScan), opts) : null;
    if (basePoint) pts.push({ ...basePoint, baseline: true });
    for (const s of [...(m.trendScans || [])].reverse()) {
      const pt = _scanTrendPoint(carry(s), opts);
      if (pt) pts.push(pt);
    }
    for (const p of pts) trendPoints.push(multi ? { monitor: monitorName, ...p } : p);
  }
  trendPoints.sort(
    (a, b) => String(a.date || '').localeCompare(String(b.date || '')) ||
      String(a.monitor || '').localeCompare(String(b.monitor || ''))
  );

  // Phase 4 baseline roll-up: merged across monitors exactly like `latest`,
  // so deltas compare like with like.
  // Same prompt set and hidden-competitor rule as the trend points, so the
  // delta compares like with like.
  const withBaselines = perMonitor
    .map((m) => {
      if (!m.baselineScan) return null;
      // UX audit review (C2 parity): the view at the baseline scan (each
      // active prompt's latest delivered answer by then), as its trend point.
      const results = m.carryDesc && m.carryDesc.length > 0
        ? resultsAsOf(m.carryDesc, (pid) => !m.activeIds || m.activeIds.has(pid), m.baselineScan.completedAt || null).map((e) => e.result)
        : m.activeIds
          ? (m.baselineScan.results || []).filter((r) => m.activeIds.has(String(r.promptId)))
          : m.baselineScan.results || [];
      if (m.activeIds && results.length === 0) return null;
      // Google surfaces: same rule as the trend point, a baseline with no
      // measured answer (all errored / no AI answer) is no baseline, so the
      // delta never compares against a synthesized 0.
      if (!_hasMeasured(results)) return null;
      const competitorResults = (m.baselineScan.competitorResults || []).filter(
        (cr) => cr.isOwn || !m.isHidden || !m.isHidden(cr.name)
      );
      return { ...m, baselineScan: { ...m.baselineScan, results, competitorResults } };
    })
    .filter(Boolean);
  let baseline = null;
  if (withBaselines.length > 0) {
    const merged = _mergeLatestScans(withBaselines.map((m) => m.baselineScan));
    const scannedAt = withBaselines.reduce((max, m) => {
      const c = m.baselineScan.completedAt;
      return c && (!max || c > max) ? c : max;
    }, null);
    // Report Builder v2: per-engine counts at the baseline, so the builder
    // can say which engines name the client now and did not then. Review
    // #22: counted over each monitor's carry-forward view at its baseline
    // scan (not the raw scan, which may have asked only the due prompts), and
    // kept per engine only when it answered the same questions as now.
    // Absent when no engine compares; older snapshots lack it too, and the
    // builder then skips that rule.
    const engines = _comparableBaselineEngines(perMonitor.map((m) => m.view), perMonitor.map((m) => m.baseView));
    // Review pass (issue 11): what the change against this baseline may
    // compare when an engine or its method changed (null when none did).
    const comparison = _baselineEngineComparison(withBaselines);
    baseline = {
      ..._computeScanMetrics(merged), scannedAt, ...(engines ? { engines } : {}),
      ...(comparison ? { comparison } : {}),
    };
  }

  return {
    monitors: trackers.length,
    scansInPeriod: perMonitor.reduce((s, m) => s + (m.scansInPeriod || 0), 0),
    latest,
    monitorsDetail,
    ...(baseline ? { baseline } : {}),
    ...(trendPoints.length > 0 ? { trend: trendPoints } : {}),
    ...(enrichment || {}),
  };
}

// ─── Search Console (Sites fix: W5, W6, W7, L11, D4) ────────────

const GSC_SITE_FIELDS = '_id url gscPropertyId gscPropertyType locked snapshotStats';
// W5: a fallback snapshot counts for a period only when it was taken inside
// the period or within this many days after it ends.
const GSC_SNAPSHOT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** The workspace's sites, read once per report. */
async function _loadGscSites(workspaceId) {
  const sites = await Site.find({ workspaceId }).select(GSC_SITE_FIELDS).lean();
  return Array.isArray(sites) ? sites : [];
}

/**
 * The period rows a report may add up.
 * L11: after a Switch account a locked site stops syncing and its month row
 * freezes; adding it to the other sites' full month skews the totals and
 * the "data through" date. A locked site's row is left out when it covers
 * fewer days than the rows of the sites that still sync. A row it finished
 * before the lock (an older month) stays. When every site is locked (a full
 * disconnect) all rows froze on the same day, so they stay.
 * W7: a property another kept site already covers (sc-domain:x.com and
 * https://www.x.com/) holds the same traffic, so only the wider one counts.
 * Rows whose site is unknown (no siteId match) are kept as before.
 */
function _usableGscRows(rows, sites) {
  const list = rows || [];
  const byId = new Map((sites || []).filter((s) => s && s._id).map((s) => [String(s._id), s]));
  const siteOf = (r) => (r && r.siteId ? byId.get(String(r.siteId)) || null : null);
  const live = (r) => !siteOf(r)?.locked;
  const liveEnd = list.filter(live).reduce((max, r) => (r.rangeEnd && (!max || r.rangeEnd > max) ? r.rangeEnd : max), null);
  let kept = liveEnd
    ? list.filter((r) => live(r) || !r.rangeEnd || r.rangeEnd >= liveEnd)
    : list;
  const covered = siteResolver.coveredSiteIds(kept.map(siteOf).filter(Boolean));
  if (covered.size > 0) kept = kept.filter((r) => !(r.siteId && covered.has(String(r.siteId))));
  return kept;
}

async function _loadGscRows(workspaceId, period, sites) {
  const rows = await GscPeriodStat.find({ workspaceId, period }).lean();
  return _usableGscRows(rows, sites);
}

/** W7: CTR from the summed totals, position weighted by impressions. */
function _weightedGscRatios(items) {
  const clicks = items.reduce((s, x) => s + (x.clicks || 0), 0);
  const impressions = items.reduce((s, x) => s + (x.impressions || 0), 0);
  if (impressions <= 0) return { avgCtr: 0, avgPosition: 0 };
  const posWeighted = items.reduce((s, x) => s + (x.position || 0) * (x.impressions || 0), 0);
  return {
    avgCtr: Math.round((clicks / impressions) * 100 * 100) / 100,
    avgPosition: Math.round((posWeighted / impressions) * 10) / 10,
  };
}

/**
 * W6: why a report has no Search Console numbers, so the page can say so
 * instead of always "not connected". One of: 'no_site', 'not_connected',
 * 'needs_reconnect', 'storage_off', 'site_locked', 'not_synced'.
 */
async function _gscMissingReason(workspace, sites) {
  const gscSites = (sites || []).filter((s) => s && s.gscPropertyId);
  if (gscSites.length === 0) return 'no_site';
  const orgId = workspace && workspace.organizationId;
  const conn = orgId
    ? await GscConnection.findOne({ organizationId: orgId }).select('refreshToken persistData needsReconnect').lean()
    : null;
  if (!siteResolver.isGscConnected(conn)) return 'not_connected';
  if (conn.needsReconnect) return 'needs_reconnect';
  if (conn.persistData === false) return 'storage_off';
  if (gscSites.every((s) => s.locked)) return 'site_locked';
  return 'not_synced';
}

/**
 * One month's Search Console totals from its rows, one row per site:
 * clicks and impressions summed; CTR and position weighted by impressions
 * (W7, _weightedGscRatios); dataThrough the date through which EVERY
 * site's numbers are complete (min rangeEnd, null when no row has one).
 * The headline and gsc.history both reduce through here, so a month reads
 * the same in both. `rows` is never empty.
 */
function _reduceGscRows(rows) {
  const total = (field) => rows.reduce((s, r) => s + (r[field] || 0), 0);
  // A site with no impressions weighs nothing, so its 0 row never pulls the
  // averages down; no impressions at all keeps the "no data" value 0.
  const { avgCtr, avgPosition } = _weightedGscRatios(rows);
  return {
    sites: rows.length,
    clicks: total('clicks'),
    impressions: total('impressions'),
    ctr: avgCtr,
    position: avgPosition,
    dataThrough: rows.reduce((min, r) => {
      const e = r.rangeEnd;
      return e && (!min || e < min) ? e : min;
    }, null),
  };
}

async function _aggregateGsc(workspaceId, period, { sites } = {}) {
  const siteList = sites || (await _loadGscSites(workspaceId));
  // Phase 2: prefer the persisted per-calendar-month rows (written by the
  // GSC sync and the daily cron sweep) — the NAMED month's real numbers,
  // stable across regenerations.
  const rows = await _loadGscRows(workspaceId, period, siteList);
  if (rows.length > 0) {
    // Coverage (dataThrough) lets the UI label an in-progress month
    // honestly ("data through Aug 28") instead of implying a full month.
    const month = _reduceGscRows(rows);
    const updatedAt = rows.reduce((latest, r) => {
      const u = r.updatedAt;
      return u && (!latest || u > latest) ? u : latest;
    }, null);
    // Merged top queries across sites, by clicks. Display-safe scalars only.
    const topQueries = rows
      .flatMap((r) => r.topQueries || [])
      .sort((a, b) => (b.clicks || 0) - (a.clicks || 0))
      .slice(0, 10)
      .map((q) => ({
        query: q.query,
        clicks: q.clicks || 0,
        impressions: q.impressions || 0,
        ctr: q.ctr || 0,
        position: q.position || 0,
      }));
    return {
      sites: month.sites,
      clicks: month.clicks,
      impressions: month.impressions,
      avgCtr: month.ctr,
      avgPosition: month.position,
      // avgCtr / avgPosition are weighted by impressions (_reduceGscRows).
      // Older reports averaged every site; gsc.history reads this marker to
      // tell the two apart.
      ratesWeighted: true,
      updatedAt,
      ...(month.dataThrough ? { dataThrough: month.dataThrough } : {}),
      ...(topQueries.length > 0 ? { topQueries } : {}),
    };
  }

  // Fallback: Site.snapshotStats is a trailing-28d-at-last-sync window —
  // NOT the report period's data. Flagged approximate so the UI can label
  // it honestly instead of presenting current numbers under a past month.
  // W5: only unlocked sites, and only a snapshot taken inside the period or
  // up to 7 days after it; a months-old snapshot from a disconnected or
  // switched-away site never shows under a later month. The sync date is
  // returned (updatedAt, plus the snapshot's own range when it has one).
  const bounds = periodBounds(period);
  const freshUntil = new Date(bounds.end.getTime() + GSC_SNAPSHOT_GRACE_MS);
  const inWindow = (s) => {
    const u = s.snapshotStats && s.snapshotStats.updatedAt ? new Date(s.snapshotStats.updatedAt) : null;
    return !!u && !Number.isNaN(u.getTime()) && u >= bounds.start && u < freshUntil;
  };
  let withStats = siteList.filter((s) => s && s.snapshotStats && !s.locked && inWindow(s));
  const covered = siteResolver.coveredSiteIds(withStats);
  if (covered.size > 0) withStats = withStats.filter((s) => !(s._id && covered.has(String(s._id))));
  if (withStats.length === 0) return null; // no local GSC data → gsc: null

  const stats = withStats.map((x) => x.snapshotStats);
  const clicks = stats.reduce((s, x) => s + (x.clicks || 0), 0);
  const impressions = stats.reduce((s, x) => s + (x.impressions || 0), 0);
  const { avgCtr, avgPosition } = _weightedGscRatios(stats);
  const updatedAt = stats.reduce((latest, x) => {
    const u = x.updatedAt;
    return u && (!latest || u > latest) ? u : latest;
  }, null);
  const range = stats.length === 1 && stats[0].range && stats[0].range.startDate && stats[0].range.endDate
    ? { startDate: stats[0].range.startDate, endDate: stats[0].range.endDate }
    : null;

  return {
    sites: withStats.length, clicks, impressions, avgCtr, avgPosition, updatedAt, approximate: true,
    ratesWeighted: true,
    ...(range ? { range } : {}),
  };
}

function _monthLength(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function _coveredDays(rows, period) {
  let days = _monthLength(period);
  for (const r of rows) {
    if (typeof r.rangeEnd === 'string' && r.rangeEnd.startsWith(`${period}-`)) {
      const d = Number(r.rangeEnd.slice(8, 10));
      if (Number.isFinite(d) && d < days) days = d;
    }
  }
  return days;
}

function _dailyDate(e) {
  if (!e || e.date == null) return '';
  if (typeof e.date === 'string') return e.date.slice(0, 10);
  const d = new Date(e.date);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function _leadingDaysTotals(rows, period, days) {
  const last = `${period}-${String(days).padStart(2, '0')}`;
  let clicks = 0;
  let impressions = 0;
  for (const r of rows) {
    for (const e of r.daily || []) {
      const date = _dailyDate(e);
      if (date.startsWith(`${period}-`) && date <= last) {
        clicks += e.clicks || 0;
        impressions += e.impressions || 0;
      }
    }
  }
  return { clicks, impressions };
}

/**
 * D4: month-over-month GSC change on like-for-like days. The report runs on
 * the 1st, when the closing month's rows end a few days early (GSC lag,
 * weekly sync), so summing raw rows showed fake drops. Full month vs full
 * month compares totals. Otherwise both months are cut to the same leading
 * days (1..N, N = the shorter coverage) using each row's `daily` array.
 * Legacy rows without `daily` cannot be cut: the delta is hidden with a note.
 * Returns { gsc, comparison } (gsc null when hidden).
 */
function _gscMonthComparison(curRows, period, prevRows, prevPeriod) {
  const d = (current, previous) => ({ current, previous, delta: current - previous });
  const sum = (rows, key) => rows.reduce((s, r) => s + (r[key] || 0), 0);
  const curDays = _coveredDays(curRows, period);
  const prevDays = _coveredDays(prevRows, prevPeriod);
  if (curDays === _monthLength(period) && prevDays === _monthLength(prevPeriod)) {
    return {
      gsc: {
        clicks: d(sum(curRows, 'clicks'), sum(prevRows, 'clicks')),
        impressions: d(sum(curRows, 'impressions'), sum(prevRows, 'impressions')),
      },
      comparison: { mode: 'full_month' },
    };
  }
  const days = Math.min(curDays, prevDays);
  const hasDaily = (rows) => rows.every((r) => Array.isArray(r.daily));
  if (days < 1 || !hasDaily(curRows) || !hasDaily(prevRows)) {
    return {
      gsc: null,
      comparison: {
        mode: 'hidden',
        reason: days < 1 ? 'no_overlap' : 'partial_month_no_daily',
        note: 'No change vs last month is shown, because one of the two months is not complete.',
      },
    };
  }
  const cur = _leadingDaysTotals(curRows, period, days);
  const prev = _leadingDaysTotals(prevRows, prevPeriod, days);
  return {
    gsc: { clicks: d(cur.clicks, prev.clicks), impressions: d(cur.impressions, prev.impressions) },
    comparison: {
      mode: 'like_for_like',
      days,
      note: `Change vs last month compares days 1 to ${days} of each month, because one of the two months is not complete.`,
    },
  };
}

/**
 * L11: the rows of the sites that have a usable row in BOTH months.
 * _usableGscRows drops a locked site's frozen row from the month it froze
 * in but keeps its complete earlier month, and a new site has no row last
 * month; comparing those sets showed false drops and gains. Rows without a
 * siteId (legacy) are matched as one unknown site. Returns
 * { curRows, prevRows, excluded } (excluded = sites left out).
 */
function _sharedSiteRows(curRows, prevRows) {
  const keyOf = (r) => (r && r.siteId ? String(r.siteId) : '');
  const curKeys = new Set((curRows || []).map(keyOf));
  const prevKeys = new Set((prevRows || []).map(keyOf));
  const shared = new Set([...curKeys].filter((k) => prevKeys.has(k)));
  const excluded = new Set([...curKeys, ...prevKeys].filter((k) => !shared.has(k))).size;
  return {
    curRows: (curRows || []).filter((r) => shared.has(keyOf(r))),
    prevRows: (prevRows || []).filter((r) => shared.has(keyOf(r))),
    excluded,
  };
}

// ─── Report builder: Search Console month by month (gsc.history) ───

const GSC_HISTORY_MONTHS = 12;
// One row per site per month: only what a point needs.
const GSC_HISTORY_FIELDS = 'siteId period clicks impressions ctr position rangeEnd';
// An earlier report's own month, for the months whose rows are gone or
// cover fewer sites than that report did. `sites` and the formula marker
// decide which months it fills and whether its CTR and position are used.
const GSC_REPORT_FIELDS =
  'period data.gsc.sites data.gsc.clicks data.gsc.impressions data.gsc.avgCtr data.gsc.avgPosition ' +
  'data.gsc.ratesWeighted data.gsc.dataThrough';

/** 'YYYY-MM' moved by n calendar months (n may be negative). */
function _shiftPeriod(period, n) {
  const [year, month] = period.split('-').map(Number);
  const index = year * 12 + (month - 1) + n;
  const y = Math.floor(index / 12);
  return `${String(y).padStart(4, '0')}-${String(index - y * 12 + 1).padStart(2, '0')}`;
}

/**
 * True when a month's data ends before its last day (the month is in
 * progress, or a site's sync lagged), or when its coverage is unknown.
 */
function _isPartialMonth(period, dataThrough) {
  if (typeof dataThrough !== 'string' || !dataThrough) return true;
  const [year, month] = period.split('-').map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return dataThrough < `${period}-${String(days).padStart(2, '0')}`;
}

function _gscHistoryPoint(period, { clicks, impressions, ctr, position, dataThrough }) {
  return {
    period,
    clicks,
    impressions,
    ctr,
    position,
    ...(_isPartialMonth(period, dataThrough) ? { partial: true } : {}),
  };
}

/**
 * A month's point from that month's own earlier report (`g` is its
 * data.gsc). Clicks and impressions are sums: the same under either
 * formula, always kept. CTR and position are kept only when the report
 * weighted them by impressions, like every point built from rows: it
 * carries ratesWeighted, or it had one site (the formulas agree there).
 * Otherwise they are null (no data), so one series never mixes the old
 * all-sites mean with the weighted one.
 */
function _storedGscPoint(period, g) {
  const sameRates = g.ratesWeighted === true || g.sites === 1;
  const rate = (v) => (sameRates && Number.isFinite(v) ? v : null);
  return _gscHistoryPoint(period, {
    clicks: g.clicks,
    impressions: g.impressions,
    ctr: rate(g.avgCtr),
    position: rate(g.avgPosition),
    dataThrough: g.dataThrough,
  });
}

/**
 * gsc.history: Search Console totals month by month, up to 12 months
 * ending at the report month, ascending. Called only for a headline built
 * from period rows (never the approximate fallback); `gsc` is that headline.
 *  - One read of the window's GscPeriodStat rows. Each month keeps the
 *    rows the headline would keep (_usableGscRows: locked and overlapping
 *    sites out, given the workspace's `sites`) and reduces them exactly like
 *    the headline (_reduceGscRows).
 *  - The report month's point IS the headline: the same numbers even when
 *    a sync lands between the two reads.
 *  - One read of the earlier months' own reports, when they were baked
 *    from period rows. A month's report is used when the month has no rows
 *    (they go when Search Console storage is switched off or a site is
 *    removed, and nothing rebuilds them), and when it counted more sites
 *    than the month has rows now: removing a site deletes its rows for
 *    every month, and a re-added site only gets the last two months back,
 *    so the rows left would undercount that month. Otherwise the rows win.
 *    A report point keeps CTR and position only when they use the same
 *    formula as the rows (_storedGscPoint), else they are null.
 *  - A month with neither is absent: a gap, never a zero.
 *  - partial: true marks a month whose data ends before its last day.
 * Returns null when there is nothing to chart.
 */
async function _aggregateGscHistory(workspaceId, period, gsc, { sites } = {}) {
  const first = _shiftPeriod(period, 1 - GSC_HISTORY_MONTHS);
  const rows = await GscPeriodStat.find(
    { workspaceId, period: { $gte: first, $lte: period } },
    GSC_HISTORY_FIELDS
  ).lean();
  const byMonth = new Map();
  for (const r of rows || []) {
    if (!r || typeof r.period !== 'string' || r.period < first || r.period > period) continue;
    if (!byMonth.has(r.period)) byMonth.set(r.period, []);
    byMonth.get(r.period).push(r);
  }
  // Same row rules as the headline, month by month.
  for (const [month, list] of byMonth) {
    const usable = _usableGscRows(list, sites || []);
    if (usable.length > 0) byMonth.set(month, usable);
    else byMonth.delete(month);
  }
  // The headline has just read the report month. A read that no longer
  // sees it raced a delete (storage switched off, a site removed): no
  // series is built from rows that are going away.
  if (!byMonth.has(period)) return null;

  // Every month of the window before the report month. Only reports baked
  // from period rows: the approximate fallback is not that month's data,
  // and reports made before 7 Aug 2026 stored the trailing 28 days with no
  // flag: they have no dataThrough, which only period rows set.
  const earlier = Array.from({ length: GSC_HISTORY_MONTHS - 1 }, (_, i) => _shiftPeriod(first, i));
  const reports = await ReportSnapshot.find(
    {
      workspaceId,
      period: { $in: earlier },
      'data.gsc.approximate': { $ne: true },
      'data.gsc.clicks': { $type: 'number' },
      'data.gsc.dataThrough': { $type: 'string' },
    },
    GSC_REPORT_FIELDS
  ).lean();
  const stored = new Map();
  for (const report of reports || []) {
    const g = report && report.data && report.data.gsc;
    if (!g || !earlier.includes(report.period) || stored.has(report.period)) continue;
    if (!Number.isFinite(g.clicks) || !Number.isFinite(g.impressions)) continue;
    stored.set(report.period, g);
  }

  const points = new Map();
  for (const month of earlier) {
    const monthRows = byMonth.get(month);
    const report = stored.get(month);
    // The month's own report counted more sites than the month has rows
    // now: some sites' rows are gone, and the report holds the full totals.
    const rowsUndercount = Boolean(
      monthRows && report && Number.isFinite(report.sites) && report.sites > monthRows.length
    );
    if (monthRows && !rowsUndercount) {
      points.set(month, _gscHistoryPoint(month, _reduceGscRows(monthRows)));
    } else if (report) {
      points.set(month, _storedGscPoint(month, report));
    }
  }
  points.set(
    period,
    _gscHistoryPoint(period, {
      clicks: gsc.clicks,
      impressions: gsc.impressions,
      ctr: gsc.avgCtr,
      position: gsc.avgPosition,
      dataThrough: gsc.dataThrough,
    })
  );

  const history = [...points.values()]
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
    .slice(-GSC_HISTORY_MONTHS);
  return history.length > 0 ? history : null;
}

/**
 * Top 3 open opportunities for "What's next" — ai_citation_gap before
 * gsc_striking (the report's thesis is AI visibility), highest
 * potentialClicks first within a source. Two bounded per-source queries,
 * DB-sorted — a single capped list could return an arbitrary window when
 * many rows are open, silently dropping every citation-gap row whenever
 * striking rows dominate it. Display-safe rows only; null when nothing is
 * open (section omitted). `perSource` gives up to `limit` rows of each
 * source, for the `deep` block of the full reports (reportDeep.js).
 */
async function _aggregateOpportunities(workspaceId, { sites = [], since = null, limit = 3, perSource = false } = {}) {
  const fetchTop = (source, extra = {}) =>
    Opportunity.find({ workspaceId, status: 'open', source, ...extra })
      .sort({ 'metrics.potentialClicks': -1, _id: 1 }) // _id: deterministic tiebreak
      .limit(limit)
      .select('source query page topQuery metrics')
      .lean();

  // W4: Search Console rows only when the last refresh saw them during or
  // after the report period, on a site that is still live (not locked, not
  // deleted). Rows that left the band are 'expired' by the refresh itself.
  // Rows written before W4 have no siteId and no lastSeenAt; they stay
  // listed while the workspace has a live site (siteId null = the
  // workspace's site) and when last written (updatedAt, which is at least
  // createdAt) during or after the period, until a refresh stamps them.
  const liveSiteIds = (sites || []).filter((s) => s && s._id && !s.locked).map((s) => s._id);
  const siteIn = liveSiteIds.length > 0 ? [...liveSiteIds, null] : [];
  const seenScope = since
    ? {
      $or: [
        { lastSeenAt: { $gte: since } },
        { lastSeenAt: null, $or: [{ updatedAt: { $gte: since } }, { createdAt: { $gte: since } }] },
      ],
    }
    : {};
  const strikingScope = { siteId: { $in: siteIn }, ...seenScope };

  const [gaps, striking] = await Promise.all([
    fetchTop('ai_citation_gap'),
    fetchTop('gsc_striking', strikingScope),
  ]);
  const rows = [...(gaps || []), ...(striking || [])];
  if (rows.length === 0) return null;

  return (perSource ? rows : rows.slice(0, limit)).map((o) => ({
    source: o.source,
    query: o.query || o.topQuery || '',
    page: o.page || '',
    potentialClicks: o.metrics?.potentialClicks ?? null,
  }));
}

/**
 * Headline deltas vs the previous period, baked at generate time so the
 * public page needs no second fetch. Each comparison exists only when BOTH
 * sides are real: tracker needs the pre-period baseline scan, GSC needs
 * period rows on both sides (the approximate fallback is never compared —
 * trailing-28d vs a real month would be a fabricated trend), content always
 * has a previous count, AI Visits needs every tracked site over every day
 * of both months. null when no comparison is possible at all.
 */
async function _computeDeltas(data, workspaceId, period, { sites } = {}) {
  const prevPeriod = previousPeriod(periodBounds(period).start);
  const prevBounds = periodBounds(prevPeriod);
  const d = (current, previous) => ({ current, previous, delta: current - previous });

  let tracker = null;
  let trackerComparison = null;
  const latest = data.tracker && data.tracker.latest;
  const baseline = data.tracker && data.tracker.baseline;
  if (latest && baseline) {
    const cmp = baseline.comparison;
    if (cmp && cmp.changed) {
      // Review pass (issue 11): an engine was added, removed or switched
      // between app and API since the baseline scan. The all-engine pairs
      // are not served (every renderer shows `tracker` as is); the change
      // over the engines both scans share goes in trackerComparison, or none
      // on a new baseline (no engine shared), the dashboard's rule.
      trackerComparison = _trackerComparisonOf(cmp, d);
    } else {
      tracker = {
        visibility: d(latest.visibility, baseline.visibility),
        mentionRate: d(latest.mentionRate, baseline.mentionRate),
        shareOfVoice: d(latest.shareOfVoice, baseline.shareOfVoice),
      };
    }
  }

  let gsc = null;
  let gscComparison = null;
  if (data.gsc && !data.gsc.approximate) {
    // Same row rules as the Search section (locked / overlapping sites out).
    const siteList = sites || (await _loadGscSites(workspaceId));
    const allPrevRows = await _loadGscRows(workspaceId, prevPeriod, siteList);
    if (allPrevRows.length > 0) {
      const allCurRows = await _loadGscRows(workspaceId, period, siteList);
      // L11: both months over ONE set of sites, so a site left out of one
      // month (locked, no row yet) is left out of the other too.
      const shared = _sharedSiteRows(allCurRows, allPrevRows);
      if (shared.curRows.length === 0) {
        gscComparison = {
          mode: 'hidden',
          reason: 'no_shared_sites',
          note: 'No change vs last month is shown, because no site has data for both months.',
        };
      } else {
        const cmp = _gscMonthComparison(shared.curRows, period, shared.prevRows, prevPeriod);
        gsc = cmp.gsc;
        // D4: the note says how the months were compared, or why not.
        if (cmp.comparison.mode !== 'full_month') gscComparison = cmp.comparison;
        if (shared.excluded > 0) {
          const sitesWord = shared.excluded === 1 ? '1 site was' : `${shared.excluded} sites were`;
          const note = `Change vs last month counts only sites with data for both months, so ${sitesWord} left out.`;
          gscComparison = gscComparison
            ? { ...gscComparison, excludedSites: shared.excluded, note: `${gscComparison.note} ${note}` }
            : { mode: cmp.comparison.mode, excludedSites: shared.excluded, note };
        }
      }
    }
  }

  let content = null;
  if (data.content) {
    const previousCreated = await Content.countDocuments({
      workspaceId,
      createdAt: { $gte: prevBounds.start, $lt: prevBounds.end },
    });
    content = { createdInPeriod: d(data.content.createdInPeriod, previousCreated) };
  }

  // AI Visits: compared only when every tracked site covered every day of
  // both months (a partial month, or a site added in between, would show a
  // fake rise or drop); otherwise the key is left out. Its own guard: a
  // failed read of last month drops only this comparison, never the others.
  let aiVisits = null;
  if (data.aiVisits) {
    try {
      const aiVisitReport = require('./aiVisitReportService');
      aiVisits = await aiVisitReport.comparePreviousMonth(workspaceId, data.aiVisits, period);
    } catch (err) {
      console.error('[reports] AI Visits comparison failed:', err.message);
      aiVisits = null;
    }
  }

  if (!tracker && !trackerComparison && !gsc && !content && !gscComparison && !aiVisits) return null;
  return {
    tracker, gsc, content, ...(gscComparison ? { gscComparison } : {}), ...(aiVisits ? { aiVisits } : {}),
    ...(trackerComparison ? { trackerComparison } : {}),
  };
}

/**
 * Review pass (issue 11): deltas.trackerComparison from the baseline's
 * engine comparison (_baselineEngineComparison). `d` makes a
 * { current, previous, delta } pair.
 *  - mode 'shared_engines': visibility / mentionRate / shareOfVoice pairs
 *    over the engines both scans share (`engines`), with the note;
 *  - mode 'new_baseline': no engine shared, no pairs, the note says why.
 * `reason` is 'engines_changed' or 'method_changed'; `excluded` lists
 * { id, reason: 'added' | 'removed' | 'method_changed', from?, to? }.
 */
function _trackerComparisonOf(cmp, d) {
  const engines = Array.isArray(cmp.engines) ? cmp.engines : [];
  const excluded = Array.isArray(cmp.excluded) ? cmp.excluded : [];
  const reason = cmp.baselineReason === 'method_changed' ? 'method_changed' : 'engines_changed';
  const base = { reason, engines, excluded };
  if (cmp.newBaseline || !cmp.now || !cmp.then || engines.length === 0) {
    return {
      mode: 'new_baseline',
      ...base,
      note: reason === 'method_changed'
        ? 'No AI visibility change vs the prior scan is shown, because the way the AI engines are asked changed (app or API).'
        : 'No AI visibility change vs the prior scan is shown, because the AI engines checked changed.',
    };
  }
  return {
    mode: 'shared_engines',
    ...base,
    note: `Change vs the prior scan counts only the AI engines checked the same way both times: ${_joinEngines(engines, 'and')}.`,
    visibility: d(cmp.now.visibility, cmp.then.visibility),
    mentionRate: d(cmp.now.mentionRate, cmp.then.mentionRate),
    shareOfVoice: d(cmp.now.shareOfVoice, cmp.then.shareOfVoice),
  };
}

// ─── Google Analytics 4 and Bing (crq M13) ──────────────────────
//
// data.ga4 / data.bing (contract: crq/SPEC-M.md):
//   null  no site of the workspace is linked (Sites page links);
//   { status, ... }  status 'ok' | 'not_connected' | 'no_property' |
//         'needs_reconnect' | 'error'. A number is null unless the provider
//         answered for it: never a 0 that was not measured.
// Read when the report is generated: the month (cut at yesterday, UTC, while
// it is in progress: dataThrough) and the whole previous month (previous).
// One GA4 property and one Bing site per workspace: the link of the
// workspace's oldest site that has one (Site _id order), so every regenerate
// reads the same one. A link made under another org (a moved workspace)
// does not count, like on the Sites page.

const ANALYTICS_DAY_MS = 24 * 60 * 60 * 1000;
const GA4_MONTH_METRICS = ['sessions', 'totalUsers', 'keyEvents', 'totalRevenue'];
const GA4_STATUS_BY_CODE = {
  GA4_NOT_CONNECTED: 'not_connected',
  GA4_REVOKED: 'needs_reconnect',
  GA4_PROPERTY_FORBIDDEN: 'no_property',
  GA4_NOT_LINKED: 'no_property',
};
const BING_STATUS_BY_CODE = {
  BING_NOT_CONNECTED: 'not_connected',
  BING_INVALID_KEY: 'needs_reconnect',
  BING_REVOKED: 'needs_reconnect',
  BING_SITE_NOT_VERIFIED: 'no_property',
  BING_NOT_LINKED: 'no_property',
};

// Test seam: tests replace members, the app never does. `connected` keeps
// unit tests that stub models without a database from waiting on mongoose's
// command buffer (no database: no GA4 or Bing block at all).
const analyticsDeps = {
  connected: () => mongoose.connection.readyState === 1,
  now: () => new Date(),
  timeoutMs: 10 * 1000,
  /**
   * ga4Service.runReport for each body (one auth context): the Sites page's
   * quota block, low-quota log and coded errors (a revoked grant is flagged
   * needs_reconnect there). Returns the response data.
   */
  async ga4Reports(orgId, propertyId, bodies) {
    const ga4Service = require('./ga4Service');
    const ctx = await ga4Service.getAuthContext(orgId);
    return Promise.all(bodies.map((body) => ga4Service.runReport(ctx, propertyId, body, { timeout: analyticsDeps.timeoutMs })));
  },
  // Errors from ga4Service are already coded; classify passes them through
  // and codes anything else (GA4_UPSTREAM).
  ga4ErrorCode: (err) => require('./ga4Service').classifyGa4Error(err),
  /** Bing's daily traffic for its last 12 months (bingService caches it 10 min). */
  bingOverview: (orgId, bingSiteUrl) => require('./bingService').getOverview(orgId, bingSiteUrl, '12m'),
};

// A provider that does not answer in time (analyticsDeps.timeoutMs) is an
// 'error' block, never a report that hangs (googleapis sets no timeout).
function _withTimeout(promise, ms = analyticsDeps.timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'TIMEOUT' })), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let analyticsSkipWarned = false;

/** First and last day of a 'YYYY-MM' month as 'YYYY-MM-DD'. */
function _monthDays(period) {
  return { start: `${period}-01`, end: `${period}-${String(_monthLength(period)).padStart(2, '0')}` };
}

function _yesterdayUtc(now) {
  return new Date(now.getTime() - ANALYTICS_DAY_MS).toISOString().slice(0, 10);
}

/** The link of the workspace's oldest linked site (same org), or null. */
async function _analyticsLink(Model, workspace, sites) {
  const orgId = workspace && workspace.organizationId;
  const ids = (sites || []).filter((s) => s && s._id).map((s) => s._id);
  if (!orgId || ids.length === 0) return null;
  const links = await Model.find({ siteId: { $in: ids }, organizationId: orgId }).lean();
  if (!Array.isArray(links) || links.length === 0) return null;
  return links.sort((a, b) => String(a.siteId).localeCompare(String(b.siteId)))[0];
}

function _rounded(v, digits = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

async function _aggregateGa4(workspace, period, sites) {
  const link = await _analyticsLink(Ga4SiteLink, workspace, sites);
  if (!link) return null;
  const block = {
    status: 'ok',
    propertyName: link.displayName || null,
    sessions: null,
    users: null,
    keyEvents: null,
    revenue: null,
    currency: null,
    aiSessions: null,
    dataThrough: null,
    previous: null,
  };
  const cur = _monthDays(period);
  const prev = _monthDays(_shiftPeriod(period, -1));
  const now = analyticsDeps.now();
  const yesterday = _yesterdayUtc(now);
  // GA4 processes a day for 24 to 48 hours: the month in progress counts
  // through 2 days ago (UTC), so a fresh month says how far its data goes.
  const lastSettled = _yesterdayUtc(new Date(now.getTime() - ANALYTICS_DAY_MS));
  const curEnd = cur.end < lastSettled ? cur.end : lastSettled;
  const ranges = [];
  if (curEnd >= cur.start) ranges.push({ startDate: cur.start, endDate: curEnd, name: 'current' });
  if (prev.end <= yesterday) ranges.push({ startDate: prev.start, endDate: prev.end, name: 'previous' });
  if (ranges.length === 0) return block;

  let totalsRes;
  let aiRes;
  try {
    [totalsRes, aiRes] = await _withTimeout(analyticsDeps.ga4Reports(String(workspace.organizationId), link.propertyId, [
      { dateRanges: ranges, metrics: GA4_MONTH_METRICS.map((name) => ({ name })) },
      // AI-assistant referrals: the Sites page's filter (a lower bound).
      {
        dateRanges: ranges,
        metrics: [{ name: 'sessions' }],
        dimensionFilter: require('./aiReferrers').ga4AiFilterExpression(),
      },
    ]));
  } catch (err) {
    const code = err && err.code === 'TIMEOUT' ? 'TIMEOUT' : analyticsDeps.ga4ErrorCode(err);
    console.warn(`[reports] GA4 read failed (${code}) for workspace ${workspace._id}`);
    block.status = GA4_STATUS_BY_CODE[code] || 'error';
    return block;
  }

  const { parseRows } = require('./ga4Service');
  const asked = (name) => ranges.some((r) => r.name === name);
  // One date range comes back without a dateRange column.
  const rowOf = (res, name) => {
    const rows = parseRows(res);
    if (ranges.length === 1) return ranges[0].name === name ? rows[0] || null : null;
    return rows.find((r) => r.dateRange === name) || null;
  };
  const numbers = (name) => {
    const t = rowOf(totalsRes, name) || {};
    const a = rowOf(aiRes, name) || {};
    return {
      sessions: _rounded(t.sessions),
      users: _rounded(t.totalUsers),
      keyEvents: _rounded(t.keyEvents, 2),
      revenue: _rounded(t.totalRevenue, 2),
      aiSessions: _rounded(a.sessions),
    };
  };
  // Like the Sites page: the month asked for reads 0 when GA4 has no row;
  // a previous month without a row has no comparison.
  const current = asked('current') ? numbers('current') : null;
  const previous = asked('previous') && rowOf(totalsRes, 'previous') ? numbers('previous') : null;
  if (current) {
    Object.assign(block, current);
    block.dataThrough = curEnd;
  }
  block.previous = previous;
  // A property that tracks no revenue reads "no data", not 0.
  const hasRevenue = [current && current.revenue, previous && previous.revenue].some((v) => typeof v === 'number' && v !== 0);
  if (!hasRevenue) {
    block.revenue = null;
    if (block.previous) block.previous.revenue = null;
  }
  const currency = (totalsRes && totalsRes.metadata && totalsRes.metadata.currencyCode)
    || (aiRes && aiRes.metadata && aiRes.metadata.currencyCode);
  block.currency = typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : null;
  return block;
}

// bingService.buildOverview's stale note: "Bing's latest data is from YYYY-MM-DD, ..."
// (a test runs the real buildOverview so a copy change is caught).
const BING_LATEST_RE = /latest data is from (\d{4}-\d{2}-\d{2})/;

async function _aggregateBing(workspace, period, sites) {
  const link = await _analyticsLink(BingSiteLink, workspace, sites);
  if (!link) return null;
  const block = { status: 'ok', clicks: null, impressions: null, dataThrough: null, previous: null };
  let overview;
  try {
    overview = await _withTimeout(analyticsDeps.bingOverview(String(workspace.organizationId), link.bingSiteUrl));
  } catch (err) {
    const code = (err && err.code) || 'BING_UPSTREAM';
    console.warn(`[reports] Bing read failed (${code}) for workspace ${workspace._id}`);
    block.status = BING_STATUS_BY_CODE[code] || 'error';
    return block;
  }
  const ts = overview && overview.timeSeries;
  const dates = ts && Array.isArray(ts.dates) ? ts.dates : [];
  if (dates.length === 0) return block; // Bing has no data for the site yet
  const clicks = Array.isArray(ts.clicks) ? ts.clicks : [];
  const impressions = Array.isArray(ts.impressions) ? ts.impressions : [];
  // Bing's last data day: the window's end, unless bingService.buildOverview
  // said Bing's latest data is from an earlier day (its stale note; a note
  // about a short history does not move the end).
  let latest = (overview.range && overview.range.endDate) || dates[dates.length - 1];
  const stale = typeof overview.note === 'string' ? BING_LATEST_RE.exec(overview.note) : null;
  if (stale && stale[1] < latest) latest = stale[1];
  if (!latest) return block;
  const first = dates[0];
  const sum = (from, to) => {
    let c = 0;
    let im = 0;
    dates.forEach((d, i) => {
      if (d >= from && d <= to) {
        c += Number(clicks[i]) || 0;
        im += Number(impressions[i]) || 0;
      }
    });
    return { clicks: c, impressions: im };
  };
  // A month counts only when Bing's data covers its first day (and, for the
  // previous month, its last day too): a part of a month is never shown as
  // the month.
  const cur = _monthDays(period);
  if (first <= cur.start && latest >= cur.start) {
    const through = cur.end < latest ? cur.end : latest;
    Object.assign(block, sum(cur.start, through));
    block.dataThrough = through;
  }
  const prev = _monthDays(_shiftPeriod(period, -1));
  if (first <= prev.start && latest >= prev.end) block.previous = sum(prev.start, prev.end);
  return block;
}

/** A source that threw before its provider was asked: status error, no numbers. */
function _analyticsErrorBlock(kind) {
  return kind === 'ga4'
    ? {
      status: 'error', propertyName: null, sessions: null, users: null, keyEvents: null, revenue: null,
      currency: null, aiSessions: null, dataThrough: null, previous: null,
    }
    : { status: 'error', clicks: null, impressions: null, dataThrough: null, previous: null };
}

// ─── Manual values (crq M13) ────────────────────────────────────
//
// Leads and revenue the agency types in for a month: a fact of the month,
// shared by every report of the workspace (data.manual on the month's
// snapshot). data.manualPrevious is the month before's values, filled when
// the month is generated and refreshed when the month before is saved.

const MANUAL_CURRENCIES = ['USD', 'EUR', 'GBP', 'THB', 'AUD', 'CAD', 'SGD', 'JPY', 'INR'];
const MANUAL_DEFAULT_CURRENCY = 'USD';
const MANUAL_VALUE_MAX = 1e12;

/** A valid typed-in value (-0 reads 0), or null. Leads are whole numbers. */
function _manualNumber(v, { integer = false } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MANUAL_VALUE_MAX) return null;
  if (integer && !Number.isInteger(v)) return null;
  return v === 0 ? 0 : v;
}

function _isoOrNull(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** A stored data.manual read whole: { leads, revenue, currency, updatedAt }. */
function _manualValues(m) {
  const src = m && typeof m === 'object' ? m : {};
  return {
    leads: _manualNumber(src.leads, { integer: true }),
    revenue: _manualNumber(src.revenue),
    currency: MANUAL_CURRENCIES.includes(src.currency) ? src.currency : MANUAL_DEFAULT_CURRENCY,
    updatedAt: _isoOrNull(src.updatedAt),
  };
}

/** The next month's manualPrevious from a month's data.manual; null when it holds no value. */
function _manualPreviousOf(manual) {
  if (!manual || typeof manual !== 'object') return null;
  const v = _manualValues(manual);
  if (v.leads === null && v.revenue === null) return null;
  return { leads: v.leads, revenue: v.revenue, currency: v.currency };
}

function _manualError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'invalid_manual_value';
  return err;
}

const _has = (o, k) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;

/**
 * The body of PUT .../manual-values: { leads?, revenue?, currency? }. A
 * number from 0 to 1e12, or null to clear; currency one of
 * MANUAL_CURRENCIES. At least one of them. Other keys are ignored. Throws a
 * 400 invalid_manual_value error.
 */
function parseManualValues(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw _manualError('Send leads, revenue or currency.');
  }
  const out = {};
  for (const key of ['leads', 'revenue']) {
    if (!_has(body, key)) continue;
    const v = body[key];
    if (v === null) {
      out[key] = null;
      continue;
    }
    const n = _manualNumber(v, { integer: key === 'leads' });
    if (n === null) {
      throw _manualError(key === 'leads'
        ? 'Leads must be a whole number from 0 to 1,000,000,000,000.'
        : 'Revenue must be a number from 0 to 1,000,000,000,000.');
    }
    out[key] = n;
  }
  if (_has(body, 'currency')) {
    if (!MANUAL_CURRENCIES.includes(body.currency)) {
      throw _manualError(`Currency must be one of ${MANUAL_CURRENCIES.join(', ')}.`);
    }
    out.currency = body.currency;
  }
  if (Object.keys(out).length === 0) throw _manualError('Send leads, revenue or currency.');
  return out;
}

/**
 * Save a month's manual values (crq M13). Sets only the fields sent (one
 * $set per field, so two saves of different fields both land) and never
 * re-aggregates. Refreshes the next month's manualPrevious when that
 * snapshot exists. Returns the updated snapshot; throws 400 (bad period or
 * value) or 404 report_not_found (no snapshot for the month).
 */
async function saveManualValues(workspaceId, period, body, { now = new Date() } = {}) {
  if (!isValidPeriod(period)) {
    const err = new Error('Invalid period: expected YYYY-MM');
    err.status = 400;
    err.code = 'invalid_period';
    throw err;
  }
  const values = parseManualValues(body);
  const $set = { 'data.manual.updatedAt': now };
  for (const [key, value] of Object.entries(values)) $set[`data.manual.${key}`] = value;
  const updated = await ReportSnapshot.findOneAndUpdate({ workspaceId, period }, { $set }, { new: true });
  if (!updated) {
    const err = new Error('No report for this month. Generate it first.');
    err.status = 404;
    err.code = 'report_not_found';
    throw err;
  }
  const forNext = _manualPreviousOf(updated.data && updated.data.manual);
  try {
    await ReportSnapshot.updateOne(
      { workspaceId, period: _shiftPeriod(period, 1) },
      forNext ? { $set: { 'data.manualPrevious': forNext } } : { $unset: { 'data.manualPrevious': '' } }
    );
  } catch (err) {
    // The save itself landed; the next month picks it up on its next generate.
    console.warn(`[reports] manualPrevious refresh failed for ${period}:`, err.message);
  }
  return updated;
}

// ─── Snapshot generation ────────────────────────────────────────
//
// Dec 19 (N1): generateSnapshot and previewSnapshotData share every step
// before the write: _reportWorkspace (period check, workspace),
// _aggregateSnapshotData (the sources, deltas, GA4 / Bing, manualPrevious)
// and _mergeCarriedValues (the month's own stored commentary, manual values
// and kept GA4 / Bing numbers). Only generate writes, so a preview is the
// data a generate would store at that moment.

/** Throws 400 invalid_period unless `period` is a YYYY-MM month. */
function _assertReportPeriod(period) {
  if (!isValidPeriod(period)) {
    const err = new Error('Invalid period: expected YYYY-MM');
    err.status = 400;
    err.code = 'invalid_period';
    throw err;
  }
}

/** The workspace a report is built for. Throws 400 invalid_period or 404. */
async function _reportWorkspace(workspaceId, period) {
  _assertReportPeriod(period);

  const workspace = await Workspace.findById(workspaceId).select('name organizationId').lean();
  if (!workspace) {
    const err = new Error('Workspace not found');
    err.status = 404;
    throw err;
  }
  return workspace;
}

/**
 * Everything a generate computes before it writes, reads only: each source,
 * the deltas, GA4 and Bing, and the month before's manual values
 * (manualPrevious). The month's own stored values are merged after this
 * (_mergeCarriedValues), because generate reads them just before its write.
 * Returns { data, freshAnalytics } (the GA4 / Bing blocks as read now).
 */
async function _aggregateSnapshotData(workspaceId, period, workspace) {
  const bounds = periodBounds(period);
  const data = {
    workspaceName: workspace.name || 'Workspace',
    content: null,
    tracker: null,
    gsc: null,
    outcomes: null,
  };
  // Each source is independent — one failing must not lose the others.
  const failed = new Map(); // source -> its error

  // First what the other parts read, together: articles, tracker and Search
  // Console (its own steps in a row).
  const [content, tracker, search] = await Promise.all([
    _orFailed('content', failed, () => _aggregateContent(workspaceId, bounds)),
    _orFailed('tracker', failed, () => _aggregateTracker(workspaceId, bounds)),
    _snapshotSearch(workspaceId, period, workspace, failed),
  ]);
  data.content = content;
  data.tracker = tracker;
  data.reportTitle = reportTitleFor(data.workspaceName, data.tracker);
  data.gsc = search.gsc;
  if (search.reason !== undefined) data.gscReason = search.reason;
  const gscSites = search.sites;
  const sitesAgain = async () => gscSites || (await _loadGscSites(workspaceId));

  // Then everything else, together.
  const connected = analyticsDeps.connected();
  if (!connected && !analyticsSkipWarned) {
    analyticsSkipWarned = true;
    console.warn('[reports] Mongo is not connected: GA4 and Bing are left out of report snapshots');
  }
  // crq M13: GA4 and Bing for the month. A failure is the block's status
  // (null numbers), never a failed snapshot.
  const analytics = async (kind, aggregate) => {
    if (!connected) return undefined;
    try {
      return await aggregate({ ...workspace, _id: workspaceId }, period, await sitesAgain());
    } catch (err) {
      console.warn(`[reports] ${kind} source failed for workspace ${workspaceId}:`, err.message);
      return _analyticsErrorBlock(kind);
    }
  };
  const [visits, outcomes, opportunities, ga4, bing, built, manualPrevious] = await Promise.all([
    // AI Visits, and after them the deltas: those read the sections above
    // (tracker.latest/baseline, gsc, content, AI Visits) and only query for
    // the previous-period counterparts.
    _snapshotVisits(workspaceId, period, bounds, failed).then(async (aiVisits) => {
      // Phase 4: headline deltas vs the previous period.
      const deltas = await _orFailed('deltas', failed, () => _computeDeltas(
        { ...data, ...aiVisits }, workspaceId, period, { sites: gscSites || undefined },
      ));
      return { aiVisits, deltas };
    }),
    // Rec 14: per-content before/after deltas for contents with ≥2 outcome
    // snapshots ≥14 days apart (namespace require so tests can stub it).
    _orFailed('outcomes', failed, async () => {
      const rows = await require('./outcomeService').getReportDeltas(workspaceId);
      return rows.length > 0 ? { deltas: rows } : null;
    }),
    // Phase 4: top open opportunities for "What's next" (AEO gaps first).
    // QA retest 3 (T11): SEO page rows only when this report has Search
    // Console data.
    _orFailed('opportunities', failed, async () => _reportOpportunities(
      await _aggregateOpportunities(workspaceId, { sites: await sitesAgain(), since: bounds.start }),
      data.gsc,
    )),
    analytics('ga4', _aggregateGa4),
    analytics('bing', _aggregateBing),
    // The extra block of the full reports (reportDeep.js). It stops after 15
    // seconds and never throws. No database (unit tests with stubbed models):
    // no block.
    connected ? _snapshotDeep(workspaceId, period, workspace, { sites: gscSites || [], gsc: data.gsc, tracker: data.tracker }) : null,
    _manualOfMonthBefore(workspaceId, period),
  ]);

  Object.assign(data, visits.aiVisits);
  data.outcomes = outcomes;
  data.opportunities = opportunities;
  data.deltas = visits.deltas;
  if (connected) {
    data.ga4 = ga4;
    data.bing = bing;
  }
  // crq review fix: a failed GA4 / Bing read is a builder-only source error
  // (the classic public page never shows these sources).
  for (const kind of ['ga4', 'bing']) {
    const block = data[kind];
    // Only a failed read ('error': 5xx, timeout, quota): not_connected,
    // no_property and needs_reconnect are states, not failures (the monthly
    // email would otherwise retry an empty month forever).
    if (block && typeof block === 'object' && block.status === 'error') failed.set(kind, block.status);
  }
  const deepFailed = built ? built.failed : [];
  if (built) data.deep = built.deep;
  if (deepFailed.length > 0) failed.set('deep', deepFailed.join(', ').slice(0, 200));
  if (manualPrevious) data.manualPrevious = manualPrevious;

  // In a fixed order, whichever source gave up first.
  const sourceErrors = SNAPSHOT_SOURCES.filter((s) => failed.has(s)).map((source) => ({ source, error: failed.get(source) }));
  if (sourceErrors.length > 0) data.sourceErrors = sourceErrors;
  return { data, freshAnalytics: { ga4: data.ga4, bing: data.bing, deepFailed } };
}

/** The sources of a snapshot in the order the report lists those that failed. */
const SNAPSHOT_SOURCES = [
  'content', 'tracker', 'gsc', 'gsc_history', 'aiVisits', 'outcomes', 'opportunities', 'deltas', 'ga4', 'bing', 'deep',
];

/** What `read` answers, or null with its error in `failed`. */
async function _orFailed(source, failed, read) {
  try {
    return await read();
  } catch (err) {
    failed.set(source, err.message);
    return null;
  }
}

/** Search Console of the month: { sites, gsc, reason }. No `reason` when there are numbers, or none could be read. */
async function _snapshotSearch(workspaceId, period, workspace, failed) {
  // The workspace's sites, read once for the GSC section, the deltas and
  // What's Next (null when the read failed: each reader retries on its own).
  const out = { sites: null, gsc: null };
  try {
    out.sites = await _loadGscSites(workspaceId);
    out.gsc = await _aggregateGsc(workspaceId, period, { sites: out.sites });
    // W6: say why there are no numbers (storage off, not synced yet, ...).
    if (!out.gsc) out.reason = await _gscMissingReason(workspace, out.sites);
  } catch (err) {
    failed.set('gsc', err.message);
  }
  // Report builder: Search Console month by month, on real period numbers
  // only (never the approximate fallback). Its own source: a failure here
  // keeps the headline numbers above.
  if (out.gsc && !out.gsc.approximate) {
    try {
      const history = await _aggregateGscHistory(workspaceId, period, out.gsc, { sites: out.sites || [] });
      if (history) out.gsc.history = history;
    } catch (err) {
      failed.set('gsc_history', err.message);
    }
  }
  return out;
}

/**
 * AI Visits: first-party AI crawler and AI referral counts, from the Mongo
 * rollups only, as { aiVisits, aiVisitsReason }. The key stays absent when the
 * workspace tracks no site; null plus aiVisitsReason when tracking covers no
 * day of the month (namespace require so tests can stub it).
 */
async function _snapshotVisits(workspaceId, period, bounds, failed) {
  try {
    const aiVisitReport = require('./aiVisitReportService');
    const aiVisits = await aiVisitReport.aggregateForReport(workspaceId, period, bounds);
    if (aiVisits === undefined) return {};
    if (aiVisits !== null) return { aiVisits };
    return { aiVisits, aiVisitsReason: await aiVisitReport.aiVisitsReason(workspaceId, period, bounds) };
  } catch (err) {
    failed.set('aiVisits', err.message);
    return { aiVisits: null };
  }
}

/** The deep block, { deep, failed }, or null when it could not be built. */
async function _snapshotDeep(workspaceId, period, workspace, sources) {
  try {
    return await require('./reportDeep').buildDeep({
      workspace: { ...workspace, _id: workspaceId }, period, sources, now: analyticsDeps.now(),
    });
  } catch (err) {
    console.warn(`[reports] deep block left out for workspace ${workspaceId}:`, err.message);
    return null;
  }
}

/** crq M13: the month before's manual values, for the comparison. */
async function _manualOfMonthBefore(workspaceId, period) {
  try {
    const before = await ReportSnapshot.findOne({ workspaceId, period: _shiftPeriod(period, -1) })
      .select('data.manual')
      .lean();
    return _manualPreviousOf(before?.data?.manual);
  } catch (err) {
    console.warn(`[reports] manualPrevious read failed for ${period}:`, err.message);
    return null;
  }
}

/** The month's stored values a generate carries forward (null: no snapshot yet). */
function _readCarriedValues(workspaceId, period) {
  return ReportSnapshot.findOne({ workspaceId, period })
    .select('data.commentary data.manual data.ga4 data.bing data.deep')
    .lean();
}

/**
 * Merge the month's stored values (`existing`, from _readCarriedValues)
 * into freshly aggregated data, in place. Returns the stored data.manual
 * as read (generate's compare-and-set value).
 *
 * Phase 5: a provided commentary wins; otherwise the existing snapshot's
 * text carries forward, so a full regenerate never wipes the human
 * narrative. Empty string explicitly clears. Carried-forward legacy text is
 * deliberately NOT re-validated: regeneration must never brick on old data.
 * crq M13: the stored manual values carry the same way.
 * crq review fix: a failed GA4 / Bing read (5xx, timeout, quota, revoked
 * grant, a month outside Bing's window) never replaces real numbers stored
 * by an earlier generate of the same month.
 */
function _mergeCarriedValues(data, freshAnalytics, existing, commentary) {
  const commentaryValue = commentary !== undefined ? commentary : existing?.data?.commentary;
  if (typeof commentaryValue === 'string' && commentaryValue.trim() !== '') {
    data.commentary = commentaryValue;
  } else {
    delete data.commentary;
  }
  const storedManual = existing?.data?.manual;
  if (storedManual && typeof storedManual === 'object') data.manual = storedManual;
  else delete data.manual;
  for (const kind of ['ga4', 'bing']) {
    const fresh = freshAnalytics[kind];
    const old = existing?.data?.[kind];
    data[kind] = fresh && typeof fresh === 'object' && !_analyticsHasNumbers(fresh) && _analyticsHasNumbers(old)
      ? old
      : fresh;
    if (data[kind] === undefined) delete data[kind];
  }
  // The same for each part of the full reports' block that failed this time.
  if (data.deep && freshAnalytics.deepFailed && freshAnalytics.deepFailed.length > 0) {
    require('./reportDeep').keepOlderParts(data.deep, freshAnalytics.deepFailed, existing?.data?.deep);
  }
  return storedManual;
}

/**
 * Build (or rebuild) the report for a workspace + period. Idempotent —
 * upserts the unique {workspaceId, period} row. Never throws for a failing
 * data source; only for invalid period / missing workspace.
 */
async function generateSnapshot(workspaceId, period, { commentary } = {}) {
  const workspace = await _reportWorkspace(workspaceId, period);

  if (commentary !== undefined) _validateCommentary(commentary);

  const { data, freshAnalytics } = await _aggregateSnapshotData(workspaceId, period, workspace);

  // The month's stored values are read JUST BEFORE the upsert, so a
  // commentary edit landing during the (multi-second) aggregation above
  // isn't stomped by a stale pre-read; the residual race window is one
  // event-loop tick. crq M13 (review fix): the upsert only lands while the
  // stored manual values are still what was read (compare-and-set on
  // data.manual); a save in between makes the upsert miss (duplicate key
  // on the unique month) and the read is redone.
  for (let attempt = 0; ; attempt += 1) {
    const existing = await _readCarriedValues(workspaceId, period);
    const storedManual = _mergeCarriedValues(data, freshAnalytics, existing, commentary);

    const filter = { workspaceId, period };
    if (existing) filter['data.manual'] = storedManual === undefined ? { $exists: false } : storedManual;
    try {
      return await ReportSnapshot.findOneAndUpdate(
        filter,
        {
          $set: {
            data,
            generatedAt: new Date(),
            organizationId: workspace.organizationId || null,
          },
          $setOnInsert: { workspaceId, period },
        },
        { new: true, upsert: true }
      );
    } catch (err) {
      if (err && err.code === 11000 && attempt < 3) continue;
      throw err;
    }
  }
}

/**
 * Dec 19 (N1): the month's report data exactly as generateSnapshot would
 * store it now (same aggregation and manualPrevious, the month's stored
 * commentary and manual values, the GA4 / Bing keep-old rule), written
 * nowhere: no snapshot is created or changed. The New report wizard shows
 * it for the chosen month before anything is generated. Throws 400
 * invalid_period or 404 like generate, and 429 preview_busy when the
 * workspace already has too many previews waiting (_previewGated).
 */
async function previewSnapshotData(workspaceId, period) {
  _assertReportPeriod(period);
  return _previewGated(String(workspaceId), period, async () => {
    const workspace = await _reportWorkspace(workspaceId, period);
    const { data, freshAnalytics } = await _aggregateSnapshotData(workspaceId, period, workspace);
    const existing = await _readCarriedValues(workspaceId, period);
    _mergeCarriedValues(data, freshAnalytics, existing, undefined);
    return data;
  });
}

// Dec 19 (N1 review P1): every preview reads GA4 live (two runReport calls
// at once), and stepping through the wizard's month list fires one preview
// per month. GA4 allows 10 requests at once per property, and going past
// that blocks the property for the whole organisation (ga4Service
// blockForQuota). The per-user rate limit counts requests per minute, not
// requests in flight, so this gate bounds them per workspace, in process:
// - at most PREVIEW_MAX_RUNNING previews run at once;
// - a month already running or waiting is shared, never built twice;
// - at most PREVIEW_MAX_WAITING wait. Past that the OLDEST waiting one is
//   turned away with 429 preview_busy, because the newest is the month the
//   user is looking at now.
const PREVIEW_MAX_RUNNING = 2;
const PREVIEW_MAX_WAITING = 2;
const PREVIEW_BUSY_RETRY_AFTER_S = 5;
/** workspace key -> { running, waiting: entry[], byPeriod: Map<period, entry> } */
const _previewGates = new Map();

function _previewBusyError() {
  const err = new Error('Too many previews at once. Try again in a moment.');
  err.status = 429;
  err.code = 'preview_busy';
  err.retryAfter = PREVIEW_BUSY_RETRY_AFTER_S;
  return err;
}

/** Run `build` for (key, period) under the preview gate. Resolves or rejects with its result. */
function _previewGated(key, period, build) {
  let gate = _previewGates.get(key);
  if (!gate) {
    gate = { running: 0, waiting: [], byPeriod: new Map() };
    _previewGates.set(key, gate);
  }
  const same = gate.byPeriod.get(period);
  if (same) return same.promise;

  const entry = { period, build };
  entry.promise = new Promise((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
  gate.byPeriod.set(period, entry);
  if (gate.running < PREVIEW_MAX_RUNNING) {
    _startPreview(key, gate, entry);
  } else {
    gate.waiting.push(entry);
    if (gate.waiting.length > PREVIEW_MAX_WAITING) {
      const dropped = gate.waiting.shift();
      gate.byPeriod.delete(dropped.period);
      dropped.reject(_previewBusyError());
    }
  }
  return entry.promise;
}

function _startPreview(key, gate, entry) {
  gate.running += 1;
  let run;
  try {
    run = Promise.resolve(entry.build());
  } catch (err) {
    run = Promise.reject(err);
  }
  run.then(entry.resolve, entry.reject).finally(() => {
    gate.running -= 1;
    if (gate.byPeriod.get(entry.period) === entry) gate.byPeriod.delete(entry.period);
    const next = gate.waiting.shift();
    if (next) _startPreview(key, gate, next);
    else if (gate.running === 0 && _previewGates.get(key) === gate) _previewGates.delete(key);
  });
}

/** An "ok" GA4 / Bing block with at least one real number (previous left out). */
function _analyticsHasNumbers(block) {
  if (!block || typeof block !== 'object' || block.status !== 'ok') return false;
  return ['sessions', 'users', 'keyEvents', 'revenue', 'aiSessions', 'clicks', 'impressions']
    .some((k) => typeof block[k] === 'number' && Number.isFinite(block[k]));
}

// Names a workspace gets when nobody chose one (models/Workspace.js default,
// organizationController / orgBootstrapService), plus generateSnapshot's
// own fallback.
const DEFAULT_WORKSPACE_NAMES = new Set(['my workspace', 'workspace']);

function _isDefaultWorkspaceName(name) {
  return typeof name === 'string' && DEFAULT_WORKSPACE_NAMES.has(name.trim().toLowerCase());
}

/**
 * One monitor's brand for the cover. QA retest 3 (T11): snapshots generated
 * before 7 Dec carry no `brandName`, so the brand comes from the domain's
 * label, spelled the way the monitor's own name spells it ("Pipedrive AI
 * Visibility" on pipedrive.com gives "Pipedrive"), else capitalised.
 */
function _monitorBrand(m) {
  if (!m || typeof m !== 'object') return '';
  if (typeof m.brandName === 'string' && m.brandName.trim()) return m.brandName.trim();
  const label = typeof m.domain === 'string' && m.domain.trim() ? extractBrand(m.domain.trim()) : '';
  const name = typeof m.name === 'string' ? m.name.trim() : '';
  if (label) {
    const at = name.toLowerCase().indexOf(label.toLowerCase());
    if (at !== -1) return name.slice(at, at + label.length);
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  return name;
}

/**
 * The report cover title (QA retest 2, N7; retest 3, T11). A client report
 * titled "My Workspace" tells the client nothing: while the workspace keeps
 * its default name, the cover names the monitored brand ("Pipedrive"), or
 * up to three brands ("Pipedrive and Monday"). A name the user chose always
 * wins. With no monitor (a report that is not AI-Tracker-led) the workspace
 * name stays.
 */
function reportTitleFor(workspaceName, tracker) {
  const name = typeof workspaceName === 'string' ? workspaceName.trim() : '';
  if (name && !_isDefaultWorkspaceName(name)) return name;
  const monitors = Array.isArray(tracker?.monitorsDetail) ? tracker.monitorsDetail : [];
  const brands = [];
  for (const m of monitors) {
    const brand = _monitorBrand(m);
    if (brand && !brands.some((b) => b.toLowerCase() === brand.toLowerCase() || isSameBrand(b, brand))) brands.push(brand);
  }
  if (brands.length === 1) return brands[0];
  if (brands.length === 2 || brands.length === 3) {
    return `${brands.slice(0, -1).join(', ')} and ${brands[brands.length - 1]}`;
  }
  return name || 'Workspace';
}

// ─── Read-time presentation (QA retest 3, T11) ───────────────────
//
// A snapshot is frozen at generate time, so one generated before a fix
// keeps the old output until someone refreshes it. Every read path (the
// in-app GET and generate replies via reportController._serialize, and the
// public link, the PDF and the monthly email link via resolvePublicReport)
// passes the stored data through presentReportData, which brings old
// snapshots in line without touching their numbers:
//   - the cover title: the monitored brand, never "My Workspace";
//   - What's Next: AI-visibility actions only. Snapshots from before 7 Dec
//     stored the dashboard's generic content-editor tips ("Use clear H2/H3
//     headings", "Add FAQ schema") for the weakest prompt. They are dropped
//     and rebuilt from the snapshot's own prompt rows;
//   - SEO page rows (Search Console striking distance) only when the report
//     carries Search Console data.

// Every action _aiVisibilityActions writes has this marker; the old
// generatePromptSuggestions tips never do.
const AI_ACTION_MARKER = 'Next step:';
const SEO_OPPORTUNITY_SOURCES = new Set(['gsc_striking', 'gsc_decay']);

function _isAiVisibilityAction(text) {
  return typeof text === 'string' && text.includes(AI_ACTION_MARKER);
}

// crq M12: the next steps stored before 17 Dec had no verb ("Next step: a
// page on x.com that answers this question, so AI answers can cite it.").
// Each pattern maps one old sentence to the words _aiVisibilityActions
// writes now; anything else is left as stored.
const OLD_ACTION_COPY = [
  [/Next step: a page that answers this question directly and compares /, 'Next step: publish a page that answers this question directly and compares '],
  [/Next step: a page that answers this question directly, so AI answers have a source that names (.+)\.$/, 'Next step: publish a page that answers this question directly. AI answers then have a source that names $1.'],
  [/Next step: a page on (.+?) that answers this question, so AI answers can cite it\.$/, 'Next step: publish a page on $1 that answers this question. AI answers can then cite it.'],
  [/Next step: open the page that answers this question with /, 'Next step: start the page that answers this question with '],
  // Wave 4: the rival sentence stored before 18 Dec followed a semicolon.
  [/”; (.+?) is named first there\. /, '”. $1 is named first there. '],
  [/”; (.+?) names (.+?) first\. Next step:/, '”. $1 names $2 first. Next step:'],
];

function _currentActionCopy(text) {
  if (typeof text !== 'string') return text;
  // Wave 4: every pattern applies (a stored sentence can need two of them).
  let out = text;
  for (const [re, to] of OLD_ACTION_COPY) out = out.replace(re, to);
  return out;
}

/**
 * AI-visibility actions rebuilt from a snapshot's stored prompt rows (the
 * answers are not in the snapshot, so no rival is named: tiers "absent",
 * "named by some engines only" and "named but never linked").
 */
function _actionsFromPromptRows(tracker) {
  const rows = Array.isArray(tracker?.promptsDetail?.rows) ? tracker.promptsDetail.rows : [];
  const monitors = Array.isArray(tracker?.monitorsDetail) ? tracker.monitorsDetail : [];
  const scored = [];
  for (const r of rows) {
    if (!r || typeof r.prompt !== 'string') continue;
    const m = (r.monitor && monitors.find((x) => x && x.name === r.monitor)) || (monitors.length === 1 ? monitors[0] : null);
    const ownBrand = m ? _monitorBrand(m) : '';
    if (!ownBrand) continue;
    const platforms = (Array.isArray(r.engines) ? r.engines : [])
      .filter((en) => en && typeof en.platformId === 'string')
      .map((en) => ({ platformId: en.platformId, mentioned: !!en.mentioned, cited: !!en.cited, brandRanking: [] }));
    if (platforms.length === 0) continue;
    scored.push({
      e: { prompt: r.prompt, ownBrand, domain: m.domain || null, isHidden: null, platforms },
      vis: typeof r.visibility === 'number' ? r.visibility : 0,
    });
  }
  return _aiVisibilityActions(scored);
}

/** Opportunity rows a report may show: SEO rows need Search Console data. */
function _reportOpportunities(rows, gsc) {
  if (!Array.isArray(rows)) return rows ?? null;
  const kept = gsc ? rows : rows.filter((o) => !(o && SEO_OPPORTUNITY_SOURCES.has(o.source)));
  return kept.length > 0 ? kept : null;
}

/**
 * The stored snapshot data as every surface shows it (see the note above).
 * Pure: returns a new object, never mutates the stored data.
 */
function presentReportData(data) {
  if (!data || typeof data !== 'object') return data;
  const out = { ...data };

  const baked = typeof data.reportTitle === 'string' ? data.reportTitle.trim() : '';
  if (!baked || _isDefaultWorkspaceName(baked)) {
    // Only a real name is added: with nothing better, the page keeps its
    // own fallback (the workspace name).
    const title = reportTitleFor(data.workspaceName, data.tracker);
    const name = typeof data.workspaceName === 'string' ? data.workspaceName.trim() : '';
    if (title && title !== name && !_isDefaultWorkspaceName(title)) out.reportTitle = title;
  }

  const tracker = data.tracker && typeof data.tracker === 'object' ? data.tracker : null;
  if (tracker && Array.isArray(tracker.promptSuggestions)) {
    const kept = tracker.promptSuggestions.filter(_isAiVisibilityAction);
    if (kept.length !== tracker.promptSuggestions.length) {
      const actions = kept.length > 0 ? kept.map(_currentActionCopy) : _actionsFromPromptRows(tracker);
      const next = { ...tracker };
      if (actions.length > 0) next.promptSuggestions = actions;
      else delete next.promptSuggestions;
      out.tracker = next;
    } else {
      // crq M12: actions stored before 17 Dec read in today's words.
      const reworded = kept.map(_currentActionCopy);
      if (reworded.some((t, i) => t !== kept[i])) out.tracker = { ...tracker, promptSuggestions: reworded };
    }
  }

  // QA retest 4 (U14): quotes stored before 8 Dec kept markdown ("**...**",
  // "## ") and flattened citation chips ("(g2.com)", "(Title | G2)"). The
  // same cleaner runs on them; a quote already plain is left as stored.
  const highlights = tracker && Array.isArray(tracker.highlights) ? tracker.highlights : null;
  if (highlights) {
    let changed = false;
    const cleaned = highlights.map((h) => {
      if (!h || typeof h.excerpt !== 'string') return h;
      const excerpt = _quotePunctuation(_cleanAnswerText(h.excerpt));
      if (excerpt === h.excerpt) return h;
      changed = true;
      return { ...h, excerpt };
    });
    if (changed) out.tracker = { ...(out.tracker || tracker), highlights: cleaned };
  }

  if ('opportunities' in data) out.opportunities = _reportOpportunities(data.opportunities, data.gsc);
  // crq M13: a save sets one field at a time, so the block is read whole.
  if (data.manual && typeof data.manual === 'object') out.manual = _manualValues(data.manual);
  return out;
}

/**
 * Validate a PROVIDED commentary value. Lives in the service (not just the
 * controller) because these are exported seams — a future internal caller
 * must not be able to bake unbounded text into the public payload.
 */
function _validateCommentary(commentary) {
  if (typeof commentary !== 'string') {
    const err = new Error('commentary must be a string');
    err.status = 400;
    throw err;
  }
  if (commentary.length > COMMENTARY_MAX_LENGTH) {
    const err = new Error(`commentary must be at most ${COMMENTARY_MAX_LENGTH} characters`);
    err.status = 400;
    throw err;
  }
}

/**
 * Commentary-only edit (Phase 5). NEVER re-aggregates: outcomes and the
 * GSC fallback are current-state reads, so a full regenerate of a PAST
 * period would silently rewrite its history under the old heading — the
 * exact defect period-scoping exists to prevent. generatedAt is untouched
 * (it means "when the numbers were computed", not "when text was edited").
 * Returns the updated snapshot, or null when none exists for the period.
 */
async function updateCommentary(workspaceId, period, commentary) {
  if (!isValidPeriod(period)) {
    const err = new Error('Invalid period: expected YYYY-MM');
    err.status = 400;
    throw err;
  }
  _validateCommentary(commentary);
  return ReportSnapshot.findOneAndUpdate(
    { workspaceId, period },
    { $set: { 'data.commentary': commentary } },
    { new: true }
  );
}

/** All snapshots for a workspace (light projection, newest first). */
function getSnapshots(workspaceId) {
  return ReportSnapshot.find({ workspaceId })
    .select('period generatedAt')
    .sort({ period: -1 })
    .lean();
}

// ─── Share links ────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Mint a share token for a report. Only the hash is stored — the raw token
 * exists solely in the returned URL. `ttlDays` may be fractional (the PDF
 * renderer mints 15-minute internal tokens). `designId` (Report Builder)
 * binds the link to a ReportDesign layout; callers validate that it belongs
 * to the report's workspace, and resolvePublicReport re-checks the tenant.
 * Always a 'period' link (crq: design links go through createDesignShare).
 * `frozen` (crq wave 2): { doc, note, at } the link shows instead of the
 * live design and note (the monthly email's link, and the internal row of
 * its public PDF).
 */
async function createShare(
  reportId,
  { ttlDays = DEFAULT_SHARE_TTL_DAYS, internal = false, createdBy = null, designId = null, frozen = null } = {}
) {
  const report = await ReportSnapshot.findById(reportId).select('workspaceId organizationId').lean();
  if (!report) {
    const err = new Error('Report not found');
    err.status = 404;
    throw err;
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const share = await ReportShare.create({
    kind: 'period',
    reportId,
    workspaceId: report.workspaceId,
    organizationId: report.organizationId || null,
    tokenHash: ReportShare.hashToken(rawToken),
    expiresAt: new Date(Date.now() + ttlDays * DAY_MS),
    createdBy,
    internal,
    designId: designId || null,
    ...(frozen && typeof frozen === 'object' ? { frozen } : {}),
  });

  return { share, rawToken };
}

// ─── Design links (crq C1, H6, M16) ─────────────────────────────
// One stable link per Report Builder design, showing its PUBLISHED state.
// A period rotate (the monthly email, a classic re-share) never touches a
// design link, and a design link never revokes a period link.

// How long a turned-off or expired design link still shows the branded
// "turned off / expired" page (and can be restored, when turned off).
const DESIGN_LINK_GRACE_DAYS = 30;
// expiresAt (the TTL field) of a design link that never expires.
const NEVER_EXPIRES_AT = new Date(Date.UTC(2100, 0, 1));
const DESIGN_LINK_EXPIRY_DAYS = Object.freeze([30, 90, 365, 0]);
const DESIGN_LINK_DEFAULT_EXPIRY_DAYS = 90;
const SHARE_PASSWORD_MIN = 4;
const SHARE_PASSWORD_MAX = 128;
const SHARE_PASSWORD_BCRYPT_ROUNDS = 10;
// Internal design-kind token of the public PDF (15 minutes).
const INTERNAL_DESIGN_TOKEN_MS = 15 * 60 * 1000;

function _shareError(status, code, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function _isObjectId(v) {
  return require('mongoose').isObjectIdOrHexString(v);
}

/** TTL date of a design link: validUntil + 30 days, or 2100-01-01 when it never expires. */
function _designExpiresAt(validUntil) {
  return validUntil ? new Date(new Date(validUntil).getTime() + DESIGN_LINK_GRACE_DAYS * DAY_MS) : NEVER_EXPIRES_AT;
}

/** validUntil for an expiry choice (0 = never), counted from `now`. */
function _validUntilFor(expiresInDays, now = new Date()) {
  return expiresInDays === 0 ? null : new Date(now.getTime() + expiresInDays * DAY_MS);
}

function isValidExpiryChoice(v) {
  return Number.isInteger(v) && DESIGN_LINK_EXPIRY_DAYS.includes(v);
}

/** null when the password is acceptable (4..128 chars), else the error text. */
function sharePasswordError(password) {
  if (typeof password !== 'string') return 'Password must be text.';
  if (password.length < SHARE_PASSWORD_MIN) return `Use at least ${SHARE_PASSWORD_MIN} characters for the password.`;
  if (password.length > SHARE_PASSWORD_MAX) return `Use at most ${SHARE_PASSWORD_MAX} characters for the password.`;
  return null;
}

function _bcrypt() {
  // eslint-disable-next-line global-require
  return require('bcrypt');
}

function hashSharePassword(password) {
  return _bcrypt().hash(password, SHARE_PASSWORD_BCRYPT_ROUNDS);
}

async function _passwordMatches(password, hash) {
  if (typeof password !== 'string' || !password || typeof hash !== 'string' || !hash) return false;
  try {
    return await _bcrypt().compare(password, hash);
  } catch {
    return false;
  }
}

/** Sealed raw token, or null when no sealing secret is configured (the link is then not revealable). */
function _sealToken(rawToken) {
  try {
    // Lazy: reportEmailService requires this module at load time.
    return require('./reportEmailService').sealSecret(rawToken);
  } catch (err) {
    console.error('[reports] could not seal a design link token:', err.message);
    return null;
  }
}

/** The raw token of a row when it can be revealed (opens AND hashes to tokenHash), else null. */
function _revealToken(row) {
  if (!row || !row.tokenEnc) return null;
  const raw = require('./reportEmailService').openSecret(row.tokenEnc);
  return raw && ReportShare.hashToken(raw) === row.tokenHash ? raw : null;
}

const DESIGN_LINK_FILTER = { kind: 'design', internal: { $ne: true } };

/** Live design links of a design (not revoked, not past validUntil), newest first. */
function _liveDesignLinks(workspaceId, designId, now = new Date()) {
  return ReportShare.find({
    ...DESIGN_LINK_FILTER,
    workspaceId,
    designId,
    revokedAt: null,
    expiresAt: { $gt: now },
    $or: [{ validUntil: null }, { validUntil: { $gt: now } }],
  })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
}

/** The design (lean, `published` summary only) in this workspace, or null. */
async function _designForShare(workspaceId, designId) {
  if (!_isObjectId(workspaceId) || !_isObjectId(designId)) return null;
  // A1 reads ReportDesign only (A2 owns its writes).
  const ReportDesign = require('../models/ReportDesign');
  return ReportDesign.findOne({ _id: designId, workspaceId }).select('_id published.period published.at').lean();
}

function _publishedSummary(design) {
  const p = design && design.published;
  if (!p || typeof p.period !== 'string' || !isValidPeriod(p.period)) return null;
  return { period: p.period, at: p.at ? new Date(p.at).toISOString() : null };
}

/**
 * ShareInfo of a design link: { url, revealable, createdAt, expiresAt
 * (= validUntil, null = never), hasPassword, period (published month) }.
 */
function designShareInfo(row, { baseUrl, period = null } = {}) {
  const raw = _revealToken(row);
  return {
    url: raw ? `${baseUrl}/r/${raw}` : null,
    revealable: Boolean(raw),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    expiresAt: row.validUntil ? new Date(row.validUntil).toISOString() : null,
    hasPassword: Boolean(row.passwordHash),
    period: period || null,
  };
}

async function _baseUrl(organizationId) {
  const domainService = require('./domainService');
  return domainService.resolveBaseUrl(organizationId || null);
}

/**
 * GET /report-designs/:designId/share: { share: ShareInfo | null,
 * published: { period, at } | null }. 404 when the design is not in the
 * workspace. Only a LIVE link is returned (an expired or turned-off one is
 * not: the owner makes a new one).
 */
async function getDesignShare({ workspaceId, organizationId, designId }) {
  const design = await _designForShare(workspaceId, designId);
  if (!design) throw _shareError(404, 'not_found', 'Report not found');
  const published = _publishedSummary(design);
  const [live] = await _liveDesignLinks(workspaceId, design._id);
  if (!live) return { share: null, published };
  const baseUrl = await _baseUrl(organizationId);
  return { share: designShareInfo(live, { baseUrl, period: published && published.period }), published };
}

/**
 * POST /report-designs/:designId/share. The design must exist (404) and be
 * published (409 not_published). A live link and no `replace` answers 409
 * share_exists with that link's ShareInfo; with `replace` the old link stops
 * working (turned off, never restorable: a newer link exists) and a new one
 * is made. Returns { share: ShareInfo, row }.
 */
async function createDesignShare({
  workspaceId,
  organizationId = null,
  designId,
  expiresInDays = DESIGN_LINK_DEFAULT_EXPIRY_DAYS,
  password = null,
  replace = false,
  createdBy = null,
}) {
  if (!isValidExpiryChoice(expiresInDays)) throw _shareError(400, 'invalid_expiry', 'Choose 30 days, 90 days, 1 year or no expiry.');
  if (password !== null && password !== undefined) {
    const problem = sharePasswordError(password);
    if (problem) throw _shareError(400, 'invalid_password', problem);
  }
  const design = await _designForShare(workspaceId, designId);
  if (!design) throw _shareError(404, 'not_found', 'Report not found');
  const published = _publishedSummary(design);
  if (!published) throw _shareError(409, 'not_published', 'Publish this report before you share it.');

  const baseUrl = await _baseUrl(organizationId);
  const period = published.period;
  const now = new Date();
  const live = await _liveDesignLinks(workspaceId, design._id, now);
  if (live.length > 0 && replace !== true) {
    throw _shareError(409, 'share_exists', 'This report already has a link.', {
      share: designShareInfo(live[0], { baseUrl, period }),
    });
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const validUntil = _validUntilFor(expiresInDays, now);
  const passwordHash = password ? await hashSharePassword(password) : null;
  const created = await ReportShare.create({
    kind: 'design',
    workspaceId,
    organizationId: organizationId || null,
    designId: design._id,
    tokenHash: ReportShare.hashToken(rawToken),
    tokenEnc: _sealToken(rawToken),
    passwordHash,
    validUntil,
    revokedAt: null,
    expiresAt: _designExpiresAt(validUntil),
    createdBy: createdBy || null,
    internal: false,
  });

  // Replace: every other live link of the design stops working (shows the
  // branded "turned off" page). Also closes the race of two creates at once
  // without replace: the later one steps back and answers share_exists.
  const others = (await _liveDesignLinks(workspaceId, design._id, now)).filter((r) => String(r._id) !== String(created._id));
  if (others.length > 0) {
    if (replace === true) {
      await ReportShare.updateMany(
        { _id: { $in: others.map((r) => r._id) } },
        { $set: { revokedAt: now, expiresAt: new Date(now.getTime() + DESIGN_LINK_GRACE_DAYS * DAY_MS) } }
      );
    } else {
      await ReportShare.deleteOne({ _id: created._id });
      throw _shareError(409, 'share_exists', 'This report already has a link.', {
        share: designShareInfo(others[0], { baseUrl, period }),
      });
    }
  }

  const row = created.toObject ? created.toObject() : created;
  return { share: { ...designShareInfo(row, { baseUrl, period }), url: `${baseUrl}/r/${rawToken}` }, row };
}

/**
 * PATCH /report-designs/:designId/share { expiresInDays?, password? }: the
 * live link keeps its URL. expiresInDays counts from now (0 = never);
 * password: a string sets it, null removes it. 404 no_share when the design
 * has no live link.
 */
async function updateDesignShare({ workspaceId, organizationId = null, designId, expiresInDays, password }) {
  if (expiresInDays !== undefined && !isValidExpiryChoice(expiresInDays)) {
    throw _shareError(400, 'invalid_expiry', 'Choose 30 days, 90 days, 1 year or no expiry.');
  }
  if (password !== undefined && password !== null) {
    const problem = sharePasswordError(password);
    if (problem) throw _shareError(400, 'invalid_password', problem);
  }
  const design = await _designForShare(workspaceId, designId);
  if (!design) throw _shareError(404, 'not_found', 'Report not found');
  const now = new Date();
  const [live] = await _liveDesignLinks(workspaceId, design._id, now);
  if (!live) throw _shareError(404, 'no_share', 'This report has no link.');

  const set = {};
  if (expiresInDays !== undefined) {
    set.validUntil = _validUntilFor(expiresInDays, now);
    set.expiresAt = _designExpiresAt(set.validUntil);
  }
  if (password !== undefined) set.passwordHash = password === null ? null : await hashSharePassword(password);
  const row = Object.keys(set).length
    ? await ReportShare.findOneAndUpdate({ _id: live._id, revokedAt: null }, { $set: set }, { new: true }).lean()
    : live;
  if (!row) throw _shareError(404, 'no_share', 'This report has no link.');
  const baseUrl = await _baseUrl(organizationId);
  const published = _publishedSummary(design);
  return { share: designShareInfo(row, { baseUrl, period: published && published.period }), row };
}

/**
 * DELETE /report-designs/:designId/share: soft revoke of the live link (the
 * client sees the branded "turned off" page; restoreDesignShare brings the
 * same URL back for 30 days). { restorable } is false when there was no
 * live link (nothing to undo).
 */
async function revokeDesignShare({ workspaceId, designId }) {
  const design = await _designForShare(workspaceId, designId);
  if (!design) throw _shareError(404, 'not_found', 'Report not found');
  const now = new Date();
  const live = await _liveDesignLinks(workspaceId, design._id, now);
  if (live.length === 0) return { revoked: 0, restorable: false };
  const res = await ReportShare.updateMany(
    { _id: { $in: live.map((r) => r._id) }, revokedAt: null },
    { $set: { revokedAt: now, expiresAt: new Date(now.getTime() + DESIGN_LINK_GRACE_DAYS * DAY_MS) } }
  );
  return { revoked: res.modifiedCount || 0, restorable: true };
}

/**
 * POST /report-designs/:designId/share/restore: the latest turned-off link
 * comes back with the same URL when it was turned off less than 30 days ago,
 * has not passed its validUntil, and no link was made since (a replaced
 * link never comes back). Else 409 restore_unavailable.
 */
async function restoreDesignShare({ workspaceId, organizationId = null, designId }) {
  const design = await _designForShare(workspaceId, designId);
  if (!design) throw _shareError(404, 'not_found', 'Report not found');
  const unavailable = () => _shareError(409, 'restore_unavailable', 'This link can no longer be turned back on.');
  const now = new Date();
  const latest = await ReportShare.findOne({ ...DESIGN_LINK_FILTER, workspaceId, designId: design._id, revokedAt: { $ne: null } })
    .sort({ revokedAt: -1, _id: -1 })
    .lean();
  if (!latest) throw unavailable();
  if (now.getTime() - new Date(latest.revokedAt).getTime() >= DESIGN_LINK_GRACE_DAYS * DAY_MS) throw unavailable();
  if (latest.validUntil && new Date(latest.validUntil).getTime() <= now.getTime()) throw unavailable();
  const newer = await ReportShare.exists({
    ...DESIGN_LINK_FILTER,
    workspaceId,
    designId: design._id,
    _id: { $ne: latest._id },
    createdAt: { $gte: latest.revokedAt },
  });
  if (newer) throw unavailable();
  if ((await _liveDesignLinks(workspaceId, design._id, now)).length > 0) throw unavailable();

  const row = await ReportShare.findOneAndUpdate(
    { _id: latest._id, revokedAt: latest.revokedAt },
    { $set: { revokedAt: null, expiresAt: _designExpiresAt(latest.validUntil) } },
    { new: true }
  ).lean();
  if (!row) throw unavailable();
  const baseUrl = await _baseUrl(organizationId);
  const published = _publishedSummary(design);
  return { share: designShareInfo(row, { baseUrl, period: published && published.period }), row };
}

/**
 * A2 contract (listDesigns): Map<designIdString, { active, expiresAt
 * (validUntil ISO, null = never), hasPassword }> of the workspace's design
 * links. Per design: its live link (active true), else its latest expired
 * one that was not turned off (active false). Turned-off links are left out.
 */
async function designShareSummaries(workspaceId) {
  const out = new Map();
  if (!_isObjectId(workspaceId)) return out;
  const now = new Date();
  const rows = await ReportShare.find({ ...DESIGN_LINK_FILTER, workspaceId, revokedAt: null, expiresAt: { $gt: now } })
    .select('designId validUntil passwordHash createdAt revokedAt expiresAt')
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  for (const r of rows) {
    if (!r.designId) continue;
    const key = String(r.designId);
    const active = ReportShare.linkState(r, now) === 'live';
    const prev = out.get(key);
    if (prev && (prev.active || !active)) continue;
    out.set(key, {
      active,
      expiresAt: r.validUntil ? new Date(r.validUntil).toISOString() : null,
      hasPassword: Boolean(r.passwordHash),
    });
  }
  return out;
}

/**
 * A2 contract (deleteDesign): soft-revoke every live link of a design. The
 * public page answers 410 report_deleted for a deleted design anyway; this
 * also starts the 30-day TTL clock. `workspaceId` is optional (narrows the
 * query). Returns the number of links turned off.
 */
async function revokeDesignShares(designId, workspaceId = null) {
  if (!_isObjectId(designId)) return 0;
  const now = new Date();
  const filter = { ...DESIGN_LINK_FILTER, designId, revokedAt: null };
  if (workspaceId && _isObjectId(workspaceId)) filter.workspaceId = workspaceId;
  const res = await ReportShare.updateMany(filter, {
    $set: { revokedAt: now, expiresAt: new Date(now.getTime() + DESIGN_LINK_GRACE_DAYS * DAY_MS) },
  });
  return res.modifiedCount || 0;
}

/**
 * The public PDF of a design link: an INTERNAL design-kind token (same
 * design and workspace, 15 minutes, no password) so the renderer loads the
 * published state. reportPdfService deletes it after the render.
 */
async function createInternalDesignShare(shareLean) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const share = await ReportShare.create({
    kind: 'design',
    workspaceId: shareLean.workspaceId,
    organizationId: shareLean.organizationId || null,
    designId: shareLean.designId,
    tokenHash: ReportShare.hashToken(rawToken),
    validUntil: null,
    revokedAt: null,
    expiresAt: new Date(Date.now() + INTERNAL_DESIGN_TOKEN_MS),
    internal: true,
  });
  return { share, rawToken };
}

/**
 * sourceErrors entries only the Report Builder reads: gsc.history feeds its
 * charts and sparklines, never the classic layout. resolvePublicReport keeps
 * them out of sourcesUnavailable; the snapshot still records them.
 */
const BUILDER_ONLY_SOURCES = new Set(['gsc_history', 'ga4', 'bing', 'deep']);

/**
 * Offboarding states in which an org's report links stop answering (BRD-12,
 * LIFE-2). 'winding_down' is not here: the D5 grace keeps the agency's
 * links and brand working until suspend.
 */
const SHARE_BLOCKED_LIFECYCLE = new Set(['suspending', 'suspended', 'purging', 'restoring']);

/**
 * A raw share token's row, its state, and the CURRENT org of the share's
 * workspace (BRD-12: a moved workspace brands from its new org, not from the
 * org stamped on the snapshot). Returns { share, kind, state, snapshot,
 * orgId }: state 'live' | 'revoked' | 'expired' (crq: a design link keeps a
 * branded page for 30 days after it is turned off or expires). A period
 * link's snapshot is loaded here; a design link's (its published month) is
 * loaded by the caller (snapshot null). null when the token is unknown or
 * past its TTL, a period link is not live or its snapshot is gone, the
 * workspace is gone (WSP-4), or the org is gone or offboarded (ISO-8,
 * LIFE-2). Lookup errors propagate (the controller answers 500).
 */
async function _resolveShare(rawToken, snapshotSelect = null) {
  if (!rawToken || typeof rawToken !== 'string') return null;

  const share = await ReportShare.findByToken(rawToken);
  if (!share) return null;
  const kind = ReportShare.kindOf(share);
  const state = ReportShare.linkState(share);

  let snapshot = null;
  if (kind === 'period') {
    // Period links are deleted when revoked: no branded states.
    if (state !== 'live') return null;
    let snapshotQuery = ReportSnapshot.findById(share.reportId);
    if (snapshotSelect) snapshotQuery = snapshotQuery.select(snapshotSelect);
    snapshot = await snapshotQuery.lean();
    if (!snapshot) return null;
  }

  const workspaceId = share.workspaceId || (snapshot && snapshot.workspaceId) || null;
  if (!workspaceId) return null;
  const workspace = await Workspace.findById(workspaceId).select('organizationId').lean();
  if (!workspace) return null;

  const orgId = workspace.organizationId || null;
  if (orgId) {
    const Organization = require('../models/Organization');
    const org = await Organization.findById(orgId).select('lifecycleStatus').lean();
    if (!org || SHARE_BLOCKED_LIFECYCLE.has(org.lifecycleStatus)) return null;
  }
  return { share, kind, state, snapshot, orgId };
}

// ─── Public refusals (crq H3, M16, UX5) ─────────────────────────

const PUBLIC_REFUSAL_MESSAGES = {
  link_revoked: 'This link was turned off.',
  link_expired: 'This link has expired.',
  report_deleted: 'This report is no longer available.',
  password_required: 'This report needs a password.',
  password_invalid: 'That password is not right.',
  too_many_attempts: 'Too many tries. Wait 15 minutes and try again.',
};

/**
 * A refusal the public page shows as a branded card: status 401, 410 or 429
 * with { code, brand }. The controller answers it as is (publicRefusal).
 */
function _publicRefusal(status, code, brand) {
  const err = new Error(PUBLIC_REFUSAL_MESSAGES[code] || 'This report is not available.');
  err.status = status;
  err.code = code;
  err.brand = brand || null;
  err.publicRefusal = true;
  return err;
}

/** A failed design lookup: retry (never show the client another layout instead). */
function _designUnavailable(cause) {
  const err = new Error('This report is temporarily unavailable. Try again in a moment.', { cause });
  err.status = 503;
  err.code = 'REPORT_UNAVAILABLE';
  err.retryable = true;
  return err;
}

// Wrong passwords per link (keyed by tokenHash, never the raw token):
// more than 10 in 15 minutes locks the link's password check until the
// window ends. In-memory, per instance (best effort, like auditService).
// crq wave 2 (race): a try is counted BEFORE the slow bcrypt compare, in
// the same tick as the lock check, and given back when the password
// matches. Before, 50 concurrent wrong tries all passed the check while
// none was counted yet (50 x 401, no 429). Now at most 10 tries are failed
// or still being checked per window. A try that finds every slot taken
// while some are still being checked waits for those and looks again (so a
// right password is never refused because of a check in flight); with
// every slot taken by wrong tries it answers 429.
const PASSWORD_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_MAX_FAILS = 10;
const PASSWORD_FAILS_MAX_KEYS = 10000;
const _passwordFails = new Map();

/**
 * Count one try of the link's password. Returns the window entry the try
 * was counted in ({ count, resetAt, pending: Set of compares in flight }),
 * or null when all 10 slots of this window are taken (wrong tries, or
 * tries still being checked).
 */
function _takePasswordAttempt(key, now) {
  let entry = _passwordFails.get(key);
  if (entry && entry.resetAt <= now) {
    _passwordFails.delete(key);
    entry = null;
  }
  if (entry) {
    if (entry.count >= PASSWORD_MAX_FAILS) return null;
    entry.count += 1;
    return entry;
  }
  if (_passwordFails.size >= PASSWORD_FAILS_MAX_KEYS) {
    for (const [k, v] of _passwordFails) if (v.resetAt <= now) _passwordFails.delete(k);
    while (_passwordFails.size >= PASSWORD_FAILS_MAX_KEYS) _passwordFails.delete(_passwordFails.keys().next().value);
  }
  entry = { count: 1, resetAt: now + PASSWORD_WINDOW_MS, pending: new Set() };
  _passwordFails.set(key, entry);
  return entry;
}

/** The compares still in flight for a link (each settles; none rejects). */
function _passwordComparesInFlight(key) {
  const entry = _passwordFails.get(key);
  return entry && entry.pending ? [...entry.pending] : [];
}

/** A try that opened the link is not a wrong try: give it back (same window only). */
function _givePasswordAttemptBack(key, entry) {
  if (_passwordFails.get(key) !== entry) return;
  entry.count -= 1;
  if (entry.count <= 0) _passwordFails.delete(key);
}

/** For tests: forget every wrong-password count. */
function _resetPasswordAttempts() {
  _passwordFails.clear();
}

// crq wave 2: a header cannot carry characters outside Latin-1, so the
// public page sends a password as `b64.<base64url of its UTF-8 bytes>`
// (raw text still works). A b64 value longer than this cannot hold a
// 128-character password.
const LINK_PASSWORD_B64_PREFIX = 'b64.';
const LINK_PASSWORD_B64_MAX = 1024;
const LINK_PASSWORD_B64_RE = /^[A-Za-z0-9_+/-]+={0,2}$/;

/**
 * The password an x-report-password header value carries: the raw text, or
 * the decoded `b64.` form (base64url, standard base64 accepted too).
 * undefined when there is no header, '' when it is empty, null when a `b64.`
 * value does not decode to UTF-8 text (it opens nothing: a wrong try).
 */
function decodeLinkPassword(value) {
  if (typeof value !== 'string') return undefined;
  if (!value.startsWith(LINK_PASSWORD_B64_PREFIX)) return value;
  const body = value.slice(LINK_PASSWORD_B64_PREFIX.length);
  if (body === '') return '';
  if (body.length > LINK_PASSWORD_B64_MAX || !LINK_PASSWORD_B64_RE.test(body)) return null;
  // A single base64 character left over after the groups of 4 is never valid.
  if (body.replace(/=+$/, '').length % 4 === 1) return null;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(body, 'base64'));
  } catch {
    return null;
  }
  // bcrypt stops at a NUL byte: such a value is never a password.
  return text === '' || text.includes('\u0000') ? null : text;
}

/**
 * Throws 401 password_required / password_invalid or 429 too_many_attempts
 * unless the password opens the link. `password` is the x-report-password
 * header value (raw text or the b64. form).
 */
async function _checkSharePassword(share, password, brand) {
  if (!share.passwordHash) return;
  const candidate = decodeLinkPassword(password);
  if (candidate === undefined || candidate === '') throw _publicRefusal(401, 'password_required', brand);
  const key = share.tokenHash;
  // Counted before the compare (see above): concurrent tries cannot all pass.
  let attempt = _takePasswordAttempt(key, Date.now());
  while (!attempt) {
    const inFlight = _passwordComparesInFlight(key);
    // Every slot holds a wrong try: locked until the window ends.
    if (inFlight.length === 0) throw _publicRefusal(429, 'too_many_attempts', brand);
    // Some are still being checked: a right one gives its slot back.
    await Promise.allSettled(inFlight);
    attempt = _takePasswordAttempt(key, Date.now());
  }
  const compare = candidate === null ? Promise.resolve(false) : _passwordMatches(candidate, share.passwordHash);
  attempt.pending.add(compare);
  let matches;
  try {
    matches = await compare;
  } finally {
    attempt.pending.delete(compare);
  }
  if (matches) {
    _givePasswordAttemptBack(key, attempt);
    return;
  }
  throw _publicRefusal(401, 'password_invalid', brand);
}

/** The state a monthly email froze on its period link (crq wave 2), or null. */
function _frozenOf(share) {
  const f = share && share.frozen;
  return f && typeof f === 'object' && !Array.isArray(f) ? f : null;
}

/**
 * Everything a public request may see behind a token, after every check:
 * the state (410 link_revoked / link_expired / report_deleted with the
 * brand), the password (401 / 429) and the content (design link: its
 * published month, doc and note; period link: its snapshot, plus the
 * design's current doc and effective note when it carries a designId, or
 * the doc and note a monthly email froze on it, see _frozenOf).
 * null answers 404 (unknown, gone, never published, snapshot gone).
 * Throws the 503 brand / design errors. Records nothing.
 * Returns { share, kind, orgId, brand, snapshot, design ({ doc } | null), note (string | undefined) }.
 */
async function _authorizePublicShare(rawToken, { password } = {}) {
  const resolved = await _resolveShare(rawToken);
  if (!resolved) return null;
  const { share, kind, state, orgId } = resolved;

  // Resolve the brand BEFORE counting the open: a 503 is retried, and the
  // retry must not count a second open.
  const brand = await _publicReportBrand(orgId);
  const reportDesignService = require('./reportDesignService');

  if (kind === 'design') {
    let found;
    try {
      found = await reportDesignService.getPublishedForShare(share.designId, share.workspaceId);
    } catch (err) {
      console.error('[reports] published design lookup failed for public report:', err.message);
      throw _designUnavailable(err);
    }
    // H3: a deleted report never silently shows something else.
    if (!found) throw _publicRefusal(410, 'report_deleted', brand);
    if (state !== 'live') throw _publicRefusal(410, state === 'revoked' ? 'link_revoked' : 'link_expired', brand);
    if (!found.published) return null;
    await _checkSharePassword(share, password, brand);
    const published = found.published;
    if (!isValidPeriod(published.period)) return null;
    const snapshot = await ReportSnapshot.findOne({ workspaceId: share.workspaceId, period: published.period }).lean();
    if (!snapshot) return null;
    return {
      share,
      kind,
      orgId,
      brand,
      snapshot,
      design: { doc: published.doc },
      note: typeof published.note === 'string' ? published.note : '',
    };
  }

  // Period link (state is live here).
  const snapshot = resolved.snapshot;
  let design = null;
  let note;
  const frozen = _frozenOf(share);
  if (frozen) {
    // crq wave 2 (H3/UX1): the monthly email's link shows what was sent
    // (the approved layout and note), never later edits. A deleted design
    // still stops the link (410 report_deleted, as the delete dialog says).
    if (share.designId) {
      let exists;
      try {
        exists = await reportDesignService.designExists(share.workspaceId, share.designId);
      } catch (err) {
        console.error('[reports] design lookup failed for public report:', err.message);
        throw _designUnavailable(err);
      }
      if (!exists) throw _publicRefusal(410, 'report_deleted', brand);
    }
    // Re-sanitized on the way out, like getPublishedForShare.
    note = typeof frozen.note === 'string' ? frozen.note : '';
    if (frozen.doc && typeof frozen.doc === 'object' && !Array.isArray(frozen.doc)) {
      design = { doc: reportDesignService.publicDoc(reportDesignService.sanitizeDoc(frozen.doc), { note }) };
    }
  } else if (share.designId) {
    // Report Builder: a link minted for a design renders that layout with
    // the design's own note for the month. Tenant check: the design must
    // live in the share's own workspace. Explicit allowlist { doc } (no
    // design name, no ids, no authors); getDesignForShare re-sanitizes the
    // doc on the way out and blanks every page name. A deleted design
    // answers 410 report_deleted (crq H3: never the classic layout).
    let found;
    try {
      note = await reportDesignService.noteForShare(share.designId, share.workspaceId, snapshot.period, snapshot);
      found = note === null ? null : await reportDesignService.getDesignForShare(share.designId, share.workspaceId, { note });
    } catch (err) {
      console.error('[reports] design lookup failed for public report:', err.message);
      throw _designUnavailable(err);
    }
    if (note === null || !found) throw _publicRefusal(410, 'report_deleted', brand);
    design = { doc: found.doc };
  }
  await _checkSharePassword(share, password, brand);
  return { share, kind, orgId, brand, snapshot, design, note };
}

/**
 * The client name a report shows: `own` (Client Reports v3: the design's
 * params.client, see _docClient) when set, else the snapshot's report
 * title, else the workspace name. PDF file names and the link title use it.
 */
function _clientName(snapshot, own = '') {
  const override = typeof own === 'string' ? own.trim() : '';
  if (override) return override;
  const data = presentReportData((snapshot && snapshot.data) || {}) || {};
  const baked = typeof data.reportTitle === 'string' ? data.reportTitle.trim() : '';
  const wsName = typeof data.workspaceName === 'string' ? data.workspaceName.trim() : '';
  return baked || wsName || 'Workspace';
}

/** v3: a doc's own client name (params.client, trimmed), '' when none. */
function _docClient(doc) {
  const c = doc && typeof doc === 'object' && doc.params && typeof doc.params === 'object' ? doc.params.client : null;
  return typeof c === 'string' ? c.trim() : '';
}

/**
 * v3: the params.client of the doc a link shows (link previews and the tab
 * title): a design link's PUBLISHED doc, a monthly email link's frozen doc,
 * else the live doc of the design a period link carries. '' when none.
 */
async function _shareDocClient(share, kind) {
  const frozen = kind === 'design' ? null : _frozenOf(share);
  if (frozen) return _docClient(frozen.doc);
  if (!share.designId || !_isObjectId(share.workspaceId) || !_isObjectId(share.designId)) return '';
  const ReportDesign = require('../models/ReportDesign');
  const path = kind === 'design' ? 'published.doc.params.client' : 'doc.params.client';
  const d = await ReportDesign.findOne({ _id: share.designId, workspaceId: share.workspaceId }).select(path).lean();
  if (!d) return '';
  return _docClient(kind === 'design' ? d.published && d.published.doc : d.doc);
}

/**
 * Resolve a raw share token into the PUBLIC report payload — display-safe
 * only: no ObjectIds, no token hashes, no org internals. Brand comes from
 * brandService (the workspace's CURRENT org) so white-label tenants'
 * clients see the agency identity.
 *
 * Returns, for a period link, { report, brand, design? } (design { doc }
 * only for a share bound to a Report Builder design; report.commentary is
 * then the design's own note for the month), and for a design link (crq)
 * { report, brand, design: { doc }, link: { kind: 'design' } } built from
 * the design's PUBLISHED state (doc, month, note). null for unknown links,
 * shares whose workspace or org is gone or offboarded, an unpublished
 * design or a missing snapshot (controller maps to 404).
 * Throws a publicRefusal error (status 401 / 410 / 429, code, brand) for a
 * turned-off, expired or deleted report and for the password checks
 * (`password` = the x-report-password header), and an Error with status
 * 503 (BRAND_UNAVAILABLE / REPORT_UNAVAILABLE) when an org's brand or the
 * design cannot be read. Only a successful, non-internal open is counted.
 */
async function resolvePublicReport(rawToken, { password } = {}) {
  const authorized = await _authorizePublicShare(rawToken, { password });
  if (!authorized) return null;
  const { share, kind, orgId, brand, snapshot, design, note } = authorized;

  // Wave 1 (§4b): the ONLY place an end-client open can be measured — the
  // public page is logged out, so the client observe pipeline can never see
  // it. internal:true shares are the PDF renderer's own headless loads and
  // MUST be excluded or every PDF export inflates the open count. shareId
  // enables opens-per-link. Fire-and-forget; no user identity exists here.
  // crq: refusals (401 / 410 / 429) never reach this point.
  if (!share.internal) {
    const { recordObservation } = require('../controllers/observeController');
    recordObservation('report_share_opened', {
      shareId: String(share._id),
      orgId: orgId || null,
    });
  }

  // The logos are read now, never kept in the snapshot, and only for what crosses.
  const report = await require('./siteIcons').withSiteIcons(_publicReportBody(snapshot, note, design ? design.doc : null));
  if (kind === 'design') return { report, brand, design, link: { kind: 'design' } };
  return design ? { report, brand, design } : { report, brand };
}

// crq M13: the public fields of the GA4 / Bing / manual blocks, PER METRIC
// (revenue and leads are sensitive and links get forwarded). A block's
// metric field crosses only when the rendered doc shows that metric key;
// status and dataThrough cross with any shown field; currency only with a
// shown revenue; `previous` / manualPrevious carry the same fields.
const PUBLIC_METRIC_FIELDS = {
  ga4: { 'ga4.sessions': 'sessions', 'ga4.users': 'users', 'ga4.keyEvents': 'keyEvents', 'ga4.revenue': 'revenue', 'ga4.aiSessions': 'aiSessions' },
  bing: { 'bing.clicks': 'clicks', 'bing.impressions': 'impressions' },
  manual: { 'manual.leads': 'leads', 'manual.revenue': 'revenue' },
};
// The metric source of each public block.
const PUBLIC_BLOCK_SOURCE = { ga4: 'ga4', bing: 'bing', manual: 'manual', manualPrevious: 'manual' };

/**
 * The metric keys ('ga4.revenue', 'gsc.clicks', ...) a design doc shows:
 * its KPIs, scorecards and full report widgets, and the sentences its texts
 * and its note bring in ({{headline_leads}}). Hidden blocks are left out,
 * and so are the KPIs and tables an agency typed itself. Empty for no doc.
 */
function _docMetricKeys(doc, note) {
  return docReads(doc, note).metrics;
}

/** The metric sources ('ga4', 'bing', 'manual', 'gsc', ...) a doc shows. */
function _docMetricSources(doc) {
  return new Set([..._docMetricKeys(doc)].map((k) => k.slice(0, k.indexOf('.'))));
}

const _publicScalar = (v) => (typeof v === 'number' || typeof v === 'string' ? v : null);

/**
 * The public copy of one GA4 / Bing / manual block: only `fields` (the
 * shown metrics), plus status / dataThrough (ga4, bing), currency with a
 * shown revenue, and `previous` with the same fields. undefined when the
 * doc shows none of its metrics (the key is then left out). `stateShown`:
 * a full report widget needs to know how far the source counts; without a
 * shown metric only the status and that day cross.
 */
function _publicMetricBlock(key, block, shownKeys, stateShown = false) {
  const source = PUBLIC_BLOCK_SOURCE[key];
  const fields = Object.entries(PUBLIC_METRIC_FIELDS[source])
    .filter(([metric]) => shownKeys.has(metric))
    .map(([, field]) => field);
  if (fields.length === 0 && !stateShown) return undefined;
  if (!block || typeof block !== 'object') return null;
  const pick = (src) => {
    const o = {};
    for (const f of fields) o[f] = _publicScalar(src[f]);
    if (fields.includes('revenue') && (key === 'manual' || key === 'manualPrevious')) o.currency = _publicScalar(src.currency);
    return o;
  };
  if (key === 'manualPrevious') return pick(block);
  if (key === 'manual') return { ...pick(block), updatedAt: null };
  const out = { status: _publicScalar(block.status), ...pick(block), dataThrough: _publicScalar(block.dataThrough) };
  if (key === 'ga4') {
    out.propertyName = null;
    if (fields.includes('revenue')) out.currency = _publicScalar(block.currency);
  }
  out.previous = fields.length > 0 && block.previous && typeof block.previous === 'object' ? pick(block.previous) : null;
  return out;
}

/**
 * The public `report` of a snapshot. `note` (crq): the design's note for
 * the month when the link renders a design; undefined keeps the snapshot's
 * shared note. Empty notes are left out. `doc` (crq M13): the design doc the
 * link renders (published, frozen or live design), null for the classic
 * layout; it decides which GA4 / Bing / manual blocks cross.
 */
function _publicReportBody(snapshot, note, doc = null) {
  // Phase 5: deny-by-default. Only keys the public page is designed to
  // render cross the auth boundary — a future baked field must be added
  // HERE deliberately (spread-by-default is how internals leak). Keys keep
  // their stored value (including null: the UI renders "not included"
  // cards from null sections).
  const PUBLIC_REPORT_KEYS = [
    'content', 'tracker', 'gsc', 'gscReason', 'aiVisits', 'aiVisitsReason', 'outcomes', 'opportunities', 'deltas',
  ];

  // QA retest 3 (T11): old snapshots get the cover title and What's Next
  // every other surface shows (presentReportData).
  const data = presentReportData(snapshot.data || {});
  const report = {
    workspaceName: data.workspaceName || 'Workspace',
    // Older snapshots have no reportTitle; the page falls back to the name.
    ...(typeof data.reportTitle === 'string' && data.reportTitle.trim() ? { reportTitle: data.reportTitle } : {}),
    period: snapshot.period,
    generatedAt: snapshot.generatedAt,
  };
  for (const key of PUBLIC_REPORT_KEYS) {
    if (key in data) report[key] = data[key];
  }
  // crq M13: GA4, Bing and manual values cross as numbers only (named keys).
  // The GA4 property's own name and when a value was typed stay in the app.
  // A block crosses only when the rendered doc shows one of its metrics
  // (revenue and leads are sensitive and links get forwarded); a link with
  // no doc (classic layout) gets none of them.
  const commentary = note !== undefined ? note : data.commentary;
  const reads = docReads(doc, commentary);
  for (const key of Object.keys(PUBLIC_BLOCK_SOURCE)) {
    if (!(key in data)) continue;
    const block = _publicMetricBlock(key, data[key], reads.metrics, reads.sources.has(key));
    if (block !== undefined) report[key] = block;
  }
  // The detail of the full reports: only the parts that this report's own
  // widgets and sentences read. A report without them carries no `deep`.
  const deep = pickDeep(data.deep, reads.deep, snapshot.period);
  if (deep !== undefined) report.deep = deep;
  // A full report with "Show comparisons" off: the values it hides stay here.
  if (doc && doc.showComparisons === false && reads.deep.size > 0) {
    if (report.deep) report.deep = withoutEarlier(report.deep);
    for (const key of ['ga4', 'bing']) if (report[key]) delete report[key].previous;
    delete report.manualPrevious;
    // A text can still name a change itself ({{clicks_change}}).
    if (!reads.changes && 'deltas' in report) report.deltas = changeNotes(report.deltas);
  }
  if (typeof commentary === 'string' && commentary.trim() !== '') {
    report.commentary = commentary;
  }

  // sourceErrors carries raw err.message text (stack-adjacent internals) —
  // the public page only needs to know WHICH sources were unavailable.
  // Builder-only sources are left out (review fix): the classic layout never
  // reads them, so their failure would put a false "Some data sources were
  // unavailable" box above complete numbers, and a design never lists
  // sources at all.
  const sourcesUnavailable = Array.isArray(data.sourceErrors)
    ? data.sourceErrors
        .map((e) => (typeof e === 'string' ? e : e && e.source))
        .filter((source) => source && !BUILDER_ONLY_SOURCES.has(source))
    : [];
  if (sourcesUnavailable.length > 0) report.sourcesUnavailable = sourcesUnavailable;
  return report;
}

/**
 * Link-preview metadata for a share token (GET /api/public/reports/:token/meta).
 * Never records report_share_opened: chat apps, preview bots and the page's
 * own head render call it. null (404, no leak) for unknown links, gone or
 * offboarded workspaces/orgs, and every state the page shows as a refusal
 * (turned off, expired, deleted report, never published). Same 503 on a
 * failed org brand lookup. Never checks a password.
 * Returns { title, description, brand: { productName, faviconUrl,
 * logoIconUrl, primaryColor, isCustom } | null }. The title matches the
 * page's tab title: "<client> · <Month YYYY> report"; a password link's is
 * "<productName> report" (no client name). description: "<Month YYYY>
 * report prepared by <productName>." (crq M17).
 */
async function resolvePublicReportMeta(rawToken) {
  const META_FIELDS = 'workspaceId organizationId period data.reportTitle data.workspaceName data.tracker.monitorsDetail';
  const resolved = await _resolveShare(rawToken, META_FIELDS);
  if (!resolved || resolved.state !== 'live') return null;
  const { share, kind, orgId } = resolved;

  let snapshot = resolved.snapshot;
  if (share.designId) {
    // A1 reads ReportDesign only: the design must still exist (H3) and a
    // design link shows its published month.
    const design = await _designForShare(share.workspaceId, share.designId);
    if (!design) return null;
    if (kind === 'design') {
      const published = _publishedSummary(design);
      if (!published) return null;
      snapshot = await ReportSnapshot.findOne({ workspaceId: share.workspaceId, period: published.period })
        .select(META_FIELDS)
        .lean();
      if (!snapshot) return null;
    }
  }
  const brand = await _publicReportBrand(orgId);
  const productName = (brand && brand.productName) || 'SupaRank';
  const period = formatPeriodLabel(snapshot.period);

  let title;
  if (share.passwordHash) {
    title = `${productName} report`;
  } else {
    const name = _clientName(snapshot, await _shareDocClient(share, kind));
    title = period ? `${name} · ${period} report` : `${name} report`;
  }
  const description = period ? `${period} report prepared by ${productName}.` : `Report prepared by ${productName}.`;

  // SPEC-ASSETS: an uploaded icon is the same-origin path
  // /api/public/report-assets/<id>. Link previews are read off-site, so it
  // goes out absolute on the host the org's links use (its live custom
  // domain, else the platform). A failed lookup falls back to the platform.
  let logoIconUrl = brand ? brand.logoIconUrl : '';
  if (brand && brandService.isBrandAssetPath(logoIconUrl)) {
    let origin = null;
    try {
      origin = await _baseUrl(orgId);
    } catch (err) {
      console.error('[reports] base URL lookup failed for link preview:', err.message);
    }
    logoIconUrl = brandService.absoluteBrandUrl(logoIconUrl, origin);
  }

  return {
    title,
    description,
    brand: brand
      ? {
          productName: brand.productName,
          faviconUrl: brand.faviconUrl,
          logoIconUrl,
          primaryColor: brand.primaryColor,
          isCustom: brand.isCustom,
        }
      : null,
  };
}

/**
 * What GET /api/public/reports/:token/pdf prints, after the same checks as
 * the page (state, deleted report, password; same refusals and 503s).
 * Records nothing. null answers 404.
 * Returns { kind: 'period', reportId, designId | null, period, clientName, orgId, frozen? }
 * or { kind: 'design', share (lean: workspaceId, organizationId, designId), period, clientName, orgId }.
 * `frozen` (crq wave 2): the state a monthly email froze on the link; the
 * PDF prints it (reportPdfService copies it onto its internal row).
 */
async function resolvePublicPdf(rawToken, { password } = {}) {
  const authorized = await _authorizePublicShare(rawToken, { password });
  if (!authorized) return null;
  const { share, kind, orgId, snapshot, design } = authorized;
  // v3: the report's own client name (params.client of the doc the link shows) wins.
  const clientName = _clientName(snapshot, _docClient(design && design.doc));
  const base = { kind, period: snapshot.period, clientName, orgId: orgId || null };
  if (kind === 'design') {
    return {
      ...base,
      share: {
        workspaceId: share.workspaceId,
        organizationId: share.organizationId || null,
        designId: share.designId,
      },
    };
  }
  const frozen = _frozenOf(share);
  return {
    ...base,
    reportId: share.reportId,
    designId: share.designId ? String(share.designId) : null,
    ...(frozen ? { frozen: { doc: frozen.doc || null, note: typeof frozen.note === 'string' ? frozen.note : '', at: frozen.at || null } } : {}),
  };
}

// Period links only: a design link never matches (crq C1). The kind
// filter also guards a null reportId, which would match every design row.
const PERIOD_LINK_FILTER = { kind: { $ne: 'design' }, internal: { $ne: true } };

/** Revoke every user-facing PERIOD share for a report (internal PDF rows and design links survive). */
function revokeShares(reportId) {
  if (!reportId) return Promise.resolve({ deletedCount: 0 });
  return ReportShare.deleteMany({ reportId, ...PERIOD_LINK_FILTER });
}

/**
 * Invariant: ONE live public PERIOD link per report. Revokes all
 * non-internal period shares, then mints a fresh one — every caller that
 * creates a user-facing period share (controller re-share, monthly email)
 * must go through this so DELETE /share reliably kills all access. A
 * design link is never touched (crq C1). `opts` pass through to createShare
 * unchanged, including the Report Builder `designId`.
 */
async function rotateShare(reportId, opts = {}) {
  await revokeShares(reportId);
  return createShare(reportId, opts);
}

/** Set of reportIds (as strings) that currently have a live public PERIOD share. */
async function findSharedReportIds(workspaceId) {
  const rows = await ReportShare.find({
    workspaceId,
    ...PERIOD_LINK_FILTER,
    expiresAt: { $gt: new Date() },
  })
    .select('reportId')
    .lean();
  return new Set(rows.filter((r) => r.reportId).map((r) => String(r.reportId)));
}

module.exports = {
  PERIOD_RE,
  isValidPeriod,
  periodBounds,
  currentPeriod,
  previousPeriod,
  formatPeriodLabel,
  generateSnapshot,
  // Dec 19 (N1): what generate would store, written nowhere.
  previewSnapshotData,
  // Dec 19 (N1 review P1): the preview gate (test seams).
  PREVIEW_MAX_RUNNING,
  PREVIEW_MAX_WAITING,
  PREVIEW_BUSY_RETRY_AFTER_S,
  _previewGated,
  _previewGates,
  updateCommentary,
  COMMENTARY_MAX_LENGTH,
  // crq M13: manual values, GA4 / Bing (analyticsDeps is a test seam)
  saveManualValues,
  parseManualValues,
  MANUAL_CURRENCIES,
  MANUAL_VALUE_MAX,
  _analyticsDeps: analyticsDeps,
  _aggregateGa4,
  _aggregateBing,
  _currentActionCopy,
  _publicReportBody,
  _docMetricSources,
  _docMetricKeys,
  getSnapshots,
  createShare,
  rotateShare,
  resolvePublicReport,
  resolvePublicReportMeta,
  resolvePublicPdf,
  revokeShares,
  findSharedReportIds,
  DEFAULT_SHARE_TTL_DAYS,
  // crq design links (reportShareController, reportPdfService, A2).
  getDesignShare,
  createDesignShare,
  updateDesignShare,
  revokeDesignShare,
  restoreDesignShare,
  designShareSummaries,
  revokeDesignShares,
  createInternalDesignShare,
  designShareInfo,
  isValidExpiryChoice,
  sharePasswordError,
  hashSharePassword,
  DESIGN_LINK_EXPIRY_DAYS,
  DESIGN_LINK_DEFAULT_EXPIRY_DAYS,
  DESIGN_LINK_GRACE_DAYS,
  NEVER_EXPIRES_AT,
  SHARE_PASSWORD_MIN,
  SHARE_PASSWORD_MAX,
  PASSWORD_MAX_FAILS,
  _resetPasswordAttempts,
  // crq wave 2: the x-report-password header (raw text or b64.<base64url UTF-8>).
  decodeLinkPassword,
  LINK_PASSWORD_B64_PREFIX,
  reportTitleFor,
  presentReportData,
  // Exposed for unit tests (pure functions).
  _gscMonthComparison,
  _usableGscRows,
  _aiVisibilityActions,
  _scanTrendPoint,
  _cleanAnswerText,
  _quotePunctuation,
  _trackerEnrichment,
  SCAN_METRICS_PROJECTION,
  // Report builder data (gsc.history, tracker.sources), for unit tests.
  _reduceGscRows,
  _aggregateGscHistory,
  _shiftPeriod,
  _isPartialMonth,
  _trackerSources,
  _rivalSites,
  _sourceHost,
  // Report Builder v2: per-engine baseline counts, for unit tests.
  _baselineEngines,
  // Google surfaces (gsport): the noAnswer rules, for unit tests.
  _engineQuestions,
  _comparableBaselineEngines,
  _trackerEnrichment,
  _computeScanMetrics,
  _hasMeasured,
  _platformLabel,
  VIEW_BASELINE_PROJECTION,
  ENGINE_ORDER,
  // Client Dashboard and `deep` (services/dashboardData, services/reportDeep):
  // one reading of the tracker and the articles for every surface.
  _aggregateTracker,
  _aggregateContent,
  _loadMonitorView,
  _loadTrendCarry,
  _patchAnswerText,
  _cleanCompetitorRows,
  _excerptAround,
  _truncate,
  _analyticsLink,
  _aggregateOpportunities,
};
