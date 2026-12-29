/**
 * What the agency sees and changes about the e-mail of a dashboard: when it
 * goes out, who gets it, what the last ones did, a preview and a test.
 *
 * Every call takes the workspace of the request, as services/dashboards/
 * service.js does. Each change answers with the whole state again, so the
 * screen never has to put pieces together.
 */

const DashboardMail = require('../../../models/DashboardMail');
const DashboardSchedule = require('../../../models/DashboardSchedule');
const User = require('../../../models/User');
const reportEmailService = require('../../reportEmailService');
const service = require('../service');
const docs = require('../doc');
const limits = require('../limits');
const timing = require('./timing');
const mail = require('./compose');
const { dropWaiting } = require('./tick');

const MAX_PEOPLE = 10;
const NAME_MAX = 80;
const TESTS_PER_HOUR = 5;
const HISTORY = 12;

const { fail } = service;
const iso = (d) => (d ? new Date(d).toISOString() : null);

const said = (code) => ({ code, text: mail.REASONS[code] });

// ─── State ──────────────────────────────────────────────────────

function historyRow(row) {
  const waiting = row.status === 'waiting' || row.status === 'sending';
  return {
    period: row.period,
    label: timing.periodLabel(row.period),
    every: row.every,
    status: row.status,
    reason: row.reason ? said(row.reason) : null,
    sendAt: iso(row.sendAt),
    sentAt: iso(row.sentAt),
    // While it waits: it is tried again until then.
    triesUntil: waiting ? iso(new Date(row.sendAt).getTime() + timing.CATCH_UP_MS) : null,
    people: row.recipients.map((r) => ({ email: r.email, name: r.name || '', status: r.status, note: r.note || null, sentAt: iso(r.sentAt) })),
  };
}

async function stateOf(dashboard, now) {
  const [row, sent, around] = await Promise.all([
    DashboardSchedule.findOne({ dashboardId: dashboard._id }).lean(),
    DashboardMail.find({ dashboardId: dashboard._id }).sort({ sendAt: -1, _id: -1 }).limit(HISTORY).lean(),
    mail.surroundings(dashboard),
  ]);
  const schedule = { ...timing.DEFAULTS, people: [], version: 0, ...(row || {}) };
  const stopped = await reportEmailService.suppressedSet(dashboard.workspaceId, schedule.people.map((p) => p.email));
  const people = schedule.people.map((p) => ({ id: String(p._id), email: p.email, name: p.name || '', addedAt: iso(p.addedAt), unsubscribed: stopped.has(p.email) }));
  const next = timing.nextSlot(schedule, now, new Set(sent.map((r) => r.period)));
  const nobody = !people.length ? ['no_people'] : people.every((p) => p.unsubscribed) ? ['all_unsubscribed'] : [];
  return {
    on: schedule.on,
    every: schedule.every,
    day: schedule.day,
    weekday: schedule.weekday,
    hourUtc: schedule.hourUtc,
    version: schedule.version,
    people,
    maxPeople: MAX_PEOPLE,
    next: next ? { period: next.period, label: timing.periodLabel(next.period), sendAt: iso(next.sendAt) } : null,
    // Why it would not go out now. Shown while it is off too, so the agency can repair it first.
    blocked: [...mail.blockers(around), ...nobody].map(said),
    history: sent.map(historyRow),
  };
}

async function read(workspace, dashboardId, now) {
  return stateOf(await service.mustLoad(workspace, dashboardId), now);
}

// ─── Changes ────────────────────────────────────────────────────

/** The row, made with the defaults (off) when there is none. */
async function ensureRow(dashboard) {
  const make = () => DashboardSchedule.findOneAndUpdate(
    { dashboardId: dashboard._id },
    { $setOnInsert: { workspaceId: dashboard.workspaceId, organizationId: dashboard.organizationId || null } },
    { upsert: true, new: true }
  ).lean();
  try {
    return await make();
  } catch (err) {
    if (err.code !== 11000) throw err; // two first ones at once
    return make();
  }
}

