'use strict';

/**
 * Pricing launch A2 / A4: the delta re-score and the partial free retry.
 *
 * A re-score is "against a fresh SERP": the SERP, crawl and brief steps run
 * again (a deliberate departure from SPEC A2's wording "reuse SERP", see the
 * lane NOTES: a re-score is asked for to see the current Google results).
 * What rarely changes is reused when it is recent and was complete:
 *   - the AI answers (conversations, answer analysis, format data) up to
 *     RESCORE_AI_MAX_AGE_DAYS old (default 14), for the same primary keyword,
 *     country and language. The engine is asked for no AI search
 *     (ai_search "skip"), which removes every AI engine call.
 *   - the volumes the article stored (discover keyword volumes, related
 *     search volumes, term volumes) up to 30 days old, for the same inputs.
 *     Discover skips its DataForSEO task (skip_volumes) and the engine gets
 *     them as known_volumes with volume_mode "cache_only".
 *
 * The price is unchanged (reScore, 10 credits). An older engine ignores the
 * new fields and runs the full pipeline; runAnalysis then uses the fresh
 * data (it reuses AI answers only when the engine answered "skipped").
 *
 * A free retry (A4) uses the same rules: the parts of the last run that
 * succeeded and are recent are reused, so a retry after an outline or
 * discover failure no longer pays for every AI engine again.
 *
 * Kill switch: DELTA_RESCORE=off makes every run a full run.
 */

const { analysisInputsOf, sameAnalysisInputs } = require('./analysisErrors');

const DAY_MS = 24 * 60 * 60 * 1000;
// The engine's volume cache TTL (EN/internal/volume/client.go cacheTTL).
const VOLUME_MAX_AGE_DAYS = 30;
// Bound the known_volumes payload (the engine seeds at most 2,000).
const MAX_KNOWN_VOLUMES = 1500;

function rescoreAiMaxAgeDays() {
  const n = Number(process.env.RESCORE_AI_MAX_AGE_DAYS);
  return Number.isFinite(n) && n >= 0 ? n : 14;
}

function deltaEnabled() {
  return String(process.env.DELTA_RESCORE || '').trim().toLowerCase() !== 'off';
}

const toMs = (d) => {
  const ms = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(ms) ? ms : NaN;
};

const degradedPartsOf = (content) =>
  (content && content.analysisDegraded && Array.isArray(content.analysisDegraded.parts)) ? Array.from(content.analysisDegraded.parts) : [];

/**
 * What a run of `content` may reuse. Returns
 *   { ai: boolean, volumes: boolean, aiAt: Date|null, volumesAt: Date|null }
 * Never throws.
 */
