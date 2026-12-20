'use strict';

/**
 * Search Clusters, stage "group" (kc/SPEC-v3.md, pipeline step 2).
 *
 * ONE Chat Completions call (no web search, strict json_schema
 * 'search_clusters') groups the run's Google keywords, "People also ask"
 * questions and AI Tracker prompts into 5 to 10 pages, and writes for each
 * page new AI prompts, the searches an AI engine would run (fan-out) and the
 * page plan. One retry. The model refers to inputs by ref ids ("k12", "q3",
 * "t4") so keyword strings stay exactly as Keyword Research has them.
 *
 * The model output is never trusted: normalizeGrouping (pure) reuses
 * discover.js's cleaning and selection (selectCandidates) and then places
 * the refs. Never logs the API key, a prompt or a response body.
 */

const scanEngine = require('../aiTrackerScanEngine');
const vendorCostLedger = require('../vendorCostLedger');
const { canonicalKeyword } = require('../keywordService');
const discover = require('./discover');

const {
  INTENTS, STAGES, PAGE_FORMATS, LIMITS: DISCOVER_LIMITS, marketLanguageName, parseModelJson, selectCandidates, helpers,
} = discover;
const {
  cleanText, textKey, clip, queryLine, cleanUserPrompts, deepFreeze, codedError, postOpenAi,
} = helpers;

const LIMITS = Object.freeze({
  maxClusters: 10,
  minClusters: DISCOVER_LIMITS.minClusters,
  promptsPerCluster: 5,
  keywords: 150,
  questions: 10,
  tracked: 60,
  /** Chars of a keyword / question / tracked prompt shown to the model. */
  refTextMax: 200,
});

const CHAT_TIMEOUT_MS = 60000;
const RETRY_DELAY_MS = 1000;
const CHAT_MAX_COMPLETION_TOKENS = 12000;
let timings = { chat: CHAT_TIMEOUT_MS, retryDelay: RETRY_DELAY_MS };

const LOG = '[ai-search-clusters]';

// ─── Refs (pure) ────────────────────────────────────────────────────────────

/**
 * The key a model keyword is matched on: canonical (KR's key) with question
 * and exclamation marks out, since candidateOf strips them from the model's
 * keyword ("what is a crm?" matches "what is a crm").
 */
function matchKey(value) {
  return canonicalKeyword(String(value || '').replace(/[?？¿!！]+/g, ' '));
}

/**
 * The ref table both the prompt and normalizeGrouping read, so the ids
 * always agree: keywords k1.. (deduped by canonical keyword, max 150),
 * questions q1.. (max 10), tracked prompts t1.. (max 60), in input order.
 *
 * @returns {{ lines: { keywords: object[], questions: object[], tracked: object[] }, byId: Map<string, object>,
 *   keywordIdByCanon: Map<string, string>, trackedIdByKey: Map<string, string> }}
 */
function refTable({ keywords = [], questions = [], tracked = [] } = {}) {
  const byId = new Map();
  const keywordIdByCanon = new Map();
  const trackedIdByKey = new Map();
  const lines = { keywords: [], questions: [], tracked: [] };

  for (const row of Array.isArray(keywords) ? keywords : []) {
    if (lines.keywords.length >= LIMITS.keywords) break;
    const text = cleanText(row && row.keyword);
    const canon = text ? canonicalKeyword(text) : '';
    if (!canon || keywordIdByCanon.has(canon)) continue;
    const id = `k${lines.keywords.length + 1}`;
    const entry = { id, kind: 'keyword', canon, match: matchKey(text), row };
    keywordIdByCanon.set(canon, id);
    byId.set(id, entry);
    lines.keywords.push(entry);
  }

  const questionKeys = new Set();
  for (const q of Array.isArray(questions) ? questions : []) {
    if (lines.questions.length >= LIMITS.questions) break;
    const text = cleanText(q);
    const key = textKey(text);
    if (!key || questionKeys.has(key)) continue;
    questionKeys.add(key);
    const id = `q${lines.questions.length + 1}`;
    const entry = { id, kind: 'question', canon: canonicalKeyword(text), match: matchKey(text), text };
    byId.set(id, entry);
    lines.questions.push(entry);
  }

  const trackedKeys = new Set();
  for (const t of Array.isArray(tracked) ? tracked : []) {
    if (lines.tracked.length >= LIMITS.tracked) break;
    const text = cleanText(t && t.prompt);
    const key = textKey(text);
    if (!key || trackedKeys.has(key)) continue;
    trackedKeys.add(key);
    const id = `t${lines.tracked.length + 1}`;
    const entry = { id, kind: 'tracked', key, item: t };
    trackedIdByKey.set(key, id);
    byId.set(id, entry);
    lines.tracked.push(entry);
  }

  return { lines, byId, keywordIdByCanon, trackedIdByKey };
}

