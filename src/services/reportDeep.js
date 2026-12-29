'use strict';

/**
 * `data.deep`: the extra block of a monthly report snapshot that the full
 * reports read (shape: notes/spec-data.md section 5, frontend
 * components/report-builder/deep.ts).
 *
 *   buildDeep({ workspace, period, sources, now }) -> { deep, failed }
 *   sources = { sites, gsc, tracker }: what the snapshot already read.
 *
 * Every part stands alone: a source that is not connected is null, one that
 * failed or was too slow is null and named in `failed`, and a single list that
 * failed is null while the rest of its part stays. The whole block has
 * DEEP_LIMIT_MS from its start; what has not arrived by then is left out. It
 * never throws.
 *
 * Rules that keep one number the same on every page:
 *  - the Search Console month ends on the day the headline ends (dataThrough),
 *    stored months win over a new answer, and only months nobody stored are
 *    asked from Google;
 *  - with "store no data" switched on for Search Console, deep.gsc is null, as
 *    gsc.history is (Google's rows would be stored with the snapshot);
 *  - a month in progress compares with the same first days of the month before,
 *    the rule of the report's own Search Console change;
 *  - Analytics compares with the whole month before, like the report's own
 *    Analytics block;
 *  - a page is one row, whatever its addresses in Google ("/page/",
 *    "/page?srsltid=..."): the key of the dashboards;
 *  - the lists are the top of a longer one: `counts` says how long it is;
 *  - the totals of the months count every website, the lists only the GSC_SITES
 *    with the most clicks: `sites` says how many. A month that cannot count
 *    every website is a gap, never a smaller month;
 *  - the estimate of a month in progress is for a whole month.
 *
 * Property names, monitor ids and workspace names never enter the block: parts
 * of it can cross to a client link.
 */

const { hostOf, pageKey, pagePath } = require('./dashboardData/pageKey');

const DEEP_VERSION = 1;
const DEEP_LIMIT_MS = 15 * 1000;
const GSC_MONTHS = 16;
const GA4_MONTHS = 14;
const AI_MONTHS = 14;
// Most workspaces have one site. More would multiply the long lists asked from
// Google. The days, one short answer per site, are asked from every site.
const GSC_SITES = 3;
const DAY_SITES = 40;
const LIST_ROWS = 5000;
const LANDING_ROWS = 1000;
const NEAR_ROWS = 25000; // Google sends the most clicked first; page two needs all.
const KEEP_ROWS = 60;
const KEEP_COUNTRIES = 10;
const KEEP_AI_PAGES = 25;
const KEEP_LANDING = 25;
const KEEP_OPPORTUNITIES = 12;
const KEEP_GAPS = 4;
const KEEP_PUBLISHED = 60;
const KEEP_UPDATED = 30;
const TITLES = 5000;
// The best results and the worst ones; work.totals counts all of them.
const KEEP_RESULTS = 25;
const KEEP_WORST = 10;
const MONITORS = 10;
const GOOGLE_AI_SINCE = '2026-05-18';
// The same month asked again (preview, then generate) is answered from memory.
const REUSE_MS = 10 * 60 * 1000;
// A quiet site has days without a row; a longer gap is a property that began later.
const FIRST_DAY_SLACK = 7;

const lazy = {
  reports: () => require('./reportService'),
  gsc: () => require('./gscService'),
  ga4: () => require('./ga4Service'),
  cache: () => require('./dashboardData/cache'),
  resolver: () => require('./gscSiteResolver'),
};

// Test seam: tests replace members, the app never does.
const deps = {
  limitMs: DEEP_LIMIT_MS,
  gscAuth: (orgId) => lazy.gsc().getAuthContext(orgId),
  gscQuery: (orgId, property, params, auth) => lazy.gsc().querySearchAnalytics(orgId, property, params, auth, { timeout: 12000, pause: true }),
  ga4Auth: (orgId) => lazy.ga4().getAuthContext(orgId),
  ga4Report: (auth, propertyId, body) => lazy.ga4().runReport(auth, propertyId, body, { timeout: 12000 }),
};

/* ── Time and small helpers ───────────────────────────────────────────────── */

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * `within(promise)` rejects with DEEP_TIMEOUT once the block's time is over.
 * `check()` throws the same: a question that still waits for its turn is then
 * not sent, nobody would read the answer.
 */
function startClock(ms) {
  let timer;
  let ended = false;
  const over = new Promise((_, reject) => {
    timer = setTimeout(() => { ended = true; reject(codedError('DEEP_TIMEOUT')); }, ms);
    timer.unref?.();
  });
  over.catch(() => {});
  return {
    within: (promise) => Promise.race([promise, over]),
    check: () => { if (ended) throw codedError('DEEP_TIMEOUT'); },
    stop: () => { ended = true; clearTimeout(timer); },
  };
}

