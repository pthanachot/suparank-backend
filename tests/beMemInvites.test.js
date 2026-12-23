/**
 * wl-fix lane BE-MEM: invites, roles, scope, email-change propagation, CRT-3.
 * Controllers driven directly against an in-memory MongoDB (standalone).
 * Mail, templates, tier config and base URLs are stubbed. No network.
 *
 *   D17 / MEM-11 / ISO-18   consent-only invites, same answer for every address
 *   D17 / MEM-12 / EML-3    throttles, sendFailed state, resend endpoint
 *   MEM-6 / WSP-7           an existing assigned member accepting gets the grants
 *   C10 / BRD-1 / RBR-1     invite lookup carries the brand
 *   MEM-4 / BIL-3           role change of an assigned member rewrites the grants
 *   MEM-5                   seat class = effective capability, scope flip checked
 *   MEM-8 / WSP-8           clients stay clients
 *   CRT-3                   owner notice when a connector's owner leaves
 *   critic                  email change follows into OrgMember / WorkspaceMember / Invite
 *   D11 / ISO-19 / MEM-14   tenant scope, id validation, impersonation guards
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'be-mem-test-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// Stub mail + templates BEFORE loading modules that destructure them at import.
const emailService = require('../src/utils/emailService');
const sent = [];
let mailFail = false;
emailService.sendEmail = async (opts) => {
  if (mailFail) throw new Error('smtp down');
  sent.push(opts);
  return { messageId: 'test' };
};
const portal = require('../src/controllers/emailPortalController');
const realApplyCustomTemplate = portal.applyCustomTemplate;
const templated = [];
const stubApply = async (trigger, o, orgId) => {
  if (!o.data) return;
  templated.push({ trigger, orgId: orgId || null, data: { ...o.data } });
  o.subject = `T:${trigger}`;
  o.html = `<a href="${o.data.acceptUrl || o.data.verifyUrl || ''}">go</a>`;
  delete o.data;
};
portal.applyCustomTemplate = stubApply;

const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const Invite = require('../src/models/Invite');
const InviteEmailLog = require('../src/models/InviteEmailLog');
const AuditLog = require('../src/models/AuditLog');
const GscConnection = require('../src/models/GscConnection');
const domainService = require('../src/services/domainService');
const tierService = require('../src/services/tierService');
const brandService = require('../src/services/brandService');
const notificationService = require('../src/services/notificationService');
const seatService = require('../src/services/seatService');
const inviteService = require('../src/services/inviteService');
const emailChange = require('../src/services/emailChange');
const orgMember = require('../src/controllers/orgMemberController');
const inviteController = require('../src/controllers/inviteController');

const real = {
  baseUrl: domainService.resolveBaseUrl,
  baseUrlReq: domainService.resolveBaseUrlFromRequest,
  tier: tierService.getOrgTierConfig,
  brandForOrg: brandService.getBrandForOrg,
  accountBrand: brandService.resolveAccountBrandOrg,
  emit: notificationService.emit,
};

let config;
const emitted = [];

before(async () => {
  await connect();
  await Promise.all([User.init(), Organization.init(), OrgMember.init(), WorkspaceMember.init(), Workspace.init(), Invite.init(), InviteEmailLog.init()]);
  domainService.resolveBaseUrl = async () => 'https://app.test';
  domainService.resolveBaseUrlFromRequest = async () => 'https://app.test';
  tierService.getOrgTierConfig = async () => ({ config, tier: 'pro' });
  notificationService.emit = async (n) => { emitted.push(n); return n; };
});

after(async () => {
  domainService.resolveBaseUrl = real.baseUrl;
  domainService.resolveBaseUrlFromRequest = real.baseUrlReq;
  tierService.getOrgTierConfig = real.tier;
  brandService.getBrandForOrg = real.brandForOrg;
  brandService.resolveAccountBrandOrg = real.accountBrand;
  notificationService.emit = real.emit;
  await disconnect();
  try { emailService._transporter?.close?.(); } catch { /* ignore */ }
});

beforeEach(async () => {
  await clear();
  sent.length = 0;
  emitted.length = 0;
  templated.length = 0;
  mailFail = false;
  config = { displayName: 'Pro', maxSeats: 5, clientViewers: 10 };
  brandService.getBrandForOrg = real.brandForOrg;
  brandService.resolveAccountBrandOrg = async () => null;
});

let seq = 9000;
let wsSeq = 700000;
async function makeUser(over = {}) {
  seq++;
  return User.create({
    userId: seq,
    email: over.email || `u${seq}@example.com`,
    password: 'Correct-horse-1',
    verified: over.verified ?? true,
    status: over.status || 'active',
    profile: { name: over.name || `User ${seq}`, picture: over.picture || '' },
  });
}
async function makeOrg(owner, over = {}) {
  return Organization.create({ name: over.name || 'Acme Agency', slug: `acme-${seq++}`, ownerId: owner._id, isPersonal: false });
}
async function makeWs(org, owner, name = 'Client') {
  return Workspace.create({ workspaceNumber: wsSeq++, name: `${name} ${wsSeq}`, userId: owner._id, organizationId: org._id });
}
async function addMember(org, user, { role = 'editor', accessScope = 'all', grants = [] } = {}) {
  const m = await OrgMember.create({ organizationId: org._id, ownerId: org.ownerId, userId: user._id, email: user.email, role, accessScope, status: 'active' });
  for (const g of grants) {
    await WorkspaceMember.create({ workspaceId: g.ws._id, organizationId: org._id, userId: user._id, email: user.email, role: g.role, status: 'active' });
  }
  return m;
}
function res() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
function req(user, params = {}, body = {}, extra = {}) {
  return { params, body, query: {}, user: { userId: user._id, email: user.email, ...extra }, ip: '127.0.0.1', headers: {} };
}
async function call(handler, r) {
  const out = res();
  await handler(r, out);
  return out;
}
const flush = () => new Promise((r) => setTimeout(r, 30));
/** The notice runs after the answer: wait for its email, not for a fixed time. */
const mailArrives = async (to) => {
  for (let i = 0; i < 200 && !sent.some((x) => x.to === to); i += 1) await new Promise((r) => setTimeout(r, 25));
};

// ─── D17: consent invites ───────────────────────────────────────────────────

describe('D17 inviteMember: consent for every address', () => {
  test('a verified existing account gets a pending invite with no name or picture', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const target = await makeUser({ email: 'real@client.com', name: 'Real Person', picture: 'https://img.test/p.png' });

    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'Real@Client.com', role: 'viewer' }));
    assert.equal(r.statusCode, 201);
    assert.ok(r.body.invite);
    assert.equal(r.body.member, undefined);
    assert.equal(r.body.emailSent, true);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes('Real Person') && !text.includes('p.png'), 'no profile data before acceptance');
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: target._id }), 0);
    assert.ok(sent.some((m) => m.to === 'real@client.com' && /accept-invite\?token=[a-f0-9]{64}/.test(m.html)));
  });

  test('an unknown address gets the same answer shape', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    await makeUser({ email: 'known@client.com' });
    const a = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'known@client.com', role: 'viewer' }));
    const b = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'nobody@client.com', role: 'viewer' }));
    assert.equal(a.statusCode, b.statusCode);
    assert.deepEqual(Object.keys(a.body).sort(), Object.keys(b.body).sort());
    assert.deepEqual(Object.keys(a.body.invite).sort(), Object.keys(b.body.invite).sort());
  });

  test('a list of addresses is refused before anything is stored', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'a@x.com,b@y.com', role: 'viewer' }));
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'INVALID_EMAIL');
    assert.equal(await Invite.countDocuments({}), 0);
  });

  test('a send failure keeps the invite as sendFailed, answers 201 with a warning, and holds no seat', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    mailFail = true;
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'ed@client.com', role: 'editor' }));
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.emailSent, false);
    assert.equal(r.body.code, 'INVITE_EMAIL_FAILED');
    assert.match(r.body.warning, /Resend/);
    assert.equal(r.body.invite.sendFailed, true);
    const row = await Invite.findOne({ organizationId: org._id, email: 'ed@client.com' }).lean();
    assert.equal(row.sendFailed, true);
    const usage = await seatService.getSeatUsage(org._id);
    assert.equal(usage.seatsUsed, 1, 'owner only: a failed invite is not a phantom seat');

    const list = await call(orgMember.listMembers, req(owner, { orgId: String(org._id) }));
    assert.equal(list.body.invites.length, 1);
    assert.equal(list.body.invites[0].sendFailed, true);
  });

  test('re-inviting a pending invite at the seat cap does not count the row it replaces', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const first = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'ed@client.com', role: 'editor' }));
    assert.equal(first.statusCode, 201);
    // Seats are now full (owner + pending editor). Re-inviting the same person must still work.
    const again = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'ed@client.com', role: 'editor' }));
    assert.equal(again.statusCode, 201);
    const other = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'other@client.com', role: 'editor' }));
    assert.equal(other.statusCode, 429);
    assert.equal(other.body.quota.limitKey, 'maxSeats');
  });

  test('an existing member is still a 409', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const m = await makeUser({ email: 'm@client.com' });
    await addMember(org, m);
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'm@client.com', role: 'viewer' }));
    assert.equal(r.statusCode, 409);
  });
});

