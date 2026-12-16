/**
 * Deletion helpers for the GA4, Bing Webmaster Tools and IndexNow integrations
 * (ints/SPEC.md decision 12) and Publish (pub/SPEC.md: PublishConnection with
 * its encrypted credentials, PublishRecord, PublishJob).
 *
 *   deleteSiteIntegrations(siteId)            a site was deleted: its Ga4SiteLink,
 *                                             BingSiteLink, IndexNowConfig and
 *                                             IndexNowSubmission rows go
 *   deleteWorkspaceIntegrations(workspaceIds) the same for every site of the
 *                                             workspace(s) (one id or an array),
 *                                             plus their IndexNowClaim rows and
 *                                             their Publish jobs, records and
 *                                             connections
 *   deleteOrgIntegrations(orgId)              account / org deletion: every row
 *                                             above for the org, plus the org's
 *                                             Ga4Connection (Google grant revoked
 *                                             first, shared-account rule) and
 *                                             BingConnection (encrypted API key)
 *
 * Publish credentials are deleted, not revoked at the provider: a purge must
 * not wait on customer sites, and the encrypted copy is the only one we hold.
 *
 * AI Visits (aiv/SPEC.md D13): tracked websites (AiVisitSite, with their
 * sealed server keys) and their day and page rows (AiVisitDay, AiVisitPage)
 * go with their workspace or org, never with one Site (a tracked website is
 * not a Site). A workspace MOVE keeps them (keepAiVisits): the rows follow the
 * workspace and workspaceRehome moves AiVisitSite.organizationId. Deleted
 * sites are also dropped from the in-process ingest (aggregator buffer and key
 * cache) so a later flush cannot re-create their rows.
 *
 * None of them throws: a deletion must not stop half way because one
 * collection failed. Errors are logged and returned in counts.errors; a re-run
 * finishes the rest. Call them BEFORE the sites / workspaces are deleted when
 * you can (rows are also matched by workspaceId and organizationId, so a later
 * call still finds them).
 *
 * The GA4 and IndexNow models belong to other groups and are loaded lazily, so
 * this module works whichever of them exist (a missing model is skipped).
 */

const mongoose = require('mongoose');

// ─── model loading ────────────────────────────────────────────────────────

const MODEL_PATHS = {
  Ga4SiteLink: '../models/Ga4SiteLink',
  BingSiteLink: '../models/BingSiteLink',
  IndexNowConfig: '../models/IndexNowConfig',
  IndexNowSubmission: '../models/IndexNowSubmission',
  IndexNowClaim: '../models/IndexNowClaim',
  Ga4Connection: '../models/Ga4Connection',
  BingConnection: '../models/BingConnection',
  PublishJob: '../models/PublishJob',
  PublishRecord: '../models/PublishRecord',
  PublishConnection: '../models/PublishConnection',
  AiVisitSite: '../models/AiVisitSite',
  AiVisitDay: '../models/AiVisitDay',
  AiVisitPage: '../models/AiVisitPage',
};

/** The mongoose model `name`, or null when it is not defined in this build. */
function _model(name) {
  if (mongoose.models[name]) return mongoose.models[name];
  try {
    const m = require(MODEL_PATHS[name]);
    if (m && typeof m.deleteMany === 'function') return m;
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') {
      console.error(`[integrationsPurge] loading ${name} failed:`, err.message);
    }
  }
  return mongoose.models[name] || null;
}

// Per-site rows. Link rows depend on the org's own GA4 / Bing account; the
// IndexNow rows only on the site.
const LINK_MODELS = ['Ga4SiteLink', 'BingSiteLink'];
const INDEXNOW_MODELS = ['IndexNowConfig', 'IndexNowSubmission'];
const SITE_MODELS = [...LINK_MODELS, ...INDEXNOW_MODELS];
// IndexNow's short-lived send claims (URL hashes, 24 h TTL) are keyed by
// workspace + host, not by site: a sibling Site on the same host still relies
// on them, so they go with the workspace or org only, never with one site.
const CLAIM_MODELS = ['IndexNowClaim'];
// Publish rows are per workspace (a connection is one client site of one
// workspace), never per Site. Jobs go first so nothing new is sent.
const PUBLISH_MODELS = ['PublishJob', 'PublishRecord', 'PublishConnection'];
// AI Visits: the tracked site row goes first (its keys stop working), then
// its day and page rows (matched by workspace and by tracked site id).
const AI_VISIT_SITE_MODELS = ['AiVisitSite'];
const AI_VISIT_ROW_MODELS = ['AiVisitDay', 'AiVisitPage'];

