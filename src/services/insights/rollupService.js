'use strict';

/**
 * Turns the raw rows of a day (UsageEvent) into its totals (UsageDaily).
 *
 * A day is always counted again from zero and written with $set. Running it
 * twice changes nothing, and a day that was missed (the server was away) is
 * made up for as long as the raw rows are there.
 */
const UsageEvent = require('../../models/UsageEvent');
const UsageDaily = require('../../models/UsageDaily');
const JourneyProfile = require('../../models/JourneyProfile');
const Counter = require('../../models/Counter');
const { DAY, dayOf, dayStart, addDays, daysBetween } = require('./dates');

// UsageDaily has no end date, so what a day can add has a limit. Our website
// has about 120 pages with 2,500 names on them.
const MAX_PAGES = 400; // per day
const MAX_NAMES = 500; // per page and day
const MAX_NAMES_A_DAY = 10000; // over all pages
const OTHER = '(other)';
const OTHER_PAGE = '/(other)';
const MARK = 'insights:rolled-up-to'; // Counter row: when the last hourly job ended

const id = (d, r) => `${d}|${r.k}|${r.p}|${r.n}|${r.g}|${r.w}`;

/**
 * How often, how many visitors, how many page views. One row per kind, page, name, plan and device.
 * A visitor who signs in during the day has two plans, but counts as one visitor (`pp`) in one of
 * the rows, always the same one: the pages add the rows up.
 */
function counted(match) {
  const what = { k: '$k', p: '$p', n: '$n', g: '$g', w: '$w' };
  const same = { k: '$_id.k', p: '$_id.p', n: '$_id.n' };
  const row = { g: '$_id.g', w: '$_id.w' };
  return UsageEvent.aggregate([
    { $match: { ...match, k: { $ne: 'pe' } } },
    { $group: { _id: { ...what, v: '$v', i: '$i' }, c: { $sum: 1 }, q: { $sum: { $cond: [{ $gt: ['$q', 0] }, 1, 0] } }, dd: { $sum: { $cond: [{ $eq: ['$q', 2] }, 1, 0] } } } },
    { $group: { _id: { ...same, ...row, v: '$_id.v' }, c: { $sum: '$c' }, q: { $sum: '$q' }, dd: { $sum: '$dd' }, vw: { $sum: 1 } } },
    { $group: { _id: { ...same, v: '$_id.v' }, one: { $max: row }, rows: { $push: { r: row, c: '$c', q: '$q', dd: '$dd', vw: '$vw' } } } },
    { $unwind: '$rows' },
    { $group: {
      _id: { ...same, g: '$rows.r.g', w: '$rows.r.w' }, c: { $sum: '$rows.c' }, q: { $sum: '$rows.q' }, dd: { $sum: '$rows.dd' }, vw: { $sum: '$rows.vw' },
      pp: { $sum: { $cond: [{ $eq: ['$rows.r', '$one'] }, 1, 0] } },
    } },
  ]).allowDiskUse(true);
}

/** Active seconds and scroll, first per page view, then per page. */
function lengths(match) {
  return UsageEvent.aggregate([
    { $match: { ...match, k: 'pe' } },
    { $group: { _id: { p: '$p', g: '$g', w: '$w', i: '$i' }, x: { $sum: '$x' }, y: { $max: '$y' } } },
    { $group: { _id: { p: '$_id.p', g: '$_id.g', w: '$_id.w' }, sa: { $sum: '$x' }, ss: { $sum: '$y' }, sn: { $sum: 1 } } },
  ]).allowDiskUse(true);
}

/** The `max` entries with the highest number. The alphabet decides between equals, so a repeat gives the same. */
const most = (map, max) => [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, max);
const addTo = (map, key, n) => map.set(key, (map.get(key) || 0) + n);

/** Gives a page its own name, or /(other) when the day has more than 400 pages and this one is not among the most used. */
function pageNamer(rows, views = []) {
  const pages = new Map();
  for (const r of rows) addTo(pages, r.p, r.c);
  for (const { _id } of views) addTo(pages, _id.p, 0);
  if (pages.size <= MAX_PAGES) return (p) => p;
  pages.delete(OTHER_PAGE);
  const keep = new Set(most(pages, MAX_PAGES).map(([p]) => p));
  return (p) => (keep.has(p) ? p : OTHER_PAGE);
}

/**
 * Not more than 400 pages, 500 names per page and 10,000 names in a day. The
 * rest goes into one row each, so a flood of made-up ones cannot fill the table.
 */
