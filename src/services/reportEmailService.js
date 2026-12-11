/**
 * Monthly report email helpers (Report Builder v2): the schedule defaults,
 * the stateless unsubscribe token, suppression, who gets the email, and the
 * two emails themselves (the client report email and the agency's review
 * digest). The state machine that decides WHEN lives in
 * monthlyReportService; this module only answers "to whom" and "what".
 *
 * Unsubscribe token (no storage needed):
 *   payload = base64url(JSON.stringify({ w: workspaceId, e: emailLowercase }))
 *   token   = payload + '.' + base64url(HMAC-SHA256(key, payload))
 *   key     = sha256('report-unsubscribe:' + (REPORT_UNSUBSCRIBE_SECRET || ACCESS_TOKEN_SECRET))
 * Verified with timingSafeEqual. Unsubscribing writes a
 * ReportEmailSuppression row; the token never expires, like the address it
 * names.
 *
 * Collaborators are called through their module objects so tests can stub
 * them (repo convention).
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const ReportSchedule = require('../models/ReportSchedule');
const ReportEmailSuppression = require('../models/ReportEmailSuppression');
const ReportDelivery = require('../models/ReportDelivery');
const WorkspaceMember = require('../models/WorkspaceMember');
const OrgMember = require('../models/OrgMember');
const User = require('../models/User');
const systemSettingsService = require('./systemSettingsService');
const domainService = require('./domainService');
const brandService = require('./brandService');
const reportService = require('./reportService');
const emailPortalController = require('../controllers/emailPortalController');
const emailService = require('../utils/emailService');
const { htmlEscape, subjectSafe } = require('../utils/htmlEscape');
const { FONT_STACK } = require('../utils/emailTheme');

// ─── Schedule ───────────────────────────────────────────────────

/**
 * What a workspace without a ReportSchedule row gets (lead decision):
 * existing paid orgs keep auto-sending, now on the 4th at 13:00 UTC.
 */
const SCHEDULE_DEFAULTS = Object.freeze({
  enabled: true,
  sendDay: 4,
  sendHourUtc: 13,
  requireApproval: false,
  includeMembers: true,
  ownerCopy: true,
});

const SEND_DAY_MIN = 4;

/**
 * The first month this delivery system emails. Earlier months belonged to the
 * old 1st-of-month job, which never retried a month it missed. Without this,
 * the first tick after deploy would "catch up" every last-month report the old
 * job never emailed and surprise agencies and their clients. Tests set
 * REPORT_EMAIL_FIRST_PERIOD to an early month.
 */
const DEFAULT_FIRST_PERIOD = '2026-12';
function firstEmailPeriod() {
  const v = String(process.env.REPORT_EMAIL_FIRST_PERIOD || '').trim();
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : DEFAULT_FIRST_PERIOD;
}
/** True for a month before the first month this system sends ('YYYY-MM' compares as a string). */
function isBeforeLaunch(period) {
  return String(period || '') < firstEmailPeriod();
}
const SEND_DAY_MAX = 28;
const MAX_CONTACTS = 10;
const CONTACT_NAME_MAX = 80;
const EMAIL_MAX = 254;

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const _isDay = (v) => Number.isInteger(v) && v >= SEND_DAY_MIN && v <= SEND_DAY_MAX;
const _isHour = (v) => Number.isInteger(v) && v >= 0 && v <= 23;

/** A stored sendDayFrom when it is well formed, else null. */
function _sendDayFrom(v) {
  if (!v || typeof v !== 'object' || typeof v.period !== 'string' || !PERIOD_RE.test(v.period)) return null;
  if (!_isDay(v.previousSendDay)) return null;
  return {
    period: v.period,
    previousSendDay: v.previousSendDay,
    previousSendHourUtc: _isHour(v.previousSendHourUtc) ? v.previousSendHourUtc : null,
  };
}

/**
 * The settings that apply to a workspace: its row over the defaults.
 * `sendDayFrom` and `enabledFromPeriod` keep a late settings change from
 * reaching back into a month whose review time already passed
 * (monthlyReportService.scheduleForPeriod / scheduleTimingFields).
 */
