/**
 * Newsletter campaigns: CRUD, sendable checks, the status machine
 * (see models/NewsletterCampaign.js), stats and reports.
 *
 * Every status change is ONE conditional atomic update (`findOneAndUpdate`
 * filtered on the expected status, and on `version` where an edit could race
 * the transition). The send worker (./sender.js) relies on that: it runs from
 * the cron AND from the in-process kick of sendNow()/resume().
 *
 * Errors are NewsletterError (status, code, readable message). The admin UI
 * shows the message verbatim: short sentences, no em dashes.
 */
const mongoose = require('mongoose');
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const NewsletterLinkClick = require('../../models/NewsletterLinkClick');
const settingsService = require('./settingsService');
const links = require('./links');

const { STATUSES, EDITABLE } = NewsletterCampaign;

// Lazy: render.js is BE-A's module and the system settings cache is faked in
// tests. Resolved per call so require.cache fakes always apply.
const render = () => require('./render');
const systemSettings = () => require('../systemSettingsService');
const emailService = () => require('../../utils/emailService');

class NewsletterError extends Error {
  constructor(status, message, code = undefined, extra = undefined) {
    super(message);
    this.name = 'NewsletterError';
    this.status = status;
    if (code) this.code = code;
    if (extra) this.extra = extra;
  }
}

const SENDABLE_MESSAGES = Object.freeze({
  missing_subject: 'Add a subject line first.',
  empty_content: 'Write the email content first.',
  missing_postal_address: 'Add your postal address in newsletter settings. Every email footer must include it.',
  empty_audience: 'No subscribers match this audience.',
  email_disabled: 'Email sending is turned off in system settings. Turn it on to send.',
});

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const YEAR = 365 * 24 * HOUR;
const MAX_TEST_EMAILS = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ─── helpers ────────────────────────────────────────────────────────────────

const iso = (d) => (d ? new Date(d).toISOString() : null);

function notFound() {
  return new NewsletterError(404, 'Campaign not found.', 'not_found');
}

function emailDisabled() {
  const s = systemSettings().getSettings() || {};
  return s.emailNotificationsEnabled === false;
}

function toObjectId(id) {
  if (id instanceof mongoose.Types.ObjectId) return id;
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw notFound();
  return new mongoose.Types.ObjectId(String(id));
}

function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validate the editable fields of a campaign. Returns a $set object with only
 * the keys present in `input`. Strings are stored as typed (no trim: the
 * editor autosaves mid-word); emptiness is checked at send time.
 */
function cleanInput(input) {
  const body = input && typeof input === 'object' ? input : {};
  const set = {};
  const bad = (msg) => {
    throw new NewsletterError(400, msg, 'invalid_input');
  };
  const line = (key, label, max) => {
    if (!(key in body) || body[key] == null) return;
    if (typeof body[key] !== 'string') bad(`${label} must be text.`);
    const v = body[key];
    if (v.length > max) bad(`${label} must be ${max} characters or less.`);
    if (/[\r\n]/.test(v)) bad(`${label} must be one line.`);
    set[key] = v;
  };
  line('name', 'Name', 200);
  line('subject', 'Subject', 200);
  line('preheader', 'Preview text', 200);
  if ('content' in body && body.content != null) {
    if (typeof body.content !== 'string') bad('Content must be text.');
    if (body.content.length > 200000) bad('Content must be 200,000 characters or less.');
    set.content = body.content;
  }
  if ('audience' in body && body.audience != null) {
    const a = body.audience;
    if (typeof a !== 'object' || Array.isArray(a)) bad('Audience is not valid.');
    const type = a.type || 'all';
    if (type !== 'all' && type !== 'tags') bad('Audience must be all subscribers or tags.');
    const tags = type === 'tags' ? settingsService.cleanTags(Array.isArray(a.tags) ? a.tags : []) : [];
    set.audience = { type, tags };
  }
  for (const k of ['trackOpens', 'trackClicks']) {
    if (k in body && body[k] != null) {
      if (typeof body[k] !== 'boolean') bad(`${k} must be true or false.`);
      set[k] = body[k];
    }
  }
  return set;
}

