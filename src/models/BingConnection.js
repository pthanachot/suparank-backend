const mongoose = require('mongoose');

/**
 * Bing Webmaster Tools connection: one row per organization (SPEC decision 3
 * and "Research-driven updates", Bing auth).
 *
 * Two ways to connect (authType):
 *   'oauth'  (primary when BING_CLIENT_ID / BING_CLIENT_SECRET are set): a
 *            Microsoft OAuth 2.0 grant, scope webmaster.manage. accessToken and
 *            refreshToken are stored ENCRYPTED; the access token lasts about
 *            an hour and is refreshed by bingService.
 *   'apikey' (fallback, and rows saved before OAuth existed): the agency pastes
 *            a Bing Webmaster API key (Settings, API access), stored ENCRYPTED.
 * Both use the AES-256-GCM helpers of the Google Search Console tokens
 * (GscConnection.encrypt / decrypt); no secret is ever sent to any client.
 * keyHint (the last 4 characters of a key) lets a manager tell which key is
 * saved; microsoftAccount labels the Microsoft account when Bing tells us
 * (its token answer usually does not, so it is often null).
 *
 * "Connected" means the row exists AND has the credential of its authType.
 * Switching between the two replaces the stored credential only after the new
 * one answered GetUserSites. Disconnect deletes the row. needsReconnect is set
 * when Bing refuses the stored key or grant, and cleared by a successful save.
 */
const bingConnectionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
    },
    authType: { type: String, enum: ['apikey', 'oauth'], default: 'apikey' },
    // iv:tag:ciphertext (GscConnection.encrypt). Never returned by any route.
    apiKey: { type: String, default: null },
    keyHint: { type: String, default: null, maxlength: 8 },
    // OAuth (encrypted like apiKey). Never returned by any route.
    accessToken: { type: String, default: null },
    refreshToken: { type: String, default: null },
    tokenExpiresAt: { type: Date, default: null },
    scope: { type: String, default: null },
    microsoftAccount: { type: String, default: null, maxlength: 254 },
    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    connectedAt: { type: Date, default: null },
    lastValidatedAt: { type: Date, default: null },
    // Sites in the Bing account when the credential was last checked (status card).
    sitesCount: { type: Number, default: 0 },
    needsReconnect: { type: Boolean, default: false },
    needsReconnectAt: { type: Date, default: null },
    needsReconnectReason: { type: String, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.models.BingConnection || mongoose.model('BingConnection', bingConnectionSchema);
