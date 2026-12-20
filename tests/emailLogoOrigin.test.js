/**
 * SEC-5 (Dec 20, fix lane F-BACKEND): an uploaded brand logo in an org's
 * email loads from the org's own live custom domain (the host its email
 * links use), not from the platform host. An https logo needs no lookup.
 * A failed lookup falls back to the platform host and never throws.
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const { appUrl } = require('../src/config/appUrl');

const PATH = '/api/public/report-assets/AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const realResolve = domainService.resolveBaseUrl;

describe('brandService.emailLogoUrlForOrg (SEC-5)', () => {
  afterEach(() => {
    domainService.resolveBaseUrl = realResolve;
  });

  it('an uploaded logo uses the org base URL (its live custom domain)', async () => {
    const calls = [];
    domainService.resolveBaseUrl = async (orgId) => {
      calls.push(String(orgId));
      return 'https://reports.agency.example';
    };
    const url = await brandService.emailLogoUrlForOrg({ logoUrl: PATH }, 'org1');
    assert.equal(url, `https://reports.agency.example${PATH}`);
    assert.deepEqual(calls, ['org1']);
    // Before the fix the only call shape was emailLogoUrl(brand): the platform host.
    assert.equal(brandService.emailLogoUrl({ logoUrl: PATH }), `${appUrl().replace(/\/+$/, '')}${PATH}`);
  });

  it('an https logo goes out as is, with no lookup', async () => {
    domainService.resolveBaseUrl = async () => {
      throw new Error('must not be called');
    };
    assert.equal(await brandService.emailLogoUrlForOrg({ logoUrl: 'https://cdn.agency.example/logo.png' }, 'org1'), 'https://cdn.agency.example/logo.png');
  });

  it('a failed lookup keeps the platform host', async () => {
    domainService.resolveBaseUrl = async () => {
      throw new Error('db down');
    };
    assert.equal(await brandService.emailLogoUrlForOrg({ logoIconUrl: PATH }, 'org1'), `${appUrl().replace(/\/+$/, '')}${PATH}`);
  });
});

describe('emailPortalController.resolveEmailBrandVars uses the org helper (SEC-5 caller)', () => {
  const realGetBrand = brandService.getBrandForOrg;
  afterEach(() => {
    domainService.resolveBaseUrl = realResolve;
    brandService.getBrandForOrg = realGetBrand;
  });

  it("a white-label org's uploaded logo loads from its own custom domain", async () => {
    brandService.getBrandForOrg = async () => ({ brand: { isCustom: true, productName: 'Agency', supportEmail: 'help@agency.example', logoUrl: PATH } });
    domainService.resolveBaseUrl = async () => 'https://reports.agency.example';
    const { resolveEmailBrandVars } = require('../src/controllers/emailPortalController');
    const { vars, hideLogo } = await resolveEmailBrandVars('welcome', 'org1');
    assert.equal(vars.logoUrl, `https://reports.agency.example${PATH}`);
    assert.equal(hideLogo, false);
  });
});
