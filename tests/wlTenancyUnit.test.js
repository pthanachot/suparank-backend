/**
 * wl-fix lane BE-TEN, unit half (no database, model statics stubbed).
 *
 *  D1   workspace authority comes from the org, never the creator.
 *  D2   the retired members[] array grants nothing.
 *  D3   credit, quota and feature gates fail closed without an org.
 *  D11  a tenant-pinned session reaches only the tenant org.
 *  D13  invited accounts are never self-healed into a platform org.
 *  D20  org delete runs the org teardown; personal-org copy.
 *  D22  platform announcements reach only the eligible audience.
 *  D27  the client-billing lock blocks the client role only.
 *  CRT-1 scheduled mail goes to the org owner, never the creator.
 *  ORG-13 non-owners get a trimmed org document.
 *
 * Run: node --test tests/wlTenancyUnit.test.js
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Workspace = require('../src/models/Workspace');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const FeatureFlag = require('../src/models/FeatureFlag');
const User = require('../src/models/User');
const AuditLog = require('../src/models/AuditLog');
const permissions = require('../src/middleware/permissions');
const { requireCredits } = require('../src/middleware/creditGate');
const { requireQuota } = require('../src/middleware/tierEnforcement');
const workspaceController = require('../src/controllers/workspaceController');
const organizationController = require('../src/controllers/organizationController');
const notificationController = require('../src/controllers/notificationController');
const orgBootstrap = require('../src/services/orgBootstrapService');
const orgTeardown = require('../src/services/orgTeardown');
const clientBilling = require('../src/services/clientBilling');
const orgLock = require('../src/services/orgLock');
const tierService = require('../src/services/tierService');
const gscPurge = require('../src/services/gscPurge');
const auditService = require('../src/services/auditService');
const brandService = require('../src/services/brandService');
const creditService = require('../src/services/creditService');
const workspaceRecipients = require('../src/services/workspaceRecipients');

const { ObjectId } = mongoose.Types;

// ─── stub helpers ────────────────────────────────────────────────
const restores = [];
function stub(obj, key, val) {
  const had = Object.prototype.hasOwnProperty.call(obj, key);
  const prev = obj[key];
  obj[key] = val;
  restores.push(() => { if (had) obj[key] = prev; else delete obj[key]; });
}
afterEach(() => {
  while (restores.length) restores.pop()();
  permissions.clearPermissionCache();
});

/** Chainable, awaitable query stub. */
function q(val) {
  const c = {
    select: () => c, sort: () => c, limit: () => c, session: () => c,
    lean: async () => val,
    then: (res, rej) => Promise.resolve(val).then(res, rej),
  };
  return c;
}
function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

const owner = new ObjectId();
const creator = new ObjectId(); // an admin who created the workspace, later removed
const admin = new ObjectId();
const other = new ObjectId();
const orgA = new ObjectId();
const orgB = new ObjectId();
const wsId = new ObjectId();

/**
 * World stub: orgs by id, memberships by `${org}:${user}`, grants by
 * `${ws}:${user}`, one workspace document.
 */
function world({ orgs = {}, members = {}, grants = {}, workspace = null } = {}) {
  const ws = workspace && {
    save: async function save() { this.saved = true; return this; },
    deleteOne: async function del() { this.deleted = true; },
    toObject() { const o = { ...this }; delete o.save; delete o.deleteOne; delete o.toObject; return o; },
    ...workspace,
  };
  stub(Workspace, 'findById', () => q(ws));
  stub(Organization, 'findById', (id) => q(orgs[String(id)] || null));
  stub(OrgMember, 'findMembershipByOrg', async (o, u) => members[`${o}:${u}`] || null);
  stub(OrgMember, 'findMembership', async () => null);
  stub(WorkspaceMember, 'findMembership', async (w, u, o) => {
    const g = grants[`${w}:${u}`];
    if (!g) return null;
    if (o && g.organizationId && String(g.organizationId) !== String(o)) return null;
    return g;
  });
  stub(auditService, 'record', () => {});
  return ws;
}

// ─── permissions.resolveWorkspaceRole / rwr ──────────────────────

describe('resolveWorkspaceRole: org authority only (D1, D2, D11, MEM-10)', () => {
  it('the creator of an org workspace gets nothing without a membership', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    const ws = { _id: wsId, organizationId: orgA, userId: creator, members: [{ userId: creator, email: 'c@x.z' }] };
    assert.equal(await permissions.resolveWorkspaceRole(ws, creator), null);
  });

  it('a legacy members[] entry grants nothing, even on an org-less workspace', async () => {
    world();
    const ws = { _id: wsId, organizationId: null, userId: owner, members: [{ userId: other, email: 'o@x.z' }] };
    assert.equal(await permissions.resolveWorkspaceRole(ws, other), null);
  });

  it("the org-less owner fallback never widens an 'assigned' membership", async () => {
    world();
    stub(OrgMember, 'findMembership', async () => ({ role: 'editor', accessScope: 'assigned' }));
    const ws = { _id: wsId, organizationId: null, userId: owner };
    assert.equal(await permissions.resolveWorkspaceRole(ws, other), null);
  });

  it('a grant written by another org never resolves after a move', async () => {
    world({
      orgs: { [orgB]: { _id: orgB, ownerId: other } },
      members: { [`${orgB}:${admin}`]: { role: 'viewer', accessScope: 'assigned' } },
      grants: { [`${wsId}:${admin}`]: { role: 'editor', organizationId: orgA } },
    });
    const ws = { _id: wsId, organizationId: orgB, userId: owner };
    assert.equal(await permissions.resolveWorkspaceRole(ws, admin), null);
  });

  it('a tenant pin refuses a workspace of another org, and an org-less one', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    assert.equal(await permissions.resolveWorkspaceRole({ _id: wsId, organizationId: orgA, userId: owner }, owner, { tenantOrgId: orgB }), null);
    assert.equal(await permissions.resolveWorkspaceRole({ _id: wsId, organizationId: orgA, userId: owner }, owner, { tenantOrgId: String(orgA) }), 'owner');
    assert.equal(await permissions.resolveWorkspaceRole({ _id: wsId, organizationId: null, userId: owner }, owner, { tenantOrgId: orgA }), null);
  });

  it('rwr answers 403 TENANT_SCOPE to a member outside the pinned tenant', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    stub(Workspace, 'findOne', async () => ({ _id: wsId, workspaceNumber: 111111, organizationId: orgA, userId: owner }));
    const res = mockRes();
    let nexted = false;
    await permissions.resolveWorkspaceWithRole(
      { params: { workspaceNumber: '111111' }, user: { userId: owner, tenantOrgId: String(orgB) }, method: 'GET' },
      res,
      () => { nexted = true; },
    );
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'TENANT_SCOPE');
  });

  it('rwr lets agency staff into a clientLocked workspace and flags it (D27)', async () => {
    world({
      orgs: { [orgA]: { _id: orgA, ownerId: owner } },
      members: { [`${orgA}:${admin}`]: { role: 'editor', accessScope: 'all' } },
    });
    stub(Workspace, 'findOne', async () => ({ _id: wsId, workspaceNumber: 111111, organizationId: orgA, userId: owner, clientLocked: true }));
    const req = { params: { workspaceNumber: '111111' }, user: { userId: admin }, method: 'POST' };
    let nexted = false;
    await permissions.resolveWorkspaceWithRole(req, mockRes(), () => { nexted = true; });
    assert.equal(nexted, true);
    assert.equal(req.workspaceClientLocked, true);
  });
});

