'use strict';

/**
 * What browsers told us (POST /api/track), kept in memory and written every 15
 * seconds: the raw rows (UsageEvent), then the row of the visitor and the row
 * of the account (JourneyProfile).
 */
const mongoose = require('mongoose');
const UsageEvent = require('../../models/UsageEvent');
const JourneyProfile = require('../../models/JourneyProfile');
const { channelOf } = require('../../config/trafficChannels');
const { pageFeature } = require('../../config/featureCatalog');
const trackingNotice = require('../../config/trackingNotice');
const { people } = require('./personInfo');
const { isForgotten } = require('./forgotten');
const { dayOf, addMonths } = require('./dates');
const counters = require('./featureCounters');
const journey = require('./journeyService');

const MAX_ROWS = 20000;
const MAX_ROWS_PER_DAY = 300000;
const CHUNK = 1000;
const PLAN_PAGES = new Set(['/pricing', '/settings/billing', '/settings/billing/plans']);
const INTEREST = new Set(['signup_click', 'tool_run']);

let batches = [];
let held = 0; // rows in `batches`
let writing = null;
let lost = 0; // events there was no room for since the last write
let written = { day: '', rows: 0 };

/**
 * @param {{ v: string, s: string, w: string, u: string|null, o: object|null, at: number,
 *           e: Array<{ k, t, p, i, n?, q?, x?, y? }> }} batch  already checked (trackController)
 */
function push(batch) {
  const room = MAX_ROWS - held;
  if (batch.e.length > room) {
    lost += batch.e.length - Math.max(0, room);
    if (room <= 0) return;
    batch.e = batch.e.slice(0, room);
  }
  batches.push(batch);
  held += batch.e.length;
}

const earlier = (a, b) => (a && a <= b ? a : b);

/** Everything the batches of one visitor say about the first three steps. */
function gather(list) {
  const visitors = new Map();
  for (const b of list) {
    let r = visitors.get(b.v);
    if (!r) visitors.set(b.v, r = { last: 0, first: null, firstAt: Infinity, dv: b.w });
    for (const e of b.e) {
      if (e.t > r.last) r.last = e.t;
      if (e.k === 'pv') r.s1 = earlier(r.s1, e.t);
      if ((e.k === 'pv' && e.p === '/pricing') || (e.k === 'ev' && INTEREST.has(e.n))) r.s2 = earlier(r.s2, e.t);
      if (e.k === 'ev' && e.n === 'signup_start') r.s3 = earlier(r.s3, e.t);
      if (e.k === 'ev' && e.n === 'tool_run' && e.p.startsWith('/tools/') && (!r.toolAt || e.t < r.toolAt)) {
        r.toolAt = e.t;
        r.tool = e.p.slice('/tools/'.length);
      }
    }
    if (b.o && b.at < r.firstAt) { r.first = b.o; r.firstAt = b.at; r.dv = b.w; }
  }
  return visitors;
}

/** First touch as it is stored. Without `o` we do not know where the visitor came from. */
function firstTouch(o) {
  if (!o) return {};
  const out = { ch: channelOf(o) };
  for (const key of ['us', 'um', 'uc', 'rh', 'lp']) if (o[key]) out[key] = o[key];
  return out;
}

function visitorOps(visitors, upsert) {
  const ops = [];
  for (const [v, r] of visitors) {
    const min = {};
    for (const s of ['s1', 's2', 's3']) if (r[s]) min[s] = new Date(r[s]);
    ops.push({
      updateOne: {
        filter: { k: 'v', v },
        update: {
          ...(Object.keys(min).length ? { $min: min } : {}),
          $max: { la: dayOf(r.last), ex: addMonths(r.last, JourneyProfile.VISITOR_MONTHS) },
          $setOnInsert: { dv: r.dv, ...firstTouch(r.first) },
        },
        upsert,
      },
    });
    if (r.tool) ops.push({ updateOne: { filter: { k: 'v', v, ft: { $exists: false } }, update: { $set: { ft: r.tool } } } });
  }
  return ops;
}

function rowOf(b, e, plan) {
  const row = { t: new Date(e.t), k: e.k, p: e.p, n: e.n || '', v: b.v, s: b.s, i: e.i };
  if (b.u) row.u = new mongoose.Types.ObjectId(b.u);
  row.g = plan;
  row.w = b.w;
  for (const key of ['x', 'y', 'q']) if (e[key] !== undefined) row[key] = e[key];
  return row;
}

