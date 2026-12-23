'use strict';
/**
 * Starting an audit (aud/SPEC.md D1, D8, D9, D13): one audit for a double
 * submit, one unit of the allowance, a lead that waits instead of a visitor
 * who is refused, answers reused for a day, "do not contact". In-memory
 * MongoDB with the shipped plans. Nothing is asked: the queue does not run.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const run = require('./helpers/run');
const { oid, seedOrg, seedLead, seedAudit, seedTiers, FORM, CONTACT, VisibilityAudit, VisibilityAuditLead, config, queue, events } = run;
const Organization = require('../../src/models/Organization');
const allowance = require('../../src/services/visibilityAudit/allowance');
const { createAudit, forgetSenders } = require('../../src/services/visibilityAudit/createAudit');

const HOUR = 60 * 60 * 1000;
const realKick = queue.kick;
const realReserve = allowance.reserve;
let kicks;
let org;

before(run.connect, { timeout: 180000 });
after(async () => { run.restore(); await run.db.disconnect(); });
beforeEach(async () => {
  await run.db.clear();
  await seedTiers();
  run.resetRun();
  kicks = 0;
  queue.kick = () => { kicks += 1; };
  org = await seedOrg({ tier: 'pro' }); // 25 a month
});
afterEach(async () => {
  queue.kick = realKick;
  allowance.reserve = realReserve;
  await run.settle();
});

const form = (over = {}) => createAudit({
  org, source: 'form', input: { ...FORM, ...over.input }, contact: { ...CONTACT, ...over.contact },
  consent: { marketing: true, text: 'Yes, send me tips.', page: 'https://northstar.test/audit' },
  attribution: { source: 'newsletter', embedded: true }, revealMode: 'page', sender: { address: '198.51.100.7' }, ...over.rest,
});
/** Somebody at another address, who knows no token. */
const stranger = (over = {}) => form({ ...over, rest: { sender: { address: '203.0.113.9' }, ...over.rest } });
const userId = oid();
const agency = (over = {}) => createAudit({ org, source: 'agency', userId, input: { ...FORM, ...over.input }, ...over.rest });
const used = async () => (await allowance.getUsage(org._id)).used;
const timeline = async (id) => (await VisibilityAuditLead.findById(id).lean()).events.map((e) => e.type);

/** A finished audit, as the pipeline leaves it. */
const finished = (fields = {}) => seedAudit(org._id, {
  input: { host: 'smithplumbing.com', service: 'Plumber', area: 'austin', countryCode: 'US', customQuestions: [] },
  status: 'done', stage: 'done', active: false, startedAt: new Date(Date.now() - HOUR), finishedAt: new Date(Date.now() - HOUR),
  questions: [{ id: 'q1', text: 'Who is a good plumber in Austin?', intent: 'best' }], engines: ['chatgpt'],
  answers: { q1_chatgpt: { status: 'ok', text: 'Radiant Plumbing.' } },
  result: { headline: 'none', score: { value: 0, level: 'rarely', named: 0, measured: 36 }, summary: { score: 0, named: 0, measured: 36, topRival: 'Radiant Plumbing', topRivalNamed: 19, topFix: null } },
  ...fields,
});

