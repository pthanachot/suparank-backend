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
function citationsOf(result, brand = '') {
  const list = Array.isArray(result && result.citedUrls)
    ? result.citedUrls
    : (Array.isArray(result && result.citations) ? result.citations : []);
  const all = [];
  const seen = new Set();
  for (const raw of list.slice(0, MAX_RAW_CITATIONS)) {
    const given = typeof raw === 'string' ? raw.trim() : (raw && typeof raw.url === 'string' ? raw.url.trim() : '');
    if (!given) continue;
    let url = given;
    try { url = answerRepair.unwrapGoogleRedirect(given); } catch { url = given; }
    if (!/^https?:\/\//i.test(url) || !scanEngine.isSafeCitationURL(url)) continue;
    try { if (answerRepair.isGoogleNonCitation(url)) continue; } catch { /* keep */ }
    const norm = scanEngine.normalizeCitationUrl(url);
    const domain = citationDomain(norm);
    if (!domain || seen.has(norm)) continue;
    seen.add(norm);
    all.push({ url: norm, domain });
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
 *  - A Google surface with no AI answer (result.noAnswer) is skipped
 *    ('no_answer'): there was no answer to be cited in.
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
    return { status: 'skipped', reason: 'no_answer', ...base, citations: [], brandCited: false, brandMentioned: false, aiSearches: [] };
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

// ─── v3: the optional live ChatGPT check (kc/SPEC-v3.md 4) ─────────────────

const CHECK_ENGINE = 'chatgpt';
const MAX_CHECKS = 10;

/**
 * True when the live check can run: DataForSEO credentials set and the LLM
 * Scraper on for ChatGPT (the AI Tracker's own test). Never throws.
 */
function aiCheckAvailable() {
  try {
    const { scraperOnFor } = require('../../config/aiTrackerEngines');
    return scraperOnFor(CHECK_ENGINE) === true;
  } catch {
    return false;
  }
}

/** One scraper call raced against `ms` (the call itself cannot be cancelled; see askWithDeadline). */
function scrapeWithDeadline(prompt, ctx, market, ms) {
  const call = Promise.resolve().then(() => scanEngine.searchChatGPTScraper(prompt, ctx, { market }));
  call.catch(() => {});
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); });
  return Promise.race([call, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The live check: each cluster's FIRST prompt asked ONCE through the LLM
 * Scraper (scanEngine.searchChatGPTScraper: no API fallback, no retry), so the
 * worst case is bounded at 10 scraper calls. All at once (max 10), each raced
 * against timeoutMs (~100 s). Aligned with `clusters`; every entry carries
 * source 'check'. Never throws.
 *
 *  - unavailable (aiCheckAvailable false) -> skipped 'no_engine' for all;
 *  - no prompt -> skipped 'no_prompt';
 *  - timeout / error -> failed 'timeout' / 'error' (never the message).
 *
 * @param {{ clusters: object[], brandDomain?: string|null, market?: object|null, ctx?: object|null,
 *   onProgress?: (done: number, total: number) => void, timeoutMs?: number, available?: boolean }} args
 * @returns {Promise<object[]>}
 */
async function checkClusters({
  clusters, brandDomain = null, market = null, ctx = null, onProgress = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS, available,
} = {}) {
  const list = (Array.isArray(clusters) ? clusters : []).slice(0, MAX_CHECKS);
  const total = list.length;
  const firstPrompt = (c) => (c && Array.isArray(c.prompts) && typeof c.prompts[0] === 'string' ? c.prompts[0] : '');
  const tag = (ev) => ({ ...ev, source: 'check' });
  const progress = (done) => {
    try {
      const r = onProgress(done, total);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* progress never breaks the stage */ }
  };
  const on = available === undefined ? aiCheckAvailable() : available === true;
  if (!on) {
    const out = list.map((c) => tag(notAsked(null, firstPrompt(c), 'skipped', 'no_engine')));
    if (total > 0) progress(total);
    return out;
  }
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  let done = 0;
  return mapLimit(list, MAX_CHECKS, async (cluster) => {
    const prompt = firstPrompt(cluster);
    let evidence;
    if (!prompt) {
      evidence = notAsked(CHECK_ENGINE, prompt, 'skipped', 'no_prompt');
    } else {
      try {
        const result = await scrapeWithDeadline(prompt, ctx || null, market || null, deadlineMs);
        if (result === TIMEOUT) {
          console.warn(`${LOG} check ${CHECK_ENGINE}: timeout`);
          evidence = notAsked(CHECK_ENGINE, prompt, 'failed', 'timeout');
        } else {
          evidence = buildEvidence(result, { engine: CHECK_ENGINE, prompt, brandDomain });
        }
      } catch (err) {
        console.warn(`${LOG} check ${CHECK_ENGINE}: failed (${(err && err.name) || 'Error'})`);
        evidence = notAsked(CHECK_ENGINE, prompt, 'failed', 'error');
      }
    }
    done++;
    progress(done);
    return tag(evidence);
  });
}

module.exports = {
  CHECK_ENGINE,
  MAX_CHECKS,
  aiCheckAvailable,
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
