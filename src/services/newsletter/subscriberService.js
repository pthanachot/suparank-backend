/**
 * Newsletter subscribers: public signup (double opt-in), confirm, unsubscribe,
 * resubscribe, and the admin operations (list, add, edit, erase, CSV import
 * and export, counts, growth).
 *
 * HARD RULES (see models/NewsletterSubscriber.js):
 *   - unsubscribed / bounced / complained are SUPPRESSED. No admin edit or
 *     import moves them back to subscribed. Only the person can: a fresh
 *     confirmation (signup form or an admin-triggered confirmation email) or
 *     the resubscribe button (token proves the mailbox).
 *   - Every state transition is ONE conditional findOneAndUpdate on the
 *     current status, so concurrent requests cannot double-apply it.
 *   - The public signup answers the same thing for every address (no
 *     enumeration) and never awaits the email send (no timing oracle).
 */
const mongoose = require('mongoose');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterLinkClick = require('../../models/NewsletterLinkClick');
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const NewsletterSuppression = require('../../models/NewsletterSuppression');
const NewsletterAutomationEnrollment = require('../../models/NewsletterAutomationEnrollment');
const { STATUSES, SUPPRESSED } = NewsletterSubscriber;
const { hashEmail } = NewsletterSuppression;
const settingsService = require('./settingsService');
const links = require('./links');
const { randomToken, isTokenShape } = require('./tokens');
const render = require('./render');
const { htmlEscape } = require('../../utils/htmlEscape');
const { FONT_STACK } = require('../../utils/emailTheme');
// Module object, not a destructured function: tests swap it via require.cache.
const emailService = require('../../utils/emailService');

const RESEND_COOLDOWN_MS = 10 * 60 * 1000; // public signup: one confirmation per 10 min
const ADMIN_RESEND_COOLDOWN_MS = 60 * 1000; // admin button: absorbs double clicks
const CONFIRM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
const IMPORT_MAX_ROWS = 20000;
const IMPORT_MAX_PENDING_ROWS = 500;
const IMPORT_MAX_ERRORS = 50;
const ACTIVE = ['pending', 'subscribed'];

// Rejects whitespace and the characters that change meaning in an address
// header (a comma would add a second recipient).
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

function normalizeEmail(e) {
  return String(e ?? '').trim().toLowerCase();
}

function isValidEmail(e) {
  if (typeof e !== 'string') return false;
  const v = e.trim();
  // eslint-disable-next-line no-control-regex
  return v.length > 0 && v.length <= 254 && !/[\u0000-\u001F\u007F]/.test(v) && EMAIL_RE.test(v);
}

