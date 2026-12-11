/**
 * wl-fix BE-AUTH lane, review R1-6 (D11b): tenantAccess.resolveTenantStrict
 * runs the REAL C3 lookup (domainService.resolveTenantFromRequest) in strict
 * mode. Every lookup error (flag, database, entitlement) is a failure, so
 * the auth endpoints answer 503 TENANT_LOOKUP_FAILED instead of minting an
 * unpinned session on an agency's domain.
 *
 * Only the leaves are stubbed in-process: the customDomains flag read, the
 * Domain and Organization queries and the entitlement check. No database.
 */
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Domain = require('../src/models/Domain');
const Organization = require('../src/models/Organization');
const flagService = require('../src/services/flagService');
const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const tenantAccess = require('../src/services/tenantAccess');

const real = {
  isFlagLive: flagService.isFlagLive,
  domainFindOne: Domain.findOne,
  orgExists: Organization.exists,
  isWhiteLabelEntitled: brandService.isWhiteLabelEntitled,
};

const HOST = 'app.agency-example.com';
const orgId = new mongoose.Types.ObjectId();

// Per-test behaviour of the leaves.
let flag; // () => boolean | throws
let domainRow; // () => row | null | throws
let entitled; // () => boolean | throws
let lookups;

function query(fn) {
  const q = {
    select() { return q; },
    lean() { return Promise.resolve().then(fn); },
  };
  return q;
}

beforeEach(() => {
  domainService.clearDomainCache();
  lookups = 0;
  flag = () => true;
  domainRow = () => ({ organizationId: orgId });
  entitled = () => true;
  flagService.isFlagLive = async () => flag();
  Domain.findOne = () => { lookups += 1; return query(() => domainRow()); };
  Organization.exists = async () => ({ _id: orgId });
  brandService.isWhiteLabelEntitled = async () => entitled();
});

after(() => {
  flagService.isFlagLive = real.isFlagLive;
  Domain.findOne = real.domainFindOne;
  Organization.exists = real.orgExists;
  brandService.isWhiteLabelEntitled = real.isWhiteLabelEntitled;
  domainService.clearDomainCache();
});

const req = (host = HOST) => ({ headers: { 'x-tenant-host': host } });

describe('resolveTenantStrict uses the strict C3 lookup (R1-6, D11b)', () => {
  it('an entitlement lookup error is a failed lookup, not "no tenant"', async () => {
    entitled = () => { throw new Error('tier lookup down'); };
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), { tenant: null, failed: true });
  });

  it('a database error that clears before a second call still reads as failed', async () => {
    let calls = 0;
    domainRow = () => {
      calls += 1;
      if (calls === 1) throw new Error('db blip');
      return { organizationId: orgId };
    };
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), { tenant: null, failed: true });
  });

  it('a failed flag read is a failed lookup', async () => {
    flag = () => { throw new Error('flag store down'); };
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), { tenant: null, failed: true });
  });

  it('an active domain of an entitled org is the tenant', async () => {
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), {
      tenant: { hostname: HOST, orgId: String(orgId) },
      failed: false,
    });
  });

  it('clean "no tenant" answers stay the platform: unknown host, not entitled, flag off', async () => {
    domainRow = () => null;
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), { tenant: null, failed: false });

    domainService.clearDomainCache();
    domainRow = () => ({ organizationId: orgId });
    entitled = () => false;
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), { tenant: null, failed: false });

    domainService.clearDomainCache();
    entitled = () => true;
    flag = () => false;
    assert.deepEqual(await tenantAccess.resolveTenantStrict(req()), { tenant: null, failed: false });
  });

  it('no header looks nothing up, even while every lookup would fail', async () => {
    domainRow = () => { throw new Error('db down'); };
    assert.deepEqual(await tenantAccess.resolveTenantStrict({ headers: {} }), { tenant: null, failed: false });
    assert.deepEqual(await tenantAccess.resolveTenantStrict(null), { tenant: null, failed: false });
    assert.equal(lookups, 0);
  });

  it('the lenient wrapper keeps its contract: an entitlement error reads as no tenant', async () => {
    entitled = () => { throw new Error('tier lookup down'); };
    assert.equal(await tenantAccess.resolveTenant(req()), null);
  });
});
