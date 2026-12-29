const mongoose = require('mongoose');
const GscConnection = require('../models/GscConnection');
const Content = require('../models/Content');
const Opportunity = require('../models/Opportunity');
const gscService = require('../services/gscService');
const tierService = require('../services/tierService');
const { normalizeUrl, matchKey } = require('../services/urlNormalize');
const siteResolver = require('../services/gscSiteResolver');
const { stemPhrase } = require('../services/stemmer');
// Required as a namespace (not destructured) so tests can stub resyncBriefIfActive.
const aiController = require('./aiController');

// How many striking rows to persist/enrich per refresh. Display caps are far
// smaller (15 content + 10 site); bounding lifecycle work keeps the GET cheap.
const STRIKING_LIFECYCLE_CAP = 50;
// Same cap as benchmarkToContentBrief's applied-query fold (W12).
const APPLIED_QUERY_CAP = 5;
// R4-8: the recovery pass re-checks only rows recovered in the last 28 days,
// at most 10 per GET (newest first), 2 Google calls at a time. Older
// recovered rows keep their status until the fresh striking list shows them
// back on page 2. getKeywordPosition is called without `fresh`, so the
// gscService 5-minute cache is reused across the panel and card GETs.
const RECOVERED_RECHECK_DAYS = 28;
const RECOVERED_RECHECK_CAP = 10;
const RECHECK_CONCURRENCY = 2;
// Rows of one refresh that are written at the same time. One after another, 50
// rows were 50 trips to the database in a row.
const UPSERT_CONCURRENCY = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Run fn(item, index) over items with at most `limit` in flight. After an error
 * no new item starts, and the ones on their way end before it is thrown.
 */
