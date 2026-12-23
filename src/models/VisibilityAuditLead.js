const mongoose = require('mongoose');

/**
 * VisibilityAuditLead: one prospect of one agency (aud/SPEC.md).
 *
 * It belongs to the ORGANIZATION, never to a workspace: there is on purpose no
 * `workspaceId` field, so deleting or moving a converted client's workspace
 * leaves the lead (and its first audit) with the agency.
 *
 * Personal data: email, contactName, phone, consent. Removed with the lead,
 * with the organization (orgTeardown) and by the retention job.
 */
const eventSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      enum: [
        'submitted', 'added', 'waiting', 'started', 'report_ready', 'failed',
        'emailed', 'report_viewed', 'answers_opened', 'booking_clicked',
        'removed_by_prospect', 'status_changed', 'converted',
      ],
    },
    at: { type: Date, required: true },
    auditId: { type: mongoose.Schema.Types.ObjectId, default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // Small plain values only: { from, to } for status_changed.
    data: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { _id: false }
);

const visibilityAuditLeadSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    // 'form' = the prospect asked on the public page; 'agency' = the agency
    // ran the audit itself (cold outreach). Agency leads never get our emails.
    source: { type: String, enum: ['form', 'agency'], required: true },

    // ── The business ──
    host: { type: String, required: true, maxlength: 253 },
    businessName: { type: String, default: null, maxlength: 120 },
    service: { type: String, required: true, maxlength: 80 },
    area: { type: String, default: null, maxlength: 80 },
    countryCode: { type: String, required: true, uppercase: true, maxlength: 2 },
    // The visitor's own question or the agency's edited list. Kept here so a
    // waiting lead is still asked it when the agency presses Run.
    customQuestions: { type: [String], default: [] },

    // ── The person ──
    email: { type: String, default: null, lowercase: true, trim: true, maxlength: 254 },
    contactName: { type: String, default: null, maxlength: 80 },
    phone: { type: String, default: null, maxlength: 40 },
    // What the prospect ticked, with the exact text they saw.
    consent: {
      marketing: { type: Boolean, default: false },
      text: { type: String, default: null, maxlength: 1000 },
      at: { type: Date, default: null },
      page: { type: String, default: null, maxlength: 500 },
    },
    // Every answer they gave, oldest first, 20 at most. `verified` false: the
    // form came again and we cannot tell if it was the same person, so
    // `consent` above was not changed.
    consentLog: {
      type: [new mongoose.Schema({
        marketing: { type: Boolean, default: false },
        text: { type: String, default: null, maxlength: 1000 },
        at: { type: Date, required: true },
        page: { type: String, default: null, maxlength: 500 },
        verified: { type: Boolean, default: true },
      }, { _id: false })],
      default: [],
    },
    // Keyed hash of the sender's address and email, for "the same form again
    // within a minute" (createAudit.js). Never read for anything else, and
    // removed after a day (createAudit.forgetSenders).
    sentFrom: {
      type: new mongoose.Schema({ key: String, at: Date }, { _id: false }),
      default: undefined,
      select: false,
    },
    // utm_source / utm_campaign / ref of the page visit, plain short strings.
    attribution: {
      source: { type: String, default: null, maxlength: 120 },
      medium: { type: String, default: null, maxlength: 120 },
      campaign: { type: String, default: null, maxlength: 120 },
      referrerHost: { type: String, default: null, maxlength: 253 },
      embedded: { type: Boolean, default: false },
    },
    // "What is one more customer worth to you?" typed by the prospect.
    customerValue: { type: Number, default: null, min: 0, max: 100000000 },
    currency: { type: String, default: null, maxlength: 3 },

    // ── Pipeline ──
    status: { type: String, enum: ['new', 'contacted', 'booked', 'won', 'lost'], default: 'new' },
    notes: { type: String, default: '', maxlength: 4000 },
    // Nothing scanned yet: the month's allowance or the day's cap was used up.
    waiting: { type: Boolean, default: false },
    waitingReason: { type: String, enum: ['allowance', 'daily_cap', 'budget', null], default: null },
    latestAuditId: { type: mongoose.Schema.Types.ObjectId, ref: 'VisibilityAudit', default: null },
    // Copied from the latest finished audit so the list can sort and filter.
    latest: {
      state: { type: String, enum: ['queued', 'running', 'done', 'failed', null], default: null },
      score: { type: Number, default: null },
      named: { type: Number, default: null },
      measured: { type: Number, default: null },
      topRival: { type: String, default: null, maxlength: 160 },
      topRivalNamed: { type: Number, default: null },
      finishedAt: { type: Date, default: null },
    },

    // ── Signals ──
    reportViews: { type: Number, default: 0 },
    firstViewedAt: { type: Date, default: null },
    lastViewedAt: { type: Date, default: null },
    bookingClickedAt: { type: Date, default: null },
    // The prospect used "Remove this report": keep the host, never audit again.
    doNotContact: { type: Boolean, default: false },
    // The agency deleted a "do not contact" lead: everything about the person
    // and the audits is gone, this row only keeps the website from being
    // audited again. No list, count or export shows it.
    deletedAt: { type: Date, default: null },

    // ── Conversion ──
    convertedWorkspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },
    convertedAt: { type: Date, default: null },
    convertedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

    // Newest last, capped at 50 by the writer ($push with $slice).
    events: { type: [eventSchema], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, minimize: false }
);

visibilityAuditLeadSchema.index({ organizationId: 1, createdAt: -1 });
visibilityAuditLeadSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
visibilityAuditLeadSchema.index({ organizationId: 1, host: 1 });
visibilityAuditLeadSchema.index({ organizationId: 1, email: 1 });
// The daily retention job looks for leads nobody touched (retention.js).
visibilityAuditLeadSchema.index({ updatedAt: 1 });

module.exports = mongoose.model('VisibilityAuditLead', visibilityAuditLeadSchema);
