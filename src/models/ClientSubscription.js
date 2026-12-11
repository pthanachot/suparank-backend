const mongoose = require('mongoose');

/**
 * ClientSubscription (Phase 16) — a client's paid subscription to an AgencyPlan.
 *
 * Money flows to the AGENCY'S connected Stripe account (Connect Standard); this
 * subscription never touches the platform credit system. The Stripe objects
 * (`stripeSubscriptionId`, `stripeCustomerId`) live ON THE CONNECTED ACCOUNT.
 * `connectedAccountId` is denormalized from the agency Organization so Connect
 * webhooks (which carry `event.account`) can route to the right subscription
 * without an extra Organization lookup.
 *
 * Conceptually one subscription per workspace, but `workspaceId` is intentionally
 * NOT unique: a workspace may have a canceled sub followed by a fresh one. The
 * "one LIVE subscription per workspace" invariant is enforced in application
 * logic: one open ClientCheckoutIntent per workspace (unique index) at checkout,
 * and the Connect webhook cancels and refunds a second live sub (SAAS-6).
 *
 * Rows are written only by the Connect webhook (from a ClientCheckoutIntent)
 * and by services/clientBilling.js. Status lists live in clientBilling
 * (ACCESS_STATUSES, LIVE_STATUSES).
 */
const clientSubscriptionSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
      // The AGENCY that owns the plan / connected account.
    },
    agencyPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AgencyPlan',
      required: true,
    },
    stripeSubscriptionId: {
      type: String,
      default: null,
      // Subscription id ON the connected account. unique+sparse index below.
    },
    stripeCustomerId: {
      type: String,
      default: null,
      // Customer id ON the connected account.
    },
    connectedAccountId: {
      type: String,
      default: null,
      // Denormalized agency Stripe account id (acct_…) for webhook routing.
    },
    clientEmail: { type: String, default: null },
    // Stripe statuses map 1:1 (unpaid and incomplete_expired are kept distinct:
    // an unpaid sub can come back to active once its invoice is paid).
    // 'detached' is OURS: the billing link between this sub and its workspace
    // ended on purpose (agency detached billing, workspace deleted or moved,
    // org torn down, the agency removed the platform from its Stripe account).
    // A detached row never grants access and never locks the workspace, and
    // later Stripe events for it only refresh the snapshot fields.
    status: {
      type: String,
      enum: [
        'trialing', 'active', 'past_due', 'canceled', 'incomplete', 'paused',
        'unpaid', 'incomplete_expired', 'detached',
      ],
      default: 'incomplete',
    },
    currentPeriodEnd: { type: Date, default: null },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    canceledAt: { type: Date, default: null },
    // First time this sub reached an access-granting status (active, trialing,
    // past_due). A workspace is client-locked only by a sub that once granted
    // access: a checkout that never got paid must not lock anything (ISO-5).
    accessGrantedAt: { type: Date, default: null },
    // Why the billing link ended (detached / canceled by us). Free text code.
    endedReason: { type: String, default: null },
    // The checkout intent (ClientCheckoutIntent) this sub came from.
    checkoutIntentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // Price snapshot from the Stripe subscription item (SAAS-15). MRR is
    // computed from it: Stripe keeps billing a sub on its original price
    // after the agency edits the plan. Amount is in the smallest unit.
    priceId: { type: String, default: null },
    unitAmount: { type: Number, default: null },
    currency: { type: String, default: null, lowercase: true },
    interval: { type: String, default: null },
    intervalCount: { type: Number, default: null },
    quantity: { type: Number, default: null },
  },
  { timestamps: true }
);

// workspaceId is already indexed via `index: true` on the field above.
clientSubscriptionSchema.index({ stripeSubscriptionId: 1 }, { unique: true, sparse: true });
clientSubscriptionSchema.index({ organizationId: 1, status: 1 });
clientSubscriptionSchema.index({ connectedAccountId: 1, status: 1 });

module.exports = mongoose.model('ClientSubscription', clientSubscriptionSchema);
