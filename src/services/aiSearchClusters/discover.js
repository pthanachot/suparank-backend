'use strict';

/**
 * AI Search Clusters, stage 1 "discover" (kc/SPEC.md D2.1).
 *
 * One search-backed LLM call turns a topic and a market into 5 to 8 clusters.
 * Each cluster is ONE page an AI engine would cite: the prompts people ask AI
 * assistants, the Google searches an engine runs to answer them (fan-out),
 * and the page to create.
 *
 * Transport copies aiTrackerController.suggestPrompts (proven in production):
 * OpenAI Responses API + web_search + Structured Outputs (json_schema,
 * strict), then a Chat Completions fallback without search. The model output
 * is never trusted: normalizeDiscovery (pure) enforces every rule of D2.1.
 *
 * Never logs the API key, the prompt text or a response body.
 */

const scanEngine = require('../aiTrackerScanEngine');
const vendorCostLedger = require('../vendorCostLedger');
const { COUNTRY_LOCALES_BY_NAME, SUPPORTED_LANGUAGES } = require('../../config/locales');

// ─── Enums and limits (D2.1) ────────────────────────────────────────────────

const INTENTS = Object.freeze(['informational', 'commercial', 'transactional', 'navigational']);
const STAGES = Object.freeze(['learn', 'compare', 'choose', 'use']);
const PAGE_FORMATS = Object.freeze(['guide', 'comparison', 'listicle', 'how-to', 'faq', 'product', 'review', 'glossary']);

const LIMITS = Object.freeze({
  maxClusters: 8,
  minClusters: 3,
  /** Raw clusters read from the model output (bounds the work on a runaway answer). */
  maxRawClusters: 20,
  nameMin: 2,
  nameMax: 60,
  summaryMax: 200,
  keywordMax: 80,
  promptMin: 3,
  promptMax: 200,
  /** Model prompts per cluster. The user's own prompts are never dropped by this cap. */
  promptsPerCluster: 6,
  fanoutMin: 2,
  fanoutMax: 80,
  fanoutPerCluster: 6,
  titleMax: 110,
  mustCoverMin: 3,
  mustCoverMax: 160,
  mustCoverPerCluster: 6,
  userPrompts: 10,
});

const RESPONSES_TIMEOUT_MS = 60000;
const CHAT_TIMEOUT_MS = 40000;
// Read per call so the tests can shorten them (__test.setTimeouts).
let timeouts = { responses: RESPONSES_TIMEOUT_MS, chat: CHAT_TIMEOUT_MS };
/** Output ceilings: 8 clusters in a non-Latin script plus reasoning fit well inside. */
const RESPONSES_MAX_OUTPUT_TOKENS = 16000;
const CHAT_MAX_COMPLETION_TOKENS = 12000;

const LOG = '[ai-search-clusters]';

// ─── Text helpers (pure) ────────────────────────────────────────────────────

/** A trimmed single-line string: control characters out, whitespace collapsed. */
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u200B\uFEFF]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * No em or en dashes in rendered copy: a dash between digits becomes a
 * hyphen ("5–10" → "5-10"), any other one becomes `sep`. Leading and trailing
 * separators left behind are dropped.
 */
