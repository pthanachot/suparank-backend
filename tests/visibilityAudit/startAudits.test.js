'use strict';
/**
 * AI Audits: audits the agency starts (leads.start, runLead, startBatch,
 * previewQuestions) through the real createAudit, allowance and credits. The
 * queue is off (helpers/agency.js), so no audit runs.
 *   node --test tests/visibilityAudit/startAudits.test.js
 */
const a = require('./helpers/agency');
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const VisibilityAudit = require('../../src/models/VisibilityAudit');
const VisibilityAuditLead = require('../../src/models/VisibilityAuditLead');
const createAuditService = require('../../src/services/visibilityAudit/createAudit');
const leads = require('../../src/services/visibilityAudit/leads');

const { db, oid, seedOrg, seedLead, seedReport, refused, plain } = a;
const realCreate = createAuditService.createAudit;

before(async () => { await db.connect(); a.setBrand('platform'); }, { timeout: 180000 });
after(async () => { a.restoreBrand(); await db.disconnect(); });
beforeEach(async () => { await db.clear(); await a.seedTiers(); });
afterEach(() => { createAuditService.createAudit = realCreate; });

const BODY = { website: 'https://www.smithplumbing.com/', businessName: 'Smith Plumbing', service: 'plumber', area: 'Austin', countryCode: 'US' };
const line = (n, more = {}) => ({ website: `shop${n}.com`, businessName: null, service: 'plumber', area: 'Austin', ...more });

describe('one audit', () => {
  test('saves the lead and queues the audit before a batch', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const user = String(oid());
    const d = await leads.start({ org, userId: user, body: { ...BODY, email: 'dana@smithplumbing.com', contactName: 'Dana', questions: ['Who fixes a boiler in Austin?'], useCredits: false } });
    assert.deepEqual([d.host, d.source, d.email, d.contactName, d.audit.state, d.audit.total > 0, d.waiting], ['smithplumbing.com', 'agency', 'dana@smithplumbing.com', 'Dana', 'queued', false, false]);
    const row = await VisibilityAudit.findOne({}).lean();
    assert.deepEqual([row.priority, String(row.userId), String(row.organizationId), row.input.customQuestions], [1, user, String(org._id), ['Who fixes a boiler in Austin?']]);
    // The same business again while it runs: the same lead, nothing new.
    assert.equal((await leads.start({ org, userId: user, body: BODY })).id, d.id);
    assert.equal(await VisibilityAudit.countDocuments({}), 1);
  });

  test('a bad field names itself; useCredits must be exactly true', async () => {
    const org = plain(await seedOrg({ tier: 'free' }));
    const start = (more) => leads.start({ org, userId: String(oid()), body: { ...BODY, ...more } });
    assert.equal((await refused(start({ website: 'not a site' }))).field, 'website');
    assert.equal((await refused(start({ service: '' }))).field, 'service');
    assert.equal((await refused(start({ countryCode: 'ZZ' }))).field, 'countryCode');
    assert.equal((await refused(start({ email: 'nope' }))).field, 'email');
    assert.equal((await refused(leads.start({ org, userId: String(oid()), body: 'x' }))).status, 400);
    assert.equal(await VisibilityAuditLead.countDocuments({}), 0);
  });

  test('over the allowance: 429 with the price in credits, then 402, then paid with credits', async () => {
    const user = String(oid());
    const org = plain(await seedOrg({ tier: 'standard' }));
    for (let i = 0; i < 5; i += 1) await leads.start({ org, userId: user, body: { ...BODY, website: `a${i}.com` } });
    const start = (useCredits) => leads.start({ org, userId: user, body: { ...BODY, useCredits } });
    const over = await refused(start('true'));
    assert.deepEqual([over.status, over.code], [429, 'QUOTA_EXCEEDED']);
    assert.deepEqual([(await refused(start(true))).status, await VisibilityAuditLead.countDocuments({})], [402, 5]);
    await require('../../src/services/creditService').grantGeneralCredits(String(org._id), 50, 'test');
    assert.equal((await start(true)).audit.state, 'queued');
    assert.equal((await refused(start(true)).catch(() => ({ code: 'SAME_LEAD' }))).code, 'SAME_LEAD');
  });
});