describe('D17 throttles', () => {
  test('one address gets at most 1 send plus 3 resends a day', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    for (let i = 0; i < 4; i++) {
      const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'c@client.com', role: 'viewer' }));
      assert.equal(r.statusCode, 201, `send ${i + 1}`);
    }
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'c@client.com', role: 'viewer' }));
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.code, 'INVITE_RESEND_LIMITED');
    assert.equal(sent.filter((m) => m.to === 'c@client.com').length, 4);
  });

  test('an org gets at most 100 invite emails a day, and a refused one stores nothing', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    config = { displayName: 'Agency', maxSeats: 15, clientViewers: null };
    const now = Date.now();
    await InviteEmailLog.insertMany(
      Array.from({ length: 100 }, (_, i) => ({ organizationId: org._id, email: `p${i}@x.com`, createdAt: new Date(now - 1000) }))
    );
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'new@client.com', role: 'viewer' }));
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.code, 'INVITE_RATE_LIMITED');
    assert.equal(await Invite.countDocuments({ email: 'new@client.com' }), 0);
    assert.equal(sent.length, 0);
    assert.equal(await InviteEmailLog.countDocuments({ organizationId: org._id }), 100, 'the refused attempt is not logged');
  });

  test('entries older than 24 h do not count', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    await InviteEmailLog.insertMany(
      Array.from({ length: 100 }, (_, i) => ({ organizationId: org._id, email: `p${i}@x.com`, createdAt: new Date(Date.now() - 25 * 3600 * 1000) }))
    );
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'new@client.com', role: 'viewer' }));
    assert.equal(r.statusCode, 201);
  });
});

describe('D17 resend endpoint', () => {
  test('resend rotates the token and clears sendFailed', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    mailFail = true;
    await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'c@client.com', role: 'viewer' }));
    const before = await Invite.findOne({ email: 'c@client.com' }).lean();
    mailFail = false;
    const r = await call(orgMember.resendInvite, req(owner, { orgId: String(org._id), inviteId: String(before._id) }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.emailSent, true);
    assert.equal(r.body.invite.sendFailed, false);
    const afterRow = await Invite.findById(before._id).lean();
    assert.notEqual(afterRow.tokenHash, before.tokenHash);
    assert.equal(afterRow.sendFailed, false);
    const m = sent.find((x) => x.to === 'c@client.com').html.match(/token=([a-f0-9]{64})/);
    assert.equal(Invite.hashToken(m[1]), afterRow.tokenHash, 'the mailed link is the live one');
  });

  test('a failed resend of a delivered invite keeps the earlier link working', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'c@client.com', role: 'viewer' }));
    const before = await Invite.findOne({ email: 'c@client.com' }).lean();
    mailFail = true;
    const r = await call(orgMember.resendInvite, req(owner, { orgId: String(org._id), inviteId: String(before._id) }));
    // R2-6: nothing was saved, so this is a 409 with its own code, not "saved".
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'INVITE_EMAIL_FAILED_UNCHANGED');
    assert.equal(r.body.emailSent, false);
    assert.equal(r.body.invite.sendFailed, false);
    const afterRow = await Invite.findById(before._id).lean();
    assert.equal(afterRow.tokenHash, before.tokenHash);
    assert.equal(afterRow.sendFailed, false);
  });

  test('resending a delivered invite at the cap is allowed, a failed one must fit the cap', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'a@client.com', role: 'editor' }));
    const a = await Invite.findOne({ email: 'a@client.com' }).lean();
    const ok = await call(orgMember.resendInvite, req(owner, { orgId: String(org._id), inviteId: String(a._id) }));
    assert.equal(ok.statusCode, 200, 'delivered invite already holds its seat');

    // b failed to send (holds nothing), then the last seat is taken by a.
    await Invite.updateOne({ _id: a._id }, { $set: { sendFailed: false } });
    await Invite.create({ email: 'b@client.com', organizationId: org._id, role: 'editor', accessScope: 'all', tokenHash: 'x'.repeat(64), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000), sendFailed: true });
    const b = await Invite.findOne({ email: 'b@client.com' }).lean();
    const refused = await call(orgMember.resendInvite, req(owner, { orgId: String(org._id), inviteId: String(b._id) }));
    assert.equal(refused.statusCode, 429);
  });

  test('a malformed or unknown invite id is a 400 or 404, not a 500 (ISO-19)', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const bad = await call(orgMember.resendInvite, req(owner, { orgId: String(org._id), inviteId: 'abc' }));
    assert.equal(bad.statusCode, 400);
    const revokeBad = await call(orgMember.revokeInvite, req(owner, { orgId: String(org._id), inviteId: 'abc' }));
    assert.equal(revokeBad.statusCode, 400);
    const missing = await call(orgMember.resendInvite, req(owner, { orgId: String(org._id), inviteId: String(new mongoose.Types.ObjectId()) }));
    assert.equal(missing.statusCode, 404);
  });

  test('a non-owner admin cannot resend or revoke an admin invite', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const admin = await makeUser();
    await addMember(org, admin, { role: 'admin' });
    await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'boss@client.com', role: 'admin' }));
    const inv = await Invite.findOne({ email: 'boss@client.com' }).lean();
    const r1 = await call(orgMember.resendInvite, req(admin, { orgId: String(org._id), inviteId: String(inv._id) }));
    assert.equal(r1.statusCode, 403);
    const r2 = await call(orgMember.revokeInvite, req(admin, { orgId: String(org._id), inviteId: String(inv._id) }));
    assert.equal(r2.statusCode, 403);
    assert.equal(await Invite.countDocuments({ _id: inv._id }), 1);
  });
});

// ─── Acceptance and in-app consent ──────────────────────────────────────────

