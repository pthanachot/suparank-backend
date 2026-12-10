const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const BrandConfig = require('../src/models/BrandConfig');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const tierService = require('../src/services/tierService');
const flagService = require('../src/services/flagService');
const brandService = require('../src/services/brandService');

const { ObjectId } = mongoose.Types;

const originals = {
  findOne: BrandConfig.findOne,
  getOrgTierConfig: tierService.getOrgTierConfig,
  isFlagLive: flagService.isFlagLive,
  orgFindById: Organization.findById,
  orgExists: Organization.exists,
  memberFind: OrgMember.find,
};

let state;

beforeEach(() => {
  brandService.clearBrandCache();
  state = {
    docs: {}, // scopeKey → doc
    tierCustom: {}, // orgId string → custom object
    whiteLabelLive: true, // Phase 8: brand resolution consults the launch flag
    flagError: false, // whiteLabel flag read fails with no known-good value
    orgs: {}, // orgId string → { name, lifecycleStatus }
    orgReads: 0,
    orgError: false,
    owned: new Set(), // userIds that own an org
    memberships: {}, // userId string → [orgId]
  };
  BrandConfig.findOne = (filter) => ({
    lean: async () => state.docs[filter.scopeKey] || null,
  });
  tierService.getOrgTierConfig = async (orgId) => ({
    tier: 'agency',
    config: { custom: state.tierCustom[String(orgId)] || {} },
  });
  flagService.isFlagLive = async (key, opts = {}) => {
    if (key !== 'whiteLabel') return false;
    if (state.flagError) {
      if (opts.strict) {
        const err = new Error('flag down');
        err.code = 'FLAG_LOOKUP_FAILED';
        throw err;
      }
      return false;
    }
    return state.whiteLabelLive;
  };
  Organization.findById = (id) => ({
    select: () => ({
      lean: async () => {
        state.orgReads += 1;
        if (state.orgError) throw new Error('org read down');
        return state.orgs[String(id)] || null;
      },
    }),
  });
  Organization.exists = async (filter) => (state.owned.has(String(filter.ownerId)) ? { _id: 'x' } : null);
  OrgMember.find = (filter) => ({
    select: () => ({
      limit: (n) => ({
        lean: async () =>
          (state.memberships[String(filter.userId)] || []).slice(0, n).map((organizationId) => ({ organizationId })),
      }),
    }),
  });
});

afterEach(() => {
  BrandConfig.findOne = originals.findOne;
  tierService.getOrgTierConfig = originals.getOrgTierConfig;
  flagService.isFlagLive = originals.isFlagLive;
  Organization.findById = originals.orgFindById;
  Organization.exists = originals.orgExists;
  OrgMember.find = originals.memberFind;
});

const orgId = new ObjectId();

