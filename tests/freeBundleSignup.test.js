/**
 * P17 integration: the real authRoutes + org bootstrap + tier-info over HTTP
 * against an in-memory Mongo REPLICA SET (bootstrap and the credit grant run
 * transactions). Email sending, Google token checks and Cloudflare siteverify
 * are stubbed. No network beyond 127.0.0.1.
 *
 * Covers: disposable refusal at code send and Google signup, Turnstile on the
 * signup paths (only when creating an account), signals stored at signup,
 * Free bundle withheld at bootstrap for a repeat device or canonical email,
 * never retroactive, tier-info exposure, the article claim re-check at 0, and
 * the emailCanonical backfill script.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.ACCESS_TOKEN_SECRET = 'p17-access';
process.env.REFRESH_TOKEN_SECRET = 'p17-refresh';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';

const db = require('./aiTracker/helpers/db');
const emailService = require('../src/utils/emailService');
const authMiddleware = require('../src/middleware/auth');
const { authenticateToken } = authMiddleware;
const mongoSanitize = require('../src/middleware/mongoSanitize');
const authRoutes = require('../src/routes/authRoutes');
const tierController = require('../src/controllers/tierController');
const User = require('../src/models/User');
const UserCredit = require('../src/models/UserCredit');
const VerificationCode = require('../src/models/VerificationCode');
const Organization = require('../src/models/Organization');
const Invite = require('../src/models/Invite');
const crypto = require('crypto');
const accountDeletion = require('../src/services/accountDeletion');
const tierService = require('../src/services/tierService');
const freeBundle = require('../src/services/freeBundle');
const articleQuotaService = require('../src/services/articleQuotaService');
const { syncTiers } = require('../src/scripts/configTiers');
const { runMigration } = require('../src/scripts/migrateEmailCanonical');
const { FREE_SAMPLE_POOL_CREDITS } = require('../src/config/creditRules');

// ─── stubs ─────────────────────────────────────────────────────────
emailService.sendEmail = async () => ({ messageId: 'x' });
emailService.sendVerificationCodeEmail = async () => {};

let googlePayload = null;
const realVerifyGoogle = authMiddleware.verifyGoogleToken;
authMiddleware.verifyGoogleToken = async () => {
  if (!googlePayload) throw new Error('bad token');
  return { ...googlePayload };
};

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const realFetch = globalThis.fetch;
let siteverifyCalls = 0;
let siteverifyOk = true;
globalThis.fetch = async (url, opts) => {
  if (String(url) === SITEVERIFY) {
    siteverifyCalls++;
    return new Response(JSON.stringify(siteverifyOk ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  return realFetch(url, opts);
};

const realSecret = process.env.TURNSTILE_SECRET_KEY;
const silence = { log: () => {}, error: () => {} };

// ─── harness ───────────────────────────────────────────────────────
let server;
let base;

before(async () => {
  await db.connect();
  await Promise.all([User.init(), VerificationCode.init(), UserCredit.init()]);
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(mongoSanitize);
  app.use('/api/auth', authRoutes);
  app.get('/api/org/tier-info', authenticateToken, tierController.getTierInfo);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
}, { timeout: 120000 });

after(async () => {
  authMiddleware.verifyGoogleToken = realVerifyGoogle;
  globalThis.fetch = realFetch;
  if (realSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
  else process.env.TURNSTILE_SECRET_KEY = realSecret;
  server && server.close();
  try { emailService._transporter.close(); } catch { /* ignore */ }
  await db.disconnect();
});

beforeEach(async () => {
  await db.clear();
  await syncTiers();
  tierService.clearTierCache();
  delete process.env.TURNSTILE_SECRET_KEY;
  siteverifyCalls = 0;
  siteverifyOk = true;
  googlePayload = null;
});

async function call(method, path, { body, headers = {} } = {}) {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json };
}

const PASSWORD = 'Str0ng!Passw0rd';
const DEVICE_A = 'deviceAAAAAAAAAAAAAAAAAAAAAAA1';
const DEVICE_B = 'deviceBBBBBBBBBBBBBBBBBBBBBBB2';

