/**
 * Monthly report email (Report Builder v2): the hourly tick and the delivery
 * state machine. index.js calls tick() at minute 20 of every hour (UTC), so
 * a missed hour (deploy, downtime) is caught up on the next one.
 *
 * One ReportDelivery per workspace per month (unique), moved through its
 * states only by compare-and-set writes, so overlapping instances need no
 * global lock. Each tick runs five phases, each isolated (one failing never
 * stops the others, the tick never throws):
 *
 *  1. sweep    leases that ran out, recipients stuck in 'sending' for 15
 *              minutes (-> 'uncertain', never resent), and deliveries past
 *              sendAt + 14 days (-> 'expired').
 *  2. ensure   for every paid, active org, every unlocked workspace whose
 *              schedule is on and whose review time has come: create the
 *              month's delivery ($setOnInsert). A snapshot already emailed
 *              by the old 1st-of-month job (reportEmailedAt) makes it
 *              'sent' with skipReason 'legacy_sent': nothing is sent twice.
 *  3. prepare  claim (lease), refresh Search Console rows that end before
 *              the month's last day, regenerate a missing or early snapshot
 *              (commentary is carried forward), skip empty months
 *              ('no_data'), then 'ready_for_review' (approval on) or
 *              'approved' with the binding taken now (approval off).
 *  4. send     claim (lease) approved deliveries that are due, plus retries;
 *              re-check eligibility and the approval binding (a change
 *              after a human approval blocks the send and asks again),
 *              resolve recipients on every pass (rows no longer eligible
 *              are skipped; people are added only before anyone got it),
 *              reuse the delivery's link (never re-published once the
 *              agency revoked or replaced it: a month nobody got yet goes
 *              back to review, else the rest are skipped), then claim each
 *              recipient with a compare-and-set right before its email
 *              (at most once).
 *  5. notify   one digest per org per tick to the owner and org-wide
 *              admins: reports just prepared, the send-day reminder,
 *              reports that changed after approval, and reports back in
 *              review because their link was turned off. Each row's notice is
 *              claimed once (reviewNotifiedAt, reminderSentAt,
 *              changeNotifiedAt) before the email goes.
 *
 * Free: no AI, no credits. The only external call is the free Search
 * Console refresh the daily sweep already makes.
 *
 * All collaborators are called through their module objects so tests can
 * monkey-patch them (repo convention).
 */

const os = require('os');
const crypto = require('crypto');
const Subscription = require('../models/Subscription');
const Organization = require('../models/Organization');
const Workspace = require('../models/Workspace');
const ReportSnapshot = require('../models/ReportSnapshot');
const ReportSchedule = require('../models/ReportSchedule');
const ReportDelivery = require('../models/ReportDelivery');
const ReportShare = require('../models/ReportShare');
const ReportDesign = require('../models/ReportDesign');
const Site = require('../models/Site');
const GscPeriodStat = require('../models/GscPeriodStat');
const User = require('../models/User');
const reportService = require('./reportService');
const reportDesignService = require('./reportDesignService');
const reportEmailService = require('./reportEmailService');
const domainService = require('./domainService');
const auditService = require('./auditService');

const SHARE_TTL_DAYS = 90;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const LEASE_MS = 15 * MINUTE_MS;
// A recipient claimed this long ago and never confirmed is 'uncertain'.
const STUCK_MS = 15 * MINUTE_MS;
const MAX_ATTEMPTS = 3;
const EXPIRE_DAYS = 14;
// Mirrors gscService.GSC_DATA_LAG_DAYS: Search Console data lags ~3 days.
const GSC_DATA_LAG_DAYS = 3;
// Bound on claims per phase per tick (the next tick carries on).
const MAX_CLAIMS_PER_PHASE = 500;
const TICK_MINUTE = 20;

const TERMINAL_STATUSES = new Set(['sent', 'partially_sent', 'skipped', 'expired', 'failed']);
const OPEN_STATUSES = new Set(['scheduled', 'preparing', 'ready_for_review', 'approved', 'paused', 'sending']);
// A send that ended with failed rows still retries on later ticks: pausing it
// stops the retries, resuming puts it back.
const RETRY_STATUSES = ['partially_sent', 'failed'];
const PAUSABLE_STATUSES = ['scheduled', 'ready_for_review', 'approved', ...RETRY_STATUSES];
const RESENDABLE_DELIVERY_STATUSES = ['sent', 'partially_sent', 'failed'];
// Row states where the person may already have the email.
const REACHED_ROW_STATUSES = new Set(['sent', 'sending', 'uncertain']);

const LEASE_OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

// ─── Pure helpers ───────────────────────────────────────────────

function _periodParts(period) {
  const [y, m] = String(period).split('-').map(Number);
  return { y, m };
}

/**
 * When a period's email is reviewed, sent and given up on. The period is
 * emailed the month AFTER it: sendDay at sendHourUtc, review the day before
 * at the same hour, expiry 14 days after the send.
 */
function deliveryTiming(period, schedule) {
  const { y, m } = _periodParts(period);
  const sendDay = schedule.sendDay;
  const hour = schedule.sendHourUtc;
  // Date.UTC month index m (0-based) is the month after the period.
  const sendAt = new Date(Date.UTC(y, m, sendDay, hour));
  const reviewAt = new Date(Date.UTC(y, m, sendDay - 1, hour));
  const expireAt = new Date(sendAt.getTime() + EXPIRE_DAYS * DAY_MS);
  return { reviewAt, sendAt, expireAt };
}

/**
 * The schedule as it applies to one period: a month before
 * `sendDayFrom.period` keeps the send day (and hour) it had when a late
 * settings change moved the day (see scheduleTimingFields).
 */
function scheduleForPeriod(schedule, period) {
  const from = schedule && schedule.sendDayFrom;
  if (!from || typeof from.period !== 'string' || !(String(period) < from.period)) return schedule;
  if (!Number.isInteger(from.previousSendDay)) return schedule;
  return {
    ...schedule,
    sendDay: from.previousSendDay,
    sendHourUtc: Number.isInteger(from.previousSendHourUtc) ? from.previousSendHourUtc : schedule.sendHourUtc,
  };
}

/** The period's timing under the schedule as it applies to that period. */
function periodTiming(period, schedule) {
  return deliveryTiming(period, scheduleForPeriod(schedule, period));
}

/** True when the schedule does not send this period (emails turned on after its review time). */
function isBeforeEnabled(schedule, period) {
  return Boolean(schedule && schedule.enabledFromPeriod && String(period) < schedule.enabledFromPeriod);
}

/**
 * The ReportSchedule fields a settings save stores with it (same write as
 * the settings), so a change never makes a send happen in the past or
 * sooner than planned. `before` and `after` are effective schedules.
 *
 *  - New send day (or hour) after this month's NEW review time: this
 *    month keeps the day it had; the new day starts next month
 *    (sendDayFrom). Before that review time the new day applies now
 *    (sendDayFrom cleared).
 *  - Emails turned on: nothing was planned while they were off, so no
 *    earlier day is kept (sendDayFrom cleared) and the NEW day decides.
 *    Turned on after this month's review time on that day: this month is
 *    not sent; next month is the first (enabledFromPeriod). Turned on in
 *    time: no limit. Also no limit when this month's email already exists
 *    and is still open (`openDelivery`, off and on again before its send):
 *    it keeps its own stored times and still sends.
 *
 * `openDelivery`: the caller's lookup of this month's open email (only
 * needed when emails are turned on). Returns only the fields to $set
 * (empty when nothing applies).
 */
function scheduleTimingFields({ before, after, now = new Date(), openDelivery = false }) {
  const period = reportService.previousPeriod(now);
  const next = reportService.currentPeriod(now);
  const out = {};
  const dayChanged = before.sendDay !== after.sendDay || before.sendHourUtc !== after.sendHourUtc;
  if (after.enabled && !before.enabled) {
    if (dayChanged || after.sendDayFrom) out.sendDayFrom = null;
    const late = now >= deliveryTiming(period, after).reviewAt;
    out.enabledFromPeriod = late && !openDelivery ? next : null;
    return out;
  }
  if (dayChanged) {
    const had = scheduleForPeriod(before, period);
    const late = now >= deliveryTiming(period, after).reviewAt;
    const same = had.sendDay === after.sendDay && had.sendHourUtc === after.sendHourUtc;
    out.sendDayFrom = late && !same
      ? { period: next, previousSendDay: had.sendDay, previousSendHourUtc: had.sendHourUtc }
      : null;
  }
  return out;
}