const shift = (period, n) => {
  const [y, m] = period.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
};
const lastDayOf = (period) => {
  const [y, m] = period.split('-').map(Number);
  return `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
const firstDayOf = (period) => `${period}-01`;
const minDay = (a, b) => (a < b ? a : b);
const maxDay = (a, b) => (a > b ? a : b);
const dayOf = (date) => new Date(date).toISOString().slice(0, 10);
const addDays = (day, n) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * 864e5);
const round = (v, digits = 0) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** digits) / 10 ** digits : null);

/** Newest `n` months that end with `period`, oldest first. */
const monthsUntil = (period, n) => Array.from({ length: n }, (_, i) => shift(period, i - n + 1));

/** The part of the month before that a month up to `end` compares with. */
function comparedDays(period, end) {
  const before = shift(period, -1);
  const whole = end === lastDayOf(period);
  const last = whole ? lastDayOf(before) : minDay(`${before}-${end.slice(8, 10)}`, lastDayOf(before));
  return { start: firstDayOf(before), end: last, whole };
}

/* ── Search Console ───────────────────────────────────────────────────────── */

/** Sites whose Search Console data may be asked for and kept, most clicks first. */
async function searchSites(orgId, sites) {
  const resolver = lazy.resolver();
  const conn = await require('../models/GscConnection').findOne({ organizationId: orgId })
    .select('refreshToken persistData needsReconnect connectedAt').lean();
  if (!resolver.gscStorageAllowed(conn) || conn.needsReconnect) return { sites: [], of: 0 };
  const open = (sites || []).filter((s) => s && s.gscPropertyId && !s.locked);
  const covered = resolver.coveredSiteIds(open);
  const own = open.filter((s) => !covered.has(String(s._id)));
  own.sort((a, b) => (b.snapshotStats?.clicks || 0) - (a.snapshotStats?.clicks || 0) || (String(a._id) < String(b._id) ? -1 : 1));
  return { sites: own.slice(0, GSC_SITES), others: own.slice(GSC_SITES, DAY_SITES), of: own.length, stamp: conn.connectedAt ? +new Date(conn.connectedAt) : 0 };
}

/** Rows of several sites as one Map(key -> { clicks, impressions, weight }). */
function mergeRows(answers, keyOf = (r) => r.keys[0]) {
  const map = new Map();
  for (const answer of answers) {
    for (const r of answer?.rows || []) {
      const key = keyOf(r);
      if (!key) continue;
      const row = map.get(key) || { clicks: 0, impressions: 0, weight: 0 };
      row.clicks += r.clicks || 0;
      row.impressions += r.impressions || 0;
      row.weight += (r.position || 0) * (r.impressions || 0);
      map.set(key, row);
    }
  }
  return map;
}

const NONE = { clicks: 0, impressions: 0, weight: 0 };
const counts = (r) => ({ clicks: r.clicks, impressions: r.impressions });
const placed = (r) => ({
  ...counts(r),
  ctr: r.impressions > 0 ? round((r.clicks / r.impressions) * 100, 2) : null,
  position: r.impressions > 0 ? round(r.weight / r.impressions, 1) : null,
});
const sumOf = (rows) => rows.reduce((s, r) => ({ clicks: s.clicks + r.clicks, impressions: s.impressions + r.impressions, weight: s.weight + r.weight }), NONE);

/**
 * Up to KEEP_ROWS keys for the tables and the "gains and losses" charts: the
 * top of now, the top of before, then the largest moves.
 */
function chooseKeys(now, before, { limit = KEEP_ROWS, field = 'clicks', second = 'impressions' } = {}) {
  const top = (map) => [...map].sort((a, b) => b[1][field] - a[1][field] || b[1][second] - a[1][second] || (a[0] < b[0] ? -1 : 1)).map(([k]) => k);
  const chosen = new Set(top(now).slice(0, Math.ceil(limit / 2)));
  const add = (keys, n) => {
    let left = n;
    for (const k of keys) {
      if (left <= 0 || chosen.size >= limit) return;
      if (!chosen.has(k)) { chosen.add(k); left -= 1; }
    }
  };
  if (before) {
    add(top(before), Math.floor(limit / 5));
    const keys = new Set([...now.keys(), ...before.keys()]);
    const move = (k) => (now.get(k)?.[field] || 0) - (before.get(k)?.[field] || 0);
    const moved = [...keys].map((k) => [k, move(k)]);
    const side = Math.floor(limit / 6);
    add(moved.filter(([, d]) => d > 0).sort((a, b) => b[1] - a[1]).map(([k]) => k), side);
    add(moved.filter(([, d]) => d < 0).sort((a, b) => a[1] - b[1]).map(([k]) => k), side);
  }
  add(top(now), limit);
  return [...chosen].sort((a, b) => (now.get(b)?.[field] || 0) - (now.get(a)?.[field] || 0)
    || (now.get(b)?.[second] || 0) - (now.get(a)?.[second] || 0) || (a < b ? -1 : 1));
}

/**
 * How long the whole list is, and how many of it grew or fell. A row without a
 * month before is no gain when the source leaves it out (`fresh` false).
 */
function listCounts(now, before, { field = 'clicks', fresh = false } = {}) {
  if (!before) return { all: now.size, grew: null, fell: null };
  const old = (k) => before.get(k)?.[field] || 0;
  return {
    all: now.size,
    grew: [...now].filter(([k, r]) => (fresh || before.has(k)) && r[field] > old(k)).length,
    fell: [...before].filter(([k, r]) => (now.get(k)?.[field] || 0) < r[field]).length,
  };
}

/** The address that stands for each page: a plain one, else the one with the most clicks. */
function addressesOf(answers, keyOf) {
  const best = new Map();
  for (const r of answers.flatMap((a) => a?.rows || [])) {
    const url = r.keys[0];
    const plain = !/[?#]/.test(url);
    const old = best.get(keyOf(r));
    if (!old || (plain && !old.plain) || (plain === old.plain && (r.clicks || 0) > old.clicks)) best.set(keyOf(r), { url, plain, clicks: r.clicks || 0 });
  }
  return new Map([...best].map(([k, v]) => [k, v.url]));
}

/** Clicks that all pages won, and all that pages lost: one page's part is a part of these, not of the net change. */
function moveSums(now, before) {
  let gained = 0;
  let lost = 0;
  for (const key of new Set([...now.keys(), ...before.keys()])) {
    const d = (now.get(key)?.clicks || 0) - (before.get(key)?.clicks || 0);
    if (d > 0) gained += d; else lost -= d;
  }
  return { gained, lost };
}

/** The published articles with their addresses, so a sentence can call a page by its title. */
const articleTitles = (workspaceId) => require('../models/Content').find({ workspaceId, publishedUrl: { $nin: [null, ''] } })
  .select('title publishedUrl').limit(TITLES).lean();

/** (query) => does it hold the client's own name; null when the name is not known. */
function brandTest(names) {
  const words = [...new Set(names.map((n) => String(n || '').toLowerCase().replace(/[\s-]+/g, '')).filter((n) => n.length >= 3))];
  if (words.length === 0) return null;
  // Letters with an optional space or hyphen between them, as whole words:
  // the AI Tracker's rule for a question that names the brand.
  const body = words.map((w) => [...w].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s.-]?')).join('|');
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${body})($|[^\\p{L}\\p{N}])`, 'u');
  return (query) => re.test(String(query || '').toLowerCase());
}

async function brandNames(workspaceId, sites) {
  const { extractBrand } = require('./aiTrackerScanEngine');
  const trackers = await require('../models/AiTracker').find({ workspaceId }).select('domain brandAliases').limit(MONITORS).lean();
  const domains = trackers.length > 0 ? trackers.map((t) => t.domain) : (sites || []).map((s) => hostOf(s.url || s.gscPropertyId));
  return [...domains.filter(Boolean).map((d) => extractBrand(d)), ...trackers.flatMap((t) => (Array.isArray(t.brandAliases) ? t.brandAliases : []))];
}

/**
 * Months of the trend, oldest first. The report month is the headline. A
 * stored month wins unless it is only a part and Google has all of it. A month
 * that nobody knows is left out: a gap, never a zero. `days` is empty when it
 * does not count every website.
 */
