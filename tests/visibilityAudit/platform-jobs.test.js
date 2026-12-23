'use strict';
/**
 * AI Audits background work and data life cycle (aud/SPEC.md D14, section 6):
 * the retention rules, the isolation of the cron steps, index sync, and what
 * an organization's teardown, erasure and export do with prospects' data.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../aiTracker/helpers/db');
const { oid, seedOrg, seedLead, seedAudit } = require('./helpers/world');
const retention = require('../../src/services/visibilityAudit/retention');
const jobs = require('../../src/services/visibilityAudit/jobs');
const teardown = require('../../src/services/orgTeardown');
const exportService = require('../../src/services/exportService');
const domainService = require('../../src/services/domainService');
const emailIdentityService = require('../../src/services/emailIdentityService');
const Organization = require('../../src/models/Organization');
const Workspace = require('../../src/models/Workspace');
const VisibilityAudit = require('../../src/models/VisibilityAudit');
const VisibilityAuditLead = require('../../src/models/VisibilityAuditLead');
const VisibilityAuditPage = require('../../src/models/VisibilityAuditPage');
const VisibilityAuditDelivery = require('../../src/models/VisibilityAuditDelivery');
const VisibilityAuditSuppression = require('../../src/models/VisibilityAuditSuppression');

const MODELS = [VisibilityAudit, VisibilityAuditLead, VisibilityAuditPage, VisibilityAuditDelivery, VisibilityAuditSuppression];
const NOW = new Date('2026-12-23T04:35:00Z');
const ago = (months) => retention.monthsBefore(NOW, months);
/** Mongoose stamps updatedAt itself, so the age is written with the driver. */
const setDates = (Model, id, fields) => Model.collection.updateOne({ _id: id }, { $set: fields });

before(async () => {
  await db.connect();
  for (const M of MODELS) await M.syncIndexes();
}, { timeout: 180000 });
after(() => db.disconnect());
beforeEach(() => db.clear());