function undash(text, sep) {
  return text
    .replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2')
    .replace(/\s*[–—]+\s*/g, sep)
    .replace(/^[\s,:;]+|[\s,:;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Drops one pair of wrapping quotes ("…", “…”, «…», 「…」), unless the inner
 * text quotes too ('"A" vs "B"' stays as it is).
 */
function unquote(text) {
  const m = text.match(/^(["'“‘«「『])([\s\S]*)(["'”’»」』])$/);
  if (!m) return text;
  const inner = m[2];
  if (inner.includes(m[1]) || inner.includes(m[3])) return text;
  return inner.trim();
}

/**
 * Cut to `max` code units at a word boundary when one is close enough, never
 * inside a surrogate pair, with trailing punctuation removed.
 */
function clip(text, max) {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  const space = cut.lastIndexOf(' ');
  if (space >= Math.floor(max * 0.6)) cut = cut.slice(0, space);
  return cut.replace(/[\s,;:.\-([{/&+]+$/, '').trim();
}

/**
 * The dedupe key of a prompt or query: NFKC, lower case, punctuation out,
 * whitespace collapsed. "Best CRM?" and "best crm" are one prompt.
 */
function textKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function enumOr(value, allowed, fallback) {
  const v = cleanText(typeof value === 'string' ? value : '').toLowerCase();
  return allowed.includes(v) ? v : fallback;
}

const FORMAT_ALIASES = Object.freeze({
  'how to': 'how-to',
  howto: 'how-to',
  'how-to guide': 'how-to',
  tutorial: 'how-to',
  list: 'listicle',
  'list post': 'listicle',
  comparisons: 'comparison',
  versus: 'comparison',
  vs: 'comparison',
  faqs: 'faq',
  'product page': 'product',
  'landing page': 'product',
  reviews: 'review',
  'buying guide': 'guide',
  definition: 'glossary',
});

function pageFormatOf(value) {
  const v = cleanText(typeof value === 'string' ? value : '').toLowerCase().replace(/_/g, ' ');
  if (PAGE_FORMATS.includes(v)) return v;
  const dashed = v.replace(/\s+/g, '-');
  if (PAGE_FORMATS.includes(dashed)) return dashed;
  return FORMAT_ALIASES[v] || 'guide';
}

/** A display line (name, summary, title, must-cover item): cleaned, undashed, clipped. */
function displayLine(value, max, sep) {
  const text = undash(unquote(cleanText(value)), sep);
  return clip(text, max);
}

/** A model prompt: cleaned, unquoted, undashed; '' when outside 3..200 chars (a cut question is broken). */
function promptLine(value) {
  const text = undash(unquote(cleanText(value)), ', ');
  return text.length >= LIMITS.promptMin && text.length <= LIMITS.promptMax && textKey(text) ? text : '';
}

/** A Google-style search: no question marks or dashes; '' when outside 2..80 chars (a cut query is not a real search). */
function queryLine(value) {
  const text = undash(unquote(cleanText(value)), ' ')
    .replace(/[?？¿!！]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length >= LIMITS.fanoutMin && text.length <= LIMITS.fanoutMax && textKey(text) ? text : '';
}

/** The user's own prompts as given (trimmed), deduped by key, at most 10. */
function cleanUserPrompts(userPrompts) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(userPrompts) ? userPrompts : []) {
    const text = cleanText(raw);
    const key = textKey(text);
    if (!text || !key || seen.has(key)) continue;
    seen.add(key);
    out.push({ text, key });
    if (out.length >= LIMITS.userPrompts) break;
  }
  return out;
}

// ─── normalizeDiscovery (pure) ──────────────────────────────────────────────

function rawClustersOf(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.clusters)) return parsed.clusters;
  return [];
}

/** One raw model cluster → a candidate (prompts not yet assigned), or null. */
function candidateOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const fanout = [];
  const fanoutKeys = new Set();
  for (const q of Array.isArray(raw.fanout) ? raw.fanout : []) {
    const query = queryLine(q);
    const key = textKey(query);
    if (!query || fanoutKeys.has(key)) continue;
    fanoutKeys.add(key);
    fanout.push(query);
  }

  let keyword = queryLine(raw.keyword);
  let name = displayLine(raw.name, LIMITS.nameMax, ': ');
  if (name.length < LIMITS.nameMin) name = clip(keyword, LIMITS.nameMax);
  if (name.length < LIMITS.nameMin) return null;
  if (!keyword) keyword = fanout[0] || clip(name, LIMITS.keywordMax);

  // The keyword is shown on its own: a fan-out search equal to it adds nothing.
  const keywordKey = textKey(keyword);
  const fanoutOut = fanout.filter((q) => textKey(q) !== keywordKey).slice(0, LIMITS.fanoutPerCluster);

  const page = raw.page && typeof raw.page === 'object' ? raw.page : {};
  const mustCover = [];
  const coverKeys = new Set();
  for (const item of Array.isArray(page.mustCover) ? page.mustCover : []) {
    const text = displayLine(item, LIMITS.mustCoverMax, ', ');
    const key = textKey(text);
    if (text.length < LIMITS.mustCoverMin || !key || coverKeys.has(key)) continue;
    coverKeys.add(key);
    mustCover.push(text);
    if (mustCover.length >= LIMITS.mustCoverPerCluster) break;
  }

  return {
    name,
    nameKey: textKey(name),
    summary: displayLine(raw.summary, LIMITS.summaryMax, ', '),
    keyword,
    intent: enumOr(raw.intent, INTENTS, 'informational'),
    stage: enumOr(raw.stage, STAGES, 'learn'),
    isPillar: raw.isPillar === true,
    rawPrompts: Array.isArray(raw.prompts) ? raw.prompts : [],
    prompts: [],
    fanout: fanoutOut,
    page: {
      format: pageFormatOf(page.format),
      title: displayLine(page.title, LIMITS.titleMax, ': ') || name,
      mustCover,
    },
  };
}

/**
 * Merge `dup` (a later cluster with the same target keyword) into `into`:
 * its raw prompts are appended (the per-cluster caps apply later), its
 * fan-out searches join (deduped, never the keyword, at most 6), and the
 * pillar mark is kept. Name, summary and page stay the first cluster's.
 */
function mergeCandidate(into, dup) {
  into.rawPrompts = into.rawPrompts.concat(dup.rawPrompts);
  const keywordKey = textKey(into.keyword);
  const keys = new Set([keywordKey, ...into.fanout.map(textKey)]);
  for (const q of dup.fanout) {
    if (into.fanout.length >= LIMITS.fanoutPerCluster) break;
    const key = textKey(q);
    if (!key || keys.has(key)) continue;
    keys.add(key);
    into.fanout.push(q);
  }
  if (dup.isPillar) into.isPillar = true;
}

/**
 * The shared core of normalizeDiscovery and group.normalizeGrouping: the
 * model's clusters → the kept candidates (pillar first) with their prompts
 * assigned, or null when fewer than 3 survive. Pure.
 *
 * Options beyond normalizeDiscovery's (all optional, defaults = discover):
 *  - maxClusters / promptsPerCluster: the caps.
 *  - reservedPromptKeys: textKeys a MODEL prompt may not take (the run's
 *    tracked prompts); a user prompt is never blocked by them.
 *  - onCandidate(c, raw): called for each new candidate (carry extra fields).
 *  - onMerge(into, dup): called after a same-keyword candidate is merged.
 *  - hasContent(c): a cluster with no prompts survives when this is true.
 * Each candidate carries `order` (its model position among the candidates).
 *
 * @returns {{ kept: object[], pillar: object } | null}
 */
function selectCandidates(parsed, {
  userPrompts = [],
  maxClusters = LIMITS.maxClusters,
  promptsPerCluster = LIMITS.promptsPerCluster,
  reservedPromptKeys = null,
  onCandidate = null,
  onMerge = null,
  hasContent = null,
} = {}) {
  const users = cleanUserPrompts(userPrompts);
  const userByKey = new Map(users.map((u) => [u.key, u.text]));
  const reserved = reservedPromptKeys instanceof Set ? reservedPromptKeys : new Set(reservedPromptKeys || []);

  // 1. Candidates in model order; a repeated name is the same page twice.
  //    A repeated target keyword is too (review ASC-7: two pages for one
  //    Google keyword compete with each other): the later cluster is merged
  //    into the first one with that keyword. Its prompts and fan-out searches
  //    join the first cluster, and a pillar mark is kept.
  const candidates = [];
  const nameKeys = new Set();
  const byKeyword = new Map();
  for (const raw of rawClustersOf(parsed).slice(0, LIMITS.maxRawClusters)) {
    const c = candidateOf(raw);
    if (!c || nameKeys.has(c.nameKey)) continue;
    nameKeys.add(c.nameKey);
    if (onCandidate) onCandidate(c, raw);
    const keywordKey = textKey(c.keyword);
    const first = keywordKey ? byKeyword.get(keywordKey) : null;
    if (first) {
      mergeCandidate(first, c);
      if (onMerge) onMerge(first, c);
      continue;
    }
    if (keywordKey) byKeyword.set(keywordKey, c);
    c.order = candidates.length;
    candidates.push(c);
  }

  // 2. Prompts: one global dedupe (first cluster wins). A prompt past one
  //    cluster's cap stays free for a later cluster.
  const seen = new Set();
  for (const c of candidates) {
    let modelCount = 0;
    for (const raw of c.rawPrompts) {
      const text = promptLine(raw);
      const key = textKey(text);
      const rawKey = textKey(cleanText(raw));
      // The model's copy of a user prompt keeps the user's exact words.
      const userKey = userByKey.has(rawKey) ? rawKey : (key && userByKey.has(key) ? key : '');
      if (userKey) {
        if (seen.has(userKey)) continue;
        seen.add(userKey);
        c.prompts.push({ text: userByKey.get(userKey), key: userKey, user: true });
        continue;
      }
      if (!text || !key || seen.has(key) || reserved.has(key) || modelCount >= promptsPerCluster) continue;
      modelCount++;
      seen.add(key);
      c.prompts.push({ text, key, user: false });
    }
  }

  // 3. No prompts, no cluster (unless the caller's hasContent keeps it).
  const withPrompts = candidates.filter((c) => c.prompts.length > 0 || (hasContent ? hasContent(c) === true : false));
  if (withPrompts.length === 0) return null;

  // 4. Exactly one pillar, moved to the front; 5. cap at maxClusters keeping it.
  let pillarIdx = withPrompts.findIndex((c) => c.isPillar);
  if (pillarIdx < 0) pillarIdx = 0;
  const pillar = withPrompts[pillarIdx];
  const rest = withPrompts.filter((_, i) => i !== pillarIdx).slice(0, maxClusters - 1);
  const kept = [pillar, ...rest];
  if (kept.length < LIMITS.minClusters) return null;

  // 6. Every user prompt in exactly one kept cluster; the rest go to the pillar.
  const placed = new Set();
  for (const c of kept) for (const p of c.prompts) if (p.user) placed.add(p.key);
  for (const u of users) {
    if (placed.has(u.key)) continue;
    placed.add(u.key);
    pillar.prompts.push({ text: u.text, key: u.key, user: true });
  }

  return { kept, pillar };
}

/**
 * The model's answer → the run's clusters (kc/SPEC.md D2.1). Pure.
 *
 *  - Text: trimmed, whitespace collapsed, no em or en dashes; names <= 60
 *    (at least 2), summaries <= 200, titles <= 110, must-cover items <= 160
 *    (clipped at a word); prompts 3..200 and searches 2..80 (dropped when
 *    outside: a cut question is not a real one).
 *  - Enums: intent (default informational), stage (default learn), page
 *    format (default guide; "how to", "list", "vs" and similar aliases map).
 *  - Prompts: deduped case-insensitively across the whole run (first cluster
 *    wins), at most 6 model prompts per cluster. A user prompt keeps the
 *    user's exact wording, sits in exactly one cluster, and is never cut by
 *    the cap; one the model did not place is appended to the pillar.
 *  - Exactly one pillar: the first cluster marked, else the first cluster;
 *    it is moved to the front (id "c1").
 *  - Clusters with a duplicate name or no prompts are dropped; a cluster
 *    whose target keyword repeats an earlier one is merged into it (prompts
 *    and fan-out); at most 8 are kept (the pillar always survives the cap).
 *  - Fewer than 3 clusters → [] (unusable).
 *
 * @param {unknown} parsed  the parsed JSON ({ clusters: [...] } or an array)
 * @param {{ userPrompts?: string[] }} [opts]
 * @returns {Array<object>} clusters shaped like types.ts Cluster minus `opportunity`
 */
function normalizeDiscovery(parsed, { userPrompts = [] } = {}) {
  const picked = selectCandidates(parsed, { userPrompts });
  if (!picked) return [];
  const { kept, pillar } = picked;

  return kept.map((c, i) => ({
    id: `c${i + 1}`,
    name: c.name,
    summary: c.summary,
    keyword: c.keyword,
    intent: c.intent,
    stage: c.stage,
    isPillar: c === pillar,
    prompts: c.prompts.map((p) => p.text),
    fanout: c.fanout.map((query) => ({ query, volume: null })),
    page: { format: c.page.format, title: c.page.title, mustCover: c.page.mustCover.slice() },
    evidence: null,
    keywordVolume: null,
    demand: null,
  }));
}

// ─── Structured Outputs schema ──────────────────────────────────────────────

/**
 * The json_schema object for OpenAI Structured Outputs (strict): every
 * object has additionalProperties false and lists every property in
 * `required`. Lengths and counts are enforced by normalizeDiscovery, not the
 * schema (strict mode support for minItems / maxLength varies by model).
 * Used as `text.format: { type: 'json_schema', ...DISCOVERY_SCHEMA }`
 * (Responses) and `response_format: { type: 'json_schema', json_schema: DISCOVERY_SCHEMA }` (Chat).
 */
function deepFreeze(node) {
  if (node && typeof node === 'object' && !Object.isFrozen(node)) {
    Object.freeze(node);
    for (const v of Object.values(node)) deepFreeze(v);
  }
  return node;
}

const DISCOVERY_SCHEMA = deepFreeze({
  name: 'ai_search_clusters',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['clusters'],
    properties: {
      clusters: {
        type: 'array',
        description: '5 to 8 clusters. Each cluster is one page an AI engine would cite.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'summary', 'keyword', 'intent', 'stage', 'isPillar', 'prompts', 'fanout', 'page'],
          properties: {
            name: { type: 'string', description: '2 to 6 words naming the sub-topic.' },
            summary: { type: 'string', description: 'One sentence: who asks and what they need.' },
            keyword: { type: 'string', description: 'The short Google keyword (1 to 5 words) the page targets.' },
            intent: { type: 'string', enum: INTENTS.slice() },
            stage: { type: 'string', enum: STAGES.slice() },
            isPillar: { type: 'boolean', description: 'True for exactly one cluster: the broad overview page.' },
            prompts: {
              type: 'array',
              description: '3 to 6 prompts real people type into ChatGPT, Perplexity or Gemini, each at most 200 characters.',
              items: { type: 'string' },
            },
            fanout: {
              type: 'array',
              description: '3 to 6 short Google searches an AI engine runs to answer these prompts, each at most 80 characters.',
              items: { type: 'string' },
            },
            page: {
              type: 'object',
              additionalProperties: false,
              required: ['format', 'title', 'mustCover'],
              properties: {
                format: { type: 'string', enum: PAGE_FORMATS.slice() },
                title: { type: 'string', description: 'Working title, at most 110 characters.' },
                mustCover: {
                  type: 'array',
                  description: '3 to 6 concrete facts, figures, steps or questions the page must contain.',
                  items: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
  },
});

// ─── Prompt (pure) ──────────────────────────────────────────────────────────

/**
 * The language a market writes in, for the prompt ("Thai", "German").
 * Taiwan and Hong Kong write Traditional Chinese, China Simplified.
 * '' when the country is unknown.
 */
function marketLanguageName(countryName) {
  const entry = COUNTRY_LOCALES_BY_NAME[cleanText(countryName)];
  if (!entry) return '';
  if (entry.country === 'TW' || entry.country === 'HK') return 'Traditional Chinese';
  if (entry.country === 'CN') return 'Simplified Chinese';
  const lang = SUPPORTED_LANGUAGES.find((l) => l.code === entry.languageCode);
  return lang ? lang.label : '';
}

const INSTRUCTIONS = `You plan content for AI search. Your output tells an SEO agency which pages to publish so that AI assistants (ChatGPT, Perplexity, Gemini, Google AI Mode) cite them in their answers.

TASK
For the topic and market in the input, find what real people in that market ask AI assistants about the topic. Group those questions into 5 to 8 clusters. A cluster is ONE page: an AI engine answering any prompt in the cluster would cite that same page.

RESEARCH FIRST
Use web search to see how the topic is discussed in this market today: the words locals use, the options they weigh, typical prices, local rules and recent changes. Use what you find to make the prompts specific, local and current. Do not copy text from the pages you read.

CLUSTERS
- Return 5 to 8 clusters. A few distinct clusters beat many overlapping ones.
- Exactly one cluster has "isPillar": true. It is the broad overview page of the whole topic. Every other cluster has "isPillar": false and covers one narrower sub-topic.
- One cluster is one page. If one page would answer two clusters, merge them. If a cluster needs two different pages, split it.
- Spread the clusters over the journey where it fits the topic: learn (what it is, why it matters, how it works), compare (options, X vs Y, alternatives), choose (best for a need, pricing, how to pick), use (how to, setup, mistakes, fixes).
- name: 2 to 6 words naming the sub-topic. It is a label, not a page title. Example: "Pricing and costs".
- summary: one sentence on who asks and what they need to know.
- keyword: the short Google search (1 to 5 words) the page should rank for. It must be a phrase people really type into Google, not a sentence.
- intent: informational, commercial, transactional or navigational.
- stage: learn, compare, choose or use.

PROMPTS (what people type into ChatGPT, Perplexity or Gemini)
- 3 to 6 prompts per cluster.
- Each prompt is at most 200 characters, spaces included. A longer prompt is thrown away.
- Write them the way real users write to an AI assistant: full questions or requests, often with their situation, limits or goal. Example: "I run a 5 person accounting firm. Which CRM is easiest to set up without IT help?" Mix short prompts and detailed ones.
- Every prompt stands on its own and can get a concrete answer.
- Do not name brands, products or companies unless the topic itself names one.
- No placeholders such as "your industry" or "[product]".
- Never repeat a prompt or a near copy of one, inside a cluster or across clusters.

FAN-OUT SEARCHES
- fanout: 3 to 6 short Google searches (2 to 6 words, at most 80 characters, no question marks) that an AI engine would run on the web to answer this cluster's prompts. They are keyword-style queries, not questions to a person.
- Do not repeat the cluster keyword as a fan-out search.

PAGE TO CREATE
- format: the page type most likely to earn the citation: guide, comparison, listicle, how-to, faq, product, review or glossary.
- title: a specific working title, at most 110 characters.
- mustCover: 3 to 6 concrete items the page must contain so an AI engine can quote it: facts, figures, steps, criteria, comparisons or questions to answer. Each is specific to this cluster. Examples: "Monthly price per user of the main options", "Steps to import contacts from a spreadsheet". Never generic advice such as "use clear headings", "add an FAQ" or "optimize for SEO".

LANGUAGE
- Write keyword, prompts, fanout, page title and mustCover in the market language named in the input, the way people in that market write. Use local terms, units and currency.
- Write name and summary in the language the user typed the topic in.
- Never use em dashes or en dashes. Use commas, colons or periods.

USER PROMPTS
- The input may list the user's own prompts. Put each one, word for word, in the prompts of the ONE cluster it fits best. Never change, translate or drop them. Never put one in two clusters. They count toward that cluster's prompts.

Return only the JSON object that matches the schema.`;

/** The fallback runs without web search: the model is told so. */
const NO_SEARCH_NOTE = '\n\nWeb search is not available for this request. Use what you know about the topic and market.';

/**
 * The discovery prompt. Pure: the same input gives the same text.
 *
 * @param {{ topic: string, countryName: string, languageName?: string, userPrompts?: string[], today?: string }} args
 *   languageName defaults to the market's language (marketLanguageName);
 *   today ("YYYY-MM-DD") is added when given so prompts and titles are current.
 * @returns {{ instructions: string, input: string }}
 */
function buildDiscoveryPrompt({ topic, countryName, languageName, userPrompts = [], today } = {}) {
  const market = cleanText(countryName) || 'United States';
  const language = cleanText(languageName) || marketLanguageName(market) || `the main language of ${market}`;
  const lines = [
    `Topic: ${cleanText(topic)}`,
    `Market: ${market}`,
    `Market language: ${language}`,
  ];
  if (typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today)) lines.push(`Today: ${today}`);
  const users = cleanUserPrompts(userPrompts);
  lines.push('');
  if (users.length > 0) {
    lines.push('User prompts (place each one, word for word, in exactly one cluster):');
    users.forEach((u, i) => lines.push(`${i + 1}. ${u.text}`));
  } else {
    lines.push('User prompts: none.');
  }
  return { instructions: INSTRUCTIONS, input: lines.join('\n') };
}

// ─── Vendor calls ───────────────────────────────────────────────────────────

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Parse model text as JSON: as is, else inside a code fence, else the first
 * "{" to the last "}". null when nothing parses to an object.
 */
function parseModelJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const attempts = [text.trim()];
  const fence = text.match(/```(?:json)?\s*\n([\s\S]*?)(?:\n```|$)/i);
  if (fence) attempts.push(fence[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) attempts.push(text.slice(first, last + 1));
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* next attempt */ }
  }
  return null;
}

/** The output text of a Responses API answer (message → output_text parts). */
function responsesText(data) {
  let out = '';
  for (const item of Array.isArray(data && data.output) ? data.output : []) {
    if (item && item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && part.type === 'output_text' && typeof part.text === 'string') out += part.text;
      }
    }
  }
  return out;
}

/**
 * POST JSON to OpenAI with a hard deadline covering the body read too.
 * Resolves { ok, status, data } (data null when not ok); throws on network
 * failure or timeout (err.timedOut set).
 */
async function postOpenAi(url, apiKey, body, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      // Drain without reading the text into logs.
      try { await res.text(); } catch { /* ignore */ }
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    if (timedOut) err.timedOut = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function bookCost(ctx, api, model, data) {
  try {
    vendorCostLedger.recordPromptResearch(ctx || null, { api, model, data, action: 'ai_search_clusters' });
  } catch { /* the ledger never blocks a run */ }
}

/**
 * Review ASC-11: our timeout fired on the search-backed call. OpenAI most
 * likely finished and billed it (a non-streamed request is not cancelled by
 * the client going away), so book an estimate, as the LLM Scraper path does
 * on its timeout. With no response body, recordPromptResearch books one
 * web_search call at list price, marked pricing 'estimate' (tokens unknown,
 * booked as 0). Never throws.
 */
function bookTimeoutEstimate(ctx, model, err) {
  if (err && err.timedOut) bookCost(ctx, 'responses', model, null);
}

function warn(step, what) {
  console.warn(`${LOG} discover ${step}: ${what}`);
}

/** One attempt → the parsed object, or null (failure already logged). */
async function attempt(step, run) {
  try {
    const parsed = await run();
    if (!parsed) warn(step, 'no usable JSON');
    return parsed;
  } catch (err) {
    warn(step, err && err.timedOut ? 'timeout' : `request failed (${(err && err.name) || 'Error'})`);
    return null;
  }
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Stage 1: the clusters of a topic in a market.
 *
 * Responses API + web_search + json_schema (60 s), then Chat Completions with
 * json_schema and no search (40 s) when the first call fails or yields fewer
 * than 3 valid clusters. Each 2xx is booked with
 * vendorCostLedger.recordPromptResearch(ctx, { api, model, data }); a
 * Responses call our timeout cut off is booked as an estimate.
 * max_output_tokens is set on both calls (tracker-engine map note).
 *
 * @param {{ topic: string, countryName: string, languageName?: string, userPrompts?: string[],
 *   ctx?: { organizationId, workspaceId, userId } | null }} args
 * @returns {Promise<{ clusters: object[], model: string, api: 'responses'|'chat' }>}
 * @throws Error with .code 'AI_UNAVAILABLE' (no CHATGPT_API_KEY),
 *   'DISCOVERY_EMPTY' (an answer parsed but gave fewer than 3 valid clusters),
 *   'DISCOVERY_FAILED' (both calls failed or nothing parsed).
 */
async function discoverClusters({ topic, countryName, languageName, userPrompts = [], ctx = null } = {}) {
  const apiKey = process.env.CHATGPT_API_KEY;
  if (!apiKey) throw codedError('AI_UNAVAILABLE', 'AI discovery is not configured.');

  const model = scanEngine.openAiUtilityModel();
  const reasoning = scanEngine.isOpenAiReasoningModel(model);
  const { instructions, input } = buildDiscoveryPrompt({ topic, countryName, languageName, userPrompts, today: todayIso() });
  let parsedSomething = false;

  // 1. Responses API with web search (can read the market today).
  const viaResponses = await attempt('responses', async () => {
    const effort = reasoning ? scanEngine.openAiReasoningEffort(model, 'low') : null;
    let r;
    try {
      r = await postOpenAi('https://api.openai.com/v1/responses', apiKey, {
        model,
        instructions,
        input,
        tools: [{ type: 'web_search', search_context_size: 'low' }],
        ...(effort && { reasoning: { effort } }),
        text: { format: { type: 'json_schema', ...DISCOVERY_SCHEMA } },
        max_output_tokens: RESPONSES_MAX_OUTPUT_TOKENS,
        store: false,
      }, timeouts.responses);
    } catch (err) {
      bookTimeoutEstimate(ctx, model, err);
      throw err;
    }
    if (!r.ok) { warn('responses', `http ${r.status}`); return null; }
    bookCost(ctx, 'responses', model, r.data);
    return parseModelJson(responsesText(r.data));
  });
  if (viaResponses) {
    parsedSomething = true;
    const clusters = normalizeDiscovery(viaResponses, { userPrompts });
    if (clusters.length >= LIMITS.minClusters) return { clusters, model, api: 'responses' };
    warn('responses', 'too few valid clusters');
  }

  // 2. Chat Completions fallback (no web search, reasoning off for speed).
  const viaChat = await attempt('chat', async () => {
    const effort = reasoning ? scanEngine.openAiReasoningEffort(model, 'none') : null;
    const r = await postOpenAi('https://api.openai.com/v1/chat/completions', apiKey, {
      model,
      messages: [
        { role: 'system', content: instructions + NO_SEARCH_NOTE },
        { role: 'user', content: input },
      ],
      ...(effort && { reasoning_effort: effort }),
      max_completion_tokens: CHAT_MAX_COMPLETION_TOKENS,
      response_format: { type: 'json_schema', json_schema: DISCOVERY_SCHEMA },
    }, timeouts.chat);
    if (!r.ok) { warn('chat', `http ${r.status}`); return null; }
    bookCost(ctx, 'chat', model, r.data);
    const message = r.data && Array.isArray(r.data.choices) && r.data.choices[0] ? r.data.choices[0].message : null;
    return parseModelJson(message && typeof message.content === 'string' ? message.content : '');
  });
  if (viaChat) {
    parsedSomething = true;
    const clusters = normalizeDiscovery(viaChat, { userPrompts });
    if (clusters.length >= LIMITS.minClusters) return { clusters, model, api: 'chat' };
    warn('chat', 'too few valid clusters');
  }

  if (parsedSomething) throw codedError('DISCOVERY_EMPTY', 'The AI found too few clusters for this topic.');
  throw codedError('DISCOVERY_FAILED', 'The AI could not build clusters for this topic.');
}

module.exports = {
  normalizeDiscovery,
  DISCOVERY_SCHEMA,
  buildDiscoveryPrompt,
  discoverClusters,
  // Helpers shared with the runner and the tests.
  marketLanguageName,
  parseModelJson,
  INTENTS,
  STAGES,
  PAGE_FORMATS,
  LIMITS,
  // Shared with group.js (Search Clusters v3): cleaning, selection, transport.
  selectCandidates,
  helpers: {
    cleanText, textKey, clip, undash, unquote, displayLine, promptLine, queryLine,
    cleanUserPrompts, enumOr, pageFormatOf, deepFreeze, codedError, postOpenAi,
  },
  __test: {
    textKey, clip, undash, cleanText, responsesText, RESPONSES_TIMEOUT_MS, CHAT_TIMEOUT_MS,
    setTimeouts(next = {}) { timeouts = { ...timeouts, ...next }; },
    resetTimeouts() { timeouts = { responses: RESPONSES_TIMEOUT_MS, chat: CHAT_TIMEOUT_MS }; },
  },
};
