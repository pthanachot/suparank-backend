const mongoose = require('mongoose');

/**
 * AI Visits: one tracked website (aiv/SPEC.md section 4).
 *
 * A tracked site is NOT a Site row: a Site needs a Google Search Console
 * property, while AI Visits only needs a host name. One row per
 * (workspace, host).
 *
 *  - host: the bare host name we count for (lower case, no port, no "www.").
 *    The browser beacon accepts the host itself, any subdomain of it, and
 *    the extraHosts list (staging or other domains of the same site).
 *  - publicKey: "aiv_pk_..." for the visitor tag. Public by design (it sits
 *    in the page HTML), so it only allows AI referral beacons from the site's
 *    own hosts.
 *  - secretHash / secretSealed / secretHint: the server key "aiv_sk_..." used
 *    by server trackers (WordPress plugin, Cloudflare Worker, middleware).
 *    The ingest looks rows up by the SHA-256 hash; the sealed copy (AES-256-GCM
 *    via GscConnection.encrypt) lets managers copy it again from Setup.
 *  - first/last*At, lastBySource: install status ("Receiving data").
 *  - recent: the last 50 events (no IP addresses, path only).
 *  - check: the install check (our server visits the site with the
 *    AIVisitsCheck user agent and waits for the tracker to report it).
 *  - plugin: the WordPress plugin heartbeat (versions, page cache found).
 *  - access / accessCheckedAt: the cached robots.txt + llms.txt audit.
 *
 * Deleted with the workspace or org (services/integrationsPurge.js), kept on a
 * workspace move (organizationId follows through workspaceRehome).
 */

const SOURCES = ['wordpress', 'cloudflare', 'nextjs', 'node', 'php', 'api', 'tag'];
const RECENT_MAX = 50;

const recentSchema = new mongoose.Schema(
  {
    at: { type: Date, required: true },
    kind: { type: String, enum: ['bot', 'ref', 'check'], required: true },
    id: { type: String, maxlength: 64 },
    path: { type: String, maxlength: 300 },
    status: { type: Number, default: null },
    verified: { type: String, enum: ['verified', 'unverified', 'unknown', null], default: null },
    source: { type: String, maxlength: 16, default: null },
  },
  { _id: false }
);

const lastBySourceSchema = new mongoose.Schema(
  Object.fromEntries(SOURCES.map((s) => [s, { type: Date, default: null }])),
  { _id: false }
);

const aiVisitSiteSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    host: { type: String, required: true, lowercase: true, trim: true, maxlength: 253 },
    extraHosts: { type: [String], default: [] },
    label: { type: String, trim: true, maxlength: 100, default: null },
    enabled: { type: Boolean, default: true },
    publicKey: { type: String, required: true, unique: true, maxlength: 64 },
    secretHash: { type: String, required: true, unique: true, maxlength: 64 },
    secretSealed: { type: String, required: true, maxlength: 2048 },
    secretHint: { type: String, default: null, maxlength: 8 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    firstEventAt: { type: Date, default: null },
    lastEventAt: { type: Date, default: null },
    lastBotAt: { type: Date, default: null },
    lastRefAt: { type: Date, default: null },
    lastTestAt: { type: Date, default: null },
    lastBySource: { type: lastBySourceSchema, default: () => ({}) },
    // First event per source (set once, never moved), so a report can tell
    // since when each input (server tracker vs visitor tag) was measured.
    firstBySource: { type: lastBySourceSchema, default: () => ({}) },
    recent: { type: [recentSchema], default: [] },
    check: {
      nonce: { type: String, default: null, maxlength: 64 },
      requestedAt: { type: Date, default: null },
      receivedAt: { type: Date, default: null },
      source: { type: String, default: null, maxlength: 16 },
      fetchStatus: { type: Number, default: null },
      fetchError: { type: String, default: null, maxlength: 300 },
      // What the check found in the home page HTML (check.js tagOnPage):
      // found | other | missing, null when the page could not be read.
      tagOnPage: { type: String, default: null, maxlength: 16 },
    },
    plugin: {
      version: { type: String, default: null, maxlength: 32 },
      wp: { type: String, default: null, maxlength: 32 },
      php: { type: String, default: null, maxlength: 32 },
      cache: { type: String, default: null, maxlength: 64 },
      at: { type: Date, default: null },
    },
    access: { type: mongoose.Schema.Types.Mixed, default: null },
    accessCheckedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

aiVisitSiteSchema.index({ workspaceId: 1, host: 1 }, { unique: true });

module.exports = mongoose.models.AiVisitSite || mongoose.model('AiVisitSite', aiVisitSiteSchema);
module.exports.SOURCES = SOURCES;
module.exports.RECENT_MAX = RECENT_MAX;
