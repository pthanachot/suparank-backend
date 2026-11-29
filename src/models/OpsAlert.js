const mongoose = require('mongoose');

// QA R9 item 2: one row per operational alert (services/opsAlert), keyed by
// what is broken (for example 'backend.openrouter.calls'). The row carries
// the open incident's counts and when the team was last told, so several
// backend replicas notify once (an atomic claim on lastNotifiedAt). Rows are
// few and keep the history, so there is no TTL. Never holds key material:
// causes are short codes such as key_rejected.
const opsAlertSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    // open: notified (and re-notified at most every OPS_ALERT_REPEAT_HOURS).
    // resolved: closed by a success, or never reached its threshold.
    status: { type: String, enum: ['open', 'resolved'], default: 'resolved' },
    title: { type: String, default: '' },
    cause: { type: String, default: '' },
    detail: { type: String, default: '' },
    // Failures in the open incident (or since the last success while below
    // the threshold), and failures in a row since the last success.
    count: { type: Number, default: 0 },
    streak: { type: Number, default: 0 },
    firstSeenAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null },
    lastNotifiedAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('OpsAlert', opsAlertSchema);