describe('a business that is in the list already', () => {
  test('is refused with the lead to open, also with other words; allowDuplicate starts it', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const user = String(oid());
    const { lead } = await seedReport(org._id);
    const start = (more) => leads.start({ org, userId: user, body: { ...BODY, ...more } });
    for (const more of [{}, { service: 'drain cleaning', area: null }, { website: 'SMITHPLUMBING.com/about' }, { allowDuplicate: 'true' }]) {
      const err = await refused(start(more));
      assert.deepEqual([err.status, err.code, err.leadId, err.businessName], [409, 'LEAD_EXISTS', String(lead._id), 'Smith Plumbing'], JSON.stringify(more));
    }
    assert.deepEqual([await VisibilityAuditLead.countDocuments({}), await VisibilityAudit.countDocuments({})], [1, 1], 'nothing was saved or taken');
    const second = await start({ service: 'drain cleaning', allowDuplicate: true });
    assert.notEqual(second.id, String(lead._id));
    assert.equal(second.audit.state, 'queued');
  });

  test('another agency\'s lead says nothing, and "do not contact" keeps its own answer', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const other = plain(await seedOrg({ tier: 'standard' }));
    await seedReport(other._id);
    const start = (website) => leads.start({ org, userId: String(oid()), body: { ...BODY, website } });
    assert.equal((await start('smithplumbing.com')).audit.state, 'queued');
    await seedLead(org._id, { host: 'stop.com', doNotContact: true });
    assert.equal((await refused(start('stop.com'))).code, 'DO_NOT_CONTACT');
  });
});

describe('run a lead', () => {
  test('a waiting lead runs, and a lead with a report gets a new check', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const user = String(oid());
    const waiting = await seedLead(org._id, { host: 'wait.com', waiting: true, waitingReason: 'budget', source: 'form', email: 'v@wait.com' });
    const d = await leads.runLead({ org, leadId: waiting._id, userId: user, body: { useCredits: false } });
    assert.deepEqual([d.id, d.waiting, d.audit.state], [String(waiting._id), false, 'queued']);
    const { lead, audit } = await seedReport(org._id, { audit: { startedAt: new Date(), finishedAt: new Date() } });
    const again = await leads.runLead({ org, leadId: lead._id, userId: user, body: null });
    assert.notEqual(again.audit.id, String(audit._id));
    assert.deepEqual([again.audit.state, again.audits.length, again.report.auditId], ['queued', 2, String(audit._id)]);
  });

  test('never a business that asked for no contact', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const lead = await seedLead(org._id, { doNotContact: true });
    assert.equal((await refused(leads.runLead({ org, leadId: lead._id, userId: String(oid()), body: {} }))).code, 'DO_NOT_CONTACT');
  });
});

