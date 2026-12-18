/**
 * Pricing launch S1: featureReadiness (env + dependency readiness per launch
 * flag) and the entry surfaces that read it: requireFeature, the flag listing,
 * the public tenant checkout and Stripe Connect onboarding. flagService's
 * isFlagLive (runtime continuity) must NOT read it.
 * Stubs only: no database, no network.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const featureReadiness = require('../src/services/featureReadiness');
const { FLAGS } = require('../src/scripts/configFeatureFlags');

const FULL_ENV = Object.freeze({
  NODE_ENV: 'production',
  CLOUDFLARE_API_TOKEN: 'cf-token',
  CLOUDFLARE_ZONE_ID: 'zone',
  CF_FALLBACK_ORIGIN: 'edge.example.net',
  STRIPE_SECRET_KEY: 'sk_live_abc',
  STRIPE_WEBHOOK_SECRET: 'whsec_platform',
  STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect',
});
const ALL_LIVE = async () => true;
const liveExcept = (...off) => async (k) => !off.includes(k);
const without = (...names) => Object.fromEntries(Object.entries(FULL_ENV).filter(([k]) => !names.includes(k)));

describe('flag config (S1 flips)', () => {
  const flag = (k) => FLAGS.find((f) => f.key === k);
  it('customDomains, whiteLabelEmail, saasMode and dataExport are implemented; dataErasure stays dark', () => {
    for (const k of ['customDomains', 'whiteLabelEmail', 'saasMode', 'dataExport']) {
      assert.equal(flag(k).implemented, true, k);
      assert.equal(flag(k).enabled, true, k);
    }
    assert.equal(flag('dataErasure').implemented, false);
  });

  it('every readiness key is a real flag and the dependency graph is acyclic', () => {
    const keys = new Set(FLAGS.map((f) => f.key));
    for (const [k, req] of Object.entries(featureReadiness.REQUIREMENTS)) {
      assert.ok(keys.has(k), `${k} is a flag`);
      for (const d of [...(req.flags || []), ...(req.features || [])]) assert.ok(keys.has(d.key), `${k} -> ${d.key} is a flag`);
    }
    const visit = (k, stack) => {
      assert.ok(!stack.includes(k), `cycle: ${[...stack, k].join(' -> ')}`);
      for (const d of featureReadiness.REQUIREMENTS[k]?.features || []) visit(d.key, [...stack, k]);
    };
    for (const k of Object.keys(featureReadiness.REQUIREMENTS)) visit(k, []);
  });

  it('flagService.isFlagLive never reads readiness (runtime continuity)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'flagService.js'), 'utf8');
    assert.doesNotMatch(src, /featureReadiness/);
  });
});

describe('readiness matrix', () => {
  const ready = (key, env, isFlagLive = ALL_LIVE) => featureReadiness.readiness(key, { env, isFlagLive });

  it('customDomains needs Cloudflare token + zone, CF_FALLBACK_ORIGIN and the whiteLabel flag', async () => {
    assert.deepEqual(await ready('customDomains', FULL_ENV), { ready: true, missing: [] });
    assert.deepEqual((await ready('customDomains', without('CLOUDFLARE_ZONE_ID'))).missing, ['CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID']);
    assert.deepEqual((await ready('customDomains', without('CF_FALLBACK_ORIGIN'))).missing, ['CF_FALLBACK_ORIGIN']);
    assert.deepEqual((await ready('customDomains', { ...FULL_ENV, CF_FALLBACK_ORIGIN: '   ' })).missing, ['CF_FALLBACK_ORIGIN'], 'blank counts as unset');
    assert.deepEqual((await ready('customDomains', FULL_ENV, liveExcept('whiteLabel'))).missing, ['whiteLabel flag']);
    assert.equal((await ready('customDomains', {})).missing.length, 2);
    assert.equal((await ready('customDomains', {}, liveExcept('whiteLabel'))).missing.length, 3);
  });

  it('whiteLabelEmail and dataExport need nothing (sender domains keep their own Brevo 503)', async () => {
    for (const k of ['whiteLabelEmail', 'dataExport']) {
      assert.deepEqual(await ready(k, {}), { ready: true, missing: [] }, k);
      assert.equal(featureReadiness.hasRequirements(k), false, k);
    }
  });

  it('saasMode needs a LIVE Stripe key, both webhook secrets, customDomains open and dataExport live', async () => {
    assert.deepEqual(await ready('saasMode', FULL_ENV), { ready: true, missing: [] });
    assert.deepEqual(await ready('saasMode', { ...FULL_ENV, STRIPE_SECRET_KEY: 'rk_live_restricted' }), { ready: true, missing: [] }, 'restricted live key');
    const testKey = await ready('saasMode', { ...FULL_ENV, STRIPE_SECRET_KEY: 'sk_test_abc' });
    assert.deepEqual(testKey.missing, [featureReadiness.STRIPE_LIVE_LABEL], 'test key: production stays shut');
    assert.deepEqual((await ready('saasMode', without('STRIPE_CONNECT_WEBHOOK_SECRET'))).missing, ['STRIPE_CONNECT_WEBHOOK_SECRET']);
    assert.deepEqual((await ready('saasMode', without('STRIPE_WEBHOOK_SECRET'))).missing, ['STRIPE_WEBHOOK_SECRET']);
    assert.deepEqual((await ready('saasMode', without('STRIPE_SECRET_KEY'))).missing, ['STRIPE_SECRET_KEY'], 'no key: no extra live-key line');
    assert.deepEqual((await ready('saasMode', FULL_ENV, liveExcept('dataExport'))).missing, ['dataExport flag (launch it first)']);
    // customDomains must be OPEN: live and ready.
    assert.deepEqual((await ready('saasMode', FULL_ENV, liveExcept('customDomains'))).missing, ['customDomains open (live and set up)']);
    assert.deepEqual((await ready('saasMode', without('CF_FALLBACK_ORIGIN'))).missing, ['customDomains open (live and set up)']);
    assert.deepEqual((await ready('saasMode', FULL_ENV, liveExcept('whiteLabel'))).missing, ['customDomains open (live and set up)'], 'transitive');
  });

  it('a test Stripe key opens saasMode only outside production with SAAS_ALLOW_TEST_STRIPE=true', async () => {
    const base = { ...FULL_ENV, STRIPE_SECRET_KEY: 'sk_test_abc' };
    assert.equal((await ready('saasMode', { ...base, NODE_ENV: 'development' })).ready, false, 'needs the explicit override');
    assert.equal((await ready('saasMode', { ...base, NODE_ENV: 'development', SAAS_ALLOW_TEST_STRIPE: 'true' })).ready, true);
    assert.equal((await ready('saasMode', { ...base, NODE_ENV: 'production', SAAS_ALLOW_TEST_STRIPE: 'true' })).ready, false, 'never in production');
  });

  it('a flag lookup error fails closed', async () => {
    const r = await ready('customDomains', FULL_ENV, async () => { throw new Error('mongo down'); });
    assert.deepEqual(r, { ready: false, missing: ['whiteLabel flag'] });
  });

  it('isOpen = the flag itself live AND ready', async () => {
    const open = (key, env, live = ALL_LIVE) => featureReadiness.isOpen(key, { env, isFlagLive: live });
    assert.equal(await open('customDomains', FULL_ENV), true);
    assert.equal(await open('customDomains', FULL_ENV, liveExcept('customDomains')), false);
    assert.equal(await open('customDomains', without('CF_FALLBACK_ORIGIN')), false);
    assert.equal(await open('whiteLabelEmail', {}), true);
    assert.equal(await open('dataErasure', FULL_ENV, liveExcept('dataErasure')), false);
  });

  it('unknown keys have no requirements', async () => {
    assert.equal(featureReadiness.hasRequirements('aiChat'), false);
    assert.deepEqual(featureReadiness.envMissing('aiChat', {}), []);
    assert.equal(featureReadiness.hasRequirements('saasMode'), true);
    assert.equal(featureReadiness.hasRequirements('customDomains'), true);
  });
});

/* ── Entry surfaces ─────────────────────────────────────────────────────── */

