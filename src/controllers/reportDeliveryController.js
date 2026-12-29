/**
 * Monthly report email settings, approvals and unsubscribe (Report Builder
 * v2). Free: no AI, no credits.
 *
 * Workspace-scoped (after resolveWorkspaceWithRole + requirePermission):
 *   GET    /:wn/report-email                                     members:read
 *   PUT    /:wn/report-email                                     members:manage
 *   POST   /:wn/report-email/contacts                            members:manage
 *   DELETE /:wn/report-email/contacts/:email                     members:manage
 *   POST   /:wn/report-email/deliveries/:period/approve          members:manage
 *   POST   /:wn/report-email/deliveries/:period/pause            members:manage
 *   POST   /:wn/report-email/deliveries/:period/resume           members:manage
 *   POST   /:wn/report-email/deliveries/:period/recipients/resend members:manage
 *
 * Public (no auth, /api/public, rate-limited per IP):
 *   GET  /report-email/unsubscribe/:token   what the page shows
 *   POST /report-email/unsubscribe/:token   unsubscribe (idempotent; also the
 *                                           RFC 8058 one-click body)
 *
 * GET answers { schedule, canManage, current, history, nextSendAt,
 * nextPeriod, eligible }. Contacts are listed only for callers who can
 * manage; everyone else sees recipients' addresses masked.
 * Approve takes what the reviewer saw: { snapshotGeneratedAt, designId
 * (string|null), designVersion (number|null), commentary (string) }, all
 * required; any difference from the live month answers 409 stale_review.
 * Errors { error, code? } like reportDesignController: 400 invalid body,
 * 404 { code: 'not_found' }, 409 { code: 'version_conflict', version } |
 * { code: 'unsubscribed' } | { code: 'stale_review' } | { code: 'invalid_state' }
 * | { code: 'not_recipient' } | { code: 'link_revoked' } (resend),
 * 422 { code: 'contact_limit' }. A resend 409 unsubscribed, not_recipient or
 * link_revoked has already settled the row and the delivery: reload.
 * A delivery carries pausedFrom (null unless paused) and reopenReason
 * ('link_revoked' or null).
 */

const ReportSchedule = require('../models/ReportSchedule');
const ReportDelivery = require('../models/ReportDelivery');
const ReportSnapshot = require('../models/ReportSnapshot');
const Workspace = require('../models/Workspace');
const Subscription = require('../models/Subscription');
const Organization = require('../models/Organization');
const reportService = require('../services/reportService');
const reportEmailService = require('../services/reportEmailService');
const monthlyReportService = require('../services/monthlyReportService');
const reportDesignService = require('../services/reportDesignService');
const dashboardView = require('../services/dashboards/publicView');
const auditService = require('../services/auditService');
const { MATRIX, ROLE_NAMES } = require('../scripts/configPermissions');

/** The request clock (a seam so tests can fix "now"). */
const clock = { now: () => new Date() };

/**
 * px/SPEC.md P8: monthly client emails are an Agency feature. The refusal
 * for an org with no paid plan matches the frontend toast word for word.
 */
const MONTHLY_EMAIL_PLAN_TEXT = 'Monthly emails need the Agency plan.';

/** Map a service error (err.status) to its JSON response. */
function _sendServiceError(res, err) {
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (err.status === 409 && typeof err.version === 'number') body.version = err.version;
  return res.status(err.status).json(body);
}

/** Run a handler; service errors with a status map to JSON, the rest to 500. */
function _handle(label, failMessage, fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err && err.status) return _sendServiceError(res, err);
      console.error(`${label} error:`, err);
      return res.status(500).json({ error: failMessage });
    }
  };
}

