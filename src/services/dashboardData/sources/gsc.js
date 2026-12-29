'use strict';

/**
 * Google Search Console for the Client Dashboard.
 *
 * One request brings every day Google keeps (about 480) of a property. All
 * totals, comparisons and lines of any range are cut from it, so changing the
 * range asks Google nothing. Lists (queries, pages, countries, devices) are one
 * request per window.
 *
 * What must not go wrong:
 *  - totals never come from rows. Google hides rare queries, and one search can
 *    show two pages. What a list leaves out is `rest`, with a note for queries;
 *  - CTR is clicks / impressions of the window, the position is weighted by
 *    impressions. Neither is ever an average of days. Without impressions there
 *    is no position (null, not 0);
 *  - Google AI (Overviews and AI Mode) is part of all clicks, never added to
 *    them. It starts on 2026-05-18, and a property without it is 'unavailable';
 *  - days before the property's first day are not known, so they are no zeros
 *    and no comparison;
 *  - Google is sometimes a day or two later than usual. Days it has not sent
 *    yet are no zeros: every window ends on the last day that came (the rule of
 *    the Sites page, gscService.snapshotEndDay), with the note `gsc_late`.
 */

const gscService = require('../../gscService');
const cache = require('../cache');
const { connections, keepOptions } = require('../connections');
const { metric } = require('../catalog');
const { addDays, daysIn, windowFor, previousFor, maxDay } = require('../range');
const { countryName } = require('../countries');
const { hostOf } = require('../pageKey');
const {
  requestOf, blank, failedResult, eachQuery, totalsFor, seriesFor, sortKey, roundAll, restOf, unusedFilters, DEVICES,
} = require('../windowed');

const FRESH_MS = 6 * cache.HOUR;
const LATE_FRESH_MS = cache.HOUR; // the missing days can come any time
const AI_SCOPE = 'generativeAi';
const AI_SINCE = metric('gsc.aiClicks').since;
const LIST_ROWS = cache.MAX_ROWS;
const NEAR_ROWS = 25000; // Google sends the most clicked first: page two needs all of them.
const KEEP_ROWS = 1000;
// A quiet site has days without any row. Later than this is a young property.
const FIRST_DAY_SLACK = 7;
const KNOWN_FILTERS = ['device', 'country'];

const LISTS = {
  'gsc.query': { dimensions: ['query'], hidden: true, rest: true },
  'gsc.page': { dimensions: ['page'] },
  'gsc.country': { dimensions: ['country'], rest: true },
  'gsc.device': { dimensions: ['device'], rest: true },
  'gsc.aiPage': { dimensions: ['page'], ai: true },
};

const isFiltered = (filters) => Object.keys(filters).length > 0;
const isAi = (key) => key === 'gsc.aiClicks' || key === 'gsc.aiImpressions';

function filterGroups(filters) {
  const list = [];
  if (filters.device) list.push({ dimension: 'device', operator: 'equals', expression: filters.device.toUpperCase() });
  if (filters.country) list.push({ dimension: 'country', operator: 'equals', expression: filters.country });
  return list.length ? [{ groupType: 'and', filters: list }] : undefined;
}

const usedFilters = (filters = {}) => ({
  ...(filters.device ? { device: filters.device } : {}),
  ...(filters.country ? { country: filters.country } : {}),
});

/** Sum of [clicks, impressions, position] parts as metric values. */
function valuesOf(clicks, impressions, weight, ai) {
  if (ai) return { 'gsc.aiClicks': clicks, 'gsc.aiImpressions': impressions };
  return {
    'gsc.clicks': clicks,
    'gsc.impressions': impressions,
    'gsc.ctr': impressions > 0 ? (clicks / impressions) * 100 : null,
    'gsc.position': impressions > 0 ? weight / impressions : null,
  };
}

/** The values of `start` to `end` from kept days; null when no day of it is known. */
function cut(days, since, start, end, ai = false) {
  if (!since || end < since || end < start) return null;
  let clicks = 0;
  let impressions = 0;
  let weight = 0;
  for (const [date, c, i, p] of days) {
    if (date < start || date > end) continue;
    clicks += c;
    impressions += i;
    weight += p * i;
  }
  return valuesOf(clicks, impressions, weight, ai);
}

