'use strict';

/**
 * AI Search Clusters: the read model (kc/SPEC.md D4). PURE: no mongoose, no
 * I/O, no clock reads. A stored run (lean doc, clusters saved WITHOUT
 * `opportunity`) becomes the API's RunDetail / RunSummary exactly as
 * suparank/app/(dashboard)/workspace/[workspaceNumber]/search-clusters/lib/types.ts
 * defines them. Every field is re-shaped explicitly, so a stray stored field
 * (a subdocument _id, the runner's token) never reaches the client.
 */

const { canonicalKeyword } = require('../keywordService');
const { CLUSTER_CHECK_ENGINES } = require('../../config/creditCosts');

const RUN_STATUSES = Object.freeze(['queued', 'running', 'done', 'failed']);
const RUN_STAGES = Object.freeze(['queued', 'gather', 'group', 'enrich', 'check', 'done', 'failed']);
// v2 runs stored these stages; they read as the v3 stage doing the same work.
const LEGACY_STAGES = Object.freeze({ discover: 'group', evidence: 'check', demand: 'enrich' });
const ENGINE_IDS = Object.freeze(['chatgpt', 'perplexity', 'gemini', 'ai_mode', 'ai_overview', 'claude']);
const KEYWORD_SOURCES = Object.freeze(['google', 'question', 'ai']);
const INPUT_SOURCES = Object.freeze(['kr_history', 'cache', 'fresh', 'none']);
const EVIDENCE_STATUSES = Object.freeze(['ok', 'failed', 'skipped']);
const INTENTS = Object.freeze(['informational', 'commercial', 'transactional', 'navigational']);
const JOURNEY_STAGES = Object.freeze(['learn', 'compare', 'choose', 'use']);
const PAGE_FORMATS = Object.freeze(['guide', 'comparison', 'listicle', 'how-to', 'faq', 'product', 'review', 'glossary']);

/** Sort rank of an opportunity: gap before covered before unchecked. */
const OPPORTUNITY_RANK = Object.freeze({ gap: 0, covered: 1, unchecked: 2 });
const MAX_TOP_DOMAINS = 12;
const RUN_MODES = Object.freeze(['new', 'more', 'drill']);
/** Live-check engines in CHECK_ENGINES order (evidence.js), the answer order after the tracker's. */
const CHECK_ENGINES = CLUSTER_CHECK_ENGINES;
const MAX_DOMAIN_PAGES = 10;
const MAX_PAGE_PROMPTS = 3;

// ─── Small coercions ────────────────────────────────────────────────────────

function str(v) {
  return typeof v === 'string' ? v : '';
}

function strings(v) {
  return Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s.trim()) : [];
}

function oneOf(v, allowed, fallback) {
  return typeof v === 'string' && allowed.includes(v) ? v : fallback;
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function stageOf(v, fallback) {
  const s = typeof v === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_STAGES, v) ? LEGACY_STAGES[v] : v;
  return oneOf(s, RUN_STAGES, fallback);
}

function boolOrNull(v) {
  return typeof v === 'boolean' ? v : null;
}

function count(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** An id (ObjectId, string or anything printable) as a string; '' for none. */
function idString(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v.toHexString === 'function') return v.toHexString();
  return String(v);
}

/** An ISO date string, or null when the value is not a valid date. */
function toIso(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The creation time an ObjectId carries, as ISO; null for anything else. */
function objectIdIso(id) {
  const hex = idString(id);
  if (!/^[a-f0-9]{24}$/i.test(hex)) return null;
  return new Date(parseInt(hex.slice(0, 8), 16) * 1000).toISOString();
}

/** A bare lower-case host ("https://www.Acme.com/x" → "acme.com"); '' for none. */
function normalizeBrand(v) {
  if (typeof v !== 'string') return '';
  return v.trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .split(/[/?#\s]/)[0]
    .split(':')[0]
    .replace(/^www\./, '')
    .replace(/\.$/, '');
}

function hostMatchesBrand(host, brand) {
  return !!host && !!brand && (host === brand || host.endsWith(`.${brand}`));
}

function domainOfUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return '';
  }
}

// Common second-level public suffixes ("co.uk", "com.au", "co.th"): a site
// registers its name one level below these (the controller's brand check).
const SECOND_LEVEL_SUFFIX_RE = /^(?:co|com|net|org|gov|ac|edu|or|ne|go|in|mil|ltd|plc|sch|nic)\.[a-z]{2}$/;
// Hosting platforms: every subdomain is a different owner's site
// (sitemapCrawlerService TWO_LEVEL_SUFFIXES).
const HOSTING_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'wordpress.com', 'blogspot.com', 'netlify.app', 'vercel.app',
  'pages.dev', 'web.app', 'firebaseapp.com', 'herokuapp.com', 'wixsite.com', 'squarespace.com',
]);
// Brand top-level domains that are the same site as the brand's .com
// ("gemini.google" is Google, like "gemini.google.com").
const BRAND_TLDS = Object.freeze({
  google: 'google.com', youtube: 'youtube.com', microsoft: 'microsoft.com', apple: 'apple.com', amazon: 'amazon.com',
});