// ─── D3: fail-closed gates ───────────────────────────────────────

describe('gates fail closed for an org-less workspace (D3, MEM-3, WSP-2)', () => {
  const orgless = { _id: wsId, organizationId: null, userId: other, workspaceNumber: 111111 };

  it('requireCredits answers 403 ORG_REQUIRED (no personal-org fallback, no free run)', async () => {
    stub(Organization, 'findOne', () => { throw new Error('must not look up a personal org'); });
    const res = mockRes();
    let nexted = false;
    await requireCredits('aiChat', 2)({ workspace: orgless, user: { userId: other } }, res, () => { nexted = true; });
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'ORG_REQUIRED');
  });

  it('requireCredits fails closed (503) when the credit check errors', async () => {
    stub(tierService, 'getOrgTierConfig', async () => { throw new Error('db down'); });
    const req = { workspace: { _id: wsId, organizationId: orgA }, user: { userId: owner } };
    const res = mockRes();
    let nexted = false;
    await requireCredits('aiChat', 2)(req, res, () => { nexted = true; });
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'CREDIT_CHECK_FAILED');
    assert.equal(req.creditContext, undefined, 'no deduction-off context is handed to the controller');
  });

  it('requireQuota answers 403 ORG_REQUIRED', async () => {
    const res = mockRes();
    let nexted = false;
    await requireQuota('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType')({ workspace: orgless, user: { userId: other }, body: {} }, res, () => { nexted = true; });
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'ORG_REQUIRED');
  });

  it('requireFeature refuses a feature inside an org-less workspace, and allows it with an org', async () => {
    stub(FeatureFlag, 'findOne', () => q({ key: 'aiChat', enabled: true, implemented: true, conditions: {} }));
    const res = mockRes();
    let nexted = false;
    await permissions.requireFeature('aiChat')({ workspace: orgless, user: { userId: other } }, res, () => { nexted = true; });
    assert.equal(nexted, false);
    assert.equal(res.body.code, 'ORG_REQUIRED');

    let nexted2 = false;
    await permissions.requireFeature('aiChat')({ workspace: { ...orgless, organizationId: orgA }, user: { userId: other } }, mockRes(), () => { nexted2 = true; });
    assert.equal(nexted2, true);
  });
});

// ─── workspaceController (D1, D2, D3, D11, D21, D27) ─────────────

