/**
 * integrationsPurge (ints/SPEC.md decision 12, group BE-BING): GA4 / Bing site
 * links, IndexNow config + log, Ga4Connection (grant revoked first) and
 * BingConnection go with the site, workspace or org, on every deletion path:
 *   sitesController.deleteSite (tests/bingRoutes.test.js), workspaceController
 *   delete, organizationController.deleteOrganization, accountDeletion,
 *   adminController cascades (org + user), deletionService (workspace + org).
 * Rows of other orgs / workspaces stay; IndexNow rows of a workspace that moved
 * to another org stay with it; a failing collection never stops the rest.
 * Publish connections, records and jobs (pub/SPEC.md) go with their workspace
 * or org, never with one site, and follow the same moved-workspace rule.
 *
 * In-memory Mongo, ga4Service's revoke stubbed (no network).
 *   node --test tests/integrationsPurge.test.js
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'cd'.repeat(32);
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'cid.apps.test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'csecret';
process.env.EMAIL_HOST = process.env.EMAIL_HOST || '127.0.0.1';
process.env.EMAIL_PORT = process.env.EMAIL_PORT || '9';

// No Google call can leave the process.
const gapi = require('googleapis');
const googleRevoked = [];
class FakeOAuth2 {
  setCredentials() {}
  on() {}
  async revokeToken(t) { googleRevoked.push(t); return { data: {} }; }
  generateAuthUrl() { return 'https://accounts.google.invalid/o/oauth2'; }
}
gapi.google.auth.OAuth2 = FakeOAuth2;

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const Site = require('../src/models/Site');
const purge = require('../src/services/integrationsPurge');
const auditService = require('../src/services/auditService');
const tierService = require('../src/services/tierService');

const { ObjectId } = mongoose.Types;

// The sibling groups' models; raw inserts below keep this test independent of
// their required fields.
const MODELS = {
  Ga4SiteLink: require('../src/models/Ga4SiteLink'),
  BingSiteLink: require('../src/models/BingSiteLink'),
  IndexNowConfig: require('../src/models/IndexNowConfig'),
  IndexNowSubmission: require('../src/models/IndexNowSubmission'),
  Ga4Connection: require('../src/models/Ga4Connection'),
  BingConnection: require('../src/models/BingConnection'),
};
const SITE_ROWS = ['Ga4SiteLink', 'BingSiteLink', 'IndexNowConfig', 'IndexNowSubmission'];

let ga4 = null;
try { ga4 = require('../src/services/ga4Service'); } catch { ga4 = null; }
const revokeCalls = [];
let revokeResult = { revoked: true };
const origRevoke = ga4 && ga4.revokeConnectionGrant;

function fakeRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.set = () => r;
  return r;
}

let counter = 610000;

/** A site's four integration rows (raw inserts). */
async function seedSiteRows(site) {
  const base = { siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId, createdAt: new Date() };
  await MODELS.Ga4SiteLink.collection.insertOne({ ...base, propertyId: 'properties/1' });
  await MODELS.BingSiteLink.collection.insertOne({ ...base, bingSiteUrl: site.url });
  await MODELS.IndexNowConfig.collection.insertOne({ ...base, host: 'x.test', key: 'k'.repeat(32) });
  await MODELS.IndexNowSubmission.collection.insertMany([{ ...base, urlCount: 1 }, { ...base, urlCount: 2 }]);
}

/** Org with one workspace, one site with integration rows, and both connections. */
async function seedTenant(tag, { personal = false } = {}) {
  const n = counter++;
  const ownerId = new ObjectId();
  const user = await User.create({ _id: ownerId, userId: n, email: `${tag}-${n}@int.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${n}`, ownerId, isPersonal: personal });
  const ws = await Workspace.create({ workspaceNumber: n, userId: ownerId, organizationId: org._id, name: `WS ${tag}` });
  const site = await Site.create({ organizationId: org._id, workspaceId: ws._id, url: `https://${tag}.test/`, gscPropertyId: `https://${tag}.test/` });
  await seedSiteRows(site);
  await MODELS.Ga4Connection.collection.insertOne({
    organizationId: org._id, googleEmail: `${tag}@gmail.test`, googleSub: `sub-${tag}`,
    refreshToken: MODELS.Ga4Connection.encrypt ? MODELS.Ga4Connection.encrypt(`ga4-rt-${tag}`) : `enc-${tag}`,
  });
  await MODELS.BingConnection.collection.insertOne({ organizationId: org._id, apiKey: 'enc-key', keyHint: 'abcd' });
  return { user, userId: ownerId, org, orgId: org._id, ws, site };
}

