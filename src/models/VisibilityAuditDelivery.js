const mongoose = require('mongoose');

/**
 * VisibilityAuditDelivery: one webhook event to one agency URL (aud/SPEC.md).
 *
 * At-least-once: the receiver de-duplicates on `eventId` (sent as
 * X-Webhook-Id), which stays the same across retries. `payload` is frozen when
 * the event happens. Rows expire after 30 days.
 */
const visibilityAuditDeliverySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    leadId: { type: mongoose.Schema.Types.ObjectId, default: null },
    auditId: { type: mongoose.Schema.Types.ObjectId, default: null },
    event: {
      type: String,
      required: true,
      enum: ['lead.created', 'report.ready', 'report.viewed', 'booking.clicked', 'lead.converted', 'test'],
    },
    eventId: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },

    state: { type: String, enum: ['pending', 'sending', 'sent', 'failed'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    runAt: { type: Date, default: () => new Date() },
    claimedAt: { type: Date, default: null },
    // What the agency may see: a status code and a fixed reason. Never the
    // response body (with a URL they choose, that is a way to read our network).
    httpStatus: { type: Number, default: null },
    reason: { type: String, default: null, maxlength: 60 },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

visibilityAuditDeliverySchema.index({ eventId: 1 }, { unique: true });
visibilityAuditDeliverySchema.index({ state: 1, runAt: 1 });
visibilityAuditDeliverySchema.index({ organizationId: 1, createdAt: -1 });
visibilityAuditDeliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

module.exports = mongoose.model('VisibilityAuditDelivery', visibilityAuditDeliverySchema);
