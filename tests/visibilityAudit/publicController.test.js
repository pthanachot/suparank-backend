'use strict';
/**
 * The prospect's side over HTTP, with the real public router (aud/SPEC.md
 * section 4, D7, D8, D11, D13, D15). Fake engines and mailbox, in-memory
 * MongoDB, real counters.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const mongoose = require('mongoose');

const run = require('./helpers/run');
const { seedOrg, seedPage, seedTiers, seedLead, until, vendor, queue, config, VisibilityAudit, VisibilityAuditLead, VisibilityAuditPage, FORM, CONTACT } = run;
const AiCostLedger = require('../../src/models/AiCostLedger');
const Organization = require('../../src/models/Organization');
const PublicToolUsage = require('../../src/models/PublicToolUsage');
const { counterKey } = require('../../src/services/publicToolsService');
const domainService = require('../../src/services/domainService');
const publicTools = require('../../src/services/publicToolsService');
const reportEmailService = require('../../src/services/reportEmailService');
const allowance = require('../../src/services/visibilityAudit/allowance');
const emails = require('../../src/services/visibilityAudit/emails');
const pdf = require('../../src/services/visibilityAudit/pdf');
const { issueChallenge } = require('../../src/services/visibilityAudit/proof');
const { createAudit } = require('../../src/services/visibilityAudit/createAudit');

const BASE = '/api/public/visibility-audits';
const TOKEN = 'a'.repeat(64);
const real = {
  resolveTenant: domainService.resolveTenantFromRequest, consume: publicTools.consumeRateLimit,
  renderAuditPdf: pdf.renderAuditPdf, pdfAvailable: pdf.pdfAvailable, kick: queue.kick, cap: process.env.VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY,
};
let server;
let org;
let page;
let statuses;
let hosts;
let nextIp = 0;
/** A new visitor: the limiters of the routes keep their counts for the whole file. */
const newIp = () => { nextIp += 1; return `203.0.${Math.floor(nextIp / 250)}.${(nextIp % 250) + 1}`; };

before(async () => {
  await run.connect();
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '16kb' }));
  app.use(BASE, require('../../src/routes/visibilityAuditPublicRoutes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}, { timeout: 180000 });
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  run.restore();
  await run.db.disconnect();
});
beforeEach(async () => {
  await run.db.clear();
  await seedTiers();
  run.resetRun();
  queue.kick = () => {};
  statuses = [];
  hosts = {};
  domainService.resolveTenantFromRequest = async (req) => {
    const host = req.headers['x-tenant-host'];
    if (host === 'down.test') throw new Error('lookup failed');
    return hosts[host] ? { hostname: host, orgId: String(hosts[host]) } : null;
  };
  pdf.pdfAvailable = async () => true;
  org = await seedOrg({ tier: 'pro' });
  page = await seedPage(org._id);
});
afterEach(async () => {
  await run.settle();
  domainService.resolveTenantFromRequest = real.resolveTenant;
  publicTools.consumeRateLimit = real.consume;
  Object.assign(pdf, { renderAuditPdf: real.renderAuditPdf, pdfAvailable: real.pdfAvailable });
  queue.kick = real.kick;
  if (real.cap === undefined) delete process.env.VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY;
  else process.env.VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY = real.cap;
  assert.ok(!statuses.some((s) => s === 502 || s === 504), 'the edge replaces 502 and 504');
  const told = run.logs.join('\n');
  assert.ok(!/smithplumbing|dana@|burst pipe/i.test(told), `no emails, websites or questions in the logs: ${told}`);
});

