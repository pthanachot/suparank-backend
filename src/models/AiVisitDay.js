const mongoose = require('mongoose');

/**
 * AI Visits: one UTC day of one tracked site (aiv/SPEC.md section 4).
 *
 * Written ONLY by services/aiVisits/aggregator.js with raw `$inc` upserts
 * (collection.bulkWrite), so the nested maps are Mixed:
 *
 *  - hits: AI bot hits that day (all bots, the sum of bots.*.n).
 *  - refs: visits referred by AI assistants (the sum of assistants.*).
 *  - capped: events dropped because the site hit its daily event cap.
 *  - bots: { <botId>: { n, v, u, s0, s2, s3, s4, s5 } }
 *      n = hits, v = IP verified, u = IP checked and NOT in the operator's
 *      published ranges, s0 = status unknown, s2..s5 = 2xx..5xx.
 *  - assistants: { <assistantId>: visits }
 *
 * Bot ids and assistant ids never contain dots or "$" (catalog.js), so they
 * are safe Mongo keys. day is 'YYYY-MM-DD' (UTC); date is that day at 00:00
 * UTC, for range queries and the TTL.
 */

const DAY_TTL_DAYS = 400;

const aiVisitDaySchema = new mongoose.Schema(
  {
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiVisitSite', required: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
    day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    date: { type: Date, required: true },
    hits: { type: Number, default: 0 },
    refs: { type: Number, default: 0 },
    capped: { type: Number, default: 0 },
    bots: { type: mongoose.Schema.Types.Mixed, default: {} },
    assistants: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedAt: { type: Date, default: null },
  },
  { timestamps: false, minimize: false }
);

aiVisitDaySchema.index({ siteId: 1, day: 1 }, { unique: true, name: 'aiv_day_identity' });
aiVisitDaySchema.index({ workspaceId: 1, day: 1 });
aiVisitDaySchema.index({ date: 1 }, { expireAfterSeconds: DAY_TTL_DAYS * 24 * 60 * 60, name: 'aiv_day_ttl' });

module.exports = mongoose.models.AiVisitDay || mongoose.model('AiVisitDay', aiVisitDaySchema);
module.exports.DAY_TTL_DAYS = DAY_TTL_DAYS;