function _error(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/** members:manage for this role, from the permission matrix (source of truth). */
function canManageRole(role) {
  const row = MATRIX.find(([resource, action]) => resource === 'members' && action === 'manage');
  const index = ROLE_NAMES.indexOf(role);
  return Boolean(row && index >= 0 && row[2 + index] === true);
}

function _period(req) {
  const { period } = req.params;
  if (!reportService.isValidPeriod(period)) throw _error(400, 'Invalid period: expected YYYY-MM');
  return period;
}

function _iso(d) {
  return d ? new Date(d).toISOString() : null;
}

// ─── Serialization ──────────────────────────────────────────────

function serializeSchedule(row, { canManage, suppressed = new Set() }) {
  const s = reportEmailService.effectiveSchedule(row);
  return {
    enabled: s.enabled,
    sendDay: s.sendDay,
    // Read-only for now (13:00 UTC): the panel shows send times from it.
    sendHourUtc: s.sendHourUtc,
    requireApproval: s.requireApproval,
    includeMembers: s.includeMembers,
    ownerCopy: s.ownerCopy,
    contacts: canManage
      ? s.contacts.map((c) => ({
          email: c.email,
          name: typeof c.name === 'string' && c.name ? c.name : null,
          addedAt: _iso(c.addedAt),
          unsubscribed: Boolean(c.unsubscribedAt) || suppressed.has(c.email),
        }))
      : [],
    version: s.version,
    isDefault: s.isDefault,
  };
}

/**
 * `liveDesignId` (when given) replaces the design stored at prepare time:
 * an email that has not gone out yet uses the workspace's current default
 * design, so the review opens and compares against that one.
 */
function serializeDelivery(d, { canManage, liveSnapshotGeneratedAt, liveDesignId, liveCommentary } = {}) {
  const recipients = (d.recipients || []).map((r) => ({
    email: canManage ? r.email : reportEmailService.maskEmail(r.email),
    kind: r.kind,
    status: r.status,
    sentAt: _iso(r.sentAt),
    // Automatic tries used (3 at most): the panel offers "Pause retries"
    // only while a failed row still has one left.
    attempts: Number.isInteger(r.attempts) ? r.attempts : 0,
  }));
  const snapshotAt = liveSnapshotGeneratedAt !== undefined ? liveSnapshotGeneratedAt : d.snapshotGeneratedAt;
  const designId = liveDesignId !== undefined ? liveDesignId : d.designId;
  return {
    period: d.period,
    status: d.status,
    // Where a paused email goes back to on Resume ('partially_sent' or
    // 'failed': its retries are held, it already went out). Null unless paused.
    pausedFrom: d.status === 'paused' ? _pausedFrom(d) : null,
    // 'link_revoked': back in review because its link was turned off or
    // replaced before anyone got it. Approving clears it.
    reopenReason: d.reopenReason || null,
    reviewAt: _iso(d.reviewAt),
    sendAt: _iso(d.sendAt),
    approvedAt: _iso(d.approvedAt),
    approvedByName: d.approvedByName || null,
    changedAfterApproval: d.changedAfterApproval === true,
    skipReason: d.skipReason || null,
    recipients,
    sentCount: recipients.filter((r) => r.status === 'sent').length,
    designId: designId ? String(designId) : null,
    snapshotGeneratedAt: _iso(snapshotAt),
    // The month's live note, for managers: Approve sends it back, so an
    // approval from the panel binds the note it would send ("" when none).
    ...(canManage && liveCommentary !== undefined ? { commentary: _noteText(liveCommentary) } : {}),
  };
}

/** The status a paused delivery resumes to (the same rule as resumeDelivery). */
function _pausedFrom(d) {
  return monthlyReportService.PAUSABLE_STATUSES.includes(d.pausedFrom) ? d.pausedFrom : 'scheduled';
}

/** A snapshot's note as plain text ("" when there is none). */
function _noteText(snapshot) {
  const c = snapshot && snapshot.data ? snapshot.data.commentary : null;
  return typeof c === 'string' ? c : '';
}

/** Statuses whose email has not gone out yet: the send uses the live default design. */
const NOT_SENT_YET = new Set(['scheduled', 'ready_for_review', 'approved', 'paused']);

/**
 * The workspace's current default design id (null: the classic layout) for
 * an email that has not gone out yet, else undefined (keep the stored one).
 * A paused send that already went out (retries held) keeps its own.
 */
async function _liveDesignId(workspaceId, d) {
  if (!d || !NOT_SENT_YET.has(d.status)) return undefined;
  if (d.status === 'paused' && ['partially_sent', 'failed'].includes(d.pausedFrom)) return undefined;
  return (await reportDesignService.getDefaultDesignId(workspaceId)) || null;
}

async function _suppressedFor(workspaceId, row) {
  const emails = (row?.contacts || []).map((c) => c.email);
  return reportEmailService.suppressedSet(workspaceId, emails);
}

async function _scheduleResponse(workspaceId, { canManage = true } = {}) {
  const row = await ReportSchedule.findOne({ workspaceId }).lean();
  const suppressed = canManage ? await _suppressedFor(workspaceId, row) : new Set();
  return serializeSchedule(row, { canManage, suppressed });
}

// ─── GET ─────────────────────────────────────────────────────────

/**
 * The panel's eligibility (LIFE-15). `ineligibleReason` says why, so the
 * panel never tells a paying customer to buy a plan:
 * - 'no_paid_plan': the org has no paid plan.
 * - 'client_billing_ended': the agency's client billing is winding down or
 *   ended, and this workspace was provisioned by a client subscription.
 * Without an org the workspace is judged on the paid plan alone (as before).
 * The reason fields are present only when `eligible` is false (additive).
 */
function _eligibility({ paid, org, ws, planAllows = true }) {
  if (!paid) {
    return {
      eligible: false,
      ineligibleReason: 'no_paid_plan',
      // px/SPEC.md P8: the same words as the frontend toast.
      ineligibleMessage: MONTHLY_EMAIL_PLAN_TEXT,
    };
  }
  // px/SPEC.md P8: monthly client emails are an Agency feature. The schedule
  // is kept and starts sending again after an upgrade.
  if (!planAllows) {
    return {
      eligible: false,
      ineligibleReason: 'plan_no_monthly_emails',
      ineligibleMessage: 'Monthly client emails are part of the Agency plan. Your schedule is kept. It starts sending when you upgrade.',
      upgradeUrl: '/pricing',
    };
  }
  if (org && !monthlyReportService.lifecycleAllowsWorkspace(org, ws)) {
    return {
      eligible: false,
      ineligibleReason: 'client_billing_ended',
      ineligibleMessage: 'Client billing for this workspace has ended. Monthly emails are paused.',
    };
  }
  return { eligible: true };
}

/**
 * The same eligibility for one workspace, loaded on its own (crq H4: PATCH
 * report-designs isDefault true is refused when this is not eligible).
 * `ws` needs _id, organizationId and clientProvisionedSubId.
 */
async function emailEligibility(ws) {
  const orgId = ws && ws.organizationId ? ws.organizationId : null;
  const [paid, org] = await Promise.all([
    orgId
      ? Subscription.exists({ organizationId: orgId, status: { $in: ['active', 'trialing'] }, planId: { $ne: 'free' } })
      : Promise.resolve(null),
    orgId ? Organization.findById(orgId).select('lifecycleStatus').lean() : Promise.resolve(null),
  ]);
  const planAllows = paid ? await monthlyReportService.orgAllowsMonthlyEmails(orgId) : false;
  return _eligibility({ paid, org, ws, planAllows });
}

/**
 * crq C4: the note the monthly email would send for `period`, as a
 * snapshot-like { data: { commentary } } for serializeDelivery: the default
 * design's effective note (its own note when its note sync is off), the
 * shared note with no default design. Approve sends it back, and the
 * binding hashes the same note (monthlyReportService.bindingNote).
 */
async function _liveNote(workspaceId, period, snapshot) {
  if (!snapshot) return null;
  return { data: { commentary: await monthlyReportService.bindingNote(workspaceId, period, snapshot) } };
}

/** Statuses after which a month's email no longer heads the panel. */
const HEADLINE_DONE = new Set(['sent', 'partially_sent', 'skipped', 'expired', 'failed']);

const getReportEmail = _handle('Get report email', 'Failed to load the monthly email', async (req, res) => {
  const ws = req.workspace;
  const now = clock.now();
  const canManage = canManageRole(req.workspaceRole);
  const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
  const schedule = reportEmailService.effectiveSchedule(row);
  const thisPeriod = reportService.previousPeriod(now);

  const [deliveries, suppressed, thisSnapshot, paid, org] = await Promise.all([
    ReportDelivery.find({ workspaceId: ws._id }).sort({ period: -1 }).limit(7).lean(),
    canManage ? _suppressedFor(ws._id, row) : Promise.resolve(new Set()),
    ReportSnapshot.findOne({ workspaceId: ws._id, period: thisPeriod }).select('generatedAt reportEmailedAt data.commentary').lean(),
    ws.organizationId
      ? Subscription.exists({
          organizationId: ws.organizationId,
          status: { $in: ['active', 'trialing'] },
          planId: { $ne: 'free' },
        })
      : Promise.resolve(null),
    ws.organizationId ? Organization.findById(ws.organizationId).select('lifecycleStatus').lean() : Promise.resolve(null),
  ]);

  // The panel's headline: this month's email (it covers last month) while it
  // is open or just went out. When it is finished or missing and next
  // month's email already exists (paused ahead of time), that one leads, so
  // the panel never shows a future month as "earlier". History holds past
  // months only.
  const nextPeriod = reportService.currentPeriod(now);
  const thisD = deliveries.find((d) => d.period === thisPeriod) || null;
  const nextD = deliveries.find((d) => d.period === nextPeriod) || null;
  const current = nextD && (!thisD || HEADLINE_DONE.has(thisD.status)) ? nextD : thisD;
  const history = deliveries.filter((d) => d !== current && d.period <= thisPeriod).slice(0, 6);
  const currentSnapshot =
    current && current.period !== thisPeriod
      ? await ReportSnapshot.findOne({ workspaceId: ws._id, period: current.period }).select('generatedAt data.commentary').lean()
      : thisSnapshot;
  const next = monthlyReportService.nextSendInfo({
    now,
    schedule,
    current,
    legacySent: Boolean(thisSnapshot && thisSnapshot.reportEmailedAt),
  });
  const liveDesignId = await _liveDesignId(ws._id, current);
  const liveNote = current ? await _liveNote(ws._id, current.period, currentSnapshot) : null;

  res.json({
    schedule: serializeSchedule(row, { canManage, suppressed }),
    canManage,
    current: current
      ? serializeDelivery(current, {
          canManage,
          // The live snapshot and default design, so the review opens (and
          // an approval names) what would go out now.
          liveSnapshotGeneratedAt: currentSnapshot ? currentSnapshot.generatedAt : current.snapshotGeneratedAt,
          liveDesignId,
          liveCommentary: liveNote,
        })
      : null,
    history: history.map((d) => serializeDelivery(d, { canManage })),
    nextSendAt: _iso(next.nextSendAt),
    nextPeriod: next.nextPeriod,
    // Additive: monthly emails go out only for paid orgs. The org lifecycle
    // (agency wind-down or suspension) holds back only workspaces a client
    // subscription provisioned (LIFE-15, same rule as the job).
    ..._eligibility({
      paid, org, ws,
      planAllows: paid && ws.organizationId ? await monthlyReportService.orgAllowsMonthlyEmails(ws.organizationId) : true,
    }),
  });
});

// ─── PUT (settings) ──────────────────────────────────────────────

const BOOLEAN_FIELDS = ['enabled', 'requireApproval', 'includeMembers', 'ownerCopy'];

const updateSettings = _handle('Update report email settings', 'Failed to save the settings', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { version } = body;
  if (!Number.isInteger(version) || version < 0) {
    return res.status(400).json({ error: 'version must be an integer' });
  }
  const patch = {};
  for (const key of BOOLEAN_FIELDS) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') return res.status(400).json({ error: `${key} must be true or false` });
    patch[key] = body[key];
  }
  if (body.sendDay !== undefined) {
    const day = body.sendDay;
    if (!Number.isInteger(day) || day < reportEmailService.SEND_DAY_MIN || day > reportEmailService.SEND_DAY_MAX) {
      return res.status(400).json({ error: 'Pick a send day from 4 to 28.', code: 'invalid_send_day' });
    }
    patch.sendDay = day;
  }
  if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'Nothing to update' });

  const ws = req.workspace;
  const userId = req.user?.userId || null;
  const now = clock.now();
  const beforeRow = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
  const before = reportEmailService.effectiveSchedule(beforeRow);
  const draft = reportEmailService.effectiveSchedule({ ...(beforeRow || {}), ...patch });
  // Emails turned on while this month's email is still open (off and on
  // again before its send): it keeps its own times and still sends.
  const openDelivery =
    draft.enabled && !before.enabled
      ? Boolean(
          await ReportDelivery.exists({
            workspaceId: ws._id,
            period: reportService.previousPeriod(now),
            status: { $in: [...monthlyReportService.OPEN_STATUSES] },
          })
        )
      : false;
  // A late send-day change or turning emails on late never reaches back into
  // a month whose review time passed: stored in the same write as the
  // settings (the version check keeps `before` exact), so a tick between
  // the two can never see one without the other.
  const timingFields = monthlyReportService.scheduleTimingFields({ before, after: draft, now, openDelivery });

  let updated = await ReportSchedule.findOneAndUpdate(
    { workspaceId: ws._id, version },
    {
      $set: { ...patch, ...timingFields, updatedBy: userId, organizationId: ws.organizationId || null },
      $inc: { version: 1 },
    },
    { new: true }
  ).lean();

  if (!updated && version === 0 && !beforeRow) {
    // First save: the row is born from the defaults plus this patch.
    try {
      const created = await ReportSchedule.create({
        workspaceId: ws._id,
        organizationId: ws.organizationId || null,
        ...reportEmailService.SCHEDULE_DEFAULTS,
        ...patch,
        ...timingFields,
        contacts: [],
        version: 1,
        updatedBy: userId,
      });
      updated = created.toObject();
    } catch (err) {
      if (!err || err.code !== 11000) throw err;
    }
  }
  if (!updated) {
    const current = await ReportSchedule.findOne({ workspaceId: ws._id }).select('version').lean();
    const err = _error(409, 'These settings changed in another tab. Reload to see the latest.', 'version_conflict');
    err.version = current ? current.version : 0;
    throw err;
  }

  try {
    await monthlyReportService.applyScheduleChange({
      workspaceId: ws._id,
      before,
      after: reportEmailService.effectiveSchedule(updated),
      now,
    });
  } catch (err) {
    // The settings are saved; the send re-checks them anyway.
    console.error('[report-email] applying the settings to this month failed:', err.message);
  }

  auditService.fromReq(req, {
    action: 'report.email_settings',
    resourceId: String(ws._id),
    meta: patch,
  });

  res.json({ schedule: await _scheduleResponse(ws._id) });
});