const FeatureFlag = require('../src/models/FeatureFlag');
const flagService = require('../src/services/flagService');
const permissions = require('../src/middleware/permissions');

const realReadiness = featureReadiness.readiness;
const realFindOne = FeatureFlag.findOne;
const realFind = FeatureFlag.find;
const realIsFlagLive = flagService.isFlagLive;

function mockRes() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe('requireFeature (route entry surface)', () => {
  let flagDoc;
  let readinessAnswer;
  beforeEach(() => {
    permissions.clearPermissionCache();
    FeatureFlag.findOne = () => ({ lean: async () => flagDoc });
    featureReadiness.readiness = async () => readinessAnswer;
  });
  afterEach(() => {
    FeatureFlag.findOne = realFindOne;
    featureReadiness.readiness = realReadiness;
    permissions.clearPermissionCache();
  });

  async function run(key) {
    const res = mockRes();
    let nexted = false;
    await permissions.requireFeature(key)({ user: { userId: 'u1' } }, res, () => { nexted = true; });
    return { res, nexted };
  }

  it('404 FEATURE_NOT_READY when built but the setup is missing', async () => {
    flagDoc = { key: 'customDomains', enabled: true, implemented: true, conditions: {} };
    readinessAnswer = { ready: false, missing: ['CF_FALLBACK_ORIGIN'] };
    const { res, nexted } = await run('customDomains');
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { error: 'Feature not set up yet', code: 'FEATURE_NOT_READY' });
    assert.doesNotMatch(JSON.stringify(res.body), /CF_FALLBACK_ORIGIN/, 'env names never reach users');
  });

  it('passes once ready', async () => {
    flagDoc = { key: 'customDomains', enabled: true, implemented: true, conditions: {} };
    readinessAnswer = { ready: true, missing: [] };
    assert.equal((await run('customDomains')).nexted, true);
  });

  it('keeps "coming soon" for a dark flag (readiness is not even asked)', async () => {
    flagDoc = { key: 'dataErasure', enabled: true, implemented: false, conditions: {} };
    featureReadiness.readiness = async () => { throw new Error('must not be called'); };
    const { res } = await run('dataErasure');
    assert.deepEqual([res.statusCode, res.body.error], [404, 'Feature coming soon']);
  });

  it('a flag with no requirements never asks readiness', async () => {
    flagDoc = { key: 'whiteLabelEmail', enabled: true, implemented: true, conditions: {} };
    featureReadiness.readiness = async () => { throw new Error('must not be called'); };
    assert.equal((await run('whiteLabelEmail')).nexted, true);
  });
});