describe('moveWorkspace: source AND target authority (D1)', () => {
  const orgs = { [orgA]: { _id: orgA, ownerId: owner }, [orgB]: { _id: orgB, ownerId: creator } };
  const move = async (userId, extra = {}) => {
    const res = mockRes();
    await workspaceController.moveWorkspace({ params: { workspaceId: String(wsId) }, body: { targetOrgId: String(orgB) }, user: { userId, ...extra } }, res);
    return res;
  };

  it('a removed admin who created the workspace gets 404 and nothing moves', async () => {
    const ws = world({ orgs, workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme' } });
    stub(clientBilling, 'cancelForWorkspace', async () => { throw new Error('must not cancel'); });
    const res = await move(creator);
    assert.equal(res.statusCode, 404);
    assert.equal(ws.saved, undefined);
    assert.equal(String(ws.organizationId), String(orgA));
  });

  it("a current 'assigned' admin of the source org gets 403", async () => {
    world({ orgs, members: { [`${orgA}:${creator}`]: { role: 'admin', accessScope: 'assigned' } }, workspace: { _id: wsId, organizationId: orgA, userId: creator } });
    const res = await move(creator);
    assert.equal(res.statusCode, 403);
  });

  it('the source owner who does not manage the target gets 403', async () => {
    world({ orgs, workspace: { _id: wsId, organizationId: orgA, userId: creator } });
    const res = await move(owner);
    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /target organization/);
  });

  it('a manager of both orgs moves it: client billing canceled, grants of the old org dropped', async () => {
    const both = { [orgA]: { _id: orgA, ownerId: owner }, [orgB]: { _id: orgB, ownerId: owner } };
    const ws = world({ orgs: both, workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme', isDefault: false } });
    const locks = [];
    stub(orgLock, 'withLock', async (key, fn) => { locks.push(key); return fn(); });
    stub(tierService, 'getOrgTierConfig', async () => ({ config: {}, tier: 'agency' }));
    stub(gscPurge, 'findMoveConflicts', async () => []);
    stub(gscPurge, 'moveWorkspaceSites', async () => ({ previous: [] }));
    stub(gscPurge, 'syncMovedSiteLocks', async () => {});
    const canceled = [];
    stub(clientBilling, 'cancelForWorkspace', async (id, opts) => { canceled.push([String(id), opts.reason]); return { canceled: true }; });
    // LIFE-4: a grant of someone who is a member of the target org follows the
    // workspace; every other old-org grant is deleted.
    const g1 = new ObjectId();
    const g2 = new ObjectId();
    stub(WorkspaceMember, 'find', (f) => {
      assert.equal(String(f.organizationId.$ne), String(orgB));
      return q([{ _id: g1, userId: creator }, { _id: g2, userId: admin }]);
    });
    stub(OrgMember, 'find', (f) => {
      assert.equal(String(f.organizationId), String(orgB));
      return q([{ userId: admin }]);
    });
    const deletes = [];
    const rehomed = [];
    stub(WorkspaceMember, 'deleteMany', async (f) => { deletes.push(f); });
    stub(WorkspaceMember, 'updateMany', async (f, u) => { rehomed.push([f, u]); });
    const Invite = require('../src/models/Invite');
    stub(Invite, 'updateMany', async () => {});
    for (const name of ['Sitemap', 'SitemapRunSnapshot', 'ReportSnapshot', 'ReportShare', 'ReportDesign', 'ReportSchedule', 'ReportDelivery', 'ReportEmailSuppression', 'ClientDashboard', 'DashboardShare', 'DashboardSchedule', 'DashboardMail']) {
      const M = require(`../src/models/${name}`);
      stub(M, 'updateMany', async () => {});
    }
    stub(require('../src/services/integrationsPurge'), 'deleteWorkspaceIntegrations', async () => {});

    const res = await move(owner);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(String(ws.organizationId), String(orgB));
    assert.deepEqual(locks, [`workspace-create:${orgB}`, `sites-create:${orgB}`]);
    assert.deepEqual(canceled, [[String(wsId), 'workspace_moved']]);
    assert.deepEqual(deletes[0]._id.$in.map(String), [String(g1)]);
    assert.deepEqual(rehomed[0][0]._id.$in.map(String), [String(g2)]);
    assert.equal(String(rehomed[0][1].$set.organizationId), String(orgB));
    assert.equal(res.body.workspace.members, undefined, 'members[] never leaves the server');
  });

  it('a client billing cancel failure stops the move', async () => {
    const both = { [orgA]: { _id: orgA, ownerId: owner }, [orgB]: { _id: orgB, ownerId: owner } };
    const ws = world({ orgs: both, workspace: { _id: wsId, organizationId: orgA, userId: creator } });
    stub(orgLock, 'withLock', async (key, fn) => fn());
    stub(tierService, 'getOrgTierConfig', async () => ({ config: {}, tier: 'agency' }));
    stub(gscPurge, 'findMoveConflicts', async () => []);
    stub(gscPurge, 'moveWorkspaceSites', async () => { throw new Error('must not move'); });
    stub(clientBilling, 'cancelForWorkspace', async () => { throw new Error('stripe down'); });
    const res = await move(owner);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'CLIENT_BILLING_CANCEL_FAILED');
    assert.equal(String(ws.organizationId), String(orgA));
  });

  it('a tenant-pinned session cannot move a workspace out of the tenant', async () => {
    const both = { [orgA]: { _id: orgA, ownerId: owner }, [orgB]: { _id: orgB, ownerId: owner } };
    world({ orgs: both, workspace: { _id: wsId, organizationId: orgA, userId: creator } });
    const res = await move(owner, { tenantOrgId: String(orgA) });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'TENANT_SCOPE');
  });
});

describe('updateWorkspace: org owner, org admin or workspace admin (D1)', () => {
  const update = async (userId, body = { name: 'Renamed' }) => {
    const res = mockRes();
    await workspaceController.updateWorkspace({ params: { workspaceId: String(wsId) }, body, user: { userId } }, res);
    return res;
  };
  const orgs = { [orgA]: { _id: orgA, ownerId: owner } };

  it('the org owner renames a workspace an admin created (was 404)', async () => {
    const ws = world({ orgs, workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme' } });
    const res = await update(owner);
    assert.equal(res.statusCode, 200);
    assert.equal(ws.name, 'Renamed');
  });

  it('the removed creator gets 404', async () => {
    world({ orgs, workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme' } });
    assert.equal((await update(creator)).statusCode, 404);
  });

  it("a WorkspaceMember 'admin' of this workspace may rename; an editor may not", async () => {
    world({
      orgs,
      members: { [`${orgA}:${admin}`]: { role: 'editor', accessScope: 'assigned' }, [`${orgA}:${other}`]: { role: 'editor', accessScope: 'all' } },
      grants: { [`${wsId}:${admin}`]: { role: 'admin', organizationId: orgA } },
      workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme' },
    });
    assert.equal((await update(admin)).statusCode, 200);
    assert.equal((await update(other)).statusCode, 403);
  });

  it('a non-string name is a 400, a downgrade-locked workspace a 403 after authorization', async () => {
    world({ orgs, workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme' } });
    assert.equal((await update(owner, { name: 42 })).statusCode, 400);
    world({ orgs, workspace: { _id: wsId, organizationId: orgA, userId: creator, name: 'Acme', locked: true } });
    const res = await update(owner);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'RESOURCE_LOCKED');
    const stranger = await update(other);
    assert.equal(stranger.statusCode, 404, 'an outsider never learns the lock state');
  });
});

describe('legacy members API is retired (D2)', () => {
  it('POST and DELETE answer 410 LEGACY_MEMBERS_RETIRED without touching the workspace', async () => {
    stub(Workspace, 'findOne', () => { throw new Error('must not load'); });
    stub(User, 'findOne', () => { throw new Error('must not look up accounts (no enumeration oracle)'); });
    for (const fn of [workspaceController.addMember, workspaceController.removeMember]) {
      const res = mockRes();
      await fn({ params: { workspaceId: String(wsId), memberId: String(other) }, body: { email: 'x@y.z' }, user: { userId: owner } }, res);
      assert.equal(res.statusCode, 410);
      assert.equal(res.body.code, 'LEGACY_MEMBERS_RETIRED');
    }
  });

  it('GET members refuses the client role and lists the real roster', async () => {
    world({
      orgs: { [orgA]: { _id: orgA, ownerId: owner } },
      members: { [`${orgA}:${other}`]: { role: 'viewer', accessScope: 'assigned' } },
      grants: { [`${wsId}:${other}`]: { role: 'client', organizationId: orgA } },
      workspace: { _id: wsId, organizationId: orgA, userId: creator, members: [{ userId: creator, email: 'planted@x.z' }] },
    });
    const res = mockRes();
    await workspaceController.getMembers({ params: { workspaceId: String(wsId) }, user: { userId: other } }, res);
    assert.equal(res.statusCode, 403);

    stub(OrgMember, 'find', () => q([
      { userId: admin, email: 'a@x.z', role: 'admin', accessScope: 'all' },
      { userId: other, email: 'c@x.z', role: 'viewer', accessScope: 'assigned' },
    ]));
    stub(WorkspaceMember, 'find', () => q([{ userId: other, email: 'c@x.z', role: 'client' }]));
    stub(User, 'findById', () => q({ email: 'owner@x.z', profile: { name: 'O' } }));
    const res2 = mockRes();
    await workspaceController.getMembers({ params: { workspaceId: String(wsId) }, user: { userId: owner } }, res2);
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(res2.body.members.map((m) => [m.email, m.role, m.accessScope]), [['a@x.z', 'admin', 'all'], ['c@x.z', 'client', 'assigned']]);
    assert.ok(!JSON.stringify(res2.body).includes('planted@x.z'), 'members[] is not the roster');
  });
});

describe('createWorkspace: always in an org, owner or full admin only (D3, WSP-12)', () => {
  const create = async (userId, body, extra = {}) => {
    const res = mockRes();
    await workspaceController.createWorkspace({ body, user: { userId, ...extra } }, res);
    return res;
  };

  it('no organization anywhere -> 400 ORG_REQUIRED and nothing is created', async () => {
    world();
    stub(User, 'findById', () => q({ activeWorkspaceId: null }));
    stub(Organization, 'findOne', () => q(null));
    stub(OrgMember, 'find', () => q([]));
    stub(Workspace, 'create', async () => { throw new Error('must not create'); });
    const res = await create(other, { name: 'x' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'ORG_REQUIRED');
  });

  it("an 'assigned' admin cannot create org workspaces", async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } }, members: { [`${orgA}:${admin}`]: { role: 'admin', accessScope: 'assigned' } } });
    stub(Workspace, 'create', async () => { throw new Error('must not create'); });
    const res = await create(admin, { name: 'x', organizationId: String(orgA) });
    assert.equal(res.statusCode, 403);
  });

  it('a tenant-pinned session creates only in the tenant org', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    const res = await create(owner, { name: 'x', organizationId: String(orgA) }, { tenantOrgId: String(orgB) });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'TENANT_SCOPE');
  });

  it('with no organizationId the caller\'s own org is used, counted and created under a lock', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    stub(User, 'findById', () => q({ activeWorkspaceId: null }));
    stub(Organization, 'findOne', () => q({ _id: orgA }));
    const locks = [];
    stub(orgLock, 'withLock', async (key, fn) => { locks.push(key); return fn(); });
    stub(tierService, 'getOrgTierConfig', async () => ({ config: { maxWorkspaces: 3 }, tier: 'standard' }));
    stub(Workspace, 'countDocuments', async () => 1);
    stub(Workspace, 'getNextNumber', async () => 222222);
    let created = null;
    stub(Workspace, 'create', async (doc) => { created = doc; return { _id: new ObjectId(), ...doc, toObject() { return { ...doc }; } }; });
    const res = await create(owner, { name: '  Client  ' });
    assert.equal(res.statusCode, 201);
    assert.equal(String(created.organizationId), String(orgA));
    assert.equal(created.name, 'Client');
    assert.deepEqual(locks, [`workspace-create:${orgA}`]);
  });
});

