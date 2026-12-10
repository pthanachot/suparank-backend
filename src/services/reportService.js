/**
 * Monthly workspace reporting engine (Phase 14).
 *
 * generateSnapshot aggregates ONLY data that already lives in Mongo:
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
 *                       Report generation NEVER calls Google APIs — no local
 *                       data at all → gsc: null.
 *
 * Each source is wrapped individually: a failing source lands as null with
 * a note in data.sourceErrors, never a thrown partial.
 */

const crypto = require('crypto');
const ReportSnapshot = require('../models/ReportSnapshot');
const ReportShare = require('../models/ReportShare');
const Workspace = require('../models/Workspace');
const Content = require('../models/Content');
const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const AiTrackerScan = require('../models/AiTrackerScan');
const Site = require('../models/Site');
const GscPeriodStat = require('../models/GscPeriodStat');
const Opportunity = require('../models/Opportunity');
const brandService = require('./brandService');
// Brand/URL matching reused from the scan engine so report numbers dedup
// and attribute exactly like the AI-tracker dashboard.
const { isSameBrand, extractBrand, urlMatchesDomain, isPublisherName, canonicalBrandName } = require('./aiTrackerScanEngine');
const { computeWeightedVisibility } = require('./aiTrackerVisibility');
// The dashboard's read-side view (QA retest 2, N7): the report describes the
// same answers the AI Tracker page shows, each active prompt's latest
// delivered result minus hidden competitors, never the latest scan document
// alone (a one-prompt refresh made the report describe one prompt).
const { promptDelivered, buildEffectiveScan, brandDisplayName, isBrandedPrompt, normalizeScansInPlace } = require('./aiTrackerView');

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
 * Weighted visibility from stored platform results — the dashboard's own
 * formula (services/aiTrackerVisibility) so report numbers match it.
 */
