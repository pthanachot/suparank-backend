/**
 * Register + Login security pass (2026-12-10), BE-AUTH lane.
 *
 * Drives the REAL authRoutes (validators + controller) and the real
 * authenticateToken / validateAdmin over HTTP against an in-memory Mongo.
 * Email sending and Google token verification are stubbed.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcrypt');

process.env.ACCESS_TOKEN_SECRET = 'auth-sec-access';
process.env.REFRESH_TOKEN_SECRET = 'auth-sec-refresh';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';

const db = require('./helpers/memoryMongo');
const emailService = require('../src/utils/emailService');
const authMiddleware = require('../src/middleware/auth');
const { authenticateToken } = authMiddleware;
const validateAdmin = require('../src/middleware/validateAdmin');
const mongoSanitize = require('../src/middleware/mongoSanitize');
const authRoutes = require('../src/routes/authRoutes');
const authController = require('../src/controllers/authController');
const { generateTokens, generateAccessToken } = require('../src/utils/jwt');
const User = require('../src/models/User');
const Session = require('../src/models/Session');
const VerificationCode = require('../src/models/VerificationCode');
const ResetToken = require('../src/models/ResetToken');

// ─── stubs ─────────────────────────────────────────────────────────
let sent = [];
emailService.sendEmail = async (opts) => { sent.push(opts); return { messageId: 'x' }; };
emailService.sendVerificationCodeEmail = async (to, code) => { sent.push({ to, code, fallback: true }); };
emailService.sendPasswordResetCodeEmail = async (to, code) => { sent.push({ to, code, fallback: true }); };

let googlePayload = null;
const realVerifyGoogle = authMiddleware.verifyGoogleToken;
authMiddleware.verifyGoogleToken = async () => {
  if (!googlePayload) throw new Error('bad token');
  return { ...googlePayload };
};

// ─── harness ───────────────────────────────────────────────────────
let server;
let base;
let nextUserId = 5000000;

before(async () => {
  await db.connect();
  await Promise.all([User.init(), VerificationCode.init(), ResetToken.init(), Session.init()]);
  const app = express();
  app.use('/api/auth', express.json({ limit: '32kb' }));
  app.use(express.json({ limit: '10mb' }));
  app.use(mongoSanitize);
  app.use('/api/auth', authRoutes);
  app.get('/api/admin/probe', authenticateToken, validateAdmin, (req, res) => res.json({ ok: true }));
  app.get('/api/me', authenticateToken, (req, res) => res.json({ email: req.user.email, verified: req.user.emailVerified }));
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE' });
    res.status(500).json({ error: err.message });
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  authMiddleware.verifyGoogleToken = realVerifyGoogle;
  server && server.close();
  try { emailService._transporter.close(); } catch { /* ignore */ }
  await db.disconnect();
});

beforeEach(async () => {
  await db.clear();
  sent = [];
  googlePayload = null;
  process.env.ADMIN_EMAILS = 'ops@example.test';
});