/** 'YYYY-MM-DD' of the period's last day (compared with GscPeriodStat.rangeEnd). */
function lastDayOfPeriod(period) {
  const { y, m } = _periodParts(period);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/**
 * The moment a period's Search Console data is complete: its last day plus
 * the data lag (the same rule gscService._periodDateRange applies). A
 * snapshot generated before it was made from a partial month.
 */
function periodCompleteAt(period) {
  const { y, m } = _periodParts(period);
  return new Date(Date.UTC(y, m, 0) + GSC_DATA_LAG_DAYS * DAY_MS);
}

function isSnapshotStale(snapshot, period) {
  if (!snapshot || !snapshot.generatedAt) return true;
  return new Date(snapshot.generatedAt).getTime() < periodCompleteAt(period).getTime();
}

/**
 * True when the snapshot has anything to report: library content, Search
 * Console numbers, at least one AI Search scan, or AI Visits counts (an AI
 * crawler visit or a visitor referred by AI).
 */
function snapshotHasData(data) {
  if (!data || typeof data !== 'object') return false;
  const c = data.content;
  if (c && ((c.total || 0) > 0 || (c.createdInPeriod || 0) > 0)) return true;
  if (data.gsc) return true;
  const t = data.tracker;
  if (t && (t.latest || (t.scansInPeriod || 0) > 0 || (Array.isArray(t.trend) && t.trend.length > 0))) return true;
  const a = data.aiVisits;
  if (a && ((a.crawlerHits || 0) > 0 || (a.referralVisits || 0) > 0)) return true;
  // crq M13: a report built on GA4, Bing or typed-in values has data too.
  for (const block of [data.ga4, data.bing]) {
    if (block && block.status === 'ok' && ['sessions', 'users', 'keyEvents', 'revenue', 'aiSessions', 'clicks', 'impressions']
      .some((k) => typeof block[k] === 'number' && Number.isFinite(block[k]))) return true;
  }
  const m = data.manual;
  if (m && typeof m === 'object' && [m.leads, m.revenue].some((v) => typeof v === 'number' && Number.isFinite(v))) return true;
  return false;
}

/**
 * crq M13: a hash of the month's typed-in values (data.manual and
 * data.manualPrevious: leads, revenue, currency; never updatedAt), so a
 * changed value sends an approved email back to review. No values at all
 * hashes to EMPTY_MANUAL_HASH, which is also what a binding stamped before
 * this field existed counts as (old approvals stay valid).
 */
function manualHash(data) {
  const pick = (v) => {
    if (!v || typeof v !== 'object') return null;
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    const leads = num(v.leads);
    const revenue = num(v.revenue);
    if (leads === null && revenue === null) return null;
    return { leads, revenue, currency: typeof v.currency === 'string' ? v.currency : 'USD' };
  };
  const d = data && typeof data === 'object' ? data : {};
  const payload = JSON.stringify({ manual: pick(d.manual), previous: pick(d.manualPrevious) });
  return require('crypto').createHash('sha256').update(payload).digest('hex').slice(0, 32);
}
const EMPTY_MANUAL_HASH = manualHash(null);

function _time(d) {
  return d ? new Date(d).getTime() : null;
}

/**
 * Same snapshot, same note, same design showing the same pages. When both
 * bindings carry `designSig` (the design's public signature) it decides, so
 * an edit no client can see (a guide, a layer name, a group, a lock) keeps
 * an approval. Otherwise the design version must match: the reviewed binding
 * from approveDelivery (the page sends a version) and approvals stamped
 * before designSig existed.
 */
function bindingMatches(a, b) {
  if (!a || !b) return false;
  return (
    _time(a.snapshotGeneratedAt) === _time(b.snapshotGeneratedAt) &&
    (a.commentaryHash || null) === (b.commentaryHash || null) &&
    (a.manualHash || EMPTY_MANUAL_HASH) === (b.manualHash || EMPTY_MANUAL_HASH) &&
    String(a.designId || '') === String(b.designId || '') &&
    (typeof a.designSig === 'string' && typeof b.designSig === 'string'
      ? a.designSig === b.designSig
      : (a.designVersion ?? null) === (b.designVersion ?? null))
  );
}

/**
 * Delivery status from its recipients: 'sent' when every row is sent or
 * skipped (and one was sent), 'skipped' when all were skipped,
 * 'partially_sent' when some were sent, else 'failed'.
 */
function settleStatus(recipients) {
  const rows = Array.isArray(recipients) ? recipients : [];
  const sent = rows.filter((r) => r.status === 'sent').length;
  const skipped = rows.filter((r) => r.status === 'skipped').length;
  if (rows.length === 0 || (sent === 0 && skipped === rows.length)) return 'skipped';
  if (sent + skipped === rows.length) return 'sent';
  return sent > 0 ? 'partially_sent' : 'failed';
}

/** The first tick (HH:20 UTC) strictly after `now`. */
function nextTickAt(now) {
  const t = new Date(now);
  const next = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), t.getUTCHours(), TICK_MINUTE));
  if (next.getTime() <= t.getTime()) next.setTime(next.getTime() + 60 * MINUTE_MS);
  return next;
}

/**
 * The next email the panel announces: { nextPeriod, nextSendAt }.
 * `current` is this calendar month's delivery (it covers last month), or
 * null; `legacySent` says last month's snapshot was already emailed by the
 * old job.
 */
function nextSendInfo({ now = new Date(), schedule, current = null, legacySent = false }) {
  const period = reportService.previousPeriod(now);
  const timing = periodTiming(period, schedule);
  // A send held back while its retries are paused is already done for the
  // panel: some or none got it, the rest wait. The next email is next month.
  const heldRetries = current && current.status === 'paused' && RETRY_STATUSES.includes(current.pausedFrom);
  if (current && OPEN_STATUSES.has(current.status) && !heldRetries) {
    const at = new Date(current.sendAt);
    return { nextPeriod: current.period, nextSendAt: at > now ? at : nextTickAt(now) };
  }
  if (!current && !legacySent && !reportEmailService.isBeforeLaunch(period) && !isBeforeEnabled(schedule, period)) {
    if (now < timing.sendAt) return { nextPeriod: period, nextSendAt: timing.sendAt };
    // Due but not created yet: the next tick catches it up.
    if (schedule.enabled && now < timing.expireAt) return { nextPeriod: period, nextSendAt: nextTickAt(now) };
  }
  const next = reportService.currentPeriod(now);
  return { nextPeriod: next, nextSendAt: periodTiming(next, schedule).sendAt };
}

function _isOrgActive(org) {
  return Boolean(org) && (org.lifecycleStatus === undefined || org.lifecycleStatus === null || org.lifecycleStatus === 'active');
}

/**
 * LIFE-15: the org lifecycle (winding_down, suspending, suspended, purging)
 * is about the agency's client billing surface. It holds back only the
 * workspaces a client subscription provisioned. Every other workspace keeps
 * its monthly email while the org pays for a plan: an ex-agency that stays
 * on a lower tier is suspended for good, and its own reports must not stop.
 */
function _lifecycleAllows(org, workspace) {
  if (!org) return false;
  if (_isOrgActive(org)) return true;
  return !(workspace && typeof workspace.clientProvisionedSubId === 'string' && workspace.clientProvisionedSubId);
}

function _shortError(err) {
  const msg = (err && (err.code === 'template_unavailable' ? 'template_unavailable' : err.message)) || 'error';
  return String(msg).slice(0, 200);
}

/** Every org on a paid tier (same scope as the old monthly job). A fresh object per query. */
function paidSubFilter() {
  return {
    status: { $in: ['active', 'trialing'] },
    planId: { $ne: 'free' },
    organizationId: { $ne: null },
  };
}

async function _orgIsPaid(orgId) {
  if (!orgId) return false;
  return Boolean(await Subscription.exists({ ...paidSubFilter(), organizationId: orgId }));
}

/**
 * px/SPEC.md P8: scheduled monthly client emails are an Agency feature
 * (custom.monthlyClientEmails). A schedule on another paid plan is KEPT (not
 * deleted) and simply does not send; the panel shows an upgrade note. When
 * the TierConfig row is missing the static tier config decides.
 */
async function orgAllowsMonthlyEmails(orgId) {
  if (!(await _orgIsPaid(orgId))) return false;
  try {
    const { tier, config } = await require('./tierService').getOrgTierConfig(orgId);
    const custom = config
      ? config.custom
      : ((require('../scripts/configTiers').TIERS.find((t) => t.tier === tier) || {}).custom);
    return Boolean(custom && custom.monthlyClientEmails);
  } catch (err) {
    console.error(`[monthly-report] plan lookup failed for org=${orgId}:`, err.message);
    return false;
  }
}

// ─── Binding ────────────────────────────────────────────────────

/** The workspace's default design (lean, with the fields a binding reads), or null. */
async function _defaultDesign(workspaceId, fields) {
  const designId = await reportDesignService.getDefaultDesignId(workspaceId);
  if (!designId) return null;
  return ReportDesign.findOne({ _id: designId, workspaceId }).select(fields).lean();
}

/**
 * The note a send of `period` would show (crq C4): the default design's
 * effective note (its own note for the month when its note sync is off,
 * else the shared month note); the shared note with no default design.
 */
async function bindingNote(workspaceId, period, snapshot) {
  const design = await _defaultDesign(workspaceId, 'noteSync notes');
  return reportDesignService.effectiveNote(design, period || (snapshot && snapshot.period), snapshot);
}

/**
 * What a send would deliver right now: the snapshot's generatedAt, its
 * note's hash, and the workspace's default design (id, version and public
 * signature, see bindingMatches). The note is the default design's
 * EFFECTIVE note for `period` (crq C4; the snapshot's shared note when the
 * design syncs it or there is no default design), the same one the client
 * link shows. A failed design lookup throws: the phase retries rather than
 * binding the wrong layout.
 */
async function currentBinding(workspaceId, snapshot, period) {
  return (await _bindingState(workspaceId, snapshot, period)).binding;
}

/**
 * currentBinding plus the default design it was read from (lean: _id,
 * version, doc, noteSync, notes; null = classic layout), so a send freezes
 * and publishes exactly the design it checked (one read, no race).
 */
async function _bindingState(workspaceId, snapshot, period) {
  const design = await _defaultDesign(workspaceId, 'version doc noteSync notes');
  const note = reportDesignService.effectiveNote(design, period || snapshot.period, snapshot);
  return {
    design,
    binding: {
      snapshotGeneratedAt: snapshot.generatedAt,
      commentaryHash: reportEmailService.commentaryHash(note),
      designId: design ? design._id : null,
      designVersion: design ? (typeof design.version === 'number' ? design.version : 1) : null,
      // Wave 3: the fields the note uses count too (publicDoc keeps them).
      designSig: design ? reportDesignService.publicSignature(design.doc, { note }) : null,
      manualHash: manualHash(snapshot && snapshot.data),
    },
  };
}

/**
 * Client Reports v3: a design's own client name (its sanitized
 * params.client, trimmed), '' when none or no design. The email names the
 * report with it, like the report's cover and PDF.
 */