describe('brandService resolution', () => {
  it('falls back to hardcoded defaults with no configs anywhere', async () => {
    const { brand, entitled, hasConfig } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'SupaRank');
    assert.equal(brand.primaryColor, '#2B5BE8');
    assert.equal(entitled, false);
    assert.equal(hasConfig, false);
  });

  it('entitled org overrides apply on top of the platform brand', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.docs[String(orgId)] = { productName: 'Acme Agency', primaryColor: '#FF6600' };
    const { brand, entitled } = await brandService.getBrandForOrg(orgId);
    assert.equal(entitled, true);
    assert.equal(brand.productName, 'Acme Agency');
    assert.equal(brand.primaryColor, '#FF6600');
    assert.equal(brand.isCustom, true);
    // D6 (changed on purpose): unset identity fields of a custom brand stay
    // EMPTY instead of inheriting SupaRank's support address.
    assert.equal(brand.supportEmail, '');
  });

  it('lost entitlement (downgrade) falls back to platform brand but keeps the config', async () => {
    state.docs[String(orgId)] = { productName: 'Acme Agency' };
    // no whiteLabel in tierCustom → not entitled
    const { brand, entitled, hasConfig } = await brandService.getBrandForOrg(orgId);
    assert.equal(entitled, false);
    assert.equal(hasConfig, true); // retained for re-upgrade
    assert.equal(brand.productName, 'SupaRank');
  });

  it('platform doc overrides defaults for everyone', async () => {
    state.docs['platform'] = { productName: 'SupaRank Pro' };
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'SupaRank Pro');
  });

  it('empty-string overrides are ignored (clear = fall through to the org name, D6)', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.docs[String(orgId)] = { productName: '', primaryColor: '#123456' };
    state.orgs[String(orgId)] = { name: 'Acme Org' };
    const { brand } = await brandService.getBrandForOrg(orgId);
    // D6 (changed on purpose): was 'SupaRank'
    assert.equal(brand.productName, 'Acme Org');
    assert.equal(brand.primaryColor, '#123456');
  });

  it('entitlement check failure denies white-label (fail closed)', async () => {
    tierService.getOrgTierConfig = async () => {
      throw new Error('tier lookup down');
    };
    state.docs[String(orgId)] = { productName: 'Acme Agency' };
    const { brand, entitled } = await brandService.getBrandForOrg(orgId);
    assert.equal(entitled, false);
    assert.equal(brand.productName, 'SupaRank');
  });
});

describe('brandService whiteLabel launch flag (Phase 8)', () => {
  it('flag OFF forces the platform brand even for an entitled org with config', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.docs[BrandConfig.scopeKeyFor(orgId)] = { productName: 'AgencyBrand', hideAttribution: true };
    state.whiteLabelLive = false;

    const { brand, entitled, hasConfig } = await brandService.getBrandForOrg(orgId);

    // Kill-switch semantics: branding reverts to platform…
    assert.equal(brand.productName, 'SupaRank');
    assert.equal(brand.hideAttribution, false);
    // …but the TIER entitlement still reports true (settings UIs must be
    // able to distinguish "upgrade needed" from "feature switched off")
    assert.equal(entitled, true);
    assert.equal(hasConfig, true);
  });

  it('flag ON restores the entitled merge unchanged', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.docs[BrandConfig.scopeKeyFor(orgId)] = { productName: 'AgencyBrand' };
    state.whiteLabelLive = true;

    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'AgencyBrand');
  });
});

describe('brandService.isSaasModeEntitled', () => {
  it('is entitled when the agency tier carries custom.saasMode', async () => {
    state.tierCustom[String(orgId)] = { saasMode: true };
    assert.equal(await brandService.isSaasModeEntitled(orgId), true);
  });

  it('is not entitled without custom.saasMode', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true }; // white-label alone does not grant SaaS mode
    assert.equal(await brandService.isSaasModeEntitled(orgId), false);
  });

  it('fails closed when the tier lookup throws', async () => {
    tierService.getOrgTierConfig = async () => {
      throw new Error('tier lookup down');
    };
    assert.equal(await brandService.isSaasModeEntitled(orgId), false);
  });
});