/** body: { version, on, every, day, weekday, hourUtc }. What is left out stays. */
async function save(workspace, dashboardId, body, userId, now) {
  const dashboard = await service.mustLoad(workspace, dashboardId);
  if (!Number.isInteger(body.version)) throw fail(400, 'version_missing', 'The version of these settings is missing.');
  if (body.on !== undefined && typeof body.on !== 'boolean') throw fail(400, 'invalid_schedule', 'Choose on or off.');
  const before = await ensureRow(dashboard);
  const after = timing.readTiming(body, before);
  if (!after) throw fail(400, 'invalid_schedule', `Choose a day from ${timing.DAY_MIN} to ${timing.DAY_MAX}, a weekday and a full hour.`);
  const on = body.on === undefined ? before.on : body.on;
  // From this moment on. A time that has already passed waits for the next one.
  const starts = on && (!before.on || timing.movesTime(before, after));
  // `after` is made from `before`, so it must be the version that is replaced.
  const saved = before.version === body.version && await DashboardSchedule.findOneAndUpdate(
    { dashboardId: dashboard._id, version: body.version },
    { $set: { ...after, on, updatedBy: userId, ...(starts ? { activeFrom: now } : {}) }, $inc: { version: 1 } },
    { new: true }
  ).lean();
  // One that still waits (a link that is off, late numbers) must not go out after it was turned off and on again.
  if (saved && before.on && !on) await dropWaiting(dashboard._id, 'off', now);
  else if (saved && before.every !== after.every) await dropWaiting(dashboard._id, 'changed', now);
  const state = await stateOf(dashboard, now);
  if (!saved) throw fail(409, 'version_conflict', 'These settings were changed in another window.', { current: state });
  return { state, changed: { on, every: after.every } };
}

/** body: { email, name, consent: true } */
async function addPerson(workspace, dashboardId, body, userId, now) {
  const dashboard = await service.mustLoad(workspace, dashboardId);
  const email = reportEmailService.normalizeEmail(body.email);
  if (!reportEmailService.isValidEmail(email)) throw fail(400, 'invalid_email', 'Enter a valid email address.', { field: 'email' });
  if (body.consent !== true) throw fail(400, 'consent_required', 'Confirm that you may send email to this person.', { field: 'consent' });
  if (await reportEmailService.isSuppressed(workspace._id, email)) throw fail(409, 'unsubscribed', 'This person unsubscribed. You cannot add them again.', { field: 'email' });
  await ensureRow(dashboard);
  const person = { email, name: docs.cleanText(body.name, NAME_MAX), addedBy: userId, addedAt: now, consentAt: now };
  const added = await DashboardSchedule.updateOne(
    { dashboardId: dashboard._id, 'people.email': { $ne: email }, [`people.${MAX_PEOPLE - 1}`]: { $exists: false } },
    { $push: { people: person } },
    { runValidators: true }
  );
  if (added.modifiedCount !== 1) {
    if (await DashboardSchedule.exists({ dashboardId: dashboard._id, 'people.email': email })) throw fail(409, 'already_added', 'This person is already on the list.', { field: 'email' });
    throw fail(422, 'people_limit', `You can add up to ${MAX_PEOPLE} people.`);
  }
  return stateOf(dashboard, now);
}

/** Works after a downgrade too. A person who is not there is no error. */
async function removePerson(workspace, dashboardId, personId, now) {
  const dashboard = await service.mustLoad(workspace, dashboardId);
  if (service.isId(personId)) await DashboardSchedule.updateOne({ dashboardId: dashboard._id }, { $pull: { people: { _id: personId } } });
  return stateOf(dashboard, now);
}

// ─── Preview and test ───────────────────────────────────────────

/** 'month' or 'week' of the request, else the saved one. */
async function choice(dashboard, every) {
  if (every === undefined || every === null || every === '') {
    const row = await DashboardSchedule.findOne({ dashboardId: dashboard._id }).select('every').lean();
    return row ? row.every : timing.DEFAULTS.every;
  }
  if (every !== 'month' && every !== 'week') throw fail(400, 'invalid_schedule', 'Choose every month or every week.');
  return every;
}