/* Review fix M1: readiness blocks only new entry. Routes that manage what an
 * org already has keep working when the setup drops out after launch. */
describe("requireFeature { readiness: 'manage' } (keep managing what exists)", () => {
  const realHasExisting = featureReadiness.hasExistingSetup;
  const OrgModel = require('../src/models/Organization');
  const OrgMemberModel = require('../src/models/OrgMember');
  const realOrgFind = OrgModel.findById;
  const realMembership = OrgMemberModel.findMembershipByOrg;
  const ORG1 = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  let flagDoc;
  let readinessAnswer;
  let existing;
  let asked;
  let orgOwner;
  let member;
  beforeEach(() => {
    permissions.clearPermissionCache();
    FeatureFlag.findOne = () => ({ lean: async () => flagDoc });
    featureReadiness.readiness = async () => readinessAnswer;
    asked = [];
    featureReadiness.hasExistingSetup = async (key, orgId) => { asked.push([key, orgId]); return existing; };
    orgOwner = 'u1';
    member = null;
    OrgModel.findById = () => ({ select: () => ({ lean: async () => ({ _id: ORG1, ownerId: orgOwner }) }) });
    OrgMemberModel.findMembershipByOrg = () => ({ select: () => ({ lean: async () => member }) });
  });
  afterEach(() => {
    FeatureFlag.findOne = realFindOne;
    featureReadiness.readiness = realReadiness;
    featureReadiness.hasExistingSetup = realHasExisting;
    OrgModel.findById = realOrgFind;
    OrgMemberModel.findMembershipByOrg = realMembership;
    permissions.clearPermissionCache();
  });

  async function run(key, opts, userId = 'u1') {
    const res = mockRes();
    let nexted = false;
    await permissions.requireFeature(key, opts)({ user: { userId }, params: { orgId: ORG1 } }, res, () => { nexted = true; });
    return { res, nexted };
  }

  it('security review: a caller outside the org gets FEATURE_NOT_READY and no setup lookup (no existence check)', async () => {
    flagDoc = { key: 'customDomains', enabled: true, implemented: true, conditions: {} };
    readinessAnswer = { ready: false, missing: ['x'] };
    existing = true;
    orgOwner = 'someone-else';
    const { res, nexted } = await run('customDomains', { readiness: 'manage' }, 'stranger');
    assert.equal(nexted, false);
    assert.deepEqual([res.statusCode, res.body.code], [404, 'FEATURE_NOT_READY']);
    assert.deepEqual(asked, [], 'the org\'s setup is never looked up');
    // An active member of the org keeps managing.
    member = { _id: 'm1' };
    assert.equal((await run('customDomains', { readiness: 'manage' }, 'member-user')).nexted, true);
  });

  it('not ready + the org has domains or billed clients: manage routes pass', async () => {
    for (const key of ['customDomains', 'saasMode']) {
      flagDoc = { key, enabled: true, implemented: true, conditions: {} };
      readinessAnswer = { ready: false, missing: ['x'] };
      existing = true;
      assert.equal((await run(key, { readiness: 'manage' })).nexted, true, key);
    }
    assert.deepEqual(asked, [['customDomains', ORG1], ['saasMode', ORG1]]);
  });

  it('not ready + nothing set up: manage routes still answer FEATURE_NOT_READY ("not set up yet")', async () => {
    flagDoc = { key: 'saasMode', enabled: true, implemented: true, conditions: {} };
    readinessAnswer = { ready: false, missing: ['x'] };
    existing = false;
    const { res, nexted } = await run('saasMode', { readiness: 'manage' });
    assert.equal(nexted, false);
    assert.deepEqual([res.statusCode, res.body.code], [404, 'FEATURE_NOT_READY']);
  });

  it('entry routes (the default) never ask: not ready means 404 even with live assets', async () => {
    flagDoc = { key: 'saasMode', enabled: true, implemented: true, conditions: {} };
    readinessAnswer = { ready: false, missing: ['x'] };
    existing = true;
    const { res } = await run('saasMode');
    assert.equal(res.statusCode, 404);
    assert.deepEqual(asked, []);
  });

  it('ready: manage routes pass without the extra lookup; a dark flag stays "coming soon"', async () => {
    flagDoc = { key: 'customDomains', enabled: true, implemented: true, conditions: {} };
    readinessAnswer = { ready: true, missing: [] };
    existing = false;
    assert.equal((await run('customDomains', { readiness: 'manage' })).nexted, true);
    assert.deepEqual(asked, []);
    flagDoc = { key: 'customDomains', enabled: true, implemented: false, conditions: {} };
    existing = true;
    permissions.clearPermissionCache();
    const { res } = await run('customDomains', { readiness: 'manage' });
    assert.deepEqual([res.statusCode, res.body.error], [404, 'Feature coming soon']);
  });

  it('an unknown mode is a programming error', () => {
    assert.throws(() => permissions.requireFeature('saasMode', { readiness: 'maybe' }), /unknown readiness mode/);
  });

  it('orgRoutes: creating needs readiness; reading and winding down are manage routes', () => {
    const router = require('../src/routes/orgRoutes');
    const gates = {};
    for (const layer of router.stack) {
      if (!layer.route) continue;
      const method = Object.keys(layer.route.methods)[0].toUpperCase();
      const gate = layer.route.stack.map((l) => l.handle).find((h) => h.featureKey);
      if (gate && (gate.featureKey === 'customDomains' || gate.featureKey === 'saasMode')) {
        gates[`${method} ${layer.route.path}`] = `${gate.featureKey}:${gate.readinessMode}`;
      }
    }
    const P = '/organizations/:orgId';
    assert.deepEqual(gates, {
      [`GET ${P}/domains`]: 'customDomains:manage',
      [`POST ${P}/domains`]: 'customDomains:entry',
      [`POST ${P}/domains/:domainId/verify`]: 'customDomains:entry',
      [`PUT ${P}/domains/:domainId/primary`]: 'customDomains:entry',
      [`DELETE ${P}/domains/:domainId`]: 'customDomains:manage',
      [`POST ${P}/connect/onboard`]: 'saasMode:entry',
      [`GET ${P}/connect/status`]: 'saasMode:manage',
      [`POST ${P}/connect/disconnect`]: 'saasMode:manage',
      [`GET ${P}/agency-plans`]: 'saasMode:manage',
      [`POST ${P}/agency-plans`]: 'saasMode:entry',
      [`PUT ${P}/agency-plans/:planId`]: 'saasMode:entry',
      [`DELETE ${P}/agency-plans/:planId`]: 'saasMode:manage',
      [`GET ${P}/console/roster`]: 'saasMode:manage',
      [`GET ${P}/console/overview`]: 'saasMode:manage',
      [`POST ${P}/console/clients/:workspaceId/detach`]: 'saasMode:manage',
    });
  });
});