// ─── Contacts ────────────────────────────────────────────────────

/** The workspace's row, created from the defaults (version 0) when missing. */
async function _ensureScheduleRow(ws) {
  try {
    return await ReportSchedule.findOneAndUpdate(
      { workspaceId: ws._id },
      {
        $setOnInsert: {
          organizationId: ws.organizationId || null,
          ...reportEmailService.SCHEDULE_DEFAULTS,
          contacts: [],
          version: 0,
        },
      },
      { upsert: true, new: true }
    ).lean();
  } catch (err) {
    if (err && err.code === 11000) return ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    throw err;
  }
}

const addContact = _handle('Add report contact', 'Failed to add the person', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const email = reportEmailService.normalizeEmail(body.email);
  if (!reportEmailService.isValidEmail(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.', code: 'invalid_email' });
  }
  if (body.consent !== true) {
    return res.status(400).json({ error: 'Confirm you have permission to email this person.', code: 'consent_required' });
  }
  let name = null;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== 'string') return res.status(400).json({ error: 'Name must be text.' });
    // Display only: control characters are dropped, never rendered.
    // eslint-disable-next-line no-control-regex
    const clean = body.name.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim();
    if (clean.length > reportEmailService.CONTACT_NAME_MAX) {
      return res.status(400).json({ error: `Name must be ${reportEmailService.CONTACT_NAME_MAX} characters or less.` });
    }
    name = clean || null;
  }

  const ws = req.workspace;
  if (await reportEmailService.isSuppressed(ws._id, email)) {
    return res.status(409).json({ error: 'This person unsubscribed.', code: 'unsubscribed' });
  }

  const row = await _ensureScheduleRow(ws);
  const existing = (row.contacts || []).find((c) => c.email === email);
  if (!existing) {
    const now = clock.now();
    const pushed = await ReportSchedule.findOneAndUpdate(
      {
        _id: row._id,
        'contacts.email': { $ne: email },
        [`contacts.${reportEmailService.MAX_CONTACTS - 1}`]: { $exists: false },
      },
      {
        $push: {
          contacts: {
            email,
            name,
            addedBy: req.user?.userId || null,
            addedAt: now,
            consentAt: now,
            unsubscribedAt: null,
          },
        },
      },
      { new: true }
    ).lean();
    if (!pushed) {
      const reread = await ReportSchedule.findById(row._id).lean();
      const already = (reread?.contacts || []).some((c) => c.email === email);
      if (!already) {
        return res.status(422).json({
          error: `You can add up to ${reportEmailService.MAX_CONTACTS} people. Remove one to add another.`,
          code: 'contact_limit',
        });
      }
    } else {
      auditService.fromReq(req, {
        action: 'report.contact_add',
        resourceId: String(ws._id),
        meta: { email },
      });
    }
  }

  res.json({ schedule: await _scheduleResponse(ws._id) });
});