function _designClientName(design) {
  if (!design || !design.doc) return '';
  const doc = reportDesignService.sanitizeDoc(design.doc);
  return doc.params ? doc.params.client.trim() : '';
}

/**
 * crq wave 2 (H3/UX1): what a send shows on its period link, frozen on the
 * share row: { doc: the public doc of the design sent (null = classic
 * layout), note: the effective note sent, at }. `design` is lean with doc,
 * noteSync and notes, or null.
 */
function _frozenState(design, period, snapshot, now) {
  const note = reportDesignService.effectiveNote(design, period, snapshot);
  return {
    doc: design ? reportDesignService.publicDoc(reportDesignService.sanitizeDoc(design.doc), { note }) : null,
    note,
    at: now,
  };
}

/**
 * crq wave 2 (UX1, "the client link always opens the latest approved
 * month"): the first successful send of a delivery publishes the default
 * design it sent, for the delivery's month, when the design was never
 * published or shows an older month. Never moves it backwards and never
 * over a newer (or same-month) manual publish. A direct conditional write:
 * no version bump, no updatedAt change. A failure is only logged (the
 * emails already went out).
 */
async function _publishSentDesign(workspaceId, period, design, note, now) {
  if (!design || !design._id) return false;
  try {
    const r = await ReportDesign.updateOne(
      {
        _id: design._id,
        workspaceId,
        isDefault: true,
        $or: [{ published: null }, { 'published.period': { $lt: period } }],
      },
      {
        $set: {
          published: {
            doc: reportDesignService.sanitizeDoc(design.doc),
            period,
            note: typeof note === 'string' ? note : '',
            at: now,
            by: null,
            version: typeof design.version === 'number' ? design.version : 1,
          },
        },
      },
      { timestamps: false }
    );
    return Boolean(r && r.modifiedCount);
  } catch (err) {
    console.error(`[report-email] publishing the sent design for ${period} failed:`, err.message);
    return false;
  }
}

// ─── Phase 1: sweep ─────────────────────────────────────────────

async function sweepPhase({ now = new Date(), result = {} } = {}) {
  const cutoff = new Date(now.getTime() - STUCK_MS);
  const stuck = await ReportDelivery.updateMany(
    { recipients: { $elemMatch: { status: 'sending', claimedAt: { $lt: cutoff } } } },
    {
      $set: {
        'recipients.$[r].status': 'uncertain',
        'recipients.$[r].lastError': 'Delivery unknown. The sender stopped before it confirmed.',
      },
    },
    { arrayFilters: [{ 'r.status': 'sending', 'r.claimedAt': { $lt: cutoff } }] }
  );
  result.uncertain = (result.uncertain || 0) + (stuck.modifiedCount || 0);

  await ReportDelivery.updateMany(
    { status: 'preparing', leaseUntil: { $lt: now } },
    { $set: { status: 'scheduled', leaseUntil: null, leaseOwner: null } }
  );

  // A send that died after its window closed is never claimed again:
  // settle it from its rows.
  const deadSends = await ReportDelivery.find({
    status: 'sending',
    leaseUntil: { $lt: now },
    expireAt: { $lte: now },
  })
    .select('_id')
    .lean();
  for (const d of deadSends) {
    await _settle(d._id, { now, expectStatus: 'sending', staleBefore: now });
  }

  // Retries paused past their window: back to how the send ended (some got
  // it), never 'expired'.
  for (const from of RETRY_STATUSES) {
    await ReportDelivery.updateMany(
      { status: 'paused', pausedFrom: from, expireAt: { $lte: now } },
      { $set: { status: from, pausedFrom: null, pausedAt: null, pausedBy: null } }
    );
  }

  const expired = await ReportDelivery.updateMany(
    { status: { $in: ['scheduled', 'ready_for_review', 'paused', 'approved'] }, expireAt: { $lte: now } },
    { $set: { status: 'expired', expiredAt: now, leaseUntil: null, leaseOwner: null } }
  );
  result.expired = (result.expired || 0) + (expired.modifiedCount || 0);
}

// ─── Phase 2: ensure ────────────────────────────────────────────

async function ensurePhase({ now = new Date(), result = {} } = {}) {
  const period = reportService.previousPeriod(now);
  // Months before launch were the old job's: never sent by this system.
  if (reportEmailService.isBeforeLaunch(period)) return;
  const paidSubs = await Subscription.find(paidSubFilter()).select('organizationId').lean();
  result.orgs = paidSubs.length;
  // Nothing can be due before day 3 (the earliest review day).
  if (now.getUTCDate() < reportEmailService.SEND_DAY_MIN - 1) return;

  for (const sub of paidSubs) {
    const orgId = sub.organizationId;
    try {
      const org = await Organization.findById(orgId).select('ownerId lifecycleStatus').lean();
      if (!org) continue;
      // P8: only plans with monthly client emails (Agency) get deliveries.
      if (!(await orgAllowsMonthlyEmails(orgId))) continue;
      const workspaces = (await Workspace.find({
        organizationId: orgId,
        locked: { $ne: true },
        clientLocked: { $ne: true },
      })
        .select('_id clientProvisionedSubId')
        .lean()).filter((w) => _lifecycleAllows(org, w));
      if (workspaces.length === 0) continue;
      const ids = workspaces.map((w) => w._id);
      const [rows, existing] = await Promise.all([
        ReportSchedule.find({ workspaceId: { $in: ids } }).lean(),
        ReportDelivery.find({ workspaceId: { $in: ids }, period }).select('workspaceId').lean(),
      ]);
      const scheduleBy = new Map(rows.map((r) => [String(r.workspaceId), r]));
      const have = new Set(existing.map((d) => String(d.workspaceId)));

      for (const ws of workspaces) {
        if (have.has(String(ws._id))) continue;
        try {
          const effective = reportEmailService.effectiveSchedule(scheduleBy.get(String(ws._id)));
          if (!effective.enabled) continue;
          // Turned on after this month's review time: next month is the first.
          if (isBeforeEnabled(effective, period)) continue;
          // A late send-day change leaves this month on the day it had.
          const schedule = scheduleForPeriod(effective, period);
          const timing = deliveryTiming(period, schedule);
          if (now < timing.reviewAt || now >= timing.expireAt) continue;
          const snapshot = await ReportSnapshot.findOne({ workspaceId: ws._id, period })
            .select('reportEmailedAt')
            .lean();
          // Legacy switchover: the old 1st-of-month job already emailed it.
          const legacy = Boolean(snapshot && snapshot.reportEmailedAt);
          const r = await ReportDelivery.updateOne(
            { workspaceId: ws._id, period },
            {
              $setOnInsert: {
                organizationId: orgId,
                scheduleSnapshot: {
                  sendDay: schedule.sendDay,
                  sendHourUtc: schedule.sendHourUtc,
                  requireApproval: schedule.requireApproval,
                },
                ...timing,
                status: legacy ? 'sent' : 'scheduled',
                skipReason: legacy ? 'legacy_sent' : null,
                sentAt: legacy ? snapshot.reportEmailedAt : null,
              },
            },
            { upsert: true }
          );
          if (r.upsertedCount) {
            if (legacy) result.legacy = (result.legacy || 0) + 1;
            else result.created = (result.created || 0) + 1;
          }
        } catch (err) {
          if (err && err.code === 11000) continue; // another instance created it
          result.failures = (result.failures || 0) + 1;
          console.error(`[report-email] ensure ${ws._id} failed:`, err.message);
        }
      }
    } catch (orgErr) {
      result.failures = (result.failures || 0) + 1;
      console.error(`[report-email] ensure org ${orgId} failed:`, orgErr.message);
    }
  }
}

// ─── Phase 3: prepare ───────────────────────────────────────────

/**
 * Refresh each verified site whose Search Console row for the period is
 * missing or ends before the month's last day. Free Google API (the daily
 * sweep's own call); refreshSiteStats never throws for a site, but a
 * failure here must never stop the prepare. Returns how many it refreshed.
 */
async function refreshStaleSearchConsole(workspaceId, period) {
  const sites = await Site.find({ workspaceId, verified: true, gscPropertyId: { $ne: null } })
    .select('_id')
    .lean();
  if (sites.length === 0) return 0;
  const rows = await GscPeriodStat.find({ workspaceId, period }).select('siteId rangeEnd').lean();
  const endBySite = new Map(rows.map((r) => [String(r.siteId), r.rangeEnd]));
  const lastDay = lastDayOfPeriod(period);
  let refreshed = 0;
  for (const site of sites) {
    const end = endBySite.get(String(site._id));
    if (end && end >= lastDay) continue;
    try {
      // Lazy: gscService pulls in googleapis.
      await require('./gscService').refreshSiteStats(site._id);
      refreshed += 1;
    } catch (err) {
      console.error(`[report-email] search console refresh for site ${site._id} failed:`, err.message);
    }
  }
  return refreshed;
}

/** Finish a claimed delivery as skipped (only while this instance holds it). */
function _skipClaimed(d, reason, extra = {}) {
  return ReportDelivery.updateOne(
    { _id: d._id, status: d.status, leaseOwner: LEASE_OWNER },
    { $set: { status: 'skipped', skipReason: reason, leaseUntil: null, leaseOwner: null, ...extra } }
  );
}

async function _loadContext(workspaceId) {
  const workspace = await Workspace.findById(workspaceId)
    .select('name workspaceNumber organizationId locked clientLocked clientProvisionedSubId')
    .lean();
  if (!workspace) return { reason: 'workspace_gone' };
  if (workspace.locked || workspace.clientLocked) return { workspace, reason: 'locked' };
  const org = workspace.organizationId
    ? await Organization.findById(workspace.organizationId).select('ownerId lifecycleStatus').lean()
    : null;
  if (!_lifecycleAllows(org, workspace) || !(await _orgIsPaid(workspace.organizationId))) {
    return { workspace, org, reason: 'org_inactive' };
  }
  // P8: a schedule on a plan without monthly client emails stops sending.
  if (!(await orgAllowsMonthlyEmails(workspace.organizationId))) {
    return { workspace, org, reason: 'plan_no_monthly_emails' };
  }
  const { schedule } = await reportEmailService.getSchedule(workspace._id);
  if (!schedule.enabled) return { workspace, org, schedule, reason: 'disabled' };
  return { workspace, org, schedule, reason: null };
}