function searchMonths(period, headline, days, asked, end) {
  const points = new Map();
  const stored = new Map((headline?.history || []).map((p) => [p.period, p]));
  const known = [...days.keys()].sort();
  const first = known[0] || null;
  for (const month of monthsUntil(period, GSC_MONTHS)) {
    const point = stored.get(month);
    if (point && (!point.partial || month === period)) {
      points.set(month, { period: month, clicks: point.clicks, impressions: point.impressions, ctr: point.ctr, position: point.position, ...(point.partial ? { partial: true } : {}) });
      continue;
    }
    const start = firstDayOf(month);
    const last = month === period ? end : lastDayOf(month);
    if (first && asked && start >= asked && first <= last) {
      const row = sumOf([...days].filter(([d]) => d >= start && d <= last).map(([, r]) => r));
      const late = first > addDays(start, FIRST_DAY_SLACK) || last < lastDayOf(month);
      points.set(month, { period: month, ...placed(row), ...(late ? { partial: true } : {}) });
    } else if (point) {
      points.set(month, { period: month, clicks: point.clicks, impressions: point.impressions, ctr: point.ctr, position: point.position, partial: true });
    }
  }
  return [...points.values()];
}

/** States of one property, not failures: the other sites go on without it. */
const GSC_STATES = new Set(['GSC_NOT_CONNECTED', 'GSC_REVOKED', 'GSC_PROPERTY_FORBIDDEN']);

async function buildSearch({ workspace, period, sources, now, clock, failed }) {
  const orgId = workspace.organizationId ? String(workspace.organizationId) : null;
  if (!orgId || !(sources.sites || []).some((s) => s && s.gscPropertyId)) return null;
  const picked = await clock.within(searchSites(orgId, sources.sites));
  if (picked.sites.length === 0) return null;

  const gscService = lazy.gsc();
  const cache = lazy.cache();
  const latest = gscService.latestFinalDay(now).toISOString().slice(0, 10);
  const oldest = addDays(latest, -gscService.GSC_RETENTION_DAYS);
  // The approximate fallback of the headline is not this month: it sets no end.
  const headline = sources.gsc && !sources.gsc.approximate ? sources.gsc : null;
  const end = minDay(lastDayOf(period), headline?.dataThrough || latest);
  const start = firstDayOf(period);
  const window = end >= start && start >= oldest ? { startDate: start, endDate: end } : null;
  const before = comparedDays(period, window ? end : lastDayOf(period));
  const previous = window && before.start >= oldest ? { startDate: before.start, endDate: before.end } : null;

  let auth = null;
  const closed = new Set();
  /** One question to every site: [answer per site, null for a closed one]. `pack` makes the kept answer small. */
  const ask = (name, params, pack = (r) => ({ rows: r.rows || [] }), sites = picked.sites) => clock.within(Promise.all(sites.map(async (site) => {
    const property = site.gscPropertyId;
    try {
      const { value } = await cache.cached({
        key: ['deep', picked.stamp, property, name, JSON.stringify(params)],
        orgId, workspaceId: String(workspace._id), source: 'gsc', fresh: REUSE_MS, keep: REUSE_MS,
      }, () => cache.limited(
        [['all', cache.LIMITS.all], [`gsc:${orgId}`, cache.LIMITS.gscOrg], [`gsc:${orgId}:${property}`, cache.LIMITS.gscProperty]],
        async () => {
          clock.check();
          auth = auth || deps.gscAuth(orgId);
          return pack(await deps.gscQuery(orgId, property, params, await auth));
        },
      ));
      return value;
    } catch (err) {
      if (!GSC_STATES.has(err.code)) throw err;
      closed.add(site);
      return null;
    }
  })));
  /** null when this one list failed; the part goes on without it. */
  const soft = async (promise) => {
    try {
      return await promise;
    } catch (err) {
      failed.push(`gsc:${err.code || 'error'}`);
      return null;
    }
  };
  const list = (dimension, extra = {}) => Promise.all([
    window ? soft(ask(dimension, { ...window, dimensions: [dimension], rowLimit: LIST_ROWS, ...extra })) : null,
    previous ? soft(ask(dimension, { ...previous, dimensions: [dimension], rowLimit: LIST_ROWS, ...extra })) : null,
  ]);

  const asked = maxDay(firstDayOf(shift(period, 1 - GSC_MONTHS)), oldest);
  const lastAsked = end >= start ? end : lastDayOf(shift(period, -1));
  const dayParams = { startDate: asked, endDate: lastAsked, dimensions: ['date'], rowLimit: 1000 };
  const [dayAnswers, otherDays, articles, names, queries, pages, devices, countries, ai, near] = await Promise.all([
    // Decides about the whole part: without days there is nothing to build on.
    lastAsked >= asked ? ask('days', dayParams) : [],
    lastAsked >= asked && picked.others.length > 0 ? soft(ask('days', dayParams, undefined, picked.others)) : [],
    soft(clock.within(articleTitles(workspace._id))),
    clock.within(brandNames(workspace._id, picked.sites)),
    list('query'), list('page'), list('device'), list('country'),
    googleAi({ window, before, end, soft, ask }),
    window ? soft(ask('near', { ...window, dimensions: ['query', 'page'], rowLimit: NEAR_ROWS }, packNear)) : null,
  ]);

  const open = picked.sites.filter((s) => !closed.has(s));
  if (open.length === 0) return null;

  const home = hostOf(open[0].url || open[0].gscPropertyId);
  // The websites of the lists, and all of them: a list is a part of the first, a month is the second.
  const listDays = mergeRows(dayAnswers);
  const days = mergeRows([...dayAnswers, ...(otherDays || [])]);
  const inDays = (map, from, to) => sumOf([...map].filter(([d]) => d >= from && d <= to).map(([, r]) => r));
  const totalOf = (map) => (window ? inDays(map, start, end) : null);
  const beforeOf = (map) => (previous && [...map.keys()].some((d) => d <= previous.endDate) ? inDays(map, previous.startDate, previous.endDate) : null);
  const total = totalOf(listDays);
  const totalBefore = beforeOf(listDays);
  const allNow = totalOf(days);
  // Every website answered, or their days add up to the headline without the ones that did not.
  const everySite = otherDays !== null && closed.size === 0 && picked.sites.length + picked.others.length === picked.of;
  const likeHeadline = !headline || (!!allNow && Math.abs(allNow.clicks - headline.clicks) <= Math.max(3, headline.clicks * 0.02));
  const wholeSum = everySite || likeHeadline;
  const mapOf = (answers, keyOf) => (answers ? mergeRows(answers, keyOf) : null);
  const lower = (r) => String(r.keys[0] || '').toLowerCase();

  const queryNow = mapOf(queries[0]);
  const queryBefore = mapOf(queries[1]);
  const isBrand = brandTest(names);
  const samePage = (r) => pageKey(r.keys[0], home) || r.keys[0];
  const pageNow = mapOf(pages[0], samePage);
  const pageBefore = mapOf(pages[1], samePage);
  const addresses = addressesOf([...(pages[0] || []), ...(pages[1] || [])], samePage);
  // A list as long as one answer of Google can be longer: its length is not known.
  const complete = (answers) => answers.every((list) => !list || list.every((a) => !a || a.rows.length < LIST_ROWS));
  const prevPlaced = (map, key) => {
    const r = map?.get(key);
    return r ? { ...counts(r), position: placed(r).position } : null;
  };
  const titles = new Map((articles || []).filter((c) => c.title).map((c) => [pageKey(c.publishedUrl, home), c.title]));
  const titled = (key) => (titles.has(key) ? { title: titles.get(key) } : {});
  const { DEVICES } = require('./dashboardData/windowed');
  const { countryName } = require('./dashboardData/countries');
  const deviceNow = mapOf(devices[0], lower);
  const deviceBefore = mapOf(devices[1], lower);
  const split = (map, old, key, label) => ({ key, label, ...counts(map.get(key) || NONE), previous: old ? counts(old.get(key) || NONE) : null });

  const part = {
    months: searchMonths(period, headline, wholeSum ? days : new Map(), asked, end),
    daily: window ? gscService.fillDaily([...days].filter(([d]) => d >= start).map(([d, r]) => ({ keys: [d], ...counts(r) })), start, end)
      .map((d) => ({ date: d.date, clicks: d.clicks, impressions: d.impressions })) : [],
    queries: queryNow && chooseKeys(queryNow, queryBefore).map((query) => ({
      query, ...placed(queryNow.get(query) || NONE), previous: prevPlaced(queryBefore, query), brand: isBrand ? isBrand(query) : false,
    })),
    pages: pageNow && chooseKeys(pageNow, pageBefore).map((key) => ({
      path: pagePath(addresses.get(key), home), url: addresses.get(key), ...titled(key), ...placed(pageNow.get(key) || NONE), previous: prevPlaced(pageBefore, key),
    })),
    ...(pageNow && pageBefore && complete(pages) ? { pageMoves: moveSums(pageNow, pageBefore) } : {}),
    counts: {
      queries: queryNow && complete(queries) ? listCounts(queryNow, queryBefore) : null,
      pages: pageNow && complete(pages) ? listCounts(pageNow, pageBefore) : null,
    },
    devices: deviceNow && [...new Set([...deviceNow.keys(), ...(deviceBefore?.keys() || [])])]
      .map((key) => split(deviceNow, deviceBefore, key, DEVICES[key] || key)).sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions),
    countries: countryRows(mapOf(countries[0], lower), mapOf(countries[1], lower), total, totalBefore, split, countryName),
    brand: queryNow && isBrand ? brandSplit(queryNow, queryBefore, isBrand, total) : null,
    ai: ai && googleAiPart(ai, home, titled),
  };
  if (picked.of > open.length) part.sites = { counted: open.length, of: picked.of };
  const nothing = part.months.length === 0 && !(part.queries || []).length;
  return nothing ? null : { part, near: near ? mergeNear(near, monthShare(period, end)) : null, pageClicks: pageNow && window ? { rows: mergeRows(pages[0]), home, whole: pages[0].every((a) => !a || a.rows.length < LIST_ROWS) } : null };
}

