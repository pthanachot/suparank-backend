'use strict';

/**
 * Search Clusters, stage "gather" (kc/SPEC-v3.md, pipeline step 1).
 *
 * Collects what the grouping step works from, cheapest source first, every
 * source fail-soft (gatherInputs never throws):
 *
 *  a. Google keywords: this workspace's own unlocked Keyword Research search
 *     of the topic (kr_history, $0), else a fresh global KeywordSearch row
 *     (cache, $0), else Labs related_keywords + keyword_suggestions (fresh,
 *     booked under the run's ledger ctx), else none. KR's row metrics are
 *     kept as they are. Nothing here writes a KR cache or history row, and no
 *     KR lookup quota is touched (tests/qaR11KeywordLookupPaths.test.js).
 *  b. "People also ask" questions from a fresh KeywordDetail row ($0).
 *  c. AI Tracker prompts of the workspace with their latest measured answer.
 *
 * Never logs or books user text (topic, keywords, prompts, domains).
 */

const KeywordResearchHistory = require('../../models/KeywordResearchHistory');
const KeywordSearch = require('../../models/KeywordSearch');
const KeywordDetail = require('../../models/KeywordDetail');
const AiTracker = require('../../models/AiTracker');
const AiTrackerPrompt = require('../../models/AiTrackerPrompt');
const AiTrackerScan = require('../../models/AiTrackerScan');
const keywordService = require('../keywordService');
const { COUNTRY_LOCALES_BY_NAME } = require('../../config/locales');
const evidence = require('./evidence');

const LOG = '[ai-search-clusters]';

/** KR's cache freshness window (keywordController CACHE_TTL_MS). */
const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** KR's current KeywordSearch row format (keywordController KEYWORD_ROWS_VERSION). */
const KEYWORD_ROWS_VERSION = 2;
/** KR's seed length bound (keywordController MAX_KEYWORD_LENGTH). */
const MAX_SEED_LENGTH = 200;

const LIMITS = Object.freeze({
  keywords: 150,
  questions: 10,
  trackedPrompts: 60,
  /** Latest ready scans read per tracker: a one-prompt scan must not hide the others' answers. */
  scansPerTracker: 3,
  fanoutQueries: 8,
  promptChars: 500,
});

/** The engine whose answer represents a tracked prompt, most evidence first (spec 1c). */
const TRACKED_ENGINE_PREFERENCE = Object.freeze(['chatgpt', 'ai_mode', 'perplexity', 'gemini', 'claude', 'ai_overview']);
/** Engines whose fanoutQueries are searches the engine really ran. */
const SEARCH_FANOUT_ENGINES = new Set(['chatgpt', 'gemini', 'claude']);

function freshSince() {
  return new Date(Date.now() - CACHE_TTL_MS);
}

function warn(step, what) {
  console.warn(`${LOG} gather ${step}: ${what}`);
}

function errName(err) {
  return (err && err.name) || 'Error';
}

// ─── Helpers (pure) ─────────────────────────────────────────────────────────

/** The KR history country code: upper case, GB → UK (KR stores the UK as 'UK'). */
function historyCountryCode(countryCode) {
  const code = typeof countryCode === 'string' ? countryCode.trim().toUpperCase() : '';
  return code === 'GB' ? 'UK' : code;
}

/** KR's pre-fold key (keywordController.legacyKeyword): trim, collapse, lower case. */
function legacyKeyword(input) {
  return String(input).trim().replace(/\s+/g, ' ').toLowerCase();
}

function seedKeys(topic) {
  const canonical = keywordService.canonicalKeyword(topic || '');
  const legacy = legacyKeyword(topic || '');
  return canonical === legacy ? [canonical] : [canonical, legacy];
}

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const INTENTS = new Set(['informational', 'commercial', 'transactional', 'navigational']);