describe('brandService.validateBrandPatch', () => {
  it('accepts a valid patch and strips unknown fields', () => {
    const r = brandService.validateBrandPatch({
      productName: ' Acme ',
      primaryColor: '#FF6600',
      hideAttribution: true,
      scopeKey: 'platform', // must not pass through
      organizationId: 'x',
    });
    assert.equal(r.ok, true);
    assert.equal(r.patch.productName, 'Acme');
    assert.equal(r.patch.hideAttribution, true);
    assert.equal(r.patch.scopeKey, undefined);
    assert.equal(r.patch.organizationId, undefined);
  });

  it('rejects a bad hex color', () => {
    assert.equal(brandService.validateBrandPatch({ primaryColor: 'red' }).ok, false);
    assert.equal(brandService.validateBrandPatch({ primaryColor: '#FFF' }).ok, false);
  });

  it('rejects non-URL logo values and allows empty (clear)', () => {
    assert.equal(brandService.validateBrandPatch({ logoUrl: 'javascript:alert(1)' }).ok, false);
    assert.equal(brandService.validateBrandPatch({ logoUrl: '' }).ok, true);
    // D7 (changed on purpose): org docs no longer accept paths. The
    // admin-edited platform doc still may.
    assert.equal(brandService.validateBrandPatch({ logoUrl: '/logos/acme.png' }).ok, false);
    assert.equal(
      brandService.validateBrandPatch({ logoUrl: '/logos/acme.png' }, { scope: 'platform' }).ok,
      true
    );
  });

  it('rejects an invalid support email and over-long fields', () => {
    assert.equal(brandService.validateBrandPatch({ supportEmail: 'not-an-email' }).ok, false);
    assert.equal(brandService.validateBrandPatch({ productName: 'x'.repeat(41) }).ok, false);
    assert.equal(
      brandService.validateBrandPatch({ loginCopy: { headline: 'x'.repeat(81) } }).ok,
      false
    );
  });
});

// ─── White-label production pass (BE-BRD) ──────────────────────────

describe('D5: winding_down keeps the white-label entitlement', () => {
  it('a winding_down org without the tier grant is entitled and keeps its brand', async () => {
    state.docs[String(orgId)] = { productName: 'Acme Insights' };
    state.orgs[String(orgId)] = { name: 'Acme', lifecycleStatus: 'winding_down' };
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), true);
    const { brand, entitled } = await brandService.getBrandForOrg(orgId);
    assert.equal(entitled, true);
    assert.equal(brand.productName, 'Acme Insights');
  });

  it('suspended and active orgs without the tier grant are not entitled', async () => {
    state.orgs[String(orgId)] = { name: 'Acme', lifecycleStatus: 'suspended' };
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), false);
    brandService.clearBrandCache(orgId);
    state.orgs[String(orgId)] = { name: 'Acme', lifecycleStatus: 'active' };
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), false);
  });

  it('the tier grant short-circuits the lifecycle lookup', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), true);
    assert.equal(state.orgReads, 0);
  });

  it('SaaS mode is NOT extended to winding_down (reconcile relies on it)', async () => {
    state.orgs[String(orgId)] = { name: 'Acme', lifecycleStatus: 'winding_down' };
    assert.equal(await brandService.isSaasModeEntitled(orgId), false);
  });

  it('clearBrandCache(orgId) drops the cached lifecycle status', async () => {
    state.orgs[String(orgId)] = { name: 'Acme', lifecycleStatus: 'active' };
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), false);
    state.orgs[String(orgId)] = { name: 'Acme', lifecycleStatus: 'winding_down' };
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), false); // cached
    brandService.clearBrandCache(orgId);
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), true);
  });

  it('a lifecycle read error fails closed, or throws in strict mode', async () => {
    state.orgError = true;
    assert.equal(await brandService.isWhiteLabelEntitled(orgId), false);
    await assert.rejects(brandService.isWhiteLabelEntitled(orgId, { strict: true }), {
      code: 'BRAND_LOOKUP_FAILED',
    });
  });
});

