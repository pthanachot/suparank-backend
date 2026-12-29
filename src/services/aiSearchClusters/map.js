'use strict';

/**
 * Topical Map: what the workspace already has for each keyword of a run
 * (mvi/SPEC.md T6, T9), for GET /search-clusters/:runId/map.
 *
 * Read only and free: no paid vendor and no credits. The one call outside
 * MongoDB is Search Console, see below.
 *
 *  - Articles: Content.targetKeywords is how the app links an article to its
 *    keywords (the first one is the main keyword). Published = status
 *    'published' or a live URL (a "done" article keeps its status when it is
 *    published). Anything else is a draft.
 *  - Search Console: one request per site for every query of the last 28 days
 *    (gscService.getQueryPositions: cached for hours, short time limit). Only
 *    then does a keyword without a row have no Google position.
 *    When Google does not answer, what a sync already stored:
 *      GscPeriodStat.topQueries  the 10 top queries of a site per month
 *      Opportunity gsc_striking  page-2 queries of the last refreshes (50 per refresh)
 *      ContentOutcome            an article's main keyword on its own page
 *    That is a part of what the site ranks for: a keyword without a row may
 *    still rank, so it is "not_checked", never "not_covered".
 *  - Children: the finished drill-down runs. A drill-down links to its topic
 *    with parentRunId (this run) and parentClusterId (the topic's id in it).
 *    A "more" run also shows those of its kept topics (earlierDrills).
 *
 * Every query is scoped to the workspace, capped and time limited. A source
 * that fails is reported in `sources` and never fails the answer.
 */

const AiSearchClusterRun = require('../../models/AiSearchClusterRun');
const Content = require('../../models/Content');
const ContentOutcome = require('../../models/ContentOutcome');
const GscConnection = require('../../models/GscConnection');
const GscPeriodStat = require('../../models/GscPeriodStat');
const Opportunity = require('../../models/Opportunity');
const gscService = require('../gscService');
const siteResolver = require('../gscSiteResolver');
const trackerSeries = require('../trackerSeriesService');
const { canonicalKeyword } = require('../keywordService');
const { normalizeUrl } = require('../urlNormalize');
const { can } = require('../../middleware/permissions.policy');
const derive = require('./derive');

const LOG = '[ai-search-clusters]';

/** An average Google position of 20 or better (pages 1 and 2) counts as covered. */
const COVERED_POSITION = 20;

const LIMITS = Object.freeze({
  children: 12,
  // The same cap as getRun's list of runs started from a run.
  grandchildrenPerChild: 20,
  // How many "Find more topics" steps back a kept topic is followed.
  earlierRuns: 20,
  // Rows of about 300 bytes. Only a workspace above this misses its oldest ones.
  articles: 20000,
  // Stored Search Console rows older than this say nothing about today.
  storedDays: 60,
  // The longest the map waits for Google.
  liveMs: 4000,
  queryMs: 8000,
});

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Keywords ─────────────────────────────────────────────────────────────

/** The response key of a keyword: trimmed, lower case, single spaces. */
function normalizeKeyword(keyword) {
  return String(keyword == null ? '' : keyword).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * The comparison key. The app's one-keyword rule (keywordService), so two
 * Unicode spellings of one Thai or full-width keyword match.
 */
function compareKey(keyword) {
  return typeof keyword === 'string' ? canonicalKeyword(keyword) : '';
}

// SARA AM and LAO AM as canonicalKeyword writes them, and as the two marks some keyboards type.
const TWO_MARKS = [['\u0e33', '\u0e4d\u0e32'], ['\u0eb3', '\u0ecd\u0eb2']];

/**
 * The forms a stored Search Console query of these keywords can have. Google
 * stores queries in lower case with single spaces, so an exact match on these
 * finds the rows through the index.
 */
function storedForms(keywords) {
  const out = new Set();
  for (const k of keywords) {
    const key = compareKey(k);
    if (!key) continue;
    out.add(normalizeKeyword(k)).add(key).add(key.normalize('NFD'));
    out.add(TWO_MARKS.reduce((s, [one, two]) => s.replaceAll(one, two), key));
  }
  return [...out];
}

/** Every keyword of the run views (main keywords and their lists), normalized, once each. */
function keywordsOf(views) {
  const out = new Set();
  for (const view of views) {
    for (const c of view.clusters) {
      for (const k of [c.keyword, ...c.keywords.map((x) => x.keyword)]) {
        const key = normalizeKeyword(k);
        if (key) out.add(key);
      }
    }
  }
  return [...out];
}

// ─── Small helpers ────────────────────────────────────────────────────────

const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Read one source. Never throws: { ok, value }. The error's text stays in the log. */
async function settle(read, label) {
  try {
    return { ok: true, value: await read() };
  } catch (e) {
    console.warn(`${LOG} map: ${label} failed:`, e && e.message);
    return { ok: false, value: null };
  }
}

/** The stored months a sync keeps fresh: this month and the one before ('YYYY-MM'). */
function storedPeriods(now) {
  return [0, 1].map((back) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7));
}

