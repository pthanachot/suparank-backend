const mongoose = require('mongoose');

/**
 * Client Dashboard: a live page for one client, built by an agency or a team.
 *
 * `draft` and `published` are ALWAYS the output of
 * services/dashboards/doc.cleanDoc. They hold a LAYOUT only (tabs, tiles,
 * catalog keys); the numbers come from services/dashboardData when somebody
 * looks. `sources` says which site, monitor, AI Visits site and sitemap of
 * this workspace feed the page. Every read checks that they still belong to
 * the workspace (services/dashboards/service.readSources and liveSources).
 *
 * The client link shows the last PUBLISHED state: the document and also the
 * name, client name and sources of that moment (`publishedMeta`), so editing
 * a draft never changes what a client sees.
 *
 * `rev` drives safe saving: every PATCH sends the rev it loaded and a write
 * that changed something raises it (a stale tab gets 409 DASH_CONFLICT).
 *
 * Delete is soft for one day (`deletedAt`, `purgeAt` is the TTL field) so
 * Undo brings back the dashboard and its link. Every list and read filters
 * on deletedAt: null.
 */
const objectId = (ref) => ({ type: mongoose.Schema.Types.ObjectId, ref, default: null });

const clientDashboardSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    organizationId: { ...objectId('Organization'), index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    clientName: { type: String, default: '', trim: true, maxlength: 120 },
    templateKey: { type: String, default: null },
    sources: {
      siteId: objectId('Site'),
      monitorId: objectId('AiTracker'),
      aiVisitSiteId: objectId('AiVisitSite'),
      sitemapId: objectId('Sitemap'),
    },
    draft: { type: mongoose.Schema.Types.Mixed, required: true },
    published: { type: mongoose.Schema.Types.Mixed, default: null },
    // { name, clientName, sources } at the last publish.
    publishedMeta: { type: mongoose.Schema.Types.Mixed, default: null },
    publishedAt: { type: Date, default: null },
    publishedBy: objectId('User'),
    // True when draft, name, client name or sources differ from the published state.
    changed: { type: Boolean, default: false },
    rev: { type: Number, default: 1 },
    // Fingerprint of the last PATCH, to know the same request when it comes twice.
    lastSave: { type: String },
    deletedAt: { type: Date, default: null },
    purgeAt: { type: Date },
    // Links that were live when the dashboard was deleted: Undo turns these on again.
    deletedShareIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
    createdBy: objectId('User'),
    updatedBy: objectId('User'),
  },
  // minimize: false keeps a clean document as it is (no empty objects dropped).
  { timestamps: true, minimize: false }
);

clientDashboardSchema.index({ workspaceId: 1, updatedAt: -1 });
// Only deleted dashboards have purgeAt: a row without it never expires.
clientDashboardSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('ClientDashboard', clientDashboardSchema);