describe('D6: partial custom brands never inherit SupaRank identity', () => {
  beforeEach(() => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.orgs[String(orgId)] = { name: 'Acme Org', lifecycleStatus: 'active' };
    // A platform doc that sets its own logo and login copy must not leak in.
    state.docs.platform = {
      logoUrl: 'https://suparank.ai/brand/logo.png',
      supportEmail: 'help@suparank.ai',
      loginCopy: { headline: 'Welcome to SupaRank' },
    };
  });

  it('logo and color only: name is the org name, nothing else is inherited', async () => {
    state.docs[String(orgId)] = { logoUrl: 'https://cdn.acme.com/logo.png', primaryColor: '#FF6600' };
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.isCustom, true);
    assert.equal(brand.productName, 'Acme Org');
    assert.equal(brand.emailFromName, 'Acme Org');
    assert.equal(brand.logoUrl, 'https://cdn.acme.com/logo.png');
    assert.equal(brand.logoIconUrl, '');
    assert.equal(brand.faviconUrl, '');
    assert.equal(brand.supportEmail, '');
    assert.equal(brand.termsUrl, '');
    assert.equal(brand.privacyUrl, '');
    assert.equal(brand.loginCopy.headline, '');
    assert.equal(brand.primaryColor, '#FF6600');
  });

  it('name only: no logo (renderers show a text wordmark), emailFromName follows the name', async () => {
    state.docs[String(orgId)] = { productName: 'Acme Insights' };
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'Acme Insights');
    assert.equal(brand.emailFromName, 'Acme Insights');
    assert.equal(brand.logoUrl, '');
    assert.equal(state.orgReads, 0); // the org name is read only when needed
  });

  it('an entitled org that never set a brand field keeps the platform brand', async () => {
    state.docs[String(orgId)] = { emailDomain: { domain: 'acme.com' }, productName: '' };
    const { brand, hasConfig } = await brandService.getBrandForOrg(orgId);
    assert.equal(hasConfig, true);
    assert.equal(brand.isCustom, false);
    assert.equal(brand.productName, 'SupaRank');
  });

  it('a non-entitled org with a config gets the platform brand, isCustom false', async () => {
    state.tierCustom[String(orgId)] = {};
    state.docs[String(orgId)] = { productName: 'Acme Insights' };
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.isCustom, false);
    assert.equal(brand.productName, 'SupaRank');
  });

  it('an org-name read error never falls back to SupaRank (neutral name)', async () => {
    state.docs[String(orgId)] = { primaryColor: '#FF6600' };
    state.orgError = true;
    const { brand, degraded } = await brandService.getBrandForOrg(orgId);
    assert.notEqual(brand.productName, 'SupaRank');
    assert.ok(brand.productName.length > 0);
    assert.equal(degraded, true);
  });

  it('stored values that break the D7 rules are dropped at render time', async () => {
    state.docs[String(orgId)] = {
      productName: 'Acme Insights',
      logoUrl: '/api/workspace/412/reports/2026-11/pdf',
      logoIconUrl: 'http://cdn.acme.com/icon.png',
      faviconUrl: 'https://localhost/api/user/me',
      termsUrl: '/terms',
      privacyUrl: 'https://acme.com/privacy',
      supportEmail: 'not-an-email',
    };
    const { brand, config } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.logoUrl, '');
    assert.equal(brand.logoIconUrl, '');
    assert.equal(brand.faviconUrl, '');
    assert.equal(brand.termsUrl, '');
    assert.equal(brand.privacyUrl, 'https://acme.com/privacy');
    assert.equal(brand.supportEmail, '');
    // The raw config is returned untouched (the settings form shows it).
    assert.equal(config.termsUrl, '/terms');
  });

  it('the platform brand reports isCustom false', async () => {
    const brand = await brandService.getPlatformBrand();
    assert.equal(brand.isCustom, false);
  });
});