// ─── serializers ────────────────────────────────────────────────────────────

function serialize(c) {
  if (!c) return null;
  return {
    id: String(c._id),
    name: c.name || '',
    subject: c.subject || '',
    preheader: c.preheader || '',
    content: c.content || '',
    status: c.status,
    audience: { type: c.audience?.type || 'all', tags: [...(c.audience?.tags || [])] },
    trackOpens: c.trackOpens !== false,
    trackClicks: c.trackClicks !== false,
    scheduledAt: iso(c.scheduledAt),
    startedAt: iso(c.startedAt),
    completedAt: iso(c.completedAt),
    canceledAt: iso(c.canceledAt),
    pausedAt: iso(c.pausedAt),
    pauseReason: c.pauseReason || '',
    recipientCount: c.recipientCount || 0,
    version: c.version || 1,
    createdBy: c.createdBy || '',
    updatedBy: c.updatedBy || '',
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
  };
}

function summarize(c, stats) {
  const s = serialize(c);
  delete s.content;
  s.stats = stats || emptyStats();
  return s;
}

// ─── stats ──────────────────────────────────────────────────────────────────

function emptyStats() {
  return withRates({
    bounceBase: 0,
    recipients: 0,
    queued: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    canceled: 0,
    opened: 0,
    clicked: 0,
    unsubscribed: 0,
    bounced: 0,
    complained: 0,
  });
}

/**
 * Rates over `sent`, except bounceRate: a hard bounce at RCPT leaves the row
 * `failed` (with bouncedAt), a webhook bounce leaves it `sent`. So bounceRate
 * = rows with bouncedAt / (sent rows + failed rows with bouncedAt), null when
 * that base is 0. `bounceBase` is internal (not part of the Stats shape).
 */
function withRates(raw) {
  const { bounceBase = 0, ...s } = raw;
  const rate = (n) => (s.sent > 0 ? Math.min(1, n / s.sent) : null);
  const base = s.sent + bounceBase;
  return {
    ...s,
    openRate: rate(s.opened),
    clickRate: rate(s.clicked),
    unsubscribeRate: rate(s.unsubscribed),
    bounceRate: base > 0 ? Math.min(1, s.bounced / base) : null,
  };
}

const countIf = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
const isStatus = (s) => ({ $eq: ['$status', s] });
// Dates sort above null in BSON order; a missing/null field is not > null.
const hasDate = (f) => ({ $gt: [`$${f}`, null] });

/** Map<campaignId string, Stats> for the given ids, one aggregate. */
async function statsByCampaign(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await NewsletterSend.aggregate([
    { $match: { campaignId: { $in: ids.map(toObjectId) } } },
    {
      $group: {
        _id: '$campaignId',
        recipients: { $sum: 1 },
        queued: countIf(isStatus('queued')),
        sending: countIf(isStatus('sending')),
        sent: countIf(isStatus('sent')),
        failed: countIf(isStatus('failed')),
        skipped: countIf(isStatus('skipped')),
        canceled: countIf(isStatus('canceled')),
        opened: countIf(hasDate('openedAt')),
        clicked: countIf(hasDate('clickedAt')),
        unsubscribed: countIf(hasDate('unsubscribedAt')),
        bounced: countIf(hasDate('bouncedAt')),
        complained: countIf(hasDate('complainedAt')),
        // failed rows that bounced at RCPT (denominator of bounceRate)
        bounceBase: countIf({ $and: [isStatus('failed'), hasDate('bouncedAt')] }),
      },
    },
  ]);
  for (const r of rows) {
    const { _id, ...counts } = r;
    out.set(String(_id), withRates(counts));
  }
  return out;
}

async function stats(id) {
  const c = await NewsletterCampaign.findById(toObjectId(id)).select('_id').lean();
  if (!c) throw notFound();
  const map = await statsByCampaign([c._id]);
  return map.get(String(c._id)) || emptyStats();
}

