'use strict';

/**
 * Pages and their buttons. Counts come from the totals of a day (UsageDaily).
 * Different people, and who paid later, need the raw rows (UsageEvent), which
 * reach back 45 days.
 */
const UsageDaily = require('../../models/UsageDaily');
const UsageEvent = require('../../models/UsageEvent');
const JourneyProfile = require('../../models/JourneyProfile');
const { leftOut, OTHER } = require('./rollupService');
const { dayOf, dayStart, addDays } = require('./dates');
const { asJson, pointsOf } = require('./range');
const { ENOUGH, round, share, shareOf, meta } = require('./numbers');
const { DEVICES } = require('./labels');

const MAX_PAGES = 200;
const MAX_BUTTONS = 500;
const OWN_TEXT = '(own text)'; // a label that is not in our own files
const n = (field) => ({ $sum: `$${field}` });

/** 5.8 GET /buttons/pages */
async function pages({ range }) {
  const [rows, about] = await Promise.all([
    // A row of views also holds the clicks on its page. There are 50 times more rows of buttons.
    UsageDaily.aggregate([
      { $match: { d: { $gte: range.first, $lte: range.last }, k: 'pv' } },
      { $group: { _id: '$p', views: n('c'), people: n('pp'), clicks: n('cl') } },
    ]),
    meta(),
  ]);
  const list = rows.map(({ _id, views, people, clicks }) => ({ page: _id, views, people, clicks })).filter((r) => r.views > 0).sort((a, b) => b.views - a.views || (a.page < b.page ? -1 : 1));
  return { range: asJson(range), meta: about, total: list.length, rows: list.slice(0, MAX_PAGES) };
}

/** Different visitors per button, and how many of them paid after their click. */
async function peopleOf(page, device, from, to) {
  const w = Object.keys(DEVICES).find((d) => DEVICES[d] === device);
  const match = await leftOut({ p: page, k: 'ck', t: { $gte: from, $lte: to }, ...(w ? { w } : {}) });
  const payers = await JourneyProfile.collection.find(
    { k: 'v', s4: { $exists: true }, s12: { $gte: from } }, { projection: { _id: 0, v: 1, s12: 1 } },
  ).toArray();
  const paidAt = new Map(payers.map((r) => [r.v, +r.s12]));
  const [everybody, clicks] = await Promise.all([
    UsageEvent.aggregate([
      { $match: match }, { $group: { _id: { n: '$n', v: '$v' } } }, { $group: { _id: '$_id.n', people: { $sum: 1 } } },
    ]).allowDiskUse(true),
    // `who` keeps the database from picking the people first: it would leave the index and read every click of theirs.
    paidAt.size ? UsageEvent.aggregate([
      { $match: match },
      { $group: { _id: { n: '$n', v: '$v' }, t: { $min: '$t' }, who: { $first: '$v' } } },
      { $match: { who: { $in: [...paidAt.keys()] } } },
    ]).allowDiskUse(true) : [],
  ]);
  const paid = new Map();
  for (const { _id, t } of clicks) if (paidAt.get(_id.v) > +t) paid.set(_id.n, (paid.get(_id.n) || 0) + 1);
  return new Map(everybody.map((r) => [r._id, { people: r.people, paid: paid.get(r._id) || 0 }]));
}

/** 'Start free trial|main|link' to its parts. A name with @ in front is a data-track name of our code. */
function partsOf(name) {
  const [label, area = '', role = ''] = name.split('|');
  const track = label.startsWith('@') ? label.slice(1) : null;
  return { label: track || label, track, area, role };
}

/** Forms: how many started, sent, failed, and which field was wrong. */
function formsOf(now) {
  const forms = new Map();
  const form = (key) => {
    if (!forms.has(key)) forms.set(key, { form: key, started: 0, sent: 0, failed: 0, fields: new Map() });
    return forms.get(key);
  };
  for (const [kind, key] of [['fs', 'started'], ['fo', 'sent'], ['fx', 'failed']]) {
    for (const [name, r] of now[kind] || []) if (name !== OTHER) form(name.split('|')[0])[key] += r.c;
  }
  for (const [name, r] of now.fd || []) {
    if (name === OTHER) continue;
    const [key, field] = name.split('|');
    const { fields } = form(key);
    fields.set(field, (fields.get(field) || 0) + r.c);
  }
  return [...forms.values()].sort((a, b) => b.started - a.started || (a.form < b.form ? -1 : 1))
    .map((f) => ({ ...f, fields: [...f.fields].map(([field, failed]) => ({ field, failed })).sort((a, b) => b.failed - a.failed) }));
}

