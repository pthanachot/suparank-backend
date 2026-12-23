'use strict';
/**
 * AI Audits: the agency's leads (services/visibilityAudit/leads, leadView, csv).
 * Real Mongo, no vendor, no email.
 *   node --test tests/visibilityAudit/leads.test.js
 */
const a = require('./helpers/agency');
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const AiTracker = require('../../src/models/AiTracker');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const VisibilityAudit = require('../../src/models/VisibilityAudit');
const VisibilityAuditDelivery = require('../../src/models/VisibilityAuditDelivery');
const VisibilityAuditLead = require('../../src/models/VisibilityAuditLead');
const VisibilityAuditPage = require('../../src/models/VisibilityAuditPage');
const Workspace = require('../../src/models/Workspace');
const csv = require('../../src/services/visibilityAudit/csv');
const leads = require('../../src/services/visibilityAudit/leads');
const leadView = require('../../src/services/visibilityAudit/leadView');

const { db, oid, ago, seedOrg, seedLead, seedReport, resultOf, refused, plain } = a;
const DAY = 24;

before(async () => { await db.connect(); a.setBrand('platform'); }, { timeout: 180000 });
after(async () => { a.restoreBrand(); await db.disconnect(); });

let org;
let other;
beforeEach(async () => {
  await db.clear();
  await a.seedTiers();
  org = plain(await seedOrg({ tier: 'agency' }));
  other = plain(await seedOrg({ tier: 'agency' }));
});

const hostsOf = (r) => r.leads.map((l) => l.host);

