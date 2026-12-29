'use strict';

/**
 * Google Analytics (GA4) for the Client Dashboard.
 *
 * Three views of one property: the whole site, visits from unpaid search
 * (session channel Organic Search) and visits from AI assistants (our list of
 * sources or GA4's own AI channel, as on the Sites page). Each view is two
 * requests per range: the totals and the days, now and before. Every split
 * (channel, page, device, country, source, assistant) is one more.
 *
 * What must not go wrong:
 *  - users are never added up: GA4 is asked for each total, and a chart of
 *    users keeps one point per day;
 *  - sessions of a range come from GA4's own total, not from the days: a visit
 *    over midnight is in two days;
 *  - organic and AI are part of the whole site and never added to each other;
 *  - AI visits are a lower bound (an app that sends no referrer reads as
 *    Direct), so every AI number carries a note;
 *  - the last two days can still change (settlingFrom). In a week or less they
 *    are a big part of the number, so a fall there can be too early to call
 *    (note `ga4_settling`);
 *  - a site that tracks no money has no revenue (null), not a revenue of 0;
 *  - GA4 says when it hid small numbers, used a sample or put rows together:
 *    those are notes.
 */

const ga4Service = require('../../ga4Service');
const { assistantForSource, normalizeSource, listAssistants, GA4_AI_CHANNEL } = require('../../aiReferrers');
const cache = require('../cache');
const { connections, keepOptions } = require('../connections');
const { metric } = require('../catalog');
const { addDays, daysIn, windowFor, previousFor } = require('../range');
const { twoLetters, threeLetters, countryName } = require('../countries');
const {
  requestOf, blank, failedResult, eachQuery, totalsFor, seriesFor, sortKey, roundAll, restOf, unusedFilters, DEVICES,
} = require('../windowed');

const FRESH_MS = 3 * cache.HOUR;
const OLD_FRESH_MS = 24 * cache.HOUR;
const SETTLE_DAYS = 2;
const SHORT_DAYS = 7;
// GA4 keeps standard reports without end. A comparison of 480 days with the
// 480 days before is the longest question.
const KEEP_DAYS = 3 * 366;
const FIRST_DAY_SLACK = 7;
const LIST_ROWS = 2500;
const KEEP_ROWS = 1000;
const HIDDEN_SHARE = 0.02;
const KNOWN_FILTERS = ['device', 'country'];

// metric -> [view, field of a row]
const FIELDS = {
  'ga4.sessions': ['all', 'sessions'],
  'ga4.users': ['all', 'totalUsers'],
  'ga4.engagementRate': ['all', 'engagementRate'],
  'ga4.keyEvents': ['all', 'keyEvents'],
  'ga4.revenue': ['all', 'totalRevenue'],
  'ga4.organicSessions': ['organic', 'sessions'],
  'ga4.organicKeyEvents': ['organic', 'keyEvents'],
  'ga4.organicRevenue': ['organic', 'totalRevenue'],
  'ga4.aiSessions': ['ai', 'sessions'],
  'ga4.aiKeyEvents': ['ai', 'keyEvents'],
  'ga4.aiRevenue': ['ai', 'totalRevenue'],
};
// Order of the numbers in a kept row.
const COLUMNS = ['sessions', 'engagedSessions', 'keyEvents', 'totalRevenue', 'totalUsers'];

const LISTS = {
  'ga4.channel': 'sessionDefaultChannelGroup',
  'ga4.landingPage': 'landingPage',
  'ga4.device': 'deviceCategory',
  'ga4.country': 'countryId',
  'ga4.source': 'sessionSource',
  'ga4.assistant': 'sessionSource',
};

const isMoney = (key) => metric(key)?.unit === 'money';
const viewsOf = (metrics) => [...new Set(metrics.map((key) => FIELDS[key]?.[0]).filter(Boolean))];

const usedFilters = (filters = {}) => ({
  ...(filters.device ? { device: filters.device } : {}),
  ...(filters.country ? { country: filters.country } : {}),
});

