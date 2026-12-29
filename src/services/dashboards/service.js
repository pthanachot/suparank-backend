/**
 * Client dashboards of a workspace: list, read, save, publish, copy, delete
 * and undo, their data sources, and the numbers of a page.
 *
 * The controller answers HTTP. Everything here takes the workspace of the
 * request, never an id alone, so a dashboard of another workspace is "not
 * found". Errors carry status, code and a sentence the screen can show.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const ClientDashboard = require('../../models/ClientDashboard');
const DashboardSchedule = require('../../models/DashboardSchedule');
const Site = require('../../models/Site');
const AiTracker = require('../../models/AiTracker');
const AiVisitSite = require('../../models/AiVisitSite');
const Sitemap = require('../../models/Sitemap');
const Workspace = require('../../models/Workspace');
const { SITE_SORT, siteCoversUrl } = require('../gscSiteResolver');
const docs = require('./doc');
const tiles = require('./tileQueries');
const links = require('./share');
const limits = require('./limits');
const { hostOf } = require('../dashboardData/pageKey');

const PER_WORKSPACE = 50;
const UNDO_MS = 24 * 60 * 60 * 1000;
const NAME_MAX = 120;
const TEMPLATE_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const SOURCE_MODELS = { siteId: Site, monitorId: AiTracker, aiVisitSiteId: AiVisitSite, sitemapId: Sitemap };
const SOURCE_KEYS = Object.keys(SOURCE_MODELS);
const NO_SOURCES = Object.freeze({ siteId: null, monitorId: null, aiVisitSiteId: null, sitemapId: null });

// The numbers come from services/dashboardData. A seam for tests.
const deps = { dashboardData: () => require('../dashboardData') };

function fail(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}
const notFound = () => fail(404, 'DASH_NOT_FOUND', 'This dashboard was not found.');

const isId = (v) => typeof v === 'string' ? /^[a-f0-9]{24}$/i.test(v) : v instanceof mongoose.Types.ObjectId;
const idText = (v) => (v ? String(v) : null);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ─── Shapes ─────────────────────────────────────────────────────

function sourcesOf(raw) {
  const s = raw || {};
  return Object.fromEntries(SOURCE_KEYS.map((k) => [k, idText(s[k])]));
}

/** draft | live | changed | paused */
function statusOf(row, { entitled = true, link = null } = {}) {
  if (!row.publishedAt) return 'draft';
  if (!entitled && link && link.active) return 'paused';
  return row.changed ? 'changed' : 'live';
}

function toCard(row, { entitled, link }) {
  return {
    id: String(row._id),
    name: row.name,
    clientName: row.clientName || '',
    templateKey: row.templateKey || null,
    status: statusOf(row, { entitled, link }),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    publishedAt: iso(row.publishedAt),
    preview: docs.layoutPreview(docs.readDoc(row.draft)),
    share: link,
  };
}

