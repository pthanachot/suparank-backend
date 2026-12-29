'use strict';

/**
 * How much each feature is used (FeatureDaily). "Used" means an action of kind
 * 'do' that worked. Reading a page counts in the times only.
 */
const FeatureDaily = require('../../models/FeatureDaily');
const JourneyProfile = require('../../models/JourneyProfile');
const UsageEvent = require('../../models/UsageEvent');
const { FEATURES } = require('../../config/featureCatalog');
const { excludedUserIds } = require('../analyticsExclusions');
const { BUCKETS } = require('./featureCounters');
const { leftOut } = require('./rollupService');
const { dayOf, addDays } = require('./dates');
const { asJson, pointsOf } = require('./range');
const { round, share, shareOf, meta } = require('./numbers');

const PLANS = ['free', 'standard', 'professional', 'agency'];
const HOURS = BUCKETS.map((_, i) => `h${i}`).concat(`h${BUCKETS.length}`);
const n = (field) => ({ $sum: `$${field}` });
const TIMES = { $sum: { $add: [{ $ifNull: ['$ok', 0] }, { $ifNull: ['$lim', 0] }, { $ifNull: ['$err', 0] }] } };

/** 'feature action' to the feature, for everything that counts as using it and not as a look at it. */
const USES = new Map(FEATURES.flatMap((f) => f.actions.filter((a) => a.kind === 'do').map((a) => [`${f.key} ${a.key}`, f.key])));
/** Rows of a person where something worked. USES tells the uses from the looks: here that is quicker than in the database. */
const worked = (staff) => ({ a: { $ne: '*' }, u: { $ne: null, $nin: staff }, ok: { $gt: 0 } });

/** Seconds in the middle, from the counts of the time buckets: a straight line inside the bucket. */
function medianSeconds(row) {
  const counts = HOURS.map((h) => row?.[h] || 0);
  const half = counts.reduce((a, b) => a + b, 0) / 2;
  if (!half) return null;
  let below = 0;
  for (let i = 0; i < BUCKETS.length; i++) {
    if (below + counts[i] >= half) {
      const from = i ? BUCKETS[i - 1] : 0;
      return round((from + ((half - below) / counts[i]) * (BUCKETS[i] - from)) / 1000, 1);
    }
    below += counts[i];
  }
  return BUCKETS[BUCKETS.length - 1] / 1000; // longer than the last bucket
}

const SUMS = ['times', 'ok', 'lim', 'err', 'out', ...HOURS];

/** Counts per action, with what a feature needs added up, and how often on each day (`days`). */
function totals(match) {
  return FeatureDaily.aggregate([
    { $match: { ...match, a: { $ne: '*' } } },
    { $group: {
      _id: { f: '$f', a: '$a', d: '$d' }, times: TIMES, ok: n('ok'), lim: n('lim'), err: n('err'),
      out: { $sum: { $cond: [{ $eq: ['$u', null] }, { $add: [{ $ifNull: ['$ok', 0] }, { $ifNull: ['$lim', 0] }, { $ifNull: ['$err', 0] }] }, 0] } },
      ...Object.fromEntries(HOURS.map((h) => [h, n(h)])),
    } },
    { $group: { _id: { f: '$_id.f', a: '$_id.a' }, days: { $push: { d: '$_id.d', n: '$times' } }, ...Object.fromEntries(SUMS.map((f) => [f, n(f)])) } },
  ]);
}

/** Visitors who opened a page of a public feature. Signed out people have no other number. */
async function publicVisitors(range) {
  const out = new Map();
  const base = await leftOut({ k: 'pv', t: { $gte: range.from, $lte: range.to } });
  await Promise.all(FEATURES.filter((f) => f.area === 'public' && f.pages.length).map(async (f) => {
    const pages = f.pages.map((p) => (p.endsWith('/*') ? { p: { $gte: p.slice(0, -1), $lt: `${p.slice(0, -2)}0` } } : { p }));
    const [row] = await UsageEvent.aggregate([{ $match: { ...base, $or: pages } }, { $group: { _id: '$v' } }, { $count: 'n' }]);
    out.set(f.key, row?.n || 0);
  }));
  return out;
}