/** A KR row (stored or mapped) → the run's keyword row. null when it has no keyword. */
function keywordRow(item, fallbackKeyword = '') {
  if (!item || typeof item !== 'object') return null;
  const keyword = String((typeof item.keyword === 'string' && item.keyword.trim()) ? item.keyword : fallbackKeyword || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!keyword) return null;
  const intent = typeof item.searchIntent === 'string' ? item.searchIntent.trim().toLowerCase() : '';
  return {
    keyword,
    volume: finiteOrNull(item.searchVolume),
    difficulty: finiteOrNull(item.keywordDifficulty),
    intent: INTENTS.has(intent) ? intent : null,
    cpc: finiteOrNull(item.cpc),
    source: 'google',
  };
}

/** Deduped by canonical keyword (first wins), volume desc with nulls last (stable), at most 150. */
function rankKeywords(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row) continue;
    const key = keywordService.canonicalKeyword(row.keyword);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const av = a.row.volume;
      const bv = b.row.volume;
      if (av === null && bv === null) return a.i - b.i;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (bv - av) || (a.i - b.i);
    })
    .slice(0, LIMITS.keywords)
    .map((x) => x.row);
}

/** A cached KeywordSearch row → keyword rows ([seedMetrics, ...relatedKeywords]). */
function rowsFromSearch(doc, seedKeyword) {
  const rows = [];
  const seed = keywordService.normalizeStoredItem(doc && doc.seedMetrics);
  if (seed) rows.push(keywordRow(seed, seedKeyword));
  for (const item of Array.isArray(doc && doc.relatedKeywords) ? doc.relatedKeywords : []) {
    rows.push(keywordRow(keywordService.normalizeStoredItem(item)));
  }
  return rankKeywords(rows);
}

// ─── a. Google keywords ─────────────────────────────────────────────────────

function unsupportedMarket(countryName, code) {
  const name = typeof countryName === 'string' ? countryName.trim() : '';
  return code === 'CN' || keywordService.DATAFORSEO_UNSUPPORTED_COUNTRIES.has(name);
}

/**
 * This workspace's own, unlocked history entry for the seed (canonical key,
 * then KR's pre-fold key). K1: another workspace's history never counts.
 */
async function ownHistory(workspaceId, keys, code) {
  if (!workspaceId) return null;
  for (const seedKeyword of keys) {
    const h = await KeywordResearchHistory.findOne({
      workspaceId, seedKeyword, country: code, locked: { $ne: true },
    }).select('seedKeyword country searchedAt').lean();
    if (h) return h;
  }
  return null;
}

async function freshSearchRow(seedKeyword, code) {
  return KeywordSearch.findOne({ seedKeyword, country: code, fetchedAt: { $gte: freshSince() } })
    .select('seedKeyword seedMetrics relatedKeywords rowsVersion fetchedAt')
    .lean();
}

/**
 * KR's resolveCountry falls back to the US for an unknown display name, so
 * Labs is only asked when the name is a known market matching the code.
 */
function marketMatches(countryName, code) {
  const entry = COUNTRY_LOCALES_BY_NAME[typeof countryName === 'string' ? countryName.trim() : ''];
  return !!entry && historyCountryCode(entry.country) === code;
}

function hasDataForSeo() {
  return !!(process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD);
}

/** Labs related_keywords + keyword_suggestions for the seed (both fail-soft). Never writes KR caches. */
async function fetchFresh(seed, countryName, ctx) {
  const [related, suggestions] = await Promise.allSettled([
    keywordService.fetchRelatedKeywords(seed, countryName, ctx || null),
    keywordService.fetchKeywordSuggestions(seed, countryName, ctx || null),
  ]);
  if (related.status === 'rejected') warn('related_keywords', `failed (${errName(related.reason)})`);
  if (suggestions.status === 'rejected') warn('keyword_suggestions', `failed (${errName(suggestions.reason)})`);
  const r = related.status === 'fulfilled' && related.value ? related.value : { seed: null, related: [] };
  const s = suggestions.status === 'fulfilled' && Array.isArray(suggestions.value) ? suggestions.value : [];
  const rows = [];
  if (r.seed) rows.push(keywordRow(r.seed, seed));
  for (const item of keywordService.mergeKeywordRows(r.related, s, seed)) rows.push(keywordRow(item));
  return rankKeywords(rows);
}

