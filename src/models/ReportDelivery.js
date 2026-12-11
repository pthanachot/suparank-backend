const mongoose = require('mongoose');

/**
 * One monthly report email for one workspace and one period (Report Builder
 * v2): the state machine, the approval record and the idempotency record of
 * who got it. Unique { workspaceId, period }, so two instances racing the
 * hourly tick can only ever create one.
 *
 * status:
 *   scheduled         created at reviewAt (sendDay - 1), waiting to prepare
 *   preparing         claimed by a tick (lease) while the snapshot is checked
 *   ready_for_review  waiting for an owner or admin to approve
 *   approved          will send at sendAt (auto-approved when the schedule
 *                     does not ask for approval)
 *   paused            held by the agency; never sends until resumed
 *   sending           claimed by a tick (lease) while recipients are emailed
 *   sent              every recipient sent or skipped
 *   partially_sent    some sent, some failed or uncertain
 *   failed            nothing sent
 *   skipped           not sent on purpose (skipReason)
 *   expired           never approved or resumed within 14 days of sendAt
 *
 * Every transition is a compare-and-set on `status` (findOneAndUpdate with
 * the expected status in the filter); the two working states carry a lease
 * (leaseUntil + leaseOwner) so a crashed instance's work is picked up again.
 *
 * approvedBinding pins what was approved: the snapshot's generatedAt, a hash
 * of its commentary, and the design (id + version) the link renders. If any
 * of them changed before the send, a human-approved delivery goes back to
 * ready_for_review (changedAfterApproval) and nothing is sent; an
 * auto-approved one re-binds.
 *
 * recipients[] is the at-most-once ledger: each row is claimed with a
 * compare-and-set (pending|failed -> sending, attempts + 1) right before its
 * email. A row stuck in 'sending' (the process died after the claim, maybe
 * after the mail server took the message) becomes 'uncertain' and is never
 * resent automatically. Transport errors make a row 'failed', retried on
 * later ticks up to MAX_ATTEMPTS. Every send pass (first pass, retry, after a
 * re-approval) works out who is eligible again: a pending or failed row whose
 * person was removed (or opted out, or the setting that included them was
 * turned off) becomes 'skipped' with lastError 'removed' ('unsubscribed' when
 * suppressed). Rows are only added before anyone got the email.
 *
 * A 'partially_sent' or 'failed' delivery can be paused (pausedFrom keeps
 * it): its retries stop until it is resumed, and it goes back to that status
 * once its retry window (expireAt) is over.
 *
 * When the delivery's share link is gone (turned off, or replaced in the
 * Share modal) a retry never publishes the report again. If nobody can have
 * the email yet, the month goes back to 'ready_for_review' (reopenReason
 * 'link_revoked', approval and link cleared); otherwise the rest are skipped
 * (skipReason 'link_revoked').
 *
 * shareTokenEnc holds the raw token of the delivery's share link, AES-GCM
 * sealed (reportEmailService.sealSecret), so a retry or a manual resend
 * reuses the link the first recipients already got instead of rotating it.
 */
const recipientSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    kind: { type: String, enum: ['contact', 'member', 'owner'], required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    status: {
      type: String,
      enum: ['pending', 'sending', 'sent', 'failed', 'skipped', 'uncertain'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    messageId: { type: String, default: null },
  },
  { _id: false }
);

const bindingSchema = new mongoose.Schema(
  {
    snapshotGeneratedAt: { type: Date, default: null },
    commentaryHash: { type: String, default: null },
    designId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReportDesign', default: null },
    designVersion: { type: Number, default: null },
    // reportDesignService.publicSignature of the design's doc: what a client
    // is shown. When both bindings carry it, the send compares it instead of
    // the version, so editor-only edits (a guide, a layer name, a group, a
    // lock) after approval do not send the email back to review. Null in
    // bindings stamped before it existed (they keep version semantics).
    designSig: { type: String, default: null },
  },
  { _id: false }
);

const STATUSES = [
  'scheduled',
  'preparing',
  'ready_for_review',
  'approved',
  'paused',
  'sending',
  'sent',
  'partially_sent',
  'skipped',
  'expired',
  'failed',
];

// 'link_revoked': the agency stopped sharing the report (or replaced its
// link) after the first emails went out; a retry never publishes it again
// and the rest are skipped. Before anyone got it, the month goes back to
// review instead (reopenReason).
const SKIP_REASONS = [
  'no_data',
  'disabled',
  'locked',
  'no_recipients',
  'legacy_sent',
  'org_inactive',
  'workspace_gone',
  'link_revoked',
];

const reportDeliverySchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    // The month the report covers, 'YYYY-MM'. It is emailed the month after.
    period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    scheduleSnapshot: {
      sendDay: { type: Number, default: 4 },
      sendHourUtc: { type: Number, default: 13 },
      requireApproval: { type: Boolean, default: false },
    },
    reviewAt: { type: Date, required: true },
    sendAt: { type: Date, required: true },
    expireAt: { type: Date, required: true },

    status: { type: String, enum: STATUSES, default: 'scheduled' },
    skipReason: { type: String, enum: [...SKIP_REASONS, null], default: null },
    leaseUntil: { type: Date, default: null },
    leaseOwner: { type: String, default: null },

    // Prepare: the snapshot the review is about.
    preparedAt: { type: Date, default: null },
    snapshotId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReportSnapshot', default: null },
    snapshotGeneratedAt: { type: Date, default: null },
    // The design the email link renders (null = classic layout).
    designId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReportDesign', default: null },

    // Approval
    approvedBinding: { type: bindingSchema, default: null },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedByName: { type: String, default: null },
    autoApproved: { type: Boolean, default: false },
    changedAfterApproval: { type: Boolean, default: false },
    pausedAt: { type: Date, default: null },
    pausedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    pausedFrom: { type: String, enum: [...STATUSES, null], default: null },
    // Why a month went back to review on its own. 'link_revoked': its share
    // link was turned off or replaced before anyone got the email, so a
    // person approves again (that send mints a new link). Approving clears it.
    reopenReason: { type: String, enum: ['link_revoked', null], default: null },

    // Agency notifications, each claimed once (null -> now) before it sends.
    reviewNotifiedAt: { type: Date, default: null },
    reminderSentAt: { type: Date, default: null },
    changeNotifiedAt: { type: Date, default: null },

    // The delivery's one share link (rotateShare), reused by retries.
    shareId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReportShare', default: null },
    shareTokenEnc: { type: String, default: null },

    recipients: { type: [recipientSchema], default: [] },
    sentAt: { type: Date, default: null },
    expiredAt: { type: Date, default: null },
  },
  { timestamps: true }
);

reportDeliverySchema.index({ workspaceId: 1, period: 1 }, { unique: true });
// The tick's claim queries.
reportDeliverySchema.index({ status: 1, sendAt: 1 });
reportDeliverySchema.index({ status: 1, reviewAt: 1 });

reportDeliverySchema.statics.STATUSES = STATUSES;
reportDeliverySchema.statics.SKIP_REASONS = SKIP_REASONS;

module.exports = mongoose.model('ReportDelivery', reportDeliverySchema);
