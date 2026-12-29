/**
 * Report Builder v2: the /report-email API and the public unsubscribe
 * endpoints against a REAL (in-memory) MongoDB. Handlers are called with a
 * fake req (route gates are pinned by a route-file scan at the bottom, like
 * reportDesignController.test.js); the public routes are also exercised
 * over HTTP through the real publicRoutes router (RFC 8058 form body, the
 * per-IP limiter).
 *
 * Pins the API contract the frontend lane codes against: response shapes,
 * contacts only for managers, masked recipients for viewers, versioned
 * settings (409 version_conflict), 400 invalid sendDay, contacts (consent,
 * cap 10 -> 422 contact_limit, 409 unsubscribed), approve (the full
 * reviewed binding: 400 when a field is missing, 409 stale_review when the
 * snapshot, note or email design differs / invalid_state), pause / resume
 * (also a partial send's retries) / resend (409 not_recipient, link_revoked),
 * the late-change fields stored with a settings save, the live email design
 * on an open month, audit actions, and the public payloads.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');

// These suites model months from 2026; open the launch cutoff (default 2026-12) for them.
process.env.REPORT_EMAIL_FIRST_PERIOD = process.env.REPORT_EMAIL_FIRST_PERIOD || '2000-01';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Subscription = require('../src/models/Subscription');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportSchedule = require('../src/models/ReportSchedule');
const ReportDelivery = require('../src/models/ReportDelivery');
const ReportEmailSuppression = require('../src/models/ReportEmailSuppression');
const ReportDesign = require('../src/models/ReportDesign');
const ReportShare = require('../src/models/ReportShare');

const controller = require('../src/controllers/reportDeliveryController');
const svc = require('../src/services/monthlyReportService');
const reportEmailService = require('../src/services/reportEmailService');
const brandService = require('../src/services/brandService');
const auditService = require('../src/services/auditService');
const systemSettingsService = require('../src/services/systemSettingsService');
const domainService = require('../src/services/domainService');
const flagService = require('../src/services/flagService');
const emailService = require('../src/utils/emailService');

const P = '2026-11';
const FRESH = new Date('2026-12-03T05:00:00Z');
const real = {};
let audits;
let records;
let sent;
let owner;
let org;
let ws;
let seq = 0;

before(async () => {
  real.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = 'report-delivery-api-secret';
  await connect();
  await Promise.all([ReportSchedule.init(), ReportDelivery.init(), ReportEmailSuppression.init(), User.init()]);
  Object.assign(real, {
    fromReq: auditService.fromReq,
    record: auditService.record,
    getBrandForOrg: brandService.getBrandForOrg,
    getSettings: systemSettingsService.getSettings,
    resolveBaseUrl: domainService.resolveBaseUrl,
    isFlagLive: flagService.isFlagLive,
    sendEmail: emailService.sendEmail,
    now: controller.clock.now,
  });
});

after(async () => {
  if (real.ACCESS_TOKEN_SECRET === undefined) delete process.env.ACCESS_TOKEN_SECRET;
  else process.env.ACCESS_TOKEN_SECRET = real.ACCESS_TOKEN_SECRET;
  await disconnect();
});

beforeEach(async () => {
  await clear();
  audits = [];
  records = [];
  sent = [];
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
  auditService.record = (entry) => {
    records.push(entry);
  };
  brandService.getBrandForOrg = async () => ({
    brand: { productName: 'Northwind Agency', logoIconUrl: 'https://cdn.example/mark.png', primaryColor: '#123456' },
  });
  systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: true });
  domainService.resolveBaseUrl = async () => 'https://agency.example';
  flagService.isFlagLive = async () => false;
  emailService.sendEmail = async (o) => {
    sent.push(o);
    return { messageId: '<x@test>' };
  };
  controller.clock.now = () => new Date('2026-12-02T10:00:00Z');

  seq += 1;
  owner = await User.create({ userId: 700000 + seq, email: `owner${seq}@agency.co`, status: 'active' });
  org = await Organization.create({ name: `Agency ${seq}`, slug: `agency-api-${seq}`, ownerId: owner._id });
  await Subscription.create({ organizationId: org._id, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: `sub_api_${seq}` });
  ws = await Workspace.create({ workspaceNumber: 300000 + seq, userId: owner._id, organizationId: org._id, name: 'Pipedrive' });
});

afterEach(() => {
  auditService.fromReq = real.fromReq;
  auditService.record = real.record;
  brandService.getBrandForOrg = real.getBrandForOrg;
  systemSettingsService.getSettings = real.getSettings;
  domainService.resolveBaseUrl = real.resolveBaseUrl;
  flagService.isFlagLive = real.isFlagLive;
  emailService.sendEmail = real.sendEmail;
  controller.clock.now = real.now;
});

function mkRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  return res;
}

async function call(handler, { body, params = {}, role = 'owner', workspace } = {}) {
  const res = mkRes();
  await handler(
    {
      workspace: workspace || ws,
      workspaceRole: role,
      params: { workspaceNumber: String(ws.workspaceNumber), ...params },
      body,
      user: { userId: owner._id, email: owner.email },
      ip: '203.0.113.9',
    },
    res
  );
  return res;
}

const get = (opts) => call(controller.getReportEmail, opts);
const put = (body, opts = {}) => call(controller.updateSettings, { body, ...opts });
const addContact = (body, opts = {}) => call(controller.addContact, { body, ...opts });
const removeContact = (email, opts = {}) => call(controller.removeContact, { params: { email }, ...opts });
const act = (name, period, body, opts = {}) => call(controller[name], { params: { period }, body, ...opts });

async function seedSnapshot(extra = {}) {
  return ReportSnapshot.create({
    workspaceId: ws._id,
    organizationId: org._id,
    period: P,
    generatedAt: FRESH,
    data: { workspaceName: 'Pipedrive', reportTitle: 'Pipedrive', content: { total: 2 }, gsc: { clicks: 5 }, tracker: null, ...extra },
  });
}

async function seedDelivery(fields = {}) {
  return ReportDelivery.create({
    workspaceId: ws._id,
    organizationId: org._id,
    period: P,
    ...svc.deliveryTiming(P, reportEmailService.SCHEDULE_DEFAULTS),
    status: 'scheduled',
    ...fields,
  });
}

// ─── Permissions ────────────────────────────────────────────────

describe('canManage', () => {
  it('follows members:manage in the permission matrix: owner and admin only', () => {
    assert.equal(controller.canManageRole('owner'), true);
    assert.equal(controller.canManageRole('admin'), true);
    for (const role of ['editor', 'viewer', 'client', undefined, 'nope']) {
      assert.equal(controller.canManageRole(role), false, String(role));
    }
  });
});

// ─── GET ────────────────────────────────────────────────────────

describe('GET report-email', () => {
  it('virtual defaults before the first save, the next send, no current, eligible', async () => {
    const r = await get();
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, {
      schedule: {
        enabled: true,
        sendDay: 4,
        sendHourUtc: 13,
        requireApproval: false,
        includeMembers: true,
        ownerCopy: true,
        contacts: [],
        version: 0,
        isDefault: true,
      },
      canManage: true,
      current: null,
      history: [],
      nextSendAt: '2026-12-04T13:00:00.000Z',
      nextPeriod: '2026-11',
      eligible: true,
    });
  });

  it('after the month was sent the next send is next month; legacy-emailed months count as sent', async () => {
    controller.clock.now = () => new Date('2026-12-10T10:05:00Z');
    await seedSnapshot();
    await ReportSnapshot.updateOne({ workspaceId: ws._id }, { $set: { reportEmailedAt: new Date('2026-12-01T03:30:00Z') } });
    let r = await get();
    assert.equal(r.body.nextPeriod, '2026-12');
    assert.equal(r.body.nextSendAt, '2027-01-04T13:00:00.000Z');

    await ReportSnapshot.updateOne({ workspaceId: ws._id }, { $set: { reportEmailedAt: null } });
    r = await get();
    assert.equal(r.body.nextPeriod, '2026-11', 'not sent yet: the next tick catches it up');
    assert.equal(r.body.nextSendAt, '2026-12-10T10:20:00.000Z');
  });

  it('a month paused ahead of time leads once this month is done, and never shows as earlier', async () => {
    controller.clock.now = () => new Date('2026-12-10T10:05:00Z');
    await seedDelivery({
      status: 'sent',
      recipients: [{ email: 'boss@client.co', kind: 'contact', status: 'sent', sentAt: new Date('2026-12-04T13:20:00Z') }],
    });
    await ReportDelivery.create({
      workspaceId: ws._id,
      organizationId: org._id,
      period: '2026-12',
      ...svc.deliveryTiming('2026-12', reportEmailService.SCHEDULE_DEFAULTS),
      status: 'paused',
    });
    const r = await get();
    assert.equal(r.body.current.period, '2026-12');
    assert.equal(r.body.current.status, 'paused');
    assert.deepEqual(r.body.history.map((d) => d.period), ['2026-11']);
    assert.equal(r.body.nextPeriod, '2026-12');
  });

  it('an open month keeps the lead; a future month is never listed as earlier', async () => {
    controller.clock.now = () => new Date('2026-12-03T15:00:00Z');
    await seedDelivery({ status: 'ready_for_review' });
    await ReportDelivery.create({
      workspaceId: ws._id,
      organizationId: org._id,
      period: '2026-12',
      ...svc.deliveryTiming('2026-12', reportEmailService.SCHEDULE_DEFAULTS),
      status: 'paused',
    });
    const r = await get();
    assert.equal(r.body.current.period, '2026-11');
    assert.deepEqual(r.body.history, []);
  });

  it('current (live snapshot time) and history (newest first, max 6, current excluded)', async () => {
    await seedSnapshot();
    for (const period of ['2026-10', '2026-09', '2026-08', '2026-07', '2026-06', '2026-05', '2026-04']) {
      await ReportDelivery.create({
        workspaceId: ws._id,
        period,
        ...svc.deliveryTiming(period, reportEmailService.SCHEDULE_DEFAULTS),
        status: 'sent',
        recipients: [{ email: 'boss@client.co', kind: 'contact', status: 'sent', sentAt: new Date() }],
      });
    }
    // Stored at prepare time; an editor has since made another design the
    // email design. The open email shows the live one (what would go out).
    const preparedWith = new mongoose.Types.ObjectId();
    const live = await ReportDesign.create({ workspaceId: ws._id, organizationId: org._id, name: 'Now', doc: { pages: [] }, isDefault: true });
    const designId = live._id;
    await seedDelivery({
      status: 'approved',
      approvedAt: new Date('2026-12-03T14:00:00Z'),
      approvedByName: 'Ana Lee',
      designId: preparedWith,
      snapshotGeneratedAt: new Date('2026-11-20T00:00:00Z'),
      recipients: [
        { email: 'boss@client.co', kind: 'contact', status: 'sent', sentAt: new Date('2026-12-04T13:20:00Z') },
        { email: 'm@client.co', kind: 'member', status: 'failed', attempts: 1 },
      ],
    });
    const r = await get();
    const c = r.body.current;
    assert.deepEqual(Object.keys(c).sort(), [
      'approvedAt', 'approvedByName', 'changedAfterApproval', 'commentary', 'designId', 'pausedFrom', 'period', 'recipients',
      'reopenReason', 'reviewAt', 'sendAt', 'sentCount', 'skipReason', 'snapshotGeneratedAt', 'status',
    ]);
    assert.equal(c.pausedFrom, null, 'not paused');
    assert.equal(c.reopenReason, null);
    assert.equal(c.commentary, '', 'the live note, "" when the month has none');
    assert.equal(c.period, P);
    assert.equal(c.status, 'approved');
    assert.equal(c.approvedByName, 'Ana Lee');
    assert.equal(c.designId, String(designId), 'the live email design, not the one stored at prepare');
    assert.equal(c.snapshotGeneratedAt, FRESH.toISOString(), 'the LIVE snapshot, so approval never goes stale');
    assert.equal(c.sentCount, 1);
    assert.deepEqual(c.recipients[1], { email: 'm@client.co', kind: 'member', status: 'failed', sentAt: null, attempts: 1 });
    assert.equal(c.skipReason, null);
    assert.equal(c.changedAfterApproval, false);
    assert.deepEqual(r.body.history.map((h) => h.period), ['2026-10', '2026-09', '2026-08', '2026-07', '2026-06', '2026-05']);
  });

  it('a sent email keeps the design it went out with', async () => {
    const sentWith = new mongoose.Types.ObjectId();
    await ReportDesign.create({ workspaceId: ws._id, organizationId: org._id, name: 'Now', doc: { pages: [] }, isDefault: true });
    await seedDelivery({ status: 'sent', designId: sentWith, recipients: [{ email: 'boss@client.co', kind: 'contact', status: 'sent' }] });
    controller.clock.now = () => new Date('2026-12-05T10:00:00Z');
    const r = await get();
    assert.equal(r.body.current.designId, String(sentWith));
  });

  it('viewers see the status only: no contacts, masked recipients, canManage false', async () => {
    await ReportSchedule.create({ workspaceId: ws._id, contacts: [{ email: 'boss@client.co' }], version: 2 });
    await seedDelivery({ status: 'sent', recipients: [{ email: 'boss@client.co', kind: 'contact', status: 'sent' }] });
    const r = await get({ role: 'viewer' });
    assert.equal(r.body.canManage, false);
    assert.deepEqual(r.body.schedule.contacts, []);
    assert.equal(r.body.current.recipients[0].email, 'b***@client.co');
    const m = await get({ role: 'admin' });
    assert.equal(m.body.schedule.contacts[0].email, 'boss@client.co');
    assert.equal(m.body.current.recipients[0].email, 'boss@client.co');
  });

  it('eligible is false for an org without a paid plan', async () => {
    await Subscription.updateOne({ organizationId: org._id }, { $set: { planId: 'free' } });
    const body = (await get()).body;
    assert.equal(body.eligible, false);
    assert.equal(body.ineligibleReason, 'no_paid_plan');
    // px/SPEC.md P8: the same words as the frontend toast.
    assert.equal(body.ineligibleMessage, 'Monthly emails need the Agency plan.');
  });

  it('LIFE-15: a suspended org that still pays stays eligible for its own workspaces', async () => {
    for (const lifecycleStatus of ['winding_down', 'suspended', 'purging']) {
      await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus } });
      const body = (await get()).body;
      assert.equal(body.eligible, true, lifecycleStatus);
      assert.equal(body.ineligibleReason, undefined, lifecycleStatus);
    }
  });

  it('LIFE-15: a client-provisioned workspace of a winding-down org is ineligible with its own copy', async () => {
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'winding_down' } });
    await Workspace.updateOne({ _id: ws._id }, { $set: { clientProvisionedSubId: 'sub_client_api' } });
    const fresh = await Workspace.findById(ws._id);
    const body = (await get({ workspace: fresh })).body;
    assert.equal(body.eligible, false);
    assert.equal(body.ineligibleReason, 'client_billing_ended');
    assert.match(body.ineligibleMessage, /Client billing for this workspace has ended/);
    assert.doesNotMatch(body.ineligibleMessage, /paid plan/);
    // Active again: the same workspace is eligible.
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'active' } });
    assert.equal((await get({ workspace: fresh })).body.eligible, true);
  });
});

// ─── PUT ────────────────────────────────────────────────────────

describe('PUT report-email', () => {
  it('validates: version, booleans, send day 4 to 28, something to update', async () => {
    assert.equal((await put({ enabled: false })).statusCode, 400);
    assert.equal((await put({ version: -1, enabled: false })).statusCode, 400);
    assert.equal((await put({ version: 0, enabled: 'no' })).statusCode, 400);
    for (const sendDay of [3, 29, 4.5, '5', null]) {
      const r = await put({ version: 0, sendDay });
      assert.equal(r.statusCode, 400, String(sendDay));
      assert.equal(r.body.code, 'invalid_send_day');
    }
    assert.equal((await put({ version: 0 })).statusCode, 400);
    assert.equal(await ReportSchedule.countDocuments({}), 0, 'nothing written');
  });

  it('first save creates the row from the defaults; a stale version answers 409 with the current one', async () => {
    let r = await put({ version: 0, sendDay: 6, requireApproval: true, junk: 'ignored' });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.schedule, {
      enabled: true,
      sendDay: 6,
      sendHourUtc: 13,
      requireApproval: true,
      includeMembers: true,
      ownerCopy: true,
      contacts: [],
      version: 1,
      isDefault: false,
    });
    assert.deepEqual(audits.map((a) => a.action), ['report.email_settings']);
    assert.deepEqual(audits[0].meta, { sendDay: 6, requireApproval: true });

    r = await put({ version: 0, ownerCopy: false });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'version_conflict');
    assert.equal(r.body.version, 1);

    r = await put({ version: 1, ownerCopy: false });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.schedule.version, 2);
    assert.equal(r.body.schedule.ownerCopy, false);
    assert.equal(r.body.schedule.sendDay, 6, 'other fields kept');
  });

  it('two saves of the same version: one wins, one 409', async () => {
    const [a, b] = await Promise.all([put({ version: 0, enabled: false }), put({ version: 0, sendDay: 9 })]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.equal(row.version, 1);
  });

  it('a row created by a contact (version 0) still takes version 0', async () => {
    await addContact({ email: 'c@client.co', consent: true });
    const r = await put({ version: 0, includeMembers: false });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.schedule.version, 1);
    assert.equal(r.body.schedule.contacts.length, 1, 'contacts kept');
  });

  it("turning approval on sends this month's auto-approved email back for review", async () => {
    await seedSnapshot();
    await seedDelivery({ status: 'approved', autoApproved: true, preparedAt: FRESH, reviewNotifiedAt: FRESH });
    controller.clock.now = () => new Date('2026-12-03T15:00:00Z');
    const r = await put({ version: 0, requireApproval: true });
    assert.equal(r.statusCode, 200);
    const d = await ReportDelivery.findOne({ workspaceId: ws._id }).lean();
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.autoApproved, false);
  });

  it('a new send day moves the open email of this month', async () => {
    await seedDelivery({ status: 'approved', autoApproved: true });
    controller.clock.now = () => new Date('2026-12-03T15:00:00Z');
    await put({ version: 0, sendDay: 20 });
    const d = await ReportDelivery.findOne({ workspaceId: ws._id }).lean();
    assert.equal(d.sendAt.toISOString(), '2026-12-20T13:00:00.000Z');
    assert.equal(d.reviewAt.toISOString(), '2026-12-19T13:00:00.000Z');
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.equal(row.sendDayFrom, null, 'in time: the new day applies now');
  });

  it('a send day moved to a day already past keeps this month on its day: stored with the settings, and the panel matches', async () => {
    await seedSnapshot();
    controller.clock.now = () => new Date('2026-12-02T10:00:00Z');
    assert.equal((await put({ version: 0, sendDay: 15, ownerCopy: true })).statusCode, 200);
    controller.clock.now = () => new Date('2026-12-10T10:00:00Z');
    let r = await put({ version: 1, sendDay: 5 });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.schedule.sendDay, 5, 'the setting itself is saved');
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.deepEqual(row.sendDayFrom, { period: '2026-12', previousSendDay: 15, previousSendHourUtc: 13 });
    r = await get();
    assert.deepEqual([r.body.nextPeriod, r.body.nextSendAt], [P, '2026-12-15T13:00:00.000Z'], 'not "within the hour"');

    // The tick agrees: nothing goes out now; November goes out on the 15th.
    await svc.tick({ now: new Date('2026-12-10T10:20:00Z') });
    assert.equal(await ReportDelivery.countDocuments({}), 0);
    assert.equal(sent.length, 0);
    await svc.tick({ now: new Date('2026-12-14T13:20:00Z') });
    const d = await ReportDelivery.findOne({ workspaceId: ws._id, period: P }).lean();
    assert.equal(d.sendAt.toISOString(), '2026-12-15T13:00:00.000Z');
    // A second change the same month still measures from the day it keeps.
    controller.clock.now = () => new Date('2026-12-14T14:00:00Z');
    r = await put({ version: 2, sendDay: 9 });
    assert.equal(r.statusCode, 200);
    assert.equal((await ReportSchedule.findOne({ workspaceId: ws._id }).lean()).sendDayFrom.previousSendDay, 15);
    assert.equal((await ReportDelivery.findOne({ workspaceId: ws._id, period: P }).lean()).sendAt.toISOString(), '2026-12-15T13:00:00.000Z');
  });

  it('emails turned on after the review time: last month is not sent and the panel shows next month', async () => {
    await seedSnapshot();
    controller.clock.now = () => new Date('2026-12-02T10:00:00Z');
    await put({ version: 0, enabled: false });
    controller.clock.now = () => new Date('2026-12-10T10:00:00Z');
    const r = await put({ version: 1, enabled: true });
    assert.equal(r.statusCode, 200);
    assert.equal((await ReportSchedule.findOne({ workspaceId: ws._id }).lean()).enabledFromPeriod, '2026-12');
    const g = await get();
    assert.deepEqual([g.body.nextPeriod, g.body.nextSendAt], ['2026-12', '2027-01-04T13:00:00.000Z']);
    await svc.tick({ now: new Date('2026-12-10T10:20:00Z') });
    assert.equal(await ReportDelivery.countDocuments({}), 0);
    assert.equal(sent.length, 0, "no report within the hour");
  });

  it('emails turned on before the review time: this month is sent as usual', async () => {
    controller.clock.now = () => new Date('2026-12-01T10:00:00Z');
    await put({ version: 0, enabled: false });
    await put({ version: 1, enabled: true });
    assert.equal((await ReportSchedule.findOne({ workspaceId: ws._id }).lean()).enabledFromPeriod, null);
    const g = await get();
    assert.deepEqual([g.body.nextPeriod, g.body.nextSendAt], [P, '2026-12-04T13:00:00.000Z']);
  });

  // Emails off; one client contact, no owner copy or client logins.
  async function offSchedule(fields = {}) {
    await seedSnapshot();
    await ReportSchedule.create({
      workspaceId: ws._id,
      organizationId: org._id,
      enabled: false,
      ownerCopy: false,
      includeMembers: false,
      contacts: [{ email: 'client@c.co', consentAt: FRESH }],
      version: 1,
      ...fields,
    });
  }
  const clientMails = () => sent.filter((o) => / report$/.test(o.subject)).map((o) => o.to);
  const novDelivery = () => ReportDelivery.findOne({ workspaceId: ws._id, period: P }).lean();

  for (const mode of ['one save', 'two saves']) {
    it(`emails turned on together with an earlier day (${mode}): judged by the new day, never sent on the day it had while off`, async () => {
      await offSchedule({ sendDay: 20 });
      controller.clock.now = () => new Date('2026-12-10T10:00:00Z');
      if (mode === 'one save') {
        assert.equal((await put({ version: 1, enabled: true, sendDay: 8 })).statusCode, 200);
      } else {
        assert.equal((await put({ version: 1, sendDay: 8 })).statusCode, 200);
        assert.equal((await put({ version: 2, enabled: true })).statusCode, 200);
      }
      const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
      assert.equal(row.sendDayFrom, null, 'nothing was planned while emails were off');
      assert.equal(row.enabledFromPeriod, '2026-12', "the 8th's review time has passed");
      const g = await get();
      assert.deepEqual([g.body.nextPeriod, g.body.nextSendAt], ['2026-12', '2027-01-08T13:00:00.000Z']);
      await svc.tick({ now: new Date('2026-12-19T13:20:00Z') });
      await svc.tick({ now: new Date('2026-12-20T13:20:00Z') });
      assert.equal(await novDelivery(), null);
      assert.deepEqual(clientMails(), []);
    });
  }

  it('emails turned on together with a later day while the old day is past: this month sends on the new day', async () => {
    await offSchedule({ sendDay: 4 });
    controller.clock.now = () => new Date('2026-12-10T10:00:00Z');
    assert.equal((await put({ version: 1, enabled: true, sendDay: 20 })).statusCode, 200);
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.equal(row.sendDayFrom, null);
    assert.equal(row.enabledFromPeriod, null);
    const g = await get();
    assert.deepEqual([g.body.nextPeriod, g.body.nextSendAt], [P, '2026-12-20T13:00:00.000Z']);
    await svc.tick({ now: new Date('2026-12-19T13:20:00Z') });
    await svc.tick({ now: new Date('2026-12-20T13:20:00Z') });
    assert.equal((await novDelivery()).status, 'sent');
    assert.deepEqual(clientMails(), ['client@c.co']);
  });

  it('emails turned off and on again between review and send: the prepared month keeps its times and still sends', async () => {
    await offSchedule({ enabled: true, sendDay: 4 });
    await svc.tick({ now: new Date('2026-12-03T13:20:00Z') });
    assert.equal((await novDelivery()).status, 'approved');
    controller.clock.now = () => new Date('2026-12-03T15:00:00Z');
    assert.equal((await put({ version: 1, enabled: false })).statusCode, 200);
    controller.clock.now = () => new Date('2026-12-03T16:00:00Z');
    assert.equal((await put({ version: 2, enabled: true })).statusCode, 200);
    assert.equal((await ReportSchedule.findOne({ workspaceId: ws._id }).lean()).enabledFromPeriod, null, 'its own email is open: no limit');
    const g = await get();
    assert.equal(g.body.current.status, 'approved');
    assert.deepEqual([g.body.nextPeriod, g.body.nextSendAt], [P, '2026-12-04T13:00:00.000Z']);
    await svc.tick({ now: new Date('2026-12-04T13:20:00Z') });
    assert.equal((await novDelivery()).status, 'sent');
    assert.deepEqual(clientMails(), ['client@c.co']);
  });

  it('approval turned off in the same save that turns emails off keeps the waiting month for review; emails back on never send it unreviewed', async () => {
    await offSchedule({ enabled: true, requireApproval: true });
    await svc.tick({ now: new Date('2026-12-03T13:20:00Z') });
    assert.equal((await novDelivery()).status, 'ready_for_review');
    controller.clock.now = () => new Date('2026-12-03T14:00:00Z');
    assert.equal((await put({ version: 1, enabled: false, requireApproval: false })).statusCode, 200);
    let d = await novDelivery();
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.approvedAt, null);
    assert.equal(d.autoApproved, false);
    controller.clock.now = () => new Date('2026-12-03T15:00:00Z');
    assert.equal((await put({ version: 2, enabled: true })).statusCode, 200);
    assert.equal((await get()).body.current.status, 'ready_for_review');
    await svc.tick({ now: new Date('2026-12-04T13:20:00Z') });
    await svc.tick({ now: new Date('2026-12-04T14:20:00Z') });
    d = await novDelivery();
    assert.equal(d.status, 'ready_for_review', 'a person still approves it');
    assert.deepEqual(clientMails(), []);
  });
});

// ─── Contacts ───────────────────────────────────────────────────

describe('contacts', () => {
  it('validates the address, the consent and the name', async () => {
    let r = await addContact({ email: 'nope', consent: true });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'invalid_email');
    r = await addContact({ email: 'a@b.co' });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'consent_required');
    assert.equal(r.body.error, 'Confirm you have permission to email this person.');
    r = await addContact({ email: 'a@b.co', consent: 'yes' });
    assert.equal(r.body.code, 'consent_required');
    r = await addContact({ email: 'a@b.co', consent: true, name: 'x'.repeat(81) });
    assert.equal(r.statusCode, 400);
    r = await addContact({ email: 'a@b.co', consent: true, name: 12 });
    assert.equal(r.statusCode, 400);
    assert.equal(await ReportSchedule.countDocuments({}), 0);
  });

  it('adds (lowercased, name trimmed, consent recorded), idempotent, audited once; the row stays default', async () => {
    let r = await addContact({ email: '  Boss@Client.CO ', name: '  Jane  ', consent: true });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.schedule.contacts.length, 1);
    const c = r.body.schedule.contacts[0];
    assert.equal(c.email, 'boss@client.co');
    assert.equal(c.name, 'Jane');
    assert.equal(c.unsubscribed, false);
    assert.ok(c.addedAt);
    assert.equal(r.body.schedule.isDefault, true, 'settings never saved');
    assert.equal(r.body.schedule.version, 0);
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.equal(String(row.contacts[0].addedBy), String(owner._id));
    assert.ok(row.contacts[0].consentAt);

    r = await addContact({ email: 'BOSS@client.co', consent: true });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.schedule.contacts.length, 1);
    assert.deepEqual(audits.map((a) => a.action), ['report.contact_add']);
  });

  it('caps at 10 (422 contact_limit), even under a burst', async () => {
    const results = await Promise.all(
      Array.from({ length: 13 }, (_, i) => addContact({ email: `p${i}@client.co`, consent: true }))
    );
    const ok = results.filter((r) => r.statusCode === 200).length;
    const capped = results.filter((r) => r.statusCode === 422);
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.equal(row.contacts.length, 10);
    assert.equal(ok, 10);
    assert.equal(capped.length, 3);
    assert.equal(capped[0].body.code, 'contact_limit');
  });

  it('an unsubscribed address cannot be re-added, even after removal', async () => {
    await addContact({ email: 'gone@client.co', consent: true });
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'gone@client.co' });
    let r = await get();
    assert.equal(r.body.schedule.contacts[0].unsubscribed, true, 'badge shows');
    r = await removeContact('Gone@client.co');
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.schedule.contacts, []);
    r = await addContact({ email: 'gone@client.co', consent: true });
    assert.equal(r.statusCode, 409);
    assert.deepEqual(r.body, { error: 'This person unsubscribed.', code: 'unsubscribed' });
  });

  it('removing an unknown contact is a no-op 200 without an audit', async () => {
    const r = await removeContact('nobody@client.co');
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.schedule.contacts, []);
    assert.equal(audits.length, 0);
  });
});

// ─── Delivery actions ───────────────────────────────────────────

describe('approve, pause, resume, resend', () => {
  // What the reviewer's page shows: the seeded snapshot, no design, no note.
  const reviewed = (extra = {}) => ({ snapshotGeneratedAt: FRESH.toISOString(), designId: null, designVersion: null, commentary: '', ...extra });

  it('approve: 400 bad period or body, 404 none, 409 stale_review, 200 with the delivery, audited', async () => {
    let r = await act('approve', '2026-13', reviewed());
    assert.equal(r.statusCode, 400);
    r = await act('approve', P, reviewed());
    assert.equal(r.statusCode, 404);
    assert.equal(r.body.code, 'not_found');
    await seedSnapshot({ commentary: 'Shown note.' });
    await seedDelivery({ status: 'ready_for_review', preparedAt: FRESH });
    r = await act('approve', P, reviewed({ snapshotGeneratedAt: '2026-11-01T00:00:00.000Z', commentary: 'Shown note.' }));
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'stale_review');
    r = await act('approve', P, reviewed({ commentary: 'An older note.' }));
    assert.equal(r.statusCode, 409, 'the note on the page is not the live one');
    assert.equal(r.body.code, 'stale_review');
    r = await act('approve', P, reviewed({ commentary: 'Shown note.', designId: String(new mongoose.Types.ObjectId()), designVersion: 1 }));
    assert.equal(r.statusCode, 409, 'a design that is not the email design');
    assert.equal(r.body.code, 'stale_review');
    r = await act('approve', P, {});
    assert.equal(r.statusCode, 400);
    // The old body (snapshot time only) is refused: every field is required.
    r = await act('approve', P, { snapshotGeneratedAt: FRESH.toISOString() });
    assert.equal(r.statusCode, 400);
    for (const bad of [{ designId: 'x' }, { designVersion: 1.5 }, { designVersion: '2' }, { commentary: 7 }]) {
      r = await act('approve', P, reviewed({ commentary: 'Shown note.', ...bad }));
      assert.equal(r.statusCode, 400, JSON.stringify(bad));
    }
    assert.equal(audits.length, 0);
    r = await act('approve', P, reviewed({ commentary: 'Shown note.' }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'approved');
    assert.equal(r.body.delivery.approvedByName, owner.email, 'no profile name: the email');
    assert.equal(r.body.delivery.snapshotGeneratedAt, FRESH.toISOString());
    assert.deepEqual(audits.map((a) => a.action), ['report.approve']);
    const d = await ReportDelivery.findOne({ workspaceId: ws._id }).lean();
    assert.equal(d.approvedBinding.commentaryHash, reportEmailService.commentaryHash('Shown note.'));
    r = await act('approve', P, reviewed({ commentary: 'Shown note.' }));
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'invalid_state');
  });

  it('the panel approves with the note GET returns: a month with a note is approvable from the panel', async () => {
    await seedSnapshot({ commentary: 'Panel note.' });
    await seedDelivery({ status: 'ready_for_review', preparedAt: FRESH });
    const g = await get();
    assert.equal(g.body.current.commentary, 'Panel note.');
    const r = await act('approve', P, reviewed({
      snapshotGeneratedAt: g.body.current.snapshotGeneratedAt,
      designId: g.body.current.designId,
      designVersion: null,
      commentary: g.body.current.commentary,
    }));
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.delivery.commentary, 'Panel note.', 'action responses carry the live note too');
  });

  it('approve with the email design: the id and version the page shows must be the live ones', async () => {
    await seedSnapshot();
    await seedDelivery({ status: 'ready_for_review', preparedAt: FRESH });
    const design = await ReportDesign.create({ workspaceId: ws._id, organizationId: org._id, name: 'Monthly', doc: { pages: [] }, version: 5, isDefault: true });
    let r = await act('approve', P, reviewed({ designId: String(design._id), designVersion: 4 }));
    assert.equal(r.statusCode, 409, 'the design was saved again after the page loaded');
    r = await act('approve', P, reviewed());
    assert.equal(r.statusCode, 409, 'the classic layout is not what goes out');
    r = await act('approve', P, reviewed({ designId: String(design._id), designVersion: 5 }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.designId, String(design._id));
  });

  it('pause and resume round trip, audited; resuming a running email is invalid', async () => {
    await seedDelivery({ status: 'ready_for_review' });
    let r = await act('pause', P);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'paused');
    r = await act('pause', P);
    assert.equal(r.statusCode, 409);
    r = await act('resume', P);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'ready_for_review');
    r = await act('resume', P);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'invalid_state');
    assert.deepEqual(audits.map((a) => a.action), ['report.pause', 'report.resume']);
  });

  it('pause ahead of time creates the month paused (this month or next only)', async () => {
    let r = await act('pause', '2026-12');
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'paused');
    assert.equal(r.body.delivery.sendAt, '2027-01-04T13:00:00.000Z');
    r = await act('pause', '2026-01');
    assert.equal(r.statusCode, 404);
  });

  it('resend: 400 without an address, 409 for a row that is not failed or uncertain, 200 sends it', async () => {
    await seedSnapshot();
    await ReportSchedule.create({ workspaceId: ws._id, contacts: [{ email: 'ok@client.co' }, { email: 'maybe@client.co' }], version: 1 });
    await seedDelivery({
      status: 'partially_sent',
      recipients: [
        { email: 'ok@client.co', kind: 'contact', status: 'sent', attempts: 1 },
        { email: 'maybe@client.co', kind: 'contact', status: 'uncertain', attempts: 1 },
      ],
    });
    assert.equal((await act('resend', P, {})).statusCode, 400);
    let r = await act('resend', P, { email: 'ok@client.co' });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'invalid_state');
    r = await act('resend', P, { email: 'Maybe@client.co' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'sent');
    assert.deepEqual(sent.map((m) => m.to), ['maybe@client.co']);
    assert.deepEqual(audits.map((a) => [a.action, a.meta.outcome]), [['report.resend', 'sent']]);
  });

  it('resend: 409 not_recipient for a person removed since the send, 409 link_revoked when the link was turned off', async () => {
    const snap = await seedSnapshot();
    await ReportSchedule.create({ workspaceId: ws._id, contacts: [{ email: 'maybe@client.co' }], version: 1 });
    const { share } = await require('../src/services/reportService').createShare(snap._id, { ttlDays: 90 });
    await seedDelivery({
      status: 'failed',
      shareId: share._id,
      shareTokenEnc: reportEmailService.sealSecret('not-the-token'),
      recipients: [
        { email: 'gone@client.co', kind: 'contact', status: 'uncertain', attempts: 1 },
        { email: 'maybe@client.co', kind: 'contact', status: 'failed', attempts: 1 },
      ],
    });
    let r = await act('resend', P, { email: 'gone@client.co' });
    assert.equal(r.statusCode, 409);
    assert.deepEqual(r.body, { error: 'This person no longer gets this report.', code: 'not_recipient' });
    let g = await get();
    assert.deepEqual(g.body.current.recipients.map((x) => [x.email, x.status]), [['gone@client.co', 'skipped'], ['maybe@client.co', 'failed']], 'a reload shows the settled row');
    assert.equal(g.body.current.status, 'failed');
    await ReportShare.deleteMany({}); // "Stop sharing"
    r = await act('resend', P, { email: 'maybe@client.co' });
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'link_revoked');
    assert.doesNotMatch(r.body.error, /[–—]/);
    assert.equal(await ReportShare.countDocuments({}), 0, 'no new public link');
    assert.equal(sent.length, 0);
    assert.equal(audits.length, 0);
    g = await get();
    assert.equal(g.body.current.status, 'ready_for_review', 'nobody got it: back to review, not cancelled');
    assert.equal(g.body.current.reopenReason, 'link_revoked');
  });

  it('a month back in review because its link was turned off: GET says why, approving clears it', async () => {
    await seedSnapshot();
    await seedDelivery({ status: 'ready_for_review', preparedAt: FRESH, reopenReason: 'link_revoked' });
    controller.clock.now = () => new Date('2026-12-04T15:00:00Z');
    const g = await get();
    assert.equal(g.body.current.status, 'ready_for_review');
    assert.equal(g.body.current.reopenReason, 'link_revoked');
    assert.equal(g.body.current.pausedFrom, null);
    const r = await act('approve', P, reviewed());
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'approved');
    assert.equal(r.body.delivery.reopenReason, null);
    assert.equal((await ReportDelivery.findOne({ workspaceId: ws._id }).lean()).reopenReason, null);
  });

  it('pause holds the retries of a partial send; resume puts it back', async () => {
    await seedDelivery({
      status: 'partially_sent',
      recipients: [
        { email: 'ok@client.co', kind: 'contact', status: 'sent', attempts: 1 },
        { email: 'later@client.co', kind: 'contact', status: 'failed', attempts: 1 },
      ],
    });
    controller.clock.now = () => new Date('2026-12-04T14:00:00Z');
    let r = await act('pause', P);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'paused');
    assert.equal(r.body.delivery.pausedFrom, 'partially_sent', 'the panel can tell held retries from an email not sent yet');
    assert.equal(r.body.delivery.sentCount, 1);
    r = await get();
    assert.equal(r.body.current.status, 'paused');
    assert.equal(r.body.current.pausedFrom, 'partially_sent');
    assert.equal(r.body.nextPeriod, '2026-12', 'the next email is next month');
    r = await act('resume', P);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.delivery.status, 'partially_sent');
    assert.equal(r.body.delivery.pausedFrom, null);
    assert.deepEqual(audits.map((a) => [a.action, a.meta.from || a.meta.to]), [['report.pause', 'partially_sent'], ['report.resume', 'partially_sent']]);
  });
});

// ─── Public unsubscribe ─────────────────────────────────────────

describe('public unsubscribe (handlers)', () => {
  const info = (token) => {
    const res = mkRes();
    return controller.publicUnsubscribeInfo({ params: { token } }, res).then(() => res);
  };
  const post = (token, body = {}) => {
    const res = mkRes();
    return controller.publicUnsubscribe({ params: { token }, body, ip: '198.51.100.7' }, res).then(() => res);
  };

  it('404 for a bad, tampered or orphaned token; never cached', async () => {
    for (const token of ['junk', 'a.b', reportEmailService.signUnsubscribeToken(ws._id, 'a@b.co').slice(0, -2) + 'xx']) {
      const r = await info(token);
      assert.equal(r.statusCode, 404, token);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal((await post(token)).statusCode, 404);
    }
    const orphan = reportEmailService.signUnsubscribeToken(new mongoose.Types.ObjectId(), 'a@b.co');
    assert.equal((await info(orphan)).statusCode, 404);
    assert.equal(await ReportEmailSuppression.countDocuments({}), 0);
  });

  it('shows the brand, the report name and a masked address', async () => {
    await seedSnapshot({ reportTitle: 'Pipedrive and Close' });
    const r = await info(reportEmailService.signUnsubscribeToken(ws._id, 'jane@client.co'));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, {
      brandName: 'Northwind Agency',
      logoUrl: 'https://cdn.example/mark.png',
      workspaceName: 'Pipedrive and Close',
      maskedEmail: 'j***@client.co',
      unsubscribed: false,
    });
  });

  it('a white label agency without a brand of its own has its name here, not ours', async () => {
    brandService.getBrandForOrg = real.getBrandForOrg;
    const entitled = brandService.isWhiteLabelEntitled;
    brandService.isWhiteLabelEntitled = async () => true;
    const r = await info(reportEmailService.signUnsubscribeToken(ws._id, 'jane@client.co')).finally(() => { brandService.isWhiteLabelEntitled = entitled; });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.brandName, org.name);
    assert.doesNotMatch(JSON.stringify(r.body), /suparank/i);
  });

  it('a failed brand lookup shows a neutral sender, never the platform name (review R4-9)', async () => {
    const saved = brandService.getBrandForOrg;
    brandService.getBrandForOrg = async () => { throw new Error('db blip'); };
    try {
      const r = await info(reportEmailService.signUnsubscribeToken(ws._id, 'jane@client.co'));
      assert.equal(r.statusCode, 200);
      assert.equal(r.body.brandName, '');
      assert.equal(r.body.logoUrl, null);
    } finally {
      brandService.getBrandForOrg = saved;
    }
  });

  it('POST suppresses, marks the contact, audits once and is idempotent', async () => {
    await addContact({ email: 'jane@client.co', consent: true });
    const token = reportEmailService.signUnsubscribeToken(ws._id, 'jane@client.co');
    let r = await post(token);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, { unsubscribed: true });
    r = await post(token);
    assert.deepEqual(r.body, { unsubscribed: true });
    const rows = await ReportEmailSuppression.find({}).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'link');
    assert.equal(rows[0].reason, 'unsubscribed');
    assert.equal(String(rows[0].organizationId), String(org._id));
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.ok(row.contacts[0].unsubscribedAt);
    assert.deepEqual(records.map((x) => x.action), ['report.unsubscribe']);
    assert.equal((await info(token)).body.unsubscribed, true);
  });

  it('the RFC 8058 one-click body is recorded as one_click', async () => {
    const token = reportEmailService.signUnsubscribeToken(ws._id, 'm@client.co');
    await post(token, { 'List-Unsubscribe': 'One-Click' });
    assert.equal((await ReportEmailSuppression.findOne({}).lean()).source, 'one_click');
  });

  it('a token for one workspace never suppresses another', async () => {
    const other = await Workspace.create({ workspaceNumber: 399999, userId: owner._id, organizationId: org._id, name: 'Other' });
    await post(reportEmailService.signUnsubscribeToken(ws._id, 'x@client.co'));
    assert.equal(await reportEmailService.isSuppressed(other._id, 'x@client.co'), false);
    assert.equal(await reportEmailService.isSuppressed(ws._id, 'x@client.co'), true);
  });
});

describe('public unsubscribe over HTTP (real router)', () => {
  let server;
  let base;
  before(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/public', require('../src/routes/publicRoutes'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${server.address().port}/api/public/report-email/unsubscribe`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('a mail client one-click POST (form body) unsubscribes', async () => {
    const token = reportEmailService.signUnsubscribeToken(ws._id, 'oneclick@client.co');
    const r = await fetch(`${base}/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '192.0.2.1' },
      body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { unsubscribed: true });
    assert.equal((await ReportEmailSuppression.findOne({ email: 'oneclick@client.co' }).lean()).source, 'one_click');
  });

  it('is rate-limited per IP', async () => {
    const token = reportEmailService.signUnsubscribeToken(ws._id, 'flood@client.co');
    let limited = null;
    for (let i = 0; i < 70 && !limited; i += 1) {
      const r = await fetch(`${base}/${token}`, { headers: { 'X-Forwarded-For': '192.0.2.99' } });
      if (r.status === 429) limited = r;
    }
    assert.ok(limited, 'a flood from one address is stopped');
    assert.equal((await limited.json()).error, 'rate_limited');
    const other = await fetch(`${base}/${token}`, { headers: { 'X-Forwarded-For': '192.0.2.100' } });
    assert.equal(other.status, 200, 'another address is unaffected');
  });
});

// ─── Route wiring ───────────────────────────────────────────────

describe('route wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const routeLine = (method, p) => src.split('\n').find((l) => l.startsWith(`router.${method}('/:workspaceNumber${p}',`));

  it('reads need members:read, every change members:manage, nothing spends credits', () => {
    const expected = [
      ['get', '/report-email', "rp('members', 'read')", 'getReportEmail'],
      ['put', '/report-email', "rp('members', 'manage')", 'updateSettings'],
      ['post', '/report-email/contacts', "rp('members', 'manage')", 'addContact'],
      ['delete', '/report-email/contacts/:email', "rp('members', 'manage')", 'removeContact'],
      ['post', '/report-email/deliveries/:period/approve', "rp('members', 'manage')", 'approve'],
      ['post', '/report-email/deliveries/:period/pause', "rp('members', 'manage')", 'pause'],
      ['post', '/report-email/deliveries/:period/resume', "rp('members', 'manage')", 'resume'],
      ['post', '/report-email/deliveries/:period/recipients/resend', "rp('members', 'manage')", 'resend'],
    ];
    for (const [method, p, gate, handler] of expected) {
      const line = routeLine(method, p);
      assert.ok(line, `missing route ${method.toUpperCase()} ${p}`);
      assert.ok(line.includes(`rwr, ${gate}, reportDeliveryController.${handler})`), `${method} ${p} gate`);
      assert.ok(!/\brc\(|\brf\(/.test(line), `${method} ${p} must stay free and ungated`);
    }
  });

  it('the public routes are mounted with the per-IP limiter', () => {
    const router = require('../src/routes/publicRoutes');
    const layers = router.stack.filter((l) => l.route && l.route.path === '/report-email/unsubscribe/:token');
    const methods = layers.flatMap((l) => Object.keys(l.route.methods)).sort();
    assert.deepEqual(methods, ['get', 'post']);
    for (const l of layers) assert.equal(l.route.stack.length, 2, 'limiter + handler');
  });

  it('index.js runs the hourly tick at :20 UTC instead of the 1st-of-month job', () => {
    const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    assert.ok(!index.includes("'30 3 1 * *'"), 'the old monthly cron is gone');
    assert.ok(!index.includes('runMonthlyReports'));
    const at = index.indexOf("cron.schedule('20 * * * *'");
    assert.ok(at > 0, 'hourly tick scheduled');
    const block = index.slice(at, index.indexOf('}, {', at) + 40);
    assert.match(block, /monthlyReportServiceForCron\.tick\(/);
    assert.match(block, /timezone: 'Etc\/UTC'/);
    assert.match(block, /readyState !== 1/);
  });
});