// counts keys, one per collection.
const COUNT_KEYS = {
  Ga4SiteLink: 'ga4SiteLinks',
  BingSiteLink: 'bingSiteLinks',
  IndexNowConfig: 'indexNowConfigs',
  IndexNowSubmission: 'indexNowSubmissions',
  IndexNowClaim: 'indexNowClaims',
  Ga4Connection: 'ga4Connections',
  BingConnection: 'bingConnections',
  PublishJob: 'publishJobs',
  PublishRecord: 'publishRecords',
  PublishConnection: 'publishConnections',
  AiVisitSite: 'aiVisitSites',
  AiVisitDay: 'aiVisitDays',
  AiVisitPage: 'aiVisitPages',
};

// ─── helpers ──────────────────────────────────────────────────────────────

/** Run one write; add its count, or record the error, under `label`. */
async function _step(counts, label, fn) {
  try {
    const res = await fn();
    const n = res?.deletedCount ?? 0;
    counts[label] = (counts[label] || 0) + n;
  } catch (err) {
    console.error(`[integrationsPurge] ${label} failed:`, err.message);
    counts.errors = counts.errors || {};
    counts.errors[label] = err.message;
  }
}

/** Valid, de-duplicated ObjectIds (strings and ObjectIds accepted). */
function _ids(list) {
  const out = new Map();
  for (const id of Array.isArray(list) ? list : [list]) {
    if (id == null) continue;
    const key = String(id);
    if (!mongoose.Types.ObjectId.isValid(key) || out.has(key)) continue;
    out.set(key, new mongoose.Types.ObjectId(key));
  }
  return [...out.values()];
}