/** Prepare one delivery this instance has claimed (status 'preparing'). */
async function prepareDelivery(d, { now = new Date(), result = {} } = {}) {
  const ctx = await _loadContext(d.workspaceId);
  if (ctx.reason) {
    await _skipClaimed(d, ctx.reason);
    result.skipped = (result.skipped || 0) + 1;
    return 'skipped';
  }
  const { workspace, schedule } = ctx;

  const refreshed = await module.exports.refreshStaleSearchConsole(workspace._id, d.period);
  let snapshot = await ReportSnapshot.findOne({ workspaceId: workspace._id, period: d.period })
    .select('_id generatedAt data')
    .lean();
  if (!snapshot || refreshed > 0 || isSnapshotStale(snapshot, d.period)) {
    const fresh = await reportService.generateSnapshot(workspace._id, d.period);
    snapshot = fresh && typeof fresh.toObject === 'function' ? fresh.toObject() : fresh;
    result.generated = (result.generated || 0) + 1;
  }

  if (!snapshotHasData(snapshot.data)) {
    // A month that failed to aggregate is not an empty month: retry later.
    const errors = Array.isArray(snapshot.data && snapshot.data.sourceErrors) ? snapshot.data.sourceErrors : [];
    if (errors.length > 0) throw new Error(`snapshot sources failed: ${errors.map((e) => e && e.source).join(', ')}`);
    await _skipClaimed(d, 'no_data', { snapshotId: snapshot._id, snapshotGeneratedAt: snapshot.generatedAt, preparedAt: now });
    result.skipped = (result.skipped || 0) + 1;
    return 'skipped';
  }

  const binding = await currentBinding(workspace._id, snapshot, d.period);
  const $set = {
    preparedAt: now,
    snapshotId: snapshot._id,
    snapshotGeneratedAt: snapshot.generatedAt,
    designId: binding.designId,
    'scheduleSnapshot.requireApproval': schedule.requireApproval,
    leaseUntil: null,
    leaseOwner: null,
  };
  if (schedule.requireApproval) {
    Object.assign($set, { status: 'ready_for_review', approvedBinding: null, autoApproved: false });
  } else {
    Object.assign($set, {
      status: 'approved',
      approvedBinding: binding,
      approvedAt: now,
      approvedBy: null,
      approvedByName: null,
      autoApproved: true,
    });
  }
  await ReportDelivery.updateOne({ _id: d._id, status: 'preparing', leaseOwner: LEASE_OWNER }, { $set });
  result.prepared = (result.prepared || 0) + 1;
  if (schedule.requireApproval) result.readyForReview = (result.readyForReview || 0) + 1;
  else result.autoApproved = (result.autoApproved || 0) + 1;
  return $set.status;
}

async function preparePhase({ now = new Date(), result = {} } = {}) {
  const tried = [];
  for (let i = 0; i < MAX_CLAIMS_PER_PHASE; i += 1) {
    const d = await ReportDelivery.findOneAndUpdate(
      { _id: { $nin: tried }, status: 'scheduled', reviewAt: { $lte: now }, expireAt: { $gt: now } },
      { $set: { status: 'preparing', leaseUntil: new Date(now.getTime() + LEASE_MS), leaseOwner: LEASE_OWNER } },
      { sort: { reviewAt: 1 }, new: true }
    ).lean();
    if (!d) break;
    tried.push(d._id);
    try {
      await module.exports.prepareDelivery(d, { now, result });
    } catch (err) {
      result.failures = (result.failures || 0) + 1;
      console.error(`[report-email] prepare ${d.workspaceId} ${d.period} failed:`, err.message);
      // Release so the next tick retries.
      await ReportDelivery.updateOne(
        { _id: d._id, status: 'preparing', leaseOwner: LEASE_OWNER },
        { $set: { status: 'scheduled', leaseUntil: null, leaseOwner: null } }
      ).catch(() => {});
    }
  }
}

// ─── Phase 5: notify the agency ─────────────────────────────────

/** Which notice a delivery is due, and the field it claims ({ kind|null, field }). */
function _noticeFor(d, now) {
  if (d.status === 'ready_for_review' && d.changedAfterApproval && !d.changeNotifiedAt) {
    return { kind: 'changed', field: 'changeNotifiedAt' };
  }
  if (!d.reviewNotifiedAt && d.preparedAt) {
    if (d.status === 'ready_for_review') {
      // Back in review because its link was turned off before anyone got it.
      return { kind: d.reopenReason === 'link_revoked' ? 'link_revoked' : 'review', field: 'reviewNotifiedAt' };
    }
    // Approval off: a heads-up only while there is still time to pause.
    if (d.status === 'approved' && d.autoApproved && new Date(d.sendAt) > now) {
      return { kind: 'heads_up', field: 'reviewNotifiedAt' };
    }
    return { kind: null, field: 'reviewNotifiedAt' };
  }
  if (d.status === 'ready_for_review' && !d.reminderSentAt && new Date(d.sendAt) <= now) {
    // The send-day reminder, only when the review notice went out before
    // the send time (a late catch-up already said "approve to send").
    const notifiedBefore = d.reviewNotifiedAt && new Date(d.reviewNotifiedAt) < new Date(d.sendAt);
    return { kind: notifiedBefore ? 'reminder' : null, field: 'reminderSentAt' };
  }
  return null;
}

async function notifyPhase({ now = new Date(), result = {} } = {}) {
  if (!reportEmailService.emailsEnabled()) return;
  const candidates = await ReportDelivery.find({
    status: { $in: ['ready_for_review', 'approved'] },
    expireAt: { $gt: now },
    $or: [
      { reviewNotifiedAt: null, preparedAt: { $ne: null } },
      { status: 'ready_for_review', reminderSentAt: null, sendAt: { $lte: now } },
      { status: 'ready_for_review', changedAfterApproval: true, changeNotifiedAt: null },
    ],
  })
    .limit(MAX_CLAIMS_PER_PHASE)
    .lean();
  if (candidates.length === 0) return;

  const wsIds = [...new Set(candidates.map((d) => String(d.workspaceId)))];
  const [workspaces, schedules] = await Promise.all([
    Workspace.find({ _id: { $in: wsIds } }).select('name workspaceNumber organizationId locked clientLocked clientProvisionedSubId').lean(),
    ReportSchedule.find({ workspaceId: { $in: wsIds } }).lean(),
  ]);
  const wsBy = new Map(workspaces.map((w) => [String(w._id), w]));
  const scheduleBy = new Map(schedules.map((s) => [String(s.workspaceId), s]));

  const byOrg = new Map();
  // Deliveries of client-provisioned workspaces (LIFE-15 lifecycle gate).
  const clientProvisioned = new Set();
  for (const d of candidates) {
    try {
      const ws = wsBy.get(String(d.workspaceId));
      if (!ws || ws.locked || ws.clientLocked || !ws.organizationId) continue;
      if (!reportEmailService.effectiveSchedule(scheduleBy.get(String(d.workspaceId))).enabled) continue;
      const notice = _noticeFor(d, now);
      if (!notice) continue;
      const $set = { [notice.field]: now };
      // "Changed after approval" on or after the send time already asks for
      // an approval: it stands in for the send-day reminder.
      if (notice.kind === 'changed' && !d.reminderSentAt && new Date(d.sendAt) <= now) $set.reminderSentAt = now;
      const claim = await ReportDelivery.updateOne({ _id: d._id, status: d.status, [notice.field]: null }, { $set });
      if (!claim.modifiedCount || !notice.kind) continue;
      const key = String(ws.organizationId);
      if (!byOrg.has(key)) byOrg.set(key, []);
      byOrg.get(key).push({
        deliveryId: d._id,
        field: notice.field,
        kind: notice.kind,
        workspaceName: ws.name,
        workspaceNumber: ws.workspaceNumber,
        designId: d.designId || null,
        period: d.period,
        sendAt: d.sendAt,
      });
      if (ws.clientProvisionedSubId) clientProvisioned.add(String(d._id));
    } catch (err) {
      result.failures = (result.failures || 0) + 1;
      console.error(`[report-email] notice for ${d._id} failed:`, err.message);
    }
  }

  for (const [orgId, allRows] of byOrg) {
    try {
      const org = await Organization.findById(orgId).select('ownerId lifecycleStatus').lean();
      if (!org) continue;
      const rows = allRows.filter((row) => _lifecycleAllows(org, {
        clientProvisionedSubId: clientProvisioned.has(String(row.deliveryId)) ? 'client' : null,
      }));
      if (rows.length === 0) continue;
      const sent = await reportEmailService.sendReviewDigest({ org, rows, now });
      if (sent.sent > 0) {
        result.digests = (result.digests || 0) + 1;
      } else if (sent.failed > 0) {
        // Every reviewer's send failed: release the claims, the next tick retries.
        for (const row of rows) {
          await ReportDelivery.updateOne({ _id: row.deliveryId, [row.field]: now }, { $set: { [row.field]: null } });
        }
      }
    } catch (err) {
      result.failures = (result.failures || 0) + 1;
      console.error(`[report-email] digest for org ${orgId} failed:`, err.message);
    }
  }
}

// ─── Phase 4: send ──────────────────────────────────────────────

