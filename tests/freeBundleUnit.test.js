/**
 * P17 units (no database): canonical email, disposable list, device id and
 * hashed IP, the withheld Free config and the free-quota path in requireQuota.
 */
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const { canonicalizeEmail } = require('../src/utils/emailCanonical');
const { isDisposableEmail, isDisposableDomain, DISPOSABLE_DOMAINS, emailDomain } = require('../src/config/disposableDomains');
const freeBundle = require('../src/services/freeBundle');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const UsageTracker = require('../src/models/UsageTracker');
const tierService = require('../src/services/tierService');
const workspaceQuotaService = require('../src/services/workspaceQuotaService');
const { requireQuota } = require('../src/middleware/tierEnforcement');

describe('canonicalizeEmail', () => {
  const cases = [
    ['John.Doe@Gmail.com', 'johndoe@gmail.com'],
    ['j.o.h.n.d.o.e+promo@gmail.com', 'johndoe@gmail.com'],
    ['johndoe+a+b@gmail.com', 'johndoe@gmail.com'],
    ['John.Doe@googlemail.com', 'johndoe@gmail.com'],
    ['  JOHNDOE@GMAIL.COM  ', 'johndoe@gmail.com'],
    ['john.doe+news@example.com', 'john.doe@example.com'],
    ['John.Doe@Example.COM', 'john.doe@example.com'],
    ['first.last@outlook.com', 'first.last@outlook.com'],
    ['a+b@sub.example.co.uk', 'a@sub.example.co.uk'],
    ['user@gmail.com.', 'user@gmail.com'],
  ];
  for (const [input, want] of cases) {
    it(`${JSON.stringify(input)} -> ${want}`, () => {
      assert.equal(canonicalizeEmail(input), want);
    });
  }

  it('returns "" for anything that is not an address', () => {
    for (const bad of ['', null, undefined, 'no-at-sign', '@gmail.com', 'user@', '+tag@gmail.com', '...@gmail.com', 42]) {
      assert.equal(canonicalizeEmail(bad), '', String(bad));
    }
  });

  it('dots are only dropped for Google mail', () => {
    assert.notEqual(canonicalizeEmail('a.b@yahoo.com'), canonicalizeEmail('ab@yahoo.com'));
    assert.equal(canonicalizeEmail('a.b@gmail.com'), canonicalizeEmail('ab@googlemail.com'));
  });
});

describe('disposable email list (vendored)', () => {
  it('is a large Set of lowercase hostnames', () => {
    assert.ok(DISPOSABLE_DOMAINS instanceof Set);
    assert.ok(DISPOSABLE_DOMAINS.size > 1000, `size ${DISPOSABLE_DOMAINS.size}`);
    for (const d of DISPOSABLE_DOMAINS) {
      assert.match(d, /^[a-z0-9.-]+\.[a-z0-9-]+$/);
    }
  });

  it('flags well known throwaway providers, any case, and their subdomains', () => {
    assert.equal(isDisposableEmail('x@mailinator.com'), true);
    assert.equal(isDisposableEmail('X@MAILINATOR.COM'), true);
    assert.equal(isDisposableEmail('x@inbox.mailinator.com'), true);
    assert.equal(isDisposableDomain('mailinator.com'), true);
  });

  it('never flags the big real providers or our own domain', () => {
    for (const ok of ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com', 'proton.me', 'suparank.ai']) {
      assert.equal(isDisposableEmail(`someone@${ok}`), false, ok);
    }
  });

  it('handles junk input without throwing', () => {
    for (const bad of ['', null, undefined, 'nope', 'a@', '@b.com']) {
      assert.equal(isDisposableEmail(bad), false);
    }
    assert.equal(emailDomain('A@B.COM.'), 'b.com');
  });
});

