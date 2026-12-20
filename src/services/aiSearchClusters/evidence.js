'use strict';

/**
 * AI Search Clusters, stage 2 "evidence" (kc/SPEC.md D2.2).
 *
 * Asks one AI engine each cluster's FIRST prompt and keeps what the answer
 * cited: the cited sites, whether the brand's site is among them, whether the
 * brand is named in the prose, and (ChatGPT) the searches the engine ran.
 * The answer text itself is never stored (size, licensing), and an engine
 * error message never leaves this file.
 *
 * Calls go through scanEngine.searchPlatform (the AI Tracker's provider
 * chain), read through the module object so tests can replace it.
 */

const { domainToUnicode } = require('node:url');
const scanEngine = require('../aiTrackerScanEngine');
const answerRepair = require('../aiTrackerAnswerRepair');
const { googleMarket } = require('../../config/aiTrackerEngines');
const { COUNTRY_LOCALES } = require('../../config/locales');

/** Engines in the order the evidence engine is picked (most evidence per dollar first). */
const ENGINE_PREFERENCE = Object.freeze(['chatgpt', 'perplexity', 'gemini', 'ai_mode', 'claude']);

const MAX_CITATIONS = 10;
/** Raw citations read from one answer (bounds the work on a runaway list). */
const MAX_RAW_CITATIONS = 100;
const MAX_AI_SEARCHES = 8;
/** Engines whose fanoutQueries are searches the engine really ran (types.ts: ChatGPT only). */
const AI_SEARCH_ENGINES = new Set(['chatgpt']);
const MIN_BRAND_NAME = 3;
const DEFAULT_TIMEOUT_MS = 100000;
const DEFAULT_CONCURRENCY = 3;

const LOG = '[ai-search-clusters]';

/**
 * The evidence engine: the first of ENGINE_PREFERENCE that is usable now, or
 * null when none is.
 *
 * @param {string[]} [available] engine ids; defaults to scanEngine.getAvailablePlatformIdsSilent()
 * @returns {string|null}
 */
function pickEngine(available) {
  let list = available;
  if (list === undefined) {
    try { list = scanEngine.getAvailablePlatformIdsSilent(); } catch { list = []; }
  }
  const set = new Set(Array.isArray(list) ? list : []);
  return ENGINE_PREFERENCE.find((id) => set.has(id)) || null;
}

/**
 * The Google market for a KR history country code ("US", "UK", "TH"):
 * { locationCode, languageCode, label, country }, what the DataForSEO engines
 * (LLM Scraper, AI Mode) expect as opts.market. null for an unknown code, so
 * the engine uses its default market.
 */
function marketFor(countryCode) {
  const raw = typeof countryCode === 'string' ? countryCode.trim().toUpperCase() : '';
  const code = raw === 'UK' ? 'GB' : raw;
  if (!code || !Object.prototype.hasOwnProperty.call(COUNTRY_LOCALES, code)) return null;
  try {
    const m = googleMarket({ googleCountry: code });
    return m && Number.isInteger(m.locationCode) && m.languageCode ? m : null;
  } catch {
    return null;
  }
}

// ─── buildEvidence (pure) ───────────────────────────────────────────────────

/**
 * A bare host: lower case, no scheme, www., path, port or trailing dot,
 * punycode for an international name. '' when it is not a host.
 */
function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return '';
  let host = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#\s]/)[0].split('@').pop().split(':')[0];
  try { host = new URL(`http://${host}`).hostname; } catch { return ''; }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  return host.includes('.') ? host : '';
}

/** The host of a URL without "www.", lower case; '' when unparseable. */
function citationDomain(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return '';
  }
}

function hostMatchesBrand(host, brand) {
  return !!host && !!brand && (host === brand || host.endsWith(`.${brand}`));
}

/**
 * The cited URLs of an engine result: Claude's citedUrls when the engine
 * separates them from what it only read, else `citations` (strings or
 * { url }). Google redirect links are unwrapped; Google search links, unsafe
 * and non-http(s) URLs are dropped; deduped by the normalized URL.
 *
 * Returns { citations, brandCited }. brandCited is read on the WHOLE list
 * (review ASC-1: app answers often cite 15 to 30 sources, and a brand at
 * position 11 is still cited). The stored list keeps the first 10; when the
 * brand's first citation is past them, it takes the 10th slot, so the stored
 * list, derive.opportunityOf and the card's "Your site" chip agree.
 */
