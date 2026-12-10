const mongoose = require('mongoose');

/**
 * Monthly report email schedule, one per workspace (Report Builder v2).
 *
 * A workspace with NO row uses the virtual defaults
 * (reportEmailService.SCHEDULE_DEFAULTS): on, the 4th at 13:00 UTC, no
 * approval step, client logins included, owner copy on. So every paid org
 * keeps getting its monthly email without ever opening the settings.
 *
 * `version` guards the settings fields (PUT report-email) with optimistic
 * concurrency: 0 means "never saved" (a row created only to hold contacts
 * still reads as the defaults), every settings save increments it. Contact
 * changes are atomic $push / $pull and never bump it, so adding a contact
 * never hands an open settings modal a false conflict.
 *
 * `contacts` are people outside the app the agency emails the report to.
 * Each one was added with the agency's attestation that it may email them
 * (consentAt + addedBy). `unsubscribedAt` is set by the public unsubscribe
 * link; the matching ReportEmailSuppression row is the authority (removing
 * and re-adding a contact cannot bypass it).
 */
const contactSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String, default: null, trim: true },
    addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    addedAt: { type: Date, default: Date.now },
    consentAt: { type: Date, default: null },
    unsubscribedAt: { type: Date, default: null },
  },
  { _id: false }
);

const sendDayFromSchema = new mongoose.Schema(
  {
    period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    previousSendDay: { type: Number, required: true, min: 4, max: 28 },
    previousSendHourUtc: { type: Number, default: null, min: 0, max: 23 },
  },
  { _id: false }
);

const reportScheduleSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      unique: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    enabled: { type: Boolean, default: true },
    // Day of the month the email goes out (the review step runs the day
    // before, same hour). 4 at the earliest: Search Console data for the
    // month's last day lands about 3 days later.
    sendDay: { type: Number, default: 4, min: 4, max: 28 },
    sendHourUtc: { type: Number, default: 13, min: 0, max: 23 },
    requireApproval: { type: Boolean, default: false },
    includeMembers: { type: Boolean, default: true },
    ownerCopy: { type: Boolean, default: true },
    contacts: { type: [contactSchema], default: [] },
    // A settings change never makes a send happen in the past or sooner than
    // planned. When the send day changes after this month's (new) review
    // time, the months before `sendDayFrom.period` keep the day (and hour)
    // they had; the new day starts with that period. Null: every month uses
    // sendDay.
    sendDayFrom: { type: sendDayFromSchema, default: null },
    // Emails turned on after this month's review time: months before this
    // period are not sent. Null: no such limit.
    enabledFromPeriod: { type: String, default: null, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    version: { type: Number, default: 0 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('ReportSchedule', reportScheduleSchema);