async function _lookup(counts, label, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[integrationsPurge] ${label} failed:`, err.message);
    counts.errors = counts.errors || {};
    counts.errors[label] = err.message;
    return [];
  }
}

async function _deleteRows(counts, names, filter) {
  for (const name of names) {
    const Model = _model(name);
    if (!Model) continue;
    await _step(counts, COUNT_KEYS[name], () => Model.deleteMany(filter));
  }
}

/**
 * Stop the in-process AI Visits ingest for these tracked sites (best effort):
 * drop their buffered events (aggregator.forgetSite) and cached keys
 * (keys.invalidate). Both modules are optional here.
 */
function _forgetAiVisitSites(siteIds) {
  if (!siteIds.length) return;
  for (const [path, fn] of [['./aiVisits/aggregator', 'forgetSite'], ['./aiVisits/keys', 'invalidate']]) {
    let svc = null;
    try {
      svc = require(path);
    } catch {
      continue; // not built in this process
    }
    if (!svc || typeof svc[fn] !== 'function') continue;
    for (const id of siteIds) {
      try {
        svc[fn](String(id));
      } catch (err) {
        console.error(`[integrationsPurge] AI Visits ${fn} failed for ${id}:`, err.message);
      }
    }
  }
}

/**
 * Delete AI Visits tracked sites matching any of `siteOr`, then their day and
 * page rows (by tracked site id, and by workspace for `wsIds`).
 */
async function _deleteAiVisits(counts, siteOr, wsIds) {
  const AiVisitSite = _model('AiVisitSite');
  const siteIds = AiVisitSite
    ? await _lookup(counts, 'aiVisitSiteLookup', async () =>
      (await AiVisitSite.find({ $or: siteOr }).select('_id').lean()).map((s) => s._id))
    : [];
  await _deleteRows(counts, AI_VISIT_SITE_MODELS, { $or: siteOr });
  _forgetAiVisitSites(siteIds);
  const rowOr = [];
  if (wsIds.length) rowOr.push({ workspaceId: { $in: wsIds } });
  if (siteIds.length) rowOr.push({ siteId: { $in: siteIds } });
  if (rowOr.length) await _deleteRows(counts, AI_VISIT_ROW_MODELS, { $or: rowOr });
}

/** Drop cached GA4 / Bing responses of the org (best effort). */
function _invalidateCaches(orgId) {
  for (const path of ['./bingService', './ga4Service']) {
    try {
      const svc = require(path);
      if (svc && typeof svc.invalidateOrgCache === 'function') svc.invalidateOrgCache(orgId);
    } catch { /* a missing service has no cache */ }
  }
}

/**
 * Revoke the org's GA4 Google grant through ga4Service.revokeConnectionGrant
 * (which applies the shared-account rule: GA4 and Search Console use one
 * Google OAuth client, so Google revokes the whole user + app grant). Leaves
 * the row for the caller to delete. Never throws.
 * @returns {Promise<boolean>} true when nothing is left to revoke (revoked,
 *   no token, or another connection still uses the Google account)
 */
async function revokeGa4Grant(orgId) {
  const Ga4Connection = _model('Ga4Connection');
  if (!orgId || !Ga4Connection) return true;
  try {
    const conn = await Ga4Connection.findOne({ organizationId: orgId }).lean();
    if (!conn || !conn.refreshToken) return true;
    let ga4 = null;
    try {
      ga4 = require('./ga4Service');
    } catch (err) {
      console.error('[integrationsPurge] ga4Service could not be loaded:', err.message);
    }
    if (!ga4 || typeof ga4.revokeConnectionGrant !== 'function') {
      console.error(`[integrationsPurge] org ${orgId}: GA4 grant not revoked (ga4Service.revokeConnectionGrant missing)`);
      return false;
    }
    const result = await ga4.revokeConnectionGrant(orgId, conn);
    if (result && result.reason === 'shared') {
      console.log(`[integrationsPurge] org ${orgId}: GA4 Google grant kept, another connection uses the same Google account`);
    }
    return !(result && result.reason === 'error');
  } catch (err) {
    console.error(`[integrationsPurge] revoking the GA4 grant of org ${orgId} failed:`, err.message);
    return false;
  }
}

// ─── public API ───────────────────────────────────────────────────────────

/** A site was deleted: remove its GA4 / Bing links and IndexNow rows. Never throws. */
async function deleteSiteIntegrations(siteId, counts = {}) {
  const [id] = _ids([siteId]);
  if (!id) return counts;
  await _deleteRows(counts, SITE_MODELS, { siteId: id });
  return counts;
}

/**
 * Workspaces are being deleted: remove the integration rows of their sites.
 * Matches by workspaceId and, while the sites still exist, by siteId too.
 * A workspace MOVE passes keepPublish and keepAiVisits: those rows follow the
 * workspace to its new org. Never throws.
 */
async function deleteWorkspaceIntegrations(workspaceIds, counts = {}, { keepPublish = false, keepAiVisits = false } = {}) {
  const wsIds = _ids(workspaceIds);
  if (!wsIds.length) return counts;
  const Site = require('../models/Site');
  const siteIds = await _lookup(counts, 'siteLookup', async () =>
    (await Site.find({ workspaceId: { $in: wsIds } }).select('_id').lean()).map((s) => s._id));
  const or = [{ workspaceId: { $in: wsIds } }];
  if (siteIds.length) or.push({ siteId: { $in: siteIds } });
  await _deleteRows(counts, SITE_MODELS, { $or: or });
  await _deleteRows(counts, CLAIM_MODELS, { workspaceId: { $in: wsIds } });
  // A workspace MOVE keeps its Publish rows: they follow the workspace to the
  // new org (connectionService.moveWorkspaceRows). Only deletion purges them.
  if (!keepPublish) await _deleteRows(counts, PUBLISH_MODELS, { workspaceId: { $in: wsIds } });
  // AI Visits rows are the workspace's own first-party data: a move keeps them.
  if (!keepAiVisits) await _deleteAiVisits(counts, [{ workspaceId: { $in: wsIds } }], wsIds);
  return counts;
}

/**
 * Account or org deletion. Removes, for the org:
 *   - the GA4 and Bing site links (they use the org's own accounts, so links of
 *     a workspace that moved to another org go too),
 *   - the IndexNow config and log of the org's workspaces and sites (rows of a
 *     workspace that now belongs to another org stay with it), and the
 *     IndexNow send claims of the org's current workspaces,
 *   - the Publish jobs, records and connections of the org's workspaces (the
 *     same moved-workspace rule),
 *   - the AI Visits tracked sites of the org's workspaces with their day and
 *     page rows (the same moved-workspace rule),
 *   - the Ga4Connection (Google grant revoked first) and the BingConnection.
 * counts.ga4GrantRevoked is revokeGa4Grant's result. Never throws.
 */
async function deleteOrgIntegrations(orgId, counts = {}) {
  const [org] = _ids([orgId]);
  if (!org) return counts;
  const Workspace = require('../models/Workspace');
  const Site = require('../models/Site');

  const wsIds = await _lookup(counts, 'workspaceLookup', async () =>
    (await Workspace.find({ organizationId: org }).select('_id').lean()).map((w) => w._id));
  const sites = await _lookup(counts, 'siteLookup', async () => {
    const or = [{ organizationId: org }];
    if (wsIds.length) or.push({ workspaceId: { $in: wsIds } });
    return Site.find({ $or: or }).select('_id workspaceId').lean();
  });

  const ownRows = [{ organizationId: org }];
  if (wsIds.length) ownRows.push({ workspaceId: { $in: wsIds } });
  if (sites.length) ownRows.push({ siteId: { $in: sites.map((s) => s._id) } });
  await _deleteRows(counts, LINK_MODELS, { $or: ownRows });

  // IndexNow and Publish rows (and sites) still marked with this org whose
  // workspace now belongs to another org (moved) are that org's now: keep them.
  const movedAway = await _lookup(counts, 'movedLookup', async () => {
    const rowWs = [...sites.map((s) => s.workspaceId)];
    for (const name of [...INDEXNOW_MODELS, ...PUBLISH_MODELS, ...AI_VISIT_SITE_MODELS]) {
      const Model = _model(name);
      if (Model) rowWs.push(...(await Model.distinct('workspaceId', { organizationId: org })));
    }
    const ids = _ids(rowWs);
    if (!ids.length) return [];
    return (await Workspace.find({ _id: { $in: ids }, organizationId: { $nin: [null, org] } })
      .select('_id').lean()).map((w) => w._id);
  });
  const moved = new Set(movedAway.map(String));
  const ownSiteIds = sites.filter((s) => !moved.has(String(s.workspaceId))).map((s) => s._id);
  const indexNowRows = [
    movedAway.length ? { organizationId: org, workspaceId: { $nin: movedAway } } : { organizationId: org },
  ];
  if (wsIds.length) indexNowRows.push({ workspaceId: { $in: wsIds } });
  if (ownSiteIds.length) indexNowRows.push({ siteId: { $in: ownSiteIds } });
  await _deleteRows(counts, INDEXNOW_MODELS, { $or: indexNowRows });
  if (wsIds.length) await _deleteRows(counts, CLAIM_MODELS, { workspaceId: { $in: wsIds } });
  // Publish: the org's workspaces, plus rows still marked with the org whose
  // workspace did not move to another org.
  const publishRows = [
    movedAway.length ? { organizationId: org, workspaceId: { $nin: movedAway } } : { organizationId: org },
  ];
  if (wsIds.length) publishRows.push({ workspaceId: { $in: wsIds } });
  await _deleteRows(counts, PUBLISH_MODELS, { $or: publishRows });
  // AI Visits: the org's workspaces, plus tracked sites still marked with the
  // org whose workspace did not move to another org.
  const aiVisitSites = [
    movedAway.length ? { organizationId: org, workspaceId: { $nin: movedAway } } : { organizationId: org },
  ];
  if (wsIds.length) aiVisitSites.push({ workspaceId: { $in: wsIds } });
  await _deleteAiVisits(counts, aiVisitSites, wsIds);

  counts.ga4GrantRevoked = await revokeGa4Grant(org);
  await _deleteRows(counts, ['Ga4Connection', 'BingConnection'], { organizationId: org });
  _invalidateCaches(org);
  if (counts.errors) console.error(`[integrationsPurge] cleanup of org ${org} was incomplete:`, counts.errors);
  return counts;
}

module.exports = {
  deleteSiteIntegrations,
  deleteWorkspaceIntegrations,
  deleteOrgIntegrations,
  revokeGa4Grant,
};