describe('hasExistingSetup (what an org must keep managing)', () => {
  const Domain = require('../src/models/Domain');
  const Organization = require('../src/models/Organization');
  const AgencyPlan = require('../src/models/AgencyPlan');
  const ClientSubscription = require('../src/models/ClientSubscription');
  const Workspace = require('../src/models/Workspace');
  const MODELS = { Domain, Organization, AgencyPlan, ClientSubscription, Workspace };
  const real = Object.fromEntries(Object.entries(MODELS).map(([n, m]) => [n, m.findOne]));
  const ORG = '64b000000000000000000001';
  let hits;
  let queries;
  beforeEach(() => {
    hits = {};
    queries = [];
    for (const [n, m] of Object.entries(MODELS)) {
      m.findOne = (q) => {
        queries.push([n, q]);
        return { select: () => ({ lean: async () => (hits[n] ? { _id: 'x' } : null) }) };
      };
    }
  });
  afterEach(() => {
    for (const [n, m] of Object.entries(MODELS)) m.findOne = real[n];
  });

  it('customDomains: any domain row of the org', async () => {
    assert.equal(await featureReadiness.hasExistingSetup('customDomains', ORG), false);
    hits.Domain = true;
    assert.equal(await featureReadiness.hasExistingSetup('customDomains', ORG), true);
    assert.deepEqual(queries[0], ['Domain', { organizationId: ORG }]);
  });

  it('saasMode: a Connect account, a plan, a client subscription or a client workspace', async () => {
    assert.equal(await featureReadiness.hasExistingSetup('saasMode', ORG), false);
    assert.deepEqual(queries.map(([n]) => n), ['Organization', 'AgencyPlan', 'ClientSubscription', 'Workspace']);
    for (const n of ['Organization', 'AgencyPlan', 'ClientSubscription', 'Workspace']) {
      hits = { [n]: true };
      assert.equal(await featureReadiness.hasExistingSetup('saasMode', ORG), true, n);
    }
  });

  it('other keys, a bad org id and a lookup error: false', async () => {
    hits.Domain = true;
    assert.equal(await featureReadiness.hasExistingSetup('whiteLabelEmail', ORG), false);
    assert.equal(await featureReadiness.hasExistingSetup('customDomains', 'not-an-id'), false);
    assert.equal(await featureReadiness.hasExistingSetup('customDomains', undefined), false);
    Domain.findOne = () => { throw new Error('mongo down'); };
    assert.equal(await featureReadiness.hasExistingSetup('customDomains', ORG), false);
  });
});

