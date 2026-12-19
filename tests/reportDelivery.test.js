/**
 * Report Builder v2: the monthly report email against a REAL (in-memory)
 * MongoDB. Only the edges are faked: the SMTP send, the tenant base URL,
 * the brand, the kill switch, audits and the Search Console refresh.
 * Snapshots, shares, designs and templates are the real services.
 *
 * Period 2026-11, default schedule: review Dec 3 13:00 UTC, send Dec 4
 * 13:00 UTC, expiry Dec 18 13:00 UTC. Ticks run at :20.
 *
 * Covers the lead's list: concurrent ticks send once per recipient; a
 * crash after a claim ends 'uncertain' and is never resent; a transport
 * error is 'failed', retried, at most 3 attempts; a binding mismatch blocks
 * the send; paused and expired never send; a legacy reportEmailedAt is
 * 'sent' with no email; suppression; the kill switch; member email
 * preference; locked workspace; no_data; a stale snapshot regenerated in
 * prepare. Plus the review digest (one per org), the send-day reminder,
 * approval binding, default design on the link, share reuse on retries,
 * manual resend, org eligibility, and deletion/export wiring.
 *
 * Review fixes: every send pass re-checks who is eligible (removed
 * contacts, removed or locked logins, email preference, includeMembers,
 * ownerCopy; a re-approval never adds people after anyone got it); a
 * partial or failed send can be paused; approve binds exactly what the
 * reviewer saw; a revoked link is never published again; a late send-day
 * change or a late "turn on" never sends in the past or early; the
 * workspace export leaves out contact names.
 *
 * Regression fixes: a refused Send again (unsubscribed, removed, link gone)
 * settles the row (uncertain too) and the delivery; a link turned off or
 * replaced before anyone got the email sends the month back to review
 * (reopenReason, one digest) instead of ending it; turning approval off in
 * the same save that turns emails off approves nothing.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');

// These suites model months from 2026; open the launch cutoff (default 2026-12) for them.
process.env.REPORT_EMAIL_FIRST_PERIOD = process.env.REPORT_EMAIL_FIRST_PERIOD || '2000-01';
const assert = require('node:assert/strict');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Subscription = require('../src/models/Subscription');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const OrgMember = require('../src/models/OrgMember');
const User = require('../src/models/User');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportSchedule = require('../src/models/ReportSchedule');
const ReportDelivery = require('../src/models/ReportDelivery');
const ReportEmailSuppression = require('../src/models/ReportEmailSuppression');
const ReportShare = require('../src/models/ReportShare');
const ReportDesign = require('../src/models/ReportDesign');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');

const svc = require('../src/services/monthlyReportService');
const reportEmailService = require('../src/services/reportEmailService');
const reportService = require('../src/services/reportService');
const reportDesignService = require('../src/services/reportDesignService');
const domainService = require('../src/services/domainService');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');
const systemSettingsService = require('../src/services/systemSettingsService');
const auditService = require('../src/services/auditService');
const emailService = require('../src/utils/emailService');
const gscService = require('../src/services/gscService');
const deletionService = require('../src/services/deletionService');
const exportService = require('../src/services/exportService');

const P = '2026-11';
const FRESH = new Date('2026-12-03T05:00:00Z'); // after the month's data is complete
const DAY2 = new Date('2026-12-02T13:20:00Z');
const REVIEW = new Date('2026-12-03T13:20:00Z');
const SEND = new Date('2026-12-04T13:20:00Z');
const at = (d, minutes) => new Date(d.getTime() + minutes * 60 * 1000);
const hours = (d, h) => at(d, h * 60);

const real = {};
let state;
let seq = 0;

before(async () => {
  real.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = 'report-delivery-test-secret';
  await connect();
  await Promise.all([
    ReportDelivery.init(),
    ReportSchedule.init(),
    ReportEmailSuppression.init(),
    ReportSnapshot.init(),
    ReportShare.init(),
    User.init(),
    Workspace.init(),
  ]);
  Object.assign(real, {
    sendEmail: emailService.sendEmail,
    resolveBaseUrl: domainService.resolveBaseUrl,
    getBrandForOrg: brandService.getBrandForOrg,
    isFlagLive: flagService.isFlagLive,
    getSettings: systemSettingsService.getSettings,
    record: auditService.record,
    refreshSiteStats: gscService.refreshSiteStats,
    consoleError: console.error,
  });
});

after(async () => {
  if (real.ACCESS_TOKEN_SECRET === undefined) delete process.env.ACCESS_TOKEN_SECRET;
  else process.env.ACCESS_TOKEN_SECRET = real.ACCESS_TOKEN_SECRET;
  await disconnect();
});

beforeEach(async () => {
  await clear();
  state = {
    sent: [],
    sendImpl: null,
    emailsOn: true,
    audits: [],
    refreshed: [],
    refreshImpl: null,
    errors: [],
  };
  emailService.sendEmail = async (o) => {
    if (state.sendImpl) await state.sendImpl(o);
    state.sent.push(o);
    return { messageId: `<m${state.sent.length}@test>` };
  };
  domainService.resolveBaseUrl = async () => 'https://agency.example';
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'Agency', primaryColor: '#123456' }, entitled: false });
  flagService.isFlagLive = async () => false;
  systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: state.emailsOn });
  auditService.record = (e) => {
    state.audits.push(e);
  };
  gscService.refreshSiteStats = async (siteId) => {
    state.refreshed.push(String(siteId));
    if (state.refreshImpl) await state.refreshImpl(siteId);
  };
  console.error = (...args) => {
    state.errors.push(args.join(' '));
    if (process.env.DEBUG_REPORT_EMAIL) real.consoleError(...args);
  };
});

afterEach(() => {
  emailService.sendEmail = real.sendEmail;
  domainService.resolveBaseUrl = real.resolveBaseUrl;
  brandService.getBrandForOrg = real.getBrandForOrg;
  flagService.isFlagLive = real.isFlagLive;
  systemSettingsService.getSettings = real.getSettings;
  auditService.record = real.record;
  gscService.refreshSiteStats = real.refreshSiteStats;
  console.error = real.consoleError;
});

// ─── Seeding ────────────────────────────────────────────────────

function reportData(name, extra = {}) {
  return {
    workspaceName: name,
    reportTitle: name,
    content: { total: 3, createdInPeriod: 1, avgScore: 70, scoredCount: 2, topContent: [] },
    tracker: null,
    gsc: { sites: 1, clicks: 120, impressions: 4000, avgCtr: 3, avgPosition: 9.1, ratesWeighted: true },
    outcomes: null,
    ...extra,
  };
}

async function mkUser(email, extra = {}) {
  seq += 1;
  return User.create({ userId: 900000 + seq, email, status: 'active', preferences: { emailNotifications: true }, ...extra });
}

async function seedOrg({ paid = true, lifecycleStatus = 'active', ownerExtra = {} } = {}) {
  seq += 1;
  const owner = await mkUser(`owner${seq}@agency.co`, ownerExtra);
  const org = await Organization.create({ name: `Agency ${seq}`, slug: `agency-${seq}`, ownerId: owner._id, lifecycleStatus });
  if (paid) await Subscription.create({ organizationId: org._id, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: `sub_test_${seq}` });
  return { owner, org };
}

async function seedWorkspace({ owner, org }, { name, locked = false, clientLocked = false, snapshot = 'fresh', data } = {}) {
  seq += 1;
  const wsName = name || `Client ${seq}`;
  const ws = await Workspace.create({
    workspaceNumber: 100000 + seq,
    userId: owner._id,
    organizationId: org._id,
    name: wsName,
    locked,
    clientLocked,
  });
  if (snapshot) {
    await ReportSnapshot.create({
      workspaceId: ws._id,
      organizationId: org._id,
      period: P,
      generatedAt: snapshot === 'fresh' ? FRESH : snapshot,
      data: data || reportData(wsName),
    });
  }
  return ws;
}

async function addClientMember(ws, org, email, { userExtra = {}, memberExtra = {}, orgMemberExtra = {} } = {}) {
  const u = await mkUser(email, userExtra);
  // A client is an 'assigned' viewer of the org plus a 'client' grant on the
  // workspace (inviteService). The org row is what resolveRecipients checks.
  await OrgMember.create({
    organizationId: org._id,
    ownerId: org.ownerId,
    userId: u._id,
    email,
    role: 'viewer',
    accessScope: 'assigned',
    status: 'active',
    ...orgMemberExtra,
  });
  await WorkspaceMember.create({
    workspaceId: ws._id,
    organizationId: org._id,
    userId: u._id,
    email,
    role: 'client',
    status: 'active',
    ...memberExtra,
  });
  return u;
}

async function setSchedule(ws, fields) {
  return ReportSchedule.findOneAndUpdate(
    { workspaceId: ws._id },
    { $set: { organizationId: ws.organizationId, version: 1, ...fields } },
    { upsert: true, new: true }
  ).lean();
}

const contact = (email) => ({ email, name: null, addedAt: new Date('2026-11-01'), consentAt: new Date('2026-11-01'), unsubscribedAt: null });
// The approve body: what the reviewer saw (the seeded snapshot, the classic
// layout, no note) unless a test says otherwise.
const seen = (extra = {}) => ({ snapshotGeneratedAt: FRESH.toISOString(), designId: null, designVersion: null, commentary: '', ...extra });
const delivery = (ws) => ReportDelivery.findOne({ workspaceId: ws._id, period: P }).lean();
const clientEmails = () => state.sent.filter((o) => / report$/.test(o.subject));
const digests = () => state.sent.filter((o) => !/ report$/.test(o.subject));
const to = (list) => list.map((o) => o.to).sort();
const tick = (now) => svc.tick({ now });

// ─── Happy path ────────────────────────────────────────────────

describe('virtual defaults: auto-send on the 4th with a heads-up the day before', () => {
  it('prepares on the 3rd, tells the owner, sends on the 4th to the client member and the owner copy, once', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o, { name: 'Pipedrive' });
    await addClientMember(ws, o.org, 'client@corp.co');

    let r = await tick(DAY2);
    assert.equal(await ReportDelivery.countDocuments({}), 0, 'nothing before the review day');
    assert.equal(r.orgs, 1);

    r = await tick(REVIEW);
    let d = await delivery(ws);
    assert.equal(d.status, 'approved');
    assert.equal(d.autoApproved, true);
    assert.equal(d.sendAt.toISOString(), '2026-12-04T13:00:00.000Z');
    assert.equal(d.reviewAt.toISOString(), '2026-12-03T13:00:00.000Z');
    assert.equal(d.expireAt.toISOString(), '2026-12-18T13:00:00.000Z');
    assert.ok(d.approvedBinding && d.approvedBinding.snapshotGeneratedAt);
    assert.equal(clientEmails().length, 0, 'nothing to clients before the send day');
    assert.equal(digests().length, 1, 'one heads-up');
    assert.equal(digests()[0].to, o.owner.email);
    assert.equal(digests()[0].subject, '1 client report sends tomorrow');
    assert.ok(digests()[0].html.includes('Sends tomorrow. Pause if needed.'));
    assert.ok(digests()[0].html.includes(`/workspace/${ws.workspaceNumber}/performance-cards?period=2026-11&amp;review=1`));
    assert.equal(r.prepared, 1);

    r = await tick(SEND);
    d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.deepEqual(to(clientEmails()), ['client@corp.co', o.owner.email].sort());
    const urls = new Set(clientEmails().map((e) => e.html.match(/https:\/\/agency\.example\/r\/[0-9a-f]{64}/)[0]));
    assert.equal(urls.size, 1, 'everyone gets the one share link');
    assert.equal(await ReportShare.countDocuments({}), 1);
    const member = clientEmails().find((e) => e.to === 'client@corp.co');
    const owner = clientEmails().find((e) => e.to === o.owner.email);
    assert.ok(member.headers['List-Unsubscribe'].startsWith('<https://agency.example/api/public/report-email/unsubscribe/'));
    assert.equal(member.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.equal(owner.headers, undefined, 'owner copy: no unsubscribe');
    assert.equal(member.subject, 'Pipedrive: your November 2026 report');
    assert.ok((await ReportSnapshot.findOne({ workspaceId: ws._id })).reportEmailedAt, 'legacy marker kept up');
    assert.equal(r.emailed, 2);
    const audit = state.audits.filter((a) => a.action === 'report.email_sent');
    assert.equal(audit.length, 1);
    assert.equal(audit[0].meta.sent, 2);

    const before = state.sent.length;
    await tick(hours(SEND, 1));
    await tick(hours(SEND, 30));
    assert.equal(state.sent.length, before, 'never again');
  });

  it('a schedule that is off creates nothing and sends nothing', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { enabled: false });
    await tick(REVIEW);
    await tick(SEND);
    assert.equal(await ReportDelivery.countDocuments({}), 0);
    assert.equal(state.sent.length, 0);
  });

  it('a custom send day moves both the review and the send', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { sendDay: 10 });
    await tick(SEND);
    assert.equal(await ReportDelivery.countDocuments({}), 0, 'not yet on the 4th');
    await tick(new Date('2026-12-09T13:20:00Z'));
    const d = await delivery(ws);
    assert.equal(d.status, 'approved');
    assert.equal(d.sendAt.toISOString(), '2026-12-10T13:00:00.000Z');
    await tick(new Date('2026-12-10T13:20:00Z'));
    assert.equal((await delivery(ws)).status, 'sent');
  });

  it('catch-up: a missed send day is sent on the next tick, without a heads-up after the fact', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(hours(SEND, 5)); // the server was down on the 3rd and 4th
    assert.equal((await delivery(ws)).status, 'sent');
    assert.equal(digests().length, 0, 'no "sends tomorrow" after the send time');
    assert.deepEqual(to(clientEmails()), [o.owner.email]);
  });
});

// ─── Approval ──────────────────────────────────────────────────

describe('approval on', () => {
  async function setup() {
    const o = await seedOrg();
    const admin = await mkUser('admin@agency.co');
    await OrgMember.create({ organizationId: o.org._id, ownerId: o.owner._id, userId: admin._id, email: admin.email, role: 'admin', accessScope: 'all' });
    const scoped = await mkUser('scoped@agency.co');
    await OrgMember.create({ organizationId: o.org._id, ownerId: o.owner._id, userId: scoped._id, email: scoped.email, role: 'admin', accessScope: 'assigned' });
    const editor = await mkUser('editor@agency.co');
    await OrgMember.create({ organizationId: o.org._id, ownerId: o.owner._id, userId: editor._id, email: editor.email, role: 'editor' });
    const quiet = await mkUser('quiet@agency.co', { preferences: { emailNotifications: false } });
    await OrgMember.create({ organizationId: o.org._id, ownerId: o.owner._id, userId: quiet._id, email: quiet.email, role: 'admin' });
    const wsA = await seedWorkspace(o, { name: 'Acme' });
    const wsB = await seedWorkspace(o, { name: 'Bolt' });
    for (const ws of [wsA, wsB]) {
      await setSchedule(ws, { requireApproval: true, ownerCopy: false, contacts: [contact(`ceo@${ws.name.toLowerCase()}.co`)] });
    }
    return { ...o, admin, wsA, wsB };
  }

  it('one review digest per org to the owner and full admins; nothing sends until approved; one reminder', async () => {
    const { owner, admin, wsA, wsB } = await setup();
    await tick(REVIEW);
    for (const ws of [wsA, wsB]) assert.equal((await delivery(ws)).status, 'ready_for_review');
    assert.deepEqual(to(digests()), [admin.email, owner.email].sort(), 'owner + full admin; not scoped, editor or opted out');
    assert.equal(digests()[0].subject, '2 client reports are ready to review');
    assert.ok(digests()[0].html.includes('Acme') && digests()[0].html.includes('Bolt'), 'both clients in ONE email');
    assert.doesNotMatch(digests()[0].html, /\/approve|\/pause/, 'no state-changing GET links');

    await tick(at(REVIEW, 60));
    assert.equal(digests().length, 2, 'no second review digest');

    state.sent = [];
    await tick(SEND);
    assert.equal(clientEmails().length, 0, 'not approved: nothing sends');
    assert.equal(digests().length, 2, 'one reminder each to owner and admin');
    assert.equal(digests()[0].subject, '2 client reports still need approval');
    await tick(hours(SEND, 1));
    await tick(hours(SEND, 2));
    assert.equal(digests().length, 2, 'the reminder goes once');
  });

  it('approve binds what was reviewed: a stale snapshot answers 409, the right one sends', async () => {
    const { wsA } = await setup();
    await tick(REVIEW);
    await assert.rejects(
      svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen({ snapshotGeneratedAt: '2026-11-20T00:00:00.000Z' }), userId: null, now: at(REVIEW, 30) }),
      (e) => e.status === 409 && e.code === 'stale_review'
    );
    await assert.rejects(
      svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen({ snapshotGeneratedAt: 'nope' }) }),
      (e) => e.status === 400
    );
    const approver = await mkUser('approver@agency.co', { profile: { name: 'Ana Lee' } });
    const d = await svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen(), userId: approver._id, now: at(REVIEW, 30) });
    assert.equal(d.status, 'approved');
    assert.equal(d.approvedByName, 'Ana Lee');
    assert.equal(d.autoApproved, false);
    assert.equal(d.approvedBinding.snapshotGeneratedAt.toISOString(), FRESH.toISOString());
    await assert.rejects(
      svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen() }),
      (e) => e.code === 'invalid_state',
      'approving twice is an invalid state'
    );

    await tick(SEND);
    assert.equal((await delivery(wsA)).status, 'sent');
    assert.deepEqual(to(clientEmails()), ['ceo@acme.co']);
  });

  it('a note edited after approval blocks the send, asks again once, and sends after re-approval', async () => {
    const { wsA } = await setup();
    await tick(REVIEW);
    await svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen(), now: at(REVIEW, 30) });
    await reportService.updateCommentary(wsA._id, P, 'A new note nobody approved.');
    state.sent = [];

    const r = await tick(SEND);
    let d = await delivery(wsA);
    assert.equal(clientEmails().length, 0, 'the changed report is not sent');
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.changedAfterApproval, true);
    assert.equal(d.approvedAt, null);
    assert.equal(r.blocked, 1);
    // One digest per org: Acme's change rides with Bolt's send-day reminder.
    const told = digests().filter((e) => e.html.includes('Changed after approval'));
    assert.equal(told.length, 2, 'owner and admin told');
    assert.equal(told[0].subject, '2 client reports need a look');
    assert.ok(told[0].html.includes('Still needs approval'), "Bolt's reminder in the same email");
    const digestCount = digests().length;
    await tick(hours(SEND, 1));
    assert.equal(digests().filter((e) => e.html.includes('Changed after approval')).length, 2, 'told once');
    assert.equal(digests().length, digestCount, 'the change notice stands in for the reminder: no extra digest');

    d = await svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen({ commentary: 'A new note nobody approved.' }), now: hours(SEND, 1) });
    assert.equal(d.changedAfterApproval, false);
    await tick(hours(SEND, 2));
    assert.deepEqual(to(clientEmails()), ['ceo@acme.co']);
  });

  it('a regenerated snapshot or a new default design after approval also blocks the send', async () => {
    const { wsA, wsB, org } = await setup();
    await tick(REVIEW);
    await svc.approveDelivery({ workspaceId: wsA._id, period: P, ...seen(), now: at(REVIEW, 30) });
    await svc.approveDelivery({ workspaceId: wsB._id, period: P, ...seen(), now: at(REVIEW, 30) });
    await ReportSnapshot.updateOne({ workspaceId: wsA._id, period: P }, { $set: { generatedAt: at(REVIEW, 90) } });
    const design = await ReportDesign.create({ workspaceId: wsB._id, organizationId: org._id, name: 'New look', doc: reportDesignService.emptyDoc() });
    await reportDesignService.setDefault(wsB._id, design._id);
    state.sent = [];
    await tick(SEND);
    assert.equal(clientEmails().length, 0);
    assert.equal((await delivery(wsA)).status, 'ready_for_review');
    const b = await delivery(wsB);
    assert.equal(b.status, 'ready_for_review');
    assert.equal(String(b.designId), String(design._id), 'the review now points at the new design');
  });

  it('approve binds what the reviewer saw: a note, email design or design version changed since the page loaded answers 409', async () => {
    const { wsA, org } = await setup();
    await reportService.updateCommentary(wsA._id, P, 'Reviewed note.');
    const designA = await ReportDesign.create({ workspaceId: wsA._id, organizationId: org._id, name: 'A', doc: reportDesignService.emptyDoc(), version: 2 });
    await reportDesignService.setDefault(wsA._id, designA._id);
    await tick(REVIEW);
    // What the reviewer's page shows.
    const page = seen({ designId: String(designA._id), designVersion: 2, commentary: 'Reviewed note.' });
    const approve = (body) => svc.approveDelivery({ workspaceId: wsA._id, period: P, ...body, now: at(REVIEW, 30) });
    const stale = (e) => e.status === 409 && e.code === 'stale_review';

    // A colleague rewrites the note after the page loaded (generatedAt stays).
    await reportService.updateCommentary(wsA._id, P, 'A note nobody reviewed.');
    await assert.rejects(approve(page), stale, 'the note changed');
    await reportService.updateCommentary(wsA._id, P, 'Reviewed note.');

    // An editor makes another design the email design.
    const designB = await ReportDesign.create({ workspaceId: wsA._id, organizationId: org._id, name: 'B', doc: reportDesignService.emptyDoc() });
    await reportDesignService.setDefault(wsA._id, designB._id);
    await assert.rejects(approve(page), stale, 'the email design changed');
    await reportDesignService.setDefault(wsA._id, designA._id);

    // The design was edited (a new version) after the page loaded.
    await ReportDesign.updateOne({ _id: designA._id }, { $set: { version: 3 } });
    await assert.rejects(approve(page), stale, 'the design was edited');
    // Approving from a design that is not the email design.
    await assert.rejects(approve({ ...page, designId: String(designB._id), designVersion: 1 }), stale);
    // Every field is required.
    for (const missing of ['designId', 'designVersion', 'commentary']) {
      const body = { ...page, designVersion: 3 };
      delete body[missing];
      await assert.rejects(approve(body), (e) => e.status === 400, missing);
    }
    await assert.rejects(approve({ ...page, designId: 'not-an-id' }), (e) => e.status === 400);
    assert.equal((await delivery(wsA)).status, 'ready_for_review', 'nothing was approved');

    const d = await approve({ ...page, designVersion: 3 });
    assert.equal(d.status, 'approved');
    assert.equal(d.approvedBinding.snapshotGeneratedAt.toISOString(), FRESH.toISOString());
    assert.equal(d.approvedBinding.commentaryHash, reportEmailService.commentaryHash('Reviewed note.'));
    assert.equal(String(d.approvedBinding.designId), String(designA._id));
    assert.equal(d.approvedBinding.designVersion, 3);
    await tick(SEND);
    assert.equal((await delivery(wsA)).status, 'sent', 'what was reviewed is what goes out');
    assert.deepEqual(to(clientEmails()), ['ceo@acme.co']);
  });

  // ─── Approval bound to what the client sees (designSig) ──────────

  const TWO_TEXTS = {
    format: 'a4-portrait',
    pages: [
      {
        id: 'p1',
        blocks: [
          { id: 't1', type: 'text', x: 40, y: 40, w: 400, h: 60, props: { text: 'Monthly results' } },
          { id: 't2', type: 'text', x: 40, y: 120, w: 400, h: 60, props: { text: 'Clicks grew' } },
        ],
      },
    ],
  };

  /** A default design for `ws`, reviewed and approved at version 1. */
  async function approvedWithDesign(ws, org) {
    const design = await ReportDesign.create({ workspaceId: ws._id, organizationId: org._id, name: 'Look', doc: reportDesignService.sanitizeDoc(TWO_TEXTS), version: 1 });
    await reportDesignService.setDefault(ws._id, design._id);
    return design;
  }
  const approveSeen = (ws, design) =>
    svc.approveDelivery({ workspaceId: ws._id, period: P, ...seen({ designId: String(design._id), designVersion: 1 }), now: at(REVIEW, 30) });
  /** Save `edit(doc)` through the editor path (a new design version). */
  async function editDesign(ws, design, edit) {
    const stored = await ReportDesign.findById(design._id).lean();
    const doc = JSON.parse(JSON.stringify(stored.doc));
    edit(doc);
    const saved = await reportDesignService.updateDesign(ws._id, String(design._id), { version: stored.version, doc, editorSchema: 2 }, null);
    assert.equal(saved.version, stored.version + 1, 'a new design version');
  }

  it('edits no client sees after approval (a guide, a layer name, a group, a lock) keep it: the email sends', async () => {
    const { wsA, org } = await setup();
    const design = await approvedWithDesign(wsA, org);
    await tick(REVIEW);
    const d = await approveSeen(wsA, design);
    assert.equal(d.approvedBinding.designSig, reportDesignService.publicSignature(reportDesignService.sanitizeDoc(TWO_TEXTS)));
    await editDesign(wsA, design, (doc) => {
      doc.pages[0].guides = [{ axis: 'x', pos: 40 }];
      doc.pages[0].blocks[0].name = 'Headline';
      doc.pages[0].blocks[0].groupId = 'g_card';
      doc.pages[0].blocks[1].groupId = 'g_card';
      doc.pages[0].blocks[1].locked = true;
    });
    const stored = (await ReportDesign.findById(design._id).lean()).doc;
    assert.equal(stored.pages[0].guides.length, 1, 'the editor-only edits were saved');
    assert.equal(stored.pages[0].blocks[0].groupId, 'g_card');
    state.sent = [];
    await tick(SEND);
    assert.equal((await delivery(wsA)).status, 'sent');
    assert.deepEqual(to(clientEmails()), ['ceo@acme.co']);
  });

  it('a text change or a newly hidden block after approval sends the email back to review', async () => {
    const { wsA, wsB, org } = await setup();
    const designA = await approvedWithDesign(wsA, org);
    const designB = await approvedWithDesign(wsB, org);
    await tick(REVIEW);
    await approveSeen(wsA, designA);
    await approveSeen(wsB, designB);
    await editDesign(wsA, designA, (doc) => {
      doc.pages[0].blocks[1].props.text = 'Clicks fell';
    });
    await editDesign(wsB, designB, (doc) => {
      doc.pages[0].blocks[1].hidden = true;
    });
    state.sent = [];
    await tick(SEND);
    assert.equal(clientEmails().length, 0, 'nothing the reviewer did not see goes out');
    for (const ws of [wsA, wsB]) {
      const d = await delivery(ws);
      assert.equal(d.status, 'ready_for_review');
      assert.equal(d.changedAfterApproval, true);
      assert.equal(d.approvedBinding, null);
    }
  });

  it('v3: a report params change after approval (client name, a goal) sends it back to review; a recipe or field label change keeps it', async () => {
    const { wsA, wsB, org } = await setup();
    // B starts with a field so its label can change later.
    const designA = await approvedWithDesign(wsA, org);
    const withField = reportDesignService.sanitizeDoc({ ...TWO_TEXTS, params: { fields: [{ key: 'contact', label: 'Contact', value: 'Dana' }] } });
    const designB = await ReportDesign.create({ workspaceId: wsB._id, organizationId: org._id, name: 'Look', doc: withField, version: 1 });
    await reportDesignService.setDefault(wsB._id, designB._id);
    await tick(REVIEW);
    await approveSeen(wsA, designA);
    await approveSeen(wsB, designB);
    await editDesign(wsA, designA, (doc) => {
      doc.params = { client: 'Acme Corp', preparedFor: '', goals: [{ metric: 'gsc.clicks', target: 20000 }], fields: [] };
    });
    await editDesign(wsB, designB, (doc) => {
      doc.recipe = { scenario: 'monthly', style: 'clean', detail: 'standard', sections: ['summary'] };
      doc.params.fields[0].label = 'Client contact';
    });
    state.sent = [];
    await tick(SEND);
    const a = await delivery(wsA);
    assert.equal(a.status, 'ready_for_review', 'the client would see another name and a goal line');
    assert.equal(a.changedAfterApproval, true);
    assert.equal((await delivery(wsB)).status, 'sent', 'a recipe and a field label are editor-only');
    assert.deepEqual(to(clientEmails()), ['ceo@bolt.co']);
  });

  it('v3: the email names the report with the design\'s own client name (params.client)', async () => {
    const { wsA, org } = await setup();
    const doc = reportDesignService.sanitizeDoc({ ...TWO_TEXTS, params: { client: '  Acme Corporation  ' } });
    const design = await ReportDesign.create({ workspaceId: wsA._id, organizationId: org._id, name: 'Look', doc, version: 1 });
    await reportDesignService.setDefault(wsA._id, design._id);
    await tick(REVIEW);
    await approveSeen(wsA, design);
    state.sent = [];
    await tick(SEND);
    const mail = clientEmails().find((o) => (Array.isArray(o.to) ? o.to : [o.to]).some((t) => String(t).includes('ceo@acme.co')));
    assert.ok(mail, 'the client email went out');
    assert.ok(mail.html.includes('Acme Corporation'), 'the report name is the design\'s client name, trimmed');
  });

  it('an approval stamped before designSig existed still compares design versions', async () => {
    const { wsA, wsB, org } = await setup();
    const designA = await approvedWithDesign(wsA, org);
    const designB = await approvedWithDesign(wsB, org);
    await tick(REVIEW);
    await approveSeen(wsA, designA);
    await approveSeen(wsB, designB);
    await ReportDelivery.updateMany({ workspaceId: { $in: [wsA._id, wsB._id] }, period: P }, { $unset: { 'approvedBinding.designSig': 1 } });
    assert.equal((await delivery(wsA)).approvedBinding.designSig, undefined, 'a legacy binding');
    // A guide only, but a new version: the legacy binding sees a change.
    await editDesign(wsA, designA, (doc) => {
      doc.pages[0].guides = [{ axis: 'y', pos: 200 }];
    });
    state.sent = [];
    await tick(SEND);
    const a = await delivery(wsA);
    assert.equal(a.status, 'ready_for_review');
    assert.equal(a.changedAfterApproval, true);
    // The same version: the legacy binding still matches and sends.
    assert.equal((await delivery(wsB)).status, 'sent');
    assert.deepEqual(to(clientEmails()), ['ceo@bolt.co']);
  });

  it('approval off: a change after the auto-approval re-binds and sends what is current', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    await reportService.updateCommentary(ws._id, P, 'Updated note.');
    await tick(SEND);
    const d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.equal(d.approvedBinding.commentaryHash, reportEmailService.commentaryHash('Updated note.'));
  });

  it('turning approval on after an auto-approval holds the send for a human', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    await setSchedule(ws, { requireApproval: true });
    await tick(SEND);
    assert.equal(clientEmails().length, 0);
    assert.equal((await delivery(ws)).status, 'ready_for_review');
  });
});

