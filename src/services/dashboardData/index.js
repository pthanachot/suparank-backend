'use strict';

/**
 * The numbers of the Client Dashboard and of the reports' `deep` block.
 *
 *  runDashboardQuery({ ctx, range, compare, filters, queries, now })
 *      -> { generatedAt, results: { [queryId]: Result } }
 *  connectionStates(ctx) -> { [source]: { status, name, href } }
 *  purge({ orgId } | { workspaceId })   forget kept answers (deletes)
 *
 * The shapes are in notes/spec-data.md. One broken source, a missing source
 * file or a wrong query costs its own tiles only. ctx always comes from the
 * stored dashboard: nothing a browser sends picks an organization, a site or a
 * tracker.
 */

const { CATALOG, sourceOf, cleanFilters, cleanQuery } = require('./catalog');
const { addDays, parseRange, parseCompare, windowFor, previousFor, utcDay } = require('./range');
const { blank, BUSY_SECONDS } = require('./windowed');
const cache = require('./cache');
const siteIcons = require('../siteIcons');

const SOURCES = Object.keys(CATALOG.sources);
/** Sources that answer from their own last full day, from `request`. */
const OWN_DAYS = new Set(['gsc', 'ga4', 'bing']);
// The page gets what is ready after this. A slow question goes on, and its
// tiles say 'busy': the page asks once more in a few seconds and finds the answer.
const GIVE_UP_MS = 6 * 1000;

/** The source's file, or null when it is missing or does not load. */
function load(source) {
  try {
    return require(`./sources/${source}`);
  } catch (err) {
    console.error(`[dashboard] source ${source} could not be loaded: ${err.message}`);
    return null;
  }
}

const CTX_KEYS = ['orgId', 'workspaceId', 'siteId', 'monitorId', 'aiVisitSiteId', 'sitemapId'];

/** A fresh object per request: sources keep what they read about it for one request. */
function ownContext(ctx) {
  const c = ctx || {};
  if (!c.orgId || !c.workspaceId) throw Object.assign(new Error('A dashboard needs a workspace.'), { code: 'DASH_BAD_CONTEXT' });
  return {
    ...Object.fromEntries(CTX_KEYS.map((k) => [k, c[k] ? String(c[k]) : null])),
    audience: c.audience === 'client' ? 'client' : 'agency',
    // How many new questions a client link may ask (services/dashboards/limits.js).
    gate: c.gate && typeof c.gate.ask === 'function' ? c.gate : null,
  };
}

function badInput(message) {
  return Object.assign(new Error(message), { code: 'DASH_BAD_QUERY', status: 400 });
}

/** One query per source. Numbers of several sources in one query are asked apart. */
function splitBySource(query) {
  const by = new Map();
  if (query.metrics.length === 0) return new Map([[sourceOf(null, query.dimension), query]]);
  for (const key of query.metrics) {
    const source = sourceOf(key, query.dimension);
    by.set(source, [...(by.get(source) || []), key]);
  }
  return new Map([...by].map(([source, metrics]) => [source, { ...query, metrics }]));
}

const WORST = ['ok', 'empty', 'busy', 'quota', 'error', 'unavailable', 'locked', 'needs_reconnect', 'not_linked', 'not_connected'];

/**
 * One Result from the answers of several sources. Each keeps its own last day,
 * so the lines are put together by date and the note says that they differ.
 */
function mergeResults(query, parts) {
  const list = parts.filter(Boolean);
  const good = list.filter((r) => r.status === 'ok');
  if (list.length === 1) return list[0];
  const lead = good[0] || [...list].sort((a, b) => WORST.indexOf(a.status) - WORST.indexOf(b.status))[0];
  const totals = Object.assign({}, ...list.map((r) => r.totals));
  const out = {
    ...lead,
    totals: Object.fromEntries(query.metrics.filter((k) => totals[k]).map((k) => [k, totals[k]])),
    currency: list.map((r) => r.currency).find(Boolean) || null,
    notes: [...new Set(['mixed_sources', ...list.flatMap((r) => r.notes || [])])],
    asOf: list.map((r) => r.asOf).sort()[0],
    stale: list.some((r) => r.stale),
  };
  const lines = good.filter((r) => r.series);
  if (query.dimension === 'date' && lines.length) out.series = mergeSeries(query.metrics, lines);
  return out;
}

function mergeSeries(metrics, results) {
  const sameSteps = results.every((r) => r.series.bucket === results[0].series.bucket);
  const used = sameSteps ? results : [results[0]];
  const dates = [...new Set(used.flatMap((r) => r.series.dates))].sort();
  // Weeks that end on different days cannot share an axis: keep the first source.
  const fits = used[0].series.bucket !== 'week' || used.every((r) => r.series.dates.every((d) => used[0].series.dates.includes(d)));
  const from = fits ? used : [used[0]];
  const axis = fits ? dates : used[0].series.dates;
  const line = (field) => Object.assign({}, ...from.map((r) => {
    const at = new Map(r.series.dates.map((d, i) => [d, i]));
    const values = r.series[field];
    if (!values) return {};
    return Object.fromEntries(metrics.filter((k) => values[k]).map((k) => [k, axis.map((d) => (at.has(d) ? values[k][at.get(d)] : null))]));
  }));
  const breaks = [...new Set(from.flatMap((r) => r.series.breaks || []))].sort();
  return {
    dates: axis,
    bucket: used[0].series.bucket,
    values: line('values'),
    ...(from.some((r) => r.series.previous) ? { previous: line('previous') } : {}),
    ...(breaks.length ? { breaks } : {}),
  };
}