/** Organizations of this list that pay today. */
async function payingAmong(orgIds) {
  if (!orgIds.length) return new Set();
  const rows = await JourneyProfile.collection.find({ k: 'a', o: { $in: orgIds }, s12: { $exists: true } }, { projection: { _id: 0, o: 1, en: 1 } }).toArray();
  const now = Date.now();
  const asked = new Set(orgIds.map(String)); // an account can have more organizations, which did nothing in this range
  return new Set(rows.filter((r) => !r.en || +r.en > now).flatMap((r) => r.o.map(String)).filter((o) => asked.has(o)));
}

/** People read at once. Between two portions the server answers other requests. */
const PORTION = { batchSize: 2000 };
const rank = (pl) => Math.max(0, PLANS.indexOf(pl)); // unknown = free

/**
 * Who used what on which days, from 28 days before the range to 7 days after it.
 * One text per use and one row per person: ten times fewer rows to read than one row per use.
 * @returns {Promise<{ uses: Array<{ f, u: string, days: string[], last }>, usedBy: Array<{ f, o }> }>}
 *   last = day and plan of the last use inside the range, usedBy = organizations that used it in the range
 */
async function usesOf(range, staff) {
  const people = FeatureDaily.collection.aggregate([
    { $match: { ...worked(staff), d: { $gte: addDays(range.first, -28), $lte: addDays(range.last, 7) } } },
    { $group: { _id: { u: '$u', o: '$o' }, x: { $push: { $concat: ['$d', '$f', ' ', '$a', ' ', { $ifNull: ['$pl', ''] }] } } } },
  ], PORTION);
  const kinds = new Map(); // 'feature action plan' to its parts, or null for a look. A few hundred of them for all the texts
  const partsOf = (rest) => {
    const end = rest.lastIndexOf(' ');
    const f = USES.get(rest.slice(0, end));
    const parts = f ? { f, pl: rest.slice(end + 1) } : null;
    kinds.set(rest, parts);
    return parts;
  };
  const persons = new Map(); // person -> feature -> use
  const usedBy = new Map();
  for await (const { _id: { u, o }, x } of people) {
    const person = String(u);
    if (!persons.has(person)) persons.set(person, new Map());
    const mine = persons.get(person);
    const inRange = new Set();
    for (const text of x) {
      const rest = text.slice(10);
      const parts = kinds.get(rest) ?? (kinds.has(rest) ? null : partsOf(rest));
      if (!parts) continue;
      const { f, pl } = parts;
      const d = text.slice(0, 10);
      let use = mine.get(f);
      if (!use) mine.set(f, use = { f, u: person, days: [], last: null });
      use.days.push(d);
      if (d < range.first || d > range.last) continue;
      if (!use.last || d > use.last.d || (d === use.last.d && rank(pl) > rank(use.last.pl))) use.last = { d, pl };
      inRange.add(f);
    }
    if (o) for (const f of inRange) usedBy.set(`${f}|${o}`, { f, o });
  }
  const uses = [...persons.values()].flatMap((mine) => [...mine.values()]);
  for (const use of uses) if (use.days.length > 1) use.days.sort();
  return { uses, usedBy: [...usedBy.values()] };
}

// Who did not use a feature for 90 days is new to it again. Without an end this would read every
// row there is, and the page would get slower with every month.
const NEW_AGAIN_DAYS = 90;

/** What each person used in the 90 days before the days of usesOf(). Map of person to features. */
async function usedEarlier(range, staff) {
  const people = FeatureDaily.collection.aggregate([
    { $match: { ...worked(staff), d: { $gte: addDays(range.first, -28 - NEW_AGAIN_DAYS), $lt: addDays(range.first, -28) } } },
    { $group: { _id: '$u', x: { $addToSet: { $concat: ['$f', ' ', '$a'] } } } },
  ], PORTION);
  const out = new Map();
  for await (const { _id, x } of people) out.set(String(_id), new Set(x.map((text) => USES.get(text))));
  return out;
}