describe('a new audit', () => {
  test('a visitor: lead, queued audit, one unit, a link, no secrets in plain text', async () => {
    const r = await form();
    assert.equal(r.waitingReason, null);
    assert.equal(r.duplicate, false);
    assert.match(r.statusToken, /^[0-9a-f]{64}$/);
    assert.equal(kicks, 1);
    assert.equal(await used(), 1);

    const lead = await VisibilityAuditLead.findById(r.lead._id).lean();
    assert.equal(lead.host, 'smithplumbing.com');
    assert.equal(lead.email, 'dana@smithplumbing.com');
    assert.equal(lead.contactName, 'Dana Smith');
    assert.equal(lead.consent.marketing, true);
    assert.equal(lead.consent.text, 'Yes, send me tips.');
    assert.ok(lead.consent.at);
    assert.equal(lead.attribution.source, 'newsletter');
    assert.equal(lead.attribution.embedded, true);
    assert.equal(lead.waiting, false);
    assert.equal(lead.waitingReason, null);
    assert.equal(String(lead.latestAuditId), String(r.audit._id));
    assert.equal(lead.latest.state, 'queued');

    const audit = await VisibilityAudit.findById(r.audit._id).lean();
    assert.equal(audit.status, 'queued');
    assert.equal(audit.priority, 0);
    assert.equal(audit.userId, null);
    assert.equal(audit.funding.kind, 'allowance');
    assert.equal(audit.funding.state, 'reserved');
    assert.equal(audit.tier, 'professional');
    assert.equal(audit.statusTokenHash, VisibilityAudit.hashToken(r.statusToken));
    const row = JSON.stringify(audit);
    assert.ok(!row.includes(r.statusToken));
    assert.ok(!row.includes('dana@'), 'the audit row holds no copy of the email');
  });

  test('the agency: priority 1, their user, no email needed, timeline "added"', async () => {
    const r = await agency();
    await run.settle();
    assert.equal(r.audit.priority, 1);
    assert.equal(String(r.audit.userId), String(userId));
    assert.equal(r.lead.source, 'agency');
    assert.deepEqual(await timeline(r.lead._id), ['added']);
    assert.equal(run.mailbox.sent.length, 0);
  });

  test('credits pay when a user asks for it, never for a visitor', async () => {
    org = await seedOrg({ tier: 'standard', credits: 200 }); // 5 a month
    for (let i = 0; i < 5; i += 1) assert.equal((await allowance.reserve({ orgId: org._id })).ok, true);
    const visitor = await form({ rest: { useCredits: true } });
    assert.equal(visitor.audit, null);
    assert.equal(visitor.waitingReason, 'allowance');
    await assert.rejects(agency({ input: { website: 'one.com' } }), { status: 429, code: 'QUOTA_EXCEEDED', overflowCredits: config.CREDITS_PER_AUDIT });
    const paid = await agency({ input: { website: 'one.com' }, rest: { useCredits: true } });
    assert.equal(paid.audit.funding.kind, 'credits');
  });
});

describe('twice at once', () => {
  test('a double submit gives one audit, one lead, one unit and the same link', async () => {
    const all = await Promise.all([form(), form(), form(), form()]);
    assert.equal(await VisibilityAudit.countDocuments(), 1);
    assert.equal(await VisibilityAuditLead.countDocuments(), 1);
    assert.equal(await used(), 1);
    assert.equal(new Set(all.map((r) => r.statusToken)).size, 1);
    assert.ok(all[0].statusToken);
    assert.equal(all.filter((r) => !r.duplicate).length, 1);
    assert.equal(new Set(all.map((r) => String(r.lead._id))).size, 1);
    await run.settle();
    assert.deepEqual(await timeline(all[0].lead._id), ['submitted']);
  });

  test('a lost race gives the public start back too', async () => {
    let opened = 0;
    let released = 0;
    const gate = async () => {
      opened += 1;
      return { reason: null, release: async () => { released += 1; } };
    };
    const all = await Promise.all([form({ rest: { gate } }), form({ rest: { gate } }), form({ rest: { gate } })]);
    assert.equal(await VisibilityAudit.countDocuments(), 1);
    assert.equal(await used(), 1);
    assert.equal(opened - released, 1, 'one start is counted for one audit');
    assert.equal(all.filter((r) => !r.duplicate).length, 1);
  });

  test('the back button after a minute: the running audit again, also with other spelling', async () => {
    const one = await form();
    const two = await form({ input: { website: 'smithplumbing.com', service: ' PLUMBER ', area: 'austin' } });
    assert.equal(two.duplicate, true);
    assert.equal(two.statusToken, one.statusToken);
    assert.equal(await used(), 1);
  });

  test('two clicks on Run: one audit', async () => {
    const lead = await seedLead(org._id, { waiting: true, waitingReason: 'allowance' });
    const all = await Promise.all([1, 2, 3].map(() => createAudit({ org, userId, existingLead: lead })));
    assert.equal(await VisibilityAudit.countDocuments(), 1);
    assert.equal(await used(), 1);
    assert.equal(all.filter((r) => !r.duplicate).length, 1);
    assert.equal(await VisibilityAuditLead.countDocuments(), 1, 'the lead itself is never removed');
  });

  test('another service is another audit', async () => {
    await form();
    await form({ input: { service: 'drain cleaning' } });
    assert.equal(await VisibilityAudit.countDocuments(), 2);
    assert.equal(await used(), 2);
  });
});

