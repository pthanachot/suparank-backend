'use strict';

/**
 * AI Audits: ask every question to every engine (aud/SPEC.md D6).
 *
 * One vendor call per cell and one retry of the failed ones when time is
 * left. No fallback chain per cell: an answer of another model under the
 * name ChatGPT would not be a receipt. A cell that gave nothing is an
 * 'error' and is left out of every count, never read as "not named".
 */

const scanEngine = require('../aiTrackerScanEngine');
const { citationsOf, marketFor } = require('../aiSearchClusters/evidence');
const config = require('./config');
const { toPlainText } = require('./text');
const { siteOf } = require('./names');

/** A call with less time than this would only waste money. */
const MIN_CALL_MS = 10 * 1000;
const MIN_RETRY_MS = 30 * 1000;
const STOP_CHECK_MS = 500;

const LOG = '[visibility-audit]';

const cellKey = (questionId, engineId) => `${questionId}_${engineId}`;

const engineRow = (e) => config.ENGINES.find((row) => row.id === (e && e.id ? e.id : e));

/** Who is asked what: every engine its first `questions` questions. In question order, then engine order. */
function planCells({ questions, engines } = {}) {
  const rows = (engines || []).map(engineRow).filter(Boolean);
  const cells = [];
  (questions || []).forEach((q, i) => {
    for (const e of config.ENGINES) {
      if (rows.includes(e) && i < e.questions) cells.push({ key: cellKey(q.id, e.id), questionId: q.id, engine: e.id, question: q });
    }
  });
  return cells;
}

/**
 * The order of the calls: one Perplexity answer first, because it is the
 * quickest and the visitor is watching, then the slow apps, so that no slow
 * call is left for the end.
 */
function callOrder(cells) {
  const first = cells.find((c) => c.engine === 'perplexity');
  const rank = { chatgpt: 0, gemini: 0, ai_overview: 1, claude: 2, perplexity: 3 };
  const rest = cells.filter((c) => c !== first).sort((a, b) => rank[a.engine] - rank[b.engine]);
  return first ? [first, ...rest] : rest;
}

const CALLS = {
  chatgpt: (q, ctx, market) => scanEngine.searchChatGPTScraper(q, ctx, { market }),
  gemini: (q, ctx, market) => scanEngine.searchGeminiScraper(q, ctx, { market }),
  ai_overview: (q, ctx, market) => scanEngine.searchGoogleAiOverview(q, ctx, { market }),
  perplexity: (q, ctx) => scanEngine.searchPerplexity(q, ctx),
  claude: (q, ctx) => scanEngine.searchClaude(q, ctx),
};
/** Engines searchPlatform can also ask over the paid API. */
const HAS_API = new Set(['chatgpt', 'gemini']);

/** At most `size` calls at once. take() gives a release function, or null when `until` comes first. */
function makeSlots(size) {
  let busy = 0;
  const queue = [];
  const release = () => {
    busy -= 1;
    const next = queue.shift();
    if (next) next();
  };
  const once = () => {
    let done = false;
    return () => { if (!done) { done = true; release(); } };
  };
  return {
    take(until) {
      if (busy < size) {
        busy += 1;
        return Promise.resolve(once());
      }
      return new Promise((resolve) => {
        let waiting = true;
        const go = () => {
          if (!waiting) return;
          waiting = false;
          busy += 1;
          resolve(once());
        };
        queue.push(go);
        until.then(() => {
          if (!waiting) return;
          waiting = false;
          queue.splice(queue.indexOf(go), 1);
          resolve(null);
        });
      });
    },
  };
}

/** An engine result as the stored answer, or null when it holds no answer at all. */
function toAnswer(result, cell, host) {
  const base = {
    from: result && (result.source === 'app' || result.source === 'api') ? result.source : engineRow(cell.engine).from,
    provider: (result && typeof result.provider === 'string' && result.provider.slice(0, 40)) || null,
    askedAt: isoOr(result && result.answeredAt),
  };
  if (result && result.noAnswer === true) return { status: 'no_answer', text: '', links: [], citations: [], ...base };
  const { text, links } = toPlainText(result && result.answer);
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  const { citations } = citationsOf(result, siteOf(host));
  return { status: 'ok', text, links, citations: citations.map(({ url, title }) => ({ url, title })), ...base };
}

function isoOr(value) {
  const t = value ? new Date(value) : new Date();
  return Number.isNaN(t.getTime()) ? new Date().toISOString() : t.toISOString();
}

const failed = (cell) => ({ status: 'error', text: '', links: [], citations: [], from: engineRow(cell.engine).from, provider: null, askedAt: new Date().toISOString() });

