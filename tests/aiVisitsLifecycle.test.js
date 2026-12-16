/**
 * AI Visits data lifecycle (aiv/SPEC.md D13).
 *
 *  - A workspace delete (workspaceController.deleteWorkspace) purges the
 *    workspace's tracked sites and their day and page rows through
 *    integrationsPurge, and the ingest forgets the deleted sites.
 *  - A workspace MOVE keeps them (keepAiVisits) and re-homes
 *    AiVisitSite.organizationId (workspaceRehome.REHOME_MODELS).
 *  - An org delete and both erasure paths (deletionService) purge them; a
 *    workspace that moved to another org keeps its rows; other orgs are
 *    untouched.
 *  - The data export carries the sites WITHOUT any key field, plus the day
 *    rollups.
 *
 * In-memory MongoDB, real controllers and services (audit and plan lookups stubbed).
 *   node --test tests/aiVisitsLifecycle.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const AiVisitSite = require('../src/models/AiVisitSite');
const AiVisitDay = require('../src/models/AiVisitDay');
const AiVisitPage = require('../src/models/AiVisitPage');
const purge = require('../src/services/integrationsPurge');
const workspaceRehome = require('../src/services/workspaceRehome');
const auditService = require('../src/services/auditService');
const tierService = require('../src/services/tierService');
const clientBilling = require('../src/services/clientBilling');
const aggregator = require('../src/services/aiVisits/aggregator');

const { ObjectId } = mongoose.Types;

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

let counter = 731000;
const SECRET = `aiv_sk_${'S'.repeat(40)}`;

async function seedTenant(tag) {
  const n = counter++;
  const ownerId = new ObjectId();
  const user = await User.create({ _id: ownerId, userId: n, email: `${tag}-${n}@aiv.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${n}`, ownerId });
  const ws = await Workspace.create({ workspaceNumber: n, userId: ownerId, organizationId: org._id, name: `WS ${tag}` });
  return { user, org, ws };
}

/** A tracked site with two day rows and one page row (raw inserts, aggregator shape). */
async function seedSite(orgId, ws, host) {
  const site = await AiVisitSite.create({
    organizationId: orgId,
    workspaceId: ws._id,
    host,
    publicKey: `aiv_pk_${host.replace(/[^a-z]/g, '').padEnd(24, 'x').slice(0, 24)}`,
    secretHash: new ObjectId().toString().padEnd(64, '0'),
    secretSealed: `sealed:${SECRET}`,
    secretHint: SECRET.slice(-4),
    check: { nonce: 'nonce-123', requestedAt: new Date() },
  });
  const base = { siteId: site._id, workspaceId: ws._id };
  await AiVisitDay.collection.insertMany([
    { ...base, day: '2026-12-01', date: new Date('2026-12-01T00:00:00Z'), hits: 3, refs: 1, capped: 0, bots: { gptbot: { n: 3 } }, assistants: { chatgpt: 1 } },
    { ...base, day: '2026-12-02', date: new Date('2026-12-02T00:00:00Z'), hits: 2, refs: 0, capped: 0, bots: { claudebot: { n: 2 } }, assistants: {} },
  ]);
  await AiVisitPage.collection.insertOne({ ...base, day: '2026-12-01', date: new Date('2026-12-01T00:00:00Z'), path: '/', kind: 'page', n: 3, b: { gptbot: 3 } });
  return site;
}

async function rowsOf(site) {
  return {
    site: await AiVisitSite.countDocuments({ _id: site._id }),
    days: await AiVisitDay.countDocuments({ siteId: site._id }),
    pages: await AiVisitPage.countDocuments({ siteId: site._id }),
  };
}
const ALL = { site: 1, days: 2, pages: 1 };
const NONE = { site: 0, days: 0, pages: 0 };

before(async () => {
  await connect();
  await Promise.all([AiVisitSite.init(), AiVisitDay.init(), AiVisitPage.init()]);
}, { timeout: 120000 });

after(async () => { await disconnect(); });

