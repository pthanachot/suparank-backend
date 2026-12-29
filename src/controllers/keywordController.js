const mongoose = require('mongoose');
const KeywordSearch = require('../models/KeywordSearch');
const KeywordDetail = require('../models/KeywordDetail');
const KeywordResearchHistory = require('../models/KeywordResearchHistory');
const {
  resolveCountry, fetchRelatedKeywords, fetchKeywordSuggestions, mergeKeywordRows, fetchSerpResults, SUPPORTED_COUNTRIES,
  DATAFORSEO_UNSUPPORTED_COUNTRIES, canonicalKeyword, normalizeStoredItem,
  isNavigationalSerp, topSerpDomain, isPaaQuestion, alignPaaFeature,
  rankingSiteLabels, brandInKeyword, alignIntent,
} = require('../services/keywordService');
const tierService = require('../services/tierService');
const creditService = require('../services/creditService');
const { resolveCredits } = require('../config/creditRules');
// Wave 1 (§4b): server-lane usage telemetry — cache hits previously left ZERO
// trace, and credit-derived counts silently lose the free tier. Fire-and-forget.
const { recordObservation } = require('./observeController');

// Phase 6: bill a keyword search at 1 credit per row DELIVERED (cap 50). Cache
// hits deliver rows too, so they bill identically to fresh fetches — the user
// gets the licensed data either way. Free = fixed bundle → 0 (resolveCredits).
// preDeduct+settle via deductForRequest so the orphan-sweep can't refund it.
async function chargeKeywordRows(req, rows) {
  if (!req.creditContext?.deductionEnabled) return;
  const credits = resolveCredits('keywordLookup', { tier: req.creditContext.tier, rows });
  await creditService.deductForRequest(req, { credits, metadata: { rows } });
}

// Workspace resolved by permissions middleware (req.workspace).

// ─── Cache TTL (14 days) ────────────────────────────────────────────────────

const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** The oldest fetchedAt a KeywordSearch or KeywordDetail row may have and still be served. */
function freshSince() {
  return new Date(Date.now() - CACHE_TTL_MS);
}
// K3: how long an EMPTY result stays cached. Long enough to stop a hot
// keyword re-billing DataForSEO on every request, short enough that a
// transient vendor failure clears itself within the hour.
const NEGATIVE_CACHE_TTL_MS = 60 * 60 * 1000;
/**
 * KR agency H4: the KeywordSearch row format the search path serves. Rows
 * written in an older format (rowsVersion missing or lower) are refetched by
 * a paid search instead of being served: before 6 Dec 2026 a missing volume
 * was stored as 0 (indistinguishable from a real 0 afterwards), rows carried
 * no secondary intents, and searches had no phrase-match rows. /cached replay
 * (free) still serves them as they are.
 */
const KEYWORD_ROWS_VERSION = 2;

/** True when a cached KeywordSearch row is in the current format. */
function isCurrentRows(cached) {
  return !!cached && typeof cached.rowsVersion === 'number' && cached.rowsVersion >= KEYWORD_ROWS_VERSION;
}
// C3: upper bound on a seed keyword. Enforced before the vendor call so abuse
// costs us nothing. Generous by design — real seeds are a handful of words.
const MAX_KEYWORD_LENGTH = 200;

/**
 * K2 — canonical country code for cache keys and history rows.
 *
 * `/search` and `/detail` derived their code from `resolveCountry(...).gl`
 * (so the UK is stored as `'UK'`, Google's gl value), while `/cached`
 * uppercased whatever the client sent (`'GB'`, or a display name like
 * `'United Kingdom'`). The two never met: UK history replay always missed,
 * and any display-name caller missed for every country. Everything now goes
 * through this one function — accepting a gl value, an ISO code, or a
 * display name — so writes and reads cannot drift apart again.
 */
/**
 * K6 / D2 — single-flight for identical in-progress lookups.
 *
 * Two users (or two tabs) searching the same keyword+country at the same
 * moment both missed the cache and both called DataForSEO — two billed
 * vendor requests for one piece of data, and both charged the customer.
 * Callers now share ONE in-flight promise per `keyword|country`; the second
 * caller awaits the first's result. Billing still happens per REQUEST (each
 * caller gets the rows and is charged for them, which is the pricing
 * contract) — what this removes is the duplicate VENDOR spend and the
 * duplicate cache write.
 *
 * In-process only: with multiple backend replicas each process dedups its
 * own callers. That is the same scope as the existing suggest-prompts rate
 * limiter (PRIMITIVES G-07) and is deliberate — a cross-process lock would
 * need Redis, which this deployment does not have.
 */
const _inFlightSearches = new Map();

function singleFlightSearch(key, work) {
  const existing = _inFlightSearches.get(key);
  if (existing) return existing;
  const p = work().finally(() => _inFlightSearches.delete(key));
  _inFlightSearches.set(key, p);
  return p;
}

/**
 * KR-17 — canonical form of a keyword for cache keys, history rows and the
 * vendor request: trimmed, inner whitespace runs collapsed to one space,
 * lowercased. "seo     tools" was sent verbatim, came back empty, spent a
 * lookup, and showed up in history looking identical to "seo tools" (HTML
 * collapses the spaces on render). KR trust fix (D): delegates to the ONE
 * canonical function (keywordService.canonicalKeyword, which also folds
 * Unicode forms) so the controller, the vendor seed and the row dedupe agree.
 */
function normalizeKeyword(input) {
  return canonicalKeyword(input);
}

/**
 * Review fix: the key form used before the canonical fold (trim, collapse,
 * lowercase only). History and cache rows written before this release still
 * carry it for up to 14 days, and for keywords NFKC changes (full-width Latin,
 * half-width katakana, the decomposed Thai ำ) it differs from the new key.
 */
function legacyKeyword(input) {
  return String(input).trim().replace(/\s+/g, ' ').toLowerCase();
}

// Bound for the fallback scan of one workspace's history in one country.
const LEGACY_HISTORY_SCAN_LIMIT = 500;

/**
 * This workspace's history entry for a seed, found under its canonical key,
 * else under its pre-release key. The request may already carry the canonical
 * form (a URL written after the release for a pre-release row), so a last,
 * bounded scan matches stored seeds that only FOLD to the canonical key.
 * Returns the entry (its seedKeyword is the key its cache row uses) or null.
 */