// D8: unavailable = the keyword source failed or is not set up (not an empty answer).
function noKeywords(unavailable = false) {
  const out = { keywords: [], source: 'none', fetchedAt: null };
  if (unavailable) out.unavailable = true;
  return out;
}

/**
 * Google keywords for the topic: kr_history → cache → fresh → none.
 * @returns {Promise<{ keywords: object[], source: string, fetchedAt: Date|null }>}
 */
async function gatherKeywords({ workspaceId, topic, countryCode, countryName, ctx }) {
  const code = historyCountryCode(countryCode);
  const keys = seedKeys(topic);
  const seed = keys[0];
  if (!seed || !code || seed.length > MAX_SEED_LENGTH || unsupportedMarket(countryName, code)) return noKeywords();

  // 1. kr_history: the workspace's own unlocked search whose rows are still fresh.
  try {
    const history = await ownHistory(workspaceId, keys, code);
    if (history) {
      const row = await freshSearchRow(history.seedKeyword, code);
      if (row) {
        const keywords = rowsFromSearch(row, history.seedKeyword);
        if (keywords.length > 0) return { keywords, source: 'kr_history', fetchedAt: row.fetchedAt || null };
      }
    }
  } catch (err) {
    warn('kr_history', `read failed (${errName(err)})`);
  }

  // 2. cache: a fresh global row in KR's current format (the run is paid).
  try {
    for (const key of keys) {
      const row = await freshSearchRow(key, code);
      if (!row) continue;
      const keywords = rowsFromSearch(row, key);
      // A fresh EMPTY row is KR's negative cache: the vendor had no data
      // within the hour, so a fresh call would most likely buy nothing.
      if (keywords.length === 0) return noKeywords();
      if (typeof row.rowsVersion === 'number' && row.rowsVersion >= KEYWORD_ROWS_VERSION) {
        return { keywords, source: 'cache', fetchedAt: row.fetchedAt || null };
      }
    }
  } catch (err) {
    warn('cache', `read failed (${errName(err)})`);
  }

  // 3. fresh: Labs, booked under the run's ctx. No KR cache, history or quota writes.
  if (!marketMatches(countryName, code)) return noKeywords();
  if (!hasDataForSeo()) return noKeywords(true);
  try {
    const keywords = await fetchFresh(seed, countryName, ctx);
    if (keywords.length > 0) return { keywords, source: 'fresh', fetchedAt: null };
  } catch (err) {
    warn('fresh', `failed (${errName(err)})`);
    return noKeywords(true);
  }
  return noKeywords();
}

// ─── b. Questions ───────────────────────────────────────────────────────────

/** "People also ask" questions of a fresh KeywordDetail row for the seed, max 10. $0. */
async function gatherQuestions({ topic, countryCode }) {
  const code = historyCountryCode(countryCode);
  const keys = seedKeys(topic);
  if (!keys[0] || !code) return [];
  try {
    const docs = await KeywordDetail.find({ keyword: { $in: keys }, country: code, fetchedAt: { $gte: freshSince() } })
      .select('keyword paaQuestions.question')
      .lean();
    const doc = keys.map((k) => docs.find((d) => d.keyword === k)).find(Boolean);
    const out = [];
    const seen = new Set();
    for (const q of Array.isArray(doc && doc.paaQuestions) ? doc.paaQuestions : []) {
      const text = typeof (q && q.question) === 'string' ? q.question.replace(/\s+/g, ' ').trim() : '';
      const key = text.toLowerCase();
      if (!text || seen.has(key)) continue;
      seen.add(key);
      out.push(text);
      if (out.length >= LIMITS.questions) break;
    }
    return out;
  } catch (err) {
    warn('questions', `read failed (${errName(err)})`);
    return [];
  }
}

// ─── c. Tracked prompts ─────────────────────────────────────────────────────

function measured(p) {
  return !!p && !p.error && !p.noAnswer;
}