/** Again within a week, and in the fourth week after a real first use. */
function comingBack(uses, earlier, range) {
  const weekAgo = addDays(dayOf(Date.now()), -7);
  const latestFirst = addDays(range.last, -28);
  const ends = new Map(); // day -> the days 7, 22 and 28 days later: few days, many uses
  const after = (day) => { if (!ends.has(day)) ends.set(day, [7, 22, 28].map((k) => addDays(day, k))); return ends.get(day); };
  const out = new Map();
  const of = (f) => { if (!out.has(f)) out.set(f, { again: [0, 0], fourth: [0, 0] }); return out.get(f); };
  for (const { f, u, days } of uses) {
    const first = days.find((d) => d >= range.first);
    if (first && first <= range.last && first <= weekAgo) {
      const { again } = of(f);
      again[1] += 1;
      const [week] = after(first);
      if (days.some((d) => d > first && d <= week)) again[0] += 1;
    }
    if (days[0] <= latestFirst && !earlier.get(u)?.has(f)) {
      const { fourth } = of(f);
      const [, from, to] = after(days[0]);
      fourth[1] += 1;
      if (days.some((d) => d >= from && d <= to)) fourth[0] += 1;
    }
  }
  return out;
}

const byKey = (rows, value) => new Map(rows.map((r) => [r._id, value(r)]));

/** 5.6 GET /features */
async function features({ range, previous }) {
  const staff = await excludedUserIds();
  const people = staff.length ? { u: { $nin: staff } } : {};
  const days = { $gte: range.first, $lte: range.last };

  const [sums, before, { uses, usedBy }, earlier, limited, opened, visitors, about] = await Promise.all([
    totals({ d: days, ...people }),
    FeatureDaily.aggregate([{ $match: { d: { $gte: previous.first, $lte: previous.last }, a: { $ne: '*' }, ...people } }, { $group: { _id: '$f', times: TIMES } }]),
    usesOf(range, staff),
    usedEarlier(range, staff),
    FeatureDaily.aggregate([{ $match: { d: days, lim: { $gt: 0 }, u: { $ne: null, $nin: staff } } }, { $group: { _id: { f: '$f', u: '$u' } } }, { $group: { _id: '$_id.f', n: { $sum: 1 } } }]),
    FeatureDaily.aggregate([{ $match: { d: days, a: '*', u: { $ne: null, $nin: staff } } }, { $group: { _id: { f: '$f', u: '$u' } } }, { $group: { _id: '$_id.f', n: { $sum: 1 } } }]),
    publicVisitors(range),
    meta(),
  ]);

  const active = new Map(usedBy.map(({ o }) => [String(o), o]));
  const paying = await payingAmong([...active.values()]);
  const back = comingBack(uses, earlier, range);

  const plans = new Map(); // feature -> Map of plan to people
  for (const { f, last } of uses) {
    if (!last) continue; // used it just outside of the range
    if (!plans.has(f)) plans.set(f, new Map());
    const m = plans.get(f);
    const plan = PLANS.includes(last.pl) ? last.pl : 'free';
    m.set(plan, (m.get(plan) || 0) + 1);
  }
  const orgs = new Map(); // feature -> [accounts, of them paying]
  for (const { f, o } of usedBy) {
    const e = orgs.get(f) || [0, 0];
    e[0] += 1;
    if (paying.has(String(o))) e[1] += 1;
    orgs.set(f, e);
  }
  const line = pointsOf(range);
  const points = new Map(FEATURES.map((f) => [f.key, new Array(line.size).fill(0)]));
  for (const { _id, days: perDay } of sums) if (points.has(_id.f)) for (const { d, n: times } of perDay) points.get(_id.f)[line.indexOf(d)] += times;
  const old = byKey(before, (r) => r.times);
  const limitPeople = byKey(limited, (r) => r.n);
  const openedPeople = byKey(opened, (r) => r.n);

  const rows = FEATURES.map((f) => {
    const sum = { times: 0, out: 0, ok: 0, lim: 0, err: 0 };
    for (const r of sums) if (r._id.f === f.key) for (const key of [...Object.keys(sum), ...HOURS]) sum[key] = (sum[key] || 0) + r[key];
    const perPlan = plans.get(f.key) || new Map();
    const count = [...perPlan.values()].reduce((a, b) => a + b, 0);
    const [accounts, payers] = orgs.get(f.key) || [0, 0];
    const { again, fourth } = back.get(f.key) || { again: [0, 0], fourth: [0, 0] };
    return {
      key: f.key,
      name: f.name,
      area: f.area,
      plan: f.plan,
      openedPeople: !f.pages.length ? null : (f.area === 'public' ? visitors : openedPeople).get(f.key) || 0,
      people: count,
      accounts,
      times: sum.times,
      signedOutTimes: sum.out,
      previousTimes: old.get(f.key) || 0,
      successShare: share(sum.ok, sum.ok + sum.err),
      errors: sum.err,
      limits: sum.lim,
      limitPeople: limitPeople.get(f.key) || 0,
      medianSeconds: medianSeconds(sum),
      again7: shareOf(again[0], again[1]),
      week4: shareOf(fourth[0], fourth[1]),
      freePeople: perPlan.get('free') || 0,
      paidPeople: count - (perPlan.get('free') || 0),
      payShare: { users: shareOf(payers, accounts), others: shareOf(paying.size - payers, active.size - accounts) },
      points: points.get(f.key),
    };
  });
  rows.sort((a, b) => b.people - a.people || b.times - a.times); // the order of the catalog when equal
  return {
    range: asJson(range), previous: asJson(previous), meta: about, every: line.every,
    activeAccounts: active.size, payingAccounts: paying.size, total: rows.length, rows,
  };
}

