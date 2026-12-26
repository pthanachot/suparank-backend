'use strict';
/**
 * Who hears about what (aud/SPEC.md D10, D18), the lead's timeline and
 * signals, and the minute job that picks up what a crash lost. Real emails.js
 * and webhooks.js with a fake mailbox and a fake sender, in-memory MongoDB.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { mailbox, oid, setBrand, restoreBrand, seedAgency, seedLead, seedAudit } = require('./helpers/comms');
const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const Notification = require('../../src/models/Notification');
const Organization = require('../../src/models/Organization');
const PublicToolUsage = require('../../src/models/PublicToolUsage');
const { counterKey } = require('../../src/services/publicToolsService');
const VisibilityAudit = require('../../src/models/VisibilityAudit');
const VisibilityAuditDelivery = require('../../src/models/VisibilityAuditDelivery');
const VisibilityAuditLead = require('../../src/models/VisibilityAuditLead');
const tierService = require('../../src/services/tierService');
const webhooks = require('../../src/services/visibilityAudit/webhooks');
const events = require('../../src/services/visibilityAudit/events');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const T0 = Date.parse('2026-12-10T10:00:00Z');
const real = { getOrgTierConfig: tierService.getOrgTierConfig, error: console.error };
let clock;
let world;
let errors;

before(async () => {
  await connect();
  await VisibilityAuditDelivery.syncIndexes();
}, { timeout: 180000 });
after(async () => {
  restoreBrand();
  tierService.getOrgTierConfig = real.getOrgTierConfig;
  await disconnect();
});
beforeEach(async () => {
  await clear();
  mailbox.sent.length = 0;
  mailbox.fail = null;
  setBrand('full');
  tierService.getOrgTierConfig = async () => ({ tier: 'agency', config: { custom: { whiteLabel: true, visibilityAuditPage: true, brandedReports: true } } });
  clock = T0;
  events.__setClock(() => new Date(clock));
  webhooks.__setTestDeps({ now: () => clock, autoKick: false, post: async () => ({ ok: true, status: 200, reason: null, gone: false }) });
  world = await seedAgency({ page: { webhook: { url: 'https://hooks.example.com/in', enabled: true } } });
  errors = [];
  console.error = (...args) => errors.push(args.join(' '));
});
afterEach(() => {
  events.__setClock(null);
  webhooks.__resetTestDeps();
  console.error = real.error;
});

const lead = (fields) => seedLead(world.org._id, fields);
const read = (l) => VisibilityAuditLead.findById(l._id).lean();
const timeline = async (l) => (await read(l)).events.map((e) => e.type);
const hooks = async () => (await VisibilityAuditDelivery.find().sort({ createdAt: 1 }).lean()).map((d) => d.event).sort();
const bells = async () => (await Notification.find().lean()).map((n) => ({ type: n.type, user: String(n.userId), title: n.title, body: n.body, link: n.link }));
const mails = () => mailbox.sent.map((m) => ({ to: m.to, subject: m.subject }));
const toAgency = () => mails().filter((m) => m.to.endsWith('@agency.test'));
const toProspect = () => mails().filter((m) => !m.to.endsWith('@agency.test'));

describe('a lead is saved', () => {
  test('from the form: a bell for the owner and the admin, the webhook, no email yet', async () => {
    const l = await lead();
    await events.onLeadCreated(l);
    const list = await bells();
    assert.deepEqual(list.map((b) => b.user).sort(), [String(world.owner._id), String(world.admin._id)].sort());
    assert.equal(list[0].type, 'audit.lead_new');
    assert.equal(list[0].title, 'New audit lead: riverside-plumbing.test');
    assert.equal(list[0].link, `/workspace/${world.workspaceNumber}/ai-audits?lead=${l._id}`);
    assert.deepEqual(await hooks(), ['lead.created']);
    assert.equal(mailbox.sent.length, 0);
    assert.deepEqual(await timeline(l), ['submitted']);
  });

  test('from the form and waiting: the agency is mailed at once', async () => {
    const l = await lead({ waiting: true, waitingReason: 'allowance' });
    await events.onLeadCreated(l);
    assert.equal(toAgency().length, 2);
    assert.match(toAgency()[0].subject, /is waiting for its audit/);
    assert.equal(toProspect().length, 0);
    assert.deepEqual(await timeline(l), ['submitted', 'waiting']);
    assert.deepEqual((await read(l)).events[1].data, { reason: 'allowance' });
  });

  test('added by the agency: only a line in the timeline (D18)', async () => {
    const l = await lead({ source: 'agency', createdBy: world.owner._id });
    await events.onLeadCreated(l);
    assert.deepEqual([await bells(), await hooks(), mails()], [[], [], []]);
    assert.deepEqual(await timeline(l), ['added']);
    assert.equal(String((await read(l)).events[0].userId), String(world.owner._id));
  });
});

describe('an audit is done', () => {
  test('for a visitor: the agency, the prospect and the webhook, once', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l);
    await Promise.all([events.onDone(audit), events.onDone(audit)]);
    await events.onDone(audit);
    assert.equal(toAgency().length, 2);
    assert.equal(toAgency()[0].subject, 'New lead: riverside-plumbing.test, named in 2 of 36 AI answers');
    assert.deepEqual(toProspect().map((m) => m.to), ['dana@riverside-plumbing.test']);
    assert.deepEqual(await hooks(), ['report.ready']);
    assert.deepEqual(await timeline(l), ['report_ready', 'emailed']);
    assert.deepEqual(await bells(), [], 'the bell rang when the form was sent');
    assert.ok((await VisibilityAudit.findById(audit._id).lean()).notifiedAt);
  });

  test('for a user on the team: a bell for that user, no email, still the webhook', async () => {
    const l = await lead({ source: 'agency' });
    const { audit } = await seedAudit(l, { userId: world.admin._id });
    await events.onDone(audit);
    const [bell, ...rest] = await bells();
    assert.equal(rest.length, 0);
    assert.deepEqual([bell.type, bell.user], ['audit.report_ready', String(world.admin._id)]);
    assert.equal(bell.body, 'Named in 2 of 36 AI answers. Top rival: Radiant Plumbing, named in 19.');
    assert.equal(mailbox.sent.length, 0);
    assert.deepEqual(await hooks(), ['report.ready']);
  });

  test('a waiting form lead the agency ran by hand: the prospect still gets the report', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l, { userId: world.owner._id });
    await events.onDone(audit);
    assert.equal(toProspect().length, 1);
    assert.equal(toAgency().length, 0);
    assert.equal((await bells()).length, 1);
  });

  test('one broken channel does not stop the others', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l);
    mailbox.fail = new Error('smtp down');
    await events.onDone(audit);
    assert.deepEqual(await hooks(), ['report.ready']);
    assert.equal((await VisibilityAudit.findById(audit._id).lean()).prospectEmail.state, 'failed');
  });

  test('a suspended organization: the timeline only', async () => {
    await Organization.updateOne({ _id: world.org._id }, { $set: { lifecycleStatus: 'suspended' } });
    const l = await lead();
    const { audit } = await seedAudit(l);
    await events.onLeadCreated(l);
    await events.onDone(audit);
    await events.onReportViewed(audit, l);
    await events.onBookingClicked(audit, l);
    assert.deepEqual([await bells(), await hooks(), mails()], [[], [], []]);
    assert.deepEqual(await timeline(l), ['submitted', 'report_ready', 'report_viewed', 'booking_clicked']);
  });

  test('an audit that is not done yet does nothing', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l, { status: 'running' });
    await events.onDone(audit);
    assert.deepEqual(await timeline(l), []);
  });
});

describe('an audit failed', () => {
  test('for a visitor: an email to the agency, nothing to the prospect, no webhook', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l, { status: 'failed', result: null });
    await events.onFailed(audit);
    await events.onFailed(audit);
    assert.equal(toAgency().length, 2);
    assert.equal(toProspect().length, 0);
    assert.deepEqual(await hooks(), []);
    assert.deepEqual(await timeline(l), ['failed']);
  });

  test('for a user on the team: a bell that says it is free', async () => {
    const l = await lead({ source: 'agency' });
    const { audit } = await seedAudit(l, { status: 'failed', result: null, userId: world.owner._id });
    await events.onFailed(audit);
    const [bell] = await bells();
    assert.match(bell.title, /did not finish/);
    assert.match(bell.body, /does not count against your plan/);
    assert.equal(mailbox.sent.length, 0);
  });
});

describe('the prospect opens the report', () => {
  test('visits less than 30 minutes apart are one; the second visit makes the lead hot', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l);
    await Promise.all([events.onReportViewed(audit, l), events.onReportViewed(audit, l)]);
    clock += 29 * MINUTE;
    await events.onReportViewed(audit, l);
    let now = await read(l);
    assert.deepEqual([now.reportViews, now.firstViewedAt.getTime(), now.lastViewedAt.getTime()], [1, T0, T0]);
    assert.deepEqual(await bells(), []);

    clock = T0 + 31 * MINUTE;
    await events.onReportViewed(audit, l);
    now = await read(l);
    assert.deepEqual([now.reportViews, now.firstViewedAt.getTime(), now.lastViewedAt.getTime()], [2, T0, clock]);
    const hot = await bells();
    assert.deepEqual(hot.map((b) => b.type), ['audit.lead_hot', 'audit.lead_hot']);
    assert.equal(hot[0].title, 'riverside-plumbing.test opened the report again');

    clock += 60 * MINUTE;
    await events.onReportViewed(audit, l);
    assert.equal((await bells()).length, 2, 'the third visit rings no bell');
    assert.deepEqual(await hooks(), ['report.viewed'], 'one webhook a day');
    assert.equal(mailbox.sent.length, 0);
  });

  test('a second visit weeks later is not hot', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l);
    await events.onReportViewed(audit, l);
    clock += 8 * DAY;
    await events.onReportViewed(audit, l);
    assert.deepEqual(await bells(), []);
    assert.deepEqual(await hooks(), ['report.viewed', 'report.viewed']);
  });

  test('opening the answers is one line per audit', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l);
    await events.onAnswersOpened(audit, l);
    await events.onAnswersOpened(audit, l);
    assert.deepEqual(await timeline(l), ['answers_opened']);
  });
});

describe('the prospect clicks the booking button', () => {
  test('the first click: a bell, one email each, the webhook; later clicks are quiet', async () => {
    const l = await lead({ source: 'agency' });
    const { audit } = await seedAudit(l);
    await Promise.all([events.onBookingClicked(audit, l), events.onBookingClicked(audit, l)]);
    clock += 60 * MINUTE;
    await events.onBookingClicked(audit, l);
    assert.equal((await read(l)).bookingClickedAt.getTime(), T0);
    assert.deepEqual((await bells()).map((b) => b.type), ['audit.lead_hot', 'audit.lead_hot']);
    assert.equal(toAgency().length, 2);
    assert.equal(toAgency()[0].subject, 'riverside-plumbing.test wants to book a call');
    assert.deepEqual(await hooks(), ['booking.clicked']);
    assert.deepEqual(await timeline(l), ['booking_clicked']);
  });
});

describe('the end of the road', () => {
  test('converted: the workspace in the timeline and the webhook', async () => {
    const l = await lead({ convertedBy: world.owner._id });
    await seedAudit(l);
    await events.onConverted(l, { workspaceNumber: 7, name: 'Riverside' });
    await events.onConverted(l, { workspaceNumber: 7, name: 'Riverside' });
    const [line, ...rest] = (await read(l)).events;
    assert.equal(rest.length, 0);
    assert.deepEqual([line.type, String(line.userId), line.data], ['converted', String(world.owner._id), { workspaceNumber: 7, workspaceName: 'Riverside' }]);
    assert.deepEqual(await hooks(), ['lead.converted']);
    assert.equal((await VisibilityAuditDelivery.findOne().lean()).payload.score, 6);
  });

  test('removed by the prospect: the managers know not to call', async () => {
    const l = await lead({ source: 'agency', doNotContact: true });
    const { audit } = await seedAudit(l, { revokedAt: new Date() });
    await events.onRemoved(audit, l);
    await events.onRemoved(audit, l);
    const list = await bells();
    assert.equal(list.length, 2);
    assert.match(list[0].body, /do not contact this business/);
    assert.deepEqual(await hooks(), []);
    assert.deepEqual(await timeline(l), ['removed_by_prospect']);
  });
});

describe('the timeline', () => {
  test('keeps the newest 50', async () => {
    const l = await lead();
    for (let i = 0; i < 53; i += 1) await events.pushEvent(l._id, 'status_changed', { data: { from: 'new', to: String(i) } });
    const { events: list } = await read(l);
    assert.equal(list.length, 50);
    assert.equal(list[49].data.to, '52');
    assert.equal(list[0].data.to, '3');
  });

  test('no handler ever rejects, also when the lead is gone or the database fails', async () => {
    const gone = { _id: oid() };
    const l = await lead();
    const { audit } = await seedAudit(l);
    await VisibilityAuditLead.deleteOne({ _id: l._id });
    await events.onLeadCreated(gone);
    await events.onDone(audit);
    await events.onReportViewed(audit, gone);
    await events.onBookingClicked(audit, gone);
    await events.onConverted(gone, null);
    await events.onRemoved(audit, gone);
    assert.deepEqual(errors, []);

    const findById = VisibilityAuditLead.findById;
    VisibilityAuditLead.findById = () => { throw new Error('database down'); };
    try {
      await events.onLeadCreated(gone);
    } finally {
      VisibilityAuditLead.findById = findById;
    }
    assert.deepEqual(errors, ['[visibility-audit] lead created failed: database down']);
  });
});

describe('sweep', () => {
  test('finishes the side effects a crash lost, and leaves fresh ones alone', async () => {
    const at = (ms) => ({ runAt: new Date(clock - 10 * MINUTE), finishedAt: new Date(clock - ms) });
    const lost = await lead();
    await seedAudit(lost, at(3 * MINUTE));
    const lostFail = await lead({ email: 'b@x.test' });
    await seedAudit(lostFail, { ...at(3 * MINUTE), status: 'failed', result: null });
    const fresh = await lead({ email: 'c@x.test' });
    await seedAudit(fresh, at(MINUTE));
    await events.sweep();
    await events.sweep();
    assert.deepEqual(await timeline(lost), ['report_ready', 'emailed']);
    assert.deepEqual(await timeline(lostFail), ['failed']);
    assert.deepEqual(await timeline(fresh), []);
    assert.deepEqual(toProspect().map((m) => m.to), ['dana@riverside-plumbing.test']);
    assert.equal((await VisibilityAuditDelivery.findOne().lean()).state, 'sent', 'and drains the webhooks');
  });

  test('sends a failed report email again after 10 minutes, 3 times in all', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l, { runAt: new Date(clock), finishedAt: new Date(clock) });
    mailbox.fail = new Error('smtp down');
    await events.onDone(audit);
    const attempts = async () => (await VisibilityAudit.findById(audit._id).lean()).prospectEmail.attempts;
    clock += 5 * MINUTE;
    await events.sweep();
    assert.equal(await attempts(), 1, 'too early');
    clock += 6 * MINUTE;
    await events.sweep();
    assert.equal(await attempts(), 2);
    mailbox.fail = null;
    clock += 11 * MINUTE;
    await events.sweep();
    assert.equal(await attempts(), 3);
    assert.equal(toProspect().length, 1);
    assert.deepEqual(await timeline(l), ['report_ready', 'emailed']);
    clock += 11 * MINUTE;
    await events.sweep();
    assert.equal(toProspect().length, 1);
  });

  // M10: a deploy in the middle of the send. The page may show the report by email only.
  test('an email that hangs on "sending" is sent after 15 minutes', async () => {
    const l = await lead();
    const { audit } = await seedAudit(l, {
      runAt: new Date(clock), finishedAt: new Date(clock), notifiedAt: new Date(clock), prospectEmail: { state: 'sending', at: new Date(clock), attempts: 1 },
    });
    clock += 14 * MINUTE;
    await events.sweep();
    assert.equal(toProspect().length, 0, 'somebody may still be sending it');
    clock += 2 * MINUTE;
    await events.sweep();
    await events.sweep();
    assert.equal(toProspect().length, 1);
    const { prospectEmail } = await VisibilityAudit.findById(audit._id).lean();
    assert.deepEqual([prospectEmail.state, prospectEmail.attempts], ['sent', 2]);
    assert.deepEqual(await bells(), []);
  });

  test('no try left: the managers are told once, and nobody is mailed again', async () => {
    const stuck = await lead();
    await seedAudit(stuck, {
      runAt: new Date(clock), finishedAt: new Date(clock), notifiedAt: new Date(clock), prospectEmail: { state: 'sending', at: new Date(clock), attempts: 3 },
    });
    clock += 16 * MINUTE;
    await events.sweep();
    await events.sweep();
    assert.equal(toProspect().length, 0);
    const told = await bells();
    assert.equal(told.length, 2, 'the owner and the admin');
    assert.equal(told[0].title, 'riverside-plumbing.test did not get its report by email');
    assert.match(told[0].body, /copy the report link and send it yourself/);

    const refused = await lead({ email: 'nobody@x.test' });
    const { audit } = await seedAudit(refused);
    mailbox.fail = Object.assign(new Error('no such user'), { code: 'INVALID_RECIPIENT' });
    await events.onDone(audit);
    assert.equal((await bells()).length, 4);
  });

  test('over the daily cap: the managers are told once a day', async () => {
    await PublicToolUsage.create({
      key: counterKey(`org:${world.org._id}`, 'visibility-audit-report-email', new Date().toISOString().slice(0, 10)), count: 50, expiresAt: new Date(Date.now() + DAY),
    });
    for (const email of ['a@x.test', 'b@x.test', 'c@x.test']) {
      const l = await lead({ email });
      await events.onDone((await seedAudit(l)).audit);
    }
    assert.equal(toProspect().length, 0);
    const told = await bells();
    assert.equal(told.length, 2);
    assert.match(told[0].body, /reached its limit of report emails for today/);
  });

  test('two calls at once are one sweep', () => {
    const first = events.sweep();
    assert.equal(events.sweep(), first);
    return first;
  });
});