// ─── audience ───────────────────────────────────────────────────────────────

/** Mongo filter for the people a campaign goes to (always subscribed only). */
function audienceQuery(audience) {
  const a = audience || {};
  if (a.type === 'tags') {
    return { status: 'subscribed', tags: { $in: settingsService.cleanTags(a.tags || []) } };
  }
  return { status: 'subscribed' };
}

async function audienceCount(audience) {
  return NewsletterSubscriber.countDocuments(audienceQuery(audience));
}

// ─── sendable checks ────────────────────────────────────────────────────────

/**
 * First reason this campaign cannot go out, as { code, error }, or null.
 * Used by schedule(), sendNow() and the worker when a scheduled campaign
 * comes due.
 */
async function checkSendable(campaign, { settings } = {}) {
  const s = settings || (await settingsService.getSettings());
  const fail = (code) => ({ code, error: SENDABLE_MESSAGES[code] });
  if (!String(campaign.subject || '').trim()) return fail('missing_subject');
  if (!String(campaign.content || '').trim()) return fail('empty_content');
  if (!String(s.postalAddress || '').trim()) return fail('missing_postal_address');
  if ((await audienceCount(campaign.audience)) === 0) return fail('empty_audience');
  if (emailDisabled()) return fail('email_disabled');
  return null;
}

async function assertSendable(campaign, opts) {
  const problem = await checkSendable(campaign, opts);
  if (problem) throw new NewsletterError(400, problem.error, problem.code);
}

/** Content warnings for the editor (render.checkContent). Never throws. */
async function warningsFor(campaign, settings) {
  try {
    const s = settings || (await settingsService.getSettings());
    return render().checkContent({ subject: campaign.subject || '', content: campaign.content || '', settings: s }) || [];
  } catch (err) {
    console.error('[newsletter] checkContent failed:', err.message);
    return [];
  }
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

async function list({ status, page, limit } = {}) {
  const filter = {};
  if (status) {
    const wanted = String(status)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => STATUSES.includes(s));
    if (!wanted.length) throw new NewsletterError(400, 'Unknown campaign status.', 'invalid_input');
    filter.status = { $in: wanted };
  }
  const lim = clampInt(limit, 20, 1, 100);
  const pg = clampInt(page, 1, 1, 100000);
  const [docs, total] = await Promise.all([
    NewsletterCampaign.find(filter)
      .select('-content')
      .sort({ createdAt: -1, _id: -1 })
      .skip((pg - 1) * lim)
      .limit(lim)
      .lean(),
    NewsletterCampaign.countDocuments(filter),
  ]);
  const map = await statsByCampaign(docs.map((d) => d._id));
  return {
    campaigns: docs.map((d) => summarize(d, map.get(String(d._id)))),
    pagination: { page: pg, limit: lim, total, pages: Math.max(1, Math.ceil(total / lim)) },
  };
}

async function get(id) {
  const c = await NewsletterCampaign.findById(toObjectId(id)).lean();
  if (!c) throw notFound();
  return c;
}

async function create(input, { by = '', settings } = {}) {
  const s = settings || (await settingsService.getSettings());
  const set = cleanInput(input);
  const doc = await NewsletterCampaign.create({
    trackOpens: s.defaultTrackOpens !== false,
    trackClicks: s.defaultTrackClicks !== false,
    ...set,
    status: 'draft',
    createdBy: by,
    updatedBy: by,
  });
  return doc.toObject();
}

/** Explain why a conditional update matched nothing. Always throws. */
async function explainMiss(id, { allowed, expectedVersion, message }) {
  const cur = await NewsletterCampaign.findById(id).select('status version').lean();
  if (!cur) throw notFound();
  if (!allowed.includes(cur.status)) {
    throw new NewsletterError(409, message, 'not_editable', { status: cur.status, version: cur.version });
  }
  if (expectedVersion != null && cur.version !== expectedVersion) {
    throw new NewsletterError(
      409,
      'Someone else changed this campaign. Reload to see the latest version.',
      'version_conflict',
      { version: cur.version }
    );
  }
  throw new NewsletterError(409, 'The campaign changed. Try again.', 'conflict', { version: cur.version });
}