async function rowsOf(filter) {
  const out = {};
  for (const name of SITE_ROWS) out[name] = await MODELS[name].countDocuments(filter);
  return out;
}
const NONE = { Ga4SiteLink: 0, BingSiteLink: 0, IndexNowConfig: 0, IndexNowSubmission: 0 };
const ONE_SITE = { Ga4SiteLink: 1, BingSiteLink: 1, IndexNowConfig: 1, IndexNowSubmission: 2 };
async function connsOf(orgId) {
  return {
    ga4: await MODELS.Ga4Connection.countDocuments({ organizationId: orgId }),
    bing: await MODELS.BingConnection.countDocuments({ organizationId: orgId }),
  };
}

const origAuditRecord = auditService.record;
const origAuditFromReq = auditService.fromReq;
const origTier = tierService.getOrgTierConfig;

before(async () => {
  await connect();
  auditService.record = () => {};
  auditService.fromReq = () => {};
  tierService.getOrgTierConfig = async () => ({ config: { maxWorkspaces: null }, tier: 'test' });
  if (ga4) {
    ga4.revokeConnectionGrant = async (orgId, conn) => {
      revokeCalls.push({ orgId: String(orgId), hasToken: !!(conn && conn.refreshToken) });
      return revokeResult;
    };
  }
}, { timeout: 120000 });

after(async () => {
  auditService.record = origAuditRecord;
  auditService.fromReq = origAuditFromReq;
  tierService.getOrgTierConfig = origTier;
  if (ga4) ga4.revokeConnectionGrant = origRevoke;
  await disconnect();
});

beforeEach(async () => {
  await clear();
  revokeCalls.length = 0;
  revokeResult = { revoked: true };
  googleRevoked.length = 0;
});

// ─── helpers themselves ───────────────────────────────────────────────────