function filterFor(view, filters) {
  const exact = (fieldName, value) => ({ filter: { fieldName, stringFilter: { matchType: 'EXACT', value, caseSensitive: false } } });
  const list = [ga4Service.channelFilter(view === 'all' ? null : view)];
  if (filters.device) list.push(exact('deviceCategory', filters.device));
  if (filters.country) list.push(exact('countryId', twoLetters(filters.country) || filters.country));
  const used = list.filter(Boolean);
  return used.length > 1 ? { andGroup: { expressions: used } } : used[0];
}

const rowOf = (r) => COLUMNS.map((c) => r[c] || 0);
const addRows = (a, b) => (a ? a.map((v, i) => v + b[i]) : [...b]);

/** A kept row as values of one view. `money` false: this property tracks none. */
function valuesOf(row, view, metrics, money = true) {
  const out = {};
  for (const key of metrics) {
    const [v, field] = FIELDS[key] || [];
    if (v !== view) continue;
    if (!row) out[key] = null;
    else if (field === 'engagementRate') out[key] = row[0] > 0 ? (row[1] / row[0]) * 100 : null;
    else out[key] = isMoney(key) && !money ? null : row[COLUMNS.indexOf(field)];
  }
  return out;
}

/** What GA4 says about its own answer, as notes. */
function notesIn(...answers) {
  const notes = [];
  for (const a of answers) {
    const m = a?.metadata || {};
    if (m.subjectToThresholding) notes.push('ga4_threshold');
    if ((m.samplingMetadatas || []).length) notes.push('ga4_sampled');
    if (m.dataLossFromOtherRow) notes.push('ga4_other_row');
  }
  return [...new Set(notes)];
}

