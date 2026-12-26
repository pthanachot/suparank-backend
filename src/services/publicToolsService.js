/**
 * publicToolsService: switches and daily counters of the free marketing tools
 * (/api/public/tools/*). The contact form, the newsletter signup and AI Audits
 * use consumeRateLimit for their own daily limits.
 *
 * The free tools never call a paid service: no AI model, no search results
 * provider, no analysis engine. Everything runs in the browser or in our own
 * page reader (services/publicFetch). tests/publicToolsNoPaidCalls.test.js
 * walks what the routes load and fails when that stops being true.
 *
 * Switches (default ON, read per request):
 *   PUBLIC_TOOLS_ENABLED=off   every /api/public/tools route 404s
 *   PUBLIC_TOOL_FETCH=off      the page checks (/pages, /status, /site,
 *                              /sitemap) answer 404 TOOL_PAUSED
 */
const crypto = require('crypto');
const { networkKey } = require('../utils/visitorKey');
const PublicToolUsage = require('../models/PublicToolUsage');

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

/** PUBLIC_TOOL_FETCH=off pauses the page checks. */
function fetchAvailable(env = process.env) {
  return toolsEnabled(env) && envSwitch('PUBLIC_TOOL_FETCH', true, env);
}

/* ── Daily counters (PublicToolUsage) ──────────────────────────────────── */

const utcDay = () => new Date().toISOString().slice(0, 10);

/** Only when no server secret is set (tests, a bare local run): then counters start again with the process. */
const processSecret = crypto.randomBytes(32).toString('hex');

/**
 * The name of one visitor's counter for one tool and day. The table must not
 * be a list of who used the tools when, so the address is in it only as a
 * keyed hash that changes every day.
 */
