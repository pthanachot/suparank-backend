'use strict';

/**
 * Small helpers for the sources that answer from our own database (AI Tracker,
 * AI Visits, articles, crawl, joined pages, changes): the empty Result, rows in
 * order, and values cut into the points of a chart.
 */

const crypto = require('crypto');
const cache = require('./cache');
const { metric } = require('./catalog');
const { bucketSize, bucketsFor, previousBuckets } = require('./range');

/** A Result with nothing in it yet (notes/spec-data.md section 2). */
function baseResult(plan, over = {}) {
  return {
    status: 'ok',
    range: { start: plan.range.start, end: plan.range.end },
    previousRange: plan.previousRange ? { start: plan.previousRange.start, end: plan.previousRange.end } : null,
    dataThrough: null,
    settlingFrom: null,
    currency: null,
    totals: {},
    notes: [],
    asOf: new Date().toISOString(),
    stale: false,
    ...over,
  };
}

/** The same status for every query of the plan. */
function sameForAll(plan, status, over = {}) {
  return Object.fromEntries(plan.queries.map((q) => [q.id, baseResult(plan, { status, ...over })]));
}

const whole = (r) => r.status !== 'error' && !(r.notes || []).includes('source_missing');

/**
 * One query at a time: a query that fails gets status 'error' and the others
 * keep their answer. With `ctx`, an answer is kept in memory for `fresh` ms.
 * `stamp` names the state of the data (the newest scan): a new one is a new
 * question, so it counts at once. An answer that lacks a source which did not
 * answer is not kept: the next question may find it.
 */
async function answerEach(plan, answer, { source, ctx = null, stamp = '', fresh = 0 } = {}) {
  const kept = async (q) => {
    if (!ctx?.orgId || !fresh) return answer(q);
    const { value } = await cache.cached({
      key: [ctx.workspaceId, stamp, q.dimension, q.metrics.join(','), q.limit, JSON.stringify(q.filters || {}),
        plan.range.start, plan.range.end, plan.previousRange?.start, plan.previousRange?.end],
      orgId: ctx.orgId, workspaceId: ctx.workspaceId, source, fresh, keep: fresh, keepIf: whole,
    }, () => answer(q));
    return value;
  };
  const pairs = await Promise.all(plan.queries.map(async (q) => {
    let result;
    try {
      result = await kept(q);
    } catch (err) {
      console.warn(`[dashboard] ${source} ${q.dimension || 'total'} failed: ${err.message}`);
      result = baseResult(plan, { status: 'error' });
    }
    plan.ready?.(q.id, result);
    return [q.id, result];
  }));
  return Object.fromEntries(pairs);
}

/** The day after `day` at 00:00 UTC, as a Date: the open end of a range. */
const dayAfter = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60 * 1000);
const dayStart = (day) => new Date(`${day}T00:00:00Z`);
const dayOf = (date) => new Date(date).toISOString().slice(0, 10);

/** A short stable key for a row whose real id must not leave the server. */
const rowKey = (value) => crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 12);

/** Best first by `key` as the catalog reads it (a place: 1 first); unknown last. */
function byMetric(key, fallback = () => 0) {
  const sign = metric(key)?.better === 'down' && metric(key)?.unit === 'position' ? 1 : -1;
  return (a, b) => {
    const x = a.values[key] ?? null;
    const y = b.values[key] ?? null;
    if (x === null || y === null) return (x === null) - (y === null) || fallback(a, b);
    return sign * (x - y) || fallback(a, b);
  };
}

/** The asked metrics of a row, in the asked order; a missing one is null. */
const pick = (values, metrics) => Object.fromEntries(metrics.map((m) => [m, values?.[m] ?? null]));

/** Sum of known numbers; null when none is known. */
function sumKnown(list) {
  let total = null;
  for (const v of list) if (typeof v === 'number' && Number.isFinite(v)) total = (total ?? 0) + v;
  return total;
}

/**
 * The points of a chart over `plan.range` with the partner days of the
 * comparison. `size` overrides the rule of range.js (AI scans run weekly).
 */
function chartPoints(plan, size = bucketSize(plan.range)) {
  const buckets = bucketsFor(plan.range, size);
  return { size, buckets, previous: previousBuckets(buckets, plan.range, plan.previousRange || null, size) };
}

/** `perDay` (Map day -> number | null) added up over one point; null when no day is known. */
function sumOver(perDay, bucket) {
  if (!bucket) return null;
  const list = [];
  for (const [day, v] of perDay) if (day >= bucket.start && day <= bucket.end) list.push(v);
  return sumKnown(list);
}

/** Result.series of daily counts: `current` and `before` are { [metric]: Map(day -> n) }. */
function countSeries(plan, metrics, current, before) {
  const { size, buckets, previous } = chartPoints(plan);
  const lines = (maps, spans) => Object.fromEntries(metrics.map((m) => [m, spans.map((b) => (maps[m] ? sumOver(maps[m], b) : null))]));
  return {
    dates: buckets.map((b) => b.date),
    bucket: size,
    values: lines(current, buckets),
    ...(previous && before ? { previous: lines(before, previous) } : {}),
  };
}

module.exports = {
  baseResult, sameForAll, answerEach, dayAfter, dayStart, dayOf, rowKey, byMetric, pick, sumKnown,
  chartPoints, sumOver, countSeries,
};