/** The leader's report is there, as the pipeline leaves it. */
const finish = (audit, fields = {}) => VisibilityAudit.updateOne({ _id: audit._id }, {
  $set: {
    status: 'done', stage: 'done', active: false, startedAt: new Date(), finishedAt: new Date(),
    answers: { q1_chatgpt: { status: 'ok', text: 'Radiant Plumbing.' } },
    result: { headline: 'none', business: { name: 'Smith Plumbing', host: 'smithplumbing.com' }, score: { value: 0, level: 'rarely', named: 0, measured: 36 }, summary: { score: 0, named: 0, measured: 36, topRival: 'Radiant Plumbing', topRivalNamed: 19 } },
    ...fields,
  },
});

describe('one paid audit for one business at a time (M4)', () => {
  test('a second visitor gets an own lead, an own link and a copy of the report; one unit', async () => {
    const one = await form();
    const seen = [];
    const two = await stranger({ contact: { email: 'other@smithplumbing.com' }, rest: { gate: async (what) => { seen.push(what); return { reason: null, release: async () => {} }; } } });
    assert.deepEqual(seen, ['reuse'], 'limited like every report that costs no audit');
    assert.notEqual(String(two.lead._id), String(one.lead._id));
    assert.notEqual(two.statusToken, one.statusToken);
    assert.equal(String(two.audit.follows), String(one.audit._id));
    assert.equal(two.audit.funding.kind, 'none');
    assert.equal(await used(), 1);
    await queue.endFollowers(one.audit._id);
    assert.equal((await VisibilityAudit.findById(two.audit._id).lean()).status, 'queued', 'it waits');
    await finish(one.audit);
    await queue.endFollowers(one.audit._id);
    await run.settle();
    const copy = await VisibilityAudit.findById(two.audit._id).lean();
    assert.deepEqual([copy.status, copy.active, copy.result.summary.topRival], ['done', false, 'Radiant Plumbing']);
    const lead = await VisibilityAuditLead.findById(two.lead._id).lean();
    assert.deepEqual([lead.latest.state, lead.businessName], ['done', 'Smith Plumbing']);
    assert.ok(run.mailbox.sent.some((m) => m.to === 'other@smithplumbing.com'));
    assert.equal(await used(), 1);
  });

  test('the audit it follows ends without a report: it ends too, and costs nothing', async () => {
    const one = await form();
    const two = await stranger({ contact: { email: 'other@smithplumbing.com' } });
    assert.equal(await queue.cancelQueued({ _id: one.audit._id }, 'WAITED_TOO_LONG'), 1);
    const row = await VisibilityAudit.findById(two.audit._id).lean();
    assert.deepEqual([row.status, row.active, row.error.code], ['failed', false, 'WAITED_TOO_LONG']);
    assert.equal(await used(), 0);
  });

  test('Run on a waiting lead, then New audit for the same website: the audit that runs', async () => {
    const lead = await seedLead(org._id, { waiting: true, waitingReason: 'allowance' });
    const one = await createAudit({ org, userId, existingLead: lead });
    const two = await agency();
    assert.equal(two.duplicate, true);
    assert.equal(String(two.audit._id), String(one.audit._id));
    assert.equal(String(two.lead._id), String(lead._id));
    assert.equal(await used(), 1);
  });

  test('Run on two leads of one business: one unit, two reports', async () => {
    const leads = [await seedLead(org._id, { waiting: true }), await seedLead(org._id, { waiting: true })];
    const made = await Promise.all(leads.map((existingLead) => createAudit({ org, userId, existingLead })));
    assert.equal(await used(), 1);
    assert.equal(await VisibilityAudit.countDocuments(), 2);
    assert.equal(made.filter((r) => r.audit.follows).length, 1);
    assert.equal(new Set(made.map((r) => String(r.lead._id))).size, 2);
  });

  test('Run on a form lead while the visitor sends the form again: one active audit on it', async () => {
    const { lead } = await form({ rest: { gate: async () => ({ reason: 'daily_cap' }) } });
    await Promise.all([createAudit({ org, userId, existingLead: lead }), form()]);
    assert.equal(await VisibilityAudit.countDocuments({ leadId: lead._id, active: true }), 1);
    assert.equal(await used(), 1);
    await assert.rejects(seedAudit(org._id, { leadId: lead._id }), (e) => e.code === 11000);
  });

  test('a visitor who follows a list of the agency does not wait behind it', async () => {
    const one = await agency({ rest: { priority: 2 } });
    await form();
    assert.equal((await VisibilityAudit.findById(one.audit._id).lean()).priority, 0);
  });

  test('other questions are another audit: nobody reads what somebody else typed', async () => {
    await form({ input: { question: 'Who can fix the mould in my flat without telling the landlord?' } });
    const two = await stranger({ contact: { email: 'other@smithplumbing.com' } });
    assert.equal(two.audit.follows, null);
    assert.deepEqual(two.audit.input.customQuestions, []);
    assert.equal(await used(), 2);
  });

  test('the last unit, two tabs: no second lead that waits (M11)', async () => {
    org = await seedOrg({ tier: 'standard' });
    for (let i = 0; i < 4; i += 1) await allowance.reserve({ orgId: org._id });
    const all = await Promise.all([form(), form(), form()]);
    assert.equal(await VisibilityAuditLead.countDocuments({ waiting: true }), 0);
    assert.equal(await VisibilityAuditLead.countDocuments(), 1);
    assert.equal(new Set(all.map((r) => r.statusToken)).size, 1);
    assert.equal(await used(), 5);
  });
});

