/**
 * publicToolsService — shared plumbing for the free marketing tools
 * (/api/public/tools/*): result caching, per-IP daily rate counters, the
 * global per-tool daily run cap, the per-tool kill switches and the
 * fee-aware daily budget kill-switch backed by AiCostLedger.
 *
 * Cost gates, in order (see publicToolsGuard middleware):
 *   1. cache hit  -> $0
 *   2. daily budget -> bounded worst case per day, tools degrade instead of erroring
 *   3. global per-tool run cap -> bounded worst case even when spend is under-booked
 *   4. IP daily cap -> bounded worst case per visitor
 *
 * Switches (pricing launch S3, all default ON, read per request):
 *   PUBLIC_TOOLS_ENABLED=off          every /api/public/tools route 404s
 *   PUBLIC_TOOL_<TOOL>=off            one tool answers 404 TOOL_PAUSED
 *                                     (TOOL_SWITCHES below)
 * In production, a paid-call tool also stays paused while Turnstile is not
 * configured (middleware/turnstile.js isTurnstileConfigured, contract K8).
 */
const crypto = require('crypto');
const PublicToolCache = require('../models/PublicToolCache');
const PublicToolUsage = require('../models/PublicToolUsage');
const AiCostLedger = require('../models/AiCostLedger');

/** All ledger rows written by public tools use this action prefix. */
const LEDGER_ACTION = 'public_tool';

const OFF_VALUES = new Set(['off', 'false', '0', 'no']);
const ON_VALUES = new Set(['on', 'true', '1', 'yes']);

/** Env switch: unset (or junk) means the default. */
function envSwitch(name, defaultOn = true, env = process.env) {
  const raw = String(env[name] ?? '').trim().toLowerCase();
  if (OFF_VALUES.has(raw)) return false;
  if (ON_VALUES.has(raw)) return true;
  return defaultOn;
}

/** Master switch for every /api/public/tools route. Default ON. */
function toolsEnabled(env = process.env) {
  return envSwitch('PUBLIC_TOOLS_ENABLED', true, env);
}

/**
 * Public tools as the pages know them. Every paid-call tool runs on one of
 * three endpoints (`endpoint`, also the guard's toolId for caps and cache).
 * The visibility endpoint serves three pages, one engine each.
 * `defaultOn: false` = no public page offers it (Gemini visibility is the
 * most expensive check and has no tool page), so it is off unless set on.
 */
const TOOL_SWITCHES = Object.freeze({
  'claude-visibility-checker': { endpoint: 'visibility-check', engine: 'claude', env: 'PUBLIC_TOOL_CLAUDE_VISIBILITY', defaultOn: true },
  'am-i-cited-by-chatgpt': { endpoint: 'visibility-check', engine: 'chatgpt', env: 'PUBLIC_TOOL_CHATGPT_CITATIONS', defaultOn: true },
  'perplexity-citation-checker': { endpoint: 'visibility-check', engine: 'perplexity', env: 'PUBLIC_TOOL_PERPLEXITY_CITATIONS', defaultOn: true },
  'gemini-visibility': { endpoint: 'visibility-check', engine: 'gemini', env: 'PUBLIC_TOOL_GEMINI_VISIBILITY', defaultOn: false },
  'content-brief-generator': { endpoint: 'content-brief', env: 'PUBLIC_TOOL_CONTENT_BRIEF', defaultOn: true },
  'ai-share-of-voice': { endpoint: 'share-of-voice', env: 'PUBLIC_TOOL_SHARE_OF_VOICE', defaultOn: true },
});

/** The page tool for an endpoint request (visibility-check picks by engine). */
function toolForRequest(endpoint, body) {
  for (const [id, t] of Object.entries(TOOL_SWITCHES)) {
    if (t.endpoint !== endpoint) continue;
    if (t.engine && (!body || body.engine !== t.engine)) continue;
    return id;
  }
  return null;
}

function _isProduction(env) {
  return env.NODE_ENV === 'production';
}

/**
 * Is one page tool available right now (switches and Turnstile only; the
 * budget and the caps are checked per request)?
 * @returns {{ available: boolean, reason: null|'off'|'turnstile' }}
 */
function toolAvailability(toolId, { env = process.env, turnstileConfigured } = {}) {
  const t = TOOL_SWITCHES[toolId];
  if (!t) return { available: false, reason: 'off' };
  if (!toolsEnabled(env) || !envSwitch(t.env, t.defaultOn, env)) return { available: false, reason: 'off' };
  // P17 / K8: the paid-call tools fail closed in production without Turnstile.
  const configured = typeof turnstileConfigured === 'boolean'
    ? turnstileConfigured
    : require('../middleware/turnstile').isTurnstileConfigured();
  if (_isProduction(env) && !configured) return { available: false, reason: 'turnstile' };
  return { available: true, reason: null };
}

