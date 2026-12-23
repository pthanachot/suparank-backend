/**
 * What happens around a lead, and who hears about it (aud/SPEC.md D10, D18).
 *
 *                     in the app            email                 webhook
 *   lead created      form: managers        only when waiting     form: lead.created
 *   audit done        agency run: its user  visitor run: managers report.ready
 *                                           form lead: prospect
 *   audit failed      agency run: its user  visitor run: managers -
 *   report viewed     when the lead is hot  -                     report.viewed
 *   booking clicked   first click: managers first click: managers booking.clicked
 *   converted         -                     -                     lead.converted
 *   report removed    managers              -                     -
 *   report email lost managers              -                     -
 *
 * "Managers" = the owner and the full-access admins. The team's emails are
 * capped per day in emails.js. The prospect gets one email per lead.
 *
 * This module also writes the lead's timeline (`events`, 50 at most) and its
 * signals (reportViews, firstViewedAt, lastViewedAt, bookingClickedAt).
 *
 * Fire and forget: every function returns a promise that never rejects, so a
 * caller does not wait and does not catch. What a crash can lose (the side
 * effects of a finished audit, a failed email, a webhook retry) is picked up
 * by sweep(), once a minute.
 */

const Organization = require('../../models/Organization');
const OrgMember = require('../../models/OrgMember');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const VisibilityAuditPage = require('../../models/VisibilityAuditPage');
const notificationService = require('../notificationService');
const publicToolsService = require('../publicToolsService');
const emails = require('./emails');
const webhooks = require('./webhooks');
const { factsOf } = require('./facts');

const MINUTE = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE;
const MAX_EVENTS = 50;
// A reload, or a second person in the same meeting, is not a second visit.
const VISIT_GAP_MS = 30 * MINUTE;
const HOT_VIEWS = 2;
const HOT_WINDOW_MS = 7 * DAY_MS;
// sweep(): how long the normal path gets, and how far back it looks.
const SWEEP_AFTER_MS = 2 * MINUTE;
const EMAIL_RETRY_MS = 10 * MINUTE;
// No mail server takes this long: the process that was sending is gone.
const EMAIL_STUCK_MS = 15 * MINUTE;
const SWEEP_WINDOW_MS = 2 * DAY_MS;
const SWEEP_LIMIT = 50;
// Links of these organizations answer 404 (D11), so nobody gets one.
const BLOCKED_LIFECYCLE = new Set(['suspending', 'suspended', 'purging', 'restoring']);

let clock = () => new Date();

/** Run one handler: errors are logged, never thrown to the caller. */
function quietly(label, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => undefined, (err) => {
      console.error(`[visibility-audit] ${label} failed:`, err.message);
    });
}

/** Run every side effect, even when one of them fails. */
async function all(label, tasks) {
  const results = await Promise.allSettled(tasks.filter(Boolean).map((task) => Promise.resolve().then(task)));
  for (const r of results) {
    if (r.status === 'rejected') console.error(`[visibility-audit] ${label} failed:`, r.reason && r.reason.message);
  }
}

// ─── The lead ───────────────────────────────────────────────────

const pushOf = (event) => ({ events: { $each: [event], $slice: -MAX_EVENTS } });

function eventOf(type, { auditId = null, userId = null, data } = {}, at = clock()) {
  return { type, at, auditId, userId, ...(data === undefined ? {} : { data }) };
}

/**
 * Add one line to the lead's timeline. `once`: 'lead' = one of this type per
 * lead, 'audit' = one per lead and audit. Answers true when it was added.
 */
async function pushEvent(leadId, type, { auditId = null, userId = null, data, once = null } = {}) {
  const filter = { _id: leadId };
  if (once === 'lead') filter['events.type'] = { $ne: type };
  if (once === 'audit') filter.events = { $not: { $elemMatch: { type, auditId } } };
  const r = await VisibilityAuditLead.updateOne(filter, { $push: pushOf(eventOf(type, { auditId, userId, data })) });
  return r.modifiedCount === 1;
}

/** The current lead, its organization and its page, or null when it is gone. */
async function contextOf(leadId) {
  const lead = await VisibilityAuditLead.findById(leadId).lean();
  if (!lead) return null;
  const [org, page] = await Promise.all([
    Organization.findById(lead.organizationId).select('name ownerId lifecycleStatus').lean(),
    VisibilityAuditPage.findOne({ organizationId: lead.organizationId }).lean(),
  ]);
  return { lead, page, org: org && !BLOCKED_LIFECYCLE.has(org.lifecycleStatus) ? org : null };
}

// ─── In the app ─────────────────────────────────────────────────