/**
 * The site a cited host belongs to (UX audit issue 10): its registrable
 * domain, so "www.x.com", "m.x.com" and "blog.x.com" are one row "x.com".
 * A brand TLD host maps to the brand's .com ("gemini.google" → "google.com").
 * An IP address or a one-label host stays as it is.
 */
function siteOf(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h || !h.includes('.') || h.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return h;
  const labels = h.split('.').filter(Boolean);
  const tld = labels[labels.length - 1];
  if (Object.prototype.hasOwnProperty.call(BRAND_TLDS, tld)) return BRAND_TLDS[tld];
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  if (SECOND_LEVEL_SUFFIX_RE.test(lastTwo) || HOSTING_SUFFIXES.has(lastTwo)) return labels.slice(-3).join('.');
  return lastTwo;
}

// ─── Clusters ───────────────────────────────────────────────────────────────

/** Stored evidence → the Evidence contract (http(s) citations only), or null. */
function viewEvidence(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const citations = [];
  for (const c of Array.isArray(ev.citations) ? ev.citations : []) {
    const url = c && typeof c.url === 'string' ? c.url : (typeof c === 'string' ? c : '');
    if (!/^https?:\/\//i.test(url)) continue;
    const domain = (c && typeof c.domain === 'string' && c.domain) || domainOfUrl(url);
    if (!domain) continue;
    const title = c && typeof c.title === 'string' && c.title.trim() ? c.title.trim() : null;
    citations.push({ url, domain: domain.toLowerCase().replace(/^www\./, ''), title });
  }
  return {
    status: oneOf(ev.status, EVIDENCE_STATUSES, 'failed'),
    reason: typeof ev.reason === 'string' && ev.reason ? ev.reason : null,
    // v2 runs had only live answers: no source reads as 'check'.
    source: oneOf(ev.source, ['check', 'tracker'], 'check'),
    engine: oneOf(ev.engine, ENGINE_IDS, null),
    prompt: str(ev.prompt),
    citations,
    brandCited: ev.brandCited === true,
    brandMentioned: ev.brandMentioned === true,
    aiSearches: strings(ev.aiSearches),
    checkedAt: toIso(ev.checkedAt),
  };
}

function viewFanout(list) {
  const out = [];
  for (const f of Array.isArray(list) ? list : []) {
    const query = typeof f === 'string' ? f : (f && typeof f.query === 'string' ? f.query : '');
    if (!query.trim()) continue;
    out.push({ query, volume: numOrNull(f && typeof f === 'object' ? f.volume : null) });
  }
  return out;
}

function viewKeywords(list) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    if (!k || typeof k !== 'object' || typeof k.keyword !== 'string' || !k.keyword.trim()) continue;
    out.push({
      keyword: k.keyword,
      volume: numOrNull(k.volume),
      difficulty: numOrNull(k.difficulty),
      intent: oneOf(k.intent, INTENTS, null),
      cpc: numOrNull(k.cpc),
      source: oneOf(k.source, KEYWORD_SOURCES, 'google'),
    });
  }
  return out;
}

function viewTracked(list) {
  const out = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || typeof t !== 'object' || typeof t.prompt !== 'string' || !t.prompt.trim()) continue;
    out.push({
      promptId: idString(t.promptId),
      trackerId: idString(t.trackerId),
      prompt: t.prompt,
      engine: oneOf(t.engine, ENGINE_IDS, null),
      cited: boolOrNull(t.cited),
      mentioned: boolOrNull(t.mentioned),
      answeredAt: toIso(t.answeredAt),
    });
  }
  return out;
}