/**
 * The delivery's share link: the one it already minted when that share is
 * still live (its design updated in place, so every link already sent shows
 * the approved layout), else, for a delivery that never minted one, a new
 * one through rotateShare (one live link per report). Returns the raw token,
 * or null when the delivery's link is gone: the agency stopped sharing, or a
 * new link from the Share modal replaced it (rotateShare deletes the old
 * row). A retry or a resend never publishes the report again then, and
 * never revokes the agency's own new link.
 *
 * crq wave 2 (H3/UX1): `frozen` ({ doc, note, at }, _frozenState) is what
 * this send shows; it is stored on the link with the designId, so the link
 * shows it instead of the live design and note. A new link gets it at once.
 * A reused link gets it when it has none yet (rows from before), or, with
 * `refreeze` (nobody can have the email yet), replaces it. Otherwise the
 * link keeps what the first send showed, designId included.
 */
async function _ensureShareLink(delivery, snapshot, designId, now, { frozen = null, refreeze = false } = {}) {
  if (delivery.shareId) {
    const share = await ReportShare.findOne({
      _id: delivery.shareId,
      reportId: snapshot._id,
      internal: { $ne: true },
      expiresAt: { $gt: now },
    })
      .select('tokenHash designId frozen')
      .lean();
    if (!share) return null;
    const raw = delivery.shareTokenEnc ? reportEmailService.openSecret(delivery.shareTokenEnc) : null;
    if (raw && ReportShare.hashToken(raw) === share.tokenHash) {
      const hasFrozen = Boolean(share.frozen && typeof share.frozen === 'object');
      if (frozen && (refreeze || !hasFrozen)) {
        await ReportShare.updateOne(
          refreeze ? { _id: share._id } : { _id: share._id, frozen: null },
          { $set: { designId: designId || null, frozen } }
        );
      } else if (!hasFrozen && String(share.designId || '') !== String(designId || '')) {
        await ReportShare.updateOne({ _id: share._id }, { $set: { designId: designId || null } });
      }
      return raw;
    }
    // Live but unreadable here (the secret changed): mint a fresh one below.
  }
  const { share, rawToken } = await reportService.rotateShare(snapshot._id, {
    ttlDays: SHARE_TTL_DAYS,
    ...(designId ? { designId } : {}),
    ...(frozen ? { frozen } : {}),
  });
  await ReportDelivery.updateOne(
    { _id: delivery._id },
    { $set: { shareId: share._id, shareTokenEnc: reportEmailService.sealSecret(rawToken) } }
  );
  return rawToken;
}

/**
 * Skip one open row (pending|failed by default), with the reason in
 * lastError. A refused Send again also passes 'uncertain', so the row stops
 * offering Send again (lastError says why).
 */
function _skipRow(deliveryId, email, reason, statuses = ['pending', 'failed']) {
  return ReportDelivery.updateOne(
    { _id: deliveryId, recipients: { $elemMatch: { email, status: { $in: statuses } } } },
    { $set: { 'recipients.$.status': 'skipped', 'recipients.$.lastError': reason } }
  );
}

// A delivery none of whose rows may have reached anyone yet.
const NOBODY_REACHED = { recipients: { $not: { $elemMatch: { status: { $in: [...REACHED_ROW_STATUSES] } } } } };

/**
 * The delivery's link is gone (the agency stopped sharing, or a new link
 * from the Share modal replaced it) and nobody can have the email yet: the
 * month goes back to review instead of ending. Its approval, its link and
 * its review notice are cleared (reopenReason 'link_revoked'), so even with
 * approval off a person approves again, and that send mints a new link.
 * Rows keep their state (pending or failed) with their attempts reset.
 * `filter` is the caller's compare-and-set; NOBODY_REACHED is always added.
 */
function _reopenForLink(filter) {
  return ReportDelivery.updateOne(
    { ...filter, ...NOBODY_REACHED },
    {
      $set: {
        status: 'ready_for_review',
        reopenReason: 'link_revoked',
        approvedBinding: null,
        approvedAt: null,
        approvedBy: null,
        approvedByName: null,
        autoApproved: false,
        changedAfterApproval: false,
        changeNotifiedAt: null,
        reviewNotifiedAt: null,
        shareId: null,
        shareTokenEnc: null,
        leaseUntil: null,
        leaseOwner: null,
        'recipients.$[r].attempts': 0,
      },
    },
    { arrayFilters: [{ 'r.status': { $in: ['pending', 'failed'] } }] }
  );
}

/**
 * Send to one recipient row: suppression and eligibility re-checks (the
 * person may have been removed, locked or opted out while earlier rows were
 * sending), then the at-most-once claim (pending|failed -> sending,
 * attempts + 1), then the email.
 * Returns 'sent' | 'failed' | 'skipped' | null (claim lost).
 */
async function _sendOne(deliveryId, row, ctx) {
  const { now, workspace, org, period, reportName, reportUrl, baseUrl, manual = false } = ctx;
  // A manual resend checked both before it claimed the row itself.
  if (!manual && (await reportEmailService.isSuppressed(workspace._id, row.email))) {
    await _skipRow(deliveryId, row.email, 'unsubscribed');
    return 'skipped';
  }
  if (!manual && !(await reportEmailService.isCurrentRecipient({ workspace, org, email: row.email }))) {
    await _skipRow(deliveryId, row.email, 'removed');
    return 'skipped';
  }
  if (!manual) {
    const claim = await ReportDelivery.updateOne(
      {
        _id: deliveryId,
        recipients: { $elemMatch: { email: row.email, status: { $in: ['pending', 'failed'] }, attempts: { $lt: MAX_ATTEMPTS } } },
      },
      { $set: { 'recipients.$.status': 'sending', 'recipients.$.claimedAt': now }, $inc: { 'recipients.$.attempts': 1 } }
    );
    if (claim.modifiedCount !== 1) return null;
  }
  try {
    const info = await reportEmailService.sendReportEmail({
      to: row.email,
      kind: row.kind,
      workspace,
      orgId: org._id,
      period,
      reportName,
      reportUrl,
      baseUrl,
    });
    await ReportDelivery.updateOne(
      { _id: deliveryId, recipients: { $elemMatch: { email: row.email, status: 'sending' } } },
      {
        $set: {
          'recipients.$.status': 'sent',
          'recipients.$.sentAt': now,
          'recipients.$.messageId': (info && info.messageId) || null,
          'recipients.$.lastError': null,
        },
      }
    );
    return 'sent';
  } catch (err) {
    console.error(`[report-email] email to ${reportEmailService.maskEmail(row.email)} failed:`, err.message);
    await ReportDelivery.updateOne(
      { _id: deliveryId, recipients: { $elemMatch: { email: row.email, status: 'sending' } } },
      { $set: { 'recipients.$.status': 'failed', 'recipients.$.lastError': _shortError(err) } }
    );
    return 'failed';
  }
}

/**
 * Set the delivery's status from its rows. `expectStatus` (+ `owner`) make
 * it a compare-and-set: a lease another instance took over is left alone.
 * `skipReason` is stored when every row ended skipped.
 */
async function _settle(deliveryId, { now = new Date(), expectStatus = 'sending', owner = null, staleBefore = null, audit = true, skipReason = 'no_recipients' } = {}) {
  const d = await ReportDelivery.findById(deliveryId)
    .select('recipients workspaceId organizationId period')
    .lean();
  if (!d) return null;
  const status = settleStatus(d.recipients);
  const sentRows = d.recipients.filter((r) => r.status === 'sent');
  const $set = { status, leaseUntil: null, leaseOwner: null };
  if (status === 'skipped') $set.skipReason = skipReason;
  if (sentRows.length > 0) {
    $set.sentAt = new Date(Math.max(...sentRows.map((r) => new Date(r.sentAt || now).getTime())));
  }
  const filter = { _id: deliveryId };
  filter.status = Array.isArray(expectStatus) ? { $in: expectStatus } : expectStatus;
  if (owner) filter.leaseOwner = owner;
  if (staleBefore) filter.leaseUntil = { $lt: staleBefore };
  const r = await ReportDelivery.updateOne(filter, { $set });
  if (!r.modifiedCount) return null;

  if (sentRows.length > 0) {
    // Backward compatibility: the old marker still means "emailed".
    await ReportSnapshot.updateOne(
      { workspaceId: d.workspaceId, period: d.period, reportEmailedAt: null },
      { $set: { reportEmailedAt: now } }
    );
  }
  if (audit) {
    auditService.record({
      organizationId: d.organizationId,
      workspaceId: d.workspaceId,
      action: 'report.email_sent',
      resourceId: deliveryId,
      meta: {
        period: d.period,
        status,
        sent: sentRows.length,
        failed: d.recipients.filter((r) => r.status === 'failed').length,
        uncertain: d.recipients.filter((r) => r.status === 'uncertain').length,
      },
    });
  }
  return status;
}

/**
 * Stop a claimed send for an eligibility reason (or a revoked link). The
 * rows still waiting (pending|failed) are skipped with the reason.
 */
async function _stopClaimed(d, reason) {
  const sentAny = (d.recipients || []).some((r) => r.status === 'sent');
  if (!sentAny) {
    await ReportDelivery.updateOne(
      { _id: d._id, status: 'sending', leaseOwner: LEASE_OWNER },
      {
        $set: {
          status: 'skipped',
          skipReason: reason,
          leaseUntil: null,
          leaseOwner: null,
          'recipients.$[r].status': 'skipped',
          'recipients.$[r].lastError': reason,
        },
      },
      { arrayFilters: [{ 'r.status': { $in: ['pending', 'failed'] } }] }
    );
    return 'skipped';
  }
  // Some already got it: the rest are skipped, the record stays honest.
  await ReportDelivery.updateOne(
    { _id: d._id },
    {
      $set: {
        'recipients.$[r].status': 'skipped',
        'recipients.$[r].lastError': reason,
      },
    },
    { arrayFilters: [{ 'r.status': { $in: ['pending', 'failed'] } }] }
  );
  await ReportDelivery.updateOne({ _id: d._id }, { $set: { skipReason: reason } });
  return _settle(d._id, { expectStatus: 'sending', owner: LEASE_OWNER });
}