/** One request's way to Google and to the kept answers. */
function openProperty(ctx, conns, now) {
  const property = conns.gsc.property;
  const { orgId } = ctx;
  let auth = null;
  const last = gscService.latestFinalDay(now).toISOString().slice(0, 10);
  const oldest = addDays(last, -gscService.GSC_RETENTION_DAYS);
  const who = `org:${orgId}`;
  const groups = [
    ['all', cache.LIMITS.all], [who, cache.LIMITS.org], [`gsc:${orgId}`, cache.LIMITS.gscOrg], [`gsc:${orgId}:${property}`, cache.LIMITS.gscProperty],
  ];

  const ask = (filters, params) => cache.limited(groups, () => {
    auth = auth || gscService.getAuthContext(orgId);
    return cache.withTimeout(auth.then((a) => gscService.querySearchAnalytics(
      orgId, property, { ...params, dimensionFilterGroups: filterGroups(filters) }, a, { timeout: cache.CALL_MS, pause: true },
    )));
  }, { who, later: isFiltered(filters) });

  const keep = (filters, key, alias, load) => {
    const options = keepOptions(ctx, conns, 'gsc', FRESH_MS, { filtered: isFiltered(filters) });
    return cache.cached({
      ...options,
      fresh: (value) => (value.late ? Math.min(options.fresh, LATE_FRESH_MS) : options.fresh),
      key: [conns.gsc.stamp, property, ...key],
      alias: alias ? [conns.gsc.stamp, property, ...alias] : null,
    }, load);
  };

  /** Every kept day: { start, end, late, days: [[date, clicks, impressions, position]] } or { unavailable }. */
  async function daily({ filters = {}, ai = false, end = null } = {}) {
    const name = ['days', ai ? 'ai' : 'web', JSON.stringify(filters)];
    const lastDay = end || last;
    // With `end` the answer must fit the days of another one: no older answer.
    const got = await keep(filters, [...name, lastDay], end ? null : name, async () => {
      const startDate = ai ? maxDay(addDays(lastDay, -gscService.GSC_RETENTION_DAYS), AI_SINCE) : addDays(lastDay, -gscService.GSC_RETENTION_DAYS);
      if (startDate > lastDay) return { start: startDate, end: lastDay, days: [] };
      try {
        const res = await ask(filters, {
          startDate, endDate: lastDay, dimensions: ['date'], rowLimit: 1000, ...(ai ? { type: 'web', scope: AI_SCOPE } : {}),
        });
        const days = (res.rows || [])
          .map((r) => [r.keys[0], r.clicks || 0, r.impressions || 0, r.position || 0])
          .sort((a, b) => (a[0] < b[0] ? -1 : 1));
        // A filter, or the AI numbers, can have no row on the last days. Only
        // the whole site shows that Google is late, and the others follow it.
        const lastSent = end || ai ? lastDay : gscService.snapshotEndDay(res.rows, lastDay);
        return { start: startDate, end: lastSent, late: lastSent < lastDay, days };
      } catch (err) {
        if (ai && isBadRequest(err)) return { unavailable: true, start: startDate, end: lastDay, days: [] };
        throw err;
      }
    });
    return { ...got.value, asOf: got.asOf, stale: got.stale };
  }

  /** Rows of one list for a window and its comparison. */
  function list(dimension, { window, previous, filters = {}, alias }) {
    const def = LISTS[dimension];
    const name = ['list', dimension, JSON.stringify(filters)];
    return keep(
      filters, [...name, window.start, window.end, previous?.start, previous?.end], alias ? [...name, ...alias] : null,
      async () => {
        const of = (w) => (w ? ask(filters, {
          startDate: w.start, endDate: w.end, dimensions: def.dimensions, rowLimit: LIST_ROWS, ...(def.ai ? { type: 'web', scope: AI_SCOPE } : {}),
        }) : null);
        const [now_, before] = await Promise.all([of(window), of(previous)]);
        return { ...packLists(now_, before), window, previous };
      },
    );
  }

  /** Queries at place 4 to 20, those that could bring the most clicks first, with the page that shows. */
  function nearPageOne({ window, previous, filters = {}, alias }) {
    const name = ['near', JSON.stringify(filters)];
    return keep(
      filters, [...name, window.start, window.end, previous?.start, previous?.end], alias ? [...name, ...alias] : null,
      async () => {
        const of = (w) => (w ? ask(filters, {
          startDate: w.start, endDate: w.end, dimensions: ['query', 'page'], rowLimit: NEAR_ROWS,
        }) : null);
        const [res, before] = await Promise.all([of(window), of(previous)]);
        const ranked = gscService.rankStrikingDistance(res.rows || [], { minPos: 4, maxPos: 20, cap: Infinity }).rows
          .sort((a, b) => b.potentialClicks - a.potentialClicks || b.impressions - a.impressions || b.clicks - a.clicks);
        const old = new Map((before?.rows || []).map((r) => [`${r.keys[0]}\n${r.keys[1]}`, r]));
        return {
          window, previous, count: ranked.length,
          rows: ranked.slice(0, KEEP_ROWS / 5).map((r) => {
            const o = old.get(`${r.keyword}\n${r.page}`);
            return {
              query: r.keyword, page: r.page, now: [r.clicks, r.impressions, r.position],
              before: o ? [o.clicks || 0, o.impressions || 0, o.position || 0] : null, potential: r.potentialClicks,
            };
          }),
        };
      },
    );
  }

  return { last, oldest, daily, list, nearPageOne };
}

