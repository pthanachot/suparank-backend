'use strict';

/**
 * Bing for the Client Dashboard: clicks and impressions per day, Copilot
 * included. Bing sends every day it has at once (about 6 months) and cannot
 * split them by device or country. Its last day is a few days old; a site whose
 * last day is more than a week old gets no comparison, because missing days
 * would read as a drop.
 */

const bingService = require('../../bingService');
const cache = require('../cache');
const { connections, keepOptions } = require('../connections');
const { windowFor, previousFor } = require('../range');
const { requestOf, blank, failedResult, totalsFor, seriesFor, unusedFilters } = require('../windowed');

const FRESH_MS = 12 * cache.HOUR;
const LAG_DAYS = 7;

function sum(days, start, end) {
  let clicks = 0;
  let impressions = 0;
  for (const [date, c, i] of days) {
    if (date < start || date > end) continue;
    clicks += c;
    impressions += i;
  }
  return { 'bing.clicks': clicks, 'bing.impressions': impressions };
}

async function daily(ctx, conns) {
  const { property, stamp } = conns.bing;
  const who = `org:${ctx.orgId}`;
  const got = await cache.cached({ ...keepOptions(ctx, conns, 'bing', FRESH_MS), key: [stamp, property, 'days'] }, () => cache.limited(
    [['all', cache.LIMITS.all], [who, cache.LIMITS.org], [`bing:${ctx.orgId}`, cache.LIMITS.bingOrg]],
    async () => (await cache.withTimeout(bingService.getDaily(ctx.orgId, property))).map((r) => [r.date, r.clicks, r.impressions]),
    { who },
  ));
  return { days: got.value, asOf: got.asOf, stale: got.stale };
}

function answer(q, { request, compare, now, days, asOf, stale }) {
  const at = { asOf, stale };
  if (!days.length) return blank(request, 'empty', at);
  const first = days[0][0];
  const latest = days[days.length - 1][0];
  const lastDay = bingService.windowEnd(latest, now, LAG_DAYS);
  const late = latest < lastDay;
  const window = windowFor(request, { lastDay, oldestDay: first });
  if (!window || latest < window.start) {
    return blank(request, 'empty', { ...at, notes: [request.start > latest ? 'range_too_new' : 'range_too_old'] });
  }
  const range = { start: window.start, end: window.end };
  const previous = late ? null : previousFor(request, window, compare, { oldestDay: first });
  const notes = [...(window.cut ? ['range_cut'] : []), ...(late ? ['bing_late'] : []), ...unusedFilters(q.filters, [])];
  if (!previous && compare !== 'none') notes.push('previous_incomplete');
  const read = (start, end) => (start > latest ? null : sum(days, start, end));
  return {
    status: 'ok',
    range,
    previousRange: previous,
    dataThrough: latest,
    settlingFrom: null,
    currency: null,
    totals: totalsFor(q.metrics, read(range.start, range.end), previous ? read(previous.start, previous.end) : null),
    ...(q.dimension === 'date' ? { series: seriesFor(q.metrics, range, previous, read, read) } : {}),
    notes,
    asOf: new Date(asOf).toISOString(),
    stale,
  };
}

async function run(ctx, plan) {
  const request = requestOf(plan);
  const all = (status, over) => Object.fromEntries(plan.queries.map((q) => [q.id, blank(request, status, over)]));
  let data;
  try {
    const conns = await connections(ctx);
    if (conns.bing.status !== 'ok') return all(conns.bing.status);
    data = await daily(ctx, conns);
  } catch (err) {
    const result = failedResult(request, err);
    return Object.fromEntries(plan.queries.map((q) => [q.id, result]));
  }
  const job = { request, compare: plan.compare || 'previous', now: plan.now ? new Date(plan.now).getTime() : Date.now(), ...data };
  return Object.fromEntries(plan.queries.map((q) => [q.id, answer(q, job)]));
}

async function state(ctx) {
  const { bing } = await connections(ctx);
  return { status: bing.status, name: bing.name };
}

module.exports = { run, state };
