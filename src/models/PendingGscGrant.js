const mongoose = require('mongoose');

/**
 * S13 (white-label connect): a Google grant exchanged on the platform host
 * (POST /api/gsc/hop) and waiting to be claimed on the tenant host
 * (GET /api/gsc/callback?ticket=...). The authorization code never travels
 * to a tenant URL; only this single-use ticket does, and claiming it needs
 * the same user's session, the nonce cookie of the browser that started the
 * flow, and org-wide manager rights.
 *
 * Tokens are stored encrypted (GscConnection.encrypt of the JSON). A ticket
 * can be claimed for 10 minutes (expiresAt). Unclaimed rows are discarded by
 * sitesController.discardExpiredPendingGrants (cron in index.js), which
 * revokes the grant unless another connection shares the Google account. The
 * TTL index is only a backstop one day later, since a TTL delete cannot
 * revoke anything.
 */
const pendingGscGrantSchema = new mongoose.Schema(
  {
    // 32 random bytes, hex.
    ticket: { type: String, required: true, unique: true },
    // The verified OAuth state payload (orgId, workspaceNumber, userId, nonce, exp, returnOrigin).
    statePayload: { type: mongoose.Schema.Types.Mixed, required: true },
    tokens: { type: String, required: true },
    googleEmail: { type: String, default: null },
    googleSub: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

pendingGscGrantSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

const PendingGscGrant = mongoose.model('PendingGscGrant', pendingGscGrantSchema);
PendingGscGrant.init().catch((err) => {
  console.error('[PendingGscGrant] index build failed:', err && err.message);
});

module.exports = PendingGscGrant;