async function call(method, path, { body, ip = newIp(), tenant } = {}) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${BASE}${path}`, {
    method,
    headers: { 'x-forwarded-for': ip, ...(tenant ? { 'x-tenant-host': tenant } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  statuses.push(res.status);
  const raw = Buffer.from(await res.arrayBuffer());
  const text = raw.toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { /* a PDF */ }
  return { status: res.status, headers: res.headers, text, body: json };
}
const get = (path, options) => call('GET', path, options);
const post = (path, body = {}, options = {}) => call('POST', path, { ...options, body });

/** What a browser sends after a few seconds on the form. */
function proofFor(slug, at = Date.now() - 5000) {
  const c = issueChallenge(slug, { now: at, max: 100 });
  for (let n = 0; ; n += 1) {
    if (crypto.createHash('sha256').update(c.salt + n).digest('hex') === c.challenge) return { salt: c.salt, n, expiresAt: c.expiresAt, signature: c.signature };
  }
}
const form = (over = {}) => ({ ...FORM, email: CONTACT.email, name: CONTACT.name, marketingConsent: true, consentText: '[x] Send me tips.', company_url: '', proof: proofFor(page.slug), ...over });
const start = (over = {}, options = {}) => post(`/pages/${page.slug}/start`, form(over), options);
const counter = async (who, what) => {
  const row = await PublicToolUsage.findOne({ key: counterKey(who, what, new Date().toISOString().slice(0, 10)) }).lean();
  return row ? row.count : 0;
};
const audits = () => VisibilityAudit.find({}).lean();
const leads = () => VisibilityAuditLead.find({}).lean();
const reportToken = (audit) => reportEmailService.openSecret(audit.reportTokenEnc);
const refused = (res, status, code, field) => assert.deepEqual([res.status, res.body && res.body.code, res.body && res.body.field], [status, code, field], res.text);

/** A finished audit made by the real job. Answers { audit, run, report } (tokens). */
async function finished({ source = 'form', input = FORM, contact = CONTACT, revealMode = 'page', o = org } = {}) {
  const made = await createAudit({ org: o, source, userId: source === 'agency' ? o.ownerId : undefined, input, contact, revealMode });
  await queue.pump();
  await until(async () => (await VisibilityAudit.findById(made.audit._id).lean()).status === 'done', 'the report');
  await run.settle();
  const audit = await VisibilityAudit.findById(made.audit._id).lean();
  return { audit, run: made.statusToken, report: reportToken(audit) };
}

describe('the page', () => {
  test('the agency brand, never cached, nothing of the settings', async () => {
    await VisibilityAuditPage.updateOne({ _id: page._id }, { $set: { 'webhook.url': 'https://hooks.test/x', headline: 'Are you in AI answers?' } });
    const res = await get(`/pages/${page.slug.toUpperCase()}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.brand.name, 'Northwind');
    assert.equal(res.body.headline, 'Are you in AI answers?');
    assert.equal(res.body.questionCount, config.QUESTION_COUNT);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('x-robots-tag'), /noindex/);
    assert.ok(!/hooks\.test|webhook|dailyCap/i.test(res.text));
    assert.ok(!/suparank/i.test(res.text));
  });

  test('one neutral 404 for everything that is not there', async () => {
    const other = await seedPage((await seedOrg({ tier: 'pro' }))._id, { live: false });
    const free = await seedPage((await seedOrg({ tier: 'free' }))._id);
    const closing = await seedPage((await seedOrg({ tier: 'pro', org: { lifecycleStatus: 'winding_down' } }))._id);
    const answers = [];
    for (const slug of ['nobody', '-bad', 'x'.repeat(80), other.slug, free.slug, closing.slug]) answers.push(await get(`/pages/${slug}`));
    for (const res of answers) {
      refused(res, 404, 'PAGE_NOT_FOUND', undefined);
      assert.equal(res.text, answers[0].text);
    }
    refused(await post(`/pages/${free.slug}/challenge`), 404, 'PAGE_NOT_FOUND');
    refused(await post(`/pages/${closing.slug}/start`, form({ proof: proofFor(closing.slug) })), 404, 'PAGE_NOT_FOUND');
  });

  test('an agency domain serves its own page only; an unreadable domain or brand is 503, not 404', async () => {
    const other = await seedOrg({ tier: 'agency' });
    hosts['audit.other.test'] = other._id;
    hosts['audit.mine.test'] = org._id;
    assert.equal((await get(`/pages/${page.slug}`, { tenant: 'audit.mine.test' })).status, 200);
    refused(await get(`/pages/${page.slug}`, { tenant: 'audit.other.test' }), 404, 'PAGE_NOT_FOUND');
    refused(await post(`/pages/${page.slug}/start`, form(), { tenant: 'audit.other.test' }), 404, 'PAGE_NOT_FOUND');
    refused(await get(`/pages/${page.slug}`, { tenant: 'down.test' }), 503, 'TRY_AGAIN');
    run.setBrand('broken');
    const res = await get(`/pages/${page.slug}`);
    refused(res, 503, 'TRY_AGAIN');
    assert.ok(res.headers.get('retry-after'));
    assert.ok(!/suparank/i.test(res.text));
  });

  test('visits are counted a few times for one address, and never break the page', async () => {
    const ip = newIp();
    for (let i = 0; i < 12; i += 1) assert.equal((await post(`/pages/${page.slug}/track`, { step: 'view' }, { ip })).status, 200);
    await post(`/pages/${page.slug}/track`, { step: 'step2' }, { ip });
    refused(await post(`/pages/${page.slug}/track`, { step: 'funnel.submitted' }), 400, 'VALIDATION', 'step');
    const { funnel } = await VisibilityAuditPage.findById(page._id).lean();
    assert.deepEqual([funnel.views, funnel.step2, funnel.submitted], [10, 1, 0]);
    publicTools.consumeRateLimit = async () => { throw new Error('no primary'); };
    assert.equal((await post(`/pages/${page.slug}/track`, { step: 'view' })).status, 200);
  });
});