describe('integrationsPurge helpers', () => {
  test('deleteSiteIntegrations removes only that site\'s rows', async () => {
    const t = await seedTenant('one');
    const site2 = await Site.create({ organizationId: t.orgId, workspaceId: t.ws._id, url: 'https://two.test/', gscPropertyId: 'https://two.test/' });
    await seedSiteRows(site2);
    const counts = await purge.deleteSiteIntegrations(t.site._id);
    assert.deepEqual(await rowsOf({ siteId: t.site._id }), NONE);
    assert.deepEqual(await rowsOf({ siteId: site2._id }), ONE_SITE);
    assert.equal(counts.bingSiteLinks, 1);
    assert.equal(counts.indexNowSubmissions, 2);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 1, bing: 1 }, 'connections stay');
  });

  test('deleteWorkspaceIntegrations: by workspace and by site id; other workspaces stay', async () => {
    const t = await seedTenant('ws');
    const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.userId, organizationId: t.orgId, name: 'Two' });
    const site2 = await Site.create({ organizationId: t.orgId, workspaceId: ws2._id, url: 'https://ws2.test/', gscPropertyId: 'https://ws2.test/' });
    await seedSiteRows(site2);
    // A legacy row with a wrong workspaceId is still found by its site id.
    await MODELS.BingSiteLink.collection.updateOne({ siteId: t.site._id }, { $set: { workspaceId: new ObjectId() } });
    await purge.deleteWorkspaceIntegrations(String(t.ws._id));
    assert.deepEqual(await rowsOf({ siteId: t.site._id }), NONE);
    assert.deepEqual(await rowsOf({ siteId: site2._id }), ONE_SITE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 1, bing: 1 });
  });

  test('deleteOrgIntegrations: rows and connections of the org; GA4 grant revoked first; other org untouched', async () => {
    const t = await seedTenant('org');
    const other = await seedTenant('bystander');
    const counts = await purge.deleteOrgIntegrations(t.orgId);
    assert.deepEqual(await rowsOf({ organizationId: t.orgId }), NONE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
    assert.deepEqual(await rowsOf({ organizationId: other.orgId }), ONE_SITE);
    assert.deepEqual(await connsOf(other.orgId), { ga4: 1, bing: 1 });
    if (ga4) {
      assert.deepEqual(revokeCalls, [{ orgId: String(t.orgId), hasToken: true }]);
      assert.equal(counts.ga4GrantRevoked, true);
    } else {
      assert.equal(counts.ga4GrantRevoked, false, 'no ga4Service: reported as not revoked');
    }
    assert.equal(counts.errors, undefined);
  });

  test('deleteOrgIntegrations: shared account counts as done; a failed revoke is reported but the rows still go', async () => {
    if (!ga4) return;
    const t = await seedTenant('shared');
    revokeResult = { revoked: false, reason: 'shared' };
    assert.equal((await purge.deleteOrgIntegrations(t.orgId)).ga4GrantRevoked, true);
    const u = await seedTenant('revfail');
    revokeResult = { revoked: false, reason: 'error' };
    const c = await purge.deleteOrgIntegrations(u.orgId);
    assert.equal(c.ga4GrantRevoked, false);
    assert.deepEqual(await connsOf(u.orgId), { ga4: 0, bing: 0 });
  });

  test('deleteOrgIntegrations: a workspace moved to another org keeps its IndexNow rows, loses the old org\'s links', async () => {
    const a = await seedTenant('mova');
    const b = await seedTenant('movb');
    await Workspace.updateOne({ _id: a.ws._id }, { $set: { organizationId: b.orgId } });
    await purge.deleteOrgIntegrations(a.orgId);
    assert.deepEqual(await rowsOf({ siteId: a.site._id }), {
      Ga4SiteLink: 0, BingSiteLink: 0, IndexNowConfig: 1, IndexNowSubmission: 2,
    });
    assert.deepEqual(await rowsOf({ siteId: b.site._id }), ONE_SITE);
  });

  test('IndexNowClaim (R2b): kept when one site goes, removed with its workspace or org, other workspaces untouched', async () => {
    const IndexNowClaim = require('../src/models/IndexNowClaim');
    const claim = (ws, n) => IndexNowClaim.collection.insertOne({ workspaceId: ws._id, host: 'x.test', urlHash: `h${n}`, createdAt: new Date() });
    const a = await seedTenant('claima');
    const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: a.userId, organizationId: a.orgId, name: 'Two' });
    const b = await seedTenant('claimb');
    await claim(a.ws, 1);
    await claim(a.ws, 2);
    await claim(ws2, 3);
    await claim(b.ws, 4);
    const count = (ws) => IndexNowClaim.countDocuments({ workspaceId: ws._id });

    // A sibling Site on the same host still relies on the claims.
    await purge.deleteSiteIntegrations(a.site._id);
    assert.equal(await count(a.ws), 2);

    const wsCounts = await purge.deleteWorkspaceIntegrations(a.ws._id);
    assert.equal(wsCounts.indexNowClaims, 2);
    assert.equal(await count(a.ws), 0);
    assert.equal(await count(ws2), 1);

    const orgCounts = await purge.deleteOrgIntegrations(a.orgId);
    assert.equal(orgCounts.indexNowClaims, 1);
    assert.equal(await count(ws2), 0);
    assert.equal(await count(b.ws), 1, 'another org keeps its claims');
    assert.equal(orgCounts.errors, undefined);
  });

  test('never throws: bad ids are a no-op; a failing collection is reported and the rest still go', async () => {
    assert.deepEqual(await purge.deleteSiteIntegrations('nope'), {});
    assert.deepEqual(await purge.deleteWorkspaceIntegrations([null, 'x']), {});
    assert.deepEqual(await purge.deleteOrgIntegrations(undefined), {});

    const t = await seedTenant('fail');
    const orig = MODELS.Ga4SiteLink.deleteMany;
    MODELS.Ga4SiteLink.deleteMany = async () => { throw new Error('disk on fire'); };
    try {
      const counts = await purge.deleteOrgIntegrations(t.orgId);
      assert.equal(counts.errors.ga4SiteLinks, 'disk on fire');
      assert.deepEqual(await rowsOf({ organizationId: t.orgId }), { ...NONE, Ga4SiteLink: 1 });
      assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
    } finally {
      MODELS.Ga4SiteLink.deleteMany = orig;
    }
    // A re-run finishes the rest.
    const again = await purge.deleteOrgIntegrations(t.orgId);
    assert.equal(again.errors, undefined);
    assert.deepEqual(await rowsOf({ organizationId: t.orgId }), NONE);
  });
});

