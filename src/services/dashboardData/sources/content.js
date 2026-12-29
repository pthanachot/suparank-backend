'use strict';

/**
 * Articles of the workspace for the Client Dashboard.
 *
 * "Published" is the day an article went live (Content.publishedAt: set by the
 * Publish button or by hand; sending it again does not move it). Total and
 * average score are the report's own reading (reportService._aggregateContent).
 * The average score has no history, so it never shows a change.
 *
 * `content.result` compares the first and the newest weekly reading of each
 * article (outcomeService). Those are Google numbers of the article's main
 * search over 28 days, so they are never added up.
 */

const mongoose = require('mongoose');
const Content = require('../../../models/Content');
const { makeTotal } = require('../catalog');
const { baseResult, answerEach, dayAfter, dayStart, dayOf, rowKey, byMetric, pick, countSeries } = require('../localResult');
const { listDays } = require('../range');

const FRESH_MS = 5 * 60 * 1000;
const LIST_MAX = 5000;
const reports = () => require('../../reportService');
const outcomes = () => require('../../outcomeService');

const within = (window) => ({ $gte: dayStart(window.start), $lt: dayAfter(window.end) });

/** Map(day -> articles) with 0 on the days without one. */
async function perDay(workspaceId, field, window) {
  if (!window) return null;
  const rows = await Content.find({ workspaceId, [field]: within(window) }).select(field).limit(LIST_MAX).lean();
  const map = new Map(listDays(window.start, window.end).map((d) => [d, 0]));
  for (const r of rows) map.set(dayOf(r[field]), (map.get(dayOf(r[field])) || 0) + 1);
  return map;
}

const count = (workspaceId, field, window) => (window ? Content.countDocuments({ workspaceId, [field]: within(window) }) : null);

/** One total; every number is asked once per plan. */
function totalLoader(workspaceId, plan) {
  const memo = new Map();
  const once = (key, fn) => (memo.has(key) ? memo.get(key) : memo.set(key, Promise.resolve(fn())).get(key));
  // An aggregation compares ids as they are: a string would find no score.
  const overall = () => once('all', () => reports()._aggregateContent(new mongoose.Types.ObjectId(String(workspaceId)), { start: dayStart(plan.range.start), end: dayAfter(plan.range.end) }));
  const p = plan.previousRange || null;
  return async (m) => {
    if (m === 'content.published' || m === 'content.created') {
      const field = m === 'content.published' ? 'publishedAt' : 'createdAt';
      const [now, before] = await Promise.all([once(`${m}:now`, () => count(workspaceId, field, plan.range)), once(`${m}:before`, () => count(workspaceId, field, p))]);
      return makeTotal(m, now, before);
    }
    if (m === 'content.total') {
      const [all, before] = await Promise.all([overall(), once('total:before', () => (p ? Content.countDocuments({ workspaceId, createdAt: { $lt: dayAfter(p.end) } }) : null))]);
      return makeTotal(m, all.total, before);
    }
    if (m === 'content.avgScore') {
      const all = await overall();
      return makeTotal(m, all.scoredCount > 0 ? all.avgScore : null, null);
    }
    return makeTotal(m, null, null);
  };
}

async function articleRows(q, workspaceId, plan) {
  const found = await Content.find({ workspaceId, publishedAt: within(plan.range) })
    .select('title publishedUrl publishedAt score').sort({ publishedAt: -1 }).limit(q.limit + 1).lean();
  return {
    rows: found.slice(0, q.limit).map((c) => ({
      key: rowKey(c._id),
      label: c.title || 'Untitled',
      values: pick({ 'content.published': 1 }, q.metrics),
      meta: { date: c.publishedAt.toISOString(), ...(c.publishedUrl ? { url: c.publishedUrl } : {}) },
    })),
    ...(found.length > q.limit ? { truncated: true } : {}),
  };
}

async function resultRows(q, workspaceId, plan) {
  const metrics = q.metrics.length > 0 ? q.metrics : ['gsc.position', 'gsc.clicks'];
  const list = await outcomes().getBeforeAfter(workspaceId, { until: dayAfter(plan.range.end) });
  const values = (position, clicks) => ({ 'gsc.position': position, 'gsc.clicks': clicks });
  const all = list.map((r) => ({
    key: rowKey(r.contentId),
    label: r.title,
    values: pick(values(r.positionAfter, r.clicksAfter), metrics),
    previous: pick(values(r.positionBefore, r.clicksBefore), metrics),
    meta: {
      ...(r.url ? { url: r.url } : {}), date: r.to, from: r.from,
      before: { position: r.positionBefore, clicks: r.clicksBefore }, after: { position: r.positionAfter, clicks: r.clicksAfter },
    },
  }));
  if (metrics.includes('gsc.clicks')) {
    const gain = (r) => (r.values['gsc.clicks'] ?? 0) - (r.previous['gsc.clicks'] ?? 0);
    all.sort((a, b) => gain(b) - gain(a) || a.label.localeCompare(b.label));
  } else all.sort(byMetric(metrics[0], (a, b) => a.label.localeCompare(b.label)));
  return { rows: all.slice(0, q.limit), ...(all.length > q.limit ? { truncated: true } : {}), notes: ['main_search_28_days'] };
}

async function answerOne(q, plan, workspaceId, total) {
  const notes = Object.keys(q.filters || {}).length > 0 ? ['filter_not_used'] : [];
  const query = { ...q, limit: q.limit || 10 };
  if (q.dimension === 'content.result') {
    const { notes: more, ...rows } = await resultRows(query, workspaceId, plan);
    return baseResult(plan, { status: rows.rows.length > 0 ? 'ok' : 'empty', ...rows, notes: [...notes, ...more] });
  }
  const own = q.metrics.filter((m) => m.startsWith('content.'));
  const totals = Object.fromEntries(await Promise.all(own.map(async (m) => [m, await total(m)])));
  const result = baseResult(plan, { totals, notes, dataThrough: plan.range.end });
  if (!q.dimension) return result;
  if (q.dimension === 'content.article') {
    const rows = await articleRows(query, workspaceId, plan);
    return { ...result, status: rows.rows.length > 0 ? 'ok' : 'empty', ...rows };
  }
  if (q.dimension === 'date') {
    const field = { 'content.published': 'publishedAt', 'content.created': 'createdAt' };
    const load = async (window) => Object.fromEntries(await Promise.all(own.filter((m) => field[m]).map(async (m) => [m, await perDay(workspaceId, field[m], window)])));
    const [cur, prev] = await Promise.all([load(plan.range), plan.previousRange ? load(plan.previousRange) : null]);
    return { ...result, series: countSeries(plan, own, cur, prev) };
  }
  return baseResult(plan, { status: 'unavailable', notes });
}

async function run(ctx, plan) {
  const total = totalLoader(ctx.workspaceId, plan);
  return answerEach(plan, (q) => answerOne(q, plan, ctx.workspaceId, total), { source: 'content', ctx, fresh: FRESH_MS });
}

/** An article that went live today counts at once. */
const countsToday = async (ctx, today) => Boolean(await Content.exists({ workspaceId: ctx.workspaceId, publishedAt: { $gte: dayStart(today) } }));

/** Articles need no connection. */
async function state(ctx) {
  const any = await Content.exists({ workspaceId: ctx.workspaceId });
  return { status: any ? 'ok' : 'empty', name: null };
}

module.exports = { run, state, countsToday };