/** The e-mail with today's numbers. 409 with a code of REASONS when there is none. */
async function sample(workspace, dashboardId, asked, now, { stops }) {
  const dashboard = await service.mustLoad(workspace, dashboardId);
  const every = await choice(dashboard, asked);
  const around = await mail.surroundings(dashboard);
  const stop = mail.blockers(around).find(stops);
  if (stop) throw fail(409, stop, mail.REASONS[stop]);
  const period = timing.samplePeriod(every, now);
  const content = await mail.compose(around, { every, period });
  if (!content.count) {
    throw content.incomplete
      ? fail(409, 'numbers_not_ready', 'The numbers are not ready yet. Try again in a moment.')
      : fail(409, 'no_data', mail.REASONS.no_data);
  }
  return { content, every, period, around };
}

/** { every, period, label, subject, html, text }. Shows the e-mail before the link is on. */
async function preview(workspace, dashboardId, asked, now) {
  const { content, every, period } = await sample(workspace, dashboardId, asked, now, { stops: (code) => code === 'not_published' });
  return { every, period, label: timing.periodLabel(period), ...content.letter() };
}

/** One e-mail to the person who asks, and to nobody else. */
async function sendTest(workspace, dashboardId, asked, userId, now) {
  const { content, around } = await sample(workspace, dashboardId, asked, now, { stops: () => true });
  if (!content.url) throw fail(409, 'link_off', mail.REASONS.link_off);
  const user = await User.findById(userId).select('email').lean();
  if (!user || !reportEmailService.isValidEmail(user.email)) throw fail(409, 'no_address', 'Your account has no email address.');
  const { n, left } = await limits.add(['mailtest', userId], timing.HOUR_MS, { now: now.getTime() });
  if (n > TESTS_PER_HOUR) {
    throw fail(429, 'test_limit', `You can send ${TESTS_PER_HOUR} test emails in an hour. Try again later.`, { retryAfter: Math.ceil(left / 1000) });
  }
  try {
    await mail.deliver({ content, workspace: around.workspace, to: user.email, test: true });
  } catch (err) {
    console.error('[dashboard-mail] test email failed:', err.message);
    throw fail(502, 'test_failed', 'The test email could not be sent. Try again in a moment.');
  }
  return { sentTo: user.email, left: TESTS_PER_HOUR - n };
}

// ─── Data export ────────────────────────────────────────────────

/** Schedules and what was sent, by dashboard id, for the export of a workspace. Addresses are masked unless `fullEmails`. */
async function exportMail(workspaceId, { fullEmails = false } = {}) {
  const who = (p) => ({ email: fullEmails ? p.email : reportEmailService.maskEmail(p.email), name: fullEmails ? p.name || null : null });
  const [schedules, sent] = await Promise.all([
    DashboardSchedule.find({ workspaceId }).lean(),
    DashboardMail.find({ workspaceId }).sort({ sendAt: 1 }).lean(),
  ]);
  const out = {};
  const at = (id) => { out[id] = out[id] || { schedule: null, sent: [] }; return out[id]; };
  for (const s of schedules) {
    at(s.dashboardId).schedule = {
      on: s.on, every: s.every, day: s.day, weekday: s.weekday, hourUtc: s.hourUtc,
      people: s.people.map((p) => ({ ...who(p), addedAt: iso(p.addedAt), consentAt: iso(p.consentAt), addedBy: p.addedBy ? String(p.addedBy) : null })),
    };
  }
  for (const m of sent) {
    at(m.dashboardId).sent.push({
      period: m.period, status: m.status, reason: m.reason, sendAt: iso(m.sendAt), sentAt: iso(m.sentAt),
      people: m.recipients.map((r) => ({ ...who(r), status: r.status, sentAt: iso(r.sentAt) })),
    });
  }
  return out;
}

module.exports = { MAX_PEOPLE, TESTS_PER_HOUR, read, save, addPerson, removePerson, preview, sendTest, exportMail };
