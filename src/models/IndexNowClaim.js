const mongoose = require('mongoose');

/**
 * A short-lived claim "this workspace is sending this URL of this host now"
 * for IndexNow's automatic triggers (ints/SPEC.md decision 10: the same URL
 * is not resent within 24 h by automatic triggers).
 *
 * The unique index on (workspaceId, host, urlHash) makes the claim atomic
 * across a publish and a sitemap crawl that run at the same moment, across
 * backend instances, and across several Sites of one workspace that share a
 * host (each would otherwise send with its own key). A claim lives 24 h
 * (TTL); a claim whose send IndexNow did not accept is deleted at once so the
 * URL can be sent again.
 *
 * Holds no URL text, only a short hash. Not purged with one site (a sibling
 * Site on the same host still relies on it); integrationsPurge removes it with
 * its workspace or org, and it expires on its own within a day.
 */
const CLAIM_TTL_SECONDS = 24 * 60 * 60;

const indexNowClaimSchema = new mongoose.Schema(
  {
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
    host: { type: String, required: true, maxlength: 253 },
    urlHash: { type: String, required: true, maxlength: 64 },
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', default: null },
    token: { type: String, default: null, maxlength: 64 },
    createdAt: { type: Date, required: true },
  },
  { timestamps: false }
);

indexNowClaimSchema.index({ workspaceId: 1, host: 1, urlHash: 1 }, { unique: true });
indexNowClaimSchema.index({ createdAt: 1 }, { expireAfterSeconds: CLAIM_TTL_SECONDS });

module.exports = mongoose.models.IndexNowClaim || mongoose.model('IndexNowClaim', indexNowClaimSchema);
module.exports.CLAIM_TTL_SECONDS = CLAIM_TTL_SECONDS;