// ─── At most once ──────────────────────────────────────────────

describe('at most once per recipient', () => {
  async function setup({ contacts = ['a@c.co', 'b@c.co', 'c@c.co'] } = {}) {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, includeMembers: false, contacts: contacts.map(contact) });
    await tick(REVIEW);
    return { ...o, ws };
  }

  it('two ticks at the same moment send each recipient exactly once', async () => {
    const { ws } = await setup();
    state.sendImpl = () => new Promise((r) => setTimeout(r, 5));
    await Promise.all([tick(SEND), tick(SEND), tick(SEND)]);
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'b@c.co', 'c@c.co']);
    assert.equal((await delivery(ws)).status, 'sent');
  });

  it('two instances working the same claimed delivery still send each recipient once', async () => {
    const { ws } = await setup();
    const claimed = await ReportDelivery.findOneAndUpdate(
      { workspaceId: ws._id },
      { $set: { status: 'sending', leaseUntil: at(SEND, 15), leaseOwner: svc.LEASE_OWNER } },
      { new: true }
    ).lean();
    state.sendImpl = () => new Promise((r) => setTimeout(r, 5));
    await Promise.all([
      svc.sendDelivery(claimed, { now: SEND, result: {}, prevStatus: 'approved' }),
      svc.sendDelivery(claimed, { now: SEND, result: {}, prevStatus: 'approved' }),
    ]);
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'b@c.co', 'c@c.co']);
  });

  it('a crash after a claim leaves the row uncertain: never resent automatically, a manual resend sends it once', async () => {
    const { ws } = await setup();
    // What a process that died mid-send leaves behind: a has its email, b was
    // claimed (the mail server may have taken it), c was never reached.
    await ReportDelivery.updateOne(
      { workspaceId: ws._id },
      {
        $set: {
          status: 'sending',
          leaseOwner: 'dead-instance',
          leaseUntil: at(SEND, 15),
          recipients: [
            { email: 'a@c.co', kind: 'contact', status: 'sent', attempts: 1, claimedAt: SEND, sentAt: SEND },
            { email: 'b@c.co', kind: 'contact', status: 'sending', attempts: 1, claimedAt: SEND },
            { email: 'c@c.co', kind: 'contact', status: 'pending', attempts: 0 },
          ],
        },
      }
    );
    const r = await tick(at(SEND, 16));
    let d = await delivery(ws);
    const row = (e) => d.recipients.find((x) => x.email === e);
    assert.equal(row('b@c.co').status, 'uncertain');
    assert.equal(r.uncertain, 1);
    assert.deepEqual(to(clientEmails()), ['c@c.co'], 'the takeover finishes c, never a or b');
    assert.equal(d.status, 'partially_sent');

    await tick(hours(SEND, 2));
    await tick(hours(SEND, 5));
    assert.deepEqual(to(clientEmails()), ['c@c.co'], 'uncertain is never resent by a tick');

    const out = await svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'B@c.co', now: hours(SEND, 6) });
    assert.equal(out.outcome, 'sent');
    assert.deepEqual(to(clientEmails()), ['b@c.co', 'c@c.co']);
    d = await delivery(ws);
    assert.equal(d.status, 'sent');
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'b@c.co' }),
      (e) => e.code === 'invalid_state',
      'a sent row cannot be resent'
    );
    await assert.rejects(svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'zz@c.co' }), (e) => e.code === 'invalid_state');
  });

  it('a transport error is failed, retried on later ticks, at most 3 attempts; the link stays the same', async () => {
    const { ws } = await setup({ contacts: ['a@c.co', 'b@c.co'] });
    const attemptsToB = [];
    state.sendImpl = (o) => {
      if (o.to === 'b@c.co') {
        attemptsToB.push(o);
        throw new Error('421 try later');
      }
    };
    await tick(SEND);
    let d = await delivery(ws);
    assert.equal(d.status, 'partially_sent');
    assert.equal(d.recipients.find((x) => x.email === 'b@c.co').status, 'failed');
    assert.equal(d.recipients.find((x) => x.email === 'b@c.co').attempts, 1);
    assert.match(d.recipients.find((x) => x.email === 'b@c.co').lastError, /421/);

    await tick(hours(SEND, 1));
    await tick(hours(SEND, 2));
    await tick(hours(SEND, 3));
    await tick(hours(SEND, 4));
    assert.equal(attemptsToB.length, 3, 'three attempts, then it stops');
    d = await delivery(ws);
    assert.equal(d.recipients.find((x) => x.email === 'b@c.co').attempts, 3);
    assert.deepEqual(to(clientEmails()), ['a@c.co'], 'a is never re-sent');
    const links = new Set([...clientEmails(), ...attemptsToB].map((e) => e.html.match(/\/r\/([0-9a-f]{64})/)[1]));
    assert.equal(links.size, 1, 'retries reuse the link a already got');
    assert.equal(await ReportShare.countDocuments({}), 1);

    // A human can still send it after the automatic attempts ran out.
    state.sendImpl = null;
    await svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'b@c.co', now: hours(SEND, 5) });
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'b@c.co']);
    assert.equal((await delivery(ws)).status, 'sent');
  });

  it('a retry that succeeds settles the delivery as sent', async () => {
    const { ws } = await setup({ contacts: ['a@c.co'] });
    let first = true;
    state.sendImpl = () => {
      if (first) {
        first = false;
        throw new Error('timeout');
      }
    };
    await tick(SEND);
    assert.equal((await delivery(ws)).status, 'failed');
    await tick(hours(SEND, 1));
    const d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.equal(d.recipients[0].attempts, 2);
  });

  it('a missing template counts as a failed attempt, never an empty email', async () => {
    const { ws } = await setup({ contacts: ['a@c.co'] });
    const emailPortalController = require('../src/controllers/emailPortalController');
    const realApply = emailPortalController.applyCustomTemplate;
    emailPortalController.applyCustomTemplate = async () => {};
    try {
      await tick(SEND);
    } finally {
      emailPortalController.applyCustomTemplate = realApply;
    }
    const d = await delivery(ws);
    assert.equal(state.sent.filter((m) => m.to === 'a@c.co').length, 0);
    assert.equal(d.recipients[0].status, 'failed');
    assert.equal(d.recipients[0].lastError, 'template_unavailable');
  });
});