// ─── Articles ─────────────────────────────────────────────────────────────

function isPublished(article) {
  return article.status === 'published' || (typeof article.publishedUrl === 'string' && article.publishedUrl.trim() !== '');
}

/** The workspace's articles that have a target keyword, newest first. */
function loadArticles(workspaceId) {
  return Content.find({ workspaceId, 'targetKeywords.0': { $exists: true } })
    .select('contentNumber title status publishedUrl targetKeywords')
    .sort({ updatedAt: -1 })
    .limit(LIMITS.articles)
    .maxTimeMS(LIMITS.queryMs)
    .lean();
}

/**
 * compareKey -> the article that stands for the keyword: a published one
 * before a draft, then the one whose main keyword it is, then the newest.
 */
function indexArticles(articles) {
  const best = new Map();
  for (const a of articles) {
    const published = isPublished(a);
    (Array.isArray(a.targetKeywords) ? a.targetKeywords : []).forEach((k, i) => {
      const key = compareKey(k);
      if (!key) return;
      const rank = (published ? 2 : 0) + (i === 0 ? 1 : 0);
      const had = best.get(key);
      if (!had || rank > had.rank) best.set(key, { rank, article: a, published, isMain: i === 0 });
    });
  }
  return best;
}

function viewArticle(hit) {
  if (!hit) return null;
  const title = typeof hit.article.title === 'string' ? hit.article.title.trim() : '';
  return {
    contentNumber: hit.article.contentNumber,
    title: title || 'Untitled',
    state: hit.published ? 'published' : 'draft',
  };
}

// ─── Search Console ───────────────────────────────────────────────────────

function siteDomain(site) {
  return trackerSeries.domainFromSiteUrl(siteResolver.siteHomeUrl(site)) || '';
}

/**
 * The unlocked sites the run is about. With a site on the run: every property
 * of that site (a subdomain property too, as brand matching counts
 * subdomains), and none when the workspace tracks another site. Without one:
 * the workspace's first site, as every other Search Console feature picks it.
 */
function sitesFor(sites, brand) {
  if (!brand) {
    const first = siteResolver.pickSite(sites);
    return first ? [first] : [];
  }
  return sites.filter((s) => {
    if (siteResolver.siteCoversUrl(s, `https://${brand}/`)) return true;
    const host = siteDomain(s);
    return !!host && (host === brand || host.endsWith(`.${brand}`));
  });
}

const NO_SEARCH = Object.freeze({ state: 'not_connected', sites: [], live: new Map(), rows: new Map() });

/**
 * Keep the better position of a keyword; on a tie, the row that knows its page.
 * One decimal, as the page shows it: a 20.04 that reads "20" is a 20.
 */
function keepBest(rows, keyword, row) {
  const key = compareKey(keyword);
  const raw = numOrNull(row.position);
  const position = raw == null ? null : Math.round(raw * 10) / 10;
  // Position 0 is the schema default, not a rank.
  if (!key || position == null || position <= 0) return;
  const had = rows.get(key);
  if (had && (had.position < position || (had.position === position && (had.url || !row.url)))) return;
  rows.set(key, { position, impressions: numOrNull(row.impressions), clicks: numOrNull(row.clicks), url: row.url || null });
}

