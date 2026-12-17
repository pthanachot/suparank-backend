const crypto = require('crypto');
const mongoose = require('mongoose');

/**
 * Public share link (Phase 14; crq design links).
 *
 * The shared URL carries the RAW token; only its SHA-256 hash is stored
 * (mirrors Invite.js). Expired shares are auto-removed by the TTL index.
 *
 * Two kinds (crq, C1):
 *  - 'period' (old rows have no kind: read missing as 'period'): one
 *    ReportSnapshot. The classic per-month link and the monthly email's
 *    link. rotateShare / revokeShares / findSharedReportIds and the email's
 *    _ensureShareLink only ever touch these (kind != 'design').
 *  - 'design': one stable link per Report Builder design. It shows the
 *    design's PUBLISHED state (layout, month, note), so no reportId. Its
 *    raw token is kept sealed (tokenEnc) so the owner can copy it again;
 *    it may carry a password and a validity end (validUntil). Turning it
 *    off is soft (revokedAt), so the owner can undo it.
 *
 * Validity: a row is usable while expiresAt is in the future (the TTL
 * field), revokedAt is null and validUntil (when set) is in the future.
 * For design links expiresAt = validUntil + 30 days (2100-01-01 when the
 * link never expires) and, once revoked, revokedAt + 30 days: an expired or
 * turned-off link still resolves to a branded "expired / turned off" page
 * for 30 days before the TTL index removes it.
 *
 * `internal: true` rows are short-lived (~15 min) tokens minted by
 * reportPdfService so headless Chrome can load the public report page.
 * They are excluded from user-facing "is this report shared?" queries and
 * from revocation, and are deleted right after the PDF renders.
 *
 * `designId` (Report Builder) binds the link to one ReportDesign, so the
 * public page and the PDF render that layout. The id never leaves the
 * server: the public payload carries only the design's { doc }.
 */
const reportShareSchema = new mongoose.Schema(
  {
    kind: {
      type: String,
      enum: ['period', 'design'],
      default: 'period',
    },
    reportId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ReportSnapshot',
      // A design link shows the design's published month: no snapshot id.
      required: function () {
        return this.kind !== 'design';
      },
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    // crq: the raw token sealed with reportEmailService.sealSecret (design
    // links), so the owner can copy the link again. Revealed only when it
    // opens AND hashes to tokenHash. null = not revealable.
    tokenEnc: { type: String, default: null },
    // crq: bcrypt hash of the link's password, or null (no password).
    passwordHash: { type: String, default: null },
    // crq: when the link stops working (null = never). The TTL field
    // (expiresAt) runs 30 days longer for design links, see above.
    validUntil: { type: Date, default: null },
    // crq: soft revoke (design links). The owner can restore it (Undo).
    revokedAt: { type: Date, default: null },
    expiresAt: {
      type: Date,
      required: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    internal: { type: Boolean, default: false },
    // Report Builder: the design (layout) this link renders. null = the
    // classic layout. resolvePublicReport loads it only from the share's own
    // workspace; a design deleted later answers 410 report_deleted (crq H3).
    designId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ReportDesign',
      default: null,
    },
    // crq wave 2 (H3/UX1): what a monthly email showed, frozen on its PERIOD
    // link when the email goes out: { doc (the public doc of the design
    // sent, null for the classic layout), note (the note sent), at }. The
    // public page and the public PDF then show this, never later edits of
    // the design or the note. Kept once anybody may have the email (a resend
    // shows what the first send showed). Absent on older rows, design links
    // and the signed-in editor's PDF rows: those show the live state.
    frozen: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true }
);

// Auto-delete once expired
reportShareSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

reportShareSchema.statics.hashToken = function (rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
};

/**
 * The row behind a raw token while it is still kept (TTL window), whatever
 * its state: live, revoked or past validUntil. Callers classify it with
 * linkState (the public page shows a branded page for the last two).
 */
reportShareSchema.statics.findByToken = function (rawToken) {
  return this.findOne({
    tokenHash: this.hashToken(rawToken),
    expiresAt: { $gt: new Date() },
  });
};

/** The row behind a raw token only when it is usable now (not revoked, not past validUntil). */
reportShareSchema.statics.findValidByToken = function (rawToken) {
  const now = new Date();
  return this.findOne({
    tokenHash: this.hashToken(rawToken),
    expiresAt: { $gt: now },
    // null also matches a missing field (rows made before crq).
    revokedAt: null,
    $or: [{ validUntil: null }, { validUntil: { $gt: now } }],
  });
};

/** 'live' | 'revoked' | 'expired' for a row (document or lean). */
reportShareSchema.statics.linkState = function (share, now = new Date()) {
  if (!share) return 'expired';
  if (share.revokedAt) return 'revoked';
  if (share.validUntil && new Date(share.validUntil).getTime() <= now.getTime()) return 'expired';
  if (share.expiresAt && new Date(share.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'live';
};

/** 'design' or 'period' (old rows have no kind). */
reportShareSchema.statics.kindOf = function (share) {
  return share && share.kind === 'design' ? 'design' : 'period';
};

module.exports = mongoose.model('ReportShare', reportShareSchema);