describe('start', () => {
  test('starts one audit and answers only a token', async () => {
    const res = await start({ attribution: { source: 'google', embedded: true, page: 'https://northstar.test/landing' } });
    assert.equal(res.status, 202, res.text);
    assert.deepEqual(Object.keys(res.body).sort(), ['state', 'token']);
    assert.equal(res.body.state, 'started');
    assert.match(res.body.token, /^[0-9a-f]{64}$/);
    const [audit] = await audits();
    assert.equal(audit.statusTokenHash, VisibilityAudit.hashToken(res.body.token));
    const [lead] = await leads();
    assert.deepEqual([lead.source, lead.email, lead.consent.marketing, lead.consent.text, lead.consent.page], ['form', CONTACT.email, true, '[x] Send me tips.', 'https://northstar.test/landing']);
    assert.deepEqual([lead.attribution.source, lead.attribution.embedded], ['google', true]);
    assert.ok(!(await PublicToolUsage.find({}).lean()).some((r) => /dana|smith/i.test(r.key)), 'no email in a counter key');
    await until(async () => (await VisibilityAuditPage.findById(page._id).lean()).funnel.submitted === 1, 'the funnel');
  });

  test('two clicks: one audit, one unit, one start, the same link', async () => {
    const ip = newIp();
    const [a, b] = await Promise.all([start({}, { ip }), start({}, { ip })]);
    assert.deepEqual([a.status, b.status], [202, 202]);
    assert.equal(a.body.token, b.body.token);
    assert.equal((await audits()).length, 1);
    assert.equal((await leads()).length, 1);
    assert.equal((await allowance.getUsage(org._id)).used, 1);
    assert.equal(await counter(`org:${org._id}`, config.LEDGER_ACTION.replace('_', '-')), 1);
    assert.equal(await counter(ip, 'visibility-audit-start'), 1);
  });

  test('a mistake in the form costs neither the proof nor a start', async () => {
    const ip = newIp();
    const proof = proofFor(page.slug);
    refused(await start({ proof, website: 'facebook.com/smith' }, { ip }), 400, 'VALIDATION', 'website');
    refused(await start({ proof, email: 'dana' }, { ip }), 400, 'VALIDATION', 'email');
    refused(await start({ proof, question: 'short' }, { ip }), 400, 'VALIDATION', 'question');
    refused(await post(`/pages/${page.slug}/start`, [], { ip }), 400, 'VALIDATION', 'website');
    assert.equal((await start({ proof }, { ip })).status, 202);
    assert.equal(await counter(ip, 'visibility-audit-start'), 1);
  });

  test('robots: the hidden field, no proof, an old, too fast or used one', async () => {
    refused(await start({ company_url: 'https://spam.test' }), 400, 'FORM_REJECTED');
    refused(await start({ company_url: { a: 1 } }), 400, 'FORM_REJECTED');
    refused(await start({ proof: undefined }), 400, 'PROOF_INVALID');
    refused(await start({ proof: proofFor('other-page') }), 400, 'PROOF_INVALID');
    refused(await start({ proof: proofFor(page.slug, Date.now() - 11 * 60000) }), 400, 'PROOF_EXPIRED');
    refused(await start({ proof: proofFor(page.slug, Date.now()) }), 400, 'PROOF_TOO_FAST');
    const proof = proofFor(page.slug);
    assert.equal((await start({ proof })).status, 202);
    refused(await start({ proof, website: 'other-plumber.com', email: 'x@y.com' }), 400, 'PROOF_USED');
    assert.equal((await audits()).length, 1);
  });

  test('the fields the page does not ask for are not kept', async () => {
    await VisibilityAuditPage.updateOne({ _id: page._id }, { $set: { askName: false, askPhone: false } });
    assert.equal((await start({ phone: '+1 512 555 0100', name: 'Dana' })).status, 202);
    const [lead] = await leads();
    assert.deepEqual([lead.contactName, lead.phone], [null, null]);
  });

  test('an address that asked for no contact cannot be audited', async () => {
    await seedLead(org._id, { host: 'smithplumbing.com', doNotContact: true });
    refused(await start(), 409, 'DO_NOT_CONTACT', 'website');
    assert.equal((await audits()).length, 0);
  });
});

