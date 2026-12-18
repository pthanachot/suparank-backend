'use strict';

/**
 * Platform-wide daily budget for AI Tracker API fallback calls (Tracker 2.0,
 * SPEC T4, plan section 4.1, decision D10).
 *
 * ChatGPT and Gemini are read from the apps through the DataForSEO LLM Scraper
 * ($0.004 an answer). When the scraper fails, the engine's own API answers
 * instead, at 3 to 9 times the price. If DataForSEO is down for a day, every
 * ChatGPT and Gemini answer would go to the APIs, so the fallback is capped
 * per UTC day across the whole platform:
 *
 *   TRACKER_API_FALLBACK_DAILY_CAP   calls per UTC day (default 500; 0 = no
 *                                    fallback calls: searchPlatform then treats
 *                                    the fallback as off and opens no alert)
 *
 * Over the cap the engine result is an error for that prompt (not billed),
 * and an ops alert opens once. Whether that engine stays due for the prompt
 * needs the cadence lane's per-engine state; until then the prompt-level rule
 * applies (the prompt advances when another engine answered).
 *
 * Counted in Mongo (one tiny document per day, `_id` = the day, so the unique
 * key makes the conditional upsert safe across replicas) when the database is
 * connected; in process memory otherwise (tests, scripts, a database blip).
 */

const mongoose = require('mongoose');

const DEFAULT_CAP = 500;
const COLLECTION = 'trackerfallbackbudgets';

const memory = new Map(); // day -> count

function dailyCap() {
  const raw = process.env.TRACKER_API_FALLBACK_DAILY_CAP;
  if (raw == null || String(raw).trim() === '') return DEFAULT_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_CAP;
}

function dayKey(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

function connected() {
  return mongoose.connection && mongoose.connection.readyState === 1 && !!mongoose.connection.db;
}

function takeFromMemory(day, cap) {
  const used = memory.get(day) || 0;
  if (used >= cap) return { ok: false, used, cap, store: 'memory' };
  memory.set(day, used + 1);
  // Keep the map small: only today and yesterday matter.
  if (memory.size > 3) for (const k of [...memory.keys()].sort().slice(0, memory.size - 2)) memory.delete(k);
  return { ok: true, used: used + 1, cap, store: 'memory' };
}

/**
 * Take one fallback call from today's budget. Resolves
 * { ok, used, cap, store: 'mongo'|'memory' }. Never throws: a database error
 * falls back to the in-memory count.
 */
async function take(engine = '', { now = new Date() } = {}) {
  const cap = dailyCap();
  const day = dayKey(now);
  if (cap <= 0) return { ok: false, used: 0, cap, store: 'none' };
  if (!connected()) return takeFromMemory(day, cap);
  const col = mongoose.connection.db.collection(COLLECTION);
  const inc = { count: 1, ...(engine && { [`byEngine.${String(engine).replace(/[^a-z_]/gi, '')}`]: 1 }) };
  const bump = (upsert) => col.findOneAndUpdate(
    { _id: day, count: { $lt: cap } },
    { $inc: inc, $setOnInsert: { createdAt: new Date(now) } },
    { upsert, returnDocument: 'after' },
  );
  try {
    let res;
    try {
      res = await bump(true);
    } catch (e) {
      // The day's document exists and is at the cap (the filter missed, the
      // upsert hit the unique _id), or two replicas created it at once.
      if (!(e && e.code === 11000)) throw e;
      res = await bump(false);
    }
    const doc = res && Object.prototype.hasOwnProperty.call(res, 'value') && !('_id' in res) ? res.value : res;
    if (!doc) return { ok: false, used: cap, cap, store: 'mongo' };
    return { ok: true, used: doc.count, cap, store: 'mongo' };
  } catch (e) {
    console.warn(`[ai-tracker] fallback budget: database count failed, counting in memory: ${e && e.message}`);
    return takeFromMemory(day, cap);
  }
}

/** Today's count (admin/tests). */
async function usedToday({ now = new Date() } = {}) {
  const day = dayKey(now);
  if (!connected()) return memory.get(day) || 0;
  try {
    const doc = await mongoose.connection.db.collection(COLLECTION).findOne({ _id: day });
    return (doc && doc.count) || 0;
  } catch {
    return memory.get(day) || 0;
  }
}

function resetMemory() {
  memory.clear();
}

module.exports = { take, usedToday, dailyCap, dayKey, DEFAULT_CAP, COLLECTION, __test: { resetMemory } };
