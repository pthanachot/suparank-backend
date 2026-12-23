/**
 * BE-EML integration round: client-facing mail never falls back to the
 * SupaRank identity when the org's brand lookup FAILS (BE-BRD strict mode,
 * BRD-11 / EML-7). Nodemailer and the template model are faked, so nothing
 * leaves the machine and no database is needed.
 *
 *   - applyCustomTemplate on a client trigger (member_invite, welcome,
 *     monthly_report) with an org reads the brand with { strict: true },
 *     sets emailOptions.brandStrict, and rethrows the BrandLookupError.
 *   - Team triggers (analysis_ready, scan_completed, sitemap_changes) and
 *     sends without an org stay fail-open, as before.
 *   - sendEmail with brandStrict refuses to send when the org lookup fails;
 *     without it the platform sender is used, as before.
 *   - emailIdentityService.resolveSenderIdentity / resolveOrgEmailContext /
 *     getEmailBrandState take { strict: true } the same way.
 *   - The tenant template list uses the audiences the Emails page groups by.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');

process.env.EMAIL_HOST = 'smtp.main.test';
delete process.env.SUPPORT_SMTP_HOST;
delete process.env.EMAIL_FROM;

const sent = [];
const nmPath = require.resolve('nodemailer');
require.cache[nmPath] = {
  id: nmPath,
  filename: nmPath,
  loaded: true,
  exports: {
    createTransport: () => ({
      verify: async () => true,
      sendMail: async (opts) => {
        sent.push(opts);
        return { messageId: '<x@test>' };
      },
    }),
  },
};

const emailService = require(path.join(SRC, 'utils/emailService.js'));
const identityService = require(path.join(SRC, 'services/emailIdentityService.js'));
const brandService = require(path.join(SRC, 'services/brandService.js'));
const flagService = require(path.join(SRC, 'services/flagService.js'));
const portal = require(path.join(SRC, 'controllers/emailPortalController.js'));
const TriggerableEmailTemplate = require(path.join(SRC, 'models/TriggerableEmailTemplate.js'));

const ORG = '507f191e810c19729de860ea';
const PLATFORM = { productName: 'SupaRank', supportEmail: 'support@suparank.ai', isCustom: false };

const originals = {
  findOne: TriggerableEmailTemplate.findOne,
  findOneAndUpdate: TriggerableEmailTemplate.findOneAndUpdate,
  getBrandForOrg: brandService.getBrandForOrg,
  getPlatformBrand: brandService.getPlatformBrand,
  isFlagLive: flagService.isFlagLive,
  consoleError: console.error,
};

let brandFails;
let flagFails;
let brandCalls;
let flagCalls;

const customBrand = () => ({
  entitled: true,
  config: { productName: 'Acme', emailFromName: 'Acme Reports' },
  brand: {
    isCustom: true,
    productName: 'Acme',
    supportEmail: 'help@acme.io',
    logoIconUrl: 'https://cdn.acme.io/mark.png',
    primaryColor: '#0F9D58',
  },
});

beforeEach(() => {
  sent.length = 0;
  brandFails = false;
  flagFails = false;
  brandCalls = [];
  flagCalls = [];
  process.env.FRONTEND_URL = 'https://app.suparank.ai';
  TriggerableEmailTemplate.findOne = () => ({ lean: async () => null });
  TriggerableEmailTemplate.findOneAndUpdate = async () => null;
  // Mirrors brandService: the default mode degrades to the platform brand,
  // strict mode throws a BrandLookupError.
  brandService.getBrandForOrg = async (orgId, opts) => {
    brandCalls.push(opts || null);
    if (brandFails) {
      if (opts && opts.strict) throw new brandService.BrandLookupError('Brand config lookup failed');
      return { brand: PLATFORM, entitled: false, hasConfig: false, config: null, degraded: true };
    }
    return customBrand();
  };
  brandService.getPlatformBrand = async () => PLATFORM;
  flagService.isFlagLive = async (key, opts) => {
    flagCalls.push([key, opts || null]);
    if (flagFails) {
      if (opts && opts.strict) {
        const err = new Error(`${key} flag lookup failed`);
        err.code = 'FLAG_LOOKUP_FAILED';
        throw err;
      }
      return false;
    }
    return true;
  };
  console.error = () => {};
});

afterEach(() => {
  TriggerableEmailTemplate.findOne = originals.findOne;
  TriggerableEmailTemplate.findOneAndUpdate = originals.findOneAndUpdate;
  brandService.getBrandForOrg = originals.getBrandForOrg;
  brandService.getPlatformBrand = originals.getPlatformBrand;
  flagService.isFlagLive = originals.isFlagLive;
  console.error = originals.consoleError;
});

const opts = (data = {}) => ({ to: 'client@client.co', orgId: ORG, data });

describe('applyCustomTemplate: strict brand for client mail', () => {
  it('client triggers are exactly the clients audience of the tenant list', () => {
    assert.deepEqual([...portal.STRICT_BRAND_TRIGGERS].sort(), ['member_invite', 'monthly_report', 'visibility_audit_ready', 'welcome']);
  });

  for (const [triggerId, data] of [
    ['member_invite', { inviterName: 'Ann', orgName: 'Acme', role: 'viewer', acceptUrl: 'https://a.example/x' }],
    ['welcome', { userName: 'Bo', loginUrl: 'https://a.example/login' }],
    ['monthly_report', { workspaceName: 'Client', period: 'November 2026', reportUrl: 'https://a.example/r/1', unsubscribeUrl: 'https://a.example/u/1' }],
    ['visibility_audit_ready', { host: 'client.example', agencyName: 'Acme', agencyLine: 'Prepared for you by Acme.', postalAddress: '', reportUrl: 'https://a.example/audit/r/1', stopUrl: 'https://a.example/audit/stop/1' }],
  ]) {
    it(`${triggerId}: a failed brand lookup throws BRAND_LOOKUP_FAILED instead of rendering SupaRank`, async () => {
      brandFails = true;
      const o = opts(data);
      await assert.rejects(portal.applyCustomTemplate(triggerId, o, ORG), (e) => e.code === 'BRAND_LOOKUP_FAILED' && e.retryable === true);
      assert.equal(o.brandStrict, true);
      assert.equal(o.subject, undefined, 'nothing rendered');
      assert.ok(brandCalls.some((c) => c && c.strict === true), 'brand read in strict mode');
    });

    it(`${triggerId}: a healthy lookup renders the org brand and marks the send strict`, async () => {
      const o = opts(data);
      await portal.applyCustomTemplate(triggerId, o, ORG);
      assert.equal(o.brandStrict, true);
      assert.ok(o.subject);
      assert.ok(!/SupaRank/.test(o.html), 'no SupaRank identity in the body');
    });
  }

  it('team triggers stay fail-open: a failed lookup still renders (platform brand) and does not throw', async () => {
    brandFails = true;
    const o = opts({ userName: 'Bo', contentTitle: 'Post', score: 80, editorUrl: 'https://a.example/e' });
    await portal.applyCustomTemplate('analysis_ready', o, ORG);
    assert.equal(o.brandStrict, undefined);
    assert.ok(o.subject);
    assert.ok(brandCalls.every((c) => !(c && c.strict)), 'never strict');
  });

  it('a client trigger without an org is not strict (platform mail)', async () => {
    brandFails = true;
    const o = { to: 'x@y.co', data: { userName: 'Bo', loginUrl: 'https://app.suparank.ai/login' } };
    await portal.applyCustomTemplate('welcome', o, null);
    assert.equal(o.brandStrict, undefined);
    assert.ok(o.subject);
  });

  it('other errors are still swallowed on client triggers', async () => {
    TriggerableEmailTemplate.findOne = () => ({
      lean: async () => {
        throw new Error('db down');
      },
    });
    const o = opts({ userName: 'Bo', loginUrl: 'https://a.example/login' });
    await portal.applyCustomTemplate('welcome', o, ORG);
    assert.ok(o.subject, 'the hardcoded default still renders');
  });

  it('platform billing triggers drop the org and are never strict', async () => {
    brandFails = true;
    const o = opts({ userName: 'Bo', amount: '$10', planName: 'Agency' });
    await portal.applyCustomTemplate('payment_confirmation', o, ORG);
    assert.equal(o.orgId, undefined);
    assert.equal(o.brandStrict, undefined);
  });
});

describe('sendEmail: brandStrict', () => {
  it('a failed org lookup with brandStrict throws and sends nothing', async () => {
    brandFails = true;
    await assert.rejects(
      emailService.sendEmail({ to: 'client@client.co', subject: 's', html: '<p>x</p>', orgId: ORG, brandStrict: true }),
      (e) => e.code === 'BRAND_LOOKUP_FAILED'
    );
    assert.equal(sent.length, 0);
  });

  it('a failed flag lookup with brandStrict throws too', async () => {
    flagFails = true;
    await assert.rejects(
      emailService.sendEmail({ to: 'client@client.co', subject: 's', html: '<p>x</p>', orgId: ORG, brandStrict: true }),
      (e) => e.code === 'BRAND_LOOKUP_FAILED'
    );
    assert.equal(sent.length, 0);
  });

  it('without brandStrict a failed lookup still sends from the platform sender', async () => {
    brandFails = true;
    await emailService.sendEmail({ to: 'staff@agency.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].from, 'SupaRank <no-reply@suparank.ai>');
    assert.equal(sent[0].replyTo, undefined);
  });

  it('with brandStrict and a healthy lookup the tenant From and Reply-To apply', async () => {
    await emailService.sendEmail({ to: 'client@client.co', subject: 's', html: '<p>x</p>', orgId: ORG, brandStrict: true });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].from, { name: 'Acme Reports', address: 'no-reply@suparank.ai' });
    assert.equal(sent[0].replyTo, 'help@acme.io');
    assert.equal(sent[0].brandStrict, undefined, 'never handed to the transport');
  });

  it('end to end: applyCustomTemplate then sendEmail on a failed lookup sends nothing', async () => {
    brandFails = true;
    const o = opts({ inviterName: 'Ann', orgName: 'Acme', role: 'viewer', acceptUrl: 'https://a.example/x' });
    let thrown = null;
    try {
      await portal.applyCustomTemplate('member_invite', o, ORG);
      await emailService.sendEmail(o);
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown && thrown.code, 'BRAND_LOOKUP_FAILED');
    assert.equal(sent.length, 0);
  });
});

describe('emailIdentityService strict mode', () => {
  it('resolveSenderIdentity: null by default, BrandLookupError with strict', async () => {
    brandFails = true;
    // Default: the brand read degrades, so no tenant identity.
    assert.equal(await identityService.resolveSenderIdentity(ORG), null);
    await assert.rejects(identityService.resolveSenderIdentity(ORG, { strict: true }), (e) => e.code === 'BRAND_LOOKUP_FAILED');
  });

  it('resolveSenderIdentity strict: a failed whiteLabelEmail flag read throws', async () => {
    flagFails = true;
    assert.equal(await identityService.resolveSenderIdentity(ORG), null);
    await assert.rejects(identityService.resolveSenderIdentity(ORG, { strict: true }), (e) => e.code === 'BRAND_LOOKUP_FAILED');
  });

  it('resolveOrgEmailContext and getEmailBrandState pass strict through', async () => {
    brandFails = true;
    assert.deepEqual(await identityService.resolveOrgEmailContext(ORG), { identity: null, replyTo: null });
    await assert.rejects(identityService.resolveOrgEmailContext(ORG, { strict: true }), (e) => e.code === 'BRAND_LOOKUP_FAILED');
    const off = await identityService.getEmailBrandState(ORG);
    assert.equal(off.brandActive, false);
    await assert.rejects(identityService.getEmailBrandState(ORG, { strict: true }), (e) => e.code === 'BRAND_LOOKUP_FAILED');
  });

  it('strict reads ask brandService and flagService for strict lookups', async () => {
    await identityService.resolveOrgEmailContext(ORG, { strict: true });
    assert.ok(brandCalls.some((c) => c && c.strict === true));
    assert.ok(flagCalls.some(([key, o]) => key === 'whiteLabelEmail' && o && o.strict === true));
    assert.ok(flagCalls.some(([key, o]) => key === 'whiteLabel' && o && o.strict === true));
  });

  it('healthy strict reads resolve as before', async () => {
    const ctx = await identityService.resolveOrgEmailContext(ORG, { strict: true });
    assert.deepEqual(ctx, { identity: { fromName: 'Acme Reports', fromEmail: 'no-reply@suparank.ai' }, replyTo: 'help@acme.io' });
  });
});

describe('tenant template audiences (FE-WLSET contract)', () => {
  it("every tenant trigger is 'clients' or 'team'", () => {
    for (const [id, policy] of Object.entries(portal.TENANT_TEMPLATE_TRIGGERS)) {
      assert.ok(['clients', 'team'].includes(policy.audience), id);
    }
  });
});
