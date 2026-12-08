const mongoose = require('mongoose');

/**
 * What one crawl run of a sitemap found, kept so any two runs in the crawl
 * history can be compared (test report 2026-12-07, S29: "you can't see what
 * a past run found or diff two runs").
 *
 * One document per run, written when the run's history entry is saved and
 * pruned with it (the history keeps the last 10 runs). `data` is gzip of one
 * line per URL: "<url>\t<fetchStatus>\t<statusCode>". A 25,000-URL run is
 * about 200 KB; a Free-plan run of 100 URLs about 1 KB.
 *
 * It holds every URL of a client's site, so every path that deletes a
 * sitemap deletes its snapshots too: the sitemap's own delete and URL change,
 * deletionService (workspace and org erasure), workspace delete, the admin
 * cascade and the dedupe script.
 */
const sitemapRunSnapshotSchema = new mongoose.Schema({
  sitemapId: { type: mongoose.Schema.Types.ObjectId, ref: 'Sitemap', required: true },
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null },
  crawledAt: { type: Date, required: true },
  count: { type: Number, default: 0 },
  data: { type: Buffer, required: true },
}, { timestamps: true });

sitemapRunSnapshotSchema.index({ sitemapId: 1, crawledAt: -1 });

module.exports = mongoose.models.SitemapRunSnapshot
  || mongoose.model('SitemapRunSnapshot', sitemapRunSnapshotSchema);
