const mongoose = require('mongoose');

// Every status Stripe can put on a subscription.
const SUBSCRIPTION_STATUSES = [
  'active', 'canceled', 'past_due', 'trialing', 'incomplete',
  'unpaid', 'paused', 'incomplete_expired',
];

const subscriptionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: false, // Will become required after migration
      index: true,
      unique: true,
      sparse: true, // Allow null during migration
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false, // Kept as billing contact / creator — no longer the lookup key
    },
    stripeCustomerId: { type: String, default: null },
    stripeSubscriptionId: { type: String, default: null },
    planId: {
      type: String,
      enum: [
        'free',
        'standard-monthly', 'standard-yearly',
        'professional-monthly', 'professional-yearly',
        'agency-monthly', 'agency-yearly',
        // Legacy aliases — keep for existing subscribers
        'pro-monthly', 'pro-yearly',
      ],
      required: true,
    },
    // D31: every Stripe subscription status. Missing values ('unpaid' at the
    // end of dunning) used to make sub.save() throw, so the webhook answered
    // 500 for days and the row stayed past_due.
    status: {
      type: String,
      enum: SUBSCRIPTION_STATUSES,
      default: 'active',
    },
    // D4: when the row entered past_due. The dunning grace (tierService) is
    // measured from here, so a subscription Stripe leaves past_due forever
    // cannot keep the paid tier forever. Cleared when the status changes.
    pastDueSince: { type: Date, default: null },
    // D31 ordering: Stripe `event.created` (ms) of the last subscription or
    // invoice event applied to this row. Older events are skipped.
    lastStripeEventAt: { type: Date, default: null },
    // Wave 5 Phase 3 (§9 F4): which in-app surface produced this subscription —
    // the `?src=` on the upgrade link, carried through checkout into Stripe
    // metadata. Stripe keeps it too, but only the AuditLog held it locally and
    // that TTLs at 180 days, so attribution older than half a year became
    // unanswerable without calling Stripe. Written once, at acquisition: later
    // plan changes must not overwrite where the customer originally came from.
    surface: { type: String, default: null },
    currentPeriodStart: Date,
    currentPeriodEnd: Date,
    cancelAtPeriodEnd: { type: Boolean, default: false },
    canceledAt: Date,
    // 'account_deletion' when DELETE /api/users/me set the cancel; cancel-deletion
    // only reverses that one (V-BS-16).
    cancelReason: { type: String, default: null },
    // D18d: set by an ownership transfer (the billing contact moved to the
    // new owner). The billing page shows a one-time "Billing contact changed.
    // Check the payment method." notice while seenAt is empty or older.
    billingContactChangedAt: { type: Date, default: null },
    billingContactNoticeSeenAt: { type: Date, default: null },
    purchasedExtraSeats: { type: Number, default: 0 },
    stripeExtraSeatItemId: { type: String, default: null },
    extraSeatsUpdatedAt: { type: Date, default: null },
    // ── Extra clients (px/SPEC.md P6, K3) ──
    // Agency add-on: each extra client is +1 workspace, +10 daily prompts and
    // +100 new prompts per month (tierService.getOrgTierConfig overlay).
    purchasedExtraClients: { type: Number, default: 0, min: 0 },
    stripeExtraClientItemId: { type: String, default: null },
    extraClientsUpdatedAt: { type: Date, default: null },
    // ── Trial (P11, K3) ──
    trialStartedAt: { type: Date, default: null },
    trialEndsAt: { type: Date, default: null },
    trialConvertedAt: { type: Date, default: null },
    // Fingerprint of the card the trial was started with (abuse guard).
    cardFingerprint: { type: String, default: null },
    // Deploy review: Stripe's livemode of this subscription (null on rows
    // written before the field: all test mode, production ran a test key).
    livemode: { type: Boolean, default: null },
    // trial_will_end email sent for this trial end (idempotency).
    trialEndingNotifiedFor: { type: Date, default: null },
    // ── Founding offer (P13, K3) ──
    // A promise to keep this subscription off any price migration until
    // lockedUntil. Same Stripe prices as list today.
    foundingLock: {
      type: new mongoose.Schema({
        slot: Number,
        claimedAt: Date,
        lockedUntil: Date,
        planPriceId: String,
        extraClientPriceId: String,
        caseStudyAgreed: { type: Boolean, default: false },
      }, { _id: false }),
      default: null,
    },
    // ── Refunds and risk (P12) ──
    refunds: [
      {
        refundId: String,
        invoiceId: String,
        paymentIntentId: String,
        amount: Number, // USD
        currency: String,
        usage: Number, // 0..1 at the time of the refund
        reason: String, // 'usage_policy' | 'early_fraud_warning' | 'stripe'
        actorUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    // Set by charge.dispute.created; cleared by an admin. New paid usage on
    // Agency is held while it is set (billing alert raised).
    disputedAt: { type: Date, default: null },
    riskFlag: { type: String, default: null }, // 'dispute' | 'early_fraud_warning'
    defaultPaymentMethod: {
      brand: String,
      last4: String,
      expMonth: Number,
      expYear: Number,
    },
    paymentHistory: [
      {
        invoiceId: String,
        number: String,
        amount: Number,
        currency: { type: String, default: 'USD' },
        status: String,
        description: String,
        invoiceUrl: String,
        pdfUrl: String,
        date: Date,
        // P12: what a refund needs (charge.refunded marks the row refunded).
        paymentIntentId: String,
        chargeId: String,
        amountRefunded: Number, // USD
        billingReason: String,
      },
    ],
  },
  { timestamps: true }
);

// D4: stamp the start of dunning on save paths (webhooks, billing sync).
// Paths that use findOneAndUpdate set pastDueSince themselves.
subscriptionSchema.pre('save', function stampPastDueSince() {
  if (!this.isModified('status')) return;
  if (this.status === 'past_due') {
    if (!this.pastDueSince) this.pastDueSince = new Date();
  } else {
    this.pastDueSince = null;
  }
});

subscriptionSchema.index({ stripeCustomerId: 1 });
subscriptionSchema.index({ stripeSubscriptionId: 1 }, { unique: true, sparse: true });
subscriptionSchema.index({ organizationId: 1, status: 1 });

const Subscription = mongoose.model('Subscription', subscriptionSchema);
Subscription.SUBSCRIPTION_STATUSES = SUBSCRIPTION_STATUSES;
module.exports = Subscription;