async function managerIds(org) {
  const admins = await OrgMember.find({
    organizationId: org._id,
    role: 'admin',
    status: 'active',
    locked: { $ne: true },
    accessScope: { $ne: 'assigned' },
  }).select('userId').lean();
  return [...new Set([org.ownerId, ...admins.map((a) => a.userId)].filter(Boolean).map(String))];
}

async function notify(ctx, userIds, { type, title, body }) {
  const number = await emails.workspaceNumberFor(ctx.org._id);
  const link = number ? `/workspace/${number}/ai-audits?lead=${ctx.lead._id}` : '/workspace';
  await Promise.all(userIds.map((userId) => notificationService.emit({ userId, type, title, body, link })));
}

const notifyManagers = async (ctx, note) => notify(ctx, await managerIds(ctx.org), note);

const jobOf = (lead) => `${lead.service}${lead.area ? ` in ${lead.area}` : ''}`;

function resultLine(facts) {
  if (facts.named == null || facts.measured == null) return 'The report is ready.';
  const own = `Named in ${facts.named} of ${facts.measured} AI answers.`;
  return facts.topRival && facts.topRivalNamed != null
    ? `${own} Top rival: ${facts.topRival}, named in ${facts.topRivalNamed}.`
    : own;
}

// ─── Handlers ───────────────────────────────────────────────────

const idOf = (doc) => (doc && doc._id) || doc;

/** A lead was saved: a form was sent, or the agency added the business. */
function onLeadCreated(lead) {
  return quietly('lead created', async () => {
    const ctx = await contextOf(idOf(lead));
    if (!ctx) return;
    const { org } = ctx;
    const fromForm = ctx.lead.source === 'form';
    await pushEvent(ctx.lead._id, fromForm ? 'submitted' : 'added', { userId: ctx.lead.createdBy || null, once: 'lead' });
    if (ctx.lead.waiting) await pushEvent(ctx.lead._id, 'waiting', { data: { reason: ctx.lead.waitingReason }, once: 'lead' });
    // The agency knows about the leads it adds itself (D18).
    if (!org || !fromForm) return;
    await all('lead created', [
      () => notifyManagers(ctx, {
        type: 'audit.lead_new',
        title: `New audit lead: ${ctx.lead.host}`,
        body: ctx.lead.waiting ? `${jobOf(ctx.lead)}. Waiting: open the lead and run the audit.` : `${jobOf(ctx.lead)}. The audit is running now.`,
      }),
      () => webhooks.enqueue({ orgId: org._id, event: 'lead.created', lead: ctx.lead }),
      ctx.lead.waiting && (() => emails.sendAgencyEmail({ kind: 'waiting', lead: ctx.lead, org, page: ctx.page })),
    ]);
  });
}

/** The visitor was promised an email that will not come. Only the agency can help now. */
const tellNotMailed = (ctx, reason) => notifyManagers(ctx, {
  type: 'audit.report_ready',
  title: `${ctx.lead.host} did not get its report by email`,
  body: `${reason} Open the lead, copy the report link and send it yourself.`,
});

async function mailProspect(ctx, audit) {
  const outcome = await emails.sendReportReady({ audit, lead: ctx.lead, org: ctx.org, page: ctx.page, now: clock() });
  if (outcome === 'sent') await pushEvent(ctx.lead._id, 'emailed', { auditId: audit._id, once: 'audit' });
  if (outcome === 'lost') await tellNotMailed(ctx, 'We could not deliver it.');
  // Once a day: over the cap there can be many.
  if (outcome === 'capped' && (await publicToolsService.consumeRateLimit(`org:${ctx.org._id}`, 'visibility-audit-capped-note', 1)).allowed) {
    await tellNotMailed(ctx, 'Your page reached its limit of report emails for today, so other new leads get none either.');
  }
}

/** The first caller for a finished audit gets it, everyone else gets null. */
function claimFinished(auditId, status) {
  return VisibilityAudit.findOneAndUpdate(
    { _id: auditId, status, notifiedAt: null },
    { $set: { notifiedAt: clock() } },
    { new: true }
  ).lean();
}

/** The report is ready, also when a finished result was reused (D9). */
function onDone(audit) {
  return quietly('audit done', async () => {
    const done = await claimFinished(idOf(audit), 'done');
    if (!done) return;
    const ctx = await contextOf(done.leadId);
    if (!ctx) return;
    const { org, lead, page } = ctx;
    await pushEvent(lead._id, 'report_ready', { auditId: done._id, once: 'audit' });
    if (!org) return;
    const facts = factsOf(done);
    await all('audit done', [
      done.userId && (() => notify(ctx, [done.userId], {
        type: 'audit.report_ready',
        title: `The audit of ${lead.host} is ready`,
        body: resultLine(facts),
      })),
      !done.userId && lead.source === 'form' && (() => emails.sendAgencyEmail({ kind: 'ready', lead, audit: done, org, page })),
      () => webhooks.enqueue({ orgId: org._id, event: 'report.ready', lead, audit: done }),
      () => mailProspect(ctx, done),
    ]);
  });
}

