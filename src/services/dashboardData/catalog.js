'use strict';

/**
 * Metrics and dimensions of the Client Dashboard. Pure.
 *
 * config/dashboardCatalog.json is the one list, byte-identical to the
 * frontend's components/dashboards/data/catalog.json (a test on both sides
 * compares them). `add` says how a number may be combined:
 *   sum       may be added up over days and rows
 *   ratio     from its two parts, never averaged
 *   weighted  averaged by impressions
 *   never     asked from the provider for each window (users)
 *   state     the value at the end of the range
 */

const CATALOG = require('../../config/dashboardCatalog.json');

const own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);

const metric = (key) => (own(CATALOG.metrics, key) ? CATALOG.metrics[key] : null);
const dimension = (key) => (own(CATALOG.dimensions, key) ? CATALOG.dimensions[key] : null);

const isSensitive = (key) => !!metric(key)?.sensitive;

/** Metrics that count things over the window (clicks, visits, money, people). */
const isAmount = (key) => ['count', 'money'].includes(metric(key)?.unit) && metric(key).add !== 'state';

/** Which source file answers a metric in a query with this dimension. */
function sourceOf(metricKey, dimensionKey) {
  if (dimensionKey && dimensionKey !== 'date') return dimension(dimensionKey)?.source || null;
  return metric(metricKey)?.source || null;
}

const DIGITS = { count: 2, money: 2, percent: 2, score: 1, position: 1 };

/** A value with the digits the app shows; null stays null. */
function roundValue(key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const f = 10 ** (DIGITS[metric(key)?.unit] ?? 2);
  const r = Math.round(value * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

// Under this many, a percentage says more than the numbers do ("7 to 166").
const PCT_MIN_BASE = 50;

/**
 * One entry of Result.totals. A rate, score or place changes in points only.
 * A percentage needs a base: null when the value before is missing, 0, or a
 * count under 50.
 */
function makeTotal(key, value, previous, extra = {}) {
  const def = metric(key);
  const v = roundValue(key, value);
  const p = roundValue(key, previous);
  const change = v === null || p === null ? null : roundValue(key, v - p);
  let changePct = null;
  if (change !== null && (def?.unit === 'count' || def?.unit === 'money') && p > 0
    && !(def.unit === 'count' && p < PCT_MIN_BASE)) {
    changePct = Math.round((change / p) * 1000) / 10;
  }
  return { value: v, previous: p, change, changePct, ...extra };
}

function queryError(message) {
  return Object.assign(new Error(message), { code: 'DASH_BAD_QUERY', status: 400 });
}

const FILTER_RE = { engine: /^[a-z0-9_]{1,40}$/, device: /^(desktop|mobile|tablet)$/, country: /^[a-z]{3}$/ };

/** Known, well-formed filters only. An unknown value throws DASH_BAD_QUERY. */
function cleanFilters(filters) {
  const out = {};
  if (!filters || typeof filters !== 'object') return out;
  for (const [key, re] of Object.entries(FILTER_RE)) {
    const v = filters[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || !re.test(v)) throw queryError(`Unknown ${key}.`);
    out[key] = v;
  }
  return out;
}

/**
 * One checked query. Metrics must exist and support the dimension: a wrong one
 * throws, because the screen builds queries from this same list. Rows of
 * `changes` and `ai.answer` stand on their own, so they may come without one.
 */
function cleanQuery(query, filters = {}) {
  const q = query && typeof query === 'object' ? query : {};
  if (typeof q.id !== 'string' || !q.id || q.id.length > 80) throw queryError('A query needs an id.');
  const dim = q.dimension === undefined || q.dimension === null ? null : q.dimension;
  if (dim !== null && !dimension(dim)) throw queryError('Unknown dimension.');
  const metrics = [...new Set(Array.isArray(q.metrics) ? q.metrics : [])];
  if (metrics.length > CATALOG.limits.metricsPerQuery) throw queryError('Too many metrics in one query.');
  for (const key of metrics) {
    const def = metric(key);
    if (!def) throw queryError('Unknown metric.');
    if (dim !== null && !def.dimensions.includes(dim)) throw queryError(`${key} cannot be split by ${dim}.`);
  }
  if (metrics.length === 0 && (dim === null || dim === 'date')) throw queryError('A query needs a metric.');
  const limit = q.limit === undefined || q.limit === null ? 10 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > CATALOG.limits.rows) throw queryError('A limit is 1 to 100.');
  return { id: q.id, metrics, dimension: dim, limit, filters: { ...filters, ...cleanFilters(q.filters) } };
}

module.exports = {
  CATALOG,
  PCT_MIN_BASE,
  metric,
  dimension,
  isSensitive,
  isAmount,
  sourceOf,
  roundValue,
  makeTotal,
  cleanFilters,
  cleanQuery,
};
