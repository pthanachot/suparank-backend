const mongoose = require('mongoose');

/**
 * Which Bing Webmaster Tools site a SupaRank Site reads its Bing data from
 * (SPEC decision 5). One row per Site, kept in its own collection so the Site
 * schema does not change. Linking and unlinking are org-wide actions.
 *
 * bingSiteUrl is stored exactly as Bing lists it in GetUserSites (the API
 * needs that form). organizationId is the org whose Bing key the link was
 * made with: a link whose organizationId is not the site's current org (the
 * workspace moved) is treated as not linked.
 *
 * Deleted with the site, workspace or org (services/integrationsPurge.js).
 */
const bingSiteLinkSchema = new mongoose.Schema(
  {
    siteId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Site',
      required: true,
      unique: true,
    },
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
      index: true,
    },
    bingSiteUrl: { type: String, required: true, trim: true, maxlength: 2048 },
    linkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    linkedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.models.BingSiteLink || mongoose.model('BingSiteLink', bingSiteLinkSchema);
