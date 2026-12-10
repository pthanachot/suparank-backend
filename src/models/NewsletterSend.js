const mongoose = require('mongoose');

/**
 * One recipient of one campaign: the queue row AND the per-recipient stats.
 *
 *   queued    waiting for the worker
 *   sending   claimed by the worker (claimedAt set)
 *   sent      accepted by the SMTP relay
 *   failed    the relay refused it, or the claim went stale (never retried:
 *             a stale claim may have been delivered, and a duplicate issue is
 *             worse than a missing one)
 *   skipped   the subscriber was no longer subscribed when its turn came
 *   canceled  the campaign was canceled before this row was sent
 *
 * The unique (campaignId, subscriberId) index makes materialization idempotent
 * and makes a double send structurally impossible.
 */
const STATUSES = ['queued', 'sending', 'sent', 'failed', 'skipped', 'canceled'];

const newsletterSendSchema = new mongoose.Schema(
  {
    campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterCampaign', required: true },
    subscriberId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterSubscriber', required: true },
    email: { type: String, required: true },

    status: { type: String, enum: STATUSES, default: 'queued' },
    claimedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    error: { type: String, default: '', maxlength: 500 },
    messageId: { type: String, default: '' },

    openedAt: { type: Date, default: null },
    openCount: { type: Number, default: 0 },
    clickedAt: { type: Date, default: null },
    clickCount: { type: Number, default: 0 },
    unsubscribedAt: { type: Date, default: null },
    bouncedAt: { type: Date, default: null },
    bounceType: { type: String, default: '' }, // 'hard' | 'soft' | 'blocked' | 'invalid'
    complainedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

newsletterSendSchema.index({ campaignId: 1, subscriberId: 1 }, { unique: true });
newsletterSendSchema.index({ campaignId: 1, status: 1 });
newsletterSendSchema.index({ subscriberId: 1, createdAt: -1 });
newsletterSendSchema.index({ messageId: 1 }, { sparse: true });
// Rolling per-minute send budget (sender.js counts sends in the last 60 s).
// Partial on status 'sent': the count query filters on it, and only those
// rows carry a sentAt.
newsletterSendSchema.index({ sentAt: -1 }, { partialFilterExpression: { status: 'sent' } });

module.exports = mongoose.model('NewsletterSend', newsletterSendSchema);
module.exports.STATUSES = STATUSES;
