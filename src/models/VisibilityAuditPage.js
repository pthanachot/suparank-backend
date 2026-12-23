const mongoose = require('mongoose');

/**
 * VisibilityAuditPage: an agency's public "AI visibility audit" page and the
 * settings of the whole feature for one organization (aud/SPEC.md).
 *
 * One row per organization. `slug` is unique across the platform, because the
 * platform host serves every agency's page at /audit/<slug>. The page answers
 * 404 while `live` is false.
 *
 * Secrets: `webhook.secretEnc` is sealed with reportEmailService.sealSecret
 * and is never returned by the API (only once, right after it is created).
 */
const visibilityAuditPageSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    slug: { type: String, required: true, lowercase: true, trim: true, maxlength: 60 },
    live: { type: Boolean, default: false },
    // First time the page went live (setup checklist, never cleared).
    firstLiveAt: { type: Date, default: null },

    // ── Page text (null = the default copy) ──
    headline: { type: String, default: null, maxlength: 120 },
    subheadline: { type: String, default: null, maxlength: 240 },
    buttonText: { type: String, default: null, maxlength: 40 },

    // ── Form ──
    askPhone: { type: Boolean, default: false },
    askName: { type: Boolean, default: true },
    // Prefilled on the form, the visitor can change them. ?service= &area= win.
    defaultService: { type: String, default: null, maxlength: 80 },
    defaultArea: { type: String, default: null, maxlength: 80 },
    defaultCountryCode: { type: String, default: 'US', uppercase: true, maxlength: 2 },
    // 'page' = the full report opens on the page; 'email' = the page shows the
    // result and one answer, the full report opens from the emailed link only.
    revealMode: { type: String, enum: ['page', 'email'], default: 'page' },

    // ── The call to action ──
    bookingUrl: { type: String, default: null, maxlength: 2048 },
    bookingLabel: { type: String, default: null, maxlength: 40 },
    replyToEmail: { type: String, default: null, maxlength: 254 },

    // ── What the agency sells (shown beside each fix, and at the end) ──
    services: {
      access: { type: String, default: null, maxlength: 160 },
      listings: { type: String, default: null, maxlength: 160 },
      content: { type: String, default: null, maxlength: 160 },
      trust: { type: String, default: null, maxlength: 160 },
    },
    offer: {
      title: { type: String, default: null, maxlength: 80 },
      body: { type: String, default: null, maxlength: 400 },
      price: { type: String, default: null, maxlength: 40 },
    },

    // ── Legal (privacyUrl falls back to the brand's; one is needed to go live) ──
    legalName: { type: String, default: null, maxlength: 120 },
    privacyUrl: { type: String, default: null, maxlength: 2048 },
    postalAddress: { type: String, default: null, maxlength: 240 },

    // ── Spend protection ──
    // Audits started by visitors per UTC day. The rest of the month's
    // allowance stays for the agency's own runs. null = the agency has not
    // chosen: the number follows its plan (config.defaultDailyCap).
    publicDailyCap: { type: Number, default: null, min: 1, max: 200 },

    // ── Webhook (one https URL; HighLevel, Zapier, Make) ──
    webhook: {
      url: { type: String, default: null, maxlength: 2048 },
      secretEnc: { type: String, default: null },
      enabled: { type: Boolean, default: false },
      // Consecutive failed events; at 10 the hook is paused (pausedReason).
      failures: { type: Number, default: 0 },
      pausedReason: { type: String, enum: ['gone', 'failing', null], default: null },
      lastStatus: { type: Number, default: null },
      lastAt: { type: Date, default: null },
    },

    // ── Funnel counters (all time; no visitor data) ──
    funnel: {
      views: { type: Number, default: 0 },
      step2: { type: Number, default: 0 },
      submitted: { type: Number, default: 0 },
    },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, minimize: false }
);

visibilityAuditPageSchema.index({ organizationId: 1 }, { unique: true });
visibilityAuditPageSchema.index({ slug: 1 }, { unique: true });

module.exports = mongoose.model('VisibilityAuditPage', visibilityAuditPageSchema);
