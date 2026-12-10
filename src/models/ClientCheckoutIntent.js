const mongoose = require('mongoose');

/**
 * ClientCheckoutIntent (SaaS mode, ships dark) — the server-side record of a
 * tenant client checkout we created.
 *
 * The Connect webhook binds or provisions ONLY from an intent: the org, the
 * workspace, the plan and the price come from this row, never from Stripe
 * session metadata (an agency controls its own Standard account and can write
 * any metadata it likes, SAAS-1 / ISO-4). The intent is created BEFORE
 * stripe.checkout.sessions.create and its id travels in the session metadata
 * (sr_intent) and client_reference_id, so a crash between create and save
 * never strands a paid session.
 *
 * One OPEN intent per workspace (unique partial index): a second checkout for
 * the same workspace expires the earlier Stripe session first, so a client can
 * never pay twice for one workspace through two open sessions (SAAS-6).
 */
const STATUSES = ['open', 'completed', 'expired', 'failed', 'refused'];

const clientCheckoutIntentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    // null = self-serve checkout: the webhook provisions a new workspace.
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },
    agencyPlanId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgencyPlan', required: true },
    priceId: { type: String, required: true },
    connectedAccountId: { type: String, required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    trialDays: { type: Number, default: 0 },
    sessionId: { type: String, default: null, index: true },
    stripeSubscriptionId: { type: String, default: null },
    status: { type: String, enum: STATUSES, default: 'open' },
    refusedReason: { type: String, default: null },
    // When the Stripe session stops accepting payment (we set expires_at).
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

clientCheckoutIntentSchema.index(
  { workspaceId: 1 },
  { unique: true, partialFilterExpression: { status: 'open', workspaceId: { $type: 'objectId' } } }
);
clientCheckoutIntentSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = mongoose.model('ClientCheckoutIntent', clientCheckoutIntentSchema);
module.exports.STATUSES = STATUSES;
