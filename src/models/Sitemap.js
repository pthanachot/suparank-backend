const mongoose = require('mongoose');

// ─── Sub-schemas ──────────────────────────────────────────────────────────────

// NOTE: crawlPages and approvedPages have been moved to the CrawlPage collection
// (see src/models/CrawlPage.js) for enterprise scalability.

const crawlStatsSchema = new mongoose.Schema({
  totalFound: { type: Number, default: 0 },
  newUrls: { type: Number, default: 0 },
  removedUrls: { type: Number, default: 0 },
  unchanged: { type: Number, default: 0 },
  errors: { type: Number, default: 0 },
  // True when the page cap was hit before the queue was empty. Lets the UI
  // signal "your sitemap is incomplete — upgrade for higher cap".
  truncated: { type: Boolean, default: false },
  // Lower-bound count of additional URLs we had queued but didn't crawl
  // because of the page cap (the queue length at loop exit).
  discoveredButSkipped: { type: Number, default: 0 },
  // Diagnostic info captured when the homepage produced <5 same-domain
  // links. Populated for ALL crawls (cheap to compute), but only really
  // useful when sniffing "why did this crawl produce a thin result?"
  // (paulgraham.com / techcrunch.com cases). Surfacing via API removes
  // the need for Railway-log SSH access to diagnose customer-reported
  // thin sitemaps.
  diag: {
    htmlBytes: { type: Number, default: 0 },
    anchors: { type: Number, default: 0 },
    areas: { type: Number, default: 0 },
    sameDomainLinks: { type: Number, default: 0 },
    seededCount: { type: Number, default: 0 },
  },
  // Sitemap test report (2026-12-07) S3/S4/S5/S12/S1/S15: what the crawl
  // checked and found, so the UI can say "Crawled 100 of 530 URLs", list
  // redirects and broken URLs, and explain the result in plain words.
  checked: { type: Number, default: 0 },        // URLs fetched (pages + redirects + errors + blocked)
  redirects: { type: Number, default: 0 },      // URLs that answered 3xx
  blocked: { type: Number, default: 0 },        // fetches stopped by bot protection
  noindex: { type: Number, default: 0 },        // 2xx pages marked noindex
  canonicalized: { type: Number, default: 0 },  // 2xx pages whose canonical points elsewhere
  maxPages: { type: Number, default: 0 },       // the plan cap applied
  totalDiscovered: { type: Number, default: 0 },// checked + skipped (lower bound when !exact)
  totalDiscoveredIsExact: { type: Boolean, default: true },
  sitemapUrlCount: { type: Number, default: 0 },// URLs listed in the sitemap file(s) read
  mode: { type: String, enum: ['site', 'sitemap', null], default: null },
  sitemapsUsed: { type: [String], default: [] },
  findings: { type: [String], default: [] },    // plain-language crawl notes
  partialRead: { type: Boolean, default: false }, // a sitemap file could not be read this run
}, { _id: false });

const crawlHistoryEntrySchema = new mongoose.Schema({
  crawledAt: { type: Date, required: true },
  stats: { type: crawlStatsSchema, default: () => ({}) },
  pageCount: { type: Number, default: 0 },
  // 'completed' | 'blocked': a blocked run is never the baseline for change alerts.
  status: { type: String, default: null },
  // S29: up to 20 URLs of each kind this run found (absent on older entries).
  newSample: { type: [String], default: undefined },
  removedSample: { type: [String], default: undefined },
  errorSample: { type: [String], default: undefined },
  // S29: a SitemapRunSnapshot of this run exists, so it can be compared with
  // another run. Absent on runs crawled before comparison was added.
  hasSnapshot: { type: Boolean, default: undefined },
}, { _id: false });

// ─── Main schema ──────────────────────────────────────────────────────────────