const NOT_EDITABLE_MSG = 'This campaign can no longer be edited.';

async function update(id, input, { by = '' } = {}) {
  const _id = toObjectId(id);
  const body = input && typeof input === 'object' ? input : {};
  let version = null;
  if (body.version != null) {
    version = Number(body.version);
    if (!Number.isInteger(version)) throw new NewsletterError(400, 'version must be a whole number.', 'invalid_input');
  }
  const set = cleanInput(body);
  const filter = { _id, status: { $in: EDITABLE } };
  if (version != null) filter.version = version;
  // Read the pre-image with the update (new: false) so `changed` lists only
  // fields whose value really changed: the editor autosaves every field.
  const before = await NewsletterCampaign.findOneAndUpdate(
    filter,
    // An edit answers a "did not send at its scheduled time" notice, so clear it.
    { $set: { ...set, updatedBy: by, pauseReason: '' }, $inc: { version: 1 } },
    { new: false }
  ).lean();
  if (!before) await explainMiss(_id, { allowed: EDITABLE, expectedVersion: version, message: NOT_EDITABLE_MSG });
  const doc = await NewsletterCampaign.findById(_id).lean();
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const changed = Object.keys(set).filter((k) => !same(before[k], set[k]));
  return { campaign: doc, changed };
}

async function remove(id) {
  const _id = toObjectId(id);
  const r = await NewsletterCampaign.deleteOne({ _id, status: { $in: ['draft', 'canceled'] } });
  if (r.deletedCount !== 1) {
    const cur = await NewsletterCampaign.findById(_id).select('status').lean();
    if (!cur) throw notFound();
    throw new NewsletterError(409, 'Only drafts and canceled campaigns can be deleted.', 'not_deletable', {
      status: cur.status,
    });
  }
  await Promise.all([NewsletterSend.deleteMany({ campaignId: _id }), NewsletterLinkClick.deleteMany({ campaignId: _id })]);
  return { success: true };
}

async function duplicate(id, { by = '' } = {}) {
  const src = await get(id);
  const label = src.name || src.subject || 'Untitled campaign';
  const doc = await NewsletterCampaign.create({
    name: `Copy of ${label}`.slice(0, 200),
    subject: src.subject,
    preheader: src.preheader,
    content: src.content,
    audience: { type: src.audience?.type || 'all', tags: [...(src.audience?.tags || [])] },
    trackOpens: src.trackOpens,
    trackClicks: src.trackClicks,
    status: 'draft',
    createdBy: by,
    updatedBy: by,
  });
  return doc.toObject();
}

// ─── status transitions ─────────────────────────────────────────────────────

/**
 * Run a read-check-claim transition. The claim is filtered on the version that
 * was checked, so an autosave landing between the check and the claim cannot
 * slip unchecked content through; that race is retried a few times.
 */
async function claimEditable(id, { check, buildSet, message }) {
  const _id = toObjectId(id);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const cur = await NewsletterCampaign.findById(_id).lean();
    if (!cur) throw notFound();
    if (!EDITABLE.includes(cur.status)) {
      throw new NewsletterError(409, message, 'not_editable', { status: cur.status, version: cur.version });
    }
    if (check) await check(cur);
    const doc = await NewsletterCampaign.findOneAndUpdate(
      { _id, status: { $in: EDITABLE }, version: cur.version },
      { $set: buildSet(cur) },
      { new: true }
    ).lean();
    if (doc) return doc;
  }
  return explainMiss(_id, { allowed: EDITABLE, message });
}

function parseScheduledAt(value, now) {
  const d = value instanceof Date ? value : new Date(typeof value === 'string' || typeof value === 'number' ? value : NaN);
  if (!value || Number.isNaN(d.getTime())) throw new NewsletterError(400, 'Pick a valid date and time.', 'invalid_date');
  if (d.getTime() < now.getTime() + MINUTE) {
    throw new NewsletterError(400, 'Pick a time at least one minute from now.', 'invalid_date');
  }
  if (d.getTime() > now.getTime() + YEAR) {
    throw new NewsletterError(400, 'Pick a time within the next year.', 'invalid_date');
  }
  return d;
}