describe('acceptance (MEM-6 / WSP-7) and the in-app invite list', () => {
  test('an existing assigned client accepting a second invite gets the new workspace', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner, 'W1');
    const w2 = await makeWs(org, owner, 'W2');
    const client = await makeUser({ email: 'client@shop.com' });
    await addMember(org, client, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'client' }] });
    await Invite.create({ email: 'client@shop.com', organizationId: org._id, role: 'client', accessScope: 'assigned', workspaceIds: [w2._id], tokenHash: 'h'.repeat(64), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    const inv = await Invite.findOne({ email: 'client@shop.com' });

    const r = await call(inviteController.acceptMyInvite, req(client, { inviteId: String(inv._id) }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.alreadyMember, true);
    const grants = await WorkspaceMember.find({ organizationId: org._id, userId: client._id }).lean();
    assert.deepEqual(grants.map((g) => g.role).sort(), ['client', 'client']);
    assert.equal(await Invite.countDocuments({}), 0);
  });

  test('GET /invites/mine lists delivered invites for a verified email only, filtered to the tenant', async () => {
    const ownerA = await makeUser();
    const orgA = await makeOrg(ownerA, { name: 'A' });
    const ownerB = await makeUser();
    const orgB = await makeOrg(ownerB, { name: 'B' });
    const me = await makeUser({ email: 'me@x.com' });
    const base = { email: 'me@x.com', role: 'viewer', accessScope: 'all', invitedBy: ownerA._id, expiresAt: new Date(Date.now() + 86400000) };
    await Invite.create({ ...base, organizationId: orgA._id, tokenHash: '1'.repeat(64) });
    await Invite.create({ ...base, organizationId: orgB._id, tokenHash: '2'.repeat(64), sendFailed: true });

    const all = await call(inviteController.listMyInvites, req(me));
    assert.equal(all.body.invites.length, 1);
    assert.equal(all.body.invites[0].orgName, 'A');

    const scoped = await call(inviteController.listMyInvites, req(me, {}, {}, { tenantOrgId: String(orgB._id) }));
    assert.equal(scoped.body.invites.length, 0);

    const unverified = await makeUser({ email: 'u@x.com', verified: false });
    await Invite.create({ ...base, email: 'u@x.com', organizationId: orgA._id, tokenHash: '3'.repeat(64) });
    const none = await call(inviteController.listMyInvites, req(unverified));
    assert.equal(none.body.invites.length, 0);
    const refused = await call(inviteController.acceptMyInvite, req(unverified, { inviteId: String((await Invite.findOne({ email: 'u@x.com' }))._id) }));
    assert.equal(refused.statusCode, 403);
  });

  test("another person's invite cannot be accepted or declined by id", async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const me = await makeUser({ email: 'me@x.com' });
    await Invite.create({ email: 'other@x.com', organizationId: org._id, role: 'viewer', accessScope: 'all', tokenHash: '4'.repeat(64), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    const inv = await Invite.findOne({ email: 'other@x.com' });
    assert.equal((await call(inviteController.acceptMyInvite, req(me, { inviteId: String(inv._id) }))).statusCode, 404);
    assert.equal((await call(inviteController.declineMyInvite, req(me, { inviteId: String(inv._id) }))).statusCode, 404);
    assert.equal(await Invite.countDocuments({}), 1);
  });

  test('declining removes the invite', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const me = await makeUser({ email: 'me@x.com' });
    await Invite.create({ email: 'me@x.com', organizationId: org._id, role: 'viewer', accessScope: 'all', tokenHash: '5'.repeat(64), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    const inv = await Invite.findOne({ email: 'me@x.com' });
    const r = await call(inviteController.declineMyInvite, req(me, { inviteId: String(inv._id) }));
    assert.equal(r.statusCode, 200);
    assert.equal(await Invite.countDocuments({}), 0);
    assert.equal(await OrgMember.countDocuments({}), 0);
  });
});

// ─── C10 lookup brand ───────────────────────────────────────────────────────

describe('C10 GET /api/invites/lookup brand', () => {
  async function seedInvite() {
    const owner = await makeUser();
    const org = await makeOrg(owner, { name: 'Acme Insights' });
    const raw = 'c'.repeat(64);
    await Invite.create({ email: 'client@shop.com', organizationId: org._id, role: 'client', accessScope: 'assigned', workspaceIds: [], tokenHash: Invite.hashToken(raw), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    return { org, raw };
  }

  test('platform brand when the org has no custom brand', async () => {
    const { raw } = await seedInvite();
    const out = res();
    await inviteController.lookupInvite({ query: { token: raw } }, out);
    assert.equal(out.statusCode, 200);
    assert.equal(out.body.orgName, 'Acme Insights');
    assert.equal(out.body.brand.isCustom, false);
    assert.equal(out.body.brand.productName, 'SupaRank');
  });

  test('the inviting org brand when it is custom, with only display-safe fields', async () => {
    const { org, raw } = await seedInvite();
    brandService.getBrandForOrg = async (id) => {
      assert.equal(String(id), String(org._id));
      return {
        brand: { isCustom: true, productName: 'Acme SEO', logoUrl: 'https://cdn.acme.test/l.png', logoIconUrl: '', faviconUrl: '', primaryColor: '#00aa55', termsUrl: 'https://acme.test/terms', privacyUrl: 'https://acme.test/privacy', supportEmail: '', emailFromName: 'Acme', hideAttribution: true },
        entitled: true,
        config: { secret: 'never' },
      };
    };
    const out = res();
    await inviteController.lookupInvite({ query: { token: raw } }, out);
    assert.deepEqual(out.body.brand, {
      isCustom: true,
      productName: 'Acme SEO',
      logoUrl: 'https://cdn.acme.test/l.png',
      logoIconUrl: '',
      faviconUrl: '',
      primaryColor: '#00aa55',
      termsUrl: 'https://acme.test/terms',
      privacyUrl: 'https://acme.test/privacy',
      supportEmail: '',
    });
  });

  test('a brand lookup failure falls back to the platform brand', async () => {
    const { raw } = await seedInvite();
    brandService.getBrandForOrg = async () => { throw new Error('db down'); };
    const out = res();
    await inviteController.lookupInvite({ query: { token: raw } }, out);
    assert.equal(out.statusCode, 200);
    assert.equal(out.body.brand.isCustom, false);
  });
});

// ─── Roles and scope ────────────────────────────────────────────────────────

describe('MEM-4 / BIL-3 changeRole for assigned members', () => {
  test('demoting an assigned editor rewrites every workspace grant', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const w2 = await makeWs(org, owner);
    const e = await makeUser();
    const m = await addMember(org, e, { role: 'editor', accessScope: 'assigned', grants: [{ ws: w1, role: 'editor' }, { ws: w2, role: 'editor' }] });
    const r = await call(orgMember.changeRole, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { role: 'viewer' }));
    assert.equal(r.statusCode, 200);
    const grants = await WorkspaceMember.find({ userId: e._id }).lean();
    assert.deepEqual(grants.map((g) => g.role), ['viewer', 'viewer']);
    assert.equal((await OrgMember.findById(m._id).lean()).role, 'viewer');
    assert.equal((await seatService.getSeatUsage(org._id)).seatsUsed, 1, 'the seat is free again');
  });

  test("'client' works for assigned members (org row floors to viewer) and is refused org-wide", async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const v = await makeUser();
    const m = await addMember(org, v, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'viewer' }] });
    const r = await call(orgMember.changeRole, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { role: 'client' }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.member.isClient, true);
    assert.equal((await WorkspaceMember.findOne({ userId: v._id }).lean()).role, 'client');
    assert.equal((await OrgMember.findById(m._id).lean()).role, 'viewer');

    const all = await makeUser();
    const m2 = await addMember(org, all, { role: 'viewer' });
    const r2 = await call(orgMember.changeRole, req(owner, { orgId: String(org._id), memberId: String(m2._id) }, { role: 'client' }));
    assert.equal(r2.statusCode, 400);
    assert.equal(r2.body.code, 'CLIENT_NEEDS_ASSIGNED_SCOPE');
  });

  test('promoting an assigned client to editor is seat checked', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    await addMember(org, await makeUser(), { role: 'editor' }); // seats: owner + 1 = full
    const c = await makeUser();
    const m = await addMember(org, c, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'client' }] });
    const r = await call(orgMember.changeRole, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { role: 'editor' }));
    assert.equal(r.statusCode, 429);
    assert.equal((await WorkspaceMember.findOne({ userId: c._id }).lean()).role, 'client', 'nothing written');
  });

  test('a non-owner admin cannot change a member who holds a workspace-admin grant', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const admin = await makeUser();
    await addMember(org, admin, { role: 'admin' });
    const wa = await makeUser();
    const m = await addMember(org, wa, { role: 'editor', accessScope: 'assigned', grants: [{ ws: w1, role: 'admin' }] });
    const r = await call(orgMember.changeRole, req(admin, { orgId: String(org._id), memberId: String(m._id) }, { role: 'viewer' }));
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'OWNER_ONLY');
  });
});

