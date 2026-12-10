const mongoose = require('mongoose');

/**
 * A saved audience: a named rule set over newsletter subscribers.
 *
 * `rules` = { match: 'all'|'any', conditions: [{ field, op, value }] } (1 to
 * 10 conditions). The shape is validated by segmentService.cleanRules and is
 * the SAME shape a campaign stores inline in `audience.rules` (audience type
 * 'rules', e.g. "resend to non-openers"). Rules are evaluated when they are
 * used (count, preview, the worker's materialize), so relative dates like
 * "opened within 30 days" always mean "30 days before now".
 *
 * A campaign points at a segment with `audience: { type: 'segment', segmentId }`.
 * Deleting a segment is refused while a draft or scheduled campaign uses it;
 * every other campaign that used it keeps a frozen copy of the rules.
 */
const newsletterSegmentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 80 },
    // Lowercased, trimmed name: unique, so two segments never share a label.
    nameKey: { type: String, required: true, maxlength: 80 },
    description: { type: String, default: '', maxlength: 300 },
    rules: { type: mongoose.Schema.Types.Mixed, required: true },
    createdBy: { type: String, default: '' },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

newsletterSegmentSchema.index({ nameKey: 1 }, { unique: true });

module.exports = mongoose.model('NewsletterSegment', newsletterSegmentSchema);
