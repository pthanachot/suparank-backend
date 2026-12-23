'use strict';
/**
 * Whose name a prospect sees (aud/SPEC.md D11, D16): the platform's on Free
 * and Standard, the agency's with "Powered by" on Pro, the agency's alone on
 * white label. A failed lookup is a 503, never the platform's name.
 */
const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const { oid, setBrand, restoreBrand } = require('./helpers/comms');
const Organization = require('../../src/models/Organization');
const brandService = require('../../src/services/brandService');
const domainService = require('../../src/services/domainService');
const brand = require('../../src/services/visibilityAudit/brand');

const ORG = oid();
const realFindById = Organization.findById;
const realError = console.error;
Organization.findById = () => ({ select: () => ({ lean: async () => ({ name: 'Northwind Media' }) }) });

beforeEach(() => { console.error = () => {}; });
after(() => {
  Organization.findById = realFindById;
  console.error = realError;
  restoreBrand();
});

describe('publicBrandFor', () => {
  test('Free and Standard: the platform, with a logo that loads', async () => {
    setBrand('platform');
    const b = await brand.publicBrandFor(ORG);
    assert.equal(b.name, 'SupaRank');
    assert.equal(b.isCustom, false);
    assert.equal(b.branding, 'platform');
    assert.equal(b.poweredBy, 'Powered by SupaRank');
    assert.equal(b.logoUrl, brand.PLATFORM_LOGO_PATH);
  });

  test('Pro: the agency, and the platform only in the "Powered by" line', async () => {
    setBrand('report');
    const b = await brand.publicBrandFor(ORG);
    assert.deepEqual([b.name, b.primaryColor, b.branding, b.isCustom], ['Harbor SEO', '#7C3AED', 'report', true]);
    assert.equal(b.poweredBy, 'Powered by SupaRank');
    assert.equal(b.privacyUrl, null, 'the platform privacy page does not cover the agency');
  });

  test('Pro without saved branding: the organization name', async () => {
    setBrand('report');
    brandService.getReportBrandForOrg = async () => null;
    assert.equal((await brand.publicBrandFor(ORG)).name, 'Northwind Media');
  });

  test('white label: the agency only', async () => {
    setBrand('full');
    const b = await brand.publicBrandFor(ORG);
    assert.equal(b.name, 'Northwind');
    assert.equal(b.branding, 'full');
    assert.equal(b.contactEmail, 'hello@northwind.test');
    assert.equal(b.privacyUrl, 'https://northwind.test/privacy');
    assert.doesNotMatch(JSON.stringify(b), /suparank/i);
  });

  test('white label without saved branding: the organization name, no trace of the platform', async () => {
    setBrand('bare');
    const b = await brand.publicBrandFor(ORG);
    assert.equal(b.name, 'Northwind Media');
    assert.equal(b.poweredBy, null);
    assert.equal(b.isCustom, true);
    assert.doesNotMatch(JSON.stringify(b), /suparank/i);
  });

  test('a failed lookup is a 503 that can be tried again', async () => {
    setBrand('broken');
    await assert.rejects(brand.publicBrandFor(ORG), (e) => e.status === 503 && e.code === 'BRAND_UNAVAILABLE' && e.retryable === true);
    await assert.rejects(brand.publicBrandFor(null), (e) => e.status === 503);
  });

  test('a degraded platform answer is a 503 too', async () => {
    setBrand('platform');
    const real = brandService.getBrandForOrg;
    brandService.getBrandForOrg = async (...a) => ({ ...(await real(...a)), degraded: true });
    await assert.rejects(brand.publicBrandFor(ORG), (e) => e.code === 'BRAND_UNAVAILABLE');
  });

  test('publicBrand sends only the six fields of the contract', async () => {
    setBrand('full');
    const keys = Object.keys(brand.publicBrand(await brand.publicBrandFor(ORG))).sort();
    assert.deepEqual(keys, ['faviconUrl', 'isCustom', 'logoUrl', 'name', 'poweredBy', 'primaryColor']);
  });
});

describe('linksFor', () => {
  test("every address is on the agency's own host", async () => {
    domainService.resolveBaseUrl = async () => 'https://app.northwind.test/';
    const links = await brand.linksFor(ORG);
    assert.equal(links.page('north'), 'https://app.northwind.test/audit/north');
    assert.equal(links.embed('north'), 'https://app.northwind.test/audit/embed/north');
    assert.equal(links.report('ab'), 'https://app.northwind.test/audit/r/ab');
    assert.equal(links.stop('a.b'), 'https://app.northwind.test/audit/stop/a.b');
    assert.equal(links.stopOneClick('a.b'), 'https://app.northwind.test/api/public/visibility-audits/stop/a.b');
    assert.equal(links.lead(12, 'c'), 'https://app.northwind.test/workspace/12/ai-audits?lead=c');
  });
});