function viewIntentMix(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  let any = false;
  for (const i of INTENTS) {
    const v = numOrNull(m[i]);
    out[i] = v != null && v > 0 ? v : 0;
    if (out[i] > 0) any = true;
  }
  return any ? out : null;
}

/** A readable AI answer: status ok and an answer to be cited in (not a Google "no AI answer"). */
function isReadable(ev) {
  return !!ev && ev.status === 'ok' && ev.reason !== 'no_answer';
}

/** Answer order: the tracker first, then live checks in CHECK_ENGINES order (stable). */
function answerRank(ev) {
  const src = ev && ev.source === 'tracker' ? 0 : 1;
  const e = CHECK_ENGINES.indexOf(ev && ev.engine);
  return src * 100 + (e >= 0 ? e : 99);
}

/**
 * The cluster's answers: the stored v4 list, or, for an older run, its one
 * evidence when something was asked (a skipped "not requested" is no answer).
 */
function viewAnswers(src) {
  const stored = Array.isArray(src.answers) ? src.answers.map(viewEvidence).filter(Boolean) : [];
  if (stored.length > 0) {
    return stored.map((ev, i) => ({ ev, i }))
      .sort((a, b) => (answerRank(a.ev) - answerRank(b.ev)) || (a.i - b.i))
      .map((x) => x.ev);
  }
  const legacy = viewEvidence(src.evidence);
  return legacy && legacy.status !== 'skipped' ? [legacy] : [];
}

/** A stored cluster → the Cluster contract minus `opportunity` and `drills`. */
function viewCluster(c, i) {
  const src = c && typeof c === 'object' ? c : {};
  const page = src.page && typeof src.page === 'object' ? src.page : {};
  const answers = viewAnswers(src);
  // evidence = the first readable answer (tracker first, then engine order),
  // else the first answer (a failure to show), else what was stored.
  const evidence = answers.find(isReadable) || answers[0] || viewEvidence(src.evidence);
  return {
    id: typeof src.id === 'string' && src.id ? src.id : `c${i + 1}`,
    name: str(src.name),
    summary: str(src.summary),
    keyword: str(src.keyword),
    keywordVolume: numOrNull(src.keywordVolume),
    difficulty: numOrNull(src.difficulty),
    intent: oneOf(src.intent, INTENTS, 'informational'),
    intentMix: viewIntentMix(src.intentMix),
    stage: oneOf(src.stage, JOURNEY_STAGES, 'learn'),
    isPillar: src.isPillar === true,
    keywords: viewKeywords(src.keywords),
    prompts: strings(src.prompts),
    tracked: viewTracked(src.tracked),
    fanout: viewFanout(src.fanout),
    page: {
      format: oneOf(page.format, PAGE_FORMATS, 'guide'),
      title: str(page.title),
      mustCover: strings(page.mustCover),
    },
    evidence,
    answers,
    kept: src.kept === true,
    demand: numOrNull(src.demand),
  };
}

/** The answers derive reads for a cluster: `answers` when given, else its evidence. */
function answersOf(cluster) {
  if (cluster && Array.isArray(cluster.answers) && cluster.answers.length > 0) return cluster.answers;
  return cluster && cluster.evidence ? [cluster.evidence] : [];
}

function citesBrand(ev, brand) {
  return ev.brandCited === true
    || (Array.isArray(ev.citations) && ev.citations.some((c) => hostMatchesBrand(
      (c && typeof c.domain === 'string' && c.domain.toLowerCase().replace(/^www\./, '')) || domainOfUrl(c && c.url), brand,
    )));
}

/**
 * A cluster's opportunity (D4, v4 over ALL answers):
 *  - 'covered': ANY readable answer cites the brand's site;
 *  - 'gap': at least one readable answer and none cites it;
 *  - 'unchecked': no brand domain, or no readable answer (failed, skipped,
 *    a Google "no AI answer", none).
 *
 * @param {{ answers?: object[], evidence?: object|null }} cluster
 * @param {string|null} brandDomain
 * @returns {'covered'|'gap'|'unchecked'}
 */
function opportunityOf(cluster, brandDomain) {
  const brand = normalizeBrand(brandDomain || '');
  if (!brand) return 'unchecked';
  const readable = answersOf(cluster).filter(isReadable);
  if (readable.length === 0) return 'unchecked';
  return readable.some((ev) => citesBrand(ev, brand)) ? 'covered' : 'gap';
}

