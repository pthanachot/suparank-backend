const mongoose = require('mongoose');

/**
 * The website of a brand that AI answers name, found once and shared by
 * everybody (services/siteIcons/brandSite.js). `name` is the cleaned brand name.
 * `domain` null is an answer too: we looked and no website was certain. No
 * workspace and no customer is stored. The dates work as in SiteIcon.
 */
const brandSiteSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 120 },
    domain: { type: String, default: null, maxlength: 253 },
    fetchedAt: { type: Date, default: null },
    nextAt: { type: Date, required: true },
    claimedUntil: { type: Date, required: true },
    dropAt: { type: Date, required: true },
  },
  { versionKey: false }
);

brandSiteSchema.index({ name: 1 }, { unique: true });
brandSiteSchema.index({ dropAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.BrandSite || mongoose.model('BrandSite', brandSiteSchema);