/** `promise`, or null after GIVE_UP_MS. */
function orNull(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); timer.unref?.(); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * The days of a source that answers from our own database. A named range ends
 * yesterday, as in the head of the page. Today counts only when something whole
 * was finished today: a scan, a crawl or an article (`countsToday` of the
 * source). The first day of a month has no other day than today.
 * `seen`: what the source read for this and can use again in its run().
 */
async function daysFor(file, ctx, plan, request, seen) {
  const today = utcDay(plan.now);
  if (!request.preset || !file.countsToday || plan.range.end < today) return plan;
  const window = windowFor(request, { lastDay: addDays(today, -1) });
  if (!window || await file.countsToday(ctx, today, seen)) return plan;
  return { ...plan, range: { start: window.start, end: window.end }, previousRange: previousFor(request, window, plan.compare) };
}

async function askSource(source, ctx, plan, request, giveUpMs) {
  const started = Date.now();
  const file = load(source);
  let answers = null;
  let late = false;
  const ready = {}; // what the source has so far
  const seen = {};
  if (file && typeof file.run === 'function') {
    try {
      const job = daysFor(file, ctx, plan, request, seen).then((days) => file.run(ctx, { ...days, ...(seen.tracker ? { seen } : {}), ready: (id, result) => { ready[id] = result; } }));
      job.catch(() => {});
      answers = await orNull(job, giveUpMs);
      late = answers === null;
      if (late) answers = { ...ready };
    } catch (err) {
      console.error(`[dashboard] source ${source} failed: ${err.message}`);
    }
  }
  const out = {};
  for (const q of plan.queries) {
    out[q.id] = answers?.[q.id] || (late ? blank(request, 'busy', { notes: ['slow_source'], retryAfter: BUSY_SECONDS }) : blank(request, 'error'));
  }
  // Source, time and outcome. Never a query, a name or a number.
  const bad = Object.values(out).filter((r) => ['error', 'quota', 'busy'].includes(r.status)).length;
  const ms = Date.now() - started;
  if (bad || ms > 2000) console.log(`[dashboard] ${source} ${ms} ms, ${plan.queries.length} asked, ${bad} without an answer`);
  return out;
}

async function runDashboardQuery({ ctx: given, range, compare: wanted, filters: rawFilters, queries, now = new Date(), giveUpMs = GIVE_UP_MS } = {}) {
  const ctx = ownContext(given);
  const request = parseRange(range, now);
  const compare = parseCompare(wanted);
  const filters = cleanFilters(rawFilters);
  if (!Array.isArray(queries)) throw badInput('Send a list of queries.');
  if (queries.length > CATALOG.limits.queries) throw badInput(`At most ${CATALOG.limits.queries} queries at once.`);

  // Sources that answer from our own database count until today (but see daysFor).
  const today = utcDay(now);
  const window = windowFor(request, { lastDay: today });
  const previousRange = previousFor(request, window, compare);
  const base = { range: { start: window.start, end: window.end }, previousRange, compare, request: range, now };

  const results = {};
  const bySource = new Map();
  const wantedQueries = [];
  for (const raw of queries) {
    let query;
    try {
      query = cleanQuery(raw, filters);
      if (Object.prototype.hasOwnProperty.call(results, query.id) || wantedQueries.some((w) => w.query.id === query.id)) {
        throw badInput('Two queries have the same id.');
      }
    } catch (err) {
      const id = typeof raw?.id === 'string' ? raw.id.slice(0, 80) : null;
      if (id && !wantedQueries.some((w) => w.query.id === id)) results[id] = blank(request, 'error', { notes: ['bad_query'] });
      continue;
    }
    const parts = splitBySource(query);
    wantedQueries.push({ query, sources: [...parts.keys()] });
    for (const [source, part] of parts) bySource.set(source, [...(bySource.get(source) || []), part]);
  }

  const answers = Object.fromEntries(await Promise.all([...bySource].map(async ([source, list]) => [
    source, await askSource(source, ctx, { ...base, queries: list }, request, giveUpMs),
  ])));
  for (const { query, sources } of wantedQueries) {
    results[query.id] = mergeResults(query, sources.map((s) => answers[s]?.[query.id]));
  }
  // After the kept answers: an icon that was fetched meanwhile shows at once.
  const withIcons = await siteIcons.withRowIcons(results, wantedQueries.map((w) => w.query));
  return { generatedAt: new Date().toISOString(), results: withIcons };
}

/** Where each source of a dashboard stands. The client sees no names and no links. */
async function connectionStates(given) {
  const ctx = ownContext(given);
  const agency = ctx.audience === 'agency';
  // Only for the links: read beside the states.
  const reading = (async () => {
    if (!agency) return null;
    try {
      const ws = await require('../../models/Workspace').findById(ctx.workspaceId).select('workspaceNumber').lean();
      return ws?.workspaceNumber ?? null;
    } catch (err) {
      console.warn('[dashboard] workspace number not read:', err.message);
      return null;
    }
  })();
  const pairs = await Promise.all(SOURCES.map(async (source) => {
    const file = load(source);
    let got = { status: 'error' };
    if (file && typeof file.state === 'function') {
      try {
        got = (await file.state(ctx)) || got;
      } catch (err) {
        console.error(`[dashboard] state of ${source} failed: ${err.message}`);
      }
    }
    const number = await reading;
    const href = got.href || (OWN_DAYS.has(source) && number !== null ? `/workspace/${number}/sites` : null);
    return [source, { status: got.status, name: agency ? got.name || null : null, href: agency ? href : null }];
  }));
  return Object.fromEntries(pairs);
}

module.exports = {
  runDashboardQuery,
  connectionStates,
  purge: cache.purge,
};