function _computeScanMetrics(scan, isHidden = null) {
  const platforms = (scan.results || []).flatMap((r) => r.platforms || []);
  const valid = platforms.filter((p) => !p.error);
  if (valid.length === 0) return { visibility: 0, mentionRate: 0, shareOfVoice: 0 };

  const mentioned = valid.filter((p) => p.mentioned);
  const mentionRate = (mentioned.length / valid.length) * 100;
  const visibility = computeWeightedVisibility(valid);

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

// ─── Phase 4: trend series + deltas + recommendations ───────────

// Trend/baseline scans only need metric fields — this projection drops
// aiResponse / citedUrls / fanoutQueries / prompt text, which dominate scan
// document size (a month of daily scans would otherwise pull tens of MB).
// QA retest 4 (U14): results.promptId is required. _scanTrendPoint and the
// baseline roll-up keep only the monitor's active prompts by id; without the
// id every result was dropped, so a report generated or refreshed after
// 7 Dec had no trend points, no baseline and no deltas ("Visibility Trend"
// disappeared on refresh).
const SCAN_METRICS_PROJECTION =
  'completedAt results.promptId results.platforms.platformId results.platforms.mentioned ' +
  'results.platforms.cited results.platforms.position results.platforms.error ' +
  'results.platforms.brandRanking results.platforms.excludedBrands results.platforms.sentimentScore ' +
  'competitorResults recorded.visibility';

// Defensive cap: real cadences produce ≤31 in-period scans, but the dev
// time-scale can flood a month with hundreds. monitorsDetail.scansInPeriod
// carries the true count, so the cap is never silent.
const TREND_POINTS_CAP = 31;

/**
 * One trend point from one scan. Every point is a REAL scan — a week with
 * no scan simply has no point (the date axis carries the gap). "No scan"
 * must never be synthesized as visibility 0.
 */
function _scanTrendPoint(scan, { activeIds = null, isHidden = null } = {}) {
  // Only the monitor's active prompts count (paused, deleted and locked
  // prompts drop out, like the headline), when the active set is known.
  const results = activeIds
    ? (scan.results || []).filter((r) => activeIds.has(String(r.promptId)))
    : scan.results || [];
  // A scan that answered none of the active prompts says nothing about them:
  // no point (never a synthesized 0).
  if (activeIds && results.length === 0) return null;
  const metrics = _computeScanMetrics({ results, competitorResults: scan.competitorResults }, isHidden);
  const valid = results.flatMap((r) => r.platforms || []).filter((p) => !p.error);
  const mentioned = valid.filter((p) => p.mentioned);
  const cited = valid.filter((p) => p.cited);
  const citationRate = mentioned.length > 0 ? Math.round((cited.length / mentioned.length) * 100) : 0;
  const scores = mentioned.filter((p) => p.sentimentScore != null).map((p) => p.sentimentScore);
  const sentiment = scores.length > 0 ? Math.round(scores.reduce((s, v) => s + v, 0) / scores.length) : null;
  // QA retest 3 (T13 parity): the score the full scan recorded when it
  // finished, the value the dashboard chart and Scan History show ("66/100"),
  // so pausing a prompt later never rewrites a past point. Older scans have
  // no recorded score and keep the computed one.
  const recordedVisibility = Number.isFinite(scan.recorded?.visibility) ? scan.recorded.visibility : null;
  return {
    date: scan.completedAt ? scan.completedAt.toISOString() : null,
    visibility: recordedVisibility ?? metrics.visibility,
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
      if (!p || p.error || !Array.isArray(p.brandRanking) || p.brandRanking.length === 0) continue;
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

// ─── Phase 3: tracker enrichment (engines / funnel / competitors /
//     citations / highlights / prompt detail) ──────────────────────
//
// Everything below ships verbatim to the logged-out public report page and
// the A4 PDF, so it is bounded by design: query-level detail caps at 20
// rows (market guidance: 10–20 priority queries), answer text NEVER lands
// whole — ±200-char excerpts only, max one highlight per kind.

const PROMPT_ROWS_CAP = 20;
const COMPETITORS_CAP = 10; // non-own rows; the own row is always included
const CITATIONS_CAP = 10;
const EXCERPT_RADIUS = 200;
const ENGINE_ORDER = ['chatgpt', 'gemini', 'claude', 'perplexity'];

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
 * ±EXCERPT_RADIUS chars around the first case-insensitive occurrence of
 * `needle` in the cleaned answer text; null when the needle is absent.
 */
function _excerptAround(text, needle) {
  const clean = _cleanAnswerText(text);
  if (!clean || !needle) return null;
  const idx = clean.toLowerCase().indexOf(String(needle).toLowerCase());
  if (idx === -1) return null;
  const start = Math.max(0, idx - EXCERPT_RADIUS);
  const end = Math.min(clean.length, idx + String(needle).length + EXCERPT_RADIUS);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end).trim()}${end < clean.length ? '…' : ''}`;
}

/** Weighted visibility of ONE prompt's platform results (scan-roll-up formula). */
function _promptVisibility(platforms) {
  return _computeScanMetrics({ results: [{ platforms }], competitorResults: [] }).visibility;
}

// ─── What's next: AI-visibility actions (QA retest 2, N7) ────────
//
// The report used to reuse the dashboard's per-prompt on-page SEO tips
// ("Use clear H2/H3 headings", "Add FAQ schema") for the weakest prompt,
// without naming it. A client needs to know WHICH question the brand is
// missing from and WHO is named instead. Deterministic: built from the
// stored answers only, no LLM call.

const ACTIONS_CAP = 3;
const PLATFORM_LABELS = { chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude', perplexity: 'Perplexity' };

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
          text: `${brand} is not mentioned by ${engines} for ${q}; ${rival} is named first there. ` +
            `Next step: a page that answers this question directly and compares ${brand} with ${rival}.`,
        });
      } else {
        cands.push({
          tier: 1, vis, prompt: e.prompt,
          text: `${brand} is not mentioned by ${engines} for ${q}. ` +
            `Next step: a page that answers this question directly, so AI answers have a source that names ${brand}.`,
        });
      }
      continue;
    }

    if (missing.length > 0) {
      const withRival = missing.map((p) => ({ p, r: _firstRival(p, e) })).find((x) => x.r);
      const rivalPart = withRival
        ? `; ${_platformLabel(withRival.p.platformId)} names ${withRival.r.brandName.trim()} first`
        : '';
      cands.push({
        tier: 2, vis, prompt: e.prompt,
        text: `${brand} is named by ${_joinEngines(named.map((p) => p.platformId), 'and')} but not by ` +
          `${_joinEngines(missing.map((p) => p.platformId))} for ${q}${rivalPart}. ` +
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
          `Next step: open the page that answers this question with what sets ${brand} apart from ${first.r.brandName.trim()}.`,
      });
      continue;
    }

    if (!named.some((p) => p.cited)) {
      cands.push({
        tier: 4, vis, prompt: e.prompt,
        text: `${brand} is named but not linked for ${q}. ` +
          `Next step: a page on ${e.domain || 'your site'} that answers this question, so AI answers can cite it.`,
      });
    }
  }
  cands.sort((a, b) => a.tier - b.tier || a.vis - b.vis || a.prompt.localeCompare(b.prompt));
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
function _trackerSources(entries) {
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
  const rows = ranked.slice(0, SOURCES_CAP);
  rows.push(...ranked.slice(SOURCES_CAP).filter((r) => r.isOwn).slice(0, SOURCES_OWN_EXTRA_CAP));
  return { answersWithSources, totalAnswers, rows };
}

/**
 * Report Builder v2: per-engine counts of a (merged) view, the way
 * _trackerEnrichment counts tracker.engines for the current view: one row
 * per engine, `prompts` = the answers it gave, errored answers left out
 * (an outage is not "not named"), sorted by ENGINE_ORDER then id. The caller
 * passes results already filtered to the monitor's active prompts.
 * Display-safe (ids and counts only): it ships to the public payload.
 */
function _baselineEngines(scan) {
  const byEngine = new Map();
  for (const r of (scan && scan.results) || []) {
    for (const p of (r && r.platforms) || []) {
      if (!p || p.error || typeof p.platformId !== 'string' || !p.platformId) continue;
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
 */
function _engineQuestions(views) {
  const byEngine = new Map();
  views.forEach((v, i) => {
    for (const r of (v && v.results) || []) {
      const pid = r && r.promptId != null ? String(r.promptId) : '';
      for (const p of (r && r.platforms) || []) {
        if (!p || p.error || typeof p.platformId !== 'string' || !p.platformId) continue;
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
 * Build the enriched tracker sections from each monitor's current view
 * (each active prompt's latest delivered answer, hidden competitors left
 * out). Returns null when no monitor has an answer (keys stay absent,
 * legacy-safe).
 */
function _trackerEnrichment(perMonitor) {
  const withScans = perMonitor.filter((m) => m.view && m.view.results.length > 0);
  if (withScans.length === 0) return null;
  const multi = perMonitor.length > 1;

  // Flatten to per-prompt entries carrying their monitor context. Errored
  // platform results are excluded everywhere (S71 convention) — and a
  // prompt whose EVERY engine errored is dropped entirely: it has no data,
  // and counting it in the funnel would present a vendor outage as "not
  // mentioned" (data absence masquerading as brand absence).
  const entries = [];
  for (const m of withScans) {
    for (const r of m.view.results) {
      const platforms = (r.platforms || []).filter((p) => !p.error);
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
  if (entries.length === 0) return null;

  // ── Engines: per-platform roll-up (never a blended-only score) ──
  const byEngine = new Map();
  for (const e of entries) {
    for (const p of e.platforms) {
      if (!byEngine.has(p.platformId)) byEngine.set(p.platformId, []);
      byEngine.get(p.platformId).push(p);
    }
  }
  const engineRank = (id) => {
    const i = ENGINE_ORDER.indexOf(id);
    return i === -1 ? ENGINE_ORDER.length : i;
  };
  const engines = [...byEngine.entries()]
    .sort((a, b) => engineRank(a[0]) - engineRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([platformId, ps]) => ({
      platformId,
      prompts: ps.length,
      mentioned: ps.filter((p) => p.mentioned).length,
      cited: ps.filter((p) => p.cited).length,
      visibility: _computeScanMetrics({ results: [{ platforms: ps }], competitorResults: [] }).visibility,
    }));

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
        own.visibility = Math.max(own.visibility, cr.visibility || 0);
        continue;
      }
      const existing = rivals.find((d) => isSameBrand(d.name, name));
      if (existing) {
        existing.mentions += cr.mentions || 0;
        existing.citations += cr.citations || 0;
        existing.visibility = Math.max(existing.visibility, cr.visibility || 0);
        if (name.length > existing.name.length) existing.name = name; // keep longest alias
      } else {
        rivals.push({
          name,
          mentions: cr.mentions || 0,
          citations: cr.citations || 0,
          visibility: cr.visibility || 0,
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
  // Report builder: the brands cut by the cap, as one aggregate, so a share
  // chart can show "Other brands" instead of overstating every listed share.
  const cutRivals = rivals.slice(COMPETITORS_CAP);
  const competitorsOther =
    cutRivals.length > 0
      ? { brands: cutRivals.length, mentions: cutRivals.reduce((s, r) => s + (r.mentions || 0), 0) }
      : null;

  // ── Citations won: the client's OWN pages the AI actually linked ──
  const citationsWon = [];
  const seenUrls = new Set();
  for (const e of entries) {
    for (const p of e.platforms) {
      for (const url of p.citedUrls || []) {
        if (seenUrls.has(url) || !urlMatchesDomain(url, e.domain)) continue;
        seenUrls.add(url);
        citationsWon.push({ url, prompt: _truncate(e.prompt, 120), platformId: p.platformId });
      }
    }
  }

  // ── Highlights: max one per kind, deterministic picks ──
  const scored = entries.map((e) => ({ e, vis: _promptVisibility(e.platforms) }));
  const highlights = [];

  // win: best-visibility prompt where an engine mentioned AND cited us
  const wins = scored
    .filter(({ e }) => e.platforms.some((p) => p.mentioned && p.cited && p.aiResponse))
    .sort((a, b) => b.vis - a.vis || a.e.prompt.localeCompare(b.e.prompt));
  for (const { e } of wins) {
    const p = e.platforms.find((pl) => pl.mentioned && pl.cited && pl.aiResponse);
    const excerpt = e.ownBrand ? _excerptAround(p.aiResponse, e.ownBrand) : null;
    if (excerpt) {
      highlights.push({ kind: 'win', prompt: _truncate(e.prompt, 160), platformId: p.platformId, excerpt });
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
      excerpt: c.excerpt,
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
      excerpt: _truncate(c.clean, EXCERPT_RADIUS * 2),
    });
  }

  // ── Prompt detail: capped table, best-visibility first, never silent ──
  const rows = [...scored]
    .sort((a, b) => b.vis - a.vis || a.e.prompt.localeCompare(b.e.prompt))
    .slice(0, PROMPT_ROWS_CAP)
    .map(({ e, vis }) => ({
      prompt: _truncate(e.prompt, 200),
      ...(multi ? { monitor: e.monitorName } : {}),
      visibility: vis,
      engines: e.platforms.map((p) => ({
        platformId: p.platformId,
        mentioned: !!p.mentioned,
        cited: !!p.cited,
        position: p.position ?? null,
      })),
    }));

  // ── What's next: AI-visibility actions that name the prompt (and the
  // rival named first in that answer). Deterministic, no LLM call. The key
  // keeps its old name so old snapshots and clients render unchanged.
  const promptSuggestions = _aiVisibilityActions(scored);

  // ── Sources: the domains the answers cite (report builder) ──
  const sources = _trackerSources(entries);

  return {
    engines,
    funnel,
    competitors,
    ...(competitorsOther ? { competitorsOther } : {}),
    citationsWon: citationsWon.slice(0, CITATIONS_CAP),
    highlights,
    promptsDetail: { totalTracked: entries.length, rows },
    ...(promptSuggestions.length > 0 ? { promptSuggestions } : {}),
    ...(sources ? { sources } : {}),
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
const VIEW_BASELINE_PROJECTION =
  'completedAt results.promptId results.platforms.platformId results.platforms.mentioned ' +
  'results.platforms.cited results.platforms.error';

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
  if (!latestScan) return { view: null, activeIds: null, baseView: null };
  const prompts = await AiTrackerPrompt.find({
    trackerId: tracker._id,
    active: { $ne: false },
    locked: { $ne: true },
  })
    .select('_id lastScannedAt')
    .limit(VIEW_PROMPTS_CAP)
    .lean();
  const activeIds = new Set((prompts || []).map((p) => String(p._id)));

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
  }

  const ownBrand = tracker.domain ? extractBrand(tracker.domain) : null;
  // QA retest 3 (T4): the same read-time names as the dashboard: canonical
  // and merged ("Zoho CRM" → "Zoho", "HubSpot" + "HubSpot CRM" one row),
  // review sites and integration partners dropped (the answers are loaded
  // for the view's results). A report built from older scans named brands
  // the way those scans stored them ("TechRadar", "Salesforce Sales Cloud").
  if (ownBrand) normalizeScansInPlace(carryScans, ownBrand);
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
  return { view, activeIds, baseView };
}

async function _aggregateTracker(workspaceId, { start, end }) {
  // Sorted by name so monitorsDetail ordering is deterministic across
  // regenerations (stable PDF/page ordering; find() natural order is not).
  const trackers = await AiTracker.find({ workspaceId })
    .select('_id name domain dismissedCompetitors')
    .sort({ name: 1 })
    .lean();
  if (!trackers || trackers.length === 0) return null;

  // Per-monitor aggregation. Pre-fix this was one findOne across every
  // trackerId — a multi-monitor workspace reported whichever monitor
  // happened to scan last while claiming `monitors: N` coverage.
  // completedAt < periodEnd on the latest scan keeps historical reports
  // stable: a June report must never absorb July scans.
  const perMonitor = await Promise.all(
    trackers.map(async (t) => {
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
      const { view, activeIds, baseView } = await _loadMonitorView(t, latestScan, hidden, {
        start, end, baselineAt: baselineScan ? baselineScan.completedAt : null,
      });
      const brandName = brandDisplayName(view ? view.results : [], t.domain);
      // Low fix (L5): trend points and the baseline count the competitor
      // totals the dashboard counts (review sites and integration partners
      // out), not the totals as older scans stored them.
      const ownBrand = t.domain ? extractBrand(t.domain) : null;
      const metricScans = [baselineScan, ...(trendScans || [])].filter(Boolean);
      if (ownBrand) normalizeScansInPlace(metricScans, ownBrand);
      for (const s of metricScans) s.competitorResults = _cleanCompetitorRows(s, ownBrand);
      return { tracker: t, scansInPeriod, latestScan, baselineScan, trendScans, view, baseView, activeIds, hidden, isHidden, brandName, allRuns };
    })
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
    latest: m.latestScan && m.view && m.view.results.length > 0
      ? {
          ..._computeScanMetrics(m.view),
          scannedAt: m.latestScan.completedAt || null,
        }
      : null,
  }));

  // Workspace roll-up across every monitor's view (not just the most
  // recently scanned monitor). scannedAt keeps its old semantic: the newest
  // completedAt as of period end.
  const withScans = perMonitor.filter((m) => m.latestScan && m.view && m.view.results.length > 0);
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
    const opts = { activeIds: m.activeIds, isHidden: m.isHidden };
    // A refresh-only monitor (allRuns): each run re-asks one prompt, so a
    // point is the view at that run (every prompt's latest answer so far),
    // the dashboard's carry-forward, never one prompt alone.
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
      const results = m.activeIds
        ? (m.baselineScan.results || []).filter((r) => m.activeIds.has(String(r.promptId)))
        : m.baselineScan.results || [];
      if (m.activeIds && results.length === 0) return null;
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
    baseline = { ..._computeScanMetrics(merged), scannedAt, ...(engines ? { engines } : {}) };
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

/**
 * One month's Search Console totals from its rows, one row per site:
 * clicks and impressions summed; CTR and position the unweighted means
 * across sites, rounded like the rows (2 and 1 decimals); dataThrough the
 * date through which EVERY site's numbers are complete (min rangeEnd, null
 * when no row has one). The headline and gsc.history both reduce through
 * here, so a month reads the same in both. `rows` is never empty.
 */
function _reduceGscRows(rows) {
  const total = (list, field) => list.reduce((s, r) => s + (r[field] || 0), 0);
  // CTR and position are means over the sites that had impressions this
  // month. A site with no impressions gets a 0 row from the sync; counting
  // it would pull the average position toward 0 (looks better) and dilute
  // CTR. No site with impressions keeps the historical "no data" value 0,
  // which readers show as n/a.
  const ranked = rows.filter((r) => (r.impressions || 0) > 0);
  return {
    sites: rows.length,
    clicks: total(rows, 'clicks'),
    impressions: total(rows, 'impressions'),
    ctr: ranked.length ? Math.round((total(ranked, 'ctr') / ranked.length) * 100) / 100 : 0,
    position: ranked.length ? Math.round((total(ranked, 'position') / ranked.length) * 10) / 10 : 0,
    dataThrough: rows.reduce((min, r) => {
      const e = r.rangeEnd;
      return e && (!min || e < min) ? e : min;
    }, null),
  };
}

async function _aggregateGsc(workspaceId, period) {
  // Phase 2: prefer the persisted per-calendar-month rows (written by the
  // GSC sync and the daily cron sweep) — the NAMED month's real numbers,
  // stable across regenerations.
  const rows = await GscPeriodStat.find({ workspaceId, period }).lean();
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
      // avgCtr / avgPosition average only the sites with impressions
      // (_reduceGscRows). Reports made before that change averaged every
      // site; gsc.history reads this to tell the two apart.
      ratesOverRankedSites: true,
      updatedAt,
      ...(month.dataThrough ? { dataThrough: month.dataThrough } : {}),
      ...(topQueries.length > 0 ? { topQueries } : {}),
    };
  }

  // Fallback: Site.snapshotStats is a trailing-28d-at-last-sync window —
  // NOT the report period's data. Flagged approximate so the UI can label
  // it honestly instead of presenting current numbers under a past month.
  const sites = await Site.find({ workspaceId }).select('url snapshotStats').lean();
  const withStats = (sites || []).filter((s) => s.snapshotStats);
  if (withStats.length === 0) return null; // no local GSC data → gsc: null

  // The same sums and means as a month of rows (snapshotStats has no coverage date).
  const totals = _reduceGscRows(withStats.map((x) => x.snapshotStats));
  const updatedAt = withStats.reduce((latest, x) => {
    const u = x.snapshotStats.updatedAt;
    return u && (!latest || u > latest) ? u : latest;
  }, null);

  return {
    sites: totals.sites,
    clicks: totals.clicks,
    impressions: totals.impressions,
    avgCtr: totals.ctr,
    avgPosition: totals.position,
    ratesOverRankedSites: true,
    updatedAt,
    approximate: true,
  };
}

// ─── Report builder: Search Console month by month (gsc.history) ───

const GSC_HISTORY_MONTHS = 12;
// One row per site per month: only what a point needs.
const GSC_HISTORY_FIELDS = 'period clicks impressions ctr position rangeEnd';
// An earlier report's own month, for the months whose rows are gone or
// cover fewer sites than that report did. `sites` and the formula marker
// decide which months it fills and whether its CTR and position are used.
const GSC_REPORT_FIELDS =
  'period data.gsc.sites data.gsc.clicks data.gsc.impressions data.gsc.avgCtr data.gsc.avgPosition ' +
  'data.gsc.ratesOverRankedSites data.gsc.dataThrough';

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
 * averaged them over the sites with impressions, like every point built
 * from rows: it carries ratesOverRankedSites, or it had one site (both
 * formulas agree there). Otherwise they are null (no data), so one series
 * never mixes the old all-sites mean with the new one.
 */
function _storedGscPoint(period, g) {
  const sameRates = g.ratesOverRankedSites === true || g.sites === 1;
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
 *  - One read of the window's GscPeriodStat rows. Each month reduces its
 *    rows exactly like the headline (_reduceGscRows).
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
async function _aggregateGscHistory(workspaceId, period, gsc) {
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
 * open (section omitted).
 */
async function _aggregateOpportunities(workspaceId) {
  const fetchTop = (source) =>
    Opportunity.find({ workspaceId, status: 'open', source })
      .sort({ 'metrics.potentialClicks': -1, _id: 1 }) // _id: deterministic tiebreak
      .limit(3)
      .select('source query page topQuery metrics')
      .lean();

  const [gaps, striking] = await Promise.all([
    fetchTop('ai_citation_gap'),
    fetchTop('gsc_striking'),
  ]);
  const rows = [...(gaps || []), ...(striking || [])];
  if (rows.length === 0) return null;

  return rows.slice(0, 3).map((o) => ({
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
 * has a previous count. null when no comparison is possible at all.
 */
async function _computeDeltas(data, workspaceId, period) {
  const prevPeriod = previousPeriod(periodBounds(period).start);
  const prevBounds = periodBounds(prevPeriod);
  const d = (current, previous) => ({ current, previous, delta: current - previous });

  let tracker = null;
  const latest = data.tracker && data.tracker.latest;
  const baseline = data.tracker && data.tracker.baseline;
  if (latest && baseline) {
    tracker = {
      visibility: d(latest.visibility, baseline.visibility),
      mentionRate: d(latest.mentionRate, baseline.mentionRate),
      shareOfVoice: d(latest.shareOfVoice, baseline.shareOfVoice),
    };
  }

  let gsc = null;
  if (data.gsc && !data.gsc.approximate) {
    const prevRows = await GscPeriodStat.find({ workspaceId, period: prevPeriod }).lean();
    if (prevRows.length > 0) {
      const prevClicks = prevRows.reduce((s, r) => s + (r.clicks || 0), 0);
      const prevImpressions = prevRows.reduce((s, r) => s + (r.impressions || 0), 0);
      gsc = {
        clicks: d(data.gsc.clicks, prevClicks),
        impressions: d(data.gsc.impressions, prevImpressions),
      };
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

  if (!tracker && !gsc && !content) return null;
  return { tracker, gsc, content };
}

// ─── Snapshot generation ────────────────────────────────────────

/**
 * Build (or rebuild) the report for a workspace + period. Idempotent —
 * upserts the unique {workspaceId, period} row. Never throws for a failing
 * data source; only for invalid period / missing workspace.
 */
async function generateSnapshot(workspaceId, period, { commentary } = {}) {
  if (!isValidPeriod(period)) {
    const err = new Error('Invalid period: expected YYYY-MM');
    err.status = 400;
    throw err;
  }

  const workspace = await Workspace.findById(workspaceId).select('name organizationId').lean();
  if (!workspace) {
    const err = new Error('Workspace not found');
    err.status = 404;
    throw err;
  }

  if (commentary !== undefined) _validateCommentary(commentary);

  const bounds = periodBounds(period);
  const data = {
    workspaceName: workspace.name || 'Workspace',
    content: null,
    tracker: null,
    gsc: null,
    outcomes: null,
  };
  const sourceErrors = [];

  // Each source is independent — one failing must not lose the others.
  try {
    data.content = await _aggregateContent(workspaceId, bounds);
  } catch (err) {
    sourceErrors.push({ source: 'content', error: err.message });
  }
  try {
    data.tracker = await _aggregateTracker(workspaceId, bounds);
  } catch (err) {
    sourceErrors.push({ source: 'tracker', error: err.message });
  }
  data.reportTitle = reportTitleFor(data.workspaceName, data.tracker);
  try {
    data.gsc = await _aggregateGsc(workspaceId, period);
  } catch (err) {
    sourceErrors.push({ source: 'gsc', error: err.message });
  }
  // Report builder: Search Console month by month, on real period numbers
  // only (never the approximate fallback). Its own source: a failure here
  // keeps the headline numbers above.
  if (data.gsc && !data.gsc.approximate) {
    try {
      const history = await _aggregateGscHistory(workspaceId, period, data.gsc);
      if (history) data.gsc.history = history;
    } catch (err) {
      sourceErrors.push({ source: 'gsc_history', error: err.message });
    }
  }
  // Rec 14: per-content before/after deltas for contents with ≥2 outcome
  // snapshots ≥14 days apart (namespace require so tests can stub it).
  try {
    const outcomeService = require('./outcomeService');
    const rows = await outcomeService.getReportDeltas(workspaceId);
    data.outcomes = rows.length > 0 ? { deltas: rows } : null;
  } catch (err) {
    sourceErrors.push({ source: 'outcomes', error: err.message });
  }
  // Phase 4: top open opportunities for "What's next" (AEO gaps first).
  try {
    // QA retest 3 (T11): SEO page rows only when this report has Search
    // Console data (gsc is aggregated above).
    data.opportunities = _reportOpportunities(await _aggregateOpportunities(workspaceId), data.gsc);
  } catch (err) {
    data.opportunities = null;
    sourceErrors.push({ source: 'opportunities', error: err.message });
  }
  // Phase 4: headline deltas vs the previous period. Runs LAST — it reads
  // the sections above (tracker.latest/baseline, gsc, content) and only
  // queries for the previous-period counterparts.
  try {
    data.deltas = await _computeDeltas(data, workspaceId, period);
  } catch (err) {
    data.deltas = null;
    sourceErrors.push({ source: 'deltas', error: err.message });
  }

  // Phase 5: a provided commentary wins; otherwise carry the existing
  // snapshot's text forward — a full regenerate must never wipe the human
  // narrative. Empty string explicitly clears. Read JUST BEFORE the upsert
  // so a commentary edit landing during the (multi-second) aggregation
  // above isn't stomped by a stale pre-read; the residual race window is
  // one event-loop tick. Carried-forward legacy text is deliberately NOT
  // re-validated — regeneration must never brick on old data.
  const existing = await ReportSnapshot.findOne({ workspaceId, period })
    .select('data.commentary')
    .lean();
  const commentaryValue = commentary !== undefined ? commentary : existing?.data?.commentary;
  if (typeof commentaryValue === 'string' && commentaryValue.trim() !== '') {
    data.commentary = commentaryValue;
  }

  if (sourceErrors.length > 0) data.sourceErrors = sourceErrors;

  return ReportSnapshot.findOneAndUpdate(
    { workspaceId, period },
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
      const actions = kept.length > 0 ? kept : _actionsFromPromptRows(tracker);
      const next = { ...tracker };
      if (actions.length > 0) next.promptSuggestions = actions;
      else delete next.promptSuggestions;
      out.tracker = next;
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
      const excerpt = _cleanAnswerText(h.excerpt);
      if (excerpt === h.excerpt) return h;
      changed = true;
      return { ...h, excerpt };
    });
    if (changed) out.tracker = { ...(out.tracker || tracker), highlights: cleaned };
  }

  if ('opportunities' in data) out.opportunities = _reportOpportunities(data.opportunities, data.gsc);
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

/**
 * Mint a share token for a report. Only the hash is stored — the raw token
 * exists solely in the returned URL. `ttlDays` may be fractional (the PDF
 * renderer mints 15-minute internal tokens). `designId` (Report Builder)
 * binds the link to a ReportDesign layout; callers validate that it belongs
 * to the report's workspace, and resolvePublicReport re-checks the tenant.
 */
async function createShare(
  reportId,
  { ttlDays = DEFAULT_SHARE_TTL_DAYS, internal = false, createdBy = null, designId = null } = {}
) {
  const report = await ReportSnapshot.findById(reportId).select('workspaceId organizationId').lean();
  if (!report) {
    const err = new Error('Report not found');
    err.status = 404;
    throw err;
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const share = await ReportShare.create({
    reportId,
    workspaceId: report.workspaceId,
    organizationId: report.organizationId || null,
    tokenHash: ReportShare.hashToken(rawToken),
    expiresAt: new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000),
    createdBy,
    internal,
    designId: designId || null,
  });

  return { share, rawToken };
}

/**
 * sourceErrors entries only the Report Builder reads: gsc.history feeds its
 * charts and sparklines, never the classic layout. resolvePublicReport keeps
 * them out of sourcesUnavailable; the snapshot still records them.
 */
const BUILDER_ONLY_SOURCES = new Set(['gsc_history']);

/**
 * Resolve a raw share token into the PUBLIC report payload — display-safe
 * only: no ObjectIds, no token hashes, no org internals. Brand comes from
 * brandService so white-label tenants' clients see the agency identity.
 * Returns { report, brand, design? } (design { doc } only for a share bound
 * to a live Report Builder design), or null for invalid/expired tokens
 * (controller maps to 404).
 */
async function resolvePublicReport(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;

  const share = await ReportShare.findValidByToken(rawToken);
  if (!share) return null;

  const snapshot = await ReportSnapshot.findById(share.reportId).lean();
  if (!snapshot) return null;

  // Wave 1 (§4b): the ONLY place an end-client open can be measured — the
  // public page is logged out, so the client observe pipeline can never see
  // it. internal:true shares are the PDF renderer's own headless loads and
  // MUST be excluded or every PDF export inflates the open count. shareId
  // enables opens-per-link. Fire-and-forget; no user identity exists here.
  if (!share.internal) {
    const { recordObservation } = require('../controllers/observeController');
    recordObservation('report_share_opened', {
      shareId: String(share._id),
      orgId: share.organizationId || null,
    });
  }

  let brand = null;
  try {
    const resolved = await brandService.getBrandForOrg(snapshot.organizationId || null);
    const b = resolved.brand || {};
    brand = {
      productName: b.productName || 'SupaRank',
      logoUrl: b.logoUrl || '',
      logoIconUrl: b.logoIconUrl || '',
      faviconUrl: b.faviconUrl || '',
      primaryColor: b.primaryColor || '#2B5BE8',
      hideAttribution: Boolean(b.hideAttribution),
    };
  } catch (err) {
    console.error('[reports] brand lookup failed for public report:', err.message);
  }

  // Phase 5: deny-by-default. Only keys the public page is designed to
  // render cross the auth boundary — a future baked field must be added
  // HERE deliberately (spread-by-default is how internals leak). Keys keep
  // their stored value (including null: the UI renders "not included"
  // cards from null sections).
  const PUBLIC_REPORT_KEYS = ['content', 'tracker', 'gsc', 'outcomes', 'opportunities', 'deltas'];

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
  if (typeof data.commentary === 'string' && data.commentary.trim() !== '') {
    report.commentary = data.commentary;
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

  // Report Builder: a link minted for a design renders that layout. Tenant
  // check: the design must live in the share's own workspace. Explicit
  // allowlist { doc } (no design name, no ids, no authors); getDesignForShare
  // re-sanitizes the doc on the way out and blanks every page name (editor
  // labels the page never renders). A deleted design, or a failed lookup,
  // leaves the key off and the page renders the classic layout.
  let design = null;
  if (share.designId) {
    try {
      const reportDesignService = require('./reportDesignService');
      const found = await reportDesignService.getDesignForShare(share.designId, share.workspaceId);
      if (found) design = { doc: found.doc };
    } catch (err) {
      console.error('[reports] design lookup failed for public report:', err.message);
    }
  }

  return design ? { report, brand, design } : { report, brand };
}

/** Revoke every user-facing share for a report (internal PDF rows survive). */
function revokeShares(reportId) {
  return ReportShare.deleteMany({ reportId, internal: { $ne: true } });
}

/**
 * Invariant: ONE live public link per report. Revokes all non-internal
 * shares, then mints a fresh one — every caller that creates a user-facing
 * share (controller re-share, monthly cron) must go through this so DELETE
 * /share reliably kills all access. `opts` pass through to createShare
 * unchanged, including the Report Builder `designId`.
 */
async function rotateShare(reportId, opts = {}) {
  await revokeShares(reportId);
  return createShare(reportId, opts);
}

/** Set of reportIds (as strings) that currently have a live public share. */
async function findSharedReportIds(workspaceId) {
  const rows = await ReportShare.find({
    workspaceId,
    internal: { $ne: true },
    expiresAt: { $gt: new Date() },
  })
    .select('reportId')
    .lean();
  return new Set(rows.map((r) => String(r.reportId)));
}

module.exports = {
  PERIOD_RE,
  isValidPeriod,
  periodBounds,
  currentPeriod,
  previousPeriod,
  formatPeriodLabel,
  generateSnapshot,
  updateCommentary,
  COMMENTARY_MAX_LENGTH,
  getSnapshots,
  createShare,
  rotateShare,
  resolvePublicReport,
  revokeShares,
  findSharedReportIds,
  DEFAULT_SHARE_TTL_DAYS,
  reportTitleFor,
  presentReportData,
  // Exposed for unit tests (pure functions).
  _aiVisibilityActions,
  _scanTrendPoint,
  _cleanAnswerText,
  SCAN_METRICS_PROJECTION,
  // Report builder data (gsc.history, tracker.sources), for unit tests.
  _reduceGscRows,
  _aggregateGscHistory,
  _shiftPeriod,
  _isPartialMonth,
  _trackerSources,
  _sourceHost,
  // Report Builder v2: per-engine baseline counts, for unit tests.
  _baselineEngines,
};
