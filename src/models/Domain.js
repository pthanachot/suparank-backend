const mongoose = require('mongoose');

/**
 * Tenant custom domain (white-label Phase 8).
 *
 * One document per (org, hostname) claim. Lifecycle:
 *
 *   pending_dns  → customer still has to add the CNAME + TXT records
 *   pending_ssl  → DNS verified; Cloudflare is provisioning the cert
 *   active       → serving traffic; host→org resolution uses ONLY this state
 *   failed       → was verified but stopped working (3 failed daily checks,
 *                  or the Branding legal gate). The daily cron re-checks it
 *                  and recovers it automatically (D23).
 *   suspended    → agency offboarded (lifecycleService)
 *   removing     → deleted by the agency but the Cloudflare hostname delete
 *                  failed. The cron retries the delete, then drops the doc
 *                  (DOM-7). It never resolves.
 *
 * D24 hostname claims: a pending (unverified) claim never blocks another
 * org. Only VERIFIED statuses hold the hostname, through the partial unique
 * index on { hostname } where claimed is true. `claimed` is derived from the
 * status on every save (pre-save hook) and set explicitly by the few atomic
 * updates in domainService. Several orgs may hold pending rows for the same
 * hostname; the first to pass the TXT proof wins. Pending rows that never
 * verified are purged after 14 days by the daily cron.
 *
 * MIGRATION: the old schema had `unique: true` on hostname (index
 * hostname_1). Run src/scripts/migrateDomainIndexes.js to drop it, backfill
 * `claimed`/`verifiedAt` and build the new indexes (idempotent).
 *
 * statusDetail carries a human-readable explanation of why the domain is
 * stuck in its current state (missing TXT, wrong CNAME target, CF error…).
 */
const CLAIMED_STATUSES = ['pending_ssl', 'active', 'failed', 'suspended', 'removing'];

const domainSchema = new mongoose.Schema(
  {
    hostname: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    status: {
      type: String,
      enum: ['pending_dns', 'pending_ssl', 'active', 'failed', 'suspended', 'removing'],
      default: 'pending_dns',
    },
    // True while the status holds the hostname (CLAIMED_STATUSES). Backs the
    // partial unique index below.
    claimed: { type: Boolean, default: false },
    statusDetail: { type: String, default: '' },
    // 32-hex token the customer publishes as a TXT record to prove control
    verificationToken: { type: String, required: true },
    // When the TXT ownership proof last passed (null = never verified).
    verifiedAt: { type: Date, default: null },
    // Primary domain: the org's canonical base URL for emailed links
    isPrimary: { type: Boolean, default: false },
    lastCheckedAt: { type: Date, default: null },
    // Cloudflare Custom Hostname id (empty until SSL provisioning starts)
    cloudflareId: { type: String, default: '' },
    // D23: consecutive failed daily checks of a live domain. Demoted to
    // 'failed' at 3. lastFailureDay (UTC YYYY-MM-DD) makes the increment
    // count once per day even when several instances run the cron.
    consecutiveFailures: { type: Number, default: 0 },
    lastFailureDay: { type: String, default: '' },
    // Why the domain is 'failed': 'dns' (routing/SSL checks), 'legal'
    // (Branding gate). '' otherwise.
    failureReason: { type: String, default: '' },
    demotedAt: { type: Date, default: null },
    // D23: when a domain the daily check turned off started working again.
    recoveredAt: { type: Date, default: null },
  },
  { timestamps: true }
);

domainSchema.pre('save', function deriveClaimed() {
  this.claimed = CLAIMED_STATUSES.includes(this.status);
});

domainSchema.index({ organizationId: 1 });
// One row per org per hostname (also serves hostname lookups).
domainSchema.index(
  { hostname: 1, organizationId: 1 },
  { unique: true, name: 'hostname_org_unique' }
);
// A hostname can be held by only one org once verified (D24).
domainSchema.index(
  { hostname: 1 },
  { unique: true, partialFilterExpression: { claimed: true }, name: 'hostname_claimed_unique' }
);
// Daily cron: status sweeps and the stale pending purge.
domainSchema.index({ status: 1, createdAt: 1 });

const Domain = mongoose.model('Domain', domainSchema);
Domain.CLAIMED_STATUSES = CLAIMED_STATUSES;

module.exports = Domain;