describe('limits against abuse', () => {
  const nth = (i, over = {}) => ({ website: `plumber${i}.com`, email: `p${i}@example.com`, ...over });

  test('5 a day for one address on one page, and a refused one is not counted', async () => {
    const ip = newIp();
    for (let i = 0; i < 5; i += 1) assert.equal((await start(nth(i), { ip })).status, 202);
    const res = await start(nth(5), { ip });
    refused(res, 429, 'TOO_MANY_STARTS');
    assert.ok(res.body.retryAfter > 0 && res.body.retryAfter <= 86400);
    assert.equal(res.headers.get('retry-after'), String(res.body.retryAfter));
    assert.equal((await start(nth(5))).status, 202, 'somebody else can');
    assert.equal(await counter(ip, 'visibility-audit-start'), 5);
  });

  test('15 a day for one address over all agencies; IPv6 counts by network', async () => {
    let n = 0;
    for (let k = 0; k < 3; k += 1) {
      page = await seedPage((await seedOrg({ tier: 'agency' }))._id);
      for (let i = 0; i < 5; i += 1) { n += 1; assert.equal((await start(nth(n), { ip: `2001:db8:1:2::${n}` })).status, 202); }
    }
    page = await seedPage((await seedOrg({ tier: 'agency' }))._id);
    refused(await start(nth(99), { ip: '2001:db8:1:2:ffff::1' }), 429, 'TOO_MANY_STARTS');
    assert.equal((await start(nth(99), { ip: '2001:db8:1:3::1' })).status, 202);
  });

  test('3 a day for one email, however it is written', async () => {
    for (let i = 0; i < 3; i += 1) assert.equal((await start(nth(i, { email: 'dana@example.com' }))).status, 202);
    refused(await start(nth(4, { email: ' Dana@Example.com' })), 429, 'TOO_MANY_STARTS');
  });

  test('a counter, the budget or the database cannot be read: nothing starts', async () => {
    publicTools.consumeRateLimit = async () => { throw new Error('no primary'); };
    refused(await start(), 503, 'TRY_AGAIN');
    publicTools.consumeRateLimit = real.consume;
    const aggregate = AiCostLedger.aggregate;
    AiCostLedger.aggregate = () => { throw new Error('no primary'); };
    try {
      // The person is kept, the audit is not started.
      const res = await start();
      assert.deepEqual([res.status, res.body.state], [202, 'waiting']);
      assert.equal((await leads())[0].waitingReason, 'budget');
    } finally { AiCostLedger.aggregate = aggregate; }
    assert.equal((await audits()).length, 0);
    assert.equal(vendor.calls.length, 0);
  });
});

describe('the agency is at a limit: the visitor only reads "we will email it"', () => {
  const waits = async (reason, over = {}) => {
    const res = await start(over);
    assert.equal(res.status, 202, res.text);
    assert.deepEqual(res.body, { state: 'waiting', booking: null, contactEmail: 'hello@northwind.test' });
    const lead = await VisibilityAuditLead.findOne({ waitingReason: reason }).lean();
    assert.ok(lead, `a lead that waits for ${reason}`);
    assert.equal(lead.waiting, true);
    assert.deepEqual([lead.latestAuditId, lead.latest.state, lead.latest.score], [null, null, null]);
    return lead;
  };

  test('no audits left this month', async () => {
    const { limit } = await allowance.getUsage(org._id);
    for (let i = 0; i < limit; i += 1) await allowance.reserve({ orgId: org._id });
    await waits('allowance');
    assert.equal(await counter(`org:${org._id}`, 'visibility-audit'), 0, 'the caps are given back');
    assert.equal(await counter('global', 'visibility-audit'), 0);
  });

  test('the daily cap of its page', async () => {
    await VisibilityAuditPage.updateOne({ _id: page._id }, { $set: { publicDailyCap: 1 } });
    assert.equal((await start()).body.state, 'started');
    await waits('daily_cap', { website: 'other.com', email: 'o@other.com' });
    assert.equal((await allowance.getUsage(org._id)).used, 1);
    assert.equal(await counter(`org:${org._id}`, 'visibility-audit'), 1);
  });

  test('the cap and the budget of all agencies', async () => {
    process.env.VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY = '1';
    assert.equal((await start()).body.state, 'started');
    page = await seedPage((await seedOrg({ tier: 'pro' }))._id);
    await waits('budget', { website: 'other.com', email: 'o@other.com' });
    await VisibilityAuditLead.deleteMany({ waiting: true });
    delete process.env.VISIBILITY_AUDIT_MAX_PUBLIC_RUNS_PER_DAY;
    await AiCostLedger.create({ action: config.LEDGER_ACTION, runId: 'x', organizationId: org._id, model: 'fake', costUsd: config.dailyBudgetUsd() + 1 });
    await waits('budget', { website: 'third.com', email: 't@third.com' });
    assert.equal((await audits()).length, 1);
  });
});

