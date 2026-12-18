const mongoose = require('mongoose');

/**
 * Card fingerprints that already started a platform trial (px/SPEC.md P11).
 * A second trial on the same card ends at once (trial_end: 'now'), so the
 * card is charged immediately. Unique on fingerprint.
 */
const trialFingerprintSchema = new mongoose.Schema(
  {
    fingerprint: { type: String, required: true, unique: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    stripeSubscriptionId: { type: String, default: null },
    // Deploy review: the Stripe mode of the trial (null = test).
    livemode: { type: Boolean, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('TrialFingerprint', trialFingerprintSchema);
