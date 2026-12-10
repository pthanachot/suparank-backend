const mongoose = require('mongoose');

/**
 * One person on the SupaRank newsletter list (platform-level, not per
 * workspace: this is the owner's own newsletter, managed in the admin portal).
 *
 * Status lifecycle:
 *   pending       signed up on the site, confirmation email sent, not confirmed
 *   subscribed    confirmed (double opt-in), added by an admin, or imported
 *   unsubscribed  the person opted out (link, one-click header) or an admin removed them
 *   bounced       the address hard-bounced (or 3 soft bounces in 30 days)
 *   complained    the person marked an issue as spam
 *
 * bounced / complained / unsubscribed are SUPPRESSED: no campaign, import or
 * admin edit can move them back to subscribed. Only the person can, through a
 * fresh confirmation (signup form) or the resubscribe button on the
 * unsubscribe page (which proves mailbox ownership via the token).
 */
const STATUSES = ['pending', 'subscribed', 'unsubscribed', 'bounced', 'complained'];
const SUPPRESSED = ['unsubscribed', 'bounced', 'complained'];
const SOURCES = ['site', 'admin', 'import', 'api'];

const newsletterSubscriberSchema = new mongoose.Schema(
  {
    // Always lowercased + trimmed (see normalizeEmail in subscriberService).
    email: { type: String, required: true, unique: true, maxlength: 254 },
    name: { type: String, default: '', maxlength: 120 },
    status: { type: String, enum: STATUSES, default: 'pending', index: true },
    tags: { type: [String], default: [], index: true },

    source: { type: String, enum: SOURCES, default: 'site' },
    // Where the signup happened, e.g. "/pricing" or "footer". Free text, capped.
    sourceDetail: { type: String, default: '', maxlength: 200 },

    // Random 32-byte hex token. Used in every unsubscribe link and the
    // List-Unsubscribe header. Never rotates (old emails must keep working).
    unsubToken: { type: String, required: true, unique: true },
    // Random token for the double opt-in link. Cleared once confirmed.
    confirmToken: { type: String, default: null },
    confirmSentAt: { type: Date, default: null },

    subscribedAt: { type: Date, default: null }, // became `subscribed` (latest time)
    confirmedAt: { type: Date, default: null },
    unsubscribedAt: { type: Date, default: null },
    unsubscribeReason: { type: String, default: '', maxlength: 500 },
    // Which campaign the unsubscribe came from, when it came from an email.
    unsubscribeCampaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterCampaign', default: null },
    bouncedAt: { type: Date, default: null },
    // Soft bounces inside a 30-day window (tracking.js). softBounceAt is the
    // first soft bounce of the current window; lastSoftBounceAt the latest.
    // The count restarts when the window has passed, on a 'delivered' event,
    // and when a newsletter send succeeds after a send that did not bounce.
    softBounceCount: { type: Number, default: 0 },
    softBounceAt: { type: Date, default: null },
    lastSoftBounceAt: { type: Date, default: null },
    complainedAt: { type: Date, default: null },

    lastSentAt: { type: Date, default: null },
    lastOpenedAt: { type: Date, default: null },
    lastClickedAt: { type: Date, default: null },

    // Proof of consent (GDPR / CAN-SPAM records). For site signups: the time,
    // IP, user agent and the exact wording shown next to the form. For admin
    // adds and imports: the admin who attested consent.
    consent: {
      at: { type: Date, default: null },
      ip: { type: String, default: '' },
      userAgent: { type: String, default: '', maxlength: 400 },
      text: { type: String, default: '', maxlength: 500 },
      by: { type: String, default: '' }, // admin email for admin/import sources
    },
  },
  { timestamps: true }
);

newsletterSubscriberSchema.index({ status: 1, createdAt: -1 });
newsletterSubscriberSchema.index({ confirmToken: 1 }, { sparse: true });
// Growth analytics: signups per source over a date range.
newsletterSubscriberSchema.index({ source: 1, createdAt: -1 });

module.exports = mongoose.model('NewsletterSubscriber', newsletterSubscriberSchema);
module.exports.STATUSES = STATUSES;
module.exports.SUPPRESSED = SUPPRESSED;
module.exports.SOURCES = SOURCES;