async function schedule(id, scheduledAt, { by = '', now = new Date() } = {}) {
  const when = parseScheduledAt(scheduledAt, now);
  const settings = await settingsService.getSettings();
  return claimEditable(id, {
    message: 'This campaign was already sent or canceled.',
    check: (cur) => assertSendable(cur, { settings }),
    buildSet: () => ({ status: 'scheduled', scheduledAt: when, pauseReason: '', updatedBy: by }),
  });
}

async function unschedule(id, { by = '' } = {}) {
  const _id = toObjectId(id);
  const doc = await NewsletterCampaign.findOneAndUpdate(
    { _id, status: 'scheduled' },
    { $set: { status: 'draft', scheduledAt: null, pauseReason: '', updatedBy: by } },
    { new: true }
  ).lean();
  if (!doc) await explainMiss(_id, { allowed: ['scheduled'], message: 'This campaign is not scheduled.' });
  return doc;
}

function kickSender() {
  setImmediate(() => {
    try {
      Promise.resolve(require('./sender').tick()).catch((err) =>
        console.error('[newsletter] send kick failed:', err.message)
      );
    } catch (err) {
      console.error('[newsletter] send kick failed:', err.message);
    }
  });
}

/**
 * draft|scheduled -> sending. Records the sender identity snapshot, then kicks
 * the worker in-process so the first batch does not wait for the cron minute.
 */
async function sendNow(id, { by = '', kick = true } = {}) {
  const settings = await settingsService.getSettings();
  const doc = await claimEditable(id, {
    message: 'This campaign was already sent or is sending.',
    check: (cur) => assertSendable(cur, { settings }),
    buildSet: () => ({
      status: 'sending',
      startedAt: new Date(),
      pausedAt: null,
      pauseReason: '',
      failureStreak: 0,
      rejectStreak: 0,
      sentFromName: settings.fromName || '',
      sentFromEmail: settingsService.resolveFromEmail(settings),
      updatedBy: by,
    }),
  });
  if (kick) kickSender();
  return doc;
}

async function pause(id, { by = '' } = {}) {
  const _id = toObjectId(id);
  const doc = await NewsletterCampaign.findOneAndUpdate(
    { _id, status: 'sending' },
    { $set: { status: 'paused', pausedAt: new Date(), pauseReason: '', updatedBy: by } },
    { new: true }
  ).lean();
  if (!doc) await explainMiss(_id, { allowed: ['sending'], message: 'Only a campaign that is sending can be paused.' });
  return doc;
}

async function resume(id, { by = '', kick = true } = {}) {
  const _id = toObjectId(id);
  if (emailDisabled()) throw new NewsletterError(400, SENDABLE_MESSAGES.email_disabled, 'email_disabled');
  const settings = await settingsService.getSettings();
  if (!String(settings.postalAddress || '').trim()) {
    throw new NewsletterError(400, SENDABLE_MESSAGES.missing_postal_address, 'missing_postal_address');
  }
  const doc = await NewsletterCampaign.findOneAndUpdate(
    { _id, status: 'paused' },
    // The admin looked at the breaker's pause and chose to go on: new streak.
    { $set: { status: 'sending', pausedAt: null, pauseReason: '', failureStreak: 0, rejectStreak: 0, updatedBy: by } },
    { new: true }
  ).lean();
  if (!doc) await explainMiss(_id, { allowed: ['paused'], message: 'Only a paused campaign can be resumed.' });
  if (kick) kickSender();
  return doc;
}