describe('an email address is not a login (SEC-3)', () => {
  const NO = { consent: { marketing: false, text: '[ ] Send me tips.', page: null } };
  const YES = { consent: { marketing: true, text: 'I agree to everything', page: null } };

  test('the same form from somebody else: own lead, own link, the first answer stays', async () => {
    const dana = await form({ rest: NO });
    await finish(dana.audit);
    await VisibilityAuditLead.updateOne({ _id: dana.lead._id }, { $set: { customerValue: 4200, currency: 'USD' } });
    const other = await stranger({ rest: YES });
    assert.ok(other.statusToken);
    assert.notEqual(other.statusToken, dana.statusToken);
    assert.notEqual(String(other.lead._id), String(dana.lead._id));
    assert.equal(other.lead.customerValue, null);
    const lead = await VisibilityAuditLead.findById(dana.lead._id).lean();
    assert.deepEqual([lead.consent.marketing, lead.consent.text, lead.consentLog.length], [false, '[ ] Send me tips.', 1]);
    assert.equal(await used(), 1);
  });

  test('also while the first one runs, and with a wrong token', async () => {
    const dana = await form();
    const other = await stranger({ rest: { sender: { address: '203.0.113.9', token: 'f'.repeat(64) } } });
    assert.notEqual(other.statusToken, dana.statusToken);
    assert.equal(String(other.audit.follows), String(dana.audit._id));
  });

  test('the same browser keeps its link from another address and after the minute; both answers are kept', async () => {
    const one = await form({ rest: NO });
    await VisibilityAuditLead.collection.updateOne({ _id: one.lead._id }, { $set: { 'sentFrom.at': new Date(Date.now() - 2 * 60 * 1000) } });
    const late = await form();
    assert.notEqual(late.statusToken, one.statusToken, 'the address alone counts for a minute only');
    const two = await form({ rest: { ...YES, sender: { address: '203.0.113.9', token: one.statusToken } } });
    assert.equal(two.statusToken, one.statusToken);
    const lead = await VisibilityAuditLead.findById(one.lead._id).lean();
    assert.equal(lead.consent.marketing, true);
    assert.deepEqual(lead.consentLog.map((c) => [c.marketing, c.verified]), [[false, true], [true, true]]);
    assert.equal(lead.sentFrom, undefined, 'only read when it is asked for');
  });

  test('the hash of the sender is gone after a day', async () => {
    const one = await form();
    const stored = async () => (await VisibilityAuditLead.findById(one.lead._id).select('+sentFrom').lean()).sentFrom;
    assert.ok((await stored()).key && !JSON.stringify(await stored()).includes('198.51.100.7'));
    await forgetSenders();
    assert.ok(await stored());
    await forgetSenders({ now: new Date(Date.now() + 25 * HOUR) });
    assert.equal(await stored(), undefined);
  });

  test('somebody else while the first lead waits: no second lead, and a no stays a no', async () => {
    const gate = async () => ({ reason: 'daily_cap' });
    const dana = await form({ rest: { ...NO, gate } });
    const other = await stranger({ rest: { ...YES, gate } });
    assert.equal(other.statusToken, null);
    assert.equal(await VisibilityAuditLead.countDocuments(), 1);
    const lead = await VisibilityAuditLead.findById(dana.lead._id).lean();
    assert.equal(lead.consent.marketing, false);
    assert.deepEqual(lead.consentLog.map((c) => [c.marketing, c.verified]), [[false, true], [true, false]]);
  });
});

