'use strict';

/**
 * AI Visits numbers of the Client Dashboard, from the daily counters of the AI
 * Visits page (services/aiVisits/query.js), so both show the same counts.
 *
 * Two inputs report: a server tracker (pages read by AI bots) and the visitor
 * tag (people who came from an AI assistant). A day before an input reported
 * for the first time is unknown (null), never 0.
 *
 * Page counters are kept for 120 days (PAGE_DAYS): the page list then covers
 * the days that are left (note `range_cut`), and "different pages" is unknown
 * for a longer range (note `pages_kept_120_days`).
 *
 * The counters run live, so today is never a full day. The windows end
 * yesterday, as in Analytics: half a day beside whole days reads as a fall.
 * Only when today is all that was asked for (the 1st of a month) it is shown,
 * marked as still being counted (settlingFrom).
 *
 * Never leaves this file: single visits (`recent`), IP checks, bot versions.
 */

const AiVisitPage = require('../../../models/AiVisitPage');
const { makeTotal } = require('../catalog');
const { addDays, maxDay, utcDay, windowFor, previousFor } = require('../range');
const { requestOf } = require('../windowed');
const { baseResult, sameForAll, answerEach, byMetric, pick, chartPoints, countSeries, dayOf } = require('../localResult');

const FRESH_MS = 60 * 1000;
const PAGE_DAYS = 120;
const BOT_METRICS = new Set(['aiv.crawlerHits', 'aiv.answerFetches', 'aiv.pagesRead']);
const PURPOSE_ORDER = ['user', 'search', 'agent', 'training'];

const query = () => require('../../aiVisits/query');
const sites = () => require('../../aiVisits/sites');

async function findSite({ workspaceId, aiVisitSiteId }) {
  if (!workspaceId || !aiVisitSiteId) return null;
  try {
    return await sites().findSite({ _id: workspaceId }, aiVisitSiteId, { select: '-secretHash -secretSealed -recent' });
  } catch (err) {
    if (err && err.code === 'AIV_NOT_FOUND') return null;
    throw err;
  }
}

/** The plan over full days, or over today alone when there is no other day in it. */
function overFullDays(plan, now) {
  const today = utcDay(now);
  if (plan.range.end < today) return plan;
  const request = requestOf(plan);
  const window = windowFor(request, { lastDay: addDays(today, -1) });
  if (!window) return { ...plan, settlingFrom: today };
  return { ...plan, range: { start: window.start, end: window.end }, previousRange: plan.previousRange && previousFor(request, window, plan.compare) };
}

/** Did the input of a metric report on or before `day`. */
function coverage(site) {
  const memo = new Map();
  return (day, metric) => {
    if (!memo.has(day)) memo.set(day, query().comparability(site, { prevStart: day }));
    return BOT_METRICS.has(metric) ? memo.get(day).bots : memo.get(day).refs;
  };
}

/** The AI Visits overview of a window; loaded once per window and plan. */
function overviewLoader(site) {
  const memo = new Map();
  return (window, before = null) => {
    if (!window) return Promise.resolve(null);
    const key = `${window.start}|${window.end}|${before ? before.start : ''}`;
    if (!memo.has(key)) {
      const range = { start: window.start, end: window.end, ...(before ? { prevStart: before.start, prevEnd: before.end } : {}) };
      memo.set(key, query().overview(site, { range }));
    }
    return memo.get(key);
  };
}

/** Pages are only known while their counters are kept. */
const pagesKept = (window, now) => window.start >= addDays(utcDay(now), -(PAGE_DAYS - 1));

function valuesOf(o, window, now) {
  if (!o) return {};
  return {
    'aiv.crawlerHits': o.totals.hits,
    'aiv.answerFetches': o.totals.live,
    'aiv.referralVisits': o.totals.referrals,
    'aiv.pagesRead': pagesKept(window, now) ? o.totals.pages : null,
  };
}

