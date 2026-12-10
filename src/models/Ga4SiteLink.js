const mongoose = require('mongoose');

/**
 * Which GA4 property a site reads its analytics from (SPEC decision 5).
 * One row per site. A property may be linked to more than one site (one GA4
 * property often covers several hosts). Linking and unlinking are org-wide
 * actions; the property must be in the org's connected Google account.
 */
const PROPERTY_ID_RE = /^properties\/\d{1,20}$/;

const ga4SiteLinkSchema = new mongoose.Schema(
  {
    siteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Site', required: true, unique: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    // 'properties/123456789' exactly as the Admin API lists it.
    propertyId: {
      type: String,
      required: true,
      validate: { validator: (v) => PROPERTY_ID_RE.test(v), message: 'Invalid GA4 property id' },
    },
    displayName: { type: String, default: null, maxlength: 300 },
    // 'accounts/123' and its display name, for the UI.
    accountName: { type: String, default: null, maxlength: 100 },
    accountDisplayName: { type: String, default: null, maxlength: 300 },
    linkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    linkedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Ga4SiteLink', ga4SiteLinkSchema);
module.exports.PROPERTY_ID_RE = PROPERTY_ID_RE;
