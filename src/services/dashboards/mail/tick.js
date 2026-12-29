/**
 * The hourly run of the dashboard e-mails (index.js, HH:25 UTC). The model is
 * monthlyReportService.
 *
 *   1. tidy    schedules of dashboards that are gone are removed.
 *   2. open    a DashboardMail row for every e-mail whose time has come.
 *   3. work    takes one row after the other, checks it, sends it.
 *
 * At most once per person and period, whatever stops in between:
 *  - the row is unique per dashboard and period;
 *  - one process has the row for LEASE_MS, and only that one can claim people;
 *  - a person is claimed (status 'sending') BEFORE the e-mail goes to the mail
 *    server. If nobody writes down how it ended, it may have arrived: the next
 *    process that takes the row makes it 'uncertain', and it is never sent again.
 *
 * What can still change (the link is off, no paid plan, numbers on their way,
 * a mail server that is down) is tried again every hour for three days after
 * the send time. Then the row ends and says why it was not sent. Turning the
 * e-mail off, or from month to week, ends a waiting row at once (dropWaiting).
 */

const crypto = require('crypto');
const ClientDashboard = require('../../../models/ClientDashboard');
const DashboardMail = require('../../../models/DashboardMail');
const DashboardSchedule = require('../../../models/DashboardSchedule');
const auditService = require('../../auditService');
const reportEmailService = require('../../reportEmailService');
const limits = require('../limits');
const timing = require('./timing');
const mail = require('./compose');

const LEASE_MS = 15 * 60 * 1000;
// Shorter than an hour, so the next run finds the row again.
const RETRY_MS = 50 * 60 * 1000;
const MAX_ATTEMPTS = 3;
// Runs that wait for numbers that are on their way. After that it goes out without them.
const MAX_WAITS = 3;
const KEEP_MS = 400 * timing.DAY_MS;
const AT_ONCE = 4;
const PER_RUN = 2000;
const PAGE = 500;
// For one organization and day (UTC). Far more than an agency needs, and an end
// for somebody who makes one dashboard after the other to write to strangers.
const PER_DAY = 2000;

// Google often needs some seconds more than one call waits.
const PAUSES_MS = [5000, 15000];