function withFewNames(rows, page = pageNamer(rows)) {
  const perPage = new Map(); // page -> name -> count
  for (const r of rows) {
    if (!r.n) continue;
    const p = page(r.p);
    if (!perPage.has(p)) perPage.set(p, new Map());
    addTo(perPage.get(p), r.n, r.c);
  }
  const all = new Map(); // 'page|name' -> count, of the names that are left
  for (const [p, names] of perPage) for (const [n, c] of most(names, MAX_NAMES)) all.set(`${p}|${n}`, c);
  const keep = new Set(most(all, MAX_NAMES_A_DAY).map(([key]) => key));
  const out = new Map();
  for (const r of rows) {
    const p = page(r.p);
    const n = r.n && !keep.has(`${p}|${r.n}`) ? OTHER : r.n;
    const key = id('', { ...r, p, n });
    const same = out.get(key);
    if (!same) out.set(key, { ...r, p, n });
    else for (const f of ['c', 'pp', 'vw', 'q', 'dd']) if (r[f]) same[f] = (same[f] || 0) + r[f];
  }
  return [...out.values()];
}

/** Staff and clients of our customers, found out after their first visit. */
async function leftOut(match) {
  const marked = await JourneyProfile.distinct('v', { k: 'v', x: { $in: ['staff', 'client'] }, ex: { $gt: match.t.$gte } });
  return marked.length ? { ...match, v: { $nin: marked } } : match;
}

/** Counts one day. @returns {Promise<number>} rows written */
async function rollDay(d) {
  const match = await leftOut({ t: { $gte: dayStart(d), $lt: dayStart(addDays(d, 1)) } });
  const [counts, views] = await Promise.all([counted(match), lengths(match)]);
  const rows = new Map();
  const found = counts.map(({ _id, c, pp, vw, q, dd }) => ({ ..._id, c, pp, ...(_id.k === 'ck' ? { vw, q, dd } : {}) }));
  const page = pageNamer(found, views);
  for (const r of withFewNames(found, page)) rows.set(id(d, r), r);
  for (const { _id, sa, ss, sn } of views) {
    const key = { k: 'pv', p: page(_id.p), n: '', g: _id.g, w: _id.w };
    // The page was opened yesterday and left today: no view today, but the time counts.
    if (!rows.has(id(d, key))) rows.set(id(d, key), { ...key, c: 0, pp: 0 });
    const row = rows.get(id(d, key));
    Object.assign(row, { sa: (row.sa || 0) + sa, ss: (row.ss || 0) + ss, sn: (row.sn || 0) + sn });
  }
  for (const r of [...rows.values()].filter(({ k }) => k === 'ck')) {
    const key = { ...r, k: 'pv', n: '' };
    if (!rows.has(id(d, key))) rows.set(id(d, key), { k: 'pv', p: r.p, n: '', g: r.g, w: r.w, c: 0, pp: 0 });
    const row = rows.get(id(d, key));
    row.cl = (row.cl || 0) + r.c;
  }

  const before = await UsageDaily.find({ d }).select('d k p n g w').lean();
  const ops = [...rows.values()].map(({ k, p, n, g, w, ...set }) => {
    // What an earlier run found and this one does not, for example the time of somebody who turned out to be staff.
    const gone = k === 'pv' ? ['sa', 'ss', 'sn', 'cl'].filter((f) => !(f in set)) : [];
    return { updateOne: {
      filter: { d, k, p, n, g, w },
      update: { $set: set, ...(gone.length ? { $unset: Object.fromEntries(gone.map((f) => [f, ''])) } : {}) },
      upsert: true,
    } };
  });
  for (let i = 0; i < ops.length; i += 1000) await UsageDaily.collection.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
  // Rows of an earlier run that no longer have anything behind them.
  const old = before.filter((r) => !rows.has(id(d, r))).map((r) => r._id);
  if (old.length) await UsageDaily.deleteMany({ _id: { $in: old } });
  return rows.size;
}

/** When the last hourly job ended, or null. */
async function rolledUpTo() {
  const row = await Counter.findById(MARK).lean();
  return row?.seq ? new Date(row.seq) : null;
}

/**
 * Yesterday and today, and every day since the last run that ended well, as
 * far back as there are raw rows.
 */
async function rollRecent(now = new Date()) {
  const today = dayOf(now);
  const oldest = dayOf(now.getTime() - (UsageEvent.RAW_DAYS - 1) * DAY);
  const last = await rolledUpTo();
  let from = last ? dayOf(last) : oldest;
  if (!last) {
    const first = await UsageEvent.findOne({}).sort({ t: 1 }).select('t').lean();
    from = first ? dayOf(first.t) : today;
  }
  const yesterday = addDays(today, -1);
  if (from > yesterday) from = yesterday;
  if (from < oldest) from = oldest;
  let rows = 0;
  for (const d of daysBetween(from, today)) rows += await rollDay(d);
  await Counter.updateOne({ _id: MARK }, { $max: { seq: now.getTime() } }, { upsert: true });
  return rows;
}

module.exports = { rollDay, rollRecent, rolledUpTo, leftOut, withFewNames, MAX_PAGES, MAX_NAMES, MAX_NAMES_A_DAY, OTHER };