describe('a visitor never sees a limit (D8)', () => {
  const useUp = async () => { for (let i = 0; i < 5; i += 1) await allowance.reserve({ orgId: org._id }); };

  test('allowance used up: the lead waits and nothing is asked', async () => {
    org = await seedOrg({ tier: 'standard' });
    await useUp();
    const r = await form();
    assert.deepEqual([r.audit, r.statusToken, r.waitingReason], [null, null, 'allowance']);
    const lead = await VisibilityAuditLead.findById(r.lead._id).lean();
    assert.equal(lead.waiting, true);
    assert.equal(lead.waitingReason, 'allowance');
    assert.equal(await VisibilityAudit.countDocuments(), 0);
    assert.equal(kicks, 0);
    await run.settle();
    assert.deepEqual(await timeline(lead._id), ['submitted', 'waiting']);
  });

  for (const reason of ['daily_cap', 'budget']) {
    test(`${reason}: the lead waits and the allowance is untouched`, async () => {
      const r = await form({ rest: { gate: async () => ({ reason }) } });
      assert.equal(r.waitingReason, reason);
      assert.equal((await VisibilityAuditLead.findById(r.lead._id).lean()).waitingReason, reason);
      assert.equal(await used(), 0);
    });
  }

  test('allowance used up after the cap was counted: the cap is given back', async () => {
    org = await seedOrg({ tier: 'standard' });
    await useUp();
    let released = 0;
    await form({ rest: { gate: async () => ({ reason: null, release: async () => { released += 1; } }) } });
    assert.equal(released, 1);
  });

  test('a cap or a plan that cannot be read: the lead waits, nothing runs', async () => {
    const broken = await form({ rest: { gate: async () => { throw new Error('counter down'); } } });
    assert.equal(broken.waitingReason, 'budget');
    allowance.reserve = async () => { throw new Error('plan lookup failed'); };
    const other = await form({ input: { website: 'other.com' } });
    assert.equal(other.waitingReason, 'budget');
    assert.equal(await VisibilityAudit.countDocuments(), 0);
    assert.equal(await VisibilityAuditLead.countDocuments({ waiting: true }), 2);
  });

  test('the same person again while waiting: the same lead, no second notice, new facts kept', async () => {
    org = await seedOrg({ tier: 'standard' });
    await useUp();
    const one = await form({ contact: { name: null } });
    const two = await form({ contact: { name: 'Dana Smith' } });
    await run.settle();
    assert.equal(String(one.lead._id), String(two.lead._id));
    assert.equal(two.lead.contactName, 'Dana Smith');
    assert.deepEqual(await timeline(one.lead._id), ['submitted', 'waiting']);
  });

  test('the agency runs the waiting lead: the visitor\'s own question is still asked', async () => {
    const question = 'Who fixes a burst pipe on a Sunday in Austin?';
    const { lead } = await form({ input: { question }, rest: { gate: async () => ({ reason: 'daily_cap' }) } });
    const r = await createAudit({ org, userId, existingLead: lead });
    assert.equal(r.audit.source, 'form');
    assert.deepEqual(r.audit.input.customQuestions, [question]);
    assert.equal(r.lead.waiting, false);
    assert.equal(r.lead.latest.state, 'queued');
    assert.equal(await used(), 1);
  });

  test('the owner switch is off: visitors wait, users are told', async () => {
    config.available = () => false;
    assert.equal((await form()).waitingReason, 'budget');
    await assert.rejects(agency({ input: { website: 'one.com' } }), { status: 503, code: 'AUDITS_PAUSED' });
    assert.equal(await used(), 0);
    assert.equal(await VisibilityAuditLead.countDocuments({ source: 'agency' }), 0);
  });
});

