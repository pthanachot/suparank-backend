'use strict';

/**
 * How often each account used each action, counted in memory and written in
 * one bulk every 15 seconds (FeatureDaily).
 *
 * add() is called after every answered request, so it does no lookup and no
 * waiting. Organization and plan are added when the counters are written.
 * Nothing in here knows an address, a user agent or a visitor id.
 */
const mongoose = require('mongoose');
const FeatureDaily = require('../../models/FeatureDaily');
const { people, plansOf } = require('./personInfo');
const { isForgotten } = require('./forgotten');
const { todayOf } = require('./dates');

const MAX_KEYS = 20000;
const CHUNK = 1000;
const RESULTS = ['ok', 'lim', 'err'];

/** Upper ends of the time buckets h0 to h6 in milliseconds. h7 is everything longer. */
const BUCKETS = Object.freeze([100, 300, 1000, 3000, 10000, 30000, 120000]);

let counts = new Map();
let writing = null; // the promise of the write that runs now
let lost = 0;

function bucketOf(ms) {
  for (let i = 0; i < BUCKETS.length; i++) if (ms < BUCKETS[i]) return i;
  return BUCKETS.length;
}

function entry(u, o, f, a, now) {
  const d = todayOf(now);
  const key = `${u}|${o}|${f}|${a}|${d}`;
  let e = counts.get(key);
  if (e) return e;
  if (counts.size >= MAX_KEYS) {
    flush();
    // The write before this one still runs, or the database is away.
    if (counts.size >= MAX_KEYS) { lost += 1; return null; }
  }
  e = { u, o, f, a, d, ok: 0, lim: 0, err: 0, h: null, ft: now, fl: 0 };
  counts.set(key, e);
  return e;
}

/**
 * @param {string} u       user id, or '' when signed out
 * @param {string} o       organization id, or '' (then the person's own is used)
 * @param {string} f       feature key
 * @param {string} a       action key
 * @param {'ok'|'lim'|'err'} result
 * @param {number} ms      time taken
 */
function add(u, o, f, a, result, ms, now = Date.now()) {
  const e = entry(u, o, f, a, now);
  if (!e) return;
  e[result] += 1;
  if (!e.h) e.h = [0, 0, 0, 0, 0, 0, 0, 0];
  e.h[bucketOf(ms)] += 1;
  if (result === 'lim' && !e.fl) e.fl = now;
}

/** A person with consent opened a page of this feature. */
function addOpened(u, f, times, now) {
  const e = entry(u, '', f, '*', now);
  if (!e) return;
  e.ok += times;
  if (now < e.ft) e.ft = now;
}

const oid = (id) => (id ? new mongoose.Types.ObjectId(id) : null);
const ID = /^[0-9a-f]{24}$/i;
const idOrNone = (id) => !id || ID.test(id);

/**
 * Unordered, in parts. When two processes make the same row at the same moment
 * one of them gets "duplicate key": the row is there now, so the same counts
 * are sent once more. Only those: the others are written, and $inc adds up.
 */
async function send(ops) {
  const col = FeatureDaily.collection;
  for (let i = 0; i < ops.length; i += CHUNK) {
    const part = ops.slice(i, i + CHUNK);
    try {
      await col.bulkWrite(part, { ordered: false });
    } catch (err) {
      const errors = [].concat(err.writeErrors || []);
      if (!errors.length || errors.some((e) => e.code !== 11000)) throw err;
      await col.bulkWrite(errors.map((e) => part[e.index]), { ordered: false });
    }
  }
}

async function write(batch) {
  // One wrong id must not take the counts of everybody else with it.
  const entries = [...batch.values()].filter((e) => idOrNone(e.u) && idOrNone(e.o));
  const who = await people(entries.map((e) => e.u));
  const rows = [];
  for (const e of entries) {
    const person = e.u ? who.get(e.u) : null;
    if (person?.skip) continue;
    const o = e.o || person?.org || null;
    if (isForgotten(e.u) || isForgotten(o)) continue;
    rows.push([e, o]);
  }
  const plans = await plansOf(rows.map(([, o]) => o));
  const ops = rows.map(([e, o]) => {
    const inc = {};
    for (const r of RESULTS) if (e[r]) inc[r] = e[r];
    if (e.h) e.h.forEach((n, i) => { if (n) inc[`h${i}`] = n; });
    return {
      updateOne: {
        filter: { d: e.d, o: oid(o), u: oid(e.u), f: e.f, a: e.a },
        update: {
          $inc: inc,
          $min: { ft: new Date(e.ft), ...(e.fl ? { fl: new Date(e.fl) } : {}) },
          ...(e.u ? { $set: { pl: plans.get(o) || 'free' } } : {}),
        },
        upsert: true,
      },
    };
  });
  await send(ops);
  return ops.length;
}

/** Writes what is in memory. Never throws. A second call waits for the first. */
function flush() {
  if (writing) return writing;
  if (!counts.size || mongoose.connection.readyState !== 1) return Promise.resolve(0);
  const batch = counts;
  counts = new Map();
  if (lost) { console.warn(`[insights] feature counters were full: ${lost} counts left out`); lost = 0; }
  writing = write(batch)
    .catch((err) => { console.error('[insights] feature counters not written:', err.message); return 0; })
    .finally(() => { writing = null; });
  return writing;
}

/** Everything that is in memory now is written when this ends. For the shutdown and for tests. */
async function drain() {
  await writing;
  return flush();
}

/** Takes deleted accounts and organizations out, also out of a write that runs now. */
async function drop({ userId, orgIds = [] }) {
  const orgs = new Set(orgIds.map(String));
  for (const [key, e] of counts) if (e.u === String(userId) || orgs.has(e.o)) counts.delete(key);
  await writing;
}

/** Test seams. */
const _size = () => counts.size;
const _peek = () => [...counts.values()];
function _reset() { counts = new Map(); lost = 0; }

module.exports = { add, addOpened, flush, drain, drop, BUCKETS, MAX_KEYS, _size, _peek, _reset };