function effectiveSchedule(row) {
  const r = row || {};
  const pick = (key, ok) => (ok(r[key]) ? r[key] : SCHEDULE_DEFAULTS[key]);
  const isBool = (v) => typeof v === 'boolean';
  return {
    enabled: pick('enabled', isBool),
    sendDay: pick('sendDay', _isDay),
    sendHourUtc: pick('sendHourUtc', _isHour),
    requireApproval: pick('requireApproval', isBool),
    includeMembers: pick('includeMembers', isBool),
    ownerCopy: pick('ownerCopy', isBool),
    contacts: Array.isArray(r.contacts) ? r.contacts : [],
    sendDayFrom: _sendDayFrom(r.sendDayFrom),
    enabledFromPeriod: typeof r.enabledFromPeriod === 'string' && PERIOD_RE.test(r.enabledFromPeriod) ? r.enabledFromPeriod : null,
    version: typeof r.version === 'number' ? r.version : 0,
    isDefault: !row || r.version === 0,
  };
}

/** { row, schedule } for a workspace (row null when it never saved settings). */
async function getSchedule(workspaceId) {
  const row = await ReportSchedule.findOne({ workspaceId }).lean();
  return { row, schedule: effectiveSchedule(row) };
}

// ─── Email addresses ────────────────────────────────────────────

// Deliberately simple, like brandService: the real test is the mail landing.
const EMAIL_RE = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]+$/;

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidEmail(value) {
  return typeof value === 'string' && value.length <= EMAIL_MAX && EMAIL_RE.test(value);
}

/** 'jane.doe@acme.com' -> 'j***@acme.com' (viewers and the public page). */
function maskEmail(value) {
  const email = normalizeEmail(value);
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

// ─── Secrets ────────────────────────────────────────────────────

function _rootSecret() {
  const s = process.env.REPORT_UNSUBSCRIBE_SECRET || process.env.ACCESS_TOKEN_SECRET || '';
  if (!s) throw new Error('No REPORT_UNSUBSCRIBE_SECRET or ACCESS_TOKEN_SECRET configured');
  return s;
}

function _derivedKey(label) {
  return crypto.createHash('sha256').update(`${label}:${_rootSecret()}`).digest();
}

const TOKEN_MAX_LENGTH = 600;
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

function _hmac(payloadPart) {
  return crypto.createHmac('sha256', _derivedKey('report-unsubscribe')).update(payloadPart).digest();
}

/** Stateless unsubscribe token for one address on one workspace. */
function signUnsubscribeToken(workspaceId, email) {
  const payload = Buffer.from(
    JSON.stringify({ w: String(workspaceId), e: normalizeEmail(email) }),
    'utf8'
  ).toString('base64url');
  return `${payload}.${_hmac(payload).toString('base64url')}`;
}

/**
 * { workspaceId, email } for a genuine token, null for anything else
 * (tampered, truncated, malformed, or no secret configured). Never throws.
 */
function verifyUnsubscribeToken(token) {
  try {
    if (typeof token !== 'string' || token.length > TOKEN_MAX_LENGTH || !TOKEN_RE.test(token)) return null;
    const [payload, sig] = token.split('.');
    // Compare the canonical encodings: decoding first would accept another
    // spelling of the same bytes (the last base64url character carries
    // unused bits).
    const given = Buffer.from(sig, 'utf8');
    const expected = Buffer.from(_hmac(payload).toString('base64url'), 'utf8');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const { w, e } = parsed;
    if (typeof w !== 'string' || !OBJECT_ID_RE.test(w)) return null;
    if (!isValidEmail(e) || e !== normalizeEmail(e)) return null;
    return { workspaceId: w, email: e };
  } catch {
    return null;
  }
}

/**
 * AES-256-GCM seal for the delivery's raw share token, so a retry or a
 * manual resend can reuse the link the first recipients already got. The
 * share row itself still stores only the SHA-256 hash.
 */
function sealSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', _derivedKey('report-delivery-link'), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), enc.toString('base64url')].join('.');
}

