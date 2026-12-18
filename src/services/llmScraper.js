'use strict';

/**
 * DataForSEO AI Optimization: LLM Scraper client (Tracker 2.0, SPEC T4).
 *
 * Reads what the real ChatGPT and Gemini apps answer for a prompt, with the
 * sources they cite, through DataForSEO (there is no vendor API for the app
 * answers). Live endpoint only at launch (decision: live for manual and
 * scheduled scans; the priority queue is stage 2):
 *
 *   POST https://api.dataforseo.com/v3/ai_optimization/{se}/llm_scraper/live/advanced
 *   se = chat_gpt | gemini, one task per call, up to 120 s, $0.004 per result.
 *
 * Auth: HTTP Basic from DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD (the account
 * Keyword Research and the Google surfaces already use).
 *
 * Errors (ScraperError, err.noRetry when a retry cannot help):
 *  - HTTP 401 / 402 / 403 and top-level or task codes 401xx / 402xx / 403xx:
 *    the account (auth, money, access). noRetry, err.account = true.
 *  - task 40102 "No Search Results": the app gave no answer. For these engines
 *    that is an ERROR (ChatGPT and Gemini always answer), not a noAnswer state.
 *    noRetry (it repeats on a retry seconds later); the API fallback may run.
 *  - any other 4xxxx task code: this request was rejected. noRetry.
 *  - HTTP 5xx, 429, 5xxxx codes, network errors, the timeout: retryable.
 * A response that came back (HTTP 200) is billed by DataForSEO: its `cost`
 * rides on the error (err.costUsd) so the caller can book it before throwing.
 *
 * Response shapes are from the public docs (live/advanced, read 2026-12-18);
 * the test fixtures built from them are synthetic until the owner's billed
 * check (owner action O1) saves real ones.
 */

const BASE_URL = 'https://api.dataforseo.com/v3/ai_optimization';

/** Our engine id -> DataForSEO's `se` path segment. */
const SE_OF = Object.freeze({ chatgpt: 'chat_gpt', gemini: 'gemini' });

const DFS_OK = 20000;
const DFS_NO_RESULTS = 40102;
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_SOURCES = 30;
const MAX_SNIPPET = 300;
const MAX_BRAND_ENTITIES = 50;
const MAX_FANOUT = 30;

