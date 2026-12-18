/**
 * wl-fix D30 / LIFE-17 / LIFE-18: white-label launch readiness, configStatus
 * prerequisites, tenant list accuracy and the offboarding card. Stubs only.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const svc = require('../src/services/platformAdminService');
const { configStatus } = require('../src/config/configStatus');
const flagService = require('../src/services/flagService');
const brandService = require('../src/services/brandService');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Subscription = require('../src/models/Subscription');
const User = require('../src/models/User');
const Domain = require('../src/models/Domain');
const BrandConfig = require('../src/models/BrandConfig');
const ClientSubscription = require('../src/models/ClientSubscription');

function chain(val, spy) {
  const q = {
    select: () => q, limit: () => q, skip: () => q,
    sort: (s) => { if (spy) spy.sort = s; return q; },
    lean: async () => val,
    then: (r, j) => Promise.resolve(val).then(r, j),
  };
  return q;
}

const ENV = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ZONE_ID', 'CF_FALLBACK_ORIGIN', 'BREVO_API_KEY', 'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET', 'STRIPE_CONNECT_WEBHOOK_SECRET', 'EMAIL_HOST', 'EMAIL_USER', 'EMAIL_PASSWORD', 'IMPERSONATION_ENABLED',
  'TENANT_EDGE_SECRET', 'APP_URL', 'FRONTEND_URL'];
const saved = {};
const real = {};
beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  real.flag = flagService.isFlagLive;
  real.ent = brandService.isWhiteLabelEntitled;
  real.agg = OrgMember.aggregate;
  for (const [m, keys] of [[Organization, ['find', 'countDocuments']], [Subscription, ['find', 'distinct', 'countDocuments']], [User, ['find']],
    [Domain, ['find', 'countDocuments']], [BrandConfig, ['find', 'countDocuments']], [ClientSubscription, ['find', 'countDocuments']]]) {
    for (const k of keys) real[`${m.modelName}.${k}`] = m[k];
  }
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  flagService.isFlagLive = real.flag;
  brandService.isWhiteLabelEntitled = real.ent;
  OrgMember.aggregate = real.agg;
  for (const [m, keys] of [[Organization, ['find', 'countDocuments']], [Subscription, ['find', 'distinct', 'countDocuments']], [User, ['find']],
    [Domain, ['find', 'countDocuments']], [BrandConfig, ['find', 'countDocuments']], [ClientSubscription, ['find', 'countDocuments']]]) {
    for (const k of keys) m[k] = real[`${m.modelName}.${k}`];
  }
});

describe('configStatus (LIFE-18)', () => {
  it('reports the white-label prerequisites as booleans and keeps the old alias', () => {
    process.env.CLOUDFLARE_API_TOKEN = 'tok-SECRET';
    process.env.CLOUDFLARE_ZONE_ID = 'zone';
    process.env.BREVO_API_KEY = 'xkeysib-SECRET';
    const st = configStatus();
    for (const v of Object.values(st)) assert.equal(typeof v, 'boolean');
    assert.doesNotMatch(JSON.stringify(st), /SECRET/);
    assert.equal(st.cloudflareConfigured, true);
    assert.equal(st.cfFallbackOriginConfigured, false);
    assert.equal(st.brevoApiConfigured, true);
    assert.equal(st.emailConfigured, true, 'deprecated alias kept');
    assert.equal(st.connectWebhookSecretConfigured, false);
    assert.equal(st.stripeWebhookSecretConfigured, false);
    assert.equal(Object.prototype.hasOwnProperty.call(st, 'impersonationEnabled'), false, 'admin-only facts stay off the public /health');
  });
});

describe('getWhiteLabelReadiness (D30)', () => {
  it('lists what each dark flag still needs', async () => {
    flagService.isFlagLive = async (k) => k === 'whiteLabel';
    process.env.CLOUDFLARE_API_TOKEN = 't'; process.env.CLOUDFLARE_ZONE_ID = 'z';
    process.env.IMPERSONATION_ENABLED = 'true';
    const r = await svc.getWhiteLabelReadiness();
    assert.equal(r.flags.whiteLabel, true);
    assert.equal(r.flags.customDomains, false);
    assert.deepEqual(r.launch.customDomains.missing, ['CF_FALLBACK_ORIGIN']);
    assert.equal(r.launch.customDomains.ready, false);
    assert.ok(r.launch.saasMode.missing.includes('STRIPE_CONNECT_WEBHOOK_SECRET'));
    assert.ok(r.launch.saasMode.missing.includes('dataExport flag (launch it first)'));
    // Pricing launch S1: templates + display name need nothing new; verified
    // sender domains (their own row) wait for Brevo.
    assert.deepEqual(r.launch.whiteLabelEmail, { ready: true, missing: [] });
    assert.ok(r.launch.emailSenderDomains.missing.includes('BREVO_API_KEY'));
    assert.equal(r.impersonationEnabled, true);
    process.env.CF_FALLBACK_ORIGIN = 'edge.example.net';
    assert.equal((await svc.getWhiteLabelReadiness()).launch.customDomains.ready, true);
  });

  it('derives saasMode from the same readiness map the entry surfaces use (pricing launch S1)', async () => {
    flagService.isFlagLive = async (k) => ['whiteLabel', 'customDomains', 'dataExport', 'saasMode'].includes(k);
    Object.assign(process.env, {
      CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ZONE_ID: 'z', CF_FALLBACK_ORIGIN: 'edge.example.net',
      STRIPE_SECRET_KEY: 'sk_test_abc', STRIPE_WEBHOOK_SECRET: 'whsec_1', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_2',
    });
    const testKey = await svc.getWhiteLabelReadiness();
    assert.equal(testKey.launch.saasMode.ready, false, 'a test key never opens client billing');
    assert.ok(testKey.launch.saasMode.missing.some((m) => /live Stripe key/.test(m)));
    process.env.STRIPE_SECRET_KEY = 'rk_live_abc';
    const live = await svc.getWhiteLabelReadiness();
    assert.deepEqual(live.launch.saasMode, { ready: true, missing: [] });
    delete process.env.CF_FALLBACK_ORIGIN;
    const noDomains = await svc.getWhiteLabelReadiness();
    assert.ok(noDomains.launch.saasMode.missing.includes('customDomains open (live and set up)'));
  });
});

describe('tenant list (LIFE-17)', () => {
  function stubList({ domains = [], orgs = [{ _id: 'org1', name: 'Acme', ownerId: 'u1', isPersonal: true }] } = {}) {
    Organization.find = (f) => { real.lastFilter = f; return chain(orgs); };
    Organization.countDocuments = async () => orgs.length;
    User.find = () => chain([{ _id: 'u1', email: 'o@acme.test' }]);
    Subscription.find = () => chain([]);
    Domain.find = () => chain(domains);
    ClientSubscription.find = () => chain([]);
  }

  it('counts a suspended domain on its own, not as pending', async () => {
    stubList({ domains: [{ organizationId: 'org1', status: 'suspended' }, { organizationId: 'org1', status: 'pending_dns' }] });
    const r = await svc.getTenantList({});
    assert.deepEqual(r.tenants[0].domains, { total: 2, active: 0, failed: 0, pending: 1 });
    assert.equal(r.tenants[0].domainsSuspended, 1);
  });

  it('kind=agency filters to orgs with a live Agency-tier subscription', async () => {
    stubList();
    let distinctFilter;
    Subscription.distinct = async (field, f) => { distinctFilter = f; return ['org1']; };
    await svc.getTenantList({ kind: 'agency' });
    assert.deepEqual(real.lastFilter._id, { $in: ['org1'] });
    assert.deepEqual(distinctFilter.planId, { $regex: '^agency-' });
  });

  it('enrichTenants adds the effective entitlement and invited client counts', async () => {
    OrgMember.aggregate = async () => [{ _id: 'org1', n: 4 }];
    brandService.isWhiteLabelEntitled = async (id) => id === 'org1';
    const tenants = [{ id: 'org1' }, { id: 'org2' }];
    await svc.enrichTenants(tenants);
    assert.deepEqual(tenants, [
      { id: 'org1', clientMembers: 4, whiteLabelEntitled: true },
      { id: 'org2', clientMembers: 0, whiteLabelEntitled: false },
    ]);
  });
});

describe('health board offboarding card (LIFE-17)', () => {
  it('leaves purged orgs out, sorts newest wind-down first, counts purged separately', async () => {
    const spy = {};
    const filters = [];
    Domain.find = () => chain([]); Domain.countDocuments = async () => 0;
    BrandConfig.find = () => chain([]); BrandConfig.countDocuments = async () => 0;
    ClientSubscription.find = () => chain([]); ClientSubscription.countDocuments = async () => 0;
    Subscription.find = () => chain([]); Subscription.countDocuments = async () => 0;
    Organization.find = (f, proj, opts) => { filters.push(f); if (opts && opts.sort) spy.sort = opts.sort; return chain([], spy); };
    Organization.countDocuments = async (f) => (f.purgedAt && f.purgedAt.$ne === null ? 12 : 1);
    const b = await svc.getHealthBoard();
    assert.equal(filters[0].purgedAt, null);
    assert.deepEqual(spy.sort, { windDownStartedAt: -1 });
    assert.equal(b.agenciesPurged.count, 12);
    assert.equal(b.agenciesOffboarding.count, 1);
  });
});

describe('health board: domains stuck in removal (BE-DOM)', () => {
  it('lists the removing rows with an exact count, apart from failed domains', async () => {
    const seen = [];
    Domain.find = (f) => { seen.push(f); return chain(f.status === 'removing' ? [{ hostname: 'old.acme.test', status: 'removing' }] : []); };
    Domain.countDocuments = async (f) => (f.status === 'removing' ? 3 : 0);
    BrandConfig.find = () => chain([]); BrandConfig.countDocuments = async () => 0;
    ClientSubscription.find = () => chain([]); ClientSubscription.countDocuments = async () => 0;
    Subscription.find = () => chain([]); Subscription.countDocuments = async () => 0;
    Organization.find = () => chain([]); Organization.countDocuments = async () => 0;
    const b = await svc.getHealthBoard();
    assert.equal(b.domainsPendingRemoval.count, 3);
    assert.deepEqual(b.domainsPendingRemoval.items.map((d) => d.hostname), ['old.acme.test']);
    assert.equal(b.failedDomains.count, 0);
    assert.ok(seen.some((f) => f.status === 'removing'));
  });
});