// ─── Paused, expired, legacy ───────────────────────────────────

describe('paused and expired never send; legacy is never sent twice', () => {
  it('a paused delivery never sends; resume sends on the next tick', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    const paused = await svc.pauseDelivery({ workspaceId: ws._id, period: P, userId: o.owner._id, now: at(REVIEW, 5) });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pausedFrom, 'approved');
    await tick(SEND);
    await tick(hours(SEND, 24));
    assert.equal(clientEmails().length, 0);
    assert.equal((await delivery(ws)).status, 'paused');

    const resumed = await svc.resumeDelivery({ workspaceId: ws._id, period: P, now: hours(SEND, 25) });
    assert.equal(resumed.status, 'approved');
    await tick(hours(SEND, 25));
    assert.equal((await delivery(ws)).status, 'sent');
    await assert.rejects(svc.pauseDelivery({ workspaceId: ws._id, period: P }), (e) => e.code === 'invalid_state', 'a sent email cannot be paused');
  });

  it('pausing before the review day creates the month paused; the tick leaves it alone', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const d = await svc.pauseDelivery({ workspaceId: ws._id, organizationId: o.org._id, period: P, now: DAY2 });
    assert.equal(d.status, 'paused');
    assert.equal(d.pausedFrom, 'scheduled');
    await tick(REVIEW);
    await tick(SEND);
    assert.equal(state.sent.length, 0);
    assert.equal((await delivery(ws)).status, 'paused');
    await assert.rejects(
      svc.pauseDelivery({ workspaceId: ws._id, period: '2025-01', now: DAY2 }),
      (e) => e.status === 404,
      'only this month or next month can be created paused'
    );
  });

  it('pausing a month the old job already emailed creates it sent, never pausable or resendable', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await ReportSnapshot.updateOne({ workspaceId: ws._id }, { $set: { reportEmailedAt: new Date('2026-12-01T03:30:00Z') } });
    await assert.rejects(svc.pauseDelivery({ workspaceId: ws._id, period: P, now: DAY2 }), (e) => e.code === 'invalid_state');
    const d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.equal(d.skipReason, 'legacy_sent');
  });

  it('never approved past sendAt + 14 days: expired, and it can no longer be approved', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const wsPaused = await seedWorkspace(o);
    await setSchedule(ws, { requireApproval: true });
    await tick(REVIEW);
    await svc.pauseDelivery({ workspaceId: wsPaused._id, period: P, now: at(REVIEW, 1) });
    await tick(SEND);
    const r = await tick(new Date('2026-12-18T13:20:00Z'));
    assert.equal((await delivery(ws)).status, 'expired');
    assert.equal((await delivery(wsPaused)).status, 'expired');
    assert.equal(r.expired, 2);
    await assert.rejects(
      svc.approveDelivery({ workspaceId: ws._id, period: P, ...seen() }),
      (e) => e.code === 'invalid_state'
    );
    await assert.rejects(svc.resumeDelivery({ workspaceId: wsPaused._id, period: P }), (e) => e.code === 'invalid_state');
    assert.equal(clientEmails().length, 0);
  });

  it('an approved email that could not go out for 14 days expires instead of sending late', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    state.emailsOn = false;
    await tick(REVIEW);
    await tick(SEND);
    state.emailsOn = true;
    await tick(new Date('2026-12-18T13:20:00Z'));
    assert.equal((await delivery(ws)).status, 'expired');
    assert.equal(state.sent.length, 0);
  });

  it('legacy switchover: a snapshot the old job emailed becomes sent, with no email and no prepare', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const fresh = await seedWorkspace(o);
    const emailedAt = new Date('2026-12-01T03:31:00Z');
    await ReportSnapshot.updateOne({ workspaceId: ws._id }, { $set: { reportEmailedAt: emailedAt } });
    const r = await tick(REVIEW);
    const d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.equal(d.skipReason, 'legacy_sent');
    assert.equal(d.sentAt.toISOString(), emailedAt.toISOString());
    assert.equal(r.legacy, 1);
    await tick(SEND);
    assert.deepEqual(to(clientEmails()), [o.owner.email], 'only the other workspace is sent');
    assert.equal(clientEmails()[0].subject, `${(await Workspace.findById(fresh._id)).name}: your November 2026 report`);
  });
});