describe('GET /api/org/feature-flags (listing entry surface)', () => {
  const orgMemberController = require('../src/controllers/orgMemberController');
  afterEach(() => {
    FeatureFlag.find = realFind;
    featureReadiness.readiness = realReadiness;
  });

  it('implemented = built AND ready; setupPending marks built-but-waiting; no env names', async () => {
    const docs = [
      { key: 'customDomains', displayName: 'Custom Domains', implemented: true, conditions: {} },
      { key: 'saasMode', displayName: 'SaaS Mode', implemented: true, conditions: {} },
      { key: 'whiteLabelEmail', displayName: 'White-label Email', implemented: true, conditions: {} },
      { key: 'dataErasure', displayName: 'Data Erasure', implemented: false, conditions: {} },
      { key: 'aiChat', displayName: 'AI Chat', implemented: true, conditions: {} },
    ];
    FeatureFlag.find = () => ({ select: () => ({ lean: async () => docs }) });
    const asked = [];
    featureReadiness.readiness = async (k) => {
      asked.push(k);
      return k === 'customDomains' ? { ready: true, missing: [] } : { ready: false, missing: ['STRIPE_SECRET_KEY'] };
    };
    const res = mockRes();
    await orgMemberController.listFeatureFlags({}, res);
    const by = Object.fromEntries(res.body.flags.map((f) => [f.key, f]));
    assert.deepEqual([by.customDomains.implemented, by.customDomains.ready, by.customDomains.setupPending], [true, true, false]);
    assert.deepEqual([by.saasMode.implemented, by.saasMode.ready, by.saasMode.setupPending], [false, false, true]);
    assert.deepEqual([by.whiteLabelEmail.implemented, by.whiteLabelEmail.setupPending], [true, false]);
    assert.deepEqual([by.dataErasure.implemented, by.dataErasure.setupPending], [false, false], 'dark stays dark, not pending');
    assert.deepEqual([by.aiChat.implemented, by.aiChat.ready], [true, true]);
    assert.deepEqual(asked.sort(), ['customDomains', 'saasMode'], 'only built flags with requirements are checked');
    assert.doesNotMatch(JSON.stringify(res.body), /STRIPE_SECRET_KEY/);
  });

  it('a readiness error fails closed to setupPending', async () => {
    const orgMemberControllerShape = require('../src/controllers/orgMemberController').shapeFeatureFlags;
    const out = await orgMemberControllerShape([{ key: 'saasMode', implemented: true }], {
      readinessFn: async () => { throw new Error('boom'); },
    });
    assert.deepEqual(out, [{ key: 'saasMode', implemented: false, ready: false, setupPending: true }]);
  });
});