/** One line, no control characters, capped. */
function cleanName(n) {
  return String(n ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function cleanText(t, max) {
  return String(t ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Admin API shape (spec section 2a "Subscriber"). */
function toSubscriberDTO(doc) {
  if (!doc) return null;
  const s = doc.toObject ? doc.toObject() : doc;
  return {
    id: String(s._id),
    email: s.email,
    name: s.name || '',
    status: s.status,
    tags: Array.isArray(s.tags) ? s.tags : [],
    source: s.source || '',
    sourceDetail: s.sourceDetail || '',
    createdAt: iso(s.createdAt),
    subscribedAt: iso(s.subscribedAt),
    confirmedAt: iso(s.confirmedAt),
    unsubscribedAt: iso(s.unsubscribedAt),
    unsubscribeReason: s.unsubscribeReason || '',
    bouncedAt: iso(s.bouncedAt),
    complainedAt: iso(s.complainedAt),
    lastSentAt: iso(s.lastSentAt),
    lastOpenedAt: iso(s.lastOpenedAt),
    lastClickedAt: iso(s.lastClickedAt),
    consent: {
      at: iso(s.consent && s.consent.at),
      ip: (s.consent && s.consent.ip) || '',
      text: (s.consent && s.consent.text) || '',
      by: (s.consent && s.consent.by) || '',
    },
  };
}

/** "alex@gmail.com" -> "a***@g***.com" (unsubscribe page, audit trail). */
function maskEmail(email) {
  const e = String(email || '');
  const at = e.lastIndexOf('@');
  if (at < 1) return '***';
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local[0]}***@${domain[0] || ''}***${tld}`;
}

// ─── Email sending ───────────────────────────────────────────

function emailsDisabled() {
  try {
    return require('../systemSettingsService').getSettings().emailNotificationsEnabled === false;
  } catch {
    return false;
  }
}

function senderFields(settings) {
  return {
    fromName: settings.fromName || 'SupaRank',
    ...(settings.fromEmail ? { fromEmail: settings.fromEmail } : {}),
    ...(settings.replyTo ? { replyTo: settings.replyTo } : {}),
  };
}

function buildConfirmationEmail(settings, token) {
  const name = settings.name || 'our newsletter';
  const url = links.confirmUrl(token);
  const accent = /^#[0-9a-fA-F]{6}$/.test(settings.accentColor || '') ? settings.accentColor : '#2B5BE8';
  const p = `font-family:${FONT_STACK};margin:0 0 16px 0;font-size:16px;line-height:1.6;color:#374151;`;
  const body = [
    `<p style="${p}">Please confirm that you want to receive ${htmlEscape(name)}. Click the button below to finish signing up.</p>`,
    render.renderMarkdown(`[button: Confirm subscription](${url})`, { accentColor: accent }),
    `<p style="font-family:${FONT_STACK};margin:0;font-size:14px;line-height:1.6;color:#6B7280;">If you did not sign up, ignore this email. You will not get any more emails from us.</p>`,
  ].join('\n');
  const address = render.postalHtml(settings.postalAddress);
  const html = render.renderShell({
    title: `Confirm your subscription to ${name}`,
    preheader: 'One click to confirm your subscription.',
    newsletterName: settings.name,
    bodyHtml: body,
    footerHtml: address ? `<p style="font-family:${FONT_STACK};margin:0;font-size:12px;line-height:1.6;color:#9CA3AF;">${address}</p>` : '',
  });
  const subject = `Confirm your subscription to ${name}`.replace(/[\r\n]+/g, ' ');
  return { subject, html };
}

/**
 * Send the double opt-in email. Never throws: returns true when the relay
 * accepted it. Skipped (false) while the platform email kill switch is off.
 */
async function sendConfirmationEmail(sub, settings) {
  if (emailsDisabled()) {
    console.warn('[newsletter] confirmation email skipped: email notifications are disabled');
    return false;
  }
  try {
    const { subject, html } = buildConfirmationEmail(settings, sub.confirmToken);
    await emailService.sendEmail({ to: sub.email, subject, html, ...senderFields(settings) });
    return true;
  } catch (err) {
    console.error('[newsletter] confirmation email failed:', err && err.message);
    return false;
  }
}

/** Welcome email (when enabled in settings). Never throws. */
async function sendWelcomeEmail(sub, settings) {
  if (!settings.welcome || !settings.welcome.enabled) return false;
  if (emailsDisabled()) return false;
  try {
    const r = render.renderEmail({
      subject: settings.welcome.subject,
      preheader: '',
      content: settings.welcome.content,
      settings,
      subscriber: sub,
      links: { unsubscribeUrl: links.unsubscribePageUrl(sub.unsubToken) },
      tracking: { openPixelUrl: null, rewriteLink: null },
    });
    await emailService.sendEmail({
      to: sub.email,
      subject: r.subject,
      html: r.html,
      text: r.text,
      ...senderFields(settings),
      headers: links.listUnsubscribeHeaders(sub.unsubToken),
    });
    return true;
  } catch (err) {
    console.error('[newsletter] welcome email failed:', err && err.message);
    return false;
  }
}

// Lazy: automationService requires campaignService; resolved per call so
// require.cache fakes (tests) apply.
const automationService = () => require('./automationService');

/**
 * A person just became `subscribed` through the site (confirm, or signup with
 * double opt-in off). While the welcome series is on they join it and the
 * single welcome email from settings is NOT sent (the series replaces it).
 * Otherwise the single welcome email goes out as before. Never throws.
 */
async function welcomeNewSubscriber(sub, settings) {
  let seriesOn = false;
  try {
    ({ seriesOn } = await automationService().enroll(sub));
  } catch (err) {
    console.error('[newsletter] welcome series enroll failed:', err && err.message);
  }
  if (seriesOn) return false;
  return sendWelcomeEmail(sub, settings);
}

/**
 * Public paths do not await mail (the response time must not reveal whether
 * an email went out). The promises are tracked so tests can wait for them.
 */
const background = new Set();
function inBackground(fn) {
  const p = Promise.resolve()
    .then(fn)
    .catch((err) => console.error('[newsletter] background email task failed:', err && err.message))
    .finally(() => background.delete(p));
  background.add(p);
  return p;
}
/** Test hook: wait for every background email task. */
async function _flushBackground() {
  while (background.size) await Promise.all([...background]);
}

/**
 * Send a confirmation for a row we just moved to pending. When the send fails
 * the cooldown is released (confirmSentAt backdated) so the person can retry
 * at once; the 7-day link expiry still counts from roughly now.
 */
async function deliverConfirmation(sub, settings) {
  const ok = await sendConfirmationEmail(sub, settings);
  if (!ok) {
    await NewsletterSubscriber.updateOne(
      { _id: sub._id, confirmToken: sub.confirmToken },
      { $set: { confirmSentAt: new Date(Date.now() - RESEND_COOLDOWN_MS - 1000) } }
    ).catch(() => {});
  }
  return ok;
}

// ─── Suppression tombstones (erased addresses) ───────────────

const SUPPRESSED_MESSAGE = 'This address asked not to be emailed. Only the person can sign up again, through the form on your site.';

/** True when this (normalized) address was erased and must not be re-added by an admin. */
async function isSuppressedAddress(addr) {
  return Boolean(await NewsletterSuppression.exists({ emailHash: hashEmail(addr) }));
}

async function writeTombstone(addr, reason) {
  try {
    await NewsletterSuppression.updateOne(
      { emailHash: hashEmail(addr) },
      { $set: { reason, at: new Date() } },
      { upsert: true }
    );
  } catch (err) {
    // A concurrent upsert created it first: it exists, which is all we need.
    if (!(err && err.code === 11000)) throw err;
  }
}

// ─── Public flows ────────────────────────────────────────────

/**
 * Site signup. Always resolves to { ok: true, doubleOptIn } for a valid
 * address, whatever the address's state (no enumeration).
 *
 * An erased address (suppression tombstone) may sign up again, but only
 * through double opt-in, even when double opt-in is off: the person said
 * "stop", so only a click in their own mailbox can say "start" again. The
 * answer stays the generic one (it must not reveal the tombstone).
 */
async function subscribe({ email, name, source = 'site', sourceDetail = '', ip = '', userAgent = '', consentText = '' } = {}) {
  const addr = normalizeEmail(email);
  if (!isValidEmail(addr)) throw httpError(400, 'Enter a valid email address');
  const settings = await settingsService.getSettings();
  const result = { ok: true, doubleOptIn: Boolean(settings.doubleOptIn) };
  const now = new Date();
  const signupTags = settingsService.cleanTags(settings.signupTags || []);
  const consent = {
    at: now,
    ip: cleanText(ip, 100),
    userAgent: cleanText(userAgent, 400),
    text: cleanText(consentText, 500),
    by: '',
  };
  const src = ['site', 'admin', 'import', 'api'].includes(source) ? source : 'site';

  const existing = await NewsletterSubscriber.findOne({ email: addr });

  if (!existing) {
    const pending = Boolean(settings.doubleOptIn) || (await isSuppressedAddress(addr));
    let created;
    try {
      created = await NewsletterSubscriber.create({
        email: addr,
        name: cleanName(name),
        status: pending ? 'pending' : 'subscribed',
        tags: signupTags,
        source: src,
        sourceDetail: cleanText(sourceDetail, 200),
        unsubToken: randomToken(),
        confirmToken: pending ? randomToken() : null,
        confirmSentAt: pending ? now : null,
        subscribedAt: pending ? null : now,
        consent,
      });
    } catch (err) {
      // Lost a race with a concurrent signup for the same address: that
      // request owns the email. Same generic answer.
      if (err && err.code === 11000) return result;
      throw err;
    }
    if (pending) inBackground(() => deliverConfirmation(created, settings));
    else inBackground(() => welcomeNewSubscriber(created, settings));
    return result;
  }

  if (existing.status === 'pending') {
    // Resend, at most once per cooldown. Keep the token so an earlier email's
    // link keeps working.
    const token = existing.confirmToken || randomToken();
    const claimed = await NewsletterSubscriber.findOneAndUpdate(
      {
        _id: existing._id,
        status: 'pending',
        $or: [{ confirmSentAt: null }, { confirmSentAt: { $lt: new Date(now.getTime() - RESEND_COOLDOWN_MS) } }],
      },
      { $set: { confirmToken: token, confirmSentAt: now } },
      { new: true }
    );
    if (claimed) inBackground(() => deliverConfirmation(claimed, settings));
    return result;
  }

  if (existing.status === 'unsubscribed') {
    // Re-consent is required even when double opt-in is off: the person said
    // stop, so only a click in their own mailbox can say start again.
    const moved = await NewsletterSubscriber.findOneAndUpdate(
      { _id: existing._id, status: 'unsubscribed' },
      {
        $set: {
          status: 'pending',
          confirmToken: randomToken(),
          confirmSentAt: now,
          consent,
          ...(cleanName(name) && !existing.name ? { name: cleanName(name) } : {}),
        },
        $addToSet: { tags: { $each: signupTags } },
      },
      { new: true }
    );
    if (moved) inBackground(() => deliverConfirmation(moved, settings));
    return result;
  }

  // subscribed: nothing to do. bounced / complained: suppressed, silently.
  return result;
}

/** Double opt-in link. -> { status: 'confirmed'|'already'|'invalid'|'expired', email? } */
async function confirm(token) {
  if (!isTokenShape(token)) return { status: 'invalid' };
  const sub = await NewsletterSubscriber.findOne({ confirmToken: token });
  if (!sub) return { status: 'invalid' };
  if (sub.status === 'subscribed') return { status: 'already', email: sub.email };
  if (sub.status !== 'pending') return { status: 'invalid' };
  if (!sub.confirmSentAt || Date.now() - new Date(sub.confirmSentAt).getTime() > CONFIRM_TTL_MS) {
    return { status: 'expired', email: sub.email };
  }
  const now = new Date();
  // The token is kept (not cleared) so a second click answers "already"
  // instead of "invalid". It only ever acts on a pending row, and every move
  // back to pending issues a fresh one.
  const updated = await NewsletterSubscriber.findOneAndUpdate(
    { _id: sub._id, status: 'pending', confirmToken: token },
    { $set: { status: 'subscribed', confirmedAt: now, subscribedAt: now, softBounceCount: 0 } },
    { new: true }
  );
  if (!updated) {
    const fresh = await NewsletterSubscriber.findById(sub._id);
    return fresh && fresh.status === 'subscribed' ? { status: 'already', email: fresh.email } : { status: 'invalid' };
  }
  // The person proved the mailbox and asked to come back: an erase tombstone
  // no longer applies.
  await NewsletterSuppression.deleteOne({ emailHash: hashEmail(updated.email) });
  const settings = await settingsService.getSettings();
  inBackground(() => welcomeNewSubscriber(updated, settings));
  return { status: 'confirmed', email: updated.email };
}

async function getByUnsubToken(token) {
  if (!isTokenShape(token)) return null;
  return NewsletterSubscriber.findOne({ unsubToken: token });
}

/**
 * Unsubscribe by token. Idempotent. -> { status: 'unsubscribed'|'invalid', changed, subscriber }
 * Only pending/subscribed move; bounced/complained keep their (stronger) status.
 * `sendId` attributes the unsubscribe to a campaign when it is a send to THIS person.
 */
async function unsubscribe(token, { reason = '', sendId = null } = {}) {
  const sub = await getByUnsubToken(token);
  if (!sub) return { status: 'invalid', changed: false, subscriber: null };
  const why = cleanText(reason, 500);
  const now = new Date();

  let send = null;
  if (sendId && mongoose.isValidObjectId(sendId) && /^[a-f0-9]{24}$/i.test(String(sendId))) {
    send = await NewsletterSend.findOne({ _id: sendId, subscriberId: sub._id }).select('_id campaignId').lean();
  }

  const updated = await NewsletterSubscriber.findOneAndUpdate(
    { _id: sub._id, status: { $in: ACTIVE } },
    {
      $set: {
        status: 'unsubscribed',
        unsubscribedAt: now,
        unsubscribeReason: why,
        unsubscribeCampaignId: send ? send.campaignId : null,
      },
    },
    { new: true }
  );

  if (updated) {
    if (send) {
      await NewsletterSend.updateOne({ _id: send._id, unsubscribedAt: null }, { $set: { unsubscribedAt: now } });
    }
    return { status: 'unsubscribed', changed: true, subscriber: updated };
  }

  // Already out. A reason sent after the one-click (the page's optional
  // "why?" form) is still recorded.
  let current = sub;
  if (why && sub.status === 'unsubscribed') {
    current = (await NewsletterSubscriber.findOneAndUpdate(
      { _id: sub._id, status: 'unsubscribed' },
      { $set: { unsubscribeReason: why } },
      { new: true }
    )) || sub;
  }
  return { status: 'unsubscribed', changed: false, subscriber: current };
}

/**
 * Undo an unsubscribe from the unsubscribe page. -> { status: 'subscribed'|'invalid'|'conflict', current? }
 * Only from `unsubscribed`: bounced/complained stay suppressed.
 */
async function resubscribe(token, { ip = '', userAgent = '' } = {}) {
  const sub = await getByUnsubToken(token);
  if (!sub) return { status: 'invalid' };
  const now = new Date();
  const updated = await NewsletterSubscriber.findOneAndUpdate(
    { _id: sub._id, status: 'unsubscribed' },
    {
      $set: {
        status: 'subscribed',
        subscribedAt: now,
        unsubscribeReason: '',
        unsubscribeCampaignId: null,
        softBounceCount: 0,
        'consent.at': now,
        'consent.ip': cleanText(ip, 100),
        'consent.userAgent': cleanText(userAgent, 400),
        'consent.text': 'Resubscribed on the unsubscribe page',
      },
    },
    { new: true }
  );
  if (updated) return { status: 'subscribed', subscriber: updated };
  const fresh = await NewsletterSubscriber.findById(sub._id).select('status').lean();
  return { status: 'conflict', current: fresh ? fresh.status : null };
}

// ─── Admin ───────────────────────────────────────────────────

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFilter({ status, tag, q } = {}) {
  const filter = {};
  if (status && STATUSES.includes(status)) filter.status = status;
  const t = tag ? settingsService.normalizeTag(tag) : '';
  if (t) filter.tags = t;
  const term = typeof q === 'string' ? q.trim().slice(0, 200) : '';
  if (term) {
    const re = new RegExp(escapeRegex(term), 'i');
    filter.$or = [{ email: re }, { name: re }];
  }
  return filter;
}

const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  email: { email: 1 },
};

async function list({ status, tag, q, page = 1, limit = 25, sort = 'newest' } = {}) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const filter = buildFilter({ status, tag, q });
  const [rows, total] = await Promise.all([
    NewsletterSubscriber.find(filter)
      .sort(SORTS[sort] || SORTS.newest)
      .skip((p - 1) * l)
      .limit(l)
      .lean(),
    NewsletterSubscriber.countDocuments(filter),
  ]);
  return {
    subscribers: rows.map(toSubscriberDTO),
    pagination: { page: p, limit: l, total, pages: Math.max(1, Math.ceil(total / l)) },
  };
}

/** -> { subscriber, sends } or null. */
async function get(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const sub = await NewsletterSubscriber.findById(id).lean();
  if (!sub) return null;
  const sends = await NewsletterSend.find({ subscriberId: sub._id }).sort({ createdAt: -1 }).limit(50).lean();
  const campaignIds = [...new Set(sends.map((s) => String(s.campaignId)))];
  const campaigns = campaignIds.length
    ? await NewsletterCampaign.find({ _id: { $in: campaignIds } }).select('subject name').lean()
    : [];
  const byId = new Map(campaigns.map((c) => [String(c._id), c]));
  return {
    subscriber: toSubscriberDTO(sub),
    sends: sends.map((s) => {
      const c = byId.get(String(s.campaignId));
      return {
        id: String(s._id),
        campaignId: String(s.campaignId),
        subject: c ? c.subject || c.name || '' : '',
        status: s.status,
        sentAt: iso(s.sentAt),
        openedAt: iso(s.openedAt),
        clickedAt: iso(s.clickedAt),
        error: s.error || '',
      };
    }),
  };
}

/**
 * Admin add. status 'subscribed' (admin attests consent) or 'pending'
 * (a confirmation email goes out). 409 { code: 'exists' } when the address is
 * already on the list, whatever its status (suppressed rows are never revived);
 * 409 { code: 'suppressed' } when the address was erased (tombstone).
 * -> { subscriber, emailSent }
 */
async function create({ email, name, tags, status = 'subscribed', by = '' } = {}) {
  const addr = normalizeEmail(email);
  if (!isValidEmail(addr)) throw httpError(400, 'Enter a valid email address');
  if (!['subscribed', 'pending'].includes(status)) throw httpError(400, 'Status must be subscribed or pending');
  if (await isSuppressedAddress(addr)) throw httpError(409, SUPPRESSED_MESSAGE, 'suppressed');
  const settings = await settingsService.getSettings();
  const now = new Date();
  const pending = status === 'pending';
  let created;
  try {
    created = await NewsletterSubscriber.create({
      email: addr,
      name: cleanName(name),
      status,
      tags: settingsService.cleanTags(tags),
      source: 'admin',
      unsubToken: randomToken(),
      confirmToken: pending ? randomToken() : null,
      confirmSentAt: pending ? now : null,
      subscribedAt: pending ? null : now,
      consent: { at: now, ip: '', userAgent: '', text: 'Added by an admin who confirmed consent', by: String(by || '') },
    });
  } catch (err) {
    if (err && err.code === 11000) throw httpError(409, 'This email is already on the list.', 'exists');
    throw err;
  }
  let emailSent = false;
  if (pending) emailSent = await deliverConfirmation(created, settings);
  return { subscriber: toSubscriberDTO(created), emailSent };
}

/**
 * Admin edit: name, tags, and status 'unsubscribed' only (resubscribing goes
 * through sendConfirmation). -> { before, subscriber } or null when not found.
 */
async function update(id, input = {}) {
  if (!mongoose.isValidObjectId(id)) return null;
  const before = await NewsletterSubscriber.findById(id).lean();
  if (!before) return null;
  const body = input && typeof input === 'object' ? input : {};
  const set = {};
  if ('name' in body) {
    if (body.name != null && typeof body.name !== 'string') throw httpError(400, 'Name must be text');
    if (String(body.name ?? '').trim().length > 120) throw httpError(400, 'Name must be 120 characters or less');
    set.name = cleanName(body.name);
  }
  if ('tags' in body) {
    if (!Array.isArray(body.tags)) throw httpError(400, 'Tags must be a list');
    set.tags = settingsService.cleanTags(body.tags);
  }
  if ('status' in body && body.status !== undefined && body.status !== before.status) {
    if (body.status !== 'unsubscribed') {
      throw httpError(400, 'Admins can only unsubscribe people. To resubscribe someone, send them a confirmation email.', 'status_not_allowed');
    }
  }
  if (Object.keys(set).length) await NewsletterSubscriber.updateOne({ _id: before._id }, { $set: set });
  if (body.status === 'unsubscribed') {
    await NewsletterSubscriber.updateOne(
      { _id: before._id, status: { $in: ACTIVE } },
      { $set: { status: 'unsubscribed', unsubscribedAt: new Date(), unsubscribeReason: 'Removed by an admin' } }
    );
  }
  const after = await NewsletterSubscriber.findById(before._id).lean();
  return { before: toSubscriberDTO(before), subscriber: toSubscriberDTO(after) };
}

/**
 * Email a confirmation link: pending -> pending (resend), unsubscribed ->
 * pending. 409 for subscribed/bounced/complained. -> { subscriber, emailSent } or null.
 */
async function sendConfirmation(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const sub = await NewsletterSubscriber.findById(id);
  if (!sub) return null;
  if (!['pending', 'unsubscribed'].includes(sub.status)) {
    throw httpError(409, `This person is ${sub.status}. A confirmation email is not possible.`, 'not_confirmable');
  }
  const now = new Date();
  const claimed = await NewsletterSubscriber.findOneAndUpdate(
    {
      _id: sub._id,
      status: { $in: ['pending', 'unsubscribed'] },
      $or: [{ confirmSentAt: null }, { confirmSentAt: { $lt: new Date(now.getTime() - ADMIN_RESEND_COOLDOWN_MS) } }],
    },
    {
      $set: {
        status: 'pending',
        // A pending row keeps its token (earlier links keep working); a row
        // coming back from unsubscribed gets a fresh one.
        confirmToken: sub.status === 'pending' && sub.confirmToken ? sub.confirmToken : randomToken(),
        confirmSentAt: now,
      },
    },
    { new: true }
  );
  if (!claimed) {
    const fresh = await NewsletterSubscriber.findById(sub._id);
    if (fresh && ['pending', 'unsubscribed'].includes(fresh.status)) {
      throw httpError(429, 'A confirmation email was sent less than a minute ago.', 'too_soon');
    }
    throw httpError(409, 'This person can no longer be sent a confirmation email.', 'not_confirmable');
  }
  const settings = await settingsService.getSettings();
  const emailSent = await deliverConfirmation(claimed, settings);
  return { subscriber: toSubscriberDTO(claimed), emailSent };
}

/**
 * GDPR erase: the subscriber, their sends and their click rows. -> { email } or null
 *
 * The row is the only record that the address opted out, so a suppression
 * tombstone (sha256 of the address, not the address) is written FIRST, for
 * every erased address: an erase request means "stop emailing me". Reason =
 * the suppressed status when there was one, else 'erased'.
 */
async function remove(id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const sub = await NewsletterSubscriber.findById(id).select('_id email status').lean();
  if (!sub) return null;
  await writeTombstone(sub.email, SUPPRESSED.includes(sub.status) ? sub.status : 'erased');
  // Welcome series progress first (ids only, but it is still about this
  // person): a welcome tick that already loaded them can then no longer
  // advance them, and takes back any row it queues (automationService.tick).
  await NewsletterAutomationEnrollment.deleteMany({ subscriberId: sub._id });
  const sendIds = await NewsletterSend.find({ subscriberId: sub._id }).distinct('_id');
  if (sendIds.length) await NewsletterLinkClick.deleteMany({ sendId: { $in: sendIds } });
  await NewsletterSend.deleteMany({ subscriberId: sub._id });
  await NewsletterSubscriber.deleteOne({ _id: sub._id });
  // Once more: a row a racing welcome tick inserted after the first pass
  // would keep the erased address.
  await NewsletterSend.deleteMany({ subscriberId: sub._id });
  return { email: sub.email };
}

// ─── CSV ─────────────────────────────────────────────────────

/**
 * RFC 4180 parser: quoted fields with commas, "" escapes and line breaks;
 * CRLF/LF/CR line ends; BOM stripped. Returns [{ line, cells }] where `line`
 * is the 1-based line the record starts on.
 */
function parseCsv(text, delimiter = ',') {
  const s = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let cells = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const endField = () => {
    cells.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push({ line: rowLine, cells });
    cells = [];
  };
  while (i < s.length) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      if (c === '\n' || (c === '\r' && s[i + 1] !== '\n')) line++;
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field.trim() === '') {
      field = '';
      inQuotes = true;
      i++;
      continue;
    }
    if (c === delimiter) {
      endField();
      i++;
      continue;
    }
    if (c === '\r' || c === '\n') {
      endRow();
      if (c === '\r' && s[i + 1] === '\n') i++;
      i++;
      line++;
      rowLine = line;
      continue;
    }
    field += c;
    i++;
  }
  if (field !== '' || cells.length) endRow();
  return rows;
}