describe('deleteWorkspace runs the workspace teardown first (D21, C6)', () => {
  it('a failed teardown stops the delete with 500', async () => {
    const ws = world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } }, workspace: { _id: wsId, organizationId: orgA, userId: creator } });
    const calls = [];
    stub(orgTeardown, 'teardownWorkspace', async (id, opts) => { calls.push([String(id), opts]); return { ok: false, steps: [] }; });
    const res = mockRes();
    await workspaceController.deleteWorkspace({ params: { workspaceId: String(wsId) }, user: { userId: owner } }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.code, 'TEARDOWN_FAILED');
    assert.equal(ws.deleted, undefined);
    assert.equal(calls[0][0], String(wsId));
    assert.equal(calls[0][1].reason, 'workspace_deleted');
    assert.equal(String(calls[0][1].actorId), String(owner));
  });

  it('an editor gets 403; an all-workspaces admin is allowed to reach the teardown', async () => {
    world({
      orgs: { [orgA]: { _id: orgA, ownerId: owner } },
      members: { [`${orgA}:${other}`]: { role: 'editor', accessScope: 'all' }, [`${orgA}:${admin}`]: { role: 'admin', accessScope: 'all' } },
      workspace: { _id: wsId, organizationId: orgA, userId: creator },
    });
    let reached = 0;
    stub(orgTeardown, 'teardownWorkspace', async () => { reached++; return { ok: false }; });
    const r1 = mockRes();
    await workspaceController.deleteWorkspace({ params: { workspaceId: String(wsId) }, user: { userId: other } }, r1);
    assert.equal(r1.statusCode, 403);
    const r2 = mockRes();
    await workspaceController.deleteWorkspace({ params: { workspaceId: String(wsId) }, user: { userId: admin } }, r2);
    assert.equal(reached, 1);
  });
});

describe('setActiveWorkspace (ISO-16, WSP-13, D27)', () => {
  const activate = async (userId, extra = {}) => {
    const res = mockRes();
    await workspaceController.setActiveWorkspace({ params: { workspaceId: String(wsId) }, user: { userId, ...extra } }, res);
    return res;
  };

  it("an 'assigned' member without a grant for this workspace is refused", async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } }, members: { [`${orgA}:${other}`]: { role: 'viewer', accessScope: 'assigned' } }, workspace: { _id: wsId, organizationId: orgA, userId: owner } });
    stub(User, 'updateOne', async () => { throw new Error('must not write'); });
    assert.equal((await activate(other)).statusCode, 403);
  });

  it('a client cannot activate a clientLocked workspace; the owner can', async () => {
    world({
      orgs: { [orgA]: { _id: orgA, ownerId: owner } },
      members: { [`${orgA}:${other}`]: { role: 'viewer', accessScope: 'assigned' } },
      grants: { [`${wsId}:${other}`]: { role: 'client', organizationId: orgA } },
      workspace: { _id: wsId, organizationId: orgA, userId: owner, clientLocked: true },
    });
    stub(User, 'updateOne', async () => {});
    const client = await activate(other);
    assert.equal(client.statusCode, 403);
    assert.equal(client.body.code, 'WORKSPACE_CLIENT_LOCKED');
    assert.equal((await activate(owner)).statusCode, 200);
  });
});

describe('getWorkspace never creates anything (D3, WSP-13)', () => {
  it('a user with no accessible workspace gets 404, no org and no workspace are created', async () => {
    world();
    stub(User, 'findById', () => q({ activeWorkspaceId: null }));
    stub(Organization, 'find', () => q([]));
    stub(OrgMember, 'find', () => q([]));
    stub(Organization, 'create', async () => { throw new Error('must not create an org'); });
    stub(Workspace, 'create', async () => { throw new Error('must not create a workspace'); });
    const res = mockRes();
    await workspaceController.getWorkspace({ user: { userId: other } }, res);
    assert.equal(res.statusCode, 404);
  });
});