function countryRows(now, before, total, totalBefore, split, nameOf) {
  if (!now) return null;
  const rows = [...now].sort((a, b) => b[1].clicks - a[1].clicks || b[1].impressions - a[1].impressions).slice(0, KEEP_COUNTRIES)
    .map(([key]) => split(now, before, key, nameOf(key)));
  if (!total || now.size <= rows.length) return rows;
  const left = (all, pick) => ({
    clicks: Math.max(0, all.clicks - rows.reduce((s, r) => s + (pick(r)?.clicks || 0), 0)),
    impressions: Math.max(0, all.impressions - rows.reduce((s, r) => s + (pick(r)?.impressions || 0), 0)),
  });
  return [...rows, { key: 'rest', label: 'Other countries', ...left(total, (r) => r), previous: before && totalBefore ? left(totalBefore, (r) => r.previous) : null }];
}

/**
 * Searches with and without the client's name, from the queries that Google
 * shows. shownShare: how much of all clicks those are (0 to 1). The rest are
 * hidden searches: nobody knows if they held the name.
 */
function brandSplit(now, before, isBrand, total) {
  const side = (map, want) => counts(sumOf([...map].filter(([q]) => isBrand(q) === want).map(([, r]) => r)));
  const shown = sumOf([...now.values()]).clicks;
  return {
    branded: { ...side(now, true), previous: before ? side(before, true) : null },
    other: { ...side(now, false), previous: before ? side(before, false) : null },
    shownShare: total && total.clicks > 0 ? Math.min(1, round(shown / total.clicks, 3)) : null,
  };
}

/** Google AI Overviews and AI Mode. A property without that data answers 400: null, no failure. */
async function googleAi({ window, before, end, soft, ask }) {
  if (!window || end < GOOGLE_AI_SINCE) return null;
  const range = { startDate: maxDay(window.startDate, GOOGLE_AI_SINCE), endDate: end };
  const old = before.start >= GOOGLE_AI_SINCE ? { startDate: before.start, endDate: before.end } : null;
  const scope = { type: 'web', scope: 'generativeAi' };
  const quiet = (promise) => soft(promise.catch((err) => {
    const cause = err?.cause || err;
    if (Number(cause?.response?.status ?? cause?.status ?? cause?.code) === 400) return null;
    throw err;
  }));
  const [total, previous, pages] = await Promise.all([
    quiet(ask('ai', { ...range, dimensions: [], ...scope })),
    old ? quiet(ask('ai', { ...old, dimensions: [], ...scope })) : null,
    quiet(ask('ai', { ...range, dimensions: ['page'], rowLimit: LIST_ROWS, ...scope })),
  ]);
  return total ? { total, previous, pages } : null;
}

function googleAiPart({ total, previous, pages }, home, titled) {
  const all = (answers) => counts(sumOf([...mergeRows(answers, () => 'all').values()]));
  return {
    ...all(total),
    previous: previous ? all(previous) : null,
    pages: pages ? aiPageRows(pages, home, titled) : null,
  };
}

function aiPageRows(answers, home, titled = () => ({})) {
  const samePage = (r) => pageKey(r.keys[0], home) || r.keys[0];
  const addresses = addressesOf(answers, samePage);
  return [...mergeRows(answers, samePage)].sort((a, b) => b[1].impressions - a[1].impressions || b[1].clicks - a[1].clicks)
    .slice(0, KEEP_AI_PAGES).map(([key, r]) => ({ path: pagePath(addresses.get(key), home), ...titled(key), ...counts(r) }));
}

