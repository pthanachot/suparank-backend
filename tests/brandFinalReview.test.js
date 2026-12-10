/**
 * BE-BRD final review fixes (white-label production pass):
 *   - R4-2: the BRD-8 image URL guard normalizes the path first ('//api',
 *     '/\api', '/%2fapi', dot segments), in org and platform scope.
 *   - R4-3: strict brand resolution throws only when a failed read could
 *     change the outcome. An org with no custom identity, or one known to
 *     be not entitled, or with the whiteLabel flag known off, gets the
 *     platform brand (degraded) instead of a 503.
 *   - R4-5: the brand URL host check counts only claimed Domain rows of any
 *     org plus the caller's own rows. Another org's pending claim never
 *     blocks this org's legal URLs (D24).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// brandController destructures resolveOrgWithAccess at require time.
const orgMemberController = require('../src/controllers/orgMemberController');
let resolveImpl = null;
orgMemberController.resolveOrgWithAccess = (...args) => resolveImpl(...args);

const brandController = require('../src/controllers/brandController');
const brandService = require('../src/services/brandService');
const BrandConfig = require('../src/models/BrandConfig');
const Organization = require('../src/models/Organization');
const Domain = require('../src/models/Domain');
const tierService = require('../src/services/tierService');
const flagService = require('../src/services/flagService');
const auditService = require('../src/services/auditService');
const adminAudit = require('../src/services/adminAuditService');

const { ObjectId } = mongoose.Types;

const real = {
  findOne: BrandConfig.findOne,
  getOrgTierConfig: tierService.getOrgTierConfig,
  isFlagLive: flagService.isFlagLive,
  orgFindById: Organization.findById,
  domainFind: Domain.find,
  domainExists: Domain.exists,
  isEntitled: brandService.isWhiteLabelEntitled,
  updateBrand: brandService.updateBrand,
  getBrandForOrg: brandService.getBrandForOrg,
  record: auditService.record,
  fromReq: adminAudit.fromReq,
  consoleError: console.error,
};

afterEach(() => {
  BrandConfig.findOne = real.findOne;
  tierService.getOrgTierConfig = real.getOrgTierConfig;
  flagService.isFlagLive = real.isFlagLive;
  Organization.findById = real.orgFindById;
  Domain.find = real.domainFind;
  Domain.exists = real.domainExists;
  brandService.isWhiteLabelEntitled = real.isEntitled;
  brandService.updateBrand = real.updateBrand;
  brandService.getBrandForOrg = real.getBrandForOrg;
  auditService.record = real.record;
  adminAudit.fromReq = real.fromReq;
  console.error = real.consoleError;
});

// ─── R4-2 ───────────────────────────────────────────────────────────

describe('R4-2: BRD-8 guard normalizes the path before the /api check', () => {
  const ok = (patch, opts) => brandService.validateBrandPatch(patch, opts).ok;
  const PDF = 'workspace/412/reports/2026-11/pdf';

  it('org scope refuses double slash, backslash, encoded slash and dot-segment variants', () => {
    for (const logoUrl of [
      `https://app.suparank.ai/api/${PDF}`,
      `https://app.suparank.ai//api/${PDF}`,
      `https://app.suparank.ai/\\api/${PDF}`,
      `https://app.suparank.ai///api/${PDF}`,
      `https://app.suparank.ai/%2fapi/${PDF}`,
      `https://app.suparank.ai/%5capi/${PDF}`,
      `https://app.suparank.ai/%252fapi/${PDF}`,
      `https://app.suparank.ai/x/..%2fapi/${PDF}`,
      `https://app.suparank.ai/api/b2-image/..%2f${PDF}`,
      'https://app.suparank.ai//api',
    ]) {
      assert.equal(ok({ logoUrl }), false, logoUrl);
    }
  });

  it('the same values are dropped at render time (sanitize uses the same check)', async () => {
    const orgId = new ObjectId();
    BrandConfig.findOne = (filter) => ({
      lean: async () =>
        filter.scopeKey === String(orgId)
          ? { productName: 'Acme', logoUrl: `https://app.suparank.ai//api/${PDF}`, faviconUrl: `https://app.suparank.ai/\\api/${PDF}` }
          : null,
    });
    tierService.getOrgTierConfig = async () => ({ tier: 'agency', config: { custom: { whiteLabel: true } } });
    flagService.isFlagLive = async () => true;
    brandService.clearBrandCache();
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'Acme');
    assert.equal(brand.logoUrl, '');
    assert.equal(brand.faviconUrl, '');
  });

  it('still accepts real image links, including the public image proxy and other hosts', () => {
    assert.equal(ok({ logoUrl: 'https://app.suparank.ai/api/b2-image/org/logo.png' }), true);
    assert.equal(ok({ logoUrl: 'https://app.suparank.ai//api/b2-image/org/logo.png' }), true);
    assert.equal(ok({ logoUrl: 'https://cdn.acme.com//api/logo.png' }), true);
    assert.equal(ok({ logoUrl: 'https://app.suparank.ai/apiary/logo.png' }), true);
  });

  it('platform scope refuses the same variants as paths and as absolute app links', () => {
    const platform = { scope: 'platform' };
    assert.equal(ok({ logoUrl: '/./api/user/me' }, platform), false);
    assert.equal(ok({ logoUrl: '/%2fapi/user/me' }, platform), false);
    assert.equal(ok({ logoUrl: '/x/../api/user/me' }, platform), false);
    assert.equal(ok({ logoUrl: `https://app.suparank.ai//api/${PDF}` }, platform), false);
    assert.equal(ok({ logoUrl: `https://app.suparank.ai/api/${PDF}` }, platform), false);
    assert.equal(ok({ logoUrl: '/logo.png' }, platform), true);
    assert.equal(ok({ logoUrl: 'https://cdn.suparank.ai/logo.png' }, platform), true);
    assert.equal(ok({ termsUrl: 'https://suparank.ai/terms' }, platform), true);
  });
});

// ─── R4-3 ───────────────────────────────────────────────────────────

describe('R4-3: strict mode throws only when the outcome could differ', () => {
  const orgId = new ObjectId();
  let s;

  beforeEach(() => {
    brandService.clearBrandCache();
    console.error = () => {};
    s = { doc: null, docError: false, tier: {}, tierError: false, flag: true, flagError: false, lifecycle: 'active' };
    BrandConfig.findOne = (filter) => ({
      lean: async () => {
        if (filter.scopeKey === 'platform') return null;
        if (s.docError) throw new Error('mongo blip');
        return s.doc;
      },
    });
    tierService.getOrgTierConfig = async () => {
      if (s.tierError) throw new Error('tier blip');
      return { tier: 'pro', config: { custom: s.tier } };
    };
    flagService.isFlagLive = async () => {
      if (s.flagError) throw new Error('flag blip');
      return s.flag;
    };
    Organization.findById = () => ({
      select: () => ({ lean: async () => ({ name: 'Acme', lifecycleStatus: s.lifecycle }) }),
    });
  });

  it('a Pro org with no brand config: a tier read error answers the platform brand', async () => {
    s.tierError = true;
    const r = await brandService.getBrandForOrg(orgId, { strict: true });
    assert.equal(r.brand.productName, 'SupaRank');
    assert.equal(r.brand.isCustom, false);
    assert.equal(r.degraded, true);
    assert.equal(r.applied, false);
  });

  it('a Pro org with no brand config: a flag read error answers the platform brand', async () => {
    s.flagError = true;
    const r = await brandService.getBrandForOrg(orgId, { strict: true });
    assert.equal(r.brand.productName, 'SupaRank');
    assert.equal(r.degraded, true);
  });

  it('a config read error with entitlement known false answers the platform brand', async () => {
    s.docError = true;
    const r = await brandService.getBrandForOrg(orgId, { strict: true });
    assert.equal(r.brand.productName, 'SupaRank');
    assert.equal(r.entitled, false);
    assert.equal(r.degraded, true);
  });

  it('a config read error with the flag known off answers the platform brand', async () => {
    s.docError = true;
    s.tierError = true;
    s.flag = false;
    const r = await brandService.getBrandForOrg(orgId, { strict: true });
    assert.equal(r.brand.productName, 'SupaRank');
  });

  it('a saved custom brand with a tier read error still throws', async () => {
    s.doc = { productName: 'Acme Insights' };
    s.tierError = true;
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), { code: 'BRAND_LOOKUP_FAILED' });
  });

  it('a saved custom brand with a flag read error still throws', async () => {
    s.doc = { productName: 'Acme Insights' };
    s.tier = { whiteLabel: true };
    s.flagError = true;
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), { code: 'BRAND_LOOKUP_FAILED' });
  });

  it('an entitled org whose config read fails still throws (it may have a custom brand)', async () => {
    s.tier = { whiteLabel: true };
    s.docError = true;
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), { code: 'BRAND_LOOKUP_FAILED' });
  });

  it('a platform doc read error still throws in strict mode', async () => {
    BrandConfig.findOne = () => ({
      lean: async () => {
        throw new Error('mongo down');
      },
    });
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), { code: 'BRAND_LOOKUP_FAILED' });
  });

  it('default mode is unchanged: a config read error throws, a tier error degrades', async () => {
    s.docError = true;
    await assert.rejects(brandService.getBrandForOrg(orgId), /mongo blip/);
    s.docError = false;
    s.doc = { productName: 'Acme Insights' };
    s.tierError = true;
    const r = await brandService.getBrandForOrg(orgId);
    assert.equal(r.brand.productName, 'SupaRank');
    assert.equal(r.degraded, true);
  });

  it('the admin applied check reports unknown for a degraded strict answer', async () => {
    brandService.updateBrand = async (_id, patch) => ({ ...patch });
    auditService.record = () => {};
    adminAudit.fromReq = () => {};
    Organization.findById = () => ({ select: () => ({ lean: async () => ({ _id: orgId }) }) });
    brandService.getBrandForOrg = async () => ({ brand: {}, entitled: false, applied: false, degraded: true });
    const res = mockRes();
    await brandController.adminUpdateBrandConfig(
      { params: { orgId: String(orgId) }, body: { primaryColor: '#112233' }, user: { userId: 'a', email: 'a@x.co' }, ip: '1.1.1.1' },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, null);
  });
});

// ─── R4-5 ───────────────────────────────────────────────────────────

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    set() {
      return this;
    },
  };
}

/** Evaluates the subset of Mongo filter syntax the controller uses. */
function matches(row, filter) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!cond.some((sub) => matches(row, sub))) return false;
      continue;
    }
    if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) {
      if (!cond.$in.map(String).includes(String(row[key]))) return false;
    } else if (String(row[key]) !== String(cond)) {
      return false;
    }
  }
  return true;
}