async function runLimited(items, limit, fn) {
  let next = 0;
  const errors = [];
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      const at = next;
      next += 1;
      try {
        await fn(items[at], at);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (errors.length > 0) throw errors[0];
}

/** W11 / R4-8: a recovered row back in the page-2 band is applied again. */
const backOnPage2 = (status, position) => status === 'recovered' && Number(position) > 10;
// Function words excluded from the relevance overlap so a shared "the"/"for"
// never makes an unrelated query look relevant.
const STOPWORDS = new Set(
  ('a an and the or of to in on for with at by from is are be best how what why '
    + 'vs your you my our their it its this that these those do does can will your')
    .split(/\s+/),
);

// ─── helpers ─────────────────────────────────────────────────────────────────

// Resolve the org GSC connection + the site to query. Returns the connection
// states rather than throwing so panels render, not error.
// Sites fix W1 (decision 20): only UNLOCKED sites are used, and the article's
// own site wins (its URL is covered by the property); else the oldest one.
async function resolveGscContext(workspace, { articleUrl = '' } = {}) {
  const orgId = workspace.organizationId;
  const conn = await GscConnection.findOne({ organizationId: orgId });
  if (!siteResolver.isGscConnected(conn)) return { connected: false };
  // Decision 8: a revoked grant is known; do not call Google with it again.
  if (conn.needsReconnect) return { connected: true, needsReconnect: true };

  const sites = await siteResolver.listGscSites(workspace._id);
  const site = siteResolver.pickSite(sites, articleUrl);
  if (!site || !site.gscPropertyId) return { connected: true, propertyMatched: false };

  return {
    connected: true,
    propertyMatched: true,
    orgId,
    siteUrl: site.gscPropertyId,
    siteId: site._id || null,
    // Other unlocked sites of the workspace: their rows are left alone by
    // this site's expiry and recovery passes.
    otherSiteIds: (sites || []).filter((s) => s !== site && s._id).map((s) => s._id),
  };
}

// Decision 5 (C3): with storage OFF no GSC metrics are stored. Read right
// before writing (not only at request start) so a toggle mid-request wins.
async function storageAllowed(orgId) {
  const conn = await GscConnection.findOne({ organizationId: orgId });
  return siteResolver.gscStorageAllowed(conn);
}

const BLANK_METRICS_SET = {
  'metrics.position': null,
  'metrics.impressions': null,
  'metrics.clicks': null,
  'metrics.opportunity': null,
  'metrics.potentialClicks': null,
};

// Race (C3): storage was ON before the writes; if it turned OFF while they
// ran (the purge may already have finished), blank what this request wrote.
async function blankIfStorageTurnedOff(orgId, writtenIds) {
  if (writtenIds.length === 0) return;
  if (await storageAllowed(orgId)) return;
  await Opportunity.updateMany({ _id: { $in: writtenIds } }, { $set: BLANK_METRICS_SET });
}

// ─── C3 live opportunities (storage OFF) ─────────────────────────────────────
// With the org's storage OFF the GETs write nothing: each item gets a live id
// that encodes its identity, and apply/dismiss create a minimal row from it.

const LIVE_PREFIX = 'live.';
const LIVE_SOURCES = new Set(['gsc_striking', 'gsc_decay']);
const LIVE_ID_MAX = 2048;
const LIVE_FIELD_MAX = 1000;

function liveId(source, query, page) {
  return LIVE_PREFIX + Buffer.from(JSON.stringify({ t: source, q: query || '', p: page || '' })).toString('base64url');
}

/** { source, query, page } from a live id, or null when it is not a valid one. */
function decodeLiveId(id) {
  if (typeof id !== 'string' || !id.startsWith(LIVE_PREFIX) || id.length > LIVE_ID_MAX) return null;
  const body = id.slice(LIVE_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { t, q, p } = parsed;
  if (!LIVE_SOURCES.has(t) || typeof q !== 'string' || typeof p !== 'string') return null;
  if (q.length > LIVE_FIELD_MAX || p.length > LIVE_FIELD_MAX) return null;
  // Same identity shapes the GETs produce: striking = query, decay = page.
  if (t === 'gsc_striking' && (!q.trim() || p !== '')) return null;
  if (t === 'gsc_decay' && (q !== '' || !p.trim())) return null;
  return { source: t, query: q, page: p };
}

/** Route param check for apply/dismiss: an ObjectId or a live id. */
function isOpportunityIdParam(value) {
  return mongoose.Types.ObjectId.isValid(value) || decodeLiveId(value) !== null;
}

/** Stored lifecycle state by identity key, for matching live items. */
async function storedStates(workspaceId, source, keys, field) {
  if (keys.length === 0) return new Map();
  const other = field === 'query' ? 'page' : 'query';
  const rows = await Opportunity.find({ workspaceId, source, [field]: { $in: keys }, [other]: '' })
    .select(`_id status ${field}`).lean();
  return new Map((rows || []).map((o) => [o[field], o]));
}

// Display status of a live item: a stored row's state, else open.
function liveStatus(stored) {
  if (!stored) return 'open';
  return stored.status === 'expired' ? 'open' : stored.status;
}

// Decision 8 mapping for the two GETs.
function sendGscError(res, err, label) {
  const mapped = siteResolver.gscErrorResponse(err);
  if (mapped) return res.status(mapped.status).json(mapped.body);
  console.error(`${label} error:`, err.message);
  return res.status(500).json({ error: 'Failed to fetch opportunities' });
}

function sendNeedsReconnect(res) {
  const { status, body } = siteResolver.gscErrorResponse({ code: 'GSC_REVOKED' });
  return res.status(status).json(body);
}

// Non-stopword stem set for a phrase.
function relevantStems(phrase) {
  const set = new Set();
  for (const stemmed of stemPhrase(phrase || '').split(/\s+/)) {
    if (stemmed && !STOPWORDS.has(stemmed)) set.add(stemmed);
  }
  return set;
}

// True when the query shares ≥1 non-stopword stem with the content keywords.
function isRelevant(query, keywordStems) {
  if (keywordStems.size === 0) return false;
  for (const s of relevantStems(query)) {
    if (keywordStems.has(s)) return true;
  }
  return false;
}

// Upsert one opportunity: new rows start `open`; existing rows keep their status
// (dismissed/applied/recovered stay) and only refresh metrics. Returns the doc.
// W4: every refresh stamps lastSeenAt and the site it came from; a row that
// had expired (left the band) and is back in the fresh result opens again.
async function upsertOpportunity(workspaceId, source, query, page, metrics, extraSet = {}) {
  const filter = { workspaceId, source, query, page };
  const update = { $set: { metrics, lastSeenAt: new Date(), ...extraSet }, $setOnInsert: { status: 'open' } };
  const opts = { new: true, upsert: true, setDefaultsOnInsert: true };
  let doc;
  try {
    doc = await Opportunity.findOneAndUpdate(filter, update, opts).lean();
  } catch (err) {
    // Two concurrent GETs (e.g. React StrictMode fires the panel + card fetches
    // at once) can both try to insert the same key → one hits the unique index
    // (E11000). The row now exists, so retry as a plain update, not an insert.
    if (err && err.code === 11000) {
      doc = await Opportunity.findOneAndUpdate(filter, update, opts).lean();
    } else {
      throw err;
    }
  }
  if (doc && doc.status === 'expired') {
    await Opportunity.updateOne({ _id: doc._id, status: 'expired' }, { $set: { status: 'open', expiredAt: null } });
    doc = { ...doc, status: 'open', expiredAt: null };
  }
  return doc;
}

// C3: storage OFF. The striking rows as live items (live id, stored:false)
// with the stored lifecycle state of any matching row; nothing is written.
async function liveStriking(workspaceId, top, truncated) {
  const states = await storedStates(workspaceId, 'gsc_striking', top.map((r) => r.keyword), 'query');
  const live = [];
  for (const r of top) {
    const stored = states.get(r.keyword);
    if (stored && stored.status === 'dismissed') continue; // never resurface
    // Nothing is written while OFF, but "Recovered" is never shown next to a
    // page-2 position (W11): display it as applied.
    const status = liveStatus(stored);
    live.push({
      ...r,
      opportunityId: liveId('gsc_striking', r.keyword, ''),
      status: backOnPage2(status, r.position) ? 'applied' : status,
      stored: false,
    });
  }
  return { rows: live, truncated };
}

// Refresh striking-distance opportunities and return live rows enriched with
// lifecycle status (dismissed filtered out).
async function syncStriking(workspaceId, ctx) {
  const { orgId, siteUrl } = ctx;
  const { rows, truncated } = await gscService.getStrikingDistance(orgId, siteUrl, {});
  const top = rows.slice(0, STRIKING_LIFECYCLE_CAP);
  const siteScope = { siteId: { $nin: ctx.otherSiteIds || [] } };

  // C3: checked after the Google fetch, right before any write. Storage OFF
  // = live items only: no row is created or updated by this GET.
  if (!(await storageAllowed(orgId))) return liveStriking(workspaceId, top, truncated);

  // Recovery pass: an applied row whose position has climbed to ≤10 flips to
  // recovered (the before/after story). W11: a recovered row whose position
  // fell back past 10 returns to applied, so "Recovered" is never shown next
  // to a page-2 position. R4-8: recovered rows are re-checked only when they
  // recovered in the last 28 days (10 newest per GET); the checks run 2 at a
  // time. Older ones are handled by the striking list in the upsert loop below.
  const recheckCutoff = new Date(Date.now() - RECOVERED_RECHECK_DAYS * DAY_MS);
  const lifecycleRows = await Opportunity.find({
    workspaceId,
    source: 'gsc_striking',
    $or: [{ status: 'applied' }, { status: 'recovered', recoveredAt: { $gte: recheckCutoff } }],
    ...siteScope,
  }).lean();
  const recentRecovered = (lifecycleRows || [])
    .filter((o) => o.status === 'recovered' && o.recoveredAt && new Date(o.recoveredAt) >= recheckCutoff)
    .sort((a, b) => new Date(b.recoveredAt) - new Date(a.recoveredAt))
    .slice(0, RECOVERED_RECHECK_CAP);
  const toCheck = [...(lifecycleRows || []).filter((o) => o.status === 'applied'), ...recentRecovered];
  // Rows whose position Google answered this GET; the striking-list rule
  // below never overrides them.
  const rechecked = new Set();
  await runLimited(toCheck, RECHECK_CONCURRENCY, async (o) => {
    const pos = await gscService.getKeywordPosition(orgId, siteUrl, o.query).catch(() => null);
    if (pos === null) return;
    rechecked.add(String(o._id));
    if (o.status === 'applied' && pos <= 10) {
      await Opportunity.updateOne(
        { _id: o._id, status: 'applied' },
        { $set: { status: 'recovered', recoveredAt: new Date() } },
      );
    } else if (o.status === 'recovered' && pos > 10) {
      await Opportunity.updateOne(
        { _id: o._id, status: 'recovered' },
        { $set: { status: 'applied', recoveredAt: null, regressedAt: new Date() } },
      );
    }
  });

  // C3: read again right before the metric writes (the recovery pass above
  // can take a while); after them, blank what was written if it turned OFF.
  if (!(await storageAllowed(orgId))) return liveStriking(workspaceId, top, truncated);
  const found = new Array(top.length).fill(null); // in the order of `top`, whoever is written first
  const written = [];
  // Each keyword is one row of `top`, so no two writes meet on the same row.
  await runLimited(top, UPSERT_CONCURRENCY, async (r, at) => {
    const metrics = {
      position: r.position, impressions: r.impressions, clicks: r.clicks,
      opportunity: r.opportunity, potentialClicks: r.potentialClicks,
    };
    const doc = await upsertOpportunity(
      workspaceId, 'gsc_striking', r.keyword, '', metrics, { siteId: ctx.siteId || null },
    );
    if (doc?._id) written.push(doc._id);
    if (doc.status === 'dismissed') return; // never resurface
    let { status } = doc;
    // R4-8: a recovered row not re-checked this GET (older than 28 days or
    // past the cap) that the fresh striking list shows on page 2 again goes
    // back to applied, with no Google call.
    if (backOnPage2(status, r.position) && !rechecked.has(String(doc._id))) {
      await Opportunity.updateOne(
        { _id: doc._id, status: 'recovered' },
        { $set: { status: 'applied', recoveredAt: null, regressedAt: new Date() } },
      );
      status = 'applied';
    }
    found[at] = { ...r, opportunityId: doc._id, status, stored: true };
  });
  const enriched = found.filter(Boolean);
  await blankIfStorageTurnedOff(orgId, written);

  // W4: open rows of this site that the fresh result no longer has (moved to
  // page 1, dropped further, or came from a deleted site / old account) are
  // expired so the client report stops listing them.
  await Opportunity.updateMany(
    {
      workspaceId,
      source: 'gsc_striking',
      status: 'open',
      query: { $nin: rows.map((r) => r.keyword) },
      ...siteScope,
    },
    { $set: { status: 'expired', expiredAt: new Date() } },
  );
  return { rows: enriched, truncated };
}

// Refresh decay opportunities by matching declining GSC pages to contents with a
// publishedUrl. Unmatched declining pages are returned display-only.
// W3: matching uses matchKey (ignores scheme and "www."), so an article saved
// as example.com/blog/post matches GSC's https://www.example.com/blog/post/.
async function syncDecay(workspaceId, ctx, contents) {
  const { orgId, siteUrl } = ctx;
  const { pages } = await gscService.getDecliningPages(orgId, siteUrl);
  const byKey = new Map();
  for (const c of contents) {
    const k = matchKey(c.publishedUrl);
    if (k && !byKey.has(k)) byKey.set(k, c);
  }

  const pairs = [];
  const unmapped = [];
  for (const p of pages) {
    const content = byKey.get(matchKey(p.page));
    if (!content) unmapped.push(p);
    else pairs.push({ p, content, norm: normalizeUrl(p.page) });
  }
  if (pairs.length === 0) return { matched: [], unmapped: unmapped.slice(0, 5) };

  // C3: storage OFF = live items, nothing written (see syncStriking).
  const store = await storageAllowed(orgId);
  const matched = [];
  if (!store) {
    const states = await storedStates(workspaceId, 'gsc_decay', pairs.map((x) => x.norm), 'page');
    for (const { p, content, norm } of pairs) {
      const stored = states.get(norm);
      if (stored && stored.status === 'dismissed') continue;
      matched.push({
        ...p, opportunityId: liveId('gsc_decay', '', norm), status: liveStatus(stored), stored: false,
        contentId: content._id, contentNumber: content.contentNumber,
      });
    }
    return { matched, unmapped: unmapped.slice(0, 5) };
  }

  const written = [];
  const found = new Array(pairs.length).fill(null); // in the order of `pairs`
  // Two addresses of Google can be one page here: those are written one after
  // another, so the last one wins as before.
  const samePage = new Map();
  pairs.forEach((x, at) => samePage.set(x.norm, [...(samePage.get(x.norm) || []), at]));
  const refresh = async (at) => {
    const { p, content, norm } = pairs[at];
    const metrics = {
      position: null, impressions: p.impressions, clicks: p.clicks7,
      opportunity: null, potentialClicks: null,
    };
    // Identity is the PAGE (query ''); the top query is stored as topQuery and
    // refreshed in place, so a drifting top query never re-opens the row.
    const doc = await upsertOpportunity(
      workspaceId, 'gsc_decay', '', norm, metrics,
      { contentId: content._id, topQuery: p.topKeyword || '', siteId: ctx.siteId || null },
    );
    if (doc?._id) written.push(doc._id);
    if (doc.status === 'dismissed') return;
    found[at] = {
      ...p, opportunityId: doc._id, status: doc.status, stored: true,
      contentId: content._id, contentNumber: content.contentNumber,
    };
  };
  await runLimited([...samePage.values()], UPSERT_CONCURRENCY, async (places) => {
    for (const at of places) await refresh(at);
  });
  await blankIfStorageTurnedOff(orgId, written);
  return { matched: found.filter(Boolean), unmapped: unmapped.slice(0, 5) };
}

// Best-effort per-tier credit cost of the agent run that Apply launches (a
// freeform inline action). Shown on the button so the cost is visible.
async function resolveApplyCost(orgId) {
  try {
    const { tier } = await tierService.getOrgTierConfig(orgId);
    const { resolveCredits } = require('../config/creditRules');
    return resolveCredits('inlineAction', { tier });
  } catch {
    return null;
  }
}

// ─── GET workspace-level ───────────────────────────────────────────────────

const getWorkspaceOpportunities = async (req, res) => {
  try {
    const ctx = await resolveGscContext(req.workspace);
    if (!ctx.connected) return res.json({ connected: false });
    if (ctx.needsReconnect) return sendNeedsReconnect(res);
    if (!ctx.propertyMatched) return res.json({ connected: true, propertyMatched: false });

    // Only the decay part needs the articles.
    const decayOfArticles = async () => {
      const contents = await Content.find({
        workspaceId: req.workspace._id, publishedUrl: { $nin: [null, ''] },
      }).select('_id contentNumber publishedUrl').lean();
      return syncDecay(req.workspace._id, ctx, contents);
    };

    const [{ rows, truncated }, decay, applyCreditCost] = await Promise.all([
      syncStriking(req.workspace._id, ctx),
      decayOfArticles(),
      resolveApplyCost(ctx.orgId),
    ]);

    res.json({
      connected: true,
      propertyMatched: true,
      opportunities: rows.slice(0, 25),
      decayOpportunities: decay.matched,
      unmappedDecliningPages: decay.unmapped,
      truncated,
      applyCreditCost,
    });
  } catch (err) {
    sendGscError(res, err, 'getWorkspaceOpportunities');
  }
};

// ─── GET content-level (relevance split) ─────────────────────────────────────

const getContentOpportunities = async (req, res) => {
  try {
    // Without the old versions: up to ten whole copies of the article, not used here.
    const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, undefined, { versions: false });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    // B4: same lock gate as getContent — a locked doc leaks no data.
    if (content.locked) return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });

    // W1: the article's own site (its URL is covered by the property) wins.
    const articleUrl = content.publishedUrl || content.targetPageUrl || '';
    const ctx = await resolveGscContext(req.workspace, { articleUrl });
    if (!ctx.connected) return res.json({ connected: false });
    if (ctx.needsReconnect) return sendNeedsReconnect(res);
    if (!ctx.propertyMatched) return res.json({ connected: true, propertyMatched: false });

    // Decay for this content (only if it has a publishedUrl). We only surface
    // THIS article's own decline here — the "unmapped" list is a workspace-level
    // concept (every OTHER declining page) and would be pure noise in a
    // single-article panel, so it's intentionally omitted.
    const [{ rows, truncated }, decay, applyCreditCost] = await Promise.all([
      syncStriking(req.workspace._id, ctx),
      content.publishedUrl ? syncDecay(req.workspace._id, ctx, [content]) : { matched: [] },
      resolveApplyCost(ctx.orgId),
    ]);

    // Relevance split against this content's target keywords. W10: a query
    // that already ranks with THIS article's page is relevant too, whatever
    // its words.
    const keywordStems = new Set();
    for (const kw of content.targetKeywords || []) {
      for (const s of relevantStems(kw)) keywordStems.add(s);
    }
    const ownPageKeys = new Set([matchKey(content.publishedUrl), matchKey(content.targetPageUrl)].filter(Boolean));
    const contentOpportunities = [];
    const siteOpportunities = [];
    for (const r of rows) {
      const onOwnPage = ownPageKeys.size > 0 && ownPageKeys.has(matchKey(r.page));
      if (onOwnPage || isRelevant(r.keyword, keywordStems)) contentOpportunities.push(r);
      else siteOpportunities.push(r);
    }

    res.json({
      connected: true,
      propertyMatched: true,
      contentOpportunities: contentOpportunities.slice(0, 15),
      siteOpportunities: siteOpportunities.slice(0, 10),
      decayOpportunities: decay.matched,
      truncated,
      applyCreditCost,
    });
  } catch (err) {
    sendGscError(res, err, 'getContentOpportunities');
  }
};

