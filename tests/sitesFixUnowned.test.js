/**
 * Sites fix pass 2026-12-10, round 2, files no round-1 group owned.
 *
 *   S10  both opportunities GETs and the movement GET need sites:read, so the
 *        client role (403 on every Sites route) cannot read the same Search
 *        Console data there. Every role that has sites:read keeps access.
 *   L2   an owner deleting a non-personal org revokes the Google grant and
 *        deletes its GscConnection, Sites and period rows.
 *
 * In-memory Mongo, googleapis faked (no network).
 * Run: node --test tests/sitesFixUnowned.test.js
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'cid.apps.test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'csecret';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_unowned_dummy';
process.env.STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_unowned_dummy';
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

// ─── fake googleapis (must be installed before gscService loads) ─────────
const gapi = require('googleapis');

const google = { revoked: [] };
class FakeOAuth2 {
  constructor() { this.creds = {}; }
  setCredentials(c) { this.creds = c; }
  on() {}
  async revokeToken(t) { google.revoked.push(t); return { data: {} }; }
  generateAuthUrl() { return 'https://accounts.google.invalid/o/oauth2'; }
}
gapi.google.auth.OAuth2 = FakeOAuth2;
gapi.google.searchconsole = () => ({
  searchanalytics: { query: async () => ({ data: { rows: [] } }) },
  sites: { list: async () => ({ data: { siteEntry: [] } }) },
});

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const User = require('../src/models/User');
const Site = require('../src/models/Site');
const GscConnection = require('../src/models/GscConnection');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const auditService = require('../src/services/auditService');
const { syncPermissions } = require('../src/scripts/configPermissions');
const router = require('../src/routes/workspaceRoutes');
const opportunitiesController = require('../src/controllers/opportunitiesController');
const organizationController = require('../src/controllers/organizationController');

const { ObjectId } = mongoose.Types;

function fakeRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

const origAuditRecord = auditService.record;
const origLog = console.log;

before(async () => {
  await connect();
  auditService.record = () => {};
}, { timeout: 120000 });
after(async () => {
  auditService.record = origAuditRecord;
  console.log = origLog;
  await disconnect();
});
beforeEach(async () => {
  await clear();
  google.revoked.length = 0;
});

// ─── S10: opportunities GETs need sites:read ─────────────────────────────

function findGet(path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.get);
  assert.ok(layer, `GET ${path} is registered`);
  return layer.route.stack.map((s) => s.handle);
}

/**
 * Run the permission middlewares of a route (everything between the
 * workspace/feature resolvers and the controller) for a role.
 * Returns { reachedController, res }.
 */
async function runPermissionGates(handlers, role) {
  const req = { workspaceRole: role, params: {}, user: { userId: new ObjectId() } };
  const res = fakeRes();
  // [rwr, rf('analysis'), rp('analysis','read'), rp('sites','read'), controller]
  for (const h of handlers.slice(2, -1)) {
    let nextCalled = false;
    await h(req, res, () => { nextCalled = true; });
    if (!nextCalled) return { reachedController: false, res };
  }
  return { reachedController: true, res };
}

describe('S10: the client role cannot read GSC data through opportunities', () => {
  const routes = [
    ['/:workspaceNumber/opportunities', opportunitiesController.getWorkspaceOpportunities],
    ['/:workspaceNumber/content/:contentNumber/opportunities', opportunitiesController.getContentOpportunities],
  ];

  test('both GETs are gated by analysis:read and sites:read before the controller', () => {
    for (const [path, controller] of routes) {
      const handlers = findGet(path);
      assert.equal(handlers.length, 5, `${path}: rwr, rf, rp(analysis), rp(sites), controller`);
      assert.equal(handlers[handlers.length - 1], controller, `${path}: controller is last`);
    }
  });

  test('client gets 403 Insufficient permissions; owner, admin, editor and viewer pass', async () => {
    console.log = () => {};
    try { await syncPermissions(); } finally { console.log = origLog; }
    for (const [path] of routes) {
      const handlers = findGet(path);
      const client = await runPermissionGates(handlers, 'client');
      assert.equal(client.reachedController, false, `${path}: client is stopped`);
      assert.equal(client.res.statusCode, 403);
      assert.deepEqual(client.res.body, { error: 'Insufficient permissions' });
      for (const role of ['owner', 'admin', 'editor', 'viewer']) {
        const r = await runPermissionGates(handlers, role);
        assert.equal(r.reachedController, true, `${path}: ${role} keeps access`);
      }
    }
  });

  test('movement (a live Search Console position) also needs sites:read', async () => {
    const handlers = findGet('/:workspaceNumber/content/:contentNumber/movement');
    // [rwr, rp('content','read'), rp('sites','read'), controller]
    assert.equal(handlers.length, 4);
    console.log = () => {};
    try { await syncPermissions(); } finally { console.log = origLog; }
    const run = async (role) => {
      const req = { workspaceRole: role, params: {}, user: { userId: new ObjectId() } };
      const res = fakeRes();
      for (const h of handlers.slice(1, -1)) {
        let nextCalled = false;
        await h(req, res, () => { nextCalled = true; });
        if (!nextCalled) return { reached: false, res };
      }
      return { reached: true, res };
    };
    const client = await run('client');
    assert.equal(client.reached, false);
    assert.equal(client.res.statusCode, 403);
    for (const role of ['owner', 'admin', 'editor', 'viewer']) {
      assert.equal((await run(role)).reached, true, `${role} keeps the movement banner`);
    }
  });

  test('apply and dismiss keep their analysis:use gate unchanged', () => {
    // C3: the two POSTs take :opportunityId (a row id or a live id), not :id.
    for (const p of ['/:workspaceNumber/opportunities/:opportunityId/apply', '/:workspaceNumber/opportunities/:opportunityId/dismiss']) {
      const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods.post);
      assert.ok(layer, `POST ${p} is registered`);
      assert.equal(layer.route.stack.length, 4, `${p}: rwr, rf, rp(analysis,use), controller`);
    }
    // The old ObjectId-only paths are gone (no second, ungated copy).
    for (const p of ['/:workspaceNumber/opportunities/:id/apply', '/:workspaceNumber/opportunities/:id/dismiss']) {
      assert.equal(router.stack.some((l) => l.route && l.route.path === p), false, `${p} is not registered`);
    }
  });
});