// ─── Who gets it ───────────────────────────────────────────────

describe('recipients', () => {
  it('members: active unlocked client logins with email on; contacts deduped case-insensitively; owner copy by setting', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await addClientMember(ws, o.org, 'ok@client.co');
    await addClientMember(ws, o.org, 'quiet@client.co', { userExtra: { preferences: { emailNotifications: false } } });
    await addClientMember(ws, o.org, 'locked@client.co', { memberExtra: { locked: true } });
    await addClientMember(ws, o.org, 'gone@client.co', { userExtra: { status: 'suspended' } });
    await addClientMember(ws, o.org, 'pending@client.co', { memberExtra: { status: 'pending' } });
    const viewer = await mkUser('viewer@client.co');
    await WorkspaceMember.create({ workspaceId: ws._id, organizationId: o.org._id, userId: viewer._id, email: viewer.email, role: 'viewer' });
    await setSchedule(ws, { contacts: [contact('ok@client.co'), contact('boss@client.co')] });
    await tick(REVIEW);
    await tick(SEND);
    assert.deepEqual(to(clientEmails()), ['boss@client.co', 'ok@client.co', o.owner.email].sort());
    const d = await delivery(ws);
    assert.equal(d.recipients.find((r) => r.email === 'ok@client.co').kind, 'contact', 'deduped: the contact row wins');
  });

  it('ownerCopy off, or an owner with email notifications off, sends no owner copy', async () => {
    const o = await seedOrg({ ownerExtra: { preferences: { emailNotifications: false } } });
    const ws = await seedWorkspace(o);
    await addClientMember(ws, o.org, 'm@client.co');
    const o2 = await seedOrg();
    const ws2 = await seedWorkspace(o2);
    await addClientMember(ws2, o2.org, 'm2@client.co');
    await setSchedule(ws2, { ownerCopy: false });
    await tick(REVIEW);
    await tick(SEND);
    assert.deepEqual(to(clientEmails()), ['m2@client.co', 'm@client.co']);
  });

  it('includeMembers off leaves client logins out', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await addClientMember(ws, o.org, 'm@client.co');
    await setSchedule(ws, { includeMembers: false, ownerCopy: false, contacts: [contact('c@client.co')] });
    await tick(REVIEW);
    await tick(SEND);
    assert.deepEqual(to(clientEmails()), ['c@client.co']);
  });

  it('nobody to send to: skipped no_recipients', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false });
    await tick(REVIEW);
    await tick(SEND);
    const d = await delivery(ws);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'no_recipients');
    assert.equal(await ReportShare.countDocuments({}), 0, 'no link minted for nobody');
  });
});