/** No report came out of it. The allowance is given back by the caller. */
function onFailed(audit) {
  return quietly('audit failed', async () => {
    const failed = await claimFinished(idOf(audit), 'failed');
    if (!failed) return;
    const ctx = await contextOf(failed.leadId);
    if (!ctx) return;
    const { org, lead, page } = ctx;
    await pushEvent(lead._id, 'failed', { auditId: failed._id, once: 'audit' });
    if (!org) return;
    if (failed.userId) {
      await notify(ctx, [failed.userId], {
        type: 'audit.report_ready',
        title: `The audit of ${lead.host} did not finish`,
        body: 'It does not count against your plan. Open the lead and run it again.',
      });
    } else if (lead.source === 'form') {
      await emails.sendAgencyEmail({ kind: 'failed', lead, audit: failed, org, page });
    }
  });
}

/** The prospect opened the report. Visits less than 30 minutes apart are one. */
function onReportViewed(audit, lead) {
  return quietly('report viewed', async () => {
    const now = clock();
    const updated = await VisibilityAuditLead.findOneAndUpdate(
      {
        _id: idOf(lead),
        $or: [{ lastViewedAt: null }, { lastViewedAt: { $lte: new Date(now.getTime() - VISIT_GAP_MS) } }],
      },
      {
        $inc: { reportViews: 1 },
        $set: { lastViewedAt: now },
        $push: pushOf(eventOf('report_viewed', { auditId: audit._id }, now)),
      },
      { new: true }
    ).lean();
    if (!updated) return;
    if (!updated.firstViewedAt) {
      await VisibilityAuditLead.updateOne({ _id: updated._id, firstViewedAt: null }, { $set: { firstViewedAt: now } });
    }
    const ctx = await contextOf(updated._id);
    if (!ctx || !ctx.org) return;
    const since = now.getTime() - HOT_WINDOW_MS;
    const visits = updated.events.filter((e) => e.type === 'report_viewed' && new Date(e.at).getTime() > since).length;
    await all('report viewed', [
      () => webhooks.enqueue({ orgId: ctx.org._id, event: 'report.viewed', lead: ctx.lead, audit }),
      // Exactly the visit that makes it hot. After a booking click it is hot
      // already.
      visits === HOT_VIEWS && !updated.bookingClickedAt && (() => notifyManagers(ctx, {
        type: 'audit.lead_hot',
        title: `${updated.host} opened the report again`,
        body: `${resultLine(factsOf(audit))} Now is a good time to call.`,
      })),
    ]);
  });
}

/** The prospect opened the full answers: a line in the timeline only. */
function onAnswersOpened(audit, lead) {
  return quietly('answers opened', () => pushEvent(idOf(lead), 'answers_opened', { auditId: audit._id, once: 'audit' }));
}

/** The prospect clicked the booking button. The first click makes it hot. */
function onBookingClicked(audit, lead) {
  return quietly('booking clicked', async () => {
    const now = clock();
    const first = await VisibilityAuditLead.findOneAndUpdate(
      { _id: idOf(lead), bookingClickedAt: null },
      { $set: { bookingClickedAt: now }, $push: pushOf(eventOf('booking_clicked', { auditId: audit._id }, now)) },
      { new: true }
    ).lean();
    const ctx = await contextOf(idOf(lead));
    if (!ctx || !ctx.org) return;
    await all('booking clicked', [
      () => webhooks.enqueue({ orgId: ctx.org._id, event: 'booking.clicked', lead: ctx.lead, audit }),
      first && (() => notifyManagers(ctx, {
        type: 'audit.lead_hot',
        title: `${ctx.lead.host} wants to book a call`,
        body: `They clicked the booking button on the report. ${resultLine(factsOf(audit))}`,
      })),
      first && (() => emails.sendAgencyEmail({ kind: 'booking', lead: ctx.lead, audit, org: ctx.org, page: ctx.page })),
    ]);
  });
}

/** The lead became a client workspace. */
function onConverted(lead, workspace) {
  return quietly('lead converted', async () => {
    const ctx = await contextOf(idOf(lead));
    if (!ctx) return;
    await pushEvent(ctx.lead._id, 'converted', {
      userId: ctx.lead.convertedBy || null,
      data: workspace ? { workspaceNumber: workspace.workspaceNumber, workspaceName: workspace.name } : undefined,
      once: 'lead',
    });
    if (!ctx.org) return;
    const audit = await VisibilityAudit.findOne({ leadId: ctx.lead._id, status: 'done' }).sort({ createdAt: -1 }).lean();
    await webhooks.enqueue({ orgId: ctx.org._id, event: 'lead.converted', lead: ctx.lead, audit });
  });
}

