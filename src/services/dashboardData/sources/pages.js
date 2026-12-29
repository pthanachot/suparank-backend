'use strict';

/**
 * One row per page of the client's site with what every source knows about it:
 * Google clicks and impressions, Google AI, links in AI answers, AI bots, AI
 * visits and key events.
 *
 * The numbers are the other sources' own (their kept answers are used), so a
 * page shows the same clicks here as in its own list. A source that is not
 * connected or did not answer is null in every row, never 0. A page that a
 * whole list does not hold is 0; when the list was cut, it is null.
 *
 * meta.flag:
 *   ranks_not_cited     on Google's first page, but no AI answer links to it
 *   cited_not_ranking   an AI answer links to it, but it is not on Google's
 *                       first two pages
 * Both need Google and an AI scan, else there is no flag.
 */

const { baseResult, answerEach, byMetric, pick, dayAfter } = require('../localResult');
const { connections, stateStamp } = require('../connections');
const { metric } = require('../catalog');
const { addDays, maxDay, utcDay } = require('../range');
const { hostOf, pageKey, pagePath } = require('../pageKey');
const reader = require('../aiReader');
const { urlMatchesDomain } = require('../../aiTrackerScanEngine');

const FRESH_MS = 5 * 60 * 1000;
const FIRST_PAGE = 10;
const SECOND_PAGE = 20;
// Fewer impressions than this say nothing about a place.
const MIN_IMPRESSIONS = 50;
const DEFAULT_METRICS = ['gsc.clicks', 'ai.links', 'aiv.crawlerHits', 'aiv.referralVisits', 'ga4.keyEvents'];

/** A source's answer, or null: one broken source costs its own columns only. `failed` hears of it. */
async function orNull(source, promise, failed = null) {
  try {
    return await promise;
  } catch (err) {
    console.warn(`[dashboard] pages: ${source} left out: ${err.code || err.message}`);
    failed?.add(source);
    return null;
  }
}

/** { home, tracker }: the site's own host decides which path belongs to which page. */
async function homeOf(ctx, tracker, visitSite) {
  const conns = await orNull('site', connections(ctx));
  return hostOf(conns?.site?.url) || hostOf(visitSite?.host) || hostOf(tracker?.domain);
}

/** Map(page key -> { path, url, values }) of a list, and whether it was whole. */
function keyed(rows, home, valuesOf, urlOf = (r) => r.key) {
  const map = new Map();
  for (const r of rows) {
    const url = urlOf(r);
    const key = pageKey(url, home);
    if (!key) continue;
    const values = valuesOf(r);
    const old = map.get(key);
    if (!old) map.set(key, { path: pagePath(url, home), url: /^https?:/i.test(url) ? url : null, values });
    else for (const [m, v] of Object.entries(values)) if (typeof v === 'number') old.values[m] = (old.values[m] || 0) + v;
  }
  return map;
}

async function googlePages(ctx, plan, home) {
  const got = await require('./gsc').lists(ctx, plan, 'gsc.page');
  if (!got) return null;
  const map = keyed(got.current, home, (r) => ({ 'gsc.clicks': r.clicks, 'gsc.impressions': r.impressions, weight: (r.position || 0) * r.impressions }));
  for (const p of map.values()) p.position = p.values['gsc.impressions'] > 0 ? p.values.weight / p.values['gsc.impressions'] : null;
  return { map, whole: got.complete && got.count <= got.current.length, metrics: ['gsc.clicks', 'gsc.impressions'] };
}

async function googleAiPages(ctx, plan, home) {
  const got = await require('./gsc').lists(ctx, plan, 'gsc.aiPage');
  if (!got) return null;
  return { map: keyed(got.current, home, (r) => ({ 'gsc.aiImpressions': r.impressions })), whole: got.complete && got.count <= got.current.length, metrics: ['gsc.aiImpressions'] };
}

async function analyticsPages(ctx, plan, home, metric) {
  const ai = metric === 'ga4.aiSessions';
  const got = await require('./ga4').lists(ctx, plan, 'ga4.landingPage', ai ? 'ai' : 'all');
  if (!got) return null;
  const map = keyed(got.current.filter((r) => r.key.startsWith('/')), home, (r) => ({ [metric]: ai ? r.sessions : r.keyEvents }));
  return { map, whole: got.complete && got.count <= got.current.length, metrics: [metric] };
}

async function visitPages(site, asked, home, now) {
  const { pagesOf, coverage, overFullDays } = require('./aiv')._internals;
  const plan = overFullDays(asked, now); // the days of the AI Visits tiles
  const oldest = addDays(utcDay(now), -(require('./aiv').PAGE_DAYS - 1));
  const window = { start: maxDay(plan.range.start, oldest), end: plan.range.end };
  if (window.start > window.end) return null;
  const known = coverage(site);
  const metrics = ['aiv.crawlerHits', 'aiv.referralVisits'].filter((m) => known(window.end, m));
  if (metrics.length === 0) return null;
  const pages = await pagesOf(site, window);
  return {
    map: keyed([...pages], home, ([, v]) => Object.fromEntries(metrics.map((m) => [m, v[m]])), ([path]) => `https://${site.host}${path}`),
    whole: true, metrics, cut: window.start !== plan.range.start,
  };
}

/** Answers that link to each page, at the end of the range. */
async function citedPages(tracker, plan, home) {
  return reader.inScope(tracker, async () => {
    const now = await reader.loadState(tracker, dayAfter(plan.range.end));
    const answers = now ? reader.measuredOf(now.results) : [];
    if (answers.length === 0) return null;
    const rows = answers.flatMap((p) => {
      const own = (Array.isArray(p.citedUrls) ? p.citedUrls : []).filter((u) => typeof u === 'string' && urlMatchesDomain(u, tracker.domain));
      const byKey = new Map(own.map((u) => [pageKey(u, home), u]));
      return [...byKey.values()];
    });
    return { map: keyed(rows, home, () => ({ 'ai.links': 1 }), (u) => u), whole: true, metrics: ['ai.links'] };
  });
}