describe('what one visitor can do to others', () => {
  const stranger = (i, over = {}) => start({ email: `stranger${i}@example.com`, name: null, ...over });

  test('reports from answers we have stay inside the day (SEC-2)', async () => {
    await finished();
    run.mailbox.sent.length = 0;
    const states = [];
    for (let i = 0; i < 6; i += 1) states.push((await stranger(i)).body.state);
    assert.deepEqual(states, ['started', 'started', 'started', 'waiting', 'waiting', 'waiting'], 'the page of a Pro agency: 3 a day');
    await run.settle();
    assert.equal(run.mailbox.sent.filter((m) => /^stranger/.test(m.to)).length, 3);
    assert.equal((await allowance.getUsage(org._id)).used, 1);
    assert.equal(await counter(`org:${org._id}`, 'visibility-audit-reuse'), 3);
  });

  test('a burst does not pass the budget before the first one has cost anything (M2)', async () => {
    process.env.VISIBILITY_AUDIT_DAILY_BUDGET_USD = '0.5';
    try {
      await VisibilityAuditPage.updateOne({ _id: page._id }, { $set: { publicDailyCap: 20 } });
      const states = [];
      for (let i = 0; i < 4; i += 1) states.push((await start({ website: `plumber${i}.com`, email: `p${i}@example.com` })).body.state);
      assert.deepEqual(states, ['started', 'started', 'waiting', 'waiting']);
    } finally { delete process.env.VISIBILITY_AUDIT_DAILY_BUDGET_USD; }
  });

  test('the form of somebody else gives no way into their report (SEC-3)', async () => {
    const dana = await start({ marketingConsent: false });
    const other = await start({ consentText: 'I agree to everything' });
    assert.equal(other.body.state, 'started');
    assert.notEqual(other.body.token, dana.body.token);
    await post(`/runs/${other.body.token}/value`, { customerValue: 1, currency: 'USD' });
    const first = await VisibilityAudit.findOne({ statusTokenHash: VisibilityAudit.hashToken(dana.body.token) }).lean();
    const lead = await VisibilityAuditLead.findById(first.leadId).lean();
    assert.deepEqual([lead.consent.marketing, lead.customerValue], [false, null]);
    const back = await start({ previousToken: dana.body.token });
    assert.equal(back.body.token, dana.body.token, 'the same browser, from another address');
  });

  test('a second visitor of the same business sees the progress of the audit that runs, then an own report', async () => {
    const one = await start();
    const two = await stranger(1);
    let open;
    const opened = new Promise((resolve) => { open = resolve; });
    vendor.gate = async (e, q, n) => { if (n > 6) await opened; };
    await queue.pump();
    const mid = await until(async () => { const r = await get(`/runs/${two.body.token}`); return r.body.done >= 6 ? r : null; }, '6 answers');
    assert.deepEqual([mid.body.state, mid.body.stage, mid.body.booking], ['running', 'ask', null]);
    assert.ok(mid.body.firstAnswer.text);
    open();
    const end = await until(async () => { const r = await get(`/runs/${two.body.token}`); return r.body.state === 'done' ? r : null; }, 'the copy');
    assert.notEqual(end.body.reportPath, (await get(`/runs/${one.body.token}`)).body.reportPath);
    assert.equal((await get(end.body.reportPath.replace('/audit/r', '/reports'))).status, 200);
    assert.equal(end.body.contactEmail, 'hello@northwind.test');
    assert.equal((await allowance.getUsage(org._id)).used, 1);
  });
});

