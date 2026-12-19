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
 *   se = chat_gpt | gemini, one task per call, up to 120 s at the vendor
 *   (our timeout 150 s, TRACKER_SCRAPER_TIMEOUT_MS), $0.004 per result.
 *
 * Auth: HTTP Basic from DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD (the account
 * Keyword Research and the Google surfaces already use).
 *
 * Errors (ScraperError, err.noRetry when a retry cannot help). The 401xx and
 * 402xx families mix account problems with transient and request-level ones
 * (DataForSEO errors appendix), so codes are listed one by one (classifyCode):
 *  - account: HTTP 401 / 403, codes 40100 40104 40201 40204 40207 40208;
 *    funds: HTTP 402, codes 40200 40203 40210. noRetry, err.account = true,
 *    err.accountCause 'account' | 'funds' (the ops alert says which).
 *  - task 40102 "No Search Results": the app gave no answer. For these engines
 *    that is an ERROR (ChatGPT and Gemini always answer), not a noAnswer state.
 *    noRetry (it repeats on a retry seconds later); the API fallback may run.
 *  - transient: 40101 40103 40106 40107 (vendor side, model timeout), 40202
 *    40209 (rate limits, err.retryAfterMs from Retry-After or a default).
 *    Retryable, no alert.
 *  - 40205 / 40206 duplicate-task limits and any other 4xxxx code: this request
 *    was rejected. noRetry, no alert.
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
// The vendor documents "up to 120 seconds" per live answer; our side waits
// longer, so an answer DataForSEO finished (and billed) near the limit is not
// cut off and paid for twice by the retry (plan 4.2: 150 s).
const DEFAULT_TIMEOUT_MS = 150000;
// List price of one live answer (docs pricing, USD). Booked as an ESTIMATE
// only when our timeout fired, when the response (and its `cost`) never came.
const LIVE_LIST_PRICE_USD = 0.004;
const MAX_SOURCES = 30;
const MAX_SNIPPET = 300;
const MAX_BRAND_ENTITIES = 50;
const MAX_FANOUT = 30;

