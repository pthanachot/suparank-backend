const crypto = require('crypto');
const mongoose = require('mongoose');

/**
 * The client link of a dashboard (/r/live/<token>). One live link per
 * dashboard; the partial unique index below keeps that true when two people
 * press Share at once.
 *
 * The URL carries the RAW token. Stored are its SHA-256 hash and a sealed
 * copy (tokenEnc), so the owner can copy the link again. The link shows the
 * dashboard's published state.
 *
 * Validity: revokedAt is null and validUntil (when set) is in the future.
 * `expiresAt` is the TTL field and runs 30 days longer, so a link that was
 * turned off or ended still answers a branded page for a while, and one that
 * was turned off can be turned on again (Undo).
 *
 * `views` and `lastViewAt` are all we keep about visitors: no address, no
 * browser, no cookie.
 */
const NEVER_EXPIRES_AT = new Date(Date.UTC(2100, 0, 1));

const dashboardShareSchema = new mongoose.Schema(
  {
    dashboardId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ClientDashboard',
      required: true,
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    tokenHash: { type: String, required: true, unique: true },
    tokenEnc: { type: String, default: null },
    passwordHash: { type: String, default: null },
    // When the link stops working. null = never.
    validUntil: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    // A link that was replaced by a new one never comes back.
    replaced: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true },
    views: { type: Number, default: 0 },
    lastViewAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

dashboardShareSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
dashboardShareSchema.index(
  { dashboardId: 1, revokedAt: 1 },
  { name: 'one_active_link', unique: true, partialFilterExpression: { revokedAt: null } }
);

dashboardShareSchema.statics.NEVER_EXPIRES_AT = NEVER_EXPIRES_AT;

dashboardShareSchema.statics.hashToken = function (rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
};

/** The row behind a raw token while it is kept, whatever its state (linkState says which). */
dashboardShareSchema.statics.findByToken = function (rawToken) {
  return this.findOne({ tokenHash: this.hashToken(rawToken), expiresAt: { $gt: new Date() } });
};

/** 'live' | 'revoked' | 'expired' */
dashboardShareSchema.statics.linkState = function (share, now = new Date()) {
  if (!share) return 'expired';
  if (share.revokedAt) return 'revoked';
  if (share.validUntil && new Date(share.validUntil).getTime() <= now.getTime()) return 'expired';
  if (share.expiresAt && new Date(share.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'live';
};

module.exports = mongoose.model('DashboardShare', dashboardShareSchema);
