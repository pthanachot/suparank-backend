/**
 * Click to signup attribution (SPEC-3 section C), end to end on a real
 * in-memory MongoDB:
 *
 *   1. services/newsletter/attribution.js: which hosts we may decorate, what
 *      the click redirect appends, and what a client-reported value normalizes
 *      to;
 *   2. the public click route: a verified target on one of OUR hosts carries
 *      the campaign tag, every other host redirects byte identical;
 *   3. POST /api/auth/email-signup and /api/auth/google-auth: the value is
 *      stored on User.acquisition, and a malformed one is ignored SILENTLY so
 *      the signup still succeeds;
 *   4. the reporting counts (campaign report + growth).
 *
 * The invariant the owner asked for, asserted throughout: a subscriber and a
 * user are never joined. Nothing here ever reads a subscriber by a user's
 * email, and no email is ever written onto a user from the newsletter side.
 */
process.env.NEWSLETTER_SECRET = process.env.NEWSLETTER_SECRET || 'test-newsletter-secret';
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'test-refresh-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');

const fake = (rel, exports) => {
  const p = require.resolve(path.join(SRC, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

// ─── fakes (everything signup touches except the database) ───────────
const sent = [];
fake('utils/emailService.js', {
  sendEmail: async (o) => {
    sent.push(o);
    return {};
  },
  sendVerificationCodeEmail: async () => ({}),
  sendPasswordResetCodeEmail: async () => ({}),
});
const systemSettings = { emailNotificationsEnabled: false };
fake('services/systemSettingsService.js', {
  getSettings: () => systemSettings,
  loadSettings: async () => systemSettings,
  onSettingsChange: () => {},
});
fake('controllers/emailPortalController.js', { applyCustomTemplate: async () => {} });
fake('services/creditService.js', { grantFreeCredits: async () => ({}) });
fake('services/tierService.js', { getTierConfig: async () => ({}) });
fake('services/orgBootstrapService.js', { bootstrapNewUser: async () => null, ensureUserHasOrg: async () => null });
fake('services/inviteService.js', { findValidInvite: async () => null, acceptInvite: async () => null });
fake('services/domainService.js', { resolveBaseUrlFromRequest: async () => 'https://app.test' });
let googleUser = { email: 'g@example.com', name: 'G', picture: '', googleId: 'gid-1', emailVerified: true };
fake('middleware/auth.js', {
  authenticateToken: (req, res, next) => next(),
  verifyGoogleToken: async () => googleUser,
});
fake('services/publicToolsService.js', { consumeRateLimit: async () => ({ allowed: true, remaining: 9 }) });

const express = require('express');
const db = require('../helpers/memoryMongo');
const attribution = require(path.join(SRC, 'services/newsletter/attribution.js'));
const links = require(path.join(SRC, 'services/newsletter/links.js'));
const { randomToken } = require(path.join(SRC, 'services/newsletter/tokens.js'));
const campaignService = require(path.join(SRC, 'services/newsletter/campaignService.js'));
const growthService = require(path.join(SRC, 'services/newsletter/growthService.js'));
const v = require(path.join(SRC, 'validators/authValidators.js'));
const User = require(path.join(SRC, 'models/User.js'));
const Sub = require(path.join(SRC, 'models/NewsletterSubscriber.js'));
const Send = require(path.join(SRC, 'models/NewsletterSend.js'));
const Campaign = require(path.join(SRC, 'models/NewsletterCampaign.js'));

let server;
let base;

before(async () => {
  await db.connect();
  await Promise.all([User.init(), Sub.init(), Send.init()]);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/public/newsletter', require(path.join(SRC, 'routes/publicNewsletterRoutes.js')));
  app.use('/api/auth', require(path.join(SRC, 'routes/authRoutes.js')));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await db.disconnect();
});

beforeEach(async () => {
  await db.clear();
  sent.length = 0;
  process.env.APP_URL = 'https://app.test';
  googleUser = { email: 'g@example.com', name: 'G', picture: '', googleId: 'gid-1', emailVerified: true };
});

const postJson = (p, body) =>
  fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
  });

const ID = '507f1f77bcf86cd799439011';

// Signup needs proof of the inbox (security pass D2): seed a valid code the way
// tests/authSecurity.test.js does, then send it with the signup.
const VerificationCode = require(path.join(SRC, 'models/VerificationCode.js'));
async function signupWithCode(body) {
  await VerificationCode.create({
    email: String(body.email).toLowerCase(),
    type: 'signup',
    code: '123456',
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    lastSentAt: new Date(),
  });
  return postJson('/api/auth/email-signup', { ...body, verificationCode: '123456' });
}

/* ──────────────────────────────────────────────────────────────────
   1. the service
   ────────────────────────────────────────────────────────────────── */

describe('attribution service: which hosts we may decorate', () => {
  it('our own hosts come from APP_URL, with and without www', () => {
    const hosts = attribution.ourHostnames();
    assert.ok(hosts.has('app.test'));
    assert.ok(hosts.has('www.app.test'));
    assert.ok(attribution.isOwnUrl('https://app.test/pricing'));
    assert.ok(attribution.isOwnUrl('https://www.app.test/pricing'));
    assert.equal(attribution.isOwnUrl('https://example.com/'), false);
    assert.equal(attribution.isOwnUrl('https://sub.app.test/'), false);
  });

  it('a www APP_URL also covers the bare domain', () => {
    process.env.APP_URL = 'https://www.site.test';
    try {
      assert.ok(attribution.isOwnUrl('https://site.test/x'));
      assert.ok(attribution.isOwnUrl('https://www.site.test/x'));
    } finally {
      process.env.APP_URL = 'https://app.test';
    }
  });

  it('a malformed FRONTEND_URL is ignored instead of breaking every click', () => {
    const prev = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'not a url';
    try {
      assert.ok(attribution.ourHostnames().has('app.test'));
      assert.ok(attribution.isOwnUrl('https://app.test/x'));
    } finally {
      if (prev === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = prev;
    }
  });

  it('non http(s) and unparseable targets are never ours', () => {
    for (const u of ['javascript:alert(1)', 'mailto:a@b.co', 'app.test/x', '', null, undefined, 42]) {
      assert.equal(attribution.isOwnUrl(u), false, String(u));
    }
  });
});

describe('attribution service: decorateTarget', () => {
  it('our host gains utm_source, utm_medium, utm_campaign and nl_c', () => {
    const out = new URL(attribution.decorateTarget('https://app.test/pricing', ID));
    assert.equal(out.searchParams.get('utm_source'), 'newsletter');
    assert.equal(out.searchParams.get('utm_medium'), 'email');
    assert.equal(out.searchParams.get('utm_campaign'), ID);
    assert.equal(out.searchParams.get('nl_c'), ID);
  });

  it('a foreign host comes back byte identical, query and fragment included', () => {
    const url = 'https://example.com/post?a=1&b=two%20words&c=%C3%A9#frag';
    assert.equal(attribution.decorateTarget(url, ID), url);
  });

  it('params the author wrote are never overwritten', () => {
    const out = new URL(
      attribution.decorateTarget(`https://app.test/x?utm_source=twitter&nl_c=abc&keep=1`, ID)
    );
    assert.equal(out.searchParams.get('utm_source'), 'twitter');
    assert.equal(out.searchParams.get('nl_c'), 'abc');
    assert.equal(out.searchParams.get('keep'), '1');
    // The ones the author did not write are still added.
    assert.equal(out.searchParams.get('utm_medium'), 'email');
    assert.equal(out.searchParams.get('utm_campaign'), ID);
  });

  it('the fragment survives the rewrite', () => {
    assert.ok(attribution.decorateTarget('https://app.test/x#faq', ID).endsWith('#faq'));
  });

  it('no campaign id: the source is still honest, but no issue is claimed', () => {
    for (const bad of [null, '', 'not-an-id', ID.slice(0, 10)]) {
      const out = new URL(attribution.decorateTarget('https://app.test/x', bad));
      assert.equal(out.searchParams.get('utm_source'), 'newsletter');
      assert.equal(out.searchParams.get('utm_medium'), 'email');
      assert.equal(out.searchParams.has('nl_c'), false, String(bad));
      assert.equal(out.searchParams.has('utm_campaign'), false, String(bad));
    }
  });

  it('a target it cannot parse comes back unchanged', () => {
    assert.equal(attribution.decorateTarget('://nope', ID), '://nope');
    assert.equal(attribution.decorateTarget('', ID), '');
  });
});

describe('attribution service: acquisitionFrom (never throws, never 400s)', () => {
  const ok = (raw) => attribution.acquisitionFrom(raw);

  it('keeps a well formed value', () => {
    const at = '2026-12-10T10:00:00.000Z';
    const out = ok({ source: 'newsletter', campaignId: ID, landingPath: '/pricing', at });
    assert.equal(out.source, 'newsletter');
    assert.equal(out.campaignId, ID);
    assert.equal(out.landingPath, '/pricing');
    assert.equal(out.at.toISOString(), at);
  });

  it('drops the whole value when the source is not ours', () => {
    assert.equal(ok({ source: 'twitter', campaignId: ID }), null);
    assert.equal(ok({ campaignId: ID }), null);
  });

  it('drops a bad campaign id but keeps the source', () => {
    const out = ok({ source: 'newsletter', campaignId: 'zz', landingPath: '/x' });
    assert.deepEqual(Object.keys(out).sort(), ['landingPath', 'source']);
  });

  it('a landing path is a path, with the query and fragment cut off', () => {
    assert.equal(ok({ source: 'newsletter', landingPath: '/a?b=1#c' }).landingPath, '/a');
    assert.equal(ok({ source: 'newsletter', landingPath: 'https://evil/x' }).landingPath, undefined);
    assert.equal(ok({ source: 'newsletter', landingPath: '/' + 'a'.repeat(999) }).landingPath.length, 200);
  });

  it('junk dates are left out rather than stored', () => {
    assert.equal(ok({ source: 'newsletter', at: 'yesterday' }).at, undefined);
    assert.equal(ok({ source: 'newsletter', at: '2999-01-01T00:00:00Z' }).at, undefined);
  });

  it('every hostile shape becomes null, silently', () => {
    for (const bad of [null, undefined, '', 0, 'newsletter', [], [1], { source: {} }, { source: ['newsletter'] }]) {
      assert.equal(ok(bad), null, JSON.stringify(bad));
    }
  });
});

/* ──────────────────────────────────────────────────────────────────
   2. the click redirect
   ────────────────────────────────────────────────────────────────── */

describe('click redirect carries the campaign tag', () => {
  const pathOf = (u) => {
    const url = new URL(u);
    return `${url.pathname.replace('/api/public-newsletter', '')}${url.search}`;
  };
  const clickPath = (sendId, target) => `/api/public/newsletter${pathOf(links.clickUrl(sendId, target))}`;

  async function seed() {
    const sub = await Sub.create({ email: `r-${Date.now()}@x.co`, status: 'subscribed', unsubToken: randomToken() });
    const camp = await Campaign.create({ subject: 'Issue 7' });
    const send = await Send.create({ campaignId: camp._id, subscriberId: sub._id, email: sub.email, status: 'sent' });
    return { sub, camp, send };
  }

  it('our host: nl_c names the campaign of that send', async () => {
    const { camp, send } = await seed();
    const res = await fetch(`${base}${clickPath(String(send._id), 'https://app.test/pricing')}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, 'https://app.test/pricing');
    assert.equal(loc.searchParams.get('nl_c'), String(camp._id));
    assert.equal(loc.searchParams.get('utm_campaign'), String(camp._id));
    assert.equal(loc.searchParams.get('utm_source'), 'newsletter');
    assert.equal(loc.searchParams.get('utm_medium'), 'email');
  });

  it('a www link to our own site is tagged too', async () => {
    const { camp, send } = await seed();
    const target = 'https://www.app.test/pricing';
    const res = await fetch(`${base}${clickPath(String(send._id), target)}`, { redirect: 'manual' });
    assert.equal(new URL(res.headers.get('location')).searchParams.get('nl_c'), String(camp._id));
  });

  it('another site is redirected to untouched, exactly as before', async () => {
    const { send } = await seed();
    const target = 'https://example.com/post?a=1&b=two%20words&c=%C3%A9#frag';
    const res = await fetch(`${base}${clickPath(String(send._id), target)}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), target);
  });

  it('the signature still covers the ORIGINAL url: a tampered target is refused', async () => {
    const { send } = await seed();
    const id = String(send._id);
    const sig = new URL(links.clickUrl(id, 'https://app.test/pricing')).searchParams.get('s');
    const res = await fetch(
      `${base}/api/public/newsletter/c/${id}?u=${encodeURIComponent('https://app.test/pricing?nl_c=deadbeef')}&s=${sig}`,
      { redirect: 'manual' }
    );
    assert.equal(res.headers.get('location'), 'https://app.test/newsletter');
  });

  it('an unknown send still redirects, just without a campaign', async () => {
    const res = await fetch(`${base}${clickPath(ID, 'https://app.test/pricing')}`, { redirect: 'manual' });
    const loc = new URL(res.headers.get('location'));
    assert.equal(loc.searchParams.has('nl_c'), false);
    assert.equal(loc.searchParams.get('utm_source'), 'newsletter');
  });
});

/* ──────────────────────────────────────────────────────────────────
   3. signup
   ────────────────────────────────────────────────────────────────── */

describe('the signup schemas drop a bad attribution instead of rejecting', () => {
  const body = { email: 'a@b.co', password: 'Passw0rd!' };
  it('a good value survives', () => {
    const r = v.emailSignupSchema.safeParse({ ...body, attribution: { source: 'newsletter', campaignId: ID } });
    assert.equal(r.success, true);
    assert.equal(r.data.attribution.campaignId, ID);
  });
  it('every malformed value parses to undefined, never to a 400', () => {
    for (const bad of ['x', 42, [], { source: 1 }, { source: 'newsletter', at: 1 }, { source: 'a'.repeat(99) }]) {
      const r = v.emailSignupSchema.safeParse({ ...body, attribution: bad });
      assert.equal(r.success, true, JSON.stringify(bad));
      assert.equal(r.data.attribution, undefined, JSON.stringify(bad));
    }
  });
  it('the google schema behaves the same', () => {
    const r = v.googleAuthSchema.safeParse({ credential: 'c', attribution: 'nope' });
    assert.equal(r.success, true);
    assert.equal(r.data.attribution, undefined);
  });
});

describe('POST /api/auth/email-signup stores the acquisition', () => {
  const signup = (extra) =>
    signupWithCode({
      name: 'A',
      email: `u-${Math.random().toString(16).slice(2)}@example.com`,
      password: 'Passw0rd!',
      ...extra,
    });

  it('a newsletter first touch lands on User.acquisition', async () => {
    const at = '2026-12-09T08:00:00.000Z';
    const res = await signup({ attribution: { source: 'newsletter', campaignId: ID, landingPath: '/pricing', at } });
    assert.equal(res.status, 201);
    const email = (await res.json()).user.email;
    const u = await User.findOne({ email }).lean();
    assert.equal(u.acquisition.source, 'newsletter');
    assert.equal(String(u.acquisition.campaignId), ID);
    assert.equal(u.acquisition.landingPath, '/pricing');
    assert.equal(u.acquisition.at.toISOString(), at);
    // The self-reported onboarding answer is a different field and stays empty.
    assert.deepEqual(u.onboarding.referralSources || [], []);
  });

  it('no attribution: acquisition is null and the account is normal', async () => {
    const res = await signup({});
    assert.equal(res.status, 201);
    const u = await User.findOne({ email: (await res.json()).user.email }).lean();
    assert.equal(u.acquisition, null);
  });

  it('a malformed attribution is ignored silently and the signup still succeeds', async () => {
    for (const bad of [
      'newsletter',
      { source: 'twitter', campaignId: ID },
      { source: 'newsletter', campaignId: { $ne: null } },
      { source: 'newsletter', campaignId: 'not-an-id', landingPath: 'https://evil/x', at: 'soon' },
      [],
      null,
    ]) {
      const res = await signup({ attribution: bad });
      assert.equal(res.status, 201, JSON.stringify(bad));
      const u = await User.findOne({ email: (await res.json()).user.email }).lean();
      const stored = u.acquisition;
      // Either nothing was stored, or only the parts we trust.
      if (stored) {
        assert.equal(stored.source, 'newsletter');
        assert.equal(stored.campaignId, undefined);
        assert.equal(stored.landingPath, undefined);
      }
    }
  });

  it('an oversized attribution object does not 400 the signup', async () => {
    const res = await signup({
      attribution: { source: 'newsletter', campaignId: 'x'.repeat(5000), landingPath: 'y'.repeat(5000) },
    });
    assert.equal(res.status, 201);
  });
});

describe('POST /api/auth/google-auth stores it only on a new account', () => {
  it('a new Google account keeps the attribution', async () => {
    googleUser = { email: 'new@example.com', name: 'N', picture: '', googleId: 'gid-new', emailVerified: true };
    const res = await postJson('/api/auth/google-auth', {
      credential: 'tok',
      attribution: { source: 'newsletter', campaignId: ID },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).isNewUser, true);
    const u = await User.findOne({ email: 'new@example.com' }).lean();
    assert.equal(String(u.acquisition.campaignId), ID);
  });

  it('an existing account is NOT re-attributed by a later login', async () => {
    googleUser = { email: 'old@example.com', name: 'O', picture: '', googleId: 'gid-old', emailVerified: true };
    await postJson('/api/auth/google-auth', { credential: 'tok' });
    const before = await User.findOne({ email: 'old@example.com' }).lean();
    assert.equal(before.acquisition, null);
    const res = await postJson('/api/auth/google-auth', {
      credential: 'tok',
      attribution: { source: 'newsletter', campaignId: ID },
    });
    assert.equal((await res.json()).isNewUser, false);
    const after = await User.findOne({ email: 'old@example.com' }).lean();
    assert.equal(after.acquisition, null, 'a login is not an acquisition');
  });
});

describe('the User index', () => {
  it('{ acquisition.campaignId: 1 } exists and is sparse', async () => {
    const idx = await User.collection.indexes();
    const found = idx.find((i) => i.key && i.key['acquisition.campaignId'] === 1);
    assert.ok(found, JSON.stringify(idx.map((i) => i.key)));
    assert.equal(found.sparse, true);
  });

  it('unattributed accounts stay out of it: acquisition.campaignId is absent, not null', async () => {
    await signupWithCode({ name: 'A', email: 'plain@example.com', password: 'Passw0rd!' });
    const raw = await User.collection.findOne({ email: 'plain@example.com' });
    assert.equal(raw.acquisition, null);
    assert.equal(Object.prototype.hasOwnProperty.call(raw, 'acquisition.campaignId'), false);
    assert.equal(await User.countDocuments({ 'acquisition.campaignId': { $exists: true } }), 0);
  });
});

/* ──────────────────────────────────────────────────────────────────
   4. reporting
   ────────────────────────────────────────────────────────────────── */

async function seedAccount(campaignId, { source = 'newsletter', createdAt = new Date() } = {}) {
  const u = await User.create({
    userId: Math.floor(Math.random() * 1e9) + 1e9,
    email: `a-${Math.random().toString(16).slice(2)}@example.com`,
    acquisition: { source, ...(campaignId ? { campaignId } : {}), at: createdAt },
  });
  // Straight through the driver: mongoose's timestamps plugin owns createdAt.
  await User.collection.updateOne({ _id: u._id }, { $set: { createdAt } });
  return u;
}

describe('campaign report: accounts created', () => {
  it('counts the accounts tagged with this campaign and nothing else', async () => {
    const a = await Campaign.create({ subject: 'Issue A' });
    const b = await Campaign.create({ subject: 'Issue B' });
    await seedAccount(a._id);
    await seedAccount(a._id);
    await seedAccount(b._id);
    await seedAccount(null); // newsletter, no issue
    await seedAccount(null, { source: 'other' });
    assert.equal(await campaignService.accountsForCampaign(a._id), 2);
    assert.equal(await campaignService.accountsForCampaign(b._id), 1);
  });

  it('a campaign nobody signed up from reports 0', async () => {
    const c = await Campaign.create({ subject: 'Quiet' });
    assert.equal(await campaignService.accountsForCampaign(c._id), 0);
  });

  it('report() carries the number', async () => {
    const c = await Campaign.create({ subject: 'Issue 9' });
    await seedAccount(c._id);
    const r = await campaignService.report(String(c._id));
    assert.equal(r.accounts, 1);
  });
});

describe('growth: accounts from the newsletter', () => {
  it('zero state: a total of 0 and no issues listed', async () => {
    const s = await growthService.signupStats({ days: 30 });
    assert.deepEqual(s.accounts, { total: 0, topCampaigns: [] });
  });

  it('totals every newsletter account in the window and names the top issues', async () => {
    const a = await Campaign.create({ subject: 'Issue A' });
    const b = await Campaign.create({ subject: 'Issue B' });
    await seedAccount(a._id);
    await seedAccount(a._id);
    await seedAccount(a._id);
    await seedAccount(b._id);
    await seedAccount(null); // from the newsletter, issue unknown
    await seedAccount(null, { source: 'other' }); // not ours at all
    const s = await growthService.signupStats({ days: 30 });
    assert.equal(s.accounts.total, 5);
    assert.deepEqual(
      s.accounts.topCampaigns.map((r) => [r.subject, r.accounts]),
      [
        ['Issue A', 3],
        ['Issue B', 1],
      ]
    );
  });

  it('accounts created before the window are not counted', async () => {
    const c = await Campaign.create({ subject: 'Old' });
    await seedAccount(c._id, { createdAt: new Date(Date.now() - 60 * 86400000) });
    assert.equal((await growthService.signupStats({ days: 30 })).accounts.total, 0);
    assert.equal((await growthService.signupStats({ days: 90 })).accounts.total, 1);
  });

  it('at most five issues are listed', async () => {
    for (let i = 0; i < 7; i++) {
      const c = await Campaign.create({ subject: `Issue ${i}` });
      for (let n = 0; n <= i; n++) await seedAccount(c._id);
    }
    const s = await growthService.signupStats({ days: 30 });
    assert.equal(s.accounts.topCampaigns.length, growthService.TOP_ACCOUNT_CAMPAIGNS);
    assert.equal(s.accounts.topCampaigns[0].subject, 'Issue 6');
    assert.equal(s.accounts.total, 28);
  });

  it('the signup stats it already returned are unchanged', async () => {
    const s = await growthService.signupStats({ days: 7 });
    assert.equal(s.days, 7);
    assert.deepEqual(s.totals, { signups: 0, confirmed: 0, confirmRate: null, pending: 0, unsubscribedSince: 0 });
    assert.equal(s.daily.length, 7);
  });
});

describe('the two lists are never joined', () => {
  it('an account attributed to an issue holds no subscriber identity', async () => {
    const c = await Campaign.create({ subject: 'Issue 1' });
    const sub = await Sub.create({ email: 'reader@example.com', status: 'subscribed', unsubToken: randomToken() });
    const res = await signupWithCode({
      name: 'Reader',
      email: 'someone-else@example.com',
      password: 'Passw0rd!',
      attribution: { source: 'newsletter', campaignId: String(c._id), landingPath: '/pricing' },
    });
    assert.equal(res.status, 201);
    const u = await User.findOne({ email: 'someone-else@example.com' }).lean();
    const stored = JSON.stringify(u.acquisition);
    assert.equal(stored.includes(sub.email), false);
    assert.equal(stored.includes(sub.unsubToken), false);
    assert.equal(stored.includes(String(sub._id)), false);
    assert.deepEqual(Object.keys(u.acquisition).sort(), ['campaignId', 'landingPath', 'source']);
    // And the subscriber record learned nothing about the account.
    const after = await Sub.findById(sub._id).lean();
    assert.equal(JSON.stringify(after).includes('someone-else@example.com'), false);
  });
});