describe('R4-5: only routing Domain rows block brand URLs', () => {
  const myOrg = new ObjectId();
  const otherOrg = new ObjectId();
  let rows;
  let updates;

  beforeEach(() => {
    rows = [];
    updates = [];
    resolveImpl = async () => ({ org: { _id: myOrg }, callerRole: 'owner', accessScope: 'all' });
    brandService.isWhiteLabelEntitled = async () => true;
    brandService.updateBrand = async (id, patch) => {
      updates.push({ id, patch });
      return { ...patch };
    };
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'Acme', isCustom: true } });
    auditService.record = () => {};
    adminAudit.fromReq = () => {};
    Domain.find = (filter) => ({
      select: () => ({ lean: async () => rows.filter((r) => matches(r, filter)) }),
    });
    Domain.exists = async () => null;
  });

  const put = async (body) => {
    const res = mockRes();
    await brandController.updateOrgBrand(
      { params: { orgId: String(myOrg) }, body, user: { userId: 'u1', email: 'o@acme.com' }, ip: '1.1.1.1' },
      res
    );
    return res;
  };

  it("another org's pending claim does not block this org's Terms URL", async () => {
    rows.push({ hostname: 'www.acme-agency.com', status: 'pending_dns', organizationId: otherOrg });
    const res = await put({ termsUrl: 'https://www.acme-agency.com/terms' });
    assert.equal(res.statusCode, 200);
    assert.equal(updates.length, 1);
  });

  it("another org's claimed (active) domain still blocks the URL", async () => {
    rows.push({ hostname: 'portal.acme-agency.com', status: 'active', organizationId: otherOrg });
    const res = await put({ termsUrl: 'https://portal.acme-agency.com/terms' });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /your own website/);
  });

  it("this org's own pending domain still blocks the URL (it will route here)", async () => {
    rows.push({ hostname: 'app.acme-agency.com', status: 'pending_dns', organizationId: myOrg });
    const res = await put({ privacyUrl: 'https://app.acme-agency.com/privacy' });
    assert.equal(res.statusCode, 400);
  });

  it('the admin org editor applies the same scope', async () => {
    rows.push({ hostname: 'www.acme-agency.com', status: 'pending_dns', organizationId: otherOrg });
    Organization.findById = () => ({ select: () => ({ lean: async () => ({ _id: myOrg }) }) });
    brandService.getBrandForOrg = async () => ({ brand: {}, applied: true });
    const res = mockRes();
    await brandController.adminUpdateBrandConfig(
      {
        params: { orgId: String(myOrg) },
        body: { termsUrl: 'https://www.acme-agency.com/terms' },
        user: { userId: 'a', email: 'a@x.co' },
        ip: '1.1.1.1',
      },
      res
    );
    assert.equal(res.statusCode, 200);
  });
});
