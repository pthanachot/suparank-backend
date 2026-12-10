const mongoose = require('mongoose');

/**
 * One newsletter issue.
 *
 * Status machine (enforced in campaignService, never by callers):
 *   draft ──schedule──> scheduled ──(due, cron)──> sending ──> sent
 *     │                    │ unschedule -> draft        │ pause -> paused -> resume -> sending
 *     └──send now──────────┴───────────────────────────>│ cancel -> canceled (queued sends dropped)
 *
 * Content is Markdown (see services/newsletter/render.js for the supported
 * subset, incl. `[button: Label](url)`), rendered to email HTML at send time
 * with the CURRENT settings (sender, footer address). Once a campaign leaves
 * draft/scheduled its content is frozen: `renderedSubject`/`renderedAt` record
 * what went out.
 */
const STATUSES = ['draft', 'scheduled', 'sending', 'paused', 'sent', 'canceled'];
const EDITABLE = ['draft', 'scheduled'];

const newsletterCampaignSchema = new mongoose.Schema(
  {
    subject: { type: String, default: '', maxlength: 200 },
    preheader: { type: String, default: '', maxlength: 200 },
    // Markdown source.
    content: { type: String, default: '', maxlength: 200000 },
    // Admin-only label (defaults to the subject in the UI).
    name: { type: String, default: '', maxlength: 200 },

    status: { type: String, enum: STATUSES, default: 'draft', index: true },

    audience: {
      // all: every subscribed person. tags: subscribed AND has any of `tags`.
      // segment: a saved NewsletterSegment (segmentId). rules: an inline rule
      // set with the same shape as NewsletterSegment.rules (e.g. "resend to
      // non-openers"). Resolved by campaignService.resolveAudience (async).
      type: { type: String, enum: ['all', 'tags', 'segment', 'rules'], default: 'all' },
      tags: { type: [String], default: [] },
      segmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'NewsletterSegment', default: null },
      rules: { type: mongoose.Schema.Types.Mixed, default: null },
    },

    // 'campaign' = a normal issue. 'automation' = one step of an automation
    // (welcome series): it stays `sending` while the automation is on, rows
    // are added over time by automationService (never materialized from the
    // audience), it never auto-finishes, and it is hidden from campaign lists.
    kind: { type: String, enum: ['campaign', 'automation'], default: 'campaign', index: true },

    // Public archive / web version (archiveService). `published` puts a SENT
    // campaign on /newsletter/archive at /newsletter/issues/<slug>.
    archive: {
      published: { type: Boolean, default: false },
      slug: { type: String, default: null },
      publishedAt: { type: Date, default: null },
    },

    trackOpens: { type: Boolean, default: true },
    trackClicks: { type: Boolean, default: true },

    scheduledAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    // Set once every recipient row exists (materialization is idempotent and
    // re-run by the worker until this is set).
    materializedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    canceledAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
    // Why the worker paused it on its own: 'email_disabled', 'smtp_errors',
    // 'missing_postal_address'.
    pauseReason: { type: String, default: '' },

    // SMTP circuit breaker, persisted so a streak adds up across ticks (a
    // tick at sendRatePerMinute 3 could never reach 10 on its own).
    //   failureStreak  relay failures in a row (not a bad recipient). 10 -> pause.
    //   rejectStreak   recipient rejections in a row, of any kind. 20 -> pause
    //                  (safety net for a relay that rejects every RCPT).
    // Both reset on a successful send and on resume / send start.
    failureStreak: { type: Number, default: 0 },
    rejectStreak: { type: Number, default: 0 },

    recipientCount: { type: Number, default: 0 },

    // Snapshot of what went out (sender identity at send start).
    sentFromName: { type: String, default: '' },
    sentFromEmail: { type: String, default: '' },

    // Optimistic concurrency for the editor's autosave.
    version: { type: Number, default: 1 },

    createdBy: { type: String, default: '' },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

newsletterCampaignSchema.index({ status: 1, scheduledAt: 1 });
newsletterCampaignSchema.index({ createdAt: -1 });
newsletterCampaignSchema.index({ 'archive.slug': 1 }, { unique: true, partialFilterExpression: { 'archive.slug': { $type: 'string' } } });
newsletterCampaignSchema.index({ 'archive.published': 1, completedAt: -1 });

module.exports = mongoose.model('NewsletterCampaign', newsletterCampaignSchema);
module.exports.STATUSES = STATUSES;
module.exports.EDITABLE = EDITABLE;
