const mongoose = require('mongoose');

/**
 * AI Visits: the last good copy of one operator's published IP range file
 * (aiv/SPEC.md section 5). _id is the source id from catalog.js IP_SOURCES
 * (for example 'openai-gptbot'). Refreshed daily by
 * services/aiVisits/ipRanges.js; a failed refresh keeps the last good list.
 * Global data (no tenant data), so it is not part of any purge.
 */
const aiVisitIpRangeSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true, maxlength: 64 },
    url: { type: String, required: true, maxlength: 512 },
    prefixes: { type: [String], default: [] },
    count: { type: Number, default: 0 },
    fetchedAt: { type: Date, default: null },
    ok: { type: Boolean, default: false },
    error: { type: String, default: null, maxlength: 300 },
  },
  { timestamps: true }
);

module.exports = mongoose.models.AiVisitIpRange || mongoose.model('AiVisitIpRange', aiVisitIpRangeSchema);