function deltaReuseOf(content, now = Date.now()) {
  const none = { ai: false, volumes: false, aiAt: null, volumesAt: null };
  try {
    if (!content || !deltaEnabled()) return none;
    const analyzedMs = toMs(content.analyzedAt);
    if (!Number.isFinite(analyzedMs) || !content.analyzedInputs) return none;
    const current = analysisInputsOf(content);
    const parts = degradedPartsOf(content);

    // AI answers: same primary keyword, country and language (the engine
    // samples AI answers for keywords[0] only), an ok AI search within the
    // age limit, nothing AI-related degraded, and the data actually stored.
    let ai = false;
    let aiAt = null;
    const state = content.aiSearchState || null;
    const aiMs = state ? toMs(state.at) : NaN;
    const convs = Array.isArray(content.aiConversations) ? content.aiConversations : [];
    if (
      state && state.status === 'ok' && Number.isFinite(aiMs) &&
      now - aiMs <= rescoreAiMaxAgeDays() * DAY_MS && aiMs <= now + 60 * 1000 &&
      !parts.includes('ai_search') && !parts.includes('format') &&
      convs.length > 0 && content.aiAnswerAnalysis &&
      sameAnalysisInputs(current, content.analyzedInputs, { withContentType: false, primaryOnly: true })
    ) {
      ai = true;
      aiAt = new Date(aiMs);
    }

    // Volumes: every keyword, country and language the same (discover asks
    // volumes for all keywords and their related searches), within the
    // engine's cache TTL, discover not degraded, and volumes stored.
    // Review (A2 medium): dated by when they were FETCHED (volumesFetchedAt,
    // which a reuse carries forward), never by analyzedAt, which every run
    // resets: chained re-scores could renew the 30 days forever. A row from
    // before this field has only full runs behind it, so its analyzedAt is
    // that date.
    let volumes = false;
    let volumesAt = null;
    const kv = Array.isArray(content.keywordVolumes) ? content.keywordVolumes : [];
    const fetchedMs = toMs(content.volumesFetchedAt);
    const volumesMs = Number.isFinite(fetchedMs) ? fetchedMs : analyzedMs;
    if (
      now - volumesMs <= VOLUME_MAX_AGE_DAYS * DAY_MS && volumesMs <= now + 60 * 1000 &&
      !parts.includes('discover') && kv.length > 0 &&
      sameAnalysisInputs(current, content.analyzedInputs, { withContentType: false })
    ) {
      volumes = true;
      volumesAt = new Date(volumesMs);
    }
    return { ai, volumes, aiAt, volumesAt };
  } catch {
    return none;
  }
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/**
 * The volumes stored on the article, as engine known_volumes rows
 * ({ keyword, search_volume, difficulty, cpc }). Positive volumes only,
 * deduped by lowercased keyword (first wins: discover, related, terms).
 */
function knownVolumesOf(content) {
  const out = [];
  const seen = new Set();
  const add = (keyword, volume, difficulty, cpc) => {
    const k = String(keyword || '').trim();
    const key = k.toLowerCase();
    const sv = num(volume);
    if (!k || sv <= 0 || seen.has(key) || out.length >= MAX_KNOWN_VOLUMES) return;
    seen.add(key);
    const row = { keyword: k, search_volume: sv, difficulty: num(difficulty) };
    const c = Number(cpc);
    if (Number.isFinite(c) && c > 0) row.cpc = c;
    out.push(row);
  };
  for (const v of Array.isArray(content?.keywordVolumes) ? content.keywordVolumes : []) {
    add(v && v.keyword, v && (v.search_volume ?? v.searchVolume), v && v.difficulty, v && v.cpc);
  }
  for (const r of Array.isArray(content?.relatedSearches) ? content.relatedSearches : []) {
    add(r && r.query, r && (r.search_volume ?? r.searchVolume), r && r.difficulty);
  }
  const terms = content?.contentBrief && Array.isArray(content.contentBrief.terms) ? content.contentBrief.terms : [];
  for (const t of terms) add(t && t.term, t && t.searchVolume, t && t.difficulty);
  return out;
}

/**
 * Discover with skip_volumes returns no keyword_volumes and related searches
 * without volumes. Put the stored ones back (related searches matched by
 * query, case-insensitive) and re-sort related searches by volume, as the
 * engine does. Returns a new discover object.
 */
function withStoredVolumes(discoverData, content) {
  const data = { ...(discoverData || {}) };
  data.keyword_volumes = Array.isArray(content?.keywordVolumes) ? content.keywordVolumes.map((v) => ({ ...(v && typeof v.toObject === 'function' ? v.toObject() : v) })) : [];
  const stored = new Map();
  for (const r of Array.isArray(content?.relatedSearches) ? content.relatedSearches : []) {
    const q = String((r && r.query) || '').trim().toLowerCase();
    if (q && !stored.has(q)) stored.set(q, r);
  }
  if (Array.isArray(data.related_searches)) {
    data.related_searches = data.related_searches.map((r) => {
      const s = stored.get(String((r && r.query) || '').trim().toLowerCase());
      if (!s || num(r && r.search_volume) > 0) return r;
      const sv = num(s.search_volume ?? s.searchVolume);
      return sv > 0 ? { ...r, search_volume: sv, difficulty: num(s.difficulty) } : r;
    });
    data.related_searches.sort((a, b) => num(b && b.search_volume) - num(a && a.search_volume));
  }
  return data;
}

/**
 * Review (A2 medium): when the volumes a run stores were fetched, for
 * Content.volumesFetchedAt. A run that reused the stored volumes carries
 * their date forward (never reset). A run that asked for volumes takes the
 * engine's date (discover `volumes_fetched_at`: the oldest volume it
 * returned, a cache hit can be up to 30 days old), never later than when it
 * asked; an older engine that reports none is dated when it was asked.
 * null when no volume came back.
 */
function volumesFetchedAtOf({ reuse = null, discoverData = null, askedAt = null } = {}) {
  if (reuse && reuse.volumes && Number.isFinite(toMs(reuse.volumesAt))) return new Date(toMs(reuse.volumesAt));
  const asked = toMs(askedAt);
  const reported = toMs(discoverData && discoverData.volumes_fetched_at);
  if (Number.isFinite(reported)) return new Date(Number.isFinite(asked) ? Math.min(reported, asked) : reported);
  const kv = discoverData && Array.isArray(discoverData.keyword_volumes) ? discoverData.keyword_volumes : [];
  return kv.length > 0 && Number.isFinite(asked) ? new Date(asked) : null;
}

/** The extra /api/discover body fields of a run with `reuse`. */
function deltaDiscoverFields(reuse) {
  return reuse && reuse.volumes ? { skip_volumes: true } : {};
}

/** The extra /api/analyze body fields of a run with `reuse`. */
function deltaAnalyzeFields(reuse, content) {
  const out = {};
  if (!reuse) return out;
  if (reuse.ai) out.ai_search = 'skip';
  if (reuse.volumes) {
    const known = knownVolumesOf(content);
    if (known.length > 0) {
      out.known_volumes = known;
      out.known_volumes_at = new Date(reuse.volumesAt).toISOString();
    }
    out.volume_mode = 'cache_only';
  }
  return out;
}

/** Plain stored AI conversations for the outline call (no mongoose wrappers). */
function storedConversations(content) {
  const convs = Array.isArray(content?.aiConversations) ? content.aiConversations : [];
  return convs.map((c) => {
    const o = c && typeof c.toObject === 'function' ? c.toObject() : (c || {});
    return {
      engine: o.engine || '',
      prompt: o.prompt || '',
      answer: o.answer || '',
      citations: Array.isArray(o.citations) ? Array.from(o.citations) : [],
      ...(o.surface ? { surface: o.surface } : {}),
      fanout_queries: Array.isArray(o.fanout_queries) ? o.fanout_queries.map((f) => ({ query: f.query || '', answer: f.answer || '', engine: f.engine || '' })) : [],
    };
  });
}

/** The aiSearchState a run that reused the AI answers stores: kept, plus reusedAt. */
function reusedAiSearchState(content, now) {
  const s = content && content.aiSearchState;
  const o = s && typeof s.toObject === 'function' ? s.toObject() : { ...(s || {}) };
  return { ...o, reusedAt: now };
}

module.exports = {
  VOLUME_MAX_AGE_DAYS,
  rescoreAiMaxAgeDays,
  deltaEnabled,
  deltaReuseOf,
  volumesFetchedAtOf,
  knownVolumesOf,
  withStoredVolumes,
  deltaDiscoverFields,
  deltaAnalyzeFields,
  storedConversations,
  reusedAiSearchState,
};