function isBadRequest(err) {
  const cause = err?.cause || err;
  return Number(cause?.response?.status ?? cause?.status ?? cause?.code) === 400;
}

/** Both lists small enough to keep: the top of now, the top of before, and the partner of each. */
function packLists(now, before) {
  const pack = (r) => [r.keys[0], r.clicks || 0, r.impressions || 0, r.position || 0];
  const current = (now?.rows || []).map(pack);
  const old = (before?.rows || []).map(pack);
  const top = (rows, other) => {
    const names = new Set(other.slice(0, KEEP_ROWS).map((r) => r[0]));
    return rows.filter((r, i) => i < KEEP_ROWS || names.has(r[0]));
  };
  return {
    current: top(current, old),
    before: before ? top(old, current) : null,
    count: current.length,
    complete: current.length < LIST_ROWS,
    beforeComplete: !!before && old.length < LIST_ROWS,
  };
}

/** '/blog/post' for the site's own host, 'docs.site.com/x' for another one. */
function pageLabel(url, site) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  let path = `${u.pathname}${u.search}`;
  try {
    path = decodeURI(path);
  } catch {
    // keep the encoded form
  }
  return hostOf(url) === hostOf(site?.url) ? path : `${u.hostname}${path === '/' ? '' : path}`;
}

function rowNames(dimension, key, site) {
  if (dimension === 'gsc.page' || dimension === 'gsc.aiPage') return { key, label: pageLabel(key, site), meta: { url: key } };
  if (dimension === 'gsc.country') {
    const code = String(key).toLowerCase();
    return { key: code, label: countryName(code) };
  }
  if (dimension === 'gsc.device') {
    const code = String(key).toLowerCase();
    return { key: code, label: DEVICES[code] || code };
  }
  return { key, label: key };
}

/**
 * The windows of a request for this property. `base` is the answer without
 * filters: it knows the first day of the property.
 */
function windowsOf(base, request, compare) {
  const first = base.days.length ? base.days[0][0] : null;
  const since = first && daysIn(base.start, first) - 1 <= FIRST_DAY_SLACK ? base.start : first;
  const window = windowFor(request, { lastDay: base.end, oldestDay: base.start });
  if (!window) return { window: null, since, note: request.start > base.end ? 'range_too_new' : 'range_too_old' };
  let previous = previousFor(request, window, compare, { oldestDay: base.start });
  const notes = base.late ? ['gsc_late'] : [];
  const slack = (day) => since && since > day && daysIn(day, since) - 1 > FIRST_DAY_SLACK;
  if (window.cut || slack(window.start)) notes.push('range_cut');
  if (previous && (!since || slack(previous.start))) {
    previous = null;
    notes.push('previous_incomplete');
  } else if (!previous && compare !== 'none') notes.push('previous_incomplete');
  return { window: { start: window.start, end: window.end }, previous, since, notes };
}

/** The AI numbers need the comparison to start after Google's first day of them. */
const aiPrevious = (previous) => (previous && previous.start >= AI_SINCE ? previous : null);