describe('unsubscribe and suppression', () => {
  it('a suppressed address is never sent to, even as a client member', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await addClientMember(ws, o.org, 'member@client.co');
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('c@client.co'), contact('keep@client.co')] });
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'C@client.co' });
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'member@client.co' });
    const row = await ReportSchedule.findOne({ workspaceId: ws._id }).lean();
    assert.ok(row.contacts.find((c) => c.email === 'c@client.co').unsubscribedAt, 'contact marked');
    await tick(REVIEW);
    await tick(SEND);
    assert.deepEqual(to(clientEmails()), ['keep@client.co']);
  });

  it('an unsubscribe between a failed attempt and its retry skips the retry', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('c@client.co'), contact('d@client.co')] });
    await tick(REVIEW);
    state.sendImpl = (m) => {
      if (m.to === 'c@client.co') throw new Error('timeout');
    };
    await tick(SEND);
    state.sendImpl = null;
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'c@client.co' });
    await tick(hours(SEND, 1));
    const d = await delivery(ws);
    assert.equal(d.recipients.find((r) => r.email === 'c@client.co').status, 'skipped');
    assert.deepEqual(to(clientEmails()), ['d@client.co']);
    assert.equal(d.status, 'sent');
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'c@client.co' }),
      (e) => e.code === 'invalid_state' || e.code === 'unsubscribed'
    );
  });

  it('Send again to someone who unsubscribed after a failed send: 409, and the row is settled as skipped', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('c@client.co'), contact('d@client.co')] });
    await tick(REVIEW);
    state.sendImpl = (m) => {
      if (m.to === 'c@client.co') throw new Error('timeout');
    };
    await tick(SEND);
    state.sendImpl = null;
    assert.equal((await delivery(ws)).recipients.find((r) => r.email === 'c@client.co').status, 'failed');
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'c@client.co' });
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'c@client.co', now: hours(SEND, 0.2) }),
      (e) => e.code === 'unsubscribed'
    );
    const row = (await delivery(ws)).recipients.find((r) => r.email === 'c@client.co');
    assert.equal(row.status, 'skipped');
    assert.equal(row.lastError, 'unsubscribed');
    assert.equal((await delivery(ws)).status, 'sent', 'settled at once: nobody is left to send to');
    await tick(hours(SEND, 1));
    assert.deepEqual(to(clientEmails()), ['d@client.co'], 'the retry does not send it either');
    assert.equal((await delivery(ws)).status, 'sent');
  });

  it('resolveRecipients itself leaves suppressed addresses out and dedupes across kinds', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await addClientMember(ws, o.org, 'member@client.co');
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'member@client.co' });
    const schedule = reportEmailService.effectiveSchedule({
      contacts: [contact('Owner-Dup@client.co'), contact(o.owner.email.toUpperCase()), contact('x@client.co')],
    });
    const list = await reportEmailService.resolveRecipients({ workspace: ws, org: o.org, schedule });
    assert.deepEqual(
      list.map((r) => [r.email, r.kind]),
      [['owner-dup@client.co', 'contact'], [o.owner.email, 'contact'], ['x@client.co', 'contact']],
      'member suppressed; owner deduped into its contact row'
    );
  });

  it('resolveRecipients: client logins need a grant from the current org and an active, unlocked org membership (MEM-10, WSP-10)', async () => {
    const o = await seedOrg();
    const other = await seedOrg();
    const ws = await seedWorkspace(o);
    await addClientMember(ws, o.org, 'ok@client.co');
    // A grant left behind by the org the workspace was moved from.
    await addClientMember(ws, other.org, 'stale@client.co');
    // A client grant with no org membership at all.
    const loose = await mkUser('loose@client.co');
    await WorkspaceMember.create({ workspaceId: ws._id, organizationId: o.org._id, userId: loose._id, email: 'loose@client.co', role: 'client', status: 'active' });
    // Org membership locked by a downgrade, or still pending.
    await addClientMember(ws, o.org, 'locked@client.co', { orgMemberExtra: { locked: true } });
    await addClientMember(ws, o.org, 'pending@client.co', { orgMemberExtra: { status: 'pending' } });
    const schedule = reportEmailService.effectiveSchedule({ ownerCopy: false });
    const list = await reportEmailService.resolveRecipients({ workspace: ws, org: o.org, schedule });
    assert.deepEqual(list.map((r) => [r.email, r.kind]), [['ok@client.co', 'member']]);
  });

  it('suppress is idempotent and returns whether it created the row', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    assert.equal(await reportEmailService.suppress({ workspaceId: ws._id, email: 'x@y.co' }), true);
    assert.equal(await reportEmailService.suppress({ workspaceId: ws._id, email: 'X@Y.co' }), false);
    assert.equal(await ReportEmailSuppression.countDocuments({}), 1);
  });
});

// ─── A refused Send again settles the delivery ─────────────────

describe('a refused Send again settles the row and the delivery', () => {
  // a@ gets it on the 4th; the failing people wait for a retry or Send again.
  async function sendWithFailures({ contacts = ['a@c.co', 'b@c.co'], failing = ['b@c.co'] } = {}) {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, includeMembers: false, contacts: contacts.map(contact) });
    await tick(REVIEW);
    state.sendImpl = (m) => {
      if (failing.includes(m.to)) throw new Error('421 try later');
    };
    await tick(SEND);
    state.sendImpl = null;
    return { ...o, ws };
  }
  const resend = (ws, email, minutes = 30) => svc.resendRecipient({ workspaceId: ws._id, period: P, email, now: at(SEND, minutes) });
  const rows = (d) => d.recipients.map((r) => [r.email, r.status, r.lastError]);
  const removeContact = (ws, email) => ReportSchedule.updateOne({ workspaceId: ws._id }, { $pull: { contacts: { email } } });

  it('a person removed since the send: 409 not_recipient, the row skipped, the delivery sent at once and after later ticks', async () => {
    const { ws } = await sendWithFailures();
    assert.equal((await delivery(ws)).status, 'partially_sent');
    await removeContact(ws, 'b@c.co');
    await assert.rejects(resend(ws, 'b@c.co'), (e) => e.status === 409 && e.code === 'not_recipient');
    let d = await delivery(ws);
    assert.deepEqual(rows(d), [['a@c.co', 'sent', null], ['b@c.co', 'skipped', 'removed']]);
    assert.equal(d.status, 'sent', 'nobody is left to send to');
    for (const h of [1, 2, 24]) await tick(hours(SEND, h));
    d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.deepEqual(to(clientEmails()), ['a@c.co']);
  });

  it('an unsubscribed person whose retries ran out: 409 unsubscribed, the delivery sent', async () => {
    const { ws } = await sendWithFailures();
    await ReportDelivery.updateOne({ workspaceId: ws._id, period: P, 'recipients.email': 'b@c.co' }, { $set: { 'recipients.$.attempts': 3 } });
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'b@c.co' });
    await assert.rejects(resend(ws, 'b@c.co'), (e) => e.code === 'unsubscribed');
    const d = await delivery(ws);
    assert.deepEqual(rows(d), [['a@c.co', 'sent', null], ['b@c.co', 'skipped', 'unsubscribed']]);
    assert.equal(d.status, 'sent');
  });

  it('nobody got it and the only person was removed: skipped, no_recipients', async () => {
    const { ws } = await sendWithFailures({ contacts: ['b@c.co'] });
    assert.equal((await delivery(ws)).status, 'failed');
    await removeContact(ws, 'b@c.co');
    await assert.rejects(resend(ws, 'b@c.co'), (e) => e.code === 'not_recipient');
    const d = await delivery(ws);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'no_recipients');
    assert.equal(clientEmails().length, 0);
  });

  it('someone else still has retries left: it stays partially_sent and the next tick sends to them', async () => {
    const { ws } = await sendWithFailures({ contacts: ['a@c.co', 'b@c.co', 'c@c.co'], failing: ['b@c.co', 'c@c.co'] });
    await reportEmailService.suppress({ workspaceId: ws._id, email: 'b@c.co' });
    await assert.rejects(resend(ws, 'b@c.co'), (e) => e.code === 'unsubscribed');
    assert.equal((await delivery(ws)).status, 'partially_sent');
    await tick(hours(SEND, 1));
    const d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'c@c.co']);
  });

  it('an uncertain row of a removed person is skipped too, so Send again goes away', async () => {
    const { ws } = await sendWithFailures();
    await ReportDelivery.updateOne({ workspaceId: ws._id, period: P, 'recipients.email': 'b@c.co' }, { $set: { 'recipients.$.status': 'uncertain' } });
    await removeContact(ws, 'b@c.co');
    await assert.rejects(resend(ws, 'b@c.co'), (e) => e.code === 'not_recipient');
    const d = await delivery(ws);
    assert.deepEqual(rows(d), [['a@c.co', 'sent', null], ['b@c.co', 'skipped', 'removed']]);
    assert.equal(d.status, 'sent');
    await assert.rejects(resend(ws, 'b@c.co', 31), (e) => e.code === 'invalid_state', 'the row is settled: no second refusal');
  });
});

// ─── Every pass re-checks who gets it ──────────────────────────