describe('retention (D14)', () => {
  const orgId = oid();
  async function oldLead(fields = {}, months = 25) {
    const lead = await seedLead(orgId, { email: 'pat@example.com', contactName: 'Pat', notes: 'call back', ...fields });
    const audit = await seedAudit(orgId, { leadId: lead._id, status: 'done', active: false });
    await VisibilityAuditDelivery.create({ organizationId: orgId, leadId: lead._id, event: 'lead.created', eventId: String(oid()), payload: { email: 'pat@example.com' } });
    await setDates(VisibilityAuditLead, lead._id, { updatedAt: ago(months), createdAt: ago(months) });
    return { lead, audit };
  }

  test('an untouched lead goes after 24 months, with its audits and webhook rows', async () => {
    const { lead } = await oldLead();
    const young = await oldLead({}, 23);
    assert.deepEqual(await retention.run({ now: NOW }), { leads: 1, audits: 1, answers: 0 });
    assert.equal(await VisibilityAuditLead.countDocuments({ _id: lead._id }), 0);
    assert.equal(await VisibilityAudit.countDocuments({ leadId: lead._id }), 0);
    assert.equal(await VisibilityAuditDelivery.countDocuments({ leadId: lead._id }), 0);
    assert.equal(await VisibilityAudit.countDocuments({ leadId: young.lead._id }), 1);
    assert.equal(await VisibilityAuditDelivery.countDocuments({ leadId: young.lead._id }), 1);
  });

  const workspace = async (organizationId) => {
    const _id = oid();
    await Workspace.collection.insertOne({ _id, organizationId, name: 'Client', workspaceNumber: 7 });
    return _id;
  };

  test('a client stays, and so does an old lead somebody touched', async () => {
    const client = await oldLead({ convertedWorkspaceId: await workspace(orgId), convertedAt: ago(30) });
    const touched = await oldLead();
    await VisibilityAuditLead.updateOne({ _id: touched.lead._id }, { $inc: { reportViews: 1 } });
    assert.equal((await retention.run({ now: NOW })).leads, 0);
    assert.equal(await VisibilityAuditLead.countDocuments({ _id: { $in: [client.lead._id, touched.lead._id] } }), 2);
    assert.equal(await VisibilityAudit.countDocuments({}), 2);
  });

  // W5: the personal data of a client that left stayed for good.
  test('a client whose workspace was deleted or moved away is a lead again', async () => {
    const deleted = await oldLead({ convertedWorkspaceId: oid(), convertedAt: ago(30) });
    const moved = await oldLead({ convertedWorkspaceId: await workspace(oid()), convertedAt: ago(30) });
    const recent = await oldLead({ convertedWorkspaceId: oid(), convertedAt: ago(5) }, 5);
    const refused = await oldLead({ convertedWorkspaceId: oid(), convertedAt: ago(30), doNotContact: true });
    assert.deepEqual(await retention.run({ now: NOW }), { leads: 3, audits: 3, answers: 0 });
    assert.equal(await VisibilityAuditLead.countDocuments({ _id: { $in: [deleted.lead._id, moved.lead._id] } }), 0);
    assert.ok(await VisibilityAuditLead.findById(recent.lead._id));
    assert.equal((await VisibilityAuditLead.findById(refused.lead._id).lean()).email, null);
  });

  test('an organization that is suspended or being restored keeps its clients: a missing workspace proves nothing', async () => {
    const org = await seedOrg({ tier: 'free' });
    const { lead } = await oldLead({ convertedWorkspaceId: oid(), convertedAt: ago(30) });
    await VisibilityAuditLead.collection.updateOne({ _id: lead._id }, { $set: { organizationId: org._id } });
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'restoring' } });
    assert.equal((await retention.run({ now: NOW })).leads, 0);
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'active' } });
    assert.equal((await retention.run({ now: NOW })).leads, 1);
  });

  test('many clients do not hide the leads that come after them', async () => {
    const client = await workspace(orgId);
    await VisibilityAuditLead.collection.insertMany(Array.from({ length: 250 }, () => ({
      organizationId: orgId, source: 'agency', host: 'a.com', service: 's', countryCode: 'US', convertedAt: ago(30), convertedWorkspaceId: client, updatedAt: ago(30),
    })));
    const { lead } = await oldLead();
    assert.equal((await retention.run({ now: NOW })).leads, 1);
    assert.equal(await VisibilityAuditLead.countDocuments({ _id: lead._id }), 0);
    assert.equal(await VisibilityAuditLead.countDocuments({}), 250);
  });

  test('"do not contact" keeps the website and forgets the person', async () => {
    const { lead } = await oldLead({
      doNotContact: true, phone: '+1 512 555 0100', consent: { marketing: true, text: 'yes', at: ago(25), page: 'x' },
      businessName: 'Dana Smith Plumbing', customQuestions: ['Can Dana Smith fix my pipe?'], reportViews: 4, firstViewedAt: ago(26), lastViewedAt: ago(25), bookingClickedAt: ago(25),
    });
    assert.equal((await retention.run({ now: NOW })).leads, 1);
    const row = await VisibilityAuditLead.findById(lead._id).lean();
    assert.equal(row.host, 'smithplumbing.com');
    assert.equal(row.doNotContact, true);
    assert.deepEqual(
      [row.email, row.contactName, row.phone, row.consent.text, row.notes, row.events.length, row.latestAuditId],
      [null, null, null, null, '', 0, null],
    );
    // W10: these stayed, and the row was still in the agency's list.
    assert.deepEqual(
      [row.businessName, row.customQuestions, row.reportViews, row.firstViewedAt, row.lastViewedAt, row.bookingClickedAt],
      [null, [], 0, null, null, null],
    );
    assert.equal(row.deletedAt.getTime(), NOW.getTime(), 'hidden, as after a delete by hand');
    assert.doesNotMatch(JSON.stringify(row), /dana|pat@|512 555/i);
    assert.equal(await VisibilityAudit.countDocuments({ leadId: lead._id }), 0);
    assert.equal((await retention.run({ now: NOW })).leads, 0, 'done once');
  });

  test('a new field of a lead is either emptied or listed here as nothing personal', () => {
    const keeps = ['_id', '__v', 'createdAt', 'updatedAt', 'organizationId', 'source', 'host', 'service', 'area', 'countryCode', 'status',
      'doNotContact', 'deletedAt', 'convertedWorkspaceId', 'convertedAt', 'convertedBy', 'createdBy'];
    const fields = new Set(Object.keys(VisibilityAuditLead.schema.paths).map((p) => p.split('.')[0]));
    assert.deepEqual([...fields].filter((f) => !keeps.includes(f) && !(f in retention.EMPTY_LEAD)), []);
  });

  test('raw answers go after 12 months, the frozen result stays', async () => {
    const answers = { q1_chatgpt: { status: 'ok', text: 'Try Smith Plumbing.' } };
    const result = { score: { value: 40 } };
    const old = await seedAudit(orgId, { status: 'done', active: false, answers, result });
    const young = await seedAudit(orgId, { status: 'done', active: false, answers, result });
    const running = await seedAudit(orgId, { status: 'running', answers });
    await setDates(VisibilityAudit, old._id, { createdAt: ago(13), updatedAt: ago(13) });
    await setDates(VisibilityAudit, young._id, { createdAt: ago(11) });
    await setDates(VisibilityAudit, running._id, { createdAt: ago(13) });
    assert.equal((await retention.run({ now: NOW })).answers, 1);
    const row = await VisibilityAudit.findById(old._id).lean();
    assert.equal(row.answers, undefined);
    assert.deepEqual(row.result, result);
    assert.equal(row.updatedAt.getTime(), ago(13).getTime());
    for (const a of [young, running]) assert.deepEqual((await VisibilityAudit.findById(a._id).lean()).answers, answers);
    assert.equal((await retention.run({ now: NOW })).answers, 0, 'nothing left for the next day');
  });

  test('more than one batch in a run', async () => {
    const rows = Array.from({ length: 450 }, () => ({
      organizationId: orgId, source: 'agency', host: 'a.com', service: 's', countryCode: 'US', convertedAt: null, convertedWorkspaceId: null, updatedAt: ago(30),
    }));
    await VisibilityAuditLead.collection.insertMany(rows);
    assert.equal((await retention.run({ now: NOW })).leads, 450);
  });

  test('months, at the end of a month and over a year', () => {
    const iso = (d, m) => retention.monthsBefore(new Date(d), m).toISOString().slice(0, 10);
    assert.deepEqual(
      [iso('2026-12-23', 24), iso('2026-03-31', 1), iso('2028-03-31', 1), iso('2026-01-31', 2), iso('2028-02-29', 12)],
      ['2024-12-23', '2026-02-28', '2028-02-29', '2025-11-30', '2027-02-28'],
    );
  });
});

