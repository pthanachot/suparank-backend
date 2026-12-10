const mongoose = require('mongoose');

/**
 * IndexNow set-up of one Site (ints/SPEC.md decisions 5 and 10). One row per
 * Site, in its own collection so the Site schema does not change.
 *
 *  - host: the host the key file lives on and the only host whose URLs are
 *    submitted with this key (lower case, no port). The site's own host, or
 *    its www / non-www twin when the owner picked that at set-up.
 *  - key: the IndexNow key (32 hex characters), stored ENCRYPTED with the
 *    GscConnection helpers (iv:tag:ciphertext). Read it through
 *    indexNowService.readKey(); only sites:manage ever gets it back.
 *  - keyLocation: https://<host>/<key>.txt (sent with every submission).
 *  - verifiedAt: set when our server read the key file and its text matched;
 *    cleared only on clear proof: a later check finds no file (404 / 410) or
 *    other text, or IndexNow rejects the key (403). A timeout, network or
 *    DNS error, or a 5xx keeps it (lastCheck* records the failure).
 *  - autoSubmit: opt-in automatic triggers (published article URL, sitemap
 *    crawler changes). Turning one ON needs a verified key.
 *  - daily: the per-site, per-UTC-day URL counter (10,000 cap), reserved
 *    atomically before each request and given back for any batch IndexNow
 *    did not accept, so it counts accepted URLs only. A new config (set up
 *    again after a removal) starts from today's accepted URLs in the
 *    submission log, so removing and re-adding does not reset the cap.
 *  - lastCheck*: the last key-file check (ok, code, plain sentence).
 *
 * Deleted with the site, workspace or org (services/integrationsPurge.js).
 */
const indexNowConfigSchema = new mongoose.Schema(
  {
    siteId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Site',
      required: true,
      unique: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    host: { type: String, required: true, lowercase: true, trim: true, maxlength: 253 },
    key: { type: String, required: true, maxlength: 512 },
    keyLocation: { type: String, required: true, maxlength: 2048 },
    verifiedAt: { type: Date, default: null },
    lastCheckAt: { type: Date, default: null },
    lastCheckOk: { type: Boolean, default: null },
    lastCheckCode: { type: String, default: null, maxlength: 64 },
    lastCheckError: { type: String, default: null, maxlength: 500 },
    autoSubmit: {
      published: { type: Boolean, default: false },
      sitemap: { type: Boolean, default: false },
    },
    daily: {
      day: { type: String, default: null }, // 'YYYY-MM-DD' (UTC)
      count: { type: Number, default: 0 },
    },
    // IndexNow answered 429: no request for this site before this time
    // (at least 10 minutes, IndexNow FAQ).
    pausedUntil: { type: Date, default: null },
    // URLs from automatic triggers that arrived during the pause (capped at
    // 1,000, de-duplicated by url + trigger). Sent by the next send after
    // pausedUntil, or by a timer set for pausedUntil.
    pending: {
      type: [{
        _id: false,
        url: { type: String, maxlength: 2048 },
        trigger: { type: String, enum: ['published', 'sitemap'] },
      }],
      default: [],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// Automatic triggers look a workspace's configs up by host.
indexNowConfigSchema.index({ workspaceId: 1, host: 1 });

module.exports = mongoose.models.IndexNowConfig || mongoose.model('IndexNowConfig', indexNowConfigSchema);
