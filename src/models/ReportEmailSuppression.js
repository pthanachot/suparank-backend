const mongoose = require('mongoose');

/**
 * An address that must never get this workspace's monthly report email again
 * (Report Builder v2). Written by the public unsubscribe link (and later by
 * bounce or complaint handling). Permanent per workspace: removing and
 * re-adding a contact cannot bypass it, and the contacts API answers 409
 * "This person unsubscribed." Checked when recipients are resolved and again
 * right before each send.
 *
 * Scoped to one workspace on purpose: a client who stops one agency report
 * keeps any other workspace's, and a member's global email preference is
 * never flipped by it.
 */
const reportEmailSuppressionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
    },
    email: { type: String, required: true, lowercase: true, trim: true },
    reason: {
      type: String,
      enum: ['unsubscribed', 'bounced', 'complaint'],
      default: 'unsubscribed',
    },
    // 'link' = the visible footer link (public page), 'one_click' = the
    // RFC 8058 List-Unsubscribe-Post request a mail client sends.
    source: { type: String, default: 'link' },
    at: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

reportEmailSuppressionSchema.index({ workspaceId: 1, email: 1 }, { unique: true });

module.exports = mongoose.model('ReportEmailSuppression', reportEmailSuppressionSchema);