describe('device id and hashed IP', () => {
  const id = 'AbCdEf0123456789_-xyz';

  it('reads x-sr-did first, then the sr_did cookie', () => {
    assert.equal(freeBundle.deviceIdFrom({ headers: { 'x-sr-did': id } }), id);
    assert.equal(freeBundle.deviceIdFrom({ headers: { cookie: `a=1; sr_did=${id}; b=2` } }), id);
    assert.equal(freeBundle.deviceIdFrom({ headers: { 'x-sr-did': id, cookie: 'sr_did=OtherOther0123456789' } }), id);
  });

  it('refuses malformed ids (length, characters)', () => {
    for (const bad of ['short', 'x'.repeat(129), 'has space in it 0123', '<script>alert(1)</script>', '']) {
      assert.equal(freeBundle.deviceIdFrom({ headers: { 'x-sr-did': bad } }), null, bad);
    }
    assert.equal(freeBundle.deviceIdFrom({}), null);
    assert.equal(freeBundle.deviceIdFrom(null), null);
  });

  it('hashIp is a keyed, stable hex digest that never contains the IP', () => {
    const a = freeBundle.hashIp('203.0.113.7');
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(freeBundle.hashIp('203.0.113.7'), a);
    assert.notEqual(freeBundle.hashIp('203.0.113.8'), a);
    assert.ok(!a.includes('203'));
    assert.equal(freeBundle.hashIp(''), null);
    assert.equal(freeBundle.hashIp(undefined), null);
  });

  it('signalsFromRequest builds the User fields', () => {
    const s = freeBundle.signalsFromRequest({ headers: { 'x-sr-did': id }, ip: '198.51.100.1' }, 'Jo.Hn+x@gmail.com');
    assert.equal(s.emailCanonical, 'john@gmail.com');
    assert.equal(s.signupDeviceId, id);
    assert.match(s.signupIpHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(freeBundle.signalsFromRequest({ headers: {} }, 'nope'), {});
  });
});

describe('withheld Free config', () => {
  const free = { tier: 'free', maxVisibilityAuditsPerMonth: 1, maxArticlesPerMonth: 2, maxKeywordLookupsPerMonth: 20, maxAuditsPerMonth: 5, maxAiTrackerPromptsPerMonth: 5, maxBrandVoices: 1, articleLimitType: 'lifetime' };

  it('zeroes exactly the five Free allowances and leaves the rest', () => {
    const w = freeBundle.withheldConfig(free);
    assert.equal(w.maxArticlesPerMonth, 0);
    assert.equal(w.maxKeywordLookupsPerMonth, 0);
    assert.equal(w.maxAuditsPerMonth, 0);
    assert.equal(w.maxAiTrackerPromptsPerMonth, 0);
    assert.equal(w.maxVisibilityAuditsPerMonth, 0);
    assert.equal(w.maxBrandVoices, 1);
    assert.equal(w.articleLimitType, 'lifetime');
    assert.equal(w.freeBundleWithheld, true);
    assert.equal(free.maxArticlesPerMonth, 2, 'the cached config is not mutated');
  });

  it('works on a frozen config (getOrgTierConfig may return one)', () => {
    const w = freeBundle.withheldConfig(Object.freeze({ ...free }));
    assert.equal(w.maxAuditsPerMonth, 0);
  });

  it('applyToFreeConfig reads the authenticated user doc', async () => {
    assert.equal(await freeBundle.applyToFreeConfig(free, { req: { _authUserDoc: { freeBundleWithheld: false } } }), free);
    const w = await freeBundle.applyToFreeConfig(free, { req: { _authUserDoc: { freeBundleWithheld: true } } });
    assert.equal(w.maxArticlesPerMonth, 0);
    assert.equal(await freeBundle.applyToFreeConfig(null, { req: { _authUserDoc: { freeBundleWithheld: true } } }), null);
  });

  it('without a doc or a usable id it fails open (no lookup)', async () => {
    assert.equal(await freeBundle.isWithheld({ userId: 'u1' }), false);
    assert.equal(await freeBundle.isWithheld({}), false);
  });

  it('zeroWithheldUsage: usage on a Free org, free slots always', () => {
    const mk = () => ({
      articlesCreated: { used: 0, limit: 2 },
      keywordSearches: { used: 0, limit: 20 },
      auditsRun: { used: 0, limit: 5 },
      aiTrackerPromptsCreated: { used: 0, limit: 5 },
      visibilityAuditsRun: { used: 0, limit: 1 },
      creditsUsed: { used: 0, limit: 0 },
      seats: { used: 1, limit: 1 },
    });
    const usage = mk();
    const slots = mk();
    freeBundle.zeroWithheldUsage(usage, slots, 'free');
    for (const k of ['articlesCreated', 'keywordSearches', 'auditsRun', 'aiTrackerPromptsCreated', 'visibilityAuditsRun']) {
      assert.equal(usage[k].limit, 0, k);
      assert.equal(slots[k].limit, 0, k);
    }
    assert.equal(usage.seats.limit, 1);
    const paidUsage = { articlesCreated: { used: 0, limit: 40 } };
    const paidSlots = { articlesCreated: { used: 0, limit: 2 } };
    freeBundle.zeroWithheldUsage(paidUsage, paidSlots, 'professional');
    assert.equal(paidUsage.articlesCreated.limit, 40, 'paid plan limits untouched');
    assert.equal(paidSlots.articlesCreated.limit, 0, 'the free slot selector reads 0');
    freeBundle.zeroWithheldUsage(null, null, 'free'); // no throw
  });
});

describe('requireQuota: the free-quota path returns 0 for a withheld user', () => {
  const real = {
    getCfg: tierService.getOrgTierConfig,
    getTc: tierService.getTierConfig,
    uut: UserUsageTracker.getCount,
    ut: UsageTracker.getCount,
    ws: workspaceQuotaService.resolveWorkspacePlanLimits,
  };
  after(() => {
    tierService.getOrgTierConfig = real.getCfg;
    tierService.getTierConfig = real.getTc;
    UserUsageTracker.getCount = real.uut;
    UsageTracker.getCount = real.ut;
    workspaceQuotaService.resolveWorkspacePlanLimits = real.ws;
  });

  const FREE = { tier: 'free', displayName: 'Free', maxArticlesPerMonth: 2, articleLimitType: 'lifetime', maxKeywordLookupsPerMonth: 20, keywordLimitType: 'lifetime', maxAuditsPerMonth: 5, auditLimitType: 'lifetime', maxAiTrackerPromptsPerMonth: 5, aiTrackerPromptLimitType: 'lifetime', maxBrandVoices: 1 };
  const PRO = { tier: 'professional', displayName: 'Pro', maxArticlesPerMonth: 40, articleLimitType: 'monthly', maxAuditsPerMonth: 200, auditLimitType: 'monthly' };
  let orgCfg;

  beforeEach(() => {
    orgCfg = { tier: 'free', config: FREE };
    tierService.getOrgTierConfig = async () => orgCfg;
    tierService.getTierConfig = async (t) => (t === 'free' ? FREE : null);
    UserUsageTracker.getCount = async () => 0;
    UsageTracker.getCount = async () => 0;
    workspaceQuotaService.resolveWorkspacePlanLimits = async () => null;
  });

  function res() {
    return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  }
  const reqFor = (withheld, body = {}) => ({
    workspace: { _id: 'ws1', organizationId: 'org1' },
    user: { userId: 'u1' },
    _authUserDoc: { freeBundleWithheld: withheld },
    body,
  });
  async function check(counter, limitKey, typeKey, req) {
    const r = res();
    let nexted = false;
    await requireQuota(counter, limitKey, typeKey)(req, r, () => { nexted = true; });
    return { r, nexted, req };
  }

  const ROUTES = [
    ['articlesCreated', 'maxArticlesPerMonth', 'articleLimitType'],
    ['keywordSearches', 'maxKeywordLookupsPerMonth', 'keywordLimitType'],
    ['auditsRun', 'maxAuditsPerMonth', 'auditLimitType'],
    ['aiTrackerPromptsCreated', 'maxAiTrackerPromptsPerMonth', 'aiTrackerPromptLimitType'],
  ];

  for (const [counter, limitKey, typeKey] of ROUTES) {
    it(`${counter}: withheld Free user is refused at 0 used with the trial message`, async () => {
      const { r, nexted } = await check(counter, limitKey, typeKey, reqFor(true));
      assert.equal(nexted, false);
      assert.equal(r.statusCode, 429);
      assert.equal(r.body.code, 'QUOTA_EXCEEDED');
      assert.equal(r.body.quota.limit, 0);
      assert.equal(r.body.quota.used, 0);
      assert.equal(r.body.quota.freeBundleWithheld, true);
      assert.equal(r.body.error, freeBundle.WITHHELD_ERROR);
      assert.ok(!r.body.error.includes('\u2014'), 'no em dash in rendered copy');
    });

    it(`${counter}: a normal Free user keeps the Free allowance`, async () => {
      const { nexted, req } = await check(counter, limitKey, typeKey, reqFor(false));
      assert.equal(nexted, true);
      assert.equal(req.tierQuota.limit, FREE[limitKey]);
    });
  }

  it('a paid plan is not affected by the flag', async () => {
    orgCfg = { tier: 'professional', config: PRO };
    const { nexted, req } = await check('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType', reqFor(true));
    assert.equal(nexted, true);
    assert.equal(req.tierQuota.limit, 40);
  });

  it('a paid user picking a free slot (quotaSource free) gets 0 when withheld', async () => {
    orgCfg = { tier: 'professional', config: PRO };
    const { r } = await check('articlesCreated', 'maxArticlesPerMonth', 'articleLimitType', reqFor(true, { quotaSource: 'free' }));
    assert.equal(r.statusCode, 429);
    assert.equal(r.body.quota.limit, 0);
    assert.equal(r.body.quota.tier, 'free');
  });

  it('limits outside the Free bundle are untouched for a withheld user', async () => {
    const { nexted, req } = await check('brandVoices', 'maxBrandVoices', 'brandVoiceLimitType', reqFor(true));
    assert.equal(nexted, true);
    assert.equal(req.tierQuota.limit, 1);
  });
});

// ─── Review fixes ──────────────────────────────────────────────────

describe('review fixes: copy and the deleted-account hash', () => {
  it('WITHHELD_ERROR: one idea per sentence, "Free plan" capitalised, no em dash', () => {
    const sentences = freeBundle.WITHHELD_ERROR.split(/(?<=\.)\s+/);
    assert.equal(sentences.length, 3);
    assert.ok(!/,\s*because/.test(freeBundle.WITHHELD_ERROR));
    assert.ok(freeBundle.WITHHELD_ERROR.includes('Free plan'));
    assert.ok(!freeBundle.WITHHELD_ERROR.includes('free plan'));
    assert.ok(!freeBundle.WITHHELD_ERROR.includes('\u2014'));
  });

  it('security review: the hash key is SIGNUP_HASH_SECRET, else derived from the token secret (never the secret itself), never a constant in production', () => {
    const keys = ['SIGNUP_HASH_SECRET', 'REFRESH_TOKEN_SECRET', 'ACCESS_TOKEN_SECRET', 'NODE_ENV'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const realError = console.error;
    const logged = [];
    console.error = (...a) => { logged.push(a.join(' ')); };
    try {
      for (const k of keys) delete process.env[k];
      process.env.NODE_ENV = 'production';
      freeBundle._resetHashKeyWarning();
      assert.equal(freeBundle.hashIp('203.0.113.7'), null, 'no secret in production: nothing hashed');
      assert.equal(freeBundle.hashCanonicalEmail('a@b.io'), null);
      assert.equal(logged.length, 1, 'logged once');

      process.env.REFRESH_TOKEN_SECRET = 'refresh-secret';
      const derived = freeBundle._hashKeyForTests();
      assert.ok(Buffer.isBuffer(derived) && derived.length === 32);
      assert.notEqual(derived.toString(), 'refresh-secret', 'derived, not the token secret');
      const h = freeBundle.hashIp('203.0.113.7');
      assert.match(h, /^[0-9a-f]{64}$/);
      const crypto = require('node:crypto');
      assert.notEqual(h, crypto.createHmac('sha256', 'refresh-secret').update('203.0.113.7').digest('hex'));
      assert.notEqual(h, crypto.createHmac('sha256', 'suparank-signup-ip').update('203.0.113.7').digest('hex'));

      process.env.SIGNUP_HASH_SECRET = 'own-key';
      assert.equal(freeBundle._hashKeyForTests(), 'own-key');
    } finally {
      console.error = realError;
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('hashCanonicalEmail is keyed, stable, distinct from hashIp and never contains the address', () => {
    const h = freeBundle.hashCanonicalEmail('john@gmail.com');
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(freeBundle.hashCanonicalEmail('JOHN@gmail.com '), h);
    assert.notEqual(freeBundle.hashCanonicalEmail('jane@gmail.com'), h);
    assert.notEqual(freeBundle.hashIp('john@gmail.com'), h, 'its own prefix');
    assert.ok(!h.includes('john'));
    assert.equal(freeBundle.hashCanonicalEmail(''), null);
    assert.equal(freeBundle.hashCanonicalEmail(null), null);
  });

  it('isWithheldLimit: only a withheld config with the limit at 0', () => {
    assert.equal(freeBundle.isWithheldLimit({ freeBundleWithheld: true, maxArticlesPerMonth: 0 }, 'maxArticlesPerMonth'), true);
    assert.equal(freeBundle.isWithheldLimit({ freeBundleWithheld: true, maxArticlesPerMonth: 2 }, 'maxArticlesPerMonth'), false);
    assert.equal(freeBundle.isWithheldLimit({ maxArticlesPerMonth: 0 }, 'maxArticlesPerMonth'), false);
    assert.equal(freeBundle.isWithheldLimit(null, 'maxArticlesPerMonth'), false);
  });
});

describe('review fixes: the tracker bulk create and article gates use the withheld copy', () => {
  const aiTrackerController = require('../src/controllers/aiTrackerController');
  const aiController = require('../src/controllers/aiController');
  const FREE = { tier: 'free', displayName: 'Free', maxAiTrackerMonitors: null, maxAiTrackerPromptsPerMonth: 5, aiTrackerPromptLimitType: 'lifetime', maxArticlesPerMonth: 2, articleLimitType: 'lifetime' };
  const real = {
    getCfg: tierService.getOrgTierConfig,
    inc: UserUsageTracker.increment,
    uut: UserUsageTracker.getCount,
    ws: workspaceQuotaService.resolveWorkspacePlanLimits,
  };
  let userTotal;

  beforeEach(() => {
    userTotal = 0;
    tierService.getOrgTierConfig = async () => ({ tier: 'free', config: FREE });
    UserUsageTracker.increment = async (_u, _k, amt) => { userTotal += amt; return { aiTrackerPromptsCreated: userTotal }; };
    UserUsageTracker.getCount = async () => 0;
    workspaceQuotaService.resolveWorkspacePlanLimits = async () => null;
  });
  after(() => {
    tierService.getOrgTierConfig = real.getCfg;
    UserUsageTracker.increment = real.inc;
    UserUsageTracker.getCount = real.uut;
    workspaceQuotaService.resolveWorkspacePlanLimits = real.ws;
  });

  function mockRes() {
    const r = { statusCode: null, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  }
  const trackerReq = (withheld, n) => ({
    workspace: { _id: 'ws1', organizationId: 'org1' },
    body: { domain: 'example.com', name: 'Site', prompts: Array.from({ length: n }, (_, i) => `p${i}`), platforms: [] },
    user: { userId: 'u1' },
    _authUserDoc: { freeBundleWithheld: withheld },
  });

  for (const handler of ['setup', 'createMonitor']) {
    it(`${handler}: a withheld Free user gets WITHHELD_ERROR and quota.freeBundleWithheld`, async () => {
      const res = mockRes();
      await aiTrackerController[handler](trackerReq(true, 3), res);
      assert.equal(res.statusCode, 429);
      assert.equal(res.body.code, 'QUOTA_EXCEEDED');
      assert.equal(res.body.error, freeBundle.WITHHELD_ERROR);
      assert.equal(res.body.quota.limit, 0);
      assert.equal(res.body.quota.freeBundleWithheld, true);
      assert.equal(userTotal, 0, 'the provisional count is rolled back');
    });

    it(`${handler}: a normal Free user over the limit keeps the plan copy, no flag`, async () => {
      const res = mockRes();
      await aiTrackerController[handler](trackerReq(false, 6), res);
      assert.equal(res.statusCode, 429);
      assert.match(res.body.error, /^Your Free plan includes 5 AI Tracker prompts. You have used 0.$/);
      assert.equal(res.body.quota.freeBundleWithheld, undefined);
    });
  }

  it('checkArticleAllowance: a withheld Free user gets WITHHELD_ERROR, a normal one the plan copy', async () => {
    const content = { articleGeneratedAt: new Date(), articleQuotaState: 'counted' };
    const held = await aiController.checkArticleAllowance({ user: { userId: 'u1' }, creditContext: { orgId: 'org1' }, _authUserDoc: { freeBundleWithheld: true } }, content);
    assert.equal(held.blocked, true);
    assert.equal(held.payload.error, freeBundle.WITHHELD_ERROR);
    assert.equal(held.payload.quota.limit, 0);
    assert.equal(held.payload.quota.freeBundleWithheld, true);

    UserUsageTracker.getCount = async () => 2;
    const used = await aiController.checkArticleAllowance({ user: { userId: 'u1' }, creditContext: { orgId: 'org1' }, _authUserDoc: { freeBundleWithheld: false } }, content);
    assert.equal(used.blocked, true);
    assert.match(used.payload.error, /used all 2 articles/);
    assert.equal(used.payload.quota.freeBundleWithheld, undefined);
  });
});
