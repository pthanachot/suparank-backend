const mongoose = require('mongoose');

/**
 * VisibilityAuditSuppression: "stop these emails" for one agency's audit
 * emails (aud/SPEC.md). ReportEmailSuppression cannot hold it: that one needs a
 * workspace, and a prospect has none.
 */
const visibilityAuditSuppressionSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
  },
  { timestamps: true }
);

visibilityAuditSuppressionSchema.index({ organizationId: 1, email: 1 }, { unique: true });

module.exports = mongoose.model('VisibilityAuditSuppression', visibilityAuditSuppressionSchema);