const removeContact = _handle('Remove report contact', 'Failed to remove the person', async (req, res) => {
  const email = reportEmailService.normalizeEmail(req.params.email);
  if (!email) return res.status(400).json({ error: 'Enter a valid email address.', code: 'invalid_email' });
  const ws = req.workspace;
  const r = await ReportSchedule.updateOne({ workspaceId: ws._id }, { $pull: { contacts: { email } } });
  if (r.modifiedCount) {
    auditService.fromReq(req, {
      action: 'report.contact_remove',
      resourceId: String(ws._id),
      meta: { email },
    });
  }
  res.json({ schedule: await _scheduleResponse(ws._id) });
});

// ─── Delivery actions ────────────────────────────────────────────

async function _deliveryResponse(req, delivery) {
  const live = await ReportSnapshot.findOne({ workspaceId: req.workspace._id, period: delivery.period })
    .select('generatedAt data.commentary')
    .lean();
  return serializeDelivery(delivery, {
    canManage: true,
    liveSnapshotGeneratedAt: live ? live.generatedAt : delivery.snapshotGeneratedAt,
    liveDesignId: await _liveDesignId(req.workspace._id, delivery),
    liveCommentary: await _liveNote(req.workspace._id, delivery.period, live),
  });
}

const approve = _handle('Approve report email', 'Failed to approve the email', async (req, res) => {
  const period = _period(req);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // What the reviewer saw; any difference from what would go out is a 409
  // stale_review, so the approval binds exactly that.
  const delivery = await monthlyReportService.approveDelivery({
    workspaceId: req.workspace._id,
    period,
    snapshotGeneratedAt: body.snapshotGeneratedAt,
    designId: body.designId,
    designVersion: body.designVersion,
    commentary: body.commentary,
    userId: req.user?.userId || null,
    now: clock.now(),
  });
  auditService.fromReq(req, {
    action: 'report.approve',
    resourceId: String(delivery._id),
    meta: { period, designId: delivery.designId ? String(delivery.designId) : null },
  });
  res.json({ delivery: await _deliveryResponse(req, delivery) });
});