/** Code signup end to end. Returns the HTTP result of /email-signup. */
async function signup(email, { device = null, cookieDevice = null, token = null, ip = null } = {}) {
  const headers = {};
  if (device) headers['x-sr-did'] = device;
  if (cookieDevice) headers.cookie = `sr_did=${cookieDevice}`;
  if (token) headers['cf-turnstile-response'] = token;
  if (ip) headers['x-forwarded-for'] = ip;
  const sent = await call('POST', '/api/auth/send-verification-code', { body: { email }, headers });
  if (sent.status !== 200) return sent;
  const row = await VerificationCode.findOne({ email: email.toLowerCase(), type: 'signup' }).lean();
  return call('POST', '/api/auth/email-signup', {
    body: { name: 'Test User', email, password: PASSWORD, verificationCode: row.code },
    headers,
  });
}

const userBy = (email) => User.findOne({ email: email.toLowerCase() }).lean();
const sampleOf = async (u) => UserCredit.findOne({ userId: u._id }).lean();

describe('disposable email', () => {
  it('code send refuses a throwaway address with 400 EMAIL_DISPOSABLE, no code issued', async () => {
    const r = await call('POST', '/api/auth/send-verification-code', { body: { email: 'bot@mailinator.com' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'EMAIL_DISPOSABLE');
    assert.ok(!r.body.error.includes('\u2014'));
    assert.equal(await VerificationCode.countDocuments(), 0);
  });

  it('Google signup refuses a throwaway address with 400 and creates nothing', async () => {
    googlePayload = { googleId: 'g-disp', email: 'bot@mailinator.com', emailVerified: true, name: 'Bot' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'EMAIL_DISPOSABLE');
    assert.equal(await User.countDocuments(), 0);
  });
});

describe('Turnstile on the signup paths', () => {
  it('unconfigured (test env): signup works without a token', async () => {
    const r = await signup('plain@example.com');
    assert.equal(r.status, 201);
    assert.equal(siteverifyCalls, 0);
  });

  it('configured: code send needs a token; a good token sends the code', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    const no = await call('POST', '/api/auth/send-verification-code', { body: { email: 'a@example.com' } });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, 'TURNSTILE_REQUIRED');
    assert.equal(await VerificationCode.countDocuments(), 0);

    siteverifyOk = false;
    const bad = await call('POST', '/api/auth/send-verification-code', { body: { email: 'a@example.com', turnstileToken: 't' } });
    assert.equal(bad.status, 403);
    assert.equal(bad.body.code, 'TURNSTILE_FAILED');

    siteverifyOk = true;
    const ok = await call('POST', '/api/auth/send-verification-code', { body: { email: 'a@example.com' }, headers: { 'cf-turnstile-response': 't' } });
    assert.equal(ok.status, 200);
    assert.equal(await VerificationCode.countDocuments(), 1);
  });

  it('configured: email signup needs a token before the code is spent', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    await call('POST', '/api/auth/send-verification-code', { body: { email: 'b@example.com', turnstileToken: 't1' } });
    const row = await VerificationCode.findOne({ email: 'b@example.com' }).lean();
    const no = await call('POST', '/api/auth/email-signup', { body: { name: 'B', email: 'b@example.com', password: PASSWORD, verificationCode: row.code } });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, 'TURNSTILE_REQUIRED');
    const after1 = await VerificationCode.findOne({ email: 'b@example.com' }).lean();
    assert.equal(after1.attempts, 0, 'the code was not spent');
    const ok = await call('POST', '/api/auth/email-signup', { body: { name: 'B', email: 'b@example.com', password: PASSWORD, verificationCode: row.code, turnstileToken: 't2' } });
    assert.equal(ok.status, 201);
  });

  it('configured: a NEW Google account needs a token; an existing one signs in without', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    googlePayload = { googleId: 'g-1', email: 'gee@example.com', emailVerified: true, name: 'Gee' };
    const no = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, 'TURNSTILE_REQUIRED');
    assert.equal(await User.countDocuments(), 0);

    const ok = await call('POST', '/api/auth/google-auth', { body: { credential: 'c', turnstileToken: 't' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.isNewUser, true);

    const calls = siteverifyCalls;
    const again = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' } });
    assert.equal(again.status, 200);
    assert.equal(again.body.isNewUser, false);
    assert.equal(siteverifyCalls, calls, 'a sign in never asks Cloudflare');
  });
});