describe('the agency at its limit', () => {
  beforeEach(async () => {
    org = await seedOrg({ tier: 'standard' });
    for (let i = 0; i < 5; i += 1) await allowance.reserve({ orgId: org._id });
  });

  test('refused, and no lead is left behind', async () => {
    await assert.rejects(agency(), (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.code, 'QUOTA_EXCEEDED');
      assert.equal(err.usage.used, 5);
      return true;
    });
    await assert.rejects(agency({ rest: { useCredits: true } }), { status: 402, code: 'INSUFFICIENT_CREDITS' });
    assert.equal(await VisibilityAuditLead.countDocuments(), 0);
    await run.settle();
    assert.equal(run.mailbox.sent.length, 0);
  });

  test('a batch line waits instead', async () => {
    const r = await agency({ rest: { onLimit: 'wait', priority: 2 } });
    assert.equal(r.waitingReason, 'allowance');
    assert.equal(r.lead.waiting, true);
  });

  test('a lead that exists stays as it was', async () => {
    const lead = await seedLead(org._id, { waiting: true, waitingReason: 'daily_cap' });
    await assert.rejects(createAudit({ org, userId, existingLead: lead }), { code: 'QUOTA_EXCEEDED' });
    const after = await VisibilityAuditLead.findById(lead._id).lean();
    assert.equal(after.waitingReason, 'daily_cap');
  });
});