async function cancel(id, { by = '' } = {}) {
  const _id = toObjectId(id);
  const doc = await NewsletterCampaign.findOneAndUpdate(
    { _id, status: { $in: ['scheduled', 'sending', 'paused'] } },
    { $set: { status: 'canceled', canceledAt: new Date(), updatedBy: by } },
    { new: true }
  ).lean();
  if (!doc) {
    await explainMiss(_id, {
      allowed: ['scheduled', 'sending', 'paused'],
      message: 'Only a scheduled, sending or paused campaign can be canceled.',
    });
  }
  // Rows already claimed by the worker finish; everything still queued is dropped.
  await NewsletterSend.updateMany({ campaignId: _id, status: 'queued' }, { $set: { status: 'canceled' } });
  return doc;
}

// ─── reports ────────────────────────────────────────────────────────────────

async function topLinks(campaignId) {
  const rows = await NewsletterLinkClick.aggregate([
    { $match: { campaignId } },
    { $group: { _id: { url: '$url', sendId: '$sendId' }, n: { $sum: 1 } } },
    { $group: { _id: '$_id.url', clicks: { $sum: '$n' }, uniqueClicks: { $sum: 1 } } },
    { $sort: { clicks: -1, uniqueClicks: -1, _id: 1 } },
    { $limit: 50 },
  ]);
  return rows.map((r) => ({ url: r._id, clicks: r.clicks, uniqueClicks: r.uniqueClicks }));
}

/** Hourly first opens / first clicks for the first 72 h after startedAt (up to now). */
async function timeline(campaign, now = new Date()) {
  if (!campaign.startedAt) return [];
  const start = new Date(campaign.startedAt);
  start.setUTCMinutes(0, 0, 0);
  const hours = Math.max(1, Math.min(72, Math.floor((now.getTime() - start.getTime()) / HOUR) + 1));
  const end = new Date(start.getTime() + hours * HOUR);
  const bucket = (field) =>
    NewsletterSend.aggregate([
      { $match: { campaignId: campaign._id, [field]: { $gte: start, $lt: end } } },
      {
        $group: {
          _id: { $floor: { $divide: [{ $subtract: [`$${field}`, start] }, HOUR] } },
          n: { $sum: 1 },
        },
      },
    ]);
  const [opens, clicks] = await Promise.all([bucket('openedAt'), bucket('clickedAt')]);
  const toMap = (rows) => new Map(rows.map((r) => [Number(r._id), r.n]));
  const om = toMap(opens);
  const cm = toMap(clicks);
  return Array.from({ length: hours }, (_, i) => ({
    hour: new Date(start.getTime() + i * HOUR).toISOString(),
    opens: om.get(i) || 0,
    clicks: cm.get(i) || 0,
  }));
}

async function report(id, { now = new Date() } = {}) {
  const c = await get(id);
  const [map, linksTop, tl] = await Promise.all([statsByCampaign([c._id]), topLinks(c._id), timeline(c, now)]);
  return { campaign: c, stats: map.get(String(c._id)) || emptyStats(), links: linksTop, timeline: tl };
}

const RECIPIENT_FILTERS = {
  opened: { openedAt: { $ne: null } },
  clicked: { clickedAt: { $ne: null } },
  bounced: { bouncedAt: { $ne: null } },
  unsubscribed: { unsubscribedAt: { $ne: null } },
  complained: { complainedAt: { $ne: null } },
  failed: { status: 'failed' },
};