async function write(list) {
  const who = await people(list.map((b) => b.u));
  const left = [];
  const skipped = new Map(); // visitor -> 'staff' | 'client'
  for (const b of list) {
    if (isForgotten(b.v) || isForgotten(b.u)) continue;
    const skip = b.u ? who.get(b.u)?.skip : null;
    // An account from before the release: nothing of its browser is kept before the notice is over.
    if (b.u && !skip && trackingNotice.mustWait(who.get(b.u)?.createdAt, b.at)) continue;
    if (!skip) left.push(b);
    else if (skip !== 'gone') skipped.set(b.v, skip);
  }

  // Raw rows, at most so many a day. Past that, visitors we know go on, but no
  // new ones are made: a flood of made-up visitors cannot fill the database.
  const today = dayOf(Date.now());
  if (written.day !== today) written = { day: today, rows: 0 };
  const rows = left.flatMap((b) => b.e.map((e) => rowOf(b, e, b.u ? who.get(b.u).plan : 'anon')))
    .slice(0, Math.max(0, MAX_ROWS_PER_DAY - written.rows));
  const full = written.rows >= MAX_ROWS_PER_DAY;
  if (!full && written.rows + rows.length >= MAX_ROWS_PER_DAY) console.warn('[insights] the raw rows of today have reached their limit');
  for (let i = 0; i < rows.length; i += CHUNK) {
    await UsageEvent.collection.insertMany(rows.slice(i, i + CHUNK), { ordered: false });
  }
  written.rows += rows.length;

  await journey.bulk(visitorOps(gather(left), !full));
  if (skipped.size) {
    await journey.bulk([...skipped].map(([v, x]) => ({ updateOne: { filter: { k: 'v', v }, update: { $set: { x } } } })));
  }

  const pairs = new Map(); // 'visitor|user'
  const plansAt = new Map(); // user -> first time on a page with prices
  const activeOn = new Map(); // user -> last day
  for (const b of left) {
    if (!b.u) continue;
    pairs.set(`${b.v}|${b.u}`, [b.v, b.u]);
    const opened = new Map();
    for (const e of b.e) {
      if (e.k !== 'pv') continue;
      if (PLAN_PAGES.has(e.p)) plansAt.set(b.u, earlier(plansAt.get(b.u), e.t));
      const f = pageFeature(e.p);
      if (f) opened.set(f, { n: (opened.get(f)?.n || 0) + 1, t: earlier(opened.get(f)?.t, e.t) });
    }
    for (const [f, { n, t }] of opened) counters.addOpened(b.u, f, n, t);
    const day = dayOf(b.at);
    if (!(activeOn.get(b.u) >= day)) activeOn.set(b.u, day);
  }
  if (pairs.size) {
    await journey.joinVisitors([...pairs.values()]);
    await journey.markFromBrowser({ plansAt, activeOn, who });
  }
  return rows.length;
}

/** Writes what is in memory. Never throws. A second call waits for the first. */
function flush() {
  if (writing) return writing;
  if (lost) { console.warn(`[insights] tracking buffer was full: ${lost} events left out`); lost = 0; }
  if (!batches.length || mongoose.connection.readyState !== 1) return Promise.resolve(0);
  const list = batches;
  batches = [];
  held = 0;
  writing = write(list)
    .catch((err) => { console.error('[insights] tracking events not written:', err.message); return 0; })
    .finally(() => { writing = null; });
  return writing;
}

/** Everything that is in memory now is written when this ends. For the shutdown and for tests. */
async function drain() {
  await writing;
  return flush();
}

/** Takes a deleted account and its browsers out, also out of a write that runs now. */
async function drop({ userId, visitorIds = [] }) {
  const gone = new Set(visitorIds);
  batches = batches.filter((b) => b.u !== String(userId) && !gone.has(b.v));
  held = batches.reduce((n, b) => n + b.e.length, 0);
  await writing;
}

/** Test seams. */
const _size = () => held;
function _reset() { batches = []; held = 0; lost = 0; written = { day: '', rows: 0 }; }
function _setWritten(rows) { written = { day: dayOf(Date.now()), rows }; }

module.exports = { push, flush, drain, drop, MAX_ROWS, MAX_ROWS_PER_DAY, _size, _reset, _setWritten };