// ─── POST apply ──────────────────────────────────────────────────────────────

// The human keyword for an opportunity: the query for striking rows, the stored
// top query for decay rows (whose identity query is '').
function opportunityKeyword(opp) {
  return opp.query || opp.topQuery || '';
}

function buildAgentGoal(opp) {
  const q = opportunityKeyword(opp);
  if (opp.source === 'gsc_decay') {
    const forQuery = q ? ` for the query "${q}"` : '';
    const target = q ? 'the sections that target this query' : 'its core sections';
    return `This published article is losing search traffic${forQuery}. Refresh it: update stale facts and dates, strengthen ${target}, and add depth where competitors now cover more. The goal is to recover lost rankings.`;
  }
  const p = opp.metrics?.position;
  const imp = opp.metrics?.impressions;
  const pos = p != null ? `currently position ${p}` : 'currently on page 2';
  const impr = imp != null ? `, ${imp} impressions/mo` : '';
  return `Strengthen this article for the search query "${q}" (${pos}${impr}): weave the query in naturally, close intent gaps, and add or expand a section if warranted so it can break into the top 10.`;
}

// The :opportunityId route param (older callers and tests use :id).
function opportunityIdParam(req) {
  return req.params?.opportunityId ?? req.params?.id;
}

const liveFilter = (workspaceId, live) => ({ workspaceId, source: live.source, query: live.query, page: live.page });

