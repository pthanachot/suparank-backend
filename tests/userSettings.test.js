/**
 * BE-USER lane (security pass 2026-12-10): /api/users through the real router,
 * validateBody, authenticateToken and controller against an in-memory MongoDB.
 * Mail, Stripe and Google verification are stubbed.
 *
 *   V-BS-4 / V-BS-13 / V-PF-3   body validation, single-recipient email, escaped name
 *   V-BS-5                      pending email change with re-auth (D4, C1)
 *   V-BS-15                     change password: policy, notice, lockout, reset tokens
 *   V-BS-14 / V-PF-10           session listing (D9)
 *   V-BS-6                      Google connect: verified email, linked elsewhere, notice
 *   V-BS-8 / V-CC-3 / V-BS-10 / V-BS-11   delete account (D5)
 *   V-BS-16 / V-CC-7            cancel deletion
 *   V-BS-2                      invite squatter (D18)
 *   (V-PF-8 org-name cap: tests/userSettingsOrgName.test.js)
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'user-settings-test-secret';
process.env.ADMIN_EMAILS = 'boss@suparank.test';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// Stub mail BEFORE loading modules that destructure sendEmail at import.
const emailService = require('../src/utils/emailService');
const sent = [];
emailService.sendEmail = async (opts) => {
  sent.push(opts);
  return { messageId: 'test' };
};

const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const User = require('../src/models/User');
const Session = require('../src/models/Session');
const ResetToken = require('../src/models/ResetToken');
const VerificationCode = require('../src/models/VerificationCode');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const Subscription = require('../src/models/Subscription');
const Invite = require('../src/models/Invite');
const stripeService = require('../src/services/stripeService');
const authMiddleware = require('../src/middleware/auth');
const { generateAccessToken, generateImpersonationToken } = require('../src/utils/jwt');
const userRoutes = require('../src/routes/userRoutes');
const emailChange = require('../src/services/emailChange');

// ─── Stripe stub ───────────────────────────────────────────────
const stripeCalls = [];
let stripeFail = false;
const realStripe = {
  update: stripeService.stripe.subscriptions.update,
  retrieve: stripeService.stripe.subscriptions.retrieve,
  cancel: stripeService.stripe.subscriptions.cancel,
};
function installStripeStub() {
  const subs = stripeService.stripe.subscriptions;
  subs.update = async (id, params) => {
    stripeCalls.push({ op: 'update', id, params });
    if (stripeFail) throw new Error('stripe down');
    return { id };
  };
  subs.retrieve = async (id) => {
    stripeCalls.push({ op: 'retrieve', id });
    if (stripeFail) throw new Error('stripe down');
    return { id, schedule: null };
  };
  subs.cancel = async (id) => {
    stripeCalls.push({ op: 'cancel', id });
    if (stripeFail) throw new Error('stripe down');
    return { id, status: 'canceled' };
  };
}

let server;
let base;
let userSeq = 5000;
const realVerifyGoogle = authMiddleware.verifyGoogleToken;

before(async () => {
  await connect();
  await Promise.all([User.init(), Session.init(), Subscription.init(), OrgMember.init(), Invite.init()]);
  installStripeStub();
  const app = express();
  app.use(express.json({ limit: '3mb' }));
  app.use('/api/users', userRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(stripeService.stripe.subscriptions, realStripe);
  authMiddleware.verifyGoogleToken = realVerifyGoogle;
  await new Promise((resolve) => server.close(resolve));
  await disconnect();
  try {
    emailService._transporter?.close?.();
  } catch {
    /* ignore */
  }
});

beforeEach(async () => {
  await clear();
  sent.length = 0;
  stripeCalls.length = 0;
  stripeFail = false;
  authMiddleware.verifyGoogleToken = realVerifyGoogle;
});

async function makeUser(over = {}) {
  const user = await User.create({
    userId: userSeq++,
    email: over.email || `u${userSeq}@example.com`,
    password: over.password === undefined ? 'Correct-horse-1' : over.password,
    verified: over.verified ?? true,
    status: over.status || 'active',
    profile: { name: over.name || 'Jane' },
    ...(over.socialAccounts ? { socialAccounts: over.socialAccounts } : {}),
    ...(over.extra || {}),
  });
  const session = await Session.create({ userId: user._id, userAgent: 'test-agent' });
  const token = generateAccessToken(user, session._id.toString());
  return { user, session, token };
}

async function call(method, path, token, body) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}/api/users${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* empty */
  }
  return { status: res.status, body: json };
}

const flush = () => new Promise((r) => setTimeout(r, 30));