describe('MEM-5 / MEM-8 / WSP-8 scope and workspace grants', () => {
  test("a client cannot be made org-wide without convertClient", async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const c = await makeUser();
    const m = await addMember(org, c, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'client' }] });
    const r = await call(orgMember.updateMemberScope, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { accessScope: 'all' }));
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'CLIENT_SCOPE');
    assert.equal((await OrgMember.findById(m._id).lean()).accessScope, 'assigned');
    const ok = await call(orgMember.updateMemberScope, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { accessScope: 'all', convertClient: true }));
    assert.equal(ok.statusCode, 200);
    assert.equal((await OrgMember.findById(m._id).lean()).accessScope, 'all');
  });

  test("activating an 'all' viewer's inert editor grants is seat checked and leaves the scope unchanged on 429", async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    await addMember(org, await makeUser(), { role: 'editor' }); // seats full
    const v = await makeUser();
    const m = await addMember(org, v, { role: 'viewer', accessScope: 'all', grants: [{ ws: w1, role: 'editor' }] });
    assert.equal((await seatService.getSeatUsage(org._id)).seatsUsed, 2, "inert grants of an 'all' viewer do not count");
    const r = await call(orgMember.updateMemberScope, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { accessScope: 'assigned' }));
    assert.equal(r.statusCode, 429);
    assert.equal((await OrgMember.findById(m._id).lean()).accessScope, 'all');
  });

  test('scope and grants in one request; a seat refusal writes neither', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const v = await makeUser();
    const m = await addMember(org, v, { role: 'viewer' });
    const r = await call(orgMember.updateMemberScope, req(owner, { orgId: String(org._id), memberId: String(m._id) }, {
      accessScope: 'assigned',
      assignments: [{ workspaceId: String(w1._id), role: 'editor' }],
    }));
    assert.equal(r.statusCode, 200);
    const row = await OrgMember.findById(m._id).lean();
    assert.equal(row.accessScope, 'assigned');
    assert.equal(row.role, 'editor', 'seat class synced');
    assert.equal((await WorkspaceMember.findOne({ userId: v._id }).lean()).role, 'editor');

    const v2 = await makeUser();
    const m2 = await addMember(org, v2, { role: 'viewer' }); // seats now full (owner + v)
    const r2 = await call(orgMember.updateMemberScope, req(owner, { orgId: String(org._id), memberId: String(m2._id) }, {
      accessScope: 'assigned',
      assignments: [{ workspaceId: String(w1._id), role: 'editor' }],
    }));
    assert.equal(r2.statusCode, 429);
    assert.equal((await OrgMember.findById(m2._id).lean()).accessScope, 'all');
    assert.equal(await WorkspaceMember.countDocuments({ userId: v2._id }), 0);
  });

  test('client grants never mix with team roles; turning a client into staff needs convertClient', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const w2 = await makeWs(org, owner);
    const c = await makeUser();
    const m = await addMember(org, c, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'client' }] });
    const p = { orgId: String(org._id), memberId: String(m._id) };
    const mixed = await call(orgMember.setMemberWorkspaces, req(owner, p, { assignments: [{ workspaceId: String(w1._id), role: 'client' }, { workspaceId: String(w2._id), role: 'viewer' }] }));
    assert.equal(mixed.statusCode, 400);
    assert.equal(mixed.body.code, 'MIXED_CLIENT_ROLES');
    const asViewer = await call(orgMember.setMemberWorkspaces, req(owner, p, { assignments: [{ workspaceId: String(w1._id), role: 'viewer' }] }));
    assert.equal(asViewer.statusCode, 409);
    assert.equal(asViewer.body.code, 'CLIENT_ROLE_CHANGE');
    const both = await call(orgMember.setMemberWorkspaces, req(owner, p, { assignments: [{ workspaceId: String(w1._id), role: 'client' }, { workspaceId: String(w2._id), role: 'client' }] }));
    assert.equal(both.statusCode, 200);
    assert.equal(both.body.member.isClient, true);
    assert.equal(await WorkspaceMember.countDocuments({ userId: c._id, role: 'client' }), 2);
  });

  test('a malformed workspace id is a 400, not a 500 (ISO-19)', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const v = await makeUser();
    const m = await addMember(org, v, { role: 'viewer', accessScope: 'assigned' });
    const r = await call(orgMember.setMemberWorkspaces, req(owner, { orgId: String(org._id), memberId: String(m._id) }, { assignments: [{ workspaceId: 'x', role: 'viewer' }] }));
    assert.equal(r.statusCode, 400);
    const inv = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'c@x.com', role: 'client', accessScope: 'assigned', workspaceIds: ['x'] }));
    assert.equal(inv.statusCode, 400);
  });

  test('listMembers locks by effective class and marks clients', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const w1 = await makeWs(org, owner);
    const first = await makeUser();
    await addMember(org, first, { role: 'editor' });
    // Desynced row: org role viewer but an editor grant. Effective class = seat.
    const sneaky = await makeUser();
    await addMember(org, sneaky, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'editor' }] });
    const client = await makeUser();
    await addMember(org, client, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'client' }] });

    const r = await call(orgMember.listMembers, req(owner, { orgId: String(org._id) }));
    const byUser = Object.fromEntries(r.body.members.map((m) => [String(m.userId), m]));
    assert.equal(byUser[String(sneaky._id)].seatClass, 'seat');
    assert.equal(byUser[String(sneaky._id)].locked, true, 'over the 1 editor slot');
    assert.equal(byUser[String(first._id)].locked, false);
    assert.equal(byUser[String(client._id)].isClient, true);
    assert.equal(byUser[String(client._id)].locked, false);
  });
});

// ─── D11 tenant scope + MEM-14 route guards ─────────────────────────────────

describe('tenant scope and impersonation guards', () => {
  test('a tenant-pinned session gets TENANT_SCOPE for another org', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const r = await call(orgMember.listMembers, req(owner, { orgId: String(org._id) }, {}, { tenantOrgId: String(new mongoose.Types.ObjectId()) }));
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'TENANT_SCOPE');
    const same = await call(orgMember.listMembers, req(owner, { orgId: String(org._id) }, {}, { tenantOrgId: String(org._id) }));
    assert.equal(same.statusCode, 200);
  });

  test('every member mutation route is guarded by denyImpersonation', () => {
    const router = require('../src/routes/orgRoutes');
    const denyImpersonation = require('../src/middleware/denyImpersonation');
    const want = [
      ['post', '/organizations/:orgId/members'],
      ['put', '/organizations/:orgId/members/:memberId/role'],
      ['put', '/organizations/:orgId/members/:memberId/scope'],
      ['put', '/organizations/:orgId/members/:memberId/workspaces'],
      ['delete', '/organizations/:orgId/members/:memberId'],
      ['delete', '/organizations/:orgId/invites/:inviteId'],
      ['post', '/organizations/:orgId/invites/:inviteId/resend'],
      ['post', '/organizations/:orgId/transfer-ownership'],
      ['post', '/organizations/:orgId/leave'],
    ];
    for (const [method, path] of want) {
      const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
      assert.ok(layer, `${method} ${path} exists`);
      assert.ok(layer.route.stack.some((s) => s.handle === denyImpersonation), `${method} ${path} denies impersonation`);
    }
  });

  test('impersonated sessions are refused on the invite accept routes', () => {
    const router = require('../src/routes/inviteRoutes');
    const denyImpersonation = require('../src/middleware/denyImpersonation');
    for (const path of ['/accept', '/mine/:inviteId/accept', '/mine/:inviteId/decline']) {
      const layer = router.stack.find((l) => l.route && l.route.path === path);
      assert.ok(layer.route.stack.some((s) => s.handle === denyImpersonation), path);
    }
  });
});

// ─── CRT-3 connector notice ─────────────────────────────────────────────────

describe('CRT-3 owner notice when a connector leaves', () => {
  test('removing the member who connected Search Console tells the owner, connection untouched', async () => {
    const owner = await makeUser({ email: 'owner@agency.com' });
    const org = await makeOrg(owner);
    const bob = await makeUser({ email: 'bob@agency.com' });
    const m = await addMember(org, bob, { role: 'editor' });
    await GscConnection.create({ organizationId: org._id, connectedBy: bob._id, refreshToken: 'rt', googleEmail: 'bob@gmail.com' });

    const r = await call(orgMember.removeMember, req(owner, { orgId: String(org._id), memberId: String(m._id) }));
    assert.equal(r.statusCode, 200);
    await mailArrives('owner@agency.com');
    const mail = sent.find((x) => x.to === 'owner@agency.com');
    assert.ok(mail, 'owner emailed');
    assert.match(mail.html, /Google Search Console/);
    assert.match(mail.html, /settings\/integrations/);
    assert.ok(!/SupaRank/.test(mail.html + mail.subject), 'no platform name in tenant mail');
    assert.equal(emitted.length, 1);
    assert.equal(String(emitted[0].userId), String(owner._id));
    assert.ok(await AuditLog.exists({ organizationId: org._id, action: 'integration.connector_departed' }));
    assert.equal((await GscConnection.findOne({ organizationId: org._id }).lean()).refreshToken, 'rt', 'not disconnected');
  });

  test('leaving: the owner is refused, a member leaves and the notice runs', async () => {
    const owner = await makeUser({ email: 'owner@agency.com' });
    const org = await makeOrg(owner);
    const own = await call(orgMember.leaveOrganization, req(owner, { orgId: String(org._id) }));
    assert.equal(own.statusCode, 400);
    assert.equal(own.body.code, 'OWNER_CANNOT_LEAVE');

    const w1 = await makeWs(org, owner);
    const sue = await makeUser({ email: 'sue@agency.com' });
    await addMember(org, sue, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'viewer' }] });
    await GscConnection.create({ organizationId: org._id, connectedBy: sue._id, refreshToken: 'rt' });
    const r = await call(orgMember.leaveOrganization, req(sue, { orgId: String(org._id) }));
    assert.equal(r.statusCode, 200);
    assert.equal(await OrgMember.countDocuments({ userId: sue._id }), 0);
    assert.equal(await WorkspaceMember.countDocuments({ userId: sue._id }), 0);
    await mailArrives('owner@agency.com');
    assert.ok(sent.some((x) => x.to === 'owner@agency.com'));
  });

  test('no notice when the departing member connected nothing', async () => {
    const owner = await makeUser({ email: 'owner@agency.com' });
    const org = await makeOrg(owner);
    const bob = await makeUser();
    const m = await addMember(org, bob);
    await call(orgMember.removeMember, req(owner, { orgId: String(org._id), memberId: String(m._id) }));
    await flush();
    assert.equal(sent.length, 0);
    assert.equal(emitted.length, 0);
  });
});