// A seam for tests.
const deps = { pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

const isDuplicate = (err) => Boolean(err) && err.code === 11000;

/**
 * True when the connection broke after it was made and nobody answered: the
 * e-mail may have been taken. A refusal (responseCode) and a connection that
 * never opened are sure: nothing was sent.
 */
function mayHaveArrived(err) {
  if (!err || err.responseCode || err.syscall === 'connect') return false;
  if (/connection timeout|greeting never received|ECONNREFUSED|ENOTFOUND/i.test(String(err.message))) return false;
  return ['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNRESET', 'EPIPE'].includes(err.code);
}

// ─── 1. Tidy ────────────────────────────────────────────────────

/** A deleted dashboard can come back for a day. After that the database removes it, and this its schedule. */
async function removeGone() {
  const [a, b] = await Promise.all([DashboardSchedule.distinct('dashboardId'), DashboardMail.distinct('dashboardId')]);
  const ids = [...new Map([...a, ...b].map((id) => [String(id), id])).values()];
  if (!ids.length) return 0;
  const there = new Set((await ClientDashboard.find({ _id: { $in: ids } }).select('_id').lean()).map((d) => String(d._id)));
  const gone = ids.filter((id) => !there.has(String(id)));
  if (!gone.length) return 0;
  await DashboardSchedule.deleteMany({ dashboardId: { $in: gone } });
  await DashboardMail.deleteMany({ dashboardId: { $in: gone } });
  return gone.length;
}

// ─── 2. Open ────────────────────────────────────────────────────

async function openRow(schedule, due) {
  try {
    await DashboardMail.create({
      dashboardId: schedule.dashboardId,
      workspaceId: schedule.workspaceId,
      organizationId: schedule.organizationId,
      period: due.period,
      every: schedule.every,
      sendAt: due.sendAt,
      nextTryAt: due.sendAt,
      expiresAt: new Date(due.sendAt.getTime() + KEEP_MS),
      ...(due.late ? { status: 'skipped', reason: 'too_late' } : {}),
    });
    return 1;
  } catch (err) {
    if (isDuplicate(err)) return 0; // another process was faster
    throw err;
  }
}

/** One broken schedule must not keep the others from their e-mail. */
async function openDue(now, result) {
  let after = null;
  for (;;) {
    const page = await DashboardSchedule.find({ on: true, ...(after ? { _id: { $gt: after } } : {}) }).sort({ _id: 1 }).limit(PAGE).lean();
    if (!page.length) return;
    after = page[page.length - 1]._id;
    const due = page.map((schedule) => ({ schedule, slot: timing.dueSlot(schedule, now) })).filter((x) => x.slot);
    const known = new Set((await DashboardMail.find({
      dashboardId: { $in: due.map((x) => x.schedule.dashboardId) },
      period: { $in: [...new Set(due.map((x) => x.slot.period))] },
    }).select('dashboardId period').lean()).map((r) => `${r.dashboardId} ${r.period}`));
    for (const { schedule, slot } of due) {
      if (known.has(`${schedule.dashboardId} ${slot.period}`)) continue;
      try {
        result.opened += await openRow(schedule, slot);
      } catch (err) {
        result.errors += 1;
        console.error(`[dashboard-mail] dashboard ${schedule.dashboardId}, ${slot.period} not opened:`, err.message);
      }
    }
  }
}

// ─── 3. Work ────────────────────────────────────────────────────

/** Takes one row for this process. Without `which`: the next one that is due, or one whose process stopped. */
function take(now, which = { $or: [{ status: 'waiting', nextTryAt: { $lte: now } }, { status: 'sending', leaseUntil: { $lt: now } }] }) {
  return DashboardMail.findOneAndUpdate(
    which,
    { $set: { status: 'sending', leaseUntil: new Date(now.getTime() + LEASE_MS), leaseOwner: crypto.randomUUID() } },
    { sort: { nextTryAt: 1 }, new: true }
  ).lean();
}

/** Only the process that has the row may write to it. */
const mine = (row) => ({ _id: row._id, status: 'sending', leaseOwner: row.leaseOwner });

function close(row, set) {
  return DashboardMail.updateOne(mine(row), { $set: { leaseUntil: null, leaseOwner: null, ...set } });
}

/** Who was claimed and has no answer written down: their process stopped in the middle. They may have it. */
function closeStopped(row) {
  return DashboardMail.findOneAndUpdate(
    mine(row),
    { $set: { 'recipients.$[r].status': 'uncertain', 'recipients.$[r].note': 'Our server stopped in the middle.' } },
    { arrayFilters: [{ 'r.status': 'sending' }], new: true }
  ).lean();
}

/** Ends the row with what happened to its people. `reason`: why it stops now. */
async function finish(row, reason = null) {
  const now = await closeStopped(row);
  if (!now) return null; // another process has it
  const count = (status) => now.recipients.filter((r) => r.status === status).length;
  const sent = count('sent');
  const lost = now.recipients.length - sent - count('skipped');
  const broke = reason === 'failed' || count('uncertain') > 0 || (lost > 0 && !reason);
  const status = sent ? (lost ? 'partly' : 'sent') : broke ? 'failed' : 'skipped';
  const unsubscribed = now.recipients.length > 0 && now.recipients.every((r) => r.note === 'unsubscribed');
  await close(row, {
    status,
    reason: status === 'sent' ? null : reason || (broke || lost ? 'failed' : unsubscribed ? 'all_unsubscribed' : 'no_people'),
    ...(sent ? { sentAt: new Date(Math.max(...now.recipients.filter((r) => r.sentAt).map((r) => new Date(r.sentAt).getTime()))) } : {}),
  });
  return { status, sent };
}

/** Tries the row again in the next run, or ends it when three days are over. */
async function later(row, reason, clock, extra = {}) {
  const at = new Date(clock().getTime() + RETRY_MS);
  if (timing.isTooLate(row.sendAt, at)) return finish(row, reason);
  await close(row, { status: 'waiting', reason, nextTryAt: at, ...extra });
  return { status: 'waiting' };
}

/** The e-mail was turned off or got another rhythm: one that is still waiting does not go out later. */
async function dropWaiting(dashboardId, reason, now) {
  for (;;) {
    const row = await take(now, { dashboardId, status: 'waiting' });
    if (!row) return;
    await finish(row, reason);
  }
}

/** The people of the schedule at the first try. Later ones wait for the next e-mail. */
async function withPeople(row, schedule) {
  if (row.recipients.length) return row;
  const recipients = schedule.people.map((p) => ({ email: p.email, name: p.name || '', status: 'pending' }));
  return DashboardMail.findOneAndUpdate({ ...mine(row), recipients: { $size: 0 } }, { $set: { recipients } }, { new: true }).lean();
}

const setPerson = (row, email, from, set) => DashboardMail.updateOne(
  { _id: row._id, recipients: { $elemMatch: { email, status: { $in: from } } } },
  { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`recipients.$.${k}`, v])) }
);