describe('the list', () => {
  test('only this organization, newest first, 25 a page, a page past the end is the last one', async () => {
    for (let i = 0; i < 27; i += 1) await seedLead(org._id, { host: `site${i}.com`, createdAt: ago(100 - i) });
    await seedLead(other._id, { host: 'other-agency.com' });
    const first = await leads.list(org, {});
    assert.deepEqual([first.total, first.page, first.pageSize, first.leads.length, first.leads[0].host], [27, 1, 25, 25, 'site26.com']);
    const last = await leads.list(org, { page: '9' });
    assert.deepEqual([last.page, hostsOf(last)], [2, ['site1.com', 'site0.com']]);
    assert.equal((await leads.list(org, { page: '-3' })).page, 1);
  });

  test('search is text, never a pattern or a query object', async () => {
    await seedLead(org._id, { host: 'smith.com', businessName: 'Smith (Austin) + Sons', email: 'dana@smith.com', contactName: 'Dana Hill' });
    await seedLead(org._id, { host: 'jones.com', businessName: 'Jones' });
    for (const q of ['(austin) +', 'https://www.Smith.com/contact?x=1', 'DANA@', 'hill']) assert.deepEqual(hostsOf(await leads.list(org, { q })), ['smith.com'], q);
    for (const q of ['.*', '^', '[a', 'smith.co$', '(a+)+$']) assert.equal((await leads.list(org, { q })).total, 0, q);
    assert.equal((await leads.list(org, { q: { $ne: '' } })).total, 2);
    assert.equal((await leads.list(org, { q: ['smith'] })).total, 2);
  });

  test('views, status and source; an unknown one is a 400', async () => {
    await seedLead(org._id, { host: 'new.com' });
    await seedLead(org._id, { host: 'wait.com', status: 'contacted', waiting: true, waitingReason: 'allowance', source: 'form' });
    await seedLead(org._id, { host: 'client.com', status: 'won', convertedWorkspaceId: oid() });
    // Still "new", but there is nothing to call about.
    await seedLead(org._id, { host: 'wait2.com', waiting: true, waitingReason: 'allowance' });
    await seedLead(org._id, { host: 'stop.com', doNotContact: true });
    await seedLead(org._id, { host: 'failed.com', latest: { state: 'failed' } });
    assert.deepEqual(hostsOf(await leads.list(org, { view: 'new' })), ['new.com']);
    assert.equal((await leads.overview({ org, userId: oid() })).leads.new, 1, 'the number on the tab is the length of the list');
    assert.deepEqual(hostsOf(await leads.list(org, { view: 'waiting' })), ['wait2.com', 'wait.com']);
    assert.deepEqual(hostsOf(await leads.list(org, { view: 'converted' })), ['client.com']);
    assert.deepEqual(hostsOf(await leads.list(org, { status: 'won' })), ['client.com']);
    assert.deepEqual(hostsOf(await leads.list(org, { source: 'form' })), ['wait.com']);
    assert.equal((await refused(leads.list(org, { view: { $ne: 1 } }))).status, 400);
    assert.equal((await refused(leads.list(org, { status: 'nope' }))).field, 'status');
  });

  test('hot: booking clicked, or opened twice within 7 days; the view and the row agree', async () => {
    const view = (hours) => ({ type: 'report_viewed', at: ago(hours) });
    const seed = (host, events, more = {}) => seedLead(org._id, { host, events, lastViewedAt: events.length ? events.at(-1).at : null, ...more });
    await seed('twice.com', [view(30), view(2)]);
    await seed('once.com', [view(2)]);
    await seed('old.com', [view(9 * DAY), view(6 * DAY)]);
    await seed('both-old.com', [view(20 * DAY), view(9 * DAY)]);
    await seed('booked.com', [], { bookingClickedAt: ago(40 * DAY) });
    await seed('stop.com', [view(30), view(2)], { doNotContact: true });
    await seed('client.com', [view(30), view(2)], { convertedWorkspaceId: oid() });
    const hot = (await leads.list(org, { view: 'hot' })).leads.map((l) => l.host).sort();
    assert.deepEqual(hot, ['booked.com', 'twice.com']);
    const all = (await leads.list(org, {})).leads;
    assert.deepEqual(all.filter((l) => l.hot).map((l) => l.host).sort(), hot);
  });

  test('a running audit shows its progress, a client its workspace, a workspace that left shows nothing', async () => {
    const lead = await seedLead(org._id, { host: 'run.com' });
    const audit = await a.seedAudit(lead, {
      status: 'running', active: true, result: null, finishedAt: null, questions: a.QUESTIONS, engines: a.ENGINE_IDS, progress: { done: 9, total: 36 },
    });
    await VisibilityAuditLead.updateOne({ _id: lead._id }, { $set: { latestAuditId: audit.audit._id, 'latest.state': 'queued' } });
    const ws = await Workspace.create({ workspaceNumber: 71001, name: 'Client', userId: oid(), organizationId: org._id });
    const gone = await Workspace.create({ workspaceNumber: 71002, name: 'Moved', userId: oid(), organizationId: other._id });
    await seedLead(org._id, { host: 'client.com', convertedWorkspaceId: ws._id });
    await seedLead(org._id, { host: 'moved.com', convertedWorkspaceId: gone._id });
    const by = Object.fromEntries((await leads.list(org, {})).leads.map((l) => [l.host, l]));
    assert.deepEqual([by['run.com'].audit.state, by['run.com'].audit.done, by['run.com'].audit.total], ['running', 9, 36]);
    assert.deepEqual(by['client.com'].converted, { workspaceNumber: 71001, workspaceName: 'Client' });
    assert.equal(by['moved.com'].converted, null);
  });
});

describe('the overview', () => {
  test('counts leads, not audits, and makes the page once', async () => {
    const { lead } = await seedReport(org._id, { lead: { reportViews: 3, bookingClickedAt: ago(1) } });
    await a.seedAudit(lead);
    await seedReport(org._id, { lead: { host: 'two.com', convertedWorkspaceId: oid(), reportViews: 1, status: 'won' } });
    await seedLead(org._id, { host: 'wait.com', waiting: true });
    await seedLead(org._id, { host: 'gone.com', doNotContact: true, deletedAt: new Date() });
    await seedReport(other._id, { lead: { reportViews: 9 } });
    const user = oid();
    const [one, two] = await Promise.all([leads.overview({ org, userId: user }), leads.overview({ org, userId: user })]);
    assert.equal(one.page.slug, two.page.slug);
    assert.equal(await VisibilityAuditPage.countDocuments({ organizationId: org._id }), 1);
    assert.deepEqual(one.leads, { total: 3, new: 1, waiting: 1, hot: 1 });
    assert.deepEqual(one.funnel, { views: 0, step2: 0, submitted: 0, reports: 2, opened: 2, booked: 1, converted: 1 });
    assert.deepEqual([one.plan.tier, one.plan.publicPage, one.usage.limit, one.questionCount, one.available], ['agency', true, 100, 8, true]);
    assert.deepEqual(one.engines.map((e) => [e.id, e.available]), a.ENGINE_IDS.map((id) => [id, true]));
  });
});

