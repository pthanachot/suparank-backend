const mongoose = require('mongoose');

/**
 * Per-organization white-label branding (white-label Phase 5).
 *
 * One document per agency org, plus a single platform-default document
 * identified by scopeKey 'platform' (NOT organizationId: null — a sparse
 * unique index on null values is unreliable, so scopeKey is the unique
 * identity: 'platform' or the org id string).
 *
 * Resolution (brandService): hardcoded defaults ← platform doc ← org doc
 * (org overrides apply only while the org is white-label entitled: the tier
 * has custom.whiteLabel or the org is winding_down, D5). A partial org doc
 * never inherits SupaRank's name, logo, support email or legal links (D6).
 */
const brandConfigSchema = new mongoose.Schema(
  {
    scopeKey: {
      type: String,
      required: true,
      unique: true, // 'platform' | '<organizationId>'
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null, // null = platform default
      index: true,
    },

    // Identity
    // URL fields (D7): org docs hold absolute https URLs of at most 2048
    // characters (brandService.validateBrandPatch enforces it on save, and
    // drops stored values that break the rule at render time).
    productName: { type: String, trim: true, maxlength: 40, default: '' },
    logoUrl: { type: String, trim: true, maxlength: 2048, default: '' },
    logoIconUrl: { type: String, trim: true, maxlength: 2048, default: '' }, // square mark
    faviconUrl: { type: String, trim: true, maxlength: 2048, default: '' },

    // Theme — single seed color; the frontend derives the full scale
    primaryColor: { type: String, trim: true, default: '' }, // '#RRGGBB'

    // Email identity (sender domain verification lands in Phase 11)
    emailFromName: { type: String, trim: true, maxlength: 60, default: '' },
    emailDomain: {
      domain: { type: String, trim: true, lowercase: true, default: '' },
      status: {
        type: String,
        enum: ['unverified', 'pending', 'verified'],
        default: 'unverified',
      },
      providerId: { type: String, default: '' },
    },

    // Agency-facing links & copy
    supportEmail: { type: String, trim: true, lowercase: true, maxlength: 254, default: '' },
    termsUrl: { type: String, trim: true, maxlength: 2048, default: '' },
    privacyUrl: { type: String, trim: true, maxlength: 2048, default: '' },
    loginCopy: {
      headline: { type: String, trim: true, maxlength: 80, default: '' },
      subline: { type: String, trim: true, maxlength: 160, default: '' },
    },

    // 'Powered by' attribution toggle. NO default — an absent field means
    // 'inherit from platform'; a stored false is an explicit override
    // (brandService._merge copies any stored boolean).
    hideAttribution: { type: Boolean },
  },
  { timestamps: true }
);

brandConfigSchema.statics.scopeKeyFor = function (organizationId) {
  return organizationId ? String(organizationId) : 'platform';
};

module.exports = mongoose.model('BrandConfig', brandConfigSchema);