describe('a batch', () => {
  const batch = (org, items, more = {}) => leads.startBatch({ org, userId: String(oid()), body: { items, countryCode: 'US', useCredits: false, ...more } });

  test('bad and repeated lines are named, the others start with priority 2, over the allowance they wait', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    await seedLead(org._id, { host: 'stop.com', doNotContact: true });
    const r = await batch(org, [
      line(1), { website: 'not a site', service: 'plumber' }, line(1, { website: 'https://www.SHOP1.com/', service: ' Plumber ', area: 'austin' }), null, line(1, { service: 'electrician' }),
      line(0, { website: 'stop.com' }), line(3), line(4), line(5), line(6), line(7),
    ]);
    assert.deepEqual([r.started, r.waiting], [5, 2]);
    assert.deepEqual(r.rejected.map((x) => [x.line, x.website]), [[2, 'not a site'], [3, 'https://www.SHOP1.com/'], [4, ''], [6, 'stop.com']]);
    assert.equal(r.rejected[1].error, 'The same as line 1.');
    for (const x of r.rejected) assert.ok(x.error.length > 5 && !/[\u2013\u2014]/.test(x.error));
    assert.deepEqual(await VisibilityAudit.distinct('priority'), [2]);
    assert.equal(await VisibilityAudit.countDocuments({ organizationId: org._id }), 5);
    const waiting = await VisibilityAuditLead.find({ waiting: true }).sort({ host: 1 }).lean();
    assert.deepEqual(waiting.map((l) => [l.host, l.waitingReason]), [['shop6.com', 'allowance'], ['shop7.com', 'allowance']]);
  });

  test('a line brings its country and contact; no country means the one of the list', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const r = await batch(org, [
      line(1, { countryCode: 'uk', email: ' Dana@Shop1.com ', contactName: 'Dana Hill', phone: '+44 20 7946 0000' }), line(2, { countryCode: null }),
      line(3, { countryCode: 'ZZ' }), line(4, { email: 'nope' }), line(5, { phone: 'call me' }),
    ]);
    assert.deepEqual([r.started, r.rejected.map((x) => x.line)], [2, [3, 4, 5]]);
    const [one, two] = await VisibilityAuditLead.find({}).sort({ host: 1 }).lean();
    assert.deepEqual([one.countryCode, one.email, one.contactName, one.phone], ['GB', 'dana@shop1.com', 'Dana Hill', '+44 20 7946 0000']);
    assert.deepEqual([two.countryCode, two.email, two.contactName, two.phone], ['US', null, null, null]);
    assert.equal((await VisibilityAudit.findOne({ leadId: one._id }).lean()).input.countryCode, 'GB');
  });

  test('directory sites and businesses in the list are refused with a reason; two cities of one new business are fine', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    await seedLead(org._id, { host: 'shop1.com' });
    const r = await batch(org, [
      line(1), line(2, { website: 'https://www.facebook.com/joesplumbing' }), line(3, { website: 'yelp.com/biz/joe' }), line(4), line(4, { area: 'Dallas' }),
    ]);
    assert.equal(r.started, 2);
    assert.deepEqual(r.rejected, [
      { line: 1, website: 'shop1.com', error: 'You already have this business in your list.' },
      { line: 2, website: 'https://www.facebook.com/joesplumbing', error: 'This is a page on another site. Enter the website of the business itself.' },
      { line: 3, website: 'yelp.com/biz/joe', error: 'This is a page on another site. Enter the website of the business itself.' },
    ]);
    assert.equal(await VisibilityAuditLead.countDocuments({ host: 'shop1.com' }), 1);
  });

  test('with useCredits the lines over the allowance are paid, and wait when the credits end', async () => {
    const org = plain(await seedOrg({ tier: 'standard', credits: 60 }));
    const r = await batch(org, [1, 2, 3, 4, 5, 6, 7].map((n) => line(n)), { useCredits: true });
    assert.deepEqual([r.started, r.waiting, r.rejected], [6, 1, []]);
  });

  test('a line that breaks is told, the next one still starts', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    const logged = [];
    const realError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    createAuditService.createAudit = async (p) => {
      if (p.input.website === 'shop2.com') throw new Error('E11000 dup key: { host: "shop2.com" }');
      return realCreate(p);
    };
    let r;
    try { r = await batch(org, [line(1), line(2), line(3)]); } finally { console.error = realError; }
    assert.deepEqual([r.started, r.rejected], [2, [{ line: 2, website: 'shop2.com', error: 'We could not start this one. Try it again.' }]]);
    assert.ok(logged.length === 1 && !logged[0].includes('shop2.com'));
  });

  test('the whole request is refused only for the list itself', async () => {
    const org = plain(await seedOrg({ tier: 'standard' }));
    assert.equal((await refused(batch(org, []))).field, 'items');
    assert.equal((await refused(batch(org, Array.from({ length: 26 }, (_, i) => line(i))))).field, 'items');
    assert.equal((await refused(batch(org, [line(1)], { countryCode: 'XX' }))).field, 'countryCode');
    assert.equal((await refused(batch({ ...org, lifecycleStatus: 'winding_down' }, [line(1)]))).code, 'ORG_INACTIVE');
    assert.equal(await VisibilityAuditLead.countDocuments({}), 0);
  });
});

test('the question preview is free and needs a service and a country', () => {
  const { questions } = leads.previewQuestions({ service: 'plumber', area: 'Austin', countryCode: 'US' });
  assert.equal(questions.length, 8);
  assert.ok(questions.every((q) => typeof q === 'string' && q.length > 5));
  assert.throws(() => leads.previewQuestions({ service: ' ', countryCode: 'US' }), (e) => e.extra.field === 'service');
  assert.throws(() => leads.previewQuestions({ service: 'plumber', countryCode: 'QQ' }), (e) => e.extra.field === 'countryCode');
  assert.throws(() => leads.previewQuestions(null), (e) => e.status === 400);
});

test('the audit that takes the last credits mails the owner, and the log has only a masked address', async () => {
  const creditService = require('../../src/services/creditService');
  const owner = await a.seedUser('olivia.owner@agency.test');
  const org = await seedOrg({ tier: 'standard', ownerId: owner._id, credits: 60 });
  const logged = [];
  const real = { log: console.log, error: console.error };
  console.log = (...args) => logged.push(args.join(' '));
  console.error = console.log;
  a.mailbox.sent.length = 0;
  try {
    const hold = await creditService.preDeduct(String(org._id), null, 50, 'visibilityAudit', { feature: 'visibilityAudit' });
    await creditService.settle(String(hold.transactionId), 50);
    // The notice is sent behind the settle.
    for (let i = 0; i < 200 && !logged.some((l) => l.includes('credits_low')); i += 1) await new Promise((resolve) => { setTimeout(resolve, 25); });
  } finally {
    Object.assign(console, real);
  }
  assert.deepEqual(a.mailbox.sent.map((m) => m.to), ['olivia.owner@agency.test']);
  assert.ok(logged.some((l) => l.includes('credits_low email sent to o***@agency.test for org')), logged.join('\n'));
  assert.doesNotMatch(logged.join('\n'), /olivia/);
});