describe('one lead', () => {
  test('another agency\'s lead, audit or a deleted lead does not exist', async () => {
    const { lead, audit } = await seedReport(other._id);
    const closed = await seedLead(org._id, { doNotContact: true, deletedAt: new Date() });
    const user = String(oid());
    for (const id of [lead._id, closed._id]) {
      for (const run of [
        () => leads.detailOf(org, id), () => leads.update({ org, leadId: id, userId: user, body: { notes: 'x' } }),
        () => leads.remove({ org, leadId: id }), () => leads.runLead({ org, leadId: id, userId: user, body: {} }),
      ]) assert.equal((await refused(run())).status, 404);
    }
    for (const run of [
      () => leads.saveEdits({ org, auditId: audit._id, body: { note: 'x' } }), () => leads.setLink({ org, auditId: audit._id, body: { on: false } }), () => leads.reportPdf({ org, auditId: audit._id }),
    ]) assert.equal((await refused(run())).status, 404);
    assert.equal((await VisibilityAudit.findById(audit._id)).revokedAt, null);
    assert.equal(await VisibilityAuditLead.countDocuments({ _id: lead._id }), 1);
  });

  test('the detail has every field of the contract and no secret', async () => {
    const { lead, audit, token } = await seedReport(org._id, { lead: { notes: 'Call Monday', consent: { marketing: true, at: ago(3) }, attribution: { source: 'google', embedded: true } } });
    const d = await leads.detailOf(org, lead._id);
    assert.deepEqual(d.attribution, { source: 'google', medium: null, campaign: null, referrerHost: null, embedded: true });
    assert.deepEqual([d.notes, d.marketingConsent, d.audits.length, d.baseline], ['Call Monday', true, 1, null]);
    const { url, rivals, questions, ...report } = d.report;
    assert.ok(url.endsWith(token));
    assert.deepEqual(rivals[1], { name: 'ABC Home', named: 11, percent: 31 });
    assert.equal(questions.length, 8);
    assert.deepEqual(report, {
      // The day the report prints, not the day this row was finished.
      auditId: String(audit._id), checkedAt: '2026-12-20T10:00:00.000Z', revoked: false, revokedBy: null, note: null, videoUrl: null, hiddenRivals: [],
      readinessPassed: 7, readinessCounted: 12, topFix: 'Let AI crawlers read your site', failedReason: null, charged: false,
    });
    assert.equal(d.failedRun, null);
    const text = JSON.stringify(d);
    for (const secret of [audit.reportTokenHash, audit.reportTokenEnc, audit.statusTokenHash, 'spansByKey', 'dedupeKey']) assert.ok(!text.includes(secret), secret);
  });

  test('a failed new check keeps the old report and says why; a first failure has no link', async () => {
    const { lead, audit } = await seedReport(org._id);
    await a.seedAudit(lead, { status: 'failed', result: null, error: { code: 'TOO_FEW_ANSWERS', message: 'Too few AI answers came back for a report.' } });
    const d = await leads.detailOf(org, lead._id);
    assert.equal(d.report.auditId, String(audit._id));
    assert.equal(d.report.failedReason, 'Too few AI answers came back for a report.');
    const failedAt = (await VisibilityAudit.findOne({ leadId: lead._id, status: 'failed' })).finishedAt;
    assert.deepEqual(d.failedRun, { at: failedAt.toISOString() });
    const fresh = await seedLead(org._id, { host: 'fail.com' });
    await a.seedAudit(fresh, { status: 'failed', result: null, error: { code: 'X', message: 'It did not work.' } });
    const f = await leads.detailOf(org, fresh._id);
    assert.deepEqual([f.report.url, f.report.failedReason, f.outreach, f.failedRun], [null, 'It did not work.', null, null]);
    // The next check that works takes the notice away.
    await a.seedAudit(lead, { questions: a.QUESTIONS, engines: a.ENGINE_IDS, result: resultOf() });
    assert.equal((await leads.detailOf(org, lead._id)).failedRun, null);
  });

  test('charged: only when something was really taken for the report', async () => {
    const noScore = { ...resultOf(), score: { value: null, level: null, named: 0, measured: 3 }, summary: { score: null, named: 0, measured: 3, topFix: null } };
    for (const [state, result, charged] of [
      ['settled', resultOf(), true], ['released', noScore, false], ['none', resultOf(), false],
      // The moment between the report and the settle.
      ['reserved', resultOf(), true], ['reserved', noScore, false],
    ]) {
      const { lead } = await seedReport(org._id, { audit: { funding: { kind: state === 'none' ? 'none' : 'allowance', state } }, result });
      assert.equal((await leads.detailOf(org, lead._id)).report.charged, charged, `${state} ${result.score.value}`);
    }
  });

  test('notes: a save from an older text is refused and changes nothing, the same save twice is fine', async () => {
    const { lead } = await seedReport(org._id);
    const put = (body) => leads.update({ org, leadId: lead._id, userId: String(oid()), body });
    await put({ notes: 'Adam: wants a price', notesBefore: '' });
    const err = await refused(put({ notes: 'Nora: sent the link', notesBefore: '', phone: '+1 512 555 0101', status: 'won' }));
    assert.deepEqual([err.status, err.code, err.notes], [409, 'NOTES_CHANGED', 'Adam: wants a price']);
    const row = await VisibilityAuditLead.findById(lead._id).lean();
    assert.deepEqual([row.notes, row.status, row.phone === '+1 512 555 0101'], ['Adam: wants a price', 'new', false]);
    assert.equal((await put({ notes: 'Adam: wants a price', notesBefore: '' })).notes, 'Adam: wants a price');
    assert.equal((await put({ notes: 'Both', notesBefore: 'Adam: wants a price' })).notes, 'Both');
    assert.equal((await put({ notes: 'Without it, as before' })).notes, 'Without it, as before');
  });

  test('update: checks, trims, keeps notes as typed, and writes one timeline line for a new status', async () => {
    const { lead } = await seedReport(org._id);
    const user = String(oid());
    const put = (body) => leads.update({ org, leadId: lead._id, userId: user, body });
    const d = await put({ status: 'contacted', notes: '  Call\nMonday  ', email: ' Dana@Smith.com ', contactName: 'Dana', phone: null, host: 'evil.com', organizationId: String(other._id) });
    assert.deepEqual([d.status, d.notes, d.email, d.contactName, d.phone, d.host], ['contacted', '  Call\nMonday  ', 'dana@smith.com', 'Dana', null, 'smithplumbing.com']);
    await put({ status: 'contacted' });
    const row = await VisibilityAuditLead.findById(lead._id).lean();
    const lines = row.events.filter((e) => e.type === 'status_changed');
    assert.deepEqual(lines.map((e) => e.data), [{ from: 'new', to: 'contacted' }]);
    assert.equal(String(row.organizationId), String(org._id));
    assert.equal((await refused(put({ status: 'boss' }))).field, 'status');
    assert.equal((await refused(put({ email: 'nope' }))).field, 'email');
    assert.equal((await refused(put({ notes: 'x'.repeat(4001) }))).field, 'notes');
    assert.equal((await refused(put({ notes: { $gt: '' } }))).field, 'notes');
    assert.equal((await refused(put(null))).status, 400);
  });
});

