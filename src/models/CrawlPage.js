const mongoose = require('mongoose');

const crawlPageSchema = new mongoose.Schema({
  sitemapId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Sitemap',
    required: true,
  },
  url: { type: String, required: true },
  title: { type: String, default: '' },
  statusCode: { type: Number, default: null },
  discoveredFrom: { type: String, default: null },
  depth: { type: Number, default: null },
  responseTimeMs: { type: Number, default: null },
  // QA B102: the page asks search engines not to index it (meta robots or
  // X-Robots-Tag "noindex"/"none"). Kept in the crawl, never offered as an
  // internal-link target (benchmarkToContentBrief.buildAvailableLinks).
  noindex: { type: Boolean, default: false },
  diffStatus: {
    type: String,
    enum: ['new', 'unchanged', 'removed'],
    default: 'new',
  },
  // Sitemap test report (2026-12-07) S4/S5/S8: every checked URL is a row.
  // 'ok' = 2xx HTML page; 'redirect' = answered 3xx (statusCode is the URL's
  // OWN status, redirectTo the end of the chain); 'error' = 4xx/5xx, network
  // error, timeout or non-HTML; 'blocked' = stopped by bot protection.
  // null on 'removed' rows and on rows stored before this field existed.
  fetchStatus: { type: String, enum: ['ok', 'redirect', 'error', 'blocked', null], default: null },
  errorReason: { type: String, default: null },  // plain language
  redirectTo: { type: String, default: null },
  // S13/S19: listed in a sitemap file, or found by following links.
  inSitemap: { type: Boolean, default: false },
  // S12/S23: the page's rel=canonical, and whether it points elsewhere.
  canonicalUrl: { type: String, default: null },
  canonicalized: { type: Boolean, default: false },
  h1: { type: String, default: '' },
  metaDescription: { type: String, default: '' },
  // S2: copied from the source sitemap; null when the sitemap has no value
  // or the URL was found by links. Never invented (Google ignores a lastmod
  // it can't trust).
  lastmod: { type: String, default: null },
  changefreq: { type: String, default: null },
  priority: { type: Number, default: null },
}, { timestamps: true });

// Fast filtered queries (e.g. "show me all new pages for this sitemap")
crawlPageSchema.index({ sitemapId: 1, diffStatus: 1 });

// Unique lookup and diff comparison
crawlPageSchema.index({ sitemapId: 1, url: 1 });

// Tree building by depth
crawlPageSchema.index({ sitemapId: 1, depth: 1 });

module.exports = mongoose.model('CrawlPage', crawlPageSchema);
