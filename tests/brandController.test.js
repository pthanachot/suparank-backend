/**
 * Brand settings write rules (BE-BRD, white-label production pass):
 *   - D7: org brand URLs are absolute https only (max 2048).
 *   - BRD-8 / DOM-14: no legal pages or API images on a tenant custom domain.
 *   - D6: the product name and legal URLs cannot be cleared while a custom
 *     domain is live.
 *   - The admin platform-doc editor keeps same-site paths.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

// brandController destructures resolveOrgWithAccess at require time, so the
// stub must be in place first. It delegates to a per-test function.
const orgMemberController = require('../src/controllers/orgMemberController');
let resolveImpl = null;
const realResolve = orgMemberController.resolveOrgWithAccess;
orgMemberController.resolveOrgWithAccess = (...args) => resolveImpl(...args);

const brandController = require('../src/controllers/brandController');
const brandService = require('../src/services/brandService');
const auditService = require('../src/services/auditService');
const adminAudit = require('../src/services/adminAuditService');
const Organization = require('../src/models/Organization');
const Domain = require('../src/models/Domain');

const { ObjectId } = mongoose.Types;

const real = {
  isEntitled: brandService.isWhiteLabelEntitled,
  updateBrand: brandService.updateBrand,
  getBrandForOrg: brandService.getBrandForOrg,
  record: auditService.record,
  fromReq: adminAudit.fromReq,
  orgFindById: Organization.findById,
  domainFind: Domain.find,
  domainExists: Domain.exists,
};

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

let state;
const orgId = new ObjectId();

beforeEach(() => {
  state = { updates: [], tenantHosts: [], domainError: false, liveDomain: false };
  resolveImpl = async () => ({ org: { _id: orgId }, callerRole: 'owner', accessScope: 'all' });
  brandService.isWhiteLabelEntitled = async () => true;
  brandService.updateBrand = async (id, patch) => {
    state.updates.push({ id, patch });
    return { ...patch };
  };
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'Acme', isCustom: true } });
  auditService.record = () => {};
  adminAudit.fromReq = () => {};
  Domain.find = (filter) => ({
    select: () => ({
      lean: async () => {
        if (state.domainError) throw new Error('mongo down');
        const wanted = new Set(filter.hostname.$in);
        return state.tenantHosts.filter((h) => wanted.has(h)).map((hostname) => ({ hostname }));
      },
    }),
  });
  Domain.exists = async () => (state.liveDomain ? { _id: 'd1' } : null);
});

afterEach(() => {
  brandService.isWhiteLabelEntitled = real.isEntitled;
  brandService.updateBrand = real.updateBrand;
  brandService.getBrandForOrg = real.getBrandForOrg;
  auditService.record = real.record;
  adminAudit.fromReq = real.fromReq;
  Organization.findById = real.orgFindById;
  Domain.find = real.domainFind;
  Domain.exists = real.domainExists;
});

const put = async (body) => {
  const res = mockRes();
  await brandController.updateOrgBrand(
    { params: { orgId: String(orgId) }, body, user: { userId: 'u1', email: 'o@acme.com' }, ip: '1.1.1.1' },
    res
  );
  return res;
};

describe('updateOrgBrand URL rules', () => {
  it('rejects a relative Terms path (D7, DOM-14)', async () => {
    const res = await put({ termsUrl: '/terms' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Terms of Service URL must be a full link that starts with https://.');
    assert.equal(state.updates.length, 0);
  });

  it('rejects an http logo (D7)', async () => {
    const res = await put({ logoUrl: 'http://cdn.acme.com/logo.png' });
    assert.equal(res.statusCode, 400);
  });

  it('rejects a legal URL on a tenant custom domain', async () => {
    state.tenantHosts = ['app.acme.com'];
    const res = await put({ privacyUrl: 'https://app.acme.com/privacy' });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /your own website/);
    assert.equal(state.updates.length, 0);
  });

  it('rejects an image URL that points at the app API on a tenant custom domain (BRD-8)', async () => {
    state.tenantHosts = ['app.acme.com'];
    const res = await put({ logoUrl: 'https://app.acme.com/api/workspace/1/reports/2026-11/pdf' });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /image file/);
  });

  it('fails closed with 503 when the custom-domain check cannot run', async () => {
    state.domainError = true;
    const res = await put({ logoUrl: 'https://cdn.acme.com/logo.png' });
    assert.equal(res.statusCode, 503);
    assert.equal(state.updates.length, 0);
  });

  it('saves valid absolute https URLs', async () => {
    const res = await put({
      logoUrl: 'https://cdn.acme.com/logo.png',
      termsUrl: 'https://acme.com/terms',
      privacyUrl: 'https://acme.com/privacy',
    });
    assert.equal(res.statusCode, 200);
    assert.equal(state.updates.length, 1);
    assert.equal(res.body.brand.isCustom, true);
  });

  it('skips the Domain lookup when the patch has no URLs', async () => {
    Domain.find = () => {
      throw new Error('must not be called');
    };
    const res = await put({ productName: 'Acme Insights' });
    assert.equal(res.statusCode, 200);
  });
});

describe('updateOrgBrand while a custom domain is live (D6)', () => {
  it('refuses to clear the product name', async () => {
    state.liveDomain = true;
    const res = await put({ productName: '' });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /product name/);
  });

  it('refuses to clear a legal URL', async () => {
    state.liveDomain = true;
    const res = await put({ termsUrl: '' });
    assert.equal(res.statusCode, 400);
  });

  it('allows clearing them when no domain is live', async () => {
    const res = await put({ productName: '', termsUrl: '' });
    assert.equal(res.statusCode, 200);
  });
});

describe('updateOrgBrand entitlement', () => {
  it('403 UPGRADE_REQUIRED when the org is not entitled', async () => {
    brandService.isWhiteLabelEntitled = async () => false;
    const res = await put({ productName: 'Acme' });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'UPGRADE_REQUIRED');
  });
});

describe('adminUpdateBrandConfig scope', () => {
  const call = async (orgParam, body) => {
    const res = mockRes();
    await brandController.adminUpdateBrandConfig(
      { params: { orgId: orgParam }, body, user: { userId: 'admin', email: 'a@suparank.ai' }, ip: '1.1.1.1' },
      res
    );
    return res;
  };

  it('the platform doc keeps same-site legal paths', async () => {
    const res = await call('platform', { termsUrl: '/terms', privacyUrl: '/privacy' });
    assert.equal(res.statusCode, 200);
    assert.equal(state.updates[0].id, null);
  });

  it('an org doc edited by an admin follows the org rules', async () => {
    Organization.findById = () => ({ select: () => ({ lean: async () => ({ _id: orgId }) }) });
    const res = await call(String(orgId), { termsUrl: '/terms' });
    assert.equal(res.statusCode, 400);
  });
});

// Restore the controller module's dependency for any later requirer.
process.on('exit', () => {
  orgMemberController.resolveOrgWithAccess = realResolve;
});

describe('resolveTenant (D5)', () => {
  const domainService = require('../src/services/domainService');
  const realResolveHost = domainService.resolveOrgByHost;
  const realPlatform = brandService.getPlatformBrand;
  afterEach(() => {
    domainService.resolveOrgByHost = realResolveHost;
    brandService.getPlatformBrand = realPlatform;
  });

  const call = async () => {
    const res = mockRes();
    await brandController.resolveTenant({ query: { host: 'app.acme.com' }, headers: {} }, res);
    return res;
  };

  it('returns the org and its brand while the org is entitled', async () => {
    domainService.resolveOrgByHost = async () => orgId;
    const res = await call();
    assert.equal(res.body.orgId, String(orgId));
    assert.equal(res.body.brand.productName, 'Acme');
  });

  it('leaves the host unresolved when the entitlement has ended', async () => {
    domainService.resolveOrgByHost = async () => orgId;
    brandService.isWhiteLabelEntitled = async () => false;
    brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', isCustom: false });
    const res = await call();
    assert.equal(res.body.orgId, null);
    assert.equal(res.body.brand.isCustom, false);
  });

  it('a tenant lookup ERROR answers 503 TENANT_LOOKUP_FAILED, never a cached "no tenant" (review R5-3)', async () => {
    domainService.resolveOrgByHost = async () => { throw new domainService.TenantLookupError('db blip'); };
    const res = await call();
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'TENANT_LOOKUP_FAILED');
    assert.equal(res.body.orgId, undefined);
  });

  it('an entitlement lookup ERROR answers 503 too (review R5-3)', async () => {
    domainService.resolveOrgByHost = async () => orgId;
    const savedEntitled = brandService.isWhiteLabelEntitled;
    brandService.isWhiteLabelEntitled = async () => { throw new brandService.BrandLookupError('tier read failed'); };
    try {
      const res = await call();
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, 'TENANT_LOOKUP_FAILED');
    } finally {
      brandService.isWhiteLabelEntitled = savedEntitled;
    }
  });
});

describe('getOrgBrand canEdit (FE-WLSET read-only Branding)', () => {
  const get = async () => {
    const res = mockRes();
    await brandController.getOrgBrand({ params: { orgId: String(orgId) }, user: { userId: 'u1' } }, res);
    return res;
  };

  beforeEach(() => {
    brandService.getBrandForOrg = async () => ({
      brand: { productName: 'Acme', isCustom: true },
      entitled: true,
      hasConfig: true,
      config: { productName: 'Acme', supportEmail: 'ops@acme.com' },
    });
  });

  it('owner: canEdit true with the raw config', async () => {
    const res = await get();
    assert.equal(res.body.canEdit, true);
    assert.equal(res.body.hasConfig, true);
    assert.equal(res.body.config.productName, 'Acme');
    assert.equal(res.body.brand.isCustom, true);
  });

  it("admin with accessScope 'all': canEdit true", async () => {
    resolveImpl = async () => ({ org: { _id: orgId }, callerRole: 'admin', accessScope: 'all' });
    const res = await get();
    assert.equal(res.body.canEdit, true);
    assert.ok(res.body.config);
  });

  it("admin with accessScope 'assigned': canEdit false, no config, brand with isCustom", async () => {
    resolveImpl = async () => ({ org: { _id: orgId }, callerRole: 'admin', accessScope: 'assigned' });
    const res = await get();
    assert.equal(res.body.canEdit, false);
    assert.equal('config' in res.body, false);
    assert.equal('hasConfig' in res.body, false);
    assert.equal(res.body.brand.isCustom, true);
    assert.equal(res.body.entitled, true);
  });

  it('editor or viewer: canEdit false, no config', async () => {
    for (const callerRole of ['editor', 'viewer']) {
      resolveImpl = async () => ({ org: { _id: orgId }, callerRole, accessScope: 'all' });
      const res = await get();
      assert.equal(res.body.canEdit, false, callerRole);
      assert.equal('config' in res.body, false, callerRole);
      assert.equal(res.body.brand.productName, 'Acme');
    }
  });

  it("PUT refuses an 'assigned' admin (same rule as canEdit)", async () => {
    resolveImpl = async () => ({ org: { _id: orgId }, callerRole: 'admin', accessScope: 'assigned' });
    const res = await put({ productName: 'Acme' });
    assert.equal(res.statusCode, 403);
    assert.equal(state.updates.length, 0);
  });
});

describe('adminUpdateBrandConfig applied (BRD-17)', () => {
  const call = async (orgParam, body) => {
    const res = mockRes();
    await brandController.adminUpdateBrandConfig(
      { params: { orgId: orgParam }, body, user: { userId: 'admin', email: 'a@suparank.ai' }, ip: '1.1.1.1' },
      res
    );
    return res;
  };

  beforeEach(() => {
    Organization.findById = () => ({ select: () => ({ lean: async () => ({ _id: orgId }) }) });
  });

  it('reports applied: true when the org is entitled and the flag is live', async () => {
    let opts = null;
    brandService.getBrandForOrg = async (_id, o) => {
      opts = o;
      return { brand: {}, entitled: true, applied: true };
    };
    const res = await call(String(orgId), { productName: 'Acme' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, true);
    assert.deepEqual(opts, { strict: true });
  });

  it('reports applied: false when the override is saved but not in effect', async () => {
    brandService.getBrandForOrg = async () => ({ brand: {}, entitled: false, applied: false });
    const res = await call(String(orgId), { productName: 'Acme' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, false);
    assert.equal(state.updates.length, 1, 'the config is still saved');
  });

  it('reports applied: null when the check fails', async () => {
    brandService.getBrandForOrg = async () => {
      throw new Error('down');
    };
    const realError = console.error;
    console.error = () => {};
    try {
      const res = await call(String(orgId), { productName: 'Acme' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.applied, null);
    } finally {
      console.error = realError;
    }
  });

  it('the platform doc always reports applied: true', async () => {
    brandService.getBrandForOrg = async () => {
      throw new Error('must not be called');
    };
    const res = await call('platform', { productName: 'SupaRank' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, true);
  });
});
