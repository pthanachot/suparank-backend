/**
 * Client dashboards, their links and the kept answers when a workspace or an
 * organization is deleted, moved, erased or exported.
 * In-memory MongoDB, real controllers and services (audit and plan lookups stubbed).
 *   node --test tests/clientDashboardLifecycle.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'dash-lifecycle-secret';
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongoose').Types;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const ClientDashboard = require('../src/models/ClientDashboard');
const DashboardShare = require('../src/models/DashboardShare');
const DashboardDataCache = require('../src/models/DashboardDataCache');
const auditService = require('../src/services/auditService');
const tierService = require('../src/services/tierService');
const clientBilling = require('../src/services/clientBilling');
const share = require('../src/services/dashboards/share');

const restores = [];
function stub(obj, key, val) {
  const prev = obj[key];
  obj[key] = val;
  restores.push(() => { obj[key] = prev; });
}

function fakeRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.set = () => r;
  return r;
}

let counter = 761000;
async function seedTenant(tag) {
  const n = counter++;
  const user = await User.create({ userId: n, email: `${tag}-${n}@dash.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${n}`, ownerId: user._id });
  const ws = await Workspace.create({ workspaceNumber: n, userId: user._id, organizationId: org._id, name: `WS ${tag}` });
  return { user, org, ws };
}

const ASSET = 'Q'.repeat(32);
async function seedDashboard(orgId, ws, name = 'Monthly view') {
  const draft = { v: 1, tabs: [{ id: 'a', name: 'A', tiles: [{ id: 't1', type: 'image', x: 0, y: 0, w: 2, h: 2, assetId: ASSET }] }] };
  const row = await ClientDashboard.create({ workspaceId: ws._id, organizationId: orgId, name, draft, published: draft, publishedAt: new Date() });
  const link = await share.turnOn(row, { password: 'open sesame' });
  await DashboardDataCache.create({ _id: new ObjectId().toString(), organizationId: orgId, workspaceId: ws._id, source: 'gsc', value: '{}', asOf: new Date(), expiresAt: new Date(Date.now() + 1e7) });
  return { row, link: link.row };
}
async function left(ws) {
  return Promise.all([ClientDashboard, DashboardShare, DashboardDataCache].map((M) => M.countDocuments({ workspaceId: ws._id })));
}

before(async () => {
  await connect();
  await Promise.all([ClientDashboard.init(), DashboardShare.init()]);
}, { timeout: 120000 });
after(disconnect);
beforeEach(async () => {
  await clear();
  stub(auditService, 'record', async () => {});
  stub(auditService, 'fromReq', () => {});
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'test', config: { maxWorkspaces: null } }));
  stub(clientBilling, 'cancelForWorkspace', async () => ({ canceled: false }));
});
afterEach(() => { while (restores.length) restores.pop()(); });

test('one open link per dashboard is an index, not only a rule', async () => {
  const t = await seedTenant('index');
  const { row, link } = await seedDashboard(t.org._id, t.ws);
  const base = { dashboardId: row._id, workspaceId: t.ws._id, organizationId: t.org._id, expiresAt: new Date(Date.now() + 1e7) };
  await assert.rejects(DashboardShare.create({ ...base, tokenHash: 'b'.repeat(64) }), { code: 11000 });
  await DashboardShare.updateOne({ _id: link._id }, { revokedAt: new Date() });
  await DashboardShare.create({ ...base, tokenHash: 'b'.repeat(64) });
  await DashboardShare.updateOne({ tokenHash: 'b'.repeat(64) }, { revokedAt: new Date() });
  await DashboardShare.create({ ...base, tokenHash: 'c'.repeat(64) });
  assert.equal(await DashboardShare.countDocuments(), 3, 'any number of closed ones');
});

test('deleting a workspace takes its dashboards, links and answers, and no others', async () => {
  const t = await seedTenant('wsdel');
  const kept = await Workspace.create({ workspaceNumber: counter++, userId: t.user._id, organizationId: t.org._id, name: 'Kept' });
  await seedDashboard(t.org._id, t.ws);
  await seedDashboard(t.org._id, kept);
  const res = fakeRes();
  await require('../src/controllers/workspaceController').deleteWorkspace({ params: { workspaceId: String(t.ws._id) }, user: { userId: t.user._id } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(await left(t.ws), [0, 0, 0]);
  assert.deepEqual(await left(kept), [1, 1, 1]);
});

test('moving a workspace takes them along, and the old organization can be erased', async () => {
  const deletionService = require('../src/services/deletionService');
  const t = await seedTenant('move');
  const target = await Organization.create({ name: 'Target', slug: `target-${counter++}`, ownerId: t.user._id });
  await Workspace.create({ workspaceNumber: counter++, userId: t.user._id, organizationId: t.org._id, name: 'Stays' });
  const { row, link } = await seedDashboard(t.org._id, t.ws);
  const res = fakeRes();
  await require('../src/controllers/workspaceController').moveWorkspace(
    { params: { workspaceId: String(t.ws._id) }, body: { targetOrgId: String(target._id) }, user: { userId: t.user._id, email: t.user.email } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(String((await ClientDashboard.findById(row._id)).organizationId), String(target._id));
  assert.equal(String((await DashboardShare.findById(link._id)).organizationId), String(target._id));
  await deletionService.deleteOrgData(t.org._id);
  assert.deepEqual((await left(t.ws)).slice(0, 2), [1, 1]);
});

test('erasure and teardown', async () => {
  const deletionService = require('../src/services/deletionService');
  const teardown = require('../src/services/orgTeardown');
  const one = await seedTenant('erase');
  await seedDashboard(one.org._id, one.ws);
  const counts = await deletionService.deleteWorkspaceData(one.ws._id);
  assert.deepEqual([counts.clientDashboards, counts.dashboardAnswers, counts.errors], [1, 1, undefined]);
  assert.deepEqual(await left(one.ws), [0, 0, 0]);

  const two = await seedTenant('erase2');
  await seedDashboard(two.org._id, two.ws);
  await seedDashboard(two.org._id, { _id: new ObjectId() }, 'Of a workspace that is gone');
  const step = await teardown.teardownWorkspace(two.ws._id);
  assert.ok(step.steps.find((s) => s.step === 'dashboard links').ok);
  assert.deepEqual(await left(two.ws), [1, 0, 1], 'a teardown closes the link, the data is the caller\'s');
  await deletionService.deleteOrgData(two.org._id);
  assert.equal(await ClientDashboard.countDocuments({ organizationId: two.org._id }), 0);
  assert.equal(await DashboardDataCache.countDocuments({ organizationId: two.org._id }), 0);
});

test('export: the pages and the settings of the link, never its address or password', async () => {
  const exportService = require('../src/services/exportService');
  const t = await seedTenant('export');
  const { link } = await seedDashboard(t.org._id, t.ws);
  await ClientDashboard.create({ workspaceId: t.ws._id, organizationId: t.org._id, name: 'Deleted', draft: {}, deletedAt: new Date() });
  const entries = await exportService.serializeWorkspace(t.ws._id);
  const files = entries.filter((e) => e.name.startsWith('client-dashboards/'));
  assert.equal(files.length, 1);
  const file = JSON.parse(String(files[0].data));
  assert.equal(file.name, 'Monthly view');
  assert.equal(file.draft.tabs[0].tiles[0].assetId, ASSET);
  assert.equal(file.links.length, 1);
  const all = entries.map((e) => String(e.data)).join('\n');
  for (const secret of [link.tokenHash, link.tokenEnc, link.passwordHash]) assert.ok(secret && !all.includes(secret));
  assert.equal(JSON.parse(String(entries.find((e) => e.name === 'manifest.json').data)).counts.clientDashboards, 1);
});

test('a picture on a dashboard counts as used', async () => {
  const assets = require('../src/services/reportAssetService');
  const t = await seedTenant('asset');
  const other = await seedTenant('asset2');
  const { row } = await seedDashboard(t.org._id, t.ws);
  const logo = 'W'.repeat(32);
  await ClientDashboard.updateOne({ _id: row._id }, { $set: { 'draft.theme': { clientLogo: logo } } });
  const used = async (ws, org) => [...await assets.referencedAssetIds([ASSET, logo, 'N'.repeat(32)], { workspaceIds: [ws._id], organizationId: org._id })].sort();
  assert.deepEqual(await used(t.ws, t.org), [ASSET, logo].sort());
  assert.deepEqual(await used(other.ws, other.org), []);
});