/** A page title as stored: one line, trimmed, max 300 characters; null for none. */
function cleanTitle(v) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim().slice(0, 300);
  return t || null;
}

/** The normalized form of a cited URL ('' when it is not a keepable citation). */
function keepableUrl(given) {
  if (!given) return '';
  let url = given;
  try { url = answerRepair.unwrapGoogleRedirect(given); } catch { url = given; }
  if (!/^https?:\/\//i.test(url) || !scanEngine.isSafeCitationURL(url)) return '';
  try { if (answerRepair.isGoogleNonCitation(url)) return ''; } catch { /* keep */ }
  return scanEngine.normalizeCitationUrl(url);
}

/**
 * Titles the engine gave for its sources, by URL (raw and normalized):
 * result.sources[].title (scraper, tracker, Google surfaces), the API
 * annotations' .title, and { url, title } citation entries.
 */
function titlesOf(result) {
  const map = new Map();
  const add = (entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string') return;
    const title = cleanTitle(entry.title);
    if (!title) return;
    const raw = entry.url.trim();
    if (!map.has(raw)) map.set(raw, title);
    let norm = '';
    try { norm = keepableUrl(raw); } catch { norm = ''; }
    if (norm && !map.has(norm)) map.set(norm, title);
  };
  for (const key of ['sources', 'annotations', 'citedUrls', 'citations']) {
    const list = result && Array.isArray(result[key]) ? result[key] : [];
    for (const entry of list.slice(0, MAX_RAW_CITATIONS)) add(entry);
  }
  return map;
}

function citationsOf(result, brand = '') {
  const list = Array.isArray(result && result.citedUrls)
    ? result.citedUrls
    : (Array.isArray(result && result.citations) ? result.citations : []);
  const titles = titlesOf(result);
  const all = [];
  const seen = new Set();
  for (const raw of list.slice(0, MAX_RAW_CITATIONS)) {
    const given = typeof raw === 'string' ? raw.trim() : (raw && typeof raw.url === 'string' ? raw.url.trim() : '');
    const norm = keepableUrl(given);
    if (!norm) continue;
    const domain = citationDomain(norm);
    if (!domain || seen.has(norm)) continue;
    seen.add(norm);
    all.push({ url: norm, domain, title: titles.get(norm) || titles.get(given) || null });
  }
  const firstBrand = brand ? all.findIndex((c) => hostMatchesBrand(c.domain, brand)) : -1;
  const citations = all.slice(0, MAX_CITATIONS);
  if (firstBrand >= MAX_CITATIONS) citations[MAX_CITATIONS - 1] = all[firstBrand];
  return { citations, brandCited: firstBrand >= 0 };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The answer prose, read the way the AI Tracker reads it
 * (scanEngine.answerProse): links whose label is a domain, a URL or a number
 * ("[acme.com](https://...)", "[1](https://...)") and bare URLs are blanked,
 * other links keep their label. A cited link is a citation, not a mention
 * (review ASC-2: every engine labels its citations [domain.com](url)).
 */
function answerProse(answer) {
  if (typeof answer !== 'string') return '';
  try {
    return scanEngine.answerProse(answer);
  } catch {
    return '';
  }
}

/**
 * The spellings a brand is named by, as { text, cased }:
 *  - its domain ("acme.com"), matched in any letter case (cased false);
 *  - its bare label ("acme"; "my-brand" also "my brand" and "mybrand"),
 *    which must start with a capital letter in the prose (cased true), so
 *    close.com is not found in "close more deals" (review ASC-2, the
 *    tracker's firstLetterCase rule).
 * An international domain (xn--) is read in its own script.
 */
function brandSpellings(brand) {
  let domain = brand;
  if (/(^|\.)xn--/.test(brand)) {
    try { domain = domainToUnicode(brand) || brand; } catch { domain = brand; }
  }
  const label = String(scanEngine.extractBrand(domain) || '').toLowerCase();
  if (label.length < MIN_BRAND_NAME) return [];
  const out = new Map();
  const add = (text, cased) => {
    if (text.length >= MIN_BRAND_NAME && !out.has(text)) out.set(text, { text, cased });
  };
  add(domain, false);
  if (domain !== brand) add(brand, false);
  add(label, true);
  if (label.includes('-')) {
    add(label.replace(/-/g, ' '), true);
    add(label.replace(/-/g, ''), true);
  }
  return [...out.values()];
}

/**
 * Whole word, Unicode-aware match of any spelling in the prose. The domain
 * matches in any case; a bare label only when its first letter is a capital
 * (a script without case matches as written).
 */
function mentionsBrand(answer, brand) {
  if (!brand) return false;
  const prose = answerProse(answer);
  if (!prose) return false;
  return brandSpellings(brand).some(({ text, cased }) => {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(text)}(?![\\p{L}\\p{N}_])`, 'giu');
    const capital = text[0].toUpperCase();
    let m;
    while ((m = re.exec(prose)) !== null) {
      if (!cased || m[0][0] === capital) return true;
    }
    return false;
  });
}

/** The engine's own searches: trimmed, deduped case-insensitively, max 8. */
function aiSearchesOf(result, engine) {
  if (!AI_SEARCH_ENGINES.has(engine)) return [];
  const out = [];
  const seen = new Set();
  for (const q of Array.isArray(result && result.fanoutQueries) ? result.fanoutQueries : []) {
    if (typeof q !== 'string') continue;
    const text = q.replace(/\s+/g, ' ').trim().slice(0, 200);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= MAX_AI_SEARCHES) break;
  }
  return out;
}

/**
 * One engine result → the stored Evidence (types.ts). Pure, except
 * checkedAt (now).
 *
 *  - citations: http(s) only, isSafeCitationURL, deduped by
 *    normalizeCitationUrl, max 10, domain = host without "www.". When the
 *    brand is cited only past the 10th source, its citation is kept as the
 *    10th.
 *  - brandCited: any citation host (the whole list, not only the 10 kept)
 *    equals brandDomain or ends with "." + it.
 *  - brandMentioned: the domain (any case) or the brand name (extractBrand,
 *    first letter a capital) as a whole word in the prose (source links and
 *    URLs blanked). False with no brandDomain or a brand name shorter than 3
 *    characters.
 *  - aiSearches: the engine's fanoutQueries (ChatGPT only), max 8.
 *  - A Google surface with no AI answer (result.noAnswer) is a measurement
 *    (v4): status 'ok', reason 'no_answer', no citations. derive.js does not
 *    count it as a readable answer (no gap, no evidence).
 *  - citations carry the engine's title when it gave one (sources[].title,
 *    annotations[].title, matched by URL), else null.
 *
 * @param {object} result  a scanEngine.searchPlatform result
 * @param {{ engine: string, prompt: string, brandDomain?: string|null }} opts
 */
function buildEvidence(result, { engine, prompt, brandDomain } = {}) {
  const brand = normalizeHost(brandDomain || '');
  const base = {
    engine: engine || null,
    prompt: typeof prompt === 'string' ? prompt : '',
    checkedAt: new Date().toISOString(),
  };
  if (result && result.noAnswer === true) {
    return { status: 'ok', reason: 'no_answer', ...base, citations: [], brandCited: false, brandMentioned: false, aiSearches: [] };
  }
  const { citations, brandCited } = citationsOf(result, brand);
  return {
    status: 'ok',
    reason: null,
    ...base,
    citations,
    brandCited: !!brand && brandCited,
    brandMentioned: !!brand && mentionsBrand(result && result.answer, brand),
    aiSearches: aiSearchesOf(result, engine),
  };
}

// ─── gatherEvidence ─────────────────────────────────────────────────────────

/** Evidence for a cluster that was not asked (no engine, no prompt). */
function notAsked(engine, prompt, status, reason) {
  return {
    status,
    reason,
    engine: engine || null,
    prompt: typeof prompt === 'string' ? prompt : '',
    citations: [],
    brandCited: false,
    brandMentioned: false,
    aiSearches: [],
    checkedAt: status === 'failed' ? new Date().toISOString() : null,
  };
}

/** Run fn over items with at most `limit` at once; results keep the input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(Number.isInteger(limit) && limit > 0 ? limit : 1, items.length));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

const TIMEOUT = Symbol('timeout');

/**
 * The engine's answer, or TIMEOUT after `ms`. A late answer or error of the
 * losing call is swallowed (no unhandled rejection); the vendor may still
 * bill it, which recordTrackerCost books through ctx.
 *
 * Known limit (review ASC-3): the deadline only stops the WAIT. The call
 * itself cannot be cancelled: scanEngine.searchPlatform takes no AbortSignal
 * or deadline, and every engine function behind it (the LLM Scraper, the
 * OpenAI, Gemini, Claude and Perplexity calls) makes its own internal
 * AbortController. So after a timeout the shared chain keeps going in the
 * background (the scraper retry, then the capped API fallback with its own
 * retries) and its cost is booked to this run through ctx. The answer is
 * thrown away. Stopping it needs a deadline option in the AI Tracker's
 * searchPlatform (shared code, left unchanged here on purpose).
 */
function askWithDeadline(engine, prompt, ctx, market, ms) {
  const call = Promise.resolve().then(() => scanEngine.searchPlatform(engine, prompt, ctx, { market }));
  call.catch(() => {});
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); });
  return Promise.race([call, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Stage 2: one AI answer per cluster, aligned with `clusters`.
 *
 *  - engine null → every entry is skipped ('no_engine'); the run still succeeds.
 *  - Otherwise each cluster's first prompt is asked once through
 *    scanEngine.searchPlatform(engine, prompt, ctx, { market }), raced
 *    against timeoutMs, at most `concurrency` at once. A failure is stored as
 *    status 'failed' with reason 'timeout' or 'error' (never the message).
 *  - onProgress(done, total) after each cluster (errors in it are ignored).
 *
 * @param {{ clusters: object[], engine: string|null, brandDomain?: string|null, market?: object|null,
 *   ctx?: object|null, onProgress?: (done: number, total: number) => void, concurrency?: number, timeoutMs?: number }} args
 * @returns {Promise<object[]>} Evidence[] in cluster order
 */
async function gatherEvidence({
  clusters, engine, brandDomain, market = null, ctx, onProgress = () => {}, concurrency = 3, timeoutMs = 100000,
} = {}) {
  const list = Array.isArray(clusters) ? clusters : [];
  const total = list.length;
  const firstPrompt = (c) => (c && Array.isArray(c.prompts) && typeof c.prompts[0] === 'string' ? c.prompts[0] : '');
  const progress = (done) => {
    try {
      const r = onProgress(done, total);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* progress never breaks the stage */ }
  };

  if (!engine) {
    const out = list.map((c) => notAsked(null, firstPrompt(c), 'skipped', 'no_engine'));
    if (total > 0) progress(total);
    return out;
  }

  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const workers = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : DEFAULT_CONCURRENCY;
  let done = 0;
  return mapLimit(list, workers, async (cluster) => {
    const prompt = firstPrompt(cluster);
    let evidence;
    if (!prompt) {
      evidence = notAsked(engine, prompt, 'skipped', 'no_prompt');
    } else {
      try {
        const result = await askWithDeadline(engine, prompt, ctx || null, market || null, deadlineMs);
        if (result === TIMEOUT) {
          console.warn(`${LOG} evidence ${engine}: timeout`);
          evidence = notAsked(engine, prompt, 'failed', 'timeout');
        } else {
          evidence = buildEvidence(result, { engine, prompt, brandDomain });
        }
      } catch (err) {
        console.warn(`${LOG} evidence ${engine}: failed (${(err && err.name) || 'Error'})`);
        evidence = notAsked(engine, prompt, 'failed', 'error');
      }
    }
    done++;
    progress(done);
    return evidence;
  });
}

// ─── v4: the live check on the engines the user ticked (kc/SPEC-v4.md 2) ───

/** Live-check engines, in display and evidence order (ChatGPT first). */
const CHECK_ENGINES = Object.freeze(['chatgpt', 'gemini', 'perplexity', 'ai_mode', 'ai_overview', 'claude']);
const ENGINE_LABELS = Object.freeze({
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  perplexity: 'Perplexity',
  ai_mode: 'Google AI Mode',
  ai_overview: 'Google AI Overviews',
  claude: 'Claude',
});
/** Compat (v3): the single engine of the old live check. */
const CHECK_ENGINE = 'chatgpt';
const MAX_CHECKS = 10;
const DEFAULT_CHECK_CONCURRENCY = 12;

/** Per-engine extra credits, read from creditCosts (the one price table). */
function engineCredits(id) {
  try {
    const { CREDIT_COSTS } = require('../../config/creditCosts');
    const table = CREDIT_COSTS && CREDIT_COSTS.clusteringRun && CREDIT_COSTS.clusteringRun.engineCredits;
    const n = table && Number(table[id]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * True when this engine can be asked live now (env only, never throws):
 * ChatGPT / Gemini need the LLM Scraper on for them; Perplexity and Claude
 * their API key; the Google surfaces DataForSEO credentials and
 * TRACKER_GOOGLE_ENGINES not switched off.
 */
function engineAvailable(id) {
  try {
    const cfg = require('../../config/aiTrackerEngines');
    switch (id) {
      case 'chatgpt':
      case 'gemini':
        return cfg.scraperOnFor(id) === true;
      case 'perplexity':
        return !!process.env.PERPLEXITY_API_KEY;
      case 'claude':
        return !!process.env.ANTHROPIC_API_KEY;
      case 'ai_mode':
      case 'ai_overview':
        return cfg.dataForSeoConfigured() === true && cfg.googleEnginesSwitchedOff() !== true;
      default:
        return false;
    }
  } catch {
    return false;
  }
}

/** The composer's engine list (types.ts CheckEngineOption[]), in CHECK_ENGINES order. */
function engineOptions() {
  return CHECK_ENGINES.map((id) => ({
    id, label: ENGINE_LABELS[id], credits: engineCredits(id), available: engineAvailable(id),
  }));
}

/**
 * True when the live ChatGPT check can run (compat: meta.aiCheckAvailable):
 * DataForSEO credentials set and the LLM Scraper on for ChatGPT. Never throws.
 */
function aiCheckAvailable() {
  return engineAvailable(CHECK_ENGINE);
}

/**
 * The unique, known engine ids of a list, in CHECK_ENGINES order. Not an
 * array → [].
 */
function normalizeEngines(list) {
  if (!Array.isArray(list)) return [];
  const want = new Set(list.filter((e) => typeof e === 'string'));
  return CHECK_ENGINES.filter((id) => want.has(id));
}

/**
 * The single call for one engine: no retry, no fallback chain (so the cost of
 * a check is bounded at one vendor call per page and engine). Read through
 * the module object so tests can replace it.
 */
function callEngine(engine, prompt, ctx, market) {
  const opts = { market };
  switch (engine) {
    case 'chatgpt': return scanEngine.searchChatGPTScraper(prompt, ctx, opts);
    case 'gemini': return scanEngine.searchGeminiScraper(prompt, ctx, opts);
    case 'perplexity': return scanEngine.searchPerplexity(prompt, ctx);
    case 'ai_mode': return scanEngine.searchGoogleAiMode(prompt, ctx, opts);
    case 'ai_overview': return scanEngine.searchGoogleAiOverview(prompt, ctx, opts);
    case 'claude': return scanEngine.searchClaude(prompt, ctx);
    default: throw new Error('unknown engine');
  }
}

/**
 * The engines a cluster already has a tracker answer for (status ok), from
 * cluster.answers and cluster.evidence. The live check does not ask them again.
 */
function trackerAnsweredEngines(cluster) {
  const out = new Set();
  const list = [
    ...(cluster && Array.isArray(cluster.answers) ? cluster.answers : []),
    ...(cluster && cluster.evidence ? [cluster.evidence] : []),
  ];
  for (const ev of list) {
    if (ev && ev.source === 'tracker' && ev.status === 'ok' && typeof ev.engine === 'string') out.add(ev.engine);
  }
  return out;
}

/**
 * The live check (v4). For every cluster (max 10) and every ticked engine
 * that is available and has no tracker answer FOR THAT ENGINE in the cluster,
 * the cluster's FIRST prompt is asked ONCE (no retry, no fallback chain),
 * each call raced against deadlineMs, at most `concurrency` calls at once
 * over the whole run. Never throws.
 *
 *  - answers[i]: the Evidence of cluster i, one per engine actually asked, in
 *    CHECK_ENGINES order, each with source 'check' and its engine id. A
 *    cluster with no prompt gets none.
 *  - A Google surface with no AI answer is status 'ok', reason 'no_answer'.
 *  - Timeout / error: status 'failed', reason 'timeout' / 'error' (never the message).
 *  - answeredEngines: the engines with at least one ok result (no_answer
 *    included), in CHECK_ENGINES order: what the run settles.
 *  - onProgress(done, total) after each call (errors in it are ignored).
 *
 * @param {{ clusters: object[], engines: string[], brandDomain?: string|null, market?: object|null,
 *   ctx?: object|null, concurrency?: number, deadlineMs?: number,
 *   onProgress?: (done: number, total: number) => void }} args
 * @returns {Promise<{ answers: object[][], answeredEngines: string[] }>}
 */
async function checkClusters({
  clusters, engines, brandDomain = null, market = null, ctx = null,
  concurrency = DEFAULT_CHECK_CONCURRENCY, deadlineMs = DEFAULT_TIMEOUT_MS, onProgress = () => {},
  budgetMs = null,
} = {}) {
  const list = (Array.isArray(clusters) ? clusters : []).slice(0, MAX_CHECKS);
  const asked = normalizeEngines(engines).filter((id) => engineAvailable(id));
  const firstPrompt = (c) => (c && Array.isArray(c.prompts) && typeof c.prompts[0] === 'string' ? c.prompts[0].trim() : '');

  const jobs = [];
  list.forEach((cluster, ci) => {
    const prompt = firstPrompt(cluster);
    if (!prompt) return;
    const skip = trackerAnsweredEngines(cluster);
    for (const engine of asked) {
      if (!skip.has(engine)) jobs.push({ ci, engine, prompt });
    }
  });

  const total = jobs.length;
  const progress = (done) => {
    try {
      const r = onProgress(done, total);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* progress never breaks the stage */ }
  };
  const ms = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : DEFAULT_TIMEOUT_MS;
  const workers = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : DEFAULT_CHECK_CONCURRENCY;
  // Review F5: the stage has its own budget (what is left of the run). Past
  // it no call starts (the job fails as a timeout). A call that timed out
  // keeps its slot until it really settles, so the vendor never sees more
  // than `concurrency` calls at once.
  const stopAt = Number.isFinite(budgetMs) ? Date.now() + Math.max(0, budgetMs) : Infinity;
  let inflight = 0;
  let waiters = [];
  const release = () => {
    inflight--;
    const w = waiters;
    waiters = [];
    w.forEach((f) => f());
  };
  const takeSlot = async () => {
    while (inflight >= workers) {
      const left = stopAt - Date.now();
      if (left <= 0) return false;
      await new Promise((resolve) => {
        const t = Number.isFinite(left) ? setTimeout(resolve, left) : null;
        waiters.push(() => { if (t) clearTimeout(t); resolve(); });
      });
    }
    if (Date.now() >= stopAt) return false;
    inflight++;
    return true;
  };

  let done = 0;
  const results = await mapLimit(jobs, workers, async ({ engine, prompt }) => {
    let ev;
    try {
      let result = TIMEOUT;
      if (await takeSlot()) {
        const call = Promise.resolve().then(() => callEngine(engine, prompt, ctx || null, market || null));
        call.then(release, release);
        let timer;
        const wait = Math.max(0, Math.min(ms, stopAt - Date.now()));
        const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), wait); });
        result = await Promise.race([call, deadline]).finally(() => clearTimeout(timer));
      }
      if (result === TIMEOUT) {
        console.warn(`${LOG} check ${engine}: timeout`);
        ev = notAsked(engine, prompt, 'failed', 'timeout');
      } else {
        ev = buildEvidence(result, { engine, prompt, brandDomain });
      }
    } catch (err) {
      console.warn(`${LOG} check ${engine}: failed (${(err && err.name) || 'Error'})`);
      ev = notAsked(engine, prompt, 'failed', 'error');
    }
    done++;
    progress(done);
    return { ...ev, source: 'check' };
  });

  const answers = list.map(() => []);
  const answered = new Set();
  jobs.forEach((job, i) => {
    const ev = results[i];
    answers[job.ci].push(ev);
    if (ev && ev.status === 'ok') answered.add(job.engine);
  });
  // Jobs were queued per cluster in CHECK_ENGINES order, so each list already is.
  if (total === 0 && list.length > 0) progress(0);
  return { answers, answeredEngines: CHECK_ENGINES.filter((id) => answered.has(id)) };
}

module.exports = {
  CHECK_ENGINE,
  CHECK_ENGINES,
  ENGINE_LABELS,
  MAX_CHECKS,
  aiCheckAvailable,
  engineAvailable,
  engineOptions,
  engineCredits,
  normalizeEngines,
  trackerAnsweredEngines,
  checkClusters,
  // Brand helpers, shared with gather.js (tracker answers read for the run's brand).
  citationsOf,
  citationDomain,
  hostMatchesBrand,
  mentionsBrand,
  aiSearchesOf,
  ENGINE_PREFERENCE,
  pickEngine,
  marketFor,
  buildEvidence,
  gatherEvidence,
  normalizeHost,
  __test: { citationsOf, mentionsBrand, answerProse, brandSpellings, mapLimit },
};