function openProperty(ctx, conns, now) {
  const { property } = conns.ga4;
  const { orgId } = ctx;
  let auth = null;
  const who = `org:${orgId}`;
  const groups = [['all', cache.LIMITS.all], [who, cache.LIMITS.org], [`ga4:${orgId}:${property}`, cache.LIMITS.ga4Property]];
  const metrics = COLUMNS.map((name) => ({ name }));

  const isFiltered = (filters) => Object.keys(filters).length > 0;
  const ask = (filters, body) => cache.limited(groups, () => {
    auth = auth || ga4Service.getAuthContext(orgId);
    return cache.withTimeout(auth.then((a) => ga4Service.runReport(a, property, body, { timeout: cache.CALL_MS })));
  }, { who, later: isFiltered(filters) });

  const keep = (filters, fresh, key, alias, load) => cache.cached({
    ...keepOptions(ctx, conns, 'ga4', fresh, { filtered: isFiltered(filters) }),
    key: [conns.ga4.stamp, property, ...key],
    alias: alias ? [conns.ga4.stamp, property, ...alias] : null,
  }, load);

  /** The property's time zone and currency: its days and its money. */
  async function about() {
    const got = await keep({}, OLD_FRESH_MS, ['about'], null, async () => {
      const res = await ask({}, { dateRanges: [{ startDate: 'yesterday', endDate: 'yesterday' }], metrics: [{ name: 'sessions' }], returnPropertyQuota: true });
      return ga4Service.metaOf(res);
    });
    return got.value;
  }

  const rangesOf = (w) => [
    { startDate: w.window.start, endDate: w.window.end, name: 'current' },
    ...(w.previous ? [{ startDate: w.previous.start, endDate: w.previous.end, name: 'previous' }] : []),
  ];
  const freshFor = (w) => (daysIn(w.window.end, w.yesterday) > 3 ? OLD_FRESH_MS : FRESH_MS);
  const keyOf = (w) => [w.window.start, w.window.end, w.previous?.start, w.previous?.end];
  const isBefore = (r) => r.dateRange === 'previous';

  /** Totals and days of one view: { window, previous, total, before, days, beforeDays, notes, currency }. */
  async function overview(view, w, filters, alias) {
    const name = ['overview', view, JSON.stringify(filters)];
    const got = await keep(filters, freshFor(w), [...name, ...keyOf(w)], alias ? [...name, ...alias] : null, async () => {
      const dimensionFilter = filterFor(view, filters);
      const body = { dateRanges: rangesOf(w), metrics, ...(dimensionFilter ? { dimensionFilter } : {}) };
      const [totals, days] = await Promise.all([
        ask(filters, { ...body, returnPropertyQuota: true }),
        ask(filters, { ...body, dimensions: [{ name: 'date' }], limit: 2000 }),
      ]);
      const rows = ga4Service.parseRows(totals);
      const daily = ga4Service.parseRows(days);
      const line = (list) => list.map((r) => [`${r.date.slice(0, 4)}-${r.date.slice(4, 6)}-${r.date.slice(6, 8)}`, ...rowOf(r)])
        .sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const total = rows.find((r) => !isBefore(r));
      const before = rows.find(isBefore);
      return {
        window: w.window, previous: w.previous,
        // GA4 leaves the row out when nothing was measured: that is a 0.
        total: rowOf(total || {}),
        before: w.previous ? rowOf(before || {}) : null,
        days: line(daily.filter((r) => !isBefore(r))),
        beforeDays: w.previous ? line(daily.filter(isBefore)) : null,
        notes: notesIn(totals, days),
        currency: ga4Service.metaOf(totals, days).currencyCode,
      };
    });
    return { ...got.value, asOf: got.asOf, stale: got.stale };
  }

  /** Rows of one split and view: { window, previous, rows, before, count, complete, beforeComplete, other, notes }. */
  async function list(dimension, view, w, filters, alias) {
    const field = LISTS[dimension];
    const name = ['list', dimension, view, JSON.stringify(filters)];
    const got = await keep(filters, freshFor(w), [...name, ...keyOf(w)], alias ? [...name, ...alias] : null, async () => {
      const dimensionFilter = filterFor(view, filters);
      const of = (range) => (range ? ask(filters, {
        dateRanges: [{ startDate: range.start, endDate: range.end }],
        dimensions: [{ name: field }],
        metrics,
        ...(dimensionFilter ? { dimensionFilter } : {}),
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: LIST_ROWS,
      }) : null);
      // Two questions: with both dates in one, the limit counts the rows of both.
      const [res, old] = await Promise.all([of(w.window), of(w.previous)]);
      const pack = (answer) => {
        const byKey = new Map();
        for (const r of ga4Service.parseRows(answer || {})) {
          const key = groupKey(dimension, r[field]);
          byKey.set(key, addRows(byKey.get(key), rowOf(r)));
        }
        const other = byKey.get('(other)') || null;
        byKey.delete('(other)');
        return { rows: [...byKey].map(([key, row]) => [key, ...row]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)), other };
      };
      const cur = pack(res);
      const prev = pack(old);
      const top = (rows, others) => {
        const names = new Set(others.slice(0, KEEP_ROWS).map((r) => r[0]));
        return rows.filter((r, i) => i < KEEP_ROWS || names.has(r[0]));
      };
      const full = (answer) => (answer?.rows || []).length < LIST_ROWS;
      return {
        window: w.window, previous: w.previous,
        rows: top(cur.rows, prev.rows), before: old ? top(prev.rows, cur.rows) : null,
        count: cur.rows.length, complete: full(res) && !cur.other, beforeComplete: !!old && full(old) && !prev.other,
        notes: notesIn(res, old),
      };
    });
    return { ...got.value, asOf: got.asOf, stale: got.stale };
  }

  return {
    about, overview, list, yesterday: (tz) => addDays(ga4Service.todayIn(tz, now), -1),
  };
}

function groupKey(dimension, value) {
  const v = value === undefined || value === null || value === '' ? '(not set)' : String(value);
  if (v === '(other)') return v;
  if (dimension === 'ga4.assistant') return assistantForSource(v).id;
  if (dimension === 'ga4.country') return threeLetters(v) || '(not set)';
  if (dimension === 'ga4.landingPage') return v === '(not set)' ? v : v.replace(/(.)\/+$/, '$1');
  if (dimension === 'ga4.device') return v.toLowerCase();
  return v;
}