/** Release a claimed send back to a waiting state (no email went out). */
function _returnClaimed(d, $set) {
  return ReportDelivery.updateOne(
    { _id: d._id, status: 'sending', leaseOwner: LEASE_OWNER },
    { $set: { leaseUntil: null, leaseOwner: null, ...$set } }
  );
}

/**
 * Before any claim of this pass: every waiting row (pending|failed) whose
 * address is no longer in `eligible` is skipped, 'unsubscribed' when the
 * address is suppressed, else 'removed' (contact removed, client login
 * removed or locked, email preference off, includeMembers or ownerCopy off).
 */
async function _skipIneligibleRows(deliveryId, workspaceId, eligible) {
  const d = await ReportDelivery.findById(deliveryId).select('recipients').lean();
  const waiting = ((d && d.recipients) || [])
    .filter((r) => ['pending', 'failed'].includes(r.status) && !eligible.has(r.email))
    .map((r) => r.email);
  if (waiting.length === 0) return;
  const suppressed = await reportEmailService.suppressedSet(workspaceId, waiting);
  const removed = waiting.filter((e) => !suppressed.has(e));
  for (const [emails, reason] of [[[...suppressed], 'unsubscribed'], [removed, 'removed']]) {
    if (emails.length === 0) continue;
    await ReportDelivery.updateOne(
      { _id: deliveryId, status: 'sending', leaseOwner: LEASE_OWNER },
      { $set: { 'recipients.$[r].status': 'skipped', 'recipients.$[r].lastError': reason } },
      { arrayFilters: [{ 'r.status': { $in: ['pending', 'failed'] }, 'r.email': { $in: emails } }] }
    );
  }
}

/** Send one delivery this instance has claimed (status 'sending'). */
async function sendDelivery(d, { now = new Date(), result = {}, prevStatus = 'approved' } = {}) {
  const ctx = await _loadContext(d.workspaceId);
  if (ctx.reason) {
    await _stopClaimed(d, ctx.reason);
    result.skipped = (result.skipped || 0) + 1;
    return 'skipped';
  }
  const { workspace, org, schedule } = ctx;

  const snapshot = await ReportSnapshot.findOne({ workspaceId: workspace._id, period: d.period })
    .select('_id generatedAt data')
    .lean();
  const sentAny = (d.recipients || []).some((r) => r.status === 'sent');
  if (!snapshot) {
    if (sentAny) {
      await _stopClaimed(d, 'no_data');
      return 'skipped';
    }
    // The snapshot is gone (deleted, erased): prepare again from scratch.
    await _returnClaimed(d, {
      status: 'scheduled',
      preparedAt: null,
      approvedBinding: null,
      approvedAt: null,
      approvedBy: null,
      approvedByName: null,
      autoApproved: false,
      reviewNotifiedAt: null,
    });
    return 'scheduled';
  }

  const { binding: live, design: liveDesign } = await _bindingState(workspace._id, snapshot, d.period);
  const reviewFields = { snapshotId: snapshot._id, snapshotGeneratedAt: snapshot.generatedAt, designId: live.designId };
  if (schedule.requireApproval && d.autoApproved) {
    // Approval was turned on after the auto-approval: a human decides.
    await _returnClaimed(d, {
      status: 'ready_for_review',
      approvedBinding: null,
      approvedAt: null,
      autoApproved: false,
      reviewNotifiedAt: null,
      ...reviewFields,
    });
    result.blocked = (result.blocked || 0) + 1;
    return 'ready_for_review';
  }
  let binding = d.approvedBinding;
  if (!bindingMatches(binding, live)) {
    if (schedule.requireApproval) {
      // What was approved is not what would go out: ask again, send nothing.
      await _returnClaimed(d, {
        status: 'ready_for_review',
        changedAfterApproval: true,
        changeNotifiedAt: null,
        approvedBinding: null,
        approvedAt: null,
        approvedBy: null,
        approvedByName: null,
        ...reviewFields,
      });
      result.blocked = (result.blocked || 0) + 1;
      return 'ready_for_review';
    }
    // No approval step: send what is current.
    binding = live;
    await ReportDelivery.updateOne(
      { _id: d._id, status: 'sending', leaseOwner: LEASE_OWNER },
      { $set: { approvedBinding: live, ...reviewFields } }
    );
  }

  // Who is eligible is worked out again on EVERY pass (first pass, retry,
  // after a re-approval): recipients are decided at send time. New people
  // are added only before anyone may have the email; a retry never adds
  // people who joined after it went out.
  const list = await reportEmailService.resolveRecipients({ workspace, org, schedule });
  const reachedAny = (d.recipients || []).some((r) => REACHED_ROW_STATUSES.has(r.status));
  if ((prevStatus === 'approved' || prevStatus === 'sending') && !reachedAny) {
    for (const r of list) {
      await ReportDelivery.updateOne(
        { _id: d._id, 'recipients.email': { $ne: r.email } },
        { $push: { recipients: { email: r.email, kind: r.kind, userId: r.userId, status: 'pending', attempts: 0 } } }
      );
    }
  }
  await _skipIneligibleRows(d._id, workspace._id, new Set(list.map((r) => r.email)));
  const fresh = await ReportDelivery.findById(d._id).lean();
  if (!fresh || fresh.status !== 'sending' || fresh.leaseOwner !== LEASE_OWNER) return null;
  if (fresh.recipients.length === 0) {
    await _stopClaimed(fresh, 'no_recipients');
    result.skipped = (result.skipped || 0) + 1;
    return 'skipped';
  }
  const todo = fresh.recipients.filter((r) => ['pending', 'failed'].includes(r.status) && (r.attempts || 0) < MAX_ATTEMPTS);
  // Nobody left to send to (everyone removed or done): no link is minted.
  if (todo.length === 0) return _settle(d._id, { now, expectStatus: 'sending', owner: LEASE_OWNER });

  // crq wave 2: what this send shows, frozen on its link. The binding
  // matched the live default design read above (approved, or current with
  // no approval step), so that design and its note ARE what goes out.
  const sentDesign = binding.designId && liveDesign && String(liveDesign._id) === String(binding.designId) ? liveDesign : null;
  const frozen = binding.designId && !sentDesign ? null : _frozenState(sentDesign, d.period, snapshot, now);
  const reachedBefore = fresh.recipients.some((r) => REACHED_ROW_STATUSES.has(r.status));
  const sentBefore = fresh.recipients.some((r) => r.status === 'sent');
  const rawToken = await _ensureShareLink(fresh, snapshot, binding.designId, now, { frozen, refreeze: !reachedBefore });
  if (!rawToken) {
    // The agency revoked (or replaced) the delivery's link. Nothing is
    // published again. Nobody can have it yet: back to review, never ended.
    if (!fresh.recipients.some((r) => REACHED_ROW_STATUSES.has(r.status))) {
      const r = await _reopenForLink({ _id: d._id, status: 'sending', leaseOwner: LEASE_OWNER });
      if (!r.modifiedCount) return null; // the lease was taken over: its owner decides
      result.blocked = (result.blocked || 0) + 1;
      return 'ready_for_review';
    }
    // Some may have it: the rest are skipped.
    await _stopClaimed(fresh, 'link_revoked');
    result.skipped = (result.skipped || 0) + 1;
    return 'skipped';
  }
  const baseUrl = await domainService.resolveBaseUrl(org._id); // Invariant I1
  // v3: the sent design's own client name (params.client) wins, like its cover.
  let reportName = _designClientName(sentDesign);
  try {
    const presented = reportService.presentReportData(snapshot.data || {});
    if (!reportName) reportName = typeof presented?.reportTitle === 'string' ? presented.reportTitle.trim() : '';
  } catch {
    /* fall back to the workspace name */
  }
  const sendCtx = {
    now,
    workspace,
    org,
    period: d.period,
    reportName: reportName || workspace.name,
    reportUrl: `${baseUrl}/r/${rawToken}`,
    baseUrl,
  };
  let sentNow = false;
  for (const row of todo) {
    const outcome = await _sendOne(d._id, row, sendCtx);
    if (outcome === 'sent') {
      sentNow = true;
      result.emailed = (result.emailed || 0) + 1;
    } else if (outcome === 'failed') result.emailFailures = (result.emailFailures || 0) + 1;
  }
  // UX1: the first successful send moves the design's published month
  // forward to this month (never backwards).
  if (sentNow && !sentBefore && sentDesign) {
    await _publishSentDesign(workspace._id, d.period, sentDesign, frozen.note, now);
  }
  return _settle(d._id, { now, expectStatus: 'sending', owner: LEASE_OWNER });
}

async function sendPhase({ now = new Date(), result = {} } = {}) {
  if (!reportEmailService.emailsEnabled()) {
    result.emailsOff = true;
    return;
  }
  const tried = [];
  for (let i = 0; i < MAX_CLAIMS_PER_PHASE; i += 1) {
    // new: false hands back the claimed row as it was, so the status it
    // came from is known.
    const d = await ReportDelivery.findOneAndUpdate(
      {
        _id: { $nin: tried },
        expireAt: { $gt: now },
        $or: [
          { status: 'approved', sendAt: { $lte: now } },
          {
            status: { $in: ['partially_sent', 'failed'] },
            recipients: { $elemMatch: { status: { $in: ['pending', 'failed'] }, attempts: { $lt: MAX_ATTEMPTS } } },
          },
          { status: 'sending', leaseUntil: { $lt: now } },
        ],
      },
      { $set: { status: 'sending', leaseUntil: new Date(now.getTime() + LEASE_MS), leaseOwner: LEASE_OWNER } },
      { sort: { sendAt: 1 }, new: false }
    ).lean();
    if (!d) break;
    tried.push(d._id);
    try {
      await module.exports.sendDelivery({ ...d, status: 'sending' }, { now, result, prevStatus: d.status });
    } catch (err) {
      result.failures = (result.failures || 0) + 1;
      console.error(`[report-email] send ${d.workspaceId} ${d.period} failed:`, err.message);
      // Let the next tick take it over (recipient claims keep it at most once).
      await ReportDelivery.updateOne(
        { _id: d._id, status: 'sending', leaseOwner: LEASE_OWNER },
        { $set: { leaseUntil: now } }
      ).catch(() => {});
    }
  }
}