// ─── deletion paths (the one-line call sites) ─────────────────────────────

describe('every deletion path calls integrationsPurge', () => {
  const admin = { userId: new ObjectId(), email: 'admin@int.test' };

  test('workspaceController.deleteWorkspace', async () => {
    const t = await seedTenant('wsdel');
    const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.userId, organizationId: t.orgId, name: 'Second' });
    const site2 = await Site.create({ organizationId: t.orgId, workspaceId: ws2._id, url: 'https://keep.test/', gscPropertyId: 'https://keep.test/' });
    await seedSiteRows(site2);
    const res = fakeRes();
    await require('../src/controllers/workspaceController').deleteWorkspace(
      { params: { workspaceId: String(t.ws._id) }, user: { userId: t.userId } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await rowsOf({ workspaceId: t.ws._id }), NONE);
    assert.deepEqual(await rowsOf({ workspaceId: ws2._id }), ONE_SITE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 1, bing: 1 }, 'org connections stay');
  });

  test('organizationController.deleteOrganization (empty org)', async () => {
    const t = await seedTenant('orgdel');
    // The org must have no workspaces: move this one away first.
    const b = await seedTenant('orgdelb');
    await Workspace.updateOne({ _id: t.ws._id }, { $set: { organizationId: b.orgId } });
    const res = fakeRes();
    await require('../src/controllers/organizationController').deleteOrganization(
      { params: { orgId: String(t.orgId), id: String(t.orgId) }, user: { userId: t.userId, _id: t.userId } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
    assert.equal(await MODELS.BingSiteLink.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await MODELS.IndexNowConfig.countDocuments({ siteId: t.site._id }), 1, 'moved workspace keeps IndexNow');
    assert.deepEqual(await connsOf(b.orgId), { ga4: 1, bing: 1 });
  });

  test('accountDeletion.finalizeAccountDeletion (personal org)', async () => {
    const t = await seedTenant('acct', { personal: true });
    await require('../src/services/accountDeletion').finalizeAccountDeletion(t.user, { personalOrg: t.org.toObject(), notify: false });
    assert.deepEqual(await rowsOf({ organizationId: t.orgId }), NONE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
    if (ga4) assert.deepEqual(revokeCalls.map((c) => c.orgId), [String(t.orgId)]);
  });

  test('adminController.adminDeleteOrganization', async () => {
    const t = await seedTenant('admorg');
    const other = await seedTenant('admother');
    const res = fakeRes();
    await require('../src/controllers/adminController').adminDeleteOrganization({ params: { orgId: String(t.orgId) }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await rowsOf({ organizationId: t.orgId }), NONE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
    assert.deepEqual(await rowsOf({ organizationId: other.orgId }), ONE_SITE);
    if (ga4) assert.equal(res.body.deleted.ga4GrantRevoked, true);
  });

  test('adminController.adminDeleteUser (owner of the org)', async () => {
    const t = await seedTenant('admusr');
    const res = fakeRes();
    await require('../src/controllers/adminController').adminDeleteUser({ params: { userId: String(t.user.userId) }, user: admin }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await rowsOf({ organizationId: t.orgId }), NONE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
  });

  test('one Google account for GSC and GA4: the shared grant is revoked exactly once, in either call order', async () => {
    if (!ga4 || !origRevoke) return;
    const GscConnection = require('../src/models/GscConnection');
    ga4.revokeConnectionGrant = origRevoke; // the real shared-account rule
    try {
      for (const path of ['admin', 'erasure']) {
        googleRevoked.length = 0;
        const t = await seedTenant(`same-${path}`);
        // The seeded GA4 row uses sub-same-<path>; GSC uses the same Google account.
        await GscConnection.create({
          organizationId: t.orgId, googleEmail: `same-${path}@gmail.test`, googleSub: `sub-same-${path}`,
          refreshToken: GscConnection.encrypt(`gsc-rt-${path}`),
        });
        if (path === 'admin') {
          // integrationsPurge runs first here.
          const res = fakeRes();
          await require('../src/controllers/adminController').adminDeleteOrganization({ params: { orgId: String(t.orgId) }, user: admin }, res);
          assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        } else {
          // GSC runs first here.
          await require('../src/services/deletionService').deleteOrgData(t.orgId);
        }
        assert.equal(googleRevoked.length, 1, `${path}: ${JSON.stringify(googleRevoked)}`);
        assert.deepEqual(await connsOf(t.orgId), { ga4: 0, bing: 0 });
        assert.equal(await GscConnection.countDocuments({ organizationId: t.orgId }), 0);
      }
    } finally {
      ga4.revokeConnectionGrant = async (orgId, conn) => {
        revokeCalls.push({ orgId: String(orgId), hasToken: !!(conn && conn.refreshToken) });
        return revokeResult;
      };
    }
  });

  test('deletionService.deleteWorkspaceData and deleteOrgData', async () => {
    const t = await seedTenant('erase');
    const c1 = await require('../src/services/deletionService').deleteWorkspaceData(t.ws._id);
    assert.equal(c1.bingSiteLinks, 1);
    assert.deepEqual(await rowsOf({ workspaceId: t.ws._id }), NONE);
    assert.deepEqual(await connsOf(t.orgId), { ga4: 1, bing: 1 });

    const u = await seedTenant('erase2');
    const c2 = await require('../src/services/deletionService').deleteOrgData(u.orgId);
    assert.deepEqual(await rowsOf({ organizationId: u.orgId }), NONE);
    assert.deepEqual(await connsOf(u.orgId), { ga4: 0, bing: 0 });
    assert.equal(c2.bingConnections, 1);
    assert.equal(c2.ga4Connections, 1);
  });
});

// ─── Publish (pub/SPEC.md): connections, records, jobs ────────────────────

describe('Publish rows go with their workspace or org', () => {
  const PublishConnection = require('../src/models/PublishConnection');
  const PublishRecord = require('../src/models/PublishRecord');
  const PublishJob = require('../src/models/PublishJob');

  /** One connection (sealed credentials), one record and one job of `ws` (raw inserts). */
  async function seedPublishRows(orgId, ws) {
    const connectionId = new ObjectId();
    const contentId = new ObjectId();
    const base = { organizationId: orgId, workspaceId: ws._id };
    await PublishConnection.collection.insertOne({
      _id: connectionId, ...base, provider: 'wordpress', siteKey: `wp-${ws._id}`, authMethod: 'app_password', credentials: 'iv:tag:sealed',
    });
    await PublishRecord.collection.insertOne({ ...base, contentId, connectionId, provider: 'wordpress', remoteId: '7', remoteStatus: 'published' });
    await PublishJob.collection.insertOne({ ...base, contentId, connectionId, provider: 'wordpress', state: 'queued', active: true, running: false });
    return connectionId;
  }

  async function publishOf(filter) {
    return {
      connections: await PublishConnection.countDocuments(filter),
      records: await PublishRecord.countDocuments(filter),
      jobs: await PublishJob.countDocuments(filter),
    };
  }
  const PUB_ONE = { connections: 1, records: 1, jobs: 1 };
  const PUB_NONE = { connections: 0, records: 0, jobs: 0 };

  test('a site delete keeps them; a workspace delete removes only that workspace\'s', async () => {
    const t = await seedTenant('pubws');
    const ws2 = await Workspace.create({ workspaceNumber: counter++, userId: t.userId, organizationId: t.orgId, name: 'Two' });
    await seedPublishRows(t.orgId, t.ws);
    await seedPublishRows(t.orgId, ws2);

    await purge.deleteSiteIntegrations(t.site._id);
    assert.deepEqual(await publishOf({ workspaceId: t.ws._id }), PUB_ONE, 'Publish rows are per workspace, not per site');

    const counts = await purge.deleteWorkspaceIntegrations(t.ws._id);
    assert.deepEqual(await publishOf({ workspaceId: t.ws._id }), PUB_NONE);
    assert.deepEqual(await publishOf({ workspaceId: ws2._id }), PUB_ONE);
    assert.equal(counts.publishConnections, 1);
    assert.equal(counts.publishRecords, 1);
    assert.equal(counts.publishJobs, 1);
    assert.equal(counts.errors, undefined);
  });

  test('a workspace MOVE (keepPublish) drops the GA4/Bing/IndexNow links but keeps every Publish row', async () => {
    const t = await seedTenant('pubmove');
    await seedPublishRows(t.orgId, t.ws);
    const counts = await purge.deleteWorkspaceIntegrations([t.ws._id], {}, { keepPublish: true });
    assert.deepEqual(await publishOf({ workspaceId: t.ws._id }), PUB_ONE, 'connections, records and jobs follow the workspace');
    assert.equal(counts.publishConnections, undefined);
    assert.equal(await MODELS.Ga4SiteLink.countDocuments({ workspaceId: t.ws._id }), 0, 'the org-bound links are still removed');
  });

  test('the workspace move path passes keepPublish and keepAiVisits (review: a move deleted Publish connections)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/controllers/workspaceController.js'), 'utf8');
    assert.match(src, /\['integrations', \(\) => require\('\.\.\/services\/integrationsPurge'\)\.deleteWorkspaceIntegrations\(\[wsId\], \{\}, \{ keepPublish: true, keepAiVisits: true \}\)\]/);
  });

  test('an org delete removes the org\'s rows; another org and a workspace that moved away keep theirs', async () => {
    const a = await seedTenant('puba');
    const b = await seedTenant('pubb');
    const moved = await Workspace.create({ workspaceNumber: counter++, userId: a.userId, organizationId: a.orgId, name: 'Moved' });
    await seedPublishRows(a.orgId, a.ws);
    await seedPublishRows(a.orgId, moved);
    await seedPublishRows(b.orgId, b.ws);
    // An orphan still marked with org A (its workspace is gone).
    await seedPublishRows(a.orgId, { _id: new ObjectId() });
    // The workspace moved to org B; its rows still carry org A's id.
    await Workspace.updateOne({ _id: moved._id }, { $set: { organizationId: b.orgId } });

    const counts = await purge.deleteOrgIntegrations(a.orgId);
    assert.deepEqual(await publishOf({ workspaceId: a.ws._id }), PUB_NONE);
    assert.deepEqual(await publishOf({ workspaceId: moved._id }), PUB_ONE, 'a moved workspace keeps its connections');
    assert.deepEqual(await publishOf({ organizationId: b.orgId }), PUB_ONE);
    assert.deepEqual(await publishOf({ organizationId: a.orgId, workspaceId: { $ne: moved._id } }), PUB_NONE, 'orphans of the org go');
    assert.equal(counts.publishConnections, 2);
    assert.equal(counts.errors, undefined);
  });

  test('erasure (deletionService) removes them on both paths', async () => {
    const t = await seedTenant('puberase');
    await seedPublishRows(t.orgId, t.ws);
    const c1 = await require('../src/services/deletionService').deleteWorkspaceData(t.ws._id);
    assert.equal(c1.publishConnections, 1);
    assert.deepEqual(await publishOf({ workspaceId: t.ws._id }), PUB_NONE);

    const u = await seedTenant('puberase2');
    await seedPublishRows(u.orgId, u.ws);
    const c2 = await require('../src/services/deletionService').deleteOrgData(u.orgId);
    assert.equal(c2.publishConnections, 1);
    assert.equal(c2.publishRecords, 1);
    assert.deepEqual(await publishOf({ organizationId: u.orgId }), PUB_NONE);
  });
});
