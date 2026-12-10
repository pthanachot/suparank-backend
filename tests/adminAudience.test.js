/**
 * wl-fix D30 / RBR-10: platform bulk email audience excludes white-label
 * clients unless included; BRD-17: PUT /api/admin/brand-configs/platform is
 * reachable. In-memory Mongo for the audience rule.
 *   node --test tests/adminAudience.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const brandService = require('../src/services/brandService');
const platformAudience = require('../src/services/platformAudience');
const { subscribersAudience, bulkSendAudience } = require('../src/middleware/bulkEmailAudience');

const { ObjectId } = mongoose.Types;

let ent;
const orig = {};
before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  orig.ent = brandService.isWhiteLabelEntitled;
  brandService.isWhiteLabelEntitled = async (id) => ent.has(String(id));
});
afterEach(() => { brandService.isWhiteLabelEntitled = orig.ent; });

let n = 0;
async function user(email) {
  n++;
  return User.create({ _id: new ObjectId(), userId: 300 + n, email, password: 'x', status: 'active', tokenVersion: 0 });
}
async function org(ownerId, name) {
  n++;
  return Organization.create({ name, slug: `s-${n}`, ownerId, isPersonal: false });
}

async function seed() {
  const agencyOwner = await user('owner@agency.test');
  const agency = await org(agencyOwner._id, 'Agency');
  const plainOwner = await user('owner@plain.test');
  const plain = await org(plainOwner._id, 'Plain');
  ent = new Set([String(agency._id)]);

  const client = await user('client@x.test'); // client of the WL agency only
  await OrgMember.collection.insertOne({ organizationId: agency._id, ownerId: agencyOwner._id, userId: client._id, role: 'viewer', accessScope: 'assigned', status: 'active' });
  const legacyClient = await user('legacy@x.test'); // workspace grant only
  await WorkspaceMember.collection.insertOne({ organizationId: agency._id, workspaceId: new ObjectId(), userId: legacyClient._id, email: 'legacy@x.test', role: 'client' });
  const staff = await user('staff@x.test'); // agency staff: kept
  await OrgMember.collection.insertOne({ organizationId: agency._id, ownerId: agencyOwner._id, userId: staff._id, role: 'editor', accessScope: 'all', status: 'active' });
  const both = await user('both@x.test'); // client of WL + client of a non-WL org: kept
  await OrgMember.collection.insertMany([
    { organizationId: agency._id, ownerId: agencyOwner._id, userId: both._id, role: 'client', accessScope: 'assigned', status: 'active' },
    { organizationId: plain._id, ownerId: plainOwner._id, userId: both._id, role: 'client', accessScope: 'assigned', status: 'active' },
  ]);
  const clientOwner = await user('ownsone@x.test'); // a WL client who also owns an org: direct customer
  await org(clientOwner._id, 'Own');
  await OrgMember.collection.insertOne({ organizationId: agency._id, ownerId: agencyOwner._id, userId: clientOwner._id, role: 'client', accessScope: 'assigned', status: 'active' });
  await user('solo@x.test'); // no membership at all: kept
}

const ALL = ['owner@agency.test', 'owner@plain.test', 'client@x.test', 'legacy@x.test', 'staff@x.test', 'both@x.test', 'ownsone@x.test', 'solo@x.test', 'typed@outside.test'];

describe('platformAudience.filterEmails', () => {
  it('excludes only users whose every membership is a client seat in an entitled org', async () => {
    await seed();
    const { kept, excluded } = await platformAudience.filterEmails(ALL);
    assert.deepEqual(excluded.sort(), ['client@x.test', 'legacy@x.test']);
    assert.equal(kept.length, ALL.length - 2);
  });

  it('a client of a non-entitled org is kept', async () => {
    await seed();
    ent = new Set();
    const { excluded } = await platformAudience.filterEmails(ALL);
    assert.deepEqual(excluded, []);
  });
});

describe('R2-9: audience rule scales linearly', () => {
  it('5,000 members with an org row and a grant each are matched fast and correctly', async () => {
    const N = 5000;
    const agency = new ObjectId();
    const users = Array.from({ length: N }, () => ({ _id: new ObjectId() }));
    // Every user: an assigned viewer row plus a grant in the same org. The
    // last user has only a legacy client grant in another org.
    const legacyOrg = new ObjectId();
    const orgRows = users.slice(0, N - 1).map((u) => ({ userId: u._id, organizationId: agency, role: 'viewer', accessScope: 'assigned' }));
    const wsRows = users.slice(0, N - 1).map((u) => ({ userId: u._id, organizationId: agency, role: 'editor' }));
    wsRows.push({ userId: users[N - 1]._id, organizationId: legacyOrg, role: 'client' });
    const q = (rows) => () => ({ select: () => ({ lean: async () => rows }) });
    const real = { o: Organization.find, m: OrgMember.find, w: WorkspaceMember.find };
    Organization.find = q([]); OrgMember.find = q(orgRows); WorkspaceMember.find = q(wsRows);
    try {
      const started = Date.now();
      const out = await platformAudience.whiteLabelClientIds(users, { isEntitled: async () => true });
      const elapsed = Date.now() - started;
      // The org row decides (assigned viewer = client seat), so the editor
      // grant never makes them staff. The legacy grant counts on its own.
      assert.equal(out.size, N);
      // Rows x rows took seconds here. A Set lookup takes a few ms.
      assert.ok(elapsed < 1000, `took ${elapsed} ms`);
    } finally {
      Organization.find = real.o; OrgMember.find = real.m; WorkspaceMember.find = real.w;
    }
  });
});

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

describe('bulk email middleware', () => {
  it('send: recomputes recipients server side and reports the excluded count', async () => {
    await seed();
    const req = { body: { recipients: ['client@x.test', 'staff@x.test'] } };
    const res = mockRes();
    let nexted = false;
    await bulkSendAudience(req, res, () => { nexted = true; });
    assert.equal(nexted, true);
    assert.deepEqual(req.body.recipients, ['staff@x.test']);
    res.json({ summary: { queued: 1 } });
    assert.equal(res.body.summary.excludedWhiteLabelClients, 1);
  });

  it('send: an explicit include keeps everyone, an all-client list is refused', async () => {
    await seed();
    const req = { body: { recipients: ['client@x.test'], includeWhiteLabelClients: true } };
    let nexted = false;
    await bulkSendAudience(req, mockRes(), () => { nexted = true; });
    assert.equal(nexted, true);
    assert.deepEqual(req.body.recipients, ['client@x.test']);

    const res = mockRes();
    await bulkSendAudience({ body: { recipients: ['client@x.test'] } }, res, () => assert.fail('must not send'));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'AUDIENCE_EMPTY');
  });

  it('send: fails closed when the audience cannot be checked', async () => {
    const realFilter = platformAudience.filterEmails;
    platformAudience.filterEmails = async () => { throw new Error('db down'); };
    try {
      const res = mockRes();
      await bulkSendAudience({ body: { recipients: ['a@b.test'] } }, res, () => assert.fail('must not send'));
      assert.equal(res.statusCode, 503);
    } finally {
      platformAudience.filterEmails = realFilter;
    }
  });

  it('subscribers: the list drops white-label clients and says how many', async () => {
    await seed();
    const res = mockRes();
    subscribersAudience({ query: {} }, res, () => {});
    res.json({ subscribers: ALL.slice(0, 8).map((email) => ({ email, name: '' })), total: 8 });
    for (let i = 0; i < 50 && !res.body?.excludedWhiteLabelClients; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(res.body.excludedWhiteLabelClients, 2);
    assert.equal(res.body.total, 6);
    assert.ok(!res.body.subscribers.some((s) => s.email === 'client@x.test'));
  });
});

describe('BRD-17: admin platform brand route', () => {
  it('PUT /brand-configs/platform is registered before the :orgId route and passes the platform scope', async () => {
    const router = require('../src/routes/adminRoutes');
    const paths = router.stack.filter((l) => l.route && l.route.methods.put).map((l) => l.route.path);
    const iPlatform = paths.indexOf('/brand-configs/platform');
    const iParam = paths.indexOf('/brand-configs/:orgId');
    assert.ok(iPlatform >= 0 && iPlatform < iParam);

    const brandController = require('../src/controllers/brandController');
    const realUpdate = brandController.adminUpdateBrandConfig;
    let seen = null;
    brandController.adminUpdateBrandConfig = async (req) => { seen = req.params.orgId; };
    try {
      const layer = router.stack.find((l) => l.route && l.route.path === '/brand-configs/platform');
      const handlers = layer.route.stack.map((s) => s.handle);
      await handlers[handlers.length - 1]({ params: {} }, mockRes());
      assert.equal(seen, 'platform');
    } finally {
      brandController.adminUpdateBrandConfig = realUpdate;
    }
  });
});
