'use strict';

/**
 * Pricing launch A3: keep the SEO engine's keyword-volume cache across engine
 * redeploys (decision D11: backend Mongo with engine sync, no infra change).
 *
 * Every 2 minutes (index.js cron), syncOnce:
 *   1. pulls the entries the engine fetched since this process's last pull
 *      (GET /api/volume-cache, paged by a (fetched_at, key) cursor kept as the
 *      engine's own strings, so no entry is split or skipped) and upserts them
 *      into KeywordVolume;
 *   2. pushes every live row back (POST /api/volume-cache, batches of 5,000)
 *      when the engine restarted (its boot_id changed) or holds fewer than half
 *      of the stored rows.
 * Every replica may run it: upserts and imports are idempotent, and the
 * engine keeps the newer of two entries.
 *
 * Kill switch: VOLUME_CACHE_SYNC=off. An engine without the route (404) or
 * without DataForSEO (503) makes the tick a no-op.
 */

const KeywordVolume = require('../models/KeywordVolume');
const { engineFetch } = require('./analysisEngine');

const PAGE = 5000;
const PUSH_BATCH = 5000;
const MAX_PAGES_PER_TICK = 40; // 200k entries: the engine's soft cap
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

const state = {
  bootId: null, // the engine boot this process last pushed to (null = never)
  cursor: null, // { since, after } of the last pulled entry (engine strings)
  running: false,
};

function enabled() {
  return String(process.env.VOLUME_CACHE_SYNC || '').trim().toLowerCase() !== 'off';
}

function rowOf(e) {
  const fetchedAt = new Date(e.fetched_at);
  if (!e || !e.key || !e.keyword || !Number.isFinite(fetchedAt.getTime())) return null;
  return {
    _id: String(e.key),
    locationCode: Number(e.location_code) || 0,
    languageCode: String(e.language_code || ''),
    keyword: String(e.keyword),
    searchVolume: Math.max(0, Number(e.search_volume) || 0),
    competition: String(e.competition || ''),
    cpc: Math.max(0, Number(e.cpc) || 0),
    difficulty: Math.max(0, Number(e.difficulty) || 0),
    fetchedAt,
    expiresAt: new Date(fetchedAt.getTime() + TTL_MS),
  };
}

function entryOf(row) {
  return {
    location_code: row.locationCode,
    language_code: row.languageCode,
    keyword: row.keyword,
    search_volume: row.searchVolume,
    competition: row.competition || '',
    cpc: row.cpc || 0,
    difficulty: row.difficulty || 0,
    fetched_at: new Date(row.fetchedAt).toISOString(),
  };
}

async function getPage(cursor) {
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (cursor) {
    q.set('since', cursor.since);
    q.set('after', cursor.after);
  }
  const res = await engineFetch(`/api/volume-cache?${q.toString()}`, { method: 'GET', timeoutMs: 30000 });
  if (!res.ok) return { status: res.status };
  return { status: 200, data: (await res.json()) || {} };
}

/** Pull new engine entries into Mongo. Returns { bootId, size, pulled } or null. */
async function pull() {
  let bootId = null;
  let size = 0;
  let pulled = 0;
  for (let i = 0; i < MAX_PAGES_PER_TICK; i++) {
    const page = await getPage(state.cursor);
    if (page.status !== 200) return i === 0 ? null : { bootId, size, pulled };
    const data = page.data;
    bootId = data.boot_id || bootId;
    size = Number(data.size) || 0;
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const ops = [];
    for (const e of entries) {
      const row = rowOf(e);
      if (!row) continue;
      const { _id, ...fields } = row;
      ops.push({ updateOne: { filter: { _id }, update: { $set: fields }, upsert: true } });
    }
    if (ops.length > 0) {
      await KeywordVolume.bulkWrite(ops, { ordered: false });
      pulled += ops.length;
    }
    const last = entries[entries.length - 1];
    if (last && last.fetched_at && last.key) state.cursor = { since: String(last.fetched_at), after: String(last.key) };
    if (!data.more) break;
  }
  return { bootId, size, pulled };
}

/** Push every live row to the engine. Returns the number of rows sent. */
async function pushAll(now = Date.now()) {
  let sent = 0;
  let lastId = null;
  for (;;) {
    const filter = { expiresAt: { $gt: new Date(now) }, ...(lastId ? { _id: { $gt: lastId } } : {}) };
    const rows = await KeywordVolume.find(filter).sort({ _id: 1 }).limit(PUSH_BATCH).lean();
    if (!rows || rows.length === 0) break;
    const res = await engineFetch('/api/volume-cache', { body: { entries: rows.map(entryOf) }, timeoutMs: 60000 });
    if (!res.ok) throw new Error(`engine volume-cache import returned ${res.status}`);
    sent += rows.length;
    lastId = rows[rows.length - 1]._id;
    if (rows.length < PUSH_BATCH) break;
  }
  return sent;
}

/**
 * One sync tick. Never throws. Returns what it did (for logs and tests):
 * { skipped } or { pulled, pushed, bootId }.
 */
async function syncOnce({ now = Date.now() } = {}) {
  if (!enabled()) return { skipped: 'off' };
  if (state.running) return { skipped: 'running' };
  state.running = true;
  try {
    const p = await pull();
    if (!p) return { skipped: 'engine has no volume cache route' };
    let pushed = 0;
    const stored = await KeywordVolume.estimatedDocumentCount();
    const restarted = p.bootId && p.bootId !== state.bootId;
    if (stored > 0 && (restarted || p.size < stored / 2)) {
      pushed = await pushAll(now);
      if (pushed > 0) console.log(`[volume-cache] pushed ${pushed} stored volumes to the engine (${restarted ? 'engine restarted' : 'engine cache low'})`);
    }
    if (p.bootId) state.bootId = p.bootId;
    if (p.pulled > 0) console.log(`[volume-cache] stored ${p.pulled} new engine volumes`);
    return { pulled: p.pulled, pushed, bootId: p.bootId };
  } catch (e) {
    console.warn('[volume-cache] sync failed:', e && e.message);
    return { skipped: 'error' };
  } finally {
    state.running = false;
  }
}

function __resetForTest() {
  state.bootId = null;
  state.cursor = null;
  state.running = false;
}

module.exports = { syncOnce, pull, pushAll, rowOf, entryOf, __resetForTest, _state: state };
