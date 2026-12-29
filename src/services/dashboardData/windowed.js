'use strict';

/**
 * Shared by the Google and Bing sources: the Result shape, statuses from coded
 * errors, chart points and rows. Pure.
 */

const { metric, isAmount, makeTotal, roundValue } = require('./catalog');
const { parseRange, isDay, minDay, bucketSize, bucketsFor, previousBuckets } = require('./range');

/** Provider errors as Result statuses. */
const STATUS = {
  GSC_NOT_CONNECTED: 'not_connected', GSC_REVOKED: 'needs_reconnect', GSC_PROPERTY_FORBIDDEN: 'needs_reconnect', GSC_QUOTA: 'quota',
  GA4_NOT_CONNECTED: 'not_connected', GA4_NOT_LINKED: 'not_linked', GA4_REVOKED: 'needs_reconnect',
  GA4_PROPERTY_FORBIDDEN: 'needs_reconnect', GA4_QUOTA: 'quota',
  BING_NOT_CONNECTED: 'not_connected', BING_INVALID_KEY: 'needs_reconnect', BING_REVOKED: 'needs_reconnect',
  BING_SITE_NOT_VERIFIED: 'needs_reconnect', BING_NOT_LINKED: 'not_linked', BING_QUOTA: 'quota',
  // Ours, not the provider's: over in seconds.
  DASH_BUSY: 'busy', DASH_BUDGET: 'busy', DASH_UNAVAILABLE: 'unavailable',
};
const statusOf = (err) => STATUS[err?.code] || 'error';
const notesOf = (err) => (/(FORBIDDEN|NOT_VERIFIED)$/.test(err?.code || '') ? ['property_forbidden'] : []);

/** The parsed request of a plan. A plan without one (another source asks) uses its dates. */
function requestOf(plan) {
  const now = plan.now ? new Date(plan.now) : new Date();
  return parseRange(plan.request || { start: plan.range.start, end: plan.range.end }, now);
}

/** Seconds after which a page asks again when we were busy. */
const BUSY_SECONDS = 5;

/** A Result without numbers. `retryAfter`: seconds until it is worth asking again. */
function blank(request, status, { notes = [], asOf = Date.now(), stale = false, retryAfter = null } = {}) {
  return {
    status,
    range: { start: request.start, end: isDay(request.today) ? minDay(request.end, request.today) : request.end },
    previousRange: null,
    dataThrough: null,
    settlingFrom: null,
    currency: null,
    totals: {},
    notes,
    asOf: new Date(asOf).toISOString(),
    stale,
    ...(retryAfter > 0 ? { retryAfter: Math.ceil(retryAfter) } : {}),
  };
}

/** The Result of a question that failed: its status, and when to ask again. */
function failedResult(request, err) {
  const status = statusOf(err);
  const retryAfter = status === 'quota' || status === 'busy' ? err.retryAfter || (status === 'busy' ? BUSY_SECONDS : null) : null;
  return blank(request, status, { notes: notesOf(err), retryAfter });
}

/**
 * Every query of a plan on its own: one that fails costs its own tiles.
 * `plan.ready` hears of each answer at once, so a slow one holds back nobody.
 */
async function eachQuery(plan, request, answer) {
  const pairs = await Promise.all(plan.queries.map(async (q) => {
    let result;
    try {
      result = await answer(q);
    } catch (err) {
      result = failedResult(request, err);
    }
    plan.ready?.(q.id, result);
    return [q.id, result];
  }));
  return Object.fromEntries(pairs);
}

/** { [metric]: total } for the metrics of a query; `current` / `before` are { [metric]: n|null } or null. */
function totalsFor(metrics, current, before) {
  return Object.fromEntries(metrics.map((key) => [key, makeTotal(key, current?.[key] ?? null, before?.[key] ?? null)]));
}

/**
 * Result.series. `read(start, end)` gives { [metric]: n|null } for one point of
 * the window, `readBefore` for one of the comparison. A metric that may never
 * be added keeps one point per day however long the range is.
 */
function seriesFor(metrics, window, previous, read, readBefore) {
  const size = metrics.some((key) => metric(key)?.add === 'never') ? 'day' : bucketSize(window);
  const points = bucketsFor(window, size);
  const partners = previousBuckets(points, window, previous, size);
  const line = (list, of) => {
    const got = list.map((b) => (b ? of(b.start, b.end) : null));
    return Object.fromEntries(metrics.map((key) => [key, got.map((v) => roundValue(key, v?.[key] ?? null))]));
  };
  return {
    dates: points.map((b) => b.date),
    bucket: size,
    values: line(points, read),
    ...(partners && readBefore ? { previous: line(partners, readBefore) } : {}),
  };
}

/** Rows in the order a table shows them: the first amount asked for, most first. */
function sortKey(metrics, fallback) {
  return metrics.find(isAmount) || fallback;
}

const roundAll = (metrics, values) => Object.fromEntries(metrics.map((key) => [key, roundValue(key, values?.[key] ?? null)]));

/**
 * What the shown rows leave out: the total minus the rows, for numbers that may
 * be added. Rates of the rest come from `ratios` ({ [metric]: (rest) => n }).
 * null when nothing is left. A small negative (rows are rounded) is 0.
 */
function restOf(metrics, totals, rows, ratios = {}) {
  const rest = {};
  for (const key of Object.keys(totals)) {
    if (metric(key)?.add !== 'sum' || totals[key] === null || totals[key] === undefined) continue;
    let left = totals[key];
    for (const r of rows) left -= r.values[key] || 0;
    rest[key] = Math.max(0, left);
  }
  const values = Object.fromEntries(metrics.map((key) => [
    key, roundValue(key, ratios[key] ? ratios[key](rest) : (rest[key] ?? null)),
  ]));
  return metrics.some((key) => isAmount(key) && values[key] > 0) ? { values } : null;
}

/** Filters this source cannot use, as notes. */
const unusedFilters = (filters, known) => (Object.keys(filters || {}).some((k) => !known.includes(k)) ? ['filter_not_used'] : []);

/** Device names as people say them. */
const DEVICES = { desktop: 'Computer', mobile: 'Phone', tablet: 'Tablet', 'smart tv': 'TV' };

module.exports = {
  BUSY_SECONDS, requestOf, blank, failedResult, eachQuery, totalsFor, seriesFor, sortKey, roundAll, restOf, unusedFilters, DEVICES,
};