const FIELDS = ['c', 'pp', 'vw', 'q', 'dd', 'sa', 'ss', 'sn'];

/** 5.9 GET /buttons */
async function buttons({ range, previous, page, device }) {
  const w = Object.keys(DEVICES).find((d) => DEVICES[d] === device);
  const firstRaw = addDays(dayOf(Date.now()), 1 - UsageEvent.RAW_DAYS);
  const peopleFrom = dayStart(range.first < firstRaw ? firstRaw : range.first);
  const [daily, before, people, about] = await Promise.all([
    UsageDaily.aggregate([
      { $match: { p: page, d: { $gte: range.first, $lte: range.last }, ...(w ? { w } : {}) } },
      { $group: { _id: { k: '$k', n: '$n', d: '$d' }, ...Object.fromEntries(FIELDS.map((f) => [f, n(f)])) } },
    ]),
    // Of the days before only "how often" is shown.
    UsageDaily.aggregate([
      { $match: { p: page, d: { $gte: previous.first, $lte: previous.last }, k: { $in: ['pv', 'ck'] }, ...(w ? { w } : {}) } },
      { $group: { _id: { k: '$k', n: '$n' }, c: n('c') } },
    ]),
    peopleFrom > range.to ? new Map() : peopleOf(page, device, peopleFrom, range.to),
    meta(),
  ]);

  const line = pointsOf(range);
  const old = new Map(before.map((r) => [`${r._id.k} ${r._id.n}`, r.c]));
  const now = {}; // kind -> Map of name to sums
  for (const r of daily) {
    const { k, n: name, d } = r._id;
    if (!now[k]) now[k] = new Map();
    let row = now[k].get(name);
    if (!row) now[k].set(name, row = { ...Object.fromEntries(FIELDS.map((f) => [f, 0])), points: new Array(k === 'ck' ? line.size : 0).fill(0) });
    for (const f of FIELDS) row[f] += r[f];
    if (row.points.length) row.points[line.indexOf(d)] += r.c;
  }
  const none = Object.fromEntries(FIELDS.map((f) => [f, 0]));
  const seen = now.pv?.get('') || none;
  const clicked = [...(now.ck || [])].sort((a, b) => b[1].c - a[1].c || (a[0] < b[0] ? -1 : 1));
  // "(other)" are the names past the 500 of a page and day. Their clicks are in the sum above the list.
  const named = clicked.filter(([name]) => name !== OTHER);

  return {
    range: asJson(range), previous: asJson(previous), meta: about, every: line.every, page,
    peopleFrom: peopleFrom.toISOString(),
    stats: {
      views: seen.c,
      people: seen.pp,
      clicks: clicked.reduce((sum, [, r]) => sum + r.c, 0),
      activeSeconds: seen.sn ? Math.round(seen.sa / seen.sn) : null,
      scrollShare: seen.sn ? round(seen.ss / seen.sn / 100, 3) : null,
      previousViews: old.get('pv ') || 0,
    },
    total: named.length,
    rows: named.slice(0, MAX_BUTTONS).map(([name, r]) => {
      const who = people.get(name) || { people: 0, paid: 0 };
      return {
        id: name,
        ...partsOf(name),
        clicks: r.c,
        people: who.people,
        // The page can be opened before midnight and clicked after it.
        viewShare: seen.c >= ENOUGH ? share(Math.min(r.vw, seen.c), seen.c) : null,
        previousClicks: old.get(`ck ${name}`) || 0,
        laterPaid: shareOf(who.paid, who.people),
        rage: now.rg?.get(name)?.c || 0,
        dead: shareOf(r.dd, r.q),
        points: r.points,
      };
    }),
    clicked: [...new Set(named.map(([name]) => name.split('|')[0]))].filter((label) => label !== OWN_TEXT),
    forms: formsOf(now),
  };
}

module.exports = { pages, buttons };
