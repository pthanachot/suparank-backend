/**
 * Rec 14 — outcome feedback loop. Records what happened AFTER optimization:
 * the content's score, GSC position/clicks for its primary keyword, and AI
 * visibility (Rec 11 tracking). Cost $0: GSC API is free (5-min cached in
 * gscService), everything else is Mongo.
 *
 * FUTURE (explicitly out of v1): anonymized cross-customer learning over
 * (recommendation-applied → outcome) pairs. Needs an anonymization design and
 * a ToS review before any aggregation across organizations is built.
 */

const Content = require('../models/Content');
const ContentOutcome = require('../models/ContentOutcome');
const Workspace = require('../models/Workspace');
const GscConnection = require('../models/GscConnection');
const gscService = require('./gscService');
const siteResolver = require('./gscSiteResolver');
const { normalizeUrl } = require('./urlNormalize');
// Namespace require (not destructured) so tests can stub the series lookup.
const trackerSeries = require('./trackerSeriesService');

// Sweep eligibility: analyzed content that is published or was edited
// recently — abandoned drafts stop accumulating rows.
const MAX_IDLE_DAYS = 120;

/** UTC midnight of "now" — the per-day snapshot key. */
function utcDay(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

const CONN_FIELDS = 'refreshToken persistData needsReconnect';

async function loadConnection(orgId) {
  return GscConnection.findOne({ organizationId: orgId }).select(CONN_FIELDS).lean();
}

/**
 * Resolve the GSC context of a workspace: { orgId, sites } where sites are
 * its UNLOCKED sites with a property, oldest first (Sites fix W1). null when
 * GSC is not connected, needs a reconnect, storage is OFF (decision 5: no
 * GSC metrics are stored, C3) or no usable site exists. The site for one
 * article is picked per content (siteResolver.pickSite).
 */
async function resolveGscContext(workspaceId) {
  const ws = await Workspace.findById(workspaceId).select('organizationId').lean();
  const orgId = ws?.organizationId;
  if (!orgId) return null;
  const conn = await loadConnection(orgId);
  if (!siteResolver.gscStorageAllowed(conn) || conn.needsReconnect) return null;
  const sites = await siteResolver.listGscSites(workspaceId);
  if (!sites || sites.length === 0) return null;
  return { orgId, sites };
}

const { gscQueryForm } = siteResolver;

/**
 * W8: the live page of an article: publishedUrl, else the targetPageUrl a
 * striking-distance start carries. Callers that loaded only publishedUrl get
 * targetPageUrl read here.
 */
async function articlePageUrl(content) {
  if (content.publishedUrl) return content.publishedUrl;
  if (content.targetPageUrl !== undefined) return content.targetPageUrl || '';
  if (!content._id) return '';
  const doc = await Content.findById(content._id).select('targetPageUrl').lean().catch(() => null);
  return doc?.targetPageUrl || '';
}

/**
 * Take (or refresh) today's snapshot for one content. Null-safe throughout:
 * disconnected GSC, unfound keyword, or tracking-off all still snapshot the
 * score. Upserts on {contentId, utc-day} — max one row per content per day
 * regardless of trigger (unique index enforces it).
 *
 * `gscCtx` can be passed in by the sweep (per-workspace cache); when omitted
 * it is resolved here.
 */
async function snapshotContent(content, { source = 'cron', gscCtx, now = new Date() } = {}) {
  const fields = {
    workspaceId: content.workspaceId,
    overallScore: typeof content.score === 'number' ? content.score : null,
    gscPosition: null,
    gscClicks: null,
    gscImpressions: null,
    aiCited: null,
    aiMentioned: null,
    source,
  };

  // GSC stats for the primary keyword ON THIS ARTICLE'S PAGE — best-effort.
  // W8: an article without a live page (a draft) gets no GSC numbers; site-
  // wide numbers for the keyword belong to whichever page ranks, not to it.
  // D10: the keyword is sent in GSC's lowercase query form.
  const primary = gscQueryForm((content.targetKeywords || [])[0]);
  let gscOrgId = null;
  if (primary) {
    try {
      const ctx = gscCtx !== undefined ? gscCtx : await resolveGscContext(content.workspaceId);
      const pageUrl = ctx ? await articlePageUrl(content) : '';
      // W1: the article's own site (property covers its URL), never a locked one.
      const site = pageUrl ? siteResolver.pickSite(ctx.sites, pageUrl) : null;
      if (site) {
        const stats = await gscService.getKeywordStats(ctx.orgId, site.gscPropertyId, primary, '28d', {
          page: normalizeUrl(pageUrl),
          pageRegex: siteResolver.pageRegexForUrl(pageUrl),
        });
        fields.gscPosition = stats.position;
        fields.gscClicks = stats.clicks;
        fields.gscImpressions = stats.impressions;
        gscOrgId = ctx.orgId;
      }
    } catch (err) {
      console.error(`[outcome] GSC stats failed for content ${content._id}:`, err.message);
    }
  }

  // AI visibility from tracker scans (Rec 11) — best-effort.
  if (Array.isArray(content.trackedPrompts) && content.trackedPrompts.length > 0) {
    try {
      // AI Search audit B11: read only the article's linked monitor when known
      // (legacy rows without trackedTrackerId still read every monitor).
      const { series } = await trackerSeries.getScanSeriesForPrompts(
        content.workspaceId, content.trackedPrompts, 14,
        { trackerId: content.trackedTrackerId || null },
      );
      const latest = series[series.length - 1];
      if (latest) {
        fields.aiCited = latest.cited;
        fields.aiMentioned = latest.mentioned;
      }
    } catch (err) {
      console.error(`[outcome] tracker series failed for content ${content._id}:`, err.message);
    }
  }

  // C3: storage may have been turned OFF while this ran (the sweep is long,
  // and the tracker read above sits between the stats call and the write).
  // Checked right before the write: no GSC numbers are stored when it is OFF.
  const hasGsc = () => fields.gscPosition != null || fields.gscClicks != null || fields.gscImpressions != null;
  if (gscOrgId && hasGsc() && !(await gscStorageStillAllowed(gscOrgId))) {
    Object.assign(fields, BLANK_GSC_FIELDS);
  }
  const wroteGsc = !!gscOrgId && hasGsc();

  const filter = { contentId: content._id, date: utcDay(now) };
  const update = { $set: fields };
  const opts = { new: true, upsert: true, setDefaultsOnInsert: true };
  let doc;
  try {
    doc = await ContentOutcome.findOneAndUpdate(filter, update, opts);
  } catch (err) {
    // Concurrent same-day triggers (cron sweep × reanalyze completion, or two
    // backend instances) can both try to insert the same {contentId, day} key
    // → one hits the unique index. The row now exists — retry as an update.
    if (err && err.code === 11000) {
      doc = await ContentOutcome.findOneAndUpdate(filter, update, opts);
    } else {
      throw err;
    }
  }

  // C3 race: storage turned OFF (and the purge may have run) during the
  // write. Re-read it after; if OFF, blank the GSC numbers this call wrote.
  if (wroteGsc && !(await gscStorageStillAllowed(gscOrgId))) {
    await ContentOutcome.updateOne(filter, { $set: BLANK_GSC_FIELDS });
    if (doc) Object.assign(doc, BLANK_GSC_FIELDS);
  }
  return doc;
}

const BLANK_GSC_FIELDS = { gscPosition: null, gscClicks: null, gscImpressions: null };

// A failed read counts as OFF: storing nothing is the safe side.
async function gscStorageStillAllowed(orgId) {
  const conn = await loadConnection(orgId).catch(() => null);
  return siteResolver.gscStorageAllowed(conn);
}

/**
 * Weekly sweep: snapshot every eligible content (analyzed + published-or-
 * recently-edited). Runs in batches until the eligible set is DRAINED or the
 * maxTotal ceiling is hit — a single capped batch sorted by recency would
 * permanently starve published-but-stable contents (the exact contents this
 * feature exists for). Contents already snapshotted today (e.g. by the
 * reanalyze trigger, or a prior run after a restart) are excluded up front,
 * which also makes the sweep idempotent. GSC context cached per workspace;
 * per-doc failures are counted, never fatal, and can't cause a re-select loop
 * (the in-memory attempted set covers failures too).
 */
async function runOutcomeSweep({ batchSize = 100, maxTotal = 1000, now = new Date() } = {}) {
  const day = utcDay(now);
  const idleCutoff = new Date(now.getTime() - MAX_IDLE_DAYS * 86400000);

  let snapshotted = 0;
  let errors = 0;
  let seen = 0;
  const gscCtxCache = new Map(); // workspaceId → ctx | null
  const attempted = new Set(); // String(_id) tried this run (success OR failure)
  const attemptedIds = []; // raw _ids for the $nin (keep ObjectId type intact)

  while (seen < maxTotal) {
    // Already-done today (any trigger, any instance) + already-attempted.
    const doneIds = await ContentOutcome.distinct('contentId', { date: day });
    const batch = await Content.find({
      analysisStatus: 'ready',
      _id: { $nin: [...doneIds, ...attemptedIds] },
      $or: [
        { publishedUrl: { $nin: [null, ''] } },
        { updatedAt: { $gte: idleCutoff } },
      ],
    })
      .sort({ updatedAt: -1 })
      .limit(Math.min(batchSize, maxTotal - seen))
      .select('score targetKeywords trackedPrompts trackedTrackerId workspaceId publishedUrl targetPageUrl');

    // Belt-and-suspenders: drop anything already attempted even if the query
    // didn't exclude it (guarantees termination regardless of store behavior).
    const fresh = batch.filter((c) => !attempted.has(String(c._id)));
    if (fresh.length === 0) break;
    seen += fresh.length;

    for (const content of fresh) {
      attempted.add(String(content._id));
      attemptedIds.push(content._id);
      try {
        const wsKey = String(content.workspaceId);
        let ctx = gscCtxCache.get(wsKey);
        if (ctx === undefined) {
          ctx = await resolveGscContext(content.workspaceId).catch(() => null);
          gscCtxCache.set(wsKey, ctx);
        }
        await snapshotContent(content, { source: 'cron', gscCtx: ctx, now });
        snapshotted += 1;
      } catch (err) {
        errors += 1;
        console.error(`[outcome] snapshot failed for content ${content._id}:`, err.message);
      }
    }
  }

  console.log(`[outcome] sweep: snapshotted ${snapshotted}, errors ${errors} (of ${seen} candidates)`);
  return { candidates: seen, snapshotted, errors };
}

/** Time-ordered series for one content, last `days` days. */
async function getOutcomeSeries(contentId, days = 180) {
  const cutoff = new Date(Date.now() - days * 86400000);
  return ContentOutcome.find({ contentId, date: { $gte: cutoff } })
    .sort({ date: 1 })
    .select('-__v')
    .lean();
}

/**
 * First-vs-latest deltas over a series. Per metric, the FIRST and LAST
 * non-null points are compared, so a mid-series GSC disconnect doesn't zero
 * the story. Sign conventions:
 *   positionDelta: negative = IMPROVED (position 14 → 8 gives -6)
 *   clicksDelta / scoreDelta: positive = improved
 * Fewer than 2 non-null points for a metric → null delta.
 */
function computeDelta(series) {
  const span = (key) => {
    const points = (series || []).filter((s) => s[key] != null);
    if (points.length < 2) return null;
    return { first: points[0][key], last: points[points.length - 1][key] };
  };

  const pos = span('gscPosition');
  const clicks = span('gscClicks');
  const score = span('overallScore');
  const latest = (series || [])[Math.max(0, (series || []).length - 1)];

  return {
    positionDelta: pos ? +(pos.last - pos.first).toFixed(1) : null,
    positionFirst: pos ? pos.first : null,
    positionLast: pos ? pos.last : null,
    clicksDelta: clicks ? clicks.last - clicks.first : null,
    scoreDelta: score ? score.last - score.first : null,
    aiCitedNow: latest ? latest.aiCited === true : false,
  };
}

// Articles whose history the report reads at the same time.
const SERIES_AT_ONCE = 10;

/**
 * Monthly-report rows: contents of a workspace whose outcome history spans
 * ≥ 2 snapshots at least 14 days apart → {title, contentNumber, deltas}.
 */
async function getReportDeltas(workspaceId, { maxRows = 20 } = {}) {
  const contents = await Content.find({ workspaceId, analysisStatus: 'ready' })
    .select('title contentNumber')
    .lean();

  const rows = [];
  let read = []; // the series of the next articles, in the same order
  for (const [at, content] of contents.entries()) {
    if (rows.length >= maxRows) break;
    if (read.length === 0) {
      read = await Promise.all(contents.slice(at, at + SERIES_AT_ONCE).map((c) => getOutcomeSeries(c._id, 365)));
    }
    const series = read.shift();
    if (series.length < 2) continue;
    const spanDays = (new Date(series[series.length - 1].date) - new Date(series[0].date)) / 86400000;
    if (spanDays < 14) continue;
    const delta = computeDelta(series);
    if (delta.positionDelta == null && delta.clicksDelta == null && delta.scoreDelta == null) continue;
    rows.push({
      title: content.title || 'Untitled',
      contentNumber: content.contentNumber,
      positionDelta: delta.positionDelta,
      clicksDelta: delta.clicksDelta,
      scoreDelta: delta.scoreDelta,
    });
  }
  return rows;
}

// First and last reading must lie this far apart to say "before" and "after".
const MIN_SPAN_DAYS = 14;
const BEFORE_AFTER_ROWS = 20000;

/**
 * Place and clicks of each article's main search, first reading against the
 * newest one up to `until` (exclusive), over the 12 months before it: the same
 * two points as getReportDeltas, with the values themselves, in one read.
 * Articles without two Google readings 14 days apart are left out. Each value
 * covers 28 days, so values of articles or weeks are never added up.
 * [{ contentId, title, url, from, to, positionBefore, positionAfter,
 *    clicksBefore, clicksAfter }]
 */
async function getBeforeAfter(workspaceId, { until = new Date() } = {}) {
  const since = new Date(until.getTime() - 365 * 86400000);
  const rows = await ContentOutcome.find({ workspaceId, date: { $gte: since, $lt: until } })
    .select('contentId date gscPosition gscClicks').sort({ contentId: 1, date: 1 }).limit(BEFORE_AFTER_ROWS).lean();
  const byContent = new Map();
  for (const r of rows) {
    if (r.gscPosition == null && r.gscClicks == null) continue;
    const key = String(r.contentId);
    if (!byContent.has(key)) byContent.set(key, []);
    byContent.get(key).push(r);
  }
  const kept = [...byContent.entries()].filter(([, s]) => (new Date(s[s.length - 1].date) - new Date(s[0].date)) / 86400000 >= MIN_SPAN_DAYS);
  if (kept.length === 0) return [];
  const contents = await Content.find({ workspaceId, _id: { $in: kept.map(([id]) => id) } })
    .select('title publishedUrl targetPageUrl').lean();
  const about = new Map(contents.map((c) => [String(c._id), c]));
  const ends = (series, key) => {
    const points = series.filter((s) => s[key] != null);
    return points.length >= 2 ? [points[0][key], points[points.length - 1][key]] : [null, null];
  };
  return kept.filter(([id]) => about.has(id)).map(([id, series]) => {
    const c = about.get(id);
    const [positionBefore, positionAfter] = ends(series, 'gscPosition');
    const [clicksBefore, clicksAfter] = ends(series, 'gscClicks');
    return {
      contentId: id,
      title: c.title || 'Untitled',
      url: c.publishedUrl || c.targetPageUrl || '',
      from: new Date(series[0].date).toISOString().slice(0, 10),
      to: new Date(series[series.length - 1].date).toISOString().slice(0, 10),
      positionBefore, positionAfter, clicksBefore, clicksAfter,
    };
  }).filter((r) => r.positionAfter !== null || r.clicksAfter !== null);
}

module.exports = {
  snapshotContent,
  gscQueryForm,
  runOutcomeSweep,
  getOutcomeSeries,
  computeDelta,
  getReportDeltas,
  getBeforeAfter,
  utcDay,
};