// ─── L2: owner deletes a non-personal org ────────────────────────────────

let counter = 950000;

async function seedOrg(tag, { personal = false, connected = true, refreshToken = `rt-${tag}`, googleSub = null } = {}) {
  const n = counter++;
  const ownerId = new ObjectId();
  await User.create({ _id: ownerId, userId: n, email: `${tag}-${n}@unowned.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${n}`, ownerId, isPersonal: personal });
  await OrgMember.create({ organizationId: org._id, userId: ownerId, role: 'owner', accessScope: 'all' }).catch(() => {});
  if (connected) {
    await GscConnection.create({
      organizationId: org._id, googleEmail: `${tag}@gmail.test`, googleSub,
      accessToken: GscConnection.encrypt(`at-${tag}`), refreshToken: GscConnection.encrypt(refreshToken),
      persistData: true,
    });
  }
  // A leftover site and its period rows still tagged with this org (its
  // workspace is gone, which is what lets the owner delete the org).
  const wsId = new ObjectId();
  const site = await Site.create({
    organizationId: org._id, workspaceId: wsId, url: `https://${tag}.example/`, gscPropertyId: `https://${tag}.example/`,
    verified: true, syncFrequency: 'weekly',
    snapshotStats: { clicks: 120, impressions: 4000, ctr: 3, position: 9.1, updatedAt: new Date() },
  });
  await GscPeriodStat.create({ siteId: site._id, workspaceId: wsId, organizationId: org._id, period: '2026-11', clicks: 50 });
  return { ownerId, org, orgId: org._id };
}

async function deleteOrg(orgId, userId) {
  const res = fakeRes();
  await organizationController.deleteOrganization({ params: { orgId: String(orgId) }, user: { userId }, ip: '127.0.0.1' }, res);
  return res;
}

describe('L2: deleteOrganization removes the org\'s Search Console data', () => {
  test('revokes the Google grant and deletes the connection, sites and period rows', async () => {
    const t = await seedOrg('agency');
    const bystander = await seedOrg('bystander');
    const res = await deleteOrg(t.orgId, t.ownerId);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await Organization.countDocuments({ _id: t.orgId }), 0);
    assert.equal(await GscConnection.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await Site.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: t.orgId }), 0);
    assert.deepEqual(google.revoked, ['rt-agency']);
    // another tenant is untouched
    assert.equal(await GscConnection.countDocuments({ organizationId: bystander.orgId }), 1);
    assert.equal(await Site.countDocuments({ organizationId: bystander.orgId }), 1);
    assert.equal(await GscPeriodStat.countDocuments({ organizationId: bystander.orgId }), 1);
  });

  test('keeps the Google grant when another org uses the same Google account', async () => {
    const a = await seedOrg('shared-a', { refreshToken: 'rt-shared', googleSub: 'sub-shared' });
    await seedOrg('shared-b', { refreshToken: 'rt-shared', googleSub: 'sub-shared' });
    const res = await deleteOrg(a.orgId, a.ownerId);
    assert.equal(res.statusCode, 200);
    assert.equal(await GscConnection.countDocuments({ organizationId: a.orgId }), 0);
    assert.deepEqual(google.revoked, [], 'no revoke while the other org still uses the grant');
  });

  test('a refused delete (personal org, not the owner) touches no Search Console data', async () => {
    const personal = await seedOrg('personal', { personal: true });
    const res1 = await deleteOrg(personal.orgId, personal.ownerId);
    assert.equal(res1.statusCode, 400);
    assert.equal(res1.body.code, 'PERSONAL_ORG');

    const other = await seedOrg('other');
    const res2 = await deleteOrg(other.orgId, new ObjectId());
    assert.equal(res2.statusCode, 403);

    assert.equal(await GscConnection.countDocuments({}), 2);
    assert.equal(await Site.countDocuments({}), 2);
    assert.deepEqual(google.revoked, []);
  });
});