describe('listWorkspaces: list = detail (I2)', () => {
  it('drops a creator-matched org workspace and filters to the tenant', async () => {
    world();
    stub(OrgMember, 'find', () => q([]));
    stub(Organization, 'find', () => q([{ _id: orgA }]));
    const wsInA = { _id: new ObjectId(), organizationId: orgA, userId: owner, members: [{ email: 'x@y.z' }] };
    const wsInB = { _id: new ObjectId(), organizationId: orgB, userId: owner };
    const orgless = { _id: new ObjectId(), organizationId: null, userId: owner };
    let query = null;
    stub(Workspace, 'find', (f) => { query = f; return q([wsInA, wsInB, orgless]); });
    const res = mockRes();
    await workspaceController.listWorkspaces({ user: { userId: owner } }, res);
    assert.deepEqual(res.body.workspaces.map((w) => String(w._id)), [String(wsInA._id), String(orgless._id)]);
    assert.equal(res.body.workspaces[0].members, undefined);
    // the creator clause is scoped to org-less workspaces
    const creatorClause = query.$or.find((c) => c.userId && String(c.userId) === String(owner));
    assert.equal(creatorClause.organizationId, null);

    const res2 = mockRes();
    await workspaceController.listWorkspaces({ user: { userId: owner, tenantOrgId: String(orgA) } }, res2);
    assert.deepEqual(res2.body.workspaces.map((w) => String(w._id)), [String(wsInA._id)]);
  });
});

// ─── organizationController (D11, D13, D20, ORG-8, ORG-11, ORG-13) ─

describe('organizationController', () => {
  it('non-owners get a trimmed org (no Stripe ids or lifecycle dates); tenant pin filters', async () => {
    const full = { _id: orgA, name: 'Agency', slug: 'agency', ownerId: owner, stripeCustomerId: 'cus_1', stripeConnectAccountId: 'acct_1', purgeAt: new Date(), lifecycleStatus: 'active' };
    const mine = { _id: orgB, name: 'Mine', slug: 'mine', ownerId: other, isPersonal: true, stripeCustomerId: 'cus_2' };
    stub(Organization, 'find', (f) => q(f.ownerId ? [mine] : [full]));
    stub(OrgMember, 'find', () => q([{ organizationId: orgA, role: 'viewer', accessScope: 'assigned' }]));
    const res = mockRes();
    await organizationController.listOrganizations({ user: { userId: other } }, res);
    const [own, agency] = res.body.organizations;
    assert.equal(own.stripeCustomerId, 'cus_2', 'the owner sees their own billing ids');
    assert.equal(agency.stripeCustomerId, undefined);
    assert.equal(agency.stripeConnectAccountId, undefined);
    assert.equal(agency.purgeAt, undefined);
    assert.equal(agency.lifecycleStatus, undefined);
    assert.equal(agency.accessScope, 'assigned');
    assert.equal(agency.name, 'Agency');

    const res2 = mockRes();
    await organizationController.listOrganizations({ user: { userId: other, tenantOrgId: String(orgA) } }, res2);
    assert.deepEqual(res2.body.organizations.map((o) => String(o._id)), [String(orgA)]);
    assert.equal(res2.body.canCreateOrganization, false);
  });

  it('a removed invited user gets an empty list, never a platform org (D13, CRT-2)', async () => {
    stub(Organization, 'find', () => q([]));
    stub(OrgMember, 'find', () => q([]));
    stub(User, 'findById', () => q({ profile: { name: 'Carol' }, joinedViaInvite: true }));
    stub(orgBootstrap, 'bootstrapNewUser', async () => { throw new Error('must not bootstrap'); });
    stub(Organization, 'exists', async () => null);
    stub(OrgMember, 'exists', async () => null);
    const res = mockRes();
    await organizationController.listOrganizations({ user: { userId: other } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.organizations, []);
    assert.equal(res.body.canCreateOrganization, true);
  });

  it('createOrganization is refused on a tenant host and validates the name', async () => {
    const r1 = mockRes();
    await organizationController.createOrganization({ body: { name: 'X' }, user: { userId: other, tenantOrgId: String(orgA) } }, r1);
    assert.equal(r1.body.code, 'TENANT_SCOPE');
    const r2 = mockRes();
    await organizationController.createOrganization({ body: { name: 42 }, user: { userId: other } }, r2);
    assert.equal(r2.statusCode, 400);
  });

  it('createOrganization removes the org when its workspace cannot be created, and grants the Free sample on success (ORG-9, ORG-11)', async () => {
    stub(User, 'findById', () => q({ status: 'active' }));
    stub(orgLock, 'withLock', async (key, fn) => fn());
    stub(Organization, 'countDocuments', async () => 0);
    stub(Organization, 'generateSlug', async () => 'my-org');
    const orgDoc = { _id: orgA, name: 'My org', toObject() { return { _id: orgA, name: 'My org' }; } };
    stub(Organization, 'create', async () => orgDoc);
    const removed = [];
    stub(Organization, 'deleteOne', async (f) => { removed.push(String(f._id)); });
    stub(Workspace, 'updateMany', async () => ({ modifiedCount: 0 }));
    stub(Workspace, 'getNextNumber', async () => 333333);
    stub(Workspace, 'create', async () => { const e = new Error('boom'); throw e; });
    const r1 = mockRes();
    await organizationController.createOrganization({ body: { name: 'My org' }, user: { userId: other } }, r1);
    assert.equal(r1.statusCode, 500);
    assert.deepEqual(removed, [String(orgA)]);

    // a name clash on the default workspace picks the next name
    const names = [];
    stub(Workspace, 'create', async (doc) => {
      names.push(doc.name);
      if (doc.name === 'My Workspace') { const e = new Error('dup'); e.code = 11000; e.keyPattern = { userId: 1, name: 1 }; throw e; }
      return doc;
    });
    const grants = [];
    stub(orgBootstrap, 'grantOrgFreeCredits', async (u, o) => { grants.push([String(u), String(o)]); });
    const r2 = mockRes();
    await organizationController.createOrganization({ body: { name: 'My org' }, user: { userId: other } }, r2);
    assert.equal(r2.statusCode, 201);
    assert.deepEqual(names, ['My Workspace', 'My Workspace 2']);
    assert.deepEqual(grants, [[String(other), String(orgA)]]);
  });

  it('deleteOrganization: personal-org copy (D20), teardown runs and a failure stops the delete', async () => {
    const personal = { _id: orgA, ownerId: owner, isPersonal: true, deleteOne: async () => { throw new Error('must not delete'); } };
    stub(Organization, 'findById', async () => personal);
    const r1 = mockRes();
    await organizationController.deleteOrganization({ params: { orgId: String(orgA) }, user: { userId: owner } }, r1);
    assert.equal(r1.statusCode, 400);
    assert.equal(r1.body.code, 'PERSONAL_ORG');
    assert.equal(r1.body.error, 'This is your personal organization. Delete your account to remove it.');

    const team = { _id: orgB, ownerId: owner, isPersonal: false, deleteOne: async () => { throw new Error('must not delete'); } };
    stub(Organization, 'findById', async () => team);
    const Subscription = require('../src/models/Subscription');
    stub(Subscription, 'findOne', () => q(null));
    stub(Workspace, 'countDocuments', async () => 0);
    const calls = [];
    stub(orgTeardown, 'teardownOrganization', async (id, opts) => { calls.push([String(id), opts.reason]); return { ok: false }; });
    const r2 = mockRes();
    await organizationController.deleteOrganization({ params: { orgId: String(orgB) }, user: { userId: owner } }, r2);
    assert.equal(r2.statusCode, 500);
    assert.equal(r2.body.code, 'TEARDOWN_FAILED');
    assert.deepEqual(calls, [[String(orgB), 'org_deleted']]);
  });

  it('updateOrganization validates the name (ORG-8)', async () => {
    stub(Organization, 'findById', async () => ({ _id: orgA, ownerId: owner, name: 'Old', save: async () => { throw new Error('must not save'); } }));
    for (const name of [42, '', 'x'.repeat(101)]) {
      const res = mockRes();
      await organizationController.updateOrganization({ params: { orgId: String(orgA) }, body: { name }, user: { userId: owner } }, res);
      assert.equal(res.statusCode, 400, `name ${JSON.stringify(name).slice(0, 20)}`);
    }
  });
});

// ─── orgBootstrapService.ensureUserHasOrg (D13, CRT-2) ───────────

describe('ensureUserHasOrg never makes a platform org for invited users or tenant hosts', () => {
  it('joinedViaInvite, an invite audit row, or a tenant host: no bootstrap', async () => {
    stub(Organization, 'exists', async () => null);
    stub(OrgMember, 'exists', async () => null);
    stub(Organization, 'create', async () => { throw new Error('must not bootstrap'); });
    stub(User, 'findById', () => q({ joinedViaInvite: false }));
    stub(AuditLog, 'exists', async () => null);
    assert.equal(await orgBootstrap.ensureUserHasOrg({ _id: other, joinedViaInvite: true }), null);
    assert.equal(await orgBootstrap.ensureUserHasOrg({ _id: other }, { tenantOrgId: orgA }), null);
    stub(AuditLog, 'exists', async (f) => (f.action === 'member.join' && f['meta.via'] === 'invite' ? { _id: 1 } : null));
    assert.equal(await orgBootstrap.joinedByInvite(other), true);
    assert.equal(await orgBootstrap.ensureUserHasOrg({ _id: other }), null);
  });
});

// ─── D22 platform announcement audience ──────────────────────────

describe('receivesPlatformAnnouncements (D22)', () => {
  const entitledOrgs = new Set([String(orgA)]);
  function setup({ owns = false, memberships = [], clientGrants = [] }) {
    stub(Organization, 'exists', async () => (owns ? { _id: 1 } : null));
    stub(OrgMember, 'find', () => q(memberships));
    stub(WorkspaceMember, 'find', () => q(clientGrants));
    stub(brandService, 'isWhiteLabelEntitled', async (id) => entitledOrgs.has(String(id)));
  }

  it('owners always; all-workspaces admins of an entitled org; staff of a plain org', async () => {
    setup({ owns: true });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), true);
    setup({ memberships: [{ organizationId: orgA, role: 'admin', accessScope: 'all' }] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), true);
    setup({ memberships: [{ organizationId: orgB, role: 'editor', accessScope: 'all' }] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), true);
  });

  it('clients never; staff below admin of an entitled org do not', async () => {
    setup({ memberships: [{ organizationId: orgA, role: 'viewer', accessScope: 'assigned' }] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), false);
    setup({ memberships: [{ organizationId: orgB, role: 'viewer', accessScope: 'assigned' }] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), false, 'a client of a plain org');
    setup({ memberships: [{ organizationId: orgB, role: 'editor', accessScope: 'assigned' }], clientGrants: [{ organizationId: orgB }] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), false, 'a WorkspaceMember client');
    setup({ memberships: [{ organizationId: orgA, role: 'editor', accessScope: 'all' }] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), false);
    setup({ memberships: [] });
    assert.equal(await notificationController.receivesPlatformAnnouncements(other), false);
  });
});

