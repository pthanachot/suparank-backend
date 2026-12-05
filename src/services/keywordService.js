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

// ─── Canonical keyword ───────────────────────────────────────────────────────

/**
 * KR trust fix (D): THE canonical form of a keyword, used for cache keys,
 * history rows, the vendor request seed and the related-row dedupe. The
 * frontend's normalizeKeyword must match it byte for byte (see the KR2
 * contract):
 *   NFKC (half-width katakana and full-width Latin fold to their usual forms),
 *   then Thai NIKHAHIT + SARA AA -> SARA AM and the Lao equivalent (NFKC
 *   decomposes SARA AM, and users type both spellings, so "แนะนำ" and
 *   "แนะนํา" must be one key), trim, collapse inner whitespace, lowercase.
 */
function canonicalKeyword(input) {
  return String(input)
    .normalize('NFKC')
    .replace(/ํา/g, 'ำ')
    .replace(/ໍາ/g, 'ຳ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// ─── Question Detection ──────────────────────────────────────────────────────

/**
 * KR trust fix (J): question words that open a question in space-delimited
 * languages. Matched at the start of the canonical keyword, as whole words
 * (the next character must not be a letter or digit, so "como" never matches
 * "comodo" while "what's" still counts as "what").
 */
const QUESTION_START_WORDS = [
  // en
  'how', 'what', 'why', 'when', 'where', 'which', 'who', 'is', 'can', 'does', 'do', 'are', 'will', 'should',
  // es
  'cómo', 'como', 'qué', 'que', 'cuál', 'cuáles', 'cuándo', 'dónde', 'por qué', 'quién', 'cuánto', 'cuánta',
  // pt
  'o que', 'qual', 'quais', 'quando', 'onde', 'por que', 'quem', 'quanto',
  // fr
  'comment', 'pourquoi', 'quand', 'où', 'quel', 'quelle', 'quels', 'quelles', 'qui', 'combien', 'est-ce',
  // de
  'wie', 'was', 'warum', 'wann', 'wo', 'welche', 'welcher', 'welches', 'wer', 'wieviel',
  // it
  'come', 'cosa', 'perché', 'dove', 'quale', 'chi',
  // nl
  'hoe', 'wat', 'waarom', 'wanneer', 'waar', 'welke',
  // id / ms
  'apa', 'bagaimana', 'cara', 'kenapa', 'mengapa', 'kapan', 'dimana', 'di mana', 'siapa', 'berapa',
  // tr
  'nasıl', 'neden', 'ne', 'nedir', 'nerede', 'kim', 'kaç',
  // pl
  'jak', 'co', 'dlaczego', 'kiedy', 'gdzie', 'który', 'ile',
  // ru
  'как', 'что', 'почему', 'когда', 'где', 'какой', 'сколько',
  // uk
  'як', 'що', 'чому', 'коли', 'де', 'який', 'скільки',
  // ar
  'كيف', 'ما', 'ماذا', 'لماذا', 'متى', 'أين', 'هل', 'من', 'كم',
  // he
  'איך', 'מה', 'למה', 'מתי', 'איפה', 'מי', 'כמה',
  // vi
  'cách', 'tại sao',
];

/**
 * Markers that make a keyword a question wherever they appear: languages
 * written without spaces (th, ja), Korean (question words attach to particles)
 * and Vietnamese phrases that close a question.
 */
const QUESTION_SUBSTRINGS = [
  // ko
  '방법', '어떻게', '왜', '무엇', '언제', '어디', '얼마',
  // th
  'อะไร', 'ยังไง', 'อย่างไร', 'ทำไม', 'ที่ไหน', 'เมื่อไหร่', 'ไหม', 'หรือไม่', 'เท่าไหร่', 'กี่',
  // ja
  'とは', '方法', 'なぜ', 'どう', 'どこ', 'いつ', '何', 'どれ', 'やり方',
  // vi
  'là gì', 'như thế nào', 'ở đâu', 'khi nào', 'bao nhiêu',
].map((s) => canonicalKeyword(s));

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const QUESTION_START_REGEX = new RegExp(
  `^(?:${[...new Set(QUESTION_START_WORDS.map((w) => canonicalKeyword(w)))]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join('|')})(?![\\p{L}\\p{M}\\p{N}])`,
  'u',
);

function isQuestionKeyword(keyword) {
  const kw = canonicalKeyword(keyword == null ? '' : keyword);
  if (!kw) return false;
  if (kw.endsWith('?') || kw.endsWith('？')) return true;
  // Spanish opens a question with ¿; quotes and brackets carry no meaning here.
  const head = kw.replace(/^[¿¡"'“”‘’«»(\[]+/u, '');
  if (QUESTION_START_REGEX.test(head)) return true;
  return QUESTION_SUBSTRINGS.some((s) => kw.includes(s));
}

// ─── Navigational SERP detection ─────────────────────────────────────────────

/** Two-part public suffixes whose registrable label sits third from the end. */
const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.th', 'in.th', 'or.th', 'ac.th',
  'co.jp', 'ne.jp', 'or.jp', 'com.mx', 'com.sa', 'com.br', 'co.nz', 'co.za', 'co.in', 'co.id', 'co.kr',
  'com.sg', 'com.my', 'com.ph', 'com.vn', 'com.tr', 'com.ar', 'com.co', 'com.tw', 'com.hk', 'co.il',
  'com.eg', 'com.pk', 'com.ng', 'com.pe', 'com.ua', 'com.pl', 'co.ke',
]);

/** An absolute URL's hostname, or ''. */
function urlHost(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function serpItemHost(item) {
  if (!item || typeof item !== 'object') return '';
  const host = (typeof item.domain === 'string' && item.domain) || urlHost(item.link);
  return host.trim().toLowerCase().replace(/^www\./, '');
}

/** The organic results ordered by position (a copy; missing positions last). */
function organicByPosition(organic) {
  if (!Array.isArray(organic)) return [];
  return organic
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
}

/** The top organic result's hostname without "www.", or null. */
function topSerpDomain(organic) {
  return serpItemHost(organicByPosition(organic)[0]) || null;
}

function registrableLabel(host) {
  const parts = String(host || '').split('.').filter(Boolean);
  if (parts.length < 2) return parts[0] || '';
  const lastTwo = parts.slice(-2).join('.');
  if (TWO_PART_SUFFIXES.has(lastTwo) && parts.length >= 3) return parts[parts.length - 3];
  return parts[parts.length - 2];
}

/** A host's registrable label with hyphens removed: www.coca-cola.com -> "cocacola". */
function siteLabel(host) {
  return registrableLabel(host).replace(/-/g, '');
}

function stripPunct(s) {
  return String(s).replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** The words of a URL's path, lowercased: /en-us/microsoft-365/planner -> en, us, microsoft, 365, planner. */
function urlPathTokens(link) {
  try {
    return decodeURIComponent(new URL(link).pathname).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  } catch {
    return [];
  }
}

/** How many of the top organic results the sitelinks rule looks at. */
const SITELINKS_TOP_N = 3;

/**
 * How many leading seed words spell `label`, leaving at least one word over
 * (["home", "depot", "paint"] + "homedepot" -> 2), or 0.
 */
function labelWordCount(tokens, label) {
  let joined = '';
  for (let k = 1; k < tokens.length && joined.length < label.length; k++) {
    joined += tokens[k - 1];
    if (joined === label) return k;
  }
  return 0;
}

/**
 * KR trust fix (I) + retest: does the seed's SERP say the searcher wants one
 * site? `brand` is the seed without spaces or punctuation. One idea: a site
 * is the query's brand when its label is the whole seed, or when Google marks
 * it as the destination (sitelinks under it, or a knowledge panel linking it).
 * True when:
 *  1. the top organic result's registrable label (hyphens removed) is the
 *     brand ("spirit halloween" -> spirithalloween.com);
 *  2. the knowledge panel's website has the brand as its label ("asana" ->
 *     a panel linking asana.com, even when another page ranks first);
 *  3. one of the top 3 organic results has sitelinks and the brand as its
 *     label;
 *  4. brand + product: a seed of 2 or 3 words whose first word(s) spell the
 *     top result's label has every other word in that result's URL path
 *     ("home depot paint" -> homedepot.com/b/Paint/...), and the knowledge
 *     panel links the same site, or (one-word label only) the top result has
 *     sitelinks. Without that signal an exact-match generic domain is not a brand
 *     ("project management software" -> projectmanagement.com/software,
 *     "hotels paris" -> hotels.com/...-paris).
 * `knowledgeGraph` and per-result `sitelinks` are optional. A SERP stored
 * before sitelinks were kept (no result has a `sitelinks` number) cannot show
 * the signal, so rule 4 falls back to a one-word label there
 * ("microsoft planner" -> microsoft.com/en-us/microsoft-365/planner).
 * Pure; no vendor call.
 */
function isNavigationalSerp(seed, organic, knowledgeGraph = null) {
  const canon = canonicalKeyword(seed == null ? '' : seed);
  const brand = stripPunct(canon);
  if (!brand) return false;
  const ranked = organicByPosition(organic);
  const top = ranked[0];
  const topLabel = siteLabel(serpItemHost(top));
  const panelLabel = siteLabel(urlHost(knowledgeGraph?.website));

  if (topLabel === brand || panelLabel === brand) return true;
  if (ranked.slice(0, SITELINKS_TOP_N).some((item) => item.sitelinks > 0 && siteLabel(serpItemHost(item)) === brand)) {
    return true;
  }

  const tokens = canon.split(' ').map(stripPunct).filter(Boolean);
  if (!topLabel || tokens.length < 2 || tokens.length > 3) return false;
  const labelWords = labelWordCount(tokens, topLabel);
  if (labelWords === 0) return false;
  // A label of several seed words needs the knowledge panel: Google also puts
  // sitelinks under an exact-match generic domain when the query spells it
  // (projectmanagement.com for "project management software").
  const signalled = panelLabel === topLabel || (labelWords === 1 && top.sitelinks > 0);
  const sitelinksKnown = ranked.some((item) => typeof item.sitelinks === 'number');
  if (!signalled && (sitelinksKnown || labelWords > 1)) return false;
  const pathWords = new Set(urlPathTokens(top.link));
  return tokens.slice(labelWords).every((t) => pathWords.has(t));
}

// ─── SERP Feature Filtering ─────────────────────────────────────────────────

/** The People Also Ask feature key, as DataForSEO sends it in serp_item_types. */
const PAA_SERP_FEATURE = 'people_also_ask';

const KNOWN_SERP_FEATURES = new Set([
  'featured_snippet',
  PAA_SERP_FEATURE,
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

/** A People Also Ask entry with question text (the ones the UI lists). */
function isPaaQuestion(q) {
  return !!q && typeof q.question === 'string' && q.question.trim() !== '';
}

/**
 * KR retest A3: one PAA truth per keyword. DataForSEO's serpFeatures are its
 * own snapshot of the SERP, while keyword details show the live Serper SERP
 * (`serp`: { organic, peopleAlsoAsk }, from KeywordDetail or Serper). When a
 * live SERP is known, a row's PAA feature follows it: added when the SERP has
 * questions, removed when it has organic results but no questions. Without a
 * live SERP the row is returned as is. Pure: returns a new row when it
 * changes anything, never edits the one passed in (it may be shared with the
 * cache write).
 */
function alignPaaFeature(item, serp) {
  if (!item || !serp) return item;
  const features = Array.isArray(item.serpFeatures) ? item.serpFeatures : [];
  const listed = features.includes(PAA_SERP_FEATURE);
  const live = Array.isArray(serp.peopleAlsoAsk) && serp.peopleAlsoAsk.some(isPaaQuestion);
  if (live && !listed) return { ...item, serpFeatures: [...features, PAA_SERP_FEATURE] };
  const known = Array.isArray(serp.organic) && serp.organic.length > 0;
  if (!live && known && listed) return { ...item, serpFeatures: features.filter((f) => f !== PAA_SERP_FEATURE) };
  return item;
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
        keyword: canonicalKeyword(seedKeyword),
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
      seed = mapDataForSEOKeyword(seedData, { depth: 0 });
    }

    // Extract related keywords
    // KR-52: at depth 2 the vendor walks several "related searches" branches,
    // and one keyword can be reached from more than one of them. Keep the
    // first occurrence only: a duplicate row would be billed (1 credit per
    // row) and rendered twice. KR trust fix (D): "duplicate" means the same
    // CANONICAL keyword, so spelling variants that differ only by Unicode form
    // (Thai SARA AM, half-width katakana) are one row too.
    const seedKey = canonicalKeyword(seedKeyword);
    const seen = new Set();
    for (const item of items) {
      const kd = item?.keyword_data;
      if (!kd) continue;
      const mapped = mapDataForSEOKeyword(kd, { depth: Number.isInteger(item.depth) ? item.depth : null });
      const key = canonicalKeyword(mapped.keyword);
      // Skip the seed keyword in related list
      if (key === seedKey) {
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

const VALID_INTENTS = new Set(['informational', 'commercial', 'navigational', 'transactional']);

/** A finite number, else null (0 stays 0). */
function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * KR trust fix (A): a finite number above 0, else null. DataForSEO sends 0
 * for difficulty and CPC when it has no estimate (most non-English
 * keywords), so 0 is "unknown", not "easy" or "free".
 */
function positiveOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function mapSecondaryIntents(foreign, main) {
  if (!Array.isArray(foreign)) return [];
  const out = [];
  for (const raw of foreign) {
    if (typeof raw !== 'string') continue;
    const intent = raw.trim().toLowerCase();
    if (!VALID_INTENTS.has(intent) || intent === main || out.includes(intent)) continue;
    out.push(intent);
  }
  return out;
}

function mapAvgBacklinks(info) {
  if (!info || typeof info !== 'object') return null;
  const out = {
    backlinks: finiteOrNull(info.backlinks),
    referringDomains: finiteOrNull(info.referring_domains),
    rank: finiteOrNull(info.rank),
  };
  return out.backlinks == null && out.referringDomains == null && out.rank == null ? null : out;
}

/**
 * Map a DataForSEO keyword_data object to our internal format.
 *
 * @param {object} kd - keyword_data
 * @param {{ depth?: number|null }} [opts] - the item's depth (seed 0)
 */
function mapDataForSEOKeyword(kd, opts = {}) {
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
    // KR trust fix (A): a month the vendor has no figure for stays null.
    monthlySearches = months.map((m) => finiteOrNull(m.search_volume));
    const datable = months.every((m) => Number.isInteger(m.year) && Number.isInteger(m.month) && m.month >= 1 && m.month <= 12);
    monthlyPeriods = datable ? months.map((m) => `${m.year}-${String(m.month).padStart(2, '0')}`) : [];
  }

  // KR-07: a missing difficulty is UNKNOWN, not 0. Defaulting to 0 rendered
  // "0 Easy" for head terms with millions of searches in most non-US markets.
  const difficulty = props.keyword_difficulty;
  // KR-50: a missing intent is unknown too; it used to be reported as
  // "informational", which the UI could not tell apart from a real label.
  const intent = typeof intentInfo.main_intent === 'string' ? intentInfo.main_intent.trim().toLowerCase() : '';

  const coreKeyword = typeof props.core_keyword === 'string' && props.core_keyword.trim()
    ? props.core_keyword.trim()
    : null;

  return {
    keyword: kd.keyword || '',
    // KR trust fix (A): null = the vendor sent no volume; a real 0 stays 0.
    searchVolume: finiteOrNull(info.search_volume),
    keywordDifficulty: positiveOrNull(difficulty),
    cpc: positiveOrNull(info.cpc),
    searchIntent: intent || null,
    secondaryIntents: mapSecondaryIntents(intentInfo.foreign_intent, intent),
    monthlySearches,
    monthlyPeriods,
    serpFeatures: filterSerpFeatures(serp.serp_item_types),
    isQuestion: isQuestionKeyword(kd.keyword || ''),
    coreKeyword,
    depth: Number.isInteger(opts.depth) ? opts.depth : null,
    avgBacklinks: mapAvgBacklinks(kd.avg_backlinks_info),
  };
}

/**
 * KR trust fix (C): bring a row served from the KeywordSearch cache up to the
 * current contract. Rows cached before 26 Nov 2026 hold 0 for a missing
 * difficulty or CPC and lack the newer fields; they live up to 14 days.
 * Accepts a plain object or a Mongoose subdocument.
 */
function normalizeStoredItem(item) {
  if (!item || typeof item !== 'object') return null;
  const src = typeof item.toObject === 'function' ? item.toObject() : item;
  const intent = typeof src.searchIntent === 'string' && src.searchIntent.trim()
    ? src.searchIntent.trim().toLowerCase()
    : null;
  return {
    keyword: typeof src.keyword === 'string' ? src.keyword : '',
    searchVolume: finiteOrNull(src.searchVolume),
    keywordDifficulty: positiveOrNull(src.keywordDifficulty),
    cpc: positiveOrNull(src.cpc),
    searchIntent: intent,
    secondaryIntents: mapSecondaryIntents(src.secondaryIntents, intent),
    monthlySearches: Array.isArray(src.monthlySearches) ? src.monthlySearches.map(finiteOrNull) : [],
    monthlyPeriods: Array.isArray(src.monthlyPeriods) ? src.monthlyPeriods.filter((p) => typeof p === 'string') : [],
    serpFeatures: Array.isArray(src.serpFeatures) ? src.serpFeatures.filter((f) => typeof f === 'string') : [],
    isQuestion: src.isQuestion === true || isQuestionKeyword(src.keyword || ''),
    coreKeyword: typeof src.coreKeyword === 'string' && src.coreKeyword.trim() ? src.coreKeyword : null,
    depth: Number.isInteger(src.depth) ? src.depth : null,
    avgBacklinks: src.avgBacklinks && typeof src.avgBacklinks === 'object'
      ? {
        backlinks: finiteOrNull(src.avgBacklinks.backlinks),
        referringDomains: finiteOrNull(src.avgBacklinks.referringDomains),
        rank: finiteOrNull(src.avgBacklinks.rank),
      }
      : null,
  };
}

// ─── Serper: SERP Results + PAA ──────────────────────────────────────────────

/**
 * KR retest A2: the knowledge panel's identity, a free brand signal in the
 * Serper reply we already pay for. null when there is no panel.
 */
function mapKnowledgeGraph(kg) {
  if (!kg || typeof kg !== 'object') return null;
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const out = { title: text(kg.title), type: text(kg.type), website: text(kg.website) };
  return out.title || out.type || out.website ? out : null;
}

/**
 * Fetch SERP results and People Also Ask from Serper API.
 *
 * Each organic row carries `sitelinks` (how many sitelinks Google showed
 * under it) and the result carries `knowledgeGraph`, both for
 * isNavigationalSerp. They are stored in KeywordDetail but are not part of
 * the /detail response.
 *
 * @param {string} keyword
 * @param {string} gl - country code, e.g. "us"
 * @param {string} hl - language code, e.g. "en"
 * @returns {Promise<{ organic: Object[], peopleAlsoAsk: Object[], knowledgeGraph: Object|null }>}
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
    const organic = (data.organic || []).map((item, index) => ({
      position: item.position ?? (index + 1),
      domain: item.domain || urlHost(item.link),
      title: item.title || '',
      link: item.link || '',
      snippet: item.snippet || '',
      sitelinks: Array.isArray(item.sitelinks) ? item.sitelinks.length : 0,
    }));

    // Map People Also Ask
    const peopleAlsoAsk = (data.peopleAlsoAsk || []).map((item) => ({
      question: item.question || '',
      snippet: item.snippet || '',
      link: item.link || '',
    }));

    return { organic, peopleAlsoAsk, knowledgeGraph: mapKnowledgeGraph(data.knowledgeGraph) };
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
  canonicalKeyword,
  isQuestionKeyword,
  isNavigationalSerp,
  topSerpDomain,
  isPaaQuestion,
  alignPaaFeature,
  PAA_SERP_FEATURE,
  normalizeStoredItem,
  mapDataForSEOKeyword,
  labsLocale,
  SUPPORTED_COUNTRIES,
  DATAFORSEO_UNSUPPORTED_COUNTRIES,
  LABS_LANGUAGE_OVERRIDES,
  RELATED_KEYWORDS_DEPTH,
};