const ASSISTANT_LABELS = new Map(listAssistants().map((a) => [a.id, a.label]));

function labelOf(dimension, key) {
  if (key === '(not set)') return 'Not known';
  if (dimension === 'ga4.assistant') return ASSISTANT_LABELS.get(key) || 'Other AI';
  if (dimension === 'ga4.country') return countryName(key);
  if (dimension === 'ga4.device') return DEVICES[key] || key;
  if (dimension === 'ga4.source') return key === '(direct)' ? 'Direct' : normalizeSource(key) || key;
  // Google finds fewer visits from AI than our list of sources: next to our number its own needs its name.
  if (dimension === 'ga4.channel' && key === GA4_AI_CHANNEL) return "AI (Google's count)";
  if (dimension === 'ga4.landingPage') {
    try {
      return decodeURI(key);
    } catch {
      return key;
    }
  }
  return key;
}

/** Windows of a request in the property's own days. */
function windowsOf(request, compare, yesterday) {
  const oldestDay = addDays(yesterday, -KEEP_DAYS);
  const window = windowFor(request, { lastDay: yesterday, oldestDay });
  if (!window) return { window: null, note: request.start > yesterday ? 'range_too_new' : 'range_too_old' };
  return {
    window: { start: window.start, end: window.end },
    previous: previousFor(request, window, compare, { oldestDay }),
    yesterday,
    notes: window.cut ? ['range_cut'] : [],
  };
}

const sameDays = (a, b) => a.window.start === b.window.start && a.window.end === b.window.end
  && a.previous?.start === b.previous?.start && a.previous?.end === b.previous?.end;

/** Every answer of a query about the same days: an older one is asked again when they differ. */
async function together(asks) {
  const got = await Promise.all(asks.map((ask) => ask(true)));
  if (got.every((g) => sameDays(g, got[0]))) return got;
  return Promise.all(asks.map((ask) => ask(false)));
}

async function open(ctx, plan) {
  const now = plan.now ? new Date(plan.now) : new Date();
  const request = requestOf(plan);
  const compare = plan.compare || 'previous';
  const conns = await connections(ctx);
  if (conns.ga4.status !== 'ok') return { request, status: conns.ga4.status };
  const prop = openProperty(ctx, conns, now);
  const about = await prop.about();
  const w = windowsOf(request, compare, prop.yesterday(about.timeZone));
  return { request, compare, status: 'ok', prop, about, w, alias: request.days ? [request.preset, compare] : null };
}

/** True when a window starts more than a week before the property's first day with visits. */
const startsLate = (days, start) => !days.length || daysIn(start, days[0][0]) - 1 > FIRST_DAY_SLACK;
/** Days before the property counted anything are not known: no comparison with them. */
const compares = (site) => !!site.previous && !startsLate(site.beforeDays, site.previous.start);