class ScraperError extends Error {
  constructor(message, { noRetry = false, account = false, accountCause = null, status = null, code = null, costUsd = 0, kind = 'error', retryAfterMs = null } = {}) {
    super(message);
    this.name = 'ScraperError';
    this.noRetry = noRetry;
    this.account = account;
    // 'account' (refused, paused, no access) | 'funds' (balance, cost limit) | null
    this.accountCause = account ? (accountCause || 'account') : null;
    this.status = status;
    this.code = code;
    this.costUsd = costUsd;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

// DataForSEO status codes, one by one (docs.dataforseo.com/v3/appendix/errors,
// read 2026-12-18). The 401xx / 402xx families are NOT all account problems.
// The account: not authorized, not verified, paused for unusual activity, no
// subscription, IP not whitelisted, blocked country.
const ACCOUNT_CODES = new Set([40100, 40104, 40201, 40204, 40207, 40208]);
// Money: payment required, cost limit exceeded, insufficient funds.
const FUNDS_CODES = new Set([40200, 40203, 40210]);
// Transient, vendor side: internal SE server error, task execution failed
// ("please try to resubmit"), partial results, the model did not answer in
// time (40107, the typical LLM Scraper failure). A retry can help.
const TRANSIENT_CODES = new Set([40101, 40103, 40106, 40107]);
// Rate limits: per minute (40202), too many simultaneous queries (40209). A
// retry after a pause can help; the default pause when no Retry-After came.
const RATE_LIMIT_WAIT_MS = Object.freeze({ 40202: 15000, 40209: 5000 });
// Duplicate-task limits per hour / day (40205 / 40206): the same question
// fails again now, but the account works: noRetry, no alert.

/**
 * What one DataForSEO status code means here: { account, accountCause,
 * retryable, kind, retryAfterMs }. Used for top-level and task codes, live
 * and task_get, and by the Google surfaces.
 */
function classifyCode(code) {
  const c = Number(code) || 0;
  if (ACCOUNT_CODES.has(c)) return { account: true, accountCause: 'account', retryable: false, kind: 'account', retryAfterMs: null };
  if (FUNDS_CODES.has(c)) return { account: true, accountCause: 'funds', retryable: false, kind: 'account', retryAfterMs: null };
  if (c === DFS_NO_RESULTS) return { account: false, accountCause: null, retryable: false, kind: 'no_results', retryAfterMs: null };
  if (TRANSIENT_CODES.has(c)) return { account: false, accountCause: null, retryable: true, kind: 'vendor', retryAfterMs: null };
  if (RATE_LIMIT_WAIT_MS[c]) return { account: false, accountCause: null, retryable: true, kind: 'rate_limit', retryAfterMs: RATE_LIMIT_WAIT_MS[c] };
  // Any other 4xxxx (duplicate-task limits, invalid field, ...): this request.
  if (c >= 40000 && c < 50000) return { account: false, accountCause: null, retryable: false, kind: 'task', retryAfterMs: null };
  // 5xxxx (vendor side) or a missing code.
  return { account: false, accountCause: null, retryable: true, kind: 'task', retryAfterMs: null };
}

/** An account or funds code (see classifyCode); 40102 and rate limits are not. */
function isAccountCode(code) {
  return classifyCode(code).account;
}

/** Retry-After (seconds) of a response, in ms, or null. */
function retryAfterOf(res) {
  const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  const s = parseInt(raw || '', 10);
  return Number.isFinite(s) && s >= 0 ? s * 1000 : null;
}

/** HTTP status -> { account, accountCause } (401 / 403 account, 402 funds). */
function httpAccount(status) {
  if (status === 402) return { account: true, accountCause: 'funds' };
  if (status === 401 || status === 403) return { account: true, accountCause: 'account' };
  return { account: false, accountCause: null };
}

/** A ScraperError for a DataForSEO status code (top level or task). */
function codeError(message, code, { costUsd = 0, res = null } = {}) {
  const k = classifyCode(code);
  const ra = k.kind === 'rate_limit' ? (retryAfterOf(res) ?? k.retryAfterMs) : null;
  return new ScraperError(message, {
    code: Number(code) || null, account: k.account, accountCause: k.accountCause,
    noRetry: !k.retryable, costUsd, kind: k.kind, retryAfterMs: ra,
  });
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
      const { account, accountCause } = httpAccount(res.status);
      throw new ScraperError(`LLM Scraper (${se}) returned status ${res.status}: ${String(text).slice(0, 200)}`, {
        status: res.status, noRetry: account || (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408),
        account, accountCause, kind: account ? 'account' : 'http', retryAfterMs: retryAfterOf(res),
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

    // Account problems and rate limits come back as HTTP 200 with a top-level
    // error status. classifyCode: account / funds (noRetry + alert), transient
    // and rate limits (retryable, no alert), other 4xxxx (noRetry, no alert).
    const topCode = Number(data.status_code) || 0;
    if (topCode && topCode !== DFS_OK) {
      throw codeError(`LLM Scraper (${se}) error ${topCode}: ${data.status_message || 'unknown'}`, topCode, { costUsd, res });
    }

    const t = Array.isArray(data.tasks) ? data.tasks[0] : null;
    const code = Number(t && t.status_code) || 0;
    if (code !== DFS_OK) {
      throw codeError(`LLM Scraper (${se}) task error ${code || 'missing'}: ${(t && t.status_message) || 'no task in the response'}`, code, { costUsd, res });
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
 * throws ScraperError on anything else. Here err.noRetry means "reading this
 * task again cannot help": false for a network error, HTTP 5xx / 408 / 429,
 * an unreadable body, a top-level rate limit or 5xxxx (poll again); true for
 * a task error (the task is done and failed: 40102, 40107, ...) and for
 * account codes (same sets as liveAdvanced, classifyCode).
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
      const { account, accountCause } = httpAccount(res.status);
      const transient = res.status >= 500 || res.status === 429 || res.status === 408;
      throw new ScraperError(`LLM Scraper task_get (${se}) returned status ${res.status}`, {
        status: res.status, account, accountCause, noRetry: !transient, kind: account ? 'account' : 'http', retryAfterMs: retryAfterOf(res),
      });
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') throw new ScraperError(`LLM Scraper task_get (${se}) body is not JSON`, { kind: 'parse' });
    const top = Number(data.status_code) || 0;
    if (top && top !== DFS_OK) {
      // Top level = this read: a rate limit or 5xxxx clears; account codes do not.
      throw codeError(`LLM Scraper task_get (${se}) error ${top}: ${data.status_message || 'unknown'}`, top, { res });
    }
    const t = Array.isArray(data.tasks) ? data.tasks[0] : null;
    const code = Number(t && t.status_code) || 0;
    if (code === DFS_OK) return { status: 'ready', data };
    if (DFS_PENDING.has(code)) return { status: 'pending' };
    // Task level = the task finished and failed: reading it again gives the
    // same answer (noRetry). A transient code here means "resubmit", which the
    // caller does as a live call.
    const err = codeError(`LLM Scraper task_get (${se}) task error ${code || 'missing'}: ${(t && t.status_message) || 'no task'}`, code, { res });
    err.noRetry = true;
    throw err;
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
// Pure, no requires of its own (C1: Google redirect links).
const { unwrapGoogleRedirect } = require('./aiTrackerAnswerRepair');
// Bug report v3 (M1, M2): the app's UI text, product-card sources and
// markdown escapes in source titles (pure, lazy requires only).
const appAnswer = require('./aiTrackerAppAnswer');

/** "2025-08-14 09:26:26 +00:00" (DataForSEO datetime) -> Date, or null. */
function parseVendorDate(s) {
  const raw = str(s).trim();
  if (!raw) return null;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2}:?\d{2}|Z)?$/);
  const iso = m ? `${m[1]}T${m[2]}${m[3] ? (m[3] === 'Z' ? 'Z' : m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : 'Z'}` : raw;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Test report Dec 19 (M3): item types that are the app's own controls, not
// its answer: follow-up suggestions, buttons, cards, chips ("Compare top CRMs
// for a small outbound team", "Find my best CRM", "Explore HubSpot").
// Bug report v3 (M1): also the documented shopping and ad items
// (chat_gpt_products, chat_gpt_ad: product cards and sponsored results, not
// the model's answer) and any form or questionnaire item type.
const NON_ANSWER_ITEM = /_(?:suggestions?|follow_?ups?|buttons?|cards?|carousels?|chips?|related(?:_\w+)?|prompts?|actions?|quick_replies|cta|products?|ads?|forms?|questionnaires?|surveys?|polls?)$/i;

/** True for an item that is the app's control (NON_ANSWER_ITEM), not answer text. */
function isNonAnswerItem(it) {
  return NON_ANSWER_ITEM.test(str(it && it.type));
}

/** Every text an item shows (its own fields and its children's), trimmed. */
function itemTexts(it, out = [], depth = 0) {
  if (!it || typeof it !== 'object' || depth > 3) return out;
  for (const k of ['markdown', 'text', 'original_text', 'title', 'prompt', 'query']) {
    const v = str(it[k]).trim();
    if (v) out.push(v);
  }
  for (const child of asList(it.items)) itemTexts(child, out, depth + 1);
  return out;
}

const lineKey = (l) => l.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '').replace(/[*_`]/g, '').trim().toLowerCase();

/**
 * The answer markdown without the text of the app's control items, removed
 * line by line (list markers and emphasis aside) and only from the block the
 * app renders after the answer. Review (issue 4): reading up from the end,
 * blank lines and the app's suggestion lines (left for cleanAppAnswerText)
 * are read past, a control line goes, and the first other line is the
 * answer's own and ends the block. So an answer line that reads like a
 * control ("1. **HubSpot**" beside a "HubSpot" button) or a sentence a card
 * repeats stays, and "Explore HubSpot" in a sentence stays.
 */
function withoutControlTexts(md, items) {
  const lineKeys = new Set();
  for (const it of items) {
    if (!isNonAnswerItem(it)) continue;
    // v3: product and ad items are not written into the result markdown (docs
    // sample); their titles can repeat answer text word for word, so nothing
    // is cut from the text for them (only their sources are not citations).
    if (/_(?:products?|ads?)$/i.test(str(it.type))) continue;
    // Cards and carousels can repeat a heading of the answer ("HubSpot"):
    // only their long or multi-line texts count.
    const card = /_(?:cards?|carousels?)$/i.test(str(it.type));
    for (const t of itemTexts(it)) {
      if (card && t.length < 40 && !t.includes('\n')) continue;
      for (const l of t.split('\n')) if (lineKey(l)) lineKeys.add(lineKey(l));
    }
  }
  if (lineKeys.size === 0) return md;
  const lines = md.split('\n');
  const drop = new Set();
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.trim()) continue;
    if (lineKeys.has(lineKey(l))) { drop.add(i); continue; }
    if (appAnswer.isSuggestionLine(l)) continue;
    break;
  }
  if (drop.size === 0) return md;
  const out = lines.filter((_, k) => !drop.has(k)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // Never the whole answer: a markdown made only of control text is kept.
  return /[\p{L}\p{N}]/u.test(out) ? out : md;
}

/** The answer text of a result: `markdown` (without the app's control items' text), else its text/table items' markdown in order. */
function answerMarkdownOf(result) {
  const md = str(result && result.markdown).trim();
  if (md) return withoutControlTexts(md, asList(result && result.items));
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

  // Bug report v3 (M1): the app's questionnaire and trailing suggestion
  // buttons are not the answer (they come inside the result markdown).
  const markdown = result ? appAnswer.cleanAppAnswerText(answerMarkdownOf(result)) : '';
  // v3 (M1): a product card ("Website and plans" · hubspot.com) is not a
  // citation unless the answer text links that page.
  const linkedInText = appAnswer.linkedUrls(markdown);

  // Sources: the answer's cited pages (top-level `sources`), then any page a
  // text block cites that the top list missed. Each URL once (tracking
  // parameters such as ?utm_source=chatgpt.com dropped), safe URLs only.
  const citations = [];
  const sources = [];
  const seen = new Set();
  const addSource = (s) => {
    if (!s || typeof s !== 'object') return;
    // Test report Dec 19 (C1): a Google redirect source is stored as its real page.
    const raw = unwrapGoogleRedirect(str(s.url).trim());
    if (!raw || !isSafe(raw)) return;
    const url = normalize(raw);
    if (!url || seen.has(url)) return;
    if (appAnswer.isProductCardSource({ url, title: s.title }, linkedInText)) return;
    seen.add(url);
    citations.push(url);
    if (sources.length < MAX_SOURCES) {
      let domain = raw === str(s.url).trim() ? str(s.domain).trim() : '';
      if (!domain) { try { domain = new URL(url).hostname; } catch { domain = ''; } }
      // v3 (M2): "https\://acequiz.ai" titles read without markdown escapes.
      sources.push({
        url,
        domain: domain.replace(/^www\./, '').slice(0, 200),
        title: appAnswer.unescapeMarkdown(str(s.title)).slice(0, 300) || null,
        snippet: appAnswer.unescapeMarkdown(str(s.snippet)).slice(0, MAX_SNIPPET) || null,
        sourceName: appAnswer.unescapeMarkdown(str(s.source_name)).slice(0, 120) || null,
        publicationDate: parseVendorDate(s.publication_date),
      });
    }
  };
  if (result) {
    for (const s of asList(result.sources)) addSource(s);
    // A suggestion or button item's sources are not the answer's (M3).
    for (const it of asList(result.items)) {
      if (isNonAnswerItem(it)) continue;
      for (const s of asList(it && it.sources)) addSource(s);
    }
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
  classifyCode,
  isAccountCode,
  DEFAULT_TIMEOUT_MS,
  LIVE_LIST_PRICE_USD,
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
