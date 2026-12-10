/**
 * GSC purge and deletion helpers (Sites fix pass 2026-12-10, SPEC decisions 5 and 19).
 *
 * Storage opt-out (persistData OFF, decision 5). The sites and the connection stay;
 * every stored GSC metric goes:
 *   purgeOrgGscData(orgId)              whole org
 *   purgeWorkspaceGscData(workspaceId)  one workspace
 * Both run every step even when one fails, then throw err.code 'GSC_PURGE_FAILED'
 * (err.counts attached) so the caller can report it and the user can retry.
 *
 * Deletion (account, org or workspace removed, decision 19). Rows are deleted, not
 * blanked, and the Google grant is revoked. These never throw: a deletion must not
 * stop half way because one collection failed (errors are logged and returned in
 * counts.errors, and a re-run finishes the rest).
 *   revokeOrgGrant(orgId)                  revoke the org's Google token (shared-account rule)
 *   deleteOrgGscData(orgId)                revoke, then delete connection, sites, period rows,
 *                                          Opportunity and ContentOutcome rows of the org
 *   deleteOrgSites(orgId)                  Site / GscPeriodStat rows still marked with the org;
 *                                          a workspace now in another org is re-homed, not deleted
 *   deleteWorkspaceGscData(workspaceIds)   delete sites, period rows, Opportunity and
 *                                          ContentOutcome rows of the workspaces
 *   cleanupOrphanGscData({ dryRun })       one-off: GSC rows whose org or workspace is gone
 *
 * Workspace move (N2): findMoveConflicts, moveWorkspaceSites, syncMovedSiteLocks.
 *
 * Call order for deletions: deleteOrgGscData BEFORE the org's workspaces are deleted,
 * because Opportunity and ContentOutcome rows are found through the workspace ids.
 */

const Workspace = require('../models/Workspace');
const Organization = require('../models/Organization');
const Site = require('../models/Site');
const GscPeriodStat = require('../models/GscPeriodStat');
const GscConnection = require('../models/GscConnection');
const Opportunity = require('../models/Opportunity');
const ContentOutcome = require('../models/ContentOutcome');
const Content = require('../models/Content');

// Loaded lazily: gscService pulls in googleapis, and tests stub its exports.
const gsc = () => require('./gscService');

const GSC_OPPORTUNITY_SOURCES = ['gsc_striking', 'gsc_decay'];

// ─── helpers ──────────────────────────────────────────────────────────────

/** Run one write; record its count, or the error, under `label` in counts. */
async function _step(counts, label, fn) {
  try {
    const res = await fn();
    const n = res?.deletedCount ?? res?.modifiedCount ?? 0;
    counts[label] = (counts[label] || 0) + n;
  } catch (err) {
    console.error(`[gscPurge] ${label} failed:`, err.message);
    counts.errors = counts.errors || {};
    counts.errors[label] = err.message;
  }
}

function _uniqIds(ids) {
  const seen = new Map();
  for (const id of ids) {
    if (id == null) continue;
    const key = String(id);
    if (!seen.has(key)) seen.set(key, id);
  }
  return [...seen.values()];
}