beforeEach(async () => {
  await clear();
  stub(auditService, 'record', async () => {});
  stub(auditService, 'fromReq', () => {});
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'test', config: { maxWorkspaces: null } }));
  aggregator._reset();
});

afterEach(() => { while (restores.length) restores.pop()(); });

test('workspace delete purges its tracked sites, day and page rows; the ingest forgets them; other workspaces stay', async () => {
  const t = await seedTenant('wsdel');
  const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.user._id, organizationId: t.org._id, name: 'Kept' });
  const gone = await seedSite(t.org._id, t.ws, 'gone.example');
  const kept = await seedSite(t.org._id, ws2, 'kept.example');
  const forgotten = [];
  const origForget = aggregator.forgetSite;
  stub(aggregator, 'forgetSite', (id) => { forgotten.push(String(id)); return origForget(id); });

  const res = fakeRes();
  await require('../src/controllers/workspaceController').deleteWorkspace(
    { params: { workspaceId: String(t.ws._id) }, user: { userId: t.user._id } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(await rowsOf(gone), NONE);
  assert.deepEqual(await rowsOf(kept), ALL);
  assert.deepEqual(forgotten, [String(gone._id)]);
});

test('integrationsPurge: counts per collection; keepAiVisits keeps every row', async () => {
  const t = await seedTenant('counts');
  const site = await seedSite(t.org._id, t.ws, 'count.example');
  const kept = await purge.deleteWorkspaceIntegrations([t.ws._id], {}, { keepPublish: true, keepAiVisits: true });
  assert.equal(kept.aiVisitSites, undefined);
  assert.deepEqual(await rowsOf(site), ALL);
  const counts = await purge.deleteWorkspaceIntegrations(t.ws._id);
  assert.equal(counts.aiVisitSites, 1);
  assert.equal(counts.aiVisitDays, 2);
  assert.equal(counts.aiVisitPages, 1);
  assert.equal(counts.errors, undefined);
  assert.deepEqual(await rowsOf(site), NONE);
});