/** Normalize free-text input into a stable cache key. */
function cacheKeyFor(toolId, input) {
  const normalized = JSON.stringify(input, Object.keys(input).sort())
    .toLowerCase()
    .trim();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  return `${toolId}:v1:${hash}`;
}

async function getCached(toolId, input) {
  const row = await PublicToolCache.findOne({
    cacheKey: cacheKeyFor(toolId, input),
    expiresAt: { $gt: new Date() },
  }).lean();
  return row ? row.payload : null;
}

/** Mongo upserts can race (E11000) when two identical first-requests land
 *  concurrently — retry once; the second attempt matches the winner's row. */
async function retryOnDuplicate(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && err.code === 11000) return fn();
    throw err;
  }
}

async function setCached(toolId, input, payload, ttlSeconds) {
  const cacheKey = cacheKeyFor(toolId, input);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await retryOnDuplicate(() =>
    PublicToolCache.updateOne(
      { cacheKey },
      { $set: { toolId, payload, expiresAt } },
      { upsert: true }
    )
  );
}

const utcDay = () => new Date().toISOString().slice(0, 10);

async function _increment(key) {
  return retryOnDuplicate(() =>
    PublicToolUsage.findOneAndUpdate(
      { key },
      {
        $inc: { count: 1 },
        $setOnInsert: { expiresAt: new Date(Date.now() + 48 * 3600 * 1000) },
      },
      { upsert: true, new: true }
    ).lean()
  );
}

/**
 * Atomically increment the caller's daily counter for a tool.
 * Returns { allowed, remaining }. Counter rows self-expire after 48h.
 */
async function consumeRateLimit(ip, toolId, maxPerDay) {
  const row = await _increment(`${ip}:${toolId}:${utcDay()}`);
  const allowed = row.count <= maxPerDay;
  return { allowed, remaining: Math.max(0, maxPerDay - row.count) };
}

/** Give back one consumed check — used when the tool itself failed (all
 *  engine calls errored), so provider outages don't burn visitors' allowance.
 *  Only the VISITOR's check: the global run counter stays a hard count of
 *  runs that reached a vendor. A failed run may still be billed (a request
 *  that timed out on our side, retries) while the ledger books nothing for
 *  it, and the global cap is the bound that holds when spend is under-booked
 *  (review fix M2). */
async function refundRateLimit(ip, toolId) {
  await PublicToolUsage.updateOne({ key: `${ip}:${toolId}:${utcDay()}`, count: { $gt: 0 } }, { $inc: { count: -1 } });
}

/* ── Global per-tool daily run cap (pricing launch S3) ─────────────────── */

const DEFAULT_MAX_RUNS_PER_DAY = 300;

/** `global:<toolId>:<day>`: a row in PublicToolUsage, no schema change. */
function globalKey(toolId, day = utcDay()) {
  return `global:${toolId}:${day}`;
}

/**
 * Runs per endpoint per UTC day, across every visitor. PUBLIC_TOOLS_MAX_RUNS_PER_DAY
 * sets all endpoints; PUBLIC_TOOL_MAX_RUNS_<ENDPOINT> (e.g.
 * PUBLIC_TOOL_MAX_RUNS_SHARE_OF_VOICE) overrides one. Default 300.
 */
function maxRunsPerDay(toolId, env = process.env) {
  const one = Number(env[`PUBLIC_TOOL_MAX_RUNS_${String(toolId).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`]);
  if (Number.isFinite(one) && one >= 0) return Math.floor(one);
  const all = Number(env.PUBLIC_TOOLS_MAX_RUNS_PER_DAY);
  if (Number.isFinite(all) && all >= 0) return Math.floor(all);
  return DEFAULT_MAX_RUNS_PER_DAY;
}

async function globalRunsToday(toolId) {
  const row = await PublicToolUsage.findOne({ key: globalKey(toolId) }).select('count').lean();
  return row ? row.count : 0;
}

/** Read-only check before anything is metered. */
async function globalCapReached(toolId) {
  return (await globalRunsToday(toolId)) >= maxRunsPerDay(toolId);
}

/**
 * Take one global run. Returns false (and gives the run back) when a race
 * pushed the counter over the cap after the read-only check.
 */
async function consumeGlobalRun(toolId) {
  const cap = maxRunsPerDay(toolId);
  const row = await _increment(globalKey(toolId));
  if (row.count <= cap) return true;
  await PublicToolUsage.updateOne({ key: globalKey(toolId), count: { $gt: 0 } }, { $inc: { count: -1 } });
  _logTrip(`cap:${toolId}`, `[public-tools] daily run cap reached for ${toolId} (${cap} runs)`);
  return false;
}