// ─── The tick ───────────────────────────────────────────────────

// notify runs after send, so a send held back by a change after approval
// reaches the agency in the same tick. Heads-ups are still before the send
// time (send only takes deliveries whose sendAt has come).
const PHASES = ['sweepPhase', 'ensurePhase', 'preparePhase', 'sendPhase', 'notifyPhase'];

/**
 * One pass of every phase. Never throws; returns counters for the cron's
 * summary log.
 */
async function tick({ now = new Date() } = {}) {
  const result = {
    period: reportService.previousPeriod(now),
    orgs: 0,
    created: 0,
    legacy: 0,
    prepared: 0,
    generated: 0,
    readyForReview: 0,
    autoApproved: 0,
    skipped: 0,
    blocked: 0,
    digests: 0,
    emailed: 0,
    emailFailures: 0,
    uncertain: 0,
    expired: 0,
    failures: 0,
    emailsOff: false,
  };
  for (const phase of PHASES) {
    try {
      await module.exports[phase]({ now, result });
    } catch (err) {
      result.failures += 1;
      console.error(`[report-email] ${phase} failed:`, err.message);
    }
  }
  return result;
}

// ─── Agency actions (reportDeliveryController) ──────────────────

function _error(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

const _invalidState = () => _error(409, 'This email cannot change right now. Reload to see its status.', 'invalid_state');
const _notFound = () => _error(404, 'There is no email for this month yet.', 'not_found');

async function _displayName(userId) {
  if (!userId) return null;
  const u = await User.findById(userId).select('profile.name email').lean();
  if (!u) return null;
  return (u.profile && typeof u.profile.name === 'string' && u.profile.name.trim()) || u.email || null;
}

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

/**
 * What the reviewer saw, from the approve body: { snapshotGeneratedAt,
 * designId (string or null), designVersion (number or null), commentary
 * (the note text, '' or null when none) }. Every field is required; a bad
 * one answers 400. Returns a binding (the note hashed like currentBinding).
 */
function _reviewedBinding({ snapshotGeneratedAt, designId, designVersion, commentary }) {
  const reviewed = Date.parse(snapshotGeneratedAt);
  if (typeof snapshotGeneratedAt !== 'string' || !Number.isFinite(reviewed)) {
    throw _error(400, 'snapshotGeneratedAt is required');
  }
  if (designId !== null && !(typeof designId === 'string' && OBJECT_ID_RE.test(designId))) {
    throw _error(400, 'designId must be a design id or null');
  }
  if (designVersion !== null && !(Number.isInteger(designVersion) && designVersion >= 0)) {
    throw _error(400, 'designVersion must be a whole number or null');
  }
  if (commentary !== null && typeof commentary !== 'string') {
    throw _error(400, 'commentary must be text');
  }
  return {
    snapshotGeneratedAt: new Date(reviewed),
    commentaryHash: reportEmailService.commentaryHash(commentary || ''),
    designId,
    designVersion,
  };
}

/**
 * Approve the month for sending. The body names what the reviewer saw (the
 * snapshot time, the design id and version, the note): when any of them is
 * not what would go out now (the live snapshot, the workspace's default
 * design at its current version, the live note), 409 stale_review. So the
 * binding stamped here, which the send checks against, is exactly what was
 * reviewed.
 */
async function approveDelivery({ workspaceId, period, snapshotGeneratedAt, designId, designVersion, commentary, userId, now = new Date() }) {
  const reviewed = _reviewedBinding({ snapshotGeneratedAt, designId, designVersion, commentary });
  const d = await ReportDelivery.findOne({ workspaceId, period }).lean();
  if (!d) throw _notFound();
  if (d.status !== 'ready_for_review' || new Date(d.expireAt) <= now) throw _invalidState();
  const snapshot = await ReportSnapshot.findOne({ workspaceId, period })
    .select('_id generatedAt data.commentary data.manual data.manualPrevious')
    .lean();
  const binding = snapshot ? await currentBinding(workspaceId, snapshot, period) : null;
  // crq M13: the review page sends no manual values; it shows the live ones,
  // so the reviewed binding takes the live manualHash (a later change still
  // sends the email back to review, see the send check).
  if (binding) reviewed.manualHash = binding.manualHash;
  if (!binding || !bindingMatches(reviewed, binding)) {
    throw _error(409, 'This report changed since you opened it. Reload to review the latest version.', 'stale_review');
  }
  const updated = await ReportDelivery.findOneAndUpdate(
    { _id: d._id, status: 'ready_for_review' },
    {
      $set: {
        status: 'approved',
        approvedBinding: binding,
        approvedAt: now,
        approvedBy: userId || null,
        approvedByName: await _displayName(userId),
        autoApproved: false,
        changedAfterApproval: false,
        changeNotifiedAt: null,
        reopenReason: null,
        snapshotId: snapshot._id,
        snapshotGeneratedAt: snapshot.generatedAt,
        designId: binding.designId,
      },
    },
    { new: true }
  ).lean();
  if (!updated) throw _invalidState();
  return updated;
}

/**
 * Hold the month. A month whose email does not exist yet (before its review
 * day) is created paused, so an agency can skip ahead of time. A send that
 * ended with failed rows (partially_sent, failed) can be paused while it
 * still retries: the retries stop until it is resumed.
 */
async function pauseDelivery({ workspaceId, organizationId = null, period, userId, now = new Date() }) {
  let d = await ReportDelivery.findOne({ workspaceId, period }).lean();
  if (!d) {
    const allowed = [reportService.previousPeriod(now), reportService.currentPeriod(now)];
    if (!allowed.includes(period) || reportEmailService.isBeforeLaunch(period)) throw _notFound();
    const { schedule: effective } = await reportEmailService.getSchedule(workspaceId);
    // A month the schedule will not send (turned on late) is never created.
    if (isBeforeEnabled(effective, period)) throw _notFound();
    const schedule = scheduleForPeriod(effective, period);
    const timing = deliveryTiming(period, schedule);
    if (now >= timing.expireAt) throw _invalidState();
    // Same legacy rule as ensure: a month the old job already emailed is
    // 'sent', so pausing and resuming it can never send it twice.
    const snapshot = await ReportSnapshot.findOne({ workspaceId, period }).select('reportEmailedAt').lean();
    const legacy = Boolean(snapshot && snapshot.reportEmailedAt);
    try {
      await ReportDelivery.updateOne(
        { workspaceId, period },
        {
          $setOnInsert: {
            organizationId: organizationId || null,
            scheduleSnapshot: {
              sendDay: schedule.sendDay,
              sendHourUtc: schedule.sendHourUtc,
              requireApproval: schedule.requireApproval,
            },
            ...timing,
            status: legacy ? 'sent' : 'scheduled',
            skipReason: legacy ? 'legacy_sent' : null,
            sentAt: legacy ? snapshot.reportEmailedAt : null,
          },
        },
        { upsert: true }
      );
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
    }
    d = await ReportDelivery.findOne({ workspaceId, period }).lean();
    if (!d) throw _notFound();
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!PAUSABLE_STATUSES.includes(d.status)) throw _invalidState();
    // Retries end with the window: nothing is left to hold back.
    if (RETRY_STATUSES.includes(d.status) && new Date(d.expireAt) <= now) throw _invalidState();
    const updated = await ReportDelivery.findOneAndUpdate(
      { _id: d._id, status: d.status },
      { $set: { status: 'paused', pausedFrom: d.status, pausedAt: now, pausedBy: userId || null } },
      { new: true }
    ).lean();
    if (updated) return updated;
    d = await ReportDelivery.findById(d._id).lean();
    if (!d) throw _notFound();
  }
  throw _invalidState();
}

async function resumeDelivery({ workspaceId, period, now = new Date() }) {
  const d = await ReportDelivery.findOne({ workspaceId, period }).lean();
  if (!d) throw _notFound();
  if (d.status !== 'paused' || new Date(d.expireAt) <= now) throw _invalidState();
  const back = PAUSABLE_STATUSES.includes(d.pausedFrom) ? d.pausedFrom : 'scheduled';
  const updated = await ReportDelivery.findOneAndUpdate(
    { _id: d._id, status: 'paused' },
    { $set: { status: back, pausedFrom: null, pausedAt: null, pausedBy: null } },
    { new: true }
  ).lean();
  if (!updated) throw _invalidState();
  return updated;
}

// The rows a refused Send again settles: the clicked one is failed or uncertain.
const RESEND_SKIP_ROW_STATUSES = ['pending', 'failed', 'uncertain'];

/**
 * A refused Send again (the person unsubscribed or was removed): the row is
 * skipped, an uncertain one too, so it stops offering Send again, and the
 * delivery is settled from its rows. Compare-and-set on the resendable
 * statuses, so a send a tick took over is left alone. A reload then shows
 * the final state.
 */
async function _refuseResend(deliveryId, email, reason, now) {
  await _skipRow(deliveryId, email, reason, RESEND_SKIP_ROW_STATUSES);
  await _settle(deliveryId, { now, expectStatus: RESENDABLE_DELIVERY_STATUSES, audit: false });
}

