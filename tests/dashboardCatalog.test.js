'use strict';
/**
 * Client Dashboard: the list of metrics and dimensions (one file on both
 * sides), the rules for a change, and the dates every source is asked for.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { CATALOG, makeTotal, cleanQuery, cleanFilters, sourceOf, roundValue } = require('../src/services/dashboardData/catalog');
const R = require('../src/services/dashboardData/range');
const { twoLetters, threeLetters, countryName, PAIRS } = require('../src/services/dashboardData/countries');

const BE_FILE = path.join(__dirname, '../src/config/dashboardCatalog.json');
const FE_FILE = path.join(process.env.FE_DIR || path.join(__dirname, '../../suparank'), 'components/dashboards/data/catalog.json');
const NOW = new Date('2026-12-29T10:00:00Z');

test('the catalog is byte-identical to the one of the frontend', { skip: !fs.existsSync(FE_FILE) && 'frontend not next to the backend' }, () => {
  assert.ok(fs.readFileSync(BE_FILE).equals(fs.readFileSync(FE_FILE)), `copy ${BE_FILE} over ${FE_FILE}`);
});

test('every entry of the catalog is complete and points at something real', () => {
  const sources = Object.keys(CATALOG.sources);
  for (const [key, m] of Object.entries(CATALOG.metrics)) {
    assert.ok(sources.includes(m.source), key);
    assert.ok(key.startsWith(`${m.source}.`), key);
    assert.ok(m.label && m.short && m.about.endsWith('.'), key);
    assert.ok(['count', 'percent', 'position', 'score', 'money'].includes(m.unit), key);
    assert.ok(['sum', 'ratio', 'weighted', 'never', 'state'].includes(m.add), key);
    assert.ok(['up', 'down', 'none'].includes(m.better), key);
    for (const d of m.dimensions) assert.ok(CATALOG.dimensions[d], `${key} -> ${d}`);
    if (m.partOf) assert.ok(CATALOG.metrics[m.partOf], key);
    if (m.unit === 'money') assert.equal(m.sensitive, true, `${key} is money`);
  }
  for (const [key, d] of Object.entries(CATALOG.dimensions)) {
    assert.ok(d.source === 'date' || sources.includes(d.source), key);
    assert.ok(['time', 'parts', 'list'].includes(d.kind) && d.label && d.short && d.about.endsWith('.'), key);
    const used = Object.values(CATALOG.metrics).filter((m) => m.dimensions.includes(key));
    assert.ok(used.length > 0, `${key} is used by no metric`);
  }
  assert.equal(CATALOG.metrics['ga4.users'].add, 'never');
  assert.doesNotMatch(JSON.stringify(CATALOG), /[\u2014!]/, 'no long dashes and no exclamation marks');
});

test('a change needs a base: percent only for amounts of 50 or more', () => {
  assert.deepEqual(makeTotal('gsc.clicks', 120, 100), { value: 120, previous: 100, change: 20, changePct: 20 });
  assert.equal(makeTotal('gsc.clicks', 166, 7).changePct, null, 'from 7 to 166 is not +2271 %');
  assert.equal(makeTotal('gsc.clicks', 166, 7).change, 159);
  assert.equal(makeTotal('gsc.clicks', 10, 0).changePct, null);
  assert.deepEqual(makeTotal('gsc.clicks', 10, null), { value: 10, previous: null, change: null, changePct: null });
  assert.deepEqual(makeTotal('gsc.clicks', null, 10), { value: null, previous: 10, change: null, changePct: null });
  assert.equal(makeTotal('gsc.position', 8.34, 9.96).change, -1.7, 'a place changes in places');
  assert.equal(makeTotal('gsc.position', 8.3, 60).changePct, null);
  assert.equal(makeTotal('gsc.ctr', 5, 60).changePct, null);
  assert.equal(makeTotal('ga4.revenue', 30, 20).changePct, 50, 'money has no minimum');
  assert.equal(roundValue('gsc.ctr', 4.6789), 4.68);
  assert.equal(roundValue('gsc.clicks', NaN), null);
  assert.equal(roundValue('gsc.clicks', 0), 0, 'a measured zero stays a zero');
});

test('queries and filters are checked against the catalog', () => {
  assert.deepEqual(cleanQuery({ id: 'a', metrics: ['gsc.clicks', 'gsc.clicks'], dimension: 'date' }, { device: 'mobile' }), {
    id: 'a', metrics: ['gsc.clicks'], dimension: 'date', limit: 10, filters: { device: 'mobile' },
  });
  const bad = [
    { id: 'a', metrics: ['gsc.nope'] }, { id: 'a', metrics: ['toString'] }, { id: 'a', metrics: ['gsc.clicks'], dimension: 'ga4.channel' },
    { id: 'a', metrics: [] }, { id: '', metrics: ['gsc.clicks'] }, { metrics: ['gsc.clicks'] }, null,
    { id: 'a', metrics: ['gsc.clicks'], limit: 101 }, { id: 'a', metrics: ['gsc.clicks'], limit: 1.5 },
    { id: 'a', metrics: Object.keys(CATALOG.metrics).slice(0, 7) }, { id: 'a', metrics: ['gsc.clicks'], filters: { device: 'fridge' } },
  ];
  for (const q of bad) assert.throws(() => cleanQuery(q), { code: 'DASH_BAD_QUERY' }, JSON.stringify(q));
  assert.equal(cleanQuery({ id: 'a', dimension: 'changes' }).metrics.length, 0);
  assert.throws(() => cleanFilters({ country: 'US' }), { code: 'DASH_BAD_QUERY' });
  assert.deepEqual(cleanFilters({ country: 'usa', other: 1 }), { country: 'usa' });
  assert.equal(sourceOf('gsc.clicks', 'pages.joined'), 'pages');
  assert.equal(sourceOf('gsc.clicks', 'date'), 'gsc');
});

test('rolling ranges keep their length and end on the last day of the source', () => {
  const req = R.parseRange({ preset: '7d' }, NOW);
  const gsc = R.windowFor(req, { lastDay: '2026-12-26' });
  assert.deepEqual(gsc, { start: '2026-12-20', end: '2026-12-26', cut: false });
  assert.deepEqual(R.previousFor(req, gsc, 'previous'), { start: '2026-12-13', end: '2026-12-19' });
  assert.deepEqual(R.previousFor(req, gsc, 'year'), { start: '2025-12-20', end: '2025-12-26' });
  assert.equal(R.previousFor(req, gsc, 'none'), null);
  for (const [preset, { days }] of Object.entries(CATALOG.presets)) {
    if (!days) continue;
    const w = R.windowFor(R.parseRange({ preset }, NOW), { lastDay: '2026-12-26' });
    assert.equal(R.daysIn(w.start, w.end), days, preset);
  }
});

test('months are compared with months, a running month with the same days', () => {
  const last = R.parseRange({ preset: 'last_month' }, NOW);
  const w = R.windowFor(last, { lastDay: '2026-12-26' });
  assert.deepEqual(w, { start: '2026-11-01', end: '2026-11-30', cut: false });
  assert.deepEqual(R.previousFor(last, w, 'previous'), { start: '2026-10-01', end: '2026-10-31' }, 'all 31 days of October');
  assert.deepEqual(R.previousFor(last, w, 'year'), { start: '2025-11-01', end: '2025-11-30' });

  const running = R.parseRange({ preset: 'this_month' }, NOW);
  const cut = R.windowFor(running, { lastDay: '2026-12-26' });
  assert.deepEqual(cut, { start: '2026-12-01', end: '2026-12-26', cut: true });
  assert.deepEqual(R.previousFor(running, cut, 'previous'), { start: '2026-11-01', end: '2026-11-26' });
  assert.equal(R.windowFor(running, { lastDay: '2026-12-29' }).cut, false, 'the days to come are not missing');

  const early = R.parseRange({ preset: 'this_month' }, new Date('2026-12-02T10:00:00Z'));
  assert.equal(R.windowFor(early, { lastDay: '2026-11-29' }), null, 'no day of this month yet');

  const feb = R.parseRange({ month: '2028-02' }, new Date('2028-05-01T00:00:00Z'));
  assert.deepEqual([feb.start, feb.end], ['2028-02-01', '2028-02-29']);
  const fw = R.windowFor(feb, { lastDay: '2028-04-28' });
  assert.deepEqual(R.previousFor(feb, fw, 'previous'), { start: '2028-01-01', end: '2028-01-31' });
  assert.deepEqual(R.previousFor(feb, fw, 'year'), { start: '2027-02-01', end: '2027-02-28' });

  const quarter = R.parseRange({ start: '2026-07-01', end: '2026-09-30' }, NOW);
  assert.deepEqual(R.previousFor(quarter, R.windowFor(quarter, { lastDay: '2026-12-26' }), 'previous'), { start: '2026-04-01', end: '2026-06-30' });
});

test('free dates are checked, cut and compared day for day', () => {
  const req = R.parseRange({ start: '2026-12-10', end: '2026-12-28' }, NOW);
  const w = R.windowFor(req, { lastDay: '2026-12-26' });
  assert.deepEqual(w, { start: '2026-12-10', end: '2026-12-26', cut: true });
  assert.deepEqual(R.previousFor(req, w, 'previous'), { start: '2026-11-23', end: '2026-12-09' }, 'as many days as were cut to');
  assert.equal(R.previousFor(req, w, 'previous', { oldestDay: '2026-11-24' }), null, 'never a shorter comparison');
  for (const bad of [
    {}, null, { preset: 'forever' }, { preset: 'toString' }, { start: '2026-02-30', end: '2026-03-01' }, { start: '2026-12-02', end: '2026-12-01' },
    { start: '2025-01-01', end: '2026-12-01' }, { start: '2027-01-01', end: '2027-01-02' }, { start: 5, end: 6 }, { month: '2026-13' }, { month: '2027-01' },
  ]) assert.throws(() => R.parseRange(bad, NOW), { code: 'DASH_BAD_RANGE' }, JSON.stringify(bad));
  assert.throws(() => R.parseCompare('decade'), { code: 'DASH_BAD_RANGE' });
  assert.equal(R.parseCompare(undefined), 'previous');
});

test('chart points: days, whole weeks from 100 days, months from 370 days', () => {
  const day = { start: '2026-09-17', end: '2026-12-24' };
  assert.equal(R.bucketSize(day), 'day');
  assert.equal(R.bucketsFor(day).length, 99);
  const week = { start: '2026-06-28', end: '2026-12-24' }; // 180 days
  assert.equal(R.bucketSize(week), 'week');
  const weeks = R.bucketsFor(week);
  assert.equal(weeks.length, 25);
  assert.equal(weeks.at(-1).end, week.end, 'the newest week is whole');
  assert.ok(weeks.every((b) => R.daysIn(b.start, b.end) === 7));
  assert.ok(weeks[0].start >= week.start);
  const long = { start: '2025-09-05', end: '2026-12-24' };
  assert.equal(R.bucketSize(long), 'month');
  const months = R.bucketsFor(long);
  assert.equal(months[0].date, '2025-10-01', 'a September of 26 days would read as a rise');
  assert.deepEqual(months.at(-1), { date: '2026-12-01', start: '2026-12-01', end: '2026-12-24', full: false });
});

test('comparison points line up by place and are never stretched', () => {
  const w = { start: '2026-11-01', end: '2026-11-30' };
  const p = { start: '2026-10-01', end: '2026-10-31' };
  const days = R.previousBuckets(R.bucketsFor(w), w, p, 'day');
  assert.equal(days.length, 30);
  assert.equal(days[0].start, '2026-10-01');
  const march = { start: '2026-03-01', end: '2026-03-31' };
  const feb = { start: '2026-02-01', end: '2026-02-28' };
  const short = R.previousBuckets(R.bucketsFor(march), march, feb, 'day');
  assert.equal(short[27].start, '2026-02-28');
  assert.deepEqual(short.slice(28), [null, null, null]);
  const half = { start: '2026-06-28', end: '2026-12-24' };
  const before = { start: '2025-12-30', end: '2026-06-27' };
  const weeks = R.previousBuckets(R.bucketsFor(half), half, before, 'week');
  assert.equal(weeks.at(-1).end, '2026-06-27');
  assert.ok(weeks.every((b) => b && R.daysIn(b.start, b.end) === 7));
  assert.equal(R.previousBuckets(R.bucketsFor(w), w, null, 'day'), null);
});

test('months of a long range line up with the same months a year before', () => {
  const w = { start: '2025-12-01', end: '2026-12-24' };
  const p = { start: '2024-12-01', end: '2025-12-24' };
  const points = R.bucketsFor(w, 'month');
  const got = R.previousBuckets(points, w, p, 'month');
  assert.deepEqual(got.at(-1), { start: '2025-12-01', end: '2025-12-24' }, 'a running month against the same days');
  assert.deepEqual(got[0], { start: '2024-12-01', end: '2024-12-31' });
  const other = { start: '2024-11-06', end: '2025-11-30' };
  assert.equal(R.previousBuckets(points, w, other, 'month'), null, '24 days are not compared with 30');
});

test('country codes: both ways, with names', () => {
  assert.equal(PAIRS.length, new Set(PAIRS.map((p) => p[0])).size);
  assert.equal(PAIRS.length, new Set(PAIRS.map((p) => p[1])).size);
  assert.equal(twoLetters('usa'), 'US');
  assert.equal(threeLetters('de'), 'deu');
  assert.equal(countryName('gbr'), 'United Kingdom');
  assert.equal(countryName('TH'), 'Thailand');
  assert.equal(countryName('zzz'), 'Not known');
  assert.equal(countryName('(not set)'), 'Not known');
});