async function findOwnHistory(workspaceId, rawKeyword, countryCode, extra = {}) {
  const canonical = normalizeKeyword(rawKeyword);
  const base = { workspaceId, country: countryCode, ...extra };
  const direct = await KeywordResearchHistory.findOne({ ...base, seedKeyword: canonical });
  if (direct) return direct;
  const legacy = legacyKeyword(rawKeyword);
  if (legacy !== canonical) {
    const old = await KeywordResearchHistory.findOne({ ...base, seedKeyword: legacy });
    if (old) return old;
  }
  // The scan is a fallback: it never fails a lookup and is skipped when the
  // database is not connected (isolated tests stub only findOne).
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const candidates = await KeywordResearchHistory.find(base)
      .select('seedKeyword country locked')
      .limit(LEGACY_HISTORY_SCAN_LIMIT);
    return candidates.find((h) => h.seedKeyword !== canonical && normalizeKeyword(h.seedKeyword || '') === canonical) || null;
  } catch (err) {
    console.warn('[keywordController] legacy history scan failed:', err.message);
    return null;
  }
}

/**
 * KR trust fix (E) — same-workspace in-flight dedupe. Two tabs (or a double
 * click) running the same search at once each reserved a lookup and each
 * paid for the rows. The first request now does all the work (vendor call,
 * history, quota, credits); a concurrent duplicate from the same workspace,
 * for the same seed, country and quota source, awaits it and answers the
 * same status and body with no history write, no quota and no charge.
 * In-process, like the cross-tenant vendor single-flight below it.
 */
const _inFlightWorkspaceSearches = new Map();

/**
 * The one key for E: workspace, canonical seed, country code, quota source,
 * and whether it is a refresh (a "Run again" must not be answered by a plain
 * search that may serve the cache, nor the other way round).
 */
function workspaceSearchKey(workspace, seedKeyword, countryCode, quotaSource, refresh = false) {
  return `${workspace?._id}|${seedKeyword}|${countryCode}|${quotaSource === 'free' ? 'free' : 'paid'}|${refresh === true ? 'refresh' : 'any'}`;
}

/** KR agency H4: the search asks for fresh vendor data (the "Run again" action). */
function wantsRefresh(body) {
  return body?.refresh === true;
}

/**
 * Review fix: route middleware that runs BEFORE requireQuota and the credit
 * gate on POST /search. Without it, at 49/50 a duplicate of a search already
 * running in this workspace read the count the first request had just
 * reserved (50) and got a 429, while the first request delivered the data.
 * A duplicate of an in-flight search now shares its outcome here and never
 * reaches the gates. Anything else (including invalid input) goes on to the
 * gates and the controller exactly as before.
 */
async function serveInFlightDuplicate(req, res, next) {
  try {
    const { keyword, country } = req.body || {};
    if (!req.workspace || !keyword || typeof keyword !== 'string' || !keyword.trim()
      || keyword.trim().length > MAX_KEYWORD_LENGTH) {
      return next();
    }
    const countryConfig = resolveCountry(typeof country === 'string' && country.trim() ? country : 'United States');
    const key = workspaceSearchKey(req.workspace, normalizeKeyword(keyword), normalizeCountryCode(countryConfig.gl), req.body.quotaSource, wantsRefresh(req.body));
    const existing = _inFlightWorkspaceSearches.get(key);
    if (!existing) return next();
    const shared = await existing;
    return res.status(shared.status).json(shared.body);
  } catch (err) {
    console.error('[keywordController] serveInFlightDuplicate error:', err.message);
    return next();
  }
}

// KR trust fix (I): seed SERP freshness and the cache-hit Serper bound.
const SEED_SERP_TIMEOUT_MS = 4000;

/**
 * KR-09 — a result with nothing in it: no seed metrics AND no related rows.
 * The user received no data, so it is not charged, not counted against the
 * lookup quota and not written to history (approved 2026-11-25). Distinct from
 * K3's `isEmpty` (zero related rows), which governs only the cache TTL — a
 * seed-only result is still data and is billed as before.
 */
function hasNoData(seed, related) {
  return !seed && (!Array.isArray(related) || related.length === 0);
}

function normalizeCountryCode(input) {
  const raw = (input == null ? '' : String(input)).trim();
  if (!raw) return 'US';
  // Display name ("United Kingdom") → resolveCountry knows the mapping.
  if (raw.length > 3) {
    const cfg = resolveCountry(raw);
    if (cfg?.gl) return cfg.gl.toUpperCase();
  }
  const upper = raw.toUpperCase();
  // ISO alpha-2 aliases for gl values that differ from ISO.
  const ISO_TO_GL = { GB: 'UK' };
  return ISO_TO_GL[upper] || upper;
}

// ─── Seed SERP helpers (KR trust fix I) ─────────────────────────────────────

/**
 * The seed SERP is optional: it must never hold a search up. While the DB
 * connection is not ready Mongoose would buffer these calls for 10 s, so they
 * are skipped instead (the search itself still waits on its own queries).
 */
function detailCacheReady() {
  return mongoose.connection.readyState === 1;
}

/** A fresh (14-day) KeywordDetail row for the seed, or null. */
async function readFreshDetail(keyword, countryCode) {
  if (!detailCacheReady()) return null;
  try {
    const doc = await KeywordDetail.findOne({
      keyword,
      country: countryCode,
      fetchedAt: { $gte: freshSince() },
    }).lean();
    return doc || null;
  } catch (err) {
    console.warn('[keywordController] seed SERP cache read failed:', err.message);
    return null;
  }
}

/**
 * The seed's fresh KeywordDetail row when it can show the brand signals, or
 * null. Rows written before the knowledge panel and sitelinks were kept have
 * no `knowledgeGraph` key at all (newer rows store null when there is no
 * panel). For the seed's intent such a row counts as missing, so a search
 * refreshes it once with one Serper call (about $0.001) and stores it in the
 * new shape. /cached replays never call Serper and read it as it is.
 */
async function readSeedDetail(keyword, countryCode) {
  const detail = await readFreshDetail(keyword, countryCode);
  return detail && Object.prototype.hasOwnProperty.call(detail, 'knowledgeGraph') ? detail : null;
}

