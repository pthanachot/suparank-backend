const mongoose = require('mongoose');

/**
 * Site — represents a website connected to Google Search Console.
 * See TierConfig.maxSites for per-tier limits.
 */

// Totals of the 28 days before the snapshot window (SPEC decision 14).
const prevStatsSchema = new mongoose.Schema(
  {
    clicks: { type: Number, default: 0 },
    impressions: { type: Number, default: 0 },
    ctr: { type: Number, default: 0 },
    position: { type: Number, default: 0 },
  },
  { _id: false }
);

const snapshotStatsSchema = new mongoose.Schema(
  {
    clicks: { type: Number, default: 0 },
    impressions: { type: Number, default: 0 },
    ctr: { type: Number, default: 0 },
    position: { type: Number, default: 0 },
    clicksTrend: { type: [Number], default: [] },
    trendDirection: { type: String, enum: ['up', 'down', 'flat'], default: 'flat' },
    // Days in the window with any data, and whether that is too few to call a trend.
    daysWithData: { type: Number, default: null },
    notEnoughData: { type: Boolean, default: false },
    pagesCount: { type: Number, default: 0 },
    keywordsCount: { type: Number, default: 0 },
    // True when Google's 25k row limit was hit, so the count is a floor.
    pagesCountCapped: { type: Boolean, default: false },
    keywordsCountCapped: { type: Boolean, default: false },
    prev: { type: prevStatsSchema, default: null },
    range: {
      type: new mongoose.Schema(
        { startDate: { type: String }, endDate: { type: String } },
        { _id: false }
      ),
      default: null,
    },
    updatedAt: { type: Date, default: null },
  },
  { _id: false }
);

const siteSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
    },
    // Derived on the server from the GSC property (SPEC decision 3):
    // DOMAIN 'sc-domain:x.com' -> 'https://x.com/'; URL_PREFIX -> the property URL.
    url: {
      type: String,
      required: true,
      trim: true,
    },
    label: {
      type: String,
      trim: true,
      maxlength: 100,
      default: null,
    },
    // The property id exactly as Google lists it (API calls need that form).
    gscPropertyId: {
      type: String,
      default: null,
    },
    gscPropertyType: {
      type: String,
      enum: ['URL_PREFIX', 'DOMAIN'],
      default: 'URL_PREFIX',
    },
    verified: {
      type: Boolean,
      default: false,
    },
    // The org's PREFERENCE. The interval actually used is computed from the
    // current plan (gscService.effectiveSyncFrequency), SPEC decision 11.
    syncFrequency: {
      type: String,
      enum: ['daily', 'weekly'],
      default: 'daily',
    },
    syncStatus: {
      type: String,
      enum: ['idle', 'syncing', 'error'],
      default: 'idle',
    },
    // A plain sentence safe to show to every read role; raw Google text only
    // goes to the logs. syncErrorCode is the decision-8 code (GSC_QUOTA, ...).
    syncError: {
      type: String,
      default: null,
    },
    syncErrorCode: {
      type: String,
      default: null,
    },
    lastSyncAt: {
      type: Date,
      default: null,
    },
    // L9: last manual Refresh (POST /sites/:siteId/refresh), at most one per
    // 5 minutes per site.
    lastManualRefreshAt: {
      type: Date,
      default: null,
    },
    snapshotStats: {
      type: snapshotStatsSchema,
      default: null,
    },
    locked: {
      type: Boolean,
      default: false,
    },
    // Rec 7: last AI-crawler access audit (robots.txt verdicts + CDN probe)
    // from the engine's /api/bot-access. Cached 7 days; shape is the engine's
    // Report JSON, stored as-is.
    botAccess: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    botAccessCheckedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// SPEC decision 2: a GSC property is attached to at most one workspace per
// org. createSite also compares NORMALISED ids under the per-org lock; this
// index is the backstop for a racing insert (11000 -> 409 SITE_EXISTS).
// The old unique {organizationId, url} index is dropped by
// scripts/migrateSiteDomainUrls.js --apply (url is derived from the
// property now, and a Domain and a URL-prefix property can share a url).
siteSchema.index(
  { organizationId: 1, gscPropertyId: 1 },
  { unique: true, partialFilterExpression: { gscPropertyId: { $type: 'string' } } }
);
siteSchema.index({ workspaceId: 1 });

const Site = mongoose.model('Site', siteSchema);

const INDEX_FAILURE_HINT =
  'The unique {organizationId, gscPropertyId} index is missing, so only the per-org lock stops a property ' +
  'from being added twice. Run: node src/scripts/migrateSiteDomainUrls.js (dry run, lists duplicates), ' +
  'remove the duplicate sites it reports, then run it again with --apply.';

// Legacy rows that attach one property twice make the unique build fail with
// a duplicate key error. Anything else (a closed or interrupted connection at
// boot or shutdown) is not fixed by the migration.
const isDuplicateKeyError = (err) =>
  !!err && (err.code === 11000 || err.codeName === 'DuplicateKey' || /E11000/.test(String(err.message || '')));

/**
 * R4-5: log a failed boot build of the Site indexes (for example legacy rows
 * that attach one property twice). Mongoose itself calls model.init() and
 * catches it, which stops the 'error' event, so this hooks the same init
 * promise. Only the init promise is used: no model 'error' listener, because
 * with one Mongoose also routes EVERY failed save (duplicate key, validation)
 * to it. R5: the "run the migration" advice is given only for duplicate key
 * errors; other failures get a neutral line. Returns the handled promise
 * (tests await it).
 */
function watchIndexBuild(model, log = console.error) {
  return model.init().then(
    () => true,
    (err) => {
      if (isDuplicateKeyError(err)) {
        log(`[Site] index build failed: ${err.message}. ${INDEX_FAILURE_HINT}`);
      } else {
        log(`[Site] index build did not finish: ${err && err.message}`);
      }
      return false;
    }
  );
}

watchIndexBuild(Site);

module.exports = Site;
module.exports.watchIndexBuild = watchIndexBuild;