const pause = _handle('Pause report email', 'Failed to pause the email', async (req, res) => {
  const period = _period(req);
  const delivery = await monthlyReportService.pauseDelivery({
    workspaceId: req.workspace._id,
    organizationId: req.workspace.organizationId || null,
    period,
    userId: req.user?.userId || null,
    now: clock.now(),
  });
  auditService.fromReq(req, {
    action: 'report.pause',
    resourceId: String(delivery._id),
    meta: { period, from: delivery.pausedFrom },
  });
  res.json({ delivery: await _deliveryResponse(req, delivery) });
});

const resume = _handle('Resume report email', 'Failed to resume the email', async (req, res) => {
  const period = _period(req);
  const delivery = await monthlyReportService.resumeDelivery({ workspaceId: req.workspace._id, period, now: clock.now() });
  auditService.fromReq(req, {
    action: 'report.resume',
    resourceId: String(delivery._id),
    meta: { period, to: delivery.status },
  });
  res.json({ delivery: await _deliveryResponse(req, delivery) });
});

const resend = _handle('Resend report email', 'Failed to send the email again', async (req, res) => {
  const period = _period(req);
  const email = req.body?.email;
  if (typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'Enter a valid email address.', code: 'invalid_email' });
  }
  const { delivery, outcome } = await monthlyReportService.resendRecipient({
    workspaceId: req.workspace._id,
    period,
    email,
    now: clock.now(),
  });
  auditService.fromReq(req, {
    action: 'report.resend',
    resourceId: String(delivery._id),
    meta: { period, email: reportEmailService.normalizeEmail(email), outcome },
  });
  res.json({ delivery: await _deliveryResponse(req, delivery) });
});