describe('a retry re-checks who gets the email', () => {
  // keep@ gets it on the 4th; gone@, the client login and the owner copy
  // fail with a transient error and wait for the next tick's retry.
  async function failedFirstAttempt() {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const member = await addClientMember(ws, o.org, 'member@client.co');
    await setSchedule(ws, { contacts: [contact('keep@client.co'), contact('gone@client.co')] });
    await tick(REVIEW);
    state.sendImpl = (m) => {
      if (/ report$/.test(m.subject) && m.to !== 'keep@client.co') throw new Error('421 try later');
    };
    await tick(SEND);
    state.sendImpl = null;
    const d = await delivery(ws);
    assert.equal(d.status, 'partially_sent');
    assert.deepEqual(
      d.recipients.filter((r) => r.status === 'failed').map((r) => r.email).sort(),
      ['gone@client.co', 'member@client.co', o.owner.email].sort()
    );
    state.sent = [];
    return { ...o, ws, member };
  }

  const cases = [
    ['a contact removed', 'gone@client.co', ({ ws }) => ReportSchedule.updateOne({ workspaceId: ws._id }, { $pull: { contacts: { email: 'gone@client.co' } } })],
    ['a client login removed', 'member@client.co', ({ ws, member }) => WorkspaceMember.deleteOne({ workspaceId: ws._id, userId: member._id })],
    ['a client login locked', 'member@client.co', ({ ws, member }) => WorkspaceMember.updateOne({ workspaceId: ws._id, userId: member._id }, { $set: { locked: true } })],
    ['a client removed from the org', 'member@client.co', ({ org, member }) => OrgMember.deleteOne({ organizationId: org._id, userId: member._id })],
    ['a client org membership locked', 'member@client.co', ({ org, member }) => OrgMember.updateOne({ organizationId: org._id, userId: member._id }, { $set: { locked: true } })],
    ['email notifications turned off', 'member@client.co', ({ member }) => User.updateOne({ _id: member._id }, { $set: { 'preferences.emailNotifications': false } })],
    ['"Also send to client logins" turned off', 'member@client.co', ({ ws }) => setSchedule(ws, { includeMembers: false })],
    ['"Send me a copy" turned off', 'owner', ({ ws }) => setSchedule(ws, { ownerCopy: false })],
  ];
  for (const [label, who, change] of cases) {
    it(`${label} between a failed attempt and its retry: the retry skips them`, async () => {
      const s = await failedFirstAttempt();
      const email = who === 'owner' ? s.owner.email : who;
      await change(s);
      await tick(hours(SEND, 1));
      const d = await delivery(s.ws);
      const row = d.recipients.find((r) => r.email === email);
      assert.equal(row.status, 'skipped');
      assert.equal(row.lastError, 'removed');
      assert.equal(row.attempts, 1, 'never claimed again');
      const others = ['gone@client.co', 'member@client.co', s.owner.email].filter((e) => e !== email);
      assert.deepEqual(to(clientEmails()), others.sort(), 'only the others are retried');
      assert.equal(d.status, 'sent');
      await tick(hours(SEND, 2));
      assert.ok(!to(clientEmails()).includes(email), 'never later either');
    });
  }

  it('a person removed while earlier rows are sending is skipped right before their claim', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, includeMembers: false, contacts: [contact('a@c.co'), contact('b@c.co')] });
    await tick(REVIEW);
    state.sendImpl = async (m) => {
      if (m.to === 'a@c.co') await ReportSchedule.updateOne({ workspaceId: ws._id }, { $pull: { contacts: { email: 'b@c.co' } } });
    };
    await tick(SEND);
    const d = await delivery(ws);
    assert.deepEqual(to(clientEmails()), ['a@c.co']);
    const b = d.recipients.find((r) => r.email === 'b@c.co');
    assert.deepEqual([b.status, b.lastError, b.attempts], ['skipped', 'removed', 0]);
    assert.equal(d.status, 'sent');
  });

  it('bounced by a change after approval, then re-approved after a removal: the removed person is skipped and nobody new is added', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { requireApproval: true, ownerCopy: false, contacts: [contact('a@c.co'), contact('b@c.co')] });
    await tick(REVIEW);
    await svc.approveDelivery({ workspaceId: ws._id, period: P, ...seen(), now: at(REVIEW, 30) });
    state.sendImpl = (m) => {
      if (m.to === 'b@c.co') throw new Error('421 try later');
    };
    await tick(SEND);
    state.sendImpl = null;
    assert.equal((await delivery(ws)).status, 'partially_sent');
    // The note changes: the retry goes back for review instead of sending.
    await reportService.updateCommentary(ws._id, P, 'Fixed note.');
    await tick(hours(SEND, 1));
    let d = await delivery(ws);
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.changedAfterApproval, true);
    // The agency removes b, adds c and a client login, then approves again.
    await ReportSchedule.updateOne({ workspaceId: ws._id }, { $pull: { contacts: { email: 'b@c.co' } } });
    await ReportSchedule.updateOne({ workspaceId: ws._id }, { $push: { contacts: contact('c@c.co') } });
    await addClientMember(ws, o.org, 'late@client.co');
    await svc.approveDelivery({ workspaceId: ws._id, period: P, ...seen({ commentary: 'Fixed note.' }), now: hours(SEND, 1) });
    await tick(hours(SEND, 2));
    await tick(hours(SEND, 3));
    d = await delivery(ws);
    assert.deepEqual(to(clientEmails()), ['a@c.co'], 'b is not emailed; c and the new login are not added after a got it');
    assert.deepEqual(
      d.recipients.map((r) => [r.email, r.status, r.lastError]),
      [['a@c.co', 'sent', null], ['b@c.co', 'skipped', 'removed']]
    );
    assert.equal(d.status, 'sent');
    assert.equal(await ReportShare.countDocuments({}), 1, 'no second link');
  });

  it('a first pass that nobody got yet still adds people who joined', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('a@c.co')] });
    await tick(REVIEW);
    await ReportSchedule.updateOne({ workspaceId: ws._id }, { $push: { contacts: contact('b@c.co') } });
    await tick(SEND);
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'b@c.co']);
  });

  it('pausing a partial send stops its retries; resume puts it back and the retry runs', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, includeMembers: false, contacts: [contact('a@c.co'), contact('b@c.co')] });
    await tick(REVIEW);
    state.sendImpl = (m) => {
      if (m.to === 'b@c.co') throw new Error('421 try later');
    };
    await tick(SEND);
    state.sendImpl = null;
    const paused = await svc.pauseDelivery({ workspaceId: ws._id, period: P, now: at(SEND, 10) });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pausedFrom, 'partially_sent');
    await tick(hours(SEND, 1));
    await tick(hours(SEND, 2));
    assert.deepEqual(to(clientEmails()), ['a@c.co'], 'no retry while paused');
    const next = svc.nextSendInfo({ now: hours(SEND, 2), schedule: reportEmailService.effectiveSchedule(null), current: await delivery(ws) });
    assert.equal(next.nextPeriod, '2026-12', 'the panel moves on to next month');

    const resumed = await svc.resumeDelivery({ workspaceId: ws._id, period: P, now: hours(SEND, 3) });
    assert.equal(resumed.status, 'partially_sent');
    await tick(hours(SEND, 3));
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'b@c.co']);
    assert.equal((await delivery(ws)).status, 'sent');
  });

  it('a failed send can be paused too; a pause left past the retry window ends as it was, never expired', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, includeMembers: false, contacts: [contact('a@c.co')] });
    await tick(REVIEW);
    state.sendImpl = () => {
      throw new Error('421 try later');
    };
    await tick(SEND);
    state.sendImpl = null;
    assert.equal((await delivery(ws)).status, 'failed');
    const paused = await svc.pauseDelivery({ workspaceId: ws._id, period: P, now: at(SEND, 10) });
    assert.equal(paused.pausedFrom, 'failed');
    await tick(hours(SEND, 1));
    assert.equal(clientEmails().length, 0);
    const END = new Date('2026-12-18T13:20:00Z');
    await tick(END);
    const d = await delivery(ws);
    assert.equal(d.status, 'failed', 'back to how the send ended, not expired');
    assert.equal(d.pausedFrom, null);
    await assert.rejects(svc.pauseDelivery({ workspaceId: ws._id, period: P, now: END }), (e) => e.code === 'invalid_state', 'nothing left to hold');
    assert.equal(clientEmails().length, 0);
  });
});

// ─── Eligibility ───────────────────────────────────────────────

describe('kill switch, locks and org eligibility', () => {
  it('the system kill switch holds every email (digest and client) until it is back on', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    state.emailsOn = false;
    let r = await tick(REVIEW);
    assert.equal((await delivery(ws)).status, 'approved', 'preparing still happens');
    r = await tick(SEND);
    assert.equal(r.emailsOff, true);
    assert.equal(state.sent.length, 0);
    assert.equal((await delivery(ws)).status, 'approved');
    await assert.rejects(svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'a@b.co' }), (e) => e.code === 'emails_off');
    state.emailsOn = true;
    await tick(hours(SEND, 1));
    assert.equal((await delivery(ws)).status, 'sent');
    assert.equal(digests().length, 0, 'no stale heads-up after the send time');
  });

  it('locked or client-locked workspaces get no delivery; a lock after prepare skips the send', async () => {
    const o = await seedOrg();
    const locked = await seedWorkspace(o, { locked: true });
    const clientLocked = await seedWorkspace(o, { clientLocked: true });
    const later = await seedWorkspace(o);
    await tick(REVIEW);
    assert.equal(await delivery(locked), null);
    assert.equal(await delivery(clientLocked), null);
    assert.equal((await delivery(later)).status, 'approved');
    await Workspace.updateOne({ _id: later._id }, { $set: { locked: true } });
    await tick(SEND);
    const d = await delivery(later);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'locked');
    assert.equal(clientEmails().length, 0);
  });

  it('free, canceled or winding-down client workspaces are out; a canceled sub after prepare skips the send', async () => {
    const free = await seedOrg({ paid: false });
    await seedWorkspace(free);
    // LIFE-15: the lifecycle gate holds back client-provisioned workspaces only.
    const winding = await seedOrg({ lifecycleStatus: 'winding_down' });
    const clientWs = await seedWorkspace(winding);
    await Workspace.updateOne({ _id: clientWs._id }, { $set: { clientProvisionedSubId: `sub_client_${seq}` } });
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    assert.equal(await ReportDelivery.countDocuments({}), 1);
    await Subscription.updateOne({ organizationId: o.org._id }, { $set: { status: 'canceled' } });
    await tick(SEND);
    const d = await delivery(ws);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'org_inactive');
    assert.equal(clientEmails().length, 0);
  });

  it('LIFE-15: a suspended or winding-down org that still pays keeps monthly emails for its own workspaces', async () => {
    const suspended = await seedOrg({ lifecycleStatus: 'suspended' });
    const own = await seedWorkspace(suspended, { name: 'Own site' });
    await addClientMember(own, suspended.org, 'boss@own.co');
    const winding = await seedOrg({ lifecycleStatus: 'winding_down' });
    const agencyWs = await seedWorkspace(winding, { name: 'Agency site' });
    const clientWs = await seedWorkspace(winding, { name: 'Billed client' });
    await Workspace.updateOne({ _id: clientWs._id }, { $set: { clientProvisionedSubId: `sub_client_${seq}` } });
    await tick(REVIEW);
    assert.equal((await delivery(own)).status, 'approved');
    assert.equal((await delivery(agencyWs)).status, 'approved');
    assert.equal(await delivery(clientWs), null, 'the client-provisioned workspace stays out');
    await tick(SEND);
    assert.equal((await delivery(own)).status, 'sent');
    assert.ok(clientEmails().some((m) => m.to === 'boss@own.co'));
  });

  it('LIFE-15: a workspace provisioned by a client sub is skipped when the org winds down after prepare', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await Workspace.updateOne({ _id: ws._id }, { $set: { clientProvisionedSubId: `sub_client_${seq}` } });
    await tick(REVIEW);
    assert.equal((await delivery(ws)).status, 'approved');
    await Organization.updateOne({ _id: o.org._id }, { $set: { lifecycleStatus: 'winding_down' } });
    await tick(SEND);
    const d = await delivery(ws);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'org_inactive');
  });

  it('LIFE-15: the review digest still reaches a suspended org for its own workspaces', async () => {
    const o = await seedOrg({ lifecycleStatus: 'suspended' });
    const ws = await seedWorkspace(o, { name: 'Own site' });
    await setSchedule(ws, { requireApproval: true });
    await tick(REVIEW);
    assert.equal((await delivery(ws)).status, 'ready_for_review');
    assert.ok(digests().length >= 1, 'the owner is asked to review');
  });

  it('a schedule turned off after prepare skips the send as disabled', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    await setSchedule(ws, { enabled: false });
    await tick(SEND);
    const d = await delivery(ws);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'disabled');
    assert.equal(clientEmails().length, 0);
  });
});

// ─── Prepare ───────────────────────────────────────────────────

describe('prepare', () => {
  it('no data at all (no snapshot, empty workspace): skipped no_data, no digest, no email', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o, { snapshot: null });
    const r = await tick(REVIEW);
    const d = await delivery(ws);
    assert.equal(d.status, 'skipped');
    assert.equal(d.skipReason, 'no_data');
    assert.equal(r.generated, 1, 'the missing snapshot was generated first');
    assert.ok(await ReportSnapshot.findOne({ workspaceId: ws._id, period: P }));
    await tick(SEND);
    assert.equal(state.sent.length, 0);
  });

  it('a mid-month snapshot is regenerated (note kept); a partial Search Console row is refreshed first', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o, {
      snapshot: new Date('2026-11-20T10:00:00Z'),
      data: reportData('Early', { commentary: 'Keep this note.' }),
    });
    const partial = await Site.create({ organizationId: o.org._id, workspaceId: ws._id, url: 'https://a.co', gscPropertyId: 'sc-domain:a.co', verified: true });
    const complete = await Site.create({ organizationId: o.org._id, workspaceId: ws._id, url: 'https://b.co', gscPropertyId: 'sc-domain:b.co', verified: true });
    await Site.create({ organizationId: o.org._id, workspaceId: ws._id, url: 'https://c.co', gscPropertyId: null, verified: false });
    await GscPeriodStat.create({ siteId: partial._id, workspaceId: ws._id, organizationId: o.org._id, period: P, clicks: 10, impressions: 100, rangeEnd: '2026-11-27' });
    await GscPeriodStat.create({ siteId: complete._id, workspaceId: ws._id, organizationId: o.org._id, period: P, clicks: 50, impressions: 500, rangeEnd: '2026-11-30' });
    state.refreshImpl = async (siteId) => {
      await GscPeriodStat.updateOne({ siteId, period: P }, { $set: { clicks: 70, rangeEnd: '2026-11-30' } });
    };

    await tick(REVIEW);
    assert.deepEqual(state.refreshed, [String(partial._id)], 'only the partial site is refreshed');
    const snap = await ReportSnapshot.findOne({ workspaceId: ws._id, period: P }).lean();
    assert.ok(snap.generatedAt > FRESH, 'regenerated at prepare');
    assert.equal(snap.data.gsc.clicks, 120, 'the complete month: 70 + 50');
    assert.equal(snap.data.commentary, 'Keep this note.');
    const d = await delivery(ws);
    assert.equal(d.status, 'approved');
    assert.equal(d.snapshotGeneratedAt.toISOString(), snap.generatedAt.toISOString());
  });

  it('a snapshot made after the month closed is kept as is', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const r = await tick(REVIEW);
    assert.equal(r.generated, 0);
    const snap = await ReportSnapshot.findOne({ workspaceId: ws._id }).lean();
    assert.equal(snap.generatedAt.toISOString(), FRESH.toISOString());
  });

  it('a prepare that throws is released and retried on the next tick', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const realGet = reportDesignService.getDefaultDesignId;
    reportDesignService.getDefaultDesignId = async () => {
      throw new Error('db hiccup');
    };
    let r;
    try {
      r = await tick(REVIEW);
    } finally {
      reportDesignService.getDefaultDesignId = realGet;
    }
    assert.equal(r.failures, 1);
    assert.equal((await delivery(ws)).status, 'scheduled', 'released, not stuck in preparing');
    await tick(at(REVIEW, 60));
    assert.equal((await delivery(ws)).status, 'approved');
  });

  it('a preparing lease left by a dead instance is recovered', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(DAY2);
    await ReportDelivery.create({
      workspaceId: ws._id,
      organizationId: o.org._id,
      period: P,
      ...svc.deliveryTiming(P, reportEmailService.SCHEDULE_DEFAULTS),
      status: 'preparing',
      leaseOwner: 'dead',
      leaseUntil: at(REVIEW, -1),
    });
    await tick(REVIEW);
    assert.equal((await delivery(ws)).status, 'approved');
  });
});