async function answer(q, job) {
  const { prop, w, about, request } = job;
  const filters = usedFilters(q.filters);
  const views = viewsOf(q.metrics);
  const split = q.dimension && q.dimension !== 'date' ? q.dimension : null;
  const alias = (use) => (use ? job.alias : null);

  // The whole site without filters is always read: it knows the first day of
  // the property and if it tracks money.
  const got = await together([
    (old) => prop.overview('all', w, {}, alias(old)),
    ...views.map((v) => (old) => prop.overview(v, w, filters, alias(old))),
    ...(split ? views.map((v) => (old) => prop.list(split, v, w, filters, alias(old))) : []),
  ]);
  const site = got[0];
  const view = Object.fromEntries(views.map((v, i) => [v, got[1 + i]]));
  const lists = split ? Object.fromEntries(views.map((v, i) => [v, got[1 + views.length + i]])) : null;

  const { window } = site;
  const notes = [...w.notes, ...unusedFilters(q.filters, KNOWN_FILTERS), ...got.slice(1).flatMap((g) => g.notes)];
  if (views.includes('ai')) notes.push('ga4_ai_lower_bound');
  const compareOk = compares(site);
  if (site.previous ? !compareOk : job.compare !== 'none') notes.push('previous_incomplete');
  const known = site.days.length > 0;
  const cut = known && !compareOk && startsLate(site.days, window.start);
  if (cut) notes.push('range_cut');
  const since = cut ? site.days[0][0] : window.start;

  const money = site.total[3] !== 0 || (site.before?.[3] || 0) !== 0;
  if (q.metrics.some(isMoney) && !money) notes.push('ga4_no_revenue');
  const values = (rowFor) => Object.assign({}, ...views.map((v) => valuesOf(rowFor(v), v, q.metrics, money)));

  const current = known ? values((v) => view[v].total) : null;
  const before = compareOk ? values((v) => view[v].before) : null;
  const previous = compareOk ? site.previous : null;
  const settling = addDays(w.yesterday, -(SETTLE_DAYS - 1));
  const moving = window.end >= settling;
  if (moving && previous && daysIn(window.start, window.end) <= SHORT_DAYS) notes.push('ga4_settling');
  const result = {
    status: known ? 'ok' : 'empty',
    range: window,
    previousRange: previous,
    dataThrough: request.days ? window.end : w.yesterday, // an older answer ends on its own day
    settlingFrom: moving ? (settling > window.start ? settling : window.start) : null,
    currency: q.metrics.some(isMoney) ? (site.currency || about.currencyCode || null) : null,
    totals: totalsFor(q.metrics, current, before),
    notes: null,
    asOf: new Date(Math.min(...got.map((g) => g.asOf))).toISOString(),
    stale: got.some((g) => g.stale),
  };

  if (q.dimension === 'date') {
    const sumOf = (days, first) => {
      const byDate = new Map(days.map((r) => [r[0], r.slice(1)]));
      return (start, end) => {
        if (end < first) return null;
        let sum = COLUMNS.map(() => 0);
        for (let d = start; d <= end; d = addDays(d, 1)) if (byDate.has(d)) sum = addRows(sum, byDate.get(d));
        return sum;
      };
    };
    const reader = (field, first) => {
      const sums = Object.fromEntries(views.map((v) => [v, sumOf(view[v][field] || [], first)]));
      return (start, end) => values((v) => sums[v](start, end));
    };
    if (known) result.series = seriesFor(q.metrics, window, previous, reader('days', since), previous ? reader('beforeDays', previous.start) : null);
  } else if (split) {
    Object.assign(result, rowsOf(q, { split, views, view, lists, money, compareOk }));
    if (known && !result.rows.length) result.status = 'empty';
  }
  result.notes = [...new Set(notes)];
  return result;
}

