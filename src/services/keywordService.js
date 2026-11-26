/**
 * Keyword Research Service
 *
 * External API integrations for keyword data:
 * - DataForSEO Labs (related_keywords/live) → keyword metrics + related keywords
 * - Serper API → SERP results + People Also Ask
 */

// ─── Country Mapping ─────────────────────────────────────────────────────────
// The country → locale table now lives in config/locales.js (single source of
// truth, shared with content-analysis localization — Issue 2). resolveCountry
// keeps its display-name signature for backward compatibility.

const { resolveCountryByName, COUNTRY_LOCALES_BY_NAME } = require('../config/locales');

function resolveCountry(displayName) {
  return resolveCountryByName(displayName);
}

// ─── Question Detection ──────────────────────────────────────────────────────

const QUESTION_REGEX = /^(how|what|why|when|where|which|who|is|can|does|do|are|will|should)\b/i;

function isQuestionKeyword(keyword) {
  return QUESTION_REGEX.test(keyword);
}

// ─── SERP Feature Filtering ─────────────────────────────────────────────────

const KNOWN_SERP_FEATURES = new Set([
  'featured_snippet',
  'people_also_ask',
  'paid',
  'video',
  'reviews',
  'local_pack',
  'images',
  'shopping',
  'knowledge_graph',
  'site_links',
  'top_stories',
  'twitter',
  'carousel',
]);

function filterSerpFeatures(serpItemTypes) {
  if (!Array.isArray(serpItemTypes)) return [];
  return serpItemTypes.filter((t) => KNOWN_SERP_FEATURES.has(t));
}

// ─── DataForSEO: Related Keywords ────────────────────────────────────────────

/**
 * KR-02: DataForSEO Labs language codes that differ from a country's default
 * CONTENT language (COUNTRY_LOCALES.languageCode, which content analysis also
 * uses and must keep). Labs publishes no plain "zh" or "no": Taiwan and Hong
 * Kong are served only as "zh-TW", Norway only as "nb". Sending the content
 * code made every Taiwan / Hong Kong search a task error (surfaced as a 500).
 *
 * Verified against the Labs locations_and_languages CSV dated 2026-11-02; the
 * `dataforseo-location-codes` smoke probe re-checks it live.
 */
const LABS_LANGUAGE_OVERRIDES = Object.freeze({ TW: 'zh-TW', HK: 'zh-TW', NO: 'nb' });

/**
 * KR-52: related_keywords returns ~8 rows at its default depth of 1, so the
 * `limit: 100` below never had anything to cap and every search showed 6-8
 * keywords. Depth 2 returns up to ~72. Billing is unchanged in kind (1 credit
 * per delivered row, capped at 50, Free count-gated) — approved 2026-11-25.
 */
const RELATED_KEYWORDS_DEPTH = 2;

/**
 * The location + language pair a Labs request needs for one country.
 *
 * KR-02: location_CODE, not location_name. Our display names drift from the
 * vendor's (it lists Turkey as "Turkiye", Czech Republic as "Czechia"), and a
 * name it doesn't know fails the whole task. The numeric codes are stable.
 *
 * @param {{ country?: string, locationCode: number, languageCode: string }} countryConfig
 */
function labsLocale(countryConfig) {
  return {
    location_code: countryConfig.locationCode,
    language_code: LABS_LANGUAGE_OVERRIDES[countryConfig.country] || countryConfig.languageCode,
  };
}

/**
 * Fetch related keywords from DataForSEO Labs.
 *
 * @param {string} seedKeyword
 * @param {string} countryName - display name, e.g. "United States" (unknown → US)
 * @returns {Promise<{ seed: Object|null, related: Object[] }>}
 */