function counterKey(who, id, day) {
  const hash = crypto.createHmac('sha256', process.env.ACCESS_TOKEN_SECRET || processSecret).update(`public-tool-counter|${day}|${who}`).digest('hex');
  return `${hash}:${id}:${day}`;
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

async function _increment(key, amount = 1) {
  return retryOnDuplicate(() =>
    PublicToolUsage.findOneAndUpdate(
      { key },
      {
        $inc: { count: amount },
        $setOnInsert: { expiresAt: new Date(Date.now() + 48 * 3600 * 1000) },
      },
      { upsert: true, new: true }
    ).lean()
  );
}

/**
 * Atomically increment the caller's daily counter for `toolId` (a free-form
 * id: the contact form and the newsletter use it too).
 * Returns { allowed, remaining }. Counter rows self-expire after 48h.
 */
async function consumeRateLimit(ip, toolId, maxPerDay) {
  const row = await _increment(counterKey(ip, toolId, utcDay()));
  const allowed = row.count <= maxPerDay;
  return { allowed, remaining: Math.max(0, maxPerDay - row.count) };
}

/** Take back one use, when what it was counted for did not happen (AI Audits: a refused start, an email that never left). */
async function refundRateLimit(ip, toolId) {
  await _giveBack(counterKey(ip, toolId, utcDay()), 1);
}

/* ── Our own page fetcher (/pages, /status, /site, /sitemap) ───────────── */

const DEFAULT_FETCH_UNITS_PER_DAY = 1500;
// Measured 2026-12-26: a page of 200 KB costs about 45 ms of processor time and 16 KB of traffic per hop,
// so a full day is about 2.5 processor hours and 7 GB, well under a dollar at Railway's list prices.
const DEFAULT_FETCH_GLOBAL_UNITS_PER_DAY = 200_000;
const FETCH_ID = 'fetch';
const NETWORK_VISITORS = 4; // one IPv6 /48 may use as much as this many visitors
const LAST_UNITS = 100; // what a visitor may always use while there is room for everybody

function _cap(name, fallback, env) {
  const raw = String(env[name] ?? '').trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Fetch units (about one per URL) per visitor and for everybody, per UTC day. */
function fetchUnitCaps(env = process.env) {
  return {
    perIp: _cap('PUBLIC_FETCH_UNITS_PER_DAY', DEFAULT_FETCH_UNITS_PER_DAY, env),
    global: _cap('PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY', DEFAULT_FETCH_GLOBAL_UNITS_PER_DAY, env),
  };
}

const everybodyKey = (day) => `global:${FETCH_ID}:${day}`;

async function _giveBack(key, amount) {
  if (amount > 0) await PublicToolUsage.updateOne({ key, count: { $gte: amount } }, { $inc: { count: -amount } });
}

let capLoggedOn = '';
/** One log line per UTC day (the logs are the alert for now). */
function _logCap(day, cap) {
  if (capLoggedOn === day) return;
  capLoggedOn = day;
  console.warn(`[public-tools] daily page check cap reached (${cap} units)`);
}

/** The rows of one visitor: their own, and for IPv6 the one of the network around them. */
function visitorRows(visitor, day) {
  const network = networkKey(visitor);
  return { mine: counterKey(visitor, FETCH_ID, day), network: network && counterKey(network, FETCH_ID, day) };
}

/**
 * What one visitor may use today, when everybody together has used `used`. It
 * shrinks once half of the shared day is gone, so a few people who use all of
 * theirs cannot close the tools for the rest of the world.
 */
function visitorAllowance(used, { perIp, global }) {
  const room = global > 0 ? Math.max(0, 1 - used / global) : 0;
  return Math.max(Math.min(LAST_UNITS, perIp), Math.floor(perIp * Math.min(1, 2 * room)));
}

/**
 * Take `amount` fetch units from the visitor, their network and the global
 * day, all or nothing. Every counter moves with one atomic $inc, so parallel
 * calls cannot slip past a cap together. A call that costs nothing does not
 * touch the database, and its `remaining` is null.
 * @param {string} visitor from utils/visitorKey
 * @returns {Promise<{ allowed: boolean, reason: null|'visitor'|'global', remaining: number|null, day: string }>}
 */
async function consumeFetchUnits(visitor, amount) {
  const caps = fetchUnitCaps();
  const day = utcDay();
  if (!amount) return { allowed: true, reason: null, remaining: null, day };
  const { mine, network } = visitorRows(visitor, day);
  const taken = [];
  const take = async (key) => { const row = await _increment(key, amount); taken.push(key); return row.count; };
  let before = 0; // what the visitor had used before this call
  const refuse = async (reason, max) => {
    for (const key of taken) await _giveBack(key, amount);
    return { allowed: false, reason, remaining: Math.max(0, max - before), day };
  };
  const own = await take(mine);
  before = own - amount;
  if (own > caps.perIp) return refuse('visitor', caps.perIp);
  if (network && (await take(network)) > caps.perIp * NETWORK_VISITORS) return refuse('visitor', before);
  const all = await take(everybodyKey(day));
  if (all > caps.global) {
    _logCap(day, caps.global);
    return refuse('global', caps.perIp);
  }
  const allowance = visitorAllowance(all, caps);
  if (own > allowance) return refuse('visitor', allowance);
  return { allowed: true, reason: null, remaining: allowance - own, day };
}

/** Give units back for URLs that never left our server. `day`: the one they were taken on. */
async function refundFetchUnits(visitor, amount, day = utcDay()) {
  const { mine, network } = visitorRows(visitor, day);
  for (const key of [mine, network, everybodyKey(day)]) if (key) await _giveBack(key, amount);
}

/** Count units that are already used: a heavy answer costs more than its addresses. Never refuses. */
async function chargeFetchUnits(visitor, amount, day = utcDay()) {
  if (!(amount > 0)) return;
  const { mine, network } = visitorRows(visitor, day);
  for (const key of [mine, network, everybodyKey(day)]) if (key) await _increment(key, amount);
}

/** Read-only: is today's global room used up? */
async function fetchCapReached() {
  const row = await PublicToolUsage.findOne({ key: everybodyKey(utcDay()) }).select('count').lean();
  return (row ? row.count : 0) >= fetchUnitCaps().global;
}

module.exports = {
  envSwitch,
  toolsEnabled,
  fetchAvailable,
  consumeRateLimit,
  refundRateLimit,
  fetchUnitCaps,
  consumeFetchUnits,
  refundFetchUnits,
  chargeFetchUnits,
  fetchCapReached,
  visitorAllowance,
  counterKey,
  DEFAULT_FETCH_UNITS_PER_DAY,
  DEFAULT_FETCH_GLOBAL_UNITS_PER_DAY,
};