function idNumber(id) {
  const m = typeof id === 'string' ? id.match(/^c(\d+)$/) : null;
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * The display order (D4), as a sorted copy: the pillar first; then gap,
 * covered, unchecked; then demand high to low (unknown last); then name;
 * then id (stable for equal clusters).
 *
 * @template {{ isPillar?: boolean, opportunity?: string, demand?: number|null, name?: string, id?: string }} T
 * @param {T[]} clusters
 * @returns {T[]}
 */
function orderClusters(clusters) {
  const rank = (o) => (Object.prototype.hasOwnProperty.call(OPPORTUNITY_RANK, o) ? OPPORTUNITY_RANK[o] : OPPORTUNITY_RANK.unchecked);
  return (Array.isArray(clusters) ? clusters.slice() : []).sort((a, b) => {
    const pa = a && a.isPillar === true ? 0 : 1;
    const pb = b && b.isPillar === true ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const oa = rank(a && a.opportunity);
    const ob = rank(b && b.opportunity);
    if (oa !== ob) return oa - ob;
    const da = numOrNull(a && a.demand);
    const db = numOrNull(b && b.demand);
    if (da !== db) {
      if (da == null) return 1;
      if (db == null) return -1;
      return db - da;
    }
    const byName = str(a && a.name).localeCompare(str(b && b.name), undefined, { sensitivity: 'base', numeric: true });
    if (byName !== 0) return byName;
    return idNumber(a && a.id) - idNumber(b && b.id);
  });
}

// ─── Run-level figures ──────────────────────────────────────────────────────

/**
 * Sites the AI answers cite (ok evidence only): per domain, the clusters
 * whose answer cites it and the total citations. Sorted by clusters, then
 * citations (high to low), then domain (A to Z). At most 12.
 */
function byText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sites the AI answers cite, over ALL readable answers of all clusters:
 * per domain, the clusters whose answers cite it, the total citations, and
 * its cited pages (CitedPage[]: url, first title given, citations, clusters
 * {id,name}, engines in CHECK_ENGINES order, up to 3 prompts), most cited
 * first, max 10. Domains sorted by clusters, then citations (high to low),
 * then domain (A to Z). At most 12, plus the brand row.
 *
 * UX audit issue 10: host variants of one site are one row (siteOf: the
 * registrable domain, so "gemini.google" and "gemini.google.com" or
 * "www."/"m." hosts merge). Every host the brand matches is the brand's row.
 * With a brand, its row is always in the list (clusters and citations 0 when
 * no answer cites it, or added after the 12 when it ranks lower), so the UI
 * can pin it.
 */
function topDomainsOf(clusters, brand) {
  const byDomain = new Map();
  for (const c of clusters) {
    const inThisCluster = new Set();
    for (const ev of answersOf(c)) {
      if (!isReadable(ev)) continue;
      for (const cit of Array.isArray(ev.citations) ? ev.citations : []) {
        if (!cit || !cit.domain || !cit.url) continue;
        const key = hostMatchesBrand(cit.domain, brand) ? brand : siteOf(cit.domain);
        if (!key) continue;
        let entry = byDomain.get(key);
        if (!entry) {
          entry = { domain: key, clusters: 0, citations: 0, isBrand: !!brand && key === brand, pageMap: new Map() };
          byDomain.set(key, entry);
        }
        entry.citations++;
        if (!inThisCluster.has(key)) {
          inThisCluster.add(key);
          entry.clusters++;
        }
        let page = entry.pageMap.get(cit.url);
        if (!page) {
          page = { url: cit.url, title: null, citations: 0, clusterMap: new Map(), engineSet: new Set(), prompts: [], order: entry.pageMap.size };
          entry.pageMap.set(cit.url, page);
        }
        page.citations++;
        if (!page.title && typeof cit.title === 'string' && cit.title) page.title = cit.title;
        if (!page.clusterMap.has(c.id)) page.clusterMap.set(c.id, { id: c.id, name: c.name });
        if (ev.engine) page.engineSet.add(ev.engine);
        const p = typeof ev.prompt === 'string' ? ev.prompt.trim() : '';
        if (p && page.prompts.length < MAX_PAGE_PROMPTS && !page.prompts.includes(p)) page.prompts.push(p);
      }
    }
  }
  const sorted = [...byDomain.values()]
    .sort((a, b) => (b.clusters - a.clusters) || (b.citations - a.citations) || byText(a.domain, b.domain));
  const top = sorted.slice(0, MAX_TOP_DOMAINS);
  if (brand && !top.some((d) => d.isBrand)) {
    top.push(byDomain.get(brand) || { domain: brand, clusters: 0, citations: 0, isBrand: true, pageMap: new Map() });
  }
  return top
    .map(({ pageMap, ...d }) => ({
      ...d,
      pages: [...pageMap.values()]
        .sort((a, b) => (b.citations - a.citations) || (b.clusterMap.size - a.clusterMap.size) || (a.order - b.order))
        .slice(0, MAX_DOMAIN_PAGES)
        .map((p) => ({
          url: p.url,
          title: p.title,
          citations: p.citations,
          clusters: [...p.clusterMap.values()],
          engines: CHECK_ENGINES.filter((e) => p.engineSet.has(e)),
          prompts: p.prompts,
        })),
    }));
}

function queryKey(q) {
  return typeof q === 'string' ? canonicalKeyword(q) : '';
}

/**
 * The run's KPI counts. `demand` counts each canonical query (keyword or
 * fan-out search) once across the run, so a search two clusters share is not
 * counted twice; with no repeats it equals the sum of the clusters' demand.
 *
 * UX audit issue 11: answersChecked counts the readable AI answers (one per
 * prompt and engine), answersCited those that cite the brand (0 without
 * one), and promptsUnchecked the prompts (new and tracked, as the "AI
 * prompts" KPI counts them) that have no readable answer.
 */
function summaryOf(clusters, brand = '') {
  const searches = new Set();
  const measured = new Map();
  const placed = new Set();
  let prompts = 0;
  let tracked = 0;
  let checked = 0;
  let brandCited = 0;
  let answersChecked = 0;
  let answersCited = 0;
  let promptsUnchecked = 0;
  for (const c of clusters) {
    prompts += c.prompts.length;
    tracked += c.tracked.length;
    for (const k of c.keywords) {
      const key = queryKey(k.keyword);
      if (!key) continue;
      if (k.source !== 'ai') placed.add(key);
      if (k.volume != null && !measured.has(key)) measured.set(key, k.volume);
    }
    const readable = answersOf(c).filter(isReadable);
    if (readable.length > 0) checked++;
    if (c.opportunity === 'covered') brandCited++;
    answersChecked += readable.length;
    if (brand) answersCited += readable.filter((ev) => citesBrand(ev, brand)).length;
    const answered = new Set(readable.map((ev) => promptKey(ev.prompt)).filter(Boolean));
    for (const p of [...c.prompts, ...c.tracked.map((t) => t.prompt)]) {
      if (!answered.has(promptKey(p))) promptsUnchecked++;
    }
    for (const f of c.fanout) {
      const key = queryKey(f.query);
      if (key) searches.add(key);
      if (key && f.volume != null && !measured.has(key)) measured.set(key, f.volume);
    }
    for (const ev of readable) {
      for (const q of Array.isArray(ev.aiSearches) ? ev.aiSearches : []) {
        const key = queryKey(q);
        if (key) searches.add(key);
      }
    }
    const kw = queryKey(c.keyword);
    if (kw && c.keywordVolume != null && !measured.has(kw)) measured.set(kw, c.keywordVolume);
  }
  let demand = null;
  if (measured.size > 0) {
    demand = 0;
    for (const v of measured.values()) demand += v;
  } else {
    // Volumes not stored per query (older shape): fall back to the cluster sums.
    const known = clusters.map((c) => c.demand).filter((d) => d != null);
    if (known.length > 0) demand = known.reduce((s, d) => s + d, 0);
  }
  return {
    clusters: clusters.length,
    keywords: placed.size,
    prompts,
    tracked,
    aiSearches: searches.size,
    checked,
    brandCited,
    demand,
    answersChecked,
    answersCited,
    promptsUnchecked,
  };
}

/** A prompt's match key (an answer's prompt against the cluster's): trimmed, one space, lower case. */
function promptKey(p) {
  return typeof p === 'string' ? p.replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/** Canonical keys of the Google keywords and questions placed in `clusters` (the "Keywords" KPI). */
function placedKeys(clusters) {
  const keys = new Set();
  for (const c of clusters) {
    for (const k of c.keywords) {
      if (k.source === 'ai') continue;
      const key = queryKey(k.keyword);
      if (key) keys.add(key);
    }
  }
  return keys;
}

/**
 * The hexagons of a run on the Topical Map: every keyword of its pages once,
 * the main ones and the AI-suggested ones too. The maps list shows this
 * number, so it equals the "Keywords" of the open map (map/model.ts).
 * keywordCount stays Google keywords only.
 */
function mapKeywordCount(clusters) {
  const keys = new Set();
  for (const c of clusters) {
    const main = promptKey(c.keyword) || promptKey(c.name);
    for (const key of [main, ...c.keywords.map((k) => promptKey(k.keyword))]) if (key) keys.add(key);
  }
  return keys.size;
}

/** extras.children lean docs → RunDetail.children, newest first (bad rows dropped). */
function viewChildren(list) {
  const out = [];
  for (const ch of Array.isArray(list) ? list : []) {
    if (!ch || typeof ch !== 'object') continue;
    const runId = idString(ch._id != null ? ch._id : ch.runId);
    if (!runId) continue;
    out.push({
      runId,
      mode: oneOf(ch.mode, RUN_MODES, 'new'),
      status: oneOf(ch.status, RUN_STATUSES, 'failed'),
      topic: str(ch.topic),
      parentClusterId: typeof ch.parentClusterId === 'string' && ch.parentClusterId ? ch.parentClusterId : null,
      createdAt: toIso(ch.createdAt) || objectIdIso(ch._id) || new Date(0).toISOString(),
    });
  }
  return out.sort((a, b) => byText(b.createdAt, a.createdAt) || byText(b.runId, a.runId));
}

/** extras.parent → RunParent, or null. */
function viewParent(p) {
  if (!p || typeof p !== 'object') return null;
  const runId = idString(p.runId);
  if (!runId) return null;
  return {
    runId,
    topic: str(p.topic),
    clusterId: typeof p.clusterId === 'string' && p.clusterId ? p.clusterId : null,
    clusterName: typeof p.clusterName === 'string' && p.clusterName ? p.clusterName : null,
  };
}

/** The clusters of a stored run, shaped, with their opportunity and drills. */
function viewClusters(run, brand, children = []) {
  return (Array.isArray(run && run.clusters) ? run.clusters : []).map((c, i) => {
    const view = viewCluster(c, i);
    view.opportunity = opportunityOf(view, brand);
    view.drills = children
      .filter((ch) => ch.mode === 'drill' && ch.parentClusterId === view.id)
      .map((ch) => ({ runId: ch.runId, status: ch.status, createdAt: ch.createdAt }));
    return view;
  });
}

/**
 * The engines a run asked live, in CHECK_ENGINES order: run.checkEngines
 * (v4), else ['chatgpt'] for a v3 run with aiCheck, else [].
 */
function checkEnginesOf(run) {
  if (run && Array.isArray(run.checkEngines)) {
    const want = new Set(run.checkEngines);
    return CHECK_ENGINES.filter((e) => want.has(e));
  }
  return run && run.aiCheck === true ? ['chatgpt'] : [];
}

function summaryFields(run, clusters) {
  const status = oneOf(run && run.status, RUN_STATUSES, 'failed');
  const stageFallback = status === 'done' ? 'done' : status === 'failed' ? 'failed' : 'queued';
  return {
    id: idString(run && run._id),
    topic: str(run && run.topic),
    countryCode: str(run && run.countryCode),
    countryName: str(run && run.countryName),
    status,
    stage: stageOf(run && run.stage, stageFallback),
    createdAt: toIso(run && run.createdAt) || objectIdIso(run && run._id) || new Date(0).toISOString(),
    finishedAt: toIso(run && run.finishedAt),
    clusterCount: clusters.length,
    promptCount: clusters.reduce((n, c) => n + c.prompts.length, 0),
    keywordCount: clusters.reduce((n, c) => n + c.keywords.filter((k) => k.source !== 'ai').length, 0),
    mapKeywordCount: mapKeywordCount(clusters),
    brandCitedClusters: clusters.filter((c) => c.opportunity === 'covered').length,
    // Clusters whose answer was checked FOR THE SITE (review ASC-UX-04): 0
    // without a brand domain, so the runs list never reads "0 of 7 cited"
    // for a run that checked no site. With a brand it equals the ok answers.
    checkedClusters: clusters.filter((c) => c.opportunity !== 'unchecked').length,
    mode: oneOf(run && run.mode, RUN_MODES, 'new'),
    parentRunId: run && run.parentRunId != null && idString(run.parentRunId) ? idString(run.parentRunId) : null,
    parentClusterId: run && typeof run.parentClusterId === 'string' && run.parentClusterId ? run.parentClusterId : null,
  };
}

/**
 * run.inputs → RunInputs (zeros and 'none' for a v2 run).
 *
 * UX audit issue 11: keywordsPlaced is the Google keywords and questions in
 * the run's pages (equals summary.keywords); keywordsDropped is what was
 * fetched (googleKeywords + questions) minus what the pages took from it:
 * off-topic rows and duplicates. A "more" run's fetched rows are the pool
 * left after the kept pages, so only its new pages' own keywords count
 * against it. 0 while a run has no pages (queued, running, failed).
 */
function viewInputs(i, clusters = [], mode = 'new') {
  const src = i && typeof i === 'object' ? i : {};
  const googleKeywords = count(src.googleKeywords);
  const questions = count(src.questions);
  const list = Array.isArray(clusters) ? clusters : [];
  const placed = placedKeys(list);
  let fromFetched = placed.size;
  if (mode === 'more') {
    const keptKeys = placedKeys(list.filter((c) => c.kept === true));
    fromFetched = [...placedKeys(list.filter((c) => c.kept !== true))].filter((k) => !keptKeys.has(k)).length;
  }
  const fetched = googleKeywords + questions;
  return {
    keywordSource: oneOf(src.keywordSource, INPUT_SOURCES, 'none'),
    keywordsFetchedAt: toIso(src.keywordsFetchedAt),
    googleKeywords,
    questions,
    trackedPrompts: count(src.trackedPrompts),
    keywordsPlaced: placed.size,
    keywordsDropped: list.length > 0 ? Math.max(0, fetched - fromFetched) : 0,
  };
}

/**
 * A stored run → RunSummary (types.ts), for the runs list. Pure.
 *
 * @param {object} run lean AiSearchClusterRun
 */
function summarizeRun(run) {
  const brand = normalizeBrand(run && run.brandDomain);
  return summaryFields(run, viewClusters(run, brand));
}

/**
 * A stored run → RunDetail (types.ts). Pure. Computes each cluster's
 * opportunity, the display order, the KPI summary and the top cited domains;
 * ids are strings, dates ISO, missing arrays [].
 *
 * @param {object} run lean AiSearchClusterRun:
 *   { _id, topic, countryCode, countryName, status, stage, createdAt, finishedAt,
 *     brandDomain, userPrompts, engine, progress, error, credits, clusters }
 */
function deriveRunView(run, extras = { parent: null, children: [] }) {
  const ex = extras && typeof extras === 'object' ? extras : {};
  const brand = normalizeBrand(run && run.brandDomain);
  const children = viewChildren(ex.children);
  const clusters = viewClusters(run, brand, children);
  const base = summaryFields(run, clusters);
  const checkEngines = checkEnginesOf(run);
  const moreCount = Number.isInteger(run && run.moreCount) && run.moreCount > 0 ? run.moreCount : null;
  const progress = run && run.progress && typeof run.progress === 'object' ? run.progress : {};
  const error = run && run.error && typeof run.error === 'object' && typeof run.error.code === 'string' && run.error.code
    ? { code: run.error.code, message: str(run.error.message) }
    : null;
  const credits = run && run.credits && typeof run.credits === 'object' ? run.credits : {};
  return {
    ...base,
    brandDomain: brand || null,
    userPrompts: strings(run && run.userPrompts),
    aiCheck: checkEngines.length > 0,
    // The first live-check engine; a v2 run (no live check, evidence engine) keeps its stored one.
    engine: checkEngines[0] || oneOf(run && run.engine, ENGINE_IDS, null),
    checkEngines,
    inputs: viewInputs(run && run.inputs, clusters, base.mode),
    progress: {
      stage: stageOf(progress.stage, base.stage),
      done: count(progress.done),
      total: count(progress.total),
    },
    error,
    credits: { charged: count(credits.charged), refunded: count(credits.refunded) },
    clusters: orderClusters(clusters),
    topDomains: topDomainsOf(clusters, brand),
    summary: summaryOf(clusters, brand),
    parent: viewParent(ex.parent),
    children,
    moreCount,
  };
}

module.exports = {
  opportunityOf,
  orderClusters,
  deriveRunView,
  summarizeRun,
  __test: {
    topDomainsOf, summaryOf, normalizeBrand, viewCluster, viewEvidence, viewInputs, toIso, objectIdIso, siteOf,
    viewAnswers, viewChildren, viewParent, checkEnginesOf, isReadable,
  },
};