// ─── The link ──────────────────────────────────────────────────

describe('the emailed link', () => {
  it("carries the workspace's default design, pinned in the binding", async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const design = await ReportDesign.create({ workspaceId: ws._id, organizationId: o.org._id, name: 'Monthly', doc: reportDesignService.emptyDoc(), version: 4 });
    await reportDesignService.setDefault(ws._id, design._id);
    await tick(REVIEW);
    const d = await delivery(ws);
    assert.equal(String(d.designId), String(design._id));
    assert.equal(d.approvedBinding.designVersion, 4);
    assert.ok(digests()[0].html.includes(`/performance-cards/${design._id}?period=2026-11&amp;review=1`));
    await tick(SEND);
    const share = await ReportShare.findOne({}).lean();
    assert.equal(String(share.designId), String(design._id));
    const raw = clientEmails()[0].html.match(/\/r\/([0-9a-f]{64})/)[1];
    assert.equal(ReportShare.hashToken(raw), share.tokenHash);
    const sealed = (await delivery(ws)).shareTokenEnc;
    assert.ok(sealed && !sealed.includes(raw), 'the raw token is never stored in clear');
  });

  it('no default design: the classic layout (designId null)', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    await tick(SEND);
    const share = await ReportShare.findOne({}).lean();
    assert.equal(share.designId, null);
    assert.equal((await delivery(ws)).designId, null);
  });

  async function partialSend() {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('a@c.co'), contact('b@c.co')] });
    await tick(REVIEW);
    state.sendImpl = (m) => {
      if (m.to === 'b@c.co') throw new Error('timeout');
    };
    await tick(SEND);
    state.sendImpl = null;
    assert.equal((await delivery(ws)).status, 'partially_sent');
    const snap = await ReportSnapshot.findOne({ workspaceId: ws._id }).lean();
    return { ...o, ws, snap };
  }

  it('a link the agency revoked after a partial send is never published again: no retry, no resend, no new link', async () => {
    const { ws, snap } = await partialSend();
    await reportService.revokeShares(snap._id); // "Stop sharing"
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'b@c.co', now: at(SEND, 30) }),
      (e) => e.status === 409 && e.code === 'link_revoked'
    );
    await tick(hours(SEND, 1));
    await tick(hours(SEND, 2));
    assert.deepEqual(to(clientEmails()), ['a@c.co'], 'b never gets a link to the revoked report');
    assert.equal(await ReportShare.countDocuments({}), 0, 'the report stays private');
    const d = await delivery(ws);
    const b = d.recipients.find((r) => r.email === 'b@c.co');
    assert.equal(b.status, 'skipped');
    assert.equal(b.lastError, 'link_revoked');
    assert.equal(b.attempts, 1, 'never claimed again');
    assert.equal(d.skipReason, 'link_revoked');
    assert.equal(d.status, 'sent');
  });

  it("a new link made in the Share modal during the retry window survives: the retry stops instead of replacing it", async () => {
    const { ws, snap } = await partialSend();
    const { share: agencyShare } = await reportService.rotateShare(snap._id, { ttlDays: 30 });
    await tick(hours(SEND, 1));
    assert.deepEqual(to(clientEmails()), ['a@c.co']);
    const shares = await ReportShare.find({}).lean();
    assert.deepEqual(shares.map((s) => String(s._id)), [String(agencyShare._id)], "the agency's own link is untouched");
    assert.equal((await delivery(ws)).recipients.find((r) => r.email === 'b@c.co').lastError, 'link_revoked');
  });

  it('a send where nobody got it yet goes back to review on a revoked link: nothing published, approving again sends with a new link', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('a@c.co')] });
    await tick(REVIEW);
    let attempts = 0;
    state.sendImpl = (m) => {
      if (m.to === 'a@c.co') {
        attempts += 1;
        throw new Error('timeout');
      }
    };
    await tick(SEND);
    state.sendImpl = null;
    assert.equal((await delivery(ws)).status, 'failed');
    await reportService.revokeShares((await ReportSnapshot.findOne({ workspaceId: ws._id }).lean())._id);
    const toldBefore = digests().length;
    await tick(hours(SEND, 1));
    let d = await delivery(ws);
    assert.equal(d.status, 'ready_for_review', 'approval is off, yet a person decides again');
    assert.equal(d.reopenReason, 'link_revoked');
    assert.equal(d.skipReason, null);
    assert.equal(d.approvedBinding, null);
    assert.equal(d.approvedAt, null);
    assert.equal(d.autoApproved, false);
    assert.equal(d.shareId, null);
    assert.equal(d.shareTokenEnc, null);
    assert.deepEqual(d.recipients.map((r) => [r.email, r.status, r.attempts]), [['a@c.co', 'failed', 0]]);
    assert.equal(await ReportShare.countDocuments({}), 0, 'nothing published again');
    assert.equal(attempts, 1, 'only the first, failed attempt');
    const told = digests().slice(toldBefore);
    assert.deepEqual(to(told), [o.owner.email], 'the owner is told in the same tick');
    assert.equal(told[0].subject, '1 client report needs approval again');
    assert.ok(told[0].html.includes('Link turned off'));
    assert.ok(told[0].html.includes('Approve again to send it with a new link.'));

    await tick(hours(SEND, 2));
    assert.equal(clientEmails().length, 0, 'nothing sends until a person approves');
    assert.equal(digests().length, toldBefore + 1, 'told once');
    await svc.approveDelivery({ workspaceId: ws._id, period: P, ...seen(), userId: o.owner._id, now: hours(SEND, 3) });
    assert.equal((await delivery(ws)).reopenReason, null, 'approving clears it');
    await tick(hours(SEND, 3));
    d = await delivery(ws);
    assert.equal(d.status, 'sent');
    assert.deepEqual(to(clientEmails()), ['a@c.co']);
    assert.equal(await ReportShare.countDocuments({}), 1, 'a fresh link, made because a person approved');
  });

  async function nobodyGotIt() {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [contact('a@c.co'), contact('b@c.co')] });
    await tick(REVIEW);
    state.sendImpl = () => {
      throw new Error('421 outage');
    };
    await tick(SEND);
    state.sendImpl = null;
    assert.equal((await delivery(ws)).status, 'failed');
    const snap = await ReportSnapshot.findOne({ workspaceId: ws._id }).lean();
    return { ...o, ws, snap };
  }

  it('a new Share-modal link after a first attempt nobody got: the month goes back to review, never cancelled, and the agency link stays', async () => {
    const { ws, snap, owner } = await nobodyGotIt();
    const { share: agencyShare } = await reportService.rotateShare(snap._id, { ttlDays: 30 });
    await tick(hours(SEND, 1));
    await tick(hours(SEND, 2));
    const d = await delivery(ws);
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.reopenReason, 'link_revoked');
    assert.equal(d.skipReason, null);
    assert.deepEqual(d.recipients.map((r) => [r.email, r.status, r.attempts]), [['a@c.co', 'failed', 0], ['b@c.co', 'failed', 0]]);
    assert.deepEqual((await ReportShare.find({}).lean()).map((s) => String(s._id)), [String(agencyShare._id)], "the agency's own link is untouched");
    assert.equal(clientEmails().length, 0);
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'a@c.co', now: hours(SEND, 2.5) }),
      (e) => e.code === 'invalid_state',
      'back in review: approve, not Send again'
    );
    await svc.approveDelivery({ workspaceId: ws._id, period: P, ...seen(), userId: owner._id, now: hours(SEND, 3) });
    await tick(hours(SEND, 3));
    assert.equal((await delivery(ws)).status, 'sent');
    assert.deepEqual(to(clientEmails()), ['a@c.co', 'b@c.co']);
  });

  it('Send again after the link was replaced and nobody got it: 409 link_revoked, and the month goes back to review', async () => {
    const { ws, snap } = await nobodyGotIt();
    const { share: agencyShare } = await reportService.rotateShare(snap._id, { ttlDays: 30 });
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'a@c.co', now: at(SEND, 30) }),
      (e) => e.status === 409 && e.code === 'link_revoked'
    );
    const d = await delivery(ws);
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.reopenReason, 'link_revoked');
    assert.equal(d.shareId, null);
    assert.deepEqual(d.recipients.map((r) => [r.status, r.attempts]), [['failed', 0], ['failed', 0]]);
    assert.deepEqual((await ReportShare.find({}).lean()).map((s) => String(s._id)), [String(agencyShare._id)]);
    assert.equal(clientEmails().length, 0);
  });

  it('Send again on an uncertain row after the link was replaced, when someone got it: 409 link_revoked, the row skipped, the delivery settled', async () => {
    const { ws, snap } = await partialSend();
    await ReportDelivery.updateOne({ workspaceId: ws._id, period: P, 'recipients.email': 'b@c.co' }, { $set: { 'recipients.$.status': 'uncertain' } });
    await reportService.rotateShare(snap._id, { ttlDays: 30 });
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'b@c.co', now: at(SEND, 30) }),
      (e) => e.status === 409 && e.code === 'link_revoked'
    );
    const d = await delivery(ws);
    assert.deepEqual(d.recipients.map((r) => [r.email, r.status, r.lastError]), [['a@c.co', 'sent', null], ['b@c.co', 'skipped', 'link_revoked']]);
    assert.equal(d.status, 'sent');
    assert.equal(d.skipReason, 'link_revoked');
    await assert.rejects(
      svc.resendRecipient({ workspaceId: ws._id, period: P, email: 'b@c.co', now: at(SEND, 31) }),
      (e) => e.code === 'invalid_state',
      'Send again goes away'
    );
  });
});

// ─── Settings applied to the open month ────────────────────────