// ─── Public unsubscribe (no auth) ────────────────────────────────

const INVALID_LINK = 'This unsubscribe link is not valid.';

async function _tokenTarget(rawToken) {
  const parsed = reportEmailService.verifyUnsubscribeToken(rawToken);
  if (!parsed) return null;
  const workspace = await Workspace.findById(parsed.workspaceId).select('name organizationId').lean();
  if (!workspace) return null;
  return { ...parsed, workspace };
}

const publicUnsubscribeInfo = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const target = await _tokenTarget(req.params.token);
    if (!target) return res.status(404).json({ error: INVALID_LINK });
    const { workspace, email } = target;

    // Neutral until the brand resolves (review R4-9): a failed lookup must not
    // show an agency's client the platform name. The page renders an empty
    // brandName as "this sender" with no logo. A platform org still gets its
    // own productName from a successful lookup.
    let brandName = '';
    let logoUrl = null;
    try {
      // The rules of the public pages: an agency that has no brand of its own
      // yet is called by its name here too, as in its dashboard e-mail.
      const brand = await dashboardView.brandOf(workspace.organizationId || null);
      brandName = brand.name || '';
      logoUrl = brand.logoIconUrl || brand.logoUrl || null;
    } catch (err) {
      console.error('[report-email] brand lookup for unsubscribe failed:', err.message);
    }

    // The name the email used: the newest report's title, else the workspace's.
    let workspaceName = workspace.name || 'Workspace';
    try {
      const latest = await ReportSnapshot.findOne({ workspaceId: workspace._id })
        .sort({ period: -1 })
        .select('data.reportTitle')
        .lean();
      const title = latest?.data?.reportTitle;
      if (typeof title === 'string' && title.trim()) workspaceName = title.trim();
    } catch {
      /* keep the workspace name */
    }

    res.json({
      brandName,
      logoUrl,
      workspaceName,
      maskedEmail: reportEmailService.maskEmail(email),
      unsubscribed: await reportEmailService.isSuppressed(workspace._id, email),
    });
  } catch (error) {
    console.error('Public unsubscribe info error:', error);
    res.status(500).json({ error: 'Failed to load this page' });
  }
};

