'use strict';
/**
 * AI Audits: who may use the agency's routes, over real HTTP through the real
 * router, auth and controller (aud/SPEC.md D2). Every route of the router is
 * read from its source, so a new one without the gate fails here.
 *   node --test tests/visibilityAudit/agencyAccess.test.js
 */
const a = require('./helpers/agency');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { seedHttpTenant, request } = require('../keywords/helpers/httpWorld');
const FeatureFlag = require('../../src/models/FeatureFlag');
const Organization = require('../../src/models/Organization');
const OrgMember = require('../../src/models/OrgMember');
const Subscription = require('../../src/models/Subscription');
const VisibilityAudit = require('../../src/models/VisibilityAudit');
const VisibilityAuditDelivery = require('../../src/models/VisibilityAuditDelivery');
const VisibilityAuditLead = require('../../src/models/VisibilityAuditLead');
const VisibilityAuditPage = require('../../src/models/VisibilityAuditPage');
const Workspace = require('../../src/models/Workspace');
const permissions = require('../../src/middleware/permissions');
const flagService = require('../../src/services/flagService');
const tierService = require('../../src/services/tierService');
const leads = require('../../src/services/visibilityAudit/leads');
const pdf = require('../../src/services/visibilityAudit/pdf');

const ROUTER = path.join(__dirname, '../../src/routes/visibilityAuditRoutes.js');
const ROUTES = [...fs.readFileSync(ROUTER, 'utf8').matchAll(/^router\.(get|post|put|delete)\(`\$\{BASE\}([^`]*)`/gm)].map(([, verb, url]) => [verb.toUpperCase(), url]);

let server;
const real = { list: leads.list, renderAuditPdf: pdf.renderAuditPdf };
before(async () => {
  await a.db.connect();
  const app = express();
  app.use(express.json());
  app.use('/api/org', require(ROUTER));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
}, { timeout: 180000 });
after(async () => {
  Object.assign(leads, { list: real.list });
  Object.assign(pdf, { renderAuditPdf: real.renderAuditPdf });
  a.restoreBrand();
  await new Promise((resolve) => { server.close(resolve); });
  await a.db.disconnect();
  assert.deepEqual(a.network, []);
});

let mine;
let lead;
let audit;
let delivery;
beforeEach(async () => {
  await a.db.clear();
  await a.seedTiers();
  a.setBrand('platform');
  await FeatureFlag.create({ key: 'visibilityAudit', displayName: 'AI Audits', enabled: true, implemented: true });
  permissions.clearPermissionCache();
  flagService.clearFlagCache();
  mine = await seedHttpTenant('MINE');
  ({ lead, audit } = await a.seedReport(mine.orgId));
  delivery = await VisibilityAuditDelivery.create({ organizationId: mine.orgId, leadId: lead._id, event: 'lead.created', eventId: 'evt_1', payload: {}, state: 'failed', runAt: new Date() });
});

const base = (orgId) => `/api/org/organizations/${orgId}/visibility-audits`;
const fill = (url) => url.replace(':leadId', lead._id).replace(':auditId', audit._id).replace(':deliveryId', delivery._id);
const send = (verb, url, { token, orgId = mine.orgId, body }) => request(server, verb, base(orgId) + url, { token, ...(verb === 'GET' ? {} : { body: body || {} }) });

/** Everything a refused call could have changed. */
const snapshot = async () => JSON.stringify([
  await VisibilityAuditLead.find({}).lean(), await VisibilityAudit.find({}).lean(), await VisibilityAuditDelivery.find({}).lean(),
  await VisibilityAuditPage.countDocuments({}), await Workspace.countDocuments({}),
]);

test('the router has the 20 routes this file checks', () => assert.equal(ROUTES.length, 20));

test('a member, a viewer, a client and an assigned admin are refused on every route, and nothing changes', async () => {
  const people = [];
  for (const role of ['editor', 'viewer', 'client', 'admin']) {
    const t = await seedHttpTenant(`P${role}`, { role: 'owner' });
    await OrgMember.collection.insertOne({ organizationId: mine.orgId, userId: t.userId, role, status: 'active', locked: false, accessScope: role === 'admin' ? 'assigned' : 'all' });
    people.push([role, t.token]);
  }
  const stranger = await seedHttpTenant('STRANGER');
  people.push(['stranger', stranger.token]);
  const was = await snapshot();
  for (const [role, token] of people) {
    for (const [verb, url] of ROUTES) {
      const res = await send(verb, fill(url), { token });
      assert.equal(res.status, 403, `${role} ${verb} ${url}`);
      assert.ok(!res.raw.includes('smithplumbing'), url);
    }
  }
  assert.equal(await snapshot(), was);
});

test('the owner of another agency cannot reach a row by its id through the own organization', async () => {
  const other = await seedHttpTenant('OTHER');
  // On a plan with everything, so only the owner of the row can be the reason.
  await Subscription.create({ organizationId: other.orgId, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: 'sub_test_other' });
  tierService.clearTierCache();
  const was = await VisibilityAuditLead.find({}).lean();
  const BODY = { on: false, note: 'x', status: 'won', workspaceName: 'X', prompts: [], competitors: [], engines: [] };
  await VisibilityAuditPage.create({ organizationId: other.orgId, slug: 'other-page', webhook: { url: 'https://hooks.example.com/in' } });
  for (const [verb, url] of ROUTES.filter(([, u]) => /:(leadId|auditId|deliveryId)/.test(u))) {
    const res = await send(verb, fill(url), { token: other.token, orgId: other.orgId, body: BODY });
    assert.equal(res.status, 404, `${verb} ${url}`);
    assert.ok(!res.raw.includes('smithplumbing'), url);
  }
  assert.deepEqual(await VisibilityAuditLead.find({}).lean(), was);
  assert.equal((await VisibilityAuditDelivery.findById(delivery._id)).state, 'failed');
  assert.equal((await send('GET', '/leads', { token: other.token, orgId: other.orgId })).body.total, 0);
  assert.ok(!(await send('GET', '/leads/export', { token: other.token, orgId: other.orgId })).raw.includes('smithplumbing'));
  assert.deepEqual((await send('GET', '/page/webhook/deliveries', { token: other.token, orgId: other.orgId })).body, { deliveries: [] });
});

test('the owner and a full-access admin get in', async () => {
  const admin = await seedHttpTenant('ADMIN');
  await OrgMember.collection.insertOne({ organizationId: mine.orgId, userId: admin.userId, role: 'admin', status: 'active', locked: false, accessScope: 'all' });
  for (const { token } of [mine, admin]) {
    const list = await send('GET', '/leads', { token });
    assert.deepEqual([list.status, list.body.leads[0].host], [200, 'smithplumbing.com']);
    assert.equal((await send('GET', '/overview', { token })).status, 200);
    assert.equal((await send('PUT', `/leads/${lead._id}`, { token, body: { status: 'contacted' } })).body.status, 'contacted');
  }
});

test('a suspended organization is closed on every route', async () => {
  await Organization.updateOne({ _id: mine.orgId }, { $set: { lifecycleStatus: 'suspended' } });
  const was = await snapshot();
  for (const [verb, url] of ROUTES) {
    const res = await send(verb, fill(url), mine);
    assert.deepEqual([res.status, res.body.code], [409, 'ORG_INACTIVE'], `${verb} ${url}`);
  }
  assert.equal(await snapshot(), was);
});

test('statuses and bodies the app reads', async () => {
  const BODY = { website: 'new.com', businessName: null, service: 'plumber', area: 'Austin', countryCode: 'US', useCredits: false };
  const free = await send('POST', '/audits', { ...mine, body: BODY });
  assert.deepEqual([free.status, free.body.audit.state], [202, 'queued']);
  const over = await send('POST', '/audits', { ...mine, body: { ...BODY, website: 'two.com' } });
  assert.deepEqual([over.status, over.body.code, over.body.overflowCredits], [429, 'QUOTA_EXCEEDED', null], 'Free cannot buy one');
  const bad = await send('POST', '/audits', { ...mine, body: { ...BODY, website: 'x' } });
  assert.deepEqual([bad.status, bad.body.code, bad.body.field, typeof bad.body.error], [400, 'VALIDATION', 'website', 'string']);
  const twice = await send('POST', '/audits', { ...mine, body: { ...BODY, website: 'smithplumbing.com' } });
  assert.deepEqual([twice.status, twice.body], [409, {
    error: 'You already have this business. Open it, or check it again.', code: 'LEAD_EXISTS', field: 'website', leadId: String(lead._id), businessName: 'Smith Plumbing',
  }]);
  assert.equal((await send('POST', '/questions/preview', { ...mine, body: BODY })).body.questions.length, 8);
  const batch = await send('POST', '/audits/batch', { ...mine, body: { items: [{ website: 'three.com', service: 'plumber' }], countryCode: 'US', useCredits: false } });
  assert.deepEqual([batch.status, batch.body], [200, { started: 0, waiting: 1, rejected: [] }]);

  a.setBrand('platform');
  const org = await a.seedOrg({ tier: 'standard', ownerId: mine.userId });
  for (let i = 0; i < 5; i += 1) await send('POST', '/audits', { ...mine, orgId: org._id, body: { ...BODY, website: `s${i}.com` } });
  // The app offers "Use 50 credits" from this number, so it is at the top of
  // the body, for a new audit and for Run on a lead.
  const listed = (await send('GET', '/leads', { ...mine, orgId: org._id })).body.leads[0].id;
  await VisibilityAudit.updateMany({ organizationId: org._id }, { $set: { status: 'failed', active: false } });
  for (const [url, body] of [['/audits', BODY], [`/leads/${listed}/run`, { useCredits: false }]]) {
    const used = await send('POST', url, { ...mine, orgId: org._id, body });
    assert.deepEqual([used.status, used.body.code, used.body.overflowCredits, typeof used.body.error], [429, 'QUOTA_EXCEEDED', 50, 'string'], url);
  }
  const poor = await send('POST', '/audits', { ...mine, orgId: org._id, body: { ...BODY, useCredits: true } });
  assert.deepEqual([poor.status, poor.body.code, poor.body.required, poor.body.balance], [402, 'INSUFFICIENT_CREDITS', 50, 0]);
});

test('a note that somebody else changed is answered with their text', async () => {
  const put = (body) => send('PUT', `/leads/${lead._id}`, { ...mine, body });
  assert.equal((await put({ notes: 'called, wants a price by Friday', notesBefore: '' })).status, 200);
  const late = await put({ notes: 'send the link', notesBefore: '' });
  assert.deepEqual([late.status, late.body], [409, {
    error: 'Somebody else changed this note. Read it before you save yours.', code: 'NOTES_CHANGED', field: 'notes', notes: 'called, wants a price by Friday',
  }]);
});

test('the files come with a name and are not kept by a cache', async () => {
  const csv = await new Promise((resolve, reject) => {
    const { port } = server.address();
    require('node:http').get({ host: '127.0.0.1', port, path: `${base(mine.orgId)}/leads/export`, headers: { Authorization: `Bearer ${mine.token}` } }, (res) => { res.resume(); resolve(res); }).on('error', reject);
  });
  assert.deepEqual([csv.statusCode, csv.headers['content-type'], csv.headers['content-disposition'], csv.headers['cache-control']],
    [200, 'text/csv; charset=utf-8', 'attachment; filename="ai-audit-leads.csv"', 'private, no-store']);
  pdf.renderAuditPdf = async ({ audit: asked }) => ({ buffer: Buffer.from(`%PDF ${asked._id}`), filename: 'smithplumbing.com-ai-visibility-audit.pdf' });
  assert.equal((await send('GET', `/audits/${audit._id}/pdf`, mine)).raw, `%PDF ${audit._id}`);
  pdf.renderAuditPdf = async () => { throw Object.assign(new Error('The PDF is busy. Try again in a minute.'), { status: 429, code: 'pdf_busy', retryAfter: 30 }); };
  const busy = await send('GET', `/audits/${audit._id}/pdf`, mine);
  assert.deepEqual([busy.status, busy.body], [429, { error: 'The PDF is busy. Try again in a minute.', code: 'pdf_busy', retryAfter: 30 }]);
});

test('an unexpected error is a plain 500, and the log has no personal data', async () => {
  const logged = [];
  const realError = console.error;
  leads.list = async () => { throw Object.assign(new Error('E11000 dup key: { email: "dana@smith.com" }'), { code: 11000 }); };
  console.error = (...args) => logged.push(args.join(' '));
  let res;
  try { res = await send('GET', '/leads', mine); } finally { console.error = realError; leads.list = real.list; }
  assert.deepEqual([res.status, res.body], [500, { error: 'Something went wrong. Please try again.', code: 'INTERNAL' }]);
  assert.ok(logged.length === 1 && logged[0].includes('11000') && !logged[0].includes('dana'), logged[0]);
});