// ─── CRT-1 recipients ────────────────────────────────────────────

describe('workspaceRecipients (CRT-1)', () => {
  const ws = { _id: wsId, organizationId: orgA, userId: creator };

  it('scheduled work goes to the org owner, never the creator', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    assert.equal(String(await workspaceRecipients.recipientUserId(ws)), String(owner));
    // the cron passes the creator as initiator: a removed creator resolves no role
    assert.equal(String(await workspaceRecipients.recipientUserId(ws, { initiatorId: creator })), String(owner));
  });

  it('work someone started goes to them while they still have a non-client role', async () => {
    world({
      orgs: { [orgA]: { _id: orgA, ownerId: owner } },
      members: { [`${orgA}:${admin}`]: { role: 'editor', accessScope: 'all' }, [`${orgA}:${other}`]: { role: 'viewer', accessScope: 'assigned' } },
      grants: { [`${wsId}:${other}`]: { role: 'client', organizationId: orgA } },
    });
    assert.equal(String(await workspaceRecipients.recipientUserId(ws, { initiatorId: admin })), String(admin));
    assert.equal(String(await workspaceRecipients.recipientUserId(ws, { initiatorId: other })), String(owner));
  });

  it('an inactive account receives nothing', async () => {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } } });
    stub(User, 'findById', () => q({ _id: owner, email: 'deleted+1@invalid', status: 'deleted' }));
    assert.equal(await workspaceRecipients.recipientUser(ws), null);
    stub(User, 'findById', () => q({ _id: owner, email: 'o@x.z', status: 'active' }));
    assert.equal((await workspaceRecipients.recipientUser(ws)).email, 'o@x.z');
  });
});

// Keep an unused import honest (creditService is loaded by the gates).
assert.ok(creditService);

// ─── Integration round (wl-fix lanes-int BE-TEN) ─────────────────

const Subscription = require('../src/models/Subscription');
const Permission = require('../src/models/Permission');
const { rejectIfLocked } = require('../src/middleware/lockGuard');
const { requireOrgWideManage } = require('../src/middleware/orgWideManage');
const tenantAccess = require('../src/services/tenantAccess');
const workspaceQuotaService = require('../src/services/workspaceQuotaService');

async function runMw(mw, req) {
  const res = mockRes();
  let nexted = false;
  await mw(req, res, () => { nexted = true; });
  return { res, nexted };
}