/** A model ref ("k12", "K012", "k12 | crm ...") → its canonical id, or ''. */
function refId(value) {
  if (typeof value !== 'string') return '';
  const m = value.match(/^\s*([kqt])\s*0*(\d{1,4})\b/i);
  return m ? `${m[1].toLowerCase()}${Number(m[2])}` : '';
}

function refList(...lists) {
  const out = [];
  for (const list of lists) {
    for (const v of Array.isArray(list) ? list : []) {
      const id = refId(v);
      if (id) out.push(id);
    }
  }
  return out;
}

/** One input line field: no newline, no "|" (the line separator), clipped. */
function lineText(value) {
  return clip(cleanText(value).replace(/\|/g, '/'), LIMITS.refTextMax);
}

function keywordLine(entry) {
  const r = entry.row || {};
  const parts = [entry.id, lineText(r.keyword)];
  if (typeof r.volume === 'number' && Number.isFinite(r.volume)) parts.push(`${Math.round(r.volume)}/mo`);
  if (typeof r.difficulty === 'number' && Number.isFinite(r.difficulty)) parts.push(`KD ${Math.round(r.difficulty)}`);
  if (typeof r.intent === 'string' && INTENTS.includes(r.intent)) parts.push(r.intent);
  return parts.join(' | ');
}

// ─── Schema ─────────────────────────────────────────────────────────────────