/** The prospect used "Remove this report" on an outbound report (D13). */
function onRemoved(audit, lead) {
  return quietly('report removed', async () => {
    const added = await pushEvent(idOf(lead), 'removed_by_prospect', { auditId: audit._id, once: 'lead' });
    const ctx = added ? await contextOf(idOf(lead)) : null;
    if (!ctx || !ctx.org) return;
    await notifyManagers(ctx, {
      type: 'audit.report_ready',
      title: `${ctx.lead.host} removed its report`,
      body: 'The link is off now. Please do not contact this business. It cannot be audited again.',
    });
  });
}

// ─── Every minute ───────────────────────────────────────────────

/** Bounds for the { status, priority, runAt } index. */
const recent = (now) => ({ priority: { $in: [0, 1, 2] }, runAt: { $gte: new Date(now.getTime() - SWEEP_WINDOW_MS) } });

/** Finished audits whose side effects never started (a crash or a deploy). */
async function sweepFinished(now) {
  const rows = await VisibilityAudit.find({
    status: { $in: ['done', 'failed'] },
    ...recent(now),
    notifiedAt: null,
    finishedAt: { $lte: new Date(now.getTime() - SWEEP_AFTER_MS) },
  }).select('status').limit(SWEEP_LIMIT).lean();
  for (const a of rows) await (a.status === 'done' ? onDone(a) : onFailed(a));
}

/**
 * Prospect emails whose sender died in the middle (a deploy). Nobody knows if
 * the mail server had it already: a second copy is better than none, because
 * a page can show the report by email only. The tries stay counted, so this
 * ends after MAX_ATTEMPTS.
 */
async function freeStuckEmails(now) {
  const rows = await VisibilityAudit.find({
    status: 'done',
    ...recent(now),
    source: 'form',
    'prospectEmail.state': 'sending',
    'prospectEmail.at': { $lte: new Date(now.getTime() - EMAIL_STUCK_MS) },
  }).select('leadId prospectEmail').limit(SWEEP_LIMIT).lean();
  for (const audit of rows) {
    const { at, attempts } = audit.prospectEmail;
    const r = await VisibilityAudit.updateOne(
      { _id: audit._id, 'prospectEmail.state': 'sending', 'prospectEmail.at': at },
      { $set: { 'prospectEmail.state': 'failed' } }
    );
    if (r.modifiedCount !== 1 || attempts < emails.MAX_ATTEMPTS) continue;
    const ctx = await contextOf(audit.leadId);
    if (ctx && ctx.org) await tellNotMailed(ctx, 'We could not deliver it.');
  }
}

/** Prospect emails that failed, wait for room under the daily cap, or never started. */
async function sweepEmails(now) {
  const rows = await VisibilityAudit.find({
    status: 'done',
    ...recent(now),
    source: 'form',
    notifiedAt: { $lte: new Date(now.getTime() - SWEEP_AFTER_MS) },
    'prospectEmail.state': { $in: ['none', 'failed'] },
    'prospectEmail.attempts': { $lt: emails.MAX_ATTEMPTS },
    $or: [{ 'prospectEmail.at': null }, { 'prospectEmail.at': { $lte: new Date(now.getTime() - EMAIL_RETRY_MS) } }],
  }).limit(SWEEP_LIMIT).lean();
  for (const audit of rows) {
    const ctx = await contextOf(audit.leadId);
    if (ctx && ctx.org) await mailProspect(ctx, audit);
  }
}

let sweeping = null;

/** The minute job: lost side effects, email retries, then the webhook queue. */
function sweep() {
  if (!sweeping) {
    const now = clock();
    sweeping = (async () => {
      await quietly('sweep of finished audits', () => sweepFinished(now));
      await quietly('sweep of stuck report emails', () => freeStuckEmails(now));
      await quietly('sweep of report emails', () => sweepEmails(now));
      await quietly('sweep of webhooks', () => webhooks.drain());
    })().finally(() => { sweeping = null; });
  }
  return sweeping;
}

module.exports = {
  onLeadCreated,
  onDone,
  onFailed,
  onReportViewed,
  onAnswersOpened,
  onBookingClicked,
  onConverted,
  onRemoved,
  pushEvent,
  sweep,
  VISIT_GAP_MS,
  HOT_VIEWS,
  HOT_WINDOW_MS,
  __setClock(fn) { clock = fn || (() => new Date()); },
};