/** Pick the delimiter from the first line: the most frequent of , ; tab (outside quotes). */
function detectDelimiter(text) {
  const firstLine = String(text || '').replace(/^﻿/, '').split(/\r?\n|\r/)[0] || '';
  const unquoted = firstLine.replace(/"[^"]*"/g, '');
  const count = (ch) => unquoted.split(ch).length - 1;
  const counts = [
    [',', count(',')],
    [';', count(';')],
    ['\t', count('\t')],
  ];
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

const HEADER_ALIASES = {
  email: ['email', 'e-mail', 'email address', 'email_address', 'emailaddress', 'mail'],
  name: ['name', 'full name', 'full_name', 'fullname'],
  first: ['first_name', 'first name', 'firstname', 'first', 'given name'],
  last: ['last_name', 'last name', 'lastname', 'last', 'surname', 'family name'],
  tags: ['tags', 'tag', 'labels'],
};

function headerMap(cells) {
  const norm = cells.map((c) => String(c || '').trim().toLowerCase());
  const map = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = norm.findIndex((c) => aliases.includes(c));
    if (idx !== -1) map[key] = idx;
  }
  return map.email !== undefined ? map : null;
}

/**
 * Import rows. Existing pending/subscribed people get the new tags and an
 * empty name filled; their status never changes. Suppressed people are not
 * touched at all (counted as `suppressed`), and neither are erased addresses
 * (suppression tombstones, also counted as `suppressed`). New people are created with
 * `status` ('subscribed' or 'pending' + a confirmation email each).
 */