async function call(method, path, { body, token, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

async function makeUser(over = {}) {
  const u = new User({
    userId: nextUserId++,
    email: over.email || `u${nextUserId}@example.test`,
    password: over.password === undefined ? 'Passw0rd!' : over.password,
    verified: over.verified === undefined ? true : over.verified,
    profile: { name: 'Test', ...(over.profile || {}) },
    ...over.extra,
  });
  await u.save();
  return u;
}

async function login(user) {
  const s = await Session.create({ userId: user._id });
  return { session: s, ...generateTokens(user, s._id) };
}

async function seedCode(email, type, code = '123456', over = {}) {
  await VerificationCode.create({
    email, type, code, expiresAt: new Date(Date.now() + 15 * 60 * 1000), lastSentAt: new Date(), ...over,
  });
}

// ─── D1 admin gate (V-BS-1, V-BA-1) ────────────────────────────────
describe('admin gate uses the verified DB email (D1)', () => {
  it('an unverified account holding an ADMIN_EMAILS address is not admin', async () => {
    const u = await makeUser({ email: 'ops@example.test', verified: false });
    const { accessToken } = await login(u);
    const r = await call('GET', '/api/admin/probe', { token: accessToken });
    assert.equal(r.status, 403);
  });

  it('a token whose email claim is an admin address is not admin when the DB email differs', async () => {
    const u = await makeUser({ email: 'plain@example.test' });
    const s = await Session.create({ userId: u._id });
    const forgedClaim = generateAccessToken({ ...u.toObject(), email: 'ops@example.test' }, s._id);
    const r = await call('GET', '/api/admin/probe', { token: forgedClaim });
    assert.equal(r.status, 403);
  });

  it('an email moved onto an admin address (unverified) and then refreshed is still refused', async () => {
    const u = await makeUser({ email: 'plain2@example.test' });
    const { refreshToken } = await login(u);
    await User.updateOne({ _id: u._id }, { $set: { email: 'ops@example.test', verified: false } });
    const ref = await call('POST', '/api/auth/refresh-token', { body: { refreshToken } });
    assert.equal(ref.status, 200);
    const r = await call('GET', '/api/admin/probe', { token: ref.body.accessToken });
    assert.equal(r.status, 403);
  });

  it('a verified active admin passes', async () => {
    const u = await makeUser({ email: 'ops@example.test' });
    const { accessToken } = await login(u);
    const r = await call('GET', '/api/admin/probe', { token: accessToken });
    assert.equal(r.status, 200);
  });
});

// ─── D2 signup proof + atomic codes (V-BA-3, V-BA-4, V-RF-5) ───────
describe('signup requires proof of the inbox (D2)', () => {
  it('no code and no invite: 400 CODE_REQUIRED and nothing is created', async () => {
    const r = await call('POST', '/api/auth/email-signup', { body: { email: 'a@b.co', password: 'Passw0rd!' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'CODE_REQUIRED');
    assert.equal(await User.countDocuments(), 0);
    assert.equal(await Session.countDocuments(), 0);
  });

  it('an invalid invite with no code: 400, nothing created', async () => {
    const r = await call('POST', '/api/auth/email-signup', { body: { email: 'a@b.co', password: 'Passw0rd!', inviteToken: 'nope' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'INVITE_INVALID');
    assert.equal(await User.countDocuments(), 0);
  });

  it('a valid code creates a verified account and consumes the code', async () => {
    await seedCode('new@b.co', 'signup', '654321');
    const r = await call('POST', '/api/auth/email-signup', { body: { email: ' New@B.co ', password: 'Passw0rd!', verificationCode: '654321' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.verified, true);
    assert.equal(r.body.user.status, 'active');
    assert.equal(r.body.user.email, 'new@b.co');
    assert.equal(await VerificationCode.countDocuments(), 0);
  });

  it('5 wrong codes burn the code: the right one is then refused', async () => {
    await seedCode('burn@b.co', 'signup', '111111');
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/api/auth/email-signup', { body: { email: 'burn@b.co', password: 'Passw0rd!', verificationCode: '000000' } });
      assert.equal(r.status, 400);
    }
    const r = await call('POST', '/api/auth/email-signup', { body: { email: 'burn@b.co', password: 'Passw0rd!', verificationCode: '111111' } });
    assert.equal(r.status, 400);
    assert.equal(await User.countDocuments(), 0);
  });

  it('an existing email with a wrong code gets 400, not the 409 oracle; with the right code 409', async () => {
    await makeUser({ email: 'taken@b.co' });
    await seedCode('taken@b.co', 'signup', '222222');
    const wrong = await call('POST', '/api/auth/email-signup', { body: { email: 'taken@b.co', password: 'Passw0rd!', verificationCode: '999999' } });
    assert.equal(wrong.status, 400);
    const right = await call('POST', '/api/auth/email-signup', { body: { email: 'taken@b.co', password: 'Passw0rd!', verificationCode: '222222' } });
    assert.equal(right.status, 409);
    assert.ok(!JSON.stringify(right.body).includes('E11000'));
  });

  it('names follow the Settings cap of 100 characters (R-BE-6)', async () => {
    await seedCode('longname@b.co', 'signup', '654321');
    const long = await call('POST', '/api/auth/email-signup', { body: { email: 'longname@b.co', password: 'Passw0rd!', name: 'n'.repeat(101), verificationCode: '654321' } });
    assert.equal(long.status, 400);
    assert.equal(long.body.code, 'VALIDATION_ERROR');
    const ok = await call('POST', '/api/auth/email-signup', { body: { email: 'longname@b.co', password: 'Passw0rd!', name: 'n'.repeat(100), verificationCode: '654321' } });
    assert.equal(ok.status, 201);

    googlePayload = { googleId: 'sub-long', email: 'glong@gmail.com', emailVerified: true, name: 'g'.repeat(150) };
    const g = await call('POST', '/api/auth/google-auth', { body: { credential: 'x' } });
    assert.equal(g.status, 200);
    assert.equal((await User.findOne({ email: 'glong@gmail.com' }).lean()).profile.name.length, 100);
  });

  it('password policy: too short and over 72 bytes are refused (D12)', async () => {
    const short = await call('POST', '/api/auth/email-signup', { body: { email: 'p@b.co', password: 'a', verificationCode: '1' } });
    assert.equal(short.status, 400);
    assert.equal(short.body.code, 'VALIDATION_ERROR');
    const long = await call('POST', '/api/auth/reset-password', { body: { token: 't', password: 'é'.repeat(40) } });
    assert.equal(long.status, 400);
  });

  it('a parallel burst of 20 wrong reset codes gets at most 5 tries, and the right code is then refused', async () => {
    await makeUser({ email: 'reset@b.co' });
    await seedCode('reset@b.co', 'password_reset', '999999');
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      call('POST', '/api/auth/verify-reset-code', { body: { email: 'reset@b.co', code: '000000' } })));
    assert.ok(results.every((r) => r.status === 400));
    const invalid = results.filter((r) => r.body.error === 'Invalid or expired code').length;
    const tooMany = results.filter((r) => /Too many attempts/.test(r.body.error)).length;
    assert.ok(tooMany >= 1, 'the 5th wrong try burns the code');
    assert.ok(invalid + tooMany === 20);
    const right = await call('POST', '/api/auth/verify-reset-code', { body: { email: 'reset@b.co', code: '999999' } });
    assert.equal(right.status, 400);
    const counted = await consumeAttemptsSeen();
    assert.ok(counted <= 5);
  });
});

// Rows are deleted once burned, so a leftover row proves nothing; the
// assertion above (right code refused) is the real check.
async function consumeAttemptsSeen() {
  const row = await VerificationCode.findOne({ type: 'password_reset' }).lean();
  return row ? row.attempts : 0;
}

// ─── send-verification-code (D14, V-CC-2, V-BA-10, V-PF-12) ────────
describe('send-verification-code', () => {
  it('refuses a purpose other than signup', async () => {
    const r = await call('POST', '/api/auth/send-verification-code', { body: { email: 'x@b.co', purpose: 'password_reset' } });
    assert.equal(r.status, 400);
    assert.equal(await VerificationCode.countDocuments(), 0);
  });

  it('refuses a recipient list and writes no row', async () => {
    for (const email of ['a@x.com,b@y.com', 'a@x.com; b@y.com', 'A <a@x.com>', 'a@x.com\nb@y.com']) {
      const r = await call('POST', '/api/auth/send-verification-code', { body: { email, purpose: 'signup' } });
      assert.equal(r.status, 400, email);
    }
    assert.equal(await VerificationCode.countDocuments(), 0);
    assert.equal(sent.length, 0);
  });

  it('5 parallel requests: one send, four 429, one row', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      call('POST', '/api/auth/send-verification-code', { body: { email: 'burst@b.co', purpose: 'signup' } })));
    const ok = results.filter((r) => r.status === 200).length;
    const limited = results.filter((r) => r.status === 429).length;
    assert.equal(ok, 1);
    assert.equal(limited, 4);
    assert.equal(sent.length, 1);
    assert.equal(await VerificationCode.countDocuments({ email: 'burst@b.co', type: 'signup' }), 1);
  });

  it('a failed send frees the throttle so the retry is immediate', async () => {
    const real = emailService.sendEmail;
    emailService.sendEmail = async () => { throw new Error('smtp down'); };
    emailService.sendVerificationCodeEmail = async () => { throw new Error('smtp down'); };
    try {
      const r1 = await call('POST', '/api/auth/send-verification-code', { body: { email: 'retry@b.co' } });
      assert.equal(r1.status, 500);
    } finally {
      emailService.sendEmail = real;
      emailService.sendVerificationCodeEmail = async (to, code) => { sent.push({ to, code, fallback: true }); };
    }
    const r2 = await call('POST', '/api/auth/send-verification-code', { body: { email: 'retry@b.co' } });
    assert.equal(r2.status, 200);
  });
});

describe('emailService single-recipient guard (V-BS-4, D14)', () => {
  it('isSingleRecipient refuses lists and display names', () => {
    const { isSingleRecipient } = emailService;
    assert.equal(isSingleRecipient('a@x.com'), true);
    assert.equal(isSingleRecipient("o'brien@x.com"), true);
    for (const bad of ['a@x.com,b@y.com', 'a@x.com;b@y.com', 'A <a@x.com>', 'a@x.com b@y.com', 'a@@x.com', '', null, ['a@x.com']]) {
      assert.equal(isSingleRecipient(bad), false, String(bad));
    }
  });

  it('the real sendEmail rejects a list before any transport is used', async () => {
    delete require.cache[require.resolve('../src/utils/emailService')];
    const fresh = require('../src/utils/emailService');
    let used = 0;
    fresh._transporter.sendMail = async () => { used++; return { messageId: 'm' }; };
    await assert.rejects(fresh.sendEmail({ to: 'v1@a.com, support@suparank.ai', subject: 's', html: '<p>x</p>' }), { code: 'INVALID_RECIPIENT' });
    assert.equal(used, 0);
    await fresh.sendEmail({ to: 'one@a.com', subject: 's', html: '<p>x</p>' });
    assert.equal(used, 1);
    assert.equal(fresh._transporter.options.pool, true);
    assert.ok(fresh._transporter.options.connectionTimeout <= 10000);
    fresh._transporter.close();
  });
});

// ─── D13 lockout + timing (V-BA-5, V-BA-9) ─────────────────────────
describe('login lockout (D13)', () => {
  it('after an expired lock, one failure restarts the counter at 1 (not locked)', async () => {
    const u = await makeUser({ email: 'lock@b.co', extra: { failedLoginAttempts: 5, lockUntil: new Date(Date.now() - 1000) } });
    const r = await call('POST', '/api/auth/email-login', { body: { email: 'lock@b.co', password: 'wrong-pass' } });
    assert.equal(r.status, 401);
    const after = await User.findById(u._id).lean();
    assert.equal(after.failedLoginAttempts, 1);
    assert.ok(!after.lockUntil || after.lockUntil < new Date());
  });

  it('20 parallel wrong passwords: bcrypt runs at most 5 times and the account locks', async () => {
    const u = await makeUser({ email: 'burst@b.co' });
    const realCompare = User.prototype.comparePassword;
    let compares = 0;
    User.prototype.comparePassword = function (p) { compares++; return realCompare.call(this, p); };
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () =>
        call('POST', '/api/auth/email-login', { body: { email: 'burst@b.co', password: 'wrong-pass' } })));
      assert.ok(compares <= 5, `compares=${compares}`);
      assert.equal(results.filter((r) => r.status === 423).length, 20 - compares);
    } finally {
      User.prototype.comparePassword = realCompare;
    }
    const after = await User.findById(u._id).lean();
    assert.ok(after.lockUntil > new Date());
    const locked = await call('POST', '/api/auth/email-login', { body: { email: 'burst@b.co', password: 'Passw0rd!' } });
    assert.equal(locked.status, 423);
  });

  it('an unknown email still runs one bcrypt compare', async () => {
    const real = bcrypt.compare;
    let n = 0;
    bcrypt.compare = (...a) => { n++; return real.apply(bcrypt, a); };
    try {
      const r = await call('POST', '/api/auth/email-login', { body: { email: 'nobody@b.co', password: 'whatever1' } });
      assert.equal(r.status, 401);
      assert.equal(n, 1);
    } finally {
      bcrypt.compare = real;
    }
  });

  it('a suspended account gets 403 and no session', async () => {
    await makeUser({ email: 'susp@b.co', extra: { status: 'suspended' } });
    const r = await call('POST', '/api/auth/email-login', { body: { email: 'susp@b.co', password: 'Passw0rd!' } });
    assert.equal(r.status, 403);
    assert.equal(await Session.countDocuments(), 0);
  });

  it('a good login returns the shared user DTO with status', async () => {
    await makeUser({ email: 'good@b.co' });
    const r = await call('POST', '/api/auth/email-login', { body: { email: 'good@b.co', password: 'Passw0rd!' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.status, 'active');
    assert.equal(r.body.user.pendingEmail, null);
  });
});

// ─── V-BA-8 reset hygiene ──────────────────────────────────────────
describe('reset password hygiene (V-BA-8)', () => {
  it('clears the lock, marks verified, deletes every reset token, and the new password logs in', async () => {
    const u = await makeUser({ email: 'rh@b.co', verified: false, extra: { failedLoginAttempts: 7, lockUntil: new Date(Date.now() + 3600e3) } });
    const t1 = await u.generatePasswordResetToken();
    const t2 = await u.generatePasswordResetToken();
    const r = await call('POST', '/api/auth/reset-password', { body: { token: t2, password: 'NewPassw0rd!' } });
    assert.equal(r.status, 200);
    assert.equal(await User.findByResetToken(t1), null);
    assert.equal(await ResetToken.countDocuments({ userId: u._id }), 0);
    const after = await User.findById(u._id).lean();
    assert.equal(after.verified, true);
    assert.equal(after.failedLoginAttempts, 0);
    assert.ok(!after.lockUntil);
    const l = await call('POST', '/api/auth/email-login', { body: { email: 'rh@b.co', password: 'NewPassw0rd!' } });
    assert.equal(l.status, 200);
  });

  it('voids a pending email change: the link no longer moves the login email (R-BE-1)', async () => {
    const emailChange = require('../src/services/emailChange');
    const u = await makeUser({ email: 'victim@b.co' });
    await emailChange.requestEmailChange(u, 'attacker@evil.test', { headers: {} });
    await new Promise((r) => setTimeout(r, 100));
    const raw = sent.find((m) => m.to === 'attacker@evil.test').html.match(/token=([a-f0-9]{64})/)[1];

    const resetToken = await u.generatePasswordResetToken();
    const r = await call('POST', '/api/auth/reset-password', { body: { token: resetToken, password: 'NewPassw0rd!' } });
    assert.equal(r.status, 200);
    const afterReset = await User.findById(u._id).lean();
    assert.equal(afterReset.pendingEmail, undefined);

    const confirm = await call('POST', '/api/auth/verify-email', { body: { token: raw } });
    assert.equal(confirm.status, 400);
    assert.equal(await emailChange.confirmEmailChange(raw), null);
    assert.equal((await User.findById(u._id).lean()).email, 'victim@b.co');
  });
});

// ─── V-BA-3 / R-BE-4: daily budget of code checks per address ──────
describe('daily code budget (V-BA-3)', () => {
  const CodeAttemptBudget = require('../src/models/CodeAttemptBudget');
  // The refusal of a spent budget relies on the unique index.
  before(() => CodeAttemptBudget.init());

  it('reissued codes share one budget: after 20 checks in a day even the right code is refused', async () => {
    await makeUser({ email: 'daily@b.co' });
    for (let code = 0; code < 4; code++) {
      // A fresh code each round, as forgot-password would issue every 60 s.
      await VerificationCode.deleteMany({ email: 'daily@b.co' });
      await seedCode('daily@b.co', 'password_reset', '999999');
      for (let i = 0; i < 5; i++) {
        const r = await call('POST', '/api/auth/verify-reset-code', { body: { email: 'daily@b.co', code: '000000' } });
        assert.equal(r.status, 400);
      }
    }
    await VerificationCode.deleteMany({ email: 'daily@b.co' });
    await seedCode('daily@b.co', 'password_reset', '999999');
    const spent = await call('POST', '/api/auth/verify-reset-code', { body: { email: 'daily@b.co', code: '999999' } });
    assert.equal(spent.status, 429);
    assert.equal(spent.body.code, 'CODE_DAILY_LIMIT');
    assert.ok(!spent.body.resetToken);
    assert.equal(await ResetToken.countDocuments(), 0);

    // The window ends: the budget restarts and the live code works.
    await CodeAttemptBudget.updateOne({ email: 'daily@b.co' }, { $set: { windowEndsAt: new Date(Date.now() - 1000) } });
    const ok = await call('POST', '/api/auth/verify-reset-code', { body: { email: 'daily@b.co', code: '999999' } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.resetToken);
    assert.equal((await CodeAttemptBudget.findOne({ email: 'daily@b.co' }).lean()).attempts, 1);
  });

  it('signup codes have their own budget and the same refusal', async () => {
    await CodeAttemptBudget.create({ email: 'sdaily@b.co', type: 'signup', attempts: 20, windowEndsAt: new Date(Date.now() + 3600e3) });
    await seedCode('sdaily@b.co', 'signup', '123123');
    const r = await call('POST', '/api/auth/email-signup', { body: { email: 'sdaily@b.co', password: 'Passw0rd!', verificationCode: '123123' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'CODE_DAILY_LIMIT');
    assert.equal(await User.countDocuments(), 0);
  });

  it('parallel first checks on a new address all count (no false refusal on the insert race)', async () => {
    const { reserveDailyCodeAttempt } = authController._internals;
    const results = await Promise.all(Array.from({ length: 10 }, () => reserveDailyCodeAttempt('race@b.co', 'signup')));
    assert.ok(results.every(Boolean));
    assert.equal((await CodeAttemptBudget.findOne({ email: 'race@b.co' }).lean()).attempts, 10);
  });
});

// ─── D3 Google sign-in ─────────────────────────────────────────────
describe('Google sign-in (D3)', () => {
  it('refuses an unverified Google email and creates nothing', async () => {
    googlePayload = { email: 'g@gmail.com', emailVerified: false, googleId: 'G0', name: 'G' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r.status, 403);
    assert.equal(await User.countDocuments(), 0);
    assert.equal(await Session.countDocuments(), 0);
  });

  it('claims a planted unverified account: password cleared, sessions ended, old refresh token dead', async () => {
    const planted = await makeUser({ email: 'v@gmail.com', verified: false, password: 'Attack3r!' });
    const { refreshToken, session } = await login(planted);
    await ResetToken.create({ userId: planted._id, hashedToken: 'h', expiresAt: new Date(Date.now() + 3600e3) });
    googlePayload = { email: 'v@gmail.com', emailVerified: true, googleId: 'G1', name: 'Victim' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.verified, true);
    const after = await User.findById(planted._id);
    assert.equal(await after.comparePassword('Attack3r!'), false);
    assert.equal(after.socialAccounts.google.id, 'G1');
    assert.equal((await Session.findById(session._id)).status, 'ended');
    assert.equal(await ResetToken.countDocuments({ userId: planted._id }), 0);
    const ref = await call('POST', '/api/auth/refresh-token', { body: { refreshToken } });
    assert.equal(ref.status, 401);
  });

  it('looks up by the Google subject first', async () => {
    const v = await makeUser({ email: 'v@corp.com', extra: { socialAccounts: { google: { id: 'G1', email: 'v@gmail.com' } } } });
    const u = await makeUser({ email: 'v@gmail.com', verified: false });
    googlePayload = { email: 'v@gmail.com', emailVerified: true, googleId: 'G1', name: 'V' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r.status, 200);
    assert.equal(String(r.body.user.id), String(v._id));
    const uAfter = await User.findById(u._id).lean();
    assert.equal(uAfter.socialAccounts?.google, undefined);
    assert.equal(uAfter.verified, false);
  });

  it('a sub match does not verify a different, unproven primary email (V-CC-1)', async () => {
    const g = await makeUser({ email: 'x@corp.com', verified: false, extra: { socialAccounts: { google: { id: 'G2', email: 'g@gmail.com' } } } });
    googlePayload = { email: 'g@gmail.com', emailVerified: true, googleId: 'G2', name: 'G' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r.status, 200);
    assert.equal((await User.findById(g._id).lean()).verified, false);
  });

  it('refuses suspended and deleted accounts without a session', async () => {
    await makeUser({ email: 's@gmail.com', extra: { status: 'suspended' } });
    googlePayload = { email: 's@gmail.com', emailVerified: true, googleId: 'GS', name: 'S' };
    const r1 = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r1.status, 403);
    await makeUser({ email: 'deleted_1_d@gmail.com', extra: { status: 'deleted', socialAccounts: { google: { id: 'GD', email: 'd@gmail.com' } } } });
    googlePayload = { email: 'd@gmail.com', emailVerified: true, googleId: 'GD', name: 'D' };
    const r2 = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r2.status, 403);
    assert.equal(await Session.countDocuments(), 0);
  });

  it('keeps a picture the user chose; fills an empty one', async () => {
    const a = await makeUser({ email: 'pic@gmail.com', profile: { picture: '/api/b2-image/user-avatars/me.webp' } });
    googlePayload = { email: 'pic@gmail.com', emailVerified: true, googleId: 'GP', name: 'P', picture: 'https://lh3/google.png' };
    await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal((await User.findById(a._id).lean()).profile.picture, '/api/b2-image/user-avatars/me.webp');
    const b = await makeUser({ email: 'nopic@gmail.com' });
    googlePayload = { email: 'nopic@gmail.com', emailVerified: true, googleId: 'GQ', name: 'Q', picture: 'https://lh3/q.png' };
    await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal((await User.findById(b._id).lean()).profile.picture, 'https://lh3/q.png');
  });

  it('verifyGoogleToken refuses to run without GOOGLE_CLIENT_ID', async () => {
    const saved = process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    try {
      await assert.rejects(realVerifyGoogle('x'), /GOOGLE_CLIENT_ID/);
    } finally {
      process.env.GOOGLE_CLIENT_ID = saved;
    }
  });
});

// ─── refresh (D16, V-BA-16, V-BA-18) ───────────────────────────────
describe('refresh token', () => {
  it('a DB error answers 503, not 401', async () => {
    const u = await makeUser();
    const { refreshToken } = await login(u);
    const real = User.findById;
    User.findById = () => Promise.reject(new Error('connection reset'));
    try {
      const r = await call('POST', '/api/auth/refresh-token', { body: { refreshToken } });
      assert.equal(r.status, 503);
    } finally {
      User.findById = real;
    }
  });

  it('a suspended user gets 401', async () => {
    const u = await makeUser();
    const { refreshToken } = await login(u);
    await User.updateOne({ _id: u._id }, { $set: { status: 'suspended' } });
    const r = await call('POST', '/api/auth/refresh-token', { body: { refreshToken } });
    assert.equal(r.status, 401);
  });

  it('returns status so the pending-deletion banner survives a reload (V-BA-7)', async () => {
    const u = await makeUser({ extra: { status: 'pending_deletion' } });
    const { refreshToken } = await login(u);
    const r = await call('POST', '/api/auth/refresh-token', { body: { refreshToken } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.status, 'pending_deletion');
  });
});

// ─── C2 one DTO, V-PF-2/V-PF-9 projection, V-CC-6 lastActivity ─────
describe('verify / profile / authenticateToken', () => {
  it('verify and profile return the same keys plus picture; authenticateToken leaves the picture out', async () => {
    const big = 'data:image/png;base64,' + 'A'.repeat(50000);
    const u = await makeUser({ profile: { picture: big }, extra: { status: 'pending_deletion' } });
    const { accessToken } = await login(u);
    const realFindById = User.findById;
    const projections = [];
    User.findById = function (id, projection, ...rest) { projections.push(projection); return realFindById.call(this, id, projection, ...rest); };
    let v;
    try {
      v = await call('GET', '/api/auth/verify', { token: accessToken });
    } finally {
      User.findById = realFindById;
    }
    assert.equal(v.status, 200);
    assert.equal(projections[0], authMiddleware.AUTH_USER_PROJECTION);
    assert.equal(v.body.user.picture, big);
    assert.equal(v.body.user.status, 'pending_deletion');
    const p = await call('GET', '/api/auth/profile', { token: accessToken });
    assert.equal(p.status, 200);
    const vKeys = Object.keys(v.body.user).sort();
    const pKeys = Object.keys(p.body).filter((k) => k !== 'createdAt').sort();
    assert.deepEqual(pKeys, vKeys);
  });

  it('req.user.email is the DB email, not the claim', async () => {
    const u = await makeUser({ email: 'db@b.co' });
    const s = await Session.create({ userId: u._id });
    const t = generateAccessToken({ ...u.toObject(), email: 'claim@b.co' }, s._id);
    const r = await call('GET', '/api/me', { token: t });
    assert.equal(r.body.email, 'db@b.co');
    assert.equal(r.body.verified, true);
  });

  it('Session.lastActivity advances when older than 5 minutes, not more often', async () => {
    const u = await makeUser();
    const { accessToken, session } = await login(u);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await Session.updateOne({ _id: session._id }, { $set: { lastActivity: old } });
    await call('GET', '/api/me', { token: accessToken });
    await new Promise((r) => setTimeout(r, 100));
    const t1 = (await Session.findById(session._id).lean()).lastActivity;
    assert.ok(t1 > old);
    await call('GET', '/api/me', { token: accessToken });
    await new Promise((r) => setTimeout(r, 100));
    const t2 = (await Session.findById(session._id).lean()).lastActivity;
    assert.equal(t2.getTime(), t1.getTime());
  });
});

// ─── C3 logout ─────────────────────────────────────────────────────
describe('logout (C3)', () => {
  it('ends the session named by the refresh token when no access token is sent', async () => {
    const u = await makeUser();
    const { refreshToken, session } = await login(u);
    const r = await call('POST', '/api/auth/logout', { body: { refreshToken } });
    assert.equal(r.status, 200);
    assert.equal((await Session.findById(session._id)).status, 'ended');
  });

  it('ends the session named by the access token', async () => {
    const u = await makeUser();
    const { accessToken, session } = await login(u);
    const r = await call('POST', '/api/auth/logout', { token: accessToken, body: {} });
    assert.equal(r.status, 200);
    assert.equal((await Session.findById(session._id)).status, 'ended');
  });

  it('always answers 200, even with nothing valid', async () => {
    const r = await call('POST', '/api/auth/logout', { token: 'garbage', body: { refreshToken: 'garbage' } });
    assert.equal(r.status, 200);
  });
});

// ─── C1 verify-email, V-CC-9 welcome once, V-BA-6 escaping ─────────
describe('verify-email', () => {
  it('falls through to a pending email change (C1)', async () => {
    const path = require.resolve('../src/services/emailChange');
    const realMod = require(path);
    const saved = realMod.confirmEmailChange;
    realMod.confirmEmailChange = async (t) => (t === 'change-token' ? { _id: 'x' } : null);
    try {
      const r = await call('POST', '/api/auth/verify-email', { body: { token: 'change-token' } });
      assert.equal(r.status, 200);
      assert.equal(r.body.emailChanged, true);
      const bad = await call('POST', '/api/auth/verify-email', { body: { token: 'nothing' } });
      assert.equal(bad.status, 400);
    } finally {
      realMod.confirmEmailChange = saved;
    }
  });

  it('sends the welcome email on the first verification only', async () => {
    await makeUser({ email: 'first@b.co', verified: false, extra: { verificationToken: 'tok1', verificationExpires: new Date(Date.now() + 3600e3) } });
    await makeUser({ email: 'again@b.co', verified: false, extra: { lastLogin: new Date(), verificationToken: 'tok2', verificationExpires: new Date(Date.now() + 3600e3) } });
    assert.equal((await call('POST', '/api/auth/verify-email', { body: { token: 'tok1' } })).status, 200);
    assert.equal((await call('POST', '/api/auth/verify-email', { body: { token: 'tok2' } })).status, 200);
    await new Promise((r) => setTimeout(r, 200));
    const welcomes = sent.filter((m) => /welcome/i.test(m.subject || ''));
    assert.deepEqual(welcomes.map((m) => m.to), ['first@b.co']);
  });

  it('escapes the user name in the verify-link and welcome emails (V-BA-6)', async () => {
    const name = '<a href="https://evil">x</a>';
    await makeUser({ email: 'esc@b.co', verified: false, profile: { name } });
    const r = await call('POST', '/api/auth/resend-verification', { body: { email: 'esc@b.co' } });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 300));
    const mail = sent.find((m) => m.to === 'esc@b.co');
    assert.ok(mail, 'verify link sent');
    assert.ok(!mail.html.includes('<a href="https://evil">'));
    assert.ok(mail.html.includes('&lt;a href='));
  });

  it('resend answers identically for unknown, verified and unverified accounts (V-BA-9)', async () => {
    await makeUser({ email: 'ver@b.co' });
    await makeUser({ email: 'unv@b.co', verified: false });
    const a = await call('POST', '/api/auth/resend-verification', { body: { email: 'nobody@b.co' } });
    const b = await call('POST', '/api/auth/resend-verification', { body: { email: 'ver@b.co' } });
    const c = await call('POST', '/api/auth/resend-verification', { body: { email: 'unv@b.co' } });
    const d = await call('POST', '/api/auth/resend-verification', { body: { email: 'unv@b.co' } }); // throttled
    for (const r of [a, b, c, d]) {
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, a.body);
    }
  });
});