const _tripLogged = new Set();
/** One log line per trip kind per UTC day (Railway logs are the alert for now). */
function _logTrip(kind, line) {
  const k = `${kind}:${utcDay()}`;
  if (_tripLogged.has(k)) return;
  _tripLogged.add(k);
  if (_tripLogged.size > 100) _tripLogged.clear();
  console.warn(line);
}

/* ── Fee-aware daily budget (pricing launch S3) ────────────────────────── */

// LEDGER-FEES: until the ledger lane's fee fields land (K7: costLedgerService
// records `fees` and AiCostLedger gains `feeUsd` / `pricing`), a tracker
// search row books TOKENS only and misses the per-request vendor fee, so the
// budget saw about 20% of a Share of Voice run and about 2% of a Gemini check.
// The budget therefore adds an ESTIMATED fee per search row that carries no
// fee fields. Rows written after the ledger lane ships carry `feeUsd` (schema
// default 0) or `pricing`, and get no estimate, so nothing is counted twice.
// Integrator: once K7 is merged and every public_tool row carries fees, this
// table and its use in budgetSpentTodayUsd can be deleted (or moved to
// config/vendorFees.js). Values mirror the ledger map (px/understand/ledger.md
// section 3.1): ChatGPT web_search $0.010 + the fixed 8,000-token block at
// $0.40/M input; Gemini grounding list price; Claude web_search; Perplexity
// request fee.
const ESTIMATED_SEARCH_FEE_USD = Object.freeze({
  chatgpt: 0.0132,
  gemini: 0.035,
  claude: 0.01,
  perplexity: 0.005,
});

/**
 * Add estimated per-request fees to grouped ledger totals.
 * groups: [{ engine, step, feeBooked, total, rows }]
 */
function feeAwareTotal(groups) {
  let usd = 0;
  for (const g of groups || []) {
    usd += Number(g.total) || 0;
    if (g.step === 'search' && !g.feeBooked) {
      usd += (Number(g.rows) || 0) * (ESTIMATED_SEARCH_FEE_USD[g.engine] || 0);
    }
  }
  return usd;
}

/** USD spent by public tools since UTC midnight (AiCostLedger + estimated fees). */
async function budgetSpentTodayUsd() {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const rows = await AiCostLedger.aggregate([
    { $match: { action: LEDGER_ACTION, createdAt: { $gte: startOfDay } } },
    {
      $group: {
        _id: {
          engine: '$metadata.engine',
          step: '$metadata.step',
          feeBooked: {
            $or: [
              { $ne: [{ $type: '$feeUsd' }, 'missing'] },
              { $ne: [{ $type: '$pricing' }, 'missing'] },
            ],
          },
        },
        total: { $sum: '$costUsd' },
        rows: { $sum: 1 },
      },
    },
  ]);
  return feeAwareTotal(rows.map((r) => ({ ...r._id, total: r.total, rows: r.rows })));
}

function dailyBudgetUsd() {
  const raw = Number(process.env.PUBLIC_TOOLS_DAILY_BUDGET_USD);
  return Number.isFinite(raw) && raw > 0 ? raw : 10; // default $10/day
}

/** True when today's public-tool spend has hit the cap.
 *  Memoized for 60s — this runs on every guarded request AND the public
 *  /status endpoint, and the ledger aggregate doesn't need to be real-time. */
let budgetMemo = { at: 0, value: false };
async function budgetExhausted() {
  const now = Date.now();
  if (now - budgetMemo.at < 60_000) return budgetMemo.value;
  const spent = await budgetSpentTodayUsd();
  budgetMemo = { at: now, value: spent >= dailyBudgetUsd() };
  if (budgetMemo.value) {
    _logTrip('budget', `[public-tools] daily budget reached: $${spent.toFixed(3)} of $${dailyBudgetUsd()}`);
  }
  return budgetMemo.value;
}

/** Test hook. */
function _resetMemo() {
  budgetMemo = { at: 0, value: false };
  _tripLogged.clear();
}

module.exports = {
  LEDGER_ACTION,
  TOOL_SWITCHES,
  ESTIMATED_SEARCH_FEE_USD,
  DEFAULT_MAX_RUNS_PER_DAY,
  envSwitch,
  toolsEnabled,
  toolForRequest,
  toolAvailability,
  cacheKeyFor,
  getCached,
  setCached,
  consumeRateLimit,
  refundRateLimit,
  globalKey,
  maxRunsPerDay,
  globalRunsToday,
  globalCapReached,
  consumeGlobalRun,
  feeAwareTotal,
  budgetSpentTodayUsd,
  dailyBudgetUsd,
  budgetExhausted,
  _resetMemo,
};