function rowsOf(q, { split, views, view, lists, money, compareOk }) {
  const by = sortKey(q.metrics, views.includes('all') ? 'ga4.sessions' : q.metrics[0]);
  const lead = FIELDS[by]?.[0] || views[0];
  const maps = (field) => Object.fromEntries(views.map((v) => [v, new Map((lists[v][field] || []).map((r) => [r[0], r.slice(1)]))]));
  const now = maps('rows');
  const old = compareOk ? maps('before') : null;
  const zero = COLUMNS.map(() => 0);
  /** A key GA4 did not send: 0 when the list was whole, else not known. */
  const read = (map, v, key, whole) => map[v].get(key) || (whole ? zero : null);
  const valuesAt = (map, key, field) => Object.assign({}, ...views.map((v) => valuesOf(read(map, v, key, lists[v][field]), v, q.metrics, money)));

  const keys = lists[lead].rows.map((r) => r[0]);
  const rows = keys
    .map((key) => ({ key, values: valuesAt(now, key, 'complete') }))
    .sort((a, b) => (b.values[by] ?? -1) - (a.values[by] ?? -1))
    .slice(0, q.limit)
    .map(({ key, values }) => ({
      key,
      label: labelOf(split, key),
      values: roundAll(q.metrics, values),
      ...(old ? { previous: roundAll(q.metrics, valuesAt(old, key, 'beforeComplete')) } : {}),
    }));

  const total = Object.assign({}, ...views.map((v) => valuesOf(view[v].total, v, q.metrics, money)));
  // The engagement of the rest needs its own parts, asked for or not.
  let engaged = view.all ? view.all.total[1] : 0;
  let sessions = view.all ? view.all.total[0] : 0;
  for (const r of rows) {
    const part = now.all?.get(r.key);
    if (part) { sessions -= part[0]; engaged -= part[1]; }
  }
  const more = lists[lead].count > rows.length || !lists[lead].complete;
  const rest = restOf(q.metrics, total, rows, { 'ga4.engagementRate': () => (sessions > 0 ? (engaged / sessions) * 100 : null) });
  // Without a cut list the rest is what GA4 hid; a few visits over midnight are not worth a row.
  const shown = rest && (more || rest.values[by] > (total[by] || 0) * HIDDEN_SHARE);
  return { rows, ...(shown ? { rest } : {}), ...(more ? { truncated: true } : {}) };
}

async function run(ctx, plan) {
  let job;
  try {
    job = await open(ctx, plan);
  } catch (err) {
    const result = failedResult(requestOf(plan), err);
    return Object.fromEntries(plan.queries.map((q) => [q.id, result]));
  }
  const all = (status, over) => Object.fromEntries(plan.queries.map((q) => [q.id, blank(job.request, status, over)]));
  if (job.status !== 'ok') return all(job.status);
  if (!job.w.window) return all('empty', { notes: [job.w.note] });
  return eachQuery(plan, job.request, (q) => answer(q, job));
}

/**
 * Both windows of one split as plain rows, for "what changed" and the reports:
 * { range, previousRange, current, previous, count, complete, previousComplete },
 * a row is { key, label, sessions, keyEvents, revenue }. view: 'all' |
 * 'organic' | 'ai'. Among the channels the visits from AI are our count, the
 * one of `ga4.aiSessions`, never the smaller one of Google's own channel. `previous` is null when the property did not count yet in
 * the time before, as in the totals. null when the source has no answer; a
 * provider error is thrown with its code.
 */
async function lists(ctx, plan, dimension, view = 'all') {
  const job = await open(ctx, plan);
  if (job.status !== 'ok' || !job.w.window || !LISTS[dimension]) return null;
  const alias = (use) => (use ? job.alias : null);
  const filters = usedFilters(plan.filters);
  const channels = dimension === 'ga4.channel' && view === 'all';
  const [site, v, ai] = await together([
    (old) => job.prop.overview('all', job.w, {}, alias(old)),
    (old) => job.prop.list(dimension, view, job.w, filters, alias(old)),
    ...(channels ? [(old) => job.prop.overview('ai', job.w, filters, alias(old))] : []),
  ]);
  const ours = (rows, total) => (channels && rows ? [...rows.filter((r) => r[0] !== GA4_AI_CHANNEL), ...(total && total[0] > 0 ? [['ai', ...total]] : [])] : rows);
  const current = ours(v.rows, ai?.total);
  const before = compares(site) ? ours(v.before, ai?.before) : null;
  const row = ([key, sessions, , keyEvents, revenue]) => ({ key, label: channels && key === 'ai' ? 'AI assistants' : labelOf(dimension, key), sessions, keyEvents, revenue });
  return {
    range: v.window, previousRange: before ? v.previous : null,
    current: current.map(row), previous: before ? before.map(row) : null,
    count: v.count, complete: v.complete, previousComplete: !!before && v.beforeComplete,
  };
}

async function state(ctx) {
  const { ga4 } = await connections(ctx);
  return { status: ga4.status, name: ga4.name };
}

module.exports = { run, state, lists };
