const mongoose = require('mongoose');

// Per-user, in-app notification rows written by system events (e.g. analysis
// ready). Fanned OUT on write — one row per recipient — which is the opposite
// economics of Announcement (authored once, fanned IN on read). A notification
// is a POINTER, not a payload: `link` is where clicking it takes the user.
//
// DEFERRED (email delivery): these rows are IN-APP ONLY. When email lands it
// must NOT create a second parallel row here or loop sendEmail off this write —
// it reads the same source event and delivers through an idempotent
// claim-and-drain worker. See NOTIFICATION-SYSTEM-PLAN.md Phase 2/6.
const NOTIFICATION_TYPES = [
  'analysis.ready',
  'analysis.failed',
  'content.locked',
  // QA R9 item 2: an operational alert for platform admins (services/opsAlert).
  'ops.alert',
  // QA (AI Tracker report, M14): a scan the user started finished or failed.
  'tracker.scan_ready',
  'tracker.scan_failed',
  // px/SPEC.md T1: reconcile paused prompts to fit the plan's active-prompt
  // cap (services/trackerPromptCapacity). To the org owner.
  'tracker.prompts_paused',
  // Sitemap test report (2026-12-07) S14: a re-crawl found new, removed or
  // broken URLs; a scheduled crawl failed or was blocked.
  'sitemap.changes',
  'sitemap.crawl_failed',
  // wl-fix CRT-3: a member who connected Search Console, GA4 or Bing left or
  // was removed. The owner is told to reconnect (services/connectorDeparture).
  'integration.reconnect',
  // Publish (pub/SPEC.md D9, D15): a background publish (scheduled go-live,
  // retry) went live or finally failed; a connected site needs a reconnect or
  // failed its health checks (to the workspace's owners and admins).
  'publish.succeeded',
  'publish.failed',
  'publish.connection_broken',
  // AI Audits (aud/SPEC.md): a prospect asked for an audit on the agency's
  // page; an audit someone on the team started is ready; a prospect opened the
  // report again or used the booking button.
  'audit.lead_new',
  'audit.report_ready',
  'audit.lead_hot',
];

const notificationSchema = new mongoose.Schema(
  {
    // No inline index here — the compound { userId, createdAt } below is a
    // superset (userId is its leftmost prefix), so a standalone userId index
    // would be redundant write cost on every insert.
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, required: true, enum: NOTIFICATION_TYPES },
    title: { type: String, required: true },
    body: { type: String, default: '' },
    // The actionable target, e.g. /workspace/12/new/34. Every emitting event
    // supplies one — a notification you can't act on is noise.
    link: { type: String, default: '' },
    // DEFERRED (per-item read state): the v1 badge uses only
    // User.notificationsSeenAt. readAt is stored now — cheap to add, miserable
    // to backfill — so a later "dismiss this one" feature has its column ready.
    readAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Feed query: this user's notifications, newest first.
notificationSchema.index({ userId: 1, createdAt: -1 });
// TTL — personal rows self-expire after 90 days. This MUST be its own
// single-field index: a TTL index cannot also be the compound index above.
// `timestamps:true` makes createdAt a BSON Date, which TTL requires.
notificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 90 * 24 * 60 * 60, name: 'createdAt_ttl_90d' }
);

module.exports = mongoose.model('Notification', notificationSchema);
module.exports.NOTIFICATION_TYPES = NOTIFICATION_TYPES;
