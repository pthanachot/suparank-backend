const mongoose = require('mongoose');
const crypto = require('crypto');

/**
 * Suppression tombstone: "this address asked not to be emailed".
 *
 * Written when a subscriber is erased (GDPR delete), because the erase removes
 * the only row that recorded the opt-out. Without it an admin add or a CSV
 * import could put the address straight back on the list. Every erased
 * address gets one: an erase request itself means "stop emailing me".
 *
 * Only a SHA-256 of the normalized (trimmed, lowercased) address is stored, so
 * the erased address itself is not kept in clear.
 *
 * Effect (services/newsletter/subscriberService.js):
 *   - admin add: 409 { code: 'suppressed' }
 *   - CSV import: skipped (counted as suppressed)
 *   - public signup: allowed, but ONLY through double opt-in (even when
 *     double opt-in is off). A successful confirmation deletes the tombstone:
 *     the person proved the mailbox and asked to come back.
 */
const REASONS = ['unsubscribed', 'bounced', 'complained', 'erased'];

const newsletterSuppressionSchema = new mongoose.Schema(
  {
    emailHash: { type: String, required: true, unique: true },
    reason: { type: String, enum: REASONS, default: 'erased' },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

/** sha256 hex of the normalized address. */
function hashEmail(email) {
  return crypto.createHash('sha256').update(String(email ?? '').trim().toLowerCase()).digest('hex');
}

module.exports = mongoose.model('NewsletterSuppression', newsletterSuppressionSchema);
module.exports.REASONS = REASONS;
module.exports.hashEmail = hashEmail;