class ScraperError extends Error {
  constructor(message, { noRetry = false, account = false, status = null, code = null, costUsd = 0, kind = 'error', retryAfterMs = null } = {}) {
    super(message);
    this.name = 'ScraperError';
    this.noRetry = noRetry;
    this.account = account;
    this.status = status;
    this.code = code;
    this.costUsd = costUsd;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * 401xx authentication, 402xx payment / limits, 403xx access: the account, not
 * this request. 40102 ("No Search Results") sits in the 401xx range but is
 * about the request, not the account.
 */
function isAccountCode(code) {
  if (Number(code) === DFS_NO_RESULTS) return false;
  const family = Math.floor(Number(code) / 100);
  return family === 401 || family === 402 || family === 403;
}

/**
 * The scraper decodes `%##` sequences and reads `+` as a space, so a prompt
 * like "C++ IDE" or "20% off" would be changed. `%` first, then `+`.
 */
function encodeKeyword(s) {
  return String(s == null ? '' : s).replace(/%/g, '%25').replace(/\+/g, '%2B');
}

/** HTTP Basic header, or null when the credentials are not set. */
function authHeader() {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) return null;
  return `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`;
}

/** The envelope's billed USD (top level, else the task's), 0 when absent. */
function costOf(data) {
  const pick = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  if (!data || typeof data !== 'object') return 0;
  const top = pick(data.cost);
  if (top != null) return top;
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  return tasks.reduce((s, t) => s + (pick(t && t.cost) || 0), 0);
}

function timeoutMs() {
  const n = Number(process.env.TRACKER_SCRAPER_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_TIMEOUT_MS;
}

/** TRACKER_CHATGPT_FORCE_WEB_SEARCH (default false: what a person sees in the app, D2). */
function forceWebSearch() {
  return /^(on|true|1|yes)$/i.test(String(process.env.TRACKER_CHATGPT_FORCE_WEB_SEARCH || '').trim());
}

/**
 * One live/advanced call. Returns { data, costUsd } for a response whose first
 * task succeeded; throws ScraperError otherwise.
 *
 * @param {'chatgpt'|'gemini'} engineId
 * @param {string} prompt the raw prompt text (encoded here)
 * @param {{ market: { locationCode, languageCode }, tag?: string, timeoutMs?: number }} opts
 */
async function liveAdvanced(engineId, prompt, { market, tag, timeoutMs: ms } = {}) {
  const se = SE_OF[engineId];
  if (!se) throw new ScraperError(`LLM Scraper: unknown engine ${engineId}`, { noRetry: true, kind: 'config' });
  const auth = authHeader();
  if (!auth) throw new ScraperError('LLM Scraper: DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD not configured', { noRetry: true, kind: 'config' });
  if (!market || !Number.isInteger(market.locationCode) || !market.languageCode) {
    throw new ScraperError('LLM Scraper: no market (location and language are required)', { noRetry: true, kind: 'config' });
  }

  const task = {
    keyword: encodeKeyword(String(prompt || '').slice(0, 2000)),
    location_code: market.locationCode,
    language_code: market.languageCode,
    ...(engineId === 'chatgpt' && { force_web_search: forceWebSearch() }),
    ...(tag && { tag: String(tag).slice(0, 255) }),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || timeoutMs());
  let res;
  try {
    res = await fetch(`${BASE_URL}/${se}/llm_scraper/live/advanced`, {
      method: 'POST',
      headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
      body: JSON.stringify([task]),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err && (err.name === 'AbortError' || /abort/i.test(String(err.message)));
    throw new ScraperError(`LLM Scraper (${se}) ${timedOut ? 'timed out' : `network error: ${err && err.message}`}`, { kind: timedOut ? 'timeout' : 'network' });
  }

  try {
    if (!res.ok) {
      const text = await Promise.resolve().then(() => res.text()).catch(() => '');
      const account = res.status === 401 || res.status === 402 || res.status === 403;
      const ra = parseInt((res.headers && res.headers.get && res.headers.get('retry-after')) || '', 10);
      throw new ScraperError(`LLM Scraper (${se}) returned status ${res.status}: ${String(text).slice(0, 200)}`, {
        status: res.status, noRetry: account || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408),
        account, kind: account ? 'account' : 'http', retryAfterMs: Number.isFinite(ra) ? ra * 1000 : null,
      });
    }

    let data;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!data || typeof data !== 'object') {
      throw new ScraperError(`LLM Scraper (${se}) returned a body that is not JSON`, { status: res.status, kind: 'parse' });
    }
    const costUsd = costOf(data);

    // Account problems come back as HTTP 200 with a top-level error status.
    const topCode = Number(data.status_code) || 0;
    if (topCode && topCode !== DFS_OK) {
      const account = isAccountCode(topCode);
      throw new ScraperError(`LLM Scraper (${se}) error ${topCode}: ${data.status_message || 'unknown'}`, {
        code: topCode, account, noRetry: account || (topCode >= 40000 && topCode < 50000), costUsd, kind: account ? 'account' : 'task',
      });
    }

    const t = Array.isArray(data.tasks) ? data.tasks[0] : null;
    const code = Number(t && t.status_code) || 0;
    if (code !== DFS_OK) {
      const account = isAccountCode(code);
      const noResults = code === DFS_NO_RESULTS;
      throw new ScraperError(`LLM Scraper (${se}) task error ${code || 'missing'}: ${(t && t.status_message) || 'no task in the response'}`, {
        code: code || null,
        account,
        // Account codes, "no results" and every other request rejection fail
        // the same way seconds later; 5xxxx (vendor side) may not.
        noRetry: account || (code >= 40000 && code < 50000),
        costUsd,
        kind: account ? 'account' : noResults ? 'no_results' : 'task',
      });
    }
    return { data, costUsd };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Queue (priority) mode: task_post + task_get ───────────────────────────
// Optional, behind TRACKER_SCRAPER_MODE_SCHEDULED=priority (default live).
// Scheduled scans post every app question of the run at once (priority 2:
// "up to 5 minutes", $0.0024 instead of $0.004 live) and read each result by
// id. Charged at posting; task_get is free for 30 days.

const DFS_TASK_CREATED = 20100;
// Not ready yet (DataForSEO errors appendix): "Task Handed." / "Task in Queue.".
const DFS_PENDING = new Set([40601, 40602]);
const MAX_TASKS_PER_POST = 100; // task 101+ gets error 40006

/**
 * Post queue tasks for one engine. items: [{ prompt, tag }] (tag unique per
 * item, up to 255 chars). Batches of 100. Resolves one entry per item, in
 * order: { tag, id, costUsd } or { tag, id: null, costUsd: 0, error }. A batch
 * whose POST failed gives every item of that batch an error (nothing charged).
 */
async function postTasks(engineId, items, { market, priority = 2, timeoutMs: ms = 60000 } = {}) {
  const se = SE_OF[engineId];
  const auth = authHeader();
  const list = Array.isArray(items) ? items : [];
  if (!se || !auth || !market || !Number.isInteger(market.locationCode) || !market.languageCode) {
    const why = !se ? `unknown engine ${engineId}` : !auth ? 'DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD not configured' : 'no market';
    return list.map((it) => ({ tag: it.tag, id: null, costUsd: 0, error: why }));
  }
  const out = [];
  for (let i = 0; i < list.length; i += MAX_TASKS_PER_POST) {
    const batch = list.slice(i, i + MAX_TASKS_PER_POST);
    const body = batch.map((it) => ({
      keyword: encodeKeyword(String(it.prompt || '').slice(0, 2000)),
      location_code: market.locationCode,
      language_code: market.languageCode,
      priority,
      ...(engineId === 'chatgpt' && { force_web_search: forceWebSearch() }),
      tag: String(it.tag).slice(0, 255),
    }));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    let data = null;
    let failure = null;
    try {
      const res = await fetch(`${BASE_URL}/${se}/llm_scraper/task_post`, {
        method: 'POST',
        headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) failure = `task_post returned status ${res.status}`;
      else {
        data = await res.json().catch(() => null);
        const top = Number(data && data.status_code) || 0;
        if (!data || (top && top !== DFS_OK)) failure = `task_post error ${top || 'unreadable body'}`;
      }
    } catch (err) {
      failure = `task_post network error: ${err && err.message}`;
    } finally {
      clearTimeout(timer);
    }
    if (failure) {
      for (const it of batch) out.push({ tag: it.tag, id: null, costUsd: 0, error: failure });
      continue;
    }
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const byTag = new Map();
    tasks.forEach((t, idx) => {
      const tag = t && t.data && typeof t.data.tag === 'string' ? t.data.tag : null;
      byTag.set(tag != null ? tag : `#${idx}`, t);
    });
    batch.forEach((it, idx) => {
      const t = byTag.get(String(it.tag).slice(0, 255)) || byTag.get(`#${idx}`) || null;
      const code = Number(t && t.status_code) || 0;
      const cost = t && typeof t.cost === 'number' && t.cost > 0 ? t.cost : 0;
      if (t && code === DFS_TASK_CREATED && typeof t.id === 'string' && t.id) out.push({ tag: it.tag, id: t.id, costUsd: cost });
      else out.push({ tag: it.tag, id: null, costUsd: cost, error: `task ${code || 'missing'}: ${(t && t.status_message) || 'not created'}` });
    });
  }
  return out;
}

/**
 * Read one queued task. Resolves { status: 'pending' } while DataForSEO is
 * still working on it, { status: 'ready', data } when its result is in;
 * throws ScraperError on anything else (same mapping as liveAdvanced).
 */
async function getTaskAdvanced(engineId, id, { timeoutMs: ms = 30000 } = {}) {
  const se = SE_OF[engineId];
  const auth = authHeader();
  if (!se || !auth) throw new ScraperError('LLM Scraper task_get: not configured', { noRetry: true, kind: 'config' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    let res;
    try {
      res = await fetch(`${BASE_URL}/${se}/llm_scraper/task_get/advanced/${encodeURIComponent(id)}`, {
        method: 'GET',
        headers: { 'Authorization': auth },
        signal: controller.signal,
      });
    } catch (err) {
      throw new ScraperError(`LLM Scraper task_get (${se}) network error: ${err && err.message}`, { kind: 'network' });
    }
    if (!res.ok) {
      const account = res.status === 401 || res.status === 402 || res.status === 403;
      throw new ScraperError(`LLM Scraper task_get (${se}) returned status ${res.status}`, { status: res.status, account, noRetry: account, kind: account ? 'account' : 'http' });
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') throw new ScraperError(`LLM Scraper task_get (${se}) body is not JSON`, { kind: 'parse' });
    const top = Number(data.status_code) || 0;
    if (top && top !== DFS_OK) {
      throw new ScraperError(`LLM Scraper task_get (${se}) error ${top}: ${data.status_message || 'unknown'}`, { code: top, account: isAccountCode(top), noRetry: true, kind: isAccountCode(top) ? 'account' : 'task' });
    }
    const t = Array.isArray(data.tasks) ? data.tasks[0] : null;
    const code = Number(t && t.status_code) || 0;
    if (code === DFS_OK) return { status: 'ready', data };
    if (DFS_PENDING.has(code)) return { status: 'pending' };
    throw new ScraperError(`LLM Scraper task_get (${se}) task error ${code || 'missing'}: ${(t && t.status_message) || 'no task'}`, {
      code: code || null, account: isAccountCode(code), noRetry: true,
      kind: isAccountCode(code) ? 'account' : code === DFS_NO_RESULTS ? 'no_results' : 'task',
    });
  } finally {
    clearTimeout(timer);
  }
}

/** TRACKER_SCRAPER_MODE_SCHEDULED: 'priority' or 'live' (default). Manual scans are always live. */
function scheduledMode() {
  return /^priority$/i.test(String(process.env.TRACKER_SCRAPER_MODE_SCHEDULED || '').trim()) ? 'priority' : 'live';
}

// ─── Pure parser ────────────────────────────────────────────────────────────

const asList = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : '');

// The URL helpers live in the scan engine (which requires this module), so
// they are read at call time: both modules are loaded by then.
function urlHelpers() {
  const eng = require('./aiTrackerScanEngine');
  return { isSafe: eng.isSafeCitationURL, normalize: eng.normalizeCitationUrl };
}

/** "2025-08-14 09:26:26 +00:00" (DataForSEO datetime) -> Date, or null. */
function parseVendorDate(s) {
  const raw = str(s).trim();
  if (!raw) return null;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2}:?\d{2}|Z)?$/);
  const iso = m ? `${m[1]}T${m[2]}${m[3] ? (m[3] === 'Z' ? 'Z' : m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : 'Z'}` : raw;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The answer text of a result: `markdown`, else its text/table items' markdown in order. */
function answerMarkdownOf(result) {
  const md = str(result && result.markdown).trim();
  if (md) return md;
  const parts = [];
  for (const it of asList(result && result.items)) {
    const type = str(it && it.type);
    if (/_(text|table)$/.test(type)) {
      const p = str(it.markdown).trim() || str(it.original_text).trim() || str(it.text).trim();
      if (p) parts.push(p);
    }
  }
  return parts.join('\n\n').trim();
}

/**
 * Turn one LLM Scraper response into the shape every tracker engine returns,
 * plus the evidence the scan stores. Pure. Throws nothing; an empty `markdown`
 * means the app gave no answer (the caller treats that as an error).
 *
 * Returns {
 *   markdown,            // vendor answer, unchanged (the caller normalises links)
 *   citations,           // safe, normalised, deduped source URLs, first-seen order
 *   fanoutQueries,       // ChatGPT fan_out_queries; Gemini [] (fanoutUnavailable)
 *   fanoutUnavailable,   // true for Gemini (the app does not show its searches)
 *   modelVariant,        // 'chatgpt-app' | 'gemini-app'
 *   vendorModel,         // the scraper's `model` ("gpt-4o", "Fast", ...)
 *   sources,             // [{ url, domain, title, snippet, sourceName, publicationDate }] max 30
 *   searchResultsCount,  // ChatGPT: pages retrieved (search_results); null otherwise
 *   brandEntities,       // [{ title, category }] (ChatGPT, when present)
 *   checkUrl,            // ChatGPT share URL, when safe
 *   answeredAt,          // Date from `datetime`, else null
 *   market,              // { locationCode, languageCode } the answer was read in
 *   costUsd,             // envelope cost
 * }
 */
function parseLlmScraperResult(engineId, data) {
  const { isSafe, normalize } = urlHelpers();
  const tasks = asList(data && data.tasks);
  const task = tasks.find((t) => Number(t && t.status_code) === DFS_OK) || null;
  const result = task ? asList(task.result)[0] || null : null;

  const markdown = result ? answerMarkdownOf(result) : '';

  // Sources: the answer's cited pages (top-level `sources`), then any page a
  // text block cites that the top list missed. Each URL once (tracking
  // parameters such as ?utm_source=chatgpt.com dropped), safe URLs only.
  const citations = [];
  const sources = [];
  const seen = new Set();
  const addSource = (s) => {
    if (!s || typeof s !== 'object') return;
    const raw = str(s.url).trim();
    if (!raw || !isSafe(raw)) return;
    const url = normalize(raw);
    if (!url || seen.has(url)) return;
    seen.add(url);
    citations.push(url);
    if (sources.length < MAX_SOURCES) {
      let domain = str(s.domain).trim();
      if (!domain) { try { domain = new URL(url).hostname; } catch { domain = ''; } }
      sources.push({
        url,
        domain: domain.replace(/^www\./, '').slice(0, 200),
        title: str(s.title).slice(0, 300) || null,
        snippet: str(s.snippet).slice(0, MAX_SNIPPET) || null,
        sourceName: str(s.source_name).slice(0, 120) || null,
        publicationDate: parseVendorDate(s.publication_date),
      });
    }
  };
  if (result) {
    for (const s of asList(result.sources)) addSource(s);
    for (const it of asList(result.items)) for (const s of asList(it && it.sources)) addSource(s);
  }

  const fanout = [];
  if (engineId === 'chatgpt' && result) {
    const fs = new Set();
    for (const q of asList(result.fan_out_queries)) {
      const t = str(q).trim();
      if (t && !fs.has(t) && fanout.length < MAX_FANOUT) { fs.add(t); fanout.push(t); }
    }
  }

  const brandEntities = [];
  if (result) {
    const bs = new Set();
    for (const b of asList(result.brand_entities)) {
      const title = str(b && b.title).trim();
      const key = title.toLowerCase();
      if (!title || bs.has(key) || brandEntities.length >= MAX_BRAND_ENTITIES) continue;
      bs.add(key);
      brandEntities.push({ title: title.slice(0, 120), category: str(b.category).slice(0, 60) || null });
    }
  }

  const checkUrlRaw = str(result && result.check_url).trim();
  const searchResults = result && Array.isArray(result.search_results) ? result.search_results.length : null;
  const loc = Number(result && result.location_code);
  const lang = str(result && result.language_code);

  return {
    markdown,
    citations,
    fanoutQueries: fanout,
    fanoutUnavailable: engineId === 'gemini',
    modelVariant: engineId === 'chatgpt' ? 'chatgpt-app' : 'gemini-app',
    vendorModel: str(result && result.model).slice(0, 60) || null,
    sources,
    searchResultsCount: engineId === 'chatgpt' ? searchResults : null,
    brandEntities,
    checkUrl: checkUrlRaw && isSafe(checkUrlRaw) ? checkUrlRaw.slice(0, 2000) : null,
    answeredAt: parseVendorDate(result && result.datetime),
    market: Number.isInteger(loc) && loc > 0 && lang ? { locationCode: loc, languageCode: lang } : null,
    costUsd: costOf(data),
  };
}

module.exports = {
  BASE_URL,
  SE_OF,
  ScraperError,
  isAccountCode,
  encodeKeyword,
  costOf,
  liveAdvanced,
  postTasks,
  getTaskAdvanced,
  scheduledMode,
  parseLlmScraperResult,
  parseVendorDate,
  __test: { answerMarkdownOf, forceWebSearch, timeoutMs, authHeader },
};