/** Searches on Google's second page, the most to win first (gscService.rankStrikingDistance). */
function packNear(answer) {
  const { rows } = lazy.gsc().rankStrikingDistance(answer.rows || [], { cap: Infinity });
  const open = rows.filter((r) => r.potentialClicks > 0).sort((a, b) => b.potentialClicks - a.potentialClicks || b.impressions - a.impressions);
  return { rows: open.slice(0, KEEP_OPPORTUNITIES * 2), total: open.length };
}

/** How much of the month the days up to `end` are: 25 of 31 days is 0.806. */
const monthShare = (period, end) => (end >= lastDayOf(period) ? 1 : Number(end.slice(8, 10)) / Number(lastDayOf(period).slice(8, 10)));

/** `share`: the estimate counts the views so far, the report says "a month". */
const mergeNear = (answers, share = 1) => ({
  rows: answers.flatMap((a) => a?.rows || []).sort((a, b) => b.potentialClicks - a.potentialClicks || b.impressions - a.impressions)
    .map((r) => (share < 1 ? { ...r, potentialClicks: Math.round(r.potentialClicks / share) } : r)),
  total: answers.reduce((n, a) => n + (a?.total || 0), 0),
});

/* ── Analytics ────────────────────────────────────────────────────────────── */

/** States, not failures: an older number must not stand in for them. */
const GA4_STATES = new Set(['GA4_NOT_CONNECTED', 'GA4_REVOKED', 'GA4_PROPERTY_FORBIDDEN', 'GA4_NOT_LINKED']);

const m = (...names) => names.map((name) => ({ name }));