/** The best measured platform result of one scan result, by TRACKED_ENGINE_PREFERENCE. */
function bestPlatform(platforms) {
  const list = Array.isArray(platforms) ? platforms.filter(measured) : [];
  for (const id of TRACKED_ENGINE_PREFERENCE) {
    const hit = list.find((p) => p.platformId === id);
    if (hit) return hit;
  }
  return null;
}

function cleanQueries(list) {
  const out = [];
  const seen = new Set();
  for (const q of Array.isArray(list) ? list : []) {
    if (typeof q !== 'string') continue;
    const text = q.replace(/\s+/g, ' ').trim().slice(0, 200);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= LIMITS.fanoutQueries) break;
  }
  return out;
}

function toDate(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * One tracked prompt's measured platform result → its tracker evidence
 * (types.ts Evidence, source 'tracker'). Citations come from the answer's
 * sources, then citedUrls. Brand: against the RUN's brand with evidence.js
 * (buildEvidence); with no run brand, the tracker's own cited / mentioned.
 * A carried answer has no text here: its mention is the tracker's own when
 * the run's brand is the tracker's domain, else false.
 */
function trackerEvidence(platform, { prompt, brandDomain, trackerDomain, answeredAt }) {
  const engine = platform.platformId;
  const urls = [
    ...(Array.isArray(platform.sources) ? platform.sources.map((s) => s && s.url) : []),
    ...(Array.isArray(platform.citedUrls) ? platform.citedUrls : []),
  ].filter((u) => typeof u === 'string' && u);
  const answer = typeof platform.aiResponse === 'string' ? platform.aiResponse : '';
  const brand = evidence.normalizeHost(brandDomain || '');
  const built = evidence.buildEvidence(
    {
      citedUrls: urls,
      answer,
      fanoutQueries: platform.fanoutQueries,
      // Titles of the tracker's cited pages (kc/SPEC-v4.md 1), matched by URL.
      sources: Array.isArray(platform.sources) ? platform.sources : [],
    },
    { engine, prompt, brandDomain: brand || null },
  );
  let brandCited = !!built.brandCited;
  let brandMentioned = !!built.brandMentioned;
  if (!brand) {
    brandCited = platform.cited === true;
    brandMentioned = platform.mentioned === true;
  } else if (!answer.trim()) {
    brandMentioned = brand === evidence.normalizeHost(trackerDomain || '') && platform.mentioned === true;
  }
  return {
    status: 'ok',
    reason: null,
    source: 'tracker',
    engine,
    prompt,
    citations: Array.isArray(built.citations) ? built.citations : [],
    brandCited,
    brandMentioned,
    aiSearches: Array.isArray(built.aiSearches) ? built.aiSearches.slice(0, LIMITS.fanoutQueries) : [],
    checkedAt: answeredAt,
  };
}

/**
 * The workspace's active, unlocked AI Tracker prompts (newest first, max 60),
 * each with its latest measured answer from the tracker's latest ready scans.
 */
async function gatherTracked({ workspaceId, brandDomain }) {
  if (!workspaceId) return [];
  try {
    const trackers = await AiTracker.find({ workspaceId }).select('_id domain').lean();
    if (trackers.length === 0) return [];
    const domainOf = new Map(trackers.map((t) => [String(t._id), t.domain || '']));
    const prompts = await AiTrackerPrompt.find({
      trackerId: { $in: trackers.map((t) => t._id) }, active: true, locked: { $ne: true },
    })
      .sort({ createdAt: -1, _id: -1 })
      .limit(LIMITS.trackedPrompts)
      .select('_id trackerId prompt')
      .lean();
    if (prompts.length === 0) return [];

    // Newest measured result per prompt, from each tracker's latest ready scans.
    const wanted = new Set(prompts.map((p) => String(p._id)));
    const latest = new Map();
    const trackerIds = [...new Set(prompts.map((p) => String(p.trackerId)))];
    await Promise.all(trackerIds.map(async (trackerId) => {
      let scans = [];
      try {
        scans = await AiTrackerScan.find({ trackerId, status: 'ready' })
          .sort({ completedAt: -1, _id: -1 })
          .limit(LIMITS.scansPerTracker)
          .select('completedAt results.promptId results.platforms')
          .lean();
      } catch (err) {
        warn('tracker scans', `read failed (${errName(err)})`);
        return;
      }
      for (const scan of scans) {
        for (const r of Array.isArray(scan.results) ? scan.results : []) {
          const id = r && r.promptId ? String(r.promptId) : '';
          if (!wanted.has(id) || latest.has(id)) continue;
          const best = bestPlatform(r.platforms);
          if (best) latest.set(id, { platform: best, completedAt: scan.completedAt });
        }
      }
    }));

    return prompts.map((p) => {
      const promptId = String(p._id);
      const trackerId = String(p.trackerId);
      const prompt = String(p.prompt || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.promptChars);
      const hit = latest.get(promptId);
      if (!hit) {
        return {
          promptId, trackerId, prompt, engine: null, cited: null, mentioned: null, answeredAt: null, fanoutQueries: [], evidence: null,
        };
      }
      const { platform } = hit;
      const answeredAt = toDate(platform.answeredAt)
        || toDate(platform.carriedFrom && platform.carriedFrom.answeredAt)
        || toDate(hit.completedAt);
      const ev = trackerEvidence(platform, {
        prompt, brandDomain, trackerDomain: domainOf.get(trackerId), answeredAt,
      });
      return {
        promptId,
        trackerId,
        prompt,
        engine: platform.platformId,
        cited: ev.brandCited,
        mentioned: ev.brandMentioned,
        answeredAt,
        fanoutQueries: SEARCH_FANOUT_ENGINES.has(platform.platformId) ? cleanQueries(platform.fanoutQueries) : [],
        evidence: ev,
      };
    }).filter((t) => t.prompt);
  } catch (err) {
    warn('tracker', `read failed (${errName(err)})`);
    return [];
  }
}

// ─── gatherInputs ───────────────────────────────────────────────────────────

async function settle(promise, fallback, step) {
  try {
    return await promise;
  } catch (err) {
    warn(step, `failed (${errName(err)})`);
    return fallback;
  }
}

/**
 * Stage "gather": every input of the grouping step, sources in parallel.
 * Never throws.
 *
 * @param {{ workspaceId, topic: string, countryCode: string, countryName: string,
 *   brandDomain?: string|null, ctx?: object|null }} args
 *   countryCode is the KR history code ('UK' for GB); countryName the display name.
 * @returns {Promise<{ keywords: object[], questions: string[], tracked: object[],
 *   inputs: { keywordSource, keywordsFetchedAt, googleKeywords, questions, trackedPrompts } }>}
 */
async function gatherInputs({ workspaceId, topic, countryCode, countryName, brandDomain = null, ctx = null } = {}) {
  const [kw, questions, tracked] = await Promise.all([
    settle(gatherKeywords({ workspaceId, topic, countryCode, countryName, ctx }), noKeywords(true), 'keywords'),
    settle(gatherQuestions({ topic, countryCode }), [], 'questions'),
    settle(gatherTracked({ workspaceId, brandDomain }), [], 'tracker'),
  ]);
  return {
    keywords: kw.keywords,
    questions,
    tracked,
    // D8: the keyword source errored, so "no data" is not the topic's fault.
    keywordsUnavailable: !!kw.unavailable,
    inputs: {
      keywordSource: kw.source,
      keywordsFetchedAt: kw.fetchedAt,
      googleKeywords: kw.keywords.length,
      questions: questions.length,
      trackedPrompts: tracked.length,
    },
  };
}

module.exports = {
  gatherInputs,
  // v4 mode "more": a fresh tracker read (free) beside the parent's pool.
  gatherTracked: (args) => settle(gatherTracked(args || {}), [], 'tracker'),
  LIMITS,
  TRACKED_ENGINE_PREFERENCE,
  __test: {
    gatherKeywords, gatherQuestions, gatherTracked, rankKeywords, keywordRow, bestPlatform, trackerEvidence, historyCountryCode,
  },
};