/** Totals: null for an input that never reported in the window, or not for all of the window before. */
function totalsOf(metrics, cur, prev, plan, known, now) {
  const a = valuesOf(cur, plan.range, now);
  const b = plan.previousRange ? valuesOf(prev, plan.previousRange, now) : {};
  return Object.fromEntries(metrics.map((m) => {
    const value = known(plan.range.end, m) ? a[m] ?? null : null;
    const before = plan.previousRange && known(plan.previousRange.start, m) ? b[m] ?? null : null;
    return [m, makeTotal(m, value, before)];
  }));
}

/** { [metric]: Map(day -> n | null) } of a window. */
function daily(o, known) {
  if (!o) return {};
  const days = o.series.days;
  const map = (m, at) => new Map(days.map((d, i) => [d, known(d, m) ? at(i) : null]));
  const by = o.series.byPurpose;
  const all = new Map(days.map((d) => [d, 0]));
  for (const c of o.series.byCompany) c.values.forEach((v, i) => all.set(days[i], (all.get(days[i]) || 0) + v));
  return {
    'aiv.crawlerHits': map('aiv.crawlerHits', (i) => all.get(days[i])),
    'aiv.answerFetches': map('aiv.answerFetches', (i) => by.user[i]),
    'aiv.referralVisits': map('aiv.referralVisits', (i) => o.series.referrals[i]),
  };
}

/** Different pages read in each point (a page counts once per point). */
async function pagesPerPoint(site, spans, known, now) {
  const oldest = addDays(utcDay(now), -(PAGE_DAYS - 1));
  const usable = spans.map((b) => (b && b.start >= oldest && known(b.end, 'aiv.pagesRead') ? b : null));
  const list = usable.filter(Boolean);
  if (list.length === 0) return spans.map(() => null);
  const rows = await AiVisitPage.aggregate([
    { $match: { siteId: site._id, kind: 'page', n: { $gt: 0 }, day: { $gte: list[0].start, $lte: list[list.length - 1].end } } },
    { $bucket: { groupBy: '$day', boundaries: [...list.map((b) => b.start), addDays(list[list.length - 1].end, 1)], default: 'other', output: { paths: { $addToSet: '$path' } } } },
    { $project: { n: { $size: '$paths' } } },
  ]).option({ maxTimeMS: 15000 });
  const by = new Map(rows.map((r) => [r._id, r.n]));
  return usable.map((b) => (b ? by.get(b.start) || 0 : null));
}

async function series(metrics, cur, prev, plan, site, known, now) {
  const out = countSeries(plan, metrics, daily(cur, known), prev ? daily(prev, known) : null);
  if (metrics.includes('aiv.pagesRead')) {
    const { buckets, previous } = chartPoints(plan);
    out.values['aiv.pagesRead'] = await pagesPerPoint(site, buckets, known, now);
    if (previous) out.previous['aiv.pagesRead'] = await pagesPerPoint(site, previous, known, now);
  }
  return out;
}

/* ── Rows ─────────────────────────────────────────────────────────────────── */

/** `list` cut to the limit, with what was cut added up in `rest`. */
function cutRows(list, q, metrics) {
  const rows = list.slice(0, q.limit);
  const cut = list.slice(q.limit);
  if (cut.length === 0) return { rows };
  return { rows, rest: { values: Object.fromEntries(metrics.map((m) => [m, cut.reduce((s, r) => s + (r.values[m] || 0), 0)])) }, truncated: true };
}

function companyRows(q, metrics, cur, prev) {
  const before = new Map((prev?.companies || []).map((c) => [c.id, c]));
  const of = (c) => ({ 'aiv.crawlerHits': c ? c.hits : 0, 'aiv.answerFetches': c ? c.byPurpose.user : 0 });
  return cur.companies
    .filter((c) => c.hits > 0 || (before.get(c.id)?.hits || 0) > 0)
    .map((c) => ({
      key: c.id, label: c.label, values: pick(of(c), metrics), ...(prev ? { previous: pick(of(before.get(c.id)), metrics) } : {}),
    }))
    .sort(byMetric(metrics[0], (a, b) => a.label.localeCompare(b.label)));
}

