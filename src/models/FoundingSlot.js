const mongoose = require('mongoose');

/**
 * Founding offer slots (px/SPEC.md P13): the first 50 Agency subscriptions
 * lock $299 + $19 per extra client for 24 months. One row per claimed slot;
 * both `slot` and `organizationId` are unique, so a slot is claimed once and an
 * org holds at most one.
 */
const foundingSlotSchema = new mongoose.Schema(
  {
    slot: { type: Number, required: true, unique: true, min: 1 },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    stripeSubscriptionId: { type: String, default: null },
    claimedAt: { type: Date, default: Date.now },
    lockedUntil: { type: Date, required: true },
    caseStudyAgreed: { type: Boolean, default: false },
    // true when the 50 were already gone at webhook time (a race) and the
    // claim was honoured anyway (slot > FOUNDING_SLOTS). Ops alert raised.
    overflow: { type: Boolean, default: false },
    // Deploy review: the Stripe mode of the claim. Test-mode claims (the
    // pre-cutover production key) never use up the live 50. null = test.
    livemode: { type: Boolean, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('FoundingSlot', foundingSlotSchema);