/** The sealed value, or null when it cannot be opened (never throws). */
function openSecret(sealed) {
  try {
    if (typeof sealed !== 'string') return null;
    const [v, iv, tag, enc] = sealed.split('.');
    if (v !== 'v1' || !iv || !tag || !enc) return null;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      _derivedKey('report-delivery-link'),
      Buffer.from(iv, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(enc, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Stable hash of the month's note (the approval binding). */
function commentaryHash(text) {
  const value = typeof text === 'string' ? text : '';
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

// ─── Kill switch and suppression ────────────────────────────────

/** The system-wide email kill switch, honored like every other sender. */
function emailsEnabled() {
  try {
    return systemSettingsService.getSettings().emailNotificationsEnabled !== false;
  } catch {
    return true;
  }
}

/** Set of suppressed addresses among `emails` for one workspace. */
async function suppressedSet(workspaceId, emails = null) {
  const filter = { workspaceId };
  if (Array.isArray(emails)) {
    if (emails.length === 0) return new Set();
    filter.email = { $in: emails.map(normalizeEmail) };
  }
  const rows = await ReportEmailSuppression.find(filter).select('email').lean();
  return new Set(rows.map((r) => r.email));
}

async function isSuppressed(workspaceId, email) {
  return Boolean(await ReportEmailSuppression.exists({ workspaceId, email: normalizeEmail(email) }));
}

/**
 * Record an unsubscribe (idempotent) and mark the matching contact. Returns
 * true when this call created the suppression.
 */
async function suppress({ workspaceId, organizationId = null, email, source = 'link', reason = 'unsubscribed', now = new Date() }) {
  const clean = normalizeEmail(email);
  let created = false;
  try {
    const r = await ReportEmailSuppression.updateOne(
      { workspaceId, email: clean },
      { $setOnInsert: { workspaceId, email: clean, organizationId: organizationId || null, reason, source, at: now } },
      { upsert: true }
    );
    created = Boolean(r.upsertedCount);
  } catch (err) {
    // Two clicks at once: the unique index lets one insert win.
    if (err && err.code !== 11000) throw err;
  }
  await ReportSchedule.updateOne(
    { workspaceId, contacts: { $elemMatch: { email: clean, unsubscribedAt: null } } },
    { $set: { 'contacts.$.unsubscribedAt': now } }
  );
  return created;
}

// ─── Recipients ─────────────────────────────────────────────────

function _userCanGetEmail(user) {
  return Boolean(
    user &&
      user.status === 'active' &&
      user.email &&
      !(user.preferences && user.preferences.emailNotifications === false)
  );
}

/**
 * Who gets the client email, resolved at send time (lead decision):
 *  - schedule contacts not unsubscribed,
 *  - active, unlocked client-role WorkspaceMembers when includeMembers
 *    (grant from the workspace's current org, an active unlocked OrgMember
 *    of that org, their User active, email preference not off),
 *  - the org owner when ownerCopy (same User checks),
 * deduped case-insensitively (first kind wins: contact, member, owner),
 * minus every address suppressed on this workspace.
 * Returns [{ email, kind, userId }].
 */
async function resolveRecipients({ workspace, org, schedule }) {
  const out = [];
  const seen = new Set();
  const add = (email, kind, userId = null) => {
    const clean = normalizeEmail(email);
    if (!isValidEmail(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push({ email: clean, kind, userId: userId || null });
  };

  for (const c of schedule.contacts || []) {
    if (c && !c.unsubscribedAt) add(c.email, 'contact');
  }

  if (schedule.includeMembers) {
    const orgId = workspace.organizationId || null;
    const memberFilter = {
      workspaceId: workspace._id,
      role: 'client',
      status: 'active',
      locked: { $ne: true },
    };
    // MEM-10 / WSP-10: only grants written by the workspace's CURRENT org
    // count. A grant left behind by a move to another org never resolves.
    if (orgId) memberFilter.organizationId = orgId;
    const members = await WorkspaceMember.find(memberFilter).select('userId').lean();
    let ids = members.map((m) => m.userId).filter(Boolean);
    // The client must still be an active, unlocked member of that org (the
    // same rule resolveWorkspaceRole applies to their login).
    if (orgId && ids.length > 0) {
      const orgRows = await OrgMember.find({
        organizationId: orgId,
        userId: { $in: ids },
        status: 'active',
        locked: { $ne: true },
      })
        .select('userId')
        .lean();
      const inOrg = new Set(orgRows.map((r) => String(r.userId)));
      ids = ids.filter((id) => inOrg.has(String(id)));
    }
    if (ids.length > 0) {
      const users = await User.find({ _id: { $in: ids } })
        .select('email status preferences.emailNotifications')
        .lean();
      const byId = new Map(users.map((u) => [String(u._id), u]));
      for (const m of members) {
        const u = byId.get(String(m.userId));
        if (_userCanGetEmail(u)) add(u.email, 'member', u._id);
      }
    }
  }

  if (schedule.ownerCopy && org && org.ownerId) {
    const owner = await User.findById(org.ownerId).select('email status preferences.emailNotifications').lean();
    if (_userCanGetEmail(owner)) add(owner.email, 'owner', owner._id);
  }

  const suppressed = await suppressedSet(workspace._id, out.map((r) => r.email));
  return out.filter((r) => !suppressed.has(r.email));
}

/**
 * True when `email` would get this workspace's report right now. The
 * schedule is read again, so a contact removed, a client login removed or
 * locked, an email preference turned off, or "Also send to client logins" /
 * "Send me a copy" turned off since the send started all answer false
 * (suppressed addresses too). Checked right before each recipient's claim.
 */
async function isCurrentRecipient({ workspace, org, email }) {
  const { schedule } = await module.exports.getSchedule(workspace._id);
  const list = await module.exports.resolveRecipients({ workspace, org, schedule });
  const clean = normalizeEmail(email);
  return list.some((r) => r.email === clean);
}

/**
 * Who gets the agency digest: the org owner and org admins with access to
 * every workspace (accessScope 'all'), active and unlocked, whose User is
 * active with email notifications on. Deduped.
 */
async function resolveReviewers(org) {
  if (!org) return [];
  const admins = await OrgMember.find({
    organizationId: org._id,
    role: 'admin',
    status: 'active',
    locked: { $ne: true },
    accessScope: { $ne: 'assigned' },
  })
    .select('userId')
    .lean();
  const ids = [org.ownerId, ...admins.map((a) => a.userId)].filter(Boolean);
  if (ids.length === 0) return [];
  const users = await User.find({ _id: { $in: ids } })
    .select('email status preferences.emailNotifications')
    .lean();
  const seen = new Set();
  const out = [];
  for (const u of users) {
    if (!_userCanGetEmail(u)) continue;
    const email = normalizeEmail(u.email);
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({ email, userId: u._id });
  }
  return out;
}

// ─── Links ──────────────────────────────────────────────────────

function unsubscribePageUrl(baseUrl, token) {
  return `${baseUrl}/report-email/unsubscribe/${token}`;
}

/** RFC 8058 one-click target, proxied by the app to /api/public. */
function unsubscribeOneClickUrl(baseUrl, token) {
  return `${baseUrl}/api/public/report-email/unsubscribe/${token}`;
}

/** The Reports home of a workspace (the monthly email panel lives there). */
function reportsHomeUrl(baseUrl, workspaceNumber) {
  return `${baseUrl}/workspace/${workspaceNumber}/performance-cards`;
}

/** Deep link to review one month: the email's design at ?period=&review=1. */
function reviewUrl(baseUrl, { workspaceNumber, designId, period }) {
  const query = `?period=${encodeURIComponent(period)}&review=1`;
  return designId
    ? `${reportsHomeUrl(baseUrl, workspaceNumber)}/${designId}${query}`
    : `${reportsHomeUrl(baseUrl, workspaceNumber)}${query}`;
}

// ─── The client email ───────────────────────────────────────────

function _templateUnavailable() {
  const err = new Error('The email template could not be loaded');
  err.code = 'template_unavailable';
  return err;
}

/**
 * The default monthly_report footer, for an override that dropped
 * {{unsubscribeUrl}} (one saved before v2, or a tenant's own edit). Same
 * copy as the default; every value escaped. Goes before the last </body>,
 * or at the end when there is none.
 */
function withUnsubscribeFooter(html, unsubscribeUrl, brandName) {
  const sentBy = brandName ? ` Sent by ${htmlEscape(brandName)}.` : '';
  const footer =
    `<p style="font-family:${FONT_STACK};color:#9CA3AF;font-size:14px;line-height:1.6;text-align:center;margin:16px auto;max-width:600px;">` +
    `This link works for 90 days.${sentBy} <a href="${htmlEscape(unsubscribeUrl)}" style="color:#6B7280;text-decoration:underline;">Unsubscribe</a></p>`;
  const at = html.toLowerCase().lastIndexOf('</body>');
  return at === -1 ? `${html}${footer}` : `${html.slice(0, at)}${footer}${html.slice(at)}`;
}

/**
 * Send one monthly report email. Contacts and client members get an
 * unsubscribe link plus the List-Unsubscribe headers (one click, RFC 8058);
 * the owner copy has no unsubscribe: its footer link opens the Reports home
 * where "Send me a copy" is turned off. Throws on a transport error (the
 * caller marks the recipient failed). Returns sendEmail's info.
 */
async function sendReportEmail({ to, kind, workspace, orgId, period, reportName, reportUrl, baseUrl }) {
  let unsubscribeUrl = reportsHomeUrl(baseUrl, workspace.workspaceNumber);
  let headers = null;
  if (kind !== 'owner') {
    const token = signUnsubscribeToken(workspace._id, to);
    unsubscribeUrl = unsubscribePageUrl(baseUrl, token);
    headers = {
      'List-Unsubscribe': `<${unsubscribeOneClickUrl(baseUrl, token)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
  }
  const emailOptions = {
    to,
    orgId,
    data: {
      // Escaped: the name is free text an agency chose, and this email goes
      // to their clients (utils/htmlEscape). The subject decodes it back.
      workspaceName: htmlEscape(reportName || workspace.name || 'Workspace'),
      period: reportService.formatPeriodLabel(period),
      reportUrl,
      unsubscribeUrl,
    },
  };
  // applyCustomTemplate fills in the brand on this object, then drops it
  // from emailOptions: keep a handle for the footer below.
  const data = emailOptions.data;
  await emailPortalController.applyCustomTemplate('monthly_report', emailOptions, orgId);
  if (!emailOptions.subject || !emailOptions.html) throw _templateUnavailable();
  // A platform or tenant override without {{unsubscribeUrl}} still renders:
  // contacts and client logins always get a visible way out. The owner copy
  // has no unsubscribe. unsubscribeUrl is substituted unescaped, so a plain
  // includes() finds it when the template kept it.
  if (kind !== 'owner' && !emailOptions.html.includes(unsubscribeUrl)) {
    emailOptions.html = withUnsubscribeFooter(emailOptions.html, unsubscribeUrl, data && data.brandName);
  }
  emailOptions.subject = subjectSafe(emailOptions.subject);
  if (headers) emailOptions.headers = headers;
  return emailService.sendEmail(emailOptions);
}

// ─── The agency digest ──────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/** 'Dec 4' (UTC, the schedule's own clock). */
function formatShortDate(date) {
  return new Date(date).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** 'today' | 'tomorrow' | 'on Dec 4', comparing UTC calendar days. */
function whenWord(date, now) {
  const day = (d) => Math.floor(new Date(d).getTime() / DAY_MS);
  const diff = day(date) - day(now);
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  return `on ${formatShortDate(date)}`;
}

const ROW_LABELS = {
  review: { text: 'Needs approval', color: '#B45309' },
  heads_up: { text: 'Sends automatically', color: '#047857' },
  reminder: { text: 'Still needs approval', color: '#B91C1C' },
  changed: { text: 'Changed after approval', color: '#B91C1C' },
  link_revoked: { text: 'Link turned off', color: '#B91C1C' },
};

function _plural(n, one, many) {
  return n === 1 ? one : many;
}

/**
 * Headline, intro, rows HTML and the main link for one org's digest.
 * rows: [{ kind: 'review'|'heads_up'|'reminder'|'changed'|'link_revoked',
 *          workspaceName, workspaceNumber, designId, period, sendAt }]
 * 'link_revoked': back in review because the report link was turned off or
 * replaced before the email went out.
 * Every value that came from a user is escaped here.
 */
function buildDigest(rows, { now = new Date(), baseUrl, primaryColor = '#2B5BE8' } = {}) {
  const n = rows.length;
  const kinds = new Set(rows.map((r) => r.kind));
  const only = kinds.size === 1 ? [...kinds][0] : null;
  const reports = `${n} client ${_plural(n, 'report', 'reports')}`;
  let headline;
  let intro;
  if (only === 'review') {
    headline = `${reports} ${_plural(n, 'is', 'are')} ready to review`;
    intro = 'Check each report and approve it in the app. Nothing sends until you approve.';
  } else if (only === 'heads_up') {
    const words = new Set(rows.map((r) => whenWord(r.sendAt, now)));
    const word = words.size === 1 ? [...words][0] : null;
    headline = word ? `${reports} ${_plural(n, 'sends', 'send')} ${word}` : `${reports} send soon`;
    intro = word === 'tomorrow'
      ? 'Sends tomorrow. Pause if needed.'
      : 'They send on the dates below. Pause if needed.';
  } else if (only === 'reminder') {
    headline = `${reports} still ${_plural(n, 'needs', 'need')} approval`;
    intro = 'They are due to send now. Approve them in the app to send.';
  } else if (only === 'changed') {
    headline = `${reports} changed after approval`;
    intro = 'The data, the note or the design changed after you approved. Approve again to send.';
  } else if (only === 'link_revoked') {
    headline = `${reports} ${_plural(n, 'needs', 'need')} approval again`;
    intro = 'The report link was turned off before the email went out. Approve again to send it with a new link.';
  } else {
    headline = `${reports} need a look`;
    intro = 'Open each report below. Approve and Pause are in the app.';
  }

  const color = /^#[0-9a-fA-F]{6}$/.test(primaryColor || '') ? primaryColor : '#2B5BE8';
  const cell = `font-family:${FONT_STACK};padding:12px 14px;border-bottom:1px solid #E5E7EB;vertical-align:middle;`;
  const rowsHtml = rows
    .map((r) => {
      const label = ROW_LABELS[r.kind] || ROW_LABELS.review;
      const link = reviewUrl(baseUrl, r);
      // A month that needs approval after its send time no longer has a date.
      const due = r.sendAt && new Date(r.sendAt).getTime() <= new Date(now).getTime() && r.kind !== 'heads_up';
      const sendLine = `${reportService.formatPeriodLabel(r.period)} report. ${due ? 'Sends after you approve.' : `Sends ${formatShortDate(r.sendAt)}.`}`;
      return `<tr>
      <td style="${cell}"><div style="font-family:${FONT_STACK};font-size:15px;font-weight:600;color:#111827;">${htmlEscape(r.workspaceName || 'Workspace')}</div><div style="font-family:${FONT_STACK};font-size:13px;color:#6B7280;">${htmlEscape(sendLine)}</div></td>
      <td style="${cell}font-size:13px;font-weight:600;color:${label.color};">${htmlEscape(label.text)}</td>
      <td align="right" style="${cell}"><a href="${htmlEscape(link)}" style="font-family:${FONT_STACK};font-size:14px;font-weight:600;color:${color};text-decoration:none;">Open</a></td>
    </tr>`;
    })
    .join('\n');

  return {
    headline,
    intro,
    rowsHtml,
    reviewUrl: rows.length > 0 ? reviewUrl(baseUrl, rows[0]) : baseUrl,
  };
}

/**
 * Email one org's digest to its reviewers. Returns { reviewers, sent,
 * failed }; never throws for a single reviewer's transport error.
 */
async function sendReviewDigest({ org, rows, now = new Date() }) {
  const result = { reviewers: 0, sent: 0, failed: 0 };
  if (!org || !Array.isArray(rows) || rows.length === 0) return result;
  const reviewers = await module.exports.resolveReviewers(org);
  result.reviewers = reviewers.length;
  if (reviewers.length === 0) return result;

  const baseUrl = await domainService.resolveBaseUrl(org._id); // Invariant I1
  let primaryColor = null;
  try {
    primaryColor = (await brandService.getBrandForOrg(org._id))?.brand?.primaryColor || null;
  } catch (err) {
    console.error('[report-email] brand lookup for digest failed:', err.message);
  }
  const digest = buildDigest(rows, { now, baseUrl, primaryColor: primaryColor || undefined });

  for (const reviewer of reviewers) {
    try {
      const emailOptions = {
        to: reviewer.email,
        orgId: org._id,
        data: {
          headline: htmlEscape(digest.headline),
          intro: htmlEscape(digest.intro),
          reportRows: digest.rowsHtml,
          reviewUrl: digest.reviewUrl,
        },
      };
      await emailPortalController.applyCustomTemplate('report_review_ready', emailOptions, org._id);
      if (!emailOptions.subject || !emailOptions.html) throw _templateUnavailable();
      emailOptions.subject = subjectSafe(emailOptions.subject);
      await emailService.sendEmail(emailOptions);
      result.sent += 1;
    } catch (err) {
      result.failed += 1;
      console.error(`[report-email] review digest to ${maskEmail(reviewer.email)} failed:`, err.message);
    }
  }
  return result;
}

function isObjectId(value) {
  return mongoose.isObjectIdOrHexString(value);
}

// ─── Data export (exportService) ────────────────────────────────

/**
 * The workspace's monthly email data for the export archive
 * (monthly-email.json), or null when there is none. Internal fields (the
 * sealed share token, leases) never leave. Addresses are masked and contact
 * names left out unless `fullEmails` (the org export, owner and org-wide
 * admins only): a workspace export is open to viewers and editors, who never
 * see contacts in the app either.
 */
async function exportMonthlyEmail(workspaceId, { fullEmails = false } = {}) {
  if (!isObjectId(workspaceId)) return null;
  const show = (email) => (fullEmails ? email : maskEmail(email));
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  const [row, deliveries, suppressions] = await Promise.all([
    ReportSchedule.findOne({ workspaceId }).lean(),
    ReportDelivery.find({ workspaceId }).sort({ period: 1 }).lean(),
    ReportEmailSuppression.find({ workspaceId }).sort({ at: 1 }).lean(),
  ]);
  if (!row && deliveries.length === 0 && suppressions.length === 0) return null;
  const s = effectiveSchedule(row);
  return {
    schedule: {
      enabled: s.enabled,
      sendDay: s.sendDay,
      sendHourUtc: s.sendHourUtc,
      requireApproval: s.requireApproval,
      includeMembers: s.includeMembers,
      ownerCopy: s.ownerCopy,
      isDefault: s.isDefault,
      contacts: s.contacts.map((c) => ({
        email: show(c.email),
        name: fullEmails ? c.name || null : null,
        addedAt: iso(c.addedAt),
        consentAt: iso(c.consentAt),
        unsubscribedAt: iso(c.unsubscribedAt),
      })),
    },
    deliveries: deliveries.map((d) => ({
      period: d.period,
      status: d.status,
      skipReason: d.skipReason || null,
      reviewAt: iso(d.reviewAt),
      sendAt: iso(d.sendAt),
      approvedAt: iso(d.approvedAt),
      approvedByName: d.approvedByName || null,
      autoApproved: d.autoApproved === true,
      changedAfterApproval: d.changedAfterApproval === true,
      sentAt: iso(d.sentAt),
      recipients: (d.recipients || []).map((r) => ({
        email: show(r.email),
        kind: r.kind,
        status: r.status,
        attempts: r.attempts || 0,
        sentAt: iso(r.sentAt),
      })),
    })),
    suppressions: suppressions.map((x) => ({
      email: show(x.email),
      reason: x.reason,
      source: x.source,
      at: iso(x.at),
    })),
  };
}

module.exports = {
  DEFAULT_FIRST_PERIOD,
  firstEmailPeriod,
  isBeforeLaunch,
  SCHEDULE_DEFAULTS,
  SEND_DAY_MIN,
  SEND_DAY_MAX,
  MAX_CONTACTS,
  CONTACT_NAME_MAX,
  effectiveSchedule,
  getSchedule,
  normalizeEmail,
  isValidEmail,
  maskEmail,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  sealSecret,
  openSecret,
  commentaryHash,
  emailsEnabled,
  suppressedSet,
  isSuppressed,
  suppress,
  resolveRecipients,
  isCurrentRecipient,
  resolveReviewers,
  unsubscribePageUrl,
  unsubscribeOneClickUrl,
  reportsHomeUrl,
  reviewUrl,
  withUnsubscribeFooter,
  sendReportEmail,
  formatShortDate,
  whenWord,
  buildDigest,
  sendReviewDigest,
  isObjectId,
  exportMonthlyEmail,
};
