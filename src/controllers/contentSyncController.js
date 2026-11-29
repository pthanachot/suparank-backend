/**
 * QA R9 item 6: GET /api/workspace/:wn/content/:cn/sync?rev=&writer=&seen=
 * (contract in services/contentSync). Polled by every visible editor tab,
 * so it is lean: one indexed projected read, plus the body read only when the
 * caller is behind. Gated on content:read (viewers and clients too), exempt
 * from the global limiter with its own per-user one (routes/workspaceRoutes).
 */
const Content = require('../models/Content');
const aiRunLock = require('../services/aiRunLock');
// The body is the one GET returns (toClientContent migrates old image URLs).
const { toClientContent } = require('./contentController');
const {
  HEAD_PROJECTION, BODY_PROJECTION, syncPollMs, parseRev, needsBody, buildSyncState,
} = require('../services/contentSync');

const LOCKED_BODY = Object.freeze({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });

async function getSyncState(req, res) {
  try {
    res.set('Cache-Control', 'no-store');
    const pollMs = syncPollMs();
    if (pollMs === 0) return res.json({ disabled: true, pollMs: 0 });

    const rev = parseRev(req.query?.rev);
    const seen = parseRev(req.query?.seen);
    const writerId = aiRunLock.parseWriterId(req.query?.writer);
    const userId = String(req.user?.userId || '');
    const filter = { workspaceId: req.workspace._id, contentNumber: Number(req.params.contentNumber) };

    const head = await Content.findOne(filter, HEAD_PROJECTION, { lean: true });
    if (!head) return res.status(404).json({ error: 'Content not found' });
    if (head.locked) return res.status(403).json(LOCKED_BODY);
    if (!needsBody(rev, seen, Number(head.revision) || 0)) {
      return res.json(buildSyncState(head, { writerId, userId, pollMs }));
    }

    // Hydrated, then made plain: the same shape GET builds its answer from,
    // so the editor's body key for an unchanged body is the same.
    const doc = await Content.findOne(filter, BODY_PROJECTION);
    if (!doc) return res.status(404).json({ error: 'Content not found' });
    const row = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    if (row.locked) return res.status(403).json(LOCKED_BODY);
    return res.json(buildSyncState(row, { writerId, userId, pollMs, includeBody: true, toClient: toClientContent }));
  } catch (err) {
    console.error('getSyncState error:', err.message);
    return res.status(500).json({ error: 'Failed to read the article state' });
  }
}

module.exports = { getSyncState };