/**
 * 5.7 GET /features/:key
 * @param {object} list  the answer of features() for the same range
 */
async function feature({ range, list, key }) {
  const wanted = FEATURES.find((f) => f.key === key);
  const staff = await excludedUserIds();
  const people = staff.length ? { u: { $nin: staff } } : {};
  const match = { d: { $gte: range.first, $lte: range.last }, f: key };
  const [sums, users, perPlan] = await Promise.all([
    totals({ ...match, ...people }),
    FeatureDaily.aggregate([{ $match: { ...match, a: { $ne: '*' }, ok: { $gt: 0 }, u: { $ne: null, $nin: staff } } }, { $group: { _id: { a: '$a', u: '$u' }, last: { $max: { d: '$d', rank: { $indexOfArray: [PLANS, '$pl'] } } } } }]),
    FeatureDaily.aggregate([{ $match: { ...match, a: { $ne: '*' }, u: { $ne: null, $nin: staff } } }, { $group: { _id: '$pl', times: TIMES } }]),
  ]);
  const byAction = byKey(sums.map((r) => ({ ...r, _id: r._id.a })), (r) => r);
  const actions = wanted.actions.map((a) => {
    const r = byAction.get(a.key) || {};
    const [ok, err] = [r.ok || 0, r.err || 0];
    return {
      key: a.key, label: a.label, kind: a.kind, credits: a.credits || null,
      people: users.filter((u) => u._id.a === a.key).length,
      times: r.times || 0, ok, limits: r.lim || 0, errors: err, successShare: share(ok, ok + err), medianSeconds: medianSeconds(r),
    };
  }).sort((a, b) => b.times - a.times);

  // Each person once, with the plan at the last use, the same as freePeople and paidPeople.
  const does = new Set(wanted.actions.filter((a) => a.kind === 'do').map((a) => a.key));
  const last = new Map();
  for (const { _id, last: l } of users) {
    if (!does.has(_id.a)) continue;
    const u = String(_id.u);
    if (!last.has(u) || l.d > last.get(u).d || (l.d === last.get(u).d && l.rank > last.get(u).rank)) last.set(u, l);
  }
  const times = byKey(perPlan, (r) => r.times);
  const planOf = (l) => PLANS[Math.max(0, l.rank)];
  return {
    range: list.range, previous: list.previous, meta: list.meta, every: list.every,
    feature: list.rows.find((r) => r.key === key),
    actions,
    plans: PLANS.map((plan) => ({ plan, people: [...last.values()].filter((l) => planOf(l) === plan).length, times: times.get(plan) || 0 })),
  };
}

module.exports = { features, feature, medianSeconds };