describe('delete', () => {
  test('takes the audits and webhook rows with it, nobody else\'s', async () => {
    const { lead } = await seedReport(org._id);
    const kept = await seedReport(org._id, { lead: { host: 'kept.com' } });
    for (const l of [lead, kept.lead]) {
      await VisibilityAuditDelivery.create({ organizationId: org._id, leadId: l._id, event: 'lead.created', eventId: `evt_${l._id}`, payload: {}, runAt: new Date() });
    }
    assert.deepEqual(await leads.remove({ org, leadId: lead._id }), { ok: true });
    assert.deepEqual(
      [await VisibilityAuditLead.countDocuments({}), await VisibilityAudit.countDocuments({}), await VisibilityAuditDelivery.countDocuments({})], [1, 1, 1],
    );
  });

  test('not while an audit runs', async () => {
    const { lead } = await seedReport(org._id);
    await a.seedAudit(lead, { status: 'running', active: true, result: null });
    const err = await refused(leads.remove({ org, leadId: lead._id }));
    assert.deepEqual([err.status, err.code], [409, 'AUDIT_RUNNING']);
    assert.equal(await VisibilityAudit.countDocuments({}), 2);
  });

  test('a business that asked for no contact stays refused after its lead is deleted, with nothing of the person left', async () => {
    const { lead } = await seedReport(org._id, { lead: { doNotContact: true, email: 'dana@smith.com', contactName: 'Dana', phone: '1', notes: 'secret', customQuestions: ['Who?'], attribution: { source: 'x' } } });
    await leads.remove({ org, leadId: lead._id });
    assert.equal((await leads.list(org, {})).total, 0);
    assert.equal(await VisibilityAudit.countDocuments({}), 0);
    const row = await VisibilityAuditLead.findById(lead._id).lean();
    assert.deepEqual([row.host, row.doNotContact, row.email, row.contactName, row.phone, row.notes, row.customQuestions, row.businessName, row.attribution.source, row.latest.named],
      ['smithplumbing.com', true, null, null, null, '', [], null, null, null]);
    const err = await refused(leads.start({ org, userId: String(oid()), body: { website: 'www.smithplumbing.com', service: 'plumber', area: 'Austin', countryCode: 'US' } }));
    assert.deepEqual([err.status, err.code], [409, 'DO_NOT_CONTACT']);
  });
});