// ─── Email change propagation + D14 brand ───────────────────────────────────

describe('email change follows into memberships and invites', () => {
  test('confirmEmailChange rewrites OrgMember, WorkspaceMember and pending invites', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const org2Owner = await makeUser();
    const org2 = await makeOrg(org2Owner);
    const w1 = await makeWs(org, owner);
    const u = await User.findById((await makeUser({ email: 'old@x.com' }))._id);
    await addMember(org, u, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: w1, role: 'client' }] });
    const inv = { role: 'viewer', accessScope: 'all', invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) };
    await Invite.create({ ...inv, email: 'old@x.com', organizationId: org2._id, tokenHash: '6'.repeat(64) });
    // org already invited the new address too: the old-address invite is dropped.
    const org3Owner = await makeUser();
    const org3 = await makeOrg(org3Owner);
    await Invite.create({ ...inv, email: 'old@x.com', organizationId: org3._id, tokenHash: '7'.repeat(64) });
    await Invite.create({ ...inv, email: 'new@x.com', organizationId: org3._id, tokenHash: '8'.repeat(64) });

    const raw = 'd'.repeat(64);
    await User.updateOne({ _id: u._id }, { $set: { pendingEmail: 'new@x.com', pendingEmailTokenHash: emailChange._hashToken(raw), pendingEmailExpires: new Date(Date.now() + 60000), pendingEmailTokenVersion: u.tokenVersion || 0 } });
    const updated = await emailChange.confirmEmailChange(raw);
    assert.ok(updated);
    assert.equal((await OrgMember.findOne({ userId: u._id }).lean()).email, 'new@x.com');
    assert.equal((await WorkspaceMember.findOne({ userId: u._id }).lean()).email, 'new@x.com');
    assert.equal(await Invite.countDocuments({ email: 'old@x.com' }), 0);
    assert.equal(await Invite.countDocuments({ email: 'new@x.com', organizationId: org2._id }), 1);
    assert.equal(await Invite.countDocuments({ email: 'new@x.com', organizationId: org3._id }), 1);
  });

  test('D14: email-change mail uses the account brand through the account_notice trigger', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const u = await User.findById((await makeUser({ email: 'client@x.com' }))._id);
    brandService.resolveAccountBrandOrg = async () => org._id;
    brandService.getBrandForOrg = async () => ({ brand: { isCustom: true, productName: 'Acme SEO', supportEmail: '' }, entitled: true });
    domainService.resolveBaseUrl = async () => 'https://app.acme.test';
    try {
      await emailChange.requestEmailChange(u, 'client2@x.com', { headers: {}, user: { userId: u._id } });
      await flush();
    } finally {
      domainService.resolveBaseUrl = async () => 'https://app.test';
    }
    const notice = sent.find((m) => m.to === 'client@x.com');
    assert.ok(notice);
    assert.equal(String(notice.orgId), String(org._id), 'sent through the org brand');
    const call = templated.find((t) => t.trigger === 'account_notice');
    assert.ok(call, 'the notice uses the non-overridable account_notice trigger');
    assert.equal(String(call.orgId), String(org._id));
    assert.equal(call.data.headline, 'Email change requested');
    assert.match(call.data.message, /client2@x\.com/);
    assert.ok(!/SupaRank|support@suparank/i.test(JSON.stringify(call.data)), 'no platform identity');
    const verify = sent.find((m) => m.to === 'client2@x.com');
    assert.equal(String(verify.orgId), String(org._id));
    assert.match(verify.html, /https:\/\/app\.acme\.test\/verify-email\?token=/, 'link on the brand org domain');
  });

  test('D14: the confirm notice to the old address uses account_notice and the account brand', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const u = await User.findById((await makeUser({ email: 'old2@x.com' }))._id);
    brandService.resolveAccountBrandOrg = async () => org._id;
    brandService.getBrandForOrg = async () => ({ brand: { isCustom: true, productName: 'Acme SEO', supportEmail: 'help@acme.test' }, entitled: true });
    const raw = 'e'.repeat(64);
    await User.updateOne({ _id: u._id }, { $set: { pendingEmail: 'new2@x.com', pendingEmailTokenHash: emailChange._hashToken(raw), pendingEmailExpires: new Date(Date.now() + 60000), pendingEmailTokenVersion: u.tokenVersion || 0 } });
    assert.ok(await emailChange.confirmEmailChange(raw));
    await flush();
    const notice = sent.find((m) => m.to === 'old2@x.com');
    assert.ok(notice, 'old address told');
    assert.equal(String(notice.orgId), String(org._id));
    const call = templated.find((t) => t.trigger === 'account_notice');
    assert.equal(call.data.headline, 'Your login email was changed');
    assert.match(call.data.message, /new2@x\.com/);
  });

  test('D14: platform accounts keep SupaRank and its support address (real template)', async () => {
    const u = await User.findById((await makeUser({ email: 'solo@x.com' }))._id);
    portal.applyCustomTemplate = realApplyCustomTemplate;
    try {
      await emailChange.requestEmailChange(u, 'solo2@x.com', { headers: {} });
      await flush();
      await flush();
    } finally {
      portal.applyCustomTemplate = stubApply;
    }
    const notice = sent.find((m) => m.to === 'solo@x.com');
    assert.ok(notice);
    assert.equal(notice.subject, 'SupaRank: Email change requested');
    assert.match(notice.html, /support@suparank\.ai/);
    assert.match(notice.html, /solo2@x\.com/);
    assert.equal(notice.orgId, undefined);
  });
});

// Keep inviteService exports honest for other lanes (BE-SAAS auto-provision).
test('inviteService exposes the D17 helpers', () => {
  for (const k of ['createInvite', 'resendInvite', 'acceptInvite', 'listPendingInvitesForUser', 'InviteError']) {
    assert.ok(inviteService[k], k);
  }
  assert.equal(inviteService.INVITE_EMAILS_PER_ORG_PER_DAY, 100);
  assert.equal(inviteService.MAX_RESENDS_PER_DAY, 3);
});

// ─── Integration round (wl-fix) ─────────────────────────────────────────────

describe('integration: ISO-16 lock check after authorization', () => {
  test('the PUT :memberId routes carry no pre-auth lock middleware', () => {
    const router = require('../src/routes/orgRoutes');
    for (const path of ['/organizations/:orgId/members/:memberId/role', '/organizations/:orgId/members/:memberId/scope', '/organizations/:orgId/members/:memberId/workspaces']) {
      const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.put);
      assert.ok(layer, path);
      // denyImpersonation + the handler only.
      assert.equal(layer.route.stack.length, 2, `${path} has no extra middleware`);
    }
  });

  test('an outsider gets 403 access, never RESOURCE_LOCKED, for a locked member id', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const m = await addMember(org, await makeUser(), { role: 'editor' });
    await OrgMember.updateOne({ _id: m._id }, { $set: { locked: true } });
    const outsider = await makeUser();
    for (const handler of [orgMember.changeRole, orgMember.updateMemberScope, orgMember.setMemberWorkspaces]) {
      const r = await call(handler, req(outsider, { orgId: String(org._id), memberId: String(m._id) }, { role: 'viewer', accessScope: 'all', assignments: [] }));
      assert.equal(r.statusCode, 403);
      assert.notEqual(r.body.code, 'RESOURCE_LOCKED');
    }
  });

  test('the owner still gets RESOURCE_LOCKED for a locked member, and nothing changes', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const m = await addMember(org, await makeUser(), { role: 'editor' });
    await OrgMember.updateOne({ _id: m._id }, { $set: { locked: true } });
    const params = { orgId: String(org._id), memberId: String(m._id) };
    const role = await call(orgMember.changeRole, req(owner, params, { role: 'viewer' }));
    assert.equal(role.statusCode, 403);
    assert.equal(role.body.code, 'RESOURCE_LOCKED');
    assert.equal(role.body.locked, true);
    const scope = await call(orgMember.updateMemberScope, req(owner, params, { accessScope: 'assigned' }));
    assert.equal(scope.body.code, 'RESOURCE_LOCKED');
    const ws = await call(orgMember.setMemberWorkspaces, req(owner, params, { assignments: [] }));
    assert.equal(ws.body.code, 'RESOURCE_LOCKED');
    const after = await OrgMember.findById(m._id).lean();
    assert.equal(after.role, 'editor');
    assert.equal(after.accessScope, 'all');
  });

  test('removing a locked member is still allowed', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const m = await addMember(org, await makeUser(), { role: 'editor' });
    await OrgMember.updateOne({ _id: m._id }, { $set: { locked: true } });
    const r = await call(orgMember.removeMember, req(owner, { orgId: String(org._id), memberId: String(m._id) }));
    assert.equal(r.statusCode, 200);
  });
});