describe('BRD-11 / EML-7: lookup failures', () => {
  beforeEach(() => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.docs[String(orgId)] = { productName: 'Acme Insights' };
  });

  it('default mode: a flag read error falls back to the platform brand and reports degraded', async () => {
    state.flagError = true;
    const { brand, degraded } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'SupaRank');
    assert.equal(degraded, true);
  });

  it('strict mode: a flag read error throws a retryable BrandLookupError', async () => {
    state.flagError = true;
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), (err) => {
      assert.ok(err instanceof brandService.BrandLookupError);
      assert.equal(err.code, 'BRAND_LOOKUP_FAILED');
      assert.equal(err.retryable, true);
      assert.equal(err.status, 503);
      return true;
    });
  });

  it('strict mode: a tier read error throws instead of answering "not entitled"', async () => {
    tierService.getOrgTierConfig = async () => {
      throw new Error('tier down');
    };
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), {
      code: 'BRAND_LOOKUP_FAILED',
    });
  });

  it('strict mode: a BrandConfig read error throws a BrandLookupError', async () => {
    BrandConfig.findOne = () => ({
      lean: async () => {
        throw new Error('mongo down');
      },
    });
    await assert.rejects(brandService.getBrandForOrg(orgId, { strict: true }), {
      code: 'BRAND_LOOKUP_FAILED',
    });
  });

  it('a failed BrandConfig read is not cached', async () => {
    let fail = true;
    BrandConfig.findOne = (filter) => ({
      lean: async () => {
        if (fail) throw new Error('mongo down');
        return state.docs[filter.scopeKey] || null;
      },
    });
    await assert.rejects(brandService.getBrandForOrg(orgId));
    fail = false;
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'Acme Insights');
  });

  it('strict mode succeeds normally when every read works', async () => {
    const { brand, degraded } = await brandService.getBrandForOrg(orgId, { strict: true });
    assert.equal(brand.productName, 'Acme Insights');
    assert.equal(degraded, false);
  });
});

describe('BRD-16: a read that started before a save does not re-cache the old doc', () => {
  it('clearBrandCache during an in-flight read wins', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    state.docs[String(orgId)] = { productName: 'Old Name' };
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    let first = true;
    BrandConfig.findOne = (filter) => ({
      lean: async () => {
        const snapshot = state.docs[filter.scopeKey] || null;
        if (first && filter.scopeKey === String(orgId)) {
          first = false;
          await gate; // the slow read holds the OLD doc
        }
        return snapshot;
      },
    });
    const slow = brandService.getBrandForOrg(orgId);
    // The save lands while the slow read is in flight.
    await new Promise((r) => setImmediate(r));
    state.docs[String(orgId)] = { productName: 'New Name' };
    brandService.clearBrandCache(orgId);
    release();
    assert.equal((await slow).brand.productName, 'Old Name');
    // The next read is fresh, not the old doc re-cached by the slow read.
    const { brand } = await brandService.getBrandForOrg(orgId);
    assert.equal(brand.productName, 'New Name');
  });
});

