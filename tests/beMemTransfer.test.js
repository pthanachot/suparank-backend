/**
 * wl-fix lane BE-MEM: D18 ownership transfer (MEM-13, ORG-3, BIL-20, ORG-12).
 * Real transactions: an in-memory MongoDB replica set (tests/aiTracker/helpers/db).
 * Stripe and mail are stubbed. No network.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'be-mem-transfer-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const emailService = require('../src/utils/emailService');
const sent = [];
emailService.sendEmail = async (opts) => {
  sent.push(opts);
  return { messageId: 'test' };
};

const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./aiTracker/helpers/db');

const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const Subscription = require('../src/models/Subscription');
const AuditLog = require('../src/models/AuditLog');
const { OrgLock } = require('../src/services/orgLock');
const tierService = require('../src/services/tierService');
const domainService = require('../src/services/domainService');
const stripeService = require('../src/services/stripeService');
const orgMember = require('../src/controllers/orgMemberController');

const real = {
  tier: tierService.getOrgTierConfig,
  baseUrl: domainService.resolveBaseUrl,
  custUpdate: stripeService.stripe.customers.update,
  stripeKey: process.env.STRIPE_SECRET_KEY,
};
let config;
const stripeCalls = [];

before(async () => {
  await connect();
  await Promise.all([User.init(), Organization.init(), OrgMember.init(), WorkspaceMember.init(), Workspace.init(), Subscription.init(), OrgLock.init()]);
  tierService.getOrgTierConfig = async () => ({ config, tier: 'pro' });
  domainService.resolveBaseUrl = async () => 'https://app.test';
  stripeService.stripe.customers.update = async (id, params) => {
    stripeCalls.push({ id, params });
    return { id };
  };
  process.env.STRIPE_SECRET_KEY = 'sk_test_stub';
});

after(async () => {
  tierService.getOrgTierConfig = real.tier;
  domainService.resolveBaseUrl = real.baseUrl;
  stripeService.stripe.customers.update = real.custUpdate;
  if (real.stripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = real.stripeKey;
  await disconnect();
  try { emailService._transporter?.close?.(); } catch { /* ignore */ }
});

beforeEach(async () => {
  await clear();
  sent.length = 0;
  stripeCalls.length = 0;
  config = { displayName: 'Pro', maxSeats: 5, clientViewers: 10 };
});

let seq = 52000;
let wsSeq = 820000;
async function makeUser(over = {}) {
  seq++;
  return User.create({
    userId: seq,
    email: over.email || `t${seq}@example.com`,
    password: 'Correct-horse-1',
    verified: true,
    status: over.status || 'active',
    profile: { name: over.name || `User ${seq}` },
  });
}
async function makeOrg(owner, over = {}) {
  return Organization.create({ name: 'Acme Agency', slug: `acme-t-${seq++}`, ownerId: owner._id, isPersonal: false, ...over });
}
async function addMember(org, user, { role = 'editor', accessScope = 'all', locked = false, status = 'active' } = {}) {
  return OrgMember.create({ organizationId: org._id, ownerId: org.ownerId, userId: user._id, email: user.email, role, accessScope, locked, status });
}
function res() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
async function transfer(caller, org, newOwnerMemberId, extra = {}) {
  const out = res();
  await orgMember.transferOwnership(
    { params: { orgId: String(org._id) }, body: { newOwnerMemberId: newOwnerMemberId && String(newOwnerMemberId) }, user: { userId: caller._id, email: caller.email, ...extra }, ip: '127.0.0.1', headers: {} },
    out
  );
  return out;
}
const flush = () => new Promise((r) => setTimeout(r, 30));