async function fetchRelatedKeywords(seedKeyword, countryName = 'United States') {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) throw new Error('DataForSEO credentials not configured');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const res = await fetch('https://api.dataforseo.com/v3/dataforseo_labs/google/related_keywords/live', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([{
        keyword: seedKeyword,
        ...labsLocale(resolveCountry(countryName)),
        depth: RELATED_KEYWORDS_DEPTH,
        limit: 100,
        include_seed_keyword: true,
        include_serp_info: true,
      }]),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`DataForSEO returned status ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = await res.json();

    if (data.status_code !== 20000) {
      throw new Error(`DataForSEO error: ${data.status_message || 'Unknown error'}`);
    }

    const task = data.tasks?.[0];
    if (!task) {
      return { seed: null, related: [] };
    }

    if (task.status_code !== 20000) {
      throw new Error(`DataForSEO task error: ${task.status_message || 'Unknown error'}`);
    }

    const taskResult = task.result?.[0];
    if (!taskResult) {
      return { seed: null, related: [] };
    }

    const items = taskResult.items || [];
    let seed = null;
    const related = [];

    // Extract seed keyword data
    const seedData = taskResult.seed_keyword_data;
    if (seedData) {
      seed = mapDataForSEOKeyword(seedData);
    }

    // Extract related keywords
    // KR-52: at depth 2 the vendor walks several "related searches" branches,
    // and one keyword can be reached from more than one of them. Keep the
    // first occurrence only: a duplicate row would be billed (1 credit per
    // row) and rendered twice.
    const seen = new Set();
    for (const item of items) {
      const kd = item.keyword_data;
      if (!kd) continue;
      const mapped = mapDataForSEOKeyword(kd);
      const key = mapped.keyword.toLowerCase();
      // Skip the seed keyword in related list
      if (key === seedKeyword.toLowerCase()) {
        if (!seed) seed = mapped;
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      related.push(mapped);
    }

    return { seed, related };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Map a DataForSEO keyword_data object to our internal format.
 */
function mapDataForSEOKeyword(kd) {
  const info = kd.keyword_info || {};
  const props = kd.keyword_properties || {};
  const serp = kd.serp_info || {};
  const intentInfo = kd.search_intent_info || {};

  // monthly_searches: array of { year, month, search_volume } → sorted chronologically → number[]
  let monthlySearches = [];
  // KR-36: the months those values belong to ("YYYY-MM", same order), so the
  // chart can label the real months instead of counting back from today.
  // Empty when any entry lacks a usable year/month — a partial label set
  // would misalign every point after the gap.
  let monthlyPeriods = [];
  if (Array.isArray(info.monthly_searches)) {
    const months = [...info.monthly_searches]
      .filter((m) => m != null && typeof m === 'object')
      .sort((a, b) => (a.year - b.year) || (a.month - b.month));
    monthlySearches = months.map((m) => m.search_volume ?? 0);
    const datable = months.every((m) => Number.isInteger(m.year) && Number.isInteger(m.month) && m.month >= 1 && m.month <= 12);
    monthlyPeriods = datable ? months.map((m) => `${m.year}-${String(m.month).padStart(2, '0')}`) : [];
  }

  // KR-07: a missing difficulty is UNKNOWN, not 0. Defaulting to 0 rendered
  // "0 Easy" for head terms with millions of searches in most non-US markets.
  const difficulty = props.keyword_difficulty;
  // KR-50: a missing intent is unknown too; it used to be reported as
  // "informational", which the UI could not tell apart from a real label.
  const intent = typeof intentInfo.main_intent === 'string' ? intentInfo.main_intent.trim().toLowerCase() : '';

  return {
    keyword: kd.keyword || '',
    searchVolume: info.search_volume ?? 0,
    keywordDifficulty: Number.isFinite(difficulty) ? difficulty : null,
    cpc: info.cpc ?? 0,
    searchIntent: intent || null,
    monthlySearches,
    monthlyPeriods,
    serpFeatures: filterSerpFeatures(serp.serp_item_types),
    isQuestion: isQuestionKeyword(kd.keyword || ''),
  };
}

// ─── Serper: SERP Results + PAA ──────────────────────────────────────────────

/**
 * Fetch SERP results and People Also Ask from Serper API.
 *
 * @param {string} keyword
 * @param {string} gl - country code, e.g. "us"
 * @param {string} hl - language code, e.g. "en"
 * @returns {Promise<{ organic: Object[], peopleAlsoAsk: Object[] }>}
 */
async function fetchSerpResults(keyword, gl = 'us', hl = 'en') {
  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey) throw new Error('Serper API key not configured');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'X-API-KEY': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        q: keyword,
        gl,
        hl,
        num: 10,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Serper returned status ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = await res.json();

    // Map organic results
    const organic = (data.organic || []).map((item, index) => {
      let domain = item.domain || '';
      if (!domain && item.link) {
        try {
          domain = new URL(item.link).hostname;
        } catch {
          domain = '';
        }
      }

      return {
        position: item.position ?? (index + 1),
        domain,
        title: item.title || '',
        link: item.link || '',
        snippet: item.snippet || '',
      };
    });

    // Map People Also Ask
    const peopleAlsoAsk = (data.peopleAlsoAsk || []).map((item) => ({
      question: item.question || '',
      snippet: item.snippet || '',
      link: item.link || '',
    }));

    return { organic, peopleAlsoAsk };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Phase C4 — countries DataForSEO Labs does not publish a location for.
 *
 * Validated against the live locations_and_languages endpoint on 2026-08-05:
 * 52 of our 53 location codes resolve; China (2156) is absent. Google is
 * blocked in mainland China, so DataForSEO has no Labs corpus for it. Offering
 * it in the picker produced a guaranteed task error — a dead end for the user
 * and a wasted round trip for us.
 *
 * This filters the KEYWORD-RESEARCH picker only. COUNTRY_LOCALES keeps CN,
 * because other surfaces (locale resolution, tracker scans) legitimately use
 * it — this is a DataForSEO coverage limit, not a product-wide one.
 *
 * Re-validate with: SMOKE=1 node scripts/smokeVendors.js (the
 * `dataforseo-location-codes` probe).
 */
const DATAFORSEO_UNSUPPORTED_COUNTRIES = new Set(['China']);

const SUPPORTED_COUNTRIES = Object.keys(COUNTRY_LOCALES_BY_NAME)
  .filter((name) => !DATAFORSEO_UNSUPPORTED_COUNTRIES.has(name));

module.exports = {
  resolveCountry,
  fetchRelatedKeywords,
  fetchSerpResults,
  labsLocale,
  SUPPORTED_COUNTRIES,
  DATAFORSEO_UNSUPPORTED_COUNTRIES,
  LABS_LANGUAGE_OVERRIDES,
  RELATED_KEYWORDS_DEPTH,
};