describe('integration: routes wired for other lanes', () => {
  const routeLayer = (router, method, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);

  test('email template preview and test send (BE-EML, D26)', () => {
    const router = require('../src/routes/orgRoutes');
    const ctrl = require('../src/controllers/tenantEmailTemplateController');
    const denyImpersonation = require('../src/middleware/denyImpersonation');
    const preview = routeLayer(router, 'post', '/organizations/:orgId/email-templates/:triggerId/preview');
    assert.ok(preview, 'preview route');
    assert.equal(preview.route.stack.at(-1).handle, ctrl.previewEmailTemplate);
    const testSend = routeLayer(router, 'post', '/organizations/:orgId/email-templates/:triggerId/test');
    assert.ok(testSend, 'test send route');
    assert.equal(testSend.route.stack.at(-1).handle, ctrl.sendTestEmailTemplate);
    assert.ok(testSend.route.stack.some((s) => s.handle === denyImpersonation));
    // Behind the whiteLabelEmail flag like the other template routes.
    assert.equal(testSend.route.stack.length, 3);
    assert.equal(preview.route.stack.length, 2);
  });

  test('console client detach (BE-SAAS, ISO-5)', () => {
    const router = require('../src/routes/orgRoutes');
    const ctrl = require('../src/controllers/agencyConsoleController');
    const denyImpersonation = require('../src/middleware/denyImpersonation');
    const layer = routeLayer(router, 'post', '/organizations/:orgId/console/clients/:workspaceId/detach');
    assert.ok(layer);
    assert.equal(layer.route.stack.at(-1).handle, ctrl.detachClient);
    assert.ok(layer.route.stack.some((s) => s.handle === denyImpersonation));
    assert.equal(layer.route.stack.length, 3, 'saasMode flag + denyImpersonation + handler');
  });
});

describe('integration: MEM-10 stale grants', () => {
  test('listMembers hides and does not count a grant on a workspace that left the org', async () => {
    config = { displayName: 'Pro', maxSeats: 2, clientViewers: 10 }; // owner + 1 editor seat
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const otherOwner = await makeUser();
    const other = await makeOrg(otherOwner);
    const kept = await makeWs(org, owner, 'Kept');
    const moved = await makeWs(org, owner, 'Moved');
    const staff = await makeUser();
    await addMember(org, await makeUser(), { role: 'editor' }); // takes the editor seat
    // An assigned viewer whose only editor grant is on a workspace that moved away.
    await addMember(org, staff, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: kept, role: 'viewer' }, { ws: moved, role: 'editor' }] });
    await Workspace.updateOne({ _id: moved._id }, { $set: { organizationId: other._id } });

    const r = await call(orgMember.listMembers, req(owner, { orgId: String(org._id) }));
    assert.equal(r.statusCode, 200);
    const row = r.body.members.find((m) => String(m.userId) === String(staff._id));
    assert.deepEqual(row.workspaceAssignments.map((g) => String(g.workspaceId)), [String(kept._id)]);
    assert.equal(row.seatClass, 'viewer');
    assert.equal(row.locked, false, 'not locked against the editor seat');

    const usage = await seatService.getSeatUsage(org._id);
    assert.equal(usage.seatsUsed, 2, 'owner + editor; the stale grant is not a seat');
    assert.equal(usage.viewersUsed, 1);
  });

  test('a stale workspace-admin grant does not make the member an admin target', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const adminUser = await makeUser();
    await addMember(org, adminUser, { role: 'admin' });
    const gone = await makeWs(org, owner, 'Gone');
    const kept = await makeWs(org, owner, 'Kept');
    const target = await makeUser();
    const t = await addMember(org, target, { role: 'viewer', accessScope: 'assigned', grants: [{ ws: kept, role: 'viewer' }, { ws: gone, role: 'admin' }] });
    await Workspace.deleteOne({ _id: gone._id });
    const r = await call(orgMember.setMemberWorkspaces, req(adminUser, { orgId: String(org._id), memberId: String(t._id) }, { assignments: [{ workspaceId: String(kept._id), role: 'viewer' }] }));
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  });
});

describe('integration: D4 past_due keeps purchased seats', () => {
  test('extra seats bought on a past_due subscription still count while dunning', async () => {
    const Subscription = require('../src/models/Subscription');
    config = { displayName: 'Pro', maxSeats: 1, clientViewers: 10 }; // owner only, +1 bought
    const owner = await makeUser();
    const org = await makeOrg(owner);
    await Subscription.create({ organizationId: org._id, userId: owner._id, planId: 'pro-monthly', status: 'past_due', pastDueSince: new Date(), currentPeriodStart: new Date(), purchasedExtraSeats: 1 });
    const ed = await makeUser();
    await addMember(org, ed, { role: 'editor' });
    const r = await call(orgMember.listMembers, req(owner, { orgId: String(org._id) }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.members[0].locked, false, 'the bought seat still covers the editor');
  });
});

describe('integration: invites while the owner is pending deletion (ORG-2)', () => {
  test('new invites and resends are paused with 409 OWNER_PENDING_DELETION', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const admin = await makeUser();
    await addMember(org, admin, { role: 'admin' });
    const inv = await Invite.create({ email: 'p@x.com', organizationId: org._id, role: 'viewer', accessScope: 'all', tokenHash: '9'.repeat(64), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    await User.updateOne({ _id: owner._id }, { $set: { status: 'pending_deletion' } });

    const r = await call(orgMember.inviteMember, req(admin, { orgId: String(org._id) }, { email: 'new@x.com', role: 'viewer' }));
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'OWNER_PENDING_DELETION');
    assert.equal(await Invite.countDocuments({ email: 'new@x.com' }), 0);
    assert.equal(sent.length, 0);

    const rs = await call(orgMember.resendInvite, req(admin, { orgId: String(org._id), inviteId: String(inv._id) }));
    assert.equal(rs.statusCode, 409);
    assert.equal(rs.body.code, 'OWNER_PENDING_DELETION');
  });
});

describe('integration: AUTH-1 accepting an invite as an existing account', () => {
  async function seed(email) {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const raw = require('crypto').randomBytes(32).toString('hex');
    await Invite.create({ email, organizationId: org._id, role: 'viewer', accessScope: 'all', tokenHash: Invite.hashToken(raw), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    return { org, raw };
  }

  test('an account that owns no org is marked invite-joined and skips onboarding', async () => {
    const me = await makeUser({ email: 'joiner@x.com' });
    const { org, raw } = await seed('joiner@x.com');
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }));
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.joinedViaInvite, true);
    const u = await User.findById(me._id).lean();
    assert.equal(u.joinedViaInvite, true);
    assert.ok(u.onboarding.skippedAt instanceof Date);
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: me._id }), 1);
  });

  test('an account that owns an org is left alone', async () => {
    const me = await makeUser({ email: 'owner2@x.com' });
    await makeOrg(me);
    const { raw } = await seed('owner2@x.com');
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.joinedViaInvite, false);
    const u = await User.findById(me._id).lean();
    assert.equal(u.joinedViaInvite, false);
    assert.equal(u.onboarding?.skippedAt, undefined);
  });

  test('a completed onboarding keeps its state', async () => {
    const me = await makeUser({ email: 'done@x.com' });
    await User.updateOne({ _id: me._id }, { $set: { 'onboarding.completed': true } });
    const { raw } = await seed('done@x.com');
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }));
    assert.equal(r.statusCode, 200);
    const u = await User.findById(me._id).lean();
    assert.equal(u.joinedViaInvite, true);
    assert.equal(u.onboarding.skippedAt, undefined);
  });

  test('the in-app accept marks the account the same way', async () => {
    const me = await makeUser({ email: 'inapp@x.com' });
    await seed('inapp@x.com');
    const inv = await Invite.findOne({ email: 'inapp@x.com' });
    const r = await call(inviteController.acceptMyInvite, req(me, { inviteId: String(inv._id) }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.joinedViaInvite, true);
  });

  test('a tenant-pinned session cannot accept another org invite', async () => {
    const me = await makeUser({ email: 'pin@x.com' });
    const { raw } = await seed('pin@x.com');
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }, { tenantOrgId: String(new mongoose.Types.ObjectId()) }));
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'TENANT_SCOPE');
    assert.equal(await OrgMember.countDocuments({ userId: me._id }), 0);
  });

  test('lookup returns the inviting org app URL (AUTH-11)', async () => {
    const { raw } = await seed('look@x.com');
    domainService.resolveBaseUrl = async () => 'https://app.acme.test';
    try {
      const out = res();
      await inviteController.lookupInvite({ query: { token: raw } }, out);
      assert.equal(out.statusCode, 200);
      assert.equal(out.body.appUrl, 'https://app.acme.test');
    } finally {
      domainService.resolveBaseUrl = async () => 'https://app.test';
    }
  });
});

