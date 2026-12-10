/**
 * wl-fix BE-AUTH lane: tenant-pinned sessions and account emails.
 *
 *   D11  tid claim, Session.tenantOrgId, refresh keeps it, req.user.tenantOrgId,
 *        TENANT_ACCESS_DENIED for non-members without a pending invite
 *   D12  INVITE_REQUIRED for tenant signup (email, Google, signup code)
 *   D13  joinedViaInvite + onboarding skipped + welcome through the inviting org,
 *        login self-heal never gives invitees (or tenant logins) a Free org (CRT-2)
 *   D14  account emails carry the home org (reset code, security notices)
 *   C7   impersonation denylist enforced in authenticateToken
 *   AUTH-12 static Google guidance on tenant-host login failures
 *   AUTH-17 distinct codes for expired email-change and verify links
 *   D19  account deletion refused while an owned org has other members
 *
 * Real routers, validators, controllers and authenticateToken against an
 * in-memory MongoDB. The tenant resolver (C3), mail, templates and Google
 * verification are stubbed in-process.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ACCESS_TOKEN_SECRET = 'tenant-pin-access';
process.env.REFRESH_TOKEN_SECRET = 'tenant-pin-refresh';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.APP_URL = 'https://app.platform.test';

// ─── stubs that must exist before the controllers load ─────────────
const emailService = require('../src/utils/emailService');
let sent = [];
emailService.sendEmail = async (opts) => { sent.push(opts); return { messageId: 'x' }; };
emailService.sendVerificationCodeEmail = async (to, code, opts) => { sent.push({ to, code, opts, fallback: 'verify' }); };
emailService.sendPasswordResetCodeEmail = async (to, code, opts) => { sent.push({ to, code, opts, fallback: 'reset' }); };

// applyCustomTemplate is destructured by authController at load time.
const emailPortal = require('../src/controllers/emailPortalController');
const realApplyCustomTemplate = emailPortal.applyCustomTemplate;
let templates = [];
emailPortal.applyCustomTemplate = async (triggerId, opts, orgId = null) => {
  templates.push({ triggerId, orgId: orgId ? String(orgId) : null, data: { ...(opts.data || {}) } });
  opts.subject = `[${triggerId}]`;
  opts.html = '<p>x</p>';
};

const domainService = require('../src/services/domainService');
const tenants = new Map(); // hostname -> orgId string
// D11b / R1-6: models C3 in both modes. Lenient: every lookup error
// (database, flag, entitlement) reads as null. Strict: it throws a
// TenantLookupError. `lookupFails` is a database or entitlement error;
// `flagFails` is a customDomains flag read with no last good value.
// strictLookups counts strict lookups for a request that names a host.
let lookupFails = false;
let strictLookups = 0;
const flagService = require('../src/services/flagService');
const realIsFlagLive = flagService.isFlagLive;
let flagFails = false;
flagService.isFlagLive = async (key, opts) => {
  if (flagFails && opts && opts.strict) throw new Error('flag lookup failed');
  return realIsFlagLive(key, opts);
};
const realResolveTenantFromRequest = domainService.resolveTenantFromRequest;
domainService.resolveTenantFromRequest = async (req, { strict = false } = {}) => {
  const host = String((req && req.headers && req.headers['x-tenant-host']) || '').trim().toLowerCase();
  if (!host) return null;
  if (strict) strictLookups += 1;
  try {
    await flagService.isFlagLive('customDomains', { strict });
    if (lookupFails) throw new Error('db down');
  } catch (err) {
    if (strict) throw new domainService.TenantLookupError('Tenant lookup failed', err);
    return null;
  }
  return tenants.has(host) ? { hostname: host, orgId: tenants.get(host) } : null;
};
domainService.resolveBaseUrl = async (orgId) => {
  for (const [host, id] of tenants) if (id === String(orgId)) return `https://${host}`;
  return 'https://app.platform.test';
};

const brandService = require('../src/services/brandService');
const realBrand = { getBrandForOrg: brandService.getBrandForOrg, getPlatformBrand: brandService.getPlatformBrand };
let brands = new Map(); // orgId -> brand
brandService.getBrandForOrg = async (orgId) => ({ brand: brands.get(String(orgId)) || { productName: 'SupaRank', supportEmail: 'support@suparank.ai' } });
brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', supportEmail: 'support@suparank.ai' });

const orgBootstrapService = require('../src/services/orgBootstrapService');
let healCalls = [];
const realEnsure = orgBootstrapService.ensureUserHasOrg;
orgBootstrapService.ensureUserHasOrg = async (user) => { healCalls.push(String(user._id)); return null; };

const impersonationDenylist = require('../src/config/impersonationDenylist');
const realDenied = impersonationDenylist.isDeniedForImpersonation;

const authMiddleware = require('../src/middleware/auth');
let googlePayload = null;
const realVerifyGoogle = authMiddleware.verifyGoogleToken;
authMiddleware.verifyGoogleToken = async () => {
  if (!googlePayload) throw new Error('bad token');
  return { ...googlePayload };
};

const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('./helpers/memoryMongo');
const { authenticateToken } = authMiddleware;
const authRoutes = require('../src/routes/authRoutes');
const userRoutes = require('../src/routes/userRoutes');
const { generateTokens, generateAccessToken, generateRefreshToken, generateImpersonationToken } = require('../src/utils/jwt');
const tenantAccess = require('../src/services/tenantAccess');
const User = require('../src/models/User');
const Session = require('../src/models/Session');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Invite = require('../src/models/Invite');
const AuditLog = require('../src/models/AuditLog');
const VerificationCode = require('../src/models/VerificationCode');

// ─── harness ───────────────────────────────────────────────────────
let server;
let base;
let seq = 7100000;
const HOST = 'app.acme.test';
const OTHER_HOST = 'app.other.test';

before(async () => {
  await db.connect();
  await Promise.all([User.init(), Session.init(), Organization.init(), OrgMember.init(), Invite.init(), VerificationCode.init()]);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/users', userRoutes);
  app.get('/api/probe/me', authenticateToken, (req, res) => res.json({ tenantOrgId: req.user.tenantOrgId, impersonatedBy: req.user.impersonatedBy }));
  app.post('/api/probe/denied', authenticateToken, (req, res) => res.json({ ok: true }));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  authMiddleware.verifyGoogleToken = realVerifyGoogle;
  orgBootstrapService.ensureUserHasOrg = realEnsure;
  Object.assign(brandService, realBrand);
  impersonationDenylist.isDeniedForImpersonation = realDenied;
  domainService.resolveTenantFromRequest = realResolveTenantFromRequest;
  flagService.isFlagLive = realIsFlagLive;
  emailPortal.applyCustomTemplate = templateStub;
  server && server.close();
  await db.disconnect();
});

beforeEach(async () => {
  await db.clear();
  sent = [];
  templates = [];
  healCalls = [];
  googlePayload = null;
  tenants.clear();
  brands = new Map();
  impersonationDenylist.isDeniedForImpersonation = realDenied;
  lookupFails = false;
  flagFails = false;
  strictLookups = 0;
  emailPortal.applyCustomTemplate = templateStub;
});

const flush = () => new Promise((r) => setTimeout(r, 60));

async function call(method, path, { body, token, host } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(host ? { 'x-tenant-host': host } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

async function makeUser(over = {}) {
  const u = new User({
    userId: seq++,
    email: over.email || `u${seq}@example.test`,
    password: over.password === undefined ? 'Passw0rd!x' : over.password,
    verified: true,
    profile: { name: 'Test' },
    ...(over.extra || {}),
  });
  await u.save();
  return u;
}

async function makeOrg(owner, { host = null, personal = false, name = 'Acme' } = {}) {
  const org = await Organization.create({ name, slug: `org-${crypto.randomBytes(4).toString('hex')}`, ownerId: owner._id, isPersonal: personal });
  if (host) tenants.set(host, String(org._id));
  return org;
}

async function addMember(org, user, over = {}) {
  return OrgMember.create({ organizationId: org._id, ownerId: org.ownerId, userId: user._id, email: user.email, role: 'viewer', status: 'active', ...over });
}

async function makeInvite(org, email, over = {}) {
  const raw = crypto.randomBytes(32).toString('hex');
  await Invite.create({
    email,
    organizationId: org._id,
    role: 'viewer',
    accessScope: 'all',
    tokenHash: Invite.hashToken(raw),
    invitedBy: org.ownerId,
    expiresAt: new Date(Date.now() + 86400000),
    ...over,
  });
  return raw;
}

const decode = (t) => jwt.decode(t);
const templateStub = emailPortal.applyCustomTemplate;

// ─── jwt ───────────────────────────────────────────────────────────
describe('jwt tid claim (D11)', () => {
  it('carries tid only when a tenant org is given', () => {
    const user = { _id: 'a'.repeat(24), email: 'x@y.z', roles: [], tokenVersion: 0 };
    const plain = generateTokens(user, 's1');
    assert.equal(decode(plain.accessToken).tid, undefined);
    assert.equal(decode(plain.refreshToken).tid, undefined);
    const pinned = generateTokens(user, 's1', { tenantOrgId: 'b'.repeat(24) });
    assert.equal(decode(pinned.accessToken).tid, 'b'.repeat(24));
    assert.equal(decode(pinned.refreshToken).tid, 'b'.repeat(24));
  });
});

// ─── authenticateToken ─────────────────────────────────────────────
describe('authenticateToken tenant pin (D11)', () => {
  it('sets req.user.tenantOrgId from a pinned session, null on the platform', async () => {
    const u = await makeUser();
    const orgId = 'c'.repeat(24);
    const pinned = await Session.create({ userId: u._id, tenantOrgId: orgId });
    const plain = await Session.create({ userId: u._id });
    const a = await call('GET', '/api/probe/me', { token: generateAccessToken(u, pinned._id, { tenantOrgId: orgId }) });
    assert.equal(a.status, 200);
    assert.equal(a.body.tenantOrgId, orgId);
    const b = await call('GET', '/api/probe/me', { token: generateAccessToken(u, plain._id) });
    assert.equal(b.status, 200);
    assert.equal(b.body.tenantOrgId, null);
  });

  it('refuses a token whose tid disagrees with its session', async () => {
    const u = await makeUser();
    const pinned = await Session.create({ userId: u._id, tenantOrgId: 'c'.repeat(24) });
    const plain = await Session.create({ userId: u._id });
    // Pinned session, token without the claim (a token minted before the pin).
    assert.equal((await call('GET', '/api/probe/me', { token: generateAccessToken(u, pinned._id) })).status, 401);
    // Unpinned session, token claiming a tenant.
    assert.equal((await call('GET', '/api/probe/me', { token: generateAccessToken(u, plain._id, { tenantOrgId: 'd'.repeat(24) }) })).status, 401);
    // Pinned to another org.
    assert.equal((await call('GET', '/api/probe/me', { token: generateAccessToken(u, pinned._id, { tenantOrgId: 'd'.repeat(24) }) })).status, 401);
  });
});

describe('authenticateToken impersonation denylist (C7)', () => {
  it('an impersonation token on a denied route is 403 IMPERSONATION_FORBIDDEN; others pass', async () => {
    const seen = [];
    impersonationDenylist.isDeniedForImpersonation = (method, path) => { seen.push([method, path]); return path === '/api/probe/denied'; };
    const u = await makeUser();
    const s = await Session.create({ userId: u._id });
    const imp = generateImpersonationToken(u, s._id, 'e'.repeat(24), 30);
    const denied = await call('POST', '/api/probe/denied?x=1', { token: imp });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'IMPERSONATION_FORBIDDEN');
    assert.deepEqual(seen[0], ['POST', '/api/probe/denied'], 'full path, no query string');
    const ok = await call('GET', '/api/probe/me', { token: imp });
    assert.equal(ok.status, 200);
    // A normal token never consults the list.
    const before = seen.length;
    const normal = await call('POST', '/api/probe/denied', { token: generateAccessToken(u, s._id) });
    assert.equal(normal.status, 200);
    assert.equal(seen.length, before);
  });

  it('fails closed when the rule throws', async () => {
    impersonationDenylist.isDeniedForImpersonation = () => { throw new Error('broken'); };
    const u = await makeUser();
    const s = await Session.create({ userId: u._id });
    const r = await call('GET', '/api/probe/me', { token: generateImpersonationToken(u, s._id, 'e'.repeat(24), 30) });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'IMPERSONATION_FORBIDDEN');
  });
});

// ─── login ─────────────────────────────────────────────────────────
describe('email login on a tenant host (D11, AUTH-12, CRT-2)', () => {
  it('a member gets a pinned session and tokens; no self-heal on the tenant host', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const u = await makeUser();
    await addMember(org, u);
    const r = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 200);
    assert.equal(decode(r.body.accessToken).tid, String(org._id));
    assert.equal(decode(r.body.refreshToken).tid, String(org._id));
    const session = await Session.findById(decode(r.body.accessToken).sessionId).lean();
    assert.equal(String(session.tenantOrgId), String(org._id));
    assert.deepEqual(healCalls, []);
    const me = await call('GET', '/api/probe/me', { token: r.body.accessToken });
    assert.equal(me.body.tenantOrgId, String(org._id));
  });

  it('the owner and a pending-invite holder may log in; others get TENANT_ACCESS_DENIED', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    assert.equal((await call('POST', '/api/auth/email-login', { host: HOST, body: { email: owner.email, password: 'Passw0rd!x' } })).status, 200);

    const invited = await makeUser();
    await makeInvite(org, invited.email);
    assert.equal((await call('POST', '/api/auth/email-login', { host: HOST, body: { email: invited.email, password: 'Passw0rd!x' } })).status, 200);

    const failedSend = await makeUser();
    await makeInvite(org, failedSend.email, { sendFailed: true });
    const fs = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: failedSend.email, password: 'Passw0rd!x' } });
    assert.equal(fs.status, 403);
    assert.equal(fs.body.code, 'TENANT_ACCESS_DENIED');

    const stranger = await makeUser();
    const other = await makeOrg(stranger, { name: 'Other' });
    await addMember(other, stranger).catch(() => {});
    const r = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: stranger.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'TENANT_ACCESS_DENIED');
    assert.equal(r.body.accessToken, undefined);
    assert.equal(await Session.countDocuments({ userId: stranger._id }), 0);
  });

  it('a wrong password never reveals membership, and tenant failures carry the static Google hint', async () => {
    const owner = await makeUser();
    await makeOrg(owner, { host: HOST });
    const stranger = await makeUser();
    const wrong = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: stranger.email, password: 'nope-nope' } });
    const unknown = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: 'ghost@example.test', password: 'nope-nope' } });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, unknown.body, 'same body for known and unknown emails');
    assert.equal(wrong.body.code, 'INVALID_CREDENTIALS');
    assert.equal(wrong.body.hint, 'GOOGLE_SET_PASSWORD');
    assert.match(wrong.body.error, /Forgot password/);
    const platform = await call('POST', '/api/auth/email-login', { body: { email: 'ghost@example.test', password: 'nope-nope' } });
    assert.equal(platform.body.code, 'INVALID_CREDENTIALS');
    assert.equal(platform.body.hint, undefined);
    assert.equal(platform.body.error, 'Invalid email or password');
  });

  it('platform login is unpinned and still self-heals an ordinary org-less user', async () => {
    const u = await makeUser();
    const r = await call('POST', '/api/auth/email-login', { body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 200);
    assert.equal(decode(r.body.accessToken).tid, undefined);
    assert.deepEqual(healCalls, [String(u._id)]);
  });

  it('an invite-joined user with no membership left is not given a Free org (D13)', async () => {
    const u = await makeUser({ extra: { joinedViaInvite: true } });
    const r = await call('POST', '/api/auth/email-login', { body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 200);
    assert.deepEqual(healCalls, []);
  });

  it('a legacy invitee (member.join audit row) is recognised and backfilled', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const u = await makeUser();
    await AuditLog.create({ organizationId: org._id, userId: u._id, action: 'member.join', resource: 'member', meta: { via: 'invite' } });
    const r = await call('POST', '/api/auth/email-login', { body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 200);
    assert.deepEqual(healCalls, []);
    await flush();
    assert.equal((await User.findById(u._id).lean()).joinedViaInvite, true);
  });
});

// ─── signup ────────────────────────────────────────────────────────
describe('signup on a tenant host is invite-only (D12) and invitees skip onboarding (D13)', () => {
  it('no invite, or another org\'s invite, is 403 INVITE_REQUIRED even with a valid code', async () => {
    const owner = await makeUser();
    await makeOrg(owner, { host: HOST });
    const other = await makeOrg(owner, { name: 'Other', host: OTHER_HOST });
    const email = 'new@example.test';
    await VerificationCode.create({ email, type: 'signup', code: '123456', expiresAt: new Date(Date.now() + 60000), lastSentAt: new Date() });
    const noInvite = await call('POST', '/api/auth/email-signup', { host: HOST, body: { email, password: 'Passw0rd!x', verificationCode: '123456' } });
    assert.equal(noInvite.status, 403);
    assert.equal(noInvite.body.code, 'INVITE_REQUIRED');
    const raw = await makeInvite(other, email);
    const cross = await call('POST', '/api/auth/email-signup', { host: HOST, body: { email, password: 'Passw0rd!x', inviteToken: raw } });
    assert.equal(cross.status, 403);
    assert.equal(cross.body.code, 'INVITE_REQUIRED');
    assert.equal(await User.countDocuments({ email }), 0);
    assert.equal(await VerificationCode.countDocuments({ email }), 1, 'the code was not spent');
  });

  it('a tenant invite signup is pinned, joins the org, skips onboarding and gets the org welcome', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const email = 'client@example.test';
    const raw = await makeInvite(org, email);
    const r = await call('POST', '/api/auth/email-signup', { host: HOST, body: { email, password: 'Passw0rd!x', inviteToken: raw } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.onboardingCompleted, true);
    assert.equal(decode(r.body.accessToken).tid, String(org._id));
    const user = await User.findOne({ email }).lean();
    assert.equal(user.joinedViaInvite, true);
    assert.ok(user.onboarding.skippedAt);
    assert.ok(await OrgMember.exists({ organizationId: org._id, userId: user._id, status: 'active' }));
    assert.equal(await Organization.countDocuments({ ownerId: user._id }), 0, 'no personal org');
    await flush();
    const welcome = templates.find((t) => t.triggerId === 'welcome');
    assert.equal(welcome.orgId, String(org._id));
    assert.equal(welcome.data.loginUrl, `https://${HOST}/login`);
    const mail = sent.find((m) => m.subject === '[welcome]');
    assert.equal(String(mail.orgId), String(org._id));
  });

  it('a platform invite signup also marks the account and brands the welcome with the inviting org', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const email = 'teammate@example.test';
    const raw = await makeInvite(org, email);
    const r = await call('POST', '/api/auth/email-signup', { body: { email, password: 'Passw0rd!x', inviteToken: raw } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.onboardingCompleted, true);
    assert.equal(decode(r.body.accessToken).tid, undefined);
    assert.equal((await User.findOne({ email }).lean()).joinedViaInvite, true);
    await flush();
    assert.equal(templates.find((t) => t.triggerId === 'welcome').orgId, String(org._id));
  });

  it('send-verification-code is refused on a tenant host before any code is issued', async () => {
    const owner = await makeUser();
    await makeOrg(owner, { host: HOST });
    const r = await call('POST', '/api/auth/send-verification-code', { host: HOST, body: { email: 'x@example.test' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'INVITE_REQUIRED');
    assert.equal(await VerificationCode.countDocuments({}), 0);
    assert.equal(sent.length, 0);
  });
});

// ─── Google ────────────────────────────────────────────────────────
describe('Google sign-in on a tenant host (D11, D12)', () => {
  it('a new account without the tenant invite is refused before it is created', async () => {
    const owner = await makeUser();
    await makeOrg(owner, { host: HOST });
    googlePayload = { email: 'g@example.test', emailVerified: true, googleId: 'gid-1', name: 'G' };
    const r = await call('POST', '/api/auth/google-auth', { host: HOST, body: { credential: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'INVITE_REQUIRED');
    assert.equal(await User.countDocuments({ email: 'g@example.test' }), 0);
  });

  it('a new account with the tenant invite is created pinned and invite-joined', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const raw = await makeInvite(org, 'g@example.test');
    googlePayload = { email: 'g@example.test', emailVerified: true, googleId: 'gid-2', name: 'G' };
    const r = await call('POST', '/api/auth/google-auth', { host: HOST, body: { credential: 'x', inviteToken: raw } });
    assert.equal(r.status, 200);
    assert.equal(r.body.isNewUser, true);
    assert.equal(r.body.user.onboardingCompleted, true);
    assert.equal(decode(r.body.accessToken).tid, String(org._id));
    assert.equal((await User.findOne({ email: 'g@example.test' }).lean()).joinedViaInvite, true);
  });

  it('an existing non-member is refused and nothing about the account changes', async () => {
    const owner = await makeUser();
    await makeOrg(owner, { host: HOST });
    const u = await makeUser({ email: 'existing@example.test' });
    googlePayload = { email: 'existing@example.test', emailVerified: true, googleId: 'gid-3', name: 'E' };
    const r = await call('POST', '/api/auth/google-auth', { host: HOST, body: { credential: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'TENANT_ACCESS_DENIED');
    assert.equal((await User.findById(u._id).lean()).socialAccounts?.google?.id, undefined);
  });
});

// ─── refresh ───────────────────────────────────────────────────────
describe('refresh keeps the pin (D11)', () => {
  async function pinnedSession(user, orgId) {
    const s = await Session.create({ userId: user._id, ...(orgId ? { tenantOrgId: orgId } : {}) });
    return { s, ...generateTokens(user, s._id, { tenantOrgId: orgId }) };
  }

  it('a pinned session refreshes with the same tid, on the tenant host or not', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const { refreshToken } = await pinnedSession(owner, String(org._id));
    const onHost = await call('POST', '/api/auth/refresh-token', { host: HOST, body: { refreshToken } });
    assert.equal(onHost.status, 200);
    assert.equal(decode(onHost.body.accessToken).tid, String(org._id));
    assert.equal(decode(onHost.body.refreshToken).tid, String(org._id));
    const offHost = await call('POST', '/api/auth/refresh-token', { body: { refreshToken } });
    assert.equal(offHost.status, 200);
    assert.equal(decode(offHost.body.accessToken).tid, String(org._id));
  });

  it('a session pinned to one tenant cannot refresh from another tenant host', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    await makeOrg(owner, { name: 'Other', host: OTHER_HOST });
    const { refreshToken } = await pinnedSession(owner, String(org._id));
    assert.equal((await call('POST', '/api/auth/refresh-token', { host: OTHER_HOST, body: { refreshToken } })).status, 401);
  });

  it('a refresh token whose claim disagrees with the session is refused', async () => {
    const owner = await makeUser();
    const s = await Session.create({ userId: owner._id, tenantOrgId: 'c'.repeat(24) });
    const bare = generateRefreshToken(owner, s._id);
    assert.equal((await call('POST', '/api/auth/refresh-token', { body: { refreshToken: bare } })).status, 401);
  });

  it('an unpinned session refreshed on a tenant host becomes pinned', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const { s, refreshToken } = await pinnedSession(owner, null);
    const r = await call('POST', '/api/auth/refresh-token', { host: HOST, body: { refreshToken } });
    assert.equal(r.status, 200);
    assert.equal(decode(r.body.accessToken).tid, String(org._id));
    assert.equal(String((await Session.findById(s._id).lean()).tenantOrgId), String(org._id));
  });
});

// ─── account emails (D14) ──────────────────────────────────────────
describe('account emails carry the home org (D14)', () => {
  it('forgot-password on the tenant host brands the code for a member, not for a stranger', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const member = await makeUser();
    await addMember(org, member);
    const stranger = await makeUser();
    const a = await call('POST', '/api/auth/forgot-password', { host: HOST, body: { email: member.email } });
    const b = await call('POST', '/api/auth/forgot-password', { host: HOST, body: { email: stranger.email } });
    assert.deepEqual(a, b, 'the answer never depends on the account');
    await flush();
    const forMember = templates.find((t) => t.triggerId === 'password_reset' && sent.some((m) => m.to === member.email));
    assert.ok(forMember);
    const memberMail = sent.find((m) => m.to === member.email);
    const strangerMail = sent.find((m) => m.to === stranger.email);
    assert.equal(String(memberMail.orgId), String(org._id));
    assert.equal(strangerMail.orgId, undefined, 'a host the user does not belong to brands nothing');
    const resetTemplates = templates.filter((t) => t.triggerId === 'password_reset').map((t) => t.orgId);
    assert.deepEqual(resetTemplates.sort(), [String(org._id), null].sort());
  });

  it('security notices go through account_notice with the pinned org (D14, C1)', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    brands.set(String(org._id), { productName: 'Acme Insights', supportEmail: 'help@acme.test' });
    const u = await makeUser();
    await addMember(org, u);
    const s = await Session.create({ userId: u._id, tenantOrgId: org._id });
    const token = generateAccessToken(u, s._id, { tenantOrgId: String(org._id) });
    const r = await call('POST', '/api/users/change-password', { token, body: { currentPassword: 'Passw0rd!x', newPassword: 'An0ther-pass!' } });
    assert.equal(r.status, 200);
    await flush();
    const tpl = templates.find((t) => t.triggerId === 'account_notice');
    assert.ok(tpl, 'account_notice rendered');
    assert.equal(tpl.orgId, String(org._id));
    assert.equal(tpl.data.headline, 'Your password was changed');
    assert.match(tpl.data.message, /every session was signed out/);
    assert.match(tpl.data.note, /^If this was not you/);
    assert.equal(tpl.data.userName, 'Test');
    for (const v of Object.values(tpl.data)) assert.doesNotMatch(String(v), /SupaRank|suparank/i);
    const notice = sent.find((m) => m.to === u.email);
    assert.equal(notice.subject, '[account_notice]');
    assert.equal(String(notice.orgId), String(org._id));
  });

  it('the real account_notice template: org brand in the subject, no support line without an address, no SupaRank', async () => {
    emailPortal.applyCustomTemplate = realApplyCustomTemplate;
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    brands.set(String(org._id), { productName: 'Acme Insights', supportEmail: '', isCustom: true });
    const u = await makeUser();
    await addMember(org, u);
    const s = await Session.create({ userId: u._id, tenantOrgId: org._id });
    const token = generateAccessToken(u, s._id, { tenantOrgId: String(org._id) });
    await call('POST', '/api/users/change-password', { token, body: { currentPassword: 'Passw0rd!x', newPassword: 'An0ther-pass!' } });
    await flush();
    const notice = sent.find((m) => m.to === u.email);
    assert.equal(notice.subject, 'Acme Insights: Your password was changed');
    assert.equal(String(notice.orgId), String(org._id));
    assert.match(notice.html, /If this was not you/);
    assert.doesNotMatch(notice.html, /Questions\? Contact/);
    assert.doesNotMatch(notice.html, /SupaRank|suparank/i);
  });

  it('a platform user gets the platform account_notice (no org)', async () => {
    emailPortal.applyCustomTemplate = realApplyCustomTemplate;
    const u = await makeUser();
    await makeOrg(u, { personal: true });
    const s = await Session.create({ userId: u._id });
    const token = generateAccessToken(u, s._id);
    await call('POST', '/api/users/change-password', { token, body: { currentPassword: 'Passw0rd!x', newPassword: 'An0ther-pass!' } });
    await flush();
    const notice = sent.find((m) => m.to === u.email);
    assert.equal(notice.subject, 'SupaRank: Your password was changed');
    assert.match(notice.html, /support@suparank\.ai/);
    assert.equal(notice.orgId, undefined);
  });

  it('a template that renders nothing still sends the notice, unbranded', async () => {
    emailPortal.applyCustomTemplate = async () => {};
    const u = await makeUser({ extra: { profile: { name: '<b>Jo</b>' } } });
    const s = await Session.create({ userId: u._id });
    const token = generateAccessToken(u, s._id);
    await call('POST', '/api/users/change-password', { token, body: { currentPassword: 'Passw0rd!x', newPassword: 'An0ther-pass!' } });
    await flush();
    const notice = sent.find((m) => m.to === u.email);
    assert.equal(notice.subject, 'Your password was changed');
    assert.match(notice.html, /If this was not you/);
    assert.equal(notice.data, undefined);
  });

  it('Google link and unlink notices carry the org and escape the Google address', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const u = await makeUser();
    await addMember(org, u);
    const s = await Session.create({ userId: u._id, tenantOrgId: org._id });
    const token = generateAccessToken(u, s._id, { tenantOrgId: String(org._id) });
    googlePayload = { email: 'a<b>@gmail.test', emailVerified: true, googleId: 'gid-notice', name: 'G' };
    const linked = await call('POST', '/api/users/accounts/google/connect', { token, body: { credential: 'x' } });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    await flush();
    const added = templates.find((t) => t.triggerId === 'account_notice' && t.data.headline === 'Google sign-in was added');
    assert.ok(added);
    assert.equal(added.orgId, String(org._id));
    assert.match(added.data.message, /a&lt;b&gt;@gmail\.test/);
  });

  it('accountEmailContext ignores a tenant the user does not belong to', async () => {
    const owner = await makeUser();
    await makeOrg(owner, { host: HOST });
    const stranger = await makeUser();
    const ctx = await tenantAccess.accountEmailContext(stranger, { req: { headers: { 'x-tenant-host': HOST } } });
    assert.deepEqual(ctx, { orgId: null, baseUrl: 'https://app.platform.test' });
  });
});

// ─── verify-email codes (AUTH-17) ──────────────────────────────────
describe('expired link codes (AUTH-17)', () => {
  it('tells an expired email-change link from an expired verify link', async () => {
    const changeRaw = crypto.randomBytes(32).toString('hex');
    await makeUser({ extra: {
      pendingEmail: 'next@example.test',
      pendingEmailTokenHash: crypto.createHash('sha256').update(changeRaw).digest('hex'),
      pendingEmailExpires: new Date(Date.now() - 1000),
      pendingEmailTokenVersion: 0,
    } });
    const verifyRaw = crypto.randomBytes(32).toString('hex');
    const legacy = await makeUser();
    await User.updateOne({ _id: legacy._id }, { $set: { verified: false, verificationToken: verifyRaw, verificationExpires: new Date(Date.now() - 1000) } });

    const a = await call('POST', '/api/auth/verify-email', { body: { token: changeRaw } });
    assert.equal(a.status, 400);
    assert.equal(a.body.code, 'EMAIL_CHANGE_LINK_EXPIRED');
    const b = await call('POST', '/api/auth/verify-email', { body: { token: verifyRaw } });
    assert.equal(b.status, 400);
    assert.equal(b.body.code, 'VERIFY_LINK_EXPIRED');
    const c = await call('POST', '/api/auth/verify-email', { body: { token: crypto.randomBytes(32).toString('hex') } });
    assert.equal(c.status, 400);
    assert.equal(c.body.code, 'LINK_INVALID');
  });
});

// ─── account deletion (D19) ────────────────────────────────────────
describe('account deletion guard (D19)', () => {
  it('a personal org with another active member blocks deletion before the password check', async () => {
    const u = await makeUser();
    const org = await makeOrg(u, { personal: true });
    const member = await makeUser();
    await addMember(org, member);
    const s = await Session.create({ userId: u._id });
    const token = generateAccessToken(u, s._id);
    const r = await call('DELETE', '/api/users/me', { token, body: { currentPassword: 'wrong-guess' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OWNS_ORGANIZATIONS');
    assert.equal(String(r.body.orgs[0].id), String(org._id));
    assert.ok(r.body.orgs[0].reasons.includes('members'));
    assert.equal((await User.findById(u._id).lean()).status, 'active');
    assert.ok(await Organization.exists({ _id: org._id }));
  });
});

// ─── integration round ─────────────────────────────────────────────
describe('impersonation tokens are bound to their org (ISO-10, LIFE-10, D11)', () => {
  it('generateImpersonationToken carries tid only when a tenant org is given', () => {
    const user = { _id: 'a'.repeat(24), email: 'x@y.z', roles: [], tokenVersion: 0 };
    assert.equal(decode(generateImpersonationToken(user, 's1', 'e'.repeat(24), 30)).tid, undefined);
    const t = decode(generateImpersonationToken(user, 's1', 'e'.repeat(24), 30, { tenantOrgId: 'b'.repeat(24) }));
    assert.equal(t.tid, 'b'.repeat(24));
    assert.equal(t.impersonatedBy, 'e'.repeat(24));
  });

  it('the session org is the pin; a claim for another org is refused', async () => {
    const u = await makeUser();
    const orgId = 'c'.repeat(24);
    const s = await Session.create({ userId: u._id, impersonatorId: 'e'.repeat(24), organizationId: orgId });
    const withClaim = await call('GET', '/api/probe/me', { token: generateImpersonationToken(u, s._id, 'e'.repeat(24), 30, { tenantOrgId: orgId }) });
    assert.equal(withClaim.status, 200);
    assert.equal(withClaim.body.tenantOrgId, orgId);
    assert.equal(withClaim.body.impersonatedBy, 'e'.repeat(24));
    // A token minted before the claim existed is still bound by its session.
    const noClaim = await call('GET', '/api/probe/me', { token: generateImpersonationToken(u, s._id, 'e'.repeat(24), 30) });
    assert.equal(noClaim.status, 200);
    assert.equal(noClaim.body.tenantOrgId, orgId);
    const wrong = await call('GET', '/api/probe/me', { token: generateImpersonationToken(u, s._id, 'e'.repeat(24), 30, { tenantOrgId: 'd'.repeat(24) }) });
    assert.equal(wrong.status, 401);
  });

  it('impersonationService.startImpersonation mints a token authenticateToken pins to the org', async () => {
    const impersonationService = require('../src/services/impersonationService');
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const admin = { userId: new (require('mongoose').Types.ObjectId)(), email: 'ops@platform.test' };
    const started = await impersonationService.startImpersonation({ adminUser: admin, orgId: org._id });
    assert.ok(started.token, JSON.stringify(started));
    assert.equal(decode(started.token).tid, String(org._id));
    const me = await call('GET', '/api/probe/me', { token: started.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.tenantOrgId, String(org._id));
  });
});

describe('auth responses expose joinedViaInvite (D13)', () => {
  const { toAuthUser } = require('../src/services/authUser');

  it('toAuthUser emits a strict boolean', () => {
    assert.equal(toAuthUser({ _id: 'x', joinedViaInvite: true }).joinedViaInvite, true);
    assert.equal(toAuthUser({ _id: 'x' }).joinedViaInvite, false);
    assert.equal(toAuthUser({ _id: 'x', joinedViaInvite: 'yes' }).joinedViaInvite, false);
  });

  it('an invite signup says joinedViaInvite in the signup and profile responses', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner);
    const email = 'joined@example.test';
    const raw = await makeInvite(org, email);
    const r = await call('POST', '/api/auth/email-signup', { body: { email, password: 'Passw0rd!x', inviteToken: raw } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.joinedViaInvite, true);
    const login = await call('POST', '/api/auth/email-login', { body: { email, password: 'Passw0rd!x' } });
    assert.equal(login.body.user.joinedViaInvite, true);
    const profile = await call('GET', '/api/auth/profile', { token: login.body.accessToken });
    assert.equal(profile.status, 200);
    assert.equal(profile.body.joinedViaInvite, true);
  });

  it('a self-serve account says false', async () => {
    const u = await makeUser();
    const r = await call('POST', '/api/auth/email-login', { body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.body.user.joinedViaInvite, false);
  });
});

describe('a failed tenant lookup mints nothing (D11b)', () => {
  const FAILED = 'TENANT_LOOKUP_FAILED';

  it('login answers 503 before the account is touched', async () => {
    const u = await makeUser();
    lookupFails = true;
    const r = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, FAILED);
    assert.equal(r.body.accessToken, undefined);
    assert.equal(await Session.countDocuments({ userId: u._id }), 0);
    assert.equal((await User.findById(u._id).lean()).lastLogin, undefined);
  });

  it('R1-6: an error the lenient C3 reads as "no tenant" (entitlement) still mints nothing for a member', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const member = await makeUser();
    await addMember(org, member);
    const plain = await Session.create({ userId: member._id });
    lookupFails = true;
    // The lenient form a self-heal or email path uses says "platform".
    assert.equal(await tenantAccess.resolveTenant({ headers: { 'x-tenant-host': HOST } }), null);

    const login = await call('POST', '/api/auth/email-login', { host: HOST, body: { email: member.email, password: 'Passw0rd!x' } });
    assert.equal(login.status, 503);
    assert.equal(login.body.code, FAILED);
    assert.equal(login.body.accessToken, undefined);

    const refresh = await call('POST', '/api/auth/refresh-token', { host: HOST, body: { refreshToken: generateRefreshToken(member, plain._id) } });
    assert.equal(refresh.status, 503);
    assert.equal(refresh.body.code, FAILED);
    assert.equal(await Session.countDocuments({ userId: member._id }), 1, 'only the pre-existing session');
    assert.equal(healCalls.length, 0);
  });

  it('a failed flag read (no last good value) counts as a failed lookup', async () => {
    const u = await makeUser();
    flagFails = true;
    const r = await call('POST', '/api/auth/email-login', { host: 'app.unknown.test', body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, FAILED);
  });

  it('signup, send-verification-code and Google answer 503 and create nothing', async () => {
    lookupFails = true;
    const email = 'nobody@example.test';
    await VerificationCode.create({ email, type: 'signup', code: '123456', expiresAt: new Date(Date.now() + 60000), lastSentAt: new Date() });
    const signup = await call('POST', '/api/auth/email-signup', { host: HOST, body: { email, password: 'Passw0rd!x', verificationCode: '123456' } });
    assert.equal(signup.status, 503);
    assert.equal(signup.body.code, FAILED);
    assert.equal(await User.countDocuments({ email }), 0);
    assert.equal(await VerificationCode.countDocuments({ email }), 1, 'the code was not spent');

    const code = await call('POST', '/api/auth/send-verification-code', { host: HOST, body: { email: 'other@example.test' } });
    assert.equal(code.status, 503);
    assert.equal(code.body.code, FAILED);
    assert.equal(await VerificationCode.countDocuments({ email: 'other@example.test' }), 0);

    googlePayload = { email: 'g503@example.test', emailVerified: true, googleId: 'gid-503', name: 'G' };
    const google = await call('POST', '/api/auth/google-auth', { host: HOST, body: { credential: 'x' } });
    assert.equal(google.status, 503);
    assert.equal(google.body.code, FAILED);
    assert.equal(await User.countDocuments({ email: 'g503@example.test' }), 0);
    assert.equal(sent.length, 0);
  });

  it('refresh: an unpinned session gets 503, a pinned one keeps its pin', async () => {
    const owner = await makeUser();
    const org = await makeOrg(owner, { host: HOST });
    const plain = await Session.create({ userId: owner._id });
    const pinned = await Session.create({ userId: owner._id, tenantOrgId: org._id });
    lookupFails = true;
    const a = await call('POST', '/api/auth/refresh-token', { host: HOST, body: { refreshToken: generateRefreshToken(owner, plain._id) } });
    assert.equal(a.status, 503);
    assert.equal(a.body.code, FAILED);
    assert.equal((await Session.findById(plain._id).lean()).tenantOrgId, null);
    const b = await call('POST', '/api/auth/refresh-token', { host: HOST, body: { refreshToken: generateRefreshToken(owner, pinned._id, { tenantOrgId: String(org._id) }) } });
    assert.equal(b.status, 200);
    assert.equal(decode(b.body.accessToken).tid, String(org._id));
  });

  it('an unknown host with a clean lookup is the platform; no header never looks anything up', async () => {
    const u = await makeUser();
    const r = await call('POST', '/api/auth/email-login', { host: 'app.unknown.test', body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 200);
    assert.equal(decode(r.body.accessToken).tid, undefined);
    assert.equal(strictLookups, 1);
    lookupFails = true;
    const platform = await call('POST', '/api/auth/email-login', { body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(platform.status, 200);
    assert.equal(strictLookups, 1);
  });

  it('resolveTenantStrict never throws', async () => {
    lookupFails = true;
    assert.deepEqual(await tenantAccess.resolveTenantStrict({ headers: { 'x-tenant-host': HOST } }), { tenant: null, failed: true });
    assert.deepEqual(await tenantAccess.resolveTenantStrict({ headers: {} }), { tenant: null, failed: false });
    assert.deepEqual(await tenantAccess.resolveTenantStrict(null), { tenant: null, failed: false });
  });
});

describe('neutral auth copy and codes (RBR-11, AUTH-9, FE-AUTH)', () => {
  it('an unverified login carries code EMAIL_NOT_VERIFIED and keeps the sentence', async () => {
    const u = await makeUser();
    await User.updateOne({ _id: u._id }, { $set: { verified: false } });
    const r = await call('POST', '/api/auth/email-login', { body: { email: u.email, password: 'Passw0rd!x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'EMAIL_NOT_VERIFIED');
    assert.match(r.body.error, /verify your email/);
  });

  it('the daily code limit names no product or support address', async () => {
    const CodeAttemptBudget = require('../src/models/CodeAttemptBudget');
    const email = 'limit@example.test';
    await VerificationCode.create({ email, type: 'password_reset', code: '123456', expiresAt: new Date(Date.now() + 60000), lastSentAt: new Date() });
    await CodeAttemptBudget.create({ email, type: 'password_reset', attempts: 20, windowEndsAt: new Date(Date.now() + 3600000) });
    const r = await call('POST', '/api/auth/verify-reset-code', { body: { email, code: '123456' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'CODE_DAILY_LIMIT');
    assert.doesNotMatch(r.body.error, /suparank|support@/i);
  });

  it('the maintenance 503 names no product', () => {
    const systemSettingsService = require('../src/services/systemSettingsService');
    const realGet = systemSettingsService.getSettings;
    systemSettingsService.getSettings = () => ({ maintenanceMode: true });
    try {
      const gate = require('../src/middleware/maintenanceGate');
      let status = null;
      let body = null;
      const res = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
      gate({ originalUrl: '/api/workspaces/1' }, res, () => assert.fail('next called'));
      assert.equal(status, 503);
      assert.equal(body.code, 'MAINTENANCE');
      assert.doesNotMatch(body.error, /suparank/i);
    } finally {
      systemSettingsService.getSettings = realGet;
    }
  });

  it('AuditLog has the { userId, action } index the invite-joined lookup uses', () => {
    const keys = AuditLog.schema.indexes().map(([k]) => JSON.stringify(k));
    assert.ok(keys.includes(JSON.stringify({ userId: 1, action: 1 })), keys.join(' '));
  });
});

describe('cancel deletion honours the D4 paid rule', () => {
  it('resumes a past_due (in grace) plan the deletion cancelled', async () => {
    const stripeService = require('../src/services/stripeService');
    const Subscription = require('../src/models/Subscription');
    const subs = stripeService.stripe.subscriptions;
    const realUpdate = subs.update;
    const updates = [];
    subs.update = async (id, params) => { updates.push({ id, params }); return { id }; };
    try {
      const u = await makeUser({ extra: { status: 'pending_deletion' } });
      const org = await makeOrg(u, { personal: true });
      const sub = await Subscription.create({
        organizationId: org._id,
        userId: u._id,
        planId: 'standard-monthly',
        stripeSubscriptionId: 'sub_pd',
        status: 'past_due',
        pastDueSince: new Date(),
        cancelAtPeriodEnd: true,
        cancelReason: 'account_deletion',
      });
      const s = await Session.create({ userId: u._id });
      const r = await call('POST', '/api/users/me/cancel-deletion', { token: generateAccessToken(u, s._id), body: {} });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.subscriptionReactivated, true);
      assert.deepEqual(updates, [{ id: 'sub_pd', params: { cancel_at_period_end: false } }]);
      assert.equal((await Subscription.findById(sub._id).lean()).cancelAtPeriodEnd, false);
    } finally {
      subs.update = realUpdate;
    }
  });
});