async function buildAnalytics({ workspace, period, sources, now, clock, failed }) {
  const reports = lazy.reports();
  const link = await clock.within(reports._analyticsLink(require('../models/Ga4SiteLink'), workspace, sources.sites || []));
  if (!link) return null;
  const orgId = String(workspace.organizationId);
  const ga4Service = lazy.ga4();
  const cache = lazy.cache();
  // The days of the report's own Analytics block: a day needs two days to settle.
  const end = minDay(lastDayOf(period), dayOf(now.getTime() - 2 * 864e5));
  if (end < firstDayOf(period)) return null;
  const before = shift(period, -1);
  const ranges = [
    { startDate: firstDayOf(period), endDate: end, name: 'current' },
    { startDate: firstDayOf(before), endDate: lastDayOf(before), name: 'previous' },
  ];
  const long = [{ startDate: firstDayOf(shift(period, 1 - GA4_MONTHS)), endDate: end }];
  const byMonth = m('yearMonth');
  const organic = ga4Service.channelFilter('organic');
  const ai = ga4Service.channelFilter('ai');

  let auth = null;
  let currency = null;
  const ask = async (name, body) => {
    const { value } = await clock.within(cache.cached({
      key: ['deep', link.propertyId, name, JSON.stringify(body)],
      orgId, workspaceId: String(workspace._id), source: 'ga4', fresh: REUSE_MS, keep: REUSE_MS,
    }, () => cache.limited(
      [['all', cache.LIMITS.all], [`ga4:${orgId}:${link.propertyId}`, cache.LIMITS.ga4Property]],
      async () => {
        clock.check();
        auth = auth || deps.ga4Auth(orgId);
        const res = await deps.ga4Report(await auth, link.propertyId, body);
        return { rows: ga4Service.parseRows(res), currency: ga4Service.metaOf(res).currencyCode };
      },
    )));
    currency = currency || value.currency;
    return value.rows;
  };
  const soft = async (promise) => {
    try {
      return await promise;
    } catch (err) {
      if (GA4_STATES.has(err.code)) throw err;
      failed.push(`ga4:${err.code || 'error'}`);
      return null;
    }
  };

  let answers;
  try {
    answers = await Promise.all([
      ask('months', { dateRanges: long, dimensions: byMonth, metrics: m('sessions', 'totalUsers', 'keyEvents', 'totalRevenue'), limit: 50 }),
      soft(ask('organic', { dateRanges: long, dimensions: byMonth, metrics: m('sessions', 'keyEvents', 'totalRevenue', 'ecommercePurchases'), dimensionFilter: organic, limit: 50 })),
      soft(ask('ai', { dateRanges: long, dimensions: byMonth, metrics: m('sessions', 'keyEvents', 'totalRevenue'), dimensionFilter: ai, limit: 50 })),
      soft(ask('channels', { dateRanges: ranges, dimensions: m('sessionDefaultChannelGroup'), metrics: m('sessions', 'keyEvents', 'totalRevenue'), limit: 100 })),
      soft(ask('landing', { dateRanges: ranges, dimensions: m('landingPage'), metrics: m('sessions', 'keyEvents', 'totalRevenue'), dimensionFilter: organic, orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: LANDING_ROWS })),
      soft(ask('assistants', { dateRanges: ranges, dimensions: m('sessionSource'), metrics: m('sessions', 'keyEvents'), dimensionFilter: ai, limit: 250 })),
      soft(ask('first', { dateRanges: long, dimensions: m('date'), metrics: m('sessions'), orderBys: [{ dimension: { dimensionName: 'date' } }], limit: 1 })),
    ]);
  } catch (err) {
    if (GA4_STATES.has(err.code)) return null;
    throw err;
  }
  const [months, organicMonths, aiMonths, channels, landing, assistants, firstDays] = answers;
  // The month in which counting began is only a part of a month.
  const begun = String(firstDays?.[0]?.date || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const begunLate = /^\d{4}-\d{2}-\d{2}$/.test(begun) && begun.slice(8) !== '01' ? begun.slice(0, 7) : null;

  // A property that tracks no money has no revenue: null, not 0.
  const money = months.some((r) => r.totalRevenue);
  const key = (r) => `${String(r.yearMonth).slice(0, 4)}-${String(r.yearMonth).slice(4, 6)}`;
  const index = (rows) => (rows ? new Map(rows.map((r) => [key(r), r])) : null);
  const all = index(months);
  const org = index(organicMonths);
  const bots = index(aiMonths);
  // Analytics leaves out a month without visits. The report month is then a 0.
  if (!all.has(period)) all.set(period, { yearMonth: period.replace('-', '') });
  const cell = (map, month, field, digits = 0) => (!map ? null : round(map.get(month)?.[field] || 0, digits));
  const cash = (map, month) => (money ? cell(map, month, 'totalRevenue', 2) : null);
  const result = (map, month) => (map && all.has(month) ? { sessions: cell(map, month, 'sessions'), keyEvents: cell(map, month, 'keyEvents', 2), revenue: cash(map, month) } : null);

  const side = (rows, keyOf) => {
    if (!rows) return null;
    const maps = { current: new Map(), previous: new Map() };
    for (const r of rows) {
      const k = keyOf(r);
      const map = maps[r.dateRange === 'previous' ? 'previous' : 'current'];
      if (!k) continue;
      const row = map.get(k) || { sessions: 0, keyEvents: 0, revenue: 0 };
      row.sessions += r.sessions || 0;
      row.keyEvents += r.keyEvents || 0;
      row.revenue += r.totalRevenue || 0;
      map.set(k, row);
    }
    return maps;
  };
  const values = (r) => ({ sessions: round(r?.sessions || 0), keyEvents: round(r?.keyEvents || 0, 2), revenue: money ? round(r?.revenue || 0, 2) : null });
  const hadBefore = all.has(before);
  const pair = (maps, k) => ({ ...values(maps.current.get(k)), previous: hadBefore ? values(maps.previous.get(k)) : null });
  const { AI_ASSISTANTS, OTHER_AI, assistantForSource } = require('./aiReferrers');
  const names = new Map([...AI_ASSISTANTS, OTHER_AI].map((a) => [a.id, a.label]));

  const channelMaps = side(channels, (r) => r.sessionDefaultChannelGroup);
  const landingMaps = side(landing, (r) => ga4Service.pathKey(r.landingPage));
  const assistantMaps = side(assistants, (r) => assistantForSource(r.sessionSource).id);
  const bySessions = (a, b) => (b.sessions || 0) - (a.sessions || 0) || (b.previous?.sessions || 0) - (a.previous?.sessions || 0);
  const keysOf = (maps) => [...new Set([...maps.current.keys(), ...maps.previous.keys()])];

  const part = {
    currency: money && /^[A-Z]{3}$/.test(currency || '') ? currency : null,
    months: monthsUntil(period, GA4_MONTHS).filter((month) => all.has(month)).map((month) => ({
      period: month,
      sessions: cell(all, month, 'sessions'), users: cell(all, month, 'totalUsers'), keyEvents: cell(all, month, 'keyEvents', 2), revenue: cash(all, month),
      organicSessions: cell(org, month, 'sessions'), organicKeyEvents: cell(org, month, 'keyEvents', 2), organicRevenue: cash(org, month),
      aiSessions: cell(bots, month, 'sessions'),
      ...(month === begunLate ? { partial: true } : {}),
    })),
    channels: channelMaps && keysOf(channelMaps).map((channel) => ({ channel, ...pair(channelMaps, channel) })).sort(bySessions),
    landingPages: landingMaps && chooseKeys(landingMaps.current, hadBefore ? landingMaps.previous : null, { limit: KEEP_LANDING, field: 'sessions', second: 'keyEvents' })
      .map((path) => ({ path, ...pair(landingMaps, path), clicks: null })),
    counts: { landingPages: landingMaps && (landing || []).length < LANDING_ROWS ? listCounts(landingMaps.current, hadBefore ? landingMaps.previous : null, { field: 'sessions', fresh: true }) : null },
    assistants: assistantMaps && keysOf(assistantMaps).map((id) => {
      const { revenue: _r, previous, ...row } = pair(assistantMaps, id);
      return { id, label: names.get(id) || id, ...row, previous: previous && { sessions: previous.sessions, keyEvents: previous.keyEvents } };
    }).sort(bySessions),
    organic: withOrders(org, period, { result, money, cell, all }),
    ai: bots ? { ...result(bots, period), previous: result(bots, before) } : null,
  };
  return { part };
}

/** Organic Search now, the month before and the same month last year. */
function withOrders(org, period, { result, money, cell, all }) {
  if (!org) return null;
  const at = (month) => {
    const r = result(org, month);
    return r && { ...r, orders: money ? cell(org, month, 'ecommercePurchases') : null };
  };
  const lastYear = shift(period, -12);
  return { ...at(period), previous: all.has(shift(period, -1)) ? at(shift(period, -1)) : null, lastYear: all.has(lastYear) ? at(lastYear) : null };
}

/**
 * Google clicks of each landing page. The two sources end on different days in
 * a running month, so the column has clicks only for a month that is over.
 */
function joinClicks(landingPages, pageClicks) {
  if (!landingPages || !pageClicks) return;
  const { rows, home, whole } = pageClicks;
  const byPath = {};
  for (const [url, r] of rows) {
    if (hostOf(url) !== home) continue;
    const key = lazy.ga4().pathKey(url);
    if (!key) continue;
    byPath[key] = byPath[key] || { clicks: 0, impressions: 0, posWeight: 0 };
    byPath[key].clicks += r.clicks;
    byPath[key].impressions += r.impressions;
    byPath[key].posWeight += r.weight;
  }
  const joined = lazy.ga4().joinGscRows(landingPages.map((r) => ({ page: r.path })), { byPath, truncated: !whole });
  landingPages.forEach((r, i) => { r.clicks = joined[i].gscClicks; });
}

/* ── AI answers ───────────────────────────────────────────────────────────── */

const MONTH_METRICS = ['ai.visibility', 'ai.mentionRate', 'ai.shareOfVoice', 'ai.linkRate', 'ai.averageRank', 'ai.answers', 'ai.mentions', 'ai.links', 'ai.prompts'];

/**
 * One line per month from the last full scan of the month, and the answers of
 * each engine now and at the month's start. Several monitors count together:
 * their answers are added up; the score, the share and the place are weighted
 * by the questions, answers and answers that name the client.
 */
async function buildAi({ workspace, period, sources, clock }) {
  const reader = require('./dashboardData/aiReader');
  const { periodBounds } = lazy.reports();
  const { start, end } = periodBounds(period);
  const trackers = await clock.within(reader.listMonitors(workspace._id, MONITORS));
  if (trackers.length === 0) return null;
  const from = periodBounds(shift(period, 1 - AI_MONTHS)).start;

  const each = await clock.within(Promise.all(trackers.map((tracker) => reader.inScope(tracker, async () => {
    const [scans, now, then] = await Promise.all([
      reader.listScans(tracker, from, end), reader.loadState(tracker, end), reader.loadState(tracker, start),
    ]);
    const lastOf = new Map();
    const scanCount = new Map();
    for (const s of scans) {
      const month = dayOf(s.completedAt).slice(0, 7);
      lastOf.set(month, s);
      scanCount.set(month, (scanCount.get(month) || 0) + 1);
    }
    const { points } = await reader.pointsOf(tracker, [...lastOf.values()], MONTH_METRICS);
    // Added or removed questions start the line again, as other engines do.
    points.forEach((p, i) => { if (reader.otherCount(reader.askedOf(p.metrics), reader.askedOf(points[i - 1]?.metrics))) p.break = true; });
    const months = new Map(points.map((p) => [dayOf(p.at).slice(0, 7), p]));
    // The report month is the state that the report's other pages show.
    if (months.has(period)) months.set(period, { ...months.get(period), metrics: reader.metricsOf(now, tracker) });
    const pair = reader.fairPair(now, then, tracker);
    return {
      months, scanCount,
      engines: now ? reader.engineRows(now.results, tracker.domain) : [],
      // The rows show this month in full: a time before with other questions does not fit next to them.
      before: pair.then && !pair.questions ? reader.engineRows(pair.then.results, tracker.domain) : [],
      hadBefore: !!then,
    };
  }))));

  const months = [];
  let seen = null;
  for (const month of monthsUntil(period, AI_MONTHS)) {
    const at = each.map((t) => ({ point: t.months.get(month), scans: t.scanCount.get(month) || 0 })).filter((t) => t.point?.metrics);
    if (at.length === 0) continue;
    const list = at.map((t) => t.point.metrics);
    const sum = (k) => list.reduce((s, v) => s + (v[k] || 0), 0);
    const mean = (k, weight, digits = 0) => {
      const known = list.filter((v) => typeof v[k] === 'number' && v[weight] > 0);
      const w = known.reduce((s, v) => s + v[weight], 0);
      return w > 0 ? round(known.reduce((s, v) => s + v[k] * v[weight], 0) / w, digits) : null;
    };
    const who = each.map((t) => (t.months.get(month)?.metrics ? '1' : '0')).join('');
    const answers = sum('ai.answers');
    months.push({
      period: month,
      visibility: mean('ai.visibility', 'ai.prompts'),
      mentionRate: reader.share(sum('ai.mentions'), answers),
      shareOfVoice: mean('ai.shareOfVoice', 'ai.answers'),
      linkRate: reader.share(sum('ai.links'), answers),
      averageRank: mean('ai.averageRank', 'ai.mentions', 1),
      answers,
      scans: at.reduce((s, t) => s + t.scans, 0),
      // Other engines, questions or monitors than the month before: a new line.
      ...(months.length > 0 && (at.some((t) => t.point.break) || (seen !== null && seen !== who)) ? { break: true } : {}),
    });
    seen = who;
  }
  // Every page of the report shows the same rounding of the month.
  const headline = sources.tracker?.latest;
  const last = months[months.length - 1];
  if (each.length > 1 && last?.period === period && headline) {
    for (const k of ['visibility', 'shareOfVoice']) if (typeof headline[k] === 'number') last[k] = headline[k];
  }

  const engines = new Map();
  for (const t of each) {
    const old = new Map(t.before.map((e) => [e.id, e]));
    for (const e of t.engines) {
      const row = engines.get(e.id) || { platformId: e.id, answers: 0, named: 0, linked: 0, previous: { answers: 0, named: 0, linked: 0 } };
      const b = old.get(e.id);
      for (const k of ['answers', 'named', 'linked']) {
        row[k] += e[k];
        // One monitor without this engine before: the sum would not compare.
        if (row.previous) row.previous[k] += b ? b[k] : 0;
      }
      if (!b || b.answers === 0) row.previous = null;
      engines.set(e.id, row);
    }
  }
  const { PLATFORM_IDS } = require('../config/aiTrackerEngines');
  const place = (id) => (PLATFORM_IDS.includes(id) ? PLATFORM_IDS.indexOf(id) : PLATFORM_IDS.length);
  const rows = [...engines.values()].sort((a, b) => place(a.platformId) - place(b.platformId));
  return months.length > 0 || rows.length > 0 ? { part: { months, engines: rows } } : null;
}

/* ── Work, opportunities, site health ─────────────────────────────────────── */

async function buildWork({ workspace, period, clock }) {
  const Content = require('../models/Content');
  const { start, end } = lazy.reports().periodBounds(period);
  const [published, results, sentAgain] = await clock.within(Promise.all([
    Content.find({ workspaceId: workspace._id, publishedAt: { $gte: start, $lt: end } })
      .select('title publishedUrl publishedAt').sort({ publishedAt: 1 }).limit(KEEP_PUBLISHED).lean(),
    require('./outcomeService').getBeforeAfter(workspace._id, { until: end }),
    updatedArticles(workspace._id, start, end),
  ]));
  const gain = (r) => (r.clicksAfter ?? 0) - (r.clicksBefore ?? 0);
  const part = {
    published: published.map((c) => ({ title: c.title || 'Untitled', url: c.publishedUrl || null, date: dayOf(c.publishedAt) })),
    updated: sentAgain ? sentAgain.count : null,
    ...(sentAgain ? { updatedArticles: sentAgain.articles } : {}),
    // The numbers are of one search per article, the one it was written for, on the first and the latest day they were read.
    results: bestAndWorst(results.sort((a, b) => gain(b) - gain(a) || a.title.localeCompare(b.title)))
      .map((r) => ({ title: r.title, url: r.url || null, positionBefore: r.positionBefore, positionAfter: r.positionAfter, clicksBefore: r.clicksBefore, clicksAfter: r.clicksAfter, from: r.from || null, to: r.to || null })),
    ...(results.length > 0 ? { totals: workTotals(results) } : {}),
  };
  return part.published.length > 0 || part.results.length > 0 || part.updated ? { part } : null;
}

/** Rows sorted by gain, cut in the middle: the largest losses stay on the list. */
const bestAndWorst = (rows) => (rows.length <= KEEP_RESULTS ? rows
  : [...rows.slice(0, KEEP_RESULTS - KEEP_WORST), ...rows.slice(-KEEP_WORST)]);

/** A place that moves less than this did not move (findings.ts placeMove has the same rule). */
const PLACE_STEP = 0.3;

/** All articles with a before and an after, also those the list leaves out. */
function workTotals(results) {
  const totals = { articles: results.length, up: 0, down: 0, same: 0, clicksBefore: 0, clicksAfter: 0 };
  for (const r of results) {
    if (r.positionBefore > 0 && r.positionAfter > 0) {
      const d = round(round(r.positionBefore, 1) - round(r.positionAfter, 1), 1);
      totals[Math.abs(d) < PLACE_STEP ? 'same' : d > 0 ? 'up' : 'down'] += 1;
    }
    if (r.clicksBefore != null && r.clicksAfter != null) {
      totals.clicksBefore += r.clicksBefore;
      totals.clicksAfter += r.clicksAfter;
    }
  }
  return totals;
}

/**
 * Articles that were live before the month and were sent to the site again in
 * it: how many, and the newest of them by name. null when none was: an edit
 * made outside SupaRank is not known here.
 */
async function updatedArticles(workspaceId, start, end) {
  const PublishJob = require('../models/PublishJob');
  const Content = require('../models/Content');
  const jobs = await PublishJob.find({
    workspaceId, action: 'publish', state: 'succeeded', finishedAt: { $gte: start, $lt: end }, 'result.remoteStatus': 'published',
  }).select('contentId finishedAt').sort({ finishedAt: 1 }).lean();
  const sent = new Map(jobs.map((j) => [String(j.contentId), j.finishedAt]));
  if (sent.size === 0) return null;
  const rows = await Content.find({ _id: { $in: [...sent.keys()] }, workspaceId, publishedAt: { $lt: start } }).select('title publishedUrl').lean();
  if (rows.length === 0) return null;
  const articles = rows.map((c) => ({ title: c.title || 'Untitled', url: c.publishedUrl || null, date: dayOf(sent.get(String(c._id))) }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.title.localeCompare(b.title)));
  return { count: rows.length, articles: articles.slice(0, KEEP_UPDATED) };
}

/**
 * AI answers that link to rivals first, then searches on Google's second page.
 * { rows, totals }: the list holds the best ones only, so `totals` says how
 * many there are. pageTwo is null when the month's own searches are not known.
 */
async function buildOpportunities({ workspace, period, sources, clock, search }) {
  const reports = lazy.reports();
  const { start } = reports.periodBounds(period);
  const [open, near, allGaps] = await Promise.all([
    clock.within(reports._aggregateOpportunities(workspace._id, {
      sites: sources.sites || [], since: start, limit: KEEP_OPPORTUNITIES, perSource: true,
    })),
    search.then((s) => s?.near || null),
    clock.within(require('../models/Opportunity').countDocuments({ workspaceId: workspace._id, status: 'open', source: 'ai_citation_gap' })),
  ]);
  // The open list counts the last 28 days, not this month: no place and no
  // impressions, only the possible clicks that the report already shows.
  const stored = (open || []).map((o) => ({ source: o.source, query: o.query, page: o.page, position: null, impressions: null, potentialClicks: o.potentialClicks }));
  const gaps = stored.filter((o) => o.source === 'ai_citation_gap').slice(0, KEEP_GAPS);
  // The month's own searches. Without them, the open list of the workspace,
  // but only when this report shows Search Console at all.
  const searches = near
    ? near.rows.map((r) => ({
      source: 'gsc_striking', query: r.keyword, page: r.page || '', position: r.position, impressions: r.impressions, potentialClicks: r.potentialClicks,
    }))
    : sources.gsc ? stored.filter((o) => o.source === 'gsc_striking') : [];
  const seen = new Set();
  const rows = [...gaps, ...searches].filter((o) => {
    const key = `${o.source}|${o.query.toLowerCase()}`;
    if (!o.query || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, KEEP_OPPORTUNITIES);
  if (rows.length === 0) return null;
  const listed = (source) => rows.filter((o) => o.source === source).length;
  return {
    rows,
    totals: { pageTwo: near ? Math.max(near.total, listed('gsc_striking')) : null, gaps: Math.max(allGaps, listed('ai_citation_gap')) },
  };
}

/** The newest crawl before the month ended, of the sitemap that belongs to the site. */
async function buildHealth({ workspace, period, sources, clock }) {
  const Sitemap = require('../models/Sitemap');
  const { end } = lazy.reports().periodBounds(period);
  const maps = await clock.within(Sitemap.find({ workspaceId: workspace._id })
    .select('url label crawlStatus crawlStats crawlCompletedAt lastCrawlAt crawlHistory').limit(50).lean());
  if (maps.length === 0) return null;
  const { healthAt } = require('./dashboardData/sources/health');
  const homes = new Set((sources.sites || []).map((s) => hostOf(s.url)).filter(Boolean));
  const found = maps.map((s) => ({ own: homes.has(hostOf(s.url)), h: healthAt(s, end) })).filter((x) => x.h);
  // The site's own map before one of another host, then the one with more pages.
  found.sort((a, b) => b.own - a.own || (b.h.pages || 0) - (a.h.pages || 0));
  return found[0] ? { part: found[0].h } : null;
}

/* ── The block ────────────────────────────────────────────────────────────── */

async function buildDeep({ workspace, period, sources = {}, now = new Date() }) {
  const clock = startClock(deps.limitMs);
  const failed = [];
  const job = { workspace, period, sources, now, clock, failed };
  const part = async (name, build) => {
    try {
      return await build(job);
    } catch (err) {
      failed.push(name);
      console.warn(`[reports] deep.${name} left out (${err.code || err.message})`);
      return null;
    }
  };
  try {
    const search = part('gsc', buildSearch);
    const [gsc, ga4, ai, work, opportunities, health] = await Promise.all([
      search, part('ga4', buildAnalytics), part('ai', buildAi), part('work', buildWork),
      part('opportunities', (j) => buildOpportunities({ ...j, search })),
      part('health', buildHealth),
    ]);
    if (ga4 && gsc?.pageClicks && gsc.part.daily.length && gsc.part.daily[gsc.part.daily.length - 1].date === lastDayOf(period)) {
      joinClicks(ga4.part.landingPages, gsc.pageClicks);
    }
    return {
      deep: {
        v: DEEP_VERSION,
        gsc: gsc?.part || null, ga4: ga4?.part || null, ai: ai?.part || null, work: work?.part || null,
        opportunities: opportunities?.rows || null, ...(opportunities ? { opportunityTotals: opportunities.totals } : {}),
        health: health?.part || null,
      },
      failed: [...new Set(failed)],
    };
  } finally {
    clock.stop();
  }
}

/**
 * A part that failed keeps what an earlier refresh of the same month stored,
 * so a slow Google never empties a report that had its numbers. Changes `deep`.
 */
function keepOlderParts(deep, failed, stored) {
  if (!deep || !stored || typeof stored !== 'object' || stored.v !== deep.v) return deep;
  for (const name of ['gsc', 'ga4', 'ai', 'work', 'opportunities', 'health']) {
    const broke = failed.includes(name) || failed.some((f) => f.startsWith(`${name}:`));
    if (!broke || !stored[name]) continue;
    if (!deep[name]) deep[name] = stored[name];
    if (name === 'opportunities' && stored.opportunityTotals && !deep.opportunityTotals) deep.opportunityTotals = stored.opportunityTotals;
    // One list of the part failed: only that list comes from before.
    else if (!Array.isArray(deep[name])) for (const [k, v] of Object.entries(deep[name])) if (v === null && stored[name][k]) deep[name][k] = stored[name][k];
  }
  return deep;
}

module.exports = {
  DEEP_VERSION, DEEP_LIMIT_MS, buildDeep, keepOlderParts,
  _deps: deps,
  _internals: { comparedDays, chooseKeys, brandTest, searchMonths, monthsUntil, shift, packNear, mergeNear, moveSums, bestAndWorst, workTotals },
};