async function answerTotals(q, job) {
  const { base, w, stats } = job;
  const { window, since } = w;
  const wantsAi = q.metrics.some(isAi);
  const wantsAll = q.metrics.some((key) => !isAi(key));
  const filters = usedFilters(q.filters);
  const filtered = isFiltered(filters);
  const [web, ai] = await Promise.all([
    wantsAll && filtered ? stats({ filters, end: base.end }) : base,
    wantsAi ? stats({ filters, ai: true, end: base.end }) : null,
  ]);
  if (ai?.unavailable && !wantsAll) return blank(job.request, 'unavailable', ai);

  const notes = [...w.notes, ...unusedFilters(q.filters, KNOWN_FILTERS)];
  const aiSince = since ? maxDay(since, AI_SINCE) : null;
  if (ai && !ai.unavailable && window.start < AI_SINCE && !notes.includes('range_cut')) notes.push('range_cut');
  if (ai && w.previous && !aiPrevious(w.previous) && !notes.includes('previous_incomplete')) notes.push('previous_incomplete');

  const read = (start, end) => ({
    ...(wantsAll ? cut(web.days, since, start, end) : null),
    ...(ai && !ai.unavailable ? cut(ai.days, aiSince, start, end, true) : null),
  });
  const readBefore = (start, end) => {
    const v = read(start, end);
    if (!aiPrevious(w.previous)) { v['gsc.aiClicks'] = null; v['gsc.aiImpressions'] = null; }
    return v;
  };
  const current = read(window.start, window.end);
  const before = w.previous ? readBefore(w.previous.start, w.previous.end) : null;
  // Nothing at all: the page says so. A filter without results is a real 0.
  const everyday = cut(base.days, since, window.start, window.end);
  const empty = !everyday || everyday['gsc.impressions'] === 0;
  return {
    ...head(empty ? 'empty' : 'ok', window, wantsAll || aiPrevious(w.previous) ? w.previous : null, base, [web, ai], notes),
    totals: totalsFor(q.metrics, current, before),
    ...(q.dimension === 'date' ? { series: seriesFor(q.metrics, window, w.previous, read, readBefore) } : {}),
  };
}

function head(status, window, previous, base, parts, notes) {
  const used = parts.filter(Boolean);
  return {
    status,
    range: window,
    previousRange: previous,
    dataThrough: base.end,
    settlingFrom: null, // only final data is asked for
    currency: null,
    notes: [...new Set(notes)],
    asOf: new Date(Math.min(...used.map((p) => p.asOf))).toISOString(),
    stale: used.some((p) => p.stale),
  };
}

const partsOf = (row, ai) => valuesOf(row[1], row[2], row[3] * row[2], ai);

/** What a list knows about a row that is missing from the other window. */
function missing(def, complete, metrics) {
  // A query can be missing because Google hides it. Then it is not known.
  if (def.hidden || !complete) return null;
  return Object.fromEntries(metrics.map((key) => [key, metric(key).add === 'sum' ? 0 : null]));
}

async function answerRows(q, job) {
  const { prop, base, w, stats, request, compare, site } = job;
  const def = LISTS[q.dimension];
  const filters = usedFilters(q.filters);
  const alias = request.days ? [request.preset, compare] : null;
  const ai = !!def?.ai;
  const days = await (ai || isFiltered(filters) ? stats({ filters, ai, end: base.end }) : base);
  if (days.unavailable) return blank(request, 'unavailable', days);

  const near = q.dimension === 'gsc.nearPageOne';
  let previous = ai ? aiPrevious(w.previous) : w.previous;
  let window = w.window;
  const notes = [...w.notes, ...unusedFilters(q.filters, KNOWN_FILTERS)];
  if (ai && window.start < AI_SINCE) {
    if (window.end < AI_SINCE) return blank(request, 'empty', { ...days, notes: ['range_too_old'] });
    window = { start: AI_SINCE, end: window.end };
    notes.push('range_cut');
  }
  const got = await (near
    ? prop.nearPageOne({ window, previous, filters, alias })
    : prop.list(q.dimension, { window, previous, filters, alias }));
  const list = got.value;
  // An older answer is about its own days: the totals beside it are cut to the same ones.
  ({ window, previous } = list);
  const since = ai && w.since ? maxDay(w.since, AI_SINCE) : w.since;
  const total = cut(days.days, since, window.start, window.end, ai);
  const before = previous ? cut(days.days, since, previous.start, previous.end, ai) : null;

  let rows;
  let count;
  if (near) {
    count = list.count;
    rows = list.rows.map((r) => ({
      key: r.query, label: r.query, sub: pageLabel(r.page, site),
      values: roundAll(q.metrics, valuesOf(r.now[0], r.now[1], r.now[2] * r.now[1])),
      ...(previous ? { previous: r.before ? roundAll(q.metrics, valuesOf(r.before[0], r.before[1], r.before[2] * r.before[1])) : null } : {}),
      meta: { url: r.page, potential: r.potential },
    }));
  } else {
    count = list.count;
    const by = sortKey(q.metrics, ai ? 'gsc.aiClicks' : 'gsc.clicks');
    const second = ai ? 'gsc.aiImpressions' : 'gsc.impressions';
    const old = new Map((list.before || []).map((r) => [r[0], r]));
    rows = list.current
      .map((r) => ({ r, v: partsOf(r, ai) }))
      .sort((a, b) => b.v[by] - a.v[by] || b.v[second] - a.v[second] || (a.r[0] < b.r[0] ? -1 : 1))
      .slice(0, q.limit)
      .map(({ r, v }) => {
        const o = old.get(r[0]);
        const { meta, ...names } = rowNames(q.dimension, r[0], site);
        return {
          ...names,
          values: roundAll(q.metrics, v),
          ...(previous ? { previous: o ? roundAll(q.metrics, partsOf(o, ai)) : missing(def, list.beforeComplete, q.metrics) } : {}),
          ...(meta ? { meta } : {}),
        };
      });
  }
  rows = rows.slice(0, q.limit);

  let rest = null;
  if (def?.rest && total) {
    // Rates of the rest need its clicks and impressions, asked for or not.
    const shown = new Set(rows.map((r) => r.key));
    const full = list.current.filter((r) => shown.has(rowNames(q.dimension, r[0], site).key)).map((r) => ({ values: partsOf(r, ai) }));
    rest = restOf(q.metrics, total, full, {
      'gsc.ctr': (left) => (left['gsc.impressions'] > 0 ? (left['gsc.clicks'] / left['gsc.impressions']) * 100 : null),
      'gsc.position': () => null,
    });
    if (rest && def.hidden) notes.push('gsc_hidden_queries');
  }
  return {
    ...head(rows.length ? 'ok' : 'empty', window, previous, base, [days, got], notes),
    totals: totalsFor(q.metrics, total, before),
    rows,
    ...(rest ? { rest } : {}),
    ...(count > rows.length ? { truncated: true } : {}),
  };
}