/**
 * Store a Serper SERP (fetchSerpResults' shape) as the keyword's KeywordDetail
 * row, the global 14-day cache /detail and the seed SERP both read.
 */
function storeDetail(keyword, countryCode, serp) {
  return KeywordDetail.findOneAndUpdate(
    { keyword, country: countryCode },
    {
      serpResults: serp.organic,
      paaQuestions: serp.peopleAlsoAsk,
      knowledgeGraph: serp.knowledgeGraph || null,
      fetchedAt: new Date(),
    },
    { upsert: true, new: true },
  );
}

/**
 * Fetch the seed's SERP from Serper and store it in KeywordDetail, so opening
 * the seed's details afterwards is a free cache hit. Rejects on a Serper
 * failure; a failed cache write is logged and ignored.
 */
async function fetchAndStoreSeedSerp(keyword, countryConfig, countryCode, ledgerCtx = null) {
  const serp = await fetchSerpResults(keyword, countryConfig.gl, countryConfig.languageCode, ledgerCtx);
  if (!detailCacheReady()) return serp;
  try {
    await storeDetail(keyword, countryCode, serp);
  } catch (err) {
    console.warn('[keywordController] seed SERP cache write failed:', err.message);
  }
  return serp;
}

/**
 * The response's seedSerp block, or null when there is no SERP. Its shape is
 * the frontend contract ({ paaQuestions, topDomain, navigational }); the
 * knowledge panel and sitelinks only feed `navigational`.
 */
function buildSeedSerp(seedKeyword, serp) {
  if (!serp) return null;
  const organic = Array.isArray(serp.organic) ? serp.organic : [];
  const paa = Array.isArray(serp.peopleAlsoAsk) ? serp.peopleAlsoAsk : [];
  return {
    paaQuestions: paa
      .filter(isPaaQuestion)
      .map((q) => ({ question: q.question, snippet: q.snippet || '', link: q.link || '' })),
    topDomain: topSerpDomain(organic),
    navigational: isNavigationalSerp(seedKeyword, organic, serp.knowledgeGraph),
    // KR agency M2: who ranks, so the difficulty score can be judged.
    topDomains: topSerpDomains(organic, TOP_DOMAINS_SHOWN),
  };
}

/** How many ranking sites the seed's difficulty card names. */
const TOP_DOMAINS_SHOWN = 5;

/** The first `n` distinct organic hosts (without "www."), by position. */
function topSerpDomains(organic, n) {
  const out = [];
  const ranked = (Array.isArray(organic) ? organic : [])
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
  for (const r of ranked) {
    let host = typeof r.domain === 'string' && r.domain ? r.domain : '';
    if (!host && typeof r.link === 'string') {
      try { host = new URL(r.link).hostname; } catch { host = ''; }
    }
    host = host.trim().toLowerCase().replace(/^www\./, '');
    if (host && !out.includes(host)) out.push(host);
    if (out.length >= n) break;
  }
  return out;
}

/** A KeywordDetail row as fetchSerpResults' shape, or null. */
function serpFromDetail(detail) {
  return detail
    ? {
      organic: detail.serpResults || [],
      peopleAlsoAsk: detail.paaQuestions || [],
      knowledgeGraph: detail.knowledgeGraph || null,
    }
    : null;
}

/**
 * Seed SERP for a cache-hit search: the KeywordDetail cache when fresh,
 * otherwise one Serper call bounded at 4 s (the write to KeywordDetail still
 * lands if Serper answers later). Never throws: no SERP is null.
 */