describe('the cron steps are isolated', () => {
  let calls;
  let logs;
  const queue = (over = {}) => ({
    recoverOnBoot: async () => { calls.push('boot'); },
    sweepStale: async () => { calls.push('sweepStale'); },
    pump: async () => { calls.push('pump'); },
    stop: async () => { calls.push('stop'); },
    ...over,
  });
  function setDeps(over = {}) {
    calls = [];
    logs = [];
    jobs.__test.setDeps({
      queue: () => queue(over.queue),
      allowance: () => ({ reconcile: over.reconcile || (async () => { calls.push('reconcile'); return { settled: 0, released: 0 }; }) }),
      events: () => ({ sweep: over.sweep || (async () => { calls.push('events'); }) }),
      retention: () => ({ run: over.retention || (async () => ({ leads: 0, audits: 0, answers: 0 })) }),
      ready: over.ready || (() => true),
      log: { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
    });
  }
  afterEach(() => jobs.__test.resetDeps());

  test('a minute runs everything, the sweep before the pump', async () => {
    setDeps();
    await jobs.minute();
    assert.deepEqual([...calls].sort(), ['events', 'pump', 'reconcile', 'sweepStale']);
    assert.ok(calls.indexOf('sweepStale') < calls.indexOf('pump'));
    assert.deepEqual(logs, [], 'a quiet minute logs nothing');
  });

  test('one failing step does not stop the others, and nothing throws', async () => {
    const boom = async () => { throw new Error('boom'); };
    setDeps({ queue: { sweepStale: boom, recoverOnBoot: boom, stop: boom }, reconcile: boom, sweep: boom, retention: boom });
    await jobs.minute();
    await jobs.boot();
    await jobs.daily({ now: NOW });
    await jobs.shutdown();
    assert.deepEqual(calls, ['pump']);
    assert.equal(logs.filter((l) => l.includes('boom')).length, 6);
  });

  test('a module that cannot be loaded is one log line', async () => {
    setDeps();
    jobs.__test.setDeps({ queue: () => { throw new Error('Cannot find module'); }, log: { error: (...a) => logs.push(a.join(' ')), log() {} }, ready: () => true, allowance: () => ({ reconcile: async () => null }), events: () => ({ sweep: async () => {} }) });
    await jobs.boot();
    await jobs.minute();
    assert.equal(logs.length, 3);
  });

  test('a step still busy from the last minute is left out, the others run', async () => {
    let finish;
    setDeps({ sweep: () => { calls.push('events'); return new Promise((r) => { finish = r; }); } });
    const first = jobs.minute();
    await new Promise((r) => setImmediate(r));
    await jobs.minute();
    assert.equal(calls.filter((c) => c === 'events').length, 1);
    assert.equal(calls.filter((c) => c === 'pump').length, 2);
    finish();
    await first;
    const third = jobs.minute();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.filter((c) => c === 'events').length, 2, 'free again');
    finish();
    await third;
  });

  test('no database: the minute and the day wait', async () => {
    setDeps({ ready: () => false, retention: async () => { calls.push('retention'); return {}; } });
    await jobs.minute();
    await jobs.daily();
    assert.deepEqual(calls, []);
  });

  test('a shutdown never waits longer than its limit', async () => {
    setDeps({ queue: { stop: () => new Promise(() => {}) } });
    const t0 = Date.now();
    await jobs.shutdown({ timeoutMs: 40 });
    assert.ok(Date.now() - t0 < 1000);
    assert.match(logs[0], /longer than 40 ms/);
  });
});

