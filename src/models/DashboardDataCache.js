const mongoose = require('mongoose');

/**
 * Answers of the dashboard data service, kept so that a client page opens at
 * once and an agency with many viewers makes one call to Google.
 *
 * _id is the hash of what was asked (organization, source, property, dates,
 * filters), never a dashboard id or a link token. `value` is JSON text: the
 * keys of an answer hold dots, which are paths in MongoDB. It holds numbers
 * and labels only: no token, no IP address, no visitor.
 *
 * Rows live 48 hours (TTL on expiresAt). services/dashboardData/cache.js is
 * the only writer. It writes nothing for an organization that turned the
 * storage of Search Console data off, and deletes the rows of a source when it
 * is disconnected. workspaceId is the workspace that asked first, so that
 * deleting a workspace deletes them.
 */
const dashboardDataCacheSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null, index: true },
    source: { type: String, required: true, maxlength: 20 },
    value: { type: String, required: true },
    asOf: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);

dashboardDataCacheSchema.index({ organizationId: 1, source: 1 });
dashboardDataCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.DashboardDataCache || mongoose.model('DashboardDataCache', dashboardDataCacheSchema);
