const mongoose = require('mongoose');

/**
 * One person's place in an automation (the welcome series).
 *
 *   active     waiting for step `step` (an index into automation.steps), due at `nextAt`
 *   completed  every step was queued
 *   exited     the person left the list (unsubscribed, bounced, complained,
 *              erased) before the series ended: `exitReason`
 *
 * The unique (automationId, subscriberId) index makes enroll() idempotent and
 * means a person goes through the series once, even if they leave and come
 * back. Moves are conditional atomic updates in automationService.tick(), so
 * two ticks racing can never queue the same step twice (and the unique
 * (campaignId, subscriberId) index on NewsletterSend backs that up).
 *
 *   lastQueuedAt  when the tick last queued an email for this person. A save
 *                 that re-times the series keeps the planned gap after it.
 *   rev           bumped every time a save re-points the enrollment (steps
 *                 added, removed, reordered or re-timed). The tick only moves
 *                 an enrollment whose rev is still the one it read, so a tick
 *                 that raced a save never advances someone past an email.
 */
const STATUSES = ['active', 'completed', 'exited'];

const enrollmentSchema = new mongoose.Schema(
  {
    automationId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterAutomation', required: true },
    subscriberId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterSubscriber', required: true },
    step: { type: Number, default: 0, min: 0 },
    nextAt: { type: Date, default: null },
    status: { type: String, enum: STATUSES, default: 'active' },
    exitReason: { type: String, default: '' },
    enrolledAt: { type: Date, default: Date.now },
    lastQueuedAt: { type: Date, default: null },
    rev: { type: Number, default: 0 },
    completedAt: { type: Date, default: null },
    exitedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

enrollmentSchema.index({ automationId: 1, subscriberId: 1 }, { unique: true });
// The tick's due query.
enrollmentSchema.index({ automationId: 1, status: 1, nextAt: 1 });
// GDPR erase (subscriberService.remove).
enrollmentSchema.index({ subscriberId: 1 });

module.exports = mongoose.model('NewsletterAutomationEnrollment', enrollmentSchema);
module.exports.STATUSES = STATUSES;