const sitemapSchema = new mongoose.Schema({
  organizationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Organization',
    required: true,
  },
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Workspace',
    required: true,
  },
  url: {
    type: String,
    required: true,
    maxlength: 2048,
  },
  label: {
    type: String,
    default: '',
    maxlength: 100,
  },

  // ─── Crawl state ─────────────────────────────────────────────────────
  // S6: 'queued' = waiting for another crawl in the org to finish (it starts
  // on its own when that crawl ends). S5: 'blocked' = bot protection stopped
  // the crawl; whatever got through is still saved.
  crawlStatus: {
    type: String,
    enum: ['idle', 'queued', 'crawling', 'completed', 'blocked', 'error'],
    default: 'idle',
  },
  queuedAt: { type: Date, default: null },
  // What started the queued crawl ('manual' | 'schedule' | 'initial'), so the
  // drained run keeps the right nextCrawlAt rule (S20).
  queuedTrigger: { type: String, default: null },
  // 0 = a person asked for it (Crawl Now, a new sitemap, a URL change),
  // 1 = the 03:00 scheduler. The queue runs 0 before 1, oldest first in each,
  // so a click never waits behind a whole nightly batch.
  queuedPriority: { type: Number, default: null },
  // The status and message a scheduled crawl had when it was queued. Restored
  // if it stops being due while it waits (switched to manual-only, or
  // rescheduled), as the old loop's re-check left such a sitemap untouched.
  queuedFrom: {
    type: new mongoose.Schema({ status: { type: String, default: null }, error: { type: String, default: null } }, { _id: false }),
    default: null,
  },
  // Plain language only (S11): never SSRF/Mongoose/library text.
  crawlError: { type: String, default: null },
  // Bot-protection vendor when crawlStatus is 'blocked' (S5).
  blockedBy: { type: String, default: null },
  // S1: 'sitemap' = the URL is a sitemap file and only its URLs are checked;
  // 'site' = discover from robots.txt, sitemaps and links.
  sourceType: { type: String, enum: ['site', 'sitemap'], default: 'site' },
  // S8: final URL after the entered URL's redirects, when it differs.
  resolvedUrl: { type: String, default: null },
  // S10: scheme- and www-agnostic identity used for duplicate detection.
  siteKey: { type: String, default: null },
  // S17: start of the last crawl attempt, success or not.
  lastAttemptAt: { type: Date, default: null },
  // S6: a running crawl's "still alive" signal (stamped every minute).
  crawlHeartbeatAt: { type: Date, default: null },
  // Stamped on every claim; every write a crawl run makes is fenced on it, so
  // a run declared dead or taken over can't overwrite the newer run.
  crawlRunId: { type: String, default: null },
  // Consecutive-failure counter driving crawl backoff; reset to 0 on success.
  crawlFailCount: { type: Number, default: 0 },
  crawlProgress: { type: Number, default: 0, min: 0, max: 100 },
  lastCrawlAt: { type: Date, default: null },
  nextCrawlAt: { type: Date, default: null },
  // S20: crawl frequency. 'manual' = no scheduled crawls (nextCrawlAt null).
  schedule: {
    type: String,
    enum: ['daily', 'weekly', 'monthly', 'manual'],
    default: 'weekly',
  },

  // ─── Approved baseline timestamp ─────────────────────────────────────
  // Pages are now stored in the CrawlPage collection (not embedded here)
  approvedAt: { type: Date, default: null },

  // ─── Latest crawl results (stats only — pages in CrawlPage collection) ─
  crawlStats: { type: crawlStatsSchema, default: () => ({}) },
  crawlCompletedAt: { type: Date, default: null },

  // ─── Crawl history (last N runs) ─────────────────────────────────────
  crawlHistory: { type: [crawlHistoryEntrySchema], default: [] },
}, { timestamps: true });

sitemapSchema.index({ organizationId: 1, workspaceId: 1 });
sitemapSchema.index({ crawlStatus: 1, nextCrawlAt: 1 });
// A workspace can track a given URL at most once. Enforced at the DB layer so the
// read-then-create dedup in the controller can't be raced into duplicate rows.
// Run scripts/dedupeSitemaps.js before enabling on a DB that may hold duplicates.
sitemapSchema.index({ workspaceId: 1, url: 1 }, { unique: true });
// S10: duplicate lookups by site identity (www / http / case variants).
sitemapSchema.index({ workspaceId: 1, siteKey: 1 });
// S6: the per-org crawl queue (oldest queued first).
sitemapSchema.index({ organizationId: 1, crawlStatus: 1, queuedAt: 1 });

module.exports = mongoose.model('Sitemap', sitemapSchema);