describe('progress', () => {
  test('from start to the report: light reads, honest numbers, no secret', async () => {
    const { body: { token } } = await start();
    const queries = [];
    mongoose.set('debug', (coll, method, query, options) => queries.push({ coll, method, options }));
    let first;
    let last;
    try {
      first = await get(`/runs/${token}`);
      const reads = queries.filter((q) => q.coll === 'visibilityaudits' && q.method === 'findOne');
      assert.equal(reads.length, 1);
      const fields = Object.keys(reads[0].options.projection);
      assert.ok(fields.length > 5 && !fields.some((f) => /^(answers|result|edits|site$)/.test(f)), fields.join(' '));
    } finally { mongoose.set('debug', false); }
    assert.equal(first.body.state, 'queued');
    assert.equal(first.body.total, 36);
    assert.equal(first.body.reportPath, null);
    assert.equal(first.body.emailMasked, reportEmailService.maskEmail(CONTACT.email));

    let open;
    const opened = new Promise((resolve) => { open = resolve; });
    vendor.gate = async (e, q, n) => { if (n > 6) await opened; };
    await queue.pump();
    const [audit] = await audits();
    await until(async () => ((await VisibilityAudit.findById(audit._id).lean()).progress || {}).done >= 6, '6 answers');
    const mid = await get(`/runs/${token}`);
    assert.equal(mid.body.state, 'running');
    assert.equal(mid.body.stage, 'ask');
    assert.equal(mid.body.done, 6);
    assert.equal(mid.body.siteRead, true);
    assert.ok(mid.body.firstAnswer.text.includes('Radiant Plumbing'));
    assert.ok(mid.body.secondsLeft > 0);
    assert.ok(!mid.text.includes(reportToken(audit)), 'no link before there is a report');
    open();
    await until(async () => (await VisibilityAudit.findById(audit._id).lean()).status === 'done', 'the report');
    last = await get(`/runs/${token}`);
    assert.equal(last.body.reportPath, `/audit/r/${reportToken(audit)}`);
    assert.deepEqual([last.body.state, last.body.done, last.body.secondsLeft, last.body.preview], ['done', 36, 0, null]);
  });

  test('email mode: the result and one answer, never the link', async () => {
    const { run: token, report, audit } = await finished({ revealMode: 'email' });
    const res = await get(`/runs/${token}`);
    assert.equal(res.body.state, 'done');
    assert.equal(res.body.reportPath, null);
    assert.equal(res.body.preview.score.measured, 36);
    assert.equal(res.body.preview.topRival.name, audit.result.summary.topRival);
    assert.ok(res.body.preview.proof.text);
    for (const secret of [report, audit.reportTokenEnc, audit.reportTokenHash, audit.statusTokenHash]) assert.ok(!res.text.includes(secret));
    assert.ok(!('questions' in res.body) && !('rivals' in res.body), 'not the whole report');
    await until(() => run.mailbox.sent.some((m) => m.to === CONTACT.email && JSON.stringify(m).includes(report)), 'the email with it');
  });

  test('other agencies, unknown tokens, a report token: the same 404', async () => {
    const { run: token, report } = await finished();
    const other = await seedOrg({ tier: 'agency' });
    hosts['audit.other.test'] = other._id;
    hosts['audit.mine.test'] = org._id;
    assert.equal((await get(`/runs/${token}`, { tenant: 'audit.mine.test' })).status, 200);
    for (const [t, tenant] of [[token, 'audit.other.test'], [TOKEN], [report], ['short'], [`${token}0`]]) refused(await get(`/runs/${t}`, { tenant }), 404, 'LINK_NOT_FOUND');
    refused(await get(`/runs/${token}`, { tenant: 'down.test' }), 503, 'TRY_AGAIN');
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'suspended' } });
    refused(await get(`/runs/${token}`), 404, 'LINK_NOT_FOUND');
  });

  test('the customer value', async () => {
    const { run: token, audit } = await finished();
    const save = (body) => post(`/runs/${token}/value`, body);
    for (const customerValue of [0, -5, '450', null, 1e12, undefined]) refused(await save({ customerValue, currency: 'USD' }), 400, 'VALIDATION', 'customerValue');
    refused(await save({ customerValue: 450, currency: 'dollars' }), 400, 'VALIDATION', 'currency');
    assert.deepEqual((await save({ customerValue: 450.555, currency: 'usd' })).body, { ok: true });
    const lead = await VisibilityAuditLead.findById(audit.leadId).lean();
    assert.deepEqual([lead.customerValue, lead.currency], [450.56, 'USD']);
    refused(await post(`/runs/${TOKEN}/value`, { customerValue: 5, currency: 'USD' }), 404, 'LINK_NOT_FOUND');
  });
});