// Lower case ASCII with single spaces, as Google writes most queries: compareKey gives it back as it is.
const PLAIN_QUERY = /^[!-@[-~]+(?: [!-@[-~]+)*$/;

/**
 * The positions Google has now for the map's keywords. `complete`: the whole
 * site answered with all its queries, so a keyword without a row has no
 * position. A property for only a part of the site (a folder, a subdomain)
 * says nothing about the rest. `silent`: the sites that were asked and did
 * not answer.
 */
async function loadLive({ orgId, sites, brand, keywords, maxAgeMs, now }) {
  const rows = new Map();
  // An empty map has nothing to ask.
  if (keywords.length === 0) return { rows, answered: false, complete: false, silent: [] };
  // A property inside another one of the list has the same searches.
  const covered = siteResolver.coveredSiteIds(sites);
  const own = sites.filter((s) => !covered.has(String(s._id)));
  const properties = [...new Set(own.map((s) => s.gscPropertyId))];
  const wanted = new Set(keywords.map(compareKey));
  const reads = await Promise.all(properties.map((property) => settle(
    () => gscService.getQueryPositions(orgId, property, { maxAgeMs, waitMs: LIMITS.liveMs, now }),
    'live Search Console',
  )));
  for (const { value } of reads) {
    for (const r of (value && value.rows) || []) {
      if (wanted.has(PLAIN_QUERY.test(r.query) ? r.query : compareKey(r.query))) keepBest(rows, r.query, r);
    }
  }
  // Without a site on the run, the map names the domain of the first one.
  const home = brand || siteDomain(sites[0]);
  const whole = !home || sites.some((s) => siteResolver.siteCoversUrl(s, `https://${home}/`));
  return {
    rows,
    answered: reads.some((r) => r.ok),
    // A very big site fills Google's 25,000 rows. They come with the most clicks
    // first, so a keyword that is not there brings the site next to nothing.
    complete: whole && reads.every((r) => r.ok),
    silent: own.filter((s) => !reads[properties.indexOf(s.gscPropertyId)].ok),
  };
}

/** The workspace's Search Console connection and its sites, null when it is not connected. */
async function loadConnection(workspace) {
  if (!workspace.organizationId) return null;
  const conn = await GscConnection.findOne({ organizationId: workspace.organizationId })
    .select('refreshToken persistData').maxTimeMS(LIMITS.queryMs).lean();
  if (!siteResolver.isGscConnected(conn)) return null;
  return { conn, all: await siteResolver.listGscSites(workspace._id) };
}

/**
 * The Google positions of the run's site: `live` rows first, stored `rows` for
 * the keywords Google did not answer. `connection`: the promise of loadConnection.
 *   'not_connected'  no connection, or no property of this site
 *   'ok'             Google answered in full
 *   'partial'        a part only: stored rows, or a part of the site
 *   'error'          connected, but Google did not answer and nothing recent is
 *                    stored
 * Throws on a database error (the caller reports 'error').
 */
async function loadSearch({ workspace, brand, keywords, now, connection }) {
  const connected = await connection;
  if (!connected) return NO_SEARCH;
  const { conn, all } = connected;
  const sites = sitesFor(all, brand);
  if (sites.length === 0) return NO_SEARCH;

  // Storage off is "live queries only": nothing stored, and no longer in memory than any other live view.
  const storage = siteResolver.gscStorageAllowed(conn);
  const live = await loadLive({
    orgId: workspace.organizationId, sites, brand, keywords, maxAgeMs: storage ? undefined : gscService.CACHE_TTL, now,
  });
  if (live.complete) return { state: 'ok', sites, live: live.rows, rows: new Map() };
  // When only some sites answered, the others stand in with their stored rows:
  // a low position on one site must not hide a good one on another.
  const mixed = live.answered && live.silent.length > 0;
  const stored = storage
    ? (await settle(() => loadStored({ workspace, sites: mixed ? live.silent : sites, keywords, now }), 'stored Search Console')).value
    : null;
  if (mixed && stored) for (const [key, row] of stored) keepBest(live.rows, key, row);
  return { state: stored || live.answered ? 'partial' : 'error', sites, live: live.rows, rows: stored || new Map() };
}

/** The stored positions of these sites, null when nothing recent is stored (an empty month counts). */
async function loadStored({ workspace, sites, keywords, now }) {
  const siteIds = sites.map((s) => s._id);
  const since = new Date(now.getTime() - LIMITS.storedDays * DAY_MS);
  const recent = {
    workspaceId: workspace._id,
    source: 'gsc_striking',
    siteId: { $in: siteIds },
    // 'expired' rows left page 2 at some point: their position is out of date.
    status: { $ne: 'expired' },
    lastSeenAt: { $gte: since },
  };
  // Only the map's own keywords: reading "the first N rows" cut the list by
  // the alphabet and called the rest "not covered".
  const [months, striking] = await Promise.all([
    GscPeriodStat.find({ workspaceId: workspace._id, period: { $in: storedPeriods(now) }, siteId: { $in: siteIds } })
      .select('siteId period topQueries').sort({ period: -1 }).maxTimeMS(LIMITS.queryMs).lean(),
    Opportunity.find({ ...recent, query: { $in: storedForms(keywords) } })
      .select('query metrics').maxTimeMS(LIMITS.queryMs).lean(),
  ]);
  if (months.length === 0 && striking.length === 0
    && !(await Opportunity.exists(recent).maxTimeMS(LIMITS.queryMs))) {
    return null;
  }

  const rows = new Map();
  // Newest month first: an older month only fills in what the newer one lacks.
  const read = new Set();
  for (const m of months) {
    for (const q of m.topQueries || []) {
      const seen = `${m.siteId}:${compareKey(q.query)}`;
      if (read.has(seen)) continue;
      read.add(seen);
      keepBest(rows, q.query, q);
    }
  }
  for (const o of striking) keepBest(rows, o.query, o.metrics || {});
  return rows;
}

/**
 * The latest stored position of published articles for their main keyword.
 * The only stored row that knows its page, so it also gives the url. Read for
 * articles on the run's site whose main keyword is on the map.
 */
async function addArticlePositions({ workspaceId, keywords, articles, search, now }) {
  const wanted = new Map();
  for (const k of keywords) {
    const key = compareKey(k);
    const hit = articles.get(key);
    if (!hit || !hit.isMain || !hit.published) continue;
    const url = normalizeUrl(hit.article.publishedUrl);
    if (!/^https?:\/\//.test(url) || !search.sites.some((s) => siteResolver.siteCoversUrl(s, url))) continue;
    wanted.set(String(hit.article._id), { key, url, id: hit.article._id });
  }
  if (wanted.size === 0) return;
  const since = new Date(now.getTime() - LIMITS.storedDays * DAY_MS);
  // One row per article, its newest: the sort is the index { contentId, date }
  // read backwards, so nothing is sorted in memory and no article is cut off.
  const latest = await ContentOutcome.aggregate([
    { $match: { contentId: { $in: [...wanted.values()].map((w) => w.id) }, workspaceId, date: { $gte: since }, gscPosition: { $gt: 0 } } },
    { $sort: { contentId: -1, date: -1 } },
    { $group: {
      _id: '$contentId',
      position: { $first: '$gscPosition' }, impressions: { $first: '$gscImpressions' }, clicks: { $first: '$gscClicks' },
    } },
  ]).option({ maxTimeMS: LIMITS.queryMs });
  for (const o of latest) {
    const w = wanted.get(String(o._id));
    if (w) keepBest(search.rows, w.key, { position: o.position, impressions: o.impressions, clicks: o.clicks, url: w.url });
  }
}

// ─── Status ───────────────────────────────────────────────────────────────

/**
 * covered: a published article, or an average Google position of 20 or better.
 * in_progress: a draft article. not_covered: everything there is to compare
 * with was read and nothing matches. not_checked: it was not, or there is
 * nothing to compare with.
 */
function statusOf({ article, search, comparable }) {
  if ((article && article.state === 'published') || (search && search.position <= COVERED_POSITION)) return 'covered';
  if (article) return 'in_progress';
  return comparable ? 'not_covered' : 'not_checked';
}

// ─── Children ─────────────────────────────────────────────────────────────

const keptIds = (run) => ((run && run.clusters) || []).filter((c) => c.kept === true).map((c) => c.id);

/**
 * "Find more topics" copies the kept topics into a new run with their ids. The
 * finished drill-downs of those topics stay with the earlier run, so this gives
 * the query for each earlier run, as far back as the topics were kept.
 */
async function earlierDrills(run) {
  const out = [];
  let ids = keptIds(run);
  let at = run;
  while (at && at.mode === 'more' && at.parentRunId && ids.length > 0 && out.length < LIMITS.earlierRuns) {
    out.push({ parentRunId: at.parentRunId, mode: 'drill', status: 'done', parentClusterId: { $in: ids } });
    at = await AiSearchClusterRun.findOne({ _id: at.parentRunId, workspaceId: run.workspaceId })
      .select('mode parentRunId clusters.id clusters.kept').maxTimeMS(LIMITS.queryMs).lean();
    const before = new Set(keptIds(at));
    ids = ids.filter((id) => before.has(id));
  }
  return out;
}

/**
 * The query for the runs that belong to a run, for getRun and the map: the ones
 * started from it that match `own`, and the finished drill-downs of its kept topics.
 */
async function childrenQuery(run, own = {}) {
  const earlier = (await settle(() => earlierDrills(run), 'earlier drill-downs')).value || [];
  return { workspaceId: run.workspaceId, $or: [{ parentRunId: run._id, ...own }, ...earlier] };
}

/**
 * The finished drill-downs of the run, newest first, each with the payload
 * getRun gives for it. `fields` is getRun's projection.
 */
async function loadChildren(run, fields) {
  const rows = await AiSearchClusterRun.find(await childrenQuery(run, { mode: 'drill', status: 'done' }))
    .select(fields).sort({ createdAt: -1 }).limit(LIMITS.children).maxTimeMS(LIMITS.queryMs).lean();
  if (rows.length === 0) return [];

  const grand = await settle(
    () => AiSearchClusterRun.find({ workspaceId: run.workspaceId, parentRunId: { $in: rows.map((r) => r._id) } })
      .select('mode status topic parentRunId parentClusterId createdAt')
      .sort({ createdAt: -1 })
      .limit(LIMITS.children * LIMITS.grandchildrenPerChild)
      .maxTimeMS(LIMITS.queryMs)
      .lean(),
    'drill-down children',
  );
  const pages = new Map((run.clusters || []).map((c) => [c.id, c]));
  return rows.map((r) => {
    const page = pages.get(r.parentClusterId) || null;
    const children = (grand.value || [])
      .filter((g) => String(g.parentRunId) === String(r._id))
      .slice(0, LIMITS.grandchildrenPerChild);
    const view = derive.deriveRunView(r, {
      parent: { runId: String(r.parentRunId), topic: run.topic, clusterId: page ? page.id : null, clusterName: page ? page.name : null },
      children,
    });
    return { runId: view.id, parentClusterId: view.parentClusterId, keyword: view.topic, status: view.status, run: view };
  });
}

// ─── The map ──────────────────────────────────────────────────────────────

/**
 * The map payload of one run.
 *
 * @param {object} args
 * @param {object} args.run        lean AiSearchClusterRun, already read inside the workspace
 * @param {object} args.workspace  { _id, organizationId }
 * @param {string} args.role       the caller's workspace role
 * @param {string} args.fields     getRun's projection, for the child runs
 * @param {Date}   [args.now]
 */
async function buildRunMap({ run, workspace, role, fields, now = new Date() }) {
  const main = derive.deriveRunView(run);
  // Search Console data follows its own rule everywhere in the app: an agency
  // client opens the map but does not read the site's Google numbers.
  const mayReadSearch = can(role, 'sites.viewDashboards');

  // The articles and the connection do not depend on the drill-downs, so they
  // are read beside them. Only the keywords wait for the drill-downs.
  const articlesJob = settle(() => loadArticles(workspace._id), 'articles');
  const connection = mayReadSearch ? loadConnection(workspace) : null;
  if (connection) connection.catch(() => {}); // loadSearch reports it

  const children = (await settle(() => loadChildren(run, fields), 'drill-downs')).value || [];
  const views = [main, ...children.map((c) => c.run)];
  const keywords = keywordsOf(views);

  const [articleRead, searchRead] = await Promise.all([
    articlesJob,
    mayReadSearch
      ? settle(() => loadSearch({ workspace, brand: main.brandDomain, keywords, now, connection }), 'Search Console')
      : { ok: true, value: NO_SEARCH },
  ]);
  const articles = indexArticles(articleRead.value || []);
  const search = searchRead.value || { ...NO_SEARCH, state: 'error' };

  if (search.state === 'partial') {
    await settle(() => addArticlePositions({ workspaceId: workspace._id, keywords, articles, search, now }), 'article positions');
  }

  // When the articles or the Google positions could not be read, "not covered"
  // would be a guess. A client's map leaves Google out, so it never says it.
  const complete = search.state === 'ok' || (mayReadSearch && search.state === 'not_connected' && articles.size > 0);
  const entries = keywords.map((k) => {
    const key = compareKey(k);
    const article = viewArticle(articles.get(key));
    const row = search.live.get(key) || search.rows.get(key) || null;
    return [k, { status: statusOf({ article, search: row, comparable: articleRead.ok && (complete || !!row) }), article, search: row }];
  });

  let site = main.brandDomain || (search.sites[0] && siteDomain(search.sites[0])) || null;
  if (!site) site = (await settle(() => trackerSeries.resolveSiteDomain(workspace._id), 'site')).value || null;

  return {
    site,
    checkedAt: now.toISOString(),
    sources: {
      articles: articleRead.ok,
      searchConsole: search.state,
      // An AI answer was read for the run's site (cited or not).
      aiAnswers: views.some((v) => v.checkedClusters > 0),
    },
    keywords: Object.fromEntries(entries),
    children,
  };
}

module.exports = {
  buildRunMap,
  childrenQuery,
  normalizeKeyword,
  COVERED_POSITION,
  LIMITS,
  __test: { keywordsOf, storedForms, indexArticles, sitesFor, statusOf, storedPeriods, keepBest },
};
