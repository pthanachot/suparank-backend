const crypto = require('crypto');
const mongoose = require('mongoose');

/**
 * VisibilityAudit: one scan of one prospect and its report (aud/SPEC.md).
 *
 * Job: a durable queue row. Every write after the claim is fenced on
 * { _id, runToken, status: 'running' }; a lost fence means stop and write
 * nothing. Answers are saved one by one under answers.<questionId>_<engine>,
 * so a crash or a deploy only re-pays the calls in flight.
 *
 * Links: two random tokens, stored as SHA-256 hashes plus a sealed copy
 * (reportEmailService.sealSecret) for the report token so the agency can copy
 * the link again.
 *  - statusToken: given to the visitor's browser. Progress, and in 'email'
 *    reveal mode only the preview.
 *  - reportToken: the full report. In the prospect's email, in the agency's
 *    list, and given to the browser when revealMode is 'page'.
 */
const questionSchema = new mongoose.Schema(
  {
    // 'q1'..'q12': used in the answers key, so no dots and no '$'.
    id: { type: String, required: true },
    // A real ObjectId: the tracker's pure scoring helpers need promptId.
    promptId: { type: mongoose.Schema.Types.ObjectId, default: () => new mongoose.Types.ObjectId() },
    text: { type: String, required: true, maxlength: 240 },
    intent: { type: String, enum: ['best', 'urgent', 'price', 'trust', 'compare', 'specific', 'custom'], default: 'best' },
  },
  { _id: false }
);

const visibilityAuditSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    leadId: { type: mongoose.Schema.Types.ObjectId, ref: 'VisibilityAuditLead', required: true },
    source: { type: String, enum: ['form', 'agency'], required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Frozen at create: how this visitor sees the result.
    revealMode: { type: String, enum: ['page', 'email'], default: 'page' },

    // ── Links ──
    statusTokenHash: { type: String, required: true },
    reportTokenHash: { type: String, required: true },
    reportTokenEnc: { type: String, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: String, enum: ['agency', 'prospect', null], default: null },

    // ── Input ──
    input: {
      host: { type: String, required: true },
      businessName: { type: String, default: null },
      service: { type: String, required: true },
      area: { type: String, default: null },
      countryCode: { type: String, required: true },
      // The visitor's own question (form) or the agency's edited list.
      customQuestions: { type: [String], default: [] },
    },
    // organization + host + service + area + country + own questions: one paid
    // audit at a time, whoever asked (createAudit.dedupeKeyFor).
    dedupeKey: { type: String, required: true },
    // The same business was being checked already: this row asks nothing, costs
    // nothing and gets a copy of that audit when it ends (queue.endFollowers).
    follows: { type: mongoose.Schema.Types.ObjectId, default: null },

    // ── Work, saved as it lands ──
    brand: { type: mongoose.Schema.Types.Mixed, default: null }, // { name, spellings[], businessType }
    questions: { type: [questionSchema], default: [] },
    engines: { type: [String], default: [] },
    // MISSING after 12 months (retention.js): the frozen result keeps the proof.
    answers: { type: mongoose.Schema.Types.Mixed, default: {} },
    site: { type: mongoose.Schema.Types.Mixed, default: null }, // siteReadiness result
    result: { type: mongoose.Schema.Types.Mixed, default: null }, // AuditResult, frozen

    // ── What the agency changed before sharing ──
    edits: {
      note: { type: String, default: null, maxlength: 1200 },
      videoUrl: { type: String, default: null, maxlength: 2048 },
      hiddenRivals: { type: [String], default: [] },
    },

    // ── Job ──
    status: { type: String, enum: ['queued', 'running', 'done', 'failed'], default: 'queued' },
    active: { type: Boolean, default: true }, // queued or running
    priority: { type: Number, default: 1 }, // 0 = a visitor is waiting, 1 = agency, 2 = batch
    stage: { type: String, enum: ['queued', 'site', 'questions', 'ask', 'read', 'report', 'done'], default: 'queued' },
    progress: { type: mongoose.Schema.Types.Mixed, default: null },
    error: { code: { type: String, default: null }, message: { type: String, default: null } },
    runAt: { type: Date, default: () => new Date() },
    attempts: { type: Number, default: 0 },
    runToken: { type: String, default: null },
    heartbeatAt: { type: Date, default: null },
    claimedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },

    // ── How it was paid for (written before the first paid call) ──
    tier: { type: String, default: null },
    funding: {
      kind: { type: String, enum: ['allowance', 'credits', 'none'], default: 'none' },
      period: { type: String, default: null },
      credits: { type: Number, default: 0 },
      transactionId: { type: mongoose.Schema.Types.ObjectId, default: null },
      // Free counts per user for life: whose counter was used (the org owner).
      // null = the organization's own monthly counter.
      counterUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
      // reserved -> settled (report delivered) or released (failed). One CAS.
      state: { type: String, enum: ['none', 'reserved', 'settled', 'released'], default: 'none' },
    },

    // ── Side effects, each claimed once ──
    notifiedAt: { type: Date, default: null },
    prospectEmail: {
      state: { type: String, enum: ['none', 'sending', 'sent', 'failed', 'skipped'], default: 'none' },
      at: { type: Date, default: null },
      attempts: { type: Number, default: 0 },
    },
  },
  { timestamps: true, minimize: false }
);

visibilityAuditSchema.index({ statusTokenHash: 1 }, { unique: true });
visibilityAuditSchema.index({ reportTokenHash: 1 }, { unique: true });
visibilityAuditSchema.index({ organizationId: 1, createdAt: -1 });
visibilityAuditSchema.index({ leadId: 1, createdAt: -1 });
visibilityAuditSchema.index({ status: 1, priority: 1, runAt: 1, _id: 1 });
visibilityAuditSchema.index({ heartbeatAt: 1 }, { partialFilterExpression: { active: true } });
// Double click, back button and two tabs give one audit.
visibilityAuditSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { active: true } });
// One open audit for one lead, through every door.
visibilityAuditSchema.index({ leadId: 1 }, { unique: true, partialFilterExpression: { active: true } });
visibilityAuditSchema.index({ follows: 1 }, { partialFilterExpression: { active: true } });
// "Is this business being checked now?" The rows are large, so only open ones are read.
visibilityAuditSchema.index({ organizationId: 1, 'input.host': 1 }, { partialFilterExpression: { active: true } });

// Ended audits whose funding was not closed (allowance.reconcile), and the
// audit behind a credit hold (the credit orphan sweep). Both stay small.
visibilityAuditSchema.index({ finishedAt: 1 }, { partialFilterExpression: { 'funding.state': 'reserved' } });
visibilityAuditSchema.index({ 'funding.transactionId': 1 }, { partialFilterExpression: { 'funding.kind': 'credits' } });

// Audits that still hold their raw answers. retention.js removes the field
// after 12 months, and the row leaves this index with it.
visibilityAuditSchema.index({ createdAt: 1 }, { partialFilterExpression: { answers: { $exists: true } } });

visibilityAuditSchema.statics.hashToken = function (raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
};

/** 64 hex characters, the only thing a prospect ever holds. */
visibilityAuditSchema.statics.newToken = function () {
  return crypto.randomBytes(32).toString('hex');
};

module.exports = mongoose.model('VisibilityAudit', visibilityAuditSchema);