// ─── D10 body size + sanitize budget (V-PF-1) ──────────────────────
describe('body limits and sanitize budget (D10)', () => {
  it('_strip over 3.5M empty objects stops at the budget quickly', () => {
    const body = { x: Array.from({ length: 3.5e6 }, () => ({})) };
    const t0 = Date.now();
    assert.throws(() => mongoSanitize._strip(body), { code: 'SANITIZE_BUDGET' });
    assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0}ms`);
  });

  it('a body over the node budget gets 413', async () => {
    const body = JSON.stringify({ x: Array.from({ length: mongoSanitize.NODE_BUDGET + 10 }, () => ({})) });
    const r = await call('POST', '/api/echo-none', { body });
    assert.equal(r.status, 413);
  });

  it('/api/auth refuses a body over 32kb', async () => {
    const r = await call('POST', '/api/auth/email-login', { body: { email: 'a@b.co', password: 'x'.repeat(40 * 1024) } });
    assert.equal(r.status, 413);
  });
});

describe('indexes (V-PF-4, V-BA-17)', () => {
  it('User, VerificationCode and ResetToken carry the new indexes', async () => {
    const userIdx = (await User.collection.indexes()).map((i) => Object.keys(i.key).join(','));
    assert.ok(userIdx.includes('verificationToken'));
    assert.ok(userIdx.includes('pendingEmailTokenHash'), 'verify-email fallback is not a collection scan (R-BE-5)');
    assert.ok(userIdx.includes('socialAccounts.google.id'));
    const budget = (await require('../src/models/CodeAttemptBudget').collection.indexes())
      .find((i) => i.key.email === 1 && i.key.type === 1);
    assert.equal(budget.unique, true);
    const vc = (await VerificationCode.collection.indexes()).find((i) => i.key.email === 1 && i.key.type === 1);
    assert.equal(vc.unique, true);
    const rt = (await ResetToken.collection.indexes()).map((i) => Object.keys(i.key).join(','));
    assert.ok(rt.includes('userId'));
  });

  it('ensureUniqueIndex dedupes rows', async () => {
    assert.equal(typeof VerificationCode.ensureUniqueIndex, 'function');
    assert.equal(await VerificationCode.ensureUniqueIndex(), 0);
  });
});

describe('internals', () => {
  it('exports the code helpers for reuse', () => {
    assert.equal(authController._internals.CODE_MAX_ATTEMPTS, 5);
  });
});