async function open(ctx, plan) {
  const now = plan.now ? new Date(plan.now) : new Date();
  const request = requestOf(plan);
  const compare = plan.compare || 'previous';
  const conns = await connections(ctx);
  if (conns.gsc.status !== 'ok') return { request, status: conns.gsc.status };
  const prop = openProperty(ctx, conns, now);
  const base = await prop.daily();
  const w = windowsOf(base, request, compare);
  const stats = (o) => prop.daily(o);
  return { request, compare, status: 'ok', prop, base, w, stats, site: conns.site };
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
  if (!job.w.window) return all('empty', { ...job.base, notes: [job.w.note] });
  return eachQuery(plan, job.request, (q) => (q.dimension && q.dimension !== 'date' ? answerRows(q, job) : answerTotals(q, job)));
}

/**
 * Both windows of one list as plain rows, for "what changed" and the reports:
 * { range, previousRange, current, previous, count, complete, previousComplete },
 * a row is { key, clicks, impressions, ctr, position }. A page or query that
 * is gone now is only in `previous`. null when the source has no answer;
 * a provider error is thrown with its code.
 */
async function lists(ctx, plan, dimension) {
  const job = await open(ctx, plan);
  const def = LISTS[dimension];
  if (job.status !== 'ok' || !job.w.window || !def) return null;
  const previous = def.ai ? aiPrevious(job.w.previous) : job.w.previous;
  const window = def.ai ? { start: maxDay(job.w.window.start, AI_SINCE), end: job.w.window.end } : job.w.window;
  if (window.start > window.end) return null;
  const filters = usedFilters(plan.filters);
  const got = await job.prop.list(dimension, {
    window, previous, filters, alias: job.request.days ? [job.request.preset, job.compare] : null,
  });
  const row = ([key, clicks, impressions, position]) => ({
    key, clicks, impressions,
    ctr: impressions > 0 ? Math.round((clicks / impressions) * 10000) / 100 : null,
    position: impressions > 0 && !def.ai ? Math.round(position * 10) / 10 : null,
  });
  const v = got.value;
  return {
    range: v.window, previousRange: v.previous,
    current: v.current.map(row), previous: v.before ? v.before.map(row) : null,
    count: v.count, complete: v.complete, previousComplete: v.beforeComplete,
  };
}

async function state(ctx) {
  const { gsc } = await connections(ctx);
  return { status: gsc.status, name: gsc.name };
}

module.exports = { run, state, lists };
