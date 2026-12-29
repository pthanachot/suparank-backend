const mongoose = require('mongoose');

/**
 * The small icon of a public website, for the rows of reports and dashboards
 * that name it (services/siteIcons). One row per website, shared by everybody:
 * no workspace, no customer.
 *
 * `key` is the only thing the public address takes. It names the website and
 * the exact picture, so a picture never changes under its address.
 * `nextAt` is when the website may be asked again, `claimedUntil` keeps two
 * processes from asking at the same time. A row nobody asked for in months goes
 * away by itself (`dropAt`).
 */
const siteIconSchema = new mongoose.Schema(
  {
    domain: { type: String, required: true, maxlength: 253 },
    status: { type: String, enum: ['pending', 'ok', 'none', 'failed'], default: 'pending' },
    key: { type: String, default: null },
    mime: { type: String, default: null },
    bytes: { type: Buffer, default: null },
    source: { type: String, enum: ['page', 'favicon', 'google', 'seed', null], default: null },
    fetchedAt: { type: Date, default: null },
    nextAt: { type: Date, required: true },
    claimedUntil: { type: Date, required: true },
    dropAt: { type: Date, required: true },
  },
  { versionKey: false }
);

siteIconSchema.index({ domain: 1 }, { unique: true });
siteIconSchema.index({ key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
siteIconSchema.index({ dropAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.SiteIcon || mongoose.model('SiteIcon', siteIconSchema);