describe('export of a locked workspace (LIFE-3, LIFE-11, WSP-9)', () => {
  const lockedWs = { _id: wsId, workspaceNumber: 222222, organizationId: orgA, userId: owner, locked: true };
  function setup(members = {}, grants = {}) {
    world({ orgs: { [orgA]: { _id: orgA, ownerId: owner } }, members, grants });
    stub(Workspace, 'findOne', async () => ({ ...lockedWs }));
  }
  const req = (userId, method = 'GET') => ({ params: { workspaceNumber: '222222' }, user: { userId }, method });

  it("the owner and an 'all' admin may export; the normal resolver still refuses them", async () => {
    setup({ [`${orgA}:${admin}`]: { role: 'admin', accessScope: 'all' } });
    for (const u of [owner, admin]) {
      const r = req(u);
      const out = await runMw(permissions.resolveWorkspaceForExport, r);
      assert.equal(out.nexted, true, `export for ${u === owner ? 'owner' : 'admin'}`);
      assert.equal(r.workspaceCanExportLocked, true);
      const plain = await runMw(permissions.resolveWorkspaceWithRole, req(u));
      assert.equal(plain.nexted, false);
      assert.equal(plain.res.body.code, 'WORKSPACE_LOCKED');
    }
  });

  it("an editor, a viewer and an admin by per-workspace grant keep the lock; POST is never exempt", async () => {
    setup({
      [`${orgA}:${other}`]: { role: 'editor', accessScope: 'all' },
      [`${orgA}:${creator}`]: { role: 'viewer', accessScope: 'assigned' },
      [`${orgA}:${owner}`]: null,
    }, { [`${wsId}:${creator}`]: { role: 'admin', organizationId: orgA } });
    for (const u of [other, creator]) {
      const out = await runMw(permissions.resolveWorkspaceForExport, req(u));
      assert.equal(out.nexted, false);
      assert.equal(out.res.body.code, 'WORKSPACE_LOCKED');
    }
    const post = await runMw(permissions.resolveWorkspaceForExport, req(owner, 'POST'));
    assert.equal(post.nexted, false);
  });

  it('canExportLocked: owner, or admin with org-wide scope only', () => {
    assert.equal(permissions.canExportLocked({ role: 'owner', orgWide: true }), true);
    assert.equal(permissions.canExportLocked({ role: 'admin', orgWide: true }), true);
    assert.equal(permissions.canExportLocked({ role: 'admin', orgWide: false }), false);
    assert.equal(permissions.canExportLocked({ role: 'viewer', orgWide: true }), false);
    assert.equal(permissions.canExportLocked({ role: null, orgWide: false }), false);
  });

  it('the export route is wired to the lock-exempt resolver', () => {
    const router = require('../src/routes/workspaceRoutes');
    const layer = router.stack.find((l) => l.route && l.route.path === '/:workspaceNumber/export' && l.route.methods.get);
    assert.ok(layer, 'export route exists');
    const handles = layer.route.stack.map((s) => s.handle);
    assert.ok(handles.includes(permissions.resolveWorkspaceForExport));
    assert.ok(!handles.includes(permissions.resolveWorkspaceWithRole));
  });
});

describe('client-billing lock is role-aware everywhere (SAAS-3, D27)', () => {
  it('orgWideManage: staff pass with the banner flag, a client and an unknown role are refused', async () => {
    stub(Organization, 'findById', () => q({ _id: orgA, ownerId: owner }));
    stub(OrgMember, 'findMembershipByOrg', () => q({ role: 'admin', accessScope: 'all' }));
    stub(Permission, 'findOne', () => q({ allowed: true }));
    const ws = { _id: wsId, organizationId: orgA, clientLocked: true };

    const staff = { workspace: ws, workspaceRole: 'admin', user: { userId: admin } };
    const a = await runMw(requireOrgWideManage, staff);
    assert.equal(a.nexted, true);
    assert.equal(staff.workspaceClientLocked, true);

    const client = await runMw(requireOrgWideManage, { workspace: ws, workspaceRole: 'client', user: { userId: other } });
    assert.equal(client.nexted, false);
    assert.equal(client.res.body.code, 'WORKSPACE_CLIENT_LOCKED');

    const unknown = await runMw(requireOrgWideManage, { workspace: ws, user: { userId: other } });
    assert.equal(unknown.res.body.code, 'WORKSPACE_CLIENT_LOCKED');

    const downgrade = await runMw(requireOrgWideManage, { workspace: { ...ws, locked: true }, workspaceRole: 'owner', user: { userId: owner } });
    assert.equal(downgrade.res.body.code, 'WORKSPACE_LOCKED', 'the downgrade lock is unchanged');
  });

  it('lockGuard: a resolved staff role passes a client lock; a client or no role is refused', async () => {
    const Model = { findById: () => ({ select: () => ({ lean: async () => ({ locked: false, clientLocked: true }) }) }) };
    const staff = { method: 'PUT', params: { id: 'x' }, workspaceRole: 'editor' };
    const a = await runMw(rejectIfLocked(Model, 'id'), staff);
    assert.equal(a.nexted, true);
    assert.equal(staff.workspaceClientLocked, true);
    const c = await runMw(rejectIfLocked(Model, 'id'), { method: 'PUT', params: { id: 'x' }, workspaceRole: 'client' });
    assert.equal(c.res.body.code, 'WORKSPACE_CLIENT_LOCKED');
    const n = await runMw(rejectIfLocked(Model, 'id'), { method: 'PUT', params: { id: 'x' } });
    assert.equal(n.res.body.code, 'WORKSPACE_CLIENT_LOCKED');
  });
});

describe('D4: requireFeature minimumPlan counts a past_due plan in grace as paid', () => {
  it('uses tierService.paidStatusQuery for the subscription lookup', async () => {
    stub(FeatureFlag, 'findOne', () => q({ key: 'proThing', enabled: true, implemented: true, conditions: { minimumPlan: 'professional' } }));
    const filters = [];
    stub(Subscription, 'findOne', (f) => { filters.push(f); return q({ planId: 'professional-monthly', status: 'past_due' }); });
    const out = await runMw(permissions.requireFeature('proThing'), { workspace: { _id: wsId, organizationId: orgA }, user: { userId: owner } });
    assert.equal(out.nexted, true);
    assert.equal(filters.length, 1);
    assert.ok(Array.isArray(filters[0].$or), 'paidStatusQuery $or');
    assert.ok(filters[0].$or.some((c) => c.status === 'past_due'));
    assert.equal(filters[0].status, undefined, 'no bare active/trialing filter');
  });
});

