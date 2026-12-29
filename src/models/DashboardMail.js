const mongoose = require('mongoose');

/**
 * One e-mail of one dashboard for one period ('2026-12', or '2026-W53' for a
 * week). The unique index is the promise "at most once": every server process
 * works on the same row, and each person is claimed before their e-mail goes
 * out (services/dashboards/mail/tick.js).
 *
 *   waiting   it is time, or it is tried again at `nextTryAt`
 *   sending   a process works on it until `leaseUntil`
 *   sent      everybody who should get it has it
 *   partly    some have it, for others it failed or is not known
 *   failed    nobody has it
 *   skipped   it was not sent, `reason` says why
 *
 * A person: pending -> sending -> sent | failed | uncertain, or skipped.
 * `uncertain`: the process or the connection ended in the middle. It may have
 * arrived, so it is never sent again.
 */
const recipientSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'sending', 'sent', 'failed', 'skipped', 'uncertain'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    claimedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    messageId: { type: String, default: null },
    // A code for `skipped` (unsubscribed, removed) and a short text for `failed`.
    note: { type: String, default: null },
  },
  { _id: false }
);

const dashboardMailSchema = new mongoose.Schema(
  {
    dashboardId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClientDashboard', required: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    period: { type: String, required: true },
    every: { type: String, enum: ['month', 'week'], required: true },
    sendAt: { type: Date, required: true },
    status: { type: String, enum: ['waiting', 'sending', 'sent', 'partly', 'failed', 'skipped'], default: 'waiting' },
    reason: { type: String, default: null },
    nextTryAt: { type: Date, required: true },
    // How often the numbers were not complete yet.
    waits: { type: Number, default: 0 },
    leaseUntil: { type: Date, default: null },
    leaseOwner: { type: String, default: null },
    recipients: { type: [recipientSchema], default: [] },
    sentAt: { type: Date, default: null },
    // Addresses of people are not kept for ever.
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

dashboardMailSchema.index({ dashboardId: 1, period: 1 }, { unique: true });
dashboardMailSchema.index({ status: 1, nextTryAt: 1 });
dashboardMailSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('DashboardMail', dashboardMailSchema);
