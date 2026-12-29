const crypto = require('crypto');
const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const Content = require('../models/Content');
const AiTrackerCompetitor = require('../models/AiTrackerCompetitor');
const AiTrackerScan = require('../models/AiTrackerScan');
const Workspace = require('../models/Workspace');
const User = require('../models/User');
const { runScan, aggregateCompetitors, isSameBrand, normalizeBrandKey, canonicalBrandName, getAvailablePlatformIdsSilent, urlMatchesDomain, extractBrand, normalizeCitationUrl, isNonCompetitorBrand, isPublisherName } = require('../services/aiTrackerScanEngine');
// QA 19 Dec (M5): scan checks and the one server-side time-left estimate.
const scanProgressSvc = require('../services/aiTrackerScanProgress');
const scanSlots = require('../services/aiTrackerScanSlots');
// The engine ids (Google surfaces added ai_overview / ai_mode): one list for
// validation, defaults and the platform display below; googleMarket() is the
// market the Google engines are asked in (a pure env read).
const { PLATFORM_IDS, GOOGLE_PLATFORM_IDS, platformName, googleMarket, googleCountryOf } = require('../config/aiTrackerEngines');
const { ownCitationTotals } = require('../services/aiTrackerCitations');
const { isQuestionKeyword } = require('../services/keywordService');
// The read-side view shared with the client report (QA retest 2, N7).
const aiTrackerView = require('../services/aiTrackerView');
const { promptDelivered, buildEffectiveScan, brandDisplayName, isBrandedPrompt } = aiTrackerView;
// Retest 3 (T1/T4/T15): the read-time brand helpers (lane A,
// services/aiTrackerView). Read through the module object so the controller
// loads whatever order the modules are required in.
//  - normalizeScansInPlace: every brand list canonical and merged, the
//    non-competitors dropped, `rank`/`rankTotal`/`ownSubjectOnly` derived.
//  - remeasurePlatform: an answer measured again with the current rule.
//  - brandNameResolver: brand → the competitor table's display name.
function normalizeScans(scans, ownBrand) {
  require('../services/aiTrackerAnswerRepair').repairScansInPlace(scans, { ownBrand }); // Test report Dec 19 (C1, H2, H3, M1, M2, M3): stored answers read clean; v3 C2: a Google mention only a chip made goes
  if (ownBrand && Array.isArray(scans) && scans.length > 0) aiTrackerView.normalizeScansInPlace(scans, ownBrand);
  // v3 lane G (UX #1 "This is my site", UX #2): with the monitor's brand
  // profile in scope (the dashboard runs inside brandProfile.runWithTracker),
  // stored answers that cite another own domain count as citing you.
  brandProfile.creditOwnDomainsInPlace(scans, urlMatchesDomain);
}
function remeasurePlatform(plat, ownBrand) {
  return aiTrackerView.remeasurePlatform(plat, ownBrand);
}
function tableNameResolver(tableNames) {
  return aiTrackerView.brandNameResolver((tableNames || []).filter((n) => typeof n === 'string' && n.trim()));
}
const UsageTracker = require('../models/UsageTracker');
const UserUsageTracker = require('../models/UserUsageTracker');
const WorkspaceUsageTracker = require('../models/WorkspaceUsageTracker');
const tierService = require('../services/tierService');
const freeBundle = require('../services/freeBundle');
const workspaceQuotaService = require('../services/workspaceQuotaService');
const creditService = require('../services/creditService');
const { resolveCredits } = require('../config/creditRules');
const { sendEmail } = require('../utils/emailService');
const notificationService = require('../services/notificationService');
const { applyCustomTemplate } = require('./emailPortalController');
// UX pass (manage lane): prompt engine guard and subject-only suggestion rules.
const promptRules = require('../services/aiTrackerPromptRules');
// v3 lane G: the brand profile (aliases, own domains, look-alikes) + M7 domain input.
const brandProfile = require('../services/aiTrackerBrandProfile');
// px/SPEC.md T1: the org's active-prompt pool (count + write under orgLock).
const promptCapacity = require('../services/trackerPromptCapacity');

// Copy review: refusals name the plan as the pricing page does ("Pro", not
// the tier id "professional"). The monthly prompt counter is a churn guard
// now (new prompts a month), not the plan's headline prompt allowance.
function planLabel(tier) {
  return (promptCapacity.PLAN_LABEL && promptCapacity.PLAN_LABEL[tier]) || tier;
}
function promptChurnMessage(tier, config, used) {
  const limit = config.maxAiTrackerPromptsPerMonth;
  if ((config.aiTrackerPromptLimitType || 'monthly') === 'lifetime') {
    return `Your ${planLabel(tier)} plan includes ${limit} AI Tracker prompts. You have used ${used}.`;
  }
  return `Your ${planLabel(tier)} plan adds up to ${limit} new prompts a month. You added ${used} this month.`;
}
// Tracker 2.0 (T4): per-engine cadence (pure rules) and write-time carry-forward.
const trackerCadence = require('../services/aiTrackerCadence');
const trackerCarry = require('../services/aiTrackerCarry');

// ─── Dev time scale (accelerate frequencies for testing, 1 = real time) ───
// Set via POST /api/dev/set-time-scale { scale: 200 }
// Scale 200 → Daily≈7min, Weekly≈50min relative to scan duration
// Persisted to .dev-time-scale so it survives server restarts
const _fs = require('fs');
const _path = require('path');
const _scaleFile = _path.join(__dirname, '..', '.dev-time-scale');
let _devTimeScale = 1;
try { const saved = Number(_fs.readFileSync(_scaleFile, 'utf8')); if (saved > 1) { _devTimeScale = saved; console.log(`[dev] restored time scale: ${saved}x`); } } catch { /* no saved scale */ }
const setDevTimeScale = (n) => {
  _devTimeScale = Math.max(1, Number(n) || 1);
  try { _fs.writeFileSync(_scaleFile, String(_devTimeScale)); } catch { /* dev-only persistence, best effort */ }
};
const getDevTimeScale = () => _devTimeScale;

// ─── Platform display config (returned in platformStats) ──────────────────

const PLATFORM_DISPLAY = [
  {
    platformId: 'chatgpt', name: 'ChatGPT', letter: 'G',
    color: 'text-emerald-600', bgColor: 'bg-emerald-50', borderColor: 'border-emerald-200',
  },
  {
    platformId: 'gemini', name: 'Gemini', letter: 'G',
    color: 'text-blue-600', bgColor: 'bg-blue-50', borderColor: 'border-blue-200',
  },
  {
    platformId: 'claude', name: 'Claude', letter: 'C',
    color: 'text-amber-600', bgColor: 'bg-amber-50', borderColor: 'border-amber-200',
  },
  {
    platformId: 'perplexity', name: 'Perplexity', letter: 'P',
    color: 'text-cyan-600', bgColor: 'bg-cyan-50', borderColor: 'border-cyan-200',
  },
  // Google surfaces (read through DataForSEO). Same order as PLATFORM_IDS.
  {
    platformId: 'ai_overview', name: 'AI Overviews', letter: 'G',
    color: 'text-violet-600', bgColor: 'bg-violet-50', borderColor: 'border-violet-200',
  },
  {
    platformId: 'ai_mode', name: 'AI Mode', letter: 'G',
    color: 'text-rose-600', bgColor: 'bg-rose-50', borderColor: 'border-rose-200',
  },
];

// Escape user-controlled strings for embedding in HTML attribute or content
// contexts in the scan-summary email. Prevents F4-23 — a malicious editor in
// a multi-member workspace inserting <style>/<script> via a prompt or monitor
// name. Used at every interpolation site that mixes user data into HTML.
function htmlEscape(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Workspace resolved by permissions middleware (req.workspace).

// ─── Helper: validate ObjectId format ─────────────────────────────────────

const OBJECTID_RE = /^[0-9a-fA-F]{24}$/;
function isValidObjectId(id) { return typeof id === 'string' && OBJECTID_RE.test(id); }

// ─── Helper: resolve tracker from workspace (legacy single-monitor) ──────

async function resolveTracker(workspace, res) {
  const tracker = await AiTracker.findOne({ workspaceId: workspace._id });
  if (!tracker) {
    res.status(404).json({ error: 'AI Tracker not found' });
    return null;
  }
  return tracker;
}

// ─── Helper: resolve monitor by ID (multi-monitor) ──────────────────────

async function resolveMonitor(req, workspace, res) {
  const { monitorId } = req.params;
  if (!monitorId || !monitorId.match(/^[0-9a-fA-F]{24}$/)) {
    res.status(400).json({ error: 'Invalid monitor ID' });
    return null;
  }
  const tracker = await AiTracker.findOne({ _id: monitorId, workspaceId: workspace._id });
  if (!tracker) {
    res.status(404).json({ error: 'Monitor not found' });
    return null;
  }
  return tracker;
}

// ═══════════════════════════════════════════════════════════════════════════
// DERIVED DATA COMPUTATION
// ═══════════════════════════════════════════════════════════════════════════

// Valid prompt frequency values
const VALID_FREQUENCIES = ['Daily', 'Weekly', 'Bi-weekly', 'Monthly'];

// Check if 'Daily' frequency is allowed for this workspace's tier
async function isDailyFrequencyAllowed(workspace) {
  if (!workspace.organizationId) return false;
  const { config } = await tierService.getOrgTierConfig(workspace.organizationId);
  return config?.aiTrackerRefreshInterval === 'daily';
}

// The visibility score (and its weights) live in services/aiTrackerVisibility,
// shared with the client report so both show the same number (QA H7: an
// unmeasured rank no longer counts as position score 50).
// AI Tracker UX audit (D1/D2): the Visibility score is the average of the
// prompt scores (averagePromptVisibility); subject-only answers are not
// scorable. Every score below goes through these helpers.
// Google surfaces: isMeasured(p) = the engine answered AND there is an answer
// to score. A noAnswer result (Google showed no AI Overview / AI Mode answer)
// is left out of every metric exactly like an errored one, while delivery,
// billing and the schedule keep counting it (promptDelivered uses !p.error).
// A prompt with nothing measured has no score for its own reason, "No AI
// answer" (promptNullReason / scoreNullReason 'no_answer'), never "Not scored"
// (the subject-only reason).
const {
  computeWeightedVisibility, promptVisibility, averagePromptVisibility, averageAnswerVisibility, SCORE_VERSION,
  trendPointScore, isMeasured, promptNullReason, scoreNullReason,
} = require('../services/aiTrackerVisibility');
// UX audit H7/H2: action items with stable keys, per-item uplift, per-engine
// lists and the team's done / dismissed / started states.
const AiTrackerActionState = require('../models/AiTrackerActionState');
const {
  generateActionItems, viewForEngine, applyActionStates, openActionItems, settledKeys, actionItemScopes,
  ACTION_KEY_RE, ACTION_ITEMS_MAX, ENGINE_ORDER, promptIdOfKey,
} = require('../services/aiTrackerActionItems');

/**
 * The pooled headline numbers of a set of prompt results (every answer of
 * every prompt counts once): mention rate, citation rate, share of voice,
 * average sentiment, average position and the own-domain citation count.
 * Shared by the headline metrics and by every trend point, so the stat cards,
 * their history and their deltas all come from the same stored scan values.
 * (QA M3: the cards averaged per-prompt rates instead, 20% vs the pooled 22%;
 * S2: the citation-count delta summed per-prompt rate changes.)
 */
/**
 * Retest 3 (R1): the brand's real place in one answer (1 = named first) and
 * the answer's list length, or nulls when the answer does not mention it or
 * was never ranked. Stored `rank`/`rankTotal` (new scans, or set on read by
 * normalizeScansInPlace) first, else the place in the brand list. Never the
 * scaled 1-10 `position`.
 */
function realRankOf(p) {
  if (!isMeasured(p) || !p.mentioned) return { rank: null, rankTotal: null };
  if (Number.isFinite(p.rank) && p.rank >= 1) {
    // Fix round (FE review LOW): with no stored total, the answer's brand
    // list gives it ("3rd of 5", not a bare "3rd") when it is long enough.
    const listLen = !p.analysisDegraded && Array.isArray(p.brandRanking) ? p.brandRanking.length : 0;
    const total = Number.isFinite(p.rankTotal) && p.rankTotal >= p.rank ? p.rankTotal : (listLen >= p.rank ? listLen : null);
    return { rank: p.rank, rankTotal: total };
  }
  if (!p.analysisDegraded && Array.isArray(p.brandRanking) && p.brandRanking.length > 0) {
    const i = p.brandRanking.findIndex((b) => b && b.isTargetBrand);
    if (i >= 0) return { rank: i + 1, rankTotal: p.brandRanking.length };
  }
  return { rank: null, rankTotal: null };
}

/** Average real rank over answers (one decimal), or null when none is ranked. */
function averageRealRank(platforms) {
  const ranks = [];
  for (const p of platforms || []) {
    const { rank } = realRankOf(p);
    if (rank != null) ranks.push(rank);
  }
  return ranks.length > 0 ? Math.round((ranks.reduce((s, v) => s + v, 0) / ranks.length) * 10) / 10 : null;
}

function pooledMetrics(results, competitorResults, domain) {
  let totalMentions = 0;
  let totalCitations = 0;
  let totalValid = 0;
  for (const r of results) {
    for (const p of (r.platforms || [])) {
      // Google surfaces: no AI answer is not "not mentioned" (left out).
      if (!isMeasured(p)) continue;
      totalValid++;
      if (p.mentioned) totalMentions++;
      // Gate A2: a citation counts toward the rate only when the answer also
      // mentions you (the rate is of the answers that mention you; an answer
      // can cite your site without naming you, which made it pass 100).
      if (p.mentioned && p.cited) totalCitations++;
    }
  }
  const mentionRate = totalValid > 0 ? Math.round((totalMentions / totalValid) * 100) : 0;
  const citationRate = totalMentions > 0 ? Math.round((totalCitations / totalMentions) * 100) : 0;

  // Share of voice: own mentions vs all brand mentions. F6-01: when the
  // own-brand row is missing (legacy scans), the denominator adds the own
  // mentions so the ratio stays within [0,1]; a missing `mentions` counts 0.
  const ownCompResult = (competitorResults || []).find((cr) => cr.isOwn);
  const ownMentions = ownCompResult ? (ownCompResult.mentions || 0) : totalMentions;
  const allCompMentions = (competitorResults || []).reduce((sum, cr) => sum + (cr.mentions || 0), 0);
  const denom = ownCompResult ? allCompMentions : (allCompMentions + ownMentions);
  const shareOfVoice = denom > 0 ? Math.round((ownMentions / denom) * 100) : 0;

  const allPlatforms = results.flatMap((r) => r.platforms || []);
  const sentimentScores = allPlatforms
    .filter((p) => p.sentimentScore != null && p.mentioned && isMeasured(p))
    .map((p) => p.sentimentScore);
  const avgSentiment = sentimentScores.length > 0
    ? Math.round(sentimentScores.reduce((sum, v) => sum + v, 0) / sentimentScores.length)
    : null;

  // Average position = the average REAL rank of the brand in the answers that
  // rank it (Retest 3, R1: it averaged the scaled 1-10 `position`, so 3rd of
  // 5 read as "#6"). The score formula still uses `position`.
  const averagePosition = averageRealRank(allPlatforms);

  // Own-domain citations: distinct matching URLs per answer (F6-02: exact
  // hostname match, so "realsuparank.com" never counts for "suparank.com").
  let totalCitationCount = 0;
  for (const p of allPlatforms) {
    if (!isMeasured(p) || !domain) continue;
    if (p.citedUrls && p.citedUrls.length > 0) {
      // Normalized on read too, so scans stored before tracking parameters
      // were stripped do not count one page twice (gate A16).
      totalCitationCount += new Set(p.citedUrls.filter((u) => urlMatchesDomain(u, domain)).map(normalizeCitationUrl)).size;
    }
  }

  // UX audit M5: `totalCitationCount` above is the old per-answer sum (kept
  // for older clients and the CSV). The dashboard now shows unique own pages
  // and the answers citing you (services/aiTrackerCitations.js).
  return { mentionRate, citationRate, shareOfVoice, avgSentiment, averagePosition, totalCitationCount, ...ownCitationTotals(allPlatforms, domain) };
}

/**
 * One row per engine over a set of results, in the display order: measured
 * answers, answers naming the brand, answers linking to its site, the
 * engine's visibility and the average real rank. An engine that measured
 * nothing has no row. Stored on full scans (`recorded.byEngine`) and read by
 * the Client Dashboard.
 */
function engineMetrics(results, domain) {
  const byEngine = new Map();
  for (const r of results || []) {
    for (const p of (r && r.platforms) || []) {
      if (!isMeasured(p) || typeof p.platformId !== 'string' || !p.platformId) continue;
      if (!byEngine.has(p.platformId)) byEngine.set(p.platformId, []);
      byEngine.get(p.platformId).push(p);
    }
  }
  const order = require('../config/aiTrackerEngines').PLATFORM_IDS;
  const place = (id) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [...byEngine.entries()]
    .sort((a, b) => place(a[0]) - place(b[0]) || (a[0] < b[0] ? -1 : 1))
    .map(([id, list]) => ({
      id,
      answers: list.length,
      named: list.filter((p) => p.mentioned).length,
      linked: ownCitationTotals(list, domain).answersCitingYou,
      visibility: averageAnswerVisibility(list).score,
      rank: averageRealRank(list),
    }));
}

/**
 * Test report v3 (UX #3, lane E): don't let the branded prompt make a weak
 * brand look strong. AceQuiz showed "Average rank 1.0" and "Top 3" from "What
 * is AceQuiz?" alone while the other 5 prompts never named it. Additive
 * dashboard fields over the effective results (each active prompt's latest
 * answer) and the branded prompt ids (isBrandedPrompt, the rule the score's
 * Unbranded line already uses):
 *  - rankedPromptCount / mentionedPromptCount: prompts where an engine ranks /
 *    names the brand ("Ranked in 1 of 6 prompts");
 *  - unbranded (when it exists) gains averagePosition, citationRate,
 *    rankedPromptCount, mentionedPromptCount, bestEngine ({ platformId,
 *    visibility } or null: no engine above 0);
 *  - notRecommendedCount: unbranded prompts with a measured answer and no
 *    engine naming the brand ("AI doesn't recommend you yet for 5 of 6
 *    questions");
 *  - brandedLead (THE THRESHOLD): true when there is a branded prompt and a
 *    mention, and either no unbranded answer names the brand (unbranded
 *    mention rate 0) or more than half of the answers that name it answer a
 *    branded prompt. The frontend then shows the unbranded figure as the main
 *    one. Subject-only answers never count as a mention (H1).
 */
function brandedPromptView(results, brandedIds, unbranded, domain) {
  const list = Array.isArray(results) ? results : [];
  const isBranded = (r) => brandedIds.has(r?.promptId?.toString());
  let rankedPromptCount = 0;
  let mentionedPromptCount = 0;
  let brandedMentions = 0;
  let allMentions = 0;
  let notRecommendedCount = 0;
  for (const r of list) {
    const answered = (r.platforms || []).filter(isMeasured);
    const mentions = answered.filter((p) => p.mentioned).length;
    allMentions += mentions;
    if (isBranded(r)) brandedMentions += mentions;
    if (mentions > 0) mentionedPromptCount += 1;
    if (answered.some((p) => realRankOf(p).rank != null)) rankedPromptCount += 1;
    if (!isBranded(r) && answered.length > 0 && mentions === 0 && !r.subjectOnlyPrompt) notRecommendedCount += 1;
  }
  const out = { rankedPromptCount, mentionedPromptCount, notRecommendedCount, brandedLead: false };
  if (unbranded && typeof unbranded === 'object') {
    const ub = list.filter((r) => !isBranded(r));
    const ubPlatforms = ub.flatMap((r) => r.platforms || []);
    const pooled = pooledMetrics(ub, [], domain);
    let bestEngine = null;
    const engines = [...new Set(ubPlatforms.filter(isMeasured).map((p) => p.platformId))];
    for (const id of engines) {
      const avg = averageAnswerVisibility(ubPlatforms.filter((p) => p.platformId === id));
      if (avg.score != null && avg.score > 0 && (!bestEngine || avg.score > bestEngine.visibility)) {
        bestEngine = { platformId: id, visibility: avg.score };
      }
    }
    Object.assign(unbranded, {
      averagePosition: averageRealRank(ubPlatforms),
      citationRate: pooled.citationRate,
      rankedPromptCount: ub.filter((r) => (r.platforms || []).some((p) => realRankOf(p).rank != null)).length,
      mentionedPromptCount: ub.filter((r) => (r.platforms || []).some((p) => isMeasured(p) && p.mentioned)).length,
      bestEngine,
    });
    const unbrandedMentions = allMentions - brandedMentions;
    out.brandedLead = brandedIds.size > 0 && allMentions > 0
      && (unbrandedMentions === 0 || brandedMentions * 2 > allMentions);
  }
  return out;
}

function computeMetrics(latestScan, promptCount, carryScans, domain) {
  if (!latestScan) return null;

  // Build carry-forward results: latest known result per prompt across all carryScans
  let results;
  if (carryScans && carryScans.length > 0) {
    const effectiveMap = new Map();
    for (const scan of carryScans) {
      for (const r of (scan.results || [])) {
        const pid = r.promptId?.toString();
        if (pid && !effectiveMap.has(pid)) effectiveMap.set(pid, r);
      }
    }
    results = [...effectiveMap.values()];
  } else {
    results = latestScan.results || [];
  }
  // UX audit (D1): the average of the prompt scores (each prompt counts
  // once; prompts with no scorable answer are left out and counted). The
  // rates below stay pooled over every answer.
  const avg = averagePromptVisibility(results);
  const visibility = avg.score ?? 0;
  const pooled = pooledMetrics(results, latestScan.competitorResults || [], domain);
  // Google surfaces: how many answers the numbers above measure. 0 (every
  // prompt's latest answer is "no AI answer" or errored) means "no data", not
  // 0%: the stat cards say "No data" (TRACE leftover 2). The metrics stay an
  // object (null metrics means "no completed scan yet" to the client).
  const measuredAnswers = results.reduce((n, r) => n + (r.platforms || []).filter(isMeasured).length, 0);
  const nullReason = scoreNullReason(avg);
  return {
    visibility, ...pooled, promptCount,
    scoredPromptCount: avg.scored, notScoredPromptCount: avg.notScored, scoreVersion: SCORE_VERSION,
    // Google surfaces: prompts whose delivered engines all showed no AI answer
    // (left out of the score, not "Not scored").
    noAnswerPromptCount: avg.noAnswer,
    measured: measuredAnswers > 0,
    measuredAnswers,
    // Review fix (D2): false when no prompt is scored (all subject-only, or,
    // Google surfaces, nothing measured: no AI answer); `visibility` stays 0
    // then for older frontends. notScoredReason says which: 'subject' ("Not
    // scored") or 'no_answer' ("No AI answer"), null when scored.
    visibilityScored: nullReason == null,
    notScoredReason: nullReason,
  };
}

function generatePromptSuggestions(scanResult, prevResult) {
  if (!scanResult) {
    return [
      'Add a direct answer in the first paragraph',
      'Use clear H2/H3 structure matching query intent',
      'Include FAQ section with exact-match questions',
      'Strengthen E-E-A-T signals (author bio, date, citations)',
      'Add authoritative external citations and sources',
      'Keyword in title and first 100 words',
    ];
  }

  const suggestions = [];
  // Google surfaces: only measured answers (isMeasured) count, so an engine
  // where Google showed no AI answer is never "improve visibility on" it.
  const valid = scanResult.platforms.filter(isMeasured);
  // Nothing measured (e.g. every engine it ran on showed no AI answer): the
  // generic list, as for a prompt never scanned, not "not mentioned" advice.
  if (valid.length === 0) return generatePromptSuggestions(null, null);
  const mentioned = valid.filter((p) => p.mentioned);
  const cited = valid.filter((p) => p.cited);
  const notMentioned = valid.filter((p) => !p.mentioned);

  // Compute previous scan stats for comparison
  const prevValid = prevResult ? prevResult.platforms.filter(isMeasured) : [];
  const prevMentioned = prevValid.filter((p) => p.mentioned);
  const prevCited = prevValid.filter((p) => p.cited);
  // Lost / gained items compare only engines measured in BOTH answers (the
  // computeChanges rule): an AI Overview that did not show this time is not
  // a lost mention or a lost citation.
  const measuredBoth = (p) => valid.some((v) => v.platformId === p.platformId)
    && prevValid.some((v) => v.platformId === p.platformId);

  // ── Mention-based suggestions ──
  if (mentioned.length === 0) {
    suggestions.push('Create comprehensive content targeting this exact query');
    suggestions.push('Add a direct answer in the first paragraph of your page');
    suggestions.push('Use clear H2/H3 headings that match the query intent');
  } else if (mentioned.length < valid.length) {
    const names = notMentioned.map((p) => {
      const display = PLATFORM_DISPLAY.find((d) => d.platformId === p.platformId);
      return display ? display.name : p.platformId;
    });
    suggestions.push(`Improve visibility on ${names.join(', ')} with platform-specific content`);
  }

  // ── Lost mention detection ── (engines measured in both answers only; no
  // count gate, so another engine's noAnswer/error flip cannot hide a loss)
  if (prevResult) {
    const lostPlatforms = prevMentioned
      .filter((pm) => measuredBoth(pm) && !mentioned.some((m) => m.platformId === pm.platformId))
      .map((p) => {
        const display = PLATFORM_DISPLAY.find((d) => d.platformId === p.platformId);
        return display ? display.name : p.platformId;
      });
    if (lostPlatforms.length > 0) {
      suggestions.push(`Lost mentions on ${lostPlatforms.join(', ')}: refresh and expand your content`);
    }
  }

  // ── Citation suggestions ──
  if (mentioned.length > 0 && cited.length === 0) {
    suggestions.push('Add structured data (FAQ schema) to boost citation chances');
    suggestions.push('Include your domain URL naturally in authoritative content');
  } else if (cited.length > 0 && cited.length < mentioned.length) {
    const uncitedNames = mentioned
      .filter((m) => !m.cited)
      .map((p) => {
        const display = PLATFORM_DISPLAY.find((d) => d.platformId === p.platformId);
        return display ? display.name : p.platformId;
      });
    suggestions.push(`Not cited on ${uncitedNames.join(', ')} despite mention: add structured data and source links`);
  }

  // ── Citation gained/lost ── (engines measured in both answers only)
  const citedBoth = cited.filter(measuredBoth);
  const prevCitedBoth = prevCited.filter(measuredBoth);
  if (prevResult && citedBoth.length > prevCitedBoth.length) {
    suggestions.push('Citations growing: keep content fresh and add more authoritative sources');
  } else if (prevResult && prevCitedBoth.length > 0 && citedBoth.length < prevCitedBoth.length) {
    suggestions.push('Lost citations since last scan: update content with recent data and statistics');
  }

  // ── Sentiment-based suggestions ──
  const sentimentScores = valid
    .filter((p) => p.mentioned && p.sentimentScore != null)
    .map((p) => p.sentimentScore);
  if (sentimentScores.length > 0) {
    const avgSentiment = sentimentScores.reduce((s, v) => s + v, 0) / sentimentScores.length;
    if (avgSentiment < 40) {
      suggestions.push('Negative sentiment detected: address common complaints and highlight positive outcomes');
    } else if (avgSentiment < 60) {
      suggestions.push('Neutral sentiment: add case studies and testimonials to improve brand perception');
    }
  }

  // ── Position-based suggestions ──
  const positions = valid
    .filter((p) => p.mentioned && (p.position != null || p.normalizedPosition != null))
    .map((p) => p.position != null ? p.position : Math.round(p.normalizedPosition * 10) + 1);
  if (positions.length > 0) {
    const avgPos = positions.reduce((s, v) => s + v, 0) / positions.length;
    if (avgPos > 6) {
      suggestions.push('Low ranking position: create more comprehensive, authoritative content on this topic');
    }
  }

  // ── Filler: only add generic suggestions to reach 6 if needed ──
  const fillers = [
    'Strengthen E-E-A-T signals (author bio, date, citations)',
    'Add authoritative external citations and sources',
    'Keyword in title and first 100 words',
    'Include FAQ section with exact-match questions',
  ];
  for (const f of fillers) {
    if (suggestions.length >= 6) break;
    if (!suggestions.includes(f)) suggestions.push(f);
  }

  return suggestions.slice(0, 6);
}

// "Last checked" for a prompt row: the relative label the table shows, and
// the ISO time so the browser can keep it current and format it locally.
/**
 * Retest 3 (T15): one prompt's competitor chips from its own answers. Every
 * brand the answers rank (not the own brand, not hidden), named by
 * `resolveName` (the table's display name) and merged across engines
 * (isSameBrand), most mentioned first. An answer without a brand list (legacy
 * or the regex fallback) is matched by text against the table brands
 * (`matchers`), as before; a table brand whose site an answer cites is
 * marked cited (and listed when only cited).
 */
function promptCompetitorChips(result, matchers, { ownBrand = null, resolveName = null, isHidden = () => false } = {}) {
  const name = (raw) => (typeof resolveName === 'function' ? resolveName(raw) : canonicalBrandName(raw)) || raw;
  const chips = [];
  const add = (display, count, at) => {
    if (!display || isHidden(display) || (ownBrand && isSameBrand(display, ownBrand))) return null;
    let chip = chips.find((c) => isSameBrand(c.name, display));
    if (!chip) {
      chip = { name: display, mentioned: false, cited: false, count: 0, at };
      chips.push(chip);
    }
    chip.count += count;
    if (at < chip.at) chip.at = at;
    return chip;
  };
  for (const pl of result.platforms || []) {
    // Google surfaces: a noAnswer result names no competitor.
    if (!isMeasured(pl)) continue;
    const ranking = Array.isArray(pl.brandRanking) ? pl.brandRanking : [];
    const listed = ranking.length > 0 && !pl.analysisDegraded;
    if (listed) {
      ranking.forEach((b, i) => {
        if (!b || b.isTargetBrand || typeof b.brandName !== 'string' || !b.brandName.trim()) return;
        const chip = add(name(b.brandName), Number.isFinite(b.mentionCount) ? b.mentionCount : 1, i);
        if (chip) chip.mentioned = true;
      });
    } else if (typeof pl.aiResponse === 'string' && pl.aiResponse) {
      for (const cm of matchers) {
        if (!cm.patterns.some((r) => r.test(pl.aiResponse))) continue;
        const chip = add(name(cm.name), 1, Number.MAX_SAFE_INTEGER);
        if (chip) chip.mentioned = true;
      }
    }
  }
  for (const cm of matchers) {
    if (!(result.platforms || []).some((pl) => isMeasured(pl) && Array.isArray(pl.citedUrls) && pl.citedUrls.some((u) => cm.slugPattern.test(u)))) continue;
    const chip = add(name(cm.name), 0, Number.MAX_SAFE_INTEGER);
    if (chip) chip.cited = true;
  }
  chips.sort((a, b) => b.count - a.count || a.at - b.at || a.name.localeCompare(b.name));
  return chips.map(({ name: n, mentioned, cited }) => ({ name: n, mentioned, cited }));
}

/**
 * Tracker 2.0 (T4): the served carry markers of a platform result (additive):
 * `carried: true` and `carriedFrom: { scanId, answeredAt }` (ISO), so the
 * engine cell can say "Checked Dec 14 (weekly)". Nothing for a fresh answer.
 */
function carriedFields(pl) {
  if (!pl || !pl.carried) return {};
  const from = pl.carriedFrom || {};
  return {
    carried: true,
    carriedFrom: {
      scanId: from.scanId ? String(from.scanId) : null,
      answeredAt: from.answeredAt ? new Date(from.answeredAt).toISOString() : null,
    },
  };
}

function lastCheckedFields(checkedAt, fallbackAt) {
  const at = checkedAt || fallbackAt || null;
  return {
    lastChecked: at ? formatRelativeDate(at) : 'Pending',
    lastCheckedAt: at ? new Date(at).toISOString() : null,
  };
}

// `resolveName` (optional): brand name → the competitor table's display name
// (brandNameResolver), so chips and the table name a brand the same way.
// `hiddenNames`: brands the user hid, left out of the chips.
function formatTrackedPrompts(prompts, latestScan, previousScan, recentScans, domain, { resolveName = null, hiddenNames = [] } = {}) {
  // Pre-build lookup: for each scan, promptId → result (avoids O(prompts × scans × results) find)
  // Also build text-based fallback maps for when promptIds don't match (e.g. prompts regenerated)
  // Oldest-first so the per-prompt history pipeline can carry-forward
  // left-to-right. (recentScans is sorted newest-first by the DB query.)
  //
  // QA (AI Tracker report, S5): only DELIVERED results (at least one engine
  // answered) count, the same rule as buildEffectiveScan and the headline
  // metrics. A scan where every engine failed for a prompt used to become that
  // prompt's "latest" result: visibility 0, trend "down", a zero dip in its
  // history, while the headline kept the last delivered answer.
  const scansOldestFirst = [...(recentScans || [])].reverse();
  // Google surfaces (D6): a delivered result can hold nothing measured (every
  // engine showed no AI answer, or no answer plus errors). The history arrays
  // and the trend read MEASURED results only, so such a result carries the
  // earlier value forward exactly like an errored one (TRACE leftover 5).
  // Tracker 2.0 (T4): and delivered: a result whose asked engines all failed
  // holds only carried answers, which are measured but no delivery.
  const promptMeasured = (r) => Array.isArray(r?.platforms) && r.platforms.some(isMeasured) && promptDelivered(r);
  const scanResultMaps = scansOldestFirst.map((scan) => {
    const m = new Map();
    for (const r of (scan.results || [])) {
      if (r.promptId && promptMeasured(r)) m.set(r.promptId.toString(), r);
    }
    return m;
  });
  const scanResultMapsByText = scansOldestFirst.map((scan) => {
    const m = new Map();
    for (const r of (scan.results || [])) {
      const key = (r.prompt || '').trim().toLowerCase();
      if (key && promptMeasured(r)) m.set(key, r);
    }
    return m;
  });

  if (!latestScan) {
    return prompts.map((p) => ({
      id: p._id.toString(),
      prompt: p.prompt,
      platforms: [],
      lastChecked: 'Never',
      trend: 'new',
      trendDelta: 0,
      models: p.models,
      // UX pass (M10): "Added Dec 5" on Manage prompts. Additive field.
      createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : null,
      frequency: p.frequency,
      active: p.active,
      locked: p.locked || false,
      // px/SPEC.md T1: "Paused: plan limit" (plan) vs a user pause.
      pausedBy: p.pausedBy || null,
      suggestions: generatePromptSuggestions(null, null),
      trendHistory: [],
      competitors: [],
    }));
  }

  // Pre-build competitor list for per-prompt attribution
  // Filter own brand + deduplicate aliases (e.g. "OpenAI" + "ChatGPT" → "ChatGPT")
  // F9-04: use engine's extractBrand (see formatCompetitors).
  const ownBrand = domain ? extractBrand(domain) : null;
  const hiddenList = (Array.isArray(hiddenNames) ? hiddenNames : []).filter((h) => typeof h === 'string' && h.trim());
  const isHiddenName = (name) => hiddenList.some((h) => isSameBrand(h, name || ''));
  const allCR = (latestScan.competitorResults || []).filter((cr) => !cr.isOwn && !(ownBrand && isSameBrand(cr.name, ownBrand)));
  // Deduplicate: merge alias brands (keeps longest name as display)
  const dedupedCR = [];
  for (const cr of allCR) {
    const existing = dedupedCR.find((d) => isSameBrand(d.name, cr.name));
    if (existing) {
      existing.mentions += cr.mentions;
      if (cr.name.length > existing.name.length) existing.name = cr.name;
    } else {
      dedupedCR.push({ ...cr });
    }
  }
  // Generic words that shouldn't match on their own (too common in AI responses)
  const STOP_WORDS = new Set(['search', 'engine', 'tools', 'tool', 'assistant', 'chat', 'studio', 'labs', 'platform', 'suite', 'cloud', 'machine', 'learning', 'intelligence']);
  const competitorMatchers = dedupedCR.map((cr) => {
    const escaped = cr.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Build patterns: full name + individual significant words (4+ chars, not generic)
    const patterns = [new RegExp(`\\b${escaped}\\b`, 'i')];
    const words = cr.name.toLowerCase().split(/[\s-]+/);
    if (words.length > 1) {
      for (const w of words) {
        if (w.length >= 4 && !STOP_WORDS.has(w)) {
          const wEsc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          patterns.push(new RegExp(`\\b${wEsc}\\b`, 'i'));
        }
      }
    }
    // F6-04: slugPattern uses word boundaries so cited URLs are matched on
    // hostname/path labels rather than naked substring. Previously
    // `url.includes('semrush')` matched `supersemrushy.com` → wrong cited
    // attribution. `\b` treats `.`/`/`/`-` as word boundaries so
    // `semrush.com` / `path/semrush/x` still match while
    // `supersemrushy.com` does not.
    const slug = cr.name.toLowerCase().replace(/\s+/g, '');
    const slugEsc = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return {
      name: cr.name,
      patterns,
      slugPattern: new RegExp(`\\b${slugEsc}\\b`, 'i'),
    };
  });

  // Build carry-forward maps: latest/prev known result per prompt across ALL recent scans.
  // Prompts on different frequencies (e.g. monthly) won't appear in every scan, but we
  // still want to show their last known value rather than falling back to 0.
  // recentScans is sorted newest-first, so first occurrence = most recent result.
  const seenCount = new Map();
  const latestMap = new Map();
  const prevMap = new Map();
  // Google surfaces: the trend compares the last two MEASURED results
  // (measuredLatestMap + prevMap); latestMap stays on the latest DELIVERED
  // one for the row (a no-answer-only result still shows "No AI Overview").
  const measuredLatestMap = new Map();
  const measuredLatestByText = new Map();
  // When each prompt's latest delivered result was produced (S5: "Last
  // checked" is when an engine last answered it, not the schedule anchor).
  const latestAtMap = new Map();
  const latestAtByText = new Map();
  // Text-based fallback maps: when promptIds don't match (e.g. prompts were regenerated
  // after a scan), fall back to matching by normalized prompt text
  const seenCountByText = new Map();
  const latestMapByText = new Map();
  const prevMapByText = new Map();
  // A prompt no engine has ever answered still shows its latest failed
  // attempt (error state), so a prompt that always fails is not shown as
  // merely pending.
  const latestAnyMap = new Map();
  const latestAnyByText = new Map();
  for (const scan of (recentScans || [])) {
    for (const r of (scan.results || [])) {
      const anyPid = r.promptId?.toString();
      const anyText = (r.prompt || '').trim().toLowerCase();
      if (anyPid && !latestAnyMap.has(anyPid)) latestAnyMap.set(anyPid, r);
      if (anyText && !latestAnyByText.has(anyText)) latestAnyByText.set(anyText, r);
      if (!promptDelivered(r)) continue;
      const pid = r.promptId?.toString();
      // Always build text-based fallback for cases where promptIds don't
      // match (prompts regenerated, monitor migrated, etc.).
      //
      // F18-06 (documented residual): two prompts sharing identical
      // normalized text collide here — both resolve to the same historical
      // result. `addPrompt` rejects same-text dupes at create time so
      // this only fires under edge cases (cross-monitor import, after a
      // rename race). Acceptable; the primary lookup is always promptId,
      // so well-behaved data is unaffected.
      const textKey = (r.prompt || '').trim().toLowerCase();
      // Display + "Last checked": the latest DELIVERED result.
      if (pid && !latestMap.has(pid)) { latestMap.set(pid, r); latestAtMap.set(pid, scan.completedAt || null); }
      if (textKey && !latestMapByText.has(textKey)) { latestMapByText.set(textKey, r); latestAtByText.set(textKey, scan.completedAt || null); }
      // Trend: the last two MEASURED results (a no-answer-only result is
      // skipped like an errored one).
      if (!promptMeasured(r)) continue;
      if (pid) {
        const n = (seenCount.get(pid) || 0) + 1;
        seenCount.set(pid, n);
        if (n === 1) measuredLatestMap.set(pid, r);
        else if (n === 2) prevMap.set(pid, r);
      }
      if (textKey) {
        const nt = (seenCountByText.get(textKey) || 0) + 1;
        seenCountByText.set(textKey, nt);
        if (nt === 1) measuredLatestByText.set(textKey, r);
        else if (nt === 2) prevMapByText.set(textKey, r);
      }
    }
  }

  return prompts.map((p) => {
    const pid = p._id.toString();
    const textKey = (p.prompt || '').trim().toLowerCase();
    // Primary: match by promptId. Fallback: match by prompt text (handles regenerated prompts)
    const scanResult = latestMap.get(pid) || latestMapByText.get(textKey)
      || latestAnyMap.get(pid) || latestAnyByText.get(textKey) || null;
    const prevResult = prevMap.get(pid) || prevMapByText.get(textKey) || null;

    // Per-prompt carry-forward, indexed oldest→newest. At each scan position,
    // use this prompt's own result if present, else the most recent prior
    // result. Stays null until the prompt's first-ever scan. Prevents
    // zero-spike valleys in detail-view charts for prompts on slower
    // frequencies than the tracker's scan cadence.
    // Retest 3 (T7): a single-prompt refresh asked ONE prompt. It is a point
    // in that prompt's history only: every other prompt used to get a copied
    // point at each refresh (22:24, 22:31, 21:57), as if it had been checked.
    // Full scans still carry forward (a slow-frequency prompt keeps its last
    // value at each monitor scan).
    let lastResult = null;
    const effectiveResults = [];
    const pointDates = [];
    // UX audit (M12): what started each point's scan ('single' = a
    // single-prompt scan of this prompt), so the prompt charts can draw those
    // points hollow. Aligned with pointDates.
    const pointTriggers = [];
    scanResultMaps.forEach((m, i) => {
      const result = m.get(pid) || scanResultMapsByText[i]?.get(textKey);
      if (result) lastResult = result;
      const scan = scansOldestFirst[i];
      if (scan.trigger === 'single' && !result) return;
      effectiveResults.push(lastResult);
      const d = scan.completedAt || scan.startedAt;
      pointDates.push(d ? new Date(d).toISOString() : null);
      pointTriggers.push(scan.trigger || null);
    });

    // Weighted visibility for current and previous scans
    // UX audit (D2): a prompt with no scorable answer (subject-only) has no
    // score; its trend stays 'stable' rather than a fake move to or from 0.
    // Google surfaces (D6): the trend compares the last two MEASURED results;
    // a delivered answer with nothing to score (every engine it ran on showed
    // no AI answer) is skipped like an errored one.
    const trendCurr = measuredLatestMap.get(pid) || measuredLatestByText.get(textKey) || null;
    const currentScore = trendCurr ? promptVisibility(trendCurr.platforms) : null;
    const prevScore = prevResult ? promptVisibility(prevResult.platforms) : null;
    const currentVisibility = currentScore ?? 0;
    const prevVisibility = currentScore == null ? currentVisibility : (prevScore ?? currentVisibility);

    let trend = 'stable';
    if (!prevResult) trend = 'new';
    else if (currentVisibility > prevVisibility) trend = 'up';
    else if (currentVisibility < prevVisibility) trend = 'down';

    const trendDelta = currentVisibility - prevVisibility;

    // Per-prompt competitor attribution: the competitors this prompt's own
    // answers name. QA retest 2 (R4/N4): read from the answers' brand lists,
    // not by a regex over the answer text, where a competitor's single words
    // ("Sales" of "Salesforce Sales Cloud") matched almost any answer.
    // Retest 3 (T15/D-T15): EVERY brand of the prompt's answers, merged and
    // named like the competitor table (resolveName), hidden ones left out. It
    // was matched against the monitor's top-20 table only, so a brand with
    // few mentions (Microsoft Dynamics 365, 8th in one answer) vanished.
    // Legacy answers without a brand list keep the text match against the
    // table; a table brand whose site an answer cites is listed as cited.
    const promptCompetitors = scanResult
      ? promptCompetitorChips(scanResult, competitorMatchers, { ownBrand, resolveName, isHidden: isHiddenName })
      : [];

    return {
      id: p._id.toString(),
      prompt: p.prompt,
      // QA retest 2 (N2): the prompt names the brand, so a mention is expected.
      branded: isBrandedPrompt(p.prompt, domain),
      platforms: (scanResult ? scanResult.platforms : []).map((pl) => ({
        platformId: pl.platformId,
        mentioned: pl.mentioned,
        position: pl.position ?? null,
        cited: pl.cited,
        citationCount: pl.citationCount ?? 0,
        citedUrls: pl.citedUrls || [],
        brandRanking: (pl.brandRanking || []).map(b => ({
          // Retest 3 (T4): the table's display name (names are canonical and
          // merged on read by normalizeScansInPlace).
          brandName: !b.isTargetBrand && typeof resolveName === 'function' && typeof b.brandName === 'string' ? resolveName(b.brandName) : b.brandName,
          isTargetBrand: b.isTargetBrand,
          mentionCount: b.mentionCount ?? 1,
        })),
        // Retest 3 (R1/T6): the real place ("3rd of 5"), and whether the
        // answer names the brand only as the subject of the question.
        ...realRankOf(pl),
        ownSubjectOnly: pl.ownSubjectOnly === true,
        // Test report v3 (H1, UX #1, lane E): why the answer is "only as the
        // subject" ('prompt': the question is an alternatives question about
        // the brand; 'correction': the team said so), whether the engine did
        // name the brand there, and the team's correction (Undo).
        ...(pl.subjectRule ? { subjectRule: pl.subjectRule } : {}),
        ...(pl.mentionedAsSubject ? { mentionedAsSubject: true } : {}),
        ...(pl.correction ? { correction: pl.correction } : {}),
        aiResponse: pl.aiResponse || null,
        // UX audit (H8): the mention spans are served with one prompt's
        // answers only (GET …/prompts/:id/history, which the answer view
        // reads). Review fix: measuring every prompt x engine here cost about
        // 1 s of CPU per cold dashboard read at 100 prompts.
        sentiment: pl.sentiment || null,
        sentimentScore: pl.sentimentScore ?? null,
        error: pl.error || false,
        // Google surfaces: the engine ran but Google showed no AI answer for
        // this prompt ("No AI Overview"), a neutral state, not an error.
        noAnswer: !!pl.noAnswer,
        fanoutQueries: pl.fanoutQueries || [],
        // Which model answered (M13 label) and whether only the regex fallback
        // read the answer (gate C L-1: these came only from the history route).
        ...(pl.modelVariant ? { modelVariant: pl.modelVariant } : {}),
        // Tracker 2.0 (T4): App / API label, provider, answered time, market.
        ...require('../services/aiTrackerAnswerSource').answerSourceFields(pl),
        ...(pl.analysisDegraded ? { analysisDegraded: true } : {}),
        ...(pl.rankMethod ? { rankMethod: pl.rankMethod } : {}),
        // F11-02: surface the fallback-mode signal so UI can disambiguate
        // "no fanout because LLM didn't search" from "no fanout because we
        // fell back to a non-fanout API".
        ...(pl.fanoutUnavailable ? { fanoutUnavailable: true } : {}),
        // Tracker 2.0 (T4): "Checked Dec 14 (weekly)": not asked on the
        // latest scan, its last answer carried forward.
        ...carriedFields(pl),
        // Backward compat for old scans
        ...(pl.tier ? { tier: pl.tier } : {}),
        ...(pl.citedFrom ? { citedFrom: pl.citedFrom } : {}),
        ...(pl.normalizedPosition != null ? { normalizedPosition: pl.normalizedPosition } : {}),
      })),
      competitors: promptCompetitors,
      // Google surfaces (additive): why the row has no score, 'subject' ("Not
      // scored") or 'no_answer' ("No AI answer"); null when it has one.
      notScoredReason: scanResult ? promptNullReason(scanResult.platforms) : null,
      // Test report v3 (H1): the question names the brand only as the
      // subject (every engine "only as the subject", left out of the score).
      ...(scanResult && scanResult.subjectOnlyPrompt ? { subjectOnlyPrompt: true } : {}),
      // F18-01 + QA S5: per-prompt last-check time = when the scan holding
      // this prompt's latest delivered answer completed. lastScannedAt is the
      // schedule anchor, which Scan Now deliberately leaves alone, so it kept
      // saying "1h ago" right after a manual scan.
      ...lastCheckedFields(latestAtMap.get(pid) || latestAtByText.get(textKey) || null, p.lastScannedAt),
      trend,
      trendDelta,
      models: p.models,
      // UX pass (M10): "Added Dec 5" on Manage prompts. Additive field.
      createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : null,
      frequency: p.frequency,
      active: p.active,
      locked: p.locked || false,
      // px/SPEC.md T1: "Paused: plan limit" (plan) vs a user pause.
      pausedBy: p.pausedBy || null,
      suggestions: generatePromptSuggestions(scanResult, prevResult),
      // UX audit (D2): null = not scored at that point (every answer named
      // the brand only as the subject); 0 still means no answer yet.
      trendHistory: effectiveResults.map((r) =>
        r ? promptVisibility(r.platforms) : 0
      ),
      // Retest 3 (T16/D-T16): null when no answer names the brand (a rate of
      // nothing; it was 0, drawn as a real 0%). Only cited answers that also
      // mention the brand count, the headline rule (0..100).
      citationHistory: effectiveResults.map((r) => {
        if (!r) return null;
        // Google surfaces: measured answers only (isMeasured).
        const valid = (r.platforms || []).filter(isMeasured);
        const mentionedCount = valid.filter((pl) => pl.mentioned).length;
        if (mentionedCount === 0) return null;
        const citedCount = valid.filter((pl) => pl.mentioned && pl.cited).length;
        return Math.round((citedCount / mentionedCount) * 100);
      }),
      mentionRateHistory: effectiveResults.map((r) => {
        if (!r) return 0;
        const valid = (r.platforms || []).filter(isMeasured);
        if (valid.length === 0) return 0;
        return Math.round((valid.filter((pl) => pl.mentioned).length / valid.length) * 100);
      }),
      // Retest 3 (R1): the average REAL rank of the brand (null = not
      // ranked), never the scaled 1-10 position ("#6" for 3rd of 5).
      positionHistory: effectiveResults.map((r) => (r ? averageRealRank(r.platforms) : null)),
      sentimentHistory: effectiveResults.map((r) => {
        if (!r) return null;
        const scores = (r.platforms || []).filter((pl) => pl.mentioned && isMeasured(pl) && pl.sentimentScore != null).map((pl) => pl.sentimentScore);
        if (scores.length === 0) return null;
        return Math.round(scores.reduce((s, v) => s + v, 0) / scores.length);
      }),
      // One date per point above (T7: refreshes of other prompts left out).
      trendDates: pointDates,
      // UX audit (M12): one trigger per point, same length as trendDates.
      trendTriggers: pointTriggers,
    };
  });
}

function formatCompetitors(latestScan, previousScan, domain) {
  const currentResults = latestScan?.competitorResults || [];
  const prevResults = previousScan?.competitorResults || [];

  if (currentResults.length === 0) return [];

  // F9-04: use engine's `extractBrand` instead of `domain.split('.')[0]`.
  // Pre-fix `app.suparank.com` → `'app'` (wrong, should be `'suparank'`),
  // and `analytics.google.com` → `'analytics'` which is in
  // GENERIC_BRAND_WORDS so isSameBrand single-word checks rejected the
  // own-brand match. `extractBrand` uses the public-suffix-aware logic
  // from F2-15 that strips subdomains and multi-part TLDs properly.
  const ownBrand = domain ? extractBrand(domain) : null;

  const allMentions = currentResults.reduce((sum, cr) => sum + cr.mentions, 0);

  return currentResults.map((cr, idx) => {
    // Match previous scan by brand similarity (handles "GPT" ↔ "ChatGPT", "Anthropic Claude" ↔ "Claude", etc.)
    const prev = prevResults.find((pr) => isSameBrand(cr.name, pr.name));
    const prevVisibility = prev ? prev.visibility : 0;
    const shareOfVoice = allMentions > 0 ? Math.round((cr.mentions / allMentions) * 100) : 0;

    // Mark as own if flagged OR if brand name matches the monitored domain
    const isOwn = cr.isOwn || (ownBrand ? isSameBrand(cr.name, ownBrand) : false);

    return {
      id: `auto-${idx}`,
      name: cr.name,
      isOwn,
      visibility: cr.visibility,
      visibilityDelta: cr.visibility - prevVisibility,
      // UX audit M1: the brand's "In answers" share in the previous scan, or
      // null when that scan did not name it (the table then says "New", not
      // a jump of its whole value). Absent when there is no earlier scan to
      // compare with. `visibilityDelta` keeps its old meaning.
      ...(prevResults.length > 0 ? { previousVisibility: prev ? prev.visibility : null } : {}),
      mentions: cr.mentions,
      citations: cr.citations,
      shareOfVoice,
    };
  });
}

// `activeIds` (Set, optional): only these prompts produce change items, so a
// deleted, paused or locked prompt does not report "Lost mention". Hidden
// (dismissed) competitor names produce no competitor items.
// The brands the analyzer ranked in one answer, in rank order, or null when the
// answer was never ranked (an engine error, the regex fallback, or a legacy
// result). An empty list counts as unranked too, so a degraded answer is
// never read as "every competitor left".
function rankedBrands(plat) {
  // Google surfaces: a noAnswer result was never ranked either (isMeasured).
  if (!isMeasured(plat) || plat.analysisDegraded) return null;
  const list = Array.isArray(plat.brandRanking)
    ? plat.brandRanking.filter((b) => b && typeof b.brandName === 'string' && b.brandName.trim())
    : [];
  return list.length > 0 ? list : null;
}

// The brands ranked above the own brand ([] when it is first or absent).
function brandsAhead(brands) {
  const i = brands.findIndex((b) => b.isTargetBrand);
  return i > 0 ? brands.slice(0, i) : [];
}

// "A", "A and B", "A, B and C", "A, B, C and 2 more".
function brandList(brands) {
  const names = brands.map((b) => b.brandName);
  if (names.length > 3) return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
  if (names.length > 1) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return names[0] || '';
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 23 → "23rd". */
function ordinal(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
}

// The day the text-order counting rule (rank = first appearance in the prose;
// a link, a source or "alternatives to X" is not a mention) went live. Stated
// in the "not counted" change items (Retest 3, T1).
const TEXT_ORDER_RULE_DATE = '7 Dec';

// Scan-wide competitor totals with every spelling of a brand merged
// (canonicalBrandName + isSameBrand: "HubSpot", "HubSpot CRM" and "HubSpot
// Sales Hub" are one brand). Retest 3 (T4): the previous scan's stored totals
// kept split names, so a "HubSpot mentions: 19 → 27" gain compared the merged
// 27 with the split 19 while HubSpot went 30 → 27. (UX audit H1, Dec 2026:
// every total reads "before → after (n more/fewer)".) Memoised per scan object
// (each scan is compared twice in the trend: as latest and as previous).
// Fix round (VERIFY-1 #1, T3): the stored totals were written before the
// non-competitor rules, so they still hold review sites ("TechRadar") and
// integration partners ("Gmail"), which then "gained N mentions". They are
// filtered, never rebuilt (aggregateCompetitors per point cost about 1.6 s of
// CPU at 100 prompts, gate B M7):
//  - a publisher or review site (isPublisherName) is always dropped;
//  - when the scan's results carry brand lists (already normalized on read,
//    so integration partners are gone from them), only names that are the
//    same brand as some non-target brand in those lists are kept.
const mergedTotalsMemo = new WeakMap();
function mergedCompetitorTotals(scan, ownBrand = null) {
  if (!scan || !Array.isArray(scan.competitorResults)) return [];
  const hit = mergedTotalsMemo.get(scan);
  if (hit) return hit;
  const rankedNames = new Set();
  let hasRankings = false;
  for (const r of scan.results || []) {
    for (const p of r?.platforms || []) {
      if (!isMeasured(p) || !Array.isArray(p.brandRanking) || p.brandRanking.length === 0) continue;
      hasRankings = true;
      for (const b of p.brandRanking) {
        if (b && !b.isTargetBrand && typeof b.brandName === 'string' && b.brandName.trim()) rankedNames.add(b.brandName);
      }
    }
  }
  const ranked = [...rankedNames];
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
  mergedTotalsMemo.set(scan, merged);
  return merged;
}

/**
 * Retest 4 (T1): the pages of `domain` one answer cites, keyed so the same
 * page counts once: tracking parameters and #fragments dropped
 * (normalizeCitationUrl), then the scheme, "www." and a trailing slash
 * ignored. Map key → { url (first seen, tracking parameters dropped), label
 * ("pipedrive.com/", "pipedrive.com/en/crm") }. null without a domain or a
 * URL list.
 */
// Review round (#3, perf): memoised per answer object and domain (each answer
// is compared at every trend point it is part of), and a URL that does not
// even contain the bare domain is skipped before any URL parsing.
const ownPagesMemo = new WeakMap();
function ownCitedPages(plat, domain) {
  if (!domain || !plat || !Array.isArray(plat.citedUrls)) return null;
  let perDomain = ownPagesMemo.get(plat);
  if (!perDomain) {
    perDomain = new Map();
    ownPagesMemo.set(plat, perDomain);
  }
  if (perDomain.has(domain)) return perDomain.get(domain);
  const pages = ownCitedPagesUncached(plat.citedUrls, domain);
  perDomain.set(domain, pages);
  return pages;
}

function ownCitedPagesUncached(citedUrls, domain) {
  const bare = String(domain).toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
  const pages = new Map();
  for (const raw of citedUrls) {
    if (typeof raw !== 'string' || (bare && !raw.toLowerCase().includes(bare)) || !urlMatchesDomain(raw, domain)) continue;
    const url = normalizeCitationUrl(raw);
    let key;
    let label;
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      const path = u.pathname.replace(/\/+$/, '');
      key = `${host}${path}${u.search}${u.hash}`;
      label = `${host}${path || '/'}${u.search}${u.hash}`;
    } catch {
      key = url.trim().toLowerCase();
      label = url.trim();
    }
    if (!pages.has(key)) pages.set(key, { url, label });
  }
  return pages;
}

// Retest 4 (T1): true when every answer the two scans share (same prompt,
// same engine, both delivered) was measured the same way: the same counting
// rule (rankMethod) and neither side alone read by the regex fallback
// (analysisDegraded). Only then is the own brand's scan-wide total compared.
// Google surfaces: an answer that is noAnswer on either side is not shared
// (isMeasured): nothing was measured there, so it cannot differ in method.
function measuredAlike(a, b, { rule = true } = {}) {
  const prevByPrompt = new Map();
  for (const r of b?.results || []) {
    const pid = r.promptId?.toString();
    if (pid) prevByPrompt.set(pid, r);
  }
  for (const r of a?.results || []) {
    const prev = prevByPrompt.get(r.promptId?.toString());
    if (!prev) continue;
    for (const p of r.platforms || []) {
      if (!isMeasured(p)) continue;
      const pp = (prev.platforms || []).find((x) => x && x.platformId === p.platformId);
      if (!isMeasured(pp)) continue;
      if (rule && (pp.rankMethod || null) !== (p.rankMethod || null)) return false;
      if (!!pp.analysisDegraded !== !!p.analysisDegraded) return false;
    }
  }
  return true;
}

// "Your page pipedrive.com/ is no longer cited on ChatGPT"; "Your pages A and
// B are ..."; "Your page is ..." when the pages are not known.
function pagesNoLongerCited(pages, platformName) {
  if (!pages || pages.length === 0) return `Your page is no longer cited on ${platformName}`;
  if (pages.length === 1) return `Your page ${pages[0].label} is no longer cited on ${platformName}`;
  return `Your pages ${brandList(pages.map((p) => ({ brandName: p.label })))} are no longer cited on ${platformName}`;
}

/** "29 → 31 (2 more)", "9 → 7 (2 fewer)" (UX audit H1; the frontend's
 *  trackerFormat formatCountChange says the same). */
function countChangeText(from, to) {
  const d = to - from;
  return `${from} → ${to} (${d > 0 ? `${d} more` : d < 0 ? `${-d} fewer` : 'no change'})`;
}

/**
 * Tracker 2.0 (T4): true when the carried answer `plat` is the previous
 * result's answer of that engine again: the previous entry's source (its own
 * carriedFrom, or the scan holding it when fresh) is the carried source. With
 * no previous entry for the engine, true unless the carried answer was given
 * after the previous result's scan. `scanOfResult`: result → its scan.
 */
function carriedSameAsBefore(plat, prevResult, scanOfResult) {
  const from = plat && plat.carriedFrom;
  if (!from || !from.scanId) return true;
  const prevScan = scanOfResult.get(prevResult) || null;
  const prevPlat = (prevResult.platforms || []).find((pp) => pp.platformId === plat.platformId);
  if (!prevPlat) {
    if (!prevScan || !prevScan.completedAt || !from.answeredAt) return true;
    return new Date(from.answeredAt) <= new Date(prevScan.completedAt);
  }
  const prevSource = prevPlat.carried ? prevPlat.carriedFrom?.scanId : prevScan?._id;
  return !prevSource || String(prevSource) === String(from.scanId);
}

/**
 * The changes between each prompt's current answer and its previous
 * delivered answer, per engine. Retest 3 (T1, D-T1):
 *  - Own-brand items come first (`own: true`): mention gained or lost, rank
 *    up or down (with fromRank / toRank / toRankTotal), citation gained, your
 *    page no longer cited (kind 'citation_lost'), and "not counted" rule
 *    items (type 'lost', kind 'rule'). Then competitors entering or leaving
 *    an answer, then the scan-wide competitor totals.
 *  - Across a change of counting rule (`rankMethod`: the analyzer's own order
 *    before 7 Dec, the text order since), the PREVIOUS answer is re-measured
 *    in memory with the current rule (remeasurePlatform, which needs its
 *    answer text) and compared like for like. Stored history is untouched.
 *    It used to skip every mention, rank and competitor item across the
 *    change, so the first scan after the deploy listed only competitor
 *    totals. When the stored previous answer counted the brand but the
 *    re-measured one does not, and the current one does not either, one rule
 *    item per answer says why ("only the subject of this question").
 *  - Without the previous answer's text (or with an error or a degraded
 *    analysis on it), no mention, rank or competitor item is made across the
 *    rule change: there is nothing like for like to compare.
 * Options: `ownBrand` (domain label, for the re-measure and to keep the own
 * brand out of competitor lists), `brandName` (display name for the rule
 * items), `resolveName` (brand → the competitor table's display name).
 * `refreshedIds` (Set or Map, optional): prompts whose current answer came
 * from a single-prompt refresh after the latest full scan; their items carry
 * `fromRefresh: true` (QA retest 2, N22). UX audit M13 (Dec 2026): a Map
 * (promptId → ISO time of that single-prompt scan) also adds `refreshedAt`.
 * `totals` (default true): false leaves out the scan-wide totals block (the
 * range-changes endpoint: the page derives totals from its table rows).
 * Retest 4 (T1): losses are listed like gains.
 *  - `domain` (the tracker's domain, optional): each answer's own cited
 *    pages are compared (ownCitedPages). A page cited before and not now is
 *    a 'citation_lost' item even when the answer still cites another of your
 *    pages (2 → 1 pages moved the "Your pages cited" card with no item), and
 *    a newly cited page in an answer that was already cited is a
 *    'new_citation' item. Without it only the cited flag flips are compared.
 *  - Scan-wide (like for like, sameScannedPrompts): the own brand's total
 *    mentions up or down (type 'gained' / 'lost', kind 'mentions_up' /
 *    'mentions_down', own), and competitor totals down as well as up (type
 *    'competitor', kind 'mentions_down' / 'citations_down'). New kinds keep
 *    a type every frontend knows, so an older page never meets an unknown
 *    type. Totals items carry `fromCount` / `toCount`.
 */
function computeChanges(latestScan, previousScan, carryScans, {
  activeIds = null, hiddenNames = [], competitorMoves = true, refreshedIds = null,
  ownBrand = null, brandName = null, resolveName = null, domain = null, totalsScan = null,
  totals = true, sourceScans = null, comparison = undefined,
} = {}) {
  if (!latestScan) return [];
  // The scan whose stored competitorResults are the latest totals (trace
  // round): `latestScan` itself unless the caller passes a merged view.
  const totalsOf = totalsScan || latestScan;
  // Dec 19 QA (C2): only the engines both scans have with the same method
  // (app or API) are compared. `comparison` (aiTrackerView.compareEngineSets)
  // when the caller has it; by default from the two scans; null = no filter.
  const cmp = comparison === undefined
    ? (previousScan ? aiTrackerView.compareEngineSets(totalsOf, previousScan) : null)
    : comparison;
  if (cmp && cmp.newBaseline) return [];
  const comparableEngines = cmp ? new Set(cmp.engines) : null;
  const isHidden = (name) => (hiddenNames || []).some((h) => typeof h === 'string' && isSameBrand(h, name || ''));
  const display = (name) => (typeof resolveName === 'function' ? (resolveName(name) || name) : name);
  const isOwnName = (name) => !!ownBrand && isSameBrand(name || '', ownBrand);
  const brandLabel = brandName || (ownBrand ? ownBrand.charAt(0).toUpperCase() + ownBrand.slice(1) : 'Your brand');
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // F18-07: when carryScans is supplied, build the per-prompt previous
  // result by walking carryScans newest-first and picking each prompt's
  // most-recent result *strictly older* than the latest scan. This
  // prevents the misclassification where a monthly prompt scanned today
  // (but not yesterday) was reported as "newly mentioned" simply because
  // the dashboard-level previousScan didn't include it.
  //
  // Legacy fallback: with no carryScans, compare against previousScan.
  // Returns [] if neither comparison source is available.
  // Only DELIVERED results count as "before" (gate B M5, same rule as S5): a
  // scan where every engine failed for a prompt used to become its previous
  // result, which hid real changes.
  const prevMap = previousResultMap(latestScan, previousScan, carryScans, refreshedIds);
  if (!prevMap) return [];
  // Tracker 2.0 (T4): the scan each previous result belongs to, so a carried
  // current answer is matched with the previous answer's SOURCE (below).
  // `sourceScans` (optional): the scans a caller's own views were built from
  // (getRangeChanges' history).
  const scanOfResult = new WeakMap();
  for (const sc of [previousScan, ...(Array.isArray(carryScans) ? carryScans : []), ...(Array.isArray(sourceScans) ? sourceScans : [])]) {
    if (!sc || !sc._id) continue;
    for (const r of sc.results || []) if (r && typeof r === 'object') scanOfResult.set(r, sc);
  }

  const ownItems = [];
  const moveItems = [];
  const totalItems = [];

  // Helper to build platform metadata fields
  const platMeta = (plat) => {
    const meta = PLATFORM_DISPLAY.find((p) => p.platformId === plat.platformId);
    // Defensive fallback for missing/empty platformId — was `plat.platformId[0]`
    // which threw on undefined. PLATFORM_DISPLAY covers the active platform
    // set, so this only matters for legacy results with stripped fields.
    const pid = plat.platformId || '?';
    return {
      // Google surfaces (additive): the engine id, so the frontend stops
      // mapping engines by display name.
      ...(plat.platformId ? { platformId: plat.platformId } : {}),
      platform: meta ? meta.name : pid,
      platformLetter: meta ? meta.letter : pid[0].toUpperCase(),
      platformColor: meta ? meta.color : 'text-gray-600',
      platformBg: meta ? meta.bgColor : 'bg-gray-50',
    };
  };

  for (const result of (latestScan.results || [])) {
    if (!result.promptId) continue;
    const promptId = result.promptId.toString();
    if (activeIds && !activeIds.has(promptId)) continue;
    const prevResult = prevMap.get(promptId);
    if (!prevResult) continue;
    // The prompt each item belongs to, so the UI opens the right prompt (two
    // prompts can share a text), and whether a later refresh produced it.
    const refreshedAt = refreshedIds instanceof Map ? refreshedIds.get(promptId) : null;
    const base = {
      prompt: result.prompt, promptId,
      ...(refreshedIds && refreshedIds.has(promptId) ? { fromRefresh: true } : {}),
      ...(typeof refreshedAt === 'string' && refreshedAt ? { refreshedAt } : {}),
    };

    for (const plat of (result.platforms || [])) {
      // Tracker 2.0 (T4, tracker2.md 4.6.3): a carried answer (the engine was
      // not asked on this run) is no change when the previous answer has the
      // same source (the same answer again: day to day, always). Over a range
      // whose end carries an answer given INSIDE the range, the sources differ
      // and it is compared like a fresh answer. Unknown previous source: no
      // change (as before). The day the engine is asked again, its fresh
      // answer is compared with the carried copy.
      if (plat.carried && carriedSameAsBefore(plat, prevResult, scanOfResult)) continue;
      // Dec 19 QA (C2): an engine added, removed or switched between app and
      // API since the previous scan starts a new baseline: no items from it.
      if (comparableEngines && !comparableEngines.has(plat.platformId)) continue;
      const prevPlat = (prevResult.platforms || []).find((pp) => pp.platformId === plat.platformId);
      // Nor from one answer read another way than its previous one (an app
      // answer against an API answer, e.g. a scraper fallback).
      if (prevPlat && !aiTrackerView.sameAnswerSource(plat, prevPlat)) continue;
      const m = platMeta(plat);
      const item = (fields) => ({ ...fields, ...base, ...m });

      // ── New platform (not scanned previously) ──
      if (!prevPlat) {
        // Don't report "newly tracked" for an errored platform — we don't
        // actually know whether it was mentioned yet. Google surfaces: nor
        // for a noAnswer one (no AI answer to be mentioned in).
        if (!isMeasured(plat)) continue;
        if (plat.mentioned) {
          ownItems.push(item({ type: 'gained', own: true, detail: `Now mentioned on ${m.platform} (newly tracked)` }));
          if (plat.cited) {
            ownItems.push(item({ type: 'new_citation', own: true, detail: `Cited on ${m.platform} (newly tracked)` }));
          }
        }
        continue;
      }

      // F17-01 + F17-02: if either side errored, we have no reliable signal
      // about the platform's mention/citation state. Skipping prevents
      // ghost changes like "Lost mention on ChatGPT" when really the scan
      // just failed. Errored ticks create gaps in the change log — a
      // deliberate accuracy-over-completeness trade.
      // Google surfaces: same when either side is noAnswer (no "Lost mention
      // on AI Overviews" because Google did not show an AI Overview).
      if (!isMeasured(plat) || !isMeasured(prevPlat)) continue;

      // The previous answer measured the way the current one is. Same rule:
      // as stored. Across the rule change: re-measured in memory (T1).
      const sameMethod = (prevPlat.rankMethod || null) === (plat.rankMethod || null);
      // Review round (REVIEW-BE #4): when exactly one side was read by the
      // regex fallback (analysisDegraded), its mention flag, rank and brand
      // list are not measured like the other side's. A degraded answer has
      // no rankMethod, so it looked like a rule change and was compared
      // anyway ("Lost mention on ChatGPT" as the notification headline). No
      // mention, rank, rule or competitor item then; citations still compare.
      const degradedPair = !!plat.analysisDegraded !== !!prevPlat.analysisDegraded;
      let before = null;
      if (degradedPair) {
        before = null;
      } else if (sameMethod) {
        const r = realRankOf(prevPlat);
        // Review round (#4): a place recounted from one side's text is not
        // compared with a stored place whose text was not loaded.
        const rankComparable = !aiTrackerView.rankBasisDiffers(plat, prevPlat);
        before = { mentioned: !!prevPlat.mentioned, rank: rankComparable ? r.rank : null, brands: rankedBrands(prevPlat) };
      } else if (ownBrand) {
        const re = remeasurePlatform(prevPlat, ownBrand);
        if (re) {
          // Fix round (VERIFY-1 #6): an answer stored before brand lists
          // existed (empty list) re-measures to the own brand alone, which
          // would list every current competitor as "New in the answer". It
          // has no competitor list to compare: no competitor moves from it,
          // and no rank either (alone in its list it would read as 1st of 1).
          const storedList = Array.isArray(prevPlat.brandRanking) && prevPlat.brandRanking.length > 0;
          before = {
            mentioned: !!re.mentioned,
            rank: storedList && re.mentioned && Number.isFinite(re.rank) ? re.rank : null,
            brands: storedList ? rankedBrands({ brandRanking: re.brandRanking }) : null,
          };
        }
      }
      const currBrands = rankedBrands(plat);
      const curr = realRankOf(plat);

      if (before) {
        // ── Mention gained / lost (like for like) ──
        if (plat.mentioned && !before.mentioned && !prevPlat.mentioned) {
          ownItems.push(item({ type: 'gained', own: true, detail: `Now mentioned on ${m.platform}` }));
        } else if (!plat.mentioned && before.mentioned) {
          // Fix round (VERIFY-1 #2, T6): when the new answer names the brand
          // only as the subject of the question, say so (it is still a loss).
          ownItems.push(item({
            type: 'lost', own: true,
            detail: plat.ownSubjectOnly === true
              ? `Lost mention on ${m.platform}: ${brandLabel} only appears as the subject of this question.`
              : `Lost mention on ${m.platform}`,
          }));
        } else if (!plat.mentioned && !before.mentioned && prevPlat.mentioned && !sameMethod) {
          // ── Not counted under the new rule ──
          // The stored answer counted the brand; measured today it would not,
          // and the new answer does not either: no real loss, but the row's
          // score fell, so say why.
          const subject = plat.ownSubjectOnly === true || prevPlat.ownSubjectOnly === true;
          ownItems.push(item({
            type: 'lost', kind: 'rule', own: true,
            detail: subject
              ? `${brandLabel} is only the subject of this question, so it no longer counts on ${m.platform}. The counting rule changed on ${TEXT_ORDER_RULE_DATE}.`
              : `${brandLabel} is no longer counted on ${m.platform}. The counting rule changed on ${TEXT_ORDER_RULE_DATE}: a link, a source or the question itself is not a mention.`,
          }));
        }

        // ── Rank change (mentioned in both, ranked in both) ──
        // The brand's real place in each answer (1st → 2nd of 7). The scaled
        // 1-10 position is never compared or shown (R1).
        const rankItemsBefore = ownItems.length;
        if (plat.mentioned && before.mentioned && curr.rank != null && before.rank != null) {
          const prevRank = before.rank;
          const currRank = curr.rank;
          const posDelta = currRank - prevRank;
          // F17-04: report any movement that touches the top 3 (the change
          // user cares about most — #2 → #1 is a more meaningful event than
          // #8 → #6), and require ≥2 elsewhere to keep noise down.
          const touchesTopTier = Math.min(prevRank, currRank) <= 3;
          if (posDelta !== 0 && (touchesTopTier || Math.abs(posDelta) >= 2)) {
            // Who passed the brand (or whom it passed), hidden brands left out.
            let who = '';
            if (currBrands && before.brands) {
              const aheadNow = brandsAhead(currBrands).filter((b) => !isHidden(b.brandName));
              const aheadBefore = brandsAhead(before.brands).filter((b) => !isHidden(b.brandName));
              const has = (list, b) => list.some((x) => isSameBrand(x.brandName, b.brandName));
              const named = (list) => brandList(list.map((b) => ({ brandName: display(b.brandName) })));
              if (posDelta > 0) {
                const passedBy = aheadNow.filter((b) => !has(aheadBefore, b));
                if (passedBy.length > 0) who = `, now behind ${named(passedBy)}`;
              } else {
                const overtook = aheadBefore.filter((b) => !has(aheadNow, b) && has(currBrands, b));
                if (overtook.length > 0) who = `, now ahead of ${named(overtook)}`;
              }
            }
            const total = curr.rankTotal || (currBrands ? currBrands.length : null);
            const span = `${ordinal(prevRank)} → ${ordinal(currRank)}${total ? ` of ${total}` : ''}`;
            ownItems.push(item({
              type: posDelta < 0 ? 'improved' : 'declined', own: true,
              fromRank: prevRank, toRank: currRank, toRankTotal: total || null,
              detail: `${posDelta < 0 ? 'Rank improved' : 'Rank dropped'} on ${m.platform}: ${span}${who}`,
            }));
          }
        }

        // ── Rank re-counted under the new rule (T1) ──
        // The stored previous rank (old rule: the analyzer's order) differs
        // from the current one, but measured the same way the place did not
        // move (or moved too little to report). The row's score still moved,
        // because the stored previous answer scores with its old place, so
        // say why instead of listing nothing.
        if (!sameMethod && ownItems.length === rankItemsBefore
            && plat.mentioned && prevPlat.mentioned && curr.rank != null) {
          const storedPrev = realRankOf(prevPlat).rank;
          if (storedPrev != null && storedPrev !== curr.rank) {
            const total = curr.rankTotal || (currBrands ? currBrands.length : null);
            ownItems.push(item({
              type: curr.rank > storedPrev ? 'declined' : 'improved', kind: 'rule', own: true,
              fromRank: storedPrev, toRank: curr.rank, toRankTotal: total || null,
              detail: `On ${m.platform}, ${brandLabel} is now counted ${ordinal(curr.rank)}${total ? ` of ${total}` : ''} by where it first appears in the answer. The old rule counted it ${ordinal(storedPrev)}. The counting rule changed on ${TEXT_ORDER_RULE_DATE}.`,
            }));
          }
        }
      }

      // ── Citation gained / lost (measured the same way under both rules) ──
      // Retest 4 (T1): with the domain, each answer's own cited pages are
      // compared, so a page dropped while another is still cited is listed.
      const prevPages = ownCitedPages(prevPlat, domain);
      const currPages = ownCitedPages(plat, domain);
      const firstOwnUrl = currPages && currPages.size > 0 ? [...currPages.values()][0].url : null;
      if (!prevPlat.cited && plat.cited) {
        const citUrl = firstOwnUrl || (plat.citedUrls && plat.citedUrls[0]) || plat.citedFrom || m.platform;
        const more = currPages ? currPages.size - 1 : 0;
        ownItems.push(item({
          type: 'new_citation', own: true,
          detail: more > 0 ? `New citations from ${citUrl} and ${plural(more, 'more page')}` : `New citation from ${citUrl}`,
        }));
      }
      if (prevPlat.cited && !plat.cited) {
        ownItems.push(item({ type: 'declined', kind: 'citation_lost', own: true, detail: pagesNoLongerCited(prevPages ? [...prevPages.values()] : [], m.platform) }));
      }
      if (prevPlat.cited && plat.cited && prevPages && currPages && prevPages.size > 0 && currPages.size > 0) {
        const dropped = [...prevPages.entries()].filter(([k]) => !currPages.has(k)).map(([, p]) => p);
        const added = [...currPages.entries()].filter(([k]) => !prevPages.has(k)).map(([, p]) => p);
        if (dropped.length > 0) {
          ownItems.push(item({ type: 'declined', kind: 'citation_lost', own: true, detail: pagesNoLongerCited(dropped, m.platform) }));
        }
        if (added.length > 0) {
          ownItems.push(item({
            type: 'new_citation', own: true,
            detail: added.length > 1
              ? `New citations from ${brandList(added.map((p) => ({ brandName: p.label })))}`
              : `New citation from ${added[0].url}`,
          }));
        }
      }

      // ── Competitors that entered or left this answer ──
      // Sent as type "competitor" with a `kind`, so a frontend from before this
      // change renders them (it has no entry for a new type and would crash:
      // gate B H1). The trend points leave these out (competitorMoves: false):
      // one item per answer per move, repeated in 12 points, made the payload
      // about 800 KB at 25 prompts (gate B M6). Across the rule change the
      // re-measured previous list is used (T1).
      if (competitorMoves && before && currBrands && before.brands) {
        const rivals = (list) => list.filter((b) => !b.isTargetBrand && !isOwnName(b.brandName) && !isHidden(b.brandName));
        const now = rivals(currBrands);
        const then = rivals(before.brands);
        const inList = (list, b) => list.some((x) => isSameBrand(x.brandName, b.brandName));
        const named = (list) => brandList(list.map((b) => ({ brandName: display(b.brandName) })));
        // When only one side's text is loaded, only that side's list was
        // cleaned of non-competitors (normalizePlatformBrands): a brand that
        // side's text names only as an integration or a source is not a move.
        const textOf = (p) => (typeof p.aiResponse === 'string' && p.aiResponse.trim() ? p.aiResponse : null);
        const currText = textOf(plat);
        const prevText = textOf(prevPlat);
        const notRival = (b, text) => !!text && isNonCompetitorBrand(b.brandName, text, { ownBrand });
        const entered = now.filter((b) => !inList(then, b) && !(currText == null && notRival(b, prevText)));
        const left = then.filter((b) => !inList(now, b) && !(prevText == null && notRival(b, currText)));
        if (entered.length > 0) {
          moveItems.push(item({ type: 'competitor', kind: 'entered', detail: `New in the ${m.platform} answer: ${named(entered)}` }));
        }
        if (left.length > 0) {
          moveItems.push(item({ type: 'competitor', kind: 'left', detail: `No longer in the ${m.platform} answer: ${named(left)}` }));
        }
      }
    }
  }

  // ── Scan-wide competitor totals ──
  // F17-03: skip the own-brand entry. competitorResults always includes
  // the user's own brand (set by the engine as `isOwn: true`). Without
  // this filter, the user's own mention gains rendered as a RED
  // "Competitor cited" warning — the exact opposite of the intent.
  // Like-for-like only: competitorResults are scan-wide totals, so two scans
  // are comparable only when they covered the same prompts. A one-prompt
  // refresh compared with a full scan (or a daily run with a weekly one)
  // reported phantom "gained N mentions" changes.
  // Retest 3 (T4): both sides merged (mergedCompetitorTotals) before comparing.
  // Retest 4 (T1): decreases are listed too ("Salesforce: 2 fewer mentions
  // (12 → 10)"), and the own brand's total mentions ("Pipedrive mentions:
  // 32 → 30") is an own item, last of the own items. A brand in only one of
  // the two lists is not compared (an older scan stored only the top 20).
  // Review round (#1): and only when both scans DELIVERED the same answers
  // (same prompt and engine, not errored), neither side alone read by the
  // regex fallback. The totals leave errored answers out, so an engine that
  // failed on two prompts read as "Pipedrive mentions: 4 → 2" plus "2 fewer
  // mentions" for every rival (and an engine back from an outage as phantom
  // gains). Competitor totals still compare across the 7 Dec counting-rule
  // change (retest 3); the own total does not (measuredAlike below).
  // Dec 19 QA (C2): scan-wide totals only when the engine set and methods match.
  // v3 (H3): when they do not, the totals are re-counted over the engines
  // both scans share with the same method (sharedEngineTotalsPair), the same
  // engines every item above uses. They were dropped here while the page
  // compared all-engine rows ("AceQuiz mentions: 21 → 34" with Claude and AI
  // Mode just added; 21 → 20 over the 4 shared engines).
  const tp = totals && previousScan ? sharedEngineTotalsPair(totalsOf, latestScan, previousScan, cmp, ownBrand) : null;
  if (tp && tp.now.competitorResults && tp.before.competitorResults
      && sameScannedPrompts(tp.guard, tp.before)
      && sameDeliveredAnswers(tp.guard, tp.before)
      && measuredAlike(tp.guard, tp.before, { rule: false })) {
    const prevCompList = mergedCompetitorTotals(tp.before, ownBrand);
    const currCompList = mergedCompetitorTotals(tp.now, ownBrand);
    const ownTotal = (list) => {
      const own = list.filter((c) => c.isOwn);
      return own.length > 0 ? own.reduce((s, c) => s + c.mentions, 0) : null;
    };
    const ownBefore = ownTotal(prevCompList);
    const ownNow = ownTotal(currCompList);
    // Across the counting-rule change (or a regex-read answer on one side)
    // the own total was not counted alike: the rule items above say why the
    // brand counts less, so no "fewer mentions" item (no false loss).
    if (ownBefore != null && ownNow != null && ownNow !== ownBefore && measuredAlike(tp.guard, tp.before)) {
      const up = ownNow > ownBefore;
      ownItems.push({
        type: up ? 'gained' : 'lost', kind: up ? 'mentions_up' : 'mentions_down', own: true,
        prompt: brandLabel, fromCount: ownBefore, toCount: ownNow,
        detail: `${brandLabel} mentions: ${countChangeText(ownBefore, ownNow)}`,
      });
    }
    for (const comp of currCompList) {
      if (comp.isOwn || isOwnName(comp.name) || isHidden(comp.name)) continue;
      const prevComp = prevCompList.find((c) => !c.isOwn && isSameBrand(c.name, comp.name));
      if (!prevComp) continue;
      const name = display(comp.name);
      const mentionDelta = comp.mentions - prevComp.mentions;
      const citationDelta = comp.citations - prevComp.citations;
      const mentionCounts = { fromCount: prevComp.mentions, toCount: comp.mentions };
      const citationCounts = { fromCount: prevComp.citations, toCount: comp.citations };
      // UX audit H1 (Dec 2026): one wording for every total, net and always
      // before → after ("HubSpot mentions: 29 → 31 (2 more)"). "gained 4 new
      // mentions" hid the before and after, so it could not be checked
      // against the competitor table. type, kind and the counts are unchanged.
      // Review fix (D14): a citation total is named after the table's
      // "Answers citing" column, never "citations" alone.
      if (mentionDelta > 0) {
        totalItems.push({
          type: 'competitor', kind: 'mentions', prompt: name, ...mentionCounts,
          detail: `${name} mentions: ${countChangeText(prevComp.mentions, comp.mentions)}`,
        });
      } else if (mentionDelta < 0) {
        totalItems.push({
          type: 'competitor', kind: 'mentions_down', prompt: name, ...mentionCounts,
          detail: `${name} mentions: ${countChangeText(prevComp.mentions, comp.mentions)}`,
        });
      }
      if (citationDelta > 0) {
        totalItems.push({
          type: 'competitor', kind: 'citations', prompt: name, ...citationCounts,
          detail: `${name}, answers citing its site: ${countChangeText(prevComp.citations, comp.citations)}`,
        });
      } else if (citationDelta < 0) {
        totalItems.push({
          type: 'competitor', kind: 'citations_down', prompt: name, ...citationCounts,
          detail: `${name}, answers citing its site: ${countChangeText(prevComp.citations, comp.citations)}`,
        });
      }
    }
  }

  return [...ownItems, ...moveItems, ...totalItems].map((c, i) => ({ id: `ch_${i}`, ...c }));
}

/**
 * v3 (H3): the two sides computeChanges compares its scan-wide totals on.
 *  - Same engines and methods (no `cmp`, or nothing changed): the stored
 *    totals as before (`now` = latestScan's, guards on `totalsOf`).
 *  - Engines or a method changed, some shared: both sides re-counted
 *    (aggregateCompetitors) from their answers on the shared engines only
 *    (cmp.engines), so an added engine (Claude, AI Mode) never reads as
 *    "13 more mentions" and a removed one never as a loss.
 *  - None shared: null (a new baseline: no totals).
 * Returns { now, guard, before } (guard: the side the like-for-like checks
 * read for "now").
 */
function sharedEngineTotalsPair(totalsOf, latestScan, previousScan, cmp, ownBrand = null) {
  if (!previousScan) return null;
  if (!cmp || !cmp.changed) return { now: latestScan, guard: totalsOf, before: previousScan };
  if (cmp.newBaseline || !Array.isArray(cmp.engines) || cmp.engines.length === 0) return null;
  // Like the stored path: a scan stored without totals (legacy) has none.
  if (!Array.isArray(latestScan.competitorResults) || !Array.isArray(previousScan.competitorResults)) return null;
  const onShared = (scan) => {
    const results = aiTrackerView.restrictToEngines(scan.results, cmp.engines);
    return { ...scan, results, competitorResults: aggregateCompetitors(results, ownBrand).competitorResults };
  };
  const now = onShared(totalsOf);
  return { now, guard: now, before: onShared(previousScan) };
}

/**
 * Each prompt's previous DELIVERED result for computeChanges (promptId →
 * result), or null when there is nothing to compare with. See the F18-07
 * note in computeChanges.
 */
function previousResultMap(latestScan, previousScan, carryScans, refreshedIds = null) {
  const prevMap = new Map();
  if (Array.isArray(carryScans) && carryScans.length > 0) {
    for (const scan of carryScans) {
      if (!scan.completedAt || scan.completedAt >= latestScan.completedAt) continue;
      for (const r of (scan.results || [])) {
        const pid = r.promptId?.toString();
        if (pid && !prevMap.has(pid) && promptDelivered(r)) prevMap.set(pid, r);
      }
    }
    // A prompt refreshed after the latest full scan, with no answer before
    // that scan: compare the refresh with the full scan's own answer, so the
    // refresh's change is still reported (QA retest 2, N22).
    if (refreshedIds && refreshedIds.size > 0) {
      const current = new Set(latestScan.results || []);
      for (const scan of carryScans) {
        if (!scan.completedAt || scan.completedAt > latestScan.completedAt) continue;
        for (const r of (scan.results || [])) {
          const pid = r.promptId?.toString();
          if (pid && refreshedIds.has(pid) && !prevMap.has(pid) && !current.has(r) && promptDelivered(r)) prevMap.set(pid, r);
        }
      }
    }
    return prevMap;
  }
  if (previousScan) {
    for (const r of (previousScan.results || [])) {
      if (r.promptId && promptDelivered(r)) prevMap.set(r.promptId.toString(), r);
    }
    return prevMap;
  }
  return null;
}

/**
 * Prompts whose current answer came from a single-prompt scan after
 * `latestScan` (a full scan): promptId → that scan's completedAt (ISO). A
 * Map, so `.has` / `.size` work like the Set it replaced (UX audit M13: the
 * change rows say "From a single-prompt scan, Dec 9, 10:12 AM").
 */
function refreshedPromptTimes(carryScans, latestScan, activeIds = null) {
  const refreshed = new Map();
  const seen = new Set();
  for (const scan of carryScans || []) {
    for (const r of scan.results || []) {
      const pid = r.promptId?.toString();
      if (!pid || seen.has(pid) || (activeIds && !activeIds.has(pid)) || !promptDelivered(r)) continue;
      seen.add(pid);
      if (scan.trigger === 'single' && scan.completedAt > latestScan.completedAt) {
        const at = scan.completedAt instanceof Date ? scan.completedAt.toISOString() : new Date(scan.completedAt).toISOString();
        refreshed.set(pid, at);
      }
    }
  }
  return refreshed;
}

/**
 * "Changes since last scan" (QA retest 2 N22, Retest 3 T1/T10): the current
 * state (each active prompt's latest delivered answer, single refreshes
 * included: `effective`, buildEffectiveScan over `carryScans`) against each
 * prompt's answer before the latest FULL scan. Refreshed prompts' items carry
 * `fromRefresh`. The scan-wide "X gained N mentions" items stay the latest
 * full scan's against the previous full scan (a refresh does not make them
 * stale). The dashboard list, the newest trend point's changeCount and
 * GET scan-details?scanId=<newest point> all come from this one call.
 */
function currentStateChanges(latestScan, previousScan, carryScans, effective, {
  activeIds = null, hiddenNames = [], ownBrand = null, brandName = null, resolveName = null, domain = null,
} = {}) {
  if (!latestScan) return [];
  const refreshedIds = refreshedPromptTimes(carryScans, latestScan, activeIds);
  const currentView = effective
    ? { results: effective.results, completedAt: latestScan.completedAt, competitorResults: latestScan.competitorResults }
    : latestScan;
  // Trace round: the stored totals are the latest FULL scan's, so they are
  // compared on that scan's own answers (`totalsScan`), never on the merged
  // view, where a prompt that failed (or was refreshed after failing) shows
  // its carried answer and looked delivered: a false "32 → 28".
  return computeChanges(currentView, previousScan, carryScans, {
    activeIds, hiddenNames, refreshedIds, ownBrand, brandName, resolveName, domain, totalsScan: latestScan,
  });
}

/**
 * Retest 4 (U15): the newest trend point's changes as recorded: the current
 * state over every non-deleted prompt (`recordedIds`, paused ones included),
 * so pausing a prompt never recounts the Scan History row. With no paused
 * prompt this is the active list itself (`activeChanges`, when given).
 */
function recordedStateChanges(latestScan, previousScan, carryScans, {
  activeChanges = null, pausedCount = 0, recordedIds = null, hiddenNames = [],
  ownBrand = null, brandName = null, resolveName = null, domain = null,
} = {}) {
  if (!latestScan) return [];
  if (activeChanges && (!recordedIds || pausedCount === 0)) return activeChanges;
  const eff = buildEffectiveScan(carryScans, recordedIds, ownBrand, hiddenNames, { legacyCompetitors: latestScan.competitorResults });
  return currentStateChanges(latestScan, previousScan, carryScans, eff, {
    activeIds: recordedIds, hiddenNames, ownBrand, brandName, resolveName, domain,
  });
}

/**
 * Retest 3 (T10): the changes of trend point `idx` of `scans` (newest first)
 * against each prompt's previous delivered answer in `carryScans`. The trend
 * point's changeCount and GET scan-details?scanId= for that point both call
 * this with the dashboard's loaded scans (loadDashboardScans), so the count
 * and the list always agree. Scan-details used its own 90-day read with
 * every answer's text, while the dashboard counts without most texts
 * (VERIFY-1 #5: "17 changes" against a list of 16).
 */
function trendPointChanges(scans, idx, carryScans, {
  activeIds = null, hiddenNames = [], ownBrand = null, brandName = null, resolveName = null, domain = null,
} = {}) {
  const scan = scans?.[idx];
  if (!scan) return [];
  return computeChanges(scan, scans[idx + 1] || null, carryScans, {
    activeIds, hiddenNames, ownBrand, brandName, resolveName, domain,
  });
}

// Sorted promptIds a scan covered ('' when none): two scans are comparable
// scan-wide only when these match.
function scannedPromptKey(scan) {
  return (scan?.results || [])
    .map((r) => r.promptId?.toString())
    .filter(Boolean)
    .sort()
    .join(',');
}

function sameScannedPrompts(a, b) {
  const key = scannedPromptKey(a);
  return key !== '' && key === scannedPromptKey(b);
}

// Review round (#1): the answers a scan delivered, as sorted
// "promptId:platformId" keys (errored answers left out). Memoised per scan
// object: each scan is compared twice in the trend.
// Google surfaces (D12): noAnswer results are left out too (isMeasured), like
// errored ones: a noAnswer adds no brands to the totals. So when an AI
// Overview (or AI Mode answer) appears or disappears for a prompt between the
// two scans, the keys differ and sameDeliveredAnswers skips the scan-wide
// totals block (own mentions total, competitor total changes) for that pair.
// That is on purpose: comparing those totals would report the answer coming
// or going as phantom mention gains or losses. On a monitor that tracks AI
// Overviews this skips the totals block on most scans; per-answer items are
// not affected. (Changeable: compare totals over the measured
// prompt-engine pairs both scans share instead of requiring equal keys.)
const deliveredKeyMemo = new WeakMap();
function deliveredAnswerKey(scan) {
  if (!scan || typeof scan !== 'object') return '';
  const hit = deliveredKeyMemo.get(scan);
  if (hit !== undefined) return hit;
  const keys = [];
  for (const r of scan.results || []) {
    const pid = r?.promptId?.toString();
    if (!pid) continue;
    for (const p of r.platforms || []) {
      if (isMeasured(p) && p.platformId) keys.push(`${pid}:${p.platformId}`);
    }
  }
  const key = keys.sort().join(',');
  deliveredKeyMemo.set(scan, key);
  return key;
}

// Equal sets, the empty set included (results stored without per-engine
// entries compare as before; sameScannedPrompts already needs prompts).
function sameDeliveredAnswers(a, b) {
  return deliveredAnswerKey(a) === deliveredAnswerKey(b);
}

// `activeIds` (Set of promptId strings, optional): only these prompts count,
// so the chart's latest point agrees with the headline metrics, which cover
// the active prompts only (deleted / paused / locked prompts drop out).
// Retest 3 (T13): `recordedIds` (Set, optional): every NON-DELETED prompt
// (active + paused). Each point's `recordedValue` (the chart and Scan History
// value) is the score the scan recorded at completion (`scan.recorded`), or,
// for scans from before that was stored, the score over these prompts. It
// was recomputed over the CURRENT active set, so pausing a prompt rewrote
// every past point (61 / 63 / 69 / 66 became 62 / 65 / 73 / 69). `value` and
// the pooled fields stay like-for-like (active set) for deltas.
// Review fix (M17/D1): `scoresOnly` (the monitor card) returns each point's
// date, scan id and scores only: no change count, no pooled numbers.
function computeTrendData(scans, carryScans, activeIds = null, hiddenNames = [], domain = null, { recordedIds = null, scoresOnly = false } = {}) {
  const counts = (pid) => !activeIds || activeIds.has(pid);
  const countsRecorded = (pid) => !recordedIds || recordedIds.has(pid);
  // Same prompt set: the recorded fallback is the like-for-like value.
  const sameSets = !recordedIds || (activeIds && recordedIds.size === activeIds.size && [...activeIds].every((id) => recordedIds.has(id)));
  // Each point also carries the pooled headline numbers of that moment
  // (pooledMetrics), so the stat cards' history and deltas use stored scan
  // values (QA M3/S2). Share of voice leaves hidden brands out, like the
  // headline does.
  const ownBrand = domain ? extractBrand(domain) : null;
  const hidden = (hiddenNames || []).filter((h) => typeof h === 'string' && h.trim());
  const isHidden = (name) => hidden.some((h) => isSameBrand(h, name || ''));
  // Share of voice per point from a light tally (brands keyed by
  // normalizeBrandKey, hidden names matched alias-aware, top 20 competitors).
  // aggregateCompetitors' alias merge per point cost about 1.6 s of CPU per
  // dashboard read at 100 prompts (gate B M7); the latest point is replaced by
  // the exact headline numbers in buildDashboardResponse.
  const pointMetrics = (pointResults) => {
    let ownMentions = 0;
    const others = new Map();
    for (const r of pointResults) {
      for (const p of (r.platforms || [])) {
        if (!isMeasured(p)) continue; // Google surfaces: noAnswer has no brands
        const ranking = Array.isArray(p.brandRanking) ? p.brandRanking : [];
        const own = ranking.find((b) => b.isTargetBrand);
        if (own) ownMentions += own.mentionCount || 1;
        else if (p.mentioned) ownMentions += 1;
        for (const b of ranking) {
          if (b.isTargetBrand || typeof b.brandName !== 'string' || !b.brandName.trim()) continue;
          if (ownBrand && isSameBrand(b.brandName, ownBrand)) continue;
          const key = normalizeBrandKey(b.brandName);
          others.set(key, (others.get(key) || 0) + (Number.isFinite(b.mentionCount) ? b.mentionCount : 1));
        }
      }
    }
    const names = new Map();
    for (const r of pointResults) for (const p of (r.platforms || [])) for (const b of (p.brandRanking || [])) {
      if (typeof b.brandName === 'string') names.set(normalizeBrandKey(b.brandName), b.brandName);
    }
    // Retest 3 (T15/D-T15): every brand counts (the top-20 cut made mention
    // share depend on how many small brands a point had).
    const top = [...others.entries()]
      .filter(([key]) => !(hidden.length > 0 && isHidden(names.get(key) || key)));
    const competitorResults = [{ isOwn: true, mentions: ownMentions }, ...top.map(([, mentions]) => ({ isOwn: false, mentions }))];
    return pooledMetrics(pointResults, competitorResults, domain);
  };
  // scans are sorted newest-first from the DB query
  // Detect which calendar dates have multiple scans so we can add time
  const dateCounts = {};
  for (const scan of scans) {
    const d = scan.completedAt || scan.startedAt;
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    dateCounts[key] = (dateCounts[key] || 0) + 1;
  }

  // F18-02: carry-forward visibility so the chart matches computeMetrics.
  // Pre-fix: each point used only that scan's raw results — for a tick
  // that ran only daily prompts (skipping the monthly), visibility dropped
  // because the monthly result wasn't included, even though the *known
  // state* of the monthly prompt hadn't changed. Now: for each scan
  // point, build the effective state from all carryScans with completedAt
  // <= that scan's completedAt, so slow-frequency prompts contribute
  // their last-known result rather than vanishing.
  //
  // `carryScans` is optional — when omitted (legacy callers) or empty,
  // falls back to raw per-scan visibility. (Treating empty-array same as
  // missing prevents the misuse case where a caller passes `[]` and
  // accidentally zeros out every point.)
  const carryDesc = Array.isArray(carryScans) && carryScans.length > 0 ? carryScans : null;

  return scans.map((scan, idx) => {
    // QA retest 2 (N22): the newest point is the current state, so a
    // single-prompt refresh after it updates that prompt's part of it (the
    // headline numbers, which the newest point carries, already did) instead
    // of adding a point of its own.
    const cutoff = idx === 0 ? null : scan.completedAt;
    // `at` (Dec 19, C2): another cutoff (the point before this one).
    const resultsFor = (include, at = cutoff) => {
      if (!carryDesc) {
        const own = at === cutoff ? scan : (scans.find((s) => s.completedAt === at) || { results: [] });
        return (own.results || []).filter((r) => include(r.promptId?.toString()));
      }
      const effectiveMap = new Map();
      // carryDesc is sorted DESC; we want all scans completedAt <= this scan's
      // completedAt, latest-first so "first seen" wins (carry-forward semantic).
      for (const cs of carryDesc) {
        if (!cs.completedAt || (at && cs.completedAt > at)) continue;
        for (const r of (cs.results || [])) {
          const pid = r.promptId?.toString();
          // Same rule as buildEffectiveScan: last DELIVERED result per prompt.
          if (pid && include(pid) && !effectiveMap.has(pid) && promptDelivered(r)) effectiveMap.set(pid, r);
        }
      }
      return [...effectiveMap.values()];
    };
    const pointResults = resultsFor(counts);
    // UX audit (D1): each point is the average of its prompt scores, from the
    // answers stored on the scans (the same method as the headline).
    const pointAvg = averagePromptVisibility(pointResults);
    const value = pointAvg.score ?? 0;
    // Google surfaces (D5): every counted prompt's latest delivered answer is
    // "no AI answer" (or errored): the point measures nothing. Main's gap flags
    // (notScored / valueNotScored) plus `noAnswerOnly`, so the chart leaves a
    // gap and the stat-card histories (pooled 0s below) are not read as 0%.
    const noAnswerOnly = !pointResults.some((r) => (r.platforms || []).some(isMeasured))
      && pointResults.some((r) => (r.platforms || []).some((p) => p && !p.error && p.noAnswer));
    // Single-prompt refreshes after the newest point, which its numbers include.
    let refreshedAt = null;
    if (idx === 0 && carryDesc) {
      const later = carryDesc.find((cs) => cs.completedAt && cs.completedAt > scan.completedAt && cs.trigger === 'single');
      if (later) refreshedAt = later.completedAt.toISOString();
    }
    // Retest 3 (T13): the score as recorded (see the note above). The newest
    // point after a single-prompt refresh is the current state (N22), so it
    // is computed over the non-deleted prompts, refresh included.
    // UX audit (D1): a recorded score is trusted only when it was computed
    // with the current method (scoreVersion); older ones are recomputed from
    // the stored answers over the non-deleted prompts (T13 still holds:
    // pausing a prompt never rewrites a past point). The recorded number is
    // the fallback only when no stored answer can be scored.
    // Review fix: trendPointScore is the one rule the client report's trend
    // uses too (reportService), so both show the same number for a scan.
    // Null (no prompt scored) is sent as 0 for older frontends, with
    // `notScored: true` so the chart can leave a gap.
    const recordedScore = trendPointScore(
      scan.recorded, sameSets ? pointResults : resultsFor(countsRecorded), { useRecorded: !refreshedAt },
    );
    const recordedValue = recordedScore ?? 0;

    // Dec 19 QA (C2): this point against the one before it, on the engines
    // both scans have with the same method (trendPointBaseline).
    const baseline = trendPointBaseline(scan, scans[idx + 1] || null, pointResults, () => resultsFor(counts, scans[idx + 1].completedAt));

    const d = scan.completedAt || scan.startedAt;
    if (scoresOnly) {
      return {
        date: d.toISOString(), value, recordedValue,
        ...(recordedScore == null ? { notScored: true } : {}),
        ...(pointAvg.score == null ? { valueNotScored: true } : {}),
        ...(noAnswerOnly ? { noAnswerOnly: true } : {}),
        scanId: scan._id ? scan._id.toString() : null,
        ...baseline,
      };
    }
    const month = d.toLocaleString('en-US', { month: 'short' });
    const day = d.getDate();

    // Add time when multiple scans share the same calendar date
    const dateKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const time = dateCounts[dateKey] > 1
      ? ' ' + d.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' })
      : '';

    // QA retest 2 (N23): this scan's changes, the same list the "Changes
    // since last scan" panel shows for it: each prompt against its previous
    // delivered answer (carry-forward), competitor moves included. Only the
    // count travels here (the lists made the payload grow with every point,
    // gate B M6); GET scan-details?scanId= serves the list for one scan.
    // Retest 3 (T1/T10): trendPointChanges, the call scan-details makes for
    // this point on the same loaded scans (ownBrand for the re-measure across
    // the counting-rule change). The newest point's count is replaced by the
    // dashboard list's length (currentStateChanges) in buildDashboardResponse.
    // Retest 4 (T1): `domain` too, so the own cited pages are compared here
    // exactly as in the list scan-details serves for this point.
    // Retest 4 (U15): counted as recorded, over the non-deleted prompts
    // (`recordedIds`, like recordedValue), so pausing a prompt never recounts
    // a past row (7 became 4). GET scan-details lists the same set.
    const changeCount = trendPointChanges(scans, idx, carryDesc, { activeIds: recordedIds || activeIds, hiddenNames, ownBrand, domain }).length;

    // A scan none of whose answers was ranked (the analysis fell back to the
    // regex) is not a fair baseline for rank or visibility deltas (N6).
    const unranked = isUnrankedScan(scan);

    // `week` is a server-formatted label kept for older clients; the browser
    // formats `date` in its own time zone (QA S4: these labels were UTC on a
    // page whose date filter was local). `changes` stays [] for older clients.
    return {
      week: `${month} ${day}${time}`, value, recordedValue, date: d.toISOString(),
      // UX audit review (D2): no prompt scored at this point. The numbers
      // above stay 0 for older frontends; newer ones draw a gap / "Not scored".
      ...(recordedScore == null ? { notScored: true } : {}),
      ...(pointAvg.score == null ? { valueNotScored: true } : {}),
      ...(noAnswerOnly ? { noAnswerOnly: true } : {}),
      scanId: scan._id ? scan._id.toString() : null,
      trigger: scan.trigger || null,
      changes: [], changeCount, unranked,
      ...(refreshedAt ? { refreshedAt } : {}),
      ...pointMetrics(pointResults),
      ...baseline,
    };
  }).reverse(); // oldest first
}

/**
 * Dec 19 QA (C2): a trend point's engines and how it compares with the point
 * before it (`older`, the previous full scan). Additive fields:
 *  - `engines`: [{ id, source }] of the scan (stored, else derived);
 *  - `comparison`: { engines, excluded, newBaseline } against the point before
 *    (absent on the oldest point or when either side's engines are unknown);
 *  - `newBaseline: true` + `baselineReason` ('engines_changed' or
 *    'method_changed') on the first point after an engine was added or
 *    switched between app and API (or when no engine is shared): the chart
 *    marks it and no plain delta is drawn across it;
 *  - `comparableDelta`: when the engine set changed, this point's score minus
 *    the point before's, both over the shared engines only (null on a new
 *    baseline or when either side has no score there). Absent when nothing
 *    changed (the plain value delta is the fair one then).
 * `pointResults`: this point's carry-forward results; `olderResults()` builds
 * the point before's (only called when needed).
 */
function trendPointBaseline(scan, older, pointResults, olderResults) {
  const engines = aiTrackerView.scanEngineSet(scan);
  const out = engines.length > 0 ? { engines } : {};
  if (!older) return out;
  const cmp = aiTrackerView.compareEngineSets(scan, older);
  if (!cmp) return out;
  out.comparison = { engines: cmp.engines, excluded: cmp.excluded, newBaseline: cmp.newBaseline };
  // A removed engine alone (often a run that asked fewer prompts) is no new
  // baseline: the shared engines still compare.
  const marks = cmp.newBaseline || cmp.excluded.some((x) => x.reason !== 'removed');
  if (marks) {
    out.newBaseline = true;
    out.baselineReason = cmp.baselineReason || 'engines_changed';
  }
  if (cmp.changed) {
    if (cmp.newBaseline) out.comparableDelta = null;
    else {
      const now = averagePromptVisibility(aiTrackerView.restrictToEngines(pointResults, cmp.engines)).score;
      const before = averagePromptVisibility(aiTrackerView.restrictToEngines(olderResults(), cmp.engines)).score;
      out.comparableDelta = Number.isFinite(now) && Number.isFinite(before) ? Math.round(now) - Math.round(before) : null;
    }
  }
  return out;
}

/**
 * Dec 19 QA (C2, M6): the dashboard's `comparison` (the latest full scan
 * against the one before, aiTrackerView.compareEngineSets, plus
 * `visibilityDelta` = the score change over the shared engines when the
 * engine set changed: null on a new baseline) and `changesMeta`:
 * { scanRunning, basedOnScanId, previousScanId }. A scan's results are written
 * only when it ends, so the change list is always the last finished pair;
 * scanRunning says a newer scan is on its way.
 */
function changesComparisonOf(latestScan, previousScan, lastPoint, tracker) {
  const meta = {
    scanRunning: scanStillRunning(tracker, latestScan),
    basedOnScanId: latestScan && latestScan._id ? String(latestScan._id) : null,
    previousScanId: previousScan && previousScan._id ? String(previousScan._id) : null,
  };
  if (!latestScan || !previousScan) return { comparison: null, meta };
  const cmp = aiTrackerView.compareEngineSets(latestScan, previousScan);
  if (!cmp) return { comparison: null, meta };
  const comparison = { scanId: meta.basedOnScanId, previousScanId: meta.previousScanId, ...cmp };
  if (cmp.changed) {
    comparison.visibilityDelta = cmp.newBaseline ? null
      : (lastPoint && lastPoint.scanId === meta.basedOnScanId && lastPoint.comparableDelta !== undefined ? lastPoint.comparableDelta : null);
  }
  return { comparison, meta };
}

/**
 * Dec 19 review (M6, Low): true while the monitor's scan is pending or
 * running AND its results are not saved yet. executeScan saves the scan as
 * 'ready' a moment before the monitor leaves 'scanning' (step 8 vs step 10):
 * then the latest finished scan IS that run, so nothing is running any more
 * as far as the change list and Scan History are concerned.
 */
function scanStillRunning(tracker, latestScan = null) {
  if (!tracker || (tracker.scanStatus !== 'scanning' && tracker.scanStatus !== 'pending')) return false;
  if (tracker.currentScanId && latestScan && latestScan._id && String(tracker.currentScanId) === String(latestScan._id)) return false;
  return true;
}

/**
 * Dec 19 QA (Low): the monitor's full scan in progress as a Scan History
 * entry, or null (no scan, or a one-prompt scan, which is no history entry).
 * `latestScan` (optional): the newest finished scan; a run already saved as
 * it is in the history list, so it is no running entry (no duplicate row).
 */
function runningScanEntry(tracker, latestScan = null) {
  if (!scanStillRunning(tracker, latestScan)) return null;
  if (tracker.scanScope === 'single') return null;
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    scanId: tracker.scanStatus === 'scanning' && tracker.currentScanId ? String(tracker.currentScanId) : null,
    status: 'running',
    queued: tracker.scanStatus === 'pending',
    startedAt: iso(tracker.scanStartedAt),
    trigger: null,
    promptsDone: Number.isFinite(tracker.scanPromptsDone) ? tracker.scanPromptsDone : null,
    promptsTotal: Number.isFinite(tracker.scanPromptsTotal) ? tracker.scanPromptsTotal : null,
  };
}

/** True when the scan delivered answers but ranked none of them (N6). */
function isUnrankedScan(scan) {
  let answered = 0;
  let ranked = 0;
  for (const r of scan?.results || []) {
    for (const p of r.platforms || []) {
      // Google surfaces: a noAnswer result has nothing to rank, so a scan of
      // only "no AI Overview" results is not "unranked".
      if (!isMeasured(p)) continue;
      answered++;
      if (!p.analysisDegraded && Array.isArray(p.brandRanking) && p.brandRanking.length > 0) ranked++;
    }
  }
  return answered > 0 && ranked === 0;
}

// Review (M6): `failedOnly` (optional) = the latest full scan's results of
// active prompts the view has no answer for at all (every engine failed, no
// earlier answer: a first scan). Their failed checks join failedCount and
// checkedCount only ("shown for 5 of 6 prompts (1 failed)", not "5 of 5");
// nothing else reads them (no score, `scanned` unchanged).
function computePlatformStats(latestScan, _domain, { failedOnly = null } = {}) {
  return PLATFORM_DISPLAY.map((p) => {
    const platformResults = [];
    let mentionCount = 0;
    let citationCount = 0;
    let totalCitationUrls = 0;
    let errorCount = 0;
    let failedOutsideView = 0;
    for (const r of failedOnly || []) {
      const plat = (r && Array.isArray(r.platforms) ? r.platforms : []).find((pl) => pl && pl.platformId === p.platformId);
      if (plat && plat.error && !plat.carried) failedOutsideView++;
    }
    // Google surfaces: coverage. answeredCount = results that can be scored
    // (isMeasured), noAnswerCount = prompts where Google showed no AI answer,
    // so the UI can say "AI Overview shown for 7 of 12 prompts". The counts
    // and visibility stay over measured results only.
    let answeredCount = 0;
    let noAnswerCount = 0;

    if (latestScan) {
      for (const r of (latestScan.results || [])) {
        const plat = (r.platforms || []).find((pl) => pl.platformId === p.platformId);
        if (plat) {
          platformResults.push(plat);
          if (plat.error) { errorCount++; continue; }
          if (plat.noAnswer) { noAnswerCount++; continue; }
          answeredCount++;
          if (plat.mentioned) mentionCount++;
          if (plat.cited) citationCount++;
          if (plat.citationCount != null) {
            totalCitationUrls += plat.citationCount;
          } else if (plat.citedUrls && plat.citedUrls.length > 0) {
            totalCitationUrls += new Set(plat.citedUrls).size;
          }
        }
      }
    }

    const engineAvg = averageAnswerVisibility(platformResults);
    // Dec 19 QA (H4): an engine with no result in the current view (turned
    // on, not scanned yet) has no score: `scanned: false`, `score: null`,
    // notScoredReason 'not_scanned' (never "0/100 Low").
    const scanned = platformResults.length > 0;
    // Why the card has no score: 'subject' ("Not scored") or, Google
    // surfaces, 'no_answer' (the engine showed no AI answer for any prompt).
    const engineNullReason = scanned ? scoreNullReason(engineAvg) : 'not_scanned';
    return {
      platformId: p.platformId,
      name: p.name,
      letter: p.letter,
      color: p.color,
      bgColor: p.bgColor,
      borderColor: p.borderColor,
      // UX audit (D1): the average of this engine's prompt scores (one answer
      // per prompt), so the cards match the headline's method. Review fix
      // (D2): 0 for older clients when nothing is scored, flagged.
      visibility: engineAvg.score ?? 0,
      ...(engineNullReason ? { visibilityScored: false, notScoredReason: engineNullReason } : {}),
      // Dec 19 QA (H4): unambiguous "not scanned yet" and the score or null.
      scanned,
      measured: answeredCount,
      score: scanned && engineAvg.score != null && engineNullReason == null ? engineAvg.score : null,
      mentionCount,
      citationCount,
      totalCitationUrls,
      errorCount,
      answeredCount,
      noAnswerCount,
      // v3 (M6): checks of this engine that failed (an error: not "no AI
      // answer", and a prompt the engine skips has no result at all), and
      // every check it was asked (answered + no answer + failed), so the
      // coverage reads "AI Overview shown for 5 of 6 prompts (1 failed)".
      failedCount: errorCount + failedOutsideView,
      checkedCount: answeredCount + noAnswerCount + errorCount + failedOutsideView,
    };
  });
}

// ─── v3 (M6): failed checks of the latest full scan ─────────────────────────
// At most this many free retries of one scan's failed checks.
const FAILED_RETRY_MAX = 2;

/**
 * v3 (M6), pure: the failed (prompt, engine) checks of `scan` (the latest
 * full scan) that still stand: active prompts (`activeIds`), engines the
 * monitor can still run (`engines`), never a carried entry or "no AI
 * answer", and no prompt a newer run (a one-prompt refresh in `newerScans`)
 * has answered since (its answers are the prompt's current ones).
 * Returns { items: [{ promptId, prompt, engine }], checksTotal } where
 * checksTotal counts every check of the scan's active prompts.
 * Review: `prompts` (optional, the prompt documents): an engine the prompt
 * no longer runs on (its own engine list) is no failure to retry (the run
 * skips it, so the retry was used up for nothing and the check stayed
 * listed), and an item names the prompt as it reads now.
 */
function failedChecksOfScan(scan, newerScans, { activeIds = null, engines = null, prompts = null } = {}) {
  const items = [];
  let checksTotal = 0;
  if (!scan) return { items, checksTotal };
  const promptById = new Map();
  for (const doc of prompts || []) if (doc && doc._id != null) promptById.set(String(doc._id), doc);
  const at = scan.completedAt ? new Date(scan.completedAt).getTime() : NaN;
  const answeredLater = new Set();
  for (const s of newerScans || []) {
    if (!s || String(s._id) === String(scan._id)) continue;
    const sAt = s.completedAt ? new Date(s.completedAt).getTime() : NaN;
    if (!Number.isFinite(sAt) || !Number.isFinite(at) || sAt <= at) continue;
    for (const r of s.results || []) {
      if (r && r.promptId != null && promptDelivered(r)) answeredLater.add(String(r.promptId));
    }
  }
  const engineOn = Array.isArray(engines) ? new Set(engines) : null;
  for (const r of scan.results || []) {
    const pid = r && r.promptId != null ? String(r.promptId) : null;
    if (!pid || (activeIds && !activeIds.has(pid))) continue;
    const plats = Array.isArray(r.platforms) ? r.platforms.filter(Boolean) : [];
    checksTotal += plats.length;
    if (answeredLater.has(pid)) continue;
    const doc = promptById.get(pid) || null;
    for (const p of plats) {
      if (!p.error || p.carried || p.noAnswer) continue;
      if (engineOn && !engineOn.has(p.platformId)) continue;
      if (doc && !promptRunsEngine(doc, p.platformId)) continue;
      const text = doc && typeof doc.prompt === 'string' && doc.prompt.trim() ? doc.prompt : (r.prompt || '');
      items.push({ promptId: pid, prompt: text, engine: p.platformId });
    }
  }
  return { items, checksTotal };
}

/** Review (M6): true when a prompt runs on `engine` (an empty or missing
 *  engine list runs every engine of the monitor, as runScan reads it). */
function promptRunsEngine(doc, engine) {
  const own = doc && Array.isArray(doc.models) ? doc.models : null;
  return !own || own.length === 0 || own.includes(engine);
}

/**
 * v3 (M6): the dashboard's `failedChecks`, or null when nothing failed:
 * { scanId, count, checksTotal, retryable, retriesLeft, items }. Not
 * retryable while a scan (or a retry) runs or once the retries are used.
 */
function failedChecksSummary(scan, newerScans, tracker, { activeIds = null, prompts = null } = {}) {
  if (!scan || scan.trigger === 'single') return null;
  const { items, checksTotal } = failedChecksOfScan(scan, newerScans, { activeIds, prompts, engines: tracker ? computeAvailablePlatformIds(tracker) : null });
  if (items.length === 0) return null;
  const used = Number.isFinite(scan.failedRetries) ? scan.failedRetries : 0;
  const retriesLeft = Math.max(0, FAILED_RETRY_MAX - used);
  const running = !!tracker && (tracker.scanStatus === 'pending' || tracker.scanStatus === 'scanning');
  return {
    scanId: String(scan._id),
    count: items.length,
    checksTotal,
    retryable: retriesLeft > 0 && !running,
    retriesLeft,
    items,
  };
}

// "A", "A and B", "A, B and C".
function joinNames(names) {
  const list = names.filter(Boolean);
  if (list.length > 1) return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return list[0] || '';
}

// A prompt quoted for a title or a sentence (long prompts shortened).
function quotePrompt(text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  return `"${t.length > 80 ? `${t.slice(0, 77)}...` : t}"`;
}

function engineName(platformId) {
  return PLATFORM_DISPLAY.find((pd) => pd.platformId === platformId)?.name || platformId;
}

function pct(n, d) {
  return d > 0 ? Math.round((n / d) * 100) : 0;
}

// Action items (Retest 3 L13; UX audit H7/H2): services/aiTrackerActionItems.
// generateActionItems keeps its name here for the scan email and the tests.

// ─── Helper: relative date formatting ─────────────────────────────────────

function formatRelativeDate(date) {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// ═══════════════════════════════════════════════════════════════════════════
// STUCK SCAN RECOVERY
// ═══════════════════════════════════════════════════════════════════════════

// Reset scans stuck in 'scanning' or 'pending' for more than 30 minutes
async function recoverStuckScans(workspaceId) {
  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
  const result = await AiTracker.updateMany(
    {
      workspaceId,
      scanStatus: { $in: ['scanning', 'pending'] },
      updatedAt: { $lt: thirtyMinAgo },
    },
    { $set: { scanStatus: 'failed', scanError: 'Scan timed out and was automatically recovered' } }
  );
  if (result.modifiedCount > 0) {
    console.log(`[ai-tracker-scan] Recovered ${result.modifiedCount} stuck scan(s) in workspace ${workspaceId}`);
  }
}

// Retest 4 (trace round, S9): GET /scan never recovered a stuck scan (only a
// new scan request did), so every open tab now following a scan polled one
// that had died every 4 s with no end. When the monitor read for the status
// is itself scanning or pending and has not been written for the same 30
// minutes recoverStuckScans uses, recover it and serve the fresh state (the
// poll then sees 'failed' with the recovery message and stops).
const STUCK_SCAN_MS = 30 * 60 * 1000;
async function recoverIfStuck(tracker) {
  if (!tracker || !['scanning', 'pending'].includes(tracker.scanStatus)) return tracker;
  const at = tracker.updatedAt ? new Date(tracker.updatedAt).getTime() : NaN;
  if (!Number.isFinite(at) || Date.now() - at < STUCK_SCAN_MS) return tracker;
  await recoverStuckScans(tracker.workspaceId);
  return (await AiTracker.findById(tracker._id)) || tracker;
}

// ═══════════════════════════════════════════════════════════════════════════
// BACKGROUND SCAN EXECUTION (fire-and-forget)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Phase 8 — clamp a monitor's engine list to the tier's per-scan engine cap
 * (maxAiTrackerPlatforms: 2 Free / 6 paid since the Google surfaces). Pure;
 * returns the same array when no clamp is needed (null/absent cap, or already
 * within cap). Enforced at scan
 * time so a downgrade that left a monitor over-provisioned can't keep querying
 * extra engines.
 */
function clampEnginesToTier(models, maxEngines) {
  if (!Array.isArray(models) || !maxEngines || models.length <= maxEngines) return models;
  return models.slice(0, maxEngines);
}

// promptDelivered (services/aiTrackerView): at least one engine answered. A
// prompt that did not deliver is not billed and its schedule does not advance.

/** Number of prompts in a scan's results that delivered (see promptDelivered). */
function deliveredPromptCount(results) {
  return Array.isArray(results) ? results.filter(promptDelivered).length : 0;
}

/**
 * Prompts finished so far from the engine's progress percent (Retest 3,
 * UX5/R9). runScan reports done engine×prompt steps as a rounded percent and
 * runs each engine's prompts in order, so done steps / engines = prompts done
 * per engine. The half point undoes the percent's rounding; 100% = all.
 */
function promptsDoneOf(progress, total) {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(progress) || progress <= 0) return 0;
  if (progress >= 100) return total;
  return Math.max(0, Math.min(total, Math.floor(((progress + 0.5) * total) / 100)));
}

// ── Fixed-rate scheduler math ────────────────────────────────────────────────
// Pure helpers extracted from executeScan so the scheduling contract is
// property-testable (test plan Phase 2). Behavior-identical to the previous
// inline code — executeScan calls these for its due-set and timer advance.

const FREQ_DAYS = { 'Daily': 1, 'Weekly': 7, 'Bi-weekly': 14, 'Monthly': 30 };

/** Frequency interval in ms, scaled by the dev time scale. Unknown → Weekly. */
function freqMsOf(frequency, timeScale) {
  return ((FREQ_DAYS[frequency] || 7) / timeScale) * 24 * 60 * 60 * 1000;
}

// Tolerance absorbs cron's 1-minute real-time granularity so prompts with
// harmonically related frequencies (weekly + bi-weekly) always land in the
// same scan. Capped at 10% of the shortest interval to prevent high time
// scales from making everything appear due (e.g. at 10000x, Daily=8.6s, a
// fixed 2-min tolerance > interval). Empty prompt list → the 2-min cap.
function cronToleranceMs(activePrompts, timeScale) {
  const shortestIntervalMs = Math.min(...activePrompts.map((p) => freqMsOf(p.frequency, timeScale)));
  return Math.min(2 * 60 * 1000, shortestIntervalMs * 0.1);
}

function isPromptDue(p, scanStart, timeScale, toleranceMs) {
  if (!p.lastScannedAt) return true; // never scanned → always due
  const dueAt = p.lastScannedAt.getTime() + freqMsOf(p.frequency, timeScale);
  return scanStart.getTime() + toleranceMs >= dueAt;
}

// Fixed-rate timer advance. Three cases, in priority order:
//  - singlePrompt: the prompt was scanned NOW on demand — anchor to `now`;
//    jumping to the interval boundary would push a not-yet-due prompt's
//    lastScannedAt into the FUTURE (elapsed < interval → intervals = 1).
//  - past-dated history: jump to the most recent interval boundary at or
//    before scanStart — prevents drift AND catches up when multiple
//    intervals have passed (server downtime).
//  - no history OR future-dated lastScannedAt (clock skew / manual DB edit):
//    normalize to `now` rather than honoring anomalous future dates that the
//    Math.max(1, …) floor would push even further into the future.
function advanceLastScannedAt(p, { scanStart, now, timeScale, singlePrompt = false }) {
  if (singlePrompt) return now;
  if (p.lastScannedAt && p.lastScannedAt <= scanStart) {
    const freqMs = freqMsOf(p.frequency, timeScale);
    const elapsed = scanStart.getTime() - p.lastScannedAt.getTime();
    const intervals = Math.max(1, Math.floor(elapsed / freqMs));
    return new Date(p.lastScannedAt.getTime() + intervals * freqMs);
  }
  return now;
}

/** The earlier of two dates (a missing second date is ignored). */
function earlierDate(a, b) {
  return b instanceof Date && !Number.isNaN(b.getTime()) && b < a ? b : a;
}

// ── Tracker 2.0 (T4): per-engine cadence inside executeScan ─────────────────
/**
 * One run's per-engine scheduler (the pure rules live in
 * services/aiTrackerCadence; carry-forward in services/aiTrackerCarry).
 * The engines are the monitor's engines that can run on this server (key
 * set, switched on), narrowed per prompt by its own list. `sched` is the cost
 * guard's prompt view (a slowed frequency); `trackerCostGuard.
 * engineMinFrequency` adds its per-engine floor for API engines.
 *  - isDue(p): any engine of p due; undefined when no engine can run p (the
 *    caller keeps the prompt-level rule: F4-19 runs and their banners).
 *  - planFor(prompts, { force, singlePrompt }): Map promptId →
 *    { engines, ask, due, carry } (planPromptEngines).
 *  - runInput(prompts, plan, trackerId): runScan's { plan, carry }. A carry
 *    read that fails is logged and the run goes on without carried entries.
 *  - nextDueAt(p): the earliest due (p, engine) date; undefined when no engine.
 *  - writeEngineState(prompts, plan, results, { scanId, now, singlePrompt }):
 *    one bulk write of engineStateWrites per prompt. Never throws.
 */
function tracker2Cadence(tracker, { scanStart, timeScale = 1, toleranceMs = 0, sched = (p) => p, costPolicy = null, trackerCostGuard = null } = {}) {
  const available = new Set(getAvailablePlatformIdsSilent());
  const monitorEngines = (tracker.defaultModels || []).filter((id) => available.has(id));
  const minFrequencyOf = trackerCostGuard && costPolicy
    ? (engineId) => trackerCostGuard.engineMinFrequency(engineId, costPolicy)
    : null;
  // The cost guard's view drops engineState: put it back (and the stored
  // cadence, which the D8 stagger reads).
  const viewOf = (p) => {
    const v = sched(p);
    return v === p || !v ? p : { ...v, engineState: p.engineState, baseFrequency: p.frequency };
  };
  const enginesOf = (p) => trackerCadence.promptEngines(p, monitorEngines);
  const opts = { scanStart, timeScale, toleranceMs, minFrequencyOf };
  return {
    isDue(p) {
      const engines = enginesOf(p);
      if (engines.length === 0) return undefined;
      return trackerCadence.planPromptEngines(viewOf(p), engines, opts).due.length > 0;
    },
    planFor(prompts, { force = false, singlePrompt = false } = {}) {
      const plan = new Map();
      for (const p of prompts || []) {
        const engines = enginesOf(p);
        if (engines.length > 0) plan.set(String(p._id), trackerCadence.planPromptEngines(viewOf(p), engines, { ...opts, force, singlePrompt }));
      }
      return plan;
    },
    async runInput(prompts, plan, trackerId) {
      const ask = new Map([...plan].map(([pid, entry]) => [pid, entry.ask]));
      let carry = null;
      if ([...plan.values()].some((entry) => entry.carry.length > 0)) {
        try {
          carry = await trackerCarry.loadCarriedEntries({
            trackerId, prompts, plan, now: scanStart, timeScale, engineStateOf: trackerCadence.engineStateOf,
            // Never drop a carry before the pair's next planned ask (a floor
            // or cost-guard cadence longer than the 14-day max age).
            maxAgeDaysOf: (p, e) => trackerCadence.carryMaxAgeDaysFor(viewOf(p), e, { minFrequency: minFrequencyOf ? minFrequencyOf(e) : null }),
          });
        } catch (err) {
          console.error(`[ai-tracker-scan] loading carried answers failed for tracker ${trackerId}:`, err.message);
        }
      }
      return { plan: ask, carry };
    },
    nextDueAt(p) {
      const engines = enginesOf(p);
      if (engines.length === 0) return undefined;
      return trackerCadence.nextPromptDueAt(viewOf(p), engines, { scanStart, timeScale, minFrequencyOf });
    },
    async writeEngineState(prompts, plan, results, { scanId, now, singlePrompt = false }) {
      try {
        const byPrompt = new Map((results || []).map((r) => [String(r.promptId), r]));
        const ops = [];
        for (const p of prompts || []) {
          const entry = plan.get(String(p._id));
          if (!entry) continue;
          const set = trackerCadence.engineStateWrites(viewOf(p), byPrompt.get(String(p._id)), entry, {
            scanId, scanStart, now, timeScale, singlePrompt, minFrequencyOf,
          });
          if (Object.keys(set).length > 0) ops.push({ updateOne: { filter: { _id: p._id }, update: { $set: set } } });
        }
        if (ops.length > 0) await AiTrackerPrompt.bulkWrite(ops, { ordered: false });
      } catch (err) {
        console.error(`[ai-tracker-scan] engine state write failed for tracker ${tracker?._id}:`, err.message);
      }
    },
  };
}

/**
 * Retest 3 (T13): record a finished FULL scan's headline numbers on the scan
 * document (`recorded`), computed exactly as the dashboard headline is at
 * this moment: the same scans (loadDashboardScans, normalized), the prompts
 * active now, the same carry-forward view (buildEffectiveScan) and formula
 * (computeMetrics). Charts and Scan History show this value later, so pausing
 * a prompt no longer rewrites past scores.
 * Also returns what the scan notification says (UX5): the score, the change
 * against the previous full scan (like for like) and the top own-brand
 * change. Returns null when the scan is not the newest full scan (another one
 * finished meanwhile) or there is nothing to record. Never throws.
 */
/**
 * Review fix (D1/D2): the scan summary email's headline numbers. A full scan
 * uses what it just recorded (`summary.recorded`, recordFullScanMetrics: the
 * same numbers as the in-app notification, Scan History and the monitor
 * card), and "Not scored" when no prompt could be scored. Other runs (a
 * single-prompt scan, or nothing recorded) use the email's own read
 * (`metrics`, computeMetrics). Rates are whole percentages, 0 when unknown.
 * Google surfaces: "No AI answer" instead when the score is missing because
 * Google showed no AI answer for any prompt (notScoredReason 'no_answer').
 */
function scanEmailNumbers(metrics, summary) {
  const rec = summary && summary.recorded && typeof summary.recorded === 'object' ? summary.recorded : null;
  const m = rec || metrics || {};
  const notScored = rec ? rec.visibility === null : m.visibilityScored === false;
  const noAnswer = notScored && m.notScoredReason === 'no_answer';
  return {
    visibility: notScored ? (noAnswer ? 'No AI answer' : 'Not scored') : (Number.isFinite(m.visibility) ? m.visibility : 0),
    mentionRate: m.mentionRate || 0,
    shareOfVoice: m.shareOfVoice || 0,
    citationRate: m.citationRate || 0,
    avgSentiment: m.avgSentiment ?? null,
  };
}

/** Tracker 2.0 (T4): a result copy without its carried entries (scan email rows). */
function withoutCarried(r) {
  return { ...r, platforms: (r.platforms || []).filter((p) => !(p && p.carried)) };
}

/**
 * Tracker 2.0 (T4): measured answers in `results` (a view) that `scan`
 * itself asked for: the view's results that are this scan's own, their
 * measured (isMeasured) entries that are not carried.
 */
function freshAnswerCount(results, scan) {
  const own = new Set((scan && scan.results) || []);
  let n = 0;
  for (const r of results || []) {
    if (!own.has(r)) continue;
    for (const p of r.platforms || []) if (isMeasured(p) && !p.carried) n++;
  }
  return n;
}

// Review round (REVIEW-BE #2): `summary: false` (a scheduled scan, which
// sends no notification) records the score only: the scans are loaded and
// normalized for the headline view alone, and no change list is built.
// v3 review (lane G): read with the monitor's brand profile in scope, as the
// dashboard is, so the recorded score (monitor card, Scan History, scan
// email) counts aliases, own domains and look-alikes the same way. This runs
// after runScan has returned, outside the scan's own profile scope.
function recordFullScanMetrics(tracker, scanId, opts) {
  return brandProfile.runWithTracker(tracker, () => recordFullScanMetricsInScope(tracker, scanId, opts));
}
async function recordFullScanMetricsInScope(tracker, scanId, { summary = true } = {}) {
  try {
    const prompts = await AiTrackerPrompt.find({ trackerId: tracker._id }).select('_id active locked lastScannedAt').lean();
    const activeIds = new Set(prompts.filter((p) => p.active !== false && !p.locked).map((p) => p._id.toString()));
    const pausedCount = prompts.filter((p) => p.active === false && !p.locked).length;
    // The dashboard's window anchor (buildDashboardResponse).
    const oldestNeeded = carryAnchorOf(prompts);
    const ownBrand = extractBrand(tracker.domain);
    // No trend points are built here, so no older carry (trendCarry).
    const { recentScans, carryScans } = await loadDashboardScans(tracker._id, oldestNeeded, { ownBrand, viewOnly: !summary, trendCarry: false });
    const latest = recentScans[0];
    if (!latest || String(latest._id) !== String(scanId)) return null;
    const hidden = Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [];
    const effective = buildEffectiveScan(carryScans, activeIds, ownBrand, hidden, { legacyCompetitors: latest.competitorResults });
    const metrics = computeMetrics(effective, activeIds.size, null, tracker.domain);
    if (!metrics) return null;
    const recorded = {
      // Review fix (D2): null, not 0, when no prompt is scored (every answer
      // names the brand only as the subject), read as "Not scored". Google
      // surfaces: also null when nothing was measured (no AI answer), with
      // the reason recorded so readers say "No AI answer" instead.
      visibility: metrics.visibilityScored === false ? null : metrics.visibility,
      ...(metrics.notScoredReason ? { notScoredReason: metrics.notScoredReason } : {}),
      noAnswerPromptCount: metrics.noAnswerPromptCount || 0,
      mentionRate: metrics.mentionRate,
      citationRate: metrics.citationRate,
      shareOfVoice: metrics.shareOfVoice,
      averagePosition: metrics.averagePosition,
      avgSentiment: metrics.avgSentiment,
      totalCitationCount: metrics.totalCitationCount,
      ownPagesCited: metrics.ownPagesCited,
      answersCitingYou: metrics.answersCitingYou,
      // Google surfaces: noAnswer results are not measured answers
      // (ownCitationTotals uses isMeasured).
      answersMeasured: metrics.answersMeasured,
      // Tracker 2.0 (T4): of those, the answers this scan asked for (its
      // own results, carried answers left out): "measured today".
      answersFresh: freshAnswerCount(effective.results, latest),
      promptCount: activeIds.size,
      pausedCount,
      // UX audit (D1): readers trust `visibility` only at this version.
      scoreVersion: SCORE_VERSION,
      byEngine: engineMetrics(effective.results, tracker.domain),
    };
    await AiTrackerScan.updateOne({ _id: scanId }, { $set: { recorded } });
    if (!summary) return { recorded, previousVisibility: null, topChange: null };

    // The previous full scan's score over the same prompts (the trend
    // point's like-for-like value, which the dashboard delta uses).
    const previous = recentScans[1] || null;
    const before = previous
      ? buildEffectiveScan(carryScans, activeIds, ownBrand, hidden, { atOrBefore: previous.completedAt })
      : null;
    const previousVisibility = before ? averagePromptVisibility(before.results).score : null;
    // Dec 19 QA (C2): the score change over the engines both scans share with
    // the same method; none on a new baseline (no engine shared).
    const comparison = previous ? aiTrackerView.compareEngineSets(latest, previous) : null;
    let scoreDelta;
    if (comparison && comparison.changed) {
      const nowShared = comparison.newBaseline ? null : averagePromptVisibility(aiTrackerView.restrictToEngines(effective.results, comparison.engines)).score;
      const beforeShared = comparison.newBaseline || !before ? null : averagePromptVisibility(aiTrackerView.restrictToEngines(before.results, comparison.engines)).score;
      scoreDelta = Number.isFinite(nowShared) && Number.isFinite(beforeShared) ? Math.round(nowShared) - Math.round(beforeShared) : null;
    }
    const tableNames = (effective.competitorResults || []).filter((c) => !c.isOwn).map((c) => c.name);
    const changes = computeChanges(
      { results: effective.results, completedAt: latest.completedAt, competitorResults: latest.competitorResults },
      previous, carryScans,
      { activeIds, hiddenNames: hidden, ownBrand, brandName: brandDisplayName(effective.results, tracker.domain), resolveName: tableNameResolver(tableNames), domain: tracker.domain, comparison },
    );
    // Retest 4 (N15): own items first, else the biggest competitor item.
    return {
      recorded, previousVisibility, topChange: topScanChange(changes),
      ...(scoreDelta !== undefined ? { scoreDelta } : {}),
      ...(comparison ? { comparison } : {}),
    };
  } catch (err) {
    console.error(`[ai-tracker-scan] recording scan metrics failed for tracker ${tracker?._id}:`, err.message);
    return null;
  }
}

// The own-brand change a notification leads with: a real loss first, then a
// rank drop, a lost citation, a gain, a rank gain, a new citation, a rule note.
// Retest 4 (T1): the scan-wide own total ("Pipedrive mentions: 32 → 30") is
// typed 'lost' / 'gained' for older pages, but it is not one answer's event:
// fewer mentions comes after a lost citation, more mentions after a new one.
function topOwnChange(changes) {
  const rankOf = (c) => {
    // A counting-rule note is not a move: never the "top change".
    if (c.kind === 'rule') return 6;
    if (c.kind === 'mentions_down') return 2.5;
    if (c.kind === 'mentions_up') return 5.5;
    if (c.type === 'lost') return 0;
    if (c.type === 'declined' && c.kind !== 'citation_lost') return 1;
    if (c.kind === 'citation_lost') return 2;
    if (c.type === 'gained') return 3;
    if (c.type === 'improved') return 4;
    if (c.type === 'new_citation') return 5;
    return 6;
  };
  // A re-counted rank (kind 'rule' on a rank item) never headlines a
  // notification: it is not a move, and "rank dropped" would say it was.
  const own = (changes || []).filter((c) => c.own && !(c.kind === 'rule' && c.type !== 'lost'));
  if (own.length === 0) return null;
  return own.reduce((best, c) => (rankOf(c) < rankOf(best) ? c : best), own[0]);
}

/**
 * Retest 4 (N15): the change a scan notification names. The own-brand change
 * first (topOwnChange); with none, the biggest competitor item: the largest
 * scan-wide total move (mentions before citations on a tie), else the first
 * competitor that entered or left an answer. Null only when nothing changed.
 */
function topScanChange(changes) {
  const own = topOwnChange(changes);
  if (own) return own;
  const comp = (changes || []).filter((c) => c && c.type === 'competitor');
  const totals = comp.filter((c) => Number.isFinite(c.fromCount) && Number.isFinite(c.toCount) && c.toCount !== c.fromCount);
  if (totals.length > 0) {
    const size = (c) => Math.abs(c.toCount - c.fromCount) + (c.kind === 'mentions' || c.kind === 'mentions_down' ? 0.5 : 0);
    return totals.reduce((best, c) => (size(c) > size(best) ? c : best), totals[0]);
  }
  return comp.find((c) => c.kind === 'entered') || comp.find((c) => c.kind === 'left') || null;
}

// Retest 4 (N15): a competitor item as notification words.
function competitorChangeWords(c) {
  if (Number.isFinite(c.fromCount) && Number.isFinite(c.toCount) && typeof c.prompt === 'string') {
    const n = Math.abs(c.toCount - c.fromCount);
    const up = c.toCount > c.fromCount;
    const what = c.kind === 'citations' || c.kind === 'citations_down' ? 'citation' : 'mention';
    return `${c.prompt} ${up ? 'gained' : 'lost'} ${n} ${what}${n === 1 ? '' : 's'} (${c.fromCount} → ${c.toCount})`;
  }
  if ((c.kind === 'entered' || c.kind === 'left') && typeof c.detail === 'string') {
    // "New in the ChatGPT answer: HubSpot" → "HubSpot new in the ChatGPT answer"
    const cut = c.detail.indexOf(': ');
    const names = cut >= 0 ? c.detail.slice(cut + 2) : '';
    const on = c.platform ? ` the ${c.platform} answer` : ' the answer';
    if (!names) return null;
    return c.kind === 'entered' ? `${names} now in${on}` : `${names} no longer in${on}`;
  }
  return null;
}

/**
 * Retest 4 (N15): a single-prompt scan's notification. "Scan finished:
 * best CRM software for sales teams" and "Score 58/100 on 3 of 4 engines."
 * (the prompt's score over the engines that answered).
 */
function truncateWords(text, max) {
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function singleRefreshNotice(name, result) {
  const promptText = truncateWords(result?.prompt || 'your prompt', 80);
  const platforms = Array.isArray(result?.platforms) ? result.platforms : [];
  // Google surfaces: an engine that showed no AI answer delivered (it is not
  // a failure) but answered nothing to score (isMeasured).
  const answered = platforms.filter(isMeasured);
  const noAnswerOnly = answered.length === 0 && platforms.some((p) => p && !p.error && p.noAnswer);
  const parts = [`“${name}”: “${promptText}” was scanned again.`];
  if (noAnswerOnly) {
    parts.push('Google showed no AI answer for this prompt.');
  } else if (answered.length > 0) {
    // UX audit (D2): a prompt that names the brand only as the subject of
    // the question has no score.
    const score = promptVisibility(answered);
    const engines = answered.length === platforms.length
      ? `${answered.length} engine${answered.length === 1 ? '' : 's'}`
      : `${answered.length} of ${platforms.length} engines`;
    if (score == null) parts.push('Not scored: your brand is only the subject of this question.');
    else parts.push(`Score ${score}/100 on ${engines}.`);
  } else {
    parts.push('Open it to see what changed.');
  }
  return { title: `Scan finished: ${truncateWords(result?.prompt || 'your prompt', 60)}`, body: parts.join(' ') };
}

/**
 * UX audit H6: where a scan notification takes the reader. Every link opens
 * the monitor (`?monitor=<id>`, unchanged for old frontends). A delivered
 * one-prompt scan adds `&prompt=<id>`; a delivered full scan the user started
 * ('refresh_all') adds `#ait-changes`, which opens "Changes since last scan".
 * A first scan (trigger 'manual': setup or its free re-run) has nothing to
 * compare with, and a failed run opens the monitor so it can be scanned again.
 */
function scanReadyLink({ workspaceNumber, trackerId, trigger, nothingDelivered, singlePromptId }) {
  if (!workspaceNumber) return '';
  const base = `/workspace/${workspaceNumber}/ai-tracker?monitor=${trackerId}`;
  if (nothingDelivered) return base;
  if (singlePromptId) return `${base}&prompt=${singlePromptId}`;
  return trigger === 'refresh_all' ? `${base}#ait-changes` : base;
}

/**
 * The scan_ready notification body (UX5). "“Pipedrive AI Visibility”: 5 of 5
 * prompts answered. Visibility 61/100, down 5. Top change: rank dropped on
 * Perplexity for “best CRM software for sales teams”." The summary is left
 * out when it could not be computed.
 */
function scanReadyBody(name, answered, total, summary) {
  const parts = [`“${name}”: ${answered} of ${total} prompt${total === 1 ? '' : 's'} answered.`];
  // Google surfaces (D4): a prompt whose engines all showed no AI answer was
  // checked (it counts as answered above), but it has nothing to score.
  const noAnswerPrompts = summary?.recorded?.noAnswerPromptCount;
  if (Number.isFinite(noAnswerPrompts) && noAnswerPrompts > 0) {
    parts.push(`${noAnswerPrompts} had no Google AI answer.`);
  }
  if (summary && summary.recorded && summary.recorded.visibility === null && summary.recorded.notScoredReason === 'no_answer') {
    parts.push('No score: Google showed no AI answer to measure.');
  }
  if (summary && summary.recorded && Number.isFinite(summary.recorded.visibility)) {
    const v = summary.recorded.visibility;
    const prev = summary.previousVisibility;
    // Dec 19 QA (C2): across an engine or method change, the change over the
    // shared engines only (scoreDelta; null on a new baseline).
    const delta = summary.scoreDelta !== undefined
      ? (Number.isFinite(summary.scoreDelta) ? summary.scoreDelta : null)
      : (Number.isFinite(prev) ? v - prev : null);
    // Retest 4 (N15): "no change" read as "nothing changed" next to 9 changes.
    // UX audit (M22/D6): a score change is in points, pluralised.
    const pts = (n) => `${n} ${n === 1 ? 'pt' : 'pts'}`;
    const move = delta == null ? '' : delta > 0 ? `, up ${pts(delta)}` : delta < 0 ? `, down ${pts(-delta)}` : ', same as last scan';
    parts.push(`Visibility ${v}/100${move}.`);
    if (summary.comparison && summary.comparison.newBaseline) {
      parts.push(summary.comparison.baselineReason === 'method_changed'
        ? 'New baseline: an engine now answers another way.'
        : 'New baseline: the engines changed.');
    }
  }
  const c = summary?.topChange;
  const isTotal = c && c.type !== 'competitor' && (c.kind === 'mentions_down' || c.kind === 'mentions_up')
    && Number.isFinite(c.fromCount) && Number.isFinite(c.toCount);
  if (isTotal) {
    // Retest 4 (T1): a scan-wide total names no prompt ("2 fewer mentions (32 → 30)").
    const n = Math.abs(c.toCount - c.fromCount);
    parts.push(`Top change: ${n} ${c.kind === 'mentions_up' ? 'more' : 'fewer'} mention${n === 1 ? '' : 's'} (${c.fromCount} → ${c.toCount}).`);
  } else if (c && c.type === 'competitor') {
    // Retest 4 (N15): no own change, so the biggest competitor move.
    const words = competitorChangeWords(c);
    if (words) parts.push(`Top change: ${words}${c.kind === 'entered' || c.kind === 'left' ? (c.prompt ? ` for “${c.prompt}”` : '') : ''}.`);
  } else if (c) {
    const on = c.platform ? ` on ${c.platform}` : '';
    const what = c.kind === 'rule' ? `no longer counted${on}`
      : c.kind === 'citation_lost' ? `page no longer cited${on}`
      : c.type === 'lost' ? `mention lost${on}`
      : c.type === 'gained' ? `now mentioned${on}`
      : c.type === 'improved' ? `rank up${on}`
      : c.type === 'declined' ? `rank dropped${on}`
      : c.type === 'new_citation' ? `new citation${on}`
      : null;
    if (what) parts.push(`Top change: ${what}${c.prompt ? ` for “${c.prompt}”` : ''}.`);
  }
  if (parts.length === 1) parts.push('Open it to see what changed.');
  return parts.join(' ');
}

// What viewEngineSetOf reads of earlier runs: which prompt, which engine,
// how it answered, and whether it delivered (promptDelivered).
const ENGINE_SET_PROJECTION = 'completedAt results.promptId results.platforms.platformId results.platforms.source '
  + 'results.platforms.error results.platforms.carried';
// The dashboard's carry window (buildDashboardResponse's 90-day clamp).
const ENGINE_SET_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Review pass (issue 6): the engine set a run stores (AiTrackerScan.engines),
 * taken from the run's VIEW: each active prompt's latest delivered result as
 * of the run (this run's own answer, else the prompt's earlier one), which is
 * what the scan's score, trend point and changes are computed from. It was
 * the run's own results only, so a scheduled run that asked only its due
 * prompts lost the engines of the prompts it did not ask (Daily prompts
 * without AI Mode, Weekly ones with it): AI Mode read as "removed" on the
 * Daily days and "added" on the Weekly day, a false "New baseline: engines
 * changed" every week that dropped AI Mode's changes, the card's change and
 * the trend's delta. Engines carried for an asked prompt (Tracker 2.0) are in
 * its result already, so they are never "removed" either. An engine turned
 * off (or unavailable) leaves the set once no prompt's latest answer holds it.
 * `activePrompts`: the active, unlocked prompts (with lastScannedAt, which
 * bounds the read); `scanId`: the run itself (never read back); `asOf`
 * (optional, a retry of a finished scan): the view as of that moment.
 * Returns the run's own set when the view holds nothing or the read fails.
 */
async function viewEngineSetOf(trackerId, { results, activePrompts, scanId = null, asOf = null } = {}) {
  const runSet = aiTrackerView.deriveEngineSet(results);
  try {
    const active = new Map((activePrompts || []).map((p) => [String(p._id), p]));
    const view = new Map();
    const take = (list) => {
      for (const r of list || []) {
        const pid = r && r.promptId != null ? String(r.promptId) : null;
        if (pid && active.has(pid) && !view.has(pid) && promptDelivered(r)) view.set(pid, r);
      }
    };
    take(results);
    const until = asOf ? new Date(asOf) : new Date();
    const clamp = new Date(until.getTime() - ENGINE_SET_WINDOW_MS);
    // The oldest schedule anchor of a prompt this run holds no answer for:
    // its latest delivered answer is at or after it (a prompt never answered
    // has no anchor and nothing to find). An anchor past `asOf` (a later
    // refresh) says nothing about the answer then: the whole window.
    let floor = null;
    for (const [pid, p] of active) {
      if (view.has(pid) || !p.lastScannedAt) continue;
      let at = new Date(p.lastScannedAt);
      if (Number.isNaN(at.getTime()) || at > until) at = clamp;
      if (!floor || at < floor) floor = at;
    }
    if (floor) {
      if (floor < clamp) floor = clamp;
      const query = { trackerId, status: 'ready', completedAt: { $gte: floor, $lte: until } };
      if (scanId) query._id = { $ne: scanId };
      const earlier = await AiTrackerScan.find(query).sort({ completedAt: -1 }).select(ENGINE_SET_PROJECTION).lean();
      for (const s of earlier || []) take(s.results);
    }
    const set = aiTrackerView.deriveEngineSet([...view.values()]);
    return set.length > 0 ? set : runSet;
  } catch (err) {
    console.error(`[ai-tracker-scan] engine set read failed for tracker ${trackerId}:`, err.message);
    return runSet;
  }
}

async function executeScan(trackerId, userId = null, { force = false, promptIds = null, costAction = 'trackerRefreshAll', bill = true, trigger = null } = {}) {
  // promptIds  → restrict this run to specific prompts (Phase 8 single on-demand
  //              refresh). Implies force semantics for those prompts.
  // costAction → which credit-cost entry funds an on-demand run: 'trackerRefreshAll'
  //              (5 × n, refresh-all) or 'trackerRefreshSingle' (flat 5, one prompt).
  // bill       → false when the caller's org has deductions disabled (unmetered /
  //              BYOK); the on-demand charge is then skipped. Cron (force=false)
  //              never bills regardless. Default true (safe: only an explicit
  //              disable suppresses the charge).
  const singlePrompt = Array.isArray(promptIds) && promptIds.length > 0;
  const executeStartedAt = Date.now(); // Phase 9: end-to-end scan wall-clock
  // Wave 1 (§4c-1): trigger is passed EXPLICITLY by every caller — deriving
  // it from userId would misclassify cron (which passes the workspace owner
  // for credit routing) as a manual refresh. Fallback covers direct callers.
  const scanTrigger = trigger || (promptIds ? 'single' : (userId ? 'refresh_all' : 'cron'));
  // Speed (Dec 2026): a scan a person started asks each engine a few prompts
  // at once. Scheduled scans all start together, so they keep one at a time.
  const atOnce = scanTrigger === 'cron' ? 1 : scanSlots.userScanAtOnce();
  let settledCredits = 0;
  let resultsSaved = false; // P4-01: did the user actually get their results?
  let creditTxId = null;
  let orgId = null;
  let scanDocId = null; // hoisted so Phase H can mark the AiTrackerScan failed

  try {
    // ── 1. Atomic guard: claim the scan (prevents double-execution from race conditions)
    const claimed = await AiTracker.findOneAndUpdate(
      { _id: trackerId, scanStatus: { $in: ['ready', 'pending', 'idle', 'failed'] } },
      {
        $set: {
          scanStatus: 'scanning', scanProgress: 0, scanError: null,
          // What this run covers (QA retest 2, N22), whoever started it.
          scanScope: singlePrompt ? 'single' : 'all',
          scanPromptId: singlePrompt && promptIds.length === 1 && isValidObjectId(String(promptIds[0])) ? promptIds[0] : null,
          // Retest 3 (UX5/R9): per-prompt progress; the total is set once the
          // prompts of this run are known (step 3 and step 6).
          // UX audit H6: a manual run keeps the total and prompt list its
          // trigger preset (the UI shows "0 of 5 prompts" from the click);
          // a scheduled run starts from nothing. Engine counts always reset.
          scanStartedAt: new Date(), scanPromptsDone: 0, platformStatuses: [], scanAtOnce: atOnce,
          ...(!force && !singlePrompt ? { scanPromptsTotal: null, scanPromptIds: [] } : {}),
          // Review pass (issue 7): no run of this monitor is saved yet. A
          // restart or timeout recovery (index.js, recoverStuckScans) leaves
          // currentScanId on the scan it interrupted, which a failed-check
          // retry points at the latest finished scan; scanStillRunning then
          // read "nothing running" until step 5 set the new scan's id.
          currentScanId: null,
        },
        // QA 19 Dec (M5): a new run has no expected end yet (the progress
        // callback below sets it with $min, which needs a missing field).
        $unset: { scanEtaAt: 1 },
      },
      { new: true }
    );
    if (!claimed) return; // already scanning or doesn't exist

    const tracker = claimed;

    // ── 1b. Empty defaultModels guard — no platforms enabled (e.g. cleared
    //        by downgrade). Bail out without creating a scan doc or
    //        advancing per-prompt lastScannedAt. F19 reselection UI will
    //        prompt the user to re-pick platforms.
    if (!tracker.defaultModels || tracker.defaultModels.length === 0) {
      const retryDelay = (24 * 60 * 60 * 1000) / (_devTimeScale || 1);
      await AiTracker.findByIdAndUpdate(trackerId, {
        $set: {
          scanStatus: 'ready',
          scanProgress: 0,
          scanError: 'No platforms enabled',
          nextScanAt: new Date(Date.now() + retryDelay),
        },
      });
      return;
    }

    // ── 2. Resolve org for credit operations
    const ws = await Workspace.findById(tracker.workspaceId);
    orgId = ws?.organizationId?.toString() || null;

    // ── 2a. Phase 11 — Table 1: only a PAID org gets recurring monitoring.
    //        Scheduled scans (cron, force=false, not a single on-demand refresh)
    //        are ZERO-CREDIT (see step 4), so the credit model does NOT gate them
    //        — a tracker with no paying org would otherwise be re-scanned every
    //        week for free, forever, once its nextScanAt is set. Gate it here at
    //        the single scan chokepoint: UNSCHEDULE (nextScanAt=null) and skip a
    //        scheduled scan when there is no funding source — i.e. an org-less
    //        (personal) workspace, or a Free-tier org. Manual one-off checks
    //        (force=true) run through the on-demand path and are unaffected.
    //        Fail-open: on a tier-lookup error for a real org we proceed rather
    //        than silently unscheduling a paid tracker.
    // ── 2a'. SAAS-13: a workspace under a client-billing lock (or a downgrade
    //         lock) runs no SCHEDULED scans: its client stopped paying, so the
    //         platform would carry the engine cost. Push the next try out a day
    //         (never null it): scans resume by themselves once the lock clears.
    if (!force && !singlePrompt && (ws?.clientLocked || ws?.locked)) {
      const retryDelay = (24 * 60 * 60 * 1000) / (_devTimeScale || 1);
      await AiTracker.findByIdAndUpdate(trackerId, {
        $set: { scanStatus: 'ready', scanProgress: 0, nextScanAt: new Date(Date.now() + retryDelay) },
      });
      return;
    }

    if (!force && !singlePrompt) {
      let denyRecurring = false;
      if (!orgId) {
        denyRecurring = true; // no org ⇒ no subscription/credits fund recurring scans
      } else {
        try {
          const { tier } = await tierService.getOrgTierConfig(orgId);
          if (tier === 'free') denyRecurring = true;
        } catch (e) {
          console.warn(`[ai-tracker-scan] recurring-scan gate lookup failed for tracker ${trackerId}:`, e.message);
        }
      }
      if (denyRecurring) {
        await AiTracker.findByIdAndUpdate(trackerId, {
          $set: { scanStatus: 'ready', scanProgress: 0, nextScanAt: null },
        });
        return;
      }
    }

    // ── 2b. Phase 8 — enforce the per-tier ENGINE cap at scan time.
    // maxAiTrackerPlatforms (2 Free / 4 paid) is checked at monitor create/update,
    // but a downgrade can leave a monitor configured with more engines than the
    // new tier allows. Clamp the in-memory defaultModels for THIS run (not
    // persisted — the monitor keeps its config; it just won't query the extras
    // while on a lower tier). Best-effort: on lookup error, scan as configured.
    if (orgId && Array.isArray(tracker.defaultModels) && tracker.defaultModels.length > 0) {
      try {
        const { config } = await tierService.getOrgTierConfig(orgId);
        tracker.defaultModels = clampEnginesToTier(tracker.defaultModels, config?.maxAiTrackerPlatforms);
      } catch (e) {
        console.warn(`[ai-tracker-scan] engine-cap lookup failed for tracker ${trackerId}:`, e.message);
      }
    }

    // ── 3. Load prompts & platforms to estimate credit cost (skip inactive + locked prompts)
    // F4-15: the prior `.limit(500)` was a silent truncation. Capped at tier
    // level via maxAiTrackerPromptsPerMonitor at addPrompt time; bounded query
    // here for defense (10× the typical tier ceiling).
    const allActivePrompts = await AiTrackerPrompt.find({ trackerId, active: { $ne: false }, locked: { $ne: true } }).limit(5000);
    // Pricing launch (T5): the cost guard's scheduler view. In enforce mode,
    // while tripped, a Daily prompt whose engines are all API engines is
    // scheduled weekly. Every cadence read below goes through it, so the due
    // test, the timer advance and the next date agree. Manual runs still scan
    // what they are asked to. Never mutates the prompt documents.
    const trackerCostGuard = require('../services/trackerCostGuard');
    const costPolicy = await trackerCostGuard.policy();
    const sched = (p) => trackerCostGuard.scheduleView(p, costPolicy, tracker.defaultModels);

    // ── 3b. Filter prompts by frequency — only scan prompts that are due
    //        Manual scans (force=true) scan all prompts but only reset timers for due ones
    const scanStart = new Date();
    const timeScale = _devTimeScale; // >1 in dev accelerated mode, 1 = real time
    const CRON_TOLERANCE_MS = cronToleranceMs(allActivePrompts.map(sched), timeScale);
    // Prompt-level due (the prompt's own lastScannedAt): which prompts' own
    // anchor this run may reset.
    const isDuePrompt = (p) => isPromptDue(sched(p), scanStart, timeScale, CRON_TOLERANCE_MS);
    // Tracker 2.0 (T4): per-engine cadence (services/aiTrackerCadence). A
    // prompt is in a scheduled run when one of its engines is due; a prompt no
    // engine can run on keeps the prompt-level rule (F4-19 runs, banners).
    const cadenceOf = tracker2Cadence(tracker, { scanStart, timeScale, toleranceMs: CRON_TOLERANCE_MS, sched, costPolicy, trackerCostGuard });
    const isRunDue = (p) => cadenceOf.isDue(p) ?? isDuePrompt(p);
    // Manual scans scan all prompts (user gets fresh data) but track which were due
    // so we only reset lastScannedAt on due ones (preserving cooldown timers)
    const duePromptIds = new Set(allActivePrompts.filter(isDuePrompt).map((p) => p._id.toString()));
    // F20-04: `let` because the re-fetch at step 6 may filter out prompts
    // that became locked between the credit estimate and scan start.
    let prompts = force ? allActivePrompts : allActivePrompts.filter(isRunDue);
    // Phase 8 single refresh: restrict to the requested prompt(s) and treat them
    // as due (reset their cooldown timer), ignoring all others this run.
    if (singlePrompt) {
      const wanted = new Set(promptIds.map((id) => id.toString()));
      prompts = allActivePrompts.filter((p) => wanted.has(p._id.toString()));
      prompts.forEach((p) => duePromptIds.add(p._id.toString()));
    }
    // Tracker 2.0 (T4): each prompt's engines this run (ask / due / carry).
    const enginePlan = cadenceOf.planFor(prompts, { force, singlePrompt });

    const platformCount = tracker.defaultModels?.length || 0;
    const promptCount = prompts.length;

    // UX audit H6: the run's prompts are known: "0 of 5 prompts" and every
    // row Queued from here (covers the setup first scans and the cron, which
    // no trigger preset). Step 6 writes them again after the lock re-check.
    if (promptCount > 0) {
      await AiTracker.findByIdAndUpdate(trackerId, {
        $set: { scanPromptsTotal: promptCount, scanPromptsDone: 0, scanPromptIds: prompts.map((p) => p._id) },
      });
    }

    // ── 3c. Skip scan entirely if no prompts are due — but advance nextScanAt
    //        so the cron doesn't keep re-picking this tracker every cycle
    if (promptCount === 0) {
      console.log(`[ai-tracker-scan] No prompts due for ${trackerId}, skipping scan`);
      // Find the earliest next-due prompt to set nextScanAt precisely
      // Tracker 2.0 (T4): the earliest due (prompt, engine) pair.
      let nextDueAt = null;
      for (const p of allActivePrompts) {
        const due = cadenceOf.nextDueAt(p);
        if (due === undefined) {
          // No engine can run this prompt: the prompt-level date (as before).
          if (!p.lastScannedAt) { nextDueAt = scanStart; break; } // should not happen (would have been included)
          const at = new Date(p.lastScannedAt.getTime() + freqMsOf(sched(p).frequency, timeScale));
          if (!nextDueAt || at < nextDueAt) nextDueAt = at;
        } else if (!nextDueAt || due < nextDueAt) nextDueAt = due;
      }
      // Fallback: if no active prompts at all, schedule 1 day out (scaled)
      if (!nextDueAt) nextDueAt = new Date(scanStart.getTime() + (24 * 60 * 60 * 1000) / timeScale);
      await AiTracker.findByIdAndUpdate(trackerId, {
        $set: { scanStatus: 'ready', scanProgress: 0, nextScanAt: nextDueAt },
      });
      return;
    }

    // ── 4. Pre-deduct credits — ONLY for on-demand refresh (force=true).
    //       Scheduled / in-allowance scans (cron path, force=false) are
    //       ZERO-CREDIT per v4.1 (zero-credit list). On-demand refresh-all costs
    //       5 × active prompts (Table 2) — a fixed per-prompt price, no longer
    //       the old word-based estimate. Reconciled at settle to prompts actually
    //       scanned (F20-04 may drop some locked between estimate and scan).
    if ((force || singlePrompt) && bill && orgId && platformCount > 0 && promptCount > 0) {
      const estimatedCredits = resolveCredits(costAction, { activePrompts: promptCount });
      try {
        const { transactionId } = await creditService.preDeduct(
          orgId, userId, estimatedCredits,
          'aiTrackerScan', {
            feature: 'aiTrackerScan', trackerId: trackerId.toString(), estimatedCredits, workspaceId: tracker.workspaceId?.toString(),
            // Retest 3 (T2): what the credit history labels the row with
            // ("AI Tracker scan (5 prompts)", "AI Tracker refresh (1 prompt)").
            scope: costAction === 'trackerRefreshSingle' ? 'single' : 'all',
            promptCount,
            // The price this hold was made at, so history labels never divide
            // an old hold by a newer price.
            perPromptCredits: Math.round(estimatedCredits / promptCount),
            trackerName: tracker.name || tracker.domain,
          }
        );
        creditTxId = transactionId;
      } catch (creditErr) {
        if (creditService.isInsufficientCreditsError(creditErr)) {
          // Insufficient credits — push nextScanAt forward so cron doesn't retry every minute
          console.log(`[ai-tracker-scan] skipping scan for tracker ${trackerId}: ${creditErr.message}`);
          const retryDelay = (60 * 60 * 1000) / (_devTimeScale || 1); // 1 hour, scaled in dev
          await AiTracker.findByIdAndUpdate(trackerId, {
            $set: { scanStatus: 'ready', scanProgress: 0, scanError: 'Insufficient credits', nextScanAt: new Date(Date.now() + retryDelay) },
          });
          return;
        }
        // QA D2: a busy credit store (CREDITS_BUSY, nothing charged) or any other
        // reservation failure is NOT a shortfall: never recorded as "Insufficient
        // credits", and the schedule is left alone (this on-demand path is the
        // only one that reserves; cron scans are zero-credit).
        const busy = creditService.isCreditsBusyError(creditErr);
        console.error(`[ai-tracker-scan] credit reservation failed for tracker ${trackerId} trigger=${trigger || 'n/a'} cause=${creditService.describeReserveError(creditErr)}`);
        await AiTracker.findByIdAndUpdate(trackerId, {
          $set: { scanStatus: 'ready', scanProgress: 0, scanError: busy ? 'Credits busy, try again' : 'Scan could not start' },
        });
        return;
      }
    }

    // ── 5. Create scan document
    const scan = await AiTrackerScan.create({
      trackerId,
      startedAt: new Date(),
      trigger: scanTrigger,
      triggeredBy: scanTrigger === 'cron' ? null : (userId || null),
    });
    scanDocId = scan._id;
    await AiTracker.findByIdAndUpdate(trackerId, { $set: { currentScanId: scan._id } });

    // F20-04: re-check lock status immediately before runScan to narrow the
    // race window with concurrent downgrades. Pre-fix `prompts` was captured
    // at step 3 and could be minutes old by step 6 (credit estimate +
    // pre-deduct between them). If a downgrade webhook fired in that window,
    // the in-memory list still contained now-locked prompts and they got
    // scanned + charged. This re-fetch shrinks the race to the gap between
    // re-fetch and the first per-prompt API call (typically ms).
    if (prompts.length > 0) {
      const stillUnlocked = await AiTrackerPrompt
        .find({ _id: { $in: prompts.map((p) => p._id) }, locked: { $ne: true } })
        .select('_id')
        .lean();
      const unlockedSet = new Set(stillUnlocked.map((p) => p._id.toString()));
      const filteredPrompts = prompts.filter((p) => unlockedSet.has(p._id.toString()));
      if (filteredPrompts.length < prompts.length) {
        console.log(`[ai-tracker-scan] F20-04: dropped ${prompts.length - filteredPrompts.length} prompts locked between estimate and scan start (tracker ${trackerId})`);
      }
      prompts = filteredPrompts;
    }

    // ── 6. Run the scan engine
    // Cost-ledger context (Phase 1): threaded into the scan engine so every
    // per-engine search + analyzer call records its real COGS. Best-effort tier.
    let scanTier = '';
    if (orgId) {
      try { scanTier = (await tierService.getOrgTierConfig(orgId))?.tier || ''; } catch { /* best-effort */ }
    }
    const costCtx = {
      organizationId: orgId,
      workspaceId: tracker.workspaceId,
      userId,
      tier: scanTier,
      trackerId: trackerId?.toString(),
      // Pricing launch (T5): the cost-per-refresh unit is (scan, prompt).
      // runScan's per-call ctx sets promptId, the answer engine and the
      // engines really asked (platformCount) per prompt; the values here are
      // the run-level fallbacks for any scan-level row.
      runId: String(scan._id),
      trigger: scanTrigger,
      promptId: prompts.length === 1 ? String(prompts[0]._id) : null,
      promptCount: prompts.length,
      platformCount: tracker.defaultModels?.length || 0,
    };

    // Retest 3 (UX5/R9): the prompts of this run, for "2 of 5 prompts".
    const promptsTotal = prompts.length;
    await AiTracker.findByIdAndUpdate(trackerId, {
      $set: { scanPromptsTotal: promptsTotal, scanPromptsDone: 0, scanPromptIds: prompts.map((p) => p._id) },
    });

    // Tracker 2.0 (T4): the engines each prompt is asked on, and the carried
    // last answers of the others (never fails the scan: without them the
    // not-due engines are simply absent from this run's results).
    const runCadence = await cadenceOf.runInput(prompts, enginePlan, trackerId);

    let lastEtaAt = null; // QA 19 Dec (M5): this run's last expected end (ms)
    const { results, competitorResults, detectedBrands, availablePlatformIds, telemetry } = await runScan(
      tracker,
      prompts,
      [], // competitors auto-detected by scan engine
      async (progress, platformStatuses) => {
        // QA 19 Dec (M5): the expected end, computed here only (the scan
        // status serves it as seconds left) and never moved later: $min,
        // plus the run's own last value, so an out-of-order write cannot
        // raise it either.
        const etaAt = scanProgressSvc.nextEtaAt(platformStatuses, promptsTotal, Date.now(), lastEtaAt);
        lastEtaAt = etaAt;
        await AiTracker.findByIdAndUpdate(trackerId, {
          // UX audit H6: prompts EVERY engine has answered (the slowest
          // engine), so the count equals the rows marked Scanned; the
          // percent-based estimate is the fallback.
          $set: {
            scanProgress: progress,
            platformStatuses,
            scanPromptsDone: AiTracker.promptsDoneOfStatuses(platformStatuses, promptsTotal) ?? promptsDoneOf(progress, promptsTotal),
          },
          $min: { scanEtaAt: new Date(etaAt) },
        });
      },
      costCtx,
      { ...runCadence, atOnce },
    );

    // ── 6b. The monitor was deleted while this scan ran: there is nobody to
    //        deliver to. Refund (never settle) and stop: no results write, no
    //        email. Without this the scan settled, its results write silently
    //        matched nothing, and the summary email still went out.
    if (!(await AiTracker.exists({ _id: trackerId }))) {
      if (creditTxId) {
        await creditService.refund(creditTxId).catch((e) => console.error(`[ai-tracker-scan] refund after delete failed for tracker ${trackerId}:`, e.message));
        creditTxId = null;
      }
      await AiTrackerScan.deleteOne({ _id: scan._id }).catch(() => {});
      console.log(`[ai-tracker-scan] tracker ${trackerId} was deleted mid-scan: refunded, results dropped`);
      return;
    }

    // ── 7. Settle credits — refresh-all is a fixed 5 × active-prompts cost;
    //       reconcile to the prompts actually scanned so any dropped by F20-04
    //       (locked mid-scan) are refunded.
    if (creditTxId) {
      try {
        // Bill only prompts that delivered (promptDelivered): one dropped
        // mid-scan (F20-04), skipped by its engine filter, or failed on every
        // engine is refunded. Single refresh is a flat 5 when its prompt
        // delivered, else 0; refresh-all is 5 × delivered prompts.
        const delivered = deliveredPromptCount(results);
        let actualCredits;
        if (costAction === 'trackerRefreshSingle') {
          actualCredits = delivered > 0 ? resolveCredits('trackerRefreshSingle') : 0;
        } else {
          actualCredits = resolveCredits(costAction, { activePrompts: delivered });
        }
        await creditService.settle(creditTxId, actualCredits);
        console.log(`[ai-tracker-scan] settled ${costAction} credits for tracker ${trackerId}: actual ${actualCredits} (${delivered}/${prompts.length} prompt(s) delivered)`);
        settledCredits = actualCredits;
        creditTxId = null; // Mark as settled so outer catch doesn't double-refund
      } catch (settleErr) {
        console.error(`[ai-tracker-scan] settle failed for tracker ${trackerId}, refunding:`, settleErr.message);
        await creditService.refund(creditTxId).catch((refundErr) => {
          console.error(`[ai-tracker-scan] refund also failed for tracker ${trackerId}:`, refundErr.message);
        });
        creditTxId = null;

        // S74: Don't save results if credits couldn't be settled — mark scan as failed.
        // Advance nextScanAt by 1h (dev-scaled) so cron doesn't immediately re-pick
        // this tracker and re-charge credits on a likely-still-broken pool.
        const settleRetryDelay = (60 * 60 * 1000) / (_devTimeScale || 1);
        await AiTrackerScan.findByIdAndUpdate(scan._id, {
          $set: { status: 'failed', completedAt: new Date() },
        });
        await AiTracker.findByIdAndUpdate(trackerId, {
          $set: {
            scanStatus: 'failed',
            scanError: 'Credit settlement failed',
            currentScanId: null,
            nextScanAt: new Date(Date.now() + settleRetryDelay),
          },
        });
        return;
      }
    }

    // ── 8. Save scan results
    // A scan where NO prompt delivered (every engine failed, or none ran) is
    // recorded as failed: it was not billed (step 7), its prompts stay due,
    // lastScanAt does not move (a never-finished first scan keeps its free
    // re-run), it does not start the Refresh-all cooldown (which counts only
    // ready refresh-alls), its empty results never become any prompt's
    // "latest" on the dashboard, and the banner says why. It used to be saved
    // as a ready scan with scanError cleared.
    const now = new Date();
    // Only when some engine RAN and every one failed. A run where no engine
    // applied at all (every due prompt restricted to engines the monitor does
    // not use, F4-19, or dropped as locked mid-scan, F20-04) is not a failure:
    // flagging it showed a daily "No AI engine returned an answer" banner on a
    // healthy monitor.
    const engineRan = results.some((r) => Array.isArray(r.platforms) && r.platforms.length > 0);
    const nothingDelivered = engineRan && deliveredPromptCount(results) === 0;
    // Tracker 2.0 (T4, review fix): a scheduled run that asked only some
    // engines (the others carried), all of which failed, while every prompt
    // it ran still holds carried answers: the view is unchanged (readers keep
    // each prompt's previous delivered result). The scan is still kept out of
    // history ('failed', not billed), but the monitor shows no failure, and
    // the failed engines retry tomorrow (aiTrackerCadence.engineStateWrites).
    const carryCovered = nothingDelivered && results
      .filter((r) => Array.isArray(r.platforms) && r.platforms.length > 0)
      .every((r) => r.platforms.some((p) => p && p.carried));
    const monitorFailed = nothingDelivered && !carryCovered;
    // None of this monitor's engines can run on this server: no key, or
    // TRACKER_GOOGLE_ENGINES off for a monitor that uses only the Google
    // engines. This is not F4-19, where the engines are available and only
    // the prompts' lists leave them out (availablePlatformIds is not empty
    // there). The monitor shows no failure, but the banner says why.
    const enginesUnavailable = !engineRan
      && Array.isArray(availablePlatformIds) && availablePlatformIds.length === 0
      && (tracker.defaultModels || []).length > 0;
    // Review pass (issue 6): the engine set of this run's VIEW (each active
    // prompt's latest delivered answer, the prompts this run did not ask
    // included), not of its own results only (viewEngineSetOf). A run kept
    // out of history needs no read.
    const scanEngines = nothingDelivered || !engineRan
      ? aiTrackerView.deriveEngineSet(results)
      : await viewEngineSetOf(trackerId, { results, activePrompts: allActivePrompts, scanId: scan._id });
    await AiTrackerScan.findByIdAndUpdate(scan._id, {
      $set: {
        // Gate B M8: a run where no engine ran is kept out of history (it
        // became the latest scan: empty changes, a flat duplicate trend point).
        // The monitor itself shows no failure for it (see the tracker update).
        status: nothingDelivered || !engineRan ? 'failed' : 'ready',
        completedAt: now, results, competitorResults, detectedBrands: detectedBrands || [],
        // Dec 19 QA (C2): the engine set and method per engine, for fair comparisons.
        engines: scanEngines,
      },
    });
    // From here on the user HAS their results. Steps 8b-10 (timer advance,
    // tier lookup, tracker-ready write) can still throw into Phase H — this
    // flag stops the P4-01 compensation firing then, which would hand back
    // credits for a scan that was actually delivered.
    resultsSaved = true;

    // ── 8b. Fixed-rate scheduling: advance lastScannedAt by exactly one frequency
    //        interval instead of setting it to "now". This prevents scan execution
    //        time from causing drift (e.g. Weekly firing after 6 Daily scans instead of 7).
    //        Manual scans only reset timers on prompts that were actually due.
    //
    //        Only advance prompts that delivered (promptDelivered): one whose
    //        every platform was skipped by the per-prompt models filter never
    //        ran, and one whose every engine failed returned nothing. Both stay
    //        due, so the next daily tick retries them (free) instead of the
    //        prompt waiting out a whole interval with no data.
    const scannedPromptIds = new Set(
      results.filter(promptDelivered).map((r) => r.promptId.toString())
    );
    const promptsToResetTimer = prompts.filter((p) =>
      duePromptIds.has(p._id.toString()) && scannedPromptIds.has(p._id.toString())
    );
    for (const p of promptsToResetTimer) {
      // Case rationale lives on advanceLastScannedAt: single-refresh anchors
      // to now; past-dated history jumps to the fixed-rate boundary; missing
      // or future-dated (clock skew) history normalizes to now.
      const newLastScannedAt = advanceLastScannedAt(sched(p), { scanStart, now, timeScale, singlePrompt });
      await AiTrackerPrompt.findByIdAndUpdate(p._id, { $set: { lastScannedAt: newLastScannedAt } });
    }
    // Tracker 2.0 (T4): per-engine state. Each asked engine that delivered
    // points at this scan (the carry source) and, when it was due (every
    // engine on a one-prompt refresh), advances its own anchor; a failed
    // engine stays due. One bulk write.
    await cadenceOf.writeEngineState(prompts, enginePlan, results, { scanId: scan._id, now, singlePrompt });
    // nextScanAt = the earliest next-due among the monitor's active prompts AS
    // THEY STAND NOW, re-read after the timer writes above. That covers:
    //   - prompts advanced this run (their new lastScannedAt + interval);
    //   - not-due prompts, and due ones that did not deliver or whose
    //     per-prompt models[] did not overlap the engines (F4-19): their old
    //     lastScannedAt makes them due now, so the next tick retries them;
    //   - prompts ADDED or RESUMED while this scan ran (scheduleNewPromptScan /
    //     track-keyword pulled nextScanAt to now). Computing from the prompt
    //     list loaded at scan start overwrote that with the old prompts' next
    //     due date, so a new prompt could wait a whole interval.
    // A prompt with no history is due now (scanStart); the daily cadence
    // bounds how often that re-fires.
    const currentPrompts = await AiTrackerPrompt
      .find({ trackerId, active: { $ne: false }, locked: { $ne: true } })
      .select('lastScannedAt frequency models engineState')
      .lean();
    let earliestNextDue = null;
    for (const p of currentPrompts) {
      // Tracker 2.0 (T4): the earliest due (prompt, engine) pair; a prompt no
      // engine can run on keeps the prompt-level date.
      const engineDue = cadenceOf.nextDueAt(p);
      const nextDue = engineDue !== undefined ? engineDue : p.lastScannedAt
        ? new Date(new Date(p.lastScannedAt).getTime() + freqMsOf(sched(p).frequency, timeScale))
        : scanStart;
      if (!earliestNextDue || nextDue < earliestNextDue) earliestNextDue = nextDue;
    }

    // ── 9. Determine refresh interval from tier config (fallback for nextScanAt)
    let intervalDays = 7;
    if (orgId) {
      const { config } = await tierService.getOrgTierConfig(orgId);
      intervalDays = config?.aiTrackerRefreshInterval === 'daily' ? 1 : 7;
    }
    const fallbackNextScan = new Date(now.getTime() + (intervalDays / timeScale) * 24 * 60 * 60 * 1000);

    // ── 10. Update tracker to ready.
    //        platformStatuses comes from the engine's actual availablePlatformIds —
    //        not from tracker.defaultModels — so platforms silently dropped due to
    //        missing API keys are not falsely reported as 'completed'.
    //        An empty array means "no platform actually ran" — DO report that
    //        accurately rather than falling back to defaultModels (which would
    //        resurrect the F4-10 bug). Undefined only happens with a stale engine
    //        build that predates the availablePlatformIds return; preserve compat
    //        in that single case.
    const completedPlatforms = Array.isArray(availablePlatformIds)
      ? availablePlatformIds
      : (tracker.defaultModels || []);
    // Free and org-less monitors get no scheduled scans (step 2a unschedules
    // them at the next tick), so they keep no next date: the dashboard showed
    // "Next in 7d" for a scan that never ran. Upgrading re-arms null dates
    // (trackerScheduleService.rearmTrackersForOrg).
    const recurring = !!orgId && scanTier !== 'free';
    await AiTracker.findByIdAndUpdate(trackerId, {
      $set: {
        scanStatus: monitorFailed ? 'failed' : 'ready',
        scanProgress: 100,
        scanError: monitorFailed
          ? 'No AI engine returned an answer. Nothing was charged.'
          : (enginesUnavailable ? ENGINES_UNAVAILABLE_MESSAGE : null),
        // Gate A1: a run where no engine ran (no key for the monitor's engines,
        // or no prompt asks for them) is not a scan either: it must not use
        // up a free first scan or count as the last scan.
        // QA retest 2 (N22): a single-prompt refresh is not a monitor scan,
        // so it does not move "Last scan" (or use up the free first scan).
        ...(nothingDelivered || !engineRan || singlePrompt ? {} : { lastScanAt: now }),
        nextScanAt: recurring ? (earliestNextDue || fallbackNextScan) : null,
        currentScanId: null,
        scanScope: 'all',
        scanPromptId: null,
        platformStatuses: completedPlatforms.map((pid) => ({
          platformId: pid,
          status: 'completed',
        })),
      },
    });

    // Phase 9 — the ONE line that says a scan finished, and at what cost.
    // Before this, success was silent (F4 §8.1 "no success log"): you could
    // not answer "did the 3 AM sweep run?" or "why did billing spike?" from
    // logs alone. Alert conditions: docs/ai-tracker-observability.md.
    console.log(
      `[ai-tracker-scan] COMPLETE tracker=${trackerId} action=${costAction} ` +
      `durationMs=${Date.now() - executeStartedAt} prompts=${prompts.length} ` +
      `platforms=${completedPlatforms.length} errors=${telemetry?.errorCount ?? 0} ` +
      // Google surfaces: results where Google showed no AI answer (not errors).
      `noAnswers=${telemetry?.noAnswerCount ?? 0} ` +
      `fallbackRate=${telemetry?.fallbackRate ?? 0}% credits=${settledCredits} ` +
      `scanId=${scanDocId}`
    );

    // ── 10a. Retest 3 (T13): a finished FULL scan records its headline
    // numbers (the prompts active now), so later pauses never rewrite them.
    // Never throws (recordFullScanMetrics catches): the results are saved.
    // Review round (REVIEW-BE #2): the change list behind the notification
    // is built only when a notification is sent (not for scheduled scans).
    const summary = !singlePrompt && engineRan && !nothingDelivered
      ? await recordFullScanMetrics(tracker, scan._id, { summary: scanTrigger !== 'cron' })
      : null;

    // ── 10b. QA M14: tell the person who started the scan, in the app, that it
    // finished. (The summary email below needs SMTP and goes to the owner.)
    // Scheduled runs stay quiet: a notification every day would be noise.
    // notificationService.emit never throws or rejects.
    // Retest 3 (UX5/N15): a full scan's notification gives the score, its
    // move since the previous scan and the top change for your brand.
    if (scanTrigger !== 'cron' && engineRan) {
      // The person who started the scan (CRT-1: never the creator as such).
      const notifyUserId = userId || (ws ? await require('../services/workspaceRecipients').accountableUserId(ws).catch(() => null) : null);
      // UX audit H6: a full scan links to its changes, a one-prompt scan to
      // that prompt's page. A first scan (trigger 'manual': setup or its
      // free re-run) has nothing to compare with, so it opens the monitor.
      const link = scanReadyLink({
        workspaceNumber: ws?.workspaceNumber, trackerId, trigger: scanTrigger, nothingDelivered,
        singlePromptId: singlePrompt && prompts.length === 1 ? prompts[0]._id : null,
      });
      const name = tracker.name || tracker.domain || 'your monitor';
      const answered = deliveredPromptCount(results);
      // Retest 4 (N15): a one-prompt refresh names its prompt and score.
      const single = singlePrompt && prompts.length === 1 && !nothingDelivered
        ? singleRefreshNotice(name, (results || []).find((r) => String(r?.promptId) === String(prompts[0]._id)) || { prompt: prompts[0].prompt, platforms: [] })
        : null;
      void notificationService.emit(nothingDelivered
        ? { userId: notifyUserId, type: 'tracker.scan_failed', title: 'AI Tracker scan didn’t finish', body: `No AI engine answered for “${name}”, so nothing was charged. Open it to scan again.`, link }
        : single
          ? { userId: notifyUserId, type: 'tracker.scan_ready', title: single.title, body: single.body, link }
          : { userId: notifyUserId, type: 'tracker.scan_ready', title: 'AI Tracker scan finished', body: scanReadyBody(name, answered, prompts.length, summary), link });
    }

    // ── 11. Send scan summary email to workspace owner
    //        (the accountable person, CRT-1 / wl-fix D1; the marker above is
    //        anchored by tests/emailDesignTokens.test.js): for a scheduled
    //        scan the org owner, for a scan someone
    //        started that person while they still have access. Never the
    //        workspace creator as such (the cron passes ws.userId as userId).
    try {
      const workspaceRecipients = require('../services/workspaceRecipients');
      const ownerId = nothingDelivered || !ws
        ? null
        : await workspaceRecipients.recipientUserId(ws, { initiatorId: scanTrigger === 'cron' ? null : userId });
      if (nothingDelivered) {
        // No results to summarize; the dashboard banner explains the failure.
        console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: no prompt delivered`);
      } else if (!ownerId) {
        console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: no recipient (workspace ${ws?._id})`);
      } else {
        const owner = await User.findById(ownerId).select('email profile preferences status').lean();
        const { getSettings } = require('../services/systemSettingsService');
        if (getSettings().emailNotificationsEnabled === false) {
          console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: email notifications disabled system-wide`);
        } else if (!owner) {
          console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: user ${ownerId} not found`);
        } else if (owner.status && owner.status !== 'active') {
          console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: user ${ownerId} is not active`);
        } else if (!owner.email) {
          console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: user ${ownerId} has no email`);
        } else if (owner.preferences?.emailNotifications === false) {
          console.log(`[ai-tracker-scan] skipping email for tracker ${trackerId}: emailNotifications disabled for ${owner.email}`);
        } else {
          // Tracker 2.0 (T4, tracker2.md 4.6.4): the email's "this run" rows
          // count what this run asked only: carried answers leave the fresh
          // prompt rows and the per-engine rows (the headline metrics keep
          // them: the latest known answers, as on the dashboard), and a prompt
          // whose asked engines all failed shows its last delivered answer
          // from history.
          const emailFresh = results.filter(promptDelivered);
          // Build carry-forward results for prompts not scanned this run
          const scannedIds = new Set(emailFresh.map((r) => r.promptId?.toString()).filter(Boolean));
          const notScannedPrompts = allActivePrompts.filter((p) => !scannedIds.has(p._id.toString()));
          let carryForwardResults = [];
          if (notScannedPrompts.length > 0) {
            // Anchor on the oldest lastScannedAt among not-scanned prompts so we always
            // reach back far enough — no fixed limit that could drop monthly/slow prompts.
            // F18-03: same 90-day clamp as buildDashboardResponse (a corrupted
            // lastScannedAt would otherwise scan all-time tracker history).
            const notScannedWithHistory = notScannedPrompts.filter((p) => p.lastScannedAt);
            const ninetyDaysAgoEmail = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
            let oldestNeeded = notScannedWithHistory.reduce((min, p) =>
              p.lastScannedAt < min ? p.lastScannedAt : min,
              notScannedWithHistory[0]?.lastScannedAt || new Date()
            );
            if (oldestNeeded < ninetyDaysAgoEmail) oldestNeeded = ninetyDaysAgoEmail;
            const prevScans = await AiTrackerScan.find({
              trackerId,
              status: 'ready',
              _id: { $ne: scan._id },
              completedAt: { $gte: oldestNeeded },
            }).sort({ completedAt: -1 }).lean();
            // Review fix (D1/D2): read like the dashboard: brand lists and the
            // subject-only flag of older answers derived on read, and each
            // prompt's last DELIVERED answer (a run where every engine failed
            // is not its last answer).
            // v3 review (lane G): with the monitor's brand profile, as the dashboard.
            brandProfile.runWithTracker(tracker, () => normalizeScans(prevScans, tracker.domain ? extractBrand(tracker.domain) : null));
            const notScannedIds = new Set(notScannedPrompts.map((p) => p._id.toString()));
            const carryMap = new Map();
            for (const prevScan of prevScans) {
              for (const r of (prevScan.results || [])) {
                const pid = r.promptId?.toString();
                if (pid && notScannedIds.has(pid) && !carryMap.has(pid) && promptDelivered(r)) {
                  carryMap.set(pid, { ...r, _isCarryForward: true, _carryDate: prevScan.completedAt });
                }
              }
            }
            carryForwardResults = [...carryMap.values()];
          }

          // Combined: newly scanned (fresh) + carry-forward (historical, last known)
          const allEmailResults = [
            ...emailFresh.map((r) => ({ ...r, _isCarryForward: false })),
            ...carryForwardResults,
          ];

          const fakeScan = { results: allEmailResults, competitorResults: competitorResults || [] };
          // Review fix (D1/D2): a full scan's headline numbers are the ones it
          // just recorded (the notification, Scan History and the monitor
          // card show them); the email's own read only for other runs.
          const metrics = scanEmailNumbers(computeMetrics(fakeScan, allActivePrompts.length, undefined, tracker.domain), summary);
          // Platform stats reflect only current scan (represents actual API calls made this run;
          // Tracker 2.0: carried answers left out, failures kept for the error notes)
          const platStats = computePlatformStats({ results: results.map(withoutCarried), competitorResults: competitorResults || [] }, tracker.domain);
          // UX audit H7: items the team marked done or dismissed stay out of
          // the email too (the email shows the top 5 of the rest).
          const emailSettled = settledKeys(await loadActionStates(tracker._id));
          const actionItems = generateActionItems(fakeScan, { domain: tracker.domain, limit: Infinity })
            .filter((i) => !emailSettled.has(i.key));
          const sortedCompetitors = [...(competitorResults || [])].sort((a, b) => b.visibility - a.visibility);

          // Sentiment label
          const avgSentimentLabel = metrics.avgSentiment == null ? '—'
            : metrics.avgSentiment >= 60 ? `Positive (${metrics.avgSentiment})`
            : metrics.avgSentiment >= 40 ? `Neutral (${metrics.avgSentiment})`
            : `Negative (${metrics.avgSentiment})`;

          // Row markup lives in utils/scanEmailRows so the preview harness can
          // import the REAL builders instead of hand-copying them — that copy
          // drifted out of the Phase 1 token sweep and spent a while rendering
          // the retired palette while the shipped email rendered the new one.
          const scanRows = require('../utils/scanEmailRows');
          // Google surfaces: buildPlatformRows reads the per-engine counts of
          // computePlatformStats itself. It drops the row of an engine that did
          // not run this scan (computePlatformStats lists all six, so a monitor
          // without the Google engines would get rows of zeros), uses
          // answeredCount as each row's "mentions / total" denominator (a prompt
          // where Google showed no AI answer is not "not mentioned") and adds a
          // neutral "<n> with no AI Overview" note.
          const platformRows = scanRows.buildPlatformRows(platStats, results.length)
            || scanRows.emptyRow(5, 'No AI engine ran this scan');
          // Per-prompt rows count measured answers only (buildPromptRows uses
          // isMeasured): a noAnswer result is left out of the rates.
          const promptRows = scanRows.buildPromptRows(allEmailResults.map((r) => (r._isCarryForward ? r : withoutCarried(r))));
          const competitorRows = scanRows.buildCompetitorRows(sortedCompetitors);

          // The impact column is a brand accent, so it tracks primaryColor the
          // same way the email's CTA does — otherwise a white-label tenant gets
          // their blue on the button and ours in the table. Fails open to the
          // platform blue: an accent colour is never worth losing a scan email.
          const _brandService = require('../services/brandService');
          let accentColor = _brandService.HARDCODED_DEFAULTS.primaryColor;
          try {
            const { brand } = await _brandService.getBrandForOrg(ws?.organizationId || null);
            if (brand?.primaryColor) accentColor = brand.primaryColor;
          } catch (err) {
            console.error('[ai-tracker-scan] brand colour lookup failed:', err.message);
          }

          const actionRows = scanRows.buildActionRows(actionItems, accentColor);

          // Invariant I1: tenant-facing links use the org's custom domain
          // when active (falls back to FRONTEND_URL for org-less workspaces).
          const appUrl = await require('../services/domainService').resolveBaseUrl(
            ws?.organizationId
          );
          const dashboardUrl = `${appUrl}/workspace/${ws?.workspaceNumber || 1}/ai-tracker`;

          // Pre-escape template variables that hold user-controlled strings.
          // The downstream template engine may render `{{var}}` as raw HTML
          // (some engines do this for plain `{{}}`; safer ones use `{{{}}}`
          // for raw). Either way, escaping here is defense-in-depth (F4-23).
          const emailOptions = {
            to: owner.email,
            fromName: 'SupaRank',
            orgId: ws?.organizationId || null, // Phase 11 sender identity
            data: {
              userName: htmlEscape(owner.profile?.name || owner.email.split('@')[0]),
              trackerName: htmlEscape(tracker.name || tracker.domain),
              domain: htmlEscape(tracker.domain),
              scanDate: now.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
              promptsScanned: emailFresh.length === allActivePrompts.length
                ? `${emailFresh.length} scanned`
                : `${emailFresh.length} scanned, ${carryForwardResults.length} from history`,
              visibility: metrics.visibility,
              mentionRate: metrics.mentionRate,
              shareOfVoice: metrics.shareOfVoice,
              citationRate: metrics.citationRate,
              avgSentiment: avgSentimentLabel,
              platformRows,
              promptRows,
              competitorRows: competitorRows || scanRows.emptyRow(5, 'No competitors detected'),
              actionRows: actionRows || scanRows.emptyRow(3, 'No actions at this time'),
              dashboardUrl,
            },
          };
          // F4-11: retry-with-backoff on send. Transient SMTP failures
          // shouldn't silently lose scan-summary emails the user paid for.
          await applyCustomTemplate('scan_completed', emailOptions, ws?.organizationId || null);
          const maxAttempts = 3;
          let sendErr = null;
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              await sendEmail(emailOptions);
              sendErr = null;
              break;
            } catch (e) {
              sendErr = e;
              if (attempt < maxAttempts - 1) {
                const delay = 2000 * Math.pow(2, attempt); // 2s, 4s
                console.warn(`[ai-tracker-scan] email send failed (attempt ${attempt + 1}/${maxAttempts}) for tracker ${trackerId}: ${e.message}; retrying in ${delay}ms`);
                await new Promise((r) => setTimeout(r, delay));
              }
            }
          }
          if (sendErr) {
            // All attempts exhausted — surface the final failure with stack
            // for SMTP diagnosis. The outer email-block catch will swallow this
            // so the scan still completes; user can't retry from UI today.
            throw sendErr;
          }
          console.log(`[ai-tracker-scan] sent scan summary email to ${owner.email} for tracker ${trackerId}`);
        }
      }
    } catch (emailErr) {
      console.error(`[ai-tracker-scan] failed to send scan summary email for tracker ${trackerId}:`, emailErr.message);
    }
  } catch (err) {
    console.error('[ai-tracker-scan] error:', err.message);

    // Refund pre-deducted credits on failure
    if (creditTxId) {
      await creditService.refund(creditTxId).catch((refundErr) => {
        console.error(`[ai-tracker-scan] refund failed for tracker ${trackerId}:`, refundErr.message);
      });
    }

    // P4-01: CHARGE-WITHOUT-DELIVERY COMPENSATION.
    // Settle (step 7) runs BEFORE the results write (step 8) — the S74
    // ordering that stops us publishing results we couldn't bill for. The
    // mirror-image hazard is this path: settle succeeded, then the results
    // write (or anything after it) threw, so the user paid for a scan whose
    // results were never saved. refund() cannot help — the transaction group
    // is already 'settled' and refund() correctly no-ops on settled groups
    // (the Phase-3 idempotency contract). So we issue a NEW compensating
    // credit instead of trying to reverse the old transaction.
    if (settledCredits > 0 && orgId && !resultsSaved) {
      try {
        await creditService.grantGeneralCredits(
          orgId,
          settledCredits,
          `Compensation: scan ${scanDocId || ''} charged ${settledCredits} credit(s) but its results were not saved`,
        );
        console.log(`[ai-tracker-scan] P4-01 compensated ${settledCredits} credit(s) for tracker ${trackerId} (settled but results unsaved)`);
      } catch (compErr) {
        // Log loudly: this is money the user is owed. The nightly
        // reconciliation + the COMPLETE/settle log pair are the backstop.
        console.error(`[ai-tracker-scan] P4-01 COMPENSATION FAILED for tracker ${trackerId} — user owed ${settledCredits} credit(s):`, compErr.message);
      }
    }

    // Mark the AiTrackerScan doc failed if one was created — otherwise it
    // stays in 'running' (its schema default) and never reaches a terminal state.
    if (scanDocId) {
      await AiTrackerScan.findByIdAndUpdate(scanDocId, {
        $set: { status: 'failed', completedAt: new Date() },
      }).catch((e) => console.error(`[ai-tracker-scan] failed to mark scan doc failed for tracker ${trackerId}:`, e.message));
    }

    // Schedule retry in 1 hour so the cron auto-recovers transient failures.
    // Scaled by _devTimeScale so dev-mode retries don't wait a real hour.
    const retryAt = new Date(Date.now() + (60 * 60 * 1000) / (_devTimeScale || 1));
    await AiTracker.findByIdAndUpdate(trackerId, {
      $set: { scanStatus: 'failed', scanError: (err.message || 'Scan failed').slice(0, 500), currentScanId: null, nextScanAt: retryAt },
    }).catch((e) => console.error(`[ai-tracker-scan] failed to update scan failure status for tracker ${trackerId}:`, e.message));
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// SHARED: Build full dashboard response for a tracker
// ═══════════════════════════════════════════════════════════════════════════

// Trend chart length (and the size of recentScans).
const TREND_POINTS = 12;

// History reads skip the stored answer text: trends, carry-forward and every
// aggregate need only flags, positions, rankings and URLs, while the answers
// are the bulk of a scan document (four engines × every prompt). Only the
// scans holding some prompt's latest result are read back with answers, for
// the prompt detail view.
const SCAN_WITHOUT_ANSWERS = { 'results.platforms.aiResponse': 0 };
const SCAN_ANSWERS_ONLY = 'results.promptId results.platforms.platformId results.platforms.aiResponse';

/**
 * Load the dashboard's scans: `carryScans`, every ready scan since
 * `oldestNeeded` (the oldest active prompt's last scan, clamped to 90 days by
 * the caller), and `recentScans`, the TREND_POINTS most recent. Both newest
 * first, without answers except where some prompt's latest result lives.
 * Same sets as the two queries this replaces; one query when the window
 * already holds TREND_POINTS scans (it then contains the most recent ones).
 */
// QA retest 2 (N22): a single-prompt refresh re-asks one prompt. It is not a
// monitor scan: it is no trend point, no Scan History entry, no "previous
// scan" and no anchor for "changes since last scan". It still updates its
// prompt's latest answer (carry-forward), so every aggregate uses it.
const FULL_SCAN = { trigger: { $ne: 'single' } };

// `ownBrand` (optional): when given, every loaded scan is normalized for
// reading (normalizeScansInPlace, Retest 3 T4) after the answers are patched,
// so every brand name served or compared is canonical and merged.
// Review round (REVIEW-BE #2): `viewOnly: true` (recordFullScanMetrics for a
// scheduled scan) loads and normalizes only what the headline reads: the
// scans holding each prompt's latest delivered answer. No compared answers
// (no change list is built) and no other scan is normalized.
// `trendCarry` (default: the full read): reach further back for the trend
// points that are recomputed from their answers (see olderCarryScans).
// `recent` (optional): the scans of loadRecentScans, when the caller read them
// beside other things.
async function loadDashboardScans(trackerId, oldestNeeded, { ownBrand = null, viewOnly = false, trendCarry = !viewOnly, recent = null } = {}) {
  let recentScans = recent || await loadRecentScans(trackerId);
  // carryScans: every ready run (refreshes included) since the earlier of
  // the oldest active prompt's last scan (clamped by the caller) and the
  // oldest trend point, newest first, so each trend point can carry forward
  // the answers known at its time, and the window always holds a "before"
  // for every view (right after a scheduled scan the lastScannedAt window
  // held ONLY that scan: deltas equalled whole values, changes were empty).
  const oldestRecent = recentScans.length > 0 ? recentScans[recentScans.length - 1].completedAt : null;
  let floor = oldestNeeded || null;
  if (oldestRecent && (!floor || oldestRecent < floor)) floor = oldestRecent;
  // The recent scans are here already: only the others are read, then both
  // are one list again, newest first.
  const windowScans = floor
    ? [
      ...recentScans.filter((s) => s.completedAt && s.completedAt >= floor),
      ...await AiTrackerScan.find({ trackerId, status: 'ready', completedAt: { $gte: floor }, _id: { $nin: recentScans.map((s) => s._id) } })
        .sort({ completedAt: -1 }).select(SCAN_WITHOUT_ANSWERS).lean(),
    ].sort((a, b) => b.completedAt - a.completedAt)
    : [];
  // Review fix (D1 parity with the client report): a trend point with no
  // current-version recorded score is recomputed from the answers carried
  // forward to it. The report carries TREND_CARRY_MS back from its oldest
  // point; without the same reach the oldest points here left out a slower
  // prompt's earlier answer and showed another number than the report.
  const olderCarry = trendCarry && oldestRecent && recentScans.some((s) => !hasCurrentRecordedScore(s))
    ? await olderCarryScans(trackerId, floor, oldestRecent, windowScans)
    : [];
  const olderIds = new Set(olderCarry.map((s) => s._id.toString()));
  const byScanId = new Map();
  for (const s of [...windowScans, ...recentScans, ...olderCarry]) {
    if (!byScanId.has(s._id.toString())) byScanId.set(s._id.toString(), s);
  }
  const carryScans = [...byScanId.values()].sort((a, b) => b.completedAt - a.completedAt);
  // One object per scan, so the answer patch below reaches both lists.
  recentScans = recentScans.map((s) => byScanId.get(s._id.toString()) || s);

  // The scans holding each prompt's latest DELIVERED result (by id, or by text
  // for regenerated prompts), the same lookup formatTrackedPrompts and
  // buildEffectiveScan make. Counting failed results too re-read the answers
  // of a scan where every engine failed, and left the delivered answer the
  // row actually shows without its text.
  const needAnswers = new Set();
  const seenIds = new Set();
  const seenText = new Set();
  for (const scan of carryScans) {
    // The older carry only scores old points: no answer text is shown from it.
    if (olderIds.has(scan._id.toString())) continue;
    for (const r of scan.results || []) {
      if (!promptDelivered(r)) continue;
      const pid = r.promptId?.toString();
      const text = (r.prompt || '').trim().toLowerCase();
      if ((pid && !seenIds.has(pid)) || (text && !seenText.has(text))) needAnswers.add(scan._id.toString());
      if (pid) seenIds.add(pid);
      if (text) seenText.add(text);
    }
  }
  // Retest 3 (T1): the answers the change list compares with. "Changes since
  // last scan" compares each prompt's current answer with its previous
  // delivered answer before the latest full scan; across the counting-rule
  // change that answer is re-measured from its text (remeasurePlatform), and
  // both sides need their text so their brand lists are cleaned by the same
  // rule (no "Gmail left" because only one side was cleaned). The same for a
  // trend point whose answers cross the rule change, so its changeCount and
  // GET scan-details?scanId= count alike.
  // UX audit (D2): a subject-only answer is not scorable. Scans stored before
  // the flag existed (Dec 8) lack it, and normalizeScansInPlace can only
  // derive it from the answer text, so the scans holding an unflagged miss on
  // a prompt that names the brand are read back with answers too. Bounded:
  // new scans always store the flag, so this shrinks to nothing over time.
  if (ownBrand) for (const id of legacySubjectOnlyScanIds(carryScans, ownBrand)) needAnswers.add(id);
  if (viewOnly) {
    if (needAnswers.size > 0) await patchAnswers(carryScans, needAnswers);
    if (ownBrand) normalizeScans(carryScans.filter((s) => needAnswers.has(s._id.toString())), ownBrand);
    return { recentScans, carryScans };
  }
  for (const id of comparedAnswerScanIds(recentScans, carryScans)) needAnswers.add(id);
  if (needAnswers.size > 0) await patchAnswers(new Set([...carryScans, ...recentScans]), needAnswers);
  if (ownBrand) normalizeScans([...new Set([...carryScans, ...recentScans])], ownBrand);
  return { recentScans, carryScans };
}

/**
 * recentScans: the TREND_POINTS most recent FULL scans (legacy scans have no
 * trigger and count as full). A monitor whose only delivered runs are single
 * refreshes (its first scan failed) falls back to every run.
 */
async function loadRecentScans(trackerId) {
  const newest = (filter) => AiTrackerScan.find({ trackerId, status: 'ready', ...filter })
    .sort({ completedAt: -1 }).limit(TREND_POINTS).select(SCAN_WITHOUT_ANSWERS).lean();
  const full = await newest(FULL_SCAN);
  return full.length > 0 ? full : newest({});
}

/** True when the scan recorded its score with the current method (D1), so
 *  its trend point is that number and needs no answers carried to it. */
function hasCurrentRecordedScore(scan) {
  const rec = scan?.recorded;
  return !!rec && rec.scoreVersion === SCORE_VERSION && (rec.visibility === null || Number.isFinite(rec.visibility));
}

// The most runs read before the window (the client report's cap too).
const OLDER_CARRY_CAP = 500;

/**
 * Review fix (D1 parity): the runs before the dashboard's window that a trend
 * point can still carry an answer from: up to TREND_CARRY_MS before the
 * oldest recent full scan (the client report's reach), newest first, keeping
 * only, for each prompt with no delivered answer in the window at or before
 * that scan, the run holding its newest delivered answer. Every later point
 * finds the same answer, so nothing else from before the window is needed.
 * Read without answers.
 */
async function olderCarryScans(trackerId, floor, oldestRecent, windowScans) {
  const from = new Date(new Date(oldestRecent).getTime() - aiTrackerView.TREND_CARRY_MS);
  const until = floor || oldestRecent;
  if (until <= from) return [];
  const covered = new Set();
  for (const s of windowScans || []) {
    if (!s.completedAt || s.completedAt > oldestRecent) continue;
    for (const r of s.results || []) {
      const pid = r.promptId?.toString();
      if (pid && promptDelivered(r)) covered.add(pid);
    }
  }
  const older = await AiTrackerScan.find({ trackerId, status: 'ready', completedAt: { $gte: from, $lt: until } })
    .sort({ completedAt: -1 }).limit(OLDER_CARRY_CAP).select(SCAN_WITHOUT_ANSWERS).lean();
  const keep = [];
  for (const s of older || []) {
    let used = false;
    for (const r of s.results || []) {
      const pid = r.promptId?.toString();
      if (pid && !covered.has(pid) && promptDelivered(r)) {
        covered.add(pid);
        used = true;
      }
    }
    if (used) keep.push(s);
  }
  return keep;
}

/**
 * UX audit (D2): the scans whose answer text is needed to derive the
 * subject-only flag of answers stored before it existed (shared with the
 * client report: services/aiTrackerView legacySubjectOnlyScanIds).
 */
function legacySubjectOnlyScanIds(scans, ownBrand) {
  return aiTrackerView.legacySubjectOnlyScanIds(scans, ownBrand);
}

/**
 * Read back the answer text (aiResponse) of the scans in `scanIds` and patch
 * it into the matching lean scan objects of `scans` (results and platforms
 * matched by index, promptId and platformId).
 */
async function patchAnswers(scans, scanIds) {
  const ids = [...scanIds];
  if (ids.length === 0) return;
  const withAnswers = await AiTrackerScan.find({ _id: { $in: ids } }).select(SCAN_ANSWERS_ONLY).lean();
  const byId = new Map(withAnswers.map((s) => [s._id.toString(), s]));
  // Scan objects may be shared between lists; patch each once.
  const patched = [];
  for (const scan of scans) {
    const full = byId.get(scan._id.toString());
    if (!full) continue;
    patched.push(scan);
    (scan.results || []).forEach((r, i) => {
      const fr = full.results?.[i];
      if (!fr || String(fr.promptId) !== String(r.promptId)) return;
      (r.platforms || []).forEach((pl, j) => {
        const fp = fr.platforms?.[j];
        if (fp && fp.platformId === pl.platformId && typeof fp.aiResponse === 'string') pl.aiResponse = fp.aiResponse;
      });
    });
  }
  // Tracker 2.0 (T4): a carried answer's text lives in its source scan (one
  // already loaded here is used as is).
  await trackerCarry.patchCarriedAnswers(patched, { sources: scans });
}

// True when some engine's answer was measured by a different counting rule
// in `a` than in `b` (rankMethod; Retest 3, T1).
// Review round (REVIEW-BE #4): a pair with a degraded (regex fallback) answer
// is never compared for mentions or ranks (computeChanges), so it is no rule
// change either: its answers are not loaded for a re-measure.
// Google surfaces (performance trap): a noAnswer result has rankMethod null,
// so next to a measured 'text-order' answer it read as a counting-rule change
// and both scans' answer text was loaded on every dashboard read. It is never
// compared (computeChanges skips it, isMeasured), so it is skipped here too.
function crossesRuleChange(a, b) {
  for (const p of a?.platforms || []) {
    if (!isMeasured(p) || p.analysisDegraded) continue;
    const q = (b?.platforms || []).find((x) => x.platformId === p.platformId);
    if (isMeasured(q) && !q.analysisDegraded && (q.rankMethod || null) !== (p.rankMethod || null)) return true;
  }
  return false;
}

/**
 * Retest 3 (T1): ids of the scans whose answer text computeChanges needs:
 *  - for the newest point (the "Changes since last scan" list), the scan
 *    holding each prompt's previous delivered answer before it;
 *  - for every trend point, when a prompt's answer and its previous answer
 *    were measured by different rules, both scans (the previous one is
 *    re-measured; both lists are cleaned with their text).
 * Each prompt's delivered results are indexed once (newest first).
 */
function comparedAnswerScanIds(recentScans, carryScans) {
  const ids = new Set();
  const byPrompt = new Map();
  for (const scan of carryScans || []) {
    for (const r of scan.results || []) {
      const pid = r.promptId?.toString();
      if (!pid || !promptDelivered(r) || !scan.completedAt) continue;
      if (!byPrompt.has(pid)) byPrompt.set(pid, []);
      byPrompt.get(pid).push({ scan, r });
    }
  }
  const previousOf = (pid, before) => (byPrompt.get(pid) || []).find((e) => e.scan.completedAt < before) || null;
  (recentScans || []).forEach((point, idx) => {
    if (!point?.completedAt) return;
    for (const r of point.results || []) {
      const pid = r.promptId?.toString();
      if (!pid || !promptDelivered(r)) continue;
      const prev = previousOf(pid, point.completedAt);
      if (!prev) continue;
      if (idx === 0) ids.add(prev.scan._id.toString());
      if (crossesRuleChange(r, prev.r)) {
        ids.add(prev.scan._id.toString());
        ids.add(point._id.toString());
      }
    }
  });
  // The newest point's current view also holds refreshed and carried
  // answers: their previous answers before the latest full scan.
  const latest = recentScans?.[0];
  if (latest?.completedAt) {
    for (const [pid, list] of byPrompt) {
      if (list[0].scan.completedAt < latest.completedAt) continue;
      const prev = previousOf(pid, latest.completedAt);
      if (prev) ids.add(prev.scan._id.toString());
    }
  }
  return ids;
}

// buildEffectiveScan (services/aiTrackerView): each active prompt's latest
// delivered result, and the competitor picture rebuilt from those answers.

// Refresh all is limited to one per hour per monitor, counted from the last
// refresh-all that delivered. Scheduled scans, the free first scan and
// single-prompt refreshes do not start the clock. (The check read
// tracker.lastScanAt, which every scan sets, so a 5-credit single refresh or
// the first scan blocked Refresh all for an hour.)
const REFRESH_ALL_COOLDOWN_MS = 60 * 60 * 1000;

/** When Refresh all is allowed again for this monitor (a Date), or null. */
async function refreshAllCooldownUntil(trackerId) {
  if (process.env.NODE_ENV === 'development') return null;
  const since = new Date(Date.now() - REFRESH_ALL_COOLDOWN_MS);
  // Only a Refresh all that delivered an answer counts (gate A1: a run where
  // no engine ran used to lock Scan Now for an hour). Google surfaces: a
  // noAnswer result has error: false, so it counts as delivered here, like
  // promptDelivered (it was billed).
  const last = await AiTrackerScan.findOne({
    trackerId, status: 'ready', trigger: 'refresh_all', completedAt: { $gt: since },
    'results.platforms.error': false,
  }).sort({ completedAt: -1 }).select('completedAt').lean();
  return last ? new Date(last.completedAt.getTime() + REFRESH_ALL_COOLDOWN_MS) : null;
}

/** The 429 body for a Refresh all inside the cooldown. */
function refreshAllCooldownBody(until) {
  const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));
  return {
    error: `You scanned all prompts less than an hour ago. You can scan them all again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    code: 'REFRESH_ALL_COOLDOWN',
    retryAt: until.toISOString(),
  };
}

/**
 * A prompt was added or resumed: pull the monitor's next scheduled scan
 * forward to now, so the next daily tick scans it (free, like every
 * scheduled scan) instead of it waiting out the rest of the current
 * interval with no data. An idle monitor (never scanned) becomes ready so
 * the tick selects it. Paid orgs only: a Free or org-less monitor has no
 * scheduled scans (executeScan step 2a unschedules it).
 */
async function scheduleNewPromptScan(trackerId, tierInfo) {
  if (!tierInfo || tierInfo.tier === 'free') return;
  const now = new Date();
  await AiTracker.updateOne({ _id: trackerId, scanStatus: 'idle' }, { $set: { scanStatus: 'ready' } });
  await AiTracker.updateOne(
    { _id: trackerId, $or: [{ nextScanAt: null }, { nextScanAt: { $gt: now } }] },
    { $set: { nextScanAt: now } },
  );
}

/**
 * px/SPEC.md T1: one prompt update ($set `update`) under the org's
 * active-prompt pool, shared by updatePrompt and updateMonitorPrompt. The
 * prompt is read INSIDE the pool lock, so the delta is exact:
 *  - a resume adds the prompt's units, a cadence increase the difference;
 *    a 429 (QUOTA_EXCEEDED, limitKey maxAiTrackerDailyPrompts) when it does
 *    not fit. A pause or a cadence decrease always passes.
 *  - a pause records pausedBy 'user' (reconcile never resumes those); a
 *    resume clears pausedBy/pausedAt.
 *  - a user-set cadence clears cadenceBeforeClamp.
 *  - resuming a Daily prompt on a weekly-only plan resumes it as Weekly
 *    (the Daily gate only ran when a cadence was written).
 * → { doc } (doc null = not found) or { denied: { status, body } }
 */
async function applyCappedPromptUpdate(req, workspace, tracker, promptId, update, tierInfo = null) {
  const filter = { _id: promptId, trackerId: tracker._id };
  let set = null;
  const delta = async (cap) => {
    const before = await AiTrackerPrompt.findOne(filter).select('active frequency locked pausedBy').lean();
    if (!before) return 0;
    set = { ...update };
    const wasPaused = before.active === false;
    if (update.active === false && (!wasPaused || before.pausedBy !== 'user')) {
      set.pausedBy = 'user';
      set.pausedAt = new Date();
    } else if (update.active === true && wasPaused) {
      set.pausedBy = null;
      set.pausedAt = null;
    }
    if (update.frequency !== undefined) set.cadenceBeforeClamp = null;
    if (cap && !cap.dailyAllowed && update.active === true && wasPaused
        && update.frequency === undefined && before.frequency === 'Daily') {
      set.frequency = 'Weekly';
      set.cadenceBeforeClamp = 'Daily';
    }
    return promptCapacity.updateDelta(before, {
      active: set.active !== undefined ? set.active : before.active,
      frequency: set.frequency !== undefined ? set.frequency : before.frequency,
      locked: before.locked,
    });
  };
  // A pause can only free units: it takes no pool lock (it never waits on a
  // reconcile or a workspace move).
  const out = await promptCapacity.withCapacity(workspace.organizationId, delta, async () => {
    if (!set) return null;
    return AiTrackerPrompt.findOneAndUpdate(filter, { $set: set }, { new: true });
  }, { tierInfo, req, action: 'aiTrackerPromptUpdate', freesOnly: update.active === false });
  if (!out.ok) return { denied: { status: out.status, body: out.body } };
  return { doc: out.value };
}

/**
 * px/SPEC.md T1 (G2): setup and createMonitor insert many prompts at once and
 * never checked the per-monitor cap. → 429 body or null.
 */
function perMonitorCapDeny(tierInfo, count) {
  const cap = tierInfo?.config?.maxAiTrackerPromptsPerMonitor;
  if (cap == null || count <= cap) return null;
  return {
    error: `Your ${planLabel(tierInfo.tier)} plan allows up to ${cap} active prompts per monitor.`,
    code: 'PROMPT_CAP_REACHED',
    quota: { limit: cap, used: 0, requested: count, tier: tierInfo.tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
  };
}

/**
 * The dashboard's carry-forward anchor: the oldest lastScannedAt among the
 * active, unlocked prompts, clamped to 90 days (F18-03), or null. Shared with
 * getScanDetails (Retest 3, T10) so both read the same scans.
 */
function carryAnchorOf(prompts) {
  const activePrompts = (prompts || []).filter((p) => p.active !== false && !p.locked && p.lastScannedAt);
  const NINETY_DAYS_AGO = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  let oldestNeeded = activePrompts.length > 0
    ? activePrompts.reduce((min, p) => (p.lastScannedAt < min ? p.lastScannedAt : min), activePrompts[0].lastScannedAt)
    : null;
  if (oldestNeeded && oldestNeeded < NINETY_DAYS_AGO) oldestNeeded = NINETY_DAYS_AGO;
  return oldestNeeded;
}

// QA retest 4 (R2): `workspace` (optional) lets the monitor serve
// scanCadence 'manual' on Free / with no org, the scheduler's own rule
// (executeScan step 2a). Without it the stored cadence is served, as before.
async function scheduledScansAllowed(workspace) {
  if (!workspace) return true;
  if (!workspace.organizationId) return false;
  try {
    const { tier } = await tierService.getOrgTierConfig(workspace.organizationId);
    return tier !== 'free';
  } catch {
    return true;
  }
}

/** The monitor's tracked competitors. A failed read leaves them out (the
 *  dashboard then shows the found ones only). */
async function loadTrackedCompetitors(trackerId) {
  try {
    return await AiTrackerCompetitor.find({ trackerId })
      .sort({ _id: 1 }) // oldest first: it stands for a brand tracked twice
      .select('_id name isOwn')
      .lean();
  } catch (err) {
    console.error('[ai-tracker] failed to merge tracked competitors:', err.message);
    return [];
  }
}

async function buildDashboardResponse(tracker, { workspace = null } = {}) {
  // These do not need each other: read together.
  const [scheduled, prompts, recent, trackedComps, actionStates, refreshAllAt] = await Promise.all([
    scheduledScansAllowed(workspace),
    AiTrackerPrompt.find({ trackerId: tracker._id }).limit(500).lean(),
    loadRecentScans(tracker._id),
    loadTrackedCompetitors(tracker._id),
    loadActionStates(tracker._id),
    refreshAllCooldownUntil(tracker._id),
  ]);
  // F20-01: include locked prompts too. The ManagePromptsView component
  // imports and renders LockedSectionBanner + LockedBadge (components/ManagePromptsView.tsx:409-446)
  // expecting locked prompts to be present in the dashboard response, but
  // the prior `locked: { $ne: true }` filter stripped them — leaving the
  // locked-section UI as dead code and users on a post-downgrade tracker
  // with no indication that their previously-created prompts are archived.
  // Now we fetch all prompts and let the frontend section-render them.
  // `activePromptCount` continues to exclude locked so metrics stay accurate.
  // The portfolio the dashboard aggregates: active, unlocked prompts. Results
  // of deleted, paused and locked prompts stay in old scan documents; reading
  // them back made the headline numbers keep counting removed prompts.
  const activeIds = new Set(
    prompts.filter((p) => p.active !== false && !p.locked).map((p) => p._id.toString()),
  );
  const activePromptCount = activeIds.size;
  // Retest 3 (T13): paused prompts (inactive, unlocked) are left out of the
  // headline and the deltas ("Excludes N paused prompts"), and the scores of
  // past scans as recorded fall back to every non-deleted prompt (active +
  // paused) for scans from before scores were stored.
  const pausedPromptCount = prompts.filter((p) => p.active === false && !p.locked).length;
  const recordedIds = new Set(prompts.filter((p) => !p.locked).map((p) => p._id.toString()));

  // carryScans: anchored on oldest lastScannedAt so carry-forward never loses slow-frequency prompts.
  // A monthly prompt last scanned 30 days ago will always be found, regardless of scan volume since then.
  //
  // F18-03: clamp to 90 days. Without this, a corrupted `lastScannedAt`
  // (e.g. epoch 0 from a botched migration) would make the query scan ALL
  // historic ready scans for this tracker. 90 days is far longer than any
  // legitimate cadence (monthly = 30 days), so a real slow-frequency prompt
  // is still found while pathological data is bounded.
  // F20-01: exclude locked from the carry-forward anchor so a locked prompt's
  // stale lastScannedAt doesn't widen the carryScans window unnecessarily.
  // Locked prompts still appear in `trackedPrompts` for the ManagePromptsView
  // archive section; only the anchor calculation excludes them.
  const oldestNeeded = carryAnchorOf(prompts);
  // Retest 3 (T4): the scans come back normalized for reading (canonical,
  // merged brand names; rank, rankTotal and ownSubjectOnly derived).
  const ownBrand = extractBrand(tracker.domain);
  const { recentScans, carryScans } = await loadDashboardScans(tracker._id, oldestNeeded, { ownBrand, recent });
  // Test report v3 (UX #1 contract 1, H1; lane E): the team's answer
  // corrections, then the subject-only prompt rule with the brand aliases
  // (normalizeScansInPlace already applied it with the domain label).
  promptRules.applyReadRules([...new Set([...carryScans, ...recentScans])], { tracker, prompts });
  // F18-08 (documented residual): dashboard trend chart is bounded to
  // `recentScans.length` (≤12) while per-prompt charts in trackedPrompts
  // can extend to `carryScans.length` (≥12 when slow-frequency prompts
  // exist). Different windows are intentional — the dashboard chart is a
  // recency overview; per-prompt detail benefits from longer history.

  const latestScan = recentScans[0] || null;
  const previousScan = recentScans[1] || null;

  // The carry-forward view: each active prompt's latest result, and the same
  // as it stood before the latest scan (for deltas). Every portfolio-level
  // aggregate reads these, never the latest scan document alone: that one may
  // be a one-prompt refresh or a scheduled run that scanned only the due
  // prompts, and the competitor table, platform breakdown, share of voice and
  // action items built from it described only those prompts.
  const hiddenCompetitors = Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [];
  const effective = latestScan
    ? buildEffectiveScan(carryScans, activeIds, ownBrand, hiddenCompetitors, { legacyCompetitors: latestScan.competitorResults })
    : null;
  const effectiveBefore = latestScan
    ? buildEffectiveScan(carryScans, activeIds, ownBrand, hiddenCompetitors, { before: latestScan.completedAt })
    : null;

  const metrics = computeMetrics(effective, activePromptCount, null, tracker.domain);
  // QA retest 2 (N2): prompts that name the brand ("best Pipedrive
  // alternatives") mention it by construction. Flag them and give the
  // headline numbers over the other prompts too, so the score is not read as
  // mostly measuring prompts that name the brand.
  if (metrics) {
    const brandedIds = new Set(prompts.filter((p) => activeIds.has(p._id.toString()) && isBrandedPrompt(p.prompt, tracker.domain)).map((p) => p._id.toString()));
    metrics.brandedPromptCount = brandedIds.size;
    const unbrandedResults = (effective?.results || []).filter((r) => !brandedIds.has(r.promptId?.toString()));
    // UX audit (D1): the average of the unbranded prompts' scores.
    const unbrandedAvg = averagePromptVisibility(unbrandedResults);
    // Google surfaces: no score over the unbranded prompts says why
    // ('subject' or 'no_answer'), so the line never reads a false 0.
    const unbrandedNullReason = scoreNullReason(unbrandedAvg);
    metrics.unbranded = unbrandedResults.length > 0 && brandedIds.size > 0
      ? {
        promptCount: unbrandedResults.length,
        visibility: unbrandedAvg.score ?? 0,
        scoredPromptCount: unbrandedAvg.scored,
        mentionRate: pooledMetrics(unbrandedResults, [], tracker.domain).mentionRate,
        ...(unbrandedNullReason ? { visibilityScored: false, notScoredReason: unbrandedNullReason } : {}),
      }
      : null;
    // Test report v3 (UX #3, lane E): additive branded-vs-unbranded figures.
    Object.assign(metrics, brandedPromptView(effective?.results || [], brandedIds, metrics.unbranded, tracker.domain));
  }
  // The brand's display name ("Pipedrive", not the domain label "pipedrive").
  const displayName = brandDisplayName(effective?.results || [], tracker.domain);
  const formattedCompetitors = formatCompetitors(effective, effectiveBefore, tracker.domain);
  for (const c of formattedCompetitors) if (c.isOwn && displayName) c.name = displayName;
  // Retest 3 (T4/T15): one name per brand everywhere the dashboard names it
  // (chips, rankings, changes): the competitor table's display name.
  const resolveName = tableNameResolver(formattedCompetitors.filter((c) => !c.isOwn).map((c) => c.name));
  const trackedPrompts = formatTrackedPrompts(prompts, effective, previousScan, carryScans, tracker.domain, { resolveName, hiddenNames: hiddenCompetitors });
  // Dec 19 (UX #5, manage lane): additive nextCheckAt / nextCheckEngines per prompt.
  require('../services/aiTrackerNextCheck').addNextChecks(trackedPrompts, prompts, (tracker.defaultModels || []).filter((id) => getAvailablePlatformIdsSilent().includes(id)), { now: new Date(), scheduled: !!scheduled, nextScanAt: tracker.nextScanAt || null });

  // Merge in tracked competitors (created via POST /competitors). The dashboard
  // previously surfaced only auto-discovered ones (with synthetic `auto-N` ids),
  // so customer-added competitors were invisible despite existing in the DB.
  //
  // Collision policy: when a tracked competitor is the same brand as an
  // auto-discovered one (isSameBrand, so "Ahrefs" meets "Ahrefs Site
  // Explorer"), the TRACKED entry wins (real ObjectId so it can be deleted)
  // but keeps the scan metrics from the auto entry.
  try {
    for (const tc of trackedComps) {
      // Retest 3 (R13): a tracked row that is the own brand or domain (added
      // before addCompetitor refused them) is not a competitor: it showed as
      // a second "You" row with no Untrack.
      if (tc.isOwn || isOwnBrandName(tc.name, tracker.domain)) continue;
      // Fix round (VERIFY-3 #5): a second tracked row of a brand already
      // shown ("salesflare" tracked before R14 next to "Salesflare") is not a
      // second row of zeros: the first tracked row (oldest) stands for it.
      if (formattedCompetitors.some((c) => c.isTracked && isSameBrand(c.name || '', tc.name || ''))) continue;
      const existingIdx = formattedCompetitors.findIndex((c) => !c.isTracked && !c.isOwn && isSameBrand(c.name || '', tc.name || ''));
      if (existingIdx !== -1) {
        // Collision: replace the auto entry's synthetic id with the real one,
        // mark as tracked, preserve metrics.
        const existing = formattedCompetitors[existingIdx];
        formattedCompetitors[existingIdx] = {
          ...existing,
          id: tc._id.toString(),
          isOwn: !!tc.isOwn || !!existing.isOwn,
          isTracked: true,
        };
      } else {
        formattedCompetitors.push({
          id: tc._id.toString(),
          name: tc.name,
          isOwn: !!tc.isOwn,
          mentions: 0,
          citations: 0,
          visibility: 0,
          visibilityDelta: 0,
          shareOfVoice: 0,
          isTracked: true,
        });
      }
    }
  } catch (err) {
    console.error('[ai-tracker] failed to merge tracked competitors:', err.message);
  }

  // "Changes since last scan" (QA retest 2 N22, Retest 3 T1): the current
  // state against the state before the latest FULL scan. See
  // currentStateChanges.
  const changes = currentStateChanges(latestScan, previousScan, carryScans, effective, {
    activeIds, hiddenNames: hiddenCompetitors, ownBrand, brandName: displayName, resolveName, domain: tracker.domain,
  });
  const trendData = computeTrendData(recentScans, carryScans, activeIds, hiddenCompetitors, tracker.domain, { recordedIds });
  // The latest point is the headline's own moment: give it the exact headline
  // numbers (the per-point share of voice uses a lighter tally).
  const lastPoint = trendData[trendData.length - 1];
  if (lastPoint && metrics && latestScan && lastPoint.date === new Date(latestScan.completedAt).toISOString()) {
    Object.assign(lastPoint, {
      mentionRate: metrics.mentionRate, citationRate: metrics.citationRate, shareOfVoice: metrics.shareOfVoice,
      avgSentiment: metrics.avgSentiment, averagePosition: metrics.averagePosition, totalCitationCount: metrics.totalCitationCount,
      ownPagesCited: metrics.ownPagesCited, answersCitingYou: metrics.answersCitingYou, answersMeasured: metrics.answersMeasured,
    });
  }
  // Retest 3 (T10): the newest point IS the current state (N22: its score
  // already includes later single refreshes), so its count is the list above
  // ("16 changes detected"). It counted the raw full scan instead, which
  // ignored a refreshed prompt's newer answer ("17 changes").
  // Retest 4 (U15): Scan History counts as recorded (every non-deleted prompt,
  // paused ones too), so pausing a prompt never recounts its rows. The list
  // above stays the active prompts' (the panel says "Excludes N paused").
  if (lastPoint && latestScan && lastPoint.scanId === String(latestScan._id)) {
    lastPoint.changeCount = recordedStateChanges(latestScan, previousScan, carryScans, {
      activeChanges: changes, pausedCount: pausedPromptCount, recordedIds, hiddenNames: hiddenCompetitors,
      ownBrand, brandName: displayName, resolveName, domain: tracker.domain,
    }).length;
  }
  // Dec 19 QA (C2, M6): what "What changed" and the score change compare.
  const changesComparison = changesComparisonOf(latestScan, previousScan, lastPoint, tracker);
  // Retest 3 (L13): specific, prompt-linked items; prompts that name the
  // brand and subject-only answers give no "get mentioned" advice.
  // UX audit H7/H2 (D8, D28): every item is generated (uncapped) so a gap
  // that closed is told apart from an item past the cap; the team's states
  // (AiTrackerActionState) hide done and dismissed items; one list per
  // tracked engine follows the engine filter.
  const actionOpts = {
    domain: tracker.domain, brandName: displayName, hiddenNames: hiddenCompetitors, resolveName,
    promptTexts: new Map(prompts.map((p) => [p._id.toString(), p.prompt])),
    limit: Infinity,
  };
  const allActionItems = generateActionItems(effective, actionOpts);
  const actionEngineIds = computeAvailablePlatformIds(tracker);
  const actionView = applyActionStates(allActionItems, actionStates, {
    promptScannedAt: new Map(prompts.map((p) => [p._id.toString(), p.lastScannedAt])),
    trackerScannedAt: tracker.lastScanAt,
    activePromptIds: activeIds,
    engineIds: new Set(actionEngineIds),
    // "Fixed" needs proof in these answers (not just a missing item).
    results: effective?.results || [],
  });
  // Every open item first (the counts are uncapped), then each list capped.
  const openAllActionItems = openActionItems(allActionItems, actionView.view, Infinity);
  const actionItems = openAllActionItems.slice(0, ACTION_ITEMS_MAX);
  const actionItemsByEngine = {};
  const openByEngine = {};
  if (effective) {
    for (const engineId of actionEngineIds) {
      openByEngine[engineId] = openActionItems(
        generateActionItems(viewForEngine(effective, engineId), actionOpts),
        actionView.view,
        Infinity,
      );
      actionItemsByEngine[engineId] = openByEngine[engineId].slice(0, ACTION_ITEMS_MAX);
    }
  }
  const actionScopes = actionItemScopes(openAllActionItems, openByEngine, actionEngineIds, ACTION_ITEMS_MAX);
  // Review (M6): a prompt that failed on every engine of the latest full scan
  // with no earlier answer is in no view; its failed checks still count.
  const viewPromptIds = new Set((effective?.results || []).map((r) => String(r.promptId)));
  const failedOnly = latestScan && latestScan.trigger !== 'single'
    ? (latestScan.results || []).filter((r) => r && r.promptId != null && activeIds.has(String(r.promptId)) && !viewPromptIds.has(String(r.promptId)))
    : [];
  const platformStats = computePlatformStats(effective, tracker.domain, { failedOnly });

  // Answers in the current view that only the regex fallback analysed (no
  // competitors, rank or sentiment), so the UI can say so instead of
  // promising competitors "after your next scan" (QA H1/S1).
  let unrankedAnswers = 0;
  let answers = 0;
  for (const r of (effective?.results || [])) {
    for (const p of (r.platforms || [])) {
      // Google surfaces: "no AI answer" is not an answer to analyse.
      if (!isMeasured(p)) continue;
      answers++;
      if (p.analysisDegraded) unrankedAnswers++;
    }
  }

  return {
    tracker: trackerStateOf(tracker, { scheduled }),
    metrics,
    // Top-level count so the scanning view (F14-07) can show real numbers
    // during the first scan, when `metrics` is still null (no completed
    // scan to compute aggregates from) and `trackedPrompts` is empty
    // (formatTrackedPrompts only emits entries from the latest scan results).
    activePromptCount,
    // Retest 3 (T13): paused prompts left out of the headline and deltas.
    pausedPromptCount,
    availablePlatformIds: computeAvailablePlatformIds(tracker),
    // The engines this server can run at all (availablePlatformIds is this
    // monitor's), so the engine pickers can mark the others as turned off.
    serverPlatformIds: getAvailablePlatformIdsSilent(),
    // How many prompts a scan started here asks each engine at once, for the
    // time it takes ("about 4 to 5 min"). Absent (older server): one.
    userScanAtOnce: scanSlots.userScanAtOnce(),
    // Google surfaces: the market the Google engines read ("United States,
    // English"), for "Google results for <market>" and the no-answer note.
    // The monitor's own country when it has one (D9).
    googleMarket: googleMarket(tracker),
    trackedPrompts,
    competitors: formattedCompetitors,
    brandDisplayName: displayName,
    // Competitor names the user hid (dismissed). They are left out of the
    // competitor table, share of voice and per-prompt attribution.
    hiddenCompetitors,
    changes,
    // Dec 19 QA (C2): { scanId, previousScanId, engines, excluded,
    // newBaseline, changed, baselineReason, visibilityDelta? } (null with
    // fewer than two full scans). M6: the list above is always the last
    // FINISHED scan pair; scanRunning / basedOnScanId say so during a scan.
    comparison: changesComparison.comparison,
    changesMeta: changesComparison.meta,
    // Dec 19 review (M6): the same two facts at the top level, where the
    // overview reads them (as GET /changes serves them): a scan is running,
    // and the finished scan `changes` is built on.
    scanRunning: changesComparison.meta.scanRunning,
    basedOnScanId: changesComparison.meta.basedOnScanId,
    // Dec 19 QA (Low): the full scan in progress, for the top of Scan History
    // ({ scanId, status: 'running', startedAt, trigger, promptsDone,
    // promptsTotal }), null when none. Not a trend point: it has no score.
    runningScan: runningScanEntry(tracker, latestScan),
    trendData,
    actionItems,
    // UX audit H2: the same items per tracked engine (keys shared with
    // actionItems, so a state applies everywhere), and H7: the Done and
    // Dismissed lists.
    actionItemsByEngine,
    actionItemsDone: actionView.done,
    actionItemsDismissed: actionView.dismissed,
    // The lists above stop at ACTION_ITEMS_MAX. How many are open in all
    // ('all', each engine, each multi-engine filter as "chatgpt,gemini"),
    // and the all-engine items past the cap a multi-engine filter needs.
    actionItemsOpenCounts: actionScopes.counts,
    actionItemsExtra: actionScopes.extra,
    platformStats,
    // v3 (M6): the latest full scan's failed checks and their free retry
    // ({ scanId, count, checksTotal, retryable, retriesLeft, items }), null
    // when none failed.
    failedChecks: failedChecksSummary(latestScan, carryScans, tracker, { activeIds, prompts }),
    // When Refresh all is allowed again (one per hour per monitor), or null.
    refreshAllAvailableAt: refreshAllAt ? refreshAllAt.toISOString() : null,
    analysis: { answers, unrankedAnswers },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ENDPOINT HANDLERS (legacy single-monitor)
// ═══════════════════════════════════════════════════════════════════════════

// ─── GET /:workspaceNumber/ai-tracker ─────────────────────────────────────

// QA M4: a prompt stores the engines it runs on (the scan runs the monitor's
// engines that are also in the prompt's list). An engine newly turned on for
// the monitor is added to every prompt's list, so it reaches existing prompts:
// before, it reached only setup prompts (which held all four engines) and not
// prompts added later (which held the defaults of that moment). A prompt with
// an empty list already runs every engine, so it is left alone.
// Google surfaces: this is how an existing monitor's prompts (saved with the
// four chat engines) start running ai_overview / ai_mode once the user turns
// them on in the monitor's engine settings (existing monitors opt in, T3).
async function addEnginesToPrompts(trackerId, previous, next) {
  const added = (next || []).filter((m) => !(previous || []).includes(m));
  if (added.length === 0) return;
  await AiTrackerPrompt.updateMany(
    { trackerId, 'models.0': { $exists: true } },
    { $addToSet: { models: { $each: added } } },
  );
}

const getTracker = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await AiTracker.findOne({ workspaceId: workspace._id });
    if (!tracker) {
      // The setup screen's engine picker reads these: the engines this
      // server can run, and the Google engines' market.
      return res.status(404).json({
        error: 'AI Tracker not set up',
        serverPlatformIds: getAvailablePlatformIdsSilent(),
        googleMarket: googleMarket(),
      });
    }

    // v3 lane G: the monitor's brand profile in scope (own domains count as cited).
    res.json(await brandProfile.runWithTracker(tracker, () => buildDashboardResponse(tracker, { workspace })));
  } catch (err) {
    console.error('getTracker error:', err.message);
    res.status(500).json({ error: 'Failed to fetch AI tracker data' });
  }
};

// ─── PUT /:workspaceNumber/ai-tracker ─────────────────────────────────────

const updateTracker = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveTracker(workspace, res);
    if (!tracker) return;

    const { defaultModels } = req.body;

    const update = {};
    if (Array.isArray(defaultModels)) {
      // Validate against tier limit (the 6 engine ids, Google surfaces included)
      const validPlatformIds = [...PLATFORM_IDS];
      const filtered = defaultModels.filter((p) => validPlatformIds.includes(p));
      // F19-03: reject empty (or all-filtered-out) defaultModels. Without this,
      // `update.defaultModels = []` would re-trigger needsPlatformReselection
      // on the dashboard, looping the user back to the reselection screen
      // they just submitted. The frontend Save button is already gated on
      // `selected.size >= 1`, but a direct API call (or a payload of only
      // unknown platform IDs) could otherwise wedge the tracker.
      if (filtered.length === 0) {
        return res.status(400).json({ error: 'At least one valid platform must be selected' });
      }
      // None of the picked engines can run on this server: the monitor would
      // scan nothing with no reason shown (a mixed pick is kept as chosen).
      if (!filtered.some((p) => getAvailablePlatformIdsSilent().includes(p))) {
        return res.status(400).json(unavailableEnginesError(filtered));
      }
      const orgId = workspace.organizationId;
      if (orgId) {
        const { config, tier } = await tierService.getOrgTierConfig(orgId);
        const maxPlatforms = config?.maxAiTrackerPlatforms ?? validPlatformIds.length;
        if (filtered.length > maxPlatforms) {
          return res.status(400).json({
            error: `Your ${planLabel(tier)} plan allows up to ${maxPlatforms} AI engine${maxPlatforms !== 1 ? 's' : ''}.`,
            code: 'PLATFORM_LIMIT',
            quota: { limit: maxPlatforms, requested: filtered.length, tier },
          });
        }
      }
      update.defaultModels = filtered;
      // F19-04: when this update is a reselection recovery (the tracker had
      // empty defaultModels before), pull nextScanAt to now so cron picks
      // up on the very next tick instead of leaving the user staring at a
      // stale schedule from before the downgrade. For routine reorderings
      // of an already-non-empty list, leave nextScanAt alone.
      if (!Array.isArray(tracker.defaultModels) || tracker.defaultModels.length === 0) {
        update.nextScanAt = new Date();
      }
    }
    // v3 contract 5: the brand profile fields sent (as updateMonitor).
    const brandBody = brandProfile.readBrandProfileBody(req.body, tracker.domain, tracker);
    if (brandBody.error) return res.status(400).json({ error: brandBody.error, code: 'BRAND_PROFILE_INVALID' });
    Object.assign(update, brandBody.update);
    if (brandBody.update.ignoreNames) update.dismissedCompetitors = hiddenWithIgnoreNames(tracker, brandBody.update.ignoreNames);

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    // Prompts first: if this fails the monitor is unchanged, so a retry still
    // sees the engine as new (gate A11).
    if (update.defaultModels) await addEnginesToPrompts(tracker._id, tracker.defaultModels, update.defaultModels);
    const doc = await AiTracker.findByIdAndUpdate(tracker._id, { $set: update }, { new: true });

    res.json({ tracker: trackerStateOf(doc) });
  } catch (err) {
    console.error('updateTracker error:', err.message);
    res.status(500).json({ error: 'Failed to update tracker' });
  }
};

// ─── POST /:workspaceNumber/ai-tracker/suggest-prompts ────────────────────

// UX pass (M4): the deterministic ideas live in services/aiTrackerPromptRules
// and no longer include "alternatives to <brand>" prompts (a mention of the
// brand never counts in their answers).
const { buildDefaultSuggestions } = promptRules;

// Simple in-memory rate limiter for suggestPrompts (max 5 calls per 60s per workspace)
const _suggestRateMap = new Map();
const SUGGEST_RATE_LIMIT = 5;
const SUGGEST_RATE_WINDOW = 60000;
// Prune stale entries every 5 minutes to prevent unbounded memory growth
setInterval(() => {
  try {
    const now = Date.now();
    for (const [key, entry] of _suggestRateMap) {
      entry.timestamps = entry.timestamps.filter((t) => now - t < SUGGEST_RATE_WINDOW);
      if (entry.timestamps.length === 0) _suggestRateMap.delete(key);
    }
  } catch (err) {
    console.error('[ai-tracker] rate limiter cleanup failed:', err.message);
  }
}, 5 * 60 * 1000).unref();

const suggestPrompts = async (req, res) => {
  try {
    const workspace = req.workspace;

    // Rate limit: max 5 requests per 60s per workspace
    const rateKey = workspace._id.toString();
    const now = Date.now();
    const entry = _suggestRateMap.get(rateKey) || { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((t) => now - t < SUGGEST_RATE_WINDOW);
    if (entry.timestamps.length >= SUGGEST_RATE_LIMIT) {
      return res.status(429).json({ error: 'Too many suggestion requests. Please wait a minute.' });
    }
    entry.timestamps.push(now);
    _suggestRateMap.set(rateKey, entry);

    // v3 M7: the scheme and www in any letter case, host lower case.
    const domain = brandProfile.normalizeDomainInput(req.body.domain);
    if (!domain || typeof domain !== 'string' || !domain.trim()) {
      return res.status(400).json({ error: 'Domain is required' });
    }

    const domainTrimmed = domain.trim();
    if (domainTrimmed.length > 253 || domainTrimmed.includes(' ') || !/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(domainTrimmed)) {
      return res.status(400).json({ error: 'Invalid domain format' });
    }

    const apiKey = process.env.CHATGPT_API_KEY;
    if (!apiKey) {
      return res.json({ suggestions: buildDefaultSuggestions(domainTrimmed) });
    }

    const suggestSystemPrompt = `You are an AI visibility analyst. Given a website domain, use web search to look up the domain and identify the brand name and the industry/category it belongs to. Then suggest 8 search prompts that real users would type into AI assistants (ChatGPT, Gemini, Claude, Perplexity).

The goal is to measure ORGANIC visibility — whether AI naturally recommends this brand when users ask about the category, NOT whether AI mentions the brand when users ask about the brand directly.

Return a JSON object with a "suggestions" key containing an array of exactly 8 items, and a "brand" key:
{"suggestions": [{"prompt": "the search prompt", "category": "brand", "reason": "why this prompt matters"}], "brand": {"name": "the brand name as the site writes it", "spellings": ["other ways people write the name"], "competitors": ["direct competitor brand"], "lookalikes": ["other product, company or domain with a similar name"]}}

BRAND RULES:
- spellings: up to 3 other ways people write this brand's name (with or without a space, a short form). Empty if none.
- competitors: 3 to 5 direct competitors, brand names only (no generic words, no review sites).
- lookalikes: up to 3 OTHER products, companies, games or domains with a similar name that are NOT this brand (e.g. a different company on a .io domain). Only real ones you found; empty if none.

Categories: brand, feature, comparison, industry.
- brand: ONE baseline query that mentions the brand name (e.g. "what is [brand]") — to check if AI knows about it at all
- feature: queries about problems/needs the brand solves, WITHOUT naming the brand
- comparison: queries comparing options in the category, WITHOUT naming the brand
- industry: broader category/industry queries where the brand could naturally appear

PROMPT MIX RULES:
- EXACTLY 1 prompt should mention the brand name (the "brand" category baseline)
- The other 7 prompts must be CATEGORY-LEVEL queries that do NOT mention the brand name
- Category-level prompts must use specific industry/category terms (e.g. "best SEO tools", "project management software for remote teams", "cloud hosting providers")
- NEVER use generic placeholders like "your industry", "your product", "your brand", "this space"
- Prompts must be self-contained and specific enough that an AI assistant can give a concrete answer

Examples for suparank.com (SEO/AI visibility tool):
- Brand (1 only): "what is Suparank"
- Category: "best SEO tools for small businesses"
- Category: "how to track AI search visibility"
- Category: "SEO vs AEO what's the difference"
- Category: "best tools to monitor brand mentions in AI responses"
- BAD: "best Suparank alternatives" (brand-biased — AI will always mention it)
- BAD: "Suparank review" (brand-biased)
- BAD: "best tools in your industry" (placeholder)`;

    // Helper: validate and extract suggestions from raw parsed JSON
    const validateSuggestions = (parsed) => {
      const suggestions = Array.isArray(parsed?.suggestions) ? parsed.suggestions : Array.isArray(parsed) ? parsed : [];
      // UX pass (M4): drop "best <brand> alternatives"-style ideas the model
      // writes despite the BAD example above.
      return promptRules.dropSubjectOnlySuggestions(
        suggestions.filter((s) => s && typeof s.prompt === 'string' && s.prompt.trim()),
        domainTrimmed,
      )
        .slice(0, 8)
        .map((s) => ({
          prompt: s.prompt.trim(),
          category: ['brand', 'feature', 'comparison', 'industry'].includes(s.category) ? s.category : 'industry',
          reason: typeof s.reason === 'string' ? s.reason.slice(0, 200) : 'Relevant to your brand visibility',
        }));
    };

    // Tracker 2.0 (T4, R11): gpt-6-luna (TRACKER_OPENAI_UTILITY_MODEL
    // overrides); gpt-4o-mini shuts down 2027-01-14. Reasoning models take no
    // temperature; JSON through Structured Outputs (the model pages list it,
    // not JSON mode). A non-reasoning override keeps json_object.
    const scanEngine = require('../services/aiTrackerScanEngine');
    const suggestModel = scanEngine.openAiUtilityModel();
    const suggestReasoning = scanEngine.isOpenAiReasoningModel(suggestModel);
    const suggestSchema = {
      name: 'prompt_suggestions',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['suggestions', 'brand'],
        properties: {
          // v3 lane G (UX #2): prefills "Confirm your brand".
          brand: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'spellings', 'competitors', 'lookalikes'],
            properties: {
              name: { type: 'string' },
              spellings: { type: 'array', items: { type: 'string' } },
              competitors: { type: 'array', items: { type: 'string' } },
              lookalikes: { type: 'array', items: { type: 'string' } },
            },
          },
          suggestions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt', 'category', 'reason'],
              properties: {
                prompt: { type: 'string' },
                category: { type: 'string', enum: ['brand', 'feature', 'comparison', 'industry'] },
                reason: { type: 'string' },
              },
            },
          },
        },
      },
    };

    // Primary: Responses API with web_search (can look up unknown domains)
    let valid = [];
    // v3 lane G (UX #2): the brand's names, competitors and look-alikes found
    // by the same analysis (prefills "Confirm your brand"); null when unknown.
    let suggestedBrand = null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: suggestModel,
          instructions: suggestSystemPrompt,
          input: `Domain: ${domainTrimmed}`,
          tools: [{ type: 'web_search', search_context_size: 'low' }],
          // Web search needs some reasoning: "low" (as the tracker's ChatGPT engine).
          ...(suggestReasoning && { reasoning: { effort: scanEngine.openAiReasoningEffort(suggestModel, 'low') } }),
          text: { format: suggestReasoning ? { type: 'json_schema', ...suggestSchema } : { type: 'json_object' } },
          store: false,
        }),
        signal: controller.signal,
      });

      if (response.ok) {
        const data = await response.json();
        // Pricing launch (T5): book prompt research (tokens + web search fees).
        require('../services/vendorCostLedger').recordPromptResearch(req, { api: 'responses', model: suggestModel, data });
        // Extract text content from Responses API output
        let content = '';
        for (const item of (data.output || [])) {
          if (item.type === 'message' && item.content) {
            for (const part of item.content) {
              if (part.type === 'output_text') content += part.text;
            }
          }
        }
        if (content) {
          try {
            const parsedContent = JSON.parse(content);
            valid = validateSuggestions(parsedContent);
            if (valid.length > 0) suggestedBrand = brandProfile.readSuggestedBrand(parsedContent, domainTrimmed); // v3 lane G (UX #2)
          } catch { /* parse failed, will try fallback */ }
        }
      } else {
        console.warn('[suggest-prompts] Responses API error:', response.status);
      }
    } catch (err) {
      console.warn('[suggest-prompts] Responses API failed:', err.message);
    } finally {
      clearTimeout(timeout);
    }

    // Fallback: Chat Completions (no web search, works for well-known domains)
    if (valid.length === 0) {
      const controller2 = new AbortController();
      const timeout2 = setTimeout(() => controller2.abort(), 30000);
      try {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: suggestModel,
            messages: [
              { role: 'system', content: suggestSystemPrompt },
              { role: 'user', content: `Domain: ${domainTrimmed}` },
            ],
            // Tracker 2.0: reasoning off, max_completion_tokens, Structured Outputs.
            ...(suggestReasoning
              ? {
                reasoning_effort: scanEngine.openAiReasoningEffort(suggestModel, 'none'),
                max_completion_tokens: 2048,
                response_format: { type: 'json_schema', json_schema: suggestSchema },
              }
              : { response_format: { type: 'json_object' } }),
          }),
          signal: controller2.signal,
        });

        if (response.ok) {
          const data = await response.json();
          require('../services/vendorCostLedger').recordPromptResearch(req, { api: 'chat', model: suggestModel, data }); // Pricing launch (T5)
          const content = data.choices?.[0]?.message?.content;
          if (content) {
            try {
              const parsedContent = JSON.parse(content);
              valid = validateSuggestions(parsedContent);
              if (valid.length > 0) suggestedBrand = brandProfile.readSuggestedBrand(parsedContent, domainTrimmed); // v3 lane G (UX #2)
            } catch { /* parse failed */ }
          }
        } else {
          console.warn('[suggest-prompts] Chat Completions error:', response.status);
        }
      } catch (err) {
        console.warn('[suggest-prompts] Chat Completions failed:', err.message);
      } finally {
        clearTimeout(timeout2);
      }
    }

    // Phase 6: charge prompt-research (10) ONLY when real AI research was
    // delivered. The no-API-key path and the both-LLM-calls-failed path both
    // fall back to buildDefaultSuggestions (deterministic, no model spend) —
    // those deliver no AI value, so they never bill. Finalized (preDeduct+settle)
    // so the orphan-sweep can't refund it.
    if (valid.length > 0) {
      await creditService.deductForRequest(req);
    }
    res.json({
      suggestions: valid.length > 0 ? valid : buildDefaultSuggestions(domainTrimmed),
      ...(valid.length > 0 && suggestedBrand ? { brand: suggestedBrand } : {}),
    });
  } catch (err) {
    console.error('suggestPrompts error:', err.message);
    const fallbackDomain = req.body?.domain?.trim() || null;
    res.json({ suggestions: buildDefaultSuggestions(fallbackDomain) });
  }
};

// ─── POST /:workspaceNumber/ai-tracker/setup ──────────────────────────────

const setup = async (req, res) => {
  // F1-06: hoisted to function scope (not inside the try) so the outer catch
  // can also invoke it. Any unhandled error between the quota increment and
  // a structured failure path (e.g. a DB hiccup during the name-conflict
  // findOne) escapes to the catch — without this we'd leak the quota.
  let promptQuotaRollback = null;
  try {
    const workspace = req.workspace;

    const { name, prompts, platforms, googleCountry } = req.body;
    // v3 M7: "Https://acequiz.ai" and "HTTPS://WWW.AceQuiz.ai" are acequiz.ai
    // (scheme and www in any case, path/port/trailing dot cut, host lower case).
    const domain = brandProfile.normalizeDomainInput(req.body.domain);

    if (!domain || typeof domain !== 'string' || !domain.trim()) {
      return res.status(400).json({ error: 'Domain is required' });
    }
    const domainTrimmed = domain.trim();
    if (domainTrimmed.length > 253 || domainTrimmed.includes(' ') || !/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(domainTrimmed)) {
      return res.status(400).json({ error: 'Please enter a valid domain (e.g. example.com)' });
    }
    if (!Array.isArray(prompts) || prompts.length === 0) {
      return res.status(400).json({ error: 'At least one prompt is required' });
    }
    // Reject submissions where every prompt is empty/whitespace — would otherwise
    // provision an empty tracker silently after passing the length-> 0 check.
    const nonEmptyPromptCount = prompts.filter((p) => typeof p === 'string' && p.trim().length > 0).length;
    if (nonEmptyPromptCount === 0) {
      return res.status(400).json({ error: 'At least one non-empty prompt is required' });
    }
    // F1-07: cap monitor name length. Without this the frontend cap (maxLength=100)
    // was the only guard; a direct API caller could submit megabytes of name text
    // which Mongo would error on or silently truncate. 100 chars matches the UI cap.
    if (name != null && typeof name === 'string' && name.trim().length > 100) {
      return res.status(400).json({ error: 'Monitor name must be 100 characters or fewer' });
    }
    // v3 contract 5 (UX #2): the "Confirm your brand" step's profile, checked
    // before any quota moves. Absent fields: an empty profile.
    const brandBody = brandProfile.readBrandProfileBody(req.body, domain);
    if (brandBody.error) return res.status(400).json({ error: brandBody.error, code: 'BRAND_PROFILE_INVALID' });

    // Validate platforms and monitor count against tier limits. Google
    // surfaces: the 6 engine ids; the tier cap below still limits the count.
    const validPlatformIds = [...PLATFORM_IDS];
    let selectedPlatforms = validPlatformIds; // default: all
    // Keep the user's engine choice whether or not the workspace has an org
    // (an org-less workspace used to get all of them, Google surfaces included).
    const platformsGiven = Array.isArray(platforms) && platforms.length > 0;
    if (platformsGiven) {
      const chosen = checkChosenPlatforms(platforms, validPlatformIds);
      // Gate A14 + unavailable engines: checked before any quota increment,
      // so there is nothing to roll back.
      if (chosen.error) return res.status(400).json(chosen.error);
      selectedPlatforms = chosen.selected;
    }
    // Google surfaces (D9): the Google market, fixed at creation.
    const market = readGoogleCountry(googleCountry);
    if (market.error) return res.status(400).json(market.error);
    const orgId = workspace.organizationId;
    let tierInfo = null; // px/SPEC.md T1: reused by the pool check below
    if (orgId) {
      const { config: orgConfig, tier } = await tierService.getOrgTierConfig(orgId);
      // P17: a withheld Free bundle has a Free tracker prompt allowance of 0.
      const config = tier === 'free' ? await freeBundle.applyToFreeConfig(orgConfig, { req }) : orgConfig;

      // Check monitor count limit (per workspace, tier from org)
      if (config?.maxAiTrackerMonitors != null) {
        const monitorCount = await AiTracker.countDocuments({ workspaceId: workspace._id });
        if (monitorCount >= config.maxAiTrackerMonitors) {
          return res.status(429).json({
            error: `Your ${planLabel(tier)} plan allows up to ${config.maxAiTrackerMonitors} AI Tracker monitor${config.maxAiTrackerMonitors !== 1 ? 's' : ''} per workspace.`,
            code: 'QUOTA_EXCEEDED',
            quota: { limit: config.maxAiTrackerMonitors, used: monitorCount, tier, limitKey: 'maxAiTrackerMonitors' },
          });
        }
      }

      // Check prompt quota (atomic: increment first, rollback if over)
      const promptCount = prompts.filter((p) => typeof p === 'string' && p.trim()).length;
      // px/SPEC.md T1 (G2): the per-monitor cap, before any counter moves.
      tierInfo = { tier, config };
      const perMonitorDeny = perMonitorCapDeny(tierInfo, promptCount);
      if (perMonitorDeny) return res.status(429).json(perMonitorDeny);
      if (config?.maxAiTrackerPromptsPerMonth != null && promptCount > 0) {
        const limitType = config.aiTrackerPromptLimitType || 'monthly';
        let newTotal;
        if (limitType === 'lifetime' && req.user?.userId) {
          const doc = await UserUsageTracker.increment(req.user.userId, 'aiTrackerPromptsCreated', promptCount);
          newTotal = doc?.aiTrackerPromptsCreated ?? promptCount;
        } else {
          const period = tierService.getPeriod(limitType);
          const doc = await UsageTracker.increment(orgId, 'aiTrackerPromptsCreated', period, promptCount);
          newTotal = doc?.aiTrackerPromptsCreated ?? promptCount;
        }
        // F1-06: assign rollback closure so later failure paths can undo
        // this increment. Self-nulling so a second call is a no-op.
        const userId = req.user?.userId;
        promptQuotaRollback = async () => {
          promptQuotaRollback = null;
          try {
            if (limitType === 'lifetime' && userId) {
              await UserUsageTracker.increment(userId, 'aiTrackerPromptsCreated', -promptCount);
            } else {
              const period2 = tierService.getPeriod(limitType);
              await UsageTracker.increment(orgId, 'aiTrackerPromptsCreated', period2, -promptCount);
            }
          } catch (rbErr) {
            console.error('[ai-tracker-setup] prompt quota rollback failed:', rbErr.message);
          }
        };
        if (newTotal > config.maxAiTrackerPromptsPerMonth) {
          await promptQuotaRollback();
          const used = newTotal - promptCount;
          // P17: a withheld Free bundle says why the allowance is 0.
          const withheld = freeBundle.isWithheldLimit(config, 'maxAiTrackerPromptsPerMonth');
          return res.status(429).json({
            error: withheld
              ? freeBundle.WITHHELD_ERROR
              : promptChurnMessage(tier, config, used),
            code: 'QUOTA_EXCEEDED',
            quota: { limit: config.maxAiTrackerPromptsPerMonth, used, tier, limitKey: 'maxAiTrackerPromptsPerMonth', ...(withheld ? { freeBundleWithheld: true } : {}) },
          });
        }
      }

      // Phase 17 (DARK): ALSO enforce the client-billed workspace's OWN plan cap
      // on prompts. Bulk create (setup / createMonitor) skips the rq() workspace
      // ceiling the single-prompt routes get, so without this a client could
      // exceed the prompt allocation the agency sold them (bounded only by the
      // org's wholesale cap above). Mirrors the org increment-then-rollback.
      // resolveWorkspacePlanLimits returns null unless saasMode is live AND this
      // workspace is client-billed → fully inert on the live/non-SaaS path.
      if (promptCount > 0) {
        const wsLimits = await workspaceQuotaService.resolveWorkspacePlanLimits(workspace._id, { organizationId: workspace.organizationId });
        if (wsLimits) {
          const wsPeriod = tierService.getPeriod('monthly');
          const wsDoc = await WorkspaceUsageTracker.increment(workspace._id, 'aiTrackerPromptsCreated', wsPeriod, promptCount);
          const wsNewTotal = wsDoc?.aiTrackerPromptsCreated ?? promptCount;
          // Chain onto the org rollback; self-nulls so it stays single-shot even
          // if a later failure path invokes it more than once.
          const orgRollback = promptQuotaRollback;
          promptQuotaRollback = async () => {
            promptQuotaRollback = null;
            if (orgRollback) await orgRollback();
            try {
              await WorkspaceUsageTracker.increment(workspace._id, 'aiTrackerPromptsCreated', wsPeriod, -promptCount);
            } catch (rbErr) {
              console.error('[ai-tracker] workspace prompt quota rollback failed:', rbErr.message);
            }
          };
          const wsLimit = wsLimits.maxAiTrackerPromptsPerMonth;
          if (wsLimit != null && wsNewTotal > wsLimit) {
            await promptQuotaRollback();
            const used = wsNewTotal - promptCount;
            return res.status(429).json({
              error: `This workspace's plan allows ${wsLimit} AI Tracker prompt${wsLimit !== 1 ? 's' : ''} per month (${used} used, ${promptCount} requested)`,
              code: 'QUOTA_EXCEEDED',
              quota: { limit: wsLimit, used, scope: 'workspace', limitKey: 'maxAiTrackerPromptsPerMonth' },
            });
          }
        }
      }

      // Validate platform count
      const maxPlatforms = config?.maxAiTrackerPlatforms ?? validPlatformIds.length;
      if (platformsGiven) {
        // selectedPlatforms was checked above (valid ids, one can run here).
        if (selectedPlatforms.length > maxPlatforms) {
          // F1-06: roll back the prompt-quota increment before the 400.
          if (promptQuotaRollback) await promptQuotaRollback();
          return res.status(400).json({
            error: `Your ${planLabel(tier)} plan allows up to ${maxPlatforms} AI engine${maxPlatforms !== 1 ? 's' : ''}.`,
            code: 'PLATFORM_LIMIT',
            quota: { limit: maxPlatforms, requested: selectedPlatforms.length, tier },
          });
        }
      } else {
        // No pick sent: prefer engines that can run on this server, so a
        // capped plan does not default to engines that never scan here.
        selectedPlatforms = defaultPlatformPick(validPlatformIds, maxPlatforms);
      }
    }

    let monitorName = (name && typeof name === 'string' && name.trim()) ? name.trim() : domain.trim();

    // Check if monitor with same name already exists — auto-suffix if needed
    const existing = await AiTracker.findOne({ workspaceId: workspace._id, name: monitorName });
    if (existing) {
      // Try appending a number suffix to make it unique
      let suffix = 2;
      let candidate = `${monitorName} (${suffix})`;
      while (await AiTracker.findOne({ workspaceId: workspace._id, name: candidate })) {
        suffix++;
        candidate = `${monitorName} (${suffix})`;
        if (suffix > 20) {
          // F1-06: roll back the prompt-quota increment before returning.
          if (promptQuotaRollback) await promptQuotaRollback();
          return res.status(409).json({ error: 'A monitor with this name already exists. Please choose a different name.' });
        }
      }
      monitorName = candidate;
    }

    // Create tracker.
    // nextScanAt is set to now so that if the fire-and-forget first scan
    // crashes before reaching B13 (which sets nextScanAt), the next cron
    // tick still selects this tracker for recovery.
    // px/SPEC.md T1: the tracker and its prompts (Weekly, 1 unit each) are
    // created inside the org's active-prompt pool lock (withCapacity).
    let tracker;
    const newPromptCount = prompts.filter((p) => typeof p === 'string' && p.trim()).length;
    const createTrackerAndPrompts = async () => {
      try {
        tracker = await AiTracker.create({
          workspaceId: workspace._id,
          name: monitorName,
          domain: domain.trim(),
          defaultModels: selectedPlatforms,
          ...(market.country ? { googleCountry: market.country } : {}),
          // v3 contract 5: the confirmed brand profile. Look-alike names are
          // also hidden from the competitor list ("Not a competitor"), so a
          // scan that still finds "The Ace Quiz" never lists it.
          ...brandBody.update,
          ...(brandBody.update.ignoreNames && brandBody.update.ignoreNames.length > 0 ? { dismissedCompetitors: brandBody.update.ignoreNames } : {}),
          scanStatus: 'pending',
          nextScanAt: new Date(),
        });
      } catch (createErr) {
        // F1-06: roll back the prompt-quota increment on any tracker create failure.
        if (promptQuotaRollback) await promptQuotaRollback();
        if (createErr.code === 11000) return { nameConflict: true };
        throw createErr;
      }

      // Create prompts.
      // F1-05: if prompt insertion fails (non-11000), the tracker was already
      // created — clean it up so we don't leave an orphan with zero prompts
      // that the user can't recover from. Also roll back the quota increment.
      // Wave 1 (§4c-2): prompts the user accepted from AI suggestions carry
      // source 'suggested' — the frontend sends suggestedPrompts alongside
      // prompts (wired in Wave 3); absent → everything defaults 'manual'.
      const suggestedSet = new Set(
        (Array.isArray(req.body.suggestedPrompts) ? req.body.suggestedPrompts : [])
          .filter((p) => typeof p === 'string')
          .map((p) => p.trim()),
      );
      const promptDocs = prompts
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => ({
          trackerId: tracker._id,
          prompt: p.trim(),
          // QA M4: the engines picked for this monitor, like Add Prompts stores
          // (the schema default listed all four whatever was picked).
          models: selectedPlatforms,
          source: suggestedSet.has(p.trim()) ? 'suggested' : 'manual',
          // px/SPEC.md T1: plan origin like addPrompt (was always the 'free' default).
          createdOnPlan: tierInfo && tierInfo.tier !== 'free' ? 'paid' : 'free',
        }));
      if (promptDocs.length > 0) {
        try {
          await AiTrackerPrompt.insertMany(promptDocs, { ordered: false });
        } catch (insertErr) {
          if (insertErr.code !== 11000) {
            await AiTracker.deleteOne({ _id: tracker._id }).catch((e) =>
              console.error('[ai-tracker-setup] orphan tracker cleanup failed:', e.message));
            if (promptQuotaRollback) await promptQuotaRollback();
            throw insertErr;
          }
        }
      }
      return {};
    };
    const capped = await promptCapacity.withCapacity(orgId, newPromptCount, createTrackerAndPrompts, {
      tierInfo, req, action: 'aiTrackerSetup',
    });
    if (!capped.ok) {
      if (promptQuotaRollback) await promptQuotaRollback();
      return res.status(capped.status).json(capped.body);
    }
    if (capped.value?.nameConflict) {
      return res.status(409).json({ error: 'A monitor with this name already exists. Please choose a different name.' });
    }

    // Usage already incremented atomically above (no separate increment needed)

    // Competitors are now fully auto-detected by the scan engine from AI responses
    // v3 (UX #2): the likely competitors confirmed in "Confirm your brand" are
    // pinned like Add competitor does (AiTrackerCompetitor, isOwn false), so
    // the first scan's table already shows them. Best effort: a failure here
    // never fails the setup.
    await seedConfirmedCompetitors(tracker, req.body, brandBody.update);

    // Fire-and-forget: the first scan. It is ZERO-CREDIT (bill:false): the
    // prompts it scans were just paid for out of the plan's prompt allowance,
    // and the pricing spec puts in-allowance tracker scans and Free's "5
    // tracker checks" off the credit ledger. It used to bill a full refresh
    // (5 × prompts) with no balance check or confirmation, and left a new
    // monitor empty on "Insufficient credits".
    // The .catch is a safety net for synchronous-throw paths only; once executeScan
    // returns its promise, errors are handled inside the function's outer try/catch.
    executeScan(tracker._id, req.user?.userId, { force: true, bill: false, trigger: 'manual' }).catch((err) => {
      console.error('[ai-tracker-setup] scan kickoff failed:', err.message);
    });

    res.status(201).json({
      trackerId: tracker._id.toString(),
      scanStatus: 'pending',
    });
  } catch (err) {
    // F1-06: roll back any uncovered quota increment that escaped via an
    // unhandled error path (e.g. DB hiccup during the name-conflict findOne).
    // The closure self-nulls so this is a no-op if a structured path already
    // invoked it.
    if (promptQuotaRollback) await promptQuotaRollback();
    console.error('setup error:', err.message);
    res.status(500).json({ error: 'Failed to set up AI tracker' });
  }
};

// ─── GET /:workspaceNumber/ai-tracker/scan ────────────────────────────────

// Compute the runtime platform list (defaultModels ∩ env-keys-present) so the
// scanning UI can hide platforms that will never run due to missing API keys.
// Without this, a chatgpt-disabled tracker showed chatgpt stuck "queued"
// forever in the scanning view (F14-03).
function computeAvailablePlatformIds(tracker) {
  const env = getAvailablePlatformIdsSilent();
  const dm = Array.isArray(tracker.defaultModels) ? tracker.defaultModels : [];
  return env.filter((id) => dm.includes(id));
}

// The banner text when a scan ran nothing because none of the monitor's
// engines can run on this server (executeScan, step 10).
const ENGINES_UNAVAILABLE_MESSAGE = 'The AI engines this monitor uses are not available right now. Nothing was charged.';

// 400 body when none of the chosen engines can run on this server (missing
// credentials, or TRACKER_GOOGLE_ENGINES off for the Google ones). Such a
// monitor would scan nothing and show no reason.
function unavailableEnginesError(ids) {
  const names = ids.map(platformName);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return {
    error: `${list} ${ids.length === 1 ? 'is' : 'are'} turned off right now. Pick another engine.`,
    code: 'PLATFORM_UNAVAILABLE',
    unavailable: ids,
  };
}

// The engines a create request picked: the valid ids (deduped), or the 400
// body. A mixed pick (an engine that runs plus Google ones that are off) is
// kept as chosen, so the Google engines start once they are turned back on,
// the rule runScan and computeAvailablePlatformIds already follow.
function checkChosenPlatforms(platforms, validPlatformIds) {
  const selected = [...new Set(platforms.filter((p) => validPlatformIds.includes(p)))];
  // Gate A14: a list with no valid engine made a monitor that never scans.
  if (selected.length === 0) return { error: { error: 'At least one valid platform must be selected' } };
  const runnable = getAvailablePlatformIdsSilent();
  if (!selected.some((p) => runnable.includes(p))) return { error: unavailableEnginesError(selected) };
  return { selected };
}

// The default engines when a create request sends none: the plan's first
// engines among those that can run here (all ids when none can). Free (2):
// ChatGPT and Gemini, as before (D13).
function defaultPlatformPick(validPlatformIds, maxPlatforms) {
  const runnable = getAvailablePlatformIdsSilent();
  const pool = validPlatformIds.filter((p) => runnable.includes(p));
  return (pool.length ? pool : validPlatformIds).slice(0, maxPlatforms);
}

// Google surfaces (D9): the optional `googleCountry` of a create request.
// Absent or empty = the server default market; else a COUNTRY_LOCALES key
// ('DE'), or a 400 the picker can show as is.
function readGoogleCountry(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return { country: null };
  const country = googleCountryOf(value);
  if (!country) return { error: { error: 'Pick a Google market from the list.', code: 'INVALID_GOOGLE_COUNTRY' } };
  return { country };
}

// The monitor state sent to the client, with the Google surfaces' market
// next to its engine list (defaultModels), so every response that carries
// the tracker state carries the market label too. `opts` passes through to
// toTrackerState ({ scheduled }).
function trackerStateOf(doc, opts) {
  return { ...doc.toTrackerState(opts), googleMarket: googleMarket(doc) };
}

// The scan-status body (both route families). Retest 3 (UX5/R9): plus the
// per-prompt progress of the running scan (null when none runs).
// The per-prompt progress of no run (set when a scan is queued).
const CLEAR_SCAN_PROGRESS = { scanPromptsDone: null, scanPromptsTotal: null, scanStartedAt: null };

/**
 * UX audit H6: the progress a manual scan starts with, written when it is
 * queued, so the first poll already reads "0 of 5 prompts" with every row
 * Queued (it used to read "0%" until executeScan reached step 6).
 * `promptIds` are the run's prompts in scan order.
 */
function queuedScanProgress(promptIds) {
  const ids = Array.isArray(promptIds) ? promptIds : [];
  return { scanPromptsDone: 0, scanPromptsTotal: ids.length, scanStartedAt: new Date(), scanPromptIds: ids, platformStatuses: [], scanAtOnce: scanSlots.userScanAtOnce() };
}

function scanStatusBody(tracker) {
  const progress = AiTracker.scanProgressFields(tracker);
  return {
    status: tracker.scanStatus,
    progress: tracker.scanProgress,
    platformStatuses: tracker.platformStatuses || [],
    availablePlatformIds: computeAvailablePlatformIds(tracker),
    googleMarket: googleMarket(tracker), // Google surfaces (see buildDashboardResponse)
    scanScope: tracker.scanScope || 'all',
    scanPromptId: tracker.scanPromptId ? tracker.scanPromptId.toString() : null,
    promptsDone: progress.scanPromptsDone,
    promptsTotal: progress.scanPromptsTotal,
    startedAt: progress.scanStartedAt,
    // UX audit H6: [{ promptId, state: 'queued'|'scanning'|'done' }] while a
    // scan runs, else null. Older clients ignore it.
    promptStates: progress.scanPromptStates,
    // QA 19 Dec (M5, UX #1): { checksDone, checksTotal, etaSeconds, cells:
    // [{ promptId, engine, state }] } while a scan is pending or running,
    // else null. A queued run counts the engines it will really ask. `progress`
    // above stays the percent (older clients) and equals checksDone/checksTotal.
    checks: scanProgressSvc.checksProgressOf(tracker, Date.now(), computeAvailablePlatformIds(tracker)),
    // Retest 4 (S9): the same stamp as the dashboard's tracker.updatedAt. A
    // newer one tells a tab that a scan or refresh ran since it loaded.
    updatedAt: tracker.updatedAt ? new Date(tracker.updatedAt).toISOString() : null,
    ...(tracker.scanError ? { error: tracker.scanError } : {}),
  };
}

const getScanStatus = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveTracker(workspace, res);
    if (!tracker) return;

    res.json(scanStatusBody(await recoverIfStuck(tracker)));
  } catch (err) {
    console.error('getScanStatus error:', err.message);
    res.status(500).json({ error: 'Failed to fetch scan status' });
  }
};

/**
 * UX audit H6: the prompts a full scan of this monitor runs (active and
 * unlocked), in the order executeScan reads them (AiTrackerPrompt.find with
 * no sort: natural order), as ObjectIds.
 */
async function runPromptIdsOf(trackerId) {
  const rows = await AiTrackerPrompt.find({ trackerId, active: { $ne: false }, locked: { $ne: true } }).select('_id').lean();
  return rows.map((r) => r._id);
}

// ─── POST /:workspaceNumber/ai-tracker/scan ───────────────────────────────

// One implementation for both route families (the /monitors/:monitorId twin
// is an alias; resolveRouteTracker picks the monitor). They were copies.
const triggerScan = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;

    // Recover any scans stuck for 30+ minutes before checking limits
    await recoverStuckScans(tracker.workspaceId);

    // Check if scan is already in progress on this tracker
    if (tracker.scanStatus === 'pending' || tracker.scanStatus === 'scanning') {
      return res.status(409).json({ error: 'A scan is already in progress' });
    }

    // Workspace-level concurrent scan cap (max 2 simultaneous scans).
    //
    // F4-04: this is a check-then-act race. N≥3 concurrent triggers on
    // distinct trackers in the same workspace can all observe count=0 and
    // all proceed to flip to 'pending', exceeding the cap by N-2. Full fix
    // (deferred): a transaction around count + pending-flip, or a
    // per-workspace atomic counter. Practical bound today: "cap + N-1 within
    // the race window (~ms)"; cost impact a few extra credits per incident.
    const otherActiveScans = await AiTracker.countDocuments({
      workspaceId: tracker.workspaceId,
      _id: { $ne: tracker._id },
      scanStatus: { $in: ['pending', 'scanning'] },
    });
    if (otherActiveScans >= 2) {
      return res.status(429).json({ error: 'Too many scans running in this workspace. Please wait for a scan to finish.' });
    }

    // A monitor whose first scan never finished (lastScanAt null: it failed
    // or was interrupted) re-runs that FREE first scan, like setup's, instead
    // of a paid Refresh all. Every scan that finishes sets lastScanAt, so this
    // can only repeat while no scan has ever delivered.
    const firstScan = !tracker.lastScanAt;

    if (!firstScan) {
      // One Refresh all per hour, counted from the last refresh-all only
      // (refreshAllCooldownUntil; skipped in development).
      const cooldownUntil = await refreshAllCooldownUntil(tracker._id);
      if (cooldownUntil) {
        return res.status(429).json(refreshAllCooldownBody(cooldownUntil));
      }

      // Pre-check credit affordability so we can return 402 immediately.
      // Actual deduction happens inside executeScan (shared with cron path).
      // Count only the prompts that will actually run (active + unlocked).
      if (req.creditContext?.deductionEnabled) {
        const prompts = (await runPromptIdsOf(tracker._id)).length;
        // Phase 6: on-demand refresh-all = 5 × active prompts (Table 2),
        // matching executeScan's deduction.
        const estimatedCredits = Math.max(1, resolveCredits('trackerRefreshAll', { activePrompts: prompts }));
        const canPay = await creditService.canAfford(req.creditContext.orgId, estimatedCredits, req.user?.userId);
        if (!canPay) {
          return res.status(402).json({
            error: 'Insufficient credits',
            code: 'INSUFFICIENT_CREDITS',
            estimatedCredits,
          });
        }
      }
    }

    // Set to pending — executeScan atomically claims it to prevent double-execution
    await AiTracker.findByIdAndUpdate(tracker._id, {
      // Fix round (VERIFY-3 #7): the previous run's progress is cleared, so a
      // poll before executeScan claims the monitor never reads "5 of 5".
      // UX audit H6: and this run's is preset ("0 of 5 prompts", all Queued).
      $set: { scanStatus: 'pending', scanProgress: 0, scanError: null, scanScope: 'all', scanPromptId: null, ...queuedScanProgress(await runPromptIdsOf(tracker._id)) },
    });

    // executeScan handles its own errors via Phase H; the .catch here only
    // catches a synchronous throw before the first await (essentially never).
    const scanOptions = firstScan
      ? { force: true, bill: false, trigger: 'manual' }
      : { force: true, bill: req.creditContext?.deductionEnabled !== false, trigger: 'refresh_all' };
    executeScan(tracker._id, req.user?.userId, scanOptions).catch((err) => {
      console.error('[ai-tracker-scan] manual scan kickoff failed:', err.message);
    });

    res.json({ scanStatus: 'pending', ...(firstScan ? { firstScan: true } : {}) });
  } catch (err) {
    console.error('triggerScan error:', err.message);
    res.status(500).json({ error: 'Failed to trigger scan' });
  }
};

// ─── POST /:workspaceNumber/ai-tracker[/monitors/:monitorId]/prompts/:promptId/refresh ───
//
// Phase 8 — on-demand SINGLE-prompt refresh (Editor+, 5 credits flat via
// trackerRefreshSingle). Distinct from refresh-all (triggerScan, Admin+, 5×n).
// Re-runs one prompt across the monitor's engines; deduct/settle happens inside
// executeScan (shared credit machinery). Async like triggerScan — client polls
// scan status.
const refreshPrompt = async (req, res) => {
  try {
    const workspace = req.workspace;
    const { promptId } = req.params;

    const prompt = await AiTrackerPrompt.findById(promptId);
    if (!prompt) {
      return res.status(404).json({ error: 'Prompt not found' });
    }
    // Resolve the owning tracker and verify it lives in THIS workspace (the
    // promptId is user-supplied — never trust it to be in-scope).
    const tracker = await AiTracker.findById(prompt.trackerId);
    if (!tracker || tracker.workspaceId.toString() !== workspace._id.toString()) {
      return res.status(404).json({ error: 'Prompt not found' });
    }
    // If a monitorId is in the path, it must match the prompt's tracker.
    if (req.params.monitorId && req.params.monitorId !== tracker._id.toString()) {
      return res.status(404).json({ error: 'Prompt not found' });
    }
    // Can't refresh a locked (downgrade) or inactive prompt.
    if (prompt.locked) {
      return res.status(403).json({ error: 'This prompt is locked. Upgrade to scan it again.' });
    }
    if (prompt.active === false) {
      return res.status(400).json({ error: 'This prompt is paused. Resume it before you scan it.' });
    }

    await recoverStuckScans(tracker.workspaceId);

    if (tracker.scanStatus === 'pending' || tracker.scanStatus === 'scanning') {
      return res.status(409).json({ error: 'A scan is already in progress' });
    }

    // Pre-check affordability so we can 402 immediately (actual deduction is in
    // executeScan). Single refresh is a flat 5 credits (one prompt).
    if (req.creditContext?.deductionEnabled) {
      const estimatedCredits = resolveCredits('trackerRefreshSingle');
      const canPay = await creditService.canAfford(req.creditContext.orgId, estimatedCredits, req.user?.userId);
      if (!canPay) {
        return res.status(402).json({ error: 'Insufficient credits', code: 'INSUFFICIENT_CREDITS', estimatedCredits });
      }
    }

    // QA retest 2 (N22): the run covers one prompt; the UI keeps the
    // dashboard and shows the refresh on that prompt only.
    await AiTracker.findByIdAndUpdate(tracker._id, {
      // Fix round (VERIFY-3 #7): see triggerScan.
      $set: { scanStatus: 'pending', scanProgress: 0, scanError: null, scanScope: 'single', scanPromptId: prompt._id, ...queuedScanProgress([prompt._id]) },
    });

    executeScan(tracker._id, req.user?.userId, {
      force: true,
      promptIds: [prompt._id.toString()],
      costAction: 'trackerRefreshSingle',
      bill: req.creditContext?.deductionEnabled !== false,
      trigger: 'single',
    }).catch((err) => {
      console.error('[ai-tracker-scan] single-prompt refresh kickoff failed:', err.message);
    });

    res.json({ scanStatus: 'pending', refreshing: prompt._id.toString() });
  } catch (err) {
    console.error('refreshPrompt error:', err.message);
    res.status(500).json({ error: 'Failed to scan this prompt' });
  }
};

// ─── POST /:workspaceNumber/ai-tracker[/monitors/:monitorId]/scan/retry-failed ───
//
// v3 (M6): a FREE retry of the failed (prompt, engine) checks of the latest
// full scan (no credit middleware, nothing charged; the vendor costs are
// recorded in the cost ledger as for any scan). At most FAILED_RETRY_MAX per
// scan (counted on the scan). 409 while a scan runs, 400 when nothing failed
// or the retries are used. 202 { ok, retrying }: it runs in the background
// (executeRetryFailed) and the client follows it with the scan status poll.

/** The newest ready full scan of a monitor (answers left out), or null. */
async function latestFullScanOf(trackerId) {
  return AiTrackerScan.findOne({ trackerId, status: 'ready', ...FULL_SCAN })
    .sort({ completedAt: -1 }).select(SCAN_WITHOUT_ANSWERS).lean();
}

/** The failed checks of the latest full scan, as the dashboard lists them. */
async function retryableFailedChecks(tracker) {
  const scan = await latestFullScanOf(tracker._id);
  if (!scan) return { scan: null, items: [] };
  const newer = await AiTrackerScan.find({ trackerId: tracker._id, status: 'ready', completedAt: { $gt: scan.completedAt } })
    .select('completedAt results.promptId results.platforms.platformId results.platforms.error results.platforms.noAnswer results.platforms.carried')
    .lean();
  // The run's prompts (active, unlocked), with their own engine lists and
  // current text (review: an engine turned off for one prompt is no failure).
  const prompts = await AiTrackerPrompt.find({ trackerId: tracker._id, active: { $ne: false }, locked: { $ne: true } })
    .select('_id prompt models').lean();
  const activeIds = new Set(prompts.map((p) => String(p._id)));
  const { items } = failedChecksOfScan(scan, newer, { activeIds, prompts, engines: computeAvailablePlatformIds(tracker) });
  return { scan, items };
}

/**
 * Pure. The scan grid of a queued retry: every row of the scan (its active
 * prompts, in result order) with each engine's stored checks, the retried
 * ones queued. Returns { promptIds, platformStatuses }.
 */
function queuedRetryProgress(scan, items, engines, activeIds) {
  const rows = (scan?.results || []).filter((r) => r && r.promptId != null && (!activeIds || activeIds.has(String(r.promptId))));
  const promptIds = rows.map((r) => r.promptId);
  const retry = new Set((items || []).map((x) => `${x.engine}|${x.promptId}`));
  const platformStatuses = (engines || []).map((engine) => {
    let cells = '';
    let waiting = false;
    for (const r of rows) {
      const pid = String(r.promptId);
      const p = (r.platforms || []).find((x) => x && x.platformId === engine);
      if (retry.has(`${engine}|${pid}`)) { cells += 'q'; waiting = true; } else if (!p) cells += 's';
      else cells += p.error ? 'f' : p.noAnswer ? 'n' : 'd';
    }
    return { platformId: engine, status: waiting ? 'queued' : 'completed', completed: 0, cells };
  });
  return { promptIds, platformStatuses };
}

const retryFailedChecks = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;

    await recoverStuckScans(tracker.workspaceId);
    if (tracker.scanStatus === 'pending' || tracker.scanStatus === 'scanning') {
      return res.status(409).json({ error: 'A scan is already in progress' });
    }

    const { scan, items } = await retryableFailedChecks(tracker);
    if (!scan || items.length === 0) {
      return res.status(400).json({ error: 'No failed checks to retry.', code: 'NOTHING_TO_RETRY' });
    }
    if ((Number.isFinite(scan.failedRetries) ? scan.failedRetries : 0) >= FAILED_RETRY_MAX) {
      return res.status(400).json({ error: 'The free retries for this scan are used. The next scan checks these again.', code: 'RETRIES_USED' });
    }

    // Claim the monitor (the same lock every scan takes), then one retry of
    // this scan; a refused reservation gives the lock back as it was.
    const engines = computeAvailablePlatformIds(tracker);
    const activeIds = new Set((await runPromptIdsOf(tracker._id)).map(String));
    const queued = queuedRetryProgress(scan, items, engines, activeIds);
    const claimed = await AiTracker.findOneAndUpdate(
      { _id: tracker._id, scanStatus: { $nin: ['pending', 'scanning'] } },
      {
        $set: {
          scanStatus: 'pending', scanProgress: 0, scanError: null, scanScope: 'all', scanPromptId: null,
          scanPromptsDone: 0, scanPromptsTotal: queued.promptIds.length, scanStartedAt: new Date(),
          scanPromptIds: queued.promptIds, platformStatuses: queued.platformStatuses,
        },
        $unset: { scanEtaAt: 1 },
      },
      { new: true },
    );
    if (!claimed) return res.status(409).json({ error: 'A scan is already in progress' });
    const reserved = await AiTrackerScan.findOneAndUpdate(
      { _id: scan._id, $or: [{ failedRetries: { $exists: false } }, { failedRetries: null }, { failedRetries: { $lt: FAILED_RETRY_MAX } }] },
      { $inc: { failedRetries: 1 } },
      { new: true },
    );
    if (!reserved) {
      await AiTracker.updateOne(
        { _id: tracker._id, scanStatus: 'pending' },
        { $set: { scanStatus: tracker.scanStatus || 'ready', scanError: tracker.scanError || null, scanProgress: tracker.scanProgress ?? 0, platformStatuses: [], scanPromptIds: [], scanPromptsTotal: null, scanPromptsDone: null, scanStartedAt: null } },
      );
      return res.status(400).json({ error: 'The free retries for this scan are used. The next scan checks these again.', code: 'RETRIES_USED' });
    }

    executeRetryFailed(tracker._id, req.user?.userId || null, { scanId: scan._id, pairs: items }).catch((err) => {
      console.error('[ai-tracker-scan] failed-check retry kickoff failed:', err.message);
    });

    res.status(202).json({
      ok: true,
      retrying: items.length,
      retriesLeft: Math.max(0, FAILED_RETRY_MAX - (reserved.failedRetries || 0)),
      scanStatus: 'pending',
    });
  } catch (err) {
    console.error('retryFailedChecks error:', err.message);
    res.status(500).json({ error: 'Failed to retry the failed checks' });
  }
};

/**
 * v3 (M6): the background run of a free retry. Claims the monitor (pending
 * to scanning, as executeScan does), asks the failed checks again
 * (aiTrackerScanEngine.runRetryChecks: the scan's own search, analyzer and
 * cost rows), merges the answers into the scan they belong to and
 * recomputes what a scan's end does: the competitor picture, the engine set
 * and the recorded headline numbers (recordFullScanMetrics). Charges
 * nothing; no new history entry; "Last scan" does not move. A retry that
 * never started asking (another run took the monitor, the scan is gone)
 * gives its retry back; once checks were asked (vendor cost spent) it stays
 * used, even when the run then throws (review: it was given back on any
 * throw before the merge, so a run that failed late was free to repeat).
 * Never throws.
 */
async function executeRetryFailed(trackerId, userId, { scanId, pairs }) {
  let claimed = null;
  let started = false;
  try {
    claimed = await AiTracker.findOneAndUpdate(
      { _id: trackerId, scanStatus: 'pending' },
      // currentScanId is the scan being completed, so Scan History and "What
      // changed" never show a second, running scan (scanStillRunning).
      { $set: { scanStatus: 'scanning', currentScanId: scanId } },
      { new: true },
    );
    if (!claimed) {
      // Another run took the monitor first (a scheduled scan in the moment
      // between the click and this claim): this retry never ran, so it is
      // given back.
      await AiTrackerScan.updateOne({ _id: scanId, failedRetries: { $gt: 0 } }, { $inc: { failedRetries: -1 } }).catch(() => {});
      return;
    }
    const tracker = claimed;
    const scan = await AiTrackerScan.findById(scanId).lean();
    if (!scan || scan.status !== 'ready') throw new Error('the scan to retry is gone');

    // The grid rows (scan order), re-read: a prompt paused or locked since
    // the click is not asked.
    const rowIds = (tracker.scanPromptIds || []).map(String);
    const docs = await AiTrackerPrompt.find({ _id: { $in: rowIds }, trackerId, active: { $ne: false }, locked: { $ne: true } }).lean();
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    const prompts = rowIds.map((id) => byId.get(id)).filter(Boolean);
    // Review: nor an engine turned off since the click, for the monitor or
    // for that prompt (runScan would skip it and the retry was used up for
    // nothing). Nothing left to ask: the retry never starts (given back).
    const enginesOn = new Set(computeAvailablePlatformIds(tracker));
    const asked = (pairs || []).filter((x) => x && byId.has(String(x.promptId)) && enginesOn.has(x.engine)
      && promptRunsEngine(byId.get(String(x.promptId)), x.engine));
    if (asked.length === 0) throw new Error('no failed check is left to ask');
    const promptsTotal = prompts.length;
    if (prompts.length !== rowIds.length) {
      await AiTracker.findByIdAndUpdate(trackerId, { $set: { scanPromptIds: prompts.map((p) => p._id), scanPromptsTotal: promptsTotal } });
    }

    let orgId = null;
    let tier = '';
    let workspaceNumber = null;
    let tierConfig = null;
    try {
      const ws = await Workspace.findById(tracker.workspaceId);
      orgId = ws?.organizationId?.toString() || null;
      workspaceNumber = ws?.workspaceNumber ?? null;
      if (orgId) {
        const t = await tierService.getOrgTierConfig(orgId);
        tier = t?.tier || '';
        tierConfig = t?.config || null;
      }
    } catch { /* best-effort: the cost rows go without the tier */ }
    // Lead (v3 review): the per-tier engine cap applies to a retry as it does
    // to a scan (executeScan step 2b): after a downgrade, engines over the cap
    // are not asked. Nothing left to ask: the retry never starts (given back).
    if (tierConfig && Array.isArray(tracker.defaultModels) && tracker.defaultModels.length > 0) {
      const allowed = new Set(clampEnginesToTier(tracker.defaultModels, tierConfig.maxAiTrackerPlatforms));
      for (let i = asked.length - 1; i >= 0; i--) if (!allowed.has(asked[i].engine)) asked.splice(i, 1);
      if (asked.length === 0) throw new Error('no failed check is left to ask');
    }
    const costCtx = {
      organizationId: orgId,
      workspaceId: tracker.workspaceId,
      userId,
      tier,
      trackerId: String(trackerId),
      // The vendor cost of the retry belongs to the scan it completes.
      runId: String(scanId),
      trigger: 'retry_failed',
      promptId: null,
      promptCount: promptsTotal,
      platformCount: tracker.defaultModels?.length || 0,
    };

    let lastEtaAt = null;
    const { runRetryChecks } = require('../services/aiTrackerScanEngine');
    // From here checks are asked (vendor cost): the retry stays used.
    started = true;
    const run = await runRetryChecks(tracker, prompts, asked, async (progress, platformStatuses, askedStatuses) => {
      const etaAt = scanProgressSvc.nextEtaAt(askedStatuses || platformStatuses, promptsTotal, Date.now(), lastEtaAt);
      lastEtaAt = etaAt;
      await AiTracker.findByIdAndUpdate(trackerId, {
        $set: {
          scanProgress: progress,
          platformStatuses,
          scanPromptsDone: AiTracker.promptsDoneOfStatuses(platformStatuses, promptsTotal) ?? promptsDoneOf(progress, promptsTotal),
        },
        $min: { scanEtaAt: new Date(etaAt) },
      });
    }, costCtx, { priorResults: scan.results || [] });

    // The monitor was deleted meanwhile: nothing to write to.
    if (!(await AiTracker.exists({ _id: trackerId }))) return;

    // Review pass (issue 6): the engine set of the scan's view as of the scan
    // (executeScan step 8), with the recovered answers. The scan's own
    // results alone would undo it for a scheduled scan that asked only its
    // due prompts.
    const viewPrompts = await AiTrackerPrompt.find({ trackerId, active: { $ne: false }, locked: { $ne: true } })
      .select('_id lastScannedAt').lean();
    const scanEngines = await viewEngineSetOf(trackerId, {
      results: run.results, activePrompts: viewPrompts, scanId, asOf: scan.completedAt || null,
    });
    const now = new Date();
    await AiTrackerScan.updateOne({ _id: scanId }, {
      $set: {
        results: run.results,
        competitorResults: run.competitorResults,
        detectedBrands: run.detectedBrands || [],
        engines: scanEngines,
        lastRetryAt: now,
        lastRetry: { asked: run.retried.length, recovered: run.recovered },
      },
    });
    // Tracker 2.0 per-engine state of each recovered check: answered by this
    // scan (the carry source), no failed-ask strike. The schedule anchor is
    // left as the scan left it (due: none).
    try {
      const recovered = new Map();
      for (const x of run.retried) {
        if (!x.ok) continue;
        if (!recovered.has(x.promptId)) recovered.set(x.promptId, []);
        recovered.get(x.promptId).push(x.engine);
      }
      const resultOf = new Map(run.results.map((r) => [String(r.promptId), r]));
      const ops = [];
      for (const p of prompts) {
        const engines = recovered.get(String(p._id));
        if (!engines) continue;
        const set = trackerCadence.engineStateWrites(p, resultOf.get(String(p._id)), { ask: engines, due: [], carry: [] }, {
          scanId, scanStart: scan.startedAt ? new Date(scan.startedAt) : now, now,
        });
        if (Object.keys(set).length > 0) ops.push({ updateOne: { filter: { _id: p._id }, update: { $set: set } } });
      }
      if (ops.length > 0) await AiTrackerPrompt.bulkWrite(ops, { ordered: false });
    } catch (err) {
      console.error(`[ai-tracker-scan] retry engine state write failed for tracker ${trackerId}:`, err.message);
    }
    // The stored headline numbers (Scan History, charts, monitor card) of
    // this scan, while it is still the newest full scan.
    await recordFullScanMetrics(tracker, scanId, { summary: false });

    await AiTracker.findByIdAndUpdate(trackerId, {
      $set: {
        scanStatus: 'ready', scanProgress: 100, scanError: null, currentScanId: null,
        scanScope: 'all', scanPromptId: null,
        platformStatuses: (run.availablePlatformIds || []).map((pid) => ({ platformId: pid, status: 'completed' })),
      },
    });
    console.log(
      `[ai-tracker-scan] RETRY COMPLETE tracker=${trackerId} scanId=${scanId} asked=${run.retried.length} ` +
      `recovered=${run.recovered} errors=${run.telemetry?.errorCount ?? 0} credits=0`,
    );
    // Review: no "All 0 failed checks now have answers" when the engine could
    // not be asked after all (its key gone from this server).
    if (userId && run.retried.length > 0) {
      const n = run.retried.length;
      void notificationService.emit({
        userId,
        type: 'tracker.scan_ready',
        title: 'Failed checks retried',
        body: run.recovered === n
          ? `${n === 1 ? 'The failed check now has an answer' : `All ${n} failed checks now have answers`}. Nothing was charged.`
          : `${run.recovered} of ${n} failed check${n === 1 ? '' : 's'} now ${run.recovered === 1 ? 'has an answer' : 'have answers'}. Nothing was charged.`,
        link: scanReadyLink({ workspaceNumber, trackerId, trigger: 'manual', nothingDelivered: false, singlePromptId: null }),
      });
    }
  } catch (err) {
    console.error(`[ai-tracker-scan] failed-check retry failed for tracker ${trackerId}:`, err.message);
    // A retry that never asked a check is given back; one that did stays
    // used (its vendor cost is spent). The monitor goes back to ready with
    // its results as they were (no failure banner: the scan itself is fine).
    if (!started && scanId) {
      await AiTrackerScan.updateOne({ _id: scanId, failedRetries: { $gt: 0 } }, { $inc: { failedRetries: -1 } }).catch(() => {});
    }
    if (claimed) {
      await AiTracker.updateOne(
        { _id: trackerId, scanStatus: 'scanning', currentScanId: scanId },
        { $set: { scanStatus: 'ready', scanProgress: 100, scanError: null, currentScanId: null, scanScope: 'all', scanPromptId: null, platformStatuses: [] } },
      ).catch(() => {});
    }
  }
}

// ─── POST /:workspaceNumber/ai-tracker/prompts ───────────────────────────

const addPrompt = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveTracker(workspace, res);
    if (!tracker) return;

    const { prompt, models, frequency } = req.body;
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Prompt is required' });
    }
    if (prompt.trim().length > 500) {
      return res.status(400).json({ error: 'Prompt must be 500 characters or fewer' });
    }

    // Sanitize models to only valid platform IDs. An explicit list with no
    // valid engine is refused (gate C L-3: it was stored as all four engines,
    // the schema default); leaving `models` out still means the defaults.
    // Google surfaces: the 6 engine ids. A prompt's list only filters the
    // monitor's engines at scan time, so the tier cap on the monitor's
    // engines (defaultModels, clampEnginesToTier) still bounds what runs.
    const VALID_PLATFORMS = PLATFORM_IDS;
    const sanitizedModels = Array.isArray(models)
      ? models.filter((m) => VALID_PLATFORMS.includes(m))
      : undefined;
    if (sanitizedModels && sanitizedModels.length === 0) {
      return res.status(400).json({ error: 'Pick at least one AI engine for this prompt.', code: 'NO_ENGINES' });
    }

    if (frequency && !VALID_FREQUENCIES.includes(frequency)) {
      return res.status(400).json({ error: `Invalid frequency. Must be one of: ${VALID_FREQUENCIES.join(', ')}` });
    }
    if (frequency === 'Daily' && !(await isDailyFrequencyAllowed(workspace))) {
      return res.status(403).json({ error: 'Daily checks need the Pro or Agency plan.', code: 'DAILY_NOT_ON_PLAN' });
    }

    // Check duplicate — block if prompt already exists (active or inactive)
    const existing = await AiTrackerPrompt.findOne({
      trackerId: tracker._id,
      prompt: prompt.trim(),
    });
    if (existing) {
      return res.status(409).json({ error: 'This prompt is already being tracked' });
    }

    // F5-04: cache the tier config once instead of looking it up twice (cap
    // check + createdOnPlan derivation). Both call sites previously hit
    // tierService independently on the addPrompt hot path.
    let tierInfo = null;
    if (workspace.organizationId) {
      tierInfo = await tierService.getOrgTierConfig(workspace.organizationId);
    }

    // F4-15: enforce per-monitor prompt cap. Previously, executeScan did
    // `.limit(500)` which silently truncated the back half of any tracker
    // that exceeded 500 active+unlocked prompts. Reject at create time so the
    // user knows their cap rather than discovering missing scan data later.
    if (tierInfo) {
      const { config, tier } = tierInfo;
      const cap = config?.maxAiTrackerPromptsPerMonitor;
      if (cap != null) {
        const active = await AiTrackerPrompt.countDocuments({
          trackerId: tracker._id,
          active: { $ne: false },
          locked: { $ne: true },
        });
        if (active >= cap) {
          return res.status(429).json({
            error: `Your ${planLabel(tier)} plan allows up to ${cap} active prompts per monitor.`,
            code: 'PROMPT_CAP_REACHED',
            quota: { limit: cap, used: active, tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
          });
        }
      }
    }

    // F5-01: derive createdOnPlan from the middleware-validated
    // `req.tierQuota.isUserLevel` signal, NOT from the raw `req.body.quotaSource`.
    // Pre-fix the body was trusted, letting a paid user submit `quotaSource: 'free'`
    // on every prompt → all marked `createdOnPlan: 'free'` → downgradeService
    // (lines 243-246) skipped them on downgrade (filter requires
    // `createdOnPlan: 'paid'`). Net effect: paid user kept every prompt active
    // after canceling. tierEnforcement middleware validates the claim and exposes
    // `isUserLevel: true` only after the validation passes.
    let createdOnPlan = 'free';
    if (req.tierQuota?.isUserLevel) {
      createdOnPlan = 'free';
    } else if (tierInfo) {
      createdOnPlan = tierInfo.tier === 'free' ? 'free' : 'paid';
    }

    // px/SPEC.md T1: count + create under the org's active-prompt pool lock.
    const capped = await promptCapacity.withCapacity(
      workspace.organizationId,
      promptCapacity.unitsOf(frequency || 'Weekly'),
      () => AiTrackerPrompt.create({
        trackerId: tracker._id,
        prompt: prompt.trim(),
        ...(sanitizedModels && sanitizedModels.length > 0 ? { models: sanitizedModels } : {}),
        ...(frequency ? { frequency } : {}),
        createdOnPlan,
      }),
      { tierInfo, req, action: 'aiTrackerPromptsCreated' },
    );
    if (!capped.ok) return res.status(capped.status).json(capped.body);
    const doc = capped.value;

    // Track prompt creation against tier quota
    if (req.tierQuota) {
      await tierService.incrementQuota(req.tierQuota);
    }

    // Scan the new prompt with the next scheduled (free) run.
    await scheduleNewPromptScan(tracker._id, tierInfo);

    res.status(201).json({ id: doc._id.toString(), prompt: doc.prompt });
  } catch (err) {
    // A concurrent add of the same text won the unique {trackerId, prompt}
    // index between the duplicate check and the create.
    if (err.code === 11000) {
      return res.status(409).json({ error: 'This prompt is already being tracked' });
    }
    console.error('addPrompt error:', err.message);
    res.status(500).json({ error: 'Failed to add prompt' });
  }
};

// ─── DELETE /:workspaceNumber/ai-tracker/prompts/:promptId ───────────────

const removePrompt = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveTracker(workspace, res);
    if (!tracker) return;

    const { promptId } = req.params;
    if (!isValidObjectId(promptId)) return res.status(400).json({ error: 'Invalid prompt ID' });

    const deleted = await AiTrackerPrompt.findOneAndDelete({
      _id: promptId,
      trackerId: tracker._id,
    });

    if (!deleted) {
      return res.status(404).json({ error: 'Prompt not found' });
    }
    await dropActionStates(tracker._id, [promptId]);

    res.json({ success: true });
  } catch (err) {
    console.error('removePrompt error:', err.message);
    res.status(500).json({ error: 'Failed to remove prompt' });
  }
};

// ─── PUT /:workspaceNumber/ai-tracker/prompts/:promptId ──────────────────

const updatePrompt = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveTracker(workspace, res);
    if (!tracker) return;

    const { promptId } = req.params;
    if (!isValidObjectId(promptId)) return res.status(400).json({ error: 'Invalid prompt ID' });

    const { models, frequency, active } = req.body;

    // Google surfaces: the 6 engine ids. A prompt's list only filters the
    // monitor's engines at scan time, so the tier cap on the monitor's
    // engines (defaultModels, clampEnginesToTier) still bounds what runs.
    const VALID_PLATFORMS = PLATFORM_IDS;
    const update = {};
    if (Array.isArray(models)) {
      const kept = models.filter((m) => VALID_PLATFORMS.includes(m));
      // An empty list means "every engine" to the scan engine, so turning all
      // engines off would have scanned on all four (NO_ENGINES). UX pass
      // (H5): a list of only engines the monitor does not scan is refused
      // too (NO_TRACKED_ENGINES): the prompt would stay Active and get no
      // answers.
      const enginesErr = promptRules.trackedEnginesError(kept, tracker.defaultModels);
      if (enginesErr) return res.status(400).json(enginesErr);
      update.models = kept;
    }
    if (frequency !== undefined) {
      if (!VALID_FREQUENCIES.includes(frequency)) {
        return res.status(400).json({ error: `Invalid frequency. Must be one of: ${VALID_FREQUENCIES.join(', ')}` });
      }
      if (frequency === 'Daily' && !(await isDailyFrequencyAllowed(workspace))) {
        return res.status(403).json({ error: 'Daily checks need the Pro or Agency plan.', code: 'DAILY_NOT_ON_PLAN' });
      }
      update.frequency = frequency;
    }
    // F5-06: validate `active` is strictly boolean. Pre-fix accepted any value
    // (object, array, number) which Mongoose strict mode would error on or
    // silently coerce — depending on schema config. Explicit reject is cleaner.
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        return res.status(400).json({ error: '`active` must be a boolean' });
      }
      update.active = active;
    }

    // See updateMonitorPrompt for the prompt-immutable rationale + form-fill tolerance.
    if (Object.keys(update).length === 0) {
      if (req.body.prompt !== undefined) {
        return res.status(400).json({
          error: 'Prompt text cannot be edited after creation. Delete this prompt and add a new one with the corrected text.',
          code: 'PROMPT_TEXT_IMMUTABLE',
        });
      }
      return res.status(400).json({ error: 'No fields to update' });
    }

    // F5-02: when reactivating an inactive prompt, re-run the per-monitor cap
    // check. Pre-fix the cycle "create N active → deactivate all → create N
    // more → reactivate the originals" silently bypassed the cap. We load the
    // doc first to know its current `active` state.
    // A prompt locked by a downgrade cannot be changed or resumed here (the
    // UI shows no controls for it; refresh and bulk-update refuse it too).
    const target = await AiTrackerPrompt.findOne({ _id: promptId, trackerId: tracker._id }).select('locked').lean();
    if (!target) return res.status(404).json({ error: 'Prompt not found' });
    if (target.locked) {
      return res.status(403).json({ error: 'This prompt is locked. Upgrade to re-enable it.', locked: true });
    }

    let resumedTierInfo = null; // set when this call resumes a paused prompt
    if (active === true && workspace.organizationId) {
      const existing = await AiTrackerPrompt.findOne({ _id: promptId, trackerId: tracker._id }).select('active locked').lean();
      if (existing && existing.active === false) {
        resumedTierInfo = await tierService.getOrgTierConfig(workspace.organizationId);
        const { config, tier } = resumedTierInfo;
        const cap = config?.maxAiTrackerPromptsPerMonitor;
        if (cap != null) {
          const activeCount = await AiTrackerPrompt.countDocuments({
            trackerId: tracker._id,
            active: { $ne: false },
            locked: { $ne: true },
          });
          if (activeCount >= cap) {
            return res.status(429).json({
              error: `Your ${planLabel(tier)} plan allows up to ${cap} active prompts per monitor.`,
              code: 'PROMPT_CAP_REACHED',
              quota: { limit: cap, used: activeCount, tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
            });
          }
        }
      }
    }

    // px/SPEC.md T1: resume / cadence increase checked against the org's
    // active-prompt pool, read and written under its lock.
    const applied = await applyCappedPromptUpdate(req, workspace, tracker, promptId, update, resumedTierInfo);
    if (applied.denied) return res.status(applied.denied.status).json(applied.denied.body);
    const doc = applied.doc;

    if (!doc) {
      return res.status(404).json({ error: 'Prompt not found' });
    }

    // A resumed prompt is scanned with the next scheduled (free) run.
    if (resumedTierInfo && doc.active !== false && !doc.locked) {
      await scheduleNewPromptScan(tracker._id, resumedTierInfo);
    }

    // If frequency changed to a shorter interval, pull nextScanAt forward on the tracker.
    //
    // F5-03: pre-fix this was a read-then-write race — `tracker.nextScanAt` was
    // captured at request entry, so a concurrent update setting nextScanAt to an
    // EARLIER value could be silently pushed back by our $set. Now the filter
    // requires nextScanAt to be null/missing OR strictly greater than our value
    // before the $set fires, so we never extend a sooner schedule.
    if (frequency !== undefined) {
      const FREQ_DAYS = { 'Daily': 1, 'Weekly': 7, 'Bi-weekly': 14, 'Monthly': 30 };
      const freqDays = FREQ_DAYS[frequency];
      const baseTime = doc.lastScannedAt ? doc.lastScannedAt.getTime() : Date.now();
      // Tracker 2.0 (T4): or the prompt's earliest due engine, when sooner.
      const promptNextDue = earlierDate(new Date(baseTime + freqDays * 24 * 60 * 60 * 1000), tracker2Cadence(tracker, { scanStart: new Date() }).nextDueAt(doc));
      await AiTracker.findOneAndUpdate(
        {
          _id: tracker._id,
          $or: [
            { nextScanAt: null },
            { nextScanAt: { $exists: false } },
            { nextScanAt: { $gt: promptNextDue } },
          ],
        },
        { $set: { nextScanAt: promptNextDue } }
      );
    }

    res.json({
      id: doc._id.toString(),
      prompt: doc.prompt,
      models: doc.models,
      frequency: doc.frequency,
      active: doc.active,
      pausedBy: doc.pausedBy || null,
    });
  } catch (err) {
    console.error('updatePrompt error:', err.message);
    res.status(500).json({ error: 'Failed to update prompt' });
  }
};

// ─── POST /:workspaceNumber/ai-tracker/prompts/bulk-delete ───────────────

const bulkDeletePrompts = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveTracker(workspace, res);
    if (!tracker) return;

    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids array is required' });
    }
    if (ids.length > 500) {
      return res.status(400).json({ error: 'Cannot delete more than 500 prompts at once' });
    }
    if (!ids.every(isValidObjectId)) {
      return res.status(400).json({ error: 'All ids must be valid ObjectIds' });
    }

    const result = await AiTrackerPrompt.deleteMany({
      _id: { $in: ids },
      trackerId: tracker._id,
    });
    await dropActionStates(tracker._id, ids);

    res.json({ deleted: result.deletedCount });
  } catch (err) {
    console.error('bulkDeletePrompts error:', err.message);
    res.status(500).json({ error: 'Failed to delete prompts' });
  }
};

// ─── Competitors: POST/DELETE /:wn/ai-tracker[/monitors/:monitorId]/competitors… ─
// One implementation per action for both route families: the legacy routes
// resolve the workspace's monitor, the /monitors/:monitorId routes resolve
// that monitor (resolveRouteTracker). They were two copies of each handler.

const COMPETITOR_NAME_MAX = 100;
// Hidden (dismissed) names live on the monitor document: bounded so a
// client cannot grow it without limit.
const HIDDEN_COMPETITORS_MAX = 200;

function resolveRouteTracker(req, res) {
  return req.params.monitorId
    ? resolveMonitor(req, req.workspace, res)
    : resolveTracker(req.workspace, res);
}

// Trimmed competitor name from the body, or null after answering 400.
function readCompetitorName(req, res) {
  const { name } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Competitor name is required' });
    return null;
  }
  if (name.trim().length > COMPETITOR_NAME_MAX) {
    res.status(400).json({ error: `Competitor name must be ${COMPETITOR_NAME_MAX} characters or fewer` });
    return null;
  }
  return name.trim();
}

// Hidden names that are the same brand as `name`.
function hiddenMatches(tracker, name) {
  return (tracker.dismissedCompetitors || []).filter((h) => h === name || isSameBrand(h, name));
}

/**
 * Retest 3 (R13): is this name the monitor's own brand or domain?
 * "pipedrive", "Pipedrive CRM", "pipedrive.com", "https://www.pipedrive.com/en"
 * are all Pipedrive for a pipedrive.com monitor. A name that looks like a
 * domain or URL is compared by its brand label too.
 */
function isOwnBrandName(name, domain) {
  if (typeof name !== 'string' || !name.trim() || !domain) return false;
  const own = extractBrand(domain);
  if (!own) return false;
  const raw = name.trim();
  // A short label ("go" of go.com) must match whole: as a word it is part of
  // other brands' names ("Go High Level").
  if (own.length < 4) {
    if (normalizeBrandKey(raw) === normalizeBrandKey(own) || normalizeBrandKey(canonicalBrandName(raw)) === normalizeBrandKey(own)) return true;
  } else if (isSameBrand(raw, own) || isSameBrand(canonicalBrandName(raw), own)) {
    return true;
  }
  // A domain or URL ("pipedrive.com", "www.pipedrive.com/blog").
  if (/^(https?:\/\/)?[^\s/]+\.[a-z]{2,}([/:?#].*)?$/i.test(raw)) {
    const label = extractBrand(raw);
    if (label && label.toLowerCase() === own.toLowerCase()) return true;
  }
  return false;
}

// POST …/competitors {name}: track a competitor. Tracking a brand the user
// had hidden shows it again. Tracking costs nothing.
// Retest 3 (R13/R14): the own brand or domain is refused (400 OWN_BRAND; it
// was accepted and showed as a second "You" row), and so is a second spelling
// of a brand already tracked (409 ALREADY_TRACKED; "salesflare" was accepted
// next to "Salesflare": only the exact name was unique).
const addCompetitor = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;
    const name = readCompetitorName(req, res);
    if (!name) return;

    if (isOwnBrandName(name, tracker.domain)) {
      // The own row's name, as the dashboard shows it ("Pipedrive").
      const latest = await AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready' })
        .sort({ completedAt: -1 }).select('results.platforms.brandRanking results.platforms.error').lean();
      const display = brandDisplayName(latest?.results || [], tracker.domain);
      return res.status(400).json({
        error: `${name} is your own brand. It already shows as ${display} (you).`,
        code: 'OWN_BRAND',
      });
    }
    const tracked = await AiTrackerCompetitor.find({ trackerId: tracker._id }).select('name').lean();
    const same = tracked.find((c) => typeof c.name === 'string'
      && (c.name.toLowerCase() === name.toLowerCase() || isSameBrand(c.name, name) || isSameBrand(canonicalBrandName(c.name), canonicalBrandName(name))));
    if (same) {
      return res.status(409).json({ error: `${same.name} is already pinned.`, code: 'ALREADY_TRACKED' });
    }

    const doc = await AiTrackerCompetitor.create({ trackerId: tracker._id, name, isOwn: false });
    const unhide = hiddenMatches(tracker, name);
    if (unhide.length > 0) {
      await AiTracker.updateOne({ _id: tracker._id }, { $pull: { dismissedCompetitors: { $in: unhide } } });
    }
    res.status(201).json({ id: doc._id.toString(), name: doc.name });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: `${(req.body?.name || 'This competitor').toString().trim().slice(0, COMPETITOR_NAME_MAX)} is already pinned.`, code: 'ALREADY_TRACKED' });
    }
    console.error('addCompetitor error:', err.message);
    res.status(500).json({ error: 'Failed to add competitor' });
  }
};

// DELETE …/competitors/:competitorId: stop tracking. The brand stays in the
// table while scans keep finding it.
const removeCompetitor = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;

    const { competitorId } = req.params;
    if (!isValidObjectId(competitorId)) return res.status(400).json({ error: 'Invalid competitor ID' });

    const deleted = await AiTrackerCompetitor.findOneAndDelete({ _id: competitorId, trackerId: tracker._id });
    if (!deleted) {
      return res.status(404).json({ error: 'Competitor not found' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('removeCompetitor error:', err.message);
    res.status(500).json({ error: 'Failed to remove competitor' });
  }
};

// POST …/competitors/dismiss {name}: hide a detected brand ("not a
// competitor"). It leaves the competitor table, share of voice and per-prompt
// attribution (buildEffectiveScan) until shown again.
const dismissSuggestedCompetitor = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;
    const name = readCompetitorName(req, res);
    if (!name) return;

    // Hiding means "not a competitor": stop tracking the same brand too, or
    // it would stay in the table as a tracked row while listed as hidden.
    const tracked = await AiTrackerCompetitor.find({ trackerId: tracker._id }).select('_id name').lean();
    const untrack = tracked.filter((c) => isSameBrand(c.name || '', name)).map((c) => c._id);
    if (untrack.length > 0) await AiTrackerCompetitor.deleteMany({ _id: { $in: untrack }, trackerId: tracker._id });

    if (hiddenMatches(tracker, name).length > 0) return res.json({ success: true });
    // Atomic cap: only add while the list is under HIDDEN_COMPETITORS_MAX.
    const result = await AiTracker.updateOne(
      { _id: tracker._id, [`dismissedCompetitors.${HIDDEN_COMPETITORS_MAX - 1}`]: { $exists: false } },
      { $addToSet: { dismissedCompetitors: name } },
    );
    if (result.matchedCount === 0) {
      return res.status(400).json({
        error: `You can hide up to ${HIDDEN_COMPETITORS_MAX} competitors. Show one again before hiding another.`,
        code: 'HIDDEN_COMPETITORS_LIMIT',
      });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('dismissSuggestedCompetitor error:', err.message);
    res.status(500).json({ error: 'Failed to dismiss competitor' });
  }
};

// POST …/competitors/undismiss {name}: show a hidden brand again (there was
// no way back from a dismiss before). Removes every hidden entry that is the
// same brand. Idempotent.
const restoreSuggestedCompetitor = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;
    const { name } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim() || name.length > 500) {
      return res.status(400).json({ error: 'Competitor name is required' });
    }
    const restore = hiddenMatches(tracker, name.trim());
    if (restore.length > 0) {
      await AiTracker.updateOne({ _id: tracker._id }, { $pull: { dismissedCompetitors: { $in: restore } } });
    }
    res.json({ success: true, restored: restore.length });
  } catch (err) {
    console.error('restoreSuggestedCompetitor error:', err.message);
    res.status(500).json({ error: 'Failed to show competitor' });
  }
};

// ─── Action item states (UX audit H7, D28) ─────────────────────────────────

const ACTION_STATUSES = ['done', 'dismissed', 'started'];

/** Deleted prompts take their action item states with them (best effort:
 *  a leftover state is never shown, its prompt is gone). */
async function dropActionStates(trackerId, promptIds) {
  try {
    await AiTrackerActionState.deleteMany({ trackerId, promptId: { $in: promptIds } });
  } catch (err) {
    console.error('[ai-tracker] failed to drop action item states:', err.message);
  }
}

/** A monitor's stored action item states, newest first ([] on a read error:
 *  the items then show as open, never fail the dashboard). */
async function loadActionStates(trackerId) {
  try {
    return await AiTrackerActionState.find({ trackerId }).sort({ at: -1 }).limit(500).lean();
  } catch (err) {
    console.error('[ai-tracker] failed to load action item states:', err.message);
    return [];
  }
}

// POST …/action-items {key, status, title?, contentNumber?}: mark an action
// item done, dismiss it, record the draft it started, or reopen it
// (status null or 'open' removes the state). Stored per monitor in its own
// collection, so AiTracker.updatedAt (the "scan ran elsewhere" stamp) does
// not move. A prompt key must name a prompt of this monitor; a started
// draft must be this workspace's.
// ─── Test report v3 (UX #1, contract 1, lane E): answer corrections ───────
// POST .../prompts/:promptId/corrections (workspace and monitor paths)
// body { engine, kind: 'not_my_brand' | 'subject_only', scanId?, clear? }
// -> 200 { ok: true, corrections: [{ engine, kind, scanId, createdAt }] }.
// Without scanId the correction is for the answer the dashboard shows: the
// newest ready scan holding a measured answer of this prompt on that engine.
// Applied at read time (aiTrackerPromptRules.applyPromptCorrections) to the
// prompt score, monitor score, engine breakdown and KPIs of that scan.
async function correctionScanId(trackerId, promptId, engine) {
  const scans = await AiTrackerScan.find({ trackerId, status: 'ready', 'results.promptId': promptId })
    .sort({ completedAt: -1 }).limit(20)
    .select('_id results.promptId results.platforms.platformId results.platforms.error results.platforms.noAnswer results.platforms.carried')
    .lean();
  for (const s of scans) {
    const r = (s.results || []).find((x) => String(x.promptId) === String(promptId));
    const p = r && (r.platforms || []).find((x) => x && x.platformId === engine);
    if (p && isMeasured(p) && !p.carried) return String(s._id);
  }
  return null;
}

const setPromptCorrection = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;
    const { promptId } = req.params;
    if (!isValidObjectId(promptId)) return res.status(400).json({ error: 'Invalid prompt ID' });
    const body = req.body || {};
    const engine = typeof body.engine === 'string' ? body.engine.trim() : '';
    if (!PLATFORM_IDS.includes(engine)) return res.status(400).json({ error: 'Invalid engine' });
    const clear = body.clear === true;
    const kind = typeof body.kind === 'string' ? body.kind : null;
    if (!clear && !promptRules.CORRECTION_KINDS.includes(kind)) {
      return res.status(400).json({ error: 'Invalid correction' });
    }
    if (body.scanId != null && body.scanId !== '' && !isValidObjectId(String(body.scanId))) {
      return res.status(400).json({ error: 'Invalid scan ID' });
    }
    const prompt = await AiTrackerPrompt.findOne({ _id: promptId, trackerId: tracker._id }).select('_id corrections');
    if (!prompt) return res.status(404).json({ error: 'Prompt not found' });
    let scanId = body.scanId ? String(body.scanId) : null;
    if (scanId) {
      // Review fix (v3): the scan must be this monitor's AND hold this
      // prompt's answer from that engine (a correction of nothing was
      // stored). A carried copy is keyed on the scan that delivered it, the
      // key the read rule and the default use.
      const owned = await AiTrackerScan.findOne({ _id: scanId, trackerId: tracker._id })
        .select('_id results.promptId results.platforms.platformId results.platforms.error results.platforms.noAnswer results.platforms.carried results.platforms.carriedFrom')
        .lean();
      if (!owned) return res.status(404).json({ error: 'Scan not found' });
      const r = (owned.results || []).find((x) => String(x?.promptId) === String(prompt._id));
      const p = r && (r.platforms || []).find((x) => x && x.platformId === engine);
      if (p && isMeasured(p) && p.carried && p.carriedFrom?.scanId) scanId = String(p.carriedFrom.scanId);
      else if (!clear && !(p && isMeasured(p))) {
        return res.status(400).json({ error: 'There is no answer from this engine to correct in that scan.' });
      }
    } else {
      scanId = await correctionScanId(tracker._id, prompt._id, engine);
      if (!scanId && !clear) return res.status(400).json({ error: 'There is no answer from this engine to correct yet.' });
    }
    const next = promptRules.nextCorrections(prompt.corrections || [], { engine, kind, scanId, clear });
    const stored = next.map((c) => ({
      engine: c.engine, kind: c.kind, scanId: c.scanId, createdAt: c.createdAt,
      by: c.by !== undefined ? c.by : (c.scanId === scanId && c.engine === engine && isValidObjectId(String(req.user?.userId || '')) ? req.user.userId : null),
    }));
    await AiTrackerPrompt.updateOne({ _id: prompt._id, trackerId: tracker._id }, { $set: { corrections: stored } });
    // The monitor list card scores from the answers (memo): drop its copy.
    try { cardMemo.clear(); } catch { /* the memo is declared later in this module */ }
    return res.json({ ok: true, corrections: promptRules.serializeCorrections(stored) });
  } catch (error) {
    console.error('[ai-tracker] setPromptCorrection error:', error.message);
    return res.status(500).json({ error: 'Could not save the correction' });
  }
};

const setActionItemState = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;
    const body = req.body || {};
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!ACTION_KEY_RE.test(key)) return res.status(400).json({ error: 'Invalid action item' });
    const status = body.status == null || body.status === 'open' ? null : body.status;
    if (status !== null && !ACTION_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid action item status' });
    }
    const promptId = promptIdOfKey(key);
    if (promptId) {
      const owned = await AiTrackerPrompt.exists({ _id: promptId, trackerId: tracker._id });
      if (!owned) return res.status(404).json({ error: 'Prompt not found' });
    }
    if (status === null) {
      await AiTrackerActionState.deleteOne({ trackerId: tracker._id, key });
      return res.json({ success: true, state: null });
    }
    let contentNumber = null;
    if (status === 'started') {
      const n = Number(body.contentNumber);
      if (!Number.isInteger(n) || n <= 0) return res.status(400).json({ error: 'Invalid draft number' });
      const draft = await Content.exists({ contentNumber: n, workspaceId: req.workspace._id });
      if (!draft) return res.status(404).json({ error: 'Draft not found' });
      contentNumber = n;
    }
    const title = typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    // The engines the card named (optional; "Fixed" then checks exactly
    // those answers). Unknown ids are dropped; an engine key is its engine.
    const engines = promptId
      ? (Array.isArray(body.engines) ? [...new Set(body.engines.filter((e) => typeof e === 'string' && ENGINE_ORDER.includes(e)))] : [])
      : [key.slice('engine:'.length)];
    const at = new Date();
    const set = {
      status,
      workspaceId: tracker.workspaceId || req.workspace?._id || null,
      promptId: promptId || null,
      contentNumber,
      engines,
      by: req.user?.userId && isValidObjectId(String(req.user.userId)) ? String(req.user.userId) : null,
      at,
    };
    if (title) set.title = title;
    await AiTrackerActionState.updateOne(
      { trackerId: tracker._id, key },
      { $set: set, $setOnInsert: { trackerId: tracker._id, key } },
      { upsert: true },
    );
    res.json({ success: true, state: { key, status, contentNumber, at: at.toISOString() } });
  } catch (err) {
    console.error('setActionItemState error:', err.message);
    res.status(500).json({ error: 'Failed to update action item' });
  }
};

// ─── POST /:wn/ai-tracker[/monitors/:monitorId]/prompts/bulk-update ──────
// Pause or resume many prompts in one write: { ids: [...], active: bool }.
// The Manage Prompts bulk Pause used to fire one PUT per prompt, and the
// client's one-mutation-at-a-time guard silently dropped all but the first.
// Locked prompts are never changed. Resuming is held to the per-monitor
// active-prompt cap for the whole batch (F5-02), and resumed prompts are
// scanned with the next scheduled run.
const bulkUpdatePrompts = async (req, res) => {
  try {
    const workspace = req.workspace;
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;

    const { ids, active } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids array is required' });
    }
    if (ids.length > 500) {
      return res.status(400).json({ error: 'Cannot update more than 500 prompts at once' });
    }
    if (!ids.every(isValidObjectId)) {
      return res.status(400).json({ error: 'All ids must be valid ObjectIds' });
    }
    if (typeof active !== 'boolean') {
      return res.status(400).json({ error: '`active` must be a boolean' });
    }
    const uniqueIds = [...new Set(ids)];

    let tierInfo = null;
    if (active && workspace.organizationId) {
      tierInfo = await tierService.getOrgTierConfig(workspace.organizationId);
      const cap = tierInfo?.config?.maxAiTrackerPromptsPerMonitor;
      if (cap != null) {
        const [activeCount, resuming] = await Promise.all([
          AiTrackerPrompt.countDocuments({ trackerId: tracker._id, active: { $ne: false }, locked: { $ne: true } }),
          AiTrackerPrompt.countDocuments({ _id: { $in: uniqueIds }, trackerId: tracker._id, active: false, locked: { $ne: true } }),
        ]);
        if (resuming > 0 && activeCount + resuming > cap) {
          return res.status(429).json({
            error: `Your ${planLabel(tierInfo.tier)} plan allows up to ${cap} active prompts per monitor.`,
            code: 'PROMPT_CAP_REACHED',
            quota: { limit: cap, used: activeCount, requested: resuming, tier: tierInfo.tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
          });
        }
      }
    }

    // px/SPEC.md T1: a bulk resume adds the units of every prompt it resumes
    // and is refused whole (429) when they do not all fit. A pause records
    // pausedBy 'user'. On a weekly-only plan a resumed Daily prompt comes
    // back Weekly.
    const filter = {
      _id: { $in: uniqueIds },
      trackerId: tracker._id,
      locked: { $ne: true },
      active: active ? false : { $ne: false },
    };
    const capped = await promptCapacity.withCapacity(workspace.organizationId, async (cap) => {
      if (!active) return 0;
      const resuming = await AiTrackerPrompt.find(filter).select('frequency').lean();
      const weeklyOnly = cap && !cap.dailyAllowed;
      return resuming.reduce((s, p) => s + promptCapacity.unitsOf(weeklyOnly ? 'Weekly' : p.frequency), 0);
    }, async (cap) => {
      if (!active) {
        return AiTrackerPrompt.updateMany(filter, { $set: { active: false, pausedBy: 'user', pausedAt: new Date() } });
      }
      if (cap && !cap.dailyAllowed) {
        await AiTrackerPrompt.updateMany({ ...filter, frequency: 'Daily' }, { $set: { frequency: 'Weekly', cadenceBeforeClamp: 'Daily' } });
      }
      return AiTrackerPrompt.updateMany(filter, { $set: { active: true, pausedBy: null, pausedAt: null } });
    }, { tierInfo, req, action: 'aiTrackerPromptBulkResume', freesOnly: !active });
    if (!capped.ok) return res.status(capped.status).json(capped.body);
    const result = capped.value;
    const updated = result?.modifiedCount ?? 0;
    if (active && updated > 0) await scheduleNewPromptScan(tracker._id, tierInfo);
    res.json({ updated });
  } catch (err) {
    console.error('bulkUpdatePrompts error:', err.message);
    res.status(500).json({ error: 'Failed to update prompts' });
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// MULTI-MONITOR ENDPOINT HANDLERS
// ═══════════════════════════════════════════════════════════════════════════

// ─── GET /:wn/ai-tracker/monitors ────────────────────────────────────────

/**
 * Each monitor's card numbers (Retest 3 UX4, UX audit M17 + D1/D2). Map of
 * trackerId → { visibility, notScored, points } for the monitors that have a
 * ready full scan (others are left out: no score on the card).
 *  - visibility: the score the newest full scan recorded at completion (the
 *    dashboard headline of that moment) when it was recorded with the current
 *    method; null with notScored = no prompt could be scored (subject only),
 *    null with noAnswer (Google surfaces) = Google showed no AI answer for
 *    any prompt, so nothing was measured.
 *  - points: the recorded scores of up to MONITOR_HISTORY_POINTS recent full
 *    scans (scoreHistoryPoints), the same numbers Scan History shows.
 * Review fixes: when the newest scan, or any of those recent scans, was
 * recorded with an older method (every scan before this release), the card is
 * computed from the stored answers the way the dashboard does it
 * (monitorCardFromAnswers: the headline, and each point as the trend chart
 * scores it), so a card is never left without its change and sparkline until
 * new scans come in. That work is memoized, so the list's 10 s poll reuses it.
 */
async function monitorCards(trackers) {
  const out = new Map();
  if (!Array.isArray(trackers) || trackers.length === 0) return out;
  const version = currentScoreVersion();
  // One small projected read per monitor on the { trackerId, status,
  // completedAt } index (REVIEW-BE #5): the recorded scores only.
  const rows = await Promise.all(trackers.map((t) => AiTrackerScan
    .find({ trackerId: t._id, status: 'ready', ...FULL_SCAN })
    .sort({ completedAt: -1 })
    .limit(MONITOR_HISTORY_POINTS)
    .select({
      _id: 1, completedAt: 1, 'recorded.visibility': 1, 'recorded.scoreVersion': 1, 'recorded.notScoredReason': 1,
      // Dec 19 review (C2): the engine set (stored, else from these three
      // small fields of each answer) for the card's change.
      engines: 1, 'results.platforms.platformId': 1, 'results.platforms.source': 1, 'results.platforms.error': 1,
    })
    .lean()));
  const fromAnswers = [];
  trackers.forEach((t, i) => {
    const scans = rows[i] || [];
    if (scans.length === 0) return;
    const newestOk = hasCurrentRecordedScore(scans[0]);
    const historyOk = scans.every((s) => recordedScoreVersion(s?.recorded) === version);
    const nullScore = newestOk && scans[0].recorded.visibility === null;
    const noAnswerReason = nullScore && scans[0].recorded.notScoredReason === 'no_answer';
    const card = {
      visibility: newestOk ? scans[0].recorded.visibility : null,
      notScored: nullScore && !noAnswerReason,
      // Google surfaces: no score because nothing was measured (no AI answer).
      noAnswer: noAnswerReason,
      points: historyOk ? scoreHistoryPoints(scans, version) : [],
    };
    out.set(String(t._id), card);
    // Review pass (issue 8): the change over the shared engines is read from
    // the answers (the trend's comparableDelta); the recorded points stay.
    const sharedDelta = historyOk && cardNeedsSharedDelta(card.points);
    if (!newestOk || !historyOk || sharedDelta) fromAnswers.push({ tracker: t, card, newestOk, historyOk, sharedDelta, scans });
  });
  // A few monitors at a time; each one heals as its new scans are recorded.
  const queue = [...fromAnswers];
  const worker = async () => {
    while (queue.length > 0) {
      const job = queue.shift();
      try {
        const computed = await monitorCardFromAnswers(job.tracker);
        if (!computed) continue;
        if (!job.newestOk) {
          job.card.visibility = computed.score;
          job.card.notScored = computed.notScored;
          job.card.noAnswer = computed.noAnswer;
        }
        if (!job.historyOk) job.card.points = computed.points;
        else if (job.sharedDelta) attachSharedDelta(job.card.points, computed.points);
      } catch (err) {
        console.error('monitorCards: card from answers failed:', err.message);
        // The recorded numbers that can be read (older method included):
        // the card keeps a score, with no trend across methods.
        if (!job.newestOk) {
          const v = job.scans[0]?.recorded?.visibility;
          job.card.visibility = Number.isFinite(v) ? v : null;
        }
        if (!job.historyOk) job.card.points = scoreHistoryPoints(job.scans, version);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  return out;
}

// Memo of monitorCardFromAnswers: key → Promise<card>. Bounded (least
// recently used first out); a key covers everything that moves the numbers.
const CARD_MEMO_LIMIT = 500;
const cardMemo = new Map();
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Review fix (performance, D1): the memo key of a monitor's card from its
 * answers: the monitor (domain, hidden competitors), the newest ready run of
 * any kind (a single-prompt scan moves the headline), the prompts that count
 * (active / locked / last scanned) and the day (the carry window's 90-day
 * clamp moves with the clock).
 */
function monitorCardKey(tracker, prompts, newestRun) {
  const promptSig = (prompts || [])
    .map((p) => `${p._id}:${p.active === false ? 0 : 1}${p.locked ? 1 : 0}:${p.lastScannedAt ? new Date(p.lastScannedAt).getTime() : ''}`)
    .sort()
    .join(',');
  const hidden = Array.isArray(tracker.dismissedCompetitors) ? [...tracker.dismissedCompetitors].map(String).sort().join('|') : '';
  const raw = [
    String(tracker._id), tracker.domain || '', hidden,
    newestRun ? `${newestRun._id}@${new Date(newestRun.completedAt).getTime()}` : '',
    promptSig, SCORE_VERSION, Math.floor(Date.now() / DAY_MS),
    // v3 review (lane G): the brand profile moves the numbers too.
    JSON.stringify(brandProfile.servedProfile(tracker)),
  ].join('#');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

/**
 * Review fix (C2 parity, M17, D2): a monitor's card computed from its stored
 * answers, as the dashboard computes them: `score` is the headline
 * (buildDashboardResponse: the active, unlocked prompts' latest answers,
 * carry-forward and the legacy subject-only text included; 0 when nothing is
 * scored for another reason, like the dashboard), `notScored` only when
 * prompts were left out as subject-only, and `points` the trend chart's
 * recorded values (computeTrendData) of the recent full scans. Null when the
 * monitor has no ready run. Memoized (monitorCardKey).
 */
async function monitorCardFromAnswers(tracker) {
  const [prompts, newestRun] = await Promise.all([
    // Test report v3 (UX #1): corrections too (applied below, like the dashboard).
    AiTrackerPrompt.find({ trackerId: tracker._id }).select('_id active locked lastScannedAt corrections').lean(),
    AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready' }).sort({ completedAt: -1 }).select({ _id: 1, completedAt: 1 }).lean(),
  ]);
  if (!newestRun) return null;
  const key = monitorCardKey(tracker, prompts, newestRun);
  const hit = cardMemo.get(key);
  if (hit) {
    cardMemo.delete(key);
    cardMemo.set(key, hit);
    return hit;
  }
  // v3 review (lane G): computed with this monitor's brand profile, as its dashboard.
  const pending = brandProfile.runWithTracker(tracker, () => computeMonitorCardFromAnswers(tracker, prompts || []));
  cardMemo.set(key, pending);
  while (cardMemo.size > CARD_MEMO_LIMIT) cardMemo.delete(cardMemo.keys().next().value);
  try {
    return await pending;
  } catch (err) {
    cardMemo.delete(key);
    throw err;
  }
}

async function computeMonitorCardFromAnswers(tracker, prompts) {
  const activeIds = new Set(prompts.filter((p) => p.active !== false && !p.locked).map((p) => p._id.toString()));
  const recordedIds = new Set(prompts.filter((p) => !p.locked).map((p) => p._id.toString()));
  const ownBrand = tracker.domain ? extractBrand(tracker.domain) : null;
  const hidden = Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [];
  const { recentScans, carryScans } = await loadDashboardScans(tracker._id, carryAnchorOf(prompts), { ownBrand, viewOnly: true, trendCarry: true });
  // Test report v3 (UX #1, H1): the same read rules as the dashboard.
  promptRules.applyReadRules([...new Set([...carryScans, ...recentScans])], { tracker, prompts });
  // The headline, as buildDashboardResponse computes it (avg.score ?? 0,
  // "not scored" only when prompts were left out as subject-only).
  const effective = buildEffectiveScan(carryScans, activeIds, ownBrand, hidden);
  const avg = averagePromptVisibility(effective?.results || []);
  // 'subject' = "Not scored"; Google surfaces: 'no_answer' = nothing measured.
  const nullReason = scoreNullReason(avg);
  const notScored = nullReason === 'subject';
  const noAnswer = nullReason === 'no_answer';
  // The trend chart's points (recordedValue, what Scan History shows), newest
  // first, as scoreHistoryPoints reads recorded scans.
  const version = currentScoreVersion();
  const trend = computeTrendData(recentScans, carryScans, activeIds, hidden, tracker.domain, { recordedIds, scoresOnly: true });
  const asRecorded = trend.slice(-MONITOR_HISTORY_POINTS).reverse().map((p) => ({
    completedAt: p.date,
    recorded: { visibility: p.notScored ? null : p.recordedValue, scoreVersion: version },
    // Dec 19 review (C2): the point's engine set, for the card's change.
    ...(Array.isArray(p.engines) ? { engines: p.engines } : {}),
    // Review pass (issue 8): its change over the engines shared with the
    // point before (the overview's number when the engines changed).
    ...(p.comparableDelta !== undefined ? { comparableDelta: p.comparableDelta } : {}),
  }));
  return {
    score: notScored || noAnswer ? null : (avg.score ?? 0),
    notScored,
    noAnswer,
    points: scoreHistoryPoints(asRecorded, version),
  };
}

/**
 * UX audit M17 + D1: the score method the card trend may join. A recorded
 * score is a trend point only when it was computed with the CURRENT method
 * (`recorded.scoreVersion`, absent = 1), so the sparkline and the change chip
 * never mix two methods. Read from services/aiTrackerVisibility at call time:
 * once the shared SCORE_VERSION exists (score lane, 2) it applies here with
 * no further edit; before that every recorded score is version 1.
 */
function currentScoreVersion() {
  const v = require('../services/aiTrackerVisibility').SCORE_VERSION;
  return Number.isFinite(v) ? v : 1;
}
function recordedScoreVersion(recorded) {
  return Number.isFinite(recorded?.scoreVersion) ? recorded.scoreVersion : 1;
}

/**
 * Pure: a monitor's trend points from its ready full scans (NEWEST FIRST, as
 * read), oldest first. Walks back from the newest scan and stops at the first
 * scan recorded with another score method: older points are never joined to
 * newer ones. A current-method scan with no score ("not scored", or none
 * recorded) is skipped; when it is the NEWEST scan there is no trend at all,
 * so the card never shows an older change.
 */
function scoreHistoryPoints(scansNewestFirst, version = currentScoreVersion()) {
  const scans = Array.isArray(scansNewestFirst) ? scansNewestFirst : [];
  const points = [];
  for (const s of scans) {
    if (recordedScoreVersion(s?.recorded) !== version) break;
    const score = s?.recorded?.visibility;
    if (!Number.isFinite(score)) {
      if (points.length === 0) break;
      // Review pass (issue 8): the newer point's comparableDelta was taken
      // against this unscored scan, not against the next point.
      points[points.length - 1].afterGap = true;
      continue;
    }
    // Dec 19 review (C2): the scan's engines and methods, when known, so the
    // card's change is not measured across an engine or method change.
    const engineSet = aiTrackerView.scanEngineSet(s);
    points.push({
      at: s.completedAt ? new Date(s.completedAt).toISOString() : null, score, version,
      ...(engineSet.length > 0 ? { engineSet } : {}),
      // Review pass (issue 8): the trend point's change over the engines it
      // shares with the scan before (trendPointBaseline), when known.
      ...(s.comparableDelta !== undefined ? { comparableDelta: s.comparableDelta } : {}),
    });
  }
  return points.reverse();
}

/**
 * Review pass (issue 8): the card's last two points compare over some shared
 * engines only (an engine added, removed or switched between app and API,
 * at least one shared), and their shared-engine change is not known yet
 * (recorded points carry none): the card reads it from the answers
 * (computeMonitorCardFromAnswers, the trend's comparableDelta).
 */
function cardNeedsSharedDelta(points) {
  const valid = (Array.isArray(points) ? points : []).filter((p) => Number.isFinite(p?.score));
  if (valid.length < 2) return false;
  const lastPt = valid[valid.length - 1];
  const prevPt = valid[valid.length - 2];
  if (!lastPt.engineSet || !prevPt.engineSet || lastPt.comparableDelta !== undefined) return false;
  const cmp = aiTrackerView.compareEngineSets({ engines: lastPt.engineSet }, { engines: prevPt.engineSet });
  return !!cmp && cmp.changed && !cmp.newBaseline;
}

/** Review pass (issue 8): the newest recorded point takes the shared-engine
 *  change of the same scan's point read from the answers (same `at`). */
function attachSharedDelta(points, fromAnswers) {
  const valid = (Array.isArray(points) ? points : []).filter((p) => Number.isFinite(p?.score));
  const lastPt = valid[valid.length - 1];
  if (!lastPt) return;
  const src = (Array.isArray(fromAnswers) ? fromAnswers : []).find((p) => p && p.at === lastPt.at);
  if (src && src.comparableDelta !== undefined) lastPt.comparableDelta = src.comparableDelta;
}

/** UX audit M17: the most recent full scans a monitor card's trend shows. */
const MONITOR_HISTORY_POINTS = 8;

/**
 * UX audit M17: the card's sparkline values and its change. The change is
 * the newest recorded score minus the one before (two full scans), rounded;
 * null with fewer than two, or when the two were computed with different
 * score methods. `latest` is the score the card shows (monitorCards):
 * when it is given and the history does not end with it (rounded), no trend
 * is served, so the sparkline's last point and the card can never disagree.
 */
function monitorScoreTrend(points, latest) {
  const valid = (Array.isArray(points) ? points : []).filter((p) => Number.isFinite(p?.score));
  const none = { scoreHistory: [], visibilityDelta: null };
  if (latest !== undefined && valid.length > 0) {
    if (!Number.isFinite(latest)) return none;
    if (Math.round(valid[valid.length - 1].score) !== Math.round(latest)) return none;
  }
  const scoreHistory = valid.map((p) => Math.round(p.score));
  if (valid.length < 2) return { scoreHistory, visibilityDelta: null };
  const lastPt = valid[valid.length - 1];
  const prevPt = valid[valid.length - 2];
  const sameMethod = (lastPt.version ?? 1) === (prevPt.version ?? 1);
  // Dec 19 review (C2): the change is never measured across an engine or
  // method change (the QA scan's "down 2 pts" compared 6 engines with 2).
  // Review pass (issue 8): the overview's rule (comparison.visibilityDelta,
  // the trend point's comparableDelta) and the scan-ready email's
  // (scoreDelta): with an engine added, removed or switched between app and
  // API, the change over the engines both scans share; no change only when
  // none is shared (a new baseline). The card showed the all-engine change
  // when an engine was only removed, and none when one was added.
  const cmp = lastPt.engineSet && prevPt.engineSet
    ? aiTrackerView.compareEngineSets({ engines: lastPt.engineSet }, { engines: prevPt.engineSet })
    : null;
  if (!cmp || !cmp.changed) {
    return { scoreHistory, visibilityDelta: sameMethod ? Math.round(lastPt.score) - Math.round(prevPt.score) : null };
  }
  const comparison = {
    engines: cmp.engines, excluded: cmp.excluded, newBaseline: cmp.newBaseline, changed: true,
    baselineReason: cmp.baselineReason || 'engines_changed',
  };
  if (cmp.newBaseline) {
    return { scoreHistory, visibilityDelta: null, newBaseline: true, baselineReason: comparison.baselineReason, comparison };
  }
  const shared = !lastPt.afterGap && Number.isFinite(lastPt.comparableDelta) ? lastPt.comparableDelta : null;
  return { scoreHistory, visibilityDelta: sameMethod ? shared : null, comparison };
}

const listMonitors = async (req, res) => {
  try {
    const workspace = req.workspace;

    const trackers = await AiTracker.find({ workspaceId: workspace._id })
      .sort({ createdAt: 1 })
      .limit(100)
      .lean();

    const [promptCounts, cards, scheduled] = await Promise.all([
      // Single aggregation query instead of N+1 countDocuments
      AiTrackerPrompt.aggregate([
        { $match: { trackerId: { $in: trackers.map((t) => t._id) } } },
        { $group: { _id: '$trackerId', count: { $sum: 1 } } },
      ]),
      monitorCards(trackers),
      // UX audit M17: Free (and org-less) monitors have no scheduled scans,
      // so their freshness follows the manual rules on the card.
      scheduledScansAllowed(workspace),
    ]);
    const countMap = Object.fromEntries(promptCounts.map((p) => [p._id.toString(), p.count]));

    const monitors = trackers.map((t) => {
      const progress = AiTracker.scanProgressFields(t);
      const card = cards.get(t._id.toString()) || null;
      return {
        id: t._id.toString(),
        name: t.name || t.domain,
        domain: t.domain,
        scanStatus: t.scanStatus,
        lastScanAt: t.lastScanAt ? t.lastScanAt.toISOString() : null,
        createdAt: t.createdAt.toISOString(),
        promptCount: countMap[t._id.toString()] || 0,
        // Retest 3 (UX4): the score on the monitor card, null before a scan.
        visibility: card ? card.visibility : null,
        // UX audit review (D2): scanned, but no prompt is scored (every answer
        // names the brand only as the subject): the card says "Not scored".
        // Review fix: only then (a monitor whose prompts are all paused is
        // not "subject only"; it reads 0, like its dashboard).
        ...(card && card.notScored ? { notScored: true } : {}),
        // Google surfaces: scanned, but Google showed no AI answer for any
        // prompt (nothing measured): the card says "No AI answer", not
        // "Not scored" (that one is the subject-only reason).
        ...(card && card.noAnswer ? { noAnswer: true } : {}),
        // UX audit M17 (all additive): freshness inputs, the running scan's
        // progress ("Scanning 1 of 5"), and the recent full-scan scores.
        scheduled,
        scanCadence: scheduled ? (t.scanCadence || 'weekly') : 'manual',
        nextScanAt: t.nextScanAt ? new Date(t.nextScanAt).toISOString() : null,
        scanError: t.scanError || null,
        scanPromptsDone: progress.scanPromptsDone,
        scanPromptsTotal: progress.scanPromptsTotal,
        scanStartedAt: progress.scanStartedAt,
        // Same method as `visibility`, and its last point IS `visibility`.
        ...monitorScoreTrend(card ? card.points : [], card ? card.visibility : null),
        // Google surfaces (D9, additive): the monitor's Google market.
        googleCountry: t.googleCountry || null,
        googleMarket: googleMarket(t),
        // v3 contract 5 (additive): the brand profile, own domains main first.
        ...brandProfile.servedProfile(t),
      };
    });

    // Google surfaces (additive): the add-monitor flow's engine picker reads
    // the engines this server can run and the Google engines' market.
    res.json({ monitors, serverPlatformIds: getAvailablePlatformIdsSilent(), googleMarket: googleMarket() });
  } catch (err) {
    console.error('listMonitors error:', err.message);
    res.status(500).json({ error: 'Failed to list monitors' });
  }
};

// ─── POST /:wn/ai-tracker/monitors ──────────────────────────────────────

const createMonitor = async (req, res) => {
  // F1-06: hoisted to function scope so the outer catch can also invoke it
  // (see `setup` for full rationale).
  let promptQuotaRollback = null;
  try {
    const workspace = req.workspace;

    const { name, prompts, platforms, googleCountry } = req.body;
    // v3 M7: "Https://acequiz.ai" and "HTTPS://WWW.AceQuiz.ai" are acequiz.ai
    // (scheme and www in any case, path/port/trailing dot cut, host lower case).
    const domain = brandProfile.normalizeDomainInput(req.body.domain);

    if (!domain || typeof domain !== 'string' || !domain.trim()) {
      return res.status(400).json({ error: 'Domain is required' });
    }
    const domainTrimmed = domain.trim();
    if (domainTrimmed.length > 253 || domainTrimmed.includes(' ') || !/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(domainTrimmed)) {
      return res.status(400).json({ error: 'Please enter a valid domain (e.g. example.com)' });
    }
    if (!Array.isArray(prompts) || prompts.length === 0) {
      return res.status(400).json({ error: 'At least one prompt is required' });
    }
    // Reject submissions where every prompt is empty/whitespace.
    const nonEmptyPromptCount = prompts.filter((p) => typeof p === 'string' && p.trim().length > 0).length;
    if (nonEmptyPromptCount === 0) {
      return res.status(400).json({ error: 'At least one non-empty prompt is required' });
    }
    // F1-07: cap monitor name length (matches frontend `maxLength={100}`).
    if (name != null && typeof name === 'string' && name.trim().length > 100) {
      return res.status(400).json({ error: 'Monitor name must be 100 characters or fewer' });
    }
    // v3 contract 5 (UX #2): the "Confirm your brand" step's profile, checked
    // before any quota moves. Absent fields: an empty profile.
    const brandBody = brandProfile.readBrandProfileBody(req.body, domain);
    if (brandBody.error) return res.status(400).json({ error: brandBody.error, code: 'BRAND_PROFILE_INVALID' });

    // Validate platforms, monitor count, and prompt quota against tier limits.
    // Google surfaces: the 6 engine ids; the tier cap below still limits the count.
    const validPlatformIds = [...PLATFORM_IDS];
    let selectedPlatforms = validPlatformIds; // default: all
    // Keep the user's engine choice whether or not the workspace has an org
    // (see setup).
    const platformsGiven = Array.isArray(platforms) && platforms.length > 0;
    if (platformsGiven) {
      const chosen = checkChosenPlatforms(platforms, validPlatformIds);
      // Checked before any quota increment, so there is nothing to roll back.
      if (chosen.error) return res.status(400).json(chosen.error);
      selectedPlatforms = chosen.selected;
    }
    // Google surfaces (D9): the Google market, fixed at creation.
    const market = readGoogleCountry(googleCountry);
    if (market.error) return res.status(400).json(market.error);
    const orgId = workspace.organizationId;
    let tierInfo = null; // px/SPEC.md T1: reused by the pool check below
    if (orgId) {
      const { config: orgConfig, tier } = await tierService.getOrgTierConfig(orgId);
      // P17: a withheld Free bundle has a Free tracker prompt allowance of 0.
      const config = tier === 'free' ? await freeBundle.applyToFreeConfig(orgConfig, { req }) : orgConfig;

      // Check monitor count limit (per workspace, tier from org)
      if (config?.maxAiTrackerMonitors != null) {
        const monitorCount = await AiTracker.countDocuments({ workspaceId: workspace._id });
        if (monitorCount >= config.maxAiTrackerMonitors) {
          return res.status(429).json({
            error: `Your ${planLabel(tier)} plan allows up to ${config.maxAiTrackerMonitors} AI Tracker monitor${config.maxAiTrackerMonitors !== 1 ? 's' : ''} per workspace.`,
            code: 'QUOTA_EXCEEDED',
            quota: { limit: config.maxAiTrackerMonitors, used: monitorCount, tier, limitKey: 'maxAiTrackerMonitors' },
          });
        }
      }

      // Check prompt quota (atomic: increment first, rollback if over)
      const promptCount = prompts.filter((p) => typeof p === 'string' && p.trim()).length;
      // px/SPEC.md T1 (G2): the per-monitor cap, before any counter moves.
      tierInfo = { tier, config };
      const perMonitorDeny = perMonitorCapDeny(tierInfo, promptCount);
      if (perMonitorDeny) return res.status(429).json(perMonitorDeny);
      if (config?.maxAiTrackerPromptsPerMonth != null && promptCount > 0) {
        const limitType = config.aiTrackerPromptLimitType || 'monthly';
        let newTotal;
        if (limitType === 'lifetime' && req.user?.userId) {
          const doc = await UserUsageTracker.increment(req.user.userId, 'aiTrackerPromptsCreated', promptCount);
          newTotal = doc?.aiTrackerPromptsCreated ?? promptCount;
        } else {
          const period = tierService.getPeriod(limitType);
          const doc = await UsageTracker.increment(orgId, 'aiTrackerPromptsCreated', period, promptCount);
          newTotal = doc?.aiTrackerPromptsCreated ?? promptCount;
        }
        // F1-06: assign rollback closure so later failure paths can undo
        // this increment. Self-nulling so a second call is a no-op.
        const userId = req.user?.userId;
        promptQuotaRollback = async () => {
          promptQuotaRollback = null;
          try {
            if (limitType === 'lifetime' && userId) {
              await UserUsageTracker.increment(userId, 'aiTrackerPromptsCreated', -promptCount);
            } else {
              const period2 = tierService.getPeriod(limitType);
              await UsageTracker.increment(orgId, 'aiTrackerPromptsCreated', period2, -promptCount);
            }
          } catch (rbErr) {
            console.error('[ai-tracker-setup] prompt quota rollback failed:', rbErr.message);
          }
        };
        if (newTotal > config.maxAiTrackerPromptsPerMonth) {
          await promptQuotaRollback();
          const used = newTotal - promptCount;
          // P17: a withheld Free bundle says why the allowance is 0.
          const withheld = freeBundle.isWithheldLimit(config, 'maxAiTrackerPromptsPerMonth');
          return res.status(429).json({
            error: withheld
              ? freeBundle.WITHHELD_ERROR
              : promptChurnMessage(tier, config, used),
            code: 'QUOTA_EXCEEDED',
            quota: { limit: config.maxAiTrackerPromptsPerMonth, used, tier, limitKey: 'maxAiTrackerPromptsPerMonth', ...(withheld ? { freeBundleWithheld: true } : {}) },
          });
        }
      }

      // Phase 17 (DARK): ALSO enforce the client-billed workspace's OWN plan cap
      // on prompts. Bulk create (setup / createMonitor) skips the rq() workspace
      // ceiling the single-prompt routes get, so without this a client could
      // exceed the prompt allocation the agency sold them (bounded only by the
      // org's wholesale cap above). Mirrors the org increment-then-rollback.
      // resolveWorkspacePlanLimits returns null unless saasMode is live AND this
      // workspace is client-billed → fully inert on the live/non-SaaS path.
      if (promptCount > 0) {
        const wsLimits = await workspaceQuotaService.resolveWorkspacePlanLimits(workspace._id, { organizationId: workspace.organizationId });
        if (wsLimits) {
          const wsPeriod = tierService.getPeriod('monthly');
          const wsDoc = await WorkspaceUsageTracker.increment(workspace._id, 'aiTrackerPromptsCreated', wsPeriod, promptCount);
          const wsNewTotal = wsDoc?.aiTrackerPromptsCreated ?? promptCount;
          // Chain onto the org rollback; self-nulls so it stays single-shot even
          // if a later failure path invokes it more than once.
          const orgRollback = promptQuotaRollback;
          promptQuotaRollback = async () => {
            promptQuotaRollback = null;
            if (orgRollback) await orgRollback();
            try {
              await WorkspaceUsageTracker.increment(workspace._id, 'aiTrackerPromptsCreated', wsPeriod, -promptCount);
            } catch (rbErr) {
              console.error('[ai-tracker] workspace prompt quota rollback failed:', rbErr.message);
            }
          };
          const wsLimit = wsLimits.maxAiTrackerPromptsPerMonth;
          if (wsLimit != null && wsNewTotal > wsLimit) {
            await promptQuotaRollback();
            const used = wsNewTotal - promptCount;
            return res.status(429).json({
              error: `This workspace's plan allows ${wsLimit} AI Tracker prompt${wsLimit !== 1 ? 's' : ''} per month (${used} used, ${promptCount} requested)`,
              code: 'QUOTA_EXCEEDED',
              quota: { limit: wsLimit, used, scope: 'workspace', limitKey: 'maxAiTrackerPromptsPerMonth' },
            });
          }
        }
      }

      // Validate platform count
      const maxPlatforms = config?.maxAiTrackerPlatforms ?? validPlatformIds.length;
      if (platformsGiven) {
        // selectedPlatforms was checked above (valid ids, one can run here).
        if (selectedPlatforms.length > maxPlatforms) {
          // F1-06: roll back the prompt-quota increment before the 400.
          if (promptQuotaRollback) await promptQuotaRollback();
          return res.status(400).json({
            error: `Your ${planLabel(tier)} plan allows up to ${maxPlatforms} AI engine${maxPlatforms !== 1 ? 's' : ''}.`,
            code: 'PLATFORM_LIMIT',
            quota: { limit: maxPlatforms, requested: selectedPlatforms.length, tier },
          });
        }
      } else {
        // No pick sent: prefer engines that can run on this server, so a
        // capped plan does not default to engines that never scan here.
        selectedPlatforms = defaultPlatformPick(validPlatformIds, maxPlatforms);
      }
    }

    let monitorName = (name && typeof name === 'string' && name.trim()) ? name.trim() : domain.trim();

    // Check duplicate name — auto-suffix if needed
    // Ids only in these lines: a converted AI Audit lead comes through here too,
    // and its name and website are personal data (services/visibilityAudit/convert).
    console.log(`[createMonitor] workspaceId=${workspace._id}`);
    const existing = await AiTracker.findOne({ workspaceId: workspace._id, name: monitorName });
    console.log(`[createMonitor] existing check result:`, existing ? `found _id=${existing._id}` : 'null (no match)');
    if (existing) {
      let suffix = 2;
      let candidate = `${monitorName} (${suffix})`;
      while (await AiTracker.findOne({ workspaceId: workspace._id, name: candidate })) {
        suffix++;
        candidate = `${monitorName} (${suffix})`;
        if (suffix > 20) {
          if (promptQuotaRollback) await promptQuotaRollback();
          return res.status(409).json({ error: 'A monitor with this name already exists. Please choose a different name.' });
        }
      }
      monitorName = candidate;
      console.log(`[createMonitor] name taken, suffix (${suffix}) added`);
    }

    // Create tracker.
    // nextScanAt set to now so a first-scan crash leaves the tracker still
    // visible to the cron sweep (F4-24 mitigation).
    // px/SPEC.md T1: the tracker and its prompts (Weekly, 1 unit each) are
    // created inside the org's active-prompt pool lock (withCapacity).
    let tracker;
    const newPromptCount = prompts.filter((p) => typeof p === 'string' && p.trim()).length;
    const createTrackerAndPrompts = async () => {
      try {
        console.log(`[createMonitor] creating tracker: workspace=${workspace._id}`);
        tracker = await AiTracker.create({
          workspaceId: workspace._id,
          name: monitorName,
          domain: domain.trim(),
          defaultModels: selectedPlatforms,
          ...(market.country ? { googleCountry: market.country } : {}),
          // v3 contract 5: the confirmed brand profile. Look-alike names are
          // also hidden from the competitor list ("Not a competitor"), so a
          // scan that still finds "The Ace Quiz" never lists it.
          ...brandBody.update,
          ...(brandBody.update.ignoreNames && brandBody.update.ignoreNames.length > 0 ? { dismissedCompetitors: brandBody.update.ignoreNames } : {}),
          scanStatus: 'pending',
          nextScanAt: new Date(),
        });
        console.log(`[createMonitor] created successfully: _id=${tracker._id}`);
      } catch (createErr) {
        // A duplicate key or validation message quotes the name or the domain.
        console.error(`[createMonitor] create error: ${createErr.name} code=${createErr.code} fields=${Object.keys(createErr.keyPattern || createErr.errors || {}).join(',')}`);
        if (promptQuotaRollback) await promptQuotaRollback();
        if (createErr.code === 11000) {
          // Log indexes to diagnose stale unique constraints
          try { const idxs = await AiTracker.collection.indexes(); console.error('[createMonitor] collection indexes:', JSON.stringify(idxs)); } catch { /* diagnostics only */ }
          return { nameConflict: true };
        }
        throw createErr;
      }

      // Create prompts (F1-05: clean up orphan tracker + roll back quota on failure).
      // Wave 1 (§4c-2): prompts the user accepted from AI suggestions carry
      // source 'suggested' — the frontend sends suggestedPrompts alongside
      // prompts (wired in Wave 3); absent → everything defaults 'manual'.
      const suggestedSet = new Set(
        (Array.isArray(req.body.suggestedPrompts) ? req.body.suggestedPrompts : [])
          .filter((p) => typeof p === 'string')
          .map((p) => p.trim()),
      );
      const promptDocs = prompts
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => ({
          trackerId: tracker._id,
          prompt: p.trim(),
          // QA M4: the engines picked for this monitor, like Add Prompts stores
          // (the schema default listed all four whatever was picked).
          models: selectedPlatforms,
          source: suggestedSet.has(p.trim()) ? 'suggested' : 'manual',
          // px/SPEC.md T1: plan origin like addPrompt (was always the 'free' default).
          createdOnPlan: tierInfo && tierInfo.tier !== 'free' ? 'paid' : 'free',
        }));
      if (promptDocs.length > 0) {
        try {
          await AiTrackerPrompt.insertMany(promptDocs, { ordered: false });
        } catch (insertErr) {
          if (insertErr.code !== 11000) {
            await AiTracker.deleteOne({ _id: tracker._id }).catch((e) =>
              console.error('[createMonitor] orphan tracker cleanup failed:', e.message));
            if (promptQuotaRollback) await promptQuotaRollback();
            throw insertErr;
          }
        }
      }
      return {};
    };
    const capped = await promptCapacity.withCapacity(orgId, newPromptCount, createTrackerAndPrompts, {
      tierInfo, req, action: 'aiTrackerCreateMonitor',
    });
    if (!capped.ok) {
      if (promptQuotaRollback) await promptQuotaRollback();
      return res.status(capped.status).json(capped.body);
    }
    if (capped.value?.nameConflict) {
      return res.status(409).json({ error: 'A monitor with this name already exists. Please choose a different name.' });
    }

    // Usage already incremented atomically above (no separate increment needed)

    // Competitors are now fully auto-detected by the scan engine from AI responses
    // v3 (UX #2): the likely competitors confirmed in "Confirm your brand" are
    // pinned like Add competitor does (AiTrackerCompetitor, isOwn false), so
    // the first scan's table already shows them. Best effort: a failure here
    // never fails the setup.
    await seedConfirmedCompetitors(tracker, req.body, brandBody.update);

    // Fire-and-forget: the first scan, zero-credit like setup's (see there).
    // The .catch is a safety net for synchronous-throw paths only.
    executeScan(tracker._id, req.user?.userId, { force: true, bill: false, trigger: 'manual' }).catch((err) => {
      console.error('[ai-tracker-monitor] scan kickoff failed:', err.message);
    });

    res.status(201).json({
      monitorId: tracker._id.toString(),
      name: monitorName,
      scanStatus: 'pending',
    });
  } catch (err) {
    // F1-06: catch-net rollback for unhandled error paths. Self-nulling
    // closure means no-op if a structured path already invoked it.
    if (promptQuotaRollback) await promptQuotaRollback();
    console.error('createMonitor error:', err.message);
    res.status(500).json({ error: 'Failed to create monitor' });
  }
};

// ─── DELETE /:wn/ai-tracker/monitors/:monitorId ─────────────────────────

const deleteMonitor = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    // Cascade delete all associated data (delete tracker last to avoid orphans)
    await Promise.all([
      AiTrackerScan.deleteMany({ trackerId: tracker._id }),
      AiTrackerPrompt.deleteMany({ trackerId: tracker._id }),
      AiTrackerCompetitor.deleteMany({ trackerId: tracker._id }),
      AiTrackerActionState.deleteMany({ trackerId: tracker._id }),
    ]);
    await AiTracker.findByIdAndDelete(tracker._id);

    res.json({ success: true });
  } catch (err) {
    console.error('deleteMonitor error:', err.message);
    res.status(500).json({ error: 'Failed to delete monitor' });
  }
};

// ─── GET /:wn/ai-tracker/monitors/:monitorId ────────────────────────────

const getMonitor = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    // v3 lane G: the monitor's brand profile in scope (own domains count as cited).
    res.json(await brandProfile.runWithTracker(tracker, () => buildDashboardResponse(tracker, { workspace })));
  } catch (err) {
    console.error('getMonitor error:', err.message);
    res.status(500).json({ error: 'Failed to fetch monitor data' });
  }
};

// ─── PUT /:wn/ai-tracker/monitors/:monitorId ────────────────────────────

const updateMonitor = async (req, res) => {
  try {
    const workspace = req.workspace;

    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    const { defaultModels, name } = req.body;

    const update = {};
    if (Array.isArray(defaultModels)) {
      const validPlatformIds = [...PLATFORM_IDS]; // Google surfaces: 6 engine ids
      const filtered = defaultModels.filter((p) => validPlatformIds.includes(p));
      // F19-03: see updateTracker for rationale.
      if (filtered.length === 0) {
        return res.status(400).json({ error: 'At least one valid platform must be selected' });
      }
      // None of the picked engines can run on this server: the monitor would
      // scan nothing with no reason shown (a mixed pick is kept as chosen).
      if (!filtered.some((p) => getAvailablePlatformIdsSilent().includes(p))) {
        return res.status(400).json(unavailableEnginesError(filtered));
      }
      const orgId = workspace.organizationId;
      if (orgId) {
        const { config, tier } = await tierService.getOrgTierConfig(orgId);
        const maxPlatforms = config?.maxAiTrackerPlatforms ?? validPlatformIds.length;
        if (filtered.length > maxPlatforms) {
          return res.status(400).json({
            error: `Your ${planLabel(tier)} plan allows up to ${maxPlatforms} AI engine${maxPlatforms !== 1 ? 's' : ''}.`,
            code: 'PLATFORM_LIMIT',
            quota: { limit: maxPlatforms, requested: filtered.length, tier },
          });
        }
      }
      update.defaultModels = filtered;
      // F19-04: reselection-recovery nextScanAt reset (see updateTracker).
      if (!Array.isArray(tracker.defaultModels) || tracker.defaultModels.length === 0) {
        update.nextScanAt = new Date();
      }
    }
    if (name && typeof name === 'string' && name.trim()) {
      if (name.trim().length > 253) {
        return res.status(400).json({ error: 'Monitor name must be 253 characters or fewer' });
      }
      update.name = name.trim();
    }
    // v3 contract 5: the brand profile fields sent (others stay as stored).
    const brandBody = brandProfile.readBrandProfileBody(req.body, tracker.domain, tracker);
    if (brandBody.error) return res.status(400).json({ error: brandBody.error, code: 'BRAND_PROFILE_INVALID' });
    Object.assign(update, brandBody.update);
    if (brandBody.update.ignoreNames) update.dismissedCompetitors = hiddenWithIgnoreNames(tracker, brandBody.update.ignoreNames);

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    // Prompts first: if this fails the monitor is unchanged, so a retry still
    // sees the engine as new (gate A11). A harmless extra engine on prompts is
    // the worst case if the monitor update below then fails.
    if (update.defaultModels) await addEnginesToPrompts(tracker._id, tracker.defaultModels, update.defaultModels);
    let doc;
    try {
      doc = await AiTracker.findByIdAndUpdate(tracker._id, { $set: update }, { new: true });
    } catch (updateErr) {
      if (updateErr.code === 11000) {
        return res.status(409).json({ error: 'A monitor with this name already exists' });
      }
      throw updateErr;
    }
    res.json({ tracker: trackerStateOf(doc) });
  } catch (err) {
    console.error('updateMonitor error:', err.message);
    res.status(500).json({ error: 'Failed to update monitor' });
  }
};

// ─── v3 lane G: brand profile helpers and the own-domains endpoint ───────

/**
 * UX #2: pin the competitors confirmed in "Confirm your brand" as Add
 * competitor does. Skips the own brand (domain label, aliases) and the
 * look-alikes; at most 10. Never throws.
 */
async function seedConfirmedCompetitors(tracker, body, profile) {
  try {
    const names = brandProfile.readSeedCompetitors(body, tracker.domain, (profile && profile.brandAliases) || [], (profile && profile.ignoreNames) || [])
      .filter((n) => !isOwnBrandName(n, tracker.domain))
      .map((n) => n.slice(0, COMPETITOR_NAME_MAX));
    if (names.length === 0) return 0;
    const docs = await AiTrackerCompetitor.insertMany(
      names.map((name) => ({ trackerId: tracker._id, name, isOwn: false })),
      { ordered: false },
    );
    return Array.isArray(docs) ? docs.length : 0;
  } catch (err) {
    if (err && err.code !== 11000) console.warn('[ai-tracker] seeding confirmed competitors failed:', err.message);
    return 0;
  }
}

/**
 * The hidden-competitor list after the look-alike names change: names no
 * longer ignored are shown again, new ones hidden (same cap as dismiss).
 */
function hiddenWithIgnoreNames(tracker, nextIgnore) {
  const prev = Array.isArray(tracker.ignoreNames) ? tracker.ignoreNames : [];
  const nextKeys = new Set((nextIgnore || []).map(brandProfile.nameKey));
  const removedKeys = new Set(prev.map(brandProfile.nameKey).filter((k) => !nextKeys.has(k)));
  const hidden = (Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [])
    .filter((h) => !removedKeys.has(brandProfile.nameKey(h)));
  const hiddenKeys = new Set(hidden.map(brandProfile.nameKey));
  for (const n of nextIgnore || []) {
    if (!hiddenKeys.has(brandProfile.nameKey(n))) hidden.push(n);
  }
  return hidden.slice(-HIDDEN_COMPETITORS_MAX);
}

/**
 * v3 contract 2 ("This is my site", UX #1 + #2):
 * POST …/ai-tracker/own-domains and …/monitors/:monitorId/own-domains
 * body { domain, remove? } → { ok: true, ownDomains } (main domain first).
 * Adding a domain also takes it off the look-alike list. The main domain
 * cannot be removed. Citation credit reads the list at read time
 * (normalizeScans → brandProfile.creditOwnDomainsInPlace), so stored scans
 * count it at once.
 */
const updateOwnDomains = async (req, res) => {
  try {
    const tracker = await resolveRouteTracker(req, res);
    if (!tracker) return;
    const raw = req.body ? req.body.domain : undefined;
    const host = brandProfile.normalizeDomainInput(typeof raw === 'string' ? raw : '');
    if (!brandProfile.isValidHost(host)) {
      return res.status(400).json({ error: 'Enter a valid domain, for example yoursite.com.', code: 'INVALID_DOMAIN' });
    }
    const remove = req.body && req.body.remove === true;
    const main = brandProfile.normalizeDomainInput(String(tracker.domain || ''));
    const extras = (Array.isArray(tracker.ownDomains) ? tracker.ownDomains : []).filter((d) => d !== main);
    let update = null;
    if (host === main) {
      if (remove) return res.status(400).json({ error: 'Your main domain is always yours. It cannot be removed.', code: 'MAIN_DOMAIN' });
    } else if (remove) {
      if (extras.includes(host)) update = { $pull: { ownDomains: host } };
    } else if (!extras.includes(host)) {
      if (extras.length >= brandProfile.LIMITS.ownDomains) {
        return res.status(400).json({ error: `You can add up to ${brandProfile.LIMITS.ownDomains} other domains.`, code: 'OWN_DOMAINS_FULL' });
      }
      update = { $addToSet: { ownDomains: host }, $pull: { ignoreDomains: host } };
    }
    const doc = update
      ? await AiTracker.findOneAndUpdate({ _id: tracker._id }, update, { new: true })
      : tracker;
    res.json({ ok: true, ownDomains: brandProfile.servedProfile(doc || tracker).ownDomains });
  } catch (err) {
    console.error('updateOwnDomains error:', err.message);
    res.status(500).json({ error: 'Failed to update your domains' });
  }
};

// ─── Monitor-scoped scan, prompt, competitor handlers ────────────────────

const getMonitorScanStatus = async (req, res) => {
  try {
    const workspace = req.workspace;
    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    res.json(scanStatusBody(await recoverIfStuck(tracker)));
  } catch (err) {
    console.error('getMonitorScanStatus error:', err.message);
    res.status(500).json({ error: 'Failed to fetch scan status' });
  }
};

// Shares triggerScan (resolveRouteTracker reads req.params.monitorId).
const triggerMonitorScan = triggerScan;

const addMonitorPrompt = async (req, res) => {
  try {
    const workspace = req.workspace;
    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    const { prompt, models, frequency } = req.body;
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Prompt is required' });
    }
    if (prompt.trim().length > 500) {
      return res.status(400).json({ error: 'Prompt must be 500 characters or fewer' });
    }

    // Sanitize models to only valid platform IDs. An explicit list with no
    // valid engine is refused (gate C L-3: it was stored as all four engines,
    // the schema default); leaving `models` out still means the defaults.
    // Google surfaces: the 6 engine ids. A prompt's list only filters the
    // monitor's engines at scan time, so the tier cap on the monitor's
    // engines (defaultModels, clampEnginesToTier) still bounds what runs.
    const VALID_PLATFORMS = PLATFORM_IDS;
    const sanitizedModels = Array.isArray(models)
      ? models.filter((m) => VALID_PLATFORMS.includes(m))
      : undefined;
    if (sanitizedModels && sanitizedModels.length === 0) {
      return res.status(400).json({ error: 'Pick at least one AI engine for this prompt.', code: 'NO_ENGINES' });
    }

    if (frequency && !VALID_FREQUENCIES.includes(frequency)) {
      return res.status(400).json({ error: `Invalid frequency. Must be one of: ${VALID_FREQUENCIES.join(', ')}` });
    }
    if (frequency === 'Daily' && !(await isDailyFrequencyAllowed(workspace))) {
      return res.status(403).json({ error: 'Daily checks need the Pro or Agency plan.', code: 'DAILY_NOT_ON_PLAN' });
    }

    const existing = await AiTrackerPrompt.findOne({ trackerId: tracker._id, prompt: prompt.trim() });
    if (existing) {
      return res.status(409).json({ error: 'This prompt is already being tracked' });
    }

    // F5-04: cache tier config (see addPrompt for rationale).
    let tierInfo = null;
    if (workspace.organizationId) {
      tierInfo = await tierService.getOrgTierConfig(workspace.organizationId);
    }

    // F4-15: enforce per-monitor prompt cap (see addPrompt for full rationale).
    if (tierInfo) {
      const { config, tier } = tierInfo;
      const cap = config?.maxAiTrackerPromptsPerMonitor;
      if (cap != null) {
        const active = await AiTrackerPrompt.countDocuments({
          trackerId: tracker._id,
          active: { $ne: false },
          locked: { $ne: true },
        });
        if (active >= cap) {
          return res.status(429).json({
            error: `Your ${planLabel(tier)} plan allows up to ${cap} active prompts per monitor.`,
            code: 'PROMPT_CAP_REACHED',
            quota: { limit: cap, used: active, tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
          });
        }
      }
    }

    // F5-01: see addPrompt for rationale (middleware-validated signal instead of body trust).
    let createdOnPlan = 'free';
    if (req.tierQuota?.isUserLevel) {
      createdOnPlan = 'free';
    } else if (tierInfo) {
      createdOnPlan = tierInfo.tier === 'free' ? 'free' : 'paid';
    }

    // px/SPEC.md T1: count + create under the org's active-prompt pool lock.
    const capped = await promptCapacity.withCapacity(
      workspace.organizationId,
      promptCapacity.unitsOf(frequency || 'Weekly'),
      () => AiTrackerPrompt.create({
        trackerId: tracker._id,
        prompt: prompt.trim(),
        ...(sanitizedModels && sanitizedModels.length > 0 ? { models: sanitizedModels } : {}),
        ...(frequency ? { frequency } : {}),
        createdOnPlan,
      }),
      { tierInfo, req, action: 'aiTrackerPromptsCreated' },
    );
    if (!capped.ok) return res.status(capped.status).json(capped.body);
    const doc = capped.value;

    // Track prompt creation against tier quota
    if (req.tierQuota) {
      await tierService.incrementQuota(req.tierQuota);
    }

    // Scan the new prompt with the next scheduled (free) run.
    await scheduleNewPromptScan(tracker._id, tierInfo);

    res.status(201).json({ id: doc._id.toString(), prompt: doc.prompt });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'This prompt is already being tracked' });
    }
    console.error('addMonitorPrompt error:', err.message);
    res.status(500).json({ error: 'Failed to add prompt' });
  }
};

const updateMonitorPrompt = async (req, res) => {
  try {
    const workspace = req.workspace;
    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    const { promptId } = req.params;
    if (!isValidObjectId(promptId)) return res.status(400).json({ error: 'Invalid prompt ID' });

    const { models, frequency, active } = req.body;

    // Google surfaces: the 6 engine ids. A prompt's list only filters the
    // monitor's engines at scan time, so the tier cap on the monitor's
    // engines (defaultModels, clampEnginesToTier) still bounds what runs.
    const VALID_PLATFORMS = PLATFORM_IDS;
    const update = {};
    if (Array.isArray(models)) {
      const kept = models.filter((m) => VALID_PLATFORMS.includes(m));
      // NO_ENGINES for an empty list ("every engine" to the scan engine);
      // NO_TRACKED_ENGINES for only engines this monitor does not scan (UX
      // pass, H5; see updatePrompt).
      const enginesErr = promptRules.trackedEnginesError(kept, tracker.defaultModels);
      if (enginesErr) return res.status(400).json(enginesErr);
      update.models = kept;
    }
    if (frequency !== undefined) {
      if (!VALID_FREQUENCIES.includes(frequency)) {
        return res.status(400).json({ error: `Invalid frequency. Must be one of: ${VALID_FREQUENCIES.join(', ')}` });
      }
      if (frequency === 'Daily' && !(await isDailyFrequencyAllowed(workspace))) {
        return res.status(403).json({ error: 'Daily checks need the Pro or Agency plan.', code: 'DAILY_NOT_ON_PLAN' });
      }
      update.frequency = frequency;
    }
    // F5-06: strict boolean check (see updatePrompt).
    if (active !== undefined) {
      if (typeof active !== 'boolean') {
        return res.status(400).json({ error: '`active` must be a boolean' });
      }
      update.active = active;
    }

    // Prompt text is immutable after creation (historical scan results would
    // be misleading otherwise). If client ONLY sent `prompt` with no other
    // updatable fields, return a clear error pointing to the correct flow.
    // If client sent `prompt` alongside other valid fields, silently ignore
    // the prompt field (form-fill UIs that send the whole doc back keep
    // working). This matches the pre-fix tolerance while still surfacing
    // the misleading "No fields to update" case explicitly.
    if (Object.keys(update).length === 0) {
      if (req.body.prompt !== undefined) {
        return res.status(400).json({
          error: 'Prompt text cannot be edited after creation. Delete this prompt and add a new one with the corrected text.',
          code: 'PROMPT_TEXT_IMMUTABLE',
        });
      }
      return res.status(400).json({ error: 'No fields to update' });
    }

    // F5-02: cap recheck on reactivation (see updatePrompt for full rationale).
    // A prompt locked by a downgrade cannot be changed or resumed here (the
    // UI shows no controls for it; refresh and bulk-update refuse it too).
    const target = await AiTrackerPrompt.findOne({ _id: promptId, trackerId: tracker._id }).select('locked').lean();
    if (!target) return res.status(404).json({ error: 'Prompt not found' });
    if (target.locked) {
      return res.status(403).json({ error: 'This prompt is locked. Upgrade to re-enable it.', locked: true });
    }

    let resumedTierInfo = null; // set when this call resumes a paused prompt
    if (active === true && workspace.organizationId) {
      const existing = await AiTrackerPrompt.findOne({ _id: promptId, trackerId: tracker._id }).select('active locked').lean();
      if (existing && existing.active === false) {
        resumedTierInfo = await tierService.getOrgTierConfig(workspace.organizationId);
        const { config, tier } = resumedTierInfo;
        const cap = config?.maxAiTrackerPromptsPerMonitor;
        if (cap != null) {
          const activeCount = await AiTrackerPrompt.countDocuments({
            trackerId: tracker._id,
            active: { $ne: false },
            locked: { $ne: true },
          });
          if (activeCount >= cap) {
            return res.status(429).json({
              error: `Your ${planLabel(tier)} plan allows up to ${cap} active prompts per monitor.`,
              code: 'PROMPT_CAP_REACHED',
              quota: { limit: cap, used: activeCount, tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
            });
          }
        }
      }
    }

    // px/SPEC.md T1: resume / cadence increase checked against the org's
    // active-prompt pool, read and written under its lock.
    const applied = await applyCappedPromptUpdate(req, workspace, tracker, promptId, update, resumedTierInfo);
    if (applied.denied) return res.status(applied.denied.status).json(applied.denied.body);
    const doc = applied.doc;

    if (!doc) {
      return res.status(404).json({ error: 'Prompt not found' });
    }

    // A resumed prompt is scanned with the next scheduled (free) run.
    if (resumedTierInfo && doc.active !== false && !doc.locked) {
      await scheduleNewPromptScan(tracker._id, resumedTierInfo);
    }

    // F5-03: atomic nextScanAt pull-forward (see updatePrompt for rationale).
    if (frequency !== undefined) {
      const FREQ_DAYS = { 'Daily': 1, 'Weekly': 7, 'Bi-weekly': 14, 'Monthly': 30 };
      const freqDays = FREQ_DAYS[frequency];
      const baseTime = doc.lastScannedAt ? doc.lastScannedAt.getTime() : Date.now();
      // Tracker 2.0 (T4): or the prompt's earliest due engine, when sooner.
      const promptNextDue = earlierDate(new Date(baseTime + freqDays * 24 * 60 * 60 * 1000), tracker2Cadence(tracker, { scanStart: new Date() }).nextDueAt(doc));
      await AiTracker.findOneAndUpdate(
        {
          _id: tracker._id,
          $or: [
            { nextScanAt: null },
            { nextScanAt: { $exists: false } },
            { nextScanAt: { $gt: promptNextDue } },
          ],
        },
        { $set: { nextScanAt: promptNextDue } }
      );
    }

    res.json({ id: doc._id.toString(), prompt: doc.prompt, models: doc.models, frequency: doc.frequency, active: doc.active, pausedBy: doc.pausedBy || null });
  } catch (err) {
    console.error('updateMonitorPrompt error:', err.message);
    res.status(500).json({ error: 'Failed to update prompt' });
  }
};

const removeMonitorPrompt = async (req, res) => {
  try {
    const workspace = req.workspace;
    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    const { promptId } = req.params;
    if (!isValidObjectId(promptId)) return res.status(400).json({ error: 'Invalid prompt ID' });

    const deleted = await AiTrackerPrompt.findOneAndDelete({ _id: promptId, trackerId: tracker._id });
    if (!deleted) {
      return res.status(404).json({ error: 'Prompt not found' });
    }
    await dropActionStates(tracker._id, [promptId]);

    res.json({ success: true });
  } catch (err) {
    console.error('removeMonitorPrompt error:', err.message);
    res.status(500).json({ error: 'Failed to remove prompt' });
  }
};

const bulkDeleteMonitorPrompts = async (req, res) => {
  try {
    const workspace = req.workspace;
    const tracker = await resolveMonitor(req, workspace, res);
    if (!tracker) return;

    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids array is required' });
    }
    if (ids.length > 500) {
      return res.status(400).json({ error: 'Cannot delete more than 500 prompts at once' });
    }
    if (!ids.every(isValidObjectId)) {
      return res.status(400).json({ error: 'All ids must be valid ObjectIds' });
    }

    const result = await AiTrackerPrompt.deleteMany({ _id: { $in: ids }, trackerId: tracker._id });
    await dropActionStates(tracker._id, ids);
    res.json({ deleted: result.deletedCount });
  } catch (err) {
    console.error('bulkDeleteMonitorPrompts error:', err.message);
    res.status(500).json({ error: 'Failed to delete prompts' });
  }
};

// The monitor-scoped competitor routes share the implementations above
// (resolveRouteTracker reads req.params.monitorId).
const addMonitorCompetitor = addCompetitor;
const removeMonitorCompetitor = removeCompetitor;
const dismissMonitorSuggestedCompetitor = dismissSuggestedCompetitor;

// ─── GET /:wn/ai-tracker/scan-details?date=ISO ─────────────────────────
// Returns platform-level data (aiResponse, fanoutQueries, brandRanking,
// citedUrls) for the scan closest to the requested date.  Used by the
// frontend when viewing a historical date range so detail tabs show the
// correct scan's data instead of always showing the latest scan.
//
// `view` (opt-in, anything else is the full answer) asks for a short form:
//  - 'baseline': the rows a range's change is measured from: every answer's
//    numbers, brands and cited pages, without its text, sub-queries, sources,
//    the competitor table and the change list;
//  - 'changes': only the scan's change list.
// Both are the full answer's own numbers, from the same calculation.

const getScanDetails = async (req, res) => {
  try {
    const workspace = req.workspace;
    const { date, scanId } = req.query;
    const baseline = req.query.view === 'baseline';
    const changesOnly = req.query.view === 'changes';

    if (!date && !scanId) {
      return res.status(400).json({ error: 'scanId or date query parameter is required' });
    }
    if (scanId && !isValidObjectId(String(scanId))) {
      return res.status(400).json({ error: 'Invalid scanId' });
    }
    const targetDate = date ? new Date(date) : null;
    if (!scanId && isNaN(targetDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date format' });
    }

    // Resolve tracker — legacy single-monitor or multi-monitor
    const tracker = req.params.monitorId
      ? await resolveMonitor(req, workspace, res)
      : await resolveTracker(workspace, res);
    if (!tracker) return; // resolveTracker/resolveMonitor already sent the response

    // Read beside the scan; a failure is thrown where they are awaited.
    const promptsRead = Promise.resolve(AiTrackerPrompt.find({ trackerId: tracker._id }).select('_id active locked lastScannedAt').lean());
    promptsRead.catch(() => {});

    let scan = null;
    if (scanId) {
      // QA retest 2 (N5/N23): an exact scan (a trend point's scanId).
      scan = await AiTrackerScan.findOne({ _id: scanId, trackerId: tracker._id, status: 'ready' })
        .select(SCAN_WITHOUT_ANSWERS).lean();
    } else {
      // The FULL scan closest to the target date (a single-prompt refresh is
      // not a monitor state to compare with). Two queries on the
      // { trackerId, completedAt } index.
      const [scanBefore, scanAfter] = await Promise.all([
        AiTrackerScan.findOne({
          trackerId: tracker._id, status: 'ready', ...FULL_SCAN, completedAt: { $lte: targetDate },
        }).sort({ completedAt: -1 }).select(SCAN_WITHOUT_ANSWERS).lean(),
        AiTrackerScan.findOne({
          trackerId: tracker._id, status: 'ready', ...FULL_SCAN, completedAt: { $gt: targetDate },
        }).sort({ completedAt: 1 }).select(SCAN_WITHOUT_ANSWERS).lean(),
      ]);
      if (scanBefore && scanAfter) {
        const diffBefore = targetDate - scanBefore.completedAt;
        const diffAfter = scanAfter.completedAt - targetDate;
        scan = diffBefore <= diffAfter ? scanBefore : scanAfter;
      } else {
        scan = scanBefore || scanAfter;
      }
    }

    if (!scan) {
      return res.status(404).json({ error: scanId ? 'Scan not found' : 'No scan found near the specified date' });
    }

    // QA retest 2 (N5): the monitor AS IT STOOD after this scan, each active
    // prompt's latest delivered answer at or before it, the same
    // carry-forward rule as the trend point. A raw scan document left every
    // prompt it did not cover at 0 ("0→67").
    const prompts = await promptsRead;
    const activeIds = new Set(prompts.filter((p) => p.active !== false && !p.locked).map((p) => p._id.toString()));
    const hidden = Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [];
    const ownBrand = extractBrand(tracker.domain);
    const windowStart = new Date(scan.completedAt.getTime() - 90 * 24 * 60 * 60 * 1000);
    const [history, dash] = await Promise.all([
      AiTrackerScan.find({
        trackerId: tracker._id, status: 'ready', completedAt: { $gte: windowStart, $lte: scan.completedAt },
      }).sort({ completedAt: -1 }).limit(200).select(SCAN_WITHOUT_ANSWERS).lean(),
      // For the change list of a trend point (see below); 'baseline' has none.
      scanId && !baseline ? loadDashboardScans(tracker._id, carryAnchorOf(prompts), { ownBrand }) : null,
    ]);
    const inHistory = history.find((s) => String(s._id) === String(scan._id));
    // One object for the scan, so the answer patch and the normalization
    // below reach the results computeChanges reads.
    if (inHistory) scan = inHistory;
    else history.unshift(scan);

    // Retest 3 (T10, VERIFY-1 #5): a trend point's list (Scan History opens
    // it by scanId) is computed on the SAME loaded scans and by the same call
    // as its changeCount: loadDashboardScans, then currentStateChanges for the
    // newest point (the dashboard's "Changes since last scan" list, later
    // refreshes included) or trendPointChanges for an older one. Its own
    // 90-day read loaded every answer's text, the dashboard most of them not,
    // so "17 changes" opened a list of 16. A scan that is no trend point (a
    // date lookup, or older than the 12 points) keeps the 90-day read below.
    const pointIdx = dash ? dash.recentScans.findIndex((s) => String(s._id) === String(scan._id)) : -1;

    // Review round (REVIEW-BE #2, #10): only the scans this answer reads are
    // patched and normalized, and the view is built once. It normalized all
    // of `history` (up to 200 scans, about 2.5 to 5.5 s of CPU at 100
    // prompts) and built the view twice.
    //  - The view's sources: each active prompt's latest delivered result at
    //    or before the scan (buildEffectiveScan's rule, walked once).
    //  - For a scan that is no trend point: the scan itself, each covered
    //    prompt's previous delivered answer (T1: re-measured across the rule
    //    change, both lists cleaned alike) and the previous full scan (the
    //    scan-wide totals).
    const viewSources = new Set();
    const seenPrompts = new Set();
    for (const s of history) {
      if (!s.completedAt || s.completedAt > scan.completedAt) continue;
      for (const r of s.results || []) {
        const pid = r.promptId?.toString();
        if (!pid || seenPrompts.has(pid) || !activeIds.has(pid) || !promptDelivered(r)) continue;
        seenPrompts.add(pid);
        viewSources.add(s);
      }
    }
    // The scan itself is always read (`unranked` below).
    const read = new Set([...viewSources, scan]);
    const textIds = new Set([...viewSources].map((s) => String(s._id)));
    const previousFull = baseline || pointIdx >= 0 || scan.trigger === 'single'
      ? null
      : (history.find((s) => s.completedAt < scan.completedAt && s.trigger !== 'single') || null);
    if (pointIdx < 0 && !baseline) {
      read.add(scan);
      if (previousFull) read.add(previousFull);
      for (const r of scan.results || []) {
        const pid = r.promptId?.toString();
        if (!pid || !promptDelivered(r)) continue;
        const prev = history.find((s) => s.completedAt < scan.completedAt
          && (s.results || []).some((x) => x.promptId?.toString() === pid && promptDelivered(x)));
        if (prev) {
          read.add(prev);
          textIds.add(String(prev._id));
        }
      }
    }
    // UX audit (D2): older answers need their text to derive subject-only.
    if (ownBrand) for (const id of legacySubjectOnlyScanIds([...read], ownBrand)) textIds.add(id);
    await patchAnswers(history, textIds);
    // Retest 3 (T4): canonical, merged names; non-competitors dropped; rank,
    // rankTotal and ownSubjectOnly derived. The view is built after, so the
    // competitor table of an older scan uses the same names as today's.
    normalizeScans([...read], ownBrand);
    const view = buildEffectiveScan(history, activeIds, ownBrand, hidden, { atOrBefore: scan.completedAt, legacyCompetitors: scan.competitorResults })
      || { results: [], competitorResults: [] };
    const resolveName = tableNameResolver((view.competitorResults || []).filter((c) => !c.isOwn).map((c) => c.name));

    // This scan's own changes (N23): each prompt it covered against that
    // prompt's previous delivered answer, competitor moves included.
    // Retest 4 (U15): a scan's changes are listed as recorded, over every
    // non-deleted prompt (paused ones too), the set its Scan History count
    // uses, so pausing a prompt changes neither the count nor the list.
    const recordedIds = new Set(prompts.filter((p) => !p.locked).map((p) => p._id.toString()));
    const pausedCount = prompts.filter((p) => p.active === false && !p.locked).length;
    let changes = null;
    if (baseline) {
      // Not asked for.
    } else if (pointIdx === 0) {
      const latest = dash.recentScans[0];
      const eff = buildEffectiveScan(dash.carryScans, activeIds, ownBrand, hidden, { legacyCompetitors: latest.competitorResults });
      const brandName = brandDisplayName(eff?.results || [], tracker.domain);
      changes = recordedStateChanges(latest, dash.recentScans[1] || null, dash.carryScans, {
        pausedCount, recordedIds, hiddenNames: hidden, ownBrand, brandName, resolveName, domain: tracker.domain,
        activeChanges: pausedCount === 0
          ? currentStateChanges(latest, dash.recentScans[1] || null, dash.carryScans, eff, {
            activeIds, hiddenNames: hidden, ownBrand, brandName, resolveName, domain: tracker.domain,
          })
          : null,
      });
    } else if (pointIdx > 0) {
      changes = trendPointChanges(dash.recentScans, pointIdx, dash.carryScans, {
        activeIds: recordedIds, hiddenNames: hidden, ownBrand, brandName: brandDisplayName(view.results, tracker.domain), resolveName, domain: tracker.domain,
      });
    } else {
      // The previous FULL scan, for the scan-wide "X gained N mentions" items.
      changes = computeChanges(scan, previousFull, history, {
        activeIds: recordedIds, hiddenNames: hidden, ownBrand, brandName: brandDisplayName(view.results, tracker.domain), resolveName, domain: tracker.domain,
      });
    }

    if (changesOnly) {
      return res.json({ scanDate: scan.completedAt.toISOString(), scanId: scan._id.toString(), changes });
    }

    // Build promptPlatforms map: { promptId → platforms[] }
    const promptPlatforms = {};
    for (const result of view.results) {
      const promptId = result.promptId?.toString();
      if (!promptId) continue;
      promptPlatforms[promptId] = (result.platforms || []).map((pl) => ({
        platformId: pl.platformId,
        mentioned: pl.mentioned,
        position: pl.position ?? null,
        cited: pl.cited,
        citationCount: pl.citationCount || 0,
        citedUrls: pl.citedUrls || [],
        // Retest 3 (T4): named as the competitor table names them.
        brandRanking: (pl.brandRanking || []).map((b) => ({
          ...b, brandName: !b.isTargetBrand && typeof b.brandName === 'string' ? resolveName(b.brandName) : b.brandName,
        })),
        // Retest 3 (R1/T6): real place and the subject-only flag.
        ...realRankOf(pl),
        ownSubjectOnly: pl.ownSubjectOnly === true,
        ...(baseline ? {} : { aiResponse: pl.aiResponse || '' }),
        // UX audit (H8): no mention spans here (every prompt of the scan);
        // the prompt history serves them (see formatTrackedPrompts).
        sentiment: pl.sentiment || null,
        sentimentScore: pl.sentimentScore ?? null,
        error: pl.error || false,
        // Google surfaces: no AI answer shown (neutral, see formatTrackedPrompts).
        noAnswer: !!pl.noAnswer,
        ...(baseline ? {} : { fanoutQueries: pl.fanoutQueries || [] }),
        ...(pl.modelVariant ? { modelVariant: pl.modelVariant } : {}),
        // Tracker 2.0 (T4): source label plus the compact evidence (sources).
        ...require('../services/aiTrackerAnswerSource').answerSourceFields(pl, { evidence: !baseline }),
        // F11-02: see buildDashboardResponse for rationale.
        ...(pl.fanoutUnavailable ? { fanoutUnavailable: true } : {}),
        ...(pl.analysisDegraded ? { analysisDegraded: true } : {}),
        ...(pl.rankMethod ? { rankMethod: pl.rankMethod } : {}),
        // Tracker 2.0 (T4): not asked on this scan, its last answer shown.
        ...carriedFields(pl),
      }));
    }

    res.json({
      scanDate: scan.completedAt.toISOString(),
      scanId: scan._id.toString(),
      trigger: scan.trigger || null,
      unranked: isUnrankedScan(scan),
      promptPlatforms,
      ...(baseline ? {} : { competitorResults: view.competitorResults || [], changes }),
    });
  } catch (err) {
    console.error('getScanDetails error:', err.message);
    res.status(500).json({ error: 'Failed to fetch scan details' });
  }
};

// ─── GET /:wn/ai-tracker[/monitors/:monitorId]/changes?from=ID&to=ID ─────────
// UX audit H2 (Dec 2026): "What changed" for any comparison the dashboard's
// range picker makes, not only the last scan against the one before. The
// per-answer changes between two FULL scans of this tracker, by the same
// computeChanges the dashboard uses:
//  - start: the monitor as it stood right after `from` (each active prompt's
//    latest delivered answer at or before it, buildEffectiveScan);
//  - end: as it stood right after `to`; when `to` is the newest full scan,
//    the current state instead (later single-prompt scans included), which is
//    what the dashboard's cards and tables show for that range.
// Scan-wide totals are left out (`totals: false`): the page derives brand
// totals from its competitor table rows, so the two always agree (H1).
// Bounded like scan-details: a 90-day window before `from`, at most 200
// scans, and answer text read only for the scans the two views use.
// Response: { from: { scanId, date }, to: { scanId, date }, changes }.
const getRangeChanges = async (req, res) => {
  try {
    const workspace = req.workspace;
    const from = typeof req.query.from === 'string' ? req.query.from : '';
    const to = typeof req.query.to === 'string' ? req.query.to : '';
    if (!from || !to) return res.status(400).json({ error: 'from and to scan ids are required' });
    if (!isValidObjectId(from) || !isValidObjectId(to)) return res.status(400).json({ error: 'Invalid scan id' });
    if (from === to) return res.status(400).json({ error: 'Pick two different scans' });

    const tracker = req.params.monitorId
      ? await resolveMonitor(req, workspace, res)
      : await resolveTracker(workspace, res);
    if (!tracker) return; // already answered

    const [fromScan, toScan] = await Promise.all([
      AiTrackerScan.findOne({ _id: from, trackerId: tracker._id, status: 'ready', ...FULL_SCAN }).select('_id completedAt').lean(),
      AiTrackerScan.findOne({ _id: to, trackerId: tracker._id, status: 'ready', ...FULL_SCAN }).select('_id completedAt').lean(),
    ]);
    if (!fromScan || !toScan || !fromScan.completedAt || !toScan.completedAt) {
      return res.status(404).json({ error: 'Scan not found' });
    }
    if (fromScan.completedAt >= toScan.completedAt) {
      return res.status(400).json({ error: 'The first scan must be earlier than the second' });
    }

    const newestFull = await AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready', ...FULL_SCAN })
      .sort({ completedAt: -1 }).select('_id').lean();
    const toIsNewest = !!newestFull && String(newestFull._id) === String(toScan._id);

    const prompts = await AiTrackerPrompt.find({ trackerId: tracker._id }).select('_id active locked').lean();
    const activeIds = new Set(prompts.filter((p) => p.active !== false && !p.locked).map((p) => p._id.toString()));
    const hidden = Array.isArray(tracker.dismissedCompetitors) ? tracker.dismissedCompetitors : [];
    const ownBrand = extractBrand(tracker.domain);
    const windowStart = new Date(fromScan.completedAt.getTime() - 90 * 24 * 60 * 60 * 1000);
    const history = await AiTrackerScan.find({
      trackerId: tracker._id, status: 'ready',
      completedAt: toIsNewest ? { $gte: windowStart } : { $gte: windowStart, $lte: toScan.completedAt },
    }).sort({ completedAt: -1 }).limit(200).select(SCAN_WITHOUT_ANSWERS).lean();

    // The scans each view reads (each active prompt's latest delivered answer
    // at or before the moment): only these get their answer text (the
    // re-measure across the counting-rule change needs it) and are normalized.
    const sourcesAt = (atOrBefore) => {
      const sources = new Set();
      const seen = new Set();
      for (const s of history) {
        if (atOrBefore && (!s.completedAt || s.completedAt > atOrBefore)) continue;
        for (const r of s.results || []) {
          const pid = r.promptId?.toString();
          if (!pid || seen.has(pid) || !activeIds.has(pid) || !promptDelivered(r)) continue;
          seen.add(pid);
          sources.add(s);
        }
      }
      return sources;
    };
    const endAt = toIsNewest ? null : toScan.completedAt;
    const read = new Set([...sourcesAt(fromScan.completedAt), ...sourcesAt(endAt)]);
    await patchAnswers([...read], new Set([...read].map((s) => String(s._id))));
    normalizeScans([...read], ownBrand);

    const startView = buildEffectiveScan(history, activeIds, ownBrand, hidden, { atOrBefore: fromScan.completedAt });
    const endView = buildEffectiveScan(history, activeIds, ownBrand, hidden, endAt ? { atOrBefore: endAt } : {});
    // Dec 19 QA (C2): only the engines both ends share with the same method
    // (app or API) are compared; none shared = a new baseline, no changes.
    const scanById = (id) => history.find((s) => String(s._id) === String(id)) || null;
    const comparison = aiTrackerView.compareEngineSets(scanById(toScan._id) || endView, scanById(fromScan._id) || startView);
    let changes = [];
    if (startView && endView) {
      const resolveName = tableNameResolver((endView.competitorResults || []).filter((c) => !c.isOwn).map((c) => c.name));
      // Prompts whose end answer came from a single-prompt scan after `to`
      // (only when `to` is the newest full scan): "From a single-prompt scan".
      const refreshedIds = toIsNewest
        ? refreshedPromptTimes(history, { completedAt: toScan.completedAt }, activeIds)
        : null;
      changes = computeChanges(
        { results: endView.results, completedAt: toScan.completedAt },
        { results: startView.results, completedAt: fromScan.completedAt },
        null,
        {
          activeIds, hiddenNames: hidden, refreshedIds, ownBrand,
          brandName: brandDisplayName(endView.results, tracker.domain), resolveName, domain: tracker.domain,
          totals: false,
          // Tracker 2.0 (T4): the start view's sources, for carried end answers.
          sourceScans: history,
          comparison,
        },
      );
    }

    res.json({
      from: { scanId: String(fromScan._id), date: fromScan.completedAt.toISOString() },
      to: { scanId: String(toScan._id), date: toScan.completedAt.toISOString() },
      changes,
      // Dec 19 QA (C2): { engines, excluded, newBaseline, changed, baselineReason } or null.
      comparison: comparison || null,
      // Dec 19 QA (M6): finished scans only; a running scan is not in this list.
      scanRunning: scanStillRunning(tracker, newestFull),
      basedOnScanId: String(toScan._id),
    });
  } catch (err) {
    console.error('getRangeChanges error:', err.message);
    res.status(500).json({ error: 'Failed to fetch changes' });
  }
};

// ─── Rec 11: "Track this keyword" — content-scoped opt-in tracking ─────────
// Links a content's primary keyword (+ up to 2 stored fanout queries) to the
// workspace's AiTracker as ordinary prompts, which the weekly scheduler then
// scans.
// AI Search audit B10 / D7: scheduled weekly scans are ZERO-CREDIT (executeScan
// step 4 bills only on-demand force/single runs), so nothing here or at scan
// time charges credits for tracking. This endpoint only spends the monthly
// prompt quota, and only for prompts it actually creates.
// Idempotent: a call on a healthy link returns current state, adds nothing.

// Namespace require (not destructured) so tests can stub the helpers.
const trackerSeries = require('../services/trackerSeriesService');
const { can: canPolicy } = require('../middleware/permissions.policy');
const { analysedPrimaryKeyword } = require('../services/termPhraseGate');

// AI Search audit B8: lean projected read. The handler never saves the
// hydrated document (save() re-validated every stored path and could fail
// after prompts were created and counted).
// AI Search re-trace N-B2: plus the analysed keyword the fanout queries
// belong to (analyzedInputs, or the legacy benchmark / brief keyword).
// ═══════════════════════════════════════════════════════════════════════════
// PROMPT ANSWER HISTORY (QA S6)
// ═══════════════════════════════════════════════════════════════════════════

// The prompt detail showed only the newest answer, and the date picker works
// in whole days, so two scans on one day could not be told apart. This returns
// the prompt's earlier answers, one entry per scan, newest first.
const PROMPT_HISTORY_MAX = 20;

const getPromptHistory = async (req, res) => {
  try {
    const tracker = await resolveMonitor(req, req.workspace, res);
    if (!tracker) return;
    const { promptId } = req.params;
    if (!isValidObjectId(promptId)) return res.status(400).json({ error: 'Invalid prompt id' });
    // Test report v3 (UX #1): corrections too, applied below like the dashboard.
    const prompt = await AiTrackerPrompt.findOne({ _id: promptId, trackerId: tracker._id }).select('prompt corrections').lean();
    if (!prompt) return res.status(404).json({ error: 'Prompt not found' });

    const requested = parseInt(req.query.limit, 10);
    const limit = Math.min(PROMPT_HISTORY_MAX, Math.max(1, Number.isFinite(requested) ? requested : 10));
    // Only this prompt's result of each scan is read ($elemMatch), and a few
    // extra scans are fetched because a scan where every engine failed for
    // this prompt is skipped (nothing was answered).
    const scans = await AiTrackerScan.find({ trackerId: tracker._id, status: 'ready', 'results.promptId': prompt._id })
      .sort({ completedAt: -1 })
      .limit(limit * 2)
      .select({ completedAt: 1, trigger: 1, results: { $elemMatch: { promptId: prompt._id } } })
      .lean();
    // Tracker 2.0 (T4): a carried answer's text lives in its source scan.
    await trackerCarry.patchCarriedAnswers(scans);
    // Retest 3 (T4/R1/T6): canonical, merged brand names (the answers are
    // loaded, so integration partners and sources drop out too), the real
    // rank and the subject-only flag, as on the dashboard.
    const ownBrand = extractBrand(tracker.domain);
    normalizeScans(scans, ownBrand);
    // Test report v3 (UX #1, H1, lane E): the answer view shows the team's
    // corrections and the subject-only rule (with aliases) like the dashboard.
    promptRules.applyReadRules(scans, { tracker, prompts: [prompt] });
    // Fix round (VERIFY-1 #7, T4): names spelled as the competitor table
    // spells them. The table is the latest full scan's competitor totals (one
    // small indexed read, cleaned like the scan-wide totals): the dashboard's
    // table is built from the same answers for every prompt that scan asked.
    // Rebuilding the dashboard's whole view here would cost its full load.
    const latestFull = await AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready', ...FULL_SCAN })
      .sort({ completedAt: -1 }).select('competitorResults').lean();
    const resolveName = tableNameResolver(
      (latestFull?.competitorResults || [])
        .filter((c) => c && !c.isOwn && typeof c.name === 'string' && !isPublisherName(c.name, ownBrand) && !(ownBrand && isSameBrand(c.name, ownBrand)))
        .map((c) => canonicalBrandName(c.name) || c.name),
    );

    const entries = [];
    for (const scan of scans) {
      const r = (scan.results || [])[0];
      if (!r || !promptDelivered(r)) continue;
      entries.push({
        scanId: scan._id.toString(),
        completedAt: scan.completedAt ? new Date(scan.completedAt).toISOString() : null,
        trigger: scan.trigger || null,
        platforms: (r.platforms || []).map((pl) => ({
          platformId: pl.platformId,
          mentioned: !!pl.mentioned,
          cited: !!pl.cited,
          position: pl.position ?? null,
          sentiment: pl.sentiment || null,
          sentimentScore: pl.sentimentScore ?? null,
          aiResponse: pl.aiResponse || '',
          // UX audit (H8): mention spans into aiResponse (see formatTrackedPrompts).
          mentions: aiTrackerView.mentionSpansOf(pl, ownBrand, resolveName),
          citedUrls: pl.citedUrls || [],
          fanoutQueries: pl.fanoutQueries || [],
          brandRanking: (pl.brandRanking || []).map((b) => ({
            brandName: !b.isTargetBrand && typeof b.brandName === 'string' ? resolveName(b.brandName) : b.brandName,
            isTargetBrand: !!b.isTargetBrand,
            mentionCount: b.mentionCount ?? 1,
          })),
          ...realRankOf(pl),
          ownSubjectOnly: pl.ownSubjectOnly === true,
          // Test report v3 (H1, UX #1): as on the dashboard rows.
          ...(pl.subjectRule ? { subjectRule: pl.subjectRule } : {}),
          ...(pl.mentionedAsSubject ? { mentionedAsSubject: true } : {}),
          ...(pl.correction ? { correction: pl.correction } : {}),
          error: !!pl.error,
          // Google surfaces: no AI answer shown (neutral, not an error).
          noAnswer: !!pl.noAnswer,
          analysisDegraded: !!pl.analysisDegraded,
          modelVariant: pl.modelVariant || null,
          // Tracker 2.0 (T4): source label plus the compact evidence (sources).
          ...require('../services/aiTrackerAnswerSource').answerSourceFields(pl, { evidence: true }),
          // Served on the dashboard and scan details already; the answer
          // view reads them here too (place badges need text-order ranks).
          ...(pl.rankMethod ? { rankMethod: pl.rankMethod } : {}),
          ...(pl.fanoutUnavailable ? { fanoutUnavailable: true } : {}),
          // Tracker 2.0 (T4): not asked on this scan, its last answer shown.
          ...carriedFields(pl),
        })),
      });
      if (entries.length >= limit) break;
    }
    res.json({ promptId: prompt._id.toString(), prompt: prompt.prompt, entries });
  } catch (err) {
    console.error('[ai-tracker] getPromptHistory error:', err.message);
    res.status(500).json({ error: 'Failed to load the answer history' });
  }
};

const TRACK_CONTENT_FIELDS = '_id workspaceId locked targetKeywords trackedPrompts trackedTrackerId aiConversations.fanout_queries.query analyzedInputs.keywords benchmark.keywords contentBrief.keyword';
const TRACK_TRACKER_FIELDS = '_id scanStatus nextScanAt';
const PROMPT_COUNTER = 'aiTrackerPromptsCreated';
const PROMPT_LIMIT_KEY = 'maxAiTrackerPromptsPerMonth';
const PROMPT_LIMIT_TYPE_KEY = 'aiTrackerPromptLimitType';

const normPrompt = (s) => String(s == null ? '' : s).trim().toLowerCase();

// How much a follow-up reads like a person's question: 0 = it ends with a
// question mark, 1 = it opens with a question word, 2 = a raw search string.
function followUpRank(q) {
  if (/[?？؟]["'”’»)]*$/.test(q)) return 0;
  return isQuestionKeyword(q) ? 1 : 2;
}

// Primary target keyword + up to 2 fanout queries from the stored
// conversations (dedup case-insensitively, cap 3). Some follow-ups are the raw
// searches an AI engine made ("kidney stone size mm passage"), and nobody asks
// an assistant like that: questions come first, over all conversations and in
// their order, and raw searches only fill what is left.
function buildTrackPrompts(primary, aiConversations) {
  const followUps = (aiConversations || [])
    .flatMap((conv) => conv?.fanout_queries || [])
    .map((fq) => String(fq?.query || '').trim())
    .filter((q) => q && q.length <= 500)
    .map((q) => ({ q, rank: followUpRank(q) }))
    .sort((a, b) => a.rank - b.rank); // stable: the order inside a rank stays
  const prompts = [primary];
  for (const { q } of followUps) {
    if (prompts.length >= 3) break;
    if (!prompts.some((p) => normPrompt(p) === normPrompt(q))) prompts.push(q);
  }
  return prompts;
}

// AI Search audit B7: the monthly prompt quota is checked here, for the exact
// number of prompts this call creates, instead of by rq() on the route. rq()
// 429'd calls that would create nothing (already tracked, or the keyword
// already a prompt) and checked the Phase 17 workspace ceiling for one prompt
// only. Same resolution as middleware/tierEnforcement.js requireQuota (its
// pieces are not exported, keep the two in step): quotaSource override,
// Phase 17 ceiling, unlimited, lifetime per user vs monthly per org, and the
// same fail-open on lookup errors.
// → { tierQuota } (null = do not count) or { deny: <429 body> }
async function checkTrackPromptQuota(req, workspace, tierInfo, count) {
  try {
    const orgId = workspace.organizationId;
    const tier = tierInfo?.tier;
    const config = tierInfo?.config;
    if (!orgId || !config) return { tierQuota: null };

    let activeConfig = config;
    let activeTier = tier;
    const quotaSource = req.body?.quotaSource;
    if (quotaSource === 'free' && tier !== 'free') {
      const freeConfig = await tierService.getTierConfig('free');
      if (!freeConfig) return { tierQuota: null };
      activeConfig = freeConfig;
      activeTier = 'free';
    }
    // P17: a withheld Free bundle has a Free tracker prompt allowance of 0.
    if (activeTier === 'free') activeConfig = await freeBundle.applyToFreeConfig(activeConfig, { req });

    let wsQuota = {};
    const wsLimits = await workspaceQuotaService.resolveWorkspacePlanLimits(workspace._id, { organizationId: workspace.organizationId });
    if (wsLimits) {
      const wsPeriod = tierService.getPeriod('monthly');
      const wsLimit = wsLimits[PROMPT_LIMIT_KEY];
      if (wsLimit != null) {
        const wsUsed = await WorkspaceUsageTracker.getCount(workspace._id, PROMPT_COUNTER, wsPeriod);
        if (wsUsed + count > wsLimit) {
          return {
            deny: {
              error: 'Client plan limit reached for this workspace',
              code: 'QUOTA_EXCEEDED',
              quota: { limit: wsLimit, used: wsUsed, requested: count, scope: 'workspace', limitKey: PROMPT_LIMIT_KEY, limitType: 'monthly' },
            },
          };
        }
      }
      wsQuota = { workspaceId: workspace._id, workspacePeriod: wsPeriod };
    }

    const userId = req.user?.userId;
    const limit = activeConfig[PROMPT_LIMIT_KEY];
    if (limit == null) {
      return { tierQuota: { orgId, userId, counterKey: PROMPT_COUNTER, period: null, isUserLevel: false, ...wsQuota } };
    }
    const limitType = activeConfig[PROMPT_LIMIT_TYPE_KEY] || 'monthly';
    const isUserLevel = limitType === 'lifetime' && !!userId;
    const period = tierService.getPeriod(limitType);
    const used = isUserLevel
      ? await UserUsageTracker.getCount(userId, PROMPT_COUNTER)
      : await UsageTracker.getCount(orgId, PROMPT_COUNTER, period);
    if (used + count > limit) {
      // P17: a withheld Free bundle says why the allowance is 0.
      const withheld = freeBundle.isWithheldLimit(activeConfig, PROMPT_LIMIT_KEY);
      return {
        deny: {
          error: withheld ? freeBundle.WITHHELD_ERROR : 'Tracking these prompts would go over your plan\'s monthly prompt limit',
          code: 'QUOTA_EXCEEDED',
          quota: {
            limit, used, requested: count, tier: activeTier, limitKey: PROMPT_LIMIT_KEY, limitType,
            upgradeHint: tierService._upgradeHint(tier, PROMPT_LIMIT_KEY),
            ...(withheld ? { freeBundleWithheld: true } : {}),
          },
        },
      };
    }
    return { tierQuota: { orgId, userId, counterKey: PROMPT_COUNTER, period, limit, used, isUserLevel, ...wsQuota } };
  } catch (err) {
    console.error('[trackContentKeyword] quota check failed:', err.message);
    return { tierQuota: null };
  }
}

const trackContentKeyword = async (req, res) => {
  try {
    const workspace = req.workspace;
    const content = await Content.findByNumber(workspace._id, req.params.contentNumber)
      .select(TRACK_CONTENT_FIELDS).lean();
    if (!content) return res.status(404).json({ error: 'Content not found' });
    // B4: same lock gate as getContent — no keyword tracking on locked content
    // (it mutates content.trackedPrompts and consumes tracker quota).
    if (content.locked) return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });

    // AI Search audit B1 / D5: weekly tracking needs a paid org. executeScan
    // step 2a refuses and unschedules scheduled scans for an org-less
    // workspace or a Free-tier org, so prompts created here would never be
    // scanned while still spending prompt slots. Refuse before any write.
    const orgId = workspace.organizationId || null;
    const tierInfo = orgId ? await tierService.getOrgTierConfig(orgId) : null;
    if (!orgId || tierInfo?.tier === 'free') {
      return res.status(403).json({
        error: 'Weekly keyword tracking needs a paid plan. Upgrade to track this keyword.',
        code: 'TRACKING_REQUIRES_PAID_PLAN',
      });
    }
    const tierConfig = tierInfo?.config || null;

    const primary = ((content.targetKeywords || [])[0] || '').trim();
    if (!primary) {
      return res.status(400).json({ error: 'This article has no target keyword to track.', code: 'NO_KEYWORD' });
    }

    // AI Search audit B2: while the primary keyword is unchanged the article
    // keeps (and here repairs) its current prompt set. A changed keyword
    // rebuilds the set from the new keyword.
    const tracked = (Array.isArray(content.trackedPrompts) ? content.trackedPrompts : [])
      .map((p) => String(p == null ? '' : p).trim()).filter(Boolean);
    const keywordUnchanged = tracked.length > 0 && normPrompt(tracked[0]) === normPrompt(primary);
    // AI Search re-trace N-B2: the stored fanout queries belong to the keyword
    // that was last analysed. They are added only when that is the current
    // primary keyword; otherwise ("Track the new keyword" before a
    // re-analysis) the set is the primary keyword alone, never off-topic
    // prompts of the old keyword that would spend quota and fill the trend.
    const fanoutsMatch = analysedPrimaryKeyword(content) === normPrompt(primary);
    const prompts = keywordUnchanged ? tracked : buildTrackPrompts(primary, fanoutsMatch ? content.aiConversations : []);

    // The linked monitor first; else the workspace's (same pick as resolveTracker).
    let tracker = null;
    if (content.trackedTrackerId) {
      tracker = await AiTracker.findOne({ _id: content.trackedTrackerId, workspaceId: workspace._id })
        .select(TRACK_TRACKER_FIELDS).lean();
    }
    if (!tracker) {
      tracker = await AiTracker.findOne({ workspaceId: workspace._id }).select(TRACK_TRACKER_FIELDS).lean();
    }

    // AI Search audit B9 / D6: creating a monitor is Admin+ (tracker.manageMonitor,
    // like POST /ai-tracker/setup) and goes through setup's checks: a valid
    // domain and the maxAiTrackerMonitors cap. The monitor itself is created
    // only after the prompt checks below pass.
    let newTrackerDomain = null;
    if (!tracker) {
      if (!canPolicy(req.workspaceRole, 'tracker.manageMonitor')) {
        return res.status(409).json({
          error: 'Ask a workspace admin to set up AI Tracker first.',
          code: 'TRACKER_SETUP_REQUIRED',
          needsAdmin: true,
        });
      }
      newTrackerDomain = await trackerSeries.resolveSiteDomain(workspace._id);
      if (!newTrackerDomain) {
        return res.status(409).json({
          error: 'Set up AI Tracker or add your site before tracking keywords.',
          code: 'TRACKER_SETUP_REQUIRED',
          needsAdmin: false,
        });
      }
      const monitorCap = tierConfig?.maxAiTrackerMonitors;
      if (monitorCap != null) {
        const monitorCount = await AiTracker.countDocuments({ workspaceId: workspace._id });
        if (monitorCount >= monitorCap) {
          return res.status(429).json({
            error: `Your ${planLabel(tierInfo.tier)} plan allows up to ${monitorCap} AI Tracker monitor${monitorCap !== 1 ? 's' : ''} per workspace.`,
            code: 'QUOTA_EXCEEDED',
            quota: { limit: monitorCap, used: monitorCount, tier: tierInfo.tier, limitKey: 'maxAiTrackerMonitors' },
          });
        }
      }
    }

    // AI Search audit B2: classify against the monitor's prompts, active or
    // not. Missing → create. Paused (active:false) → reactivate. Locked by a
    // downgrade → cannot be reactivated here, reported back.
    const existing = tracker
      ? await AiTrackerPrompt.find({ trackerId: tracker._id }).select('_id prompt active locked frequency').lean()
      : [];
    const byText = new Map();
    for (const p of existing || []) byText.set(normPrompt(p.prompt), p);
    const toCreate = [];
    const toReactivate = [];
    const lockedPrompts = [];
    for (const p of prompts) {
      const doc = byText.get(normPrompt(p));
      if (!doc) toCreate.push(p);
      else if (doc.locked === true) lockedPrompts.push(p);
      else if (doc.active === false) toReactivate.push(doc);
    }

    // Healthy link: same monitor (still scheduled), keyword unchanged, every
    // prompt present. Report state; no write, no quota.
    // AI Search re-trace N-B3: a link whose only problem is a prompt locked by
    // a plan downgrade is answered the same way. Nothing here can unlock it, so
    // it does not create or relink; it reports the locked prompts and the
    // tracking (state prompts_locked), so Track again no longer loops.
    const sameTracker = !!(tracker && content.trackedTrackerId
      && String(content.trackedTrackerId) === String(tracker._id));
    if (sameTracker && keywordUnchanged && tracker.nextScanAt
        && toCreate.length === 0 && toReactivate.length === 0) {
      return res.json({
        enabled: true,
        prompts,
        created: 0,
        reactivated: 0,
        lockedPrompts,
        alreadyTracking: true,
        frequency: 'Weekly',
        scheduledScansFree: true,
        tracking: await trackerSeries.trackingForContent(workspace, content),
      });
    }

    let tierQuota = null;
    if (toCreate.length > 0) {
      const quota = await checkTrackPromptQuota(req, workspace, tierInfo, toCreate.length);
      if (quota.deny) return res.status(429).json(quota.deny);
      tierQuota = quota.tierQuota;
    }

    // Per-monitor active-prompt cap (addPrompt F4-15). Reactivations count
    // too, like updatePrompt's F5-02 check.
    const adding = toCreate.length + toReactivate.length;
    const promptCap = tierConfig?.maxAiTrackerPromptsPerMonitor;
    if (adding > 0 && promptCap != null) {
      const active = tracker
        ? await AiTrackerPrompt.countDocuments({ trackerId: tracker._id, active: { $ne: false }, locked: { $ne: true } })
        : 0;
      if (active + adding > promptCap) {
        return res.status(429).json({
          error: `Your ${planLabel(tierInfo.tier)} plan allows up to ${promptCap} active prompts per monitor.`,
          code: 'PROMPT_CAP_REACHED',
          quota: { limit: promptCap, used: active, tier: tierInfo.tier, limitKey: 'maxAiTrackerPromptsPerMonitor' },
        });
      }
    }

    // px/SPEC.md T1 (G4): creates (Weekly, 1 unit each) and reactivations (at
    // their cadence; Weekly on a weekly-only plan) count against the org's
    // active-prompt pool. Reactivations were unmetered before. A read-only
    // pre-check first, so a full pool never auto-creates the monitor below;
    // the writes then run under the pool lock with the exact check.
    const reactivateIds = toReactivate.map((d) => d._id);
    const poolDelta = async (cap) => {
      let units = toCreate.length;
      if (tracker && reactivateIds.length) {
        const weeklyOnly = cap && !cap.dailyAllowed;
        const docs = await AiTrackerPrompt.find({
          _id: { $in: reactivateIds }, trackerId: tracker._id, active: false, locked: { $ne: true },
        }).select('frequency').lean();
        units += docs.reduce((s, d) => s + promptCapacity.unitsOf(weeklyOnly ? 'Weekly' : d.frequency), 0);
      }
      return units;
    };
    if (orgId && promptCapacity.limitsOf(tierInfo).limitUnits != null) {
      const pre = await promptCapacity.capacity(orgId, { tierInfo });
      const deny = await promptCapacity.check(orgId, await poolDelta(pre), { cap: pre });
      if (deny) return res.status(deny.status).json(deny.body);
    }

    if (!tracker) {
      // Engines: setup's default (all, clamped to the tier). Name = domain.
      // No forced first scan (that path bills): the cron's scheduled scan is free.
      // Google surfaces: the 6 engine ids, clamped to the tier's engine cap,
      // engines this server can run first (defaultPlatformPick).
      const platformIds = [...PLATFORM_IDS];
      const maxPlatforms = tierConfig?.maxAiTrackerPlatforms ?? platformIds.length;
      try {
        const created = await AiTracker.create({
          workspaceId: workspace._id,
          name: newTrackerDomain,
          domain: newTrackerDomain,
          defaultModels: defaultPlatformPick(platformIds, maxPlatforms),
        });
        tracker = { _id: created._id, scanStatus: created.scanStatus, nextScanAt: created.nextScanAt };
      } catch (createErr) {
        // A concurrent click created it ({workspaceId, name} is unique): use it.
        if (createErr?.code !== 11000) throw createErr;
        tracker = await AiTracker.findOne({ workspaceId: workspace._id, name: newTrackerDomain })
          .select(TRACK_TRACKER_FIELDS).lean();
        if (!tracker) throw createErr;
      }
    }

    // createdOnPlan — same derivation as addPrompt (F5-01 semantics).
    let createdOnPlan = 'free';
    if (tierQuota?.isUserLevel) createdOnPlan = 'free';
    else if (tierInfo) createdOnPlan = tierInfo.tier === 'free' ? 'free' : 'paid';

    let created = 0;
    let reactivated = 0;
    const capped = await promptCapacity.withCapacity(orgId, poolDelta, async (cap) => {
      for (const p of toCreate) {
        try {
          await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: p, createdOnPlan });
        } catch (createErr) {
          // AI Search audit B8: E11000 on {trackerId, prompt} means a concurrent
          // call created it. It exists now: link it, do not count it.
          if (createErr?.code === 11000) continue;
          throw createErr;
        }
        created += 1;
        // One quota bump per prompt actually created.
        if (tierQuota) await tierService.incrementQuota(tierQuota);
      }

      if (reactivateIds.length > 0) {
        const reFilter = { _id: { $in: reactivateIds }, trackerId: tracker._id, active: false, locked: { $ne: true } };
        if (cap && !cap.dailyAllowed) {
          await AiTrackerPrompt.updateMany({ ...reFilter, frequency: 'Daily' }, { $set: { frequency: 'Weekly', cadenceBeforeClamp: 'Daily' } });
        }
        const r = await AiTrackerPrompt.updateMany(reFilter, { $set: { active: true, pausedBy: null, pausedAt: null } });
        reactivated = r?.modifiedCount ?? 0;
      }
    }, { tierInfo, req, action: 'aiTrackerTrackKeyword' });
    if (!capped.ok) return res.status(capped.status).json(capped.body);

    // Kick the scheduler (F19-04 idiom): idle/never-scanned trackers are not
    // selected by the cron until scanStatus is ready and nextScanAt is due.
    // Also when the cron unscheduled it (nextScanAt null, e.g. while on Free).
    if (created > 0 || reactivated > 0 || !tracker.nextScanAt) {
      const kick = { nextScanAt: new Date() };
      if (tracker.scanStatus === 'idle') kick.scanStatus = 'ready';
      await AiTracker.updateOne({ _id: tracker._id }, { $set: kick });
    }

    // AI Search audit B8: targeted write of the link only (no full-document
    // save()), and the monitor it belongs to (C2 trackedTrackerId).
    await Content.updateOne(
      { _id: content._id, workspaceId: workspace._id },
      { $set: { trackedPrompts: prompts, trackedTrackerId: tracker._id } },
    );

    const tracking = await trackerSeries.trackingForContent(workspace, {
      ...content, trackedPrompts: prompts, trackedTrackerId: tracker._id,
    });
    res.json({
      enabled: true,
      prompts,
      created,
      reactivated,
      lockedPrompts,
      frequency: 'Weekly',
      scheduledScansFree: true,
      tracking,
    });
  } catch (err) {
    console.error('trackContentKeyword error:', err.message);
    res.status(500).json({ error: 'Failed to track keyword' });
  }
};

// AI Search audit B2 / C5: unlink an article from tracking. Before this the
// link could never be removed from the editor. The prompts stay on the AI
// Tracker page (they can be shared with other articles or edited there).
// No quota and no plan gate: unlinking must work after a downgrade too.
const untrackContentKeyword = async (req, res) => {
  try {
    const workspace = req.workspace;
    const content = await Content.findByNumber(workspace._id, req.params.contentNumber)
      .select('_id locked').lean();
    if (!content) return res.status(404).json({ error: 'Content not found' });
    if (content.locked) return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });

    await Content.updateOne(
      { _id: content._id, workspaceId: workspace._id },
      { $set: { trackedPrompts: [], trackedTrackerId: null } },
    );
    res.json({ enabled: false });
  } catch (err) {
    console.error('untrackContentKeyword error:', err.message);
    res.status(500).json({ error: 'Failed to stop tracking' });
  }
};

module.exports = {
  getPromptHistory,
  // Legacy single-monitor
  getTracker,
  updateTracker,
  suggestPrompts,
  setup,
  getScanStatus,
  triggerScan,
  refreshPrompt,
  addPrompt,
  trackContentKeyword,
  untrackContentKeyword,
  updatePrompt,
  removePrompt,
  bulkDeletePrompts,
  addCompetitor,
  removeCompetitor,
  dismissSuggestedCompetitor,
  restoreSuggestedCompetitor,
  setActionItemState,
  // Test report v3 (UX #1, contract 1): answer corrections
  setPromptCorrection,
  bulkUpdatePrompts,
  executeScan,
  // Multi-monitor
  listMonitors,
  createMonitor,
  deleteMonitor,
  getMonitor,
  updateMonitor,
  updateOwnDomains, // v3 lane G, contract 2
  getMonitorScanStatus,
  triggerMonitorScan,
  addMonitorPrompt,
  updateMonitorPrompt,
  removeMonitorPrompt,
  bulkDeleteMonitorPrompts,
  addMonitorCompetitor,
  removeMonitorCompetitor,
  dismissMonitorSuggestedCompetitor,
  // Shared (works for both legacy and multi-monitor via req.params.monitorId)
  getScanDetails,
  getRangeChanges,
  // Report layer (client report "What's next" section, reportService):
  // pure function of a prompt's scan result vs its previous result —
  // safe to call at snapshot-generation time, no req/res involved.
  generatePromptSuggestions,
  // Dev helpers (no-op in production since _devTimeScale defaults to 1)
  setDevTimeScale,
  getDevTimeScale,
};

// Exported for F4-17 regression tests only — not part of the runtime API.
module.exports.__test = {
  htmlEscape, computeMetrics, computeTrendData, computeChanges, clampEnginesToTier,
  promptDelivered, deliveredPromptCount, buildEffectiveScan, refreshAllCooldownUntil,
  // Phase 2: pure scheduler + metrics seams
  computeWeightedVisibility, FREQ_DAYS, freqMsOf, cronToleranceMs, isPromptDue, advanceLastScannedAt,
  // Phase 4: recovery seam (also exercised through the trigger handlers)
  recoverStuckScans,
  // Retest 3 (lane B): dashboard, change list and scan-summary seams
  formatTrackedPrompts, pooledMetrics, realRankOf, promptCompetitorChips, isOwnBrandName,
  promptsDoneOf, monitorScoreTrend, scoreHistoryPoints, queuedScanProgress, scanStatusBody, scanReadyBody, scanReadyLink, topOwnChange, topScanChange, singleRefreshNotice, recordedStateChanges, scheduledScansAllowed, mergedCompetitorTotals, comparedAnswerScanIds,
  recordFullScanMetrics,
  // Retest 3 (low lane): T10 and L13 seams
  currentStateChanges, trendPointChanges, generateActionItems, carryAnchorOf,
  // UX audit (score lane, D1/D2)
  computePlatformStats, monitorCards, legacySubjectOnlyScanIds,
  // UX audit (changes lane): H1 wording, M13 refreshedAt
  countChangeText, refreshedPromptTimes,
  // Review fixes: monitor cards from answers (memo), the older trend carry,
  // the scan email's numbers.
  monitorCardFromAnswers, loadDashboardScans, scanEmailNumbers,
  clearMonitorCardMemo: () => cardMemo.clear(),
  monitorCardMemoSize: () => cardMemo.size,
  // Google surfaces (gsport): the noAnswer rules and the engine availability
  // seams.
  isUnrankedScan, PLATFORM_DISPLAY, deliveredAnswerKey, measuredAlike, crossesRuleChange,
  generatePromptSuggestions, computeAvailablePlatformIds, checkChosenPlatforms, defaultPlatformPick,
  unavailableEnginesError, trackerStateOf, ENGINES_UNAVAILABLE_MESSAGE, readGoogleCountry,
};
// Dec 19 QA (baseline lane): C2 comparison, M6 meta, Low running scan seams.
Object.assign(module.exports.__test, { trendPointBaseline, changesComparisonOf, runningScanEntry, scanStillRunning });
// UX audit (tables lane): the competitor table rows (previousVisibility, M1).
module.exports.__test.formatCompetitors = formatCompetitors;
// Tracker 2.0 (T4, tracker2-cadence lane): per-engine cadence and carry seams.
Object.assign(module.exports.__test, { tracker2Cadence, carriedFields, freshAnswerCount, earlierDate, patchAnswers, withoutCarried, carriedSameAsBefore });
Object.assign(module.exports.__test, { planLabel, promptChurnMessage });
// Test report v3 (lane E): UX #3 branded view, UX #1 corrections scan pick.
Object.assign(module.exports.__test, { brandedPromptView, correctionScanId });
// Test report v3 (lane F, M6): the free retry of a full scan's failed checks
// (both route families: resolveRouteTracker reads req.params.monitorId).
Object.assign(module.exports, { retryFailedChecks, executeRetryFailed });
// Client Dashboard (services/dashboardData/aiReader.js): the tracker's own formulas.
Object.assign(module.exports, { metricFormulas: { pooledMetrics, averageRealRank, realRankOf, engineMetrics } });
Object.assign(module.exports.__test, { failedChecksOfScan, failedChecksSummary, queuedRetryProgress, latestFullScanOf, FAILED_RETRY_MAX });