function purposeRows(metrics, cur, prev) {
  const labels = query().PURPOSE_LABELS;
  const of = (o, id) => o.series.byPurpose[id].reduce((s, v) => s + v, 0);
  const rows = PURPOSE_ORDER.map((id) => ({
    key: id, label: labels[id], values: pick({ 'aiv.crawlerHits': of(cur, id) }, metrics),
    ...(prev ? { previous: pick({ 'aiv.crawlerHits': of(prev, id) }, metrics) } : {}),
  }));
  // Bots whose reason the catalog does not know, so the parts add up to all.
  const other = (o) => o.totals.hits - PURPOSE_ORDER.reduce((s, id) => s + of(o, id), 0);
  if (other(cur) > 0 || (prev && other(prev) > 0)) {
    rows.push({ key: 'other', label: 'Other', values: pick({ 'aiv.crawlerHits': other(cur) }, metrics), ...(prev ? { previous: pick({ 'aiv.crawlerHits': other(prev) }, metrics) } : {}) });
  }
  return rows.filter((r) => Object.values(r.values).some((v) => v > 0) || Object.values(r.previous || {}).some((v) => v > 0));
}

async function assistantRows(site, metrics, plan, comparable) {
  const p = plan.previousRange;
  const range = { start: plan.range.start, end: plan.range.end, ...(p ? { prevStart: p.start, prevEnd: p.end } : {}) };
  const { assistants } = await query().referrals(site, { range });
  return assistants.map((a) => ({
    key: a.id, label: a.label, values: pick({ 'aiv.referralVisits': a.visits }, metrics),
    ...(comparable ? { previous: pick({ 'aiv.referralVisits': a.prevVisits }, metrics) } : {}),
  }));
}

const pageValues = (row, view) => {
  if (!row) return { 'aiv.crawlerHits': 0, 'aiv.answerFetches': 0, 'aiv.referralVisits': 0 };
  let live = 0;
  for (const [id, n] of row.b) if (view.purposeOf(id) === 'user') live += n;
  return { 'aiv.crawlerHits': row.n, 'aiv.answerFetches': live, 'aiv.referralVisits': row.rn };
};

/** Pages of a window from the cached scan of the AI Visits page: Map(path -> values). */
async function pagesOf(site, window) {
  const q = query();
  const view = q.catalogView();
  const { rows } = await q.pathRows(site, q.rangeInfo({ start: window.start, end: window.end }));
  return new Map(rows.filter((r) => r.kind === 'page').map((r) => [r.path, pageValues(r, view)]));
}

async function pageRows(q, metrics, plan, site, known, now) {
  const oldest = addDays(utcDay(now), -(PAGE_DAYS - 1));
  const window = { start: maxDay(plan.range.start, oldest), end: plan.range.end };
  if (window.start > window.end) return { status: 'unavailable', rows: [], notes: ['pages_kept_120_days'] };
  const cut = window.start !== plan.range.start;
  const p = plan.previousRange;
  const canCompare = !cut && p && p.start >= oldest && metrics.every((m) => known(p.start, m));
  const [cur, prev] = await Promise.all([pagesOf(site, window), canCompare ? pagesOf(site, p) : null]);
  const list = [...cur.entries()].map(([path, v]) => ({
    key: path, label: path,
    values: pick(Object.fromEntries(Object.entries(v).map(([m, n]) => [m, known(window.end, m) ? n : null])), metrics),
    ...(prev ? { previous: pick(prev.get(path) || pageValues(null), metrics) } : {}),
    meta: { url: `https://${site.host}${path === '/' ? '/' : path}` },
  })).filter((r) => (r.values[metrics[0]] || 0) > 0)
    .sort(byMetric(metrics[0], (a, b) => a.label.localeCompare(b.label)));
  return {
    rows: list.slice(0, q.limit), ...(list.length > q.limit ? { truncated: true } : {}),
    ...(cut ? { range: window, previousRange: null, notes: ['range_cut', 'pages_kept_120_days'] } : { notes: [] }),
  };
}

