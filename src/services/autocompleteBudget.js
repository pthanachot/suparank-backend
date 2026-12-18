'use strict';

/**
 * Security review: ghost-text autocomplete is default-on (S5) and charges no
 * credits on any plan. Its only limit was 100 calls a minute per user, so a
 * scripted account could use it as a free LLM endpoint (about 144,000 calls a
 * day). This is a per-user DAILY cap: past it, the route answers "no
 * suggestion" until the next UTC day.
 *
 * AUTOCOMPLETE_DAILY_CAP (default 2,000; 0 = no ghost text). The counter is
 * a PublicToolUsage row (`autocomplete:<userId>:<UTC day>`, TTL 48 h), the
 * same Mongo-backed daily counter the free tools use, so it holds across
 * instances and restarts. Fails OPEN on a counter error (a soft feature).
 */

const mongoose = require('mongoose');

const DEFAULT_DAILY_CAP = 2000;

function dailyCap(env = process.env) {
  const raw = env.AUTOCOMPLETE_DAILY_CAP;
  if (raw == null || String(raw).trim() === '') return DEFAULT_DAILY_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_DAILY_CAP;
}

function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function keyFor(userId, now = new Date()) {
  return `autocomplete:${String(userId)}:${utcDay(now)}`;
}

/**
 * Take one autocomplete call from the user's daily budget.
 * @returns {Promise<boolean>} true when the call may run.
 */
async function consume(userId, { now = new Date(), env = process.env } = {}) {
  const cap = dailyCap(env);
  if (cap === 0) return false;
  if (!userId) return true;
  if (mongoose.connection.readyState !== 1) return true;
  try {
    const PublicToolUsage = require('../models/PublicToolUsage');
    const row = await PublicToolUsage.findOneAndUpdate(
      { key: keyFor(userId, now) },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + 48 * 3600 * 1000) } },
      { upsert: true, new: true },
    ).lean();
    return !row || row.count <= cap;
  } catch (err) {
    if (err && err.code === 11000) return true; // a racing first call created the row
    console.warn('[autocomplete] daily budget check failed (allowed):', err && err.message);
    return true;
  }
}

module.exports = { consume, dailyCap, keyFor, DEFAULT_DAILY_CAP };