/** gscService helper `name` when it exists (BE-B adds some of them), else null. */
function _helper(name) {
  try {
    const fn = gsc()[name];
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

function _invalidateCache(orgId) {
  try {
    const fn = _helper('invalidateOrgCache');
    if (fn) fn(orgId);
  } catch { /* cache is best-effort */ }
}

function _isConnected(conn) {
  const fn = _helper('isConnected');
  if (fn) return !!fn(conn);
  return !!(conn && conn.refreshToken);
}

/** Decision 2 identity: lowercase scheme and host, keep the path and the
 *  trailing slash, lowercase `sc-domain:`. Uses gscService's version when present. */
function _normalizeProperty(id) {
  if (!id) return '';
  const fn = _helper('normalizePropertyId');
  if (fn) return fn(id);
  const raw = String(id).trim();
  if (/^sc-domain:/i.test(raw)) return raw.toLowerCase();
  const m = raw.match(/^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/i);
  return m ? m[1].toLowerCase() + m[2].toLowerCase() + m[3] : raw;
}

// Blanking stored GSC numbers is not an edit: Content.updatedAt is the article
// list's "last edited" and sort key (contentController writes metric-only
// updates the same way), so no purge write moves updatedAt.
const NO_TIMESTAMPS = { timestamps: false };

/** Blank the GSC fields of every row in these workspaces (opt-out purge). */
async function _blankWorkspaceRows(wsIds, counts) {
  if (!wsIds.length) return;
  const inWs = { workspaceId: { $in: wsIds } };
  await _step(counts, 'opportunitiesBlanked', () => Opportunity.updateMany(
    {
      ...inWs,
      source: { $in: GSC_OPPORTUNITY_SOURCES },
      $or: [
        { 'metrics.position': { $ne: null } },
        { 'metrics.impressions': { $ne: null } },
        { 'metrics.clicks': { $ne: null } },
        { 'metrics.opportunity': { $ne: null } },
        { 'metrics.potentialClicks': { $ne: null } },
      ],
    },
    {
      $set: {
        'metrics.position': null,
        'metrics.impressions': null,
        'metrics.clicks': null,
        'metrics.opportunity': null,
        'metrics.potentialClicks': null,
      },
    },
    NO_TIMESTAMPS,
  ));
  await _step(counts, 'contentOutcomesBlanked', () => ContentOutcome.updateMany(
    {
      ...inWs,
      $or: [{ gscPosition: { $ne: null } }, { gscClicks: { $ne: null } }, { gscImpressions: { $ne: null } }],
    },
    { $set: { gscPosition: null, gscClicks: null, gscImpressions: null } },
    NO_TIMESTAMPS,
  ));
  // The position a draft started from (striking-distance "moved from #12") is a
  // stored GSC metric too.
  await _step(counts, 'strikingSnapshotsBlanked', () => Content.updateMany(
    { ...inWs, 'strikingSnapshot.positionAtStart': { $ne: null } },
    { $set: { 'strikingSnapshot.positionAtStart': null } },
    NO_TIMESTAMPS,
  ));
}

function _throwIfFailed(counts, what) {
  if (!counts.errors) return counts;
  const err = new Error(`GSC purge failed for ${what}: ${Object.keys(counts.errors).join(', ')}`);
  err.code = 'GSC_PURGE_FAILED';
  err.counts = counts;
  throw err;
}

const SNAPSHOT_RESET = { snapshotStats: null, syncStatus: 'idle', syncError: null, syncErrorCode: null };

// ─── storage opt-out purge (decision 5) ───────────────────────────────────

/**
 * Remove every stored GSC metric of an org: Site.snapshotStats and sync error,
 * GscPeriodStat rows, Opportunity metrics (gsc_* sources), ContentOutcome GSC
 * fields and Content.strikingSnapshot.positionAtStart. Sites, the connection,
 * Opportunity lifecycle state and the content scores stay.
 * Scope: the org's current workspaces, plus workspaces of rows still marked
 * with the org that are gone or have no org. A workspace moved to another org
 * before the N2 fix is re-homed (as deleteOrgSites does) and never touched:
 * its rows belong to its new org.
 * Throws GSC_PURGE_FAILED after trying every step if any step failed.
 */
async function purgeOrgGscData(orgId) {
  const counts = {};
  if (!orgId) return counts;
  let wsIds = [];
  try {
    wsIds = (await Workspace.find({ organizationId: orgId }).select('_id').lean()).map((w) => w._id);
  } catch (err) {
    console.error('[gscPurge] lookup failed:', err.message);
    counts.errors = { lookup: err.message };
  }
  try {
    const { rowWsIds, movedAwayIds } = await _rehomeMovedAway(orgId, counts);
    const movedAway = new Set(movedAwayIds.map(String));
    wsIds = _uniqIds([...wsIds, ...rowWsIds.filter((id) => !movedAway.has(String(id)))]);
  } catch (err) {
    // Rows of unknown ownership are left for the retry; the org's own
    // workspaces are still purged below.
    console.error(`[gscPurge] finding moved-away sites of org ${orgId} failed:`, err.message);
    counts.errors = { ...(counts.errors || {}), rehome: err.message };
  }

  if (wsIds.length) {
    const inWs = { workspaceId: { $in: wsIds } };
    await _step(counts, 'sitesReset', () => Site.updateMany(inWs, { $set: SNAPSHOT_RESET }, NO_TIMESTAMPS));
    // organizationId is null on legacy period rows, so match by workspace and site.
    let siteIds = [];
    try {
      siteIds = (await Site.find(inWs).select('_id').lean()).map((s) => s._id);
    } catch (err) {
      counts.errors = { ...(counts.errors || {}), siteLookup: err.message };
    }
    const periodOr = [inWs];
    if (siteIds.length) periodOr.push({ siteId: { $in: siteIds } });
    await _step(counts, 'gscPeriodStats', () => GscPeriodStat.deleteMany({ $or: periodOr }));
    await _blankWorkspaceRows(wsIds, counts);
  }
  return _throwIfFailed(counts, `org ${orgId}`);
}

/** purgeOrgGscData for one workspace (its sites stay). */
async function purgeWorkspaceGscData(workspaceId) {
  const counts = {};
  if (!workspaceId) return counts;
  await _step(counts, 'sitesReset', () => Site.updateMany({ workspaceId }, { $set: SNAPSHOT_RESET }, NO_TIMESTAMPS));
  await _step(counts, 'gscPeriodStats', () => GscPeriodStat.deleteMany({ workspaceId }));
  await _blankWorkspaceRows([workspaceId], counts);
  return _throwIfFailed(counts, `workspace ${workspaceId}`);
}

// ─── deletion (decision 19) ───────────────────────────────────────────────

/**
 * Revoke the org's Google grant through gscService.revokeConnectionGrant, which
 * skips the Google call when another org's connection uses the same Google
 * account (decision 7). It leaves the GscConnection row alone: deletion paths
 * delete it right after. Never throws.
 * @returns {Promise<boolean>} true when nothing is left to revoke for this org
 *   (Google accepted the revoke, there was no token, or another org still uses
 *   the Google account); false when the revoke failed or could not run (logged).
 */
async function revokeOrgGrant(orgId) {
  if (!orgId) return false;
  try {
    const conn = await GscConnection.findOne({ organizationId: orgId })
      .select('_id refreshToken googleSub googleEmail').lean();
    if (!_isConnected(conn)) return true; // nothing to revoke
    const result = await gsc().revokeConnectionGrant(orgId, conn);
    if (result && result.reason === 'shared') {
      console.log(`[gscPurge] org ${orgId}: Google grant kept, another organization uses the same Google account`);
    }
    return !(result && result.reason === 'error');
  } catch (err) {
    console.error(`[gscPurge] revoking the Google grant of org ${orgId} failed:`, err.message);
    return false;
  } finally {
    _invalidateCache(orgId);
  }
}

/** Delete the GSC rows of workspaces that are being deleted. Never throws. */
async function deleteWorkspaceGscData(workspaceIds, counts = {}) {
  const wsIds = _uniqIds(Array.isArray(workspaceIds) ? workspaceIds : [workspaceIds]);
  if (!wsIds.length) return counts;
  const inWs = { workspaceId: { $in: wsIds } };
  await _step(counts, 'sites', () => Site.deleteMany(inWs));
  await _step(counts, 'gscPeriodStats', () => GscPeriodStat.deleteMany(inWs));
  await _step(counts, 'opportunities', () => Opportunity.deleteMany(inWs));
  await _step(counts, 'contentOutcomes', () => ContentOutcome.deleteMany(inWs));
  return counts;
}

/**
 * Account or org deletion: revoke the Google grant, then delete the
 * GscConnection, every Site and GscPeriodStat of the org, and the Opportunity
 * and ContentOutcome rows of its workspaces. Call it BEFORE the workspaces are
 * deleted. Never throws; counts.gscGrantRevoked is revokeOrgGrant's result.
 */
async function deleteOrgGscData(orgId, counts = {}) {
  if (!orgId) return counts;
  let wsIds = [];
  try {
    // Only the org's own workspaces: a workspace moved away before the N2 fix
    // may still hold one of this org's sites, but its Opportunity and
    // ContentOutcome rows belong to its new org and must survive.
    wsIds = (await Workspace.find({ organizationId: orgId }).select('_id').lean()).map((w) => w._id);
  } catch (err) {
    console.error(`[gscPurge] listing workspaces of org ${orgId} failed:`, err.message);
    counts.errors = { ...(counts.errors || {}), workspaces: err.message };
  }

  counts.gscGrantRevoked = await revokeOrgGrant(orgId);
  await _step(counts, 'gscConnections', () => GscConnection.deleteMany({ organizationId: orgId }));
  await deleteWorkspaceGscData(wsIds, counts);
  await deleteOrgSites(orgId, counts);
  if (counts.errors) console.error(`[gscPurge] GSC cleanup of org ${orgId} was incomplete:`, counts.errors);
  return counts;
}

/**
 * Delete the Site and GscPeriodStat rows that still carry orgId, except the
 * rows of a workspace that now belongs to another org (moved before the N2
 * fix). Those are re-homed to the workspace's org first (what moveWorkspace
 * does now), and kept as they are when the re-home cannot run (property
 * already added there, or an error), so cleanupOrphanGscData reports them.
 * Rows whose workspace is gone, has no org, or belongs to orgId are deleted.
 * When the lookup fails nothing is deleted by org id (counts.errors.rehome).
 * Never throws.
 */
async function deleteOrgSites(orgId, counts = {}) {
  if (!orgId) return counts;
  let keepWsIds = [];
  try {
    keepWsIds = (await _rehomeMovedAway(orgId, counts)).movedAwayIds;
  } catch (err) {
    console.error(`[gscPurge] finding moved-away sites of org ${orgId} failed:`, err.message);
    counts.errors = { ...(counts.errors || {}), rehome: err.message };
    return counts;
  }
  const filter = keepWsIds.length
    ? { organizationId: orgId, workspaceId: { $nin: keepWsIds } }
    : { organizationId: orgId };
  await _step(counts, 'sites', () => Site.deleteMany(filter));
  await _step(counts, 'gscPeriodStats', () => GscPeriodStat.deleteMany(filter));
  return counts;
}

/**
 * Workspaces that still hold Site or GscPeriodStat rows marked with orgId but
 * now belong to another org (moved before the N2 fix). Each one is re-homed to
 * its org first (what moveWorkspace does now); when the re-home cannot run
 * (property already added there, or an error) its rows stay as they are, so
 * cleanupOrphanGscData reports them. Either way those rows are no longer
 * orgId's to delete or blank. Throws when the lookup fails.
 * @returns {Promise<{ rowWsIds: Array, movedAwayIds: Array }>} every workspace
 *   holding rows marked with orgId, and the moved-away ones among them
 */
async function _rehomeMovedAway(orgId, counts) {
  const [siteWs, periodWs] = await Promise.all([
    Site.distinct('workspaceId', { organizationId: orgId }),
    GscPeriodStat.distinct('workspaceId', { organizationId: orgId }),
  ]);
  const rowWsIds = _uniqIds([...siteWs, ...periodWs]);
  const movedAway = rowWsIds.length
    ? await Workspace.find({ _id: { $in: rowWsIds }, organizationId: { $nin: [null, orgId] } })
      .select('_id organizationId').lean()
    : [];
  for (const ws of movedAway) {
    const status = await _rehomeWorkspaceSites({ workspaceId: ws._id, toOrgId: ws.organizationId });
    if (String(status).startsWith('moved')) {
      counts.workspacesRehomed = (counts.workspacesRehomed || 0) + 1;
    } else {
      counts.workspacesKept = (counts.workspacesKept || 0) + 1;
      console.warn(`[gscPurge] org ${orgId}: sites of workspace ${ws._id} (now in org ${ws.organizationId}) kept, re-home ${status}`);
    }
  }
  return { rowWsIds, movedAwayIds: movedAway.map((w) => w._id) };
}

/**
 * Workspaces whose sites still carry another org's id: moves made before the
 * N2 fix left the sites on the old org. [{ workspaceId, toOrgId, sites }]
 */
async function _misplacedWorkspaces() {
  return Site.aggregate([
    { $lookup: { from: Workspace.collection.name, localField: 'workspaceId', foreignField: '_id', as: 'ws' } },
    { $unwind: '$ws' },
    { $match: { 'ws.organizationId': { $ne: null }, $expr: { $ne: ['$organizationId', '$ws.organizationId'] } } },
    { $group: { _id: '$workspaceId', toOrgId: { $first: '$ws.organizationId' }, sites: { $sum: 1 } } },
  ]).then((rows) => rows.map((r) => ({ workspaceId: r._id, toOrgId: r.toOrgId, sites: r.sites })));
}

/** Finish an old move: what moveWorkspace now does, for one misplaced workspace. */
async function _rehomeWorkspaceSites({ workspaceId, toOrgId }) {
  const { withLock } = require('./orgLock');
  try {
    return await withLock(`sites-create:${toOrgId}`, async () => {
      if ((await findMoveConflicts(workspaceId, toOrgId)).length) return 'conflict';
      try {
        await moveWorkspaceSites(workspaceId, toOrgId);
      } catch (err) {
        if (err.code === 'SITE_EXISTS') return 'conflict';
        throw err;
      }
      const locks = await syncMovedSiteLocks(workspaceId, toOrgId);
      return locks.error ? 'moved, lock sync failed' : 'moved';
    });
  } catch (err) {
    console.error(`[gscPurge] re-homing the sites of workspace ${workspaceId} failed:`, err.message);
    return `failed: ${err.message}`;
  }
}

/**
 * One-off cleanup for rows left before this fix. Dry run by default.
 *   L1/L2: GSC connections, sites and period rows whose organization no longer
 *     exists (revoke + delete), and GSC rows of workspaces that no longer exist.
 *   N2: sites whose workspace was moved to another org before the fix move to
 *     that org and are locked unless its Google account can read them. A site
 *     whose property is already added in that org is left as is and reported
 *     (status 'conflict'): remove one of the two, then run this again.
 * The move runs first, so a site of a moved workspace is not deleted with its
 * old, deleted org.
 */
async function cleanupOrphanGscData({ dryRun = true } = {}) {
  const misplaced = await _misplacedWorkspaces();

  const [connOrgs, siteOrgs, periodOrgs] = await Promise.all([
    GscConnection.distinct('organizationId'),
    Site.distinct('organizationId'),
    GscPeriodStat.distinct('organizationId'),
  ]);
  const orgIds = _uniqIds([...connOrgs, ...siteOrgs, ...periodOrgs]);
  const liveOrgs = new Set(
    (await Organization.find({ _id: { $in: orgIds } }).select('_id').lean()).map((o) => String(o._id)),
  );
  const deadOrgIds = orgIds.filter((id) => !liveOrgs.has(String(id)));

  const [siteWs, periodWs, oppWs, outcomeWs] = await Promise.all([
    Site.distinct('workspaceId'),
    GscPeriodStat.distinct('workspaceId'),
    Opportunity.distinct('workspaceId'),
    ContentOutcome.distinct('workspaceId'),
  ]);
  const wsIds = _uniqIds([...siteWs, ...periodWs, ...oppWs, ...outcomeWs]);
  const liveWs = new Set(
    (await Workspace.find({ _id: { $in: wsIds } }).select('_id').lean()).map((w) => String(w._id)),
  );
  const deadWsIds = wsIds.filter((id) => !liveWs.has(String(id)));

  const report = {
    dryRun,
    deadOrgs: deadOrgIds.map(String),
    deadWorkspaces: deadWsIds.map(String),
    movedWorkspaces: misplaced.map((m) => ({
      workspaceId: String(m.workspaceId), toOrgId: String(m.toOrgId), sites: m.sites, status: 'pending',
    })),
    counts: {},
  };
  if (dryRun) return report;

  for (const [i, m] of misplaced.entries()) {
    report.movedWorkspaces[i].status = await _rehomeWorkspaceSites(m);
  }
  for (const orgId of deadOrgIds) {
    await deleteOrgGscData(orgId, report.counts);
  }
  await deleteWorkspaceGscData(deadWsIds, report.counts);
  return report;
}

// ─── workspace move (N2) ──────────────────────────────────────────────────

/**
 * Sites of the workspace whose GSC property is already added in the target org
 * (decision 2: one workspace per property per org, compared normalised). Empty
 * when the move is clean. A legacy unique-index clash is still caught by
 * moveWorkspaceSites (duplicate key -> SITE_EXISTS).
 */
async function findMoveConflicts(workspaceId, targetOrgId) {
  const moving = await Site.find({ workspaceId, gscPropertyId: { $type: 'string' } })
    .select('_id gscPropertyId').lean();
  if (!moving.length) return [];
  const existing = await Site.find({ organizationId: targetOrgId, workspaceId: { $ne: workspaceId } })
    .select('gscPropertyId').lean();
  const props = new Set(existing.map((s) => _normalizeProperty(s.gscPropertyId)).filter(Boolean));
  return moving.filter((s) => props.has(_normalizeProperty(s.gscPropertyId)));
}

/**
 * Point the workspace's sites and period rows at the target org. Sites move one
 * by one; a duplicate-key error rolls the moved ones back and throws
 * err.code 'SITE_EXISTS'. Run it under the target org's sites-create lock.
 */
async function moveWorkspaceSites(workspaceId, targetOrgId) {
  const sites = await Site.find({ workspaceId }).select('_id organizationId').lean();
  const moved = [];
  try {
    for (const s of sites) {
      await Site.updateOne({ _id: s._id }, { $set: { organizationId: targetOrgId } });
      moved.push(s);
    }
  } catch (err) {
    await Promise.all(moved.map((s) =>
      Site.updateOne({ _id: s._id }, { $set: { organizationId: s.organizationId } }).catch(() => {})));
    if (err && err.code === 11000) {
      const e = new Error('A site in this workspace is already added in the target organization.');
      e.code = 'SITE_EXISTS';
      throw e;
    }
    throw err;
  }
  const periods = await GscPeriodStat.updateMany({ workspaceId }, { $set: { organizationId: targetOrgId } });
  return { sites: moved.length, periodRows: periods?.modifiedCount || 0, previous: sites };
}

/** Undo moveWorkspaceSites (used when saving the workspace fails afterwards). */
async function restoreMovedSites(workspaceId, previous, sourceOrgId) {
  await Promise.all((previous || []).map((s) =>
    Site.updateOne({ _id: s._id }, { $set: { organizationId: s.organizationId } }).catch(() => {})));
  await GscPeriodStat.updateMany({ workspaceId }, { $set: { organizationId: sourceOrgId || null } }).catch(() => {});
}

/**
 * After a move: lock the workspace's sites whose property is not in the target
 * org's Google account and unlock the ones that are; lock them all when the
 * target org is not connected, needs a reconnect, or its property list cannot
 * be read. When the target org stores no GSC data (persistData OFF), purge what
 * the sites brought with them. Never throws.
 */
async function syncMovedSiteLocks(workspaceId, targetOrgId) {
  const result = { locked: 0, unlocked: 0, purged: false };
  try {
    const sites = await Site.find({ workspaceId }).select('_id gscPropertyId').lean();
    if (!sites.length) return result;

    const conn = await GscConnection.findOne({ organizationId: targetOrgId }).lean();
    let usable = null; // Set of normalised property ids, or null = lock all
    if (_isConnected(conn) && !conn.needsReconnect) {
      try {
        const props = await gsc().listProperties(targetOrgId);
        usable = new Set((props || [])
          .filter((p) => p && p.permissionLevel !== 'siteUnverifiedUser')
          .map((p) => _normalizeProperty(p.siteUrl))
          .filter(Boolean));
      } catch (err) {
        console.error(`[gscPurge] listing properties of org ${targetOrgId} after a move failed; locking moved sites:`, err.message);
      }
    }

    const toUnlock = [];
    const toLock = [];
    for (const s of sites) {
      if (usable && s.gscPropertyId && usable.has(_normalizeProperty(s.gscPropertyId))) toUnlock.push(s._id);
      else toLock.push(s._id);
    }
    if (toLock.length) {
      const r = await Site.updateMany({ _id: { $in: toLock } }, { $set: { locked: true } });
      result.locked = r?.modifiedCount || 0;
    }
    if (toUnlock.length) {
      const r = await Site.updateMany({ _id: { $in: toUnlock } }, { $set: { locked: false } });
      result.unlocked = r?.modifiedCount || 0;
    }

    if (conn && conn.persistData === false) {
      await purgeWorkspaceGscData(workspaceId);
      result.purged = true;
    }
  } catch (err) {
    console.error(`[gscPurge] syncing site locks after moving workspace ${workspaceId} failed:`, err.message);
    result.error = err.message;
  }
  return result;
}

module.exports = {
  purgeOrgGscData,
  purgeWorkspaceGscData,
  revokeOrgGrant,
  deleteOrgGscData,
  deleteOrgSites,
  deleteWorkspaceGscData,
  cleanupOrphanGscData,
  findMoveConflicts,
  moveWorkspaceSites,
  restoreMovedSites,
  syncMovedSiteLocks,
  GSC_OPPORTUNITY_SOURCES,
};
