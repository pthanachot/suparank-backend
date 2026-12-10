/**
 * Phase 18C — data-erasure authorization + confirmation (erasureController).
 *
 * Erasure is irreversible, so the controller enforces:
 *   - workspace erase: caller must be workspace owner/admin (not editor/viewer/client)
 *   - org erase: caller must be the org OWNER (an org-wide admin cannot), and a
 *     personal org can never be erased
 *   - both: body { confirm } must exactly match the target's name
 * Verifies each guard blocks, and that a correct request performs the deletion.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const erasureController = require('../src/controllers/erasureController');
const orgMemberController = require('../src/controllers/orgMemberController');
const deletionService = require('../src/services/deletionService');
const auditService = require('../src/services/auditService');
// wl-fix: workspace erase checks the ORG role (D1) and erasure asks for the
// current password (LIFE-13). Stubbed below.
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const User = require('../src/models/User');
const passwordAttempts = require('../src/services/passwordAttempts');

const real = {};
let resolveResult, wsErasedWith, orgErasedWith, membership, account, wsOpts;

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

beforeEach(() => {
  real.resolve = orgMemberController.resolveOrgWithAccess;
  real.delWs = deletionService.deleteWorkspaceData;
  real.delOrg = deletionService.deleteOrgData;
  real.audit = auditService.record;
  wsErasedWith = null; orgErasedWith = null; wsOpts = null;
  real.orgFindById = Organization.findById;
  real.findMembershipByOrg = OrgMember.findMembershipByOrg;
  real.userFindById = User.findById;
  real.verify = passwordAttempts.verifyPasswordWithBudget;
  // Default: caller is not the owner but an org-wide admin; Google-only account.
  membership = { role: 'admin', accessScope: 'all' };
  account = { hasPassword: () => false };
  Organization.findById = () => ({ select() { return this; }, lean: async () => ({ ownerId: 'owner9' }) });
  OrgMember.findMembershipByOrg = async () => membership;
  User.findById = async () => account;
  passwordAttempts.verifyPasswordWithBudget = async (u, pw) => (pw === 'right' ? 'ok' : 'wrong');

  orgMemberController.resolveOrgWithAccess = async () => resolveResult;
  deletionService.deleteWorkspaceData = async (id, counts, opts) => { wsErasedWith = id; wsOpts = opts; return { workspace: 1 }; };
  deletionService.deleteOrgData = async (id) => { orgErasedWith = id; return { organization: 1 }; };
  auditService.record = () => {};
});
afterEach(() => {
  orgMemberController.resolveOrgWithAccess = real.resolve;
  deletionService.deleteWorkspaceData = real.delWs;
  deletionService.deleteOrgData = real.delOrg;
  auditService.record = real.audit;
  Organization.findById = real.orgFindById;
  OrgMember.findMembershipByOrg = real.findMembershipByOrg;
  User.findById = real.userFindById;
  passwordAttempts.verifyPasswordWithBudget = real.verify;
});

// ── workspace erase ──
describe('eraseWorkspace', () => {
  const reqFor = (role, confirm) => ({
    workspace: { _id: 'ws1', organizationId: 'org1', name: 'Acme Client' },
    workspaceRole: role,
    user: { userId: 'u1', email: 'a@b.co' },
    body: { confirm },
  });

  it('403s an editor', async () => {
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('editor', 'Acme Client'), res);
    assert.equal(res.statusCode, 403);
    assert.equal(wsErasedWith, null);
  });

  it('400s when confirm does not match the workspace name', async () => {
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('admin', 'wrong'), res);
    assert.equal(res.statusCode, 400);
    assert.equal(wsErasedWith, null);
  });

  it('400s when confirm is missing', async () => {
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('owner', ''), res);
    assert.equal(res.statusCode, 400);
    assert.equal(wsErasedWith, null);
  });

  it('erases when an org-wide admin confirms with the exact name (and asks to remove stored files)', async () => {
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('admin', 'Acme Client'), res);
    assert.equal(res.statusCode, 200);
    assert.equal(wsErasedWith, 'ws1');
    assert.equal(res.body.erased, true);
    assert.equal(wsOpts.deleteFiles, true);
  });

  // wl-fix LIFE-13 / D1 (changed on purpose): a workspace-scoped admin is not
  // an org admin and may not erase, matching who may delete a workspace.
  it('403s a workspace-scoped admin (accessScope assigned)', async () => {
    membership = { role: 'viewer', accessScope: 'assigned' };
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('admin', 'Acme Client'), res);
    assert.equal(res.statusCode, 403);
    assert.equal(wsErasedWith, null);
  });

  it('asks a password account for its current password and refuses a wrong one', async () => {
    account = { hasPassword: () => true };
    let res = mockRes();
    await erasureController.eraseWorkspace(reqFor('owner', 'Acme Client'), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'PASSWORD_REQUIRED');
    res = mockRes();
    await erasureController.eraseWorkspace({ ...reqFor('owner', 'Acme Client'), body: { confirm: 'Acme Client', currentPassword: 'nope' } }, res);
    assert.equal(res.body.code, 'WRONG_PASSWORD');
    assert.equal(wsErasedWith, null);
    res = mockRes();
    await erasureController.eraseWorkspace({ ...reqFor('owner', 'Acme Client'), body: { confirm: 'Acme Client', currentPassword: 'right' } }, res);
    assert.equal(res.statusCode, 200);
  });

  it('reports 500 partial (not success) when a collection failed to delete', async () => {
    deletionService.deleteWorkspaceData = async (id) => { wsErasedWith = id; return { workspace: 1, errors: { content: 'boom' } }; };
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('owner', 'Acme Client'), res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.erased, false);
    assert.equal(res.body.partial, true);
  });

  it('400s (not 500) on a non-string confirm', async () => {
    const res = mockRes();
    await erasureController.eraseWorkspace(reqFor('owner', true), res); // { confirm: true }
    assert.equal(res.statusCode, 400);
    assert.equal(wsErasedWith, null);
  });
});

// ── org erase ──
describe('eraseOrg', () => {
  const reqWith = (confirm) => ({ user: { userId: 'u1', email: 'a@b.co' }, body: { confirm } });

  it('403s an org-wide admin (owner-only)', async () => {
    resolveResult = { org: { _id: 'org1', name: 'Acme', isPersonal: false }, callerRole: 'admin' };
    const res = mockRes();
    await erasureController.eraseOrg(reqWith('Acme'), res);
    assert.equal(res.statusCode, 403);
    assert.equal(orgErasedWith, null);
  });

  // wl-fix ORG-5 (changed on purpose): every signup's org is personal, so
  // agencies live in one. The owner can erase it.
  it('erases a personal org for its owner', async () => {
    resolveResult = { org: { _id: 'orgP', name: 'Personal', isPersonal: true }, callerRole: 'owner' };
    const res = mockRes();
    await erasureController.eraseOrg(reqWith('Personal'), res);
    assert.equal(res.statusCode, 200);
    assert.equal(orgErasedWith, 'orgP');
    assert.equal(res.body.personal, true);
  });

  it('400s when confirm does not match the org name', async () => {
    resolveResult = { org: { _id: 'org1', name: 'Acme', isPersonal: false }, callerRole: 'owner' };
    const res = mockRes();
    await erasureController.eraseOrg(reqWith('nope'), res);
    assert.equal(res.statusCode, 400);
    assert.equal(orgErasedWith, null);
  });

  it('erases when the OWNER confirms with the exact name', async () => {
    resolveResult = { org: { _id: 'org1', name: 'Acme', isPersonal: false }, callerRole: 'owner' };
    const res = mockRes();
    await erasureController.eraseOrg(reqWith('Acme'), res);
    assert.equal(res.statusCode, 200);
    assert.equal(orgErasedWith, 'org1');
    assert.equal(res.body.erased, true);
  });
});
