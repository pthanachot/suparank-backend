/**
 * Migration: re-home rows of workspaces that moved to another org before
 * moveWorkspace did it (wl-fix LIFE-4, WSP-10, MEM-10).
 *
 * Report, sitemap and grant rows carry a denormalized organizationId. Before
 * this pass a move left them on the OLD org, so an erasure or account deletion
 * of that org deleted the moved workspace's report history, share links,
 * schedules, unsubscribes, sitemaps and grants. This script finds every row
 * whose organizationId differs from its workspace's current org and:
 *
 *  - report and sitemap rows (services/workspaceRehome REHOME_MODELS): set to
 *    the workspace's current org. Report images the former org still uses
 *    (BE-11, workspaceRehome.assetIdsKeptByFormerOrgs) keep its id, as
 *    moveWorkspace leaves them;
 *  - WorkspaceMember grants: re-homed when the user is an active member of the
 *    workspace's current org, else deleted (moveWorkspace does the same);
 *  - ClientSubscription rows are only REPORTED: they bill on the old org's
 *    Connect account and must be canceled or detached by a person.
 *
 * Rows of deleted workspaces and of org-less workspaces are left alone.
 * Dry run by default. Idempotent.
 *
 * Usage:
 *   node src/scripts/migrateMovedWorkspaceRows.js           # dry run, report only
 *   node src/scripts/migrateMovedWorkspaceRows.js --apply   # write
 */

const Workspace = require('../models/Workspace');
const WorkspaceMember = require('../models/WorkspaceMember');
const { REHOME_MODELS, rehomeGrants, modelFor, assetIdsKeptByFormerOrgs } = require('../services/workspaceRehome');

/** Rows of `Model` whose organizationId differs from their workspace's current org. */
async function staleRows(Model, extraMatch = {}) {
  return Model.aggregate([
    { $match: { workspaceId: { $ne: null }, ...extraMatch } },
    {
      $lookup: {
        from: Workspace.collection.name,
        localField: 'workspaceId',
        foreignField: '_id',
        as: 'ws',
      },
    },
    { $unwind: '$ws' },
    {
      $match: {
        $expr: {
          $and: [
            { $ne: [{ $ifNull: ['$ws.organizationId', null] }, null] },
            { $ne: ['$organizationId', '$ws.organizationId'] },
          ],
        },
      },
    },
    { $project: { _id: 1, workspaceId: 1, organizationId: 1, assetId: 1, target: '$ws.organizationId' } },
  ]);
}

async function migrateMovedWorkspaceRows({ apply = false, log = console.log } = {}) {
  const counts = { rehomed: 0, grantsRehomed: 0, grantsRemoved: 0, clientSubs: 0, assetsKept: 0 };
  const byModel = {};
  const rows = [];

  for (const name of REHOME_MODELS) {
    const Model = modelFor(name);
    if (!Model) continue;
    const stale = await staleRows(Model);
    byModel[name] = stale.length;
    if (!stale.length) continue;
    // Group by target org so each workspace is one write per model.
    const groups = new Map();
    for (const r of stale) {
      const key = `${r.workspaceId}:${r.target}`;
      if (!groups.has(key)) groups.set(key, { workspaceId: r.workspaceId, target: r.target, ids: [] });
      groups.get(key).ids.push(r._id);
      if (name === 'ReportAsset') groups.get(key).assetIds = [...(groups.get(key).assetIds || []), r.assetId];
    }
    for (const g of groups.values()) {
      if (name === 'ReportAsset') {
        // BE-11: images the former org still uses keep its id, exactly as
        // moveWorkspace does (workspaceRehome.rehomeRows). If that check
        // fails, none of this workspace's images move (the safe side).
        let kept;
        try {
          kept = new Set((await assetIdsKeptByFormerOrgs(g.workspaceId, g.target)).map(String));
        } catch (err) {
          rows.push({ model: name, workspaceId: String(g.workspaceId), target: String(g.target), skipped: g.ids.length, reason: 'former-org check failed' });
          counts.assetsKept = (counts.assetsKept || 0) + g.ids.length;
          continue;
        }
        const ids = g.ids.filter((_, i) => !kept.has(String(g.assetIds[i])));
        const keptCount = g.ids.length - ids.length;
        if (keptCount) counts.assetsKept = (counts.assetsKept || 0) + keptCount;
        g.ids = ids;
        if (!ids.length) {
          rows.push({ model: name, workspaceId: String(g.workspaceId), target: String(g.target), count: 0, keptForFormerOrg: keptCount });
          continue;
        }
        if (keptCount) g.keptForFormerOrg = keptCount;
      }
      rows.push({ model: name, workspaceId: String(g.workspaceId), target: String(g.target), count: g.ids.length, ...(g.keptForFormerOrg ? { keptForFormerOrg: g.keptForFormerOrg } : {}) });
      counts.rehomed += g.ids.length;
      if (apply) {
        await Model.updateMany({ _id: { $in: g.ids } }, { $set: { organizationId: g.target } });
      }
    }
  }

  const staleGrants = await staleRows(WorkspaceMember);
  byModel.WorkspaceMember = staleGrants.length;
  const grantWorkspaces = new Map();
  for (const g of staleGrants) grantWorkspaces.set(String(g.workspaceId), g);
  for (const g of grantWorkspaces.values()) {
    const out = await rehomeGrants(g.workspaceId, g.target, { apply });
    counts.grantsRehomed += out.rehomed;
    counts.grantsRemoved += out.removed;
    rows.push({ model: 'WorkspaceMember', workspaceId: String(g.workspaceId), target: String(g.target), rehomed: out.rehomed, removed: out.removed });
  }

  const ClientSubscription = modelFor('ClientSubscription');
  if (ClientSubscription) {
    // Only subs Stripe may still charge. Detached and ended rows keep the org
    // that billed them on purpose (history).
    const subs = await staleRows(ClientSubscription, {
      status: { $in: ['active', 'trialing', 'past_due', 'incomplete', 'paused', 'unpaid'] },
    });
    counts.clientSubs = subs.length;
    for (const s of subs) {
      rows.push({ model: 'ClientSubscription', id: String(s._id), workspaceId: String(s.workspaceId), billedOrg: String(s.organizationId), currentOrg: String(s.target), action: 'review by hand' });
    }
  }

  log(`\nRows of moved workspaces${apply ? '' : ' (DRY RUN, no writes)'}`);
  for (const r of rows) log(`  ${JSON.stringify(r)}`);
  log(`Per model: ${JSON.stringify(byModel)}`);
  log(`Re-homed rows: ${counts.rehomed}, grants re-homed: ${counts.grantsRehomed}, grants removed: ${counts.grantsRemoved}, client subscriptions to review: ${counts.clientSubs}`);
  return { rows, counts, byModel };
}

module.exports = { migrateMovedWorkspaceRows };

if (require.main === module) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../config/database');
  const apply = process.argv.includes('--apply');
  (async () => {
    try {
      await connectDB();
      await migrateMovedWorkspaceRows({ apply });
    } catch (err) {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    } finally {
      await mongoose.connection.close();
    }
  })();
}