/* ── The source ───────────────────────────────────────────────────────────── */

async function answerOne(q, plan, site, load, known, now) {
  const metrics = q.metrics.length > 0 ? q.metrics
    : [q.dimension === 'aiv.assistant' ? 'aiv.referralVisits' : 'aiv.crawlerHits'];
  const p = plan.previousRange || null;
  const [cur, prev] = await Promise.all([load(plan.range, p), load(p)]);
  const notes = Object.keys(q.filters || {}).length > 0 ? ['filter_not_used'] : [];
  // What is missing, so the screen can say which half to set up.
  if (metrics.some((m) => BOT_METRICS.has(m)) && !known(plan.range.end, 'aiv.crawlerHits')) notes.push('aiv_no_server');
  if (metrics.includes('aiv.referralVisits') && !known(plan.range.end, 'aiv.referralVisits')) notes.push('aiv_no_tag');
  if (metrics.includes('aiv.pagesRead') && !pagesKept(plan.range, now)) notes.push('pages_kept_120_days');
  if (metrics.some((m) => known(plan.range.end, m) && !known(plan.range.start, m))) notes.push('aiv_started_in_range');
  const totals = totalsOf(metrics, cur, prev, plan, known, now);
  const nothing = metrics.every((m) => totals[m].value === null);
  const result = baseResult(plan, {
    status: nothing ? 'empty' : 'ok', totals, notes,
    dataThrough: site.lastEventAt ? minDate(dayOf(site.lastEventAt), plan.range.end) : null,
    settlingFrom: plan.settlingFrom || null,
  });
  if (nothing || !q.dimension) return result;
  if (q.dimension === 'date') return { ...result, series: await series(metrics, cur, prev, plan, site, known, now) };
  const query1 = { ...q, limit: q.limit || 10 };
  // A list compares only when tracking covered the whole time before.
  const comparable = !!p && metrics.every((m) => known(p.start, m));
  if (q.dimension === 'aiv.company') return { ...result, ...cutRows(companyRows(query1, metrics, cur, comparable ? prev : null), query1, metrics) };
  if (q.dimension === 'aiv.purpose') return { ...result, rows: purposeRows(metrics, cur, comparable ? prev : null) };
  if (q.dimension === 'aiv.assistant') return { ...result, ...cutRows(await assistantRows(site, metrics, plan, comparable), query1, metrics) };
  if (q.dimension === 'aiv.page') {
    const { notes: more, ...rows } = await pageRows(query1, metrics, plan, site, known, now);
    return { ...result, ...rows, notes: [...new Set([...notes, ...more])] };
  }
  return baseResult(plan, { status: 'unavailable', notes });
}

const minDate = (a, b) => (a < b ? a : b);

async function run(ctx, asked) {
  const now = asked.now ? new Date(asked.now) : new Date();
  const plan = overFullDays(asked, now);
  const site = await findSite(ctx);
  if (!site) return sameForAll(plan, 'not_linked');
  const load = overviewLoader(site);
  const known = coverage(site);
  return answerEach(plan, (q) => answerOne(q, plan, site, load, known, now), { source: 'aiv', ctx, stamp: String(site._id), fresh: FRESH_MS });
}

async function state(ctx) {
  const site = await findSite(ctx);
  if (!site) return { status: 'not_linked', name: null };
  return { status: site.firstEventAt ? 'ok' : 'empty', name: site.label || site.host };
}

module.exports = { run, state, PAGE_DAYS, _internals: { pagesOf, findSite, coverage, overFullDays } };