async function skip(row, email, why) {
  await setPerson(row, email, ['pending', 'failed'], { status: 'skipped', note: why });
  return 'skipped';
}

/** One person: 'sent' | 'failed' | 'uncertain' | 'skipped', 'full' over the limit of a day, or null when somebody else has them. */
async function sendTo(row, person, content, workspace, clock) {
  const { email } = person;
  if (await reportEmailService.isSuppressed(workspace._id, email)) return skip(row, email, 'unsubscribed');
  if (!(await DashboardSchedule.exists({ dashboardId: row.dashboardId, on: true, 'people.email': email }))) return skip(row, email, 'removed');
  const now = clock();
  if ((await limits.add(['mail', workspace.organizationId], timing.DAY_MS, { now: now.getTime() })).n > PER_DAY) return 'full';
  const claim = await DashboardMail.updateOne(
    { ...mine(row), recipients: { $elemMatch: { email, status: { $in: ['pending', 'failed'] }, attempts: { $lt: MAX_ATTEMPTS } } } },
    {
      $set: { 'recipients.$.status': 'sending', 'recipients.$.claimedAt': now, leaseUntil: new Date(now.getTime() + LEASE_MS) },
      $inc: { 'recipients.$.attempts': 1 },
    }
  );
  if (claim.modifiedCount !== 1) return null;

  let set;
  try {
    const info = await mail.deliver({ content, workspace, to: email });
    set = { status: 'sent', sentAt: clock(), messageId: (info && info.messageId) || null, note: null };
  } catch (err) {
    console.error(`[dashboard-mail] email to ${reportEmailService.maskEmail(email)} failed:`, err.message);
    set = mayHaveArrived(err)
      ? { status: 'uncertain', note: 'The mail server did not answer.' }
      : { status: 'failed', note: 'The mail server did not take it.' };
  }
  // Also from 'uncertain': a slow process that is still alive knows better.
  await setPerson(row, email, ['sending', 'uncertain'], set);
  return set.status;
}

/** The content, asked for again while a source is still at work. */
async function contentFor(around, row) {
  let content = await mail.compose(around, row);
  for (const ms of PAUSES_MS) {
    if (!content.incomplete) break;
    await deps.pause(ms);
    content = await mail.compose(around, row);
  }
  return content;
}

/**
 * What stops it now, asked again before each person: reading the numbers and a
 * slow mail server take minutes. 'changed': a new address or a new version of
 * the page. The e-mail is made again in the next run.
 */
async function stopNow({ dashboard, link }) {
  const now = await ClientDashboard.findById(dashboard._id).lean();
  if (!now) return 'deleted';
  const around = await mail.surroundings(now);
  const [stop] = mail.blockers(around);
  if (stop) return stop;
  return String(around.link._id) === String(link._id) && +now.publishedAt === +dashboard.publishedAt ? null : 'changed';
}