describe('integration: CRT-3 in-app notice type is stored', () => {
  test("'integration.reconnect' is a valid Notification type", () => {
    const Notification = require('../src/models/Notification');
    const { NOTIFICATION_TYPE } = require('../src/services/connectorDeparture');
    assert.ok(Notification.NOTIFICATION_TYPES.includes(NOTIFICATION_TYPE));
    const doc = new Notification({ userId: new mongoose.Types.ObjectId(), type: NOTIFICATION_TYPE, title: 'Reconnect your data sources' });
    assert.equal(doc.validateSync(), undefined);
  });
});

describe('integration: backfill OrgMember.ownerId after legacy transfers', () => {
  test('dry run reports, apply re-points rows and removes the owner row; idempotent', async () => {
    const { backfillOrgMemberOwner } = require('../src/scripts/backfillOrgMemberOwner');
    const oldOwner = await makeUser();
    const newOwner = await makeUser();
    const org = await makeOrg(newOwner);
    const ws = await makeWs(org, newOwner);
    const m1 = await addMember(org, await makeUser());
    const ownerRow = await addMember(org, newOwner, { role: 'editor', accessScope: 'assigned', grants: [{ ws, role: 'editor' }] });
    await OrgMember.updateMany({ organizationId: org._id }, { $set: { ownerId: oldOwner._id } });
    const healthyOrg = await makeOrg(oldOwner);
    await addMember(healthyOrg, await makeUser());
    const quiet = () => {};

    const dry = await backfillOrgMemberOwner({ log: quiet });
    assert.equal(dry.repointed, 2);
    assert.equal(dry.ownerRowsRemoved, 1);
    assert.equal(String((await OrgMember.findById(m1._id).lean()).ownerId), String(oldOwner._id), 'dry run writes nothing');

    const applied = await backfillOrgMemberOwner({ apply: true, log: quiet });
    assert.equal(applied.ownerRowsRemoved, 1);
    assert.equal(String((await OrgMember.findById(m1._id).lean()).ownerId), String(newOwner._id));
    assert.equal(await OrgMember.countDocuments({ _id: ownerRow._id }), 0);
    assert.equal(await WorkspaceMember.countDocuments({ organizationId: org._id, userId: newOwner._id }), 0);
    assert.ok(await OrgMember.findMembership(newOwner._id, m1.userId), 'ownerId-keyed lookup works again');

    const again = await backfillOrgMemberOwner({ apply: true, log: quiet });
    assert.equal(again.repointed, 0);
    assert.equal(again.ownerRowsRemoved, 0);
  });
});

describe('integration: MEM-16 a pending admin invite is owner-managed', () => {
  test('a non-owner admin cannot replace it by re-inviting the address; the owner can', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const admin = await makeUser();
    await addMember(org, admin, { role: 'admin' });
    const first = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'boss@x.com', role: 'admin' }));
    assert.equal(first.statusCode, 201);

    const r = await call(orgMember.inviteMember, req(admin, { orgId: String(org._id) }, { email: 'boss@x.com', role: 'viewer' }));
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'OWNER_ONLY');
    assert.equal((await Invite.findOne({ email: 'boss@x.com' }).lean()).role, 'admin', 'unchanged');

    const ok = await call(orgMember.inviteMember, req(admin, { orgId: String(org._id) }, { email: 'staff@x.com', role: 'editor' }));
    assert.equal(ok.statusCode, 201, 'other invites still work for the admin');
  });
});

// ─── Final review round (R2-2, R2-6, R2-7, R5-4, R2-8) ─────────────────────

describe('final review: R2-2 apostrophe addresses can be invited', () => {
  test("an address signup accepts (john.o'neil@company.com) can be invited", async () => {
    const { isSingleEmailAddress } = require('../src/validators/authValidators');
    assert.equal(isSingleEmailAddress("john.o'neil@company.com"), true, 'signup accepts it');
    assert.equal(inviteService.isValidInviteEmail("john.o'neil@company.com"), true);

    const owner = await makeUser();
    const org = await makeOrg(owner);
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: "John.O'Neil@Company.com", role: 'viewer' }));
    assert.equal(r.statusCode, 201, JSON.stringify(r.body));
    assert.equal(r.body.invite.email, "john.o'neil@company.com");
    assert.ok(sent.some((m) => m.to === "john.o'neil@company.com"));
  });

  test('lists, display names and broken addresses are still refused', () => {
    for (const bad of ['a@x.com,b@y.com', 'a@x.com;b@y.com', '"A" <a@x.com>', 'a b@x.com', 'nope', 'a@b', `${'a'.repeat(320)}@x.com`]) {
      assert.equal(inviteService.isValidInviteEmail(bad), false, bad);
    }
  });
});

describe('final review: R2-6 a failed re-invite that kept the earlier invite says so', () => {
  test('changing a live viewer invite to admin with a mail failure answers 409 and keeps the viewer invite', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const first = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'alice@x.com', role: 'viewer' }));
    assert.equal(first.statusCode, 201);
    const before = await Invite.findOne({ email: 'alice@x.com' }).lean();

    mailFail = true;
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'alice@x.com', role: 'admin' }));
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'INVITE_EMAIL_FAILED_UNCHANGED');
    assert.equal(r.body.emailSent, false);
    assert.equal(r.body.invite.role, 'viewer', 'the body shows the invite that is really kept');
    assert.equal(r.body.invite.sendFailed, false, 'the earlier link still works');
    assert.match(r.body.error, /viewer invite still works/);
    assert.ok(!/saved/i.test(r.body.error), 'never claims the change was saved');
    assert.ok(!/[;—]/.test(r.body.error), 'no semicolons or em dashes');

    const row = await Invite.findById(before._id).lean();
    assert.equal(row.role, 'viewer');
    assert.equal(row.tokenHash, before.tokenHash);
    assert.equal(row.sendFailed, false);

    await flush();
    const audit = await AuditLog.findOne({ organizationId: org._id, action: 'invite.resend' }).lean();
    assert.ok(audit, 'the failed attempt is audited');
    assert.equal(audit.meta.role, 'viewer', 'audit records the role that was kept');
    assert.equal(audit.meta.unchanged, true);
  });

  test('a failed re-invite with no working link still answers 201 with the saved warning', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    mailFail = true;
    await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'bob@x.com', role: 'viewer' }));
    const r = await call(orgMember.inviteMember, req(owner, { orgId: String(org._id) }, { email: 'bob@x.com', role: 'editor' }));
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.code, 'INVITE_EMAIL_FAILED');
    assert.equal(r.body.invite.role, 'editor');
    assert.equal((await Invite.findOne({ email: 'bob@x.com' }).lean()).role, 'editor');
  });
});

