'use strict';

/**
 * QA R9 item 2 (owner decision, reverses AI Search audit D8): the AI Search
 * score is saved like `score`. content.citabilitySnapshot now holds the
 * CURRENT score (any PUT may carry it), and the copy taken when the article
 * was marked done moves to content.citabilityAtDone, the only field the admin
 * adoption report (contentChoicesService.getAdoption) reads.
 *
 * Rules (contract, PUT /api/workspace/:wn/content/:cn):
 *   - citabilitySnapshot present on any PUT: stored through
 *     citabilitySnapshotFrom (score recomputed, server time). null or an
 *     invalid value clears it. Absent leaves it alone.
 *   - a REAL draft to done transition: citabilityAtDone = the snapshot this
 *     PUT carries, else the stored live snapshot when it has a time, else
 *     the empty snapshot.
 *   - a REAL done to draft transition: citabilityAtDone is cleared. The live
 *     snapshot stays.
 */

const EMPTY_SNAPSHOT = Object.freeze({ score: null, covered: null, total: null, at: null });

/**
 * The $set fields for one PUT. `sent` is the snapshot this PUT stores (the
 * citabilitySnapshotFrom result) or undefined when it carries none. `stored`
 * is the row's status and live snapshot before the write.
 */
function citabilityUpdates({ nextStatus, stored, sent }) {
  const out = {};
  if (sent !== undefined) out.citabilitySnapshot = sent;
  const storedStatus = stored ? stored.status : undefined;
  if (nextStatus === 'done' && storedStatus !== 'done') {
    const live = stored && stored.citabilitySnapshot;
    out.citabilityAtDone = sent !== undefined
      ? { ...sent }
      : (live && live.at ? { score: live.score ?? null, covered: live.covered ?? null, total: live.total ?? null, at: live.at } : { ...EMPTY_SNAPSHOT });
  } else if (nextStatus === 'draft' && storedStatus === 'done') {
    out.citabilityAtDone = { ...EMPTY_SNAPSHOT };
  }
  return out;
}

/**
 * Boot backfill: every done article that has never had citabilityAtDone gets
 * its snapshot copied in (that snapshot was written at the done transition
 * under D8). Idempotent: a row that has the field, even empty, is skipped.
 * Runs before an editor can send live snapshots (backend deploys first), so
 * no live value is copied in as a done-time one. Does not move updatedAt.
 * Resolves the number of rows written.
 */
async function migrateCitabilityAtDone(Content = require('../models/Content')) {
  const r = await Content.updateMany(
    { status: 'done', citabilityAtDone: { $exists: false } },
    [{ $set: { citabilityAtDone: { $ifNull: ['$citabilitySnapshot', { $literal: { ...EMPTY_SNAPSHOT } }] } } }],
    { timestamps: false },
  );
  return (r && (r.modifiedCount ?? r.nModified)) || 0;
}

module.exports = { citabilityUpdates, migrateCitabilityAtDone, EMPTY_SNAPSHOT };