describe('the report', () => {
  test('hiding a rival: only names of the report, and the list shows the next one', async () => {
    const { lead, audit } = await seedReport(org._id);
    const d = await leads.saveEdits({ org, auditId: audit._id, body: { hiddenRivals: ['Radiant Plumbing', 'Not In The Report', 'Radiant Plumbing'], note: ' Hello \r\n\r\n\r\n\r\n\u2014 Sam ', videoUrl: 'https://www.loom.com/share/1' } });
    assert.deepEqual([d.report.hiddenRivals, d.report.videoUrl], [['Radiant Plumbing'], 'https://www.loom.com/share/1']);
    assert.ok(!/[\u2013\u2014]/.test(d.report.note));
    assert.deepEqual([d.audit.topRival, d.audit.topRivalNamed], ['ABC Home', 11]);
    assert.equal(d.report.rivals.length, 4, 'the dialog still lists the hidden one');
    assert.equal((await leads.saveEdits({ org, auditId: audit._id, body: { note: '' } })).report.note, null);
    assert.equal((await VisibilityAuditLead.findById(lead._id)).latest.topRival, 'ABC Home');
    for (const [field, value] of [['videoUrl', 'http://x.com/v'], ['videoUrl', 'javascript:alert(1)'], ['hiddenRivals', 'Radiant'], ['note', 'x'.repeat(1201)]]) {
      assert.equal((await refused(leads.saveEdits({ org, auditId: audit._id, body: { [field]: value } }))).field, field);
    }
  });

  test('the link: off by the agency can go on again, off by the business cannot', async () => {
    const { lead, audit } = await seedReport(org._id);
    const set = (on) => leads.setLink({ org, auditId: audit._id, body: { on } });
    const off = await set(false);
    assert.deepEqual([off.report.revoked, off.report.revokedBy, off.outreach, Boolean(off.report.url)], [true, 'agency', null, true]);
    assert.equal((await set(true)).report.revoked, false);
    await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { revokedAt: new Date(), revokedBy: 'prospect' } });
    assert.equal((await set(false)).report.revokedBy, 'prospect');
    assert.deepEqual([(await refused(set(true))).status, (await VisibilityAudit.findById(audit._id)).revokedBy], [409, 'prospect']);
    await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { revokedAt: new Date(), revokedBy: 'agency' } });
    await VisibilityAuditLead.updateOne({ _id: lead._id }, { $set: { doNotContact: true } });
    assert.equal((await refused(set(true))).code, 'REMOVED_BY_PROSPECT');
    assert.equal((await refused(set('yes'))).field, 'on');
  });

  test('edits, link and PDF need a finished report', async () => {
    const lead = await seedLead(org._id);
    const { audit } = await a.seedAudit(lead, { status: 'running', active: true, result: null });
    assert.equal((await refused(leads.saveEdits({ org, auditId: audit._id, body: { note: 'x' } }))).code, 'NOT_READY');
    assert.equal((await refused(leads.reportPdf({ org, auditId: audit._id }))).status, 409);
  });
});