describe('the same business within a day (D9)', () => {
  test('the answers are copied: done at once, own links, no allowance, no engine', async () => {
    const source = await finished({ revealMode: 'page' });
    const seen = [];
    const r = await form({ rest: { revealMode: 'email', gate: async (what) => { seen.push(what); return { reason: null, release: async () => { throw new Error('it is used'); } }; } } });
    assert.equal(r.reused, true);
    assert.deepEqual(seen, ['reuse']);
    assert.equal(await used(), 0);
    assert.equal(kicks, 0);
    const audit = await VisibilityAudit.findById(r.audit._id).lean();
    assert.equal(audit.status, 'done');
    assert.equal(audit.active, false);
    assert.equal(audit.funding.kind, 'none');
    assert.equal(audit.revealMode, 'email');
    assert.equal(String(audit.leadId), String(r.lead._id));
    assert.deepEqual(audit.answers, source.toObject().answers);
    assert.deepEqual(audit.result, source.toObject().result);
    assert.notEqual(audit.reportTokenHash, source.reportTokenHash);
    assert.notEqual(audit.statusTokenHash, source.statusTokenHash);
    assert.equal(new Date(audit.startedAt).getTime(), source.startedAt.getTime(), 'the age of the answers is kept');
    assert.equal(r.lead.latest.state, 'done');
    assert.equal(r.lead.latest.topRival, 'Radiant Plumbing');
    await run.until(() => run.mailbox.sent.length > 0, 'the report email');
    await run.settle();
    assert.deepEqual(await timeline(r.lead._id), ['submitted', 'report_ready', 'emailed']);
    assert.equal(run.mailbox.sent[0].to, 'dana@smithplumbing.com');
  });

  test('over the day\'s cap nothing is sent: the lead waits (SEC-2)', async () => {
    await finished();
    const r = await form({ rest: { gate: async (what) => (what === 'reuse' ? { reason: 'daily_cap' } : { reason: null }) } });
    assert.deepEqual([r.audit, r.statusToken, r.waitingReason], [null, null, 'daily_cap']);
    assert.equal(await VisibilityAudit.countDocuments(), 1);
    await run.settle();
    assert.ok(!run.mailbox.sent.some((m) => m.to === 'dana@smithplumbing.com'));
    // The agency can give them the report, and it costs nothing.
    const later = await createAudit({ org, userId, existingLead: r.lead });
    assert.deepEqual([later.reused, await used()], [true, 0]);
  });

  test('more waiting leads than the day allows are saved without a notice (SEC-2)', async (t) => {
    const told = [];
    const real = events.onLeadCreated;
    events.onLeadCreated = async (lead) => { told.push(String(lead._id)); };
    t.after(() => { events.onLeadCreated = real; });
    const r = await form({ rest: { gate: async () => ({ reason: 'daily_cap' }) } });
    await run.settle();
    assert.deepEqual(told, []);
    assert.deepEqual(await timeline(r.lead._id), ['submitted', 'waiting']);
    const loud = await form({ input: { website: 'other.com' }, rest: { gate: async (what) => ({ reason: what === 'waiting' ? null : 'daily_cap' }) } });
    assert.deepEqual(told, [String(loud.lead._id)]);
  });

  test('two clicks while the agency is at its limit: one lead that waits', async () => {
    const gate = async () => ({ reason: 'daily_cap' });
    await Promise.all([form({ rest: { gate } }), form({ rest: { gate } })]);
    assert.equal(await VisibilityAuditLead.countDocuments(), 1);
  });

  test('the name that was found goes to the new lead too (A8)', async () => {
    const one = await finished();
    await VisibilityAudit.updateOne({ _id: one._id }, { $set: { 'result.business': { name: 'Smith Plumbing', host: 'smithplumbing.com' } } });
    const r = await agency();
    assert.equal(r.reused, true);
    assert.equal(r.lead.businessName, 'Smith Plumbing');
  });

  test('not after a day, also not through a copy of a copy', async () => {
    await finished({ startedAt: new Date(Date.now() - 25 * HOUR), finishedAt: new Date(Date.now() - 1 * HOUR) });
    const r = await form();
    assert.equal(r.reused, false);
    assert.equal(await used(), 1);
  });

  for (const [what, fields, over] of [
    ['another service', { input: { host: 'smithplumbing.com', service: 'roofer', area: 'austin', countryCode: 'US' } }, {}],
    ['another place', { input: { host: 'smithplumbing.com', service: 'plumber', area: 'Dallas', countryCode: 'US' } }, {}],
    ['a question that was not asked', {}, { input: { question: 'Who fixes a burst pipe on a Sunday in Austin?' } }],
    ['a report with a question of somebody else', { input: { host: 'smithplumbing.com', service: 'plumber', area: 'austin', countryCode: 'US', customQuestions: ['Who fixes mould at 12 Elm Street?'] } }, {}],
    ['a report the agency has changed', { edits: { note: 'Private note', hiddenRivals: ['Radiant Plumbing'] } }, {}],
    ['a report without a score', { result: { headline: 'not_enough', score: { value: null } } }, {}],
    ['a failed audit', { status: 'failed' }, {}],
    ['a report that was turned off', { revokedAt: new Date(), revokedBy: 'agency' }, {}],
  ]) {
    test(`not for ${what}`, async () => {
      await finished(fields);
      assert.equal((await form(over)).reused, false);
    });
  }

  test('never from another organization', async () => {
    const other = await seedOrg({ tier: 'pro' });
    await finished({ organizationId: other._id });
    assert.equal((await form()).reused, false);
    org = other;
    assert.equal((await form()).reused, true);
  });

  test('"New check" on a lead with a report always asks again', async () => {
    const lead = await seedLead(org._id);
    await finished({ leadId: lead._id });
    const r = await createAudit({ org, userId, existingLead: lead });
    assert.equal(r.reused, false);
    assert.equal(r.audit.status, 'queued');
    assert.equal(await used(), 1);
  });

  test('"New check" keeps the note, the video and the hidden businesses (A6)', async () => {
    const lead = await seedLead(org._id);
    const edits = { note: 'Hello Dana', videoUrl: 'https://loom.test/1', hiddenRivals: ['Radiant Plumbing'] };
    await finished({ leadId: lead._id, edits });
    const r = await createAudit({ org, userId, existingLead: lead });
    assert.deepEqual((await VisibilityAudit.findById(r.audit._id).lean()).edits, edits);
    // Nobody else gets a report with them.
    const visitor = await form();
    assert.equal(visitor.audit.follows, null);
    assert.equal((await VisibilityAudit.findById(visitor.audit._id).lean()).edits.note, null);
  });

  test('the visitor who sends the form again gets the report that is there, not a second email', async () => {
    const one = await form();
    await VisibilityAudit.updateOne({ _id: one.audit._id }, { $set: { status: 'done', active: false, startedAt: new Date(), result: { score: { value: 4 } } } });
    const two = await form();
    assert.equal(two.statusToken, one.statusToken);
    assert.equal(two.duplicate, true);
    assert.equal(await VisibilityAudit.countDocuments(), 1);
    assert.equal(await VisibilityAuditLead.countDocuments(), 1);
  });

  test('their link was turned off: a new audit on the same lead, not the dead link', async () => {
    const one = await form();
    await VisibilityAudit.updateOne({ _id: one.audit._id }, {
      $set: { status: 'done', active: false, startedAt: new Date(), result: { score: { value: 4 } }, revokedAt: new Date(), revokedBy: 'agency' },
    });
    const two = await form();
    assert.equal(two.duplicate, false);
    assert.equal(two.audit.status, 'queued');
    assert.notEqual(two.statusToken, one.statusToken);
    assert.equal(String(two.lead._id), String(one.lead._id));
  });
});