describe('D7: brand URL validation', () => {
  const ok = (patch, opts) => brandService.validateBrandPatch(patch, opts).ok;

  it('org scope: absolute https only', () => {
    assert.equal(ok({ logoUrl: 'https://cdn.acme.com/logo.png' }), true);
    assert.equal(ok({ logoUrl: 'http://cdn.acme.com/logo.png' }), false);
    assert.equal(ok({ logoUrl: '/logo.png' }), false);
    assert.equal(ok({ logoUrl: '//cdn.acme.com/logo.png' }), false);
    assert.equal(ok({ faviconUrl: 'data:image/png;base64,AAAA' }), false);
    assert.equal(ok({ termsUrl: '/terms' }), false);
    assert.equal(ok({ privacyUrl: 'https://acme.com/privacy' }), true);
    assert.equal(ok({ logoUrl: 'https://user:pw@cdn.acme.com/logo.png' }), false);
  });

  it('caps URLs at 2048 characters', () => {
    const long = 'https://cdn.acme.com/' + 'a'.repeat(2048);
    const r = brandService.validateBrandPatch({ logoUrl: long });
    assert.equal(r.ok, false);
    assert.match(r.error, /2048/);
  });

  it('error copy is a short sentence with the field label', () => {
    const r = brandService.validateBrandPatch({ termsUrl: '/terms' });
    assert.equal(r.error, 'Terms of Service URL must be a full link that starts with https://.');
  });

  it('null clears a URL instead of storing "null"', () => {
    const r = brandService.validateBrandPatch({ logoUrl: null });
    assert.equal(r.ok, true);
    assert.equal(r.patch.logoUrl, '');
  });

  it('rejects non-string URL values', () => {
    assert.equal(ok({ logoUrl: { href: 'https://x.com' } }), false);
  });

  it('BRD-8: image URLs may not point at the app API on a platform host', () => {
    assert.equal(ok({ logoUrl: 'https://app.suparank.ai/api/workspace/412/reports/2026-11/pdf' }), false);
    assert.equal(ok({ logoUrl: 'https://app.suparank.ai/%61pi/user' }), false);
    assert.equal(ok({ logoUrl: 'https://app.suparank.ai/api/b2-image/org/logo.png' }), true);
  });

  it('legal URLs may not point at a platform host', () => {
    assert.equal(ok({ termsUrl: 'https://suparank.ai/terms' }), false);
    assert.equal(ok({ termsUrl: 'https://app.suparank.ai/terms' }), false);
  });

  it('checkUrlsAgainstHosts rejects legal pages and API images on tenant custom domains', () => {
    const hosts = new Set(['app.acme.com']);
    assert.match(
      brandService.checkUrlsAgainstHosts({ termsUrl: 'https://app.acme.com/terms' }, hosts),
      /your own website/
    );
    assert.match(
      brandService.checkUrlsAgainstHosts({ logoUrl: 'https://app.acme.com/api/user/me' }, hosts),
      /image file/
    );
    assert.equal(brandService.checkUrlsAgainstHosts({ logoUrl: 'https://cdn.acme.com/l.png' }, hosts), null);
    assert.deepEqual(
      [...brandService.urlHostnames({ logoUrl: 'https://CDN.acme.com/l.png', termsUrl: '' })],
      ['cdn.acme.com']
    );
  });

  it('platform scope: https or a same-site path, never protocol-relative or an API path', () => {
    assert.equal(ok({ termsUrl: '/terms' }, { scope: 'platform' }), true);
    assert.equal(ok({ termsUrl: 'https://suparank.ai/terms' }, { scope: 'platform' }), true);
    assert.equal(ok({ logoUrl: '//evil.com/x.png' }, { scope: 'platform' }), false);
    assert.equal(ok({ logoUrl: '/api/user/me' }, { scope: 'platform' }), false);
    assert.equal(ok({ logoUrl: 'javascript:alert(1)' }, { scope: 'platform' }), false);
  });

  it('caps the support email length', () => {
    assert.equal(ok({ supportEmail: 'a'.repeat(250) + '@x.co' }), false);
  });
});

describe('Domain activation gate and email logo helpers', () => {
  it('checkDomainActivation needs a product name and absolute https legal URLs', () => {
    assert.deepEqual(brandService.checkDomainActivation(null).missing, ['productName', 'termsUrl', 'privacyUrl']);
    const partial = brandService.checkDomainActivation({
      productName: 'Acme',
      termsUrl: '/terms',
      privacyUrl: 'https://acme.com/privacy',
    });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.missing, ['termsUrl']);
    assert.ok(partial.message.length > 0);
    assert.equal(partial.message.includes('—'), false);
    assert.equal(partial.message.includes(';'), false);
    const good = brandService.checkDomainActivation({
      productName: 'Acme',
      termsUrl: 'https://acme.com/terms',
      privacyUrl: 'https://acme.com/privacy',
    });
    assert.equal(good.ok, true);
  });

  it('emailLogoUrl skips SVG and non-https logos', () => {
    assert.equal(brandService.emailLogoUrl({ logoIconUrl: 'https://a.com/i.svg', logoUrl: 'https://a.com/l.png' }), 'https://a.com/l.png');
    assert.equal(brandService.emailLogoUrl({ logoIconUrl: 'https://a.com/i.png' }), 'https://a.com/i.png');
    assert.equal(brandService.emailLogoUrl({ logoUrl: 'http://a.com/l.png' }), '');
    assert.equal(brandService.emailLogoUrl({ logoUrl: '/l.png' }), '');
    assert.equal(brandService.emailLogoUrl({ logoUrl: 'https://a.com/l.SVG?v=2' }), '');
    assert.equal(brandService.emailLogoUrl({}), '');
  });
});

