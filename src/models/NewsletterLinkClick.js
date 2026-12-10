const mongoose = require('mongoose');

/**
 * One click on one tracked link. Feeds the per-link table on the campaign
 * report (total + unique clicks per URL). Send-level counters live on
 * NewsletterSend; this collection only answers "which links".
 */
const newsletterLinkClickSchema = new mongoose.Schema(
  {
    campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterCampaign', required: true },
    sendId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterSend', required: true },
    url: { type: String, required: true, maxlength: 2000 },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

newsletterLinkClickSchema.index({ campaignId: 1, url: 1 });

module.exports = mongoose.model('NewsletterLinkClick', newsletterLinkClickSchema);