// ─── V-BS-13 / V-PF-3 / V-BS-4: validation ─────────────────────

describe('PUT /profile validation', () => {
  test('rejects oversized, mistyped and unknown fields with 400 VALIDATION_ERROR', async () => {
    const { user, token } = await makeUser();
    const bad = [
      { name: 'a'.repeat(101) },
      { name: { $gt: '' } },
      { name: '   ' },
      { emailNotifications: 'false' },
      { timezone: 'Not/AZone' },
      { timezone: 'x'.repeat(65) },
      { picture: 'data:image/svg+xml;base64,PHN2Zy8+' },
      { picture: `data:image/png;base64,${Buffer.alloc(301 * 1024).toString('base64')}` },
      { picture: 'http://insecure.example/a.png' },
      { picture: `https://cdn.example/${'a'.repeat(2050)}` },
      { bio: 'unknown field' },
    ];
    for (const body of bad) {
      const r = await call('PUT', '/profile', token, body);
      assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 80)}`);
      assert.equal(r.body.code, 'VALIDATION_ERROR');
    }
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.profile.name, 'Jane');
    assert.equal(fresh.preferences?.emailNotifications ?? true, true);
  });

  test('a valid save returns 200 with the same shape plus pendingEmail', async () => {
    const { user, token } = await makeUser();
    const png = `data:image/png;base64,${Buffer.alloc(1024).toString('base64')}`;
    const r = await call('PUT', '/profile', token, {
      name: '  New Name  ',
      email: user.email.toUpperCase(),
      timezone: 'America/New_York',
      picture: png,
      emailNotifications: false,
    });
    assert.equal(r.status, 200);
    for (const k of ['id', 'email', 'name', 'picture', 'timezone', 'emailNotifications', 'verified', 'emailChanged']) {
      assert.ok(k in r.body, `response keeps ${k}`);
    }
    assert.equal(r.body.name, 'New Name');
    assert.equal(r.body.email, user.email);
    assert.equal(r.body.emailNotifications, false);
    assert.equal(r.body.pendingEmail, null);
    assert.equal(r.body.emailChangePending, false);
    assert.equal(sent.length, 0, 'no mail when the email did not change');

    const https = await call('PUT', '/profile', token, { picture: 'https://lh3.googleusercontent.com/a/x' });
    assert.equal(https.status, 200);
    const removed = await call('PUT', '/profile', token, { picture: null });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.picture, null);
  });

  test('onboarding caps array size and value length; a normal save still works', async () => {
    const { user, token } = await makeUser();
    assert.equal((await call('POST', '/onboarding', token, { interests: Array(21).fill('seo') })).status, 400);
    assert.equal((await call('POST', '/onboarding', token, { interests: Array(50000).fill('x') })).status, 400);
    assert.equal((await call('POST', '/onboarding', token, { role: 'x'.repeat(51) })).status, 400);
    assert.equal((await call('POST', '/onboarding', token, { interests: 'seo' })).status, 400);
    const ok = await call('POST', '/onboarding', token, {
      businessType: 'ecommerce',
      teamSize: 'solo',
      role: 'seo_manager',
      interests: ['content_creation', 'rank_tracking'],
      referralSources: ['google_search'],
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { success: true });
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.onboarding.completed, true);
    assert.deepEqual(fresh.onboarding.interests, ['content_creation', 'rank_tracking']);
  });
});

// ─── V-BS-5 / V-BS-4: pending email change ─────────────────────

describe('email change (D4)', () => {
  test('a recipient list is refused with 400 INVALID_EMAIL and nothing is sent', async () => {
    const { user, token } = await makeUser();
    for (const email of ['a@x.com,b@y.com', 'a@x.com;b@y.com', 'Evil <a@x.com>', 'a@x.com b@y.com', 'nope']) {
      const r = await call('PUT', '/profile', token, { email, currentPassword: 'Correct-horse-1' });
      assert.equal(r.status, 400, email);
      assert.equal(r.body.code, 'INVALID_EMAIL', email);
    }
    await flush();
    assert.equal(sent.length, 0);
    assert.equal((await User.findById(user._id).lean()).email, user.email);
  });

  test('needs the current password; a Google-only account must set one first', async () => {
    const { user, token } = await makeUser();
    const none = await call('PUT', '/profile', token, { email: 'new@example.com' });
    assert.equal(none.status, 400);
    assert.equal(none.body.code, 'PASSWORD_REQUIRED');
    const wrong = await call('PUT', '/profile', token, { email: 'new@example.com', currentPassword: 'nope-nope' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 'WRONG_PASSWORD');
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.email, user.email);
    assert.equal(fresh.verified, true);
    assert.equal(fresh.pendingEmail, undefined);

    const g = await makeUser({ password: null, socialAccounts: { google: { id: 'g-1', email: 'g@gmail.com' } } });
    const r = await call('PUT', '/profile', g.token, { email: 'new2@example.com' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'SET_PASSWORD_FIRST');
  });

  test('an address in use is 409 EMAIL_IN_USE; an admin address is refused', async () => {
    const other = await makeUser();
    const { token } = await makeUser();
    const taken = await call('PUT', '/profile', token, { email: other.user.email, currentPassword: 'Correct-horse-1' });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.code, 'EMAIL_IN_USE');
    const admin = await call('PUT', '/profile', token, { email: 'BOSS@suparank.test', currentPassword: 'Correct-horse-1' });
    assert.equal(admin.status, 400);
    assert.equal(admin.body.code, 'INVALID_EMAIL');
  });

  test('impersonation cannot request or cancel an email change', async () => {
    const { user, session } = await makeUser();
    const imp = generateImpersonationToken(user, session._id.toString(), new mongoose.Types.ObjectId(), 30);
    const r = await call('PUT', '/profile', imp, { email: 'new@example.com', currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 403);
    const c = await call('PUT', '/profile', imp, { cancelEmailChange: true });
    assert.equal(c.status, 403);
    // wl-fix C7 (D29): the impersonation denylist refuses every profile write
    // (the body is not visible to authenticateToken, so it fails closed).
    const name = await call('PUT', '/profile', imp, { name: 'Support fix' });
    assert.equal(name.status, 403);
    assert.equal(name.body.code, 'IMPERSONATION_FORBIDDEN');
  });

  test('stores a pending change, mails the link (name escaped) and swaps only on confirm', async () => {
    const { user, token } = await makeUser({ name: '<b>x</b>' });
    const r = await call('PUT', '/profile', token, { email: ' New@Example.com ', currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.email, user.email, 'login email unchanged');
    assert.equal(r.body.pendingEmail, 'new@example.com');
    assert.equal(r.body.emailChangePending, true);
    assert.equal(r.body.emailChanged, false);

    const stored = await User.findById(user._id).lean();
    assert.equal(stored.email, user.email);
    assert.equal(stored.verified, true);
    assert.equal(stored.pendingEmail, 'new@example.com');
    assert.match(stored.pendingEmailTokenHash, /^[a-f0-9]{64}$/);
    assert.ok(stored.pendingEmailExpires > new Date());

    await flush();
    const toNew = sent.find((m) => m.to === 'new@example.com');
    const toOld = sent.find((m) => m.to === user.email);
    assert.ok(toNew, 'link mailed to the new address');
    assert.ok(toOld, 'notice mailed to the current address');
    assert.ok(toNew.html.includes('&lt;b&gt;x&lt;/b&gt;'), 'name is escaped');
    assert.ok(!toNew.html.includes('<b>x</b>'), 'raw markup never reaches the body');
    const m = toNew.html.match(/verify-email\?token=([a-f0-9]{64})/);
    assert.ok(m, 'link carries the raw token');
    assert.equal(emailChange._hashToken(m[1]), stored.pendingEmailTokenHash, 'only the hash is stored');

    // A second request inside the cooldown is throttled.
    const again = await call('PUT', '/profile', token, { email: 'other@example.com', currentPassword: 'Correct-horse-1' });
    assert.equal(again.status, 429);

    // Old address still logs in until confirmed; confirmation swaps, verifies and ends sessions.
    await ResetToken.create({ userId: user._id, hashedToken: 'h', expiresAt: new Date(Date.now() + 60000) });
    const confirmed = await emailChange.confirmEmailChange(m[1]);
    assert.ok(confirmed);
    assert.equal(confirmed.email, 'new@example.com');
    assert.equal(confirmed.verified, true);
    assert.equal(confirmed.tokenVersion, (user.tokenVersion || 0) + 1);
    assert.equal(confirmed.pendingEmail, undefined);
    assert.equal(await Session.countDocuments({ userId: user._id, status: 'active' }), 0);
    assert.equal(await ResetToken.countDocuments({ userId: user._id }), 0);
    const old = await call('GET', '/sessions', token);
    assert.equal(old.status, 401, 'the old access token is dead');
    assert.equal(await emailChange.confirmEmailChange(m[1]), null, 'a token works once');
  });

  test('cancelEmailChange clears the pending change; expired or taken tokens confirm nothing', async () => {
    const { user, token } = await makeUser();
    await call('PUT', '/profile', token, { email: 'new@example.com', currentPassword: 'Correct-horse-1' });
    await flush();
    const raw = sent.find((m) => m.to === 'new@example.com').html.match(/token=([a-f0-9]{64})/)[1];
    const c = await call('PUT', '/profile', token, { cancelEmailChange: true });
    assert.equal(c.status, 200);
    assert.equal(c.body.pendingEmail, null);
    assert.equal(await emailChange.confirmEmailChange(raw), null);

    // Expired
    const raw2 = 'b'.repeat(64);
    await User.updateOne({ _id: user._id }, {
      $set: { pendingEmail: 'x2@example.com', pendingEmailTokenHash: emailChange._hashToken(raw2), pendingEmailExpires: new Date(Date.now() - 1000) },
    });
    assert.equal(await emailChange.confirmEmailChange(raw2), null);

    // Taken by a signup in the meantime
    const raw3 = 'c'.repeat(64);
    await User.updateOne({ _id: user._id }, {
      $set: { pendingEmail: 'taken@example.com', pendingEmailTokenHash: emailChange._hashToken(raw3), pendingEmailExpires: new Date(Date.now() + 60000) },
    });
    await makeUser({ email: 'taken@example.com' });
    assert.equal(await emailChange.confirmEmailChange(raw3), null);
    assert.equal((await User.findById(user._id).lean()).email, user.email);
  });

  // R-BE-1: whoever asked for the change must lose it when the owner secures the account.
  async function requestChange(token, to = 'attacker@evil.test') {
    const r = await call('PUT', '/profile', token, { email: to, currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 200);
    await flush();
    return sent.find((m) => m.to === to).html.match(/token=([a-f0-9]{64})/)[1];
  }

  test('a password change voids a pending email change', async () => {
    const { user, token } = await makeUser();
    const raw = await requestChange(token);
    const r = await call('POST', '/change-password', token, { currentPassword: 'Correct-horse-1', newPassword: 'Another-pass-2' });
    assert.equal(r.status, 200);
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.pendingEmail, undefined);
    assert.equal(fresh.pendingEmailTokenHash, undefined);
    assert.equal(await emailChange.confirmEmailChange(raw), null);
    assert.equal((await User.findById(user._id).lean()).email, user.email);
  });

  test('a tokenVersion bump (revoke-all) voids the link even with the pending fields left', async () => {
    const { user, token } = await makeUser();
    const raw = await requestChange(token);
    assert.equal((await User.findById(user._id).lean()).pendingEmailTokenVersion, 0);
    await User.updateOne({ _id: user._id }, { $inc: { tokenVersion: 1 } });
    assert.equal(await emailChange.confirmEmailChange(raw), null);
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.email, user.email);
    assert.equal(fresh.pendingEmail, undefined, 'the dead request is cleared');
  });

  test('a token that is not 64 hex characters is refused without a lookup', async () => {
    const realFindOne = User.findOne;
    let lookups = 0;
    User.findOne = function (...a) { lookups++; return realFindOne.apply(this, a); };
    try {
      assert.equal(await emailChange.confirmEmailChange('not-a-token'), null);
      assert.equal(await emailChange.confirmEmailChange('A'.repeat(64)), null);
    } finally {
      User.findOne = realFindOne;
    }
    assert.equal(lookups, 0);
  });
});

// ─── R-BE-2: re-auth guesses share the login lockout (D13) ─────

describe('re-auth lockout', () => {
  test('5 wrong current passwords lock email change, delete and change-password, and login', async () => {
    const { user, token } = await makeUser();
    for (let i = 0; i < 3; i++) {
      const r = await call('PUT', '/profile', token, { email: 'new@example.com', currentPassword: 'wrong-guess' });
      assert.equal(r.status, 400);
      assert.equal(r.body.code, 'WRONG_PASSWORD');
    }
    assert.equal((await call('DELETE', '/me', token, { currentPassword: 'wrong-guess' })).body.code, 'WRONG_PASSWORD');
    assert.equal((await call('POST', '/change-password', token, { currentPassword: 'wrong-guess', newPassword: 'Another-pass-2' })).status, 400);

    // Locked now: the right password is refused everywhere, nothing changes.
    const profile = await call('PUT', '/profile', token, { email: 'new@example.com', currentPassword: 'Correct-horse-1' });
    assert.equal(profile.status, 423);
    assert.equal(profile.body.code, 'ACCOUNT_LOCKED');
    assert.equal((await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' })).status, 423);
    assert.equal((await call('POST', '/change-password', token, { currentPassword: 'Correct-horse-1', newPassword: 'Another-pass-2' })).status, 423);
    const fresh = await User.findById(user._id);
    assert.ok(fresh.lockUntil > new Date(), 'the login lock is set');
    assert.equal(fresh.status, 'active');
    assert.equal(fresh.pendingEmail, undefined);
    assert.ok(await fresh.comparePassword('Correct-horse-1'));
  });

  test('a right password clears the shared counter', async () => {
    const { user, token } = await makeUser({ extra: { failedLoginAttempts: 3 } });
    const r = await call('PUT', '/profile', token, { email: 'new@example.com', currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 200);
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.failedLoginAttempts, 0);
    assert.equal(fresh.pendingEmail, 'new@example.com');
  });

  test('DELETE /me answers 409 for an org owner before checking the password (no oracle)', async () => {
    const { user, token } = await makeUser();
    await Organization.create({ name: 'Team', slug: `team-${user._id}`, ownerId: user._id, isPersonal: false });
    const wrong = await call('DELETE', '/me', token, { currentPassword: 'wrong-guess' });
    const right = await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' });
    assert.equal(wrong.status, 409);
    assert.equal(right.status, 409);
    assert.deepEqual(wrong.body, right.body);
    assert.equal((await User.findById(user._id).lean()).failedLoginAttempts, 0, 'no password check ran');
  });
});

// ─── V-BS-15: change password ─────────────────────────────────

describe('POST /change-password', () => {
  test('enforces D12 (8 chars to 72 bytes) and types', async () => {
    const { token } = await makeUser();
    for (const newPassword of ['short', { length: 9 }, 'a'.repeat(73), 'é'.repeat(37)]) {
      const r = await call('POST', '/change-password', token, { currentPassword: 'Correct-horse-1', newPassword });
      assert.equal(r.status, 400, JSON.stringify(newPassword).slice(0, 40));
    }
  });

  test('success clears the lockout, drops reset tokens, ends sessions and mails a notice', async () => {
    // An expired lock: the wrong try restarts the count at 1, the right one clears it.
    const { user, token } = await makeUser({ extra: { failedLoginAttempts: 5, lockUntil: new Date(Date.now() - 1000) } });
    await ResetToken.create({ userId: user._id, hashedToken: 'h', expiresAt: new Date(Date.now() + 60000) });
    const wrong = await call('POST', '/change-password', token, { currentPassword: 'nope-nope', newPassword: 'Another-pass-2' });
    assert.equal(wrong.status, 400);
    const r = await call('POST', '/change-password', token, { currentPassword: 'Correct-horse-1', newPassword: 'Another-pass-2' });
    assert.equal(r.status, 200);
    const fresh = await User.findById(user._id);
    assert.equal(fresh.failedLoginAttempts, 0);
    assert.equal(fresh.lockUntil, undefined);
    assert.ok(await fresh.comparePassword('Another-pass-2'));
    assert.equal(await ResetToken.countDocuments({ userId: user._id }), 0);
    assert.equal(await Session.countDocuments({ userId: user._id, status: 'active' }), 0);
    await flush();
    assert.ok(sent.some((m) => m.to === user.email && /password was changed/i.test(m.subject)));
  });
});

// ─── V-BS-14 / V-PF-10: sessions ──────────────────────────────

describe('GET /sessions (D9)', () => {
  test('hides and ends stale or expired rows, flags impersonation, caps at 50', async () => {
    const { user, session, token } = await makeUser();
    const old = new Date(Date.now() - 31 * 24 * 3600 * 1000);
    const stale = await Session.create({ userId: user._id, lastActivity: old });
    const expiredImp = await Session.create({
      userId: user._id,
      impersonatorId: new mongoose.Types.ObjectId(),
      expiresAt: new Date(Date.now() - 3600 * 1000),
    });
    const liveImp = await Session.create({
      userId: user._id,
      impersonatorId: new mongoose.Types.ObjectId(),
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });
    const r = await call('GET', '/sessions', token);
    assert.equal(r.status, 200);
    const ids = r.body.sessions.map((s) => String(s.id));
    assert.ok(ids.includes(String(session._id)));
    assert.ok(!ids.includes(String(stale._id)), 'idle > 30 days is not listed');
    assert.ok(!ids.includes(String(expiredImp._id)), 'expired impersonation is not listed');
    assert.equal(r.body.sessions.find((s) => String(s.id) === String(liveImp._id)).impersonation, true);
    assert.equal(r.body.sessions.find((s) => String(s.id) === String(session._id)).isCurrent, true);
    assert.equal((await Session.findById(stale._id).lean()).status, 'ended');
    assert.equal((await Session.findById(expiredImp._id).lean()).status, 'ended');

    await Session.insertMany(Array.from({ length: 60 }, () => ({ userId: user._id })));
    const many = await call('GET', '/sessions', token);
    assert.equal(many.body.sessions.length, 50);
  });
});

// ─── V-BS-6: connect Google ───────────────────────────────────

describe('POST /accounts/google/connect', () => {
  test('bad credential is 400, unverified Google email is 403, linked elsewhere is 409', async () => {
    const { user, token } = await makeUser();
    authMiddleware.verifyGoogleToken = async () => {
      throw new Error('Invalid token signature');
    };
    assert.equal((await call('POST', '/accounts/google/connect', token, { credential: 'x' })).status, 400);

    authMiddleware.verifyGoogleToken = async () => ({ googleId: 'sub-1', email: 'g@gmail.com', emailVerified: false });
    const unverified = await call('POST', '/accounts/google/connect', token, { credential: 'x' });
    assert.equal(unverified.status, 403);

    await makeUser({ socialAccounts: { google: { id: 'sub-1', email: 'g@gmail.com' } } });
    authMiddleware.verifyGoogleToken = async () => ({ googleId: 'sub-1', email: 'g@gmail.com', emailVerified: true });
    const elsewhere = await call('POST', '/accounts/google/connect', token, { credential: 'x' });
    assert.equal(elsewhere.status, 409);
    assert.equal((await User.findById(user._id).lean()).socialAccounts?.google?.id, undefined);
    assert.equal((await call('POST', '/accounts/google/connect', token, {})).status, 400, 'credential required');
  });

  test('a link mails a notice to the account address', async () => {
    const { user, token } = await makeUser();
    authMiddleware.verifyGoogleToken = async () => ({ googleId: 'sub-9', email: 'mine@gmail.com', emailVerified: true });
    const r = await call('POST', '/accounts/google/connect', token, { credential: 'x' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.connectedProviders.sort(), ['email', 'google']);
    await flush();
    const notice = sent.find((m) => m.to === user.email);
    assert.ok(notice, 'notice sent to the account address');
    assert.ok(notice.html.includes('mine@gmail.com'));
  });
});

// ─── V-BS-8 / V-CC-3 / V-BS-10 / V-BS-11: delete account ──────

async function personalOrgFor(user, subOver) {
  const org = await Organization.create({ name: 'Jane Org', slug: `jane-${user._id}`, ownerId: user._id, isPersonal: true });
  await Workspace.create({ name: 'My Workspace', userId: user._id, organizationId: org._id, workspaceNumber: userSeq++ }).catch(() => {});
  let sub = null;
  if (subOver) {
    sub = await Subscription.create({
      organizationId: org._id,
      userId: user._id,
      planId: 'standard-monthly',
      stripeSubscriptionId: 'sub_1',
      status: 'active',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: new Date(Date.now() + 10 * 24 * 3600 * 1000),
      ...subOver,
    });
  }
  return { org, sub };
}

describe('DELETE /me (D5)', () => {
  test('password accounts must re-authenticate; nothing changes without it', async () => {
    const { user, token } = await makeUser();
    const none = await call('DELETE', '/me', token);
    assert.equal(none.status, 400);
    assert.equal(none.body.code, 'PASSWORD_REQUIRED');
    const wrong = await call('DELETE', '/me', token, { currentPassword: 'nope-nope' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 'WRONG_PASSWORD');
    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.status, 'active');
    assert.equal(fresh.email, user.email);
  });

  test('owning a team org is 409 before any billing call', async () => {
    const { user, token } = await makeUser();
    await personalOrgFor(user, {});
    await Organization.create({ name: 'Team', slug: `team-${user._id}`, ownerId: user._id, isPersonal: false });
    const r = await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OWNS_ORGANIZATIONS');
    assert.equal(stripeCalls.filter((c) => c.op !== 'retrieve').length, 0);
  });

  test('a paid personal plan is cancelled at period end on the server and the account is pending', async () => {
    const { user, token } = await makeUser();
    const { sub } = await personalOrgFor(user, {});
    const r = await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'pending_deletion');
    assert.deepEqual(
      stripeCalls.filter((c) => c.op === 'update'),
      [{ op: 'update', id: 'sub_1', params: { cancel_at_period_end: true } }]
    );
    const s = await Subscription.findById(sub._id).lean();
    assert.equal(s.cancelAtPeriodEnd, true);
    assert.equal(s.cancelReason, 'account_deletion');
    assert.equal((await User.findById(user._id).lean()).status, 'pending_deletion');
    await flush();
    assert.ok(sent.some((m) => m.to === user.email && /scheduled for deletion/i.test(m.subject)));
  });

  test('a Stripe failure is 503 and changes nothing', async () => {
    const { user, token } = await makeUser();
    const { sub } = await personalOrgFor(user, {});
    stripeFail = true;
    const r = await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 503);
    assert.equal((await User.findById(user._id).lean()).status, 'active');
    const s = await Subscription.findById(sub._id).lean();
    assert.equal(s.cancelAtPeriodEnd, false);
    assert.equal(s.cancelReason, null);
  });

  test('a past_due subscription is cancelled now and the account deleted', async () => {
    const { user, token } = await makeUser();
    const { sub } = await personalOrgFor(user, { status: 'past_due' });
    const r = await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'deleted');
    assert.ok(stripeCalls.some((c) => c.op === 'cancel' && c.id === 'sub_1'));
    assert.equal((await Subscription.findById(sub._id).lean()).status, 'canceled');
  });

  test('immediate deletion scrubs sign-in routes and frees stranded members', async () => {
    const { user, token } = await makeUser({ socialAccounts: { google: { id: 'sub-del', email: 'g@gmail.com' } } });
    const { org } = await personalOrgFor(user, null);
    const member = await makeUser();
    // wl-fix D19: an ACTIVE member now blocks deletion (409 OWNS_ORGANIZATIONS,
    // pinned in tests/authTenantPinning.test.js). A pending row still has to
    // be cleaned up with the org.
    await OrgMember.create({ organizationId: org._id, ownerId: user._id, userId: member.user._id, email: member.user.email, role: 'editor', status: 'pending' });
    await ResetToken.create({ userId: user._id, hashedToken: 'h', expiresAt: new Date(Date.now() + 60000) });
    await VerificationCode.create({ email: user.email, code: '123456', type: 'signup', expiresAt: new Date(Date.now() + 60000) }).catch(() => {});

    const r = await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'deleted');

    const fresh = await User.findById(user._id).lean();
    assert.equal(fresh.status, 'deleted');
    assert.equal(fresh.email, `deleted+${user._id}@invalid`);
    assert.ok(!fresh.email.includes(user.email));
    assert.equal(fresh.password, undefined);
    assert.equal(fresh.socialAccounts, undefined, 'Google link removed (no resurrection)');
    assert.equal(await Session.countDocuments({ userId: user._id }), 0);
    assert.equal(await ResetToken.countDocuments({ userId: user._id }), 0);
    assert.equal(await VerificationCode.countDocuments({ email: user.email }), 0);
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id }), 0, 'no stranded members');
    assert.equal(await Organization.countDocuments({ _id: org._id }), 0);
    await flush();
    assert.ok(sent.some((m) => m.to === user.email && /deleted/i.test(m.subject)));
    assert.equal((await call('GET', '/sessions', token)).status, 401);
  });

  test('a Google-only account deletes without a password', async () => {
    const { user, token } = await makeUser({ password: null, socialAccounts: { google: { id: 'g-only', email: 'go@gmail.com' } } });
    const r = await call('DELETE', '/me', token);
    assert.equal(r.status, 200);
    assert.equal((await User.findById(user._id).lean()).status, 'deleted');
  });
});

// ─── V-BS-16 / V-CC-7: cancel deletion ────────────────────────

describe('POST /me/cancel-deletion', () => {
  test('keeps a plan the user cancelled on their own', async () => {
    const { user, token } = await makeUser({ status: 'pending_deletion' });
    await personalOrgFor(user, { cancelAtPeriodEnd: true });
    const r = await call('POST', '/me/cancel-deletion', token);
    assert.equal(r.status, 200);
    assert.equal(r.body.subscriptionReactivated, false);
    assert.equal(r.body.subscriptionWillCancel, true);
    assert.equal(stripeCalls.filter((c) => c.op === 'update').length, 0);
    assert.equal((await User.findById(user._id).lean()).status, 'active');
  });

  test('resumes a plan the deletion cancelled, Stripe first', async () => {
    const { user, token } = await makeUser({ status: 'pending_deletion' });
    const { sub } = await personalOrgFor(user, { cancelAtPeriodEnd: true, cancelReason: 'account_deletion' });
    const r = await call('POST', '/me/cancel-deletion', token);
    assert.equal(r.status, 200);
    assert.equal(r.body.subscriptionReactivated, true);
    assert.equal(r.body.subscriptionWillCancel, false);
    assert.deepEqual(stripeCalls.filter((c) => c.op === 'update')[0], { op: 'update', id: 'sub_1', params: { cancel_at_period_end: false } });
    const s = await Subscription.findById(sub._id).lean();
    assert.equal(s.cancelAtPeriodEnd, false);
    assert.equal(s.cancelReason, null);
  });

  test('a Stripe failure is 503 and the account stays pending_deletion', async () => {
    const { user, token } = await makeUser({ status: 'pending_deletion' });
    await personalOrgFor(user, { cancelAtPeriodEnd: true, cancelReason: 'account_deletion' });
    stripeFail = true;
    const r = await call('POST', '/me/cancel-deletion', token);
    assert.equal(r.status, 503);
    assert.equal((await User.findById(user._id).lean()).status, 'pending_deletion');
  });

  test('full flow: delete then cancel restores the plan the deletion stopped', async () => {
    const { user, token } = await makeUser();
    const { sub } = await personalOrgFor(user, {});
    assert.equal((await call('DELETE', '/me', token, { currentPassword: 'Correct-horse-1' })).status, 200);
    const r = await call('POST', '/me/cancel-deletion', token);
    assert.equal(r.status, 200);
    assert.equal(r.body.subscriptionReactivated, true);
    assert.equal((await Subscription.findById(sub._id).lean()).cancelAtPeriodEnd, false);
  });
});

// ─── V-BS-2: invite squatter (D18) ────────────────────────────

describe('inviteMember (D18)', () => {
  const tierService = require('../src/services/tierService');
  const seatService = require('../src/services/seatService');
  const orgMemberController = require('../src/controllers/orgMemberController');
  const realCfg = tierService.getOrgTierConfig;
  const realSeats = seatService.getSeatUsage;
  before(() => {
    tierService.getOrgTierConfig = async () => ({ config: { maxSeats: 10, clientViewers: 10, displayName: 'Pro' }, tier: 'pro' });
    seatService.getSeatUsage = async () => ({ seatsUsed: 1, viewersUsed: 0 });
  });
  after(() => {
    tierService.getOrgTierConfig = realCfg;
    seatService.getSeatUsage = realSeats;
  });

  function res() {
    return {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
  }

  async function invite(owner, org, email) {
    const r = res();
    await orgMemberController.inviteMember(
      { params: { orgId: String(org._id) }, user: { userId: owner._id, email: owner.email }, ip: '127.0.0.1', headers: {}, body: { email, role: 'editor' } },
      r
    );
    return r;
  }

  test('an unverified account holding the address gets a token invite, not a membership', async () => {
    const { user: owner } = await makeUser();
    const org = await Organization.create({ name: 'Agency', slug: `agency-${owner._id}`, ownerId: owner._id, isPersonal: false });
    const { user: squatter } = await makeUser({ email: 'newhire@client.com', verified: false });
    const r = await invite(owner, org, 'newhire@client.com');
    assert.equal(r.statusCode, 201);
    assert.ok(r.body.invite, 'answered as a pending invite');
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: squatter._id }), 0);
    assert.equal(await Invite.countDocuments({ organizationId: org._id, email: 'newhire@client.com' }), 1);
  });

  // wl-fix D17 (intended change): a verified account is no longer added
  // directly. It gets the same pending invite as any address, and the answer
  // carries no name or picture. Re-inviting refreshes that invite.
  test('a verified active account gets a pending invite, not a membership (D17)', async () => {
    const { user: owner } = await makeUser();
    const org = await Organization.create({ name: 'Agency', slug: `agency2-${owner._id}`, ownerId: owner._id, isPersonal: false });
    const { user: real } = await makeUser({ email: 'real@client.com', verified: true });
    const r = await invite(owner, org, 'real@client.com');
    assert.equal(r.statusCode, 201);
    assert.ok(r.body.invite, 'answered as a pending invite');
    assert.equal(r.body.member, undefined);
    assert.equal(JSON.stringify(r.body).includes('picture'), false);
    assert.equal(await OrgMember.countDocuments({ organizationId: org._id, userId: real._id }), 0);
    const again = await invite(owner, org, 'real@client.com');
    assert.equal(again.statusCode, 201, 're-invite refreshes the pending invite');
    assert.equal(await Invite.countDocuments({ organizationId: org._id, email: 'real@client.com' }), 1);
  });
});