describe('public tenant checkout (entry surface)', () => {
  const clientCheckout = require('../src/controllers/clientCheckoutController');
  const domainService = require('../src/services/domainService');
  const brandService = require('../src/services/brandService');
  const Organization = require('../src/models/Organization');
  const real = {
    host: domainService.resolveOrgByHost, ent: brandService.isSaasModeEntitled, org: Organization.findById,
  };
  beforeEach(() => {
    domainService.resolveOrgByHost = async () => 'org1';
    brandService.isSaasModeEntitled = async () => true;
    flagService.isFlagLive = async () => true;
    Organization.findById = () => ({ lean: async () => ({ _id: 'org1', lifecycleStatus: 'active' }) });
  });
  afterEach(() => {
    domainService.resolveOrgByHost = real.host;
    brandService.isSaasModeEntitled = real.ent;
    Organization.findById = real.org;
    flagService.isFlagLive = realIsFlagLive;
    featureReadiness.readiness = realReadiness;
  });

  it('resolves the org only when saasMode is set up', async () => {
    const req = { headers: { 'x-tenant-host': 'app.acme.com' } };
    featureReadiness.readiness = async (k) => ({ ready: k !== 'saasMode', missing: [] });
    assert.equal(await clientCheckout.resolveGatedOrg(req), null, 'flag live + entitled but not set up: 404');
    featureReadiness.readiness = async () => ({ ready: true, missing: [] });
    assert.equal(await clientCheckout.resolveGatedOrg(req), 'org1');
  });

  it('getCheckoutContext answers the same 404 as dark (no leak)', async () => {
    featureReadiness.readiness = async () => ({ ready: false, missing: ['a live Stripe key'] });
    const res = mockRes();
    await clientCheckout.getCheckoutContext({ headers: { 'x-tenant-host': 'app.acme.com' } }, res);
    assert.deepEqual([res.statusCode, res.body], [404, { error: 'Not found' }]);
  });
});

describe('Stripe Connect onboarding (entry surface)', () => {
  const connectController = require('../src/controllers/connectController');
  const orgMemberController = require('../src/controllers/orgMemberController');
  const brandService = require('../src/services/brandService');
  const stripeService = require('../src/services/stripeService');
  const real = {
    resolve: orgMemberController.resolveOrgWithAccess, ent: brandService.isSaasModeEntitled, conf: stripeService.isConfigured,
    create: stripeService.stripe.accounts.create,
  };
  let created;
  beforeEach(() => {
    created = 0;
    orgMemberController.resolveOrgWithAccess = async () => ({ org: { _id: 'org1', ownerId: 'u1' }, callerRole: 'owner', accessScope: 'all' });
    brandService.isSaasModeEntitled = async () => true;
    stripeService.isConfigured = () => true;
    stripeService.stripe.accounts.create = async () => { created += 1; return { id: 'acct_x' }; };
  });
  afterEach(() => {
    orgMemberController.resolveOrgWithAccess = real.resolve;
    brandService.isSaasModeEntitled = real.ent;
    stripeService.isConfigured = real.conf;
    stripeService.stripe.accounts.create = real.create;
    featureReadiness.readiness = realReadiness;
  });

  it('refuses before creating any Stripe account while client billing is not set up', async () => {
    featureReadiness.readiness = async () => ({ ready: false, missing: [featureReadiness.STRIPE_LIVE_LABEL] });
    const res = mockRes();
    await connectController.startConnectOnboarding({ user: { userId: 'u1', email: 'o@acme.test' }, params: { orgId: 'org1' } }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'FEATURE_NOT_READY');
    assert.equal(created, 0, 'no connected account minted');
  });
});
