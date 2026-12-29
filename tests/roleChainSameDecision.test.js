/**
 * Who may open a workspace: the three rows behind the answer (organization,
 * member, workspace grant) are read together since the speed pass. The code
 * from before stands here as a copy, and both decide over every combination of
 * role, scope, grant, owner, tenant pin and lock. Same answers, same order of
 * refusals, same error codes.
 *
 * Run: node --test tests/roleChainSameDecision.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Workspace = require('../src/models/Workspace');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const { clientLockBlocks } = require('../src/services/clientBilling');
const {
  resolveWorkspaceAccess, resolveWorkspaceWithRole, resolveWorkspaceForExport,
} = require('../src/middleware/permissions');

const { ObjectId } = mongoose.Types;

// ─── The code from before, as it was (comments left out) ─────────

const TENANT_SCOPE_BODY = Object.freeze({
  error: 'This belongs to another organization. It is not available on this site.',
  code: 'TENANT_SCOPE',
});

function isOutsideTenant(organizationId, tenantOrgId) {
  if (!tenantOrgId) return false;
  if (!organizationId) return true;
  return String(organizationId) !== String(tenantOrgId);
}

async function accessBefore(workspace, userId, { tenantOrgId = null } = {}) {
  const none = { role: null, orgWide: false };
  if (!workspace || !userId) return none;
  if (isOutsideTenant(workspace.organizationId, tenantOrgId)) return none;

  if (workspace.organizationId) {
    const org = await Organization.findById(workspace.organizationId).lean();
    if (!org) return none;
    // Org owner = workspace owner
    if (org.ownerId && org.ownerId.equals(userId)) {
      return { role: 'owner', orgWide: true };
    }
    const membership = await OrgMember.findMembershipByOrg(
      workspace.organizationId,
      userId
    );
    if (!membership) return none;
    if (membership.accessScope === 'assigned') {
      // Scoped member: role comes from the per-workspace grant of THIS org
      // (a grant left behind by another org never resolves, MEM-10). No grant
      // for this workspace = no access.
      const wsMembership = await WorkspaceMember.findMembership(
        workspace._id,
        userId,
        workspace.organizationId
      );
      return wsMembership ? { role: wsMembership.role, orgWide: false } : none;
    }
    // accessScope 'all' (default): org-wide role
    return { role: membership.role, orgWide: true };
  }

  // Legacy org-less workspace: the creator is the owner.
  if (workspace.userId && workspace.userId.equals(userId)) {
    return { role: 'owner', orgWide: true };
  }

  // Legacy fallback: OrgMember by ownerId (pre-multi-org records, org-less
  // workspaces only). An 'assigned' member never widens to this (ISO-3).
  const membership = await OrgMember.findMembership(
    workspace.userId, // ownerId
    userId
  );
  if (membership && membership.accessScope !== 'assigned') {
    return { role: membership.role, orgWide: true };
  }

  return none;
}

function canExportLocked({ role, orgWide }) {
  return role === 'owner' || (role === 'admin' && orgWide === true);
}

function makeBefore({ exportLockExempt = false } = {}) {
  return async function resolveWorkspaceWithRole(req, res, next) {
    try {
      const { workspaceNumber } = req.params;
      if (!workspaceNumber) {
        return res.status(400).json({ error: 'Workspace number is required' });
      }

      const workspace = await Workspace.findOne({
        workspaceNumber: Number(workspaceNumber),
      });

      if (!workspace) {
        return res.status(404).json({ error: 'Workspace not found' });
      }

      const access = await accessBefore(workspace, req.user.userId);
      const { role } = access;
      if (role === null) {
        return res
          .status(403)
          .json({ error: 'You do not have access to this workspace' });
      }

      if (isOutsideTenant(workspace.organizationId, req.user?.tenantOrgId)) {
        return res.status(403).json({ ...TENANT_SCOPE_BODY });
      }

      const exportExempt = exportLockExempt && req.method === 'GET' && canExportLocked(access);
      if (req.method !== 'DELETE' && !exportExempt) {
        if (workspace.locked) {
          return res.status(403).json({
            error: 'This workspace is locked. Upgrade your plan to regain access.',
            code: 'WORKSPACE_LOCKED',
            locked: true,
          });
        }
        if (clientLockBlocks(workspace, role)) {
          return res.status(403).json({
            error: 'This workspace is suspended pending payment. Contact your agency to restore access.',
            code: 'WORKSPACE_CLIENT_LOCKED',
            locked: true,
          });
        }
      }

      req.workspace = workspace;
      req.workspaceRole = role;
      req.workspaceClientLocked = Boolean(workspace.clientLocked);
      req.workspaceCanExportLocked = canExportLocked(access);
      return next();
    } catch (err) {
      console.error('[resolveWorkspaceWithRole]', err.message);
      return res.status(500).json({ error: 'Failed to resolve workspace' });
    }
  };
}

// ─── The rows, without a database ────────────────────────────────

const ME = new ObjectId();
const OTHER = new ObjectId();
const ORG = new ObjectId();
const ORG2 = new ObjectId();
const WS = new ObjectId();

let world;
let reads;
const real = {
  ws: Workspace.findOne, org: Organization.findById, byOrg: OrgMember.findMembershipByOrg,
  byOwner: OrgMember.findMembership, grant: WorkspaceMember.findMembership,
};
const answer = (name, value) => {
  reads.push(name);
  if (world.fails === name) throw new Error(`${name} away`);
  return value;
};

before(() => {
  Workspace.findOne = async () => answer('workspace', world.workspace);
  Organization.findById = (id) => ({ lean: async () => answer('org', String(id) === String(ORG) ? world.org : null) });
  // The rows carry what the real filters ask for: another organization's row is never found.
  OrgMember.findMembershipByOrg = async (orgId, userId) => answer('member', String(orgId) === String(ORG) && String(userId) === String(ME) ? world.member : null);
  OrgMember.findMembership = async (ownerId, userId) => answer('legacy', String(ownerId) === String(OTHER) && String(userId) === String(ME) ? world.legacy : null);
  WorkspaceMember.findMembership = async (wsId, userId, orgId) => answer('grant', String(wsId) === String(WS) && String(userId) === String(ME) && String(orgId) === String(ORG) ? world.grant : null);
});
after(() => {
  Workspace.findOne = real.ws;
  Organization.findById = real.org;
  OrgMember.findMembershipByOrg = real.byOrg;
  OrgMember.findMembership = real.byOwner;
  WorkspaceMember.findMembership = real.grant;
});

const cross = (...lists) => lists.reduce((all, list) => all.flatMap((row) => list.map((x) => [...row, x])), [[]]);

const ROLES = ['admin', 'editor', 'viewer', 'client'];
const ORGS = [null, { _id: ORG, ownerId: ME }, { _id: ORG, ownerId: OTHER }, { _id: ORG, ownerId: null }];
const MEMBERS = [null, ...cross(ROLES, ['all', 'assigned', undefined]).map(([role, accessScope]) => ({ userId: ME, role, accessScope }))];
const GRANTS = [null, ...ROLES.map((role) => ({ role }))];
const CREATORS = [ME, OTHER, null];
const TENANTS = [null, String(ORG), String(ORG2)];

const workspaceOf = (organizationId, creator, lock = {}) => ({
  _id: WS, workspaceNumber: 1, userId: creator, organizationId, members: [{ userId: ME }], locked: false, clientLocked: false, ...lock,
});

async function outcome(work) {
  reads = [];
  try {
    return { value: await work() };
  } catch (err) {
    return { error: err.message };
  }
}

async function through(middleware, method, tenantOrgId) {
  const req = { params: { workspaceNumber: '1' }, user: { userId: ME, tenantOrgId }, method };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  await middleware(req, res, () => { passed = true; });
  return {
    passed, status: res.statusCode, body: res.body, role: req.workspaceRole,
    clientLocked: req.workspaceClientLocked, canExport: req.workspaceCanExportLocked,
  };
}

// ─── Tests ───────────────────────────────────────────────────────

describe('the role of a person in a workspace is the same as before', () => {
  it('every organization, role, scope, grant, creator and tenant pin', async () => {
    let n = 0;
    const seen = new Set();
    for (const [org, member, grant, creator, tenantOrgId, organizationId] of cross(ORGS, MEMBERS, GRANTS, CREATORS, TENANTS, [ORG, ORG2, null])) {
      world = { org, member, grant, legacy: member };
      const ws = workspaceOf(organizationId, creator);
      const was = await outcome(() => accessBefore(ws, ME, { tenantOrgId }));
      const is = await outcome(() => resolveWorkspaceAccess(ws, ME, { tenantOrgId }));
      assert.deepEqual(is, was, JSON.stringify({ org, member, grant, creator, tenantOrgId, organizationId }));
      seen.add(JSON.stringify(was.value));
      n += 1;
    }
    assert.equal(n, 4 * 13 * 5 * 3 * 3 * 3);
    assert.equal(seen.size, 1 + 1 + 4 + 4, 'nobody, the owner, 4 roles everywhere, 4 roles in this workspace');
  });

  it('no workspace or nobody signed in: no access, and nothing is read', async () => {
    world = { org: ORGS[1] };
    for (const [ws, user] of [[null, ME], [workspaceOf(ORG, ME), null], [undefined, undefined]]) {
      assert.deepEqual((await outcome(() => resolveWorkspaceAccess(ws, user))).value, { role: null, orgWide: false });
      assert.deepEqual(reads, []);
    }
  });

  it('outside the tenant nothing is read at all', async () => {
    world = { org: ORGS[1], member: MEMBERS[1], grant: GRANTS[1] };
    await outcome(() => resolveWorkspaceAccess(workspaceOf(ORG, OTHER), ME, { tenantOrgId: String(ORG2) }));
    assert.deepEqual(reads, []);
  });
});

describe('the answers of the middleware are the same as before', () => {
  const LOCKS = [{}, { locked: true }, { clientLocked: true }, { locked: true, clientLocked: true }];
  const pairs = [['open', resolveWorkspaceWithRole, makeBefore()], ['export', resolveWorkspaceForExport, makeBefore({ exportLockExempt: true })]];

  for (const [name, now, then] of pairs) {
    it(`${name}: status, code, text and role with every lock, method and tenant pin`, async () => {
      const codes = new Set();
      for (const [org, member, grant, creator, tenantOrgId, lock, method] of cross(ORGS, MEMBERS, GRANTS, [ME, OTHER], TENANTS, LOCKS, ['GET', 'POST', 'DELETE'])) {
        world = { org, member, grant, legacy: member, workspace: workspaceOf(ORG, creator, lock) };
        reads = [];
        const was = await through(then, method, tenantOrgId);
        const is = await through(now, method, tenantOrgId);
        assert.deepEqual(is, was, JSON.stringify({ org, member, grant, creator, tenantOrgId, lock, method }));
        codes.add(was.passed ? 'open' : was.body.code || was.status);
      }
      assert.deepEqual([...codes].sort(), [403, 'TENANT_SCOPE', 'WORKSPACE_CLIENT_LOCKED', 'WORKSPACE_LOCKED', 'open'].sort());
    });
  }

  it('a read that fails is a 500 only for who needs that row', async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      for (const [org, member, grant, creator, fails] of cross(ORGS, MEMBERS, [null, GRANTS[1]], CREATORS, ['workspace', 'org', 'member', 'grant'])) {
        world = { org, member, grant, legacy: member, workspace: workspaceOf(ORG, creator), fails };
        reads = [];
        assert.deepEqual(await through(resolveWorkspaceWithRole, 'GET', null), await through(makeBefore(), 'GET', null), JSON.stringify({ org, member, grant, creator, fails }));
      }
    } finally {
      console.error = quiet;
    }
  });
});

describe('the reads', () => {
  const readsOf = async (ws, w) => { world = w; await outcome(() => resolveWorkspaceAccess(ws, ME)); await new Promise((r) => { setImmediate(r); }); return [...reads].sort(); };

  it('an owner who made the workspace reads one row, everybody else three at once', async () => {
    assert.deepEqual(await readsOf(workspaceOf(ORG, ME), { org: ORGS[1] }), ['org']);
    assert.deepEqual(await readsOf(workspaceOf(ORG, OTHER), { org: ORGS[2], member: { role: 'editor' }, grant: null }), ['grant', 'member', 'org']);
  });

  it('a member who made the workspace is asked for as a member', async () => {
    assert.deepEqual(await readsOf(workspaceOf(ORG, ME), { org: ORGS[2], member: { role: 'viewer', accessScope: 'assigned' }, grant: { role: 'editor' } }), ['grant', 'member', 'org']);
  });

  it('a removed member loses access with the next request', async () => {
    const ws = workspaceOf(ORG, OTHER);
    world = { org: ORGS[2], member: { role: 'editor', accessScope: 'all' }, grant: null };
    reads = [];
    assert.equal((await resolveWorkspaceAccess(ws, ME)).role, 'editor');
    world.member = null;
    assert.equal((await resolveWorkspaceAccess(ws, ME)).role, null);
  });
});
