/**
 * Publish x white-label (code review of the main merge, 2026-12-11):
 *  - a client-billing lock blocks only the client role (D27): the agency owner
 *    can finish a Publish sign-in on a client-locked workspace;
 *  - a downgrade lock still blocks everyone;
 *  - a session pinned to an agency's domain never acts in another org (D11);
 *  - connection-broken notices ignore grants written by another org (MEM-10).
 */
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const FeatureFlag = require('../src/models/FeatureFlag');
const connectionService = require('../src/services/publish/connectionService');
const healthService = require('../src/services/publish/healthService');

const { ObjectId } = mongoose.Types;
let n = 9100;

before(connect);
after(disconnect);
beforeEach(async () => {
  await clear();
  await FeatureFlag.collection.insertOne({ key: 'publish', displayName: 'Publish', enabled: true, implemented: true });
  // The seeded permission grid (configPermissions): owner and admin manage Publish.
  await mongoose.connection.collection('permissions').insertMany([
    { role: 'owner', resource: 'publish', action: 'manage', allowed: true },
    { role: 'admin', resource: 'publish', action: 'manage', allowed: true },
  ]);
});

async function seed(tag) {
  const i = n++;
  const ownerId = new ObjectId();
  await User.create({ _id: ownerId, userId: i, email: `${tag}-${i}@wl.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${i}`, ownerId });
  const ws = await Workspace.create({ workspaceNumber: i, userId: ownerId, organizationId: org._id, name: `WS ${tag}` });
  return { ownerId, org, ws };
}

const payloadOf = (ws) => ({ workspaceNumber: ws.workspaceNumber, orgId: String(ws.organizationId) });
const refused = (err) => err && err.status === 403;

describe('Publish sign-in re-check (assertCanStillManage)', () => {
  test('the agency owner finishes a sign-in on a client-billing-locked workspace (D27)', async () => {
    const t = await seed('cl');
    await Workspace.updateOne({ _id: t.ws._id }, { $set: { clientLocked: true } });
    const ws = await connectionService._assertCanStillManage(payloadOf(t.ws), { userId: t.ownerId });
    assert.equal(String(ws._id), String(t.ws._id));
  });

  test('a downgrade lock still refuses everyone', async () => {
    const t = await seed('dl');
    await Workspace.updateOne({ _id: t.ws._id }, { $set: { locked: true } });
    await assert.rejects(connectionService._assertCanStillManage(payloadOf(t.ws), { userId: t.ownerId }), refused);
  });

  test('a session pinned to another org is refused, even for the owner (D11)', async () => {
    const t = await seed('pin');
    const other = new ObjectId();
    await assert.rejects(
      connectionService._assertCanStillManage(payloadOf(t.ws), { userId: t.ownerId, tenantOrgId: String(other) }),
      refused,
    );
    const ws = await connectionService._assertCanStillManage(payloadOf(t.ws), { userId: t.ownerId, tenantOrgId: String(t.org._id) });
    assert.equal(String(ws._id), String(t.ws._id), 'pinned to the right org: allowed');
  });
});

describe('connection-broken recipients (workspaceManagerIds)', () => {
  test('a stale grant written by the previous org gives no role (MEM-10)', async () => {
    const t = await seed('rcp');
    const memberId = new ObjectId();
    await User.create({ _id: memberId, userId: n++, email: `m-${memberId}@wl.test`, password: 'x', status: 'active', tokenVersion: 0 });
    await OrgMember.collection.insertOne({
      organizationId: t.org._id, ownerId: t.ownerId, userId: memberId, email: 'm@wl.test', role: 'viewer', status: 'active', accessScope: 'assigned',
    });
    // A grant left behind by the workspace's previous org.
    await WorkspaceMember.collection.insertOne({
      workspaceId: t.ws._id, organizationId: new ObjectId(), userId: memberId, email: 'm@wl.test', role: 'admin', status: 'active',
    });
    let ids = (await healthService.workspaceManagerIds(t.ws)).map(String);
    assert.ok(ids.includes(String(t.ownerId)), 'the owner hears about it');
    assert.ok(!ids.includes(String(memberId)), 'the stale grant does not count');

    await WorkspaceMember.collection.updateOne({ userId: memberId }, { $set: { organizationId: t.org._id } });
    ids = (await healthService.workspaceManagerIds(t.ws)).map(String);
    assert.ok(ids.includes(String(memberId)), 'the same grant from the current org counts');
  });
});

describe('queued and scheduled jobs stop when the workspace or org is halted', () => {
  const publishService = require('../src/services/publish/publishService');
  const check = (id) => publishService._assertWorkspaceMayPublish(id);
  const stopped = (err) => err && err.status === 403 && err.retryable === false;

  test('an active workspace in an active or winding-down org publishes', async () => {
    const t = await seed('ok');
    await check(t.ws._id);
    await Organization.updateOne({ _id: t.org._id }, { $set: { lifecycleStatus: 'winding_down' } });
    await check(t.ws._id);
  });

  test('a client-billing lock does not stop the agency\'s jobs (D27)', async () => {
    const t = await seed('cljob');
    await Workspace.updateOne({ _id: t.ws._id }, { $set: { clientLocked: true } });
    await check(t.ws._id);
  });

  test('a downgrade-locked workspace stops, never retried', async () => {
    const t = await seed('lockjob');
    await Workspace.updateOne({ _id: t.ws._id }, { $set: { locked: true } });
    await assert.rejects(check(t.ws._id), stopped);
  });

  for (const status of ['suspending', 'suspended', 'purging']) {
    test(`an org that is ${status} stops its jobs`, async () => {
      const t = await seed(`org-${status}`);
      await Organization.updateOne({ _id: t.org._id }, { $set: { lifecycleStatus: status } });
      await assert.rejects(check(t.ws._id), stopped);
    });
  }

  test('runJob calls the check before any remote write', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/services/publish/publishService.js'), 'utf8');
    const body = src.slice(src.indexOf('async function runJob('), src.indexOf('// ─── the live write-back'));
    assert.ok(body.indexOf('assertWorkspaceMayPublish(') > 0 && body.indexOf('assertWorkspaceMayPublish(') < body.indexOf('adapterContext('));
  });
});