/**
 * @param {object} p
 * @param {{ id, text, promptId? }[]} p.questions
 * @param {(string|object)[]} p.engines ids or config.ENGINES rows
 * @param {object|null} p.market marketFor(countryCode)
 * @param {object} [p.saved] answers of an earlier attempt: only missing and failed cells are asked again
 * @param {string} [p.host] the prospect's host: its own citation is kept even past the tenth place
 * @param {(key, value) => any} [p.onAnswer] each final cell, once. Never called after a stop
 * @param {number|Date} [p.deadlineAt] everything ends by then
 * @param {() => boolean} [p.isStopped]
 * @returns {Promise<{ answers: object }>} never throws
 */
async function askAll({
  questions, engines, market = null, saved, ctx = {}, host = '', onAnswer = () => {}, deadlineAt, isStopped = () => false, deps = {},
} = {}) {
  const calls = deps.calls || CALLS;
  const askApi = deps.searchPlatform || ((engine, q, c, m) => scanEngine.searchPlatform(engine, q, c, { market: m }));
  const { callMs = config.callTimeoutMs(), minCallMs = MIN_CALL_MS } = deps;
  const end = deadlineAt ? Number(deadlineAt) : Date.now() + config.askBudgetMs();
  const left = () => end - Date.now();

  const cells = planCells({ questions, engines });
  const answers = {};
  const todo = [];
  for (const cell of cells) {
    const old = saved && saved[cell.key];
    if (old && (old.status === 'ok' || old.status === 'no_answer')) answers[cell.key] = old;
    else todo.push(cell);
  }

  let over = false;
  let endAll;
  const finished = new Promise((resolve) => { endAll = resolve; });
  const finish = () => { over = true; endAll(); };
  const stopped = () => {
    if (!over && isStopped()) finish();
    return over;
  };
  const watch = setInterval(stopped, STOP_CHECK_MS);
  const lastTimer = setTimeout(finish, Math.max(0, left()));
  const slots = makeSlots(config.callSlots());

  const report = async (cell, value) => {
    answers[cell.key] = value;
    try {
      await onAnswer(cell.key, value);
    } catch (err) {
      console.warn(`${LOG} an answer could not be saved:`, (err && (err.code || err.name)) || 'error');
    }
  };

  /** One call. { value } when it answered, { retry } when it did not, null when the time is over. */
  const ask = async (cell, call) => {
    const release = await slots.take(finished);
    if (!release) return null;
    if (stopped() || left() < minCallMs) {
      release();
      return null;
    }
    const callCtx = { ledgerAction: config.LEDGER_ACTION, ...ctx, promptId: cell.question.promptId, platform: cell.engine };
    const work = Promise.resolve().then(() => call(cell.question.text, callCtx, market));
    // The slot is free when the call really ends: a vendor call that timed
    // out here still runs (and is billed) in the background.
    work.then(release, release);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), Math.min(callMs, left()));
    });
    try {
      const result = await Promise.race([work, timeout, finished.then(() => null)]);
      if (over) return null;
      const value = toAnswer(result, cell, host);
      if (value) {
        await report(cell, value);
        return { value };
      }
      return { retry: true };
    } catch (err) {
      if (over) return null;
      console.warn(`${LOG} ${cell.engine} did not answer:`, (err && (err.code || err.status || err.name)) || 'error');
      return { retry: !(err && err.noRetry) };
    } finally {
      clearTimeout(timer);
    }
  };

  const works = (engine) => cells.some((c) => c.engine === engine && answers[c.key]);
  /** Ask again. An engine that gave nothing at all gets one test call first, so a dead one cannot hold the report up. */
  const again = async (engine, list, call) => {
    let rest = list;
    if (!works(engine) && list.length > 1) {
      const probe = await ask(list[0], call);
      if (!probe || !probe.value) return;
      rest = list.slice(1);
    }
    await Promise.all(rest.map((c) => ask(c, call)));
  };
  const openByEngine = (keep) => {
    const by = new Map();
    for (const c of todo) if (!answers[c.key] && keep(c)) by.set(c.engine, [...(by.get(c.engine) || []), c]);
    return [...by];
  };

  try {
    const canRetry = new Set();
    await Promise.all(callOrder(todo).map(async (cell) => {
      const r = await ask(cell, calls[cell.engine]);
      if (r && r.retry) canRetry.add(cell);
    }));
    if (canRetry.size && !stopped() && left() >= MIN_RETRY_MS) {
      await Promise.all(openByEngine((c) => canRetry.has(c)).map(([engine, list]) => again(engine, list, calls[engine])));
    }
    if (config.apiFallback() && !stopped() && left() >= MIN_RETRY_MS) {
      const silent = openByEngine((c) => HAS_API.has(c.engine)).filter(([engine]) => !works(engine));
      await Promise.all(silent.map(([engine, list]) => again(engine, list, (q, c, m) => askApi(engine, q, c, m))));
    }
    if (!isStopped()) for (const cell of todo) if (!answers[cell.key]) await report(cell, failed(cell));
  } finally {
    clearInterval(watch);
    clearTimeout(lastTimer);
    endAll();
  }
  return { answers };
}

module.exports = { askAll, planCells, cellKey, marketFor, callOrder, toAnswer };