async function seedSerpForCacheHit(seedKeyword, countryConfig, countryCode, ledgerCtx = null) {
  const detail = await readSeedDetail(seedKeyword, countryCode);
  if (detail) return serpFromDetail(detail);
  let timer = null;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('seed SERP timeout')), SEED_SERP_TIMEOUT_MS);
    });
    return await Promise.race([fetchAndStoreSeedSerp(seedKeyword, countryConfig, countryCode, ledgerCtx), timeout]);
  } catch (err) {
    console.warn(`[keywordController] seed SERP unavailable for "${seedKeyword}" (${countryCode}):`, err.message);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * When the SERP shows the searcher wants one site, the RESPONSE (never the
 * cache) labels the seed navigational and keeps the vendor's label as a
 * secondary intent.
 */
function applyNavigationalIntent(seedMetrics, seedSerp) {
  if (!seedMetrics || !seedSerp?.navigational) return seedMetrics;
  const main = seedMetrics.searchIntent;
  const secondary = (Array.isArray(seedMetrics.secondaryIntents) ? seedMetrics.secondaryIntents : [])
    .filter((i) => i !== 'navigational');
  if (main && main !== 'navigational' && !secondary.includes(main)) secondary.unshift(main);
  return { ...seedMetrics, searchIntent: 'navigational', secondaryIntents: secondary };
}

/**
 * A KeywordSearch cache row's seed and rows as served. KR trust fix (C): rows
 * cached before that fix hold 0 for unknowns and lack the newer fields.
 */
function servedFromCache(cached) {
  const plain = typeof cached.toObject === 'function' ? cached.toObject() : cached;
  const relatedKeywords = (plain.relatedKeywords || []).map(normalizeStoredItem).filter(Boolean);
  return {
    seedMetrics: normalizeStoredItem(plain.seedMetrics),
    relatedKeywords,
    totalCount: plain.totalCount ?? relatedKeywords.length,
  };
}

/**
 * KR retest A3: the live SERP of each served row that has a fresh (14-day)
 * KeywordDetail row, in ONE query on the { keyword, country } index. Rows are
 * looked up by the key /detail stores (the canonical form) and by the
 * pre-fold key older rows carry. Returns Map<stored key, serp>; empty when the
 * DB is not connected or the read fails (rows then stay as they are).
 */
async function liveSerpsForRows(rows, countryCode) {
  const found = new Map();
  if (!detailCacheReady() || !Array.isArray(rows) || rows.length === 0) return found;
  const keys = new Set();
  for (const row of rows) {
    const kw = typeof row?.keyword === 'string' ? row.keyword : '';
    if (!kw.trim()) continue;
    keys.add(normalizeKeyword(kw));
    keys.add(legacyKeyword(kw));
  }
  if (keys.size === 0) return found;
  try {
    const docs = await KeywordDetail.find({
      keyword: { $in: [...keys] },
      country: countryCode,
      fetchedAt: { $gte: freshSince() },
    }).select('keyword paaQuestions.question serpResults.position serpResults.domain serpResults.link serpResults.sitelinks knowledgeGraph').lean();
    for (const doc of docs) found.set(doc.keyword, serpFromDetail(doc));
  } catch (err) {
    console.warn('[keywordController] row SERP lookup failed:', err.message);
  }
  return found;
}

/**
 * Each row as served: its PAA feature aligned with its live SERP (see
 * alignPaaFeature), the competitor brand it names (`brand`, KR agency H3),
 * and its intent corrected from that evidence (alignIntent, M3). New array;
 * rows are never edited (they may be shared with the cache write).
 */
async function alignRowsWithLiveSerp(rows, countryCode, { seedKeyword, brandLabels }) {
  const serps = await liveSerpsForRows(rows, countryCode);
  return rows.map((row) => {
    if (!row) return row;
    const kw = typeof row.keyword === 'string' ? row.keyword : '';
    const live = serps.get(normalizeKeyword(kw)) || serps.get(legacyKeyword(kw)) || null;
    const brand = brandInKeyword(kw, brandLabels, seedKeyword);
    return alignIntent({ ...alignPaaFeature(row, live), brand }, { brand, serp: live });
  });
}

/**
 * The 200 body of every results response (fresh /search, /search cache hit,
 * and /cached replay; an in-flight duplicate shares the first caller's). The
 * seed SERP sets the seed's intent and PAA feature and names the competitor
 * sites; each row's KeywordDetail SERP sets its PAA feature. Response only:
 * the KeywordSearch cache keeps the vendor's values.
 */
async function resultsBody({ seedKeyword, countryCode, seedMetrics, relatedKeywords, totalCount, serp }) {
  const seedSerp = buildSeedSerp(seedKeyword, serp);
  const brandLabels = serp ? rankingSiteLabels(seedKeyword, serp.organic) : [];
  const seed = alignPaaFeature(applyNavigationalIntent(seedMetrics, seedSerp), serp);
  return {
    seedMetrics: seed ? { ...alignIntent(seed, { serp }), brand: null } : seed,
    relatedKeywords: await alignRowsWithLiveSerp(relatedKeywords, countryCode, { seedKeyword, brandLabels }),
    totalCount,
    seedSerp,
  };
}

/** KR trust fix (K): coverage counts over the seed + related rows served. */
function coverageCounts(seed, related) {
  const rows = [seed, ...(Array.isArray(related) ? related : [])].filter(Boolean);
  return {
    kdMissing: rows.filter((r) => r.keywordDifficulty == null).length,
    cpcMissing: rows.filter((r) => r.cpc == null).length,
    // No positive volume: a real 0 or no figure at all.
    zeroVolume: rows.filter((r) => !(typeof r.searchVolume === 'number' && r.searchVolume > 0)).length,
  };
}

/** The 429 body requireQuota sends, for a reservation lost to a concurrent request. */
async function quotaExceededBody(req) {
  const tq = req.tierQuota || {};
  const quotaSource = req.body?.quotaSource;
  let tier = null;
  let displayName = null;
  try {
    const orgId = tq.orgId || req.workspace?.organizationId;
    if (orgId) {
      const resolved = await tierService.getOrgTierConfig(orgId);
      tier = resolved.tier;
      displayName = resolved.config?.displayName || null;
    }
  } catch { /* the body is still useful without the tier name */ }
  const activeTier = quotaSource === 'free' ? 'free' : tier;
  const body = {
    error: quotaSource === 'free'
      ? 'No free lifetime slots remaining for this feature'
      : `${displayName || activeTier || 'Your'} plan limit reached for this feature`,
    code: 'QUOTA_EXCEEDED',
    quota: {
      limit: tq.limit ?? null,
      used: tq.limit ?? null,
      tier: activeTier,
      limitKey: 'maxKeywordLookupsPerMonth',
      limitType: tq.period === 'lifetime' ? 'lifetime' : 'monthly',
      upgradeHint: tier ? tierService._upgradeHint(tier, 'maxKeywordLookupsPerMonth') : null,
    },
  };
  // orgTier: the org's REAL tier, for telemetry (W5: never the free slot's).
  return { body, orgTier: tier };
}

const NO_DATA_BODY = Object.freeze({ seedMetrics: null, relatedKeywords: [], totalCount: 0, seedSerp: null });

/**
 * The fresh path's vendor work, shared across tenants by the single-flight:
 * DataForSEO and (when the seed has no fresh KeywordDetail) Serper run in
 * parallel. A Serper failure only means no seed SERP; a DataForSEO failure
 * fails the search.
 */
async function fetchFreshSearch(seedKeyword, countryConfig, countryCode, { refresh = false, ledgerCtx = null } = {}) {
  // KR agency H4: a refresh re-reads the seed's SERP too, so "Run again"
  // brings the questions and ranking sites up to date with the rows.
  const detail = refresh ? null : await readSeedDetail(seedKeyword, countryCode);
  const [dfs, suggestions, serp] = await Promise.allSettled([
    fetchRelatedKeywords(seedKeyword, countryConfig.countryName, ledgerCtx),
    // KR agency H3 / M4: phrase-match rows. Optional: a failure only means
    // fewer rows, never a failed search.
    fetchKeywordSuggestions(seedKeyword, countryConfig.countryName, ledgerCtx),
    detail ? Promise.resolve(serpFromDetail(detail)) : fetchAndStoreSeedSerp(seedKeyword, countryConfig, countryCode, ledgerCtx),
  ]);
  if (dfs.status === 'rejected') throw dfs.reason;
  if (suggestions.status === 'rejected') {
    console.warn(`[keywordController] keyword suggestions unavailable for "${seedKeyword}" (${countryCode}):`, suggestions.reason?.message);
  }
  if (serp.status === 'rejected') {
    console.warn(`[keywordController] seed SERP unavailable for "${seedKeyword}" (${countryCode}):`, serp.reason?.message);
  }
  const related = mergeKeywordRows(dfs.value.related, suggestions.status === 'fulfilled' ? suggestions.value : [], seedKeyword);
  return { seed: dfs.value.seed, related, serp: serp.status === 'fulfilled' ? serp.value : null };
}

// ═══════════════════════════════════════════════════════════════════════════════
// POST /:workspaceNumber/keywords/search
// Body: { keyword: string, country?: string }
// ═══════════════════════════════════════════════════════════════════════════════

async function searchKeywords(req, res) {
  try {
    const workspace = req.workspace;

    const { keyword, country } = req.body;
    if (!keyword || typeof keyword !== 'string' || !keyword.trim()) {
      return res.status(400).json({ error: 'keyword is required' });
    }
    // C3: bound the seed BEFORE it reaches a billable vendor. Without this an
    // arbitrarily long string was forwarded to DataForSEO, which spends a real
    // request on a payload it will reject anyway. This is a defensive bound —
    // no legitimate seed keyword approaches it.
    if (keyword.trim().length > MAX_KEYWORD_LENGTH) {
      return res.status(400).json({ error: `keyword must be ${MAX_KEYWORD_LENGTH} characters or fewer` });
    }

    // C4 review: reject a country DataForSEO cannot serve BEFORE the vendor
    // call. Filtering it out of GET /keywords/countries is not enough — the
    // frontend ships its own hardcoded list, and any direct API caller can
    // send whatever it likes. Without this the request reached DataForSEO and
    // came back a task error, which we surfaced as an opaque 500.
    if (typeof country === 'string' && DATAFORSEO_UNSUPPORTED_COUNTRIES.has(country.trim())) {
      return res.status(400).json({
        error: `Keyword data is not available for ${country.trim()}`,
        code: 'COUNTRY_UNSUPPORTED',
      });
    }

    const seedKeyword = normalizeKeyword(keyword);
    // K2: ONE canonical country representation everywhere (see normalizeCountryCode).
    // A non-string country (array/object/number from a hand-rolled client) must
    // fall back rather than throw inside resolveCountry.
    const countryConfig = resolveCountry(typeof country === 'string' && country.trim() ? country : 'United States');
    const countryCode = normalizeCountryCode(countryConfig.gl);

    // KR trust fix (E): a concurrent duplicate from the same workspace shares
    // the first request's outcome and is not charged again.
    const refresh = wantsRefresh(req.body);
    const dedupeKey = workspaceSearchKey(workspace, seedKeyword, countryCode, req.body.quotaSource, refresh);
    const existing = _inFlightWorkspaceSearches.get(dedupeKey);
    if (existing) {
      const shared = await existing;
      return res.status(shared.status).json(shared.body);
    }
    const run = runSearch(req, { workspace, seedKeyword, countryConfig, countryCode, refresh });
    _inFlightWorkspaceSearches.set(dedupeKey, run);
    let outcome;
    try {
      outcome = await run;
    } finally {
      _inFlightWorkspaceSearches.delete(dedupeKey);
    }
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    // K5: log the vendor's message server-side, return a generic one. The
    // raw text could carry up to 300 chars of the DataForSEO/Serper response
    // body (endpoint shapes, quota/account details) straight to the client.
    console.error('[keywordController] searchKeywords error:', err.message);
    return res.status(500).json({ error: 'Failed to search keywords' });
  }
}

/**
 * The search itself. Resolves to { status, body } and never rejects, so
 * same-workspace duplicates (E) receive exactly what the first caller got.
 */
async function runSearch(req, { workspace, seedKeyword, countryConfig, countryCode, refresh = false }) {
  let reserved = false;
  const release = async () => {
    if (!reserved) return;
    reserved = false;
    try {
      await tierService.decrementQuota(req.tierQuota);
    } catch (err) {
      console.error('[keywordController] quota release failed:', err.message);
    }
  };

  try {
    // Determine createdOnPlan for history entry
    let createdOnPlan = 'free';
    if (req.body.quotaSource === 'free') {
      createdOnPlan = 'free';
    } else if (workspace.organizationId) {
      const { tier } = await tierService.getOrgTierConfig(workspace.organizationId);
      createdOnPlan = tier === 'free' ? 'free' : 'paid';
    }

    // Check cache (global — not workspace-scoped). KR agency H4: a refresh
    // ("Run again") skips it, and a row in an older format counts as a miss,
    // so a paid search never re-serves data it cannot show correctly.
    const found = refresh ? null : await KeywordSearch.findOne({
      seedKeyword,
      country: countryCode,
      fetchedAt: { $gte: freshSince() },
    });
    const cached = isCurrentRows(found) ? found : null;

    // KR-09: a negatively-cached "no data" row is served free, exactly like
    // the fresh fetch that produced it.
    if (cached && hasNoData(cached.seedMetrics, cached.relatedKeywords)) {
      return { status: 200, body: { ...NO_DATA_BODY } };
    }

    // KR trust fix (F): reserve the lookup BEFORE serving rows, atomically and
    // only while below the limit, so concurrent searches cannot overshoot it.
    // Released below when the search delivers nothing or fails.
    if (req.tierQuota) {
      let allowed = true;
      try {
        allowed = await tierService.reserveQuota(req.tierQuota);
        reserved = allowed;
      } catch (err) {
        // Fail open, like requireQuota does on a quota-check error.
        console.error('[keywordController] quota reservation failed:', err.message);
      }
      if (!allowed) {
        const { body, orgTier } = await quotaExceededBody(req);
        // Same denial telemetry requireQuota records (Wave 1, quota_denied).
        recordObservation('quota_denied', {
          action: 'keywordSearches',
          gate: '429_quota',
          tier: orgTier || '',
          ...(req.body.quotaSource === 'free' ? { quotaSource: 'free' } : {}),
          limitKey: body.quota.limitKey,
          limitType: body.quota.limitType,
          scope: 'org',
          workspaceNumber: workspace.workspaceNumber,
          orgId: req.tierQuota.orgId || workspace.organizationId || null,
        }, req.user?.userId, req.user?.impersonatedBy);
        return { status: 429, body };
      }
    }

    if (cached) {
      const { seedMetrics, relatedKeywords, totalCount } = servedFromCache(cached);

      // Record in workspace history (fire-and-forget)
      // Reset locked=false so re-searching an old locked keyword unlocks it
      KeywordResearchHistory.findOneAndUpdate(
        { workspaceId: workspace._id, seedKeyword, country: countryCode },
        { searchedAt: new Date(), createdOnPlan, locked: false },
        { upsert: true },
      ).catch(() => {});

      await chargeKeywordRows(req, relatedKeywords.length);

      const body = await resultsBody({
        seedKeyword,
        countryCode,
        seedMetrics,
        relatedKeywords,
        totalCount,
        serp: await seedSerpForCacheHit(seedKeyword, countryConfig, countryCode, require('../services/vendorCostLedger').ctxFromReq(req, workspace)),
      });

      recordObservation('keyword_search', {
        workspaceNumber: workspace.workspaceNumber,
        country: countryCode,
        rows: relatedKeywords.length,
        cacheHit: true,
        ...coverageCounts(seedMetrics, relatedKeywords),
      }, req.user?.userId, req.user?.impersonatedBy);

      return { status: 200, body };
    }

    // Fetch from DataForSEO — deduplicated across concurrent identical
    // requests so one vendor call serves them all (K6). The seed SERP rides
    // along in parallel (KR trust fix I).
    const { seed, related, serp } = await singleFlightSearch(
      `${seedKeyword}|${countryCode}`,
      // Pricing launch (T5): the vendor cost is booked once, to the tenant
      // whose request started the shared fetch (single-flight joiners book none).
      () => fetchFreshSearch(seedKeyword, countryConfig, countryCode, { refresh, ledgerCtx: require('../services/vendorCostLedger').ctxFromReq(req, workspace) }),
    );

    const totalCount = related.length;

    // K3: never cache an EMPTY result for the full 14 days. A single bad
    // DataForSEO response (task error, transient outage, throttle) returns
    // zero rows; caching that poisoned the keyword globally for two weeks —
    // every workspace then got an instant empty answer indistinguishable
    // from a genuine "no data", with no way to retry.
    //
    // But dropping the write entirely would re-bill DataForSEO on EVERY
    // search for a keyword that genuinely has no data. So empty results are
    // written with a back-dated `fetchedAt`, giving them a short negative
    // TTL (NEGATIVE_CACHE_TTL_MS): repeat lookups inside that window are
    // served from cache, and after it the vendor is asked again.
    const isEmpty = totalCount === 0;
    await KeywordSearch.findOneAndUpdate(
      { seedKeyword, country: countryCode },
      {
        seedMetrics: seed,
        relatedKeywords: related,
        totalCount,
        rowsVersion: KEYWORD_ROWS_VERSION,
        fetchedAt: isEmpty
          ? new Date(Date.now() - (CACHE_TTL_MS - NEGATIVE_CACHE_TTL_MS))
          : new Date(),
      },
      { upsert: true, new: true },
    );
    if (isEmpty) {
      console.warn(`[keywordController] empty result for "${seedKeyword}" (${countryCode}) — short negative TTL (K3)`);
    }

    // KR-09: no data delivered → no history row, no quota, no charge.
    if (hasNoData(seed, related)) {
      await release();
      recordObservation('keyword_search', {
        workspaceNumber: workspace.workspaceNumber,
        country: countryCode,
        rows: 0,
        cacheHit: false,
        ...coverageCounts(null, []),
      }, req.user?.userId, req.user?.impersonatedBy);
      return { status: 200, body: { ...NO_DATA_BODY } };
    }

    // Record in workspace history (fire-and-forget)
    // Reset locked=false so re-searching an old locked keyword unlocks it
    KeywordResearchHistory.findOneAndUpdate(
      { workspaceId: workspace._id, seedKeyword, country: countryCode },
      { searchedAt: new Date(), createdOnPlan, locked: false },
      { upsert: true },
    ).catch(() => {});

    await chargeKeywordRows(req, totalCount);

    // `seed` and `related` are shared with other tenants' callers of the
    // single-flight; resultsBody builds new objects and never edits them.
    const body = await resultsBody({
      seedKeyword, countryCode, seedMetrics: seed, relatedKeywords: related, totalCount, serp,
    });

    recordObservation('keyword_search', {
      workspaceNumber: workspace.workspaceNumber,
      country: countryCode,
      rows: totalCount,
      cacheHit: false,
      ...coverageCounts(seed, related),
    }, req.user?.userId, req.user?.impersonatedBy);

    return { status: 200, body };
  } catch (err) {
    await release();
    // K5: log the vendor's message server-side, return a generic one. The
    // raw text could carry up to 300 chars of the DataForSEO/Serper response
    // body (endpoint shapes, quota/account details) straight to the client.
    console.error('[keywordController] searchKeywords error:', err.message);
    return { status: 500, body: { error: 'Failed to search keywords' } };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /:workspaceNumber/keywords/detail?kw=...&country=US[&cacheOnly=1]
// ═══════════════════════════════════════════════════════════════════════════════

/** Validate + canonicalise the /detail query. Returns { error } or the parts. */
function parseDetailQuery(query) {
  const { kw, country } = query || {};
  if (!kw || typeof kw !== 'string' || !kw.trim()) {
    return { error: 'kw query parameter is required' };
  }
  // C3: same bound as /search — Serper is a real (if unbilled) vendor call.
  if (kw.trim().length > MAX_KEYWORD_LENGTH) {
    return { error: `kw must be ${MAX_KEYWORD_LENGTH} characters or fewer` };
  }
  const keyword = normalizeKeyword(kw); // KR-17
  const countryConfig = resolveCountry(typeof country === 'string' && country.trim() ? country : 'United States');
  const countryCode = normalizeCountryCode(countryConfig.gl); // K2
  return { keyword, countryConfig, countryCode };
}

/**
 * Serve a cached SERP detail, if there is one. Cache hits are FREE — only
 * fresh fetches (a real Serper call) burn quota; the /cached endpoint enforces
 * the same rule and customers expect parity.
 *
 * Returns true when it answered the request.
 */
async function respondFromDetailCache(req, res, keyword, countryCode) {
  const cached = await KeywordDetail.findOne({
    keyword,
    country: countryCode,
    fetchedAt: { $gte: freshSince() },
  }).lean();
  if (!cached) return false;
  recordObservation('keyword_detail_opened', {
    workspaceNumber: req.workspace.workspaceNumber,
    cacheHit: true,
  }, req.user?.userId, req.user?.impersonatedBy);
  res.json(detailBody(cached.keyword, serpFromDetail(cached), true));
  return true;
}

/**
 * The /detail response (the frontend's DetailResponse). Organic rows keep
 * their five display fields: sitelinks and the knowledge panel are stored for
 * isNavigationalSerp only.
 */
function detailBody(keyword, serp, fromCache) {
  return {
    keyword,
    serpResults: (serp.organic || []).map(({ position, domain, title, link, snippet }) => ({ position, domain, title, link, snippet })),
    paaQuestions: serp.peopleAlsoAsk || [],
    // KR-05/KR-38: false tells the client this view used a lookup, so it can
    // refresh the counter immediately instead of on the next search.
    fromCache,
  };
}

/**
 * Is `keyword` part of a search THIS workspace ran (and paid for)? `from` is
 * the seed of the result set the detail was opened from. True when the
 * workspace has an unlocked history entry for that seed + country and the
 * keyword is the seed itself or one of its cached rows — the same ownership
 * rule /cached applies (K1).
 */
async function workspaceOwnsKeyword(workspaceId, keyword, from, countryCode) {
  if (!workspaceId || typeof from !== 'string' || !from.trim() || from.length > MAX_KEYWORD_LENGTH) return false;
  const seed = normalizeKeyword(from);
  // Review fix: rows saved before the canonical fold are found too.
  const hist = await findOwnHistory(workspaceId, from, countryCode, { locked: { $ne: true } });
  if (!hist) return false;
  if (keyword === seed) return true;
  const search = await KeywordSearch.findOne({ seedKeyword: hist.seedKeyword, country: countryCode })
    .select('relatedKeywords.keyword').lean();
  return !!search?.relatedKeywords?.some((r) => normalizeKeyword(r?.keyword || '') === keyword);
}

const DETAIL_NOT_CACHED = { error: 'This keyword\'s details have not been loaded yet', code: 'DETAIL_NOT_CACHED' };

/**
 * Route middleware that runs BEFORE the quota gate on /detail.
 *
 * Missed by the QA report: requireQuota sat in front of the cache check, so a
 * user at their lookup limit got 429 even for details of their own searches
 * that were already cached and would have cost nothing. For a keyword from a
 * search this workspace owns (`from`, see workspaceOwnsKeyword), a cache hit
 * is answered here, free at any quota level. Anything else proceeds to the
 * quota gate exactly as before (the controller still serves cache hits free
 * below the limit — the existing policy).
 *
 * `cacheOnly=1` (KR-05 / KR-14): the client is restoring a detail view from
 * the URL (reload, Back/Forward, a shared link) rather than from a click, so
 * nothing may be spent: a miss answers 404 DETAIL_NOT_CACHED and the page
 * offers an explicit "Load". Review fix: cacheOnly is honoured only for owned
 * keywords. Otherwise it answers the same 404 whether or not a cache row
 * exists, so it cannot be used as a free, unlimited probe of whether some
 * OTHER tenant researched a keyword.
 */
async function serveCachedDetail(req, res, next) {
  try {
    const parsed = parseDetailQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const cacheOnly = req.query.cacheOnly === '1' || req.query.cacheOnly === 'true';
    const owned = await workspaceOwnsKeyword(req.workspace?._id, parsed.keyword, req.query.from, parsed.countryCode);
    if (owned && await respondFromDetailCache(req, res, parsed.keyword, parsed.countryCode)) return undefined;
    if (cacheOnly) return res.status(404).json(DETAIL_NOT_CACHED);
    // An owned miss needs no second cache read in the controller.
    req.keywordDetailQuery = { ...parsed, cacheChecked: owned };
    return next();
  } catch (err) {
    console.error('[keywordController] serveCachedDetail error:', err.message); // K5: generic to client
    return res.status(500).json({ error: 'Failed to get keyword detail' });
  }
}

async function getKeywordDetail(req, res) {
  try {
    const workspace = req.workspace;

    // Normally pre-parsed (and cache-checked) by serveCachedDetail; direct
    // callers (tests, any future route) still get the full behaviour.
    const parsed = req.keywordDetailQuery || parseDetailQuery(req.query);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { keyword, countryConfig, countryCode } = parsed;

    if (!parsed.cacheChecked && await respondFromDetailCache(req, res, keyword, countryCode)) {
      return undefined;
    }

    // Fetch from Serper
    const serp = await fetchSerpResults(keyword, countryConfig.gl, countryConfig.languageCode, require('../services/vendorCostLedger').ctxFromReq(req, workspace));

    // Upsert into cache (global)
    await storeDetail(keyword, countryCode, serp);

    // Track quota only after successful result
    if (req.tierQuota) {
      await tierService.incrementQuota(req.tierQuota);
    }

    recordObservation('keyword_detail_opened', {
      workspaceNumber: workspace.workspaceNumber,
      cacheHit: false,
    }, req.user?.userId, req.user?.impersonatedBy);

    return res.json(detailBody(keyword, serp, false));
  } catch (err) {
    console.error('[keywordController] getKeywordDetail error:', err.message); // K5: generic to client
    return res.status(500).json({ error: 'Failed to get keyword detail' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /:workspaceNumber/keywords/history
// ═══════════════════════════════════════════════════════════════════════════════

/** A search as KeywordSearch writes it: keyword trimmed and in lower case, country in upper case. */
function searchPairKey({ seedKeyword, country }) {
  return JSON.stringify([String(seedKeyword ?? '').trim().toLowerCase(), String(country ?? '').toUpperCase()]);
}

/** The number of rows saved for each of these searches, in one read: Map of searchPairKey to number. */
async function savedRowCounts(entries) {
  const pairs = new Map(entries.map((e) => [searchPairKey(e), { seedKeyword: e.seedKeyword, country: e.country }]));
  if (pairs.size === 0) return new Map();
  const rows = await KeywordSearch.find({ $or: [...pairs.values()] })
    .select('seedKeyword country totalCount')
    .lean();
  return new Map(rows.map((row) => [searchPairKey(row), row.totalCount]));
}

async function getSearchHistory(req, res) {
  try {
    const workspace = req.workspace;

    const historyEntries = await KeywordResearchHistory.find({ workspaceId: workspace._id })
      .sort({ searchedAt: -1 })
      .limit(50)
      .lean();

    // Enrich with totalCount from cache where available
    const counts = await savedRowCounts(historyEntries);
    const searches = historyEntries.map((entry) => ({
      _id: entry._id,
      seedKeyword: entry.seedKeyword,
      country: entry.country,
      searchedAt: entry.searchedAt,
      totalCount: counts.get(searchPairKey(entry)) ?? 0,
      locked: entry.locked || false,
      createdOnPlan: entry.createdOnPlan || 'free',
    }));

    return res.json({ searches });
  } catch (err) {
    console.error('[keywordController] getSearchHistory error:', err.message); // K5: generic to client
    return res.status(500).json({ error: 'Failed to get search history' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DELETE /:workspaceNumber/keywords/history/:historyId
// ═══════════════════════════════════════════════════════════════════════════════

async function deleteSearchHistory(req, res) {
  try {
    const workspace = req.workspace;

    const { historyId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(historyId)) {
      return res.status(400).json({ error: 'Invalid history id' });
    }

    const deleted = await KeywordResearchHistory.findOneAndDelete({
      _id: historyId,
      workspaceId: workspace._id,
    });

    if (!deleted) {
      return res.status(404).json({ error: 'History entry not found' });
    }

    recordObservation('keyword_history_deleted', {
      workspaceNumber: workspace.workspaceNumber,
    }, req.user?.userId, req.user?.impersonatedBy);

    return res.json({ success: true });
  } catch (err) {
    if (err instanceof mongoose.Error.CastError) {
      return res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    }
    console.error('[keywordController] deleteSearchHistory error:', err.message);
    return res.status(500).json({ error: 'Failed to delete history entry' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /:workspaceNumber/keywords/countries
// ═══════════════════════════════════════════════════════════════════════════════

function getCountries(req, res) {
  return res.json({ countries: SUPPORTED_COUNTRIES });
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /:workspaceNumber/keywords/cached?kw=...&country=US
// Returns cached results only (no DataForSEO call). For viewers loading history.
// ═══════════════════════════════════════════════════════════════════════════════

async function getCachedResults(req, res) {
  try {
    const workspace = req.workspace;

    const { kw, country } = req.query;
    if (!kw || typeof kw !== 'string' || !kw.trim()) {
      return res.status(400).json({ error: 'kw query parameter is required' });
    }

    const seedKeyword = normalizeKeyword(kw); // KR-17: same key the write path uses
    // K2: same canonicalisation as the write paths — previously this
    // uppercased the raw input, so 'GB' and display names never matched the
    // 'UK'-keyed rows written by /search.
    const countryCode = normalizeCountryCode(country || 'US');

    // K1: the KeywordSearch cache is GLOBAL (cross-tenant, licensed rows).
    // Serving it on keyword+country alone let any workspace read data another
    // tenant paid for, unmetered. Replaying cached results requires an
    // own-workspace history entry — i.e. this workspace ran (and was quota-
    // charged for) this exact search. 404 (not 403) on a missing entry so the
    // response doesn't reveal whether a global cache row exists.
    // Review fix: an entry saved before the canonical fold is still this
    // workspace's own search; its stored key is the key its cache row uses.
    const historyEntry = await findOwnHistory(workspace._id, kw, countryCode);
    if (!historyEntry) {
      // KR trust fix (G): the client tells "never ran it" from "expired".
      return res.status(404).json({ error: 'No saved results for this search', code: 'NOT_IN_HISTORY' });
    }
    // Downgrade-locked entries are not replayable (the sidebar renders them
    // unclickable; this is the server-side enforcement). Re-searching via
    // POST /search is the sanctioned unlock path.
    if (historyEntry.locked) {
      return res.status(403).json({ error: 'This search is locked on your current plan', code: 'LOCKED' });
    }

    // Same freshness window as /search — without it, replay served rows the
    // TTL monitor hadn't deleted yet, making staleness timing-dependent.
    const storedKey = historyEntry.seedKeyword || seedKeyword;
    const cached = await KeywordSearch.findOne({
      seedKeyword: storedKey,
      country: countryCode,
      fetchedAt: { $gte: freshSince() },
    });

    if (!cached) {
      return res.status(404).json({ error: 'The saved results have expired', code: 'EXPIRED' });
    }

    recordObservation('keyword_history_replayed', {
      workspaceNumber: workspace.workspaceNumber,
    }, req.user?.userId, req.user?.impersonatedBy);

    // KR trust fix (I): replay never calls Serper; the seed SERP comes only
    // from the KeywordDetail cache.
    const serp = serpFromDetail(
      await readFreshDetail(seedKeyword, countryCode)
      || (storedKey !== seedKeyword ? await readFreshDetail(storedKey, countryCode) : null),
    );

    // KR agency H4: tell the page when the saved rows predate the current
    // format (a missing volume saved as 0), so it can offer fresh data.
    const body = await resultsBody({ seedKeyword, countryCode, ...servedFromCache(cached), serp });
    return res.json(isCurrentRows(cached) ? body : { ...body, outdated: true });
  } catch (err) {
    console.error('[keywordController] getCachedResults error:', err.message); // K5: generic to client
    return res.status(500).json({ error: 'Failed to get cached results' });
  }
}

module.exports = {
  searchKeywords,
  serveInFlightDuplicate,
  serveCachedDetail,
  getKeywordDetail,
  getSearchHistory,
  deleteSearchHistory,
  getCountries,
  getCachedResults,
};

// Exported for tests only (Phase A / plan Part II) — not part of the API.
module.exports.__test = {
  normalizeCountryCode, normalizeKeyword, hasNoData, singleFlightSearch, CACHE_TTL_MS,
  applyNavigationalIntent, buildSeedSerp, coverageCounts,
  legacyKeyword, findOwnHistory, workspaceSearchKey,
  KEYWORD_ROWS_VERSION, isCurrentRows, resultsBody,
};