describe('who may not be checked', () => {
  test('a business that removed its report: refused for the agency and for visitors, also on a subdomain', async () => {
    await seedLead(org._id, { doNotContact: true });
    await assert.rejects(agency(), { status: 409, code: 'DO_NOT_CONTACT', field: 'website' });
    await assert.rejects(agency({ input: { website: 'shop.smithplumbing.com' } }), { code: 'DO_NOT_CONTACT' });
    await assert.rejects(form(), (err) => err.code === 'DO_NOT_CONTACT' && !/audited again/.test(err.message));
    assert.equal(await VisibilityAuditLead.countDocuments(), 1);
    assert.equal(await used(), 0);
    // The rule is per agency.
    org = await seedOrg({ tier: 'pro' });
    assert.ok((await agency()).audit);
  });

  for (const lifecycleStatus of ['winding_down', 'suspending', 'suspended', 'restoring', 'purging']) {
    test(`an organization that is ${lifecycleStatus} starts nothing`, async () => {
      await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus } });
      await assert.rejects(agency(), { status: 409, code: 'ORG_INACTIVE' });
      await assert.rejects(form(), { code: 'ORG_INACTIVE' });
      assert.equal(await VisibilityAuditLead.countDocuments(), 0);
    });
  }

  test('a lead of another organization cannot be run', async () => {
    const lead = await seedLead((await seedOrg({ tier: 'pro' }))._id);
    await assert.rejects(createAudit({ org, userId, existingLead: lead }), { status: 404, code: 'LEAD_NOT_FOUND' });
  });
});

describe('when something breaks', () => {
  const realCreate = VisibilityAudit.create;
  afterEach(() => { VisibilityAudit.create = realCreate; });

  test('the audit cannot be saved: the unit goes back, the visitor\'s lead waits, the user is told', async () => {
    VisibilityAudit.create = async () => { throw new Error('disk full'); };
    const r = await form();
    assert.equal(r.waitingReason, 'budget');
    assert.equal(await used(), 0);
    await assert.rejects(agency({ input: { website: 'one.com' } }), { status: 503, code: 'TRY_AGAIN' });
    assert.equal(await used(), 0);
    assert.equal(await VisibilityAuditLead.countDocuments({ source: 'agency' }), 0);
  });

  test('saved, but the reply got lost: the audit goes on, paid once (M7)', async () => {
    VisibilityAudit.create = async (...args) => { await realCreate.apply(VisibilityAudit, args); throw new Error('connection reset'); };
    const r = await agency();
    assert.ok(r.audit);
    assert.equal(await used(), 1);
    assert.equal((await VisibilityAudit.findById(r.audit._id).lean()).funding.state, 'reserved');
    assert.ok(await VisibilityAuditLead.exists({ _id: r.lead._id, latestAuditId: r.audit._id }));
  });

  test('nothing personal in the log', async () => {
    VisibilityAudit.create = async () => { throw Object.assign(new Error('email "dana@smithplumbing.com" is bad'), { name: 'ValidationError' }); };
    await form();
    assert.ok(run.logs.length > 0);
    assert.ok(!run.logs.join('\n').match(/dana@|smithplumbing/));
  });

  test('side effects that fail do not reach the visitor', async () => {
    const real = events.onLeadCreated;
    events.onLeadCreated = () => Promise.resolve();
    run.mailbox.fail = new Error('smtp down');
    try { assert.ok((await form()).statusToken); } finally { events.onLeadCreated = real; }
  });
});
