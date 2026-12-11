const mongoose = require('mongoose');

/**
 * One org's claim on a sender domain (D25, EML-2, ISO-12).
 *
 * Every agency's sender domain lives on ONE shared Brevo account, so the
 * BrandConfig.emailDomain field (what the sender identity reads) is not
 * enough to know who may use or delete a domain. This record adds:
 *
 *   createdByOrg       the org whose PUT created the domain on Brevo, or
 *                      null when the domain already existed there (adopted).
 *                      DELETE and org teardown remove the Brevo domain only
 *                      when this org created it and no other org claims it.
 *   verificationToken  per org + domain. An adopted domain (or a contested
 *                      one) only verifies once TXT _wl-verify.<domain>
 *                      carries this token: Brevo's account-level
 *                      "authenticated" state proves nothing about which org
 *                      controls the DNS.
 *   status             pending | verified | removing. 'removing' is a
 *                      tombstone: the org let go of the domain but the Brevo
 *                      delete failed, and the daily re-check retries it.
 *
 * Uniqueness: one record per org + domain, and at most one VERIFIED record
 * per domain (partial unique index, so pending claims never squat a domain).
 */
const emailSenderDomainSchema = new mongoose.Schema(
  {
    domain: { type: String, required: true, trim: true, lowercase: true },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    createdByOrg: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    verificationToken: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'verified', 'removing'],
      default: 'pending',
    },
    verifiedAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    consecutiveFailures: { type: Number, default: 0 },
    lastError: { type: String, default: '' },
  },
  { timestamps: true }
);

emailSenderDomainSchema.index({ organizationId: 1, domain: 1 }, { unique: true });
emailSenderDomainSchema.index(
  { domain: 1 },
  { unique: true, partialFilterExpression: { status: 'verified' }, name: 'domain_verified_unique' }
);
emailSenderDomainSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('EmailSenderDomain', emailSenderDomainSchema);
