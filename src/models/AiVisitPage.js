const mongoose = require('mongoose');

/**
 * AI Visits: one page of one tracked site on one UTC day (aiv/SPEC.md
 * section 4). Written ONLY by services/aiVisits/aggregator.js with raw `$inc`
 * upserts.
 *
 *  - path: URL path only (no query string, no fragment), at most 512 chars.
 *    When a site passes its daily distinct-path cap, new paths count under
 *    the path "(other)".
 *  - kind: page | robots | llms | sitemap | feed | asset | other
 *  - n: AI bot hits; b: { <botId>: hits }
 *  - rn: visits referred by AI assistants that landed here; r: { <assistantId>: visits }
 *  - e4 / e5: bot hits answered 4xx / 5xx; e0: bot hits with no status code
 *  - last: the last event time
 *
 * Kept PAGE_TTL_DAYS days (the monthly report reads the previous month well
 * inside that window).
 */

const PAGE_TTL_DAYS = 120;
const PAGE_KINDS = ['page', 'robots', 'llms', 'sitemap', 'feed', 'asset', 'other'];

const aiVisitPageSchema = new mongoose.Schema(
  {
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiVisitSite', required: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
    day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    date: { type: Date, required: true },
    path: { type: String, required: true, maxlength: 512 },
    kind: { type: String, enum: PAGE_KINDS, default: 'page' },
    n: { type: Number, default: 0 },
    b: { type: mongoose.Schema.Types.Mixed, default: {} },
    rn: { type: Number, default: 0 },
    r: { type: mongoose.Schema.Types.Mixed, default: {} },
    e4: { type: Number, default: 0 },
    e5: { type: Number, default: 0 },
    // Bot hits whose tracker could not see the status code (Next.js proxy,
    // the HTTP API without status): a page where e0 >= n has no error data.
    e0: { type: Number, default: 0 },
    last: { type: Date, default: null },
  },
  { timestamps: false, minimize: false }
);

aiVisitPageSchema.index({ siteId: 1, day: 1, path: 1 }, { unique: true, name: 'aiv_page_identity' });
aiVisitPageSchema.index({ workspaceId: 1 });
aiVisitPageSchema.index({ date: 1 }, { expireAfterSeconds: PAGE_TTL_DAYS * 24 * 60 * 60, name: 'aiv_page_ttl' });

module.exports = mongoose.models.AiVisitPage || mongoose.model('AiVisitPage', aiVisitPageSchema);
module.exports.PAGE_TTL_DAYS = PAGE_TTL_DAYS;
module.exports.PAGE_KINDS = PAGE_KINDS;