const publicUnsubscribe = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const target = await _tokenTarget(req.params.token);
    if (!target) return res.status(404).json({ error: INVALID_LINK });
    const { workspace, email } = target;
    // RFC 8058: a mail client's one-click POST carries this form body.
    const oneClick = req.body && req.body['List-Unsubscribe'] === 'One-Click';
    const source = oneClick ? 'one_click' : 'link';
    const created = await reportEmailService.suppress({
      workspaceId: workspace._id,
      organizationId: workspace.organizationId || null,
      email,
      source,
    });
    if (created) {
      auditService.record({
        organizationId: workspace.organizationId || null,
        workspaceId: workspace._id,
        actorEmail: email,
        action: 'report.unsubscribe',
        resourceId: String(workspace._id),
        meta: { source },
        ip: req.ip || null,
      });
    }
    res.json({ unsubscribed: true });
  } catch (error) {
    console.error('Public unsubscribe error:', error);
    res.status(500).json({ error: 'Failed to unsubscribe. Try again in a minute.' });
  }
};

module.exports = {
  getReportEmail,
  updateSettings,
  addContact,
  removeContact,
  approve,
  pause,
  resume,
  resend,
  publicUnsubscribeInfo,
  publicUnsubscribe,
  // crq H4: the report-designs PATCH refuses isDefault true without it.
  emailEligibility,
  MONTHLY_EMAIL_PLAN_TEXT,
  // Exposed for unit tests.
  clock,
  canManageRole,
  serializeSchedule,
  serializeDelivery,
};
