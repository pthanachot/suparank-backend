const mongoose = require('mongoose');

/**
 * One IndexNow (or Bing URL Submission) request for one Site (ints/SPEC.md
 * decision 5). The log behind "Recent submissions" and the inputs of two
 * guards:
 *  - the 24 h repeat guard of automatic triggers reads urlHashes (a short
 *    SHA-256 of every URL sent; `urls` keeps only a sample of 100 for display);
 *  - the per-day cap lives on IndexNowConfig.daily, not here.
 *
 * Rows expire after 90 days (TTL index on createdAt). Deleted with the site,
 * workspace or org (services/integrationsPurge.js).
 */
const SUBMISSION_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_SAMPLE_URLS = 100;

const indexNowSubmissionSchema = new mongoose.Schema(
  {
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', required: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    trigger: { type: String, enum: ['manual', 'published', 'sitemap'], required: true },
    channel: { type: String, enum: ['indexnow', 'bing'], required: true },
    // A sample (at most 100) of the URLs sent, for display.
    urls: {
      type: [String],
      default: [],
      validate: { validator: (v) => !v || v.length <= MAX_SAMPLE_URLS, message: 'At most 100 sample URLs' },
    },
    urlCount: { type: Number, required: true, min: 0 },
    // Short hashes of EVERY URL sent (repeat guard). Never returned by a route.
    urlHashes: { type: [String], default: [], select: false },
    httpStatus: { type: Number, default: null },
    // 'queued': an automatic trigger arrived while the site was paused after a
    // 429; its URLs wait on IndexNowConfig.pending and go out after the pause.
    // 'released': a 'queued' row whose addresses were handled when the pause
    // ended (the newer rows show the send).
    status: { type: String, enum: ['ok', 'accepted', 'failed', 'queued', 'released'], required: true },
    error: { type: String, default: null, maxlength: 500 },
    contentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Content', default: null },
    sitemapId: { type: mongoose.Schema.Types.ObjectId, ref: 'Sitemap', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

indexNowSubmissionSchema.index({ siteId: 1, createdAt: -1 });
indexNowSubmissionSchema.index({ siteId: 1, urlHashes: 1, createdAt: -1 });
indexNowSubmissionSchema.index({ createdAt: 1 }, { expireAfterSeconds: SUBMISSION_TTL_SECONDS });

module.exports = mongoose.models.IndexNowSubmission || mongoose.model('IndexNowSubmission', indexNowSubmissionSchema);
module.exports.MAX_SAMPLE_URLS = MAX_SAMPLE_URLS;
module.exports.SUBMISSION_TTL_SECONDS = SUBMISSION_TTL_SECONDS;