test('workspace move keeps the rows and moves AiVisitSite.organizationId to the target org', async () => {
  assert.ok(workspaceRehome.REHOME_MODELS.includes('AiVisitSite'));
  const t = await seedTenant('move');
  const target = await Organization.create({ name: 'Target', slug: `target-${counter++}`, ownerId: t.user._id });
  await Workspace.create({ workspaceNumber: counter++, userId: t.user._id, organizationId: t.org._id, name: 'Stays' });
  const site = await seedSite(t.org._id, t.ws, 'moving.example');
  stub(clientBilling, 'cancelForWorkspace', async () => ({ canceled: false }));

  const res = fakeRes();
  await require('../src/controllers/workspaceController').moveWorkspace(
    { params: { workspaceId: String(t.ws._id) }, body: { targetOrgId: String(target._id) }, user: { userId: t.user._id, email: t.user.email } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(await rowsOf(site), ALL, 'first-party AI Visits data follows the workspace');
  const row = await AiVisitSite.findById(site._id).lean();
  assert.equal(String(row.organizationId), String(target._id));
  assert.equal(row.secretSealed, `sealed:${SECRET}`, 'the keys keep working');

  // Deleting the OLD org later leaves the moved workspace's rows alone.
  await purge.deleteOrgIntegrations(t.org._id);
  assert.deepEqual(await rowsOf(site), ALL);
});

test('org delete purges the org\'s rows; a workspace moved away (rows still marked with the old org) keeps them; other orgs untouched', async () => {
  const a = await seedTenant('orga');
  const b = await seedTenant('orgb');
  const own = await seedSite(a.org._id, a.ws, 'own.example');
  const movedWs = await Workspace.create({ workspaceNumber: counter++, userId: a.user._id, organizationId: a.org._id, name: 'Moved' });
  const moved = await seedSite(a.org._id, movedWs, 'moved.example');
  const other = await seedSite(b.org._id, b.ws, 'other.example');
  // An orphan site still marked with org A (its workspace is gone).
  const orphanWs = { _id: new ObjectId() };
  const orphan = await seedSite(a.org._id, orphanWs, 'orphan.example');
  // The workspace moved to org B, but its site row was not re-homed yet.
  await Workspace.updateOne({ _id: movedWs._id }, { $set: { organizationId: b.org._id } });

  const counts = await purge.deleteOrgIntegrations(a.org._id);
  assert.equal(counts.errors, undefined);
  assert.deepEqual(await rowsOf(own), NONE);
  assert.deepEqual(await rowsOf(orphan), NONE);
  assert.deepEqual(await rowsOf(moved), ALL, 'a moved workspace keeps its rows');
  assert.deepEqual(await rowsOf(other), ALL);
  assert.equal(counts.aiVisitSites, 2);
});

test('erasure: deletionService.deleteWorkspaceData and deleteOrgData remove them', async () => {
  const deletionService = require('../src/services/deletionService');
  const t = await seedTenant('erase');
  const site = await seedSite(t.org._id, t.ws, 'erase.example');
  const c1 = await deletionService.deleteWorkspaceData(t.ws._id);
  assert.equal(c1.aiVisitSites, 1);
  assert.deepEqual(await rowsOf(site), NONE);

  const u = await seedTenant('erase2');
  const site2 = await seedSite(u.org._id, u.ws, 'erase2.example');
  await deletionService.deleteOrgData(u.org._id);
  assert.deepEqual(await rowsOf(site2), NONE);
});

test('export: tracked sites without any key field, plus the day rollups', async () => {
  const exportService = require('../src/services/exportService');
  const t = await seedTenant('export');
  await seedSite(t.org._id, t.ws, 'export.example');
  const entries = await exportService.serializeWorkspace(t.ws._id);
  const byName = (name) => entries.find((e) => e.name === name);
  const sitesFile = byName('ai-visits/sites.json');
  assert.ok(sitesFile, entries.map((e) => e.name).join());
  const raw = String(sitesFile.data);
  const [site] = JSON.parse(raw);
  assert.equal(site.host, 'export.example');
  for (const field of ['secretHash', 'secretSealed', 'secretHint', 'publicKey']) {
    assert.ok(!(field in site), `${field} is not exported`);
  }
  assert.ok(!site.check || !('nonce' in site.check), 'no pending check nonce');
  assert.ok(!raw.includes(SECRET) && !raw.includes('sealed:') && !raw.includes('aiv_pk_'), 'no key material anywhere');
  const days = JSON.parse(String(byName('ai-visits/days.json').data));
  assert.deepEqual(days.map((d) => d.day), ['2026-12-01', '2026-12-02']);
  const manifest = JSON.parse(String(byName('manifest.json').data));
  assert.equal(manifest.counts.aiVisitSites, 1);
  assert.equal(manifest.counts.aiVisitDays, 2);
  assert.equal(manifest.readErrors, undefined);
  // No entry anywhere in the archive carries the secret.
  assert.ok(!entries.some((e) => String(e.data).includes(SECRET)));
});

test('orphan sweep: sites of a deleted workspace (a failed purge) go with their rows and keys; live ones stay', async () => {
  const sites = require('../src/services/aiVisits/sites');
  const t = await seedTenant('sweep');
  const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.user._id, organizationId: t.org._id, name: 'Kept' });
  const orphan = await seedSite(t.org._id, t.ws, 'orphan.example');
  const kept = await seedSite(t.org._id, ws2, 'kept-sweep.example');
  // The workspace row is gone but its AI Visits purge never ran.
  await Workspace.deleteOne({ _id: t.ws._id });
  const forgotten = [];
  const origForget = aggregator.forgetSite;
  stub(aggregator, 'forgetSite', (id) => { forgotten.push(String(id)); return origForget(id); });

  const r = await sites.sweepOrphanSites();
  assert.deepEqual(r, { sites: 1, days: 2, pages: 1 });
  assert.deepEqual(await rowsOf(orphan), NONE);
  assert.deepEqual(await rowsOf(kept), ALL);
  assert.deepEqual(forgotten, [String(orphan._id)]);
  // A second run has nothing to do.
  assert.deepEqual(await sites.sweepOrphanSites(), { sites: 0, days: 0, pages: 0 });
});