async function importCsv({ csv, tags, status = 'subscribed', by = '' } = {}) {
  if (typeof csv !== 'string' || !csv.trim()) throw httpError(400, 'The CSV is empty.');
  if (Buffer.byteLength(csv, 'utf8') > IMPORT_MAX_BYTES) throw httpError(400, 'The CSV is larger than 5 MB.');
  if (!['subscribed', 'pending'].includes(status)) throw httpError(400, 'Status must be subscribed or pending');

  const delimiter = detectDelimiter(csv);
  const tagSplit = delimiter === ';' ? /\|/ : /[;|]/;
  const rows = parseCsv(csv, delimiter).filter((r) => r.cells.some((c) => String(c).trim() !== ''));
  if (!rows.length) throw httpError(400, 'The CSV has no rows.');

  let cols = { email: 0, name: 1 };
  let dataRows = rows;
  const header = headerMap(rows[0].cells);
  if (header) {
    cols = header;
    dataRows = rows.slice(1);
  }
  if (dataRows.length > IMPORT_MAX_ROWS) throw httpError(400, `The CSV has more than ${IMPORT_MAX_ROWS.toLocaleString('en-US')} rows.`);
  if (status === 'pending' && dataRows.length > IMPORT_MAX_PENDING_ROWS) {
    throw httpError(400, `A confirmation import is limited to ${IMPORT_MAX_PENDING_ROWS} rows. Split the file, or import as subscribed.`);
  }

  const importTags = settingsService.cleanTags(tags);
  const result = {
    created: 0,
    updated: 0,
    skipped: { invalid: 0, duplicate: 0, suppressed: 0 },
    errors: [],
  };
  const addError = (line, email, reason) => {
    if (result.errors.length < IMPORT_MAX_ERRORS) result.errors.push({ line, email: String(email || '').slice(0, 254), reason });
  };

  // 1. Parse + validate + de-duplicate within the file.
  const valid = new Map(); // email -> { line, name, tags }
  for (const r of dataRows) {
    const cell = (k) => (cols[k] !== undefined ? String(r.cells[cols[k]] ?? '').trim() : '');
    const raw = cell('email');
    const email = normalizeEmail(raw);
    if (!isValidEmail(email)) {
      result.skipped.invalid++;
      addError(r.line, raw, 'Invalid email address');
      continue;
    }
    if (valid.has(email)) {
      result.skipped.duplicate++;
      addError(r.line, email, 'Duplicate in this file');
      continue;
    }
    const name = cleanName(cell('name') || [cell('first'), cell('last')].filter(Boolean).join(' '));
    const rowTags = cell('tags') ? cell('tags').split(tagSplit) : [];
    valid.set(email, { line: r.line, name, tags: settingsService.cleanTags([...importTags, ...rowTags]) });
  }

  // 2. Existing rows (chunked lookups).
  const emails = [...valid.keys()];
  const existing = new Map();
  for (let i = 0; i < emails.length; i += 1000) {
    const chunk = emails.slice(i, i + 1000);
    const found = await NewsletterSubscriber.find({ email: { $in: chunk } }).select('_id email name status tags').lean();
    for (const f of found) existing.set(f.email, f);
  }

  // Erased addresses (tombstones) are never re-added by an import.
  const newEmails = emails.filter((e) => !existing.has(e));
  const tombstoned = new Set();
  for (let i = 0; i < newEmails.length; i += 1000) {
    const byHash = new Map(newEmails.slice(i, i + 1000).map((e) => [hashEmail(e), e]));
    const found = await NewsletterSuppression.find({ emailHash: { $in: [...byHash.keys()] } }).select('emailHash').lean();
    for (const f of found) tombstoned.add(byHash.get(f.emailHash));
  }

  const now = new Date();
  const updates = [];
  const toCreate = [];
  for (const [email, row] of valid) {
    const cur = existing.get(email);
    if (!cur && tombstoned.has(email)) {
      result.skipped.suppressed++;
      addError(row.line, email, 'Not added: this person asked not to be emailed');
      continue;
    }
    if (!cur) {
      toCreate.push({ email, ...row });
      continue;
    }
    if (SUPPRESSED.includes(cur.status)) {
      result.skipped.suppressed++;
      addError(row.line, email, `Not changed: ${cur.status}`);
      continue;
    }
    const newTags = row.tags.filter((t) => !(cur.tags || []).includes(t));
    const fillName = !cur.name && row.name;
    if (!newTags.length && !fillName) {
      // Already on the list with nothing to add.
      result.skipped.duplicate++;
      continue;
    }
    const update = {};
    if (newTags.length) update.$addToSet = { tags: { $each: newTags } };
    if (fillName) update.$set = { name: row.name };
    updates.push({
      updateOne: {
        // The status guard keeps the rule even if the row changed since the read.
        filter: { _id: cur._id, status: { $in: ACTIVE } },
        update,
      },
    });
  }
  for (let i = 0; i < updates.length; i += 1000) {
    const r = await NewsletterSubscriber.bulkWrite(updates.slice(i, i + 1000), { ordered: false });
    result.updated += r.modifiedCount || 0;
  }

  // 3. New rows.
  const pending = status === 'pending';
  const created = [];
  for (let i = 0; i < toCreate.length; i += 1000) {
    const docs = toCreate.slice(i, i + 1000).map((r) => ({
      email: r.email,
      name: r.name,
      status,
      tags: settingsService.cleanTags(r.tags),
      source: 'import',
      sourceDetail: 'csv',
      unsubToken: randomToken(),
      confirmToken: pending ? randomToken() : null,
      confirmSentAt: pending ? now : null,
      subscribedAt: pending ? null : now,
      consent: { at: now, ip: '', userAgent: '', text: 'Imported by an admin who confirmed consent', by: String(by || '') },
    }));
    try {
      const inserted = await NewsletterSubscriber.insertMany(docs, { ordered: false });
      created.push(...inserted);
    } catch (err) {
      // Duplicate keys from a concurrent signup: keep the rows that made it.
      const inserted = (err && (err.insertedDocs || (err.result && err.result.insertedDocs))) || [];
      const writeErrors = (err && err.writeErrors) || [];
      if (!writeErrors.length && err && err.code !== 11000) throw err;
      created.push(...inserted);
      result.skipped.duplicate += docs.length - inserted.length;
    }
  }
  result.created = created.length;

  if (pending && created.length) {
    const settings = await settingsService.getSettings();
    let sent = 0;
    let failed = 0;
    const queue = [...created];
    const worker = async () => {
      while (queue.length) {
        const sub = queue.shift();
        if (await deliverConfirmation(sub, settings)) sent++;
        else failed++;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    result.confirmationsSent = sent;
    result.confirmationsFailed = failed;
  }
  return result;
}

/** Neutralize spreadsheet formulas, then quote per RFC 4180 when needed. */
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

const EXPORT_COLUMNS = ['email', 'name', 'status', 'tags', 'source', 'created_at', 'confirmed_at', 'unsubscribed_at'];

/** -> CSV string (UTF-8 BOM so Excel reads accents right; the importer strips it). */
async function exportCsv({ status, tag } = {}) {
  const filter = buildFilter({ status, tag });
  const lines = [EXPORT_COLUMNS.join(',')];
  const cursor = NewsletterSubscriber.find(filter)
    .sort({ createdAt: 1, _id: 1 })
    .select('email name status tags source createdAt confirmedAt unsubscribedAt')
    .lean()
    .cursor();
  for await (const s of cursor) {
    lines.push(
      [
        s.email,
        s.name || '',
        s.status,
        (s.tags || []).join(';'),
        s.source || '',
        iso(s.createdAt) || '',
        iso(s.confirmedAt) || '',
        iso(s.unsubscribedAt) || '',
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

// ─── Stats ───────────────────────────────────────────────────

/** All statuses, sorted by count desc then name. -> [{ tag, count }] */
async function tagCounts() {
  const rows = await NewsletterSubscriber.aggregate([
    { $unwind: '$tags' },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 500 },
  ]);
  return rows.map((r) => ({ tag: r._id, count: r.count }));
}

/** -> { total, pending, subscribed, unsubscribed, bounced, complained } */
async function counts() {
  const rows = await NewsletterSubscriber.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
  const out = { total: 0 };
  for (const s of STATUSES) out[s] = 0;
  for (const r of rows) {
    if (r._id in out) out[r._id] = r.n;
    out.total += r.n;
  }
  return out;
}

/**
 * Daily new subscriptions and unsubscribes for the last `days` UTC days
 * (today included), zero-filled, oldest first.
 * -> [{ date: 'YYYY-MM-DD', subscribed, unsubscribed }]
 *
 * Based on subscribedAt / unsubscribedAt, which hold the LATEST transition:
 * someone who left and came back counts once, on the day they came back.
 */
async function growth(days = 30) {
  const n = Math.min(365, Math.max(1, parseInt(days, 10) || 30));
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const start = new Date(today.getTime() - (n - 1) * 86400000);
  const byDay = async (field) => {
    const rows = await NewsletterSubscriber.aggregate([
      { $match: { [field]: { $gte: start } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: `$${field}`, timezone: 'UTC' } }, n: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r) => [r._id, r.n]));
  };
  const [subs, unsubs] = await Promise.all([byDay('subscribedAt'), byDay('unsubscribedAt')]);
  const out = [];
  for (let i = 0; i < n; i++) {
    const date = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
    out.push({ date, subscribed: subs.get(date) || 0, unsubscribed: unsubs.get(date) || 0 });
  }
  return out;
}

module.exports = {
  normalizeEmail,
  isValidEmail,
  maskEmail,
  toSubscriberDTO,
  subscribe,
  confirm,
  getByUnsubToken,
  unsubscribe,
  resubscribe,
  list,
  get,
  create,
  update,
  sendConfirmation,
  remove,
  importCsv,
  exportCsv,
  parseCsv,
  csvCell,
  tagCounts,
  counts,
  growth,
  isSuppressedAddress,
  SUPPRESSED_MESSAGE,
  // internals for tests
  _flushBackground,
  buildConfirmationEmail,
  CONFIRM_TTL_MS,
  RESEND_COOLDOWN_MS,
};