describe('the report', () => {
  const viewsOf = async (audit) => (await VisibilityAuditLead.findById(audit.leadId).lean()).reportViews;

  test('opens with the link; the agency and the PDF printer are no visit', async () => {
    const { report, audit } = await finished();
    for (const q of ['?agency=1', '?pdf=1']) assert.equal((await get(`/reports/${report}${q}`)).status, 200);
    await run.settle();
    assert.equal(await viewsOf(audit), 0);
    const res = await get(`/reports/${report}`);
    assert.equal(res.body.business.host, 'smithplumbing.com');
    assert.equal(res.body.brand.name, 'Northwind');
    assert.equal(res.body.score.measured, 36);
    assert.equal(res.body.pdfAvailable, true);
    assert.ok(!res.text.includes(CONTACT.email), 'the link can be shared: no email in it');
    assert.ok(!/suparank|statusByKey|scoringVersion|tokenHash|funding/i.test(res.text));
    await until(async () => (await viewsOf(audit)) === 1, 'the visit');
  });

  test('a rival that the agency hid is in no answer of the server', async () => {
    const { report, run: token, audit } = await finished({ revealMode: 'email' });
    const name = audit.result.summary.topRival;
    await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { 'edits.hiddenRivals': [name] } });
    for (const path of [`/reports/${report}`, `/reports/${report}/meta`, `/reports/${report}/answers`, `/runs/${token}`]) {
      const { body } = await get(path);
      const said = JSON.stringify(body, (k, v) => (k === 'text' && v === run.TEXT ? undefined : v));
      assert.ok(said.length > 50 && !said.includes(name), `${path} says ${name}`);
    }
    const before = audit.result.rivals.map((r) => r.name).filter((n) => n !== name);
    assert.deepEqual((await get(`/reports/${report}`)).body.rivals.map((r) => r.name), before);
  });

  test('the link preview has no result; all answers have 36 rows', async () => {
    const { report } = await finished();
    const { body } = await get(`/reports/${report}/meta`);
    assert.deepEqual([body.title, body.description, body.brandName], ['AI visibility report for Smith Plumbing', 'Prepared by Northwind.', 'Northwind']);
    assert.ok(!/\d+ of|percent|score|Radiant/i.test(JSON.stringify(body)));
    assert.equal((await get(`/reports/${report}/answers`)).body.answers.length, 36);
  });

  test('turned off: 410 with the brand and a way to ask, on every address', async () => {
    const { report, run: token, audit } = await finished();
    await VisibilityAudit.updateOne({ _id: audit._id }, { $set: { revokedAt: new Date(), revokedBy: 'agency' } });
    for (const path of ['', '/meta', '/answers', '/pdf']) {
      const res = await get(`/reports/${report}${path}`);
      refused(res, 410, 'REPORT_OFF');
      assert.equal(res.body.brand.name, 'Northwind');
      assert.ok(res.body.contactEmail.includes('@'));
      assert.ok(!res.text.includes('Smith'));
    }
    refused(await post(`/reports/${report}/event`, { event: 'booking_clicked' }), 410, 'REPORT_OFF');
    assert.equal((await get(`/runs/${token}`)).body.reportPath, null);
    await run.settle();
    assert.equal(await viewsOf(audit), 0);
  });

  test('404: another domain, no such link, no report yet, a closed agency; 200 while it winds down', async () => {
    const { report } = await finished();
    hosts['audit.other.test'] = (await seedOrg({ tier: 'agency' }))._id;
    const waiting = await start({ website: 'other.com', email: 'o@other.com' });
    const open = await VisibilityAudit.findOne({ statusTokenHash: VisibilityAudit.hashToken(waiting.body.token) }).lean();
    refused(await get(`/reports/${report}`, { tenant: 'audit.other.test' }), 404, 'LINK_NOT_FOUND');
    refused(await get(`/reports/${reportToken(open)}`), 404, 'LINK_NOT_FOUND');
    refused(await get(`/reports/${TOKEN}`), 404, 'LINK_NOT_FOUND');
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'winding_down' } });
    assert.equal((await get(`/reports/${report}`)).status, 200);
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'purging' } });
    refused(await get(`/reports/${report}`), 404, 'LINK_NOT_FOUND');
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'active' } });
    run.setBrand('broken');
    refused(await get(`/reports/${report}`), 503, 'TRY_AGAIN');
  });

  test('events are taken by name and reach the lead', async () => {
    const { report, audit } = await finished();
    for (const event of ['constructor', 'report_opened', null, { a: 1 }]) refused(await post(`/reports/${report}/event`, { event }), 400, 'VALIDATION', 'event');
    assert.equal((await post(`/reports/${report}/event`, { event: 'booking_clicked' })).status, 200);
    assert.equal((await post(`/reports/${report}/event`, { event: 'answers_opened' })).status, 200);
    await until(async () => {
      const lead = await VisibilityAuditLead.findById(audit.leadId).lean();
      return lead.bookingClickedAt && lead.events.some((e) => e.type === 'answers_opened');
    }, 'both events');
  });

  test('the PDF, and its failures', async () => {
    const { report } = await finished();
    let asked;
    pdf.renderAuditPdf = async (p) => { asked = p; return { buffer: Buffer.from('%PDF-1.4'), filename: 'ai-visibility-smithplumbing.com.pdf' }; };
    const res = await get(`/reports/${report}/pdf`);
    assert.deepEqual([res.status, res.headers.get('content-type'), res.text], [200, 'application/pdf', '%PDF-1.4']);
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="ai-visibility/);
    assert.deepEqual([asked.rawToken, asked.isPublic], [report, true]);
    pdf.renderAuditPdf = async () => { throw Object.assign(new Error('Too many PDFs right now.'), { status: 503, code: 'pdf_busy', retryAfter: 20 }); };
    refused(await get(`/reports/${report}/pdf`), 503, 'pdf_busy');
    pdf.renderAuditPdf = async () => { throw new Error('https://smithplumbing.example crashed at 0x00'.slice(-15)); };
    refused(await get(`/reports/${report}/pdf`), 503, 'TRY_AGAIN');
  });
});