/** One e-mail of one dashboard, from the checks to the last person. */
async function work(taken, clock, result) {
  let row = taken;
  const { length } = row.recipients.filter((r) => r.status === 'sending');
  if (length) {
    result.closed += length;
    row = await closeStopped(row);
    if (!row) return null;
  }
  const [dashboard, schedule] = await Promise.all([
    ClientDashboard.findById(row.dashboardId).lean(),
    DashboardSchedule.findOne({ dashboardId: row.dashboardId }).lean(),
  ]);
  if (!dashboard || !schedule || !schedule.on) return finish(row, 'off');
  if (timing.isTooLate(row.sendAt, clock())) return finish(row, row.reason || 'too_late');

  const around = await mail.surroundings(dashboard);
  const [stop] = mail.blockers(around);
  if (stop) return later(row, stop, clock);
  if (!schedule.people.length && !row.recipients.length) return finish(row, 'no_people');

  row = await withPeople(row, schedule);
  if (!row) return null;
  const open = row.recipients.filter((r) => r.status === 'pending' || (r.status === 'failed' && r.attempts < MAX_ATTEMPTS));
  // Before the numbers are asked for: is there still somebody?
  const stopped = await reportEmailService.suppressedSet(row.workspaceId, open.map((r) => r.email));
  for (const r of open.filter((x) => stopped.has(x.email))) await skip(row, r.email, 'unsubscribed');
  if (stopped.size === open.length) return finish(row);

  const content = await contentFor(around, row);
  if (!content.url) return later(row, 'link_off', clock);
  // Nobody has it yet, and more numbers may come: wait a little.
  const first = !row.recipients.some((r) => ['sent', 'sending', 'uncertain'].includes(r.status));
  if (content.incomplete && first && (!content.count || row.waits < MAX_WAITS)) {
    return later(row, 'no_data', clock, { waits: row.waits + 1 });
  }
  if (!content.count) return finish(row, 'no_data');

  let again = false;
  for (const person of open.filter((x) => !stopped.has(x.email))) {
    const halt = await stopNow(around);
    if (halt) return later(row, halt === 'changed' ? null : halt, clock);
    const how = await sendTo(row, person, content, around.workspace, clock);
    if (how === 'full') return later(row, 'day_limit', clock);
    if (how) result[how] += 1;
    if (how === 'failed' && person.attempts + 1 < MAX_ATTEMPTS) again = true;
  }
  const end = again ? await later(row, 'failed', clock) : await finish(row);
  if (end && end.sent) note(row, around, end);
  return end;
}

/** A line in the history of the organization: what went out, never to whom. */
function note(row, { workspace, dashboard }, { status, sent }) {
  Promise.resolve(auditService.record({
    organizationId: workspace.organizationId,
    userId: null,
    action: 'dashboard.mail_sent',
    resource: 'dashboard',
    resourceId: String(dashboard._id),
    meta: { name: dashboard.name, period: row.period, status, people: sent },
  })).catch(() => {});
}

/** One run. Never throws: { opened, sent, failed, uncertain, skipped, closed, gone, errors }. */
async function tick({ now = new Date() } = {}) {
  const started = Date.now();
  const clock = () => new Date(now.getTime() + (Date.now() - started));
  const result = { opened: 0, sent: 0, failed: 0, uncertain: 0, skipped: 0, closed: 0, gone: 0, errors: 0 };
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (err) {
      result.errors += 1;
      console.error(`[dashboard-mail] ${name} failed:`, err.message);
    }
  };
  await step('removing what is gone', async () => { result.gone = await removeGone(); });
  await step('opening', () => openDue(now, result));

  let taken = 0;
  const worker = async () => {
    for (; taken < PER_RUN; taken += 1) {
      const row = await take(clock());
      if (!row) return;
      try {
        await work(row, clock, result);
      } catch (err) {
        result.errors += 1;
        console.error(`[dashboard-mail] dashboard ${row.dashboardId}, ${row.period} failed:`, err.message);
        await later(row, 'failed', clock);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, () => step('sending', worker)));
  return result;
}

module.exports = { tick, dropWaiting, mayHaveArrived, LEASE_MS, MAX_ATTEMPTS, MAX_WAITS, PER_DAY, _deps: deps };