describe('final review: R2-7 accepting an undelivered (sendFailed) invite re-checks capacity', () => {
  async function seedFailed(org, owner, email, role = 'editor') {
    const raw = require('crypto').randomBytes(32).toString('hex');
    await Invite.create({ email, organizationId: org._id, role, accessScope: 'all', tokenHash: Invite.hashToken(raw), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000), sendFailed: true });
    return raw;
  }

  test('a full org refuses the token with 409 INVITE_NO_CAPACITY and adds nobody', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const raw = await seedFailed(org, owner, 'late@x.com');
    // The free seat went to someone else meanwhile.
    await addMember(org, await makeUser(), { role: 'editor' });

    const me = await makeUser({ email: 'late@x.com' });
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }));
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'INVITE_NO_CAPACITY');
    assert.ok(!/[;—]/.test(r.body.error));
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: me._id }), 0);
    assert.equal(await Invite.countDocuments({ email: 'late@x.com' }), 1, 'the invite stays for a later resend');
  });

  test('the signup path (inviteService.acceptInvite) refuses the same way', async () => {
    config = { displayName: 'Standard', maxSeats: 1, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const raw = await seedFailed(org, owner, 'new@x.com');
    const me = await makeUser({ email: 'new@x.com' });
    const invite = await inviteService.findValidInvite(raw);
    await assert.rejects(inviteService.acceptInvite(invite, me), (err) => err.code === 'INVITE_NO_CAPACITY');
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id }), 0);
  });

  test('with room the undelivered invite is accepted, and delivered invites are never re-checked', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 3 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const raw = await seedFailed(org, owner, 'fits@x.com');
    const me = await makeUser({ email: 'fits@x.com' });
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }));
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: me._id }), 1);

    // A delivered invite already holds its seat: accepted even at the cap.
    const raw2 = require('crypto').randomBytes(32).toString('hex');
    await Invite.create({ email: 'held@x.com', organizationId: org._id, role: 'viewer', accessScope: 'all', tokenHash: Invite.hashToken(raw2), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 1 };
    const held = await makeUser({ email: 'held@x.com' });
    const r2 = await call(inviteController.acceptInvite, req(held, {}, { token: raw2 }));
    assert.equal(r2.statusCode, 200);
  });

  test('an existing member who stays in the same class is not re-checked', async () => {
    config = { displayName: 'Standard', maxSeats: 2, clientViewers: 1 };
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const me = await makeUser({ email: 'viewer@x.com' });
    await addMember(org, me, { role: 'viewer' }); // viewers full
    const raw = await seedFailed(org, owner, 'viewer@x.com', 'viewer');
    const r = await call(inviteController.acceptInvite, req(me, {}, { token: raw }));
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.alreadyMember, true);
  });
});

describe('final review: R5-4 invite lookup on a tenant host', () => {
  const realResolveTenant = domainService.resolveTenantFromRequest;
  let tenantAnswer = null;
  before(() => {
    domainService.resolveTenantFromRequest = async (r, opts) => {
      if (tenantAnswer instanceof Error) {
        if (opts?.strict) throw tenantAnswer;
        return null;
      }
      return tenantAnswer;
    };
  });
  after(() => { domainService.resolveTenantFromRequest = realResolveTenant; });
  beforeEach(() => { tenantAnswer = null; });

  async function seed(name) {
    const owner = await makeUser();
    const org = await makeOrg(owner, { name });
    const raw = require('crypto').randomBytes(32).toString('hex');
    await Invite.create({ email: `c${seq}@shop.com`, organizationId: org._id, role: 'viewer', accessScope: 'all', tokenHash: Invite.hashToken(raw), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000) });
    return { org, raw };
  }
  const lookup = async (raw, host) => {
    const out = res();
    await inviteController.lookupInvite({ query: { token: raw }, headers: host ? { 'x-tenant-host': host } : {} }, out);
    return out;
  };

  test("another org's invite on a tenant host answers 404 exactly like an unknown token", async () => {
    const { org: acme } = await seed('Acme');
    const { raw: otherRaw } = await seed('Other Agency');
    tenantAnswer = { hostname: 'app.acme.test', orgId: String(acme._id) };
    const r = await lookup(otherRaw, 'app.acme.test');
    const unknown = await lookup('f'.repeat(64), 'app.acme.test');
    assert.equal(r.statusCode, 404);
    assert.deepEqual(r.body, unknown.body);
    assert.ok(!JSON.stringify(r.body).includes('Other Agency'));
  });

  test("the tenant's own invite is answered with its appUrl", async () => {
    const { org: acme, raw } = await seed('Acme');
    tenantAnswer = { hostname: 'app.acme.test', orgId: String(acme._id) };
    domainService.resolveBaseUrl = async (id) => (String(id) === String(acme._id) ? 'https://app.acme.test' : 'https://app.test');
    try {
      const r = await lookup(raw, 'app.acme.test');
      assert.equal(r.statusCode, 200);
      assert.equal(r.body.orgName, 'Acme');
      assert.equal(r.body.appUrl, 'https://app.acme.test');
    } finally {
      domainService.resolveBaseUrl = async () => 'https://app.test';
    }
  });

  test('on the platform host any valid invite is answered, with the inviting org appUrl to move to', async () => {
    const { org, raw } = await seed('Acme');
    domainService.resolveBaseUrl = async (id) => (String(id) === String(org._id) ? 'https://app.acme.test' : 'https://app.test');
    try {
      const r = await lookup(raw, '');
      assert.equal(r.statusCode, 200);
      assert.equal(r.body.appUrl, 'https://app.acme.test');
    } finally {
      domainService.resolveBaseUrl = async () => 'https://app.test';
    }
  });

  test('a failed tenant lookup is a 503, not a guess (D11b)', async () => {
    const { raw } = await seed('Acme');
    tenantAnswer = Object.assign(new Error('db down'), { code: 'TENANT_LOOKUP_FAILED' });
    const r = await lookup(raw, 'app.acme.test');
    assert.equal(r.statusCode, 503);
    assert.equal(r.body.code, 'TENANT_LOOKUP_FAILED');
  });
});

describe('final review: R2-8 /api/invites/mine is tenant-pinned', () => {
  test("a tenant-pinned session cannot decline another org's invite, and its own is declined", async () => {
    const ownerA = await makeUser();
    const orgA = await makeOrg(ownerA, { name: 'A' });
    const ownerB = await makeUser();
    const orgB = await makeOrg(ownerB, { name: 'B' });
    const me = await makeUser({ email: 'pinned@x.com' });
    const base = { email: 'pinned@x.com', role: 'viewer', accessScope: 'all', expiresAt: new Date(Date.now() + 86400000) };
    const invA = await Invite.create({ ...base, organizationId: orgA._id, invitedBy: ownerA._id, tokenHash: '6'.repeat(64) });
    const invB = await Invite.create({ ...base, organizationId: orgB._id, invitedBy: ownerB._id, tokenHash: '7'.repeat(64) });
    const pin = { tenantOrgId: String(orgB._id) };

    const refused = await call(inviteController.declineMyInvite, req(me, { inviteId: String(invA._id) }, {}, pin));
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.body.code, 'TENANT_SCOPE');
    assert.equal(await Invite.countDocuments({ _id: invA._id }), 1, 'untouched');

    const acceptRefused = await call(inviteController.acceptMyInvite, req(me, { inviteId: String(invA._id) }, {}, pin));
    assert.equal(acceptRefused.statusCode, 403);
    assert.equal(acceptRefused.body.code, 'TENANT_SCOPE');

    const list = await call(inviteController.listMyInvites, req(me, {}, {}, pin));
    assert.deepEqual(list.body.invites.map((i) => i.orgName), ['B']);

    const ok = await call(inviteController.declineMyInvite, req(me, { inviteId: String(invB._id) }, {}, pin));
    assert.equal(ok.statusCode, 200);
    assert.equal(await Invite.countDocuments({ _id: invB._id }), 0);
  });

  test('the in-app routes require a login and refuse impersonation on accept and decline', () => {
    const router = require('../src/routes/inviteRoutes');
    const find = (method, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    const names = (layer) => layer.route.stack.map((s) => s.name || s.handle.name);
    const list = find('get', '/mine');
    const accept = find('post', '/mine/:inviteId/accept');
    const decline = find('post', '/mine/:inviteId/decline');
    assert.ok(list && accept && decline, 'routes exist');
    assert.ok(names(list).includes('authenticateToken'));
    for (const layer of [accept, decline]) {
      assert.ok(names(layer).includes('authenticateToken'));
      assert.ok(layer.route.stack.length >= 3, 'auth + denyImpersonation + handler');
    }
  });
});