/**
 * Send again found the delivery's link gone. While nobody can have the
 * email yet (and its window is open) the month goes back to review: returns
 * true. Otherwise the rows still waiting are skipped as the tick would
 * (this row too when uncertain) and the delivery is settled: returns false.
 */
async function _resendLinkGone(d, email, now) {
  const resendable = { _id: d._id, status: { $in: RESENDABLE_DELIVERY_STATUSES } };
  const reopened = await _reopenForLink({ ...resendable, expireAt: { $gt: now } });
  if (reopened.modifiedCount) return true;
  await ReportDelivery.updateOne(
    resendable,
    {
      $set: {
        skipReason: 'link_revoked',
        'recipients.$[r].status': 'skipped',
        'recipients.$[r].lastError': 'link_revoked',
      },
    },
    { arrayFilters: [{ $or: [{ 'r.status': { $in: ['pending', 'failed'] } }, { 'r.email': email, 'r.status': 'uncertain' }] }] }
  );
  await _settle(d._id, { now, expectStatus: RESENDABLE_DELIVERY_STATUSES, audit: false, skipReason: 'link_revoked' });
  return false;
}

/**
 * Send again to one recipient whose row is 'failed' or 'uncertain' (an
 * explicit human choice: an uncertain row may already have the email).
 * Every 409 refusal (unsubscribed, not_recipient, link_revoked) settles the
 * row and the delivery first, so a reload shows the final state.
 */
async function resendRecipient({ workspaceId, period, email, now = new Date() }) {
  const clean = reportEmailService.normalizeEmail(email);
  if (!reportEmailService.isValidEmail(clean)) throw _error(400, 'Enter a valid email address.', 'invalid_email');
  if (!reportEmailService.emailsEnabled()) {
    throw _error(409, 'Emails are turned off right now. Try again later.', 'emails_off');
  }
  const d = await ReportDelivery.findOne({ workspaceId, period }).lean();
  if (!d) throw _notFound();
  const row = (d.recipients || []).find((r) => r.email === clean);
  if (!row || !['failed', 'uncertain'].includes(row.status) || !RESENDABLE_DELIVERY_STATUSES.includes(d.status)) {
    throw _invalidState();
  }
  if (await reportEmailService.isSuppressed(workspaceId, clean)) {
    await _refuseResend(d._id, clean, 'unsubscribed', now);
    throw _error(409, 'This person unsubscribed.', 'unsubscribed');
  }
  // A schedule turned off does not block an explicit resend; a locked
  // workspace or an inactive org does.
  const ctx = await _loadContext(workspaceId);
  if (ctx.reason && ctx.reason !== 'disabled') throw _invalidState();
  const { workspace, org } = ctx;
  // Removed since the send (contact removed, login removed or locked, email
  // preference or the setting that included them turned off): never again.
  if (!(await reportEmailService.isCurrentRecipient({ workspace, org, email: clean }))) {
    await _refuseResend(d._id, clean, 'removed', now);
    throw _error(409, 'This person no longer gets this report.', 'not_recipient');
  }
  const snapshot = await ReportSnapshot.findOne({ workspaceId, period }).select('_id generatedAt data').lean();
  if (!snapshot) throw _invalidState();

  // Everything that can fail runs before the claim, so a failure here never
  // leaves the row stuck in 'sending'.
  const designId = (d.approvedBinding && d.approvedBinding.designId) || d.designId || null;
  // crq wave 2: a link with no frozen state yet (made before) gets the
  // design and note as they are now; a frozen one keeps what the first
  // send showed (never refrozen here: a resend checks no binding).
  const sentDesign = designId
    ? await ReportDesign.findOne({ _id: designId, workspaceId }).select('version doc noteSync notes').lean()
    : null;
  const frozen = designId && !sentDesign ? null : _frozenState(sentDesign, period, snapshot, now);
  const rawToken = await _ensureShareLink(d, snapshot, designId, now, { frozen, refreeze: false });
  if (!rawToken) {
    // Turned off, or replaced in the Share modal: never published again here.
    if (await _resendLinkGone(d, clean, now)) {
      throw _error(409, "This report's link was turned off or replaced. Approve the email again to send it with a new link.", 'link_revoked');
    }
    throw _error(409, "This report's link was turned off or replaced, so it cannot be sent again.", 'link_revoked');
  }
  const baseUrl = await domainService.resolveBaseUrl(org._id);
  // v3: the sent design's own client name (params.client) wins, like its cover.
  let reportName = _designClientName(sentDesign);
  try {
    const presented = reportService.presentReportData(snapshot.data || {});
    if (!reportName) reportName = typeof presented?.reportTitle === 'string' ? presented.reportTitle.trim() : '';
  } catch {
    /* fall back to the workspace name */
  }

  const claim = await ReportDelivery.updateOne(
    {
      _id: d._id,
      status: { $in: RESENDABLE_DELIVERY_STATUSES },
      recipients: { $elemMatch: { email: clean, status: { $in: ['failed', 'uncertain'] } } },
    },
    {
      $set: { 'recipients.$.status': 'sending', 'recipients.$.claimedAt': now, 'recipients.$.lastError': null },
      $inc: { 'recipients.$.attempts': 1 },
    }
  );
  if (claim.modifiedCount !== 1) throw _invalidState();

  await _sendOne(d._id, row, {
    now,
    workspace,
    org,
    period,
    reportName: reportName || workspace.name,
    reportUrl: `${baseUrl}/r/${rawToken}`,
    baseUrl,
    manual: true,
  });
  await _settle(d._id, { now, expectStatus: RESENDABLE_DELIVERY_STATUSES, audit: false });
  const updated = await ReportDelivery.findById(d._id).lean();
  const after = (updated.recipients || []).find((r) => r.email === clean);
  return { delivery: updated, outcome: after ? after.status : null };
}

/**
 * Apply a settings save to this month's open email: a new send day moves
 * its times while its new review time is still ahead (never into the past);
 * turning approval off approves a waiting email (bound at send time), but
 * only while emails stay on: a save that also turns emails off leaves it
 * waiting, so turning them on later never sends it unreviewed; turning
 * approval on sends an auto-approved one back for review. `after` should
 * carry the stored sendDayFrom (scheduleTimingFields).
 */
async function applyScheduleChange({ workspaceId, before, after, now = new Date() }) {
  const open = await ReportDelivery.find({
    workspaceId,
    status: { $in: ['scheduled', 'ready_for_review', 'approved', 'paused'] },
    expireAt: { $gt: now },
  }).lean();
  for (const d of open) {
    // A send whose retries are paused already went out: settings never move it.
    if (d.status === 'paused' && RETRY_STATUSES.includes(d.pausedFrom)) continue;
    const $set = {};
    if (before.sendDay !== after.sendDay || before.sendHourUtc !== after.sendHourUtc) {
      // The new times apply only while the month's NEW review time is still
      // ahead. Later, the month keeps its times (sendDayFrom says so for the
      // month the panel shows), so a change never sends it in the past, or
      // sooner than the heads-up said, and never expires it early.
      const schedule = scheduleForPeriod(after, d.period);
      const timing = deliveryTiming(d.period, schedule);
      if (now < timing.reviewAt) {
        Object.assign($set, timing, {
          'scheduleSnapshot.sendDay': schedule.sendDay,
          'scheduleSnapshot.sendHourUtc': schedule.sendHourUtc,
        });
      }
    }
    if (before.requireApproval !== after.requireApproval) {
      $set['scheduleSnapshot.requireApproval'] = after.requireApproval;
      const waiting = d.status === 'ready_for_review' || (d.status === 'paused' && d.pausedFrom === 'ready_for_review');
      const autoApproved = d.autoApproved && (d.status === 'approved' || (d.status === 'paused' && d.pausedFrom === 'approved'));
      if (!after.requireApproval && after.enabled && waiting) {
        Object.assign($set, {
          approvedBinding: null,
          approvedAt: now,
          approvedBy: null,
          approvedByName: null,
          autoApproved: true,
          changedAfterApproval: false,
          reopenReason: null,
        });
        if (d.status === 'paused') $set.pausedFrom = 'approved';
        else $set.status = 'approved';
      } else if (after.requireApproval && autoApproved) {
        Object.assign($set, {
          approvedBinding: null,
          approvedAt: null,
          autoApproved: false,
          reviewNotifiedAt: null,
        });
        if (d.status === 'paused') $set.pausedFrom = 'ready_for_review';
        else $set.status = 'ready_for_review';
      }
    }
    if (Object.keys($set).length > 0) {
      await ReportDelivery.updateOne({ _id: d._id, status: d.status }, { $set });
    }
  }
}

module.exports = {
  // tick + phases (called through module.exports so tests can stub them)
  tick,
  sweepPhase,
  ensurePhase,
  preparePhase,
  notifyPhase,
  sendPhase,
  prepareDelivery,
  sendDelivery,
  refreshStaleSearchConsole,
  // agency actions
  approveDelivery,
  pauseDelivery,
  resumeDelivery,
  resendRecipient,
  applyScheduleChange,
  // helpers
  deliveryTiming,
  scheduleForPeriod,
  periodTiming,
  isBeforeEnabled,
  scheduleTimingFields,
  lastDayOfPeriod,
  periodCompleteAt,
  isSnapshotStale,
  snapshotHasData,
  bindingMatches,
  manualHash,
  EMPTY_MANUAL_HASH,
  lifecycleAllowsWorkspace: _lifecycleAllows,
  orgAllowsMonthlyEmails,
  settleStatus,
  nextTickAt,
  nextSendInfo,
  currentBinding,
  bindingNote,
  // constants
  SHARE_TTL_DAYS,
  LEASE_MS,
  STUCK_MS,
  MAX_ATTEMPTS,
  EXPIRE_DAYS,
  GSC_DATA_LAG_DAYS,
  TERMINAL_STATUSES,
  OPEN_STATUSES,
  PAUSABLE_STATUSES,
  LEASE_OWNER,
};