describe('applyScheduleChange', () => {
  it('approval turned off approves a waiting email; turned on sends an auto-approved one back', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { requireApproval: true });
    await tick(REVIEW);
    const on = reportEmailService.effectiveSchedule({ requireApproval: true });
    const off = reportEmailService.effectiveSchedule({ requireApproval: false });
    await svc.applyScheduleChange({ workspaceId: ws._id, before: on, after: off, now: at(REVIEW, 10) });
    let d = await delivery(ws);
    assert.equal(d.status, 'approved');
    assert.equal(d.autoApproved, true);
    await svc.applyScheduleChange({ workspaceId: ws._id, before: off, after: on, now: at(REVIEW, 20) });
    d = await delivery(ws);
    assert.equal(d.status, 'ready_for_review');
    assert.equal(d.reviewNotifiedAt, null, 'reviewers are told on the next tick');
  });

  it('approval turned off in the same save that turns emails off approves nothing, waiting or paused', async () => {
    const o = await seedOrg();
    const waiting = await seedWorkspace(o);
    const held = await seedWorkspace(o);
    for (const ws of [waiting, held]) await setSchedule(ws, { requireApproval: true, ownerCopy: false, contacts: [contact('c@client.co')] });
    await tick(REVIEW);
    await svc.pauseDelivery({ workspaceId: held._id, period: P, now: at(REVIEW, 5) });
    const before = reportEmailService.effectiveSchedule({ requireApproval: true });
    const allOff = reportEmailService.effectiveSchedule({ enabled: false, requireApproval: false });
    for (const ws of [waiting, held]) await svc.applyScheduleChange({ workspaceId: ws._id, before, after: allOff, now: at(REVIEW, 10) });
    const w = await delivery(waiting);
    assert.equal(w.status, 'ready_for_review');
    assert.equal(w.approvedAt, null);
    assert.equal(w.autoApproved, false);
    const h = await delivery(held);
    assert.equal(h.status, 'paused');
    assert.equal(h.pausedFrom, 'ready_for_review', 'resuming it still asks for a review');
  });

  it('a new send day moves the open email', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await tick(REVIEW);
    await svc.applyScheduleChange({
      workspaceId: ws._id,
      before: reportEmailService.effectiveSchedule(null),
      after: reportEmailService.effectiveSchedule({ sendDay: 12 }),
      now: at(REVIEW, 10),
    });
    const d = await delivery(ws);
    assert.equal(d.sendAt.toISOString(), '2026-12-12T13:00:00.000Z');
    assert.equal(d.expireAt.toISOString(), '2026-12-26T13:00:00.000Z');
    await tick(SEND);
    assert.equal(clientEmails().length, 0, 'not on the 4th any more');
  });

  const day = (sendDay) => reportEmailService.effectiveSchedule({ sendDay });
  const DEC19 = new Date('2026-12-19T13:20:00Z');

  for (const newDay of [4, 12]) {
    it(`an approved email whose day moves from 20 to ${newDay} on the 19th keeps the 20th: never expired, never early`, async () => {
      const o = await seedOrg();
      const ws = await seedWorkspace(o);
      await setSchedule(ws, { sendDay: 20, ownerCopy: false, contacts: [contact('c@client.co')] });
      await tick(DEC19);
      let d = await delivery(ws);
      assert.equal(d.status, 'approved');
      assert.equal(digests()[0].subject, '1 client report sends tomorrow');

      const now = at(DEC19, 100);
      await svc.applyScheduleChange({ workspaceId: ws._id, before: day(20), after: day(newDay), now });
      d = await delivery(ws);
      assert.equal(d.sendAt.toISOString(), '2026-12-20T13:00:00.000Z', 'keeps its date');
      assert.equal(d.expireAt.toISOString(), '2027-01-03T13:00:00.000Z', 'never an expiry in the past');
      assert.equal(d.scheduleSnapshot.sendDay, 20);
      const next = svc.nextSendInfo({ now, schedule: day(newDay), current: d });
      assert.equal(next.nextSendAt.toISOString(), '2026-12-20T13:00:00.000Z', 'the panel still says the 20th');

      await tick(at(DEC19, 120));
      assert.equal((await delivery(ws)).status, 'approved', 'not expired');
      assert.equal(clientEmails().length, 0, 'not sent a day early');
      await tick(new Date('2026-12-20T13:20:00Z'));
      assert.equal((await delivery(ws)).status, 'sent');
      assert.deepEqual(to(clientEmails()), ['c@client.co']);
    });
  }

  it('a waiting or paused email moved to an earlier day stays open on its date', async () => {
    const o = await seedOrg();
    const waiting = await seedWorkspace(o);
    const held = await seedWorkspace(o);
    for (const ws of [waiting, held]) {
      await setSchedule(ws, { sendDay: 20, requireApproval: true, ownerCopy: false, contacts: [contact('c@client.co')] });
    }
    await tick(DEC19);
    await svc.pauseDelivery({ workspaceId: held._id, period: P, now: at(DEC19, 30) });
    for (const ws of [waiting, held]) {
      await svc.applyScheduleChange({ workspaceId: ws._id, before: day(20), after: day(4), now: at(DEC19, 100) });
    }
    await tick(at(DEC19, 120));
    const w = await delivery(waiting);
    assert.equal(w.status, 'ready_for_review');
    assert.equal(w.sendAt.toISOString(), '2026-12-20T13:00:00.000Z');
    const h = await delivery(held);
    assert.equal(h.status, 'paused');
    assert.equal(h.expireAt.toISOString(), '2027-01-03T13:00:00.000Z');
  });

  it('a day moved to one already past, before the month was created, keeps the month on its old day; the new day starts next month', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const now = new Date('2026-12-10T10:00:00Z');
    const fields = svc.scheduleTimingFields({ before: day(15), after: day(5), now });
    assert.deepEqual(fields, { sendDayFrom: { period: '2026-12', previousSendDay: 15, previousSendHourUtc: 13 } });
    await setSchedule(ws, { sendDay: 5, ...fields });
    const schedule = reportEmailService.effectiveSchedule(await ReportSchedule.findOne({ workspaceId: ws._id }).lean());
    const next = svc.nextSendInfo({ now, schedule });
    assert.deepEqual([next.nextPeriod, next.nextSendAt.toISOString()], [P, '2026-12-15T13:00:00.000Z'], 'the panel matches');

    await tick(at(now, 20));
    assert.equal(await delivery(ws), null, 'nothing goes out within the hour');
    await tick(new Date('2026-12-14T13:20:00Z'));
    const d = await delivery(ws);
    assert.equal(d.status, 'approved');
    assert.equal(d.sendAt.toISOString(), '2026-12-15T13:00:00.000Z');
    assert.equal(d.scheduleSnapshot.sendDay, 15);
    assert.equal(digests()[0].subject, '1 client report sends tomorrow', 'the heads-up still comes first');
    await tick(new Date('2026-12-15T13:20:00Z'));
    assert.equal((await delivery(ws)).status, 'sent');
    assert.equal(svc.periodTiming('2026-12', schedule).sendAt.toISOString(), '2027-01-05T13:00:00.000Z', 'next month on the new day');
    // In time (the new review day still ahead): the new day applies now.
    assert.deepEqual(svc.scheduleTimingFields({ before: day(15), after: day(5), now: new Date('2026-12-02T10:00:00Z') }), { sendDayFrom: null });
  });

  it('emails turned on after the review time: this month is not sent, next month is the first', async () => {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    const off = reportEmailService.effectiveSchedule({ enabled: false });
    const on = reportEmailService.effectiveSchedule({ enabled: true });
    const now = new Date('2026-12-10T10:00:00Z');
    const fields = svc.scheduleTimingFields({ before: off, after: on, now });
    assert.deepEqual(fields, { enabledFromPeriod: '2026-12' });
    await setSchedule(ws, { enabled: true, ...fields });
    const schedule = reportEmailService.effectiveSchedule(await ReportSchedule.findOne({ workspaceId: ws._id }).lean());
    const next = svc.nextSendInfo({ now, schedule });
    assert.deepEqual([next.nextPeriod, next.nextSendAt.toISOString()], ['2026-12', '2027-01-04T13:00:00.000Z']);

    await tick(at(now, 20));
    await tick(at(now, 80));
    assert.equal(await delivery(ws), null, "last month's report is not sent");
    assert.equal(state.sent.length, 0);
    await assert.rejects(svc.pauseDelivery({ workspaceId: ws._id, period: P, now }), (e) => e.status === 404, 'nor created by a pause');
    await svc.ensurePhase({ now: new Date('2027-01-03T13:20:00Z'), result: {} });
    assert.ok(await ReportDelivery.findOne({ workspaceId: ws._id, period: '2026-12' }), 'December is created on its review day');
    // Turned on in time: no limit.
    assert.deepEqual(svc.scheduleTimingFields({ before: off, after: on, now: new Date('2026-12-02T10:00:00Z') }), { enabledFromPeriod: null });
  });
});

// ─── Deletion and export ───────────────────────────────────────

describe('deletion and export', () => {
  async function seeded() {
    const o = await seedOrg();
    const ws = await seedWorkspace(o);
    await setSchedule(ws, { ownerCopy: false, contacts: [{ ...contact('jane@client.co'), name: 'Jane Smith' }] });
    await tick(REVIEW);
    await tick(SEND);
    await reportEmailService.suppress({ workspaceId: ws._id, organizationId: o.org._id, email: 'gone@client.co' });
    return { ...o, ws };
  }

  it('erasing the workspace removes its schedule, deliveries and suppressions', async () => {
    const { ws } = await seeded();
    await deletionService.deleteWorkspaceData(ws._id);
    assert.equal(await ReportSchedule.countDocuments({ workspaceId: ws._id }), 0);
    assert.equal(await ReportDelivery.countDocuments({ workspaceId: ws._id }), 0);
    assert.equal(await ReportEmailSuppression.countDocuments({ workspaceId: ws._id }), 0);
    const again = await seeded();
    const stripeService = require('../src/services/stripeService');
    const realStripe = stripeService.stripe;
    stripeService.stripe = { subscriptions: { cancel: async () => {} } };
    try {
      await deletionService.deleteOrgData(again.org._id);
    } finally {
      stripeService.stripe = realStripe;
    }
    assert.equal(await ReportDelivery.countDocuments({ organizationId: again.org._id }), 0);
    assert.equal(await ReportSchedule.countDocuments({ organizationId: again.org._id }), 0);
    assert.equal(await ReportEmailSuppression.countDocuments({ organizationId: again.org._id }), 0);
  });

  it('the workspace export masks outside addresses and leaves out contact names; the org export keeps both; no secrets leave', async () => {
    const { ws, org } = await seeded();
    const entries = await exportService.serializeWorkspace(ws._id);
    const entry = entries.find((e) => e.name === 'monthly-email.json');
    assert.ok(entry, 'monthly-email.json in the workspace export');
    const text = String(entry.data);
    assert.ok(text.includes('j***@client.co'));
    assert.ok(!text.includes('jane@client.co'));
    assert.ok(!text.includes('Jane Smith'), 'viewers and editors never see contact names in the app either');
    assert.ok(!/shareTokenEnc|leaseOwner/.test(text));
    const data = JSON.parse(text);
    assert.equal(data.schedule.contacts[0].name, null);
    assert.equal(data.deliveries[0].status, 'sent');
    assert.equal(data.suppressions.length, 1);

    const orgEntries = await exportService.serializeOrg(org._id);
    const full = orgEntries.find((e) => e.name.endsWith('/monthly-email.json'));
    assert.ok(String(full.data).includes('jane@client.co'), 'owner/admin org export keeps addresses');
    assert.ok(String(full.data).includes('Jane Smith'), 'and names');
    assert.ok(!String(full.data).includes('shareTokenEnc'));
  });
});
