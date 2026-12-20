/**
 * wl-fix lane BE-TEN, database half (in-memory Mongo, real queries).
 *
 *  I2/D1/D2  GET /api/workspaces lists exactly what the detail check admits:
 *            no creator-only org workspaces, no owner-member leaks, no locked
 *            memberships, no legacy members[] grants.
 *  D1/WSP-10 a move by a manager of both orgs re-homes report and sitemap
 *            rows, drops the old org's grants and invite references and
 *            promotes a new default in the source org.
 *  D21       delete runs the teardown and clears every user's active pointer.
 *  D2        scripts/migrateLegacyWorkspaceMembers.js (dry run, --apply).
 *  D3        scripts/migrateOrglessWorkspaces.js (adopt, else leave org-less, R1-7).
 *  R1-4      a user on several workspaces of one org keeps every grant.
 *  LIFE-4    a move keeps the grants of target-org members; scripts/
 *            migrateMovedWorkspaceRows.js repairs rows left on the old org.
 *
 * Run: node --test tests/wlTenancyDb.test.js
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Invite = require('../src/models/Invite');
const User = require('../src/models/User');
const ReportShare = require('../src/models/ReportShare');
const Sitemap = require('../src/models/Sitemap');
const workspaceController = require('../src/controllers/workspaceController');
const orgTeardown = require('../src/services/orgTeardown');
const clientBilling = require('../src/services/clientBilling');
const { migrateLegacyWorkspaceMembers } = require('../src/scripts/migrateLegacyWorkspaceMembers');
const { migrateOrglessWorkspaces } = require('../src/scripts/migrateOrglessWorkspaces');
const { migrateMovedWorkspaceRows } = require('../src/scripts/migrateMovedWorkspaceRows');
const ReportSchedule = require('../src/models/ReportSchedule');
const ClientSubscription = require('../src/models/ClientSubscription');

const { ObjectId } = mongoose.Types;

before(async () => { await connect(); }, { timeout: 300000 });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); });

const restores = [];
function stub(obj, key, val) {
  const prev = obj[key];
  obj[key] = val;
  restores.push(() => { obj[key] = prev; });
}
afterEach(() => { while (restores.length) restores.pop()(); });

function res() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

let n = 0;
async function user(tag) {
  n++;
  return User.create({ userId: 9000 + n, email: `${tag}${n}@x.test`, password: 'x', status: 'active', tokenVersion: 0, profile: { name: tag } });
}
async function org(ownerId, tag, extra = {}) {
  n++;
  return Organization.create({ name: `${tag} ${n}`, slug: `${tag}-${n}`, ownerId, ...extra });
}
async function ws(orgId, userId, name, extra = {}) {
  n++;
  return Workspace.create({ workspaceNumber: 100000 + n, userId, organizationId: orgId, name, ...extra });
}
async function member(o, u, role, accessScope = 'all', extra = {}) {
  return OrgMember.create({ organizationId: o._id, ownerId: o.ownerId, userId: u._id, email: u.email, role, accessScope, status: 'active', ...extra });
}
async function list(u) {
  const r = res();
  await workspaceController.listWorkspaces({ user: { userId: u._id } }, r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  return r.body.workspaces.map((w) => [w.name, w.role]).sort();
}

describe('listWorkspaces: list = detail (I2, D1, D2)', () => {
  test('a removed admin no longer lists the workspaces they created', async () => {
    const o = await user('owner');
    const m = await user('admin');
    const agency = await org(o._id, 'agency');
    await ws(agency._id, m._id, 'Acme');
    const mem = await member(agency, m, 'admin');
    assert.deepEqual(await list(m), [['Acme', 'admin']]);
    await mem.deleteOne();
    assert.deepEqual(await list(m), []);
  });

  test("an 'all' member does not list the owner's workspaces in other orgs", async () => {
    const o = await user('owner');
    const s = await user('staff');
    const partnerOwner = await user('partner');
    const agency = await org(o._id, 'agency');
    const partner = await org(partnerOwner._id, 'partner');
    await member(agency, s, 'editor');
    await member(partner, o, 'admin');
    await ws(agency._id, o._id, 'Agency WS');
    await ws(partner._id, o._id, 'Globex pitch'); // created by the agency owner inside the partner org
    assert.deepEqual(await list(s), [['Agency WS', 'editor']]);
  });

  test('a seat-locked member lists nothing; a legacy members[] entry lists nothing', async () => {
    const o = await user('owner');
    const s = await user('locked');
    const x = await user('planted');
    const agency = await org(o._id, 'agency');
    await member(agency, s, 'editor', 'all', { locked: true });
    await ws(agency._id, o._id, 'Client', { members: [{ userId: x._id, email: x.email }] });
    assert.deepEqual(await list(s), []);
    assert.deepEqual(await list(x), []);
  });

  test("an 'assigned' member lists exactly their granted workspaces, with the grant role", async () => {
    const o = await user('owner');
    const c = await user('client');
    const agency = await org(o._id, 'agency');
    const w1 = await ws(agency._id, o._id, 'W1');
    await ws(agency._id, o._id, 'W2');
    await member(agency, c, 'viewer', 'assigned');
    await WorkspaceMember.create({ workspaceId: w1._id, organizationId: agency._id, userId: c._id, email: c.email, role: 'client' });
    assert.deepEqual(await list(c), [['W1', 'client']]);
  });
});

describe('moveWorkspace re-homes side records (D1, WSP-10, MEM-10)', () => {
  test('owner of both orgs: grants and invite refs of the old org go, reports and sitemaps follow, a new default is promoted', async () => {
    const o = await user('owner');
    const c = await user('client');
    const a = await org(o._id, 'source');
    const b = await org(o._id, 'target');
    const moving = await ws(a._id, o._id, 'Moving', { isDefault: true });
    const staying = await ws(a._id, o._id, 'Staying');
    await member(a, c, 'viewer', 'assigned');
    await WorkspaceMember.create({ workspaceId: moving._id, organizationId: a._id, userId: c._id, email: c.email, role: 'client' });
    // LIFE-4: someone assigned in BOTH orgs keeps their grant (re-homed).
    const both = await user('both');
    await member(a, both, 'viewer', 'assigned');
    await member(b, both, 'viewer', 'assigned');
    await WorkspaceMember.create({ workspaceId: moving._id, organizationId: a._id, userId: both._id, email: both.email, role: 'editor' });
    await Invite.create({ email: 'new@x.test', organizationId: a._id, role: 'client', accessScope: 'assigned', workspaceIds: [moving._id, staying._id], tokenHash: `h${n}`, invitedBy: o._id, expiresAt: new Date(Date.now() + 86400000) });
    await ReportShare.collection.insertOne({ workspaceId: moving._id, organizationId: a._id, tokenHash: 'share-1', expiresAt: new Date(Date.now() + 86400000) });
    await Sitemap.collection.insertOne({ workspaceId: moving._id, organizationId: a._id, url: 'https://acme.example/sitemap.xml' });
    const canceled = [];
    stub(clientBilling, 'cancelForWorkspace', async (id) => { canceled.push(String(id)); return { canceled: false }; });

    const r = res();
    await workspaceController.moveWorkspace({ params: { workspaceId: String(moving._id) }, body: { targetOrgId: String(b._id) }, user: { userId: o._id, email: o.email } }, r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepEqual(canceled, [String(moving._id)]);

    const moved = await Workspace.findById(moving._id).lean();
    assert.equal(String(moved.organizationId), String(b._id));
    assert.equal(moved.isDefault, false);
    assert.equal((await Workspace.findById(staying._id).lean()).isDefault, true, 'the source org gets a new default');
    assert.equal(await WorkspaceMember.countDocuments({ workspaceId: moving._id, organizationId: a._id }), 0, 'old-org grants are gone');
    assert.equal(await WorkspaceMember.countDocuments({ workspaceId: moving._id, userId: c._id }), 0, 'a source-only member loses the grant');
    const kept = await WorkspaceMember.findOne({ workspaceId: moving._id, userId: both._id }).lean();
    assert.equal(String(kept.organizationId), String(b._id), 'a target-org member keeps the grant, re-homed');
    const inv = await Invite.findOne({ organizationId: a._id }).lean();
    assert.deepEqual(inv.workspaceIds.map(String), [String(staying._id)]);
    assert.equal(String((await ReportShare.collection.findOne({ workspaceId: moving._id })).organizationId), String(b._id));
    assert.equal(String((await Sitemap.collection.findOne({ workspaceId: moving._id })).organizationId), String(b._id));
  });

  test('a former owner who created the workspace cannot move it after a transfer', async () => {
    const seller = await user('seller');
    const buyer = await user('buyer');
    const a = await org(buyer._id, 'sold'); // ownership already transferred to buyer
    const p = await org(seller._id, 'sellers-new');
    const w = await ws(a._id, seller._id, 'Created by seller');
    const r = res();
    await workspaceController.moveWorkspace({ params: { workspaceId: String(w._id) }, body: { targetOrgId: String(p._id) }, user: { userId: seller._id } }, r);
    assert.equal(r.statusCode, 404);
    assert.equal(String((await Workspace.findById(w._id).lean()).organizationId), String(a._id));
  });
});

describe('deleteWorkspace (D21)', () => {
  test('teardown runs and every user pointing at the workspace is cleared', async () => {
    const o = await user('owner');
    const s = await user('staff');
    const a = await org(o._id, 'agency');
    await member(a, s, 'editor');
    const w = await ws(a._id, o._id, 'Gone');
    await ws(a._id, o._id, 'Kept');
    await User.updateMany({ _id: { $in: [o._id, s._id] } }, { $set: { activeWorkspaceId: w._id } });
    const torn = [];
    stub(orgTeardown, 'teardownWorkspace', async (id) => { torn.push(String(id)); return { ok: true, steps: [] }; });
    const r = res();
    await workspaceController.deleteWorkspace({ params: { workspaceId: String(w._id) }, user: { userId: o._id } }, r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepEqual(torn, [String(w._id)]);
    assert.equal(await Workspace.countDocuments({ _id: w._id }), 0);
    assert.equal((await User.findById(s._id).lean()).activeWorkspaceId, null);
  });
});

describe('scripts/migrateLegacyWorkspaceMembers.js (D2)', () => {
  test('dry run reports and writes nothing; --apply converts, skips members and empties arrays', async () => {
    const o = await user('owner');
    const planted = await user('planted');
    const existing = await user('existing');
    const a = await org(o._id, 'agency');
    await member(a, existing, 'editor');
    const w = await ws(a._id, o._id, 'Client', {
      members: [
        { userId: planted._id, email: planted.email },
        { userId: existing._id, email: existing.email },
        { userId: o._id, email: o.email },
      ],
    });
    const orgless = await ws(null, o._id, 'Legacy', { members: [{ userId: planted._id, email: planted.email }] });
    const lines = [];

    const dry = await migrateLegacyWorkspaceMembers({ log: (l) => lines.push(l) });
    assert.equal(dry.counts.converted, 1);
    assert.equal(dry.counts.alreadyMember, 1);
    assert.equal(dry.counts.owner, 1);
    assert.equal(dry.counts.dropped, 1);
    assert.equal(await WorkspaceMember.countDocuments({}), 0, 'dry run writes nothing');
    assert.equal((await Workspace.findById(w._id).lean()).members.length, 3);
    assert.ok(lines.some((l) => l.includes(planted.email) && l.includes('convert')));

    const applied = await migrateLegacyWorkspaceMembers({ apply: true, log: () => {} });
    assert.equal(applied.counts.cleared, 2);
    const om = await OrgMember.findOne({ organizationId: a._id, userId: planted._id }).lean();
    assert.equal(om.accessScope, 'assigned');
    assert.equal(om.role, 'editor');
    const grant = await WorkspaceMember.findOne({ workspaceId: w._id, userId: planted._id }).lean();
    assert.equal(grant.role, 'editor');
    assert.equal((await Workspace.findById(w._id).lean()).members.length, 0);
    assert.equal((await Workspace.findById(orgless._id).lean()).members.length, 0);

    const again = await migrateLegacyWorkspaceMembers({ apply: true, log: () => {} });
    assert.equal(again.counts.entries, 0, 'idempotent');
  });
});

describe('scripts/migrateLegacyWorkspaceMembers.js: one user on several workspaces of one org (R1-4)', () => {
  test('every workspace keeps its grant; the dry run reports the same', async () => {
    const o = await user('owner');
    const e = await user('editor');
    const a = await org(o._id, 'agency');
    const w1 = await ws(a._id, o._id, 'Client one', { members: [{ userId: e._id, email: e.email }] });
    const w2 = await ws(a._id, o._id, 'Client two', { members: [{ userId: e._id, email: e.email }, { userId: e._id, email: e.email }] });

    const dry = await migrateLegacyWorkspaceMembers({ log: () => {} });
    assert.deepEqual(dry.entries.map((r) => r.action), ['convert:assigned editor', 'convert:grant', 'skip:duplicate entry']);
    assert.equal(dry.counts.converted, 1);
    assert.equal(dry.counts.granted, 1);
    assert.equal(dry.counts.alreadyMember, 0);

    const applied = await migrateLegacyWorkspaceMembers({ apply: true, log: () => {} });
    assert.deepEqual(applied.entries.map((r) => r.action), dry.entries.map((r) => r.action), 'apply does what the dry run said');
    assert.equal(await OrgMember.countDocuments({ organizationId: a._id, userId: e._id }), 1);
    const grants = await WorkspaceMember.find({ userId: e._id }).lean();
    assert.deepEqual(grants.map((g) => String(g.workspaceId)).sort(), [String(w1._id), String(w2._id)].sort());
    assert.equal((await Workspace.findById(w2._id).lean()).members.length, 0);
  });

  test('a membership that existed before the run is still skipped', async () => {
    const o = await user('owner');
    const e = await user('existing');
    const a = await org(o._id, 'agency');
    await member(a, e, 'editor', 'assigned');
    await ws(a._id, o._id, 'Client one', { members: [{ userId: e._id, email: e.email }] });
    await ws(a._id, o._id, 'Client two', { members: [{ userId: e._id, email: e.email }] });
    const applied = await migrateLegacyWorkspaceMembers({ apply: true, log: () => {} });
    assert.equal(applied.counts.alreadyMember, 2);
    assert.equal(await WorkspaceMember.countDocuments({ userId: e._id }), 0);
  });
});

describe('scripts/migrateMovedWorkspaceRows.js (LIFE-4)', () => {
  test('dry run reports; --apply re-homes stale rows and grants, reports live client subs, is idempotent', async () => {
    const o = await user('owner');
    const kept = await user('kept');
    const gone = await user('gone');
    const a = await org(o._id, 'old');
    const b = await org(o._id, 'new');
    const moved = await ws(b._id, o._id, 'Moved earlier'); // already in B, rows still say A
    const home = await ws(a._id, o._id, 'Stayed');
    await member(b, kept, 'viewer', 'assigned');
    await WorkspaceMember.create({ workspaceId: moved._id, organizationId: a._id, userId: kept._id, email: kept.email, role: 'client' });
    await WorkspaceMember.create({ workspaceId: moved._id, organizationId: a._id, userId: gone._id, email: gone.email, role: 'client' });
    await ReportShare.collection.insertOne({ workspaceId: moved._id, organizationId: a._id, tokenHash: 'stale-1', expiresAt: new Date(Date.now() + 86400000) });
    await ReportShare.collection.insertOne({ workspaceId: home._id, organizationId: a._id, tokenHash: 'fine-1', expiresAt: new Date(Date.now() + 86400000) });
    await ReportSchedule.collection.insertOne({ workspaceId: moved._id, organizationId: a._id });
    await Sitemap.collection.insertOne({ workspaceId: moved._id, organizationId: a._id, url: 'https://moved.example/sitemap.xml' });
    await Sitemap.collection.insertOne({ workspaceId: new ObjectId(), organizationId: a._id, url: 'https://deleted-ws.example/sitemap.xml' });
    await ClientSubscription.collection.insertOne({ workspaceId: moved._id, organizationId: a._id, status: 'active', stripeSubscriptionId: 'sub_live' });
    await ClientSubscription.collection.insertOne({ workspaceId: moved._id, organizationId: a._id, status: 'detached', stripeSubscriptionId: 'sub_old' });

    const dry = await migrateMovedWorkspaceRows({ log: () => {} });
    assert.equal(dry.counts.rehomed, 3);
    assert.equal(dry.counts.grantsRehomed, 1);
    assert.equal(dry.counts.grantsRemoved, 1);
    assert.equal(dry.counts.clientSubs, 1, 'only the live sub is reported');
    assert.equal(String((await ReportShare.collection.findOne({ tokenHash: 'stale-1' })).organizationId), String(a._id), 'dry run writes nothing');
    assert.equal(await WorkspaceMember.countDocuments({ workspaceId: moved._id }), 2);

    await migrateMovedWorkspaceRows({ apply: true, log: () => {} });
    assert.equal(String((await ReportShare.collection.findOne({ tokenHash: 'stale-1' })).organizationId), String(b._id));
    assert.equal(String((await ReportShare.collection.findOne({ tokenHash: 'fine-1' })).organizationId), String(a._id), 'rows of a workspace still in A stay');
    assert.equal(String((await ReportSchedule.collection.findOne({ workspaceId: moved._id })).organizationId), String(b._id));
    assert.equal(String((await Sitemap.collection.findOne({ workspaceId: moved._id })).organizationId), String(b._id));
    assert.equal(String((await Sitemap.collection.findOne({ url: 'https://deleted-ws.example/sitemap.xml' })).organizationId), String(a._id), 'rows of a deleted workspace are left alone');
    const grants = await WorkspaceMember.find({ workspaceId: moved._id }).lean();
    assert.deepEqual(grants.map((g) => [String(g.userId), String(g.organizationId)]), [[String(kept._id), String(b._id)]]);
    assert.equal(String((await ClientSubscription.collection.findOne({ stripeSubscriptionId: 'sub_live' })).organizationId), String(a._id), 'client subs are never re-homed');

    const again = await migrateMovedWorkspaceRows({ apply: true, log: () => {} });
    assert.deepEqual([again.counts.rehomed, again.counts.grantsRehomed, again.counts.grantsRemoved], [0, 0, 0], 'idempotent');
  });
});

describe('scripts/migrateMovedWorkspaceRows.js keeps BE-11 images (I-BE flag)', () => {
  const assetSvc = require('../src/services/reportAssetService');
  const ReportAssetModel = require('../src/models/ReportAsset');
  const realUsed = assetSvc.usedByFormerOrgs;
  const setup = async () => {
    const o = await user('owner-be11');
    const a = await org(o._id, 'old-be11');
    const b = await org(o._id, 'new-be11');
    const moved = await ws(b._id, o._id, 'Moved BE-11');
    await ReportAssetModel.collection.insertOne({ workspaceId: moved._id, organizationId: a._id, assetId: 'keep-me', kind: 'upload' });
    await ReportAssetModel.collection.insertOne({ workspaceId: moved._id, organizationId: a._id, assetId: 'move-me', kind: 'upload' });
    return { a, b };
  };
  const orgOf = async (assetId) => String((await ReportAssetModel.collection.findOne({ assetId })).organizationId);

  test('--apply leaves the images the former org still uses on that org, moves the rest', async (t) => {
    const { a, b } = await setup();
    assetSvc.usedByFormerOrgs = async (rows) => new Map(rows.filter((r) => r.assetId === 'keep-me').map((r) => [r.assetId, String(r.organizationId)]));
    t.after(() => { assetSvc.usedByFormerOrgs = realUsed; });
    const out = await migrateMovedWorkspaceRows({ apply: true, log: () => {} });
    assert.equal(await orgOf('keep-me'), String(a._id), 'BE-11 protection kept');
    assert.equal(await orgOf('move-me'), String(b._id));
    assert.equal(out.counts.assetsKept, 1);
  });

  test('a failed former-org check moves none of that workspace\'s images', async (t) => {
    const { a } = await setup();
    assetSvc.usedByFormerOrgs = async () => {
      throw new Error('db down');
    };
    t.after(() => { assetSvc.usedByFormerOrgs = realUsed; });
    await migrateMovedWorkspaceRows({ apply: true, log: () => {} });
    assert.equal(await orgOf('keep-me'), String(a._id));
    assert.equal(await orgOf('move-me'), String(a._id));
  });
});

describe('scripts/migrateOrglessWorkspaces.js (D3)', () => {
  test('adopts into the creator\'s own org, leaves it org-less and unlocked when the creator owns none (R1-7)', async () => {
    const o = await user('owner');
    const invited = await user('invited');
    const home = await org(o._id, 'home', { isPersonal: true });
    const w1 = await ws(null, o._id, 'Orphan');
    const w2 = await ws(null, invited._id, 'Invitee made');

    const dry = await migrateOrglessWorkspaces({ log: () => {} });
    assert.deepEqual([dry.counts.adopted, dry.counts.left], [1, 1]);
    assert.equal((await Workspace.findById(w1._id).lean()).organizationId, null, 'dry run writes nothing');

    await migrateOrglessWorkspaces({ apply: true, log: () => {} });
    assert.equal(String((await Workspace.findById(w1._id).lean()).organizationId), String(home._id));
    const left = await Workspace.findById(w2._id).lean();
    assert.equal(left.organizationId, null);
    assert.notEqual(left.locked, true, 'not locked: a later org adopts it usable');
  });
});

assert.ok(ObjectId);
