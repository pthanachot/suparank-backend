/**
 * Re-home the org-keyed side records of a workspace that changed org
 * (wl-fix LIFE-4, WSP-10, MEM-10, BRD-12).
 *
 * Several collections denormalize Workspace.organizationId. When a workspace
 * moves, those rows must follow it, or an org-level sweep of the OLD org
 * (erasure, account deletion, teardown) deletes the moved workspace's data.
 *
 *  - REHOME_MODELS rows (reports, sitemaps, AI Visits sites) get the
 *    workspace's current org.
 *  - WorkspaceMember grants: a grant of a user who is an active member of the
 *    new org is re-homed (they keep their workspace access). Any other grant
 *    is deleted (the old org's people never reach the new org).
 *  - ClientSubscription is NOT re-homed: it bills on the old org's Connect
 *    account. moveWorkspace cancels and detaches it (C5, D27) instead.
 *  - Cost ledgers stay with the org that paid.
 *
 * Used by workspaceController.moveWorkspace (one workspace) and by
 * scripts/migrateMovedWorkspaceRows.js (rows already stale in production).
 */

const mongoose = require('mongoose');
const WorkspaceMember = require('../models/WorkspaceMember');
const OrgMember = require('../models/OrgMember');

const REHOME_MODELS = [
  'Sitemap',
  'SitemapRunSnapshot',
  'ReportSnapshot',
  'ReportShare',
  'ReportDesign',
  'ReportAsset',
  'ReportSchedule',
  'ReportDelivery',
  'ReportEmailSuppression',
  // AI Visits (aiv/SPEC.md D13): tracked websites follow their workspace (their
  // day and page rows carry only workspaceId and siteId).
  'AiVisitSite',
  // AI Search Clusters (kc/SPEC.md D4): runs carry organizationId.
  'AiSearchClusterRun',
];

function modelFor(name) {
  if (mongoose.models[name]) return mongoose.models[name];
  try {
    return require(`../models/${name}`);
  } catch {
    return null;
  }
}

/**
 * Grants of `workspaceId` written by another org than `targetOrgId`: re-home
 * the ones whose user is an active member of the target org, delete the rest.
 * Returns { rehomed, removed } (counts of rows matched; nothing is written
 * when apply is false).
 */
async function rehomeGrants(workspaceId, targetOrgId, { apply = true } = {}) {
  const stale = await WorkspaceMember.find({ workspaceId, organizationId: { $ne: targetOrgId } })
    .select('_id userId')
    .lean();
  if (!stale || !stale.length) return { rehomed: 0, removed: 0 };
  const members = await OrgMember.find({
    organizationId: targetOrgId,
    userId: { $in: stale.map((r) => r.userId) },
    status: 'active',
  })
    .select('userId')
    .lean();
  const keep = new Set((members || []).map((m) => String(m.userId)));
  const keepIds = [];
  const dropIds = [];
  for (const row of stale) (keep.has(String(row.userId)) ? keepIds : dropIds).push(row._id);
  if (apply) {
    if (keepIds.length) {
      await WorkspaceMember.updateMany({ _id: { $in: keepIds } }, { $set: { organizationId: targetOrgId } });
    }
    if (dropIds.length) await WorkspaceMember.deleteMany({ _id: { $in: dropIds } });
  }
  return { rehomed: keepIds.length, removed: dropIds.length };
}

/** Set organizationId = targetOrgId on every REHOME_MODELS row of the workspace. */
async function rehomeRows(workspaceId, targetOrgId, { onError = null } = {}) {
  for (const name of REHOME_MODELS) {
    try {
      const Model = modelFor(name);
      if (Model) await Model.updateMany({ workspaceId }, { $set: { organizationId: targetOrgId } });
    } catch (err) {
      if (onError) onError(name, err);
      else throw err;
    }
  }
}

module.exports = { REHOME_MODELS, rehomeGrants, rehomeRows, modelFor };
