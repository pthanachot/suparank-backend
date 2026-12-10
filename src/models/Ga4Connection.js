const mongoose = require('mongoose');
const GscConnection = require('./GscConnection');

/**
 * Google Analytics 4 grant of one organization (SPEC decision 2).
 *
 * GA4 uses the same Google OAuth client as Search Console but its own grant,
 * so the Google account may differ from the GSC one. Tokens are encrypted
 * with the GSC helpers (AES-256-GCM, GSC_TOKEN_ENCRYPTION_KEY).
 *
 * "Connected" means the row exists AND has a refreshToken. Disconnect deletes
 * the row (GA4 keeps no preference that must outlive it). needsReconnect is
 * set when Google refuses the grant (invalid_grant, or a 401 whose refresh
 * then fails) and cleared by a successful connect.
 */
const ga4ConnectionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
    },
    googleEmail: { type: String, default: null },
    // Google account id (id_token 'sub'): the shared-account revoke rule.
    googleSub: { type: String, default: null },
    accessToken: { type: String, default: null },
    refreshToken: { type: String, default: null },
    tokenExpiresAt: { type: Date, default: null },
    scopes: { type: [String], default: [] },
    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    connectedAt: { type: Date, default: null },
    lastRefreshedAt: { type: Date, default: null },
    needsReconnect: { type: Boolean, default: false },
    needsReconnectAt: { type: Date, default: null },
    needsReconnectReason: { type: String, default: null },
  },
  { timestamps: true }
);

ga4ConnectionSchema.index({ googleSub: 1 });

module.exports = mongoose.model('Ga4Connection', ga4ConnectionSchema);
module.exports.encrypt = GscConnection.encrypt;
module.exports.decrypt = GscConnection.decrypt;