/**
 * C3: the minimal row behind a live id (type, query, page, status; no
 * metrics), created on first use. An existing row with the same identity is
 * reused, so a live id and a stored id of one opportunity are the same row.
 */
async function upsertLiveRow(workspaceId, live, set = {}) {
  const filter = liveFilter(workspaceId, live);
  const update = set.status
    ? { $set: set }
    : { $setOnInsert: { status: 'open' }, ...(Object.keys(set).length ? { $set: set } : {}) };
  const opts = { new: true, upsert: true, setDefaultsOnInsert: true };
  try {
    return await Opportunity.findOneAndUpdate(filter, update, opts);
  } catch (err) {
    if (err && err.code === 11000) return Opportunity.findOneAndUpdate(filter, update, opts);
    throw err;
  }
}

// The workspace content whose published URL is a decay row's page.
async function contentForPage(workspaceId, page) {
  const key = matchKey(page);
  if (!key) return null;
  const contents = await Content.find({ workspaceId, publishedUrl: { $nin: [null, ''] } })
    .select('_id publishedUrl').lean();
  const hit = (contents || []).find((c) => matchKey(c.publishedUrl) === key);
  return hit ? Content.findById(hit._id) : null;
}

const applyOpportunity = async (req, res) => {
  try {
    const live = decodeLiveId(opportunityIdParam(req));
    let opp = live
      ? await Opportunity.findOne(liveFilter(req.workspace._id, live))
      : await Opportunity.findOne({ _id: opportunityIdParam(req), workspaceId: req.workspace._id });
    if (!opp && !live) return res.status(404).json({ error: 'Opportunity not found' });

    // Resolve the content this is being applied to: explicit body wins, else the
    // opportunity's own contentId (decay rows carry one), else for a live
    // decay item the article published at its page.
    let content = null;
    if (req.body?.contentNumber != null) {
      content = await Content.findByNumber(req.workspace._id, req.body.contentNumber, undefined, { versions: false });
    } else if (opp?.contentId) {
      content = await Content.findById(opp.contentId);
    } else if (live && live.source === 'gsc_decay') {
      content = await contentForPage(req.workspace._id, live.page);
    }
    if (!content) return res.status(400).json({ error: 'A target content is required to apply this opportunity' });
    // B4: never apply an opportunity onto locked content (it mutates the doc —
    // appliedGscQueries — and resyncs the editor session). Same gate as getContent.
    if (content.locked) return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    // C3: a live item gets its minimal row only now, once the apply is valid.
    if (!opp) opp = await upsertLiveRow(req.workspace._id, live);

    // Mark applied (idempotent: re-applying just refreshes the link/timestamp).
    if (opp.status !== 'applied' && opp.status !== 'recovered') {
      opp.status = 'applied';
      opp.appliedAt = new Date();
    }
    opp.contentId = content._id;
    await opp.save();

    // Append the keyword to the content's applied set (deduped, capped) so brief
    // injection targets it, then resync any live editor session.
    // W12: the brief folds in at most APPLIED_QUERY_CAP applied queries, read
    // from the start of the list, so the list keeps only the newest ones:
    // the latest Apply always reaches the brief and scoring.
    const keyword = opportunityKeyword(opp);
    if (keyword) {
      const current = content.appliedGscQueries || [];
      if (!current.includes(keyword) || current.length > APPLIED_QUERY_CAP) {
        content.appliedGscQueries = [...current.filter((q) => q !== keyword), keyword].slice(-APPLIED_QUERY_CAP);
        await content.save();
      }
    }
    await aiController.resyncBriefIfActive(content._id);

    res.json({ opportunity: opp.toObject(), agentGoal: buildAgentGoal(opp), contentNumber: content.contentNumber });
  } catch (err) {
    console.error('applyOpportunity error:', err.message);
    res.status(500).json({ error: 'Failed to apply opportunity' });
  }
};