async function recipients(id, { status, q, page, limit, filter } = {}) {
  const c = await NewsletterCampaign.findById(toObjectId(id)).select('_id').lean();
  if (!c) throw notFound();
  const where = { campaignId: c._id };
  if (filter) {
    if (!RECIPIENT_FILTERS[filter]) throw new NewsletterError(400, 'Unknown recipient filter.', 'invalid_input');
    Object.assign(where, RECIPIENT_FILTERS[filter]);
  }
  if (status) {
    if (!NewsletterSend.STATUSES.includes(status)) throw new NewsletterError(400, 'Unknown recipient status.', 'invalid_input');
    where.status = status;
  }
  const term = String(q || '').trim().toLowerCase().slice(0, 254);
  if (term) where.email = { $regex: escapeRegex(term) };
  const lim = clampInt(limit, 50, 1, 100);
  const pg = clampInt(page, 1, 1, 100000);
  const [rows, total] = await Promise.all([
    NewsletterSend.find(where)
      .sort({ sentAt: -1, _id: 1 })
      .skip((pg - 1) * lim)
      .limit(lim)
      .lean(),
    NewsletterSend.countDocuments(where),
  ]);
  return {
    recipients: rows.map((r) => ({
      id: String(r._id),
      email: r.email,
      status: r.status,
      error: r.error || '',
      sentAt: iso(r.sentAt),
      openedAt: iso(r.openedAt),
      openCount: r.openCount || 0,
      clickedAt: iso(r.clickedAt),
      clickCount: r.clickCount || 0,
      unsubscribedAt: iso(r.unsubscribedAt),
      bouncedAt: iso(r.bouncedAt),
      complainedAt: iso(r.complainedAt),
    })),
    pagination: { page: pg, limit: lim, total, pages: Math.max(1, Math.ceil(total / lim)) },
  };
}

/** Campaign blocks of the admin overview. */
async function overviewCampaigns() {
  const [recent, lastSent, live] = await Promise.all([
    NewsletterCampaign.find({}).select('-content').sort({ createdAt: -1, _id: -1 }).limit(5).lean(),
    NewsletterCampaign.find({ status: 'sent' }).select('-content').sort({ completedAt: -1, _id: -1 }).limit(5).lean(),
    NewsletterCampaign.find({ status: { $in: ['sending', 'paused'] } })
      .select('-content')
      .sort({ startedAt: 1, _id: 1 })
      .lean(),
  ]);
  // A sending campaign wins over a paused one; oldest first among each.
  const current = live.find((c) => c.status === 'sending') || live[0] || null;
  const ids = [...new Set([...recent, ...lastSent, ...(current ? [current] : [])].map((c) => String(c._id)))];
  const map = await statsByCampaign(ids);
  const statsOf = (c) => map.get(String(c._id)) || emptyStats();

  // Average each rate only over campaigns that tracked it: a campaign sent
  // with opens off has no open rate, and counting it as 0% would drag the
  // average down with a number nobody measured.
  const withStats = lastSent.map((c) => ({ c, s: statsOf(c) })).filter(({ s }) => s.sent > 0);
  const avg = (key, flag) => {
    const rows = withStats.filter(({ c }) => c[flag] !== false);
    return rows.length ? rows.reduce((sum, { s }) => sum + s[key], 0) / rows.length : null;
  };
  return {
    recentCampaigns: recent.map((c) => summarize(c, statsOf(c))),
    averages: {
      openRate: avg('openRate', 'trackOpens'),
      clickRate: avg('clickRate', 'trackClicks'),
      campaigns: withStats.length,
    },
    sending: current ? summarize(current, statsOf(current)) : null,
  };
}

// ─── preview + test send ────────────────────────────────────────────────────