describe('the message to send', () => {
  const outreachOf = async (options) => {
    const { lead } = await seedReport(org._id, options);
    return (await leads.detailOf(org, lead._id)).outreach;
  };
  const clean = (text) => {
    assert.ok(leadView.wordCount(text) < 80, `${leadView.wordCount(text)} words: ${text}`);
    assert.ok(!/[\u2013\u2014]/.test(text));
    // The link of a plan without white label is on the platform's own domain.
    assert.ok(!/suparank|guarantee|promise|better than/i.test(text.replace(/https:\S+/g, '')), text);
  };

  test('not named: the counts of the report, the link, the agency', async () => {
    const o = await outreachOf({ lead: { contactName: 'Dana Hill' } });
    clean(o.body);
    assert.equal(o.subject, 'What AI answers for "plumber in Austin"');
    assert.match(o.body, /^Hi Dana,\n\nOn 20 December I checked up to 8 questions about "plumber in Austin" in ChatGPT, Gemini, Google, Perplexity and Claude\./);
    assert.match(o.body, /None of the 36 answers named Smith Plumbing\. Radiant Plumbing was named in 19\./);
    assert.match(o.body, /https:\/\/\S+/);
    assert.ok(o.body.trimEnd().endsWith(org.name));
  });

  test('"up to" only when an engine got fewer questions', async () => {
    const result = resultOf();
    result.engines = result.engines.filter((e) => e.id !== 'claude');
    assert.match((await outreachOf({ result })).body, /I checked 8 questions about/);
  });

  test('named, but missing on some questions; a hidden rival is never used', async () => {
    const o = await outreachOf({ result: resultOf({ named: 9, open: ['q1', 'q2', 'q3', 'q4', 'q5'] }) });
    clean(o.body);
    assert.match(o.body, /^Hi,\n/);
    assert.match(o.body, /Smith Plumbing was named in 9 of 36 answers\. For 5 of the 8 questions, AI named others and not you\./);
    const hidden = await outreachOf({ audit: { edits: { hiddenRivals: ['radiant plumbing', 'ABC Home'] } }, result: resultOf({ named: 9 }) });
    assert.ok(!hidden.body.includes('AI named others'));
    const zero = await outreachOf({ audit: { edits: { hiddenRivals: ['Radiant Plumbing', 'ABC Home', 'Yelp', 'One Time Rooter'] } } });
    assert.match(zero.body, /None of the 36 answers named Smith Plumbing\.\n/);
  });

  test('nobody named at all, and every question already answered with this business', async () => {
    const none = await outreachOf({ result: resultOf({ rivals: [], open: [], headline: 'no_business' }) });
    clean(none.body);
    assert.match(none.body, /None of the 36 answers named a business\./);
    const all = await outreachOf({ result: resultOf({ named: 30, open: [] }) });
    clean(all.body);
    assert.match(all.body, /was named in 30 of 36 answers\.\n/);
  });

  test('very long names still give a message under 80 words', async () => {
    const long = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ').slice(0, 119);
    for (const named of [0, 9]) {
      const o = await outreachOf({
        lead: { businessName: long, service: 'emergency heating and cooling repair for old homes and small shops', area: 'North and East Greater Austin', source: 'form', contactName: 'Dana' },
        result: resultOf({ named, rivals: [{ name: long, named: 19, percent: 53, ahead: true, listed: true }] }),
      });
      clean(o.body);
      assert.match(o.body, /https:\/\//);
    }
  });

  test('the brand signs a white label message; none for a business that wants no contact', async () => {
    a.setBrand('full');
    try {
      const { lead } = await seedReport(org._id);
      assert.ok((await leads.detailOf(org, lead._id)).outreach.body.endsWith('Northwind'));
      a.setBrand('broken');
      assert.ok((await leads.detailOf(org, lead._id)).outreach.body.endsWith(org.name), 'a brand lookup that fails does not close the lead');
    } finally { a.setBrand('platform'); }
    assert.equal(await outreachOf({ lead: { doNotContact: true } }), null);
  });
});

describe('then and now', () => {
  async function seedClient({ scans = [], domain = 'www.SmithPlumbing.com', before: beforeFields = {}, lead: leadFields = {} } = {}) {
    const ws = await Workspace.create({ workspaceNumber: 72000 + Math.floor(Math.random() * 9999), name: `C ${oid()}`, userId: oid(), organizationId: org._id });
    const { lead } = await seedReport(org._id, {
      lead: { convertedWorkspaceId: ws._id, convertedAt: ago(24), status: 'won', ...leadFields }, audit: { finishedAt: ago(48), ...beforeFields }, result: resultOf({ named: 2 }),
    });
    const tracker = await AiTracker.create({ workspaceId: ws._id, name: 'C', domain, defaultModels: ['chatgpt'] });
    for (const s of scans) {
      const results = (s.results || []).map((r) => ({ promptId: oid(), ...r }));
      await AiTrackerScan.create({ trackerId: tracker._id, status: 'ready', trigger: 'manual', ...s, results });
    }
    return lead;
  }
  /** A stored answer. Its text decides; `mentioned` is the tracker's own reading. */
  const platform = (platformId, named, more = {}) => ({
    platformId, mentioned: named, aiResponse: named ? 'I would call **Smith Plumbing** first.' : 'I would call Radiant Plumbing first.', ...more,
  });

  test('null before the conversion, and no "now" before the first scan', async () => {
    const { lead } = await seedReport(org._id);
    assert.equal((await leads.detailOf(org, lead._id)).baseline, null);
    const client = await seedClient();
    assert.deepEqual((await leads.detailOf(org, client._id)).baseline, { then: { named: 2, measured: 36, at: '2026-12-20T10:00:00.000Z' }, now: null });
  });

  test('the same measure: shared questions, the audit\'s engines, answers that came back, the newest full scan', async () => {
    const q = (i) => a.QUESTIONS[i].text;
    const lead = await seedClient({
      scans: [
        { completedAt: ago(20), results: [{ prompt: q(0), platforms: [platform('chatgpt', false)] }] },
        {
          completedAt: ago(5),
          results: [
            { prompt: `  ${q(0).toUpperCase()} `, platforms: [platform('chatgpt', true), platform('gemini', false), platform('claude', false, { error: true }), platform('ai_overview', false, { noAnswer: true }), platform('ai_mode', true)] },
            { prompt: q(1), platforms: [platform('perplexity', true)] },
            { prompt: 'A question the agency added later', platforms: [platform('chatgpt', true)] },
          ],
        },
        { completedAt: ago(1), trigger: 'single', results: [{ prompt: q(0), platforms: [platform('chatgpt', false)] }] },
      ],
    });
    const { now } = (await leads.detailOf(org, lead._id)).baseline;
    assert.deepEqual([now.named, now.measured], [2, 3]);
    const elsewhere = await seedClient({ domain: 'another-site.com', scans: [{ completedAt: ago(5), results: [{ prompt: q(0), platforms: [platform('chatgpt', true)] }] }] });
    assert.equal((await leads.detailOf(org, elsewhere._id)).baseline.now, null);
  });

  test('"now" is read with the name rules of the audit, not with those of the tracker', async () => {
    // [the client, its website, the name in the answer, is that the client?]
    for (const [name, host, inAnswer, own] of [
      ['Austin Dental', 'austindental.com', 'Austin Dental Care', false], ['Smith Plumbing', 'smithplumbing.com', 'Joe Smith Plumbing', false],
      ['Smile Dental', 'smiledental.com', 'Bright Smile Dental', false], ['Austin Dental', 'austindental.com', 'Austin Dental', true],
      ['Smith Plumbing', 'smithplumbing.com', 'Smith Plumbing', true],
    ]) {
      for (const listedAs of [inAnswer, name]) {
        const text = `Here are good choices:\n\n1. **${inAnswer}**: open on Saturday\n2. **Radiant Group**: fast`;
        const brandRanking = [{ brandName: listedAs, isTargetBrand: true }, { brandName: 'Radiant Group' }];
        const lead = await seedClient({
          domain: host, lead: { host, businessName: name }, before: { input: { host, businessName: name, service: name.split(' ')[1].toLowerCase(), area: 'Austin', countryCode: 'US' } },
          scans: [{ completedAt: ago(5), results: [{ prompt: a.QUESTIONS[0].text, platforms: [platform('chatgpt', true, { aiResponse: text, brandRanking })] }] }],
        });
        const { now } = (await leads.detailOf(org, lead._id)).baseline;
        assert.deepEqual([now.named, now.measured], [own ? 1 : 0, 1], `${name} in "${inAnswer}", listed as ${listedAs}`);
      }
    }
  });

  test('an answer taken over from an earlier scan is read there; one without a text is not counted', async () => {
    const promptId = oid();
    const source = oid();
    const prompt = a.QUESTIONS[0].text;
    const carried = (platformId, scanId) => ({ platformId, mentioned: true, carried: true, carriedFrom: { scanId, answeredAt: ago(30) } });
    const lead = await seedClient({
      scans: [
        { _id: source, completedAt: ago(30), results: [{ promptId, prompt, platforms: [platform('claude', true)] }] },
        { completedAt: ago(5), results: [{ promptId, prompt, platforms: [platform('chatgpt', false), carried('claude', source), carried('gemini', oid())] }] },
      ],
    });
    const { now } = (await leads.detailOf(org, lead._id)).baseline;
    assert.deepEqual([now.named, now.measured], [1, 2]);
  });

  test('after the workspace moved to another organization its scans are not shown', async () => {
    const lead = await seedClient({ scans: [{ completedAt: ago(5), results: [{ prompt: a.QUESTIONS[0].text, platforms: [platform('chatgpt', true)] }] }] });
    assert.equal((await leads.detailOf(org, lead._id)).baseline.now.named, 1);
    await Workspace.updateOne({ _id: lead.convertedWorkspaceId }, { $set: { organizationId: other._id } });
    const { baseline, converted } = await leads.detailOf(org, lead._id);
    assert.deepEqual([baseline.now, baseline.then.named, converted], [null, 2, null]);
  });

  test('"then" is the report from before the conversion, not a newer check', async () => {
    const lead = await seedClient();
    await a.seedAudit(lead, { questions: a.QUESTIONS, engines: a.ENGINE_IDS, result: resultOf({ named: 20 }), finishedAt: ago(1) });
    const d = await leads.detailOf(org, lead._id);
    assert.equal(d.baseline.then.named, 2);
    assert.equal(d.audits[0].named, 20);
  });
});

describe('the export', () => {
  /** The cells of one line, quotes read. */
  const cellsOf = (line) => [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] === undefined ? m[2] : m[1].replace(/""/g, '"')));

  test('no cell runs as a formula, and the text survives', () => {
    for (const bad of ['=HYPERLINK("http://x")', '+1 512 555 0100', '-2+3', '@SUM(A1)', '\t=1', '  =1+1', '\r=1']) {
      assert.match(csv.csvCell(bad), /^"?'/, JSON.stringify(bad));
    }
    assert.equal(csv.csvCell('Smith, "Joe"\nSons'), '"Smith, ""Joe""\nSons"');
    assert.deepEqual([csv.csvCell(-4), csv.csvCell(0), csv.csvCell(null), csv.csvCell('Müller')], ['-4', '0', '', 'Müller']);
  });

  test('every lead of this agency, with a link only when it opens', async () => {
    const { token, lead } = await seedReport(org._id, { lead: { businessName: '=cmd|calc', email: 'dana@smith.com', consent: { marketing: true, at: ago(1) } } });
    const off = await seedReport(org._id, { lead: { host: 'off.com' }, audit: { revokedAt: new Date(), revokedBy: 'agency' } });
    await seedLead(org._id, { host: 'hidden.com', deletedAt: new Date() });
    await seedReport(other._id, { lead: { host: 'other-agency.com' } });
    const { filename, csv: text } = await leads.exportCsv(org);
    assert.equal(filename, 'ai-audit-leads.csv');
    assert.ok(text.startsWith('\uFEFFAdded,Business,Website,'));
    const lines = text.trimEnd().split('\r\n');
    assert.equal(lines.length, 3);
    const line = lines.find((l) => l.includes('dana@smith.com'));
    assert.ok(line.includes("'=cmd|calc") && line.includes(token));
    assert.ok(!text.includes(off.token) && !text.includes('other-agency.com') && !text.includes('hidden.com'));
    const cells = cellsOf(line);
    assert.equal(cells.length, csv.COLUMNS.length);
    // The same text as on the lead, ready for a mail tool. None without a link.
    const cell = (from, title) => from[csv.COLUMNS.findIndex(([t]) => t === title)];
    const { outreach } = await leads.detailOf(org, lead._id);
    assert.deepEqual([cell(cells, 'Subject'), cell(cells, 'Message')], [outreach.subject, outreach.body.replace(/^=/, "'=")]);
    assert.ok(cell(cells, 'Message').includes(token));
    const offCells = cellsOf(lines.find((l) => l.includes('off.com')));
    assert.deepEqual([cell(offCells, 'Report link'), cell(offCells, 'Subject'), cell(offCells, 'Message')], ['', '', '']);
  });
});
