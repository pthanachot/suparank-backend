const mongoose = require('mongoose');

/**
 * An email automation. Today there is one: the welcome series (key 'welcome').
 *
 * Each step IS a NewsletterCampaign with `kind: 'automation'`. While the
 * series is on, every step campaign is `sending` with `materializedAt` set, so
 * the send worker never builds an audience for it and never finishes it.
 * automationService adds one NewsletterSend row per person when their step is
 * due; rendering, tracking, unsubscribe, the throttle, the circuit breaker and
 * the stats all work exactly like a normal issue.
 *
 *   steps[i].delayDays   days after signup (enrolledAt) that step i is due.
 *                        Non-decreasing along the list (service-validated).
 *   version              optimistic concurrency for the admin editor's save.
 *
 * Off: step campaigns are `paused` (pauseReason ''). Enrollments are kept and
 * continue when the series is turned back on. Status changes are made only by
 * services/newsletter/automationService.js.
 */
const KEYS = ['welcome'];
const MAX_STEPS = 6;
const MAX_DELAY_DAYS = 60;

const stepSchema = new mongoose.Schema(
  {
    campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterCampaign', required: true },
    delayDays: { type: Number, required: true, min: 0, max: MAX_DELAY_DAYS },
  },
  { _id: false }
);

const newsletterAutomationSchema = new mongoose.Schema(
  {
    key: { type: String, enum: KEYS, required: true, unique: true },
    enabled: { type: Boolean, default: false },
    steps: { type: [stepSchema], default: [] },
    // When the series was last turned on (shown in the admin).
    enabledAt: { type: Date, default: null },
    version: { type: Number, default: 1 },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('NewsletterAutomation', newsletterAutomationSchema);
module.exports.KEYS = KEYS;
module.exports.MAX_STEPS = MAX_STEPS;
module.exports.MAX_DELAY_DAYS = MAX_DELAY_DAYS;