function previewInput(input) {
  const body = input && typeof input === 'object' ? input : {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return {
    subject: str(body.subject, 200).replace(/[\r\n]+/g, ' '),
    preheader: str(body.preheader, 200).replace(/[\r\n]+/g, ' '),
    content: str(body.content, 200000),
  };
}

/** Render with the sample subscriber: no tracking, unsubscribe link '#'. */
async function preview(input) {
  const { subject, preheader, content } = previewInput(input);
  const settings = await settingsService.getSettings();
  const r = render();
  const out = r.renderEmail({
    subject,
    preheader,
    content,
    settings,
    subscriber: r.sampleSubscriber(),
    links: { unsubscribeUrl: '#' },
    tracking: { openPixelUrl: null, rewriteLink: null },
  });
  const warnings = r.checkContent({ subject, content, settings }) || [];
  return { subject: out.subject, html: out.html, text: out.text, warnings };
}

function normalizeTestEmails(emails) {
  const raw = Array.isArray(emails) ? emails : typeof emails === 'string' ? emails.split(/[\s,;]+/) : [];
  const out = [];
  for (const e of raw) {
    if (typeof e !== 'string') throw new NewsletterError(400, 'Each address must be text.', 'invalid_emails');
    const v = e.trim().toLowerCase();
    if (!v) continue;
    if (v.length > 254 || !EMAIL_RE.test(v)) {
      throw new NewsletterError(400, `${v.slice(0, 80)} is not a valid email address.`, 'invalid_emails');
    }
    if (!out.includes(v)) out.push(v);
  }
  if (!out.length) throw new NewsletterError(400, 'Add at least one email address.', 'invalid_emails');
  if (out.length > MAX_TEST_EMAILS) {
    throw new NewsletterError(400, `Send a test to ${MAX_TEST_EMAILS} addresses or fewer.`, 'invalid_emails');
  }
  return out;
}

/**
 * Send "[Test] ..." copies. `source` is a campaign id, or a draft object
 * `{ subject, preheader, content }`; `overrides` (unsaved editor fields) win
 * over the stored campaign. No tracking, no stats rows.
 */
async function testSend(source, emails, { overrides } = {}) {
  const list = normalizeTestEmails(emails);
  let base;
  if (source && typeof source === 'object' && !(source instanceof mongoose.Types.ObjectId)) {
    base = previewInput(source);
  } else {
    const c = await get(source);
    base = { subject: c.subject, preheader: c.preheader, content: c.content };
  }
  if (overrides && typeof overrides === 'object') {
    const pick = {};
    for (const k of ['subject', 'preheader', 'content']) if (typeof overrides[k] === 'string') pick[k] = overrides[k];
    base = previewInput({ ...base, ...pick });
  }
  if (!String(base.subject || '').trim()) {
    throw new NewsletterError(400, SENDABLE_MESSAGES.missing_subject, 'missing_subject');
  }
  if (!String(base.content || '').trim()) {
    throw new NewsletterError(400, SENDABLE_MESSAGES.empty_content, 'empty_content');
  }
  if (emailDisabled()) throw new NewsletterError(400, SENDABLE_MESSAGES.email_disabled, 'email_disabled');

  const settings = await settingsService.getSettings();
  const r = render();
  const { sendEmail } = emailService();
  const fromEmail = settingsService.resolveFromEmail(settings);
  const known = await NewsletterSubscriber.find({ email: { $in: list } }).lean();
  const byEmail = new Map(known.map((s) => [s.email, s]));

  const sent = [];
  const failed = [];
  for (const email of list) {
    const sub = byEmail.get(email);
    try {
      const msg = r.renderEmail({
        subject: base.subject,
        preheader: base.preheader,
        content: base.content,
        settings,
        subscriber: sub || { ...r.sampleSubscriber(), email },
        links: { unsubscribeUrl: sub ? links.unsubscribePageUrl(sub.unsubToken) : links.landingUrl() },
        tracking: { openPixelUrl: null, rewriteLink: null },
      });
      await sendEmail({
        to: email,
        subject: `[Test] ${msg.subject}`,
        html: msg.html,
        text: msg.text,
        fromName: settings.fromName || undefined,
        fromEmail,
        replyTo: settings.replyTo || undefined,
        ...(sub && { headers: links.listUnsubscribeHeaders(sub.unsubToken) }),
      });
      sent.push(email);
    } catch (err) {
      failed.push({ email, error: String(err?.message || 'Send failed').slice(0, 300) });
    }
  }
  return { sent, failed };
}

module.exports = {
  NewsletterError,
  SENDABLE_MESSAGES,
  // CRUD
  list,
  get,
  create,
  update,
  remove,
  duplicate,
  // audience
  audienceQuery,
  audienceCount,
  // checks
  checkSendable,
  warningsFor,
  // transitions
  schedule,
  unschedule,
  sendNow,
  pause,
  resume,
  cancel,
  // stats / reports
  stats,
  statsByCampaign,
  emptyStats,
  report,
  recipients,
  overviewCampaigns,
  // rendering
  preview,
  testSend,
  // serializers
  serialize,
  summarize,
};