describe('the data goes and leaves with the organization', () => {
  const orig = {};
  beforeEach(() => {
    orig.domains = domainService.removeAllForOrg;
    orig.sender = emailIdentityService.removeEmailDomainForOrg;
    domainService.removeAllForOrg = async () => ({ removed: 0, errors: [] });
    emailIdentityService.removeEmailDomainForOrg = async () => {};
  });
  afterEach(() => {
    domainService.removeAllForOrg = orig.domains;
    emailIdentityService.removeEmailDomainForOrg = orig.sender;
  });

  async function fullOrg() {
    const org = await seedOrg({ tier: 'free' });
    await VisibilityAuditPage.create({
      organizationId: org._id, slug: `agency-${org._id}`, live: true, headline: 'How visible are you?',
      webhook: { url: 'https://hooks.example.com/secret-path', secretEnc: 'SEALED-WEBHOOK', enabled: true },
    });
    const lead = await seedLead(org._id, { source: 'form', email: 'pat@example.com', contactName: 'Pat', events: [{ type: 'submitted', at: NOW, userId: oid() }] });
    const done = await seedAudit(org._id, {
      leadId: lead._id, status: 'done', active: false, reportTokenEnc: 'SEALED-TOKEN', runToken: 'RUN-TOKEN',
      answers: { q1_chatgpt: { text: 'RAW-ANSWER' } }, result: { score: { value: 40 } }, edits: { note: 'Hi Pat' },
      funding: { kind: 'allowance', state: 'settled', period: '2026-12' },
    });
    await seedAudit(org._id, { leadId: lead._id, status: 'failed', active: false });
    await VisibilityAuditDelivery.create({ organizationId: org._id, leadId: lead._id, event: 'lead.created', eventId: String(oid()), payload: {} });
    await VisibilityAuditSuppression.create({ organizationId: org._id, email: 'pat@example.com' });
    return { org, lead, done };
  }

  test('teardown removes all five kinds of rows of that organization only', async () => {
    const a = await fullOrg();
    const b = await fullOrg();
    const r = await teardown.teardownOrganization(a.org._id, { reason: 'test' });
    assert.equal(r.ok, true, JSON.stringify(r.steps.filter((s) => !s.ok)));
    for (const M of MODELS) {
      assert.equal(await M.countDocuments({ organizationId: a.org._id }), 0, M.modelName);
      assert.ok(await M.countDocuments({ organizationId: b.org._id }) >= 1, M.modelName);
    }
    const names = r.steps.map((s) => s.step);
    assert.ok(names.indexOf('ai audit page') < names.indexOf('ai audits'), 'the public page closes first');
  });

  test('a workspace teardown leaves the lead it came from', async () => {
    const { org } = await fullOrg();
    await teardown.teardownWorkspace(oid(), { reason: 'test' });
    assert.equal(await VisibilityAuditLead.countDocuments({ organizationId: org._id }), 1);
  });

  test('the export has the page, the leads and the finished reports, and no key to anything', async () => {
    const { org, done } = await fullOrg();
    const entries = await exportService.serializeOrg(org._id);
    const read = (name) => JSON.parse(entries.find((e) => e.name === name).data);
    assert.equal(read('ai-audits/page.json').headline, 'How visible are you?');
    assert.equal(read('ai-audits/leads.json')[0].email, 'pat@example.com');
    const audits = read('ai-audits/audits.json');
    assert.deepEqual(audits.map((a) => a._id), [String(done._id)]);
    assert.deepEqual([audits[0].result.score.value, audits[0].edits.note], [40, 'Hi Pat']);
    const manifest = read('manifest.json');
    assert.deepEqual([manifest.counts.auditLeads, manifest.counts.audits], [1, 1]);
    const all = entries.filter((e) => e.name.startsWith('ai-audits/')).map((e) => e.data).join('\n');
    const row = await VisibilityAudit.findById(done._id).lean();
    for (const secret of ['SEALED-WEBHOOK', 'secret-path', 'SEALED-TOKEN', 'RUN-TOKEN', 'RAW-ANSWER', row.statusTokenHash, row.reportTokenHash, 'funding']) {
      assert.ok(!all.includes(secret), secret);
    }
  });

  test('an organization without AI Audits exports no empty files', async () => {
    const org = await seedOrg({ tier: 'free' });
    const entries = await exportService.serializeOrg(org._id);
    assert.ok(!entries.some((e) => e.name.startsWith('ai-audits/')));
  });
});

describe('the indexes that carry a rule', () => {
  test('one running audit per dedupe key, one page per organization, one agency per slug, one delivery per event', async () => {
    const orgId = oid();
    await seedAudit(orgId, { dedupeKey: 'same' });
    await assert.rejects(seedAudit(orgId, { dedupeKey: 'same' }), (e) => e.code === 11000);
    await VisibilityAudit.updateMany({}, { $set: { active: false } });
    await seedAudit(orgId, { dedupeKey: 'same' });

    await VisibilityAuditPage.create({ organizationId: orgId, slug: 'north' });
    await assert.rejects(VisibilityAuditPage.create({ organizationId: orgId, slug: 'other' }), (e) => e.code === 11000);
    await assert.rejects(VisibilityAuditPage.create({ organizationId: oid(), slug: 'north' }), (e) => e.code === 11000);

    const delivery = () => VisibilityAuditDelivery.create({ organizationId: orgId, event: 'test', eventId: 'evt_1', payload: {} });
    await delivery();
    await assert.rejects(delivery(), (e) => e.code === 11000);
  });
});