function toRecord(row) {
  return {
    id: String(row._id),
    name: row.name,
    clientName: row.clientName || '',
    templateKey: row.templateKey || null,
    sources: sourcesOf(row.sources),
    draft: docs.readDoc(row.draft),
    published: row.published ? docs.readDoc(row.published) : null,
    publishedAt: iso(row.publishedAt),
    changed: Boolean(row.changed),
    rev: row.rev,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

// ─── Reading what came in ───────────────────────────────────────

function readName(raw, { required = true } = {}) {
  const name = docs.cleanText(raw, NAME_MAX);
  if (!name && required) throw fail(400, 'DASH_NAME', 'Give the dashboard a name.');
  return name;
}

function readTemplateKey(raw) {
  return typeof raw === 'string' && TEMPLATE_RE.test(raw) ? raw : null;
}

/**
 * The sources a request names. Each one must belong to this workspace: an id
 * of somebody else's site, monitor or sitemap is refused, never stored.
 * Without `base` a source that is left out is null.
 *
 * A source that was deleted must not stop the rest of the request. The one this
 * dashboard has stored stays as it is, and one that another dashboard of this
 * workspace has stored was ours once and reads as null.
 */
async function readSources(workspaceId, raw, base = NO_SOURCES) {
  if (raw === undefined || raw === null) return sourcesOf(base);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw fail(400, 'DASH_SOURCE', 'The data sources are not valid.');
  const out = sourcesOf(base);
  await Promise.all(SOURCE_KEYS.map(async (key) => {
    if (raw[key] === undefined) return;
    if (raw[key] === null || raw[key] === '') {
      out[key] = null;
      return;
    }
    const known = isId(raw[key]) && await SOURCE_MODELS[key].exists({ _id: raw[key], workspaceId });
    if (known || (out[key] && String(raw[key]) === out[key])) out[key] = String(raw[key]);
    else if (isId(raw[key]) && await wasOurs(workspaceId, key, raw[key])) out[key] = null;
    else throw fail(400, 'DASH_SOURCE', 'This data source is not in this workspace.', { field: key });
  }));
  return out;
}

/** Only written by readSources, so a stored id belonged to this workspace when it was chosen. */
const wasOurs = (workspaceId, key, id) => ClientDashboard.exists({
  workspaceId, $or: [{ [`sources.${key}`]: id }, { [`publishedMeta.sources.${key}`]: id }],
});

/** Sources that a dashboard still names and that were deleted: ['monitorId']. */
function goneSources(stored, live) {
  const s = sourcesOf(stored);
  return SOURCE_KEYS.filter((key) => s[key] && !live[key]);
}

/** Stored sources that still belong to the workspace. One that was deleted reads as null. */
async function liveSources(workspaceId, stored) {
  const s = sourcesOf(stored);
  const entries = await Promise.all(SOURCE_KEYS.map(async (key) =>
    [key, s[key] && await SOURCE_MODELS[key].exists({ _id: s[key], workspaceId }) ? s[key] : null]));
  return Object.fromEntries(entries);
}

/**
 * Every source of the workspace the owner can pick, and the set we would pick:
 * the oldest open site, and with it the monitor, AI Visits site and sitemap of
 * the same website (or the only one there is). `siteId` asks for the set of
 * another website.
 */
async function listSources(workspaceId, { siteId = null } = {}) {
  const [sites, monitors, aiVisitSites, sitemaps] = await Promise.all([
    Site.find({ workspaceId }).sort(SITE_SORT).select('url label gscPropertyId gscPropertyType locked').lean(),
    AiTracker.find({ workspaceId }).sort({ createdAt: 1, _id: 1 }).select('name domain defaultModels').lean(),
    AiVisitSite.find({ workspaceId }).sort({ createdAt: 1, _id: 1 }).select('host label enabled').lean(),
    Sitemap.find({ workspaceId }).sort({ createdAt: 1, _id: 1 }).select('url label').lean(),
  ]);

  const asked = siteId ? sites.find((s) => String(s._id) === String(siteId)) : null;
  const site = asked || sites.find((s) => !s.locked && s.gscPropertyId) || sites.find((s) => !s.locked) || null;
  const siteHost = site ? hostOf(site.url) : '';
  const matching = (list, addressOf) => {
    if (site) {
      const hit = list.find((x) => siteCoversUrl(site, `https://${hostOf(addressOf(x))}/`) || (siteHost && hostOf(addressOf(x)) === siteHost));
      if (hit) return hit;
    }
    // The only one there is belongs to the first website, not to a second one that was asked for.
    return list.length === 1 && !(asked && sites.length > 1) ? list[0] : null;
  };
  const monitor = matching(monitors, (m) => m.domain);
  const visits = matching(aiVisitSites.filter((s) => s.enabled !== false), (s) => s.host);
  const sitemap = matching(sitemaps, (s) => s.url);

  return {
    sites: sites.map((s) => ({ id: String(s._id), url: s.url || '', label: s.label || '', searchConsole: Boolean(s.gscPropertyId), locked: Boolean(s.locked) })),
    monitors: monitors.map((m) => ({ id: String(m._id), name: m.name || m.domain, domain: m.domain, engines: m.defaultModels || [] })),
    aiVisitSites: aiVisitSites.map((s) => ({ id: String(s._id), host: s.host, label: s.label || '', enabled: s.enabled !== false })),
    sitemaps: sitemaps.map((s) => ({ id: String(s._id), url: s.url, label: s.label || '' })),
    suggested: {
      siteId: site ? String(site._id) : null,
      monitorId: monitor ? String(monitor._id) : null,
      aiVisitSiteId: visits ? String(visits._id) : null,
      sitemapId: sitemap ? String(sitemap._id) : null,
    },
  };
}

/** AI engines of the monitor, for the engine filter. */
async function enginesOf(workspaceId, monitorId) {
  if (!monitorId) return [];
  const row = await AiTracker.findOne({ _id: monitorId, workspaceId }).select('defaultModels').lean();
  return row && Array.isArray(row.defaultModels) ? row.defaultModels : [];
}

function contextFor(workspace, sources, audience) {
  return {
    orgId: idText(workspace.organizationId),
    workspaceId: String(workspace._id),
    ...sourcesOf(sources),
    audience,
  };
}

/**
 * The state of each connection, from our own rows. An unknown state is left
 * out: it never closes the page.
 */
async function connectionStates(workspace, sources) {
  try {
    return (await deps.dashboardData().connectionStates(contextFor(workspace, sources, 'agency'))) || {};
  } catch (err) {
    console.warn('[dashboards] connection states not read:', err.message);
    return {};
  }
}

// ─── Reading ────────────────────────────────────────────────────

const LIVE = { deletedAt: null };

function loadRow(workspace, id, extra = LIVE) {
  if (!isId(id)) return null;
  return ClientDashboard.findOne({ _id: id, workspaceId: workspace._id, ...extra }).lean();
}

async function mustLoad(workspace, id, extra = LIVE) {
  const row = await loadRow(workspace, id, extra);
  if (!row) throw notFound();
  return row;
}

// Cards need kinds and places of the tiles, not texts and notes.
const CARD_FIELDS = 'name clientName templateKey changed publishedAt createdAt updatedAt draft.tabs.id draft.tabs.tiles.id draft.tabs.tiles.type draft.tabs.tiles.x draft.tabs.tiles.y draft.tabs.tiles.w draft.tabs.tiles.h';

/** `withMail`: for people who may share. A card says when its regular e-mail is on. */
async function list(workspace, { entitled, withMail = false }) {
  const [rows, linkRows, mailing] = await Promise.all([
    ClientDashboard.find({ workspaceId: workspace._id, ...LIVE }).select(CARD_FIELDS).sort({ updatedAt: -1, _id: -1 }).lean(),
    links.linksOf(workspace._id),
    withMail ? DashboardSchedule.distinct('dashboardId', { workspaceId: workspace._id, on: true }) : [],
  ]);
  const mail = new Set(mailing.map(String));
  return rows.map((row) => ({
    ...toCard(row, { entitled, link: links.linkInfo(linkRows.get(String(row._id))) }),
    ...(mail.has(String(row._id)) ? { mail: true } : {}),
  }));
}

/** The list of a signed in client: published dashboards, as the client link names them. */
async function listForClient(workspace, { entitled }) {
  const rows = await ClientDashboard.find({ workspaceId: workspace._id, ...LIVE, publishedAt: { $ne: null } })
    .select('name clientName published publishedMeta publishedAt')
    .sort({ publishedAt: -1, _id: -1 })
    .lean();
  return rows.map((row) => {
    const meta = row.publishedMeta || {};
    return {
      id: String(row._id),
      name: meta.name || row.name,
      clientName: meta.clientName === undefined ? row.clientName : meta.clientName,
      templateKey: null,
      status: entitled ? 'live' : 'paused',
      updatedAt: iso(row.publishedAt),
      publishedAt: iso(row.publishedAt),
      preview: docs.layoutPreview(docs.readDoc(row.published)),
      share: null,
    };
  });
}

// ─── Writing ────────────────────────────────────────────────────

async function assertRoom(workspaceId) {
  const count = await ClientDashboard.countDocuments({ workspaceId, ...LIVE });
  if (count >= PER_WORKSPACE) {
    throw fail(409, 'DASH_LIMIT', `A workspace can have up to ${PER_WORKSPACE} dashboards. Delete one to add another.`);
  }
}

async function create(workspace, body, userId) {
  const name = readName(body.name);
  const clientName = readName(body.clientName, { required: false });
  const draft = body.doc === undefined || body.doc === null ? docs.blankDoc() : docs.cleanDoc(body.doc);
  const sources = body.sources === undefined
    ? (await listSources(workspace._id)).suggested
    : await readSources(workspace._id, body.sources);
  await assertRoom(workspace._id);
  const row = await ClientDashboard.create({
    workspaceId: workspace._id,
    organizationId: workspace.organizationId || null,
    name,
    clientName,
    templateKey: readTemplateKey(body.templateKey),
    sources,
    draft,
    createdBy: userId,
    updatedBy: userId,
  });
  return toRecord(row.toObject());
}

/** Does the stored state differ from what the client sees? */
function differs({ draft, name, clientName, sources }, row) {
  if (!row.published) return false;
  const meta = row.publishedMeta || {};
  return !docs.sameDoc(draft, docs.readDoc(row.published))
    || name !== meta.name || clientName !== meta.clientName
    || !sameJson(sourcesOf(sources), sourcesOf(meta.sources));
}

const conflict = (row) => fail(409, 'DASH_CONFLICT', 'This dashboard was changed in another window.', { current: toRecord(row) });

/** The state after a save, and whether it differs from the stored one. */
async function afterSave(workspace, row, body) {
  const next = {
    name: body.name === undefined ? row.name : readName(body.name),
    clientName: body.clientName === undefined ? row.clientName : readName(body.clientName, { required: false }),
    sources: await readSources(workspace._id, body.sources, row.sources),
    draft: body.draft === undefined ? docs.readDoc(row.draft) : docs.cleanDoc(body.draft),
  };
  const same = next.name === row.name && next.clientName === row.clientName
    && sameJson(next.sources, sourcesOf(row.sources)) && docs.sameDoc(next.draft, row.draft);
  return { next, same };
}

const saveMark = (b) => crypto.createHash('sha256')
  .update(JSON.stringify([b.rev, b.name, b.clientName, b.sources, b.draft])).digest('hex');

/**
 * Autosave. A write that changes nothing keeps the rev. An old rev is a
 * conflict, unless the last write was this very request: then its answer was
 * lost on the way and the browser asks again.
 */
async function save(workspace, id, body, userId) {
  if (!Number.isInteger(body.rev)) throw fail(400, 'DASH_REV', 'The version of the dashboard is missing.');
  const row = await mustLoad(workspace, id);
  const mark = saveMark(body);
  const asItIs = { rev: row.rev, updatedAt: iso(row.updatedAt), changed: Boolean(row.changed) };
  if (row.rev !== body.rev) {
    if (row.rev === body.rev + 1 && row.lastSave === mark) return asItIs;
    throw conflict(row);
  }
  const { next, same } = await afterSave(workspace, row, body);
  if (same) return asItIs;

  const saved = await ClientDashboard.findOneAndUpdate(
    { _id: row._id, workspaceId: workspace._id, ...LIVE, rev: row.rev },
    { $set: { ...next, changed: differs(next, row), updatedBy: userId, lastSave: mark }, $inc: { rev: 1 } },
    { new: true }
  ).select('rev updatedAt changed').lean();
  if (!saved) throw conflict(await mustLoad(workspace, id));
  return { rev: saved.rev, updatedAt: iso(saved.updatedAt), changed: Boolean(saved.changed) };
}

/** The draft becomes what the client link shows. */
async function publish(workspace, id, { rev } = {}, userId) {
  const row = await mustLoad(workspace, id);
  if (rev !== undefined && rev !== null && rev !== row.rev) throw conflict(row);
  const draft = docs.readDoc(row.draft);
  if (!draft.tabs.some((t) => t.tiles.length > 0)) throw fail(400, 'DASH_EMPTY', 'Add a tile before you publish.');
  const publishedAt = new Date();
  const saved = await ClientDashboard.findOneAndUpdate(
    { _id: row._id, workspaceId: workspace._id, ...LIVE, rev: row.rev },
    {
      $set: {
        published: draft,
        publishedMeta: { name: row.name, clientName: row.clientName, sources: sourcesOf(row.sources) },
        publishedAt,
        publishedBy: userId,
        changed: false,
      },
    },
    { new: true, timestamps: false }
  ).select('_id').lean();
  if (!saved) throw conflict(await mustLoad(workspace, id));
  return { publishedAt: publishedAt.toISOString(), rev: row.rev, first: !row.publishedAt };
}

/** Back to what the client sees. An old `rev` is a conflict: a colleague's newer work never goes with it. */
async function discard(workspace, id, { rev } = {}, userId) {
  const row = await mustLoad(workspace, id);
  if (rev !== undefined && rev !== null && rev !== row.rev) throw conflict(row);
  if (!row.published) throw fail(409, 'DASH_NOT_PUBLISHED', 'This dashboard was never published.');
  const meta = row.publishedMeta || {};
  const saved = await ClientDashboard.findOneAndUpdate(
    { _id: row._id, workspaceId: workspace._id, ...LIVE, rev: row.rev },
    {
      $set: {
        draft: row.published,
        name: meta.name || row.name,
        clientName: meta.clientName === undefined ? row.clientName : meta.clientName,
        sources: await liveSources(workspace._id, meta.sources),
        changed: false,
        updatedBy: userId,
      },
      $inc: { rev: 1 },
    },
    { new: true }
  ).lean();
  if (!saved) throw conflict(await mustLoad(workspace, id));
  return toRecord(saved);
}

/**
 * A copy, never published and without a link. In another workspace it is for
 * another client: the client's logo, the notes, the goals and the sources stay
 * behind, and the sources of that workspace are chosen. Texts go along, and
 * `check` lists them: they may still speak of the first client.
 */
async function duplicate(workspace, id, body, userId, target = workspace) {
  const row = await mustLoad(workspace, id);
  const draft = docs.readDoc(row.draft);
  const elsewhere = String(target._id) !== String(workspace._id);
  if (elsewhere) {
    delete draft.theme.clientLogo;
    if (draft.theme.logo === 'client' || draft.theme.logo === 'both') draft.theme.logo = 'agency';
    draft.marks = [];
    for (const tile of draft.tabs.flatMap((t) => t.tiles)) {
      delete tile.note;
      delete tile.goal;
    }
  }
  const name = readName(body.name, { required: false }) || readName(elsewhere ? row.name : `${row.name.slice(0, NAME_MAX - 7)} (copy)`);
  await assertRoom(target._id);
  const copy = await ClientDashboard.create({
    workspaceId: target._id,
    organizationId: target.organizationId || null,
    name,
    clientName: elsewhere ? readName(target.name, { required: false }) : row.clientName,
    templateKey: row.templateKey,
    sources: elsewhere ? (await listSources(target._id)).suggested : sourcesOf(row.sources),
    draft,
    createdBy: userId,
    updatedBy: userId,
  });
  return { dashboard: toRecord(copy.toObject()), check: elsewhere ? textsToCheck(draft, row.clientName) : [] };
}

const CHECK_MAX = 30;

/** What a person wrote or put in for one client: texts, pictures, and every name with that client in it. */
function textsToCheck(doc, clientName) {
  const client = String(clientName || '').trim().toLowerCase();
  const names = (text) => client.length > 1 && String(text || '').toLowerCase().includes(client);
  const plain = (text) => String(text || '').replace(/\*\*|\[|\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 90);
  return doc.tabs.flatMap((tab) => [
    ...(names(tab.name) ? [{ page: tab.name, kind: 'page', text: tab.name }] : []),
    ...tab.tiles.flatMap((t) => {
      if (t.type === 'image') return [{ page: tab.name, kind: 'image', text: plain(t.title) }];
      const written = t.type === 'text' || t.type === 'heading';
      const text = plain([t.title, t.text].filter(Boolean).join('. '));
      return text && (written || names(t.title)) ? [{ page: tab.name, kind: written ? 'text' : 'title', text }] : [];
    }),
  ]).slice(0, CHECK_MAX);
}

/** Gone for everybody at once. Undo works for a day. */
async function remove(workspace, id) {
  const row = await mustLoad(workspace, id);
  // The link first: if the second step fails the client page is already closed.
  const ids = await links.turnOff(row._id);
  const now = new Date();
  await ClientDashboard.updateOne(
    { _id: row._id, ...LIVE },
    { $set: { deletedAt: now, purgeAt: new Date(now.getTime() + UNDO_MS), deletedShareIds: ids } },
    { timestamps: false }
  );
  return { name: row.name, restorableUntil: new Date(now.getTime() + UNDO_MS).toISOString() };
}

async function restore(workspace, id) {
  const row = await mustLoad(workspace, id, { deletedAt: { $ne: null }, purgeAt: { $gt: new Date() } });
  await assertRoom(workspace._id);
  await ClientDashboard.updateOne(
    { _id: row._id },
    { $set: { deletedAt: null }, $unset: { purgeAt: 1, deletedShareIds: 1 } },
    { timestamps: false }
  );
  if (row.deletedShareIds && row.deletedShareIds.length) {
    await links.restoreLink(row._id, { ids: row.deletedShareIds }).catch((err) => {
      if (err.code !== 'restore_unavailable') throw err;
    });
  }
  return toRecord({ ...row, deletedAt: null });
}

// ─── Numbers ────────────────────────────────────────────────────

/** { preset } | { start, end } | { month } of a request body. The data service checks the days. */
function readRange(raw, fallback) {
  if (raw === undefined || raw === null) return { preset: fallback };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw fail(400, 'DASH_BAD_RANGE', 'These dates are not valid.');
  if (raw.preset !== undefined) {
    if (!docs.isPreset(raw.preset)) throw fail(400, 'DASH_BAD_RANGE', 'These dates are not known.');
    return { preset: raw.preset };
  }
  if (raw.month !== undefined) return { month: String(raw.month) };
  if (!docs.isDay(raw.start) || !docs.isDay(raw.end) || raw.start > raw.end) {
    throw fail(400, 'DASH_BAD_RANGE', 'The last day must be on or after the first day.');
  }
  return { start: raw.start, end: raw.end };
}

function readCompare(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (!docs.isCompare(raw)) throw fail(400, 'DASH_BAD_RANGE', 'This comparison is not known.');
  return raw;
}

function readFilters(raw) {
  if (raw === undefined || raw === null) return null;
  // The same rules as the filters of a tile.
  const tile = docs.cleanTile({ id: 'f', type: 'kpi', x: 0, y: 0, w: 1, h: 1, filters: raw }, 'filters');
  return tile.filters || null;
}

/**
 * The numbers of a list of tiles. One failed group of queries leaves its
 * tiles in the state "error", the others keep theirs. `linkId`: a visitor of a
 * client link asks, and what they picked has a limit.
 */
async function numbersFor({ workspace, sources, audience, tileList, range, compare, filters, published, linkId = null }) {
  const plan = tiles.planTiles({ tiles: tileList, range, compare, filters, published });
  const ctx = contextFor(workspace, await liveSources(workspace._id, sources), audience);
  if (linkId && Object.keys(filters || {}).length > 0) ctx.gate = limits.gateFor(linkId, ctx.orgId);
  const answers = await Promise.all(plan.groups.map(async (group) => {
    try {
      return await deps.dashboardData().runDashboardQuery({ ctx, range: group.range, compare: group.compare, filters: {}, queries: group.queries });
    } catch (err) {
      // Dates nobody can answer are the caller's mistake, not a broken source.
      if (err.status === 400 && err.code === 'DASH_BAD_RANGE' && !group.range.preset) throw fail(400, 'DASH_BAD_RANGE', err.message);
      console.error('[dashboards] a group of queries failed:', err.message);
      return null;
    }
  }));
  return {
    generatedAt: (answers.find(Boolean) || {}).generatedAt || new Date().toISOString(),
    results: tiles.resultsForTiles(plan, answers),
    autoMarks: tiles.publishedMarks(plan, answers),
  };
}

/** POST /:id/data. `tiles` are unsaved ones of the editor; `from` picks the draft or the published state. */
async function data(workspace, id, body, { mayEdit }) {
  const row = await mustLoad(workspace, id);
  const usePublished = body.from === 'published' && row.published;
  const doc = docs.readDoc(usePublished ? row.published : row.draft);
  let tileList;
  if (body.tiles !== undefined && body.tiles !== null) {
    if (!mayEdit) throw fail(403, 'DASH_FORBIDDEN', 'You can look at this dashboard but not change it.');
    tileList = docs.cleanTiles(body.tiles);
  } else {
    const tab = body.tabId ? doc.tabs.find((t) => t.id === body.tabId) : doc.tabs[0];
    if (!tab) throw fail(404, 'tab_not_found', 'This page is no longer part of the dashboard.');
    tileList = tab.tiles;
  }
  return numbersFor({
    workspace,
    sources: usePublished ? row.publishedMeta && row.publishedMeta.sources : row.sources,
    audience: 'agency',
    tileList,
    range: readRange(body.range, doc.defaults.range),
    compare: readCompare(body.compare, doc.defaults.compare),
    filters: readFilters(body.filters),
    published: doc.autoMarks.published,
  });
}

/** POST /preview-data: the gallery and the tile picker with this client's numbers, nothing stored. */
async function previewData(workspace, body) {
  const sources = body.sources === undefined ? (await listSources(workspace._id)).suggested : await readSources(workspace._id, body.sources);
  return numbersFor({
    workspace,
    sources,
    audience: 'agency',
    tileList: docs.cleanTiles(body.tiles),
    range: readRange(body.range, '28d'),
    compare: readCompare(body.compare, 'previous'),
    filters: readFilters(body.filters),
    published: body.autoMarks === true,
  });
}

const atWork = new Map(); // question -> promise

/**
 * The numbers of one page of the published state. `query` comes from
 * publicView.readQuery. Many viewers of one page at the same moment share one
 * answer. Nothing is kept after it: the data service has its own store.
 */
function publishedData(workspace, row, { tab, range, compare, filters }, { linkId = null } = {}) {
  const key = JSON.stringify([row._id, row.publishedAt, tab.id, range, compare, filters]);
  if (atWork.has(key)) return atWork.get(key);
  const job = numbersFor({
    workspace,
    sources: row.publishedMeta && row.publishedMeta.sources,
    audience: 'client',
    tileList: tab.tiles,
    range,
    compare,
    filters,
    published: docs.readDoc(row.published).autoMarks.published,
    linkId,
  }).finally(() => atWork.delete(key));
  atWork.set(key, job);
  return job;
}

/** Another workspace of the same organization, for a copy. */
function targetWorkspace(workspace, number) {
  if (!Number.isInteger(number) || !workspace.organizationId) return null;
  return Workspace.findOne({ workspaceNumber: number, organizationId: workspace.organizationId });
}

module.exports = {
  PER_WORKSPACE,
  UNDO_MS,
  fail,
  notFound,
  isId,
  toRecord,
  statusOf,
  mustLoad,
  list,
  listForClient,
  listSources,
  liveSources,
  goneSources,
  enginesOf,
  connectionStates,
  create,
  save,
  publish,
  discard,
  duplicate,
  remove,
  restore,
  data,
  previewData,
  publishedData,
  readRange,
  readCompare,
  readFilters,
  targetWorkspace,
  _deps: deps,
};