describe('remove and stop', () => {
  test('a business we never heard from removes its reports and is never audited again', async () => {
    const { report, audit } = await finished({ source: 'agency' });
    const second = await finished({ source: 'agency', input: { ...FORM, service: 'drain cleaning' } });
    const otherOrg = await seedOrg({ tier: 'pro' });
    const theirs = await finished({ source: 'agency', o: otherOrg });
    assert.deepEqual((await post(`/reports/${report}/remove`)).body, { ok: true });
    const off = await get(`/reports/${report}`);
    refused(off, 410, 'REPORT_OFF');
    assert.equal(off.body.revokedBy, 'prospect', 'the page says that they removed it');
    refused(await get(`/reports/${second.report}`), 410, 'REPORT_OFF');
    assert.equal((await get(`/reports/${theirs.report}?agency=1`)).status, 200, 'only this agency');
    const lead = await VisibilityAuditLead.findById(audit.leadId).lean();
    assert.equal(lead.doNotContact, true);
    assert.equal((await VisibilityAudit.findById(audit._id).lean()).revokedBy, 'prospect');
    await assert.rejects(createAudit({ org, source: 'agency', userId: org.ownerId, input: { ...FORM, service: 'boilers' } }), (e) => e.code === 'DO_NOT_CONTACT');
    refused(await start(), 409, 'DO_NOT_CONTACT', 'website');
    assert.equal((await post(`/reports/${report}/remove`)).status, 200, 'a second click is fine');
    await run.settle();
    assert.equal((await VisibilityAuditLead.findById(audit.leadId).lean()).events.filter((e) => e.type === 'removed_by_prospect').length, 1);
  });

  test('an audit of it that waits in the queue ends too, and costs nothing (M6)', async () => {
    const { report } = await finished({ source: 'agency' });
    const next = await createAudit({ org, source: 'agency', userId: org.ownerId, input: { ...FORM, service: 'drain cleaning' } });
    assert.equal((await allowance.getUsage(org._id)).used, 2);
    await post(`/reports/${report}/remove`);
    const row = await VisibilityAudit.findById(next.audit._id).lean();
    assert.deepEqual([row.status, row.error.code, row.funding.state], ['failed', 'REMOVED', 'released']);
    assert.equal((await allowance.getUsage(org._id)).used, 1);
  });

  test('a report that the business asked for has no such button', async () => {
    const { report } = await finished();
    refused(await post(`/reports/${report}/remove`), 403, 'NOT_OUTBOUND');
    assert.equal((await get(`/reports/${report}`)).status, 200);
    refused(await post(`/reports/${TOKEN}/remove`), 404, 'LINK_NOT_FOUND');
  });

  test('the stop page works in every state of the agency', async () => {
    const token = emails.signStopToken(org._id, CONTACT.email);
    const first = await get(`/stop/${token}`);
    assert.deepEqual([first.body.brand.name, first.body.stopped], ['Northwind', false]);
    assert.ok(!first.text.includes(CONTACT.email));
    run.setBrand('broken');
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'suspended' } });
    assert.deepEqual((await post(`/stop/${token}`)).body, { ok: true });
    const after = await get(`/stop/${token}`);
    assert.equal(after.body.stopped, true);
    assert.deepEqual(Object.keys(after.body.brand).sort(), Object.keys(first.body.brand).sort());
    assert.ok(!/suparank/i.test(after.text));
    for (const bad of ['x', TOKEN, `${token}x`]) {
      refused(await get(`/stop/${bad}`), 404, 'LINK_NOT_FOUND');
      refused(await post(`/stop/${bad}`), 404, 'LINK_NOT_FOUND');
    }
  });
});
