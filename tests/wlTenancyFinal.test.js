/**
 * wl-fix lane BE-TEN, final review round (no database, model statics stubbed).
 *
 *  R1-1  requireFeature's owner branch (billing routes) honors the D11 pin
 *        (D36): a pinned session counts only the pinned org.
 *  R1-2  GET /api/workspaces/:id/members never hands the org roster to an
 *        'assigned' member (same rule as orgMemberController.listMembers).
 *  R1-3  org delete is refused while any open Stripe status is on the org
 *        (unpaid, paused, incomplete too), and the open-but-not-cancelable
 *        ones point to the billing portal.
 *
 * Run: node --test tests/wlTenancyFinal.test.js
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Workspace = require('../src/models/Workspace');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const FeatureFlag = require('../src/models/FeatureFlag');
const Subscription = require('../src/models/Subscription');
const User = require('../src/models/User');
const permissions = require('../src/middleware/permissions');
const workspaceController = require('../src/controllers/workspaceController');
const organizationController = require('../src/controllers/organizationController');
const orgTeardown = require('../src/services/orgTeardown');

const { ObjectId } = mongoose.Types;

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
async function runMw(mw, req) {
  const res = mockRes();
  let nexted = false;
  await mw(req, res, () => { nexted = true; });
  return { res, nexted };
}

const owner = new ObjectId();
const user = new ObjectId();
const staff = new ObjectId();
const orgA = new ObjectId();
const orgB = new ObjectId();
const wsId = new ObjectId();

// ─── R1-1 ────────────────────────────────────────────────────────

describe('R1-1 / D36: requireFeature owner branch honors the tenant pin', () => {
  function billingFlag() {
    stub(FeatureFlag, 'findOne', () => q({ key: 'billing', enabled: true, implemented: true, conditions: { allowedRoles: ['owner'] } }));
  }

  it('a pinned session counts only the pinned org', async () => {
    billingFlag();
    const filters = [];
    // U owns org B only. The pinned org X (orgA) is not theirs.
    stub(Organization, 'exists', async (f) => {
      filters.push(f);
      if (String(f.ownerId) !== String(user)) return null;
      if (f._id && String(f._id) !== String(orgB)) return null;
      return { _id: orgB };
    });
    const pinned = await runMw(permissions.requireFeature('billing'), { user: { userId: user, tenantOrgId: String(orgA) } });
    assert.equal(pinned.nexted, false);
    assert.equal(pinned.res.statusCode, 403);
    assert.equal(String(filters[0]._id), String(orgA), 'the owner check is scoped to the pinned org');

    const unpinned = await runMw(permissions.requireFeature('billing'), { user: { userId: user } });
    assert.equal(unpinned.nexted, true, 'no pin: unchanged, any owned org passes');
    assert.equal(filters[1]._id, undefined);
  });

  it('a pinned owner of the pinned org still passes', async () => {
    billingFlag();
    stub(Organization, 'exists', async (f) => (String(f._id) === String(orgA) && String(f.ownerId) === String(owner) ? { _id: orgA } : null));
    const out = await runMw(permissions.requireFeature('billing'), { user: { userId: owner, tenantOrgId: String(orgA) } });
    assert.equal(out.nexted, true);
  });
});

// ─── R1-2 ────────────────────────────────────────────────────────

describe('R1-2: GET workspace members refuses an assigned member', () => {
  function world(membership, grant) {
    stub(Workspace, 'findById', async () => ({ _id: wsId, organizationId: orgA, userId: owner, members: [] }));
    stub(Organization, 'findById', () => q({ _id: orgA, ownerId: owner }));
    stub(OrgMember, 'findMembershipByOrg', async () => membership);
    stub(WorkspaceMember, 'findMembership', async () => grant);
    stub(OrgMember, 'find', () => q([
      { userId: staff, email: 'staff1@agency.example', role: 'editor', accessScope: 'all' },
      { userId: user, email: 'client@x.example', role: 'editor', accessScope: 'assigned' },
    ]));
    stub(WorkspaceMember, 'find', () => q([{ userId: user, email: 'client@x.example', role: 'editor' }]));
    stub(User, 'findById', () => q({ email: 'owner@agency.example', profile: { name: 'Owner' } }));
  }
  const call = async (userId) => {
    const res = mockRes();
    await workspaceController.getMembers({ params: { workspaceId: String(wsId) }, user: { userId } }, res);
    return res;
  };

  for (const role of ['editor', 'admin']) {
    it(`an assigned ${role} with a grant gets 403 and no roster`, async () => {
      world({ userId: user, role, accessScope: 'assigned' }, { role, organizationId: orgA });
      const res = await call(user);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.error, 'You do not have access to the member list');
      assert.ok(!JSON.stringify(res.body).includes('@agency.example'));
    });
  }

  it('an all-scope editor and the owner still get the roster', async () => {
    world({ userId: staff, role: 'editor', accessScope: 'all' }, null);
    const res = await call(staff);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.owner.email, 'owner@agency.example');
    assert.equal(res.body.members.length, 2);

    const res2 = await call(owner);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.isOwner, true);
  });
});

// ─── R1-3 ────────────────────────────────────────────────────────

describe('R1-3: org delete is refused while a Stripe subscription is still open', () => {
  function setup(sub) {
    const team = { _id: orgB, ownerId: owner, isPersonal: false, deleteOne: async () => { throw new Error('must not delete'); } };
    stub(Organization, 'findById', async () => team);
    const filters = [];
    stub(Subscription, 'findOne', (f) => {
      filters.push(f);
      return q(sub && f.status.$in.includes(sub.status) ? sub : null);
    });
    stub(Workspace, 'countDocuments', async () => 0);
    stub(orgTeardown, 'teardownOrganization', async () => { throw new Error('teardown must not run'); });
    return filters;
  }
  const del = async () => {
    const res = mockRes();
    await organizationController.deleteOrganization({ params: { orgId: String(orgB) }, user: { userId: owner } }, res);
    return res;
  };

  for (const status of ['unpaid', 'paused', 'incomplete']) {
    it(`a '${status}' subscription blocks with ACTIVE_SUBSCRIPTION and points to the portal`, async () => {
      setup({ _id: new ObjectId(), planId: 'agency-monthly', status });
      const res = await del();
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.code, 'ACTIVE_SUBSCRIPTION');
      assert.match(res.body.error, /billing portal/);
    });
  }

  it("a 'past_due' subscription keeps the cancel copy", async () => {
    const filters = setup({ _id: new ObjectId(), planId: 'agency-monthly', status: 'past_due' });
    const res = await del();
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Cancel your subscription before deleting this organization.');
    assert.deepEqual(filters[0].stripeSubscriptionId, { $exists: true, $ne: null });
  });
});