describe('WSP-5: per-workspace client plan limits are scoped to the current org', () => {
  it('creditGate and tierEnforcement pass { organizationId }', async () => {
    const calls = [];
    stub(workspaceQuotaService, 'resolveWorkspacePlanLimits', async (id, opts) => { calls.push([String(id), opts && String(opts.organizationId)]); return null; });
    stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'agency', config: { creditDeductionFlags: {} } }));
    stub(creditService, 'isFeatureEnabled', () => true);
    stub(creditService, 'getBalance', async () => ({ total: 100, subscription: 100, general: 0 }));
    const ws = { _id: wsId, organizationId: orgA, workspaceNumber: 1 };
    await runMw(requireCredits('aiChat', 1), { workspace: ws, user: { userId: owner } });
    await runMw(requireQuota('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType'), { workspace: ws, user: { userId: owner }, body: {} });
    assert.deepEqual(calls, [[String(wsId), String(orgA)], [String(wsId), String(orgA)]]);
  });
});

describe('moveWorkspace and createWorkspace: integration fixes', () => {
  const both = { [orgA]: { _id: orgA, ownerId: owner }, [orgB]: { _id: orgB, ownerId: owner } };
  const move = async (body) => {
    const res = mockRes();
    await workspaceController.moveWorkspace({ params: { workspaceId: String(wsId) }, body, user: { userId: owner } }, res);
    return res;
  };

  it('a C5 result with errors (it never throws) stops the move with 502', async () => {
    const ws = world({ orgs: both, workspace: { _id: wsId, organizationId: orgA, userId: creator } });
    stub(orgLock, 'withLock', async (key, fn) => fn());
    stub(tierService, 'getOrgTierConfig', async () => ({ config: {}, tier: 'agency' }));
    stub(gscPurge, 'findMoveConflicts', async () => []);
    stub(gscPurge, 'moveWorkspaceSites', async () => { throw new Error('must not move'); });
    stub(clientBilling, 'cancelForWorkspace', async () => ({ canceled: false, errors: ['sub_1: stripe down'] }));
    const res = await move({ targetOrgId: String(orgB) });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'CLIENT_BILLING_CANCEL_FAILED');
    assert.equal(String(ws.organizationId), String(orgA));
    assert.equal(ws.saved, undefined);
  });

  it('a malformed targetOrgId is a 400 before any lookup (ISO-19)', async () => {
    stub(Workspace, 'findById', () => { throw new Error('must not look up'); });
    for (const targetOrgId of ['x', 'abcdefghijkl', { $ne: null }, 42]) {
      const res = await move({ targetOrgId });
      assert.equal(res.statusCode, 400, JSON.stringify(targetOrgId));
      assert.equal(res.body.code, 'INVALID_ID');
    }
  });

  it('a malformed body organizationId on create is a 400 (ISO-19)', async () => {
    stub(Organization, 'findById', () => { throw new Error('must not look up'); });
    for (const organizationId of ['x', 'abcdefghijkl', ['a'], { $gt: '' }]) {
      const res = mockRes();
      await workspaceController.createWorkspace({ body: { name: 'New', organizationId }, user: { userId: owner } }, res);
      assert.equal(res.statusCode, 400, JSON.stringify(organizationId));
      assert.equal(res.body.code, 'INVALID_ID');
    }
  });
});

describe('listOrganizations: accessScope, lifecycle fields and the shared self-heal (MEM-15, LIFE-11, CRT-2)', () => {
  it("an 'all' admin gets lifecycle fields; an 'assigned' admin does not; everyone gets accessScope and isPersonal", async () => {
    const suspendAt = new Date('2027-01-01');
    const purgeAt = new Date('2027-04-01');
    const agency = { _id: orgA, name: 'Agency', ownerId: owner, isPersonal: false, lifecycleStatus: 'winding_down', suspendAt, purgeAt, stripeCustomerId: 'cus_1' };
    const partner = { _id: orgB, name: 'Partner', ownerId: creator, isPersonal: false, lifecycleStatus: 'active', suspendAt: null, purgeAt: null };
    stub(Organization, 'find', (f) => q(f.ownerId ? [] : [agency, partner]));
    stub(OrgMember, 'find', () => q([
      { organizationId: orgA, role: 'admin', accessScope: 'all' },
      { organizationId: orgB, role: 'admin', accessScope: 'assigned' },
    ]));
    const res = mockRes();
    await organizationController.listOrganizations({ user: { userId: admin } }, res);
    const [a, b] = res.body.organizations;
    assert.equal(a.accessScope, 'all');
    assert.equal(a.lifecycleStatus, 'winding_down');
    assert.equal(a.suspendAt, suspendAt);
    assert.equal(a.purgeAt, purgeAt);
    assert.equal(a.isPersonal, false);
    assert.equal(a.stripeCustomerId, undefined);
    assert.equal(b.accessScope, 'assigned');
    assert.equal(b.lifecycleStatus, undefined);
    assert.equal(b.purgeAt, undefined);
    assert.equal(b.isPersonal, false);
  });

  it('no org: the self-heal goes through tenantAccess.healOrgOnLogin, and never on a request with a verified tenant host', async () => {
    stub(Organization, 'find', () => q([]));
    stub(OrgMember, 'find', () => q([]));
    stub(User, 'findById', () => q({ email: 'n@x.z', profile: { name: 'N' } }));
    const heals = [];
    stub(tenantAccess, 'healOrgOnLogin', async (u, opts) => { heals.push([String(u._id), opts.tenant]); return null; });

    stub(tenantAccess, 'resolveTenantStrict', async () => ({ tenant: { hostname: 'app.agency.test', orgId: String(orgA) }, failed: false }));
    const r1 = mockRes();
    await organizationController.listOrganizations({ user: { userId: other }, headers: {} }, r1);
    assert.deepEqual(r1.body.organizations, []);
    assert.equal(heals.length, 0, 'no heal on a tenant host');

    const r2 = mockRes();
    await organizationController.listOrganizations({ user: { userId: other, tenantOrgId: String(orgA) } }, r2);
    assert.equal(heals.length, 0, 'no heal on a pinned session');

    // Review R1-6: a tenant lookup ERROR is not "platform host": no heal.
    stub(tenantAccess, 'resolveTenantStrict', async () => ({ tenant: null, failed: true }));
    const r2b = mockRes();
    await organizationController.listOrganizations({ user: { userId: other }, headers: { 'x-tenant-host': 'app.agency.test' } }, r2b);
    assert.equal(heals.length, 0, 'no heal when the tenant lookup failed');

    stub(tenantAccess, 'resolveTenantStrict', async () => ({ tenant: null, failed: false }));
    const r3 = mockRes();
    await organizationController.listOrganizations({ user: { userId: other }, headers: {} }, r3);
    assert.deepEqual(heals, [[String(other), null]]);
  });
});