function flagOf(key, google, cited) {
  if (!google || !cited) return null;
  const g = google.map.get(key);
  const linked = (cited.map.get(key)?.values['ai.links'] || 0) > 0;
  const seen = g && g.values['gsc.impressions'] >= MIN_IMPRESSIONS;
  if (!linked) return seen && g.position <= FIRST_PAGE ? 'ranks_not_cited' : null;
  if (!g) return google.whole ? 'cited_not_ranking' : null;
  return seen && g.position <= SECOND_PAGE ? null : 'cited_not_ranking';
}

/**
 * Every page with the numbers of the asked metrics:
 * { rows: [{ key, path, url, values, position, flag }], connected, failed, notes }.
 * `failed` holds the sources that did not answer this time.
 */
async function joinPages(ctx, plan, metrics, { now = new Date() } = {}) {
  const failed = new Set();
  const [tracker, visitSite] = await Promise.all([
    orNull('ai', reader.findMonitor(ctx), failed), orNull('aiv', require('./aiv')._internals.findSite(ctx), failed),
  ]);
  const home = await homeOf(ctx, tracker, visitSite);
  const wants = (...keys) => keys.some((k) => metrics.includes(k));
  // Google and the AI answers are always read: the flag needs both.
  const [google, googleAi, keyEvents, aiSessions, visits, cited] = await Promise.all([
    orNull('gsc', googlePages(ctx, plan, home), failed),
    wants('gsc.aiImpressions') ? orNull('gsc', googleAiPages(ctx, plan, home), failed) : null,
    wants('ga4.keyEvents') ? orNull('ga4', analyticsPages(ctx, plan, home, 'ga4.keyEvents'), failed) : null,
    wants('ga4.aiSessions') ? orNull('ga4', analyticsPages(ctx, plan, home, 'ga4.aiSessions'), failed) : null,
    visitSite && wants('aiv.crawlerHits', 'aiv.referralVisits') ? orNull('aiv', visitPages(visitSite, plan, home, now), failed) : null,
    tracker ? orNull('ai', citedPages(tracker, plan, home), failed) : null,
  ]);
  const parts = [google, googleAi, keyEvents, aiSessions, visits, cited].filter(Boolean);
  const keys = new Set(parts.flatMap((p) => [...p.map.keys()]));
  const rows = [...keys].map((key) => {
    const found = parts.map((p) => p.map.get(key)).filter(Boolean);
    const values = {};
    for (const p of parts) for (const m of p.metrics) values[m] = p.map.get(key)?.values[m] ?? (p.whole ? 0 : null);
    return {
      key, path: found[0].path, url: found.map((f) => f.url).find(Boolean) || (home ? `https://${home}${found[0].path}` : null),
      values, position: google?.map.get(key)?.position ?? null, flag: flagOf(key, google, cited),
    };
  });
  const connected = new Set(parts.flatMap((p) => p.metrics));
  return { rows, connected, failed, notes: visits?.cut ? ['pages_kept_120_days'] : [] };
}

async function answerOne(q, ctx, plan, now) {
  const metrics = q.metrics.length > 0 ? q.metrics : DEFAULT_METRICS;
  const { rows, connected, failed, notes } = await joinPages(ctx, plan, metrics, { now });
  if (Object.keys(q.filters || {}).length > 0) notes.push('filter_not_used');
  // A source that did not answer is not the same as one that is not connected.
  if (failed.size > 0) notes.push('source_missing');
  if (connected.size === 0) return baseResult(plan, { status: failed.size > 0 ? 'error' : 'not_connected', notes });
  if (metrics.some((m) => !connected.has(m) && !failed.has(metric(m)?.source))) notes.push('source_not_connected');
  // The first asked number that has a source orders the table.
  const by = metrics.find((m) => connected.has(m));
  const others = metrics.filter((m) => m !== by);
  const next = (a, b) => {
    for (const m of others) {
      const d = (b.values[m] || 0) - (a.values[m] || 0);
      if (d) return d;
    }
    return a.path.localeCompare(b.path);
  };
  const all = rows.filter((r) => metrics.some((m) => (r.values[m] || 0) > 0));
  if (by) all.sort(byMetric(by, next));
  const limit = q.limit || 10;
  return baseResult(plan, {
    status: all.length > 0 ? 'ok' : 'empty', previousRange: null, notes,
    rows: all.slice(0, limit).map((r) => ({
      key: r.key, label: r.path, values: pick(r.values, metrics),
      meta: { ...(r.url ? { url: r.url } : {}), ...(r.position ? { position: Math.round(r.position * 10) / 10 } : {}), ...(r.flag ? { flag: r.flag } : {}) },
    })),
    ...(all.length > limit ? { truncated: true } : {}),
  });
}

async function run(ctx, plan) {
  const now = plan.now ? new Date(plan.now) : new Date();
  const connected = await stateStamp(ctx); // part of the question, as in changes.js
  return answerEach(plan, (q) => answerOne(q, ctx, plan, now), {
    source: 'pages', ctx, stamp: [ctx.siteId, ctx.monitorId, ctx.aiVisitSiteId, connected].join('|'), fresh: connected ? FRESH_MS : 0,
  });
}

/** Works with whatever is connected; every part has a state of its own. */
async function state() {
  return { status: 'ok', name: null };
}

module.exports = { run, state, countsToday: (ctx, today) => require('./ai').countsToday(ctx, today), joinPages, _internals: { flagOf } };
