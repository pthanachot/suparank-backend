const mongoose = require('mongoose');

/**
 * The regular e-mail of one client dashboard: when it goes out and to whom.
 * No row means "never turned on". It is off until somebody turns it on.
 *
 * `activeFrom` is the moment of the last change of the timing (or of turning
 * it on). A send time before it is never used, so a late change cannot send
 * for a period whose time has already passed.
 *
 * `version` guards the settings (a stale window gets 409). Adding and removing
 * people are single writes of their own and leave it alone.
 *
 * `people` are outside the app. Each one was added with the statement that the
 * agency may e-mail them (`consentAt`, `addedBy`). Who unsubscribed is in
 * ReportEmailSuppression, for all e-mails of the workspace.
 */
const personSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
  name: { type: String, default: '', trim: true, maxlength: 80 },
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  addedAt: { type: Date, default: Date.now },
  consentAt: { type: Date, required: true },
});

const dashboardScheduleSchema = new mongoose.Schema(
  {
    dashboardId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClientDashboard', required: true, unique: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    on: { type: Boolean, default: false },
    every: { type: String, enum: ['month', 'week'], default: 'month' },
    // Search Console needs about three days for the last days of a month.
    day: { type: Number, default: 5, min: 4, max: 28 },
    // 0 is Sunday, 1 Monday, as in JavaScript.
    weekday: { type: Number, default: 1, min: 0, max: 6 },
    hourUtc: { type: Number, default: 13, min: 0, max: 23 },
    activeFrom: { type: Date, default: null },
    people: { type: [personSchema], default: [] },
    version: { type: Number, default: 0 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('DashboardSchedule', dashboardScheduleSchema);