describe('C2 resolveAccountBrandOrg (D14)', () => {
  const userId = new ObjectId();
  const memberOrg = new ObjectId();

  it('the verified tenant org wins', async () => {
    const tenant = new ObjectId();
    assert.equal(await brandService.resolveAccountBrandOrg(userId, { tenantOrgId: tenant }), tenant);
  });

  it('a user with exactly one membership in an entitled org and no own org gets that org', async () => {
    state.memberships[String(userId)] = [memberOrg];
    state.tierCustom[String(memberOrg)] = { whiteLabel: true };
    assert.equal(String(await brandService.resolveAccountBrandOrg(userId)), String(memberOrg));
  });

  it('a winding_down member org still counts as entitled', async () => {
    state.memberships[String(userId)] = [memberOrg];
    state.orgs[String(memberOrg)] = { name: 'Acme', lifecycleStatus: 'winding_down' };
    assert.equal(String(await brandService.resolveAccountBrandOrg(userId)), String(memberOrg));
  });

  it('platform when the user owns any org', async () => {
    state.owned.add(String(userId));
    state.memberships[String(userId)] = [memberOrg];
    state.tierCustom[String(memberOrg)] = { whiteLabel: true };
    assert.equal(await brandService.resolveAccountBrandOrg(userId), null);
  });

  it('platform when the user has two memberships', async () => {
    state.memberships[String(userId)] = [memberOrg, new ObjectId()];
    state.tierCustom[String(memberOrg)] = { whiteLabel: true };
    assert.equal(await brandService.resolveAccountBrandOrg(userId), null);
  });

  it('platform when the only org is not entitled', async () => {
    state.memberships[String(userId)] = [memberOrg];
    assert.equal(await brandService.resolveAccountBrandOrg(userId), null);
  });

  it('platform when there is no user and no tenant', async () => {
    assert.equal(await brandService.resolveAccountBrandOrg(null), null);
  });

  it('a lookup error answers platform and never throws', async () => {
    Organization.exists = async () => {
      throw new Error('down');
    };
    assert.equal(await brandService.resolveAccountBrandOrg(userId), null);
  });
});

describe('BRD-17: getBrandForOrg reports whether overrides apply', () => {
  it('applied is true only when entitled AND the whiteLabel flag is live', async () => {
    state.tierCustom[String(orgId)] = { whiteLabel: true };
    assert.equal((await brandService.getBrandForOrg(orgId)).applied, true);

    state.whiteLabelLive = false;
    brandService.clearBrandCache();
    assert.equal((await brandService.getBrandForOrg(orgId)).applied, false);

    state.whiteLabelLive = true;
    state.tierCustom[String(orgId)] = {};
    brandService.clearBrandCache();
    assert.equal((await brandService.getBrandForOrg(orgId)).applied, false);
  });

  it('no org: applied is false', async () => {
    assert.equal((await brandService.getBrandForOrg(null)).applied, false);
  });
});

describe('validateBrandPatch sender name (BE-EML follow-up)', () => {
  for (const bad of ['Acme <ceo@acme.com>', 'Acme@Support', 'Acme >', 'Acme\r\nBcc: x', 'Acme\u0007']) {
    it(`rejects ${JSON.stringify(bad)}`, () => {
      const r = brandService.validateBrandPatch({ emailFromName: bad });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'Sender name cannot contain <, > or @.');
    });
  }

  it('accepts ordinary names and clearing', () => {
    assert.equal(brandService.validateBrandPatch({ emailFromName: "Acme Insights & Co's team" }).ok, true);
    assert.equal(brandService.validateBrandPatch({ emailFromName: '' }).ok, true);
    assert.equal(brandService.validateBrandPatch({ emailFromName: null }).ok, true);
    assert.equal(brandService.validateBrandPatch({ emailFromName: 'SupaRank' }, { scope: 'platform' }).ok, true);
  });
});