describe('D18 transferOwnership', () => {
  test('moves ownership atomically and hands billing over', async () => {
    const a = await makeUser({ email: 'a@agency.com', name: 'Ann' });
    const org = await makeOrg(a, { stripeCustomerId: 'cus_org' });
    const b = await makeUser({ email: 'b@agency.com', name: 'Ben' });
    const c = await makeUser();
    const bRow = await addMember(org, b, { role: 'editor', accessScope: 'assigned' });
    await addMember(org, c, { role: 'viewer' });
    const ws = await Workspace.create({ workspaceNumber: wsSeq++, name: 'W', userId: a._id, organizationId: org._id });
    await WorkspaceMember.create({ workspaceId: ws._id, organizationId: org._id, userId: b._id, email: b.email, role: 'editor' });
    await Subscription.create({ organizationId: org._id, userId: a._id, planId: 'agency-monthly', status: 'active', stripeCustomerId: 'cus_sub' });

    const r = await transfer(a, org, bRow._id);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.oldOwnerRole, 'admin');

    const after = await Organization.findById(org._id).lean();
    assert.equal(String(after.ownerId), String(b._id));
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: b._id }), 0, 'owner is implicit');
    assert.equal(await WorkspaceMember.countDocuments({ organizationId: org._id, userId: b._id }), 0, 'no leftover grants');
    const aRow = await OrgMember.findOne({ organizationId: org._id, userId: a._id }).lean();
    assert.equal(aRow.role, 'admin');
    assert.equal(aRow.accessScope, 'all');
    assert.equal(aRow.status, 'active');
    const owners = await OrgMember.distinct('ownerId', { organizationId: org._id });
    assert.deepEqual(owners.map(String), [String(b._id)], 'every OrgMember.ownerId re-pointed');

    const sub = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(String(sub.userId), String(b._id));
    assert.ok(sub.billingContactChangedAt instanceof Date, 'one-time billing notice flag');

    assert.equal(stripeCalls.length, 1);
    assert.equal(stripeCalls[0].id, 'cus_sub');
    assert.equal(stripeCalls[0].params.email, 'b@agency.com');
    assert.match(stripeCalls[0].params.name, /Ben/);

    await flush();
    assert.ok(sent.some((m) => m.to === 'b@agency.com' && /You now own/.test(m.subject)));
    assert.ok(sent.some((m) => m.to === 'a@agency.com' && /You transferred/.test(m.subject)));
    for (const m of sent) assert.ok(!/SupaRank/.test(m.html), 'no hardcoded product name');
    assert.ok(await AuditLog.exists({ organizationId: org._id, action: 'org.transfer_ownership' }));
  });

  test('the old owner becomes a viewer when no seat is free after the swap', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const a = await makeUser();
    const org = await makeOrg(a);
    const editor = await makeUser();
    await addMember(org, editor, { role: 'editor' }); // seats full: owner + editor
    const v = await makeUser();
    const vRow = await addMember(org, v, { role: 'viewer' });

    const r = await transfer(a, org, vRow._id);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.oldOwnerRole, 'viewer');
    assert.equal(r.body.oldOwnerLocked, false);
    assert.equal((await OrgMember.findOne({ organizationId: org._id, userId: a._id }).lean()).role, 'viewer');
  });

  test('refuses a locked, pending or suspended successor and a bad id', async () => {
    const a = await makeUser();
    const org = await makeOrg(a);
    const l = await makeUser();
    const lRow = await addMember(org, l, { locked: true });
    assert.equal((await transfer(a, org, lRow._id)).statusCode, 400);

    const p = await makeUser();
    const pRow = await addMember(org, p, { status: 'pending' });
    assert.equal((await transfer(a, org, pRow._id)).statusCode, 400);

    const s = await makeUser({ status: 'suspended' });
    const sRow = await addMember(org, s);
    const sr = await transfer(a, org, sRow._id);
    assert.equal(sr.statusCode, 400);
    assert.equal(sr.body.code, 'SUCCESSOR_NOT_ACTIVE');

    const bad = await transfer(a, org, 'not-an-id');
    assert.equal(bad.statusCode, 400);
    assert.equal(String((await Organization.findById(org._id).lean()).ownerId), String(a._id));
  });

  test('refuses while the owner account is pending deletion, and for non-owners', async () => {
    const a = await makeUser({ status: 'pending_deletion' });
    const org = await makeOrg(a);
    const b = await makeUser();
    const bRow = await addMember(org, b);
    const r = await transfer(a, org, bRow._id);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'OWNER_PENDING_DELETION');

    const nr = await transfer(b, org, bRow._id);
    assert.equal(nr.statusCode, 403);
  });

  test('a tenant-pinned session cannot transfer another org', async () => {
    const a = await makeUser();
    const org = await makeOrg(a);
    const b = await makeUser();
    const bRow = await addMember(org, b);
    const r = await transfer(a, org, bRow._id, { tenantOrgId: String(new mongoose.Types.ObjectId()) });
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'TENANT_SCOPE');
  });

  test('two concurrent transfers to different successors leave one consistent result (ORG-12)', async () => {
    const a = await makeUser();
    const org = await makeOrg(a);
    const b = await makeUser();
    const c = await makeUser();
    const bRow = await addMember(org, b);
    const cRow = await addMember(org, c);

    const [r1, r2] = await Promise.all([transfer(a, org, bRow._id), transfer(a, org, cRow._id)]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.equal(codes[0], 200, 'one transfer wins');
    assert.ok([403, 409].includes(codes[1]), `the other is refused cleanly, got ${codes[1]}`);

    const after = await Organization.findById(org._id).lean();
    const winner = String(after.ownerId);
    const loser = winner === String(b._id) ? c : b;
    assert.ok([String(b._id), String(c._id)].includes(winner));
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: loser._id }), 1, 'the losing successor keeps their membership');
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: a._id }), 1, 'the old owner is a member once');
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: after.ownerId }), 0);
  });

  test('D18b: a successor who already owns an org still receives ownership', async () => {
    const a = await makeUser();
    const org = await makeOrg(a);
    const b = await makeUser();
    await makeOrg(b, { name: 'B personal', isPersonal: true });
    const bRow = await addMember(org, b);
    const r = await transfer(a, org, bRow._id);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(String((await Organization.findById(org._id).lean()).ownerId), String(b._id));
    assert.equal(await Organization.countDocuments({ ownerId: b._id }), 2);
  });

  test('D18c: refused with 409 CONNECT_LINKED while a Connect account is linked, nothing changes', async () => {
    const a = await makeUser();
    const org = await makeOrg(a, { stripeConnectAccountId: 'acct_123' });
    const b = await makeUser();
    const bRow = await addMember(org, b);
    await Subscription.create({ organizationId: org._id, userId: a._id, planId: 'agency-monthly', status: 'active' });
    const r = await transfer(a, org, bRow._id);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'CONNECT_LINKED');
    assert.equal(r.body.error, 'Disconnect Stripe in Client billing before transferring ownership.');
    assert.equal(String((await Organization.findById(org._id).lean()).ownerId), String(a._id));
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: b._id }), 1);
    const sub = await Subscription.findOne({ organizationId: org._id }).lean();
    assert.equal(String(sub.userId), String(a._id));
    assert.ok(!sub.billingContactChangedAt, 'no billing notice');
    assert.equal(stripeCalls.length, 0);
  });

  test('D18c: a Connect link made after the pre-check stops the swap inside the transaction', async () => {
    const a = await makeUser();
    const org = await makeOrg(a);
    const b = await makeUser();
    const bRow = await addMember(org, b);
    // Link Connect between the pre-check read and the transaction.
    const realFindById = Organization.findById;
    let reads = 0;
    Organization.findById = function (...args) {
      const q = realFindById.apply(this, args);
      reads++;
      if (reads === 1) {
        const realLean = q.lean.bind(q);
        q.lean = (...l) => {
          const p = realLean(...l);
          return p.then(async (doc) => {
            await Organization.updateOne({ _id: org._id }, { $set: { stripeConnectAccountId: 'acct_late' } });
            return doc;
          });
        };
      }
      return q;
    };
    let r;
    try {
      r = await transfer(a, org, bRow._id);
    } finally {
      Organization.findById = realFindById;
    }
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'CONNECT_LINKED');
    assert.equal(String((await Organization.findById(org._id).lean()).ownerId), String(a._id));
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: b._id }), 1, 'rolled back');
  });

  test('D18d: billingContactChangedAt is set and an earlier dismissal is cleared', async () => {
    const a = await makeUser();
    const org = await makeOrg(a);
    const b = await makeUser();
    const bRow = await addMember(org, b);
    await Subscription.create({ organizationId: org._id, userId: a._id, planId: 'agency-monthly', status: 'active' });
    await Subscription.collection.updateOne({ organizationId: org._id }, { $set: { billingContactNoticeSeenAt: new Date(Date.now() - 60000) } });
    const before = Date.now();
    const r = await transfer(a, org, bRow._id);
    assert.equal(r.statusCode, 200);
    const sub = await Subscription.collection.findOne({ organizationId: org._id });
    assert.ok(sub.billingContactChangedAt instanceof Date);
    assert.ok(sub.billingContactChangedAt.getTime() >= before - 1000);
    assert.ok(!sub.billingContactNoticeSeenAt, 'the new owner sees the notice');
    assert.equal(String(sub.userId), String(b._id));
  });
});

