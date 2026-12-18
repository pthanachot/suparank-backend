/**
 * Pricing launch S2 (white-label leak): the application password WordPress
 * stores is named after the product the person sees. A white-labelled
 * (tenant) org gets its own product name, never "SupaRank"; an unbranded org
 * keeps "SupaRank"; a failed brand read falls back to a neutral name.
 * Stubs only: the WordPress adapter's begin() is captured, no network.
 */
const crypto = require('crypto');

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'wl-leak-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.suparank.test';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const brandService = require('../src/services/brandService');
const connectionService = require('../src/services/publish/connectionService');
const registry = require('../src/services/publish/providers');

const realBrand = brandService.getBrandForOrg;
const adapter = registry.getAdapter('wordpress');
const realBegin = adapter.authorizeApp.begin;

let seen;
let n = 0;
beforeEach(() => {
  seen = [];
  connectionService.__reset();
  adapter.authorizeApp.begin = async (args) => {
    seen.push(args);
    return { authorizeUrl: `https://wp.example.com/wp-admin/authorize-application.php?app_name=${encodeURIComponent(args.appName)}` };
  };
});
afterEach(() => {
  brandService.getBrandForOrg = realBrand;
  adapter.authorizeApp.begin = realBegin;
});

const begin = () => connectionService.beginWordpressAuthorize({
  workspace: { organizationId: `org${(n += 1)}`, workspaceNumber: 5 },
  actor: { userId: 'u1' },
  siteUrl: 'https://wp.example.com',
});

describe('WordPress application-password name (S2)', () => {
  it('a white-labelled org: the agency product name, never SupaRank', async () => {
    brandService.getBrandForOrg = async () => ({ brand: { productName: '  Acme   Growth Hub ' }, applied: true });
    await begin();
    assert.equal(seen[0].appName, 'Acme Growth Hub');
    assert.doesNotMatch(seen[0].appName, /suparank/i);
    assert.equal(seen[0].appId, connectionService.WP_APP_ID, 'the app id is an opaque UUID, kept');
  });

  it('an org without white-label keeps the platform name', async () => {
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'SupaRank' }, applied: false });
    await begin();
    assert.equal(seen[0].appName, connectionService.WP_APP_NAME);
  });

  it('a brand read failure, or an empty brand name, uses a neutral name', async () => {
    brandService.getBrandForOrg = async () => { throw new Error('mongo down'); };
    await begin();
    assert.equal(seen[0].appName, connectionService.WP_APP_NAME_NEUTRAL);
    brandService.getBrandForOrg = async () => ({ brand: { productName: '   ' }, applied: true });
    assert.equal(await connectionService.wordpressAppName('orgX'), connectionService.WP_APP_NAME_NEUTRAL);
    assert.doesNotMatch(connectionService.WP_APP_NAME_NEUTRAL, /suparank/i);
  });

  it('security review: the brand is read in strict mode; a degraded (failed entitlement) read is neutral, never SupaRank', async () => {
    const opts = [];
    brandService.getBrandForOrg = async (orgId, o) => { opts.push(o); return { brand: { productName: 'SupaRank' }, applied: false, degraded: true }; };
    assert.equal(await connectionService.wordpressAppName('orgZ'), connectionService.WP_APP_NAME_NEUTRAL);
    assert.deepEqual(opts[0], { strict: true });
  });

  it('a long brand name is cut to 60 characters', async () => {
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'A'.repeat(90) }, applied: true });
    assert.equal((await connectionService.wordpressAppName('orgY')).length, 60);
  });
});
