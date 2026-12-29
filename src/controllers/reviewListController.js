'use strict';

/**
 * V8 "Review before publishing": the editor's check marks on the stored review
 * list (Content.reviewList.checks = { [itemId]: state }).
 *
 *   PUT /api/workspace/:workspaceNumber/content/:contentNumber/review-list/items/:itemId
 *   body { state: 'checked' | 'removed' | 'softened' | 'sourced' | null }
 *
 * null (or 'open') clears the mark. No model call and no credits: the route
 * sits with the content routes and has their gate (content:update, lock).
 * Responds { reviewList } (the stored list as the editor reads it, read back
 * after this write: other marks saved meanwhile are in it).
 */

const Content = require('../models/Content');
const { storedReviewList, REVIEW_ID_RE, REVIEW_CHECK_STATES } = require('../services/reviewList');

async function setItemCheck(req, res) {
  try {
    const itemId = String(req.params.itemId || '');
    if (!REVIEW_ID_RE.test(itemId)) return res.status(400).json({ error: 'Invalid itemId' });
    const body = req.body || {};
    const state = body.state === null || body.state === undefined || body.state === 'open' ? null : body.state;
    if (state !== null && !REVIEW_CHECK_STATES.has(state)) return res.status(400).json({ error: 'Invalid state' });

    const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, undefined, { versions: false });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    if (content.locked) {
      return res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    }
    const raw = content.reviewList;
    const list = storedReviewList(raw);
    if (!list || !list.items.some((i) => i.id === itemId)) {
      return res.status(404).json({ error: 'This item is not on the review list any more' });
    }

    const checks = { ...list.checks };
    if (state) checks[itemId] = state; else delete checks[itemId];

    // A list stored with ids takes a one-field write, so two quick marks never
    // undo each other; the filter skips a newer list that dropped the item. An
    // older list (stored before ids) is rewritten once with the ids, while it
    // is still the same list (its `at`). The answer is the stored list AFTER
    // the write, so it carries marks other requests saved meanwhile.
    const storedHasIds = Array.isArray(raw.items) && raw.items.some((i) => i && i.id === itemId);
    const after = { returnDocument: 'after', projection: { reviewList: 1 }, lean: true };
    let doc;
    if (storedHasIds) {
      const path = `reviewList.checks.${itemId}`;
      doc = await Content.findOneAndUpdate(
        { _id: content._id, 'reviewList.items.id': itemId },
        state ? { $set: { [path]: state } } : { $unset: { [path]: '' } },
        after,
      );
    } else {
      const filter = { _id: content._id };
      if (raw.at) filter['reviewList.at'] = raw.at;
      const next = { ...list, checks };
      delete next.at;
      doc = await Content.findOneAndUpdate(filter, { $set: { reviewList: { ...next, at: raw.at || new Date() } } }, after);
    }
    if (!doc) {
      return res.status(409).json({ error: 'The review list changed. Reload it and try again.' });
    }
    return res.json({ reviewList: storedReviewList(doc.reviewList) || { ...list, checks } });
  } catch (err) {
    console.error('[review-list] check mark failed:', err.message);
    return res.status(500).json({ error: 'Could not save the check' });
  }
}

module.exports = { setItemCheck };