describe('final review: D18e / R2-4 and R2-5', () => {
  test('D18e: a transferred personal org becomes a regular org, the new owner keeps one personal org', async () => {
    const a = await makeUser();
    const personal = await makeOrg(a, { name: "A's Organization", isPersonal: true });
    const b = await makeUser();
    await makeOrg(b, { name: "B's Organization", isPersonal: true });
    const bRow = await addMember(personal, b);

    const r = await transfer(a, personal, bRow._id);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const after = await Organization.findById(personal._id).lean();
    assert.equal(String(after.ownerId), String(b._id));
    assert.equal(after.isPersonal, false, 'no longer personal');
    assert.equal(await Organization.countDocuments({ ownerId: b._id, isPersonal: true }), 1, 'exactly one personal org');
    const aRow = await OrgMember.findOne({ organizationId: personal._id, userId: a._id }).lean();
    assert.equal(aRow.role, 'admin', 'the old owner keeps a membership');
  });

  test('D18e: a refused transfer leaves isPersonal unchanged', async () => {
    const a = await makeUser();
    const personal = await makeOrg(a, { name: 'Mine', isPersonal: true, stripeConnectAccountId: 'acct_x' });
    const b = await makeUser();
    const bRow = await addMember(personal, b);
    const r = await transfer(a, personal, bRow._id);
    assert.equal(r.statusCode, 409);
    assert.equal((await Organization.findById(personal._id).lean()).isPersonal, true);
  });

  test('R2-5: a successor who owns an org with the same name gets 409 ORG_NAME_TAKEN, nothing changes', async () => {
    const a = await makeUser();
    const org = await makeOrg(a, { name: 'My Organization', isPersonal: true });
    const b = await makeUser();
    await makeOrg(b, { name: 'My Organization', isPersonal: true });
    const bRow = await addMember(org, b);
    await Subscription.create({ organizationId: org._id, userId: a._id, planId: 'agency-monthly', status: 'active' });

    const r = await transfer(a, org, bRow._id);
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'ORG_NAME_TAKEN');
    assert.match(r.body.error, /Rename this organization/);
    assert.ok(!/[;—]/.test(r.body.error));

    const after = await Organization.findById(org._id).lean();
    assert.equal(String(after.ownerId), String(a._id), 'rolled back');
    assert.equal(after.isPersonal, true);
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: b._id }), 1);
    assert.equal(String((await Subscription.findOne({ organizationId: org._id }).lean()).userId), String(a._id));
    assert.equal(stripeCalls.length, 0);
  });
});