describe('signals stored at signup', () => {
  it('stores canonical email, device id (header) and a hashed IP, never the raw IP', async () => {
    const r = await signup('Jo.Hn+tag@Gmail.com', { device: DEVICE_A, ip: '203.0.113.9' });
    assert.equal(r.status, 201);
    const u = await userBy('jo.hn+tag@gmail.com');
    assert.equal(u.emailCanonical, 'john@gmail.com');
    assert.equal(u.signupDeviceId, DEVICE_A);
    assert.match(u.signupIpHash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(u).includes('203.0.113.9'));
    assert.equal(u.freeBundleWithheld, false);
  });

  it('reads the device id from the sr_did cookie too', async () => {
    await signup('cookie@example.com', { cookieDevice: DEVICE_B });
    assert.equal((await userBy('cookie@example.com')).signupDeviceId, DEVICE_B);
  });

  it('the signals never reach the auth response', async () => {
    const r = await signup('resp@example.com', { device: DEVICE_A });
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes(DEVICE_A));
    assert.ok(!text.includes('signupIpHash'));
  });
});

describe('Free bundle withheld at bootstrap', () => {
  it('first account on a device gets the sample; a second account on the same device gets none', async () => {
    assert.equal((await signup('first@example.com', { device: DEVICE_A })).status, 201);
    const first = await userBy('first@example.com');
    assert.equal(first.freeBundleWithheld, false);
    assert.equal((await sampleOf(first))?.freeCredits, FREE_SAMPLE_POOL_CREDITS);

    assert.equal((await signup('second@example.com', { device: DEVICE_A })).status, 201, 'the account is still created');
    const second = await userBy('second@example.com');
    assert.equal(second.freeBundleWithheld, true);
    assert.equal(second.freeBundleWithheldReason, 'device');
    assert.ok(second.freeBundleWithheldAt);
    const credit = await sampleOf(second);
    assert.ok(!credit || !credit.grantedAt, 'no sample pool for the repeat');
    assert.ok(await Organization.exists({ ownerId: second._id }), 'the org is still bootstrapped');
  });

  it('a gmail dots/plus spelling of an existing address gets none (reason email)', async () => {
    await signup('john.doe@gmail.com', { device: DEVICE_A });
    await signup('JohnDoe+free@googlemail.com', { device: DEVICE_B });
    const repeat = await userBy('johndoe+free@googlemail.com');
    assert.equal(repeat.freeBundleWithheld, true);
    assert.equal(repeat.freeBundleWithheldReason, 'email');
  });

  it('a different device and a different address both get the bundle', async () => {
    await signup('one@example.com', { device: DEVICE_A });
    await signup('two@example.com', { device: DEVICE_B });
    assert.equal((await userBy('two@example.com')).freeBundleWithheld, false);
    assert.ok((await sampleOf(await userBy('two@example.com')))?.grantedAt);
  });

  it('a withheld account does not count as "received", and neither does an invite-joined one', async () => {
    await User.create({ userId: 9100001, email: 'inv@example.com', emailCanonical: 'inv@example.com', signupDeviceId: DEVICE_A, joinedViaInvite: true });
    await User.create({ userId: 9100002, email: 'held@example.com', emailCanonical: 'held@example.com', signupDeviceId: DEVICE_A, freeBundleWithheld: true });
    await signup('fresh@example.com', { device: DEVICE_A });
    assert.equal((await userBy('fresh@example.com')).freeBundleWithheld, false);
  });

  it('Google signup is withheld the same way (device header)', async () => {
    await signup('owner@example.com', { device: DEVICE_A });
    googlePayload = { googleId: 'g-2', email: 'other@example.com', emailVerified: true, name: 'Other' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c' }, headers: { 'x-sr-did': DEVICE_A } });
    assert.equal(r.status, 200);
    const u = await userBy('other@example.com');
    assert.equal(u.signupDeviceId, DEVICE_A);
    assert.equal(u.freeBundleWithheld, true);
  });

  it('never retroactive: an account that already holds its sample is never withheld', async () => {
    await signup('legacy@example.com', { device: DEVICE_A });
    const legacy = await userBy('legacy@example.com');
    // Another account with the same canonical address appears later (e.g. backfill).
    await User.create({ userId: 9100003, email: 'Legacy+x@example.com', emailCanonical: 'legacy@example.com' });
    assert.equal(await freeBundle.decide(legacy._id), false);
    assert.equal((await userBy('legacy@example.com')).freeBundleWithheld, false);
  });

  it('decide() persists the verdict and answers the same next time', async () => {
    await signup('p1@example.com', { device: DEVICE_A });
    await signup('p2@example.com', { device: DEVICE_A });
    const p2 = await userBy('p2@example.com');
    assert.equal(await freeBundle.decide(p2._id), true);
    assert.equal(await freeBundle.isWithheld({ userId: p2._id }), true);
  });
});

describe('tier-info and the free-quota path', () => {
  async function tokenFor(email, device) {
    const r = await realFetch(`${base}/api/auth/send-verification-code`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-sr-did': device }, body: JSON.stringify({ email }),
    });
    assert.equal(r.status, 200);
    const row = await VerificationCode.findOne({ email }).lean();
    const s = await realFetch(`${base}/api/auth/email-signup`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-sr-did': device },
      body: JSON.stringify({ name: 'T', email, password: PASSWORD, verificationCode: row.code }),
    });
    assert.equal(s.status, 201);
    const body = await s.json();
    return body.accessToken;
  }

  it('tier-info exposes freeBundleWithheld and reads the four Free allowances as 0', async () => {
    const okToken = await tokenFor('ok@example.com', DEVICE_A);
    const heldToken = await tokenFor('held2@example.com', DEVICE_A);

    const ok = await call('GET', '/api/org/tier-info', { headers: { authorization: `Bearer ${okToken}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.freeBundleWithheld, false);
    assert.equal(ok.body.usage.articlesCreated.limit, 2);

    const held = await call('GET', '/api/org/tier-info', { headers: { authorization: `Bearer ${heldToken}` } });
    assert.equal(held.status, 200);
    assert.equal(held.body.tier, 'free');
    assert.equal(held.body.freeBundleWithheld, true);
    for (const k of ['articlesCreated', 'keywordSearches', 'auditsRun', 'aiTrackerPromptsCreated']) {
      assert.equal(held.body.usage[k].limit, 0, k);
      assert.equal(held.body.freeQuotaSlots[k].limit, 0, k);
    }
    assert.equal(held.body.creditBalance.userFree, 0, 'no sample pool');
  });

  it('the article claim re-check (articleQuotaService) is at 0 for a withheld user', async () => {
    await signup('c1@example.com', { device: DEVICE_A });
    await signup('c2@example.com', { device: DEVICE_A });
    const ok = await userBy('c1@example.com');
    const held = await userBy('c2@example.com');
    const orgOf = async (u) => (await Organization.findOne({ ownerId: u._id }).lean())._id;
    const ctx = async (u) => ({ orgId: String(await orgOf(u)), userId: String(u._id), isUserLevel: true, orgCounted: true, lifetime: true, quotaSource: null });

    assert.equal((await articleQuotaService.checkRoom(await ctx(ok))).ok, true);
    const room = await articleQuotaService.checkRoom(await ctx(held));
    assert.equal(room.ok, false);
    assert.equal(room.payload.quota.limit, 0);
    assert.equal(room.payload.code, 'ARTICLE_LIMIT_REACHED');
    // Review fix: the re-check says why (not the generic "used all 0").
    assert.equal(room.payload.error, freeBundle.WITHHELD_ERROR);
    assert.equal(room.payload.quota.freeBundleWithheld, true);
  });
});

// Review fix: invited signups never send a token (the register page shows no
// widget for an invite), so the backend skip must hold with the secret SET.
describe('invites skip Turnstile while it is switched on', () => {
  async function makeInvite(email) {
    const owner = await User.create({ userId: 9200001, email: 'owner@example.com', verified: true });
    const org = await Organization.create({ name: 'Acme', slug: `acme-${crypto.randomBytes(4).toString('hex')}`, ownerId: owner._id, isPersonal: false });
    const raw = crypto.randomBytes(32).toString('hex');
    await Invite.create({
      email, organizationId: org._id, role: 'viewer', accessScope: 'all',
      tokenHash: Invite.hashToken(raw), invitedBy: owner._id, expiresAt: new Date(Date.now() + 86400000),
    });
    return raw;
  }

  it('email signup with a matching invite and no token: 201, Cloudflare never asked', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    const raw = await makeInvite('mate@example.com');
    const r = await call('POST', '/api/auth/email-signup', { body: { name: 'Mate', email: 'mate@example.com', password: PASSWORD, inviteToken: raw } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(siteverifyCalls, 0);
    assert.equal((await userBy('mate@example.com')).joinedViaInvite, true);
  });

  it('Google with a matching platform invite and no token: 200, Cloudflare never asked', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    const raw = await makeInvite('gmate@example.com');
    googlePayload = { googleId: 'g-inv', email: 'gmate@example.com', emailVerified: true, name: 'G Mate' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c', inviteToken: raw } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.isNewUser, true);
    assert.equal(siteverifyCalls, 0);
  });

  it('Google with an invite for ANOTHER address still needs a token', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    const raw = await makeInvite('someone-else@example.com');
    googlePayload = { googleId: 'g-oth', email: 'stranger@example.com', emailVerified: true, name: 'Stranger' };
    const r = await call('POST', '/api/auth/google-auth', { body: { credential: 'c', inviteToken: raw } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'TURNSTILE_REQUIRED');
    assert.equal(await userBy('stranger@example.com'), null);
  });
});

// Review fix: no readable address stays on a deleted account.
describe('account deletion keeps a hash, not the address', () => {
  it('scrubs emailCanonical and the IP hash, keeps an HMAC and the device id; signing up again gets no bundle', async () => {
    assert.equal((await signup('Del.Me+x@gmail.com', { device: DEVICE_A, ip: '203.0.113.5' })).status, 201);
    const before = await userBy('del.me+x@gmail.com');
    assert.equal(before.emailCanonical, 'delme@gmail.com');
    await accountDeletion.finalizeAccountDeletion(before, { notify: false });

    const gone = await User.findById(before._id).lean();
    assert.equal(gone.status, 'deleted');
    assert.equal(gone.emailCanonical, undefined);
    assert.equal(gone.signupIpHash, undefined);
    assert.equal(gone.emailCanonicalHash, freeBundle.hashCanonicalEmail('delme@gmail.com'));
    assert.equal(gone.signupDeviceId, DEVICE_A, 'the random device id stays (abuse signal)');
    assert.ok(!JSON.stringify(gone).toLowerCase().includes('delme'), 'no readable address left');
    assert.ok(gone.deletedAt instanceof Date, 'the 12-month clock starts');

    // Same mailbox, other device: recognised through the hash.
    assert.equal((await signup('delme@gmail.com', { device: DEVICE_B })).status, 201);
    const again = await userBy('delme@gmail.com');
    assert.equal(again.freeBundleWithheld, true);
    assert.equal(again.freeBundleWithheldReason, 'email');
  });

  it('12 months after deletion the hash and device id are gone, and a new signup gets the Free bundle', async () => {
    assert.equal((await signup('year.later@gmail.com', { device: DEVICE_A })).status, 201);
    const before = await userBy('year.later@gmail.com');
    await accountDeletion.finalizeAccountDeletion(before, { notify: false });
    const deletedAt = (await User.findById(before._id).lean()).deletedAt;

    // A second pass over the deleted row keeps the first deletion time.
    await accountDeletion.finalizeAccountDeletion(await User.findById(before._id).lean(), { notify: false });
    const twice = await User.findById(before._id).lean();
    assert.equal(twice.deletedAt.getTime(), deletedAt.getTime());
    assert.equal(twice.emailCanonicalHash, freeBundle.hashCanonicalEmail('yearlater@gmail.com'));

    // One day short of 12 months: kept.
    const almost = new Date(deletedAt);
    almost.setUTCMonth(almost.getUTCMonth() + 12);
    almost.setUTCDate(almost.getUTCDate() - 1);
    assert.equal((await accountDeletion.purgeExpiredDeletedAccountSignals({ now: almost })).purged, 0);

    const yearOn = new Date(deletedAt);
    yearOn.setUTCMonth(yearOn.getUTCMonth() + 12);
    assert.equal((await accountDeletion.purgeExpiredDeletedAccountSignals({ now: yearOn })).purged, 1);
    const purged = await User.findById(before._id).lean();
    assert.equal(purged.emailCanonicalHash, undefined);
    assert.equal(purged.signupDeviceId, undefined);
    assert.equal(purged.status, 'deleted');

    // Same mailbox and device: nothing left to match, so the bundle is given.
    assert.equal((await signup('yearlater@gmail.com', { device: DEVICE_A })).status, 201);
    const fresh = await userBy('yearlater@gmail.com');
    assert.equal(fresh.freeBundleWithheld, false);
    assert.equal((await sampleOf(fresh))?.freeCredits, FREE_SAMPLE_POOL_CREDITS);
  });
});

describe('scripts/migrateEmailCanonical', () => {
  it('skips deleted accounts (no shared deleted@invalid group) and scrubs a plain address left on one', async () => {
    await User.collection.insertMany([
      { userId: 11, email: 'deleted+aaa@invalid', status: 'deleted' },
      { userId: 12, email: 'deleted+bbb@invalid', status: 'deleted' },
      { userId: 13, email: 'deleted+ccc@invalid', status: 'deleted', emailCanonical: 'old@example.com' },
      { userId: 14, email: 'live@example.com' },
    ]);
    const dry = await runMigration({ log: silence });
    assert.equal(dry.deleted, 3);
    assert.equal(dry.scrubbed, 1);
    assert.equal(dry.sharedGroups, 0, 'deleted rows are not one big shared group');
    assert.equal(dry.changed, 1);
    assert.equal((await User.findOne({ userId: 13 }).lean()).emailCanonical, 'old@example.com', 'dry run wrote nothing');

    await runMigration({ apply: true, log: silence });
    const scrubbed = await User.findOne({ userId: 13 }).lean();
    assert.equal(scrubbed.emailCanonical, undefined);
    assert.equal(scrubbed.emailCanonicalHash, freeBundle.hashCanonicalEmail('old@example.com'));
    assert.equal((await User.findOne({ userId: 11 }).lean()).emailCanonical, undefined, 'never deleted@invalid');
    assert.equal((await runMigration({ apply: true, log: silence })).scrubbed, 0, 'idempotent');
  });

  it('dry run writes nothing; --apply backfills; re-run is a no-op', async () => {
    await User.collection.insertMany([
      { userId: 1, email: 'a.b.c@gmail.com' },
      { userId: 2, email: 'abc+x@gmail.com' },
      { userId: 3, email: 'z+tag@example.com' },
      { userId: 4, email: 'done@example.com', emailCanonical: 'done@example.com' },
    ]);
    const dry = await runMigration({ log: silence });
    assert.equal(dry.scanned, 4);
    assert.equal(dry.changed, 3);
    assert.equal(dry.unchanged, 1);
    assert.equal(dry.sharedGroups, 1);
    assert.equal(dry.sharedAccounts, 2);
    assert.equal(await User.countDocuments({ emailCanonical: { $type: 'string' } }), 1, 'dry run wrote nothing');

    const applied = await runMigration({ apply: true, log: silence, batchSize: 2 });
    assert.equal(applied.changed, 3);
    assert.equal((await User.findOne({ userId: 1 }).lean()).emailCanonical, 'abc@gmail.com');
    assert.equal((await User.findOne({ userId: 2 }).lean()).emailCanonical, 'abc@gmail.com');
    assert.equal((await User.findOne({ userId: 3 }).lean()).emailCanonical, 'z@example.com');

    const again = await runMigration({ apply: true, log: silence });
    assert.equal(again.changed, 0);
  });

  it('the emailCanonical index is partial and not unique', async () => {
    const indexes = await User.collection.indexes();
    const idx = indexes.find((i) => i.key && i.key.emailCanonical === 1);
    assert.ok(idx, 'index exists');
    assert.ok(!idx.unique, 'not unique');
    assert.deepEqual(idx.partialFilterExpression, { emailCanonical: { $type: 'string' } });
  });
});