/** Strict Structured Outputs schema (lengths and counts enforced by normalizeGrouping). */
const GROUP_SCHEMA = deepFreeze({
  name: 'search_clusters',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['clusters'],
    properties: {
      clusters: {
        type: 'array',
        description: '5 to 10 clusters. Each cluster is one page.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'summary', 'keyword', 'keywordRefs', 'trackedRefs', 'intent', 'stage', 'isPillar', 'prompts', 'fanout', 'page'],
          properties: {
            name: { type: 'string', description: '2 to 6 words naming the sub-topic.' },
            summary: { type: 'string', description: 'One sentence: who searches and what they need.' },
            keyword: { type: 'string', description: 'The main Google keyword of the page, copied exactly from the input when one fits.' },
            keywordRefs: {
              type: 'array',
              description: 'Ref ids ("k12", "q3") of the keywords and questions this page answers. Each id in one cluster only.',
              items: { type: 'string' },
            },
            trackedRefs: {
              type: 'array',
              description: 'Ref ids ("t4") of the tracked prompts this page answers. Each id in one cluster only.',
              items: { type: 'string' },
            },
            intent: { type: 'string', enum: INTENTS.slice() },
            stage: { type: 'string', enum: STAGES.slice() },
            isPillar: { type: 'boolean', description: 'True for exactly one cluster: the broad overview page.' },
            prompts: {
              type: 'array',
              description: '2 to 5 new prompts real people type into ChatGPT, Perplexity or Gemini, each at most 200 characters.',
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

const INSTRUCTIONS = `You plan content for search. Your output tells an SEO agency which pages to publish so that each page ranks on Google for a group of keywords AND gets cited by AI assistants (ChatGPT, Perplexity, Gemini, Google AI Mode).

INPUT
- Topic, market, market language and today's date.
- Google keywords, one per line: "k12 | crm for small business | 2400/mo | KD 35 | commercial" = ref id, the exact keyword, Google searches per month in the market, keyword difficulty (1 to 100), search intent. A missing field is unknown.
- Google "People also ask" questions: "q3 | question".
- Tracked prompts the user already follows in an AI tracker: "t4 | prompt".
- User prompts: prompts the user wants covered.
Any list may be empty.

TASK
Group the input into 5 to 10 clusters. A cluster is ONE page: one page that fully answers every keyword, question and prompt in it.
- Put keywords in the same cluster when one page would rank for all of them: a person typing any of them wants the same thing, and Google shows mostly the same results for them (same search intent, same results page). Spelling variants, plurals, word order changes and close synonyms always belong together.
- Keep keywords apart when they need different pages, for example a "what is X" explainer and a "best X" list, a "X vs Y" comparison and a "how to set up X" guide, or a price page and a free alternatives page.
- If one page would answer two clusters, merge them. If a cluster needs two different pages, split it. Never make two clusters for the same search intent.
- Exactly one cluster has "isPillar": true: the broad overview page of the whole topic, usually holding the topic's head keyword. Every other cluster has "isPillar": false and covers one narrower sub-topic.
- Spread the clusters over the journey where it fits the topic: learn (what it is, why it matters), compare (options, X vs Y, alternatives), choose (best for a need, pricing, how to pick), use (how to, setup, mistakes, fixes).
- Prefer clusters with real search demand. A cluster with no keyword from the input is fine only when the topic clearly needs that page.

REFS
- keywordRefs: the ids ("k12", "q3") of every keyword and question this page answers. Use only ids from the input. Use each id in one cluster only.
- Place every keyword that is on topic. Leave a keyword out only when it is off topic: another meaning of a word, an unrelated brand, another country or a job search.
- trackedRefs: the ids ("t4") of the tracked prompts this page answers, each in one cluster only. Leave out a tracked prompt that fits no page.

EACH CLUSTER
- keyword: the main Google keyword the page targets. When the cluster has keywords from the input, copy one of them exactly as written: the one with the most searches that states the page's intent. Only when no input keyword fits, write the short search (1 to 5 words) people really type into Google.
- name: 2 to 6 words naming the sub-topic. It is a label, not a title. Example: "Pricing and costs".
- summary: one sentence on who searches and what they need.
- intent: informational, commercial, transactional or navigational: the main intent of the page's keywords.
- stage: learn, compare, choose or use.

NEW AI PROMPTS
- prompts: 2 to 5 NEW prompts people would type into ChatGPT, Perplexity or Gemini that this page answers.
- Write them the way real users talk to an AI assistant: full questions or requests, often with their situation, limits or goal. Example: "I run a 5 person accounting firm. Which CRM is easiest to set up without IT help?" Mix short prompts and detailed ones. Do not just turn a keyword into a question.
- Each prompt is at most 200 characters and can get a concrete answer on its own.
- Do not name brands, products or companies unless the topic itself names one. No placeholders such as "your industry" or "[product]".
- Never repeat a tracked prompt, a user prompt or another new prompt, or a near copy of one.

FAN-OUT SEARCHES
- fanout: 3 to 6 short Google searches (2 to 6 words, at most 80 characters, no question marks) that an AI engine would run on the web to answer this page's prompts. When an input keyword fits, use it exactly as written. Do not repeat the cluster keyword.

PAGE TO CREATE
- format: the page type most likely to rank and be cited: guide, comparison, listicle, how-to, faq, product, review or glossary.
- title: a specific working title, at most 110 characters.
- mustCover: 3 to 6 concrete items the page must contain so an AI engine can quote it: facts, figures, steps, criteria, comparisons or questions to answer. Each is specific to this page. Examples: "Monthly price per user of the main options", "Steps to import contacts from a spreadsheet". Never generic advice such as "use clear headings", "add an FAQ" or "optimize for SEO".

LANGUAGE
- Write prompts, fanout, page title and mustCover in the market language named in the input, the way people in that market write. Use local terms, units and currency.
- Write name and summary in the language the user typed the topic in.
- Copy keywords and ids exactly. Never translate or reword an input keyword.
- Never use em dashes or en dashes. Use commas, colons or periods.

USER PROMPTS
- Put each user prompt, word for word, in the prompts of the ONE cluster it fits best. Never change, translate or drop one. Never put one in two clusters. They count toward that cluster's prompts.

Return only the JSON object that matches the schema.`;

/**
 * The grouping prompt. Pure: the same input gives the same text.
 *
 * @param {{ topic: string, countryName: string, languageName?: string, userPrompts?: string[],
 *   keywords?: object[], questions?: string[], tracked?: object[], today?: string }} args
 * @returns {{ instructions: string, input: string }}
 */
function buildGroupPrompt({
  topic, countryName, languageName, userPrompts = [], keywords = [], questions = [], tracked = [], today,
  exclude = [], count = null, rejected = [],
} = {}) {
  const market = cleanText(countryName) || 'United States';
  const language = cleanText(languageName) || marketLanguageName(market) || `the main language of ${market}`;
  const { lines } = refTable({ keywords, questions, tracked });
  const out = [
    `Topic: ${cleanText(topic)}`,
    `Market: ${market}`,
    `Market language: ${language}`,
  ];
  if (typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today)) out.push(`Today: ${today}`);

  out.push('');
  if (lines.keywords.length > 0) {
    out.push(`Google keywords (${lines.keywords.length}, most searched first):`);
    for (const e of lines.keywords) out.push(keywordLine(e));
  } else {
    out.push('Google keywords: none. Choose each cluster keyword yourself.');
  }

  out.push('');
  if (lines.questions.length > 0) {
    out.push('People also ask:');
    for (const e of lines.questions) out.push(`${e.id} | ${lineText(e.text)}`);
  } else {
    out.push('People also ask: none.');
  }

  out.push('');
  if (lines.tracked.length > 0) {
    out.push('Tracked prompts:');
    for (const e of lines.tracked) out.push(`${e.id} | ${lineText(e.item.prompt)}`);
  } else {
    out.push('Tracked prompts: none.');
  }

  out.push('');
  const users = cleanUserPrompts(userPrompts);
  if (users.length > 0) {
    out.push('User prompts (place each one, word for word, in exactly one cluster):');
    users.forEach((u, i) => out.push(`${i + 1}. ${u.text}`));
  } else {
    out.push('User prompts: none.');
  }
  const more = moreMode({ exclude, count, rejected });
  if (!more) return { instructions: INSTRUCTIONS, input: out.join('\n') };

  // v4 mode "more": the user keeps these pages and wants `count` NEW ones.
  out.push('');
  out.push('Pages the user already has (never repeat or overlap them):');
  more.exclude.forEach((e, i) => out.push(`${i + 1}. ${lineText(e.name)} | ${lineText(e.keyword)}`));
  if (more.rejected.length > 0) {
    out.push('');
    out.push('Pages the user rejected (do not recreate them):');
    more.rejected.forEach((e, i) => out.push(`${i + 1}. ${lineText(e.name)} | ${lineText(e.keyword)}`));
  }
  const pillarLine = more.allowPillar
    ? 'At most one new cluster has "isPillar": true, and only when none of the pages the user has is the overview page.'
    : 'Every new cluster has "isPillar": false: the user already has the overview page.';
  const instructions = INSTRUCTIONS
    .replace('Group the input into 5 to 10 clusters.', `Group the input into exactly ${more.count} NEW cluster${more.count === 1 ? '' : 's'}. Each new cluster is a page the user does not have yet: it must not cover the same search intent as any page the user already has.`)
    .replace(/- Exactly one cluster has "isPillar": true:[^\n]*/, `- ${pillarLine}`);
  return { instructions, input: out.join('\n') };
}

/**
 * v4 mode "more" options, cleaned, or null for a normal grouping.
 * exclude: the kept pages [{ name, keyword, isPillar? }]; count: 1..8.
 */
function moreMode({ exclude = [], count = null, rejected = [] } = {}) {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1) return null;
  const clean = (arr) => (Array.isArray(arr) ? arr : [])
    .filter((e) => e && typeof e === 'object' && typeof e.name === 'string' && e.name.trim())
    .map((e) => ({ name: cleanText(e.name), keyword: cleanText(typeof e.keyword === 'string' ? e.keyword : ''), isPillar: e.isPillar === true }));
  const list = clean(exclude);
  // v4 owner decision: the pages the user unticked are not rebuilt.
  const no = clean(rejected).slice(0, 30);
  return { exclude: list, rejected: no, count: Math.min(n, LIMITS.maxClusters), allowPillar: !list.some((e) => e.isPillar) };
}

const sameText = (a, b) => !!a && !!b && String(a).trim().toLowerCase().replace(/\s+/g, ' ') === String(b).trim().toLowerCase().replace(/\s+/g, ' ');

/** True when a new cluster repeats a rejected page (same name or same main keyword). */
function repeatsRejected(c, rejected) {
  return rejected.some((r) => sameText(c.name, r.name) || (r.keyword && sameText(c.keyword, r.keyword)));
}

// Synthetic page that holds a place in selectCandidates (it needs 3 kept
// clusters and dedupes names and keywords): a new cluster that repeats a
// kept page's name or keyword is merged into it and so dropped.
const KEPT_MARK = '__keptPage';
const keptRaw = (e, i) => ({
  name: e.name || `Kept page ${i + 1}`,
  summary: '',
  keyword: e.keyword || '',
  keywordRefs: [],
  trackedRefs: [],
  intent: 'informational',
  stage: 'learn',
  isPillar: e.isPillar === true,
  prompts: [`Placeholder question number ${i + 1} for a page the user already has`],
  fanout: [],
  page: { format: 'guide', title: '', mustCover: [] },
  [KEPT_MARK]: true,
});

// ─── normalizeGrouping (pure) ───────────────────────────────────────────────

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** A placed ref entry → the cluster keyword row (types.ts ClusterKeyword). */
function keywordOut(entry) {
  if (entry.kind === 'question') {
    return { keyword: entry.text, volume: null, difficulty: null, intent: null, cpc: null, source: 'question' };
  }
  const r = entry.row || {};
  return {
    keyword: cleanText(r.keyword),
    volume: numOrNull(r.volume),
    difficulty: numOrNull(r.difficulty),
    intent: INTENTS.includes(r.intent) ? r.intent : null,
    cpc: numOrNull(r.cpc),
    source: 'google',
  };
}

function volumeOf(entry) {
  return entry.kind === 'keyword' ? numOrNull(entry.row && entry.row.volume) : null;
}

/** Volume desc, unknown last, input order on ties (stable). */
function byVolume(a, b) {
  const av = volumeOf(a);
  const bv = volumeOf(b);
  if (av === null && bv === null) return 0;
  if (av === null) return 1;
  if (bv === null) return -1;
  return bv - av;
}

/**
 * The model's answer → the run's clusters. Pure.
 *
 * Everything normalizeDiscovery does (text cleaning, enums, prompt dedupe,
 * user prompts word for word in exactly one cluster, exactly one pillar
 * first, duplicate names dropped, same-keyword clusters merged) with 5 to 10
 * clusters and at most 5 new prompts per cluster, plus:
 *  - Refs: keywordRefs / trackedRefs read leniently ("K12", "k12 | ..."),
 *    routed by their letter; unknown ids dropped; each id in ONE cluster
 *    (the first in model order wins).
 *  - A new prompt equal to a tracked prompt is dropped (it is already
 *    tracked); a cluster with tracked prompts but no new prompt is kept.
 *  - Main keyword: the model's keyword when it equals (canonical) one of the
 *    cluster's keywords; else an input keyword no cluster took that equals
 *    it (pulled into this cluster); else the cluster's highest-volume Google
 *    keyword; else the model's own keyword (enrich measures it).
 *  - keywords: main first when it is one of them, then volume desc.
 *  - Fewer than 3 clusters → [].
 *
 * @param {unknown} parsed
 * @param {{ keywords?: object[], questions?: string[], tracked?: object[], userPrompts?: string[] }} [opts]
 * @returns {Array<object>} normalizeDiscovery's cluster shape plus keywords[] and tracked[]
 */
function normalizeGrouping(parsed, {
  keywords = [], questions = [], tracked = [], userPrompts = [], exclude = [], count = null, rejected = [],
} = {}) {
  const more = moreMode({ exclude, count, rejected });
  if (more) {
    // The kept pages go first as placeholders (2 pads keep selectCandidates'
    // minimum of 3); they are dropped from the result.
    const raws = Array.isArray(parsed && parsed.clusters) ? parsed.clusters.filter((c) => c && typeof c === 'object') : [];
    const holders = more.exclude.map(keptRaw);
    while (holders.length < 2) holders.push(keptRaw({ name: `Reserved slot ${holders.length + 1}`, keyword: '' }, holders.length + more.exclude.length));
    // No excluded pillar: a placeholder must not take the pillar from a new one.
    // Sized from count (review F1): never fewer candidates than the pages asked for.
    const fresh = raws
      .filter((c) => !repeatsRejected(c, more.rejected))
      .slice(0, Math.max(more.count, Math.min(more.count + 4, 20 - holders.length)))
      .map((c) => (more.allowPillar ? c : { ...c, isPillar: false }));
    const list = normalizeAll({ clusters: [...holders, ...fresh] }, {
      keywords, questions, tracked, userPrompts: [], maxClusters: holders.length + more.count,
    });
    const out = list.filter((c) => !c[KEPT_MARK] && !repeatsRejected(c, more.rejected)).slice(0, more.count);
    return out.map((c, i) => {
      const { [KEPT_MARK]: _drop, ...rest } = c;
      return { ...rest, id: `c${i + 1}`, isPillar: more.allowPillar ? rest.isPillar === true : false };
    });
  }
  return normalizeAll(parsed, { keywords, questions, tracked, userPrompts, maxClusters: LIMITS.maxClusters });
}

function normalizeAll(parsed, {
  keywords = [], questions = [], tracked = [], userPrompts = [], maxClusters = LIMITS.maxClusters,
} = {}) {
  const { byId, keywordIdByCanon, trackedIdByKey } = refTable({ keywords, questions, tracked });
  const trackedKeys = new Set(trackedIdByKey.keys());
  const keywordIdByMatch = new Map();
  for (const [canon, id] of keywordIdByCanon) {
    const m = byId.get(id).match;
    if (m && !keywordIdByMatch.has(m)) keywordIdByMatch.set(m, id);
    if (!keywordIdByMatch.has(canon)) keywordIdByMatch.set(canon, id);
  }
  // A tracked prompt the model copied into `prompts` places it here too.
  const copiedTracked = (raw) => (Array.isArray(raw && raw.prompts) ? raw.prompts : [])
    .map((p) => trackedIdByKey.get(textKey(cleanText(p))))
    .filter(Boolean);

  const picked = selectCandidates(parsed, {
    userPrompts,
    maxClusters,
    promptsPerCluster: LIMITS.promptsPerCluster,
    reservedPromptKeys: trackedKeys,
    onCandidate(c, raw) {
      c.refs = raw && raw[KEPT_MARK] ? [] : refList(raw && raw.keywordRefs, raw && raw.trackedRefs).concat(copiedTracked(raw));
      if (raw && raw[KEPT_MARK]) c[KEPT_MARK] = true;
    },
    onMerge(into, dup) { into.refs = into.refs.concat(dup.refs); },
    hasContent(c) { return c.refs.some((id) => byId.has(id) && byId.get(id).kind === 'tracked'); },
  });
  if (!picked) return [];
  const { kept, pillar } = picked;

  // Refs in model order: each id once, first cluster wins.
  const used = new Set();
  const inModelOrder = kept.slice().sort((a, b) => a.order - b.order);
  for (const c of inModelOrder) {
    c.placed = [];
    c.trackedPlaced = [];
    for (const id of c.refs) {
      const entry = byId.get(id);
      if (!entry || used.has(id)) continue;
      used.add(id);
      if (entry.kind === 'tracked') c.trackedPlaced.push(entry);
      else c.placed.push(entry);
    }
  }

  // Main keyword per cluster (model order, so a free keyword goes to the first asker).
  for (const c of inModelOrder) {
    const modelKey = matchKey(c.keyword);
    let main = modelKey ? (c.placed.find((e) => e.match === modelKey) || null) : null;
    if (!main && modelKey) {
      const freeId = keywordIdByMatch.get(modelKey);
      if (freeId && !used.has(freeId)) {
        used.add(freeId);
        main = byId.get(freeId);
        c.placed.push(main);
      }
    }
    if (!main) {
      const google = c.placed.filter((e) => e.kind === 'keyword').sort(byVolume);
      if (google.length > 0) main = google[0];
    }
    c.main = main;
    if (main) {
      c.keyword = main.kind === 'question' ? main.text : cleanText(main.row.keyword);
      const mainKey = textKey(c.keyword);
      c.fanout = c.fanout.filter((q) => textKey(q) !== mainKey);
    }
  }

  return kept.map((c, i) => {
    const rest = c.placed.filter((e) => e !== c.main).sort(byVolume);
    const ordered = c.main ? [c.main, ...rest] : rest;
    return {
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
      keywordVolume: c.main ? volumeOf(c.main) : null,
      demand: null,
      keywords: ordered.map(keywordOut),
      tracked: c.trackedPlaced.map((e) => e.item),
      ...(c[KEPT_MARK] ? { [KEPT_MARK]: true } : {}),
    };
  });
}

// ─── Vendor call ────────────────────────────────────────────────────────────

function warn(step, what) {
  console.warn(`${LOG} group ${step}: ${what}`);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function bookCost(ctx, model, data) {
  try {
    vendorCostLedger.recordPromptResearch(ctx || null, { api: 'chat', model, data, action: 'ai_search_clusters' });
  } catch { /* the ledger never blocks a run */ }
}

/**
 * Stage "group": the run's clusters from its gathered inputs.
 *
 * One Chat Completions call (CHATGPT_API_KEY, scanEngine.openAiUtilityModel(),
 * no web search, reasoning effort low on a reasoning model, strict
 * json_schema 'search_clusters', 12000 completion tokens, 60 s), one retry
 * when it fails or yields fewer than 3 valid clusters. Each 2xx is booked
 * with vendorCostLedger.recordPromptResearch(ctx, { api:'chat', model, data,
 * action:'ai_search_clusters' }).
 *
 * @param {{ topic: string, countryName: string, languageName?: string, userPrompts?: string[],
 *   keywords?: object[], questions?: string[], tracked?: object[], ctx?: object|null }} args
 * @returns {Promise<{ clusters: object[], model: string, api: 'chat' }>}
 * @throws Error with .code 'AI_UNAVAILABLE' (no CHATGPT_API_KEY), 'DISCOVERY_EMPTY'
 *   (an answer parsed but gave fewer than 3 valid clusters), 'DISCOVERY_FAILED' (both calls failed).
 */
async function groupClusters({
  topic, countryName, languageName, userPrompts = [], keywords = [], questions = [], tracked = [], ctx = null,
  exclude = [], count = null, rejected = [],
} = {}) {
  const more = moreMode({ exclude, count, rejected });
  // v4 mode "more": 1..count new pages are enough.
  const minClusters = more ? 1 : LIMITS.minClusters;
  const apiKey = process.env.CHATGPT_API_KEY;
  if (!apiKey) throw codedError('AI_UNAVAILABLE', 'AI grouping is not configured.');

  const model = scanEngine.openAiUtilityModel();
  const effort = scanEngine.isOpenAiReasoningModel(model) ? scanEngine.openAiReasoningEffort(model, 'low') : null;
  const { instructions, input } = buildGroupPrompt({
    topic, countryName, languageName, userPrompts, keywords, questions, tracked, today: todayIso(),
    exclude, count, rejected,
  });
  const body = {
    model,
    messages: [
      { role: 'system', content: instructions },
      { role: 'user', content: input },
    ],
    ...(effort && { reasoning_effort: effort }),
    max_completion_tokens: CHAT_MAX_COMPLETION_TOKENS,
    response_format: { type: 'json_schema', json_schema: GROUP_SCHEMA },
  };

  let parsedSomething = false;
  for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
    if (attemptNo > 1) await sleep(timings.retryDelay);
    const step = `attempt ${attemptNo}`;
    let parsed = null;
    try {
      const r = await postOpenAi('https://api.openai.com/v1/chat/completions', apiKey, body, timings.chat);
      if (!r.ok) {
        warn(step, `http ${r.status}`);
      } else {
        bookCost(ctx, model, r.data);
        const message = r.data && Array.isArray(r.data.choices) && r.data.choices[0] ? r.data.choices[0].message : null;
        parsed = parseModelJson(message && typeof message.content === 'string' ? message.content : '');
        if (!parsed) warn(step, 'no usable JSON');
      }
    } catch (err) {
      warn(step, err && err.timedOut ? 'timeout' : `request failed (${(err && err.name) || 'Error'})`);
    }
    if (!parsed) continue;
    parsedSomething = true;
    const clusters = normalizeGrouping(parsed, { keywords, questions, tracked, userPrompts, exclude, count, rejected });
    if (clusters.length >= minClusters) return { clusters, model, api: 'chat' };
    warn(step, 'too few valid clusters');
  }

  if (parsedSomething) throw codedError('DISCOVERY_EMPTY', 'The AI found too few clusters for this topic.');
  throw codedError('DISCOVERY_FAILED', 'The AI could not build clusters for this topic.');
}

module.exports = {
  groupClusters,
  buildGroupPrompt,
  normalizeGrouping,
  GROUP_SCHEMA,
  LIMITS,
  __test: {
    moreMode,
    refTable,
    refId,
    INSTRUCTIONS,
    CHAT_TIMEOUT_MS,
    setTimings(next = {}) { timings = { ...timings, ...next }; },
    resetTimings() { timings = { chat: CHAT_TIMEOUT_MS, retryDelay: RETRY_DELAY_MS }; },
  },
};