// ─── POST dismiss ────────────────────────────────────────────────────────────

const dismissOpportunity = async (req, res) => {
  try {
    const set = { status: 'dismissed', dismissedAt: new Date() };
    const live = decodeLiveId(opportunityIdParam(req));
    // C3: a live id creates its minimal row (no metrics) already dismissed.
    const opp = live
      ? await upsertLiveRow(req.workspace._id, live, set)
      : await Opportunity.findOneAndUpdate(
        { _id: opportunityIdParam(req), workspaceId: req.workspace._id },
        { $set: set },
        { new: true },
      );
    if (!opp) return res.status(404).json({ error: 'Opportunity not found' });
    res.json({ opportunity: opp.toObject() });
  } catch (err) {
    console.error('dismissOpportunity error:', err.message);
    res.status(500).json({ error: 'Failed to dismiss opportunity' });
  }
};

module.exports = {
  getWorkspaceOpportunities,
  getContentOpportunities,
  applyOpportunity,
  dismissOpportunity,
  // C3: route param check for apply/dismiss (ObjectId or live id).
  isOpportunityIdParam,
  // exported for tests
  _internals: {
    isRelevant, relevantStems, buildAgentGoal, liveId, decodeLiveId, runLimited,
    RECOVERED_RECHECK_DAYS, RECOVERED_RECHECK_CAP, RECHECK_CONCURRENCY,
  },
};
