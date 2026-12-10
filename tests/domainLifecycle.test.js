/**
 * White-label production pass, lane BE-DOM: tenant domain lifecycle.
 *
 *   C3   resolveTenantFromRequest / removeAllForOrg / recheckDomains
 *   D5   entitlement on resolve, base URL and verify
 *   D23  3-strike demotion, transient DNS errors, recovery, owner emails
 *   D24  subdomains only, normalization, pending claims, purge, neutral
 *        TXT name (legacy accepted), flattened setups, claim displacement
 *   DOM-7 Cloudflare adopt-duplicate, delete retries, validation restarts
 *
 * In-process stubs only (no DB, no DNS, no Cloudflare, no email).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Domain = require('../src/models/Domain');
const FeatureFlag = require('../src/models/FeatureFlag');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');
const emailService = require('../src/utils/emailService');
const cloudflareService = require('../src/services/cloudflareService');
const orgMemberController = require('../src/controllers/orgMemberController');
const domainService = require('../src/services/domainService');

const { ObjectId } = mongoose.Types;

const ORIGINALS = {
  Domain: {
    findOne: Domain.findOne,
    find: Domain.find,
    findById: Domain.findById,
    findOneAndUpdate: Domain.findOneAndUpdate,
    updateOne: Domain.updateOne,
    updateMany: Domain.updateMany,
    deleteOne: Domain.deleteOne,
    deleteMany: Domain.deleteMany,
    countDocuments: Domain.countDocuments,
    create: Domain.create,
    distinct: Domain.distinct,
  },
  flagFindOne: FeatureFlag.findOne,
  orgFindById: Organization.findById,
  orgFind: Organization.find,
  orgExists: Organization.exists,
  userFindById: User.findById,
  getBrandForOrg: brandService.getBrandForOrg,
  isWhiteLabelEntitled: brandService.isWhiteLabelEntitled,
  clearBrandCache: brandService.clearBrandCache,
  sendEmail: emailService.sendEmail,
  cf: { ...cloudflareService },
  resolveOrgWithAccess: orgMemberController.resolveOrgWithAccess,
  env: {
    APP_URL: process.env.APP_URL,
    FRONTEND_URL: process.env.FRONTEND_URL,
    CF_FALLBACK_ORIGIN: process.env.CF_FALLBACK_ORIGIN,
    PLATFORM_HOSTS: process.env.PLATFORM_HOSTS,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_ZONE_ID: process.env.CLOUDFLARE_ZONE_ID,
  },
};

const ORIGIN = 'wl.example-saas.net';
const ORIGIN_IPS = ['104.16.1.1', '104.16.1.2'];

let state;
let calls;

function dnsErr(code) {
  const e = new Error(`query ${code}`);
  e.code = code;
  return e;
}

/** A DNS resolver stub driven by a { name → answer | Error } map per record type. */
function resolverFrom(map) {
  const lookup = (type) => async (name) => {
    const answer = (map[type] || {})[name];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw dnsErr('ENODATA');
    return answer;
  };
  return {
    resolveTxt: lookup('txt'),
    resolveCname: lookup('cname'),
    resolve4: lookup('a'),
    resolve6: lookup('aaaa'),
  };
}

function makeDoc(overrides = {}) {
  const doc = {
    _id: new ObjectId(),
    hostname: 'app.acme-agency.com',
    organizationId: new ObjectId(),
    status: 'pending_dns',
    statusDetail: '',
    verificationToken: 't'.repeat(32),
    cloudflareId: '',
    isPrimary: true,
    lastCheckedAt: null,
    verifiedAt: null,
    consecutiveFailures: 0,
    lastFailureDay: '',
    failureReason: '',
    demotedAt: null,
    saves: 0,
    async save() {
      this.saves += 1;
      if (state.saveError) {
        const err = state.saveError;
        state.saveError = null;
        throw err;
      }
      return this;
    },
    ...overrides,
  };
  return doc;
}

function setCloudflare(on) {
  if (on) {
    process.env.CLOUDFLARE_API_TOKEN = 'tok';
    process.env.CLOUDFLARE_ZONE_ID = 'zone';
  } else {
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ZONE_ID;
  }
}

beforeEach(() => {
  domainService.clearDomainCache();
  flagService.clearFlagCache();
  state = {
    flag: { enabled: true, implemented: true },
    entitled: new Map(), // orgId string → bool (default true)
    brandConfig: { productName: 'Acme SEO', termsUrl: 'https://acme.test/t', privacyUrl: 'https://acme.test/p' },
    holders: [], // Domain.find result for the claim check
    saveError: null,
    activeDomain: null, // Domain.findOne for resolve
    updateOneResult: { modifiedCount: 1 },
    findOneAndUpdateResult: null,
    otherCfRef: null,
  };
  calls = {
    updateOne: [],
    findOneAndUpdate: [],
    deleteOne: [],
    deleteMany: [],
    emails: [],
    cf: [],
  };

  delete process.env.APP_URL;
  delete process.env.FRONTEND_URL;
  delete process.env.PLATFORM_HOSTS;
  process.env.CF_FALLBACK_ORIGIN = ORIGIN;
  setCloudflare(false);

  FeatureFlag.findOne = () => ({ select: () => ({ lean: async () => state.flag }) });
  brandService.isWhiteLabelEntitled = async (orgId) => state.entitled.get(String(orgId)) ?? true;
  brandService.getBrandForOrg = async () => ({
    config: state.brandConfig,
    brand: { productName: state.brandConfig?.productName || 'SupaRank' },
    entitled: true,
  });
  brandService.clearBrandCache = () => {};

  Domain.find = async (filter) => {
    if (filter && filter.hostname) return state.holders;
    return state.findList || [];
  };
  Domain.findOne = (filter) => ({
    select: () => ({
      lean: async () => {
        if (filter && filter.cloudflareId) return state.otherCfRef;
        if (filter && filter.status === 'active') return state.activeDomain;
        return state.existingForOrg || null;
      },
    }),
  });
  Domain.findOneAndUpdate = (filter, update) => {
    calls.findOneAndUpdate.push({ filter, update });
    return { lean: async () => state.findOneAndUpdateResult };
  };
  Domain.updateOne = async (filter, update) => {
    calls.updateOne.push({ filter, update });
    return state.updateOneResult;
  };
  Domain.deleteOne = async (filter) => {
    calls.deleteOne.push(filter);
    return { deletedCount: 1 };
  };
  Domain.deleteMany = async (filter) => {
    calls.deleteMany.push(filter);
    return { deletedCount: 2 };
  };
  // Orgs of suspended / pending rows (orphan sweep in recheckDomains).
  Domain.distinct = async () => state.idleOrgIds || [];

  Organization.findById = (id) => ({
    select: () => ({ lean: async () => ({ _id: id, ownerId: 'owner-1', name: 'Acme' }) }),
  });
  // Orgs that still exist: every requested id unless listed in state.deletedOrgs.
  state.deletedOrgs = new Set();
  Organization.find = (filter) => ({
    select: () => ({
      lean: async () =>
        (filter._id.$in || []).filter((id) => !state.deletedOrgs.has(String(id))).map((id) => ({ _id: id })),
    }),
  });
  Organization.exists = async (filter) => {
    if (state.orgExistsError) throw state.orgExistsError;
    return state.deletedOrgs.has(String(filter._id)) ? null : { _id: filter._id };
  };
  User.findById = () => ({ select: () => ({ lean: async () => ({ email: 'owner@acme.test' }) }) });
  emailService.sendEmail = async (opts) => {
    calls.emails.push(opts);
    return { ok: true };
  };

  domainService._setDnsResolver(resolverFrom({}));
});

afterEach(() => {
  Object.assign(Domain, ORIGINALS.Domain);
  FeatureFlag.findOne = ORIGINALS.flagFindOne;
  Organization.findById = ORIGINALS.orgFindById;
  Organization.find = ORIGINALS.orgFind;
  Organization.exists = ORIGINALS.orgExists;
  User.findById = ORIGINALS.userFindById;
  brandService.getBrandForOrg = ORIGINALS.getBrandForOrg;
  brandService.isWhiteLabelEntitled = ORIGINALS.isWhiteLabelEntitled;
  brandService.clearBrandCache = ORIGINALS.clearBrandCache;
  emailService.sendEmail = ORIGINALS.sendEmail;
  Object.assign(cloudflareService, ORIGINALS.cf);
  orgMemberController.resolveOrgWithAccess = ORIGINALS.resolveOrgWithAccess;
  domainService._setDnsResolver(null);
  domainService.clearDomainCache();
  flagService.clearFlagCache();
  for (const [key, value] of Object.entries(ORIGINALS.env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ─── D24 hostname input ──────────────────────────────────────────

describe('validateHostname (D24)', () => {
  it('refuses root domains with a clear message', () => {
    for (const apex of ['acme.com', 'acme.co.uk', 'acme.com.au', 'acme.co.th']) {
      const r = domainService.validateHostname(apex);
      assert.equal(r.ok, false, apex);
      assert.match(r.error, /subdomain/);
    }
    assert.equal(domainService.validateHostname('app.acme.co.uk').ok, true);
    assert.equal(domainService.validateHostname('portal.client.acme.com').ok, true);
  });

  it('converts an IDN to punycode and accepts punycode TLDs', () => {
    const r = domainService.validateHostname('App.Bücher.example');
    assert.equal(r.ok, true);
    assert.equal(r.hostname, 'app.xn--bcher-kva.example');
    assert.equal(domainService.validateHostname('app.acme.xn--p1ai').ok, true);
  });

  it('reserves platform subdomains and the fallback origin', () => {
    assert.equal(domainService.validateHostname('evil.suparank.ai').ok, false);
    assert.equal(domainService.validateHostname(ORIGIN).ok, false);
  });
});

describe('dnsInstructions (D24)', () => {
  it('uses the neutral TXT name, zone-relative hosts and the env CNAME target', () => {
    const ins = domainService.dnsInstructions({ hostname: 'app.acme.co.uk', verificationToken: 'abc' });
    assert.equal(ins.zone, 'acme.co.uk');
    assert.equal(ins.cname.host, 'app');
    assert.equal(ins.cname.target, ORIGIN);
    assert.equal(ins.txt.name, '_wl-verify.app.acme.co.uk');
    assert.equal(ins.txt.host, '_wl-verify.app');
    assert.equal(ins.txt.value, 'abc');
    // Rig finding: the legacy name is accepted on verify but never returned.
    assert.equal('legacyName' in ins.txt, false);
    assert.doesNotMatch(JSON.stringify(ins), /suparank/);
  });
});

describe('createDomain (D24)', () => {
  it('a pending claim of another org does not block: no global lookup, same-org duplicate is 409', async () => {
    let created = null;
    Domain.countDocuments = async () => 0;
    Domain.create = async (d) => {
      created = d;
      return { ...d, _id: new ObjectId() };
    };
    const doc = await domainService.createDomain(new ObjectId(), 'https://App.Acme-Agency.com/');
    assert.equal(created.hostname, 'app.acme-agency.com');
    assert.equal(doc.isPrimary, true);

    state.existingForOrg = { _id: new ObjectId(), status: 'pending_dns' };
    await assert.rejects(
      () => domainService.createDomain(new ObjectId(), 'app.acme-agency.com'),
      (err) => err.status === 409 && /already added/.test(err.message)
    );
  });

  it('caps domains per org', async () => {
    Domain.countDocuments = async () => domainService.MAX_DOMAINS_PER_ORG;
    await assert.rejects(
      () => domainService.createDomain(new ObjectId(), 'app.acme-agency.com'),
      (err) => err.status === 400
    );
  });
});

// ─── verifyDomain ────────────────────────────────────────────────

describe('verifyDomain', () => {
  const okDns = (doc, extra = {}) =>
    resolverFrom({
      txt: { [`_wl-verify.${doc.hostname}`]: [[doc.verificationToken]] },
      cname: { [doc.hostname]: [ORIGIN] },
      ...extra,
    });

  it('accepts the legacy _suparank-verify TXT name', async () => {
    const doc = makeDoc();
    Domain.findById = async () => doc;
    domainService._setDnsResolver(
      resolverFrom({
        txt: { [`_suparank-verify.${doc.hostname}`]: [[doc.verificationToken]] },
        cname: { [doc.hostname]: [ORIGIN] },
      })
    );
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_ssl');
    assert.equal(r.claimed, true);
    assert.ok(r.verifiedAt instanceof Date);
  });

  it('accepts a flattened or proxied record that resolves to the fallback origin addresses', async () => {
    const doc = makeDoc();
    Domain.findById = async () => doc;
    domainService._setDnsResolver(
      resolverFrom({
        txt: { [`_wl-verify.${doc.hostname}`]: [[doc.verificationToken]] },
        a: { [doc.hostname]: [ORIGIN_IPS[1]], [ORIGIN]: ORIGIN_IPS },
      })
    );
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_ssl');
  });

  it('rejects a flattened record pointing somewhere else and names the addresses', async () => {
    const doc = makeDoc();
    Domain.findById = async () => doc;
    domainService._setDnsResolver(
      resolverFrom({
        txt: { [`_wl-verify.${doc.hostname}`]: [[doc.verificationToken]] },
        a: { [doc.hostname]: ['203.0.113.9'], [ORIGIN]: ORIGIN_IPS },
      })
    );
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_dns');
    assert.match(r.statusDetail, /203\.0\.113\.9/);
    assert.doesNotMatch(r.statusDetail, /;|—/);
  });

  it('D5: an unentitled org cannot verify (no DNS lookups, status unchanged)', async () => {
    const doc = makeDoc();
    Domain.findById = async () => doc;
    state.entitled.set(String(doc.organizationId), false);
    domainService._setDnsResolver({
      resolveTxt: async () => { throw new Error('must not reach DNS'); },
      resolveCname: async () => { throw new Error('must not reach DNS'); },
    });
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_dns');
    assert.match(r.statusDetail, /Agency plan/);
  });

  it('never re-activates a suspended domain', async () => {
    const doc = makeDoc({ status: 'suspended' });
    Domain.findById = async () => doc;
    domainService._setDnsResolver(okDns(doc));
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'suspended');
  });

  it('D6: a missing productName blocks activation and fails a live domain', async () => {
    state.brandConfig = { productName: '', termsUrl: 'https://a.test/t', privacyUrl: 'https://a.test/p' };
    const doc = makeDoc({ status: 'active' });
    Domain.findById = async () => doc;
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'failed');
    assert.equal(r.failureReason, 'legal');
    assert.match(r.statusDetail, /product name/);
  });

  it('D6/D7: the gate is brandService.checkDomainActivation and its message is the status detail', async () => {
    const real = brandService.checkDomainActivation;
    const seen = [];
    brandService.checkDomainActivation = (config) => {
      seen.push(config);
      return { ok: false, missing: ['termsUrl'], message: 'Gate says no.' };
    };
    try {
      const doc = makeDoc({ status: 'active' });
      Domain.findById = async () => doc;
      const r = await domainService.verifyDomain(doc._id);
      assert.equal(seen.length, 1);
      assert.equal(seen[0], state.brandConfig);
      assert.equal(r.status, 'failed');
      assert.equal(r.statusDetail, 'Gate says no.');
    } finally {
      brandService.checkDomainActivation = real;
    }
  });

  it('D7: legal URLs on a platform host do not pass the gate', async () => {
    state.brandConfig = { productName: 'Acme', termsUrl: 'https://suparank.ai/terms', privacyUrl: 'https://acme.test/p' };
    const doc = makeDoc();
    Domain.findById = async () => doc;
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_dns');
    assert.match(r.statusDetail, /Branding settings/);
  });

  it('D6: relative or http legal URLs do not pass the gate', async () => {
    state.brandConfig = { productName: 'Acme', termsUrl: '/terms', privacyUrl: 'http://a.test/p' };
    const doc = makeDoc();
    Domain.findById = async () => doc;
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_dns');
    assert.match(r.statusDetail, /Terms of Service/);
  });

  it('a manual verify on a live domain with broken DNS does not demote it (D23)', async () => {
    const doc = makeDoc({ status: 'active' });
    Domain.findById = async () => doc;
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: ['elsewhere.example.com'] } }));
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'active');
    assert.match(r.statusDetail, /elsewhere\.example\.com/);
  });

  it('D24: displaces another org whose verification record is gone', async () => {
    const doc = makeDoc();
    const holder = makeDoc({ organizationId: new ObjectId(), status: 'active', verificationToken: 'old'.padEnd(32, 'x'), cloudflareId: 'cf-old' });
    state.holders = [holder];
    Domain.findById = async () => doc;
    domainService._setDnsResolver(okDns(doc));
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_ssl');
    assert.equal(holder.status, 'pending_dns');
    assert.equal(holder.claimed, false);
    assert.equal(holder.cloudflareId, '');
    assert.equal(holder.saves, 1);
    assert.equal(calls.emails.length, 1, 'the displaced owner is told');
    assert.match(calls.emails[0].subject, /another account/);
  });

  it('D24: does not displace another org whose record is still published', async () => {
    const doc = makeDoc();
    const holder = makeDoc({ organizationId: new ObjectId(), status: 'failed', verificationToken: 'old'.padEnd(32, 'x') });
    state.holders = [holder];
    Domain.findById = async () => doc;
    domainService._setDnsResolver(
      resolverFrom({
        txt: { [`_wl-verify.${doc.hostname}`]: [[doc.verificationToken], [holder.verificationToken]] },
        cname: { [doc.hostname]: [ORIGIN] },
      })
    );
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_dns');
    assert.match(r.statusDetail, /another organization/);
    assert.equal(holder.status, 'failed');
  });

  it('D24: a claim race lost at the unique index lands back in pending_dns', async () => {
    const doc = makeDoc();
    Domain.findById = async () => doc;
    domainService._setDnsResolver(okDns(doc));
    state.saveError = Object.assign(new Error('E11000'), { code: 11000 });
    const r = await domainService.verifyDomain(doc._id);
    assert.equal(r.status, 'pending_dns');
    assert.equal(r.claimed, false);
    assert.match(r.statusDetail, /another organization/);
  });

  describe('with Cloudflare configured (DOM-7)', () => {
    beforeEach(() => setCloudflare(true));

    it('adopts an existing Cloudflare hostname on a duplicate error', async () => {
      const doc = makeDoc();
      Domain.findById = async () => doc;
      domainService._setDnsResolver(okDns(doc));
      cloudflareService.createCustomHostname = async () => {
        throw Object.assign(new Error('Duplicate custom hostname found'), { duplicate: true });
      };
      cloudflareService.findCustomHostnameByName = async (h) => {
        calls.cf.push(['find', h]);
        return { id: 'cf-existing', status: 'active', sslStatus: 'active' };
      };
      const r = await domainService.verifyDomain(doc._id);
      assert.equal(r.cloudflareId, 'cf-existing');
      assert.equal(r.status, 'active');
    });

    it('will not adopt a hostname another Domain row references', async () => {
      const doc = makeDoc();
      Domain.findById = async () => doc;
      domainService._setDnsResolver(okDns(doc));
      state.otherCfRef = { _id: new ObjectId() };
      cloudflareService.createCustomHostname = async () => {
        throw Object.assign(new Error('Duplicate'), { duplicate: true });
      };
      cloudflareService.findCustomHostnameByName = async () => ({ id: 'cf-taken', status: 'active', sslStatus: 'active' });
      const r = await domainService.verifyDomain(doc._id);
      assert.equal(r.status, 'pending_ssl');
      assert.equal(r.cloudflareId, '');
      assert.match(r.statusDetail, /another domain record/);
    });

    it('activates only when both the hostname and the certificate are active', async () => {
      const doc = makeDoc();
      Domain.findById = async () => doc;
      domainService._setDnsResolver(okDns(doc));
      cloudflareService.createCustomHostname = async () => ({ id: 'cf-1', status: 'pending', sslStatus: 'active' });
      const r = await domainService.verifyDomain(doc._id);
      assert.equal(r.status, 'pending_ssl');
      assert.match(r.statusDetail, /Waiting for the SSL certificate/);
    });

    it('restarts a timed-out certificate validation and shows the Cloudflare errors', async () => {
      const doc = makeDoc({ status: 'pending_ssl', cloudflareId: 'cf-1' });
      Domain.findById = async () => doc;
      domainService._setDnsResolver(okDns(doc));
      cloudflareService.getCustomHostname = async () => ({
        id: 'cf-1', status: 'pending', sslStatus: 'validation_timed_out',
        validationErrors: ['CAA record prevents issuance'], verificationErrors: [],
      });
      cloudflareService.retryValidation = async (id) => {
        calls.cf.push(['retry', id]);
        return { id, status: 'pending', sslStatus: 'pending_validation', validationErrors: [], verificationErrors: [] };
      };
      const r = await domainService.verifyDomain(doc._id);
      assert.deepEqual(calls.cf, [['retry', 'cf-1']]);
      assert.equal(r.status, 'pending_ssl');
      assert.match(r.statusDetail, /started it again/);
    });
  });
});

// ─── D5 resolution + C3 ──────────────────────────────────────────

describe('resolution (D5, C3)', () => {
  it('an unentitled org does not resolve, and resolveBaseUrl falls back to the platform', async () => {
    const orgId = new ObjectId();
    state.activeDomain = { organizationId: orgId, hostname: 'app.acme-agency.com' };
    state.entitled.set(String(orgId), false);
    assert.equal(await domainService.resolveOrgByHost('app.acme-agency.com'), null);
    assert.equal(await domainService.resolveBaseUrl(orgId), 'https://suparank.ai');
  });

  it('resolveTenantFromRequest returns the hostname and a string orgId for a verified tenant', async () => {
    const orgId = new ObjectId();
    state.activeDomain = { organizationId: orgId };
    const tenant = await domainService.resolveTenantFromRequest({
      headers: { 'x-tenant-host': 'App.Acme-Agency.com:443, proxy.example.com', host: 'ignored.example.com' },
    });
    assert.deepEqual(tenant, { hostname: 'app.acme-agency.com', orgId: String(orgId) });
  });

  it('resolveTenantFromRequest ignores the Host header, platform hosts and junk without a DB read', async () => {
    Domain.findOne = () => {
      throw new Error('must not query');
    };
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { host: 'app.acme-agency.com' } }), null);
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.suparank.ai' } }), null);
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': '<script>' } }), null);
    assert.equal(await domainService.resolveTenantFromRequest(null), null);
  });

  it('resolveTenantFromRequest is null while customDomains is dark', async () => {
    state.flag = { enabled: true, implemented: false };
    state.activeDomain = { organizationId: new ObjectId() };
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.acme-agency.com' } }), null);
  });

  it('resolveTenantFromRequest is null for an unentitled org (D5)', async () => {
    const orgId = new ObjectId();
    state.activeDomain = { organizationId: orgId };
    state.entitled.set(String(orgId), false);
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.acme-agency.com' } }), null);
  });

  it('a domain whose org was deleted never resolves (ORG-4)', async () => {
    const orgId = new ObjectId();
    state.activeDomain = { organizationId: orgId };
    state.deletedOrgs.add(String(orgId));
    assert.equal(await domainService.resolveOrgByHost('app.acme-agency.com'), null);
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.acme-agency.com' } }), null);
  });

  it('an entitlement lookup error resolves to null and is not cached', async () => {
    const orgId = new ObjectId();
    state.activeDomain = { organizationId: orgId };
    brandService.isWhiteLabelEntitled = async () => {
      throw new Error('tier lookup down');
    };
    assert.equal(await domainService.resolveOrgByHost('app.acme-agency.com'), null);
    brandService.isWhiteLabelEntitled = async () => true;
    assert.equal(String(await domainService.resolveOrgByHost('app.acme-agency.com')), String(orgId));
  });

  it('D11b: strict mode throws TENANT_LOOKUP_FAILED on a database error, default mode stays null', async () => {
    Domain.findOne = () => ({
      select: () => ({
        lean: async () => {
          throw new Error('db down');
        },
      }),
    });
    const req = { headers: { 'x-tenant-host': 'app.acme-agency.com' } };
    assert.equal(await domainService.resolveTenantFromRequest(req), null);
    await assert.rejects(
      () => domainService.resolveTenantFromRequest(req, { strict: true }),
      (err) => {
        assert.equal(err.code, 'TENANT_LOOKUP_FAILED');
        assert.equal(err.status, 503);
        assert.ok(domainService.isTenantLookupError(err));
        return true;
      }
    );
  });

  it('D11b: strict mode throws on entitlement and org lookup errors too', async () => {
    const orgId = new ObjectId();
    state.activeDomain = { organizationId: orgId };
    const req = { headers: { 'x-tenant-host': 'app.acme-agency.com' } };
    brandService.isWhiteLabelEntitled = async () => {
      throw new Error('tier lookup down');
    };
    await assert.rejects(() => domainService.resolveTenantFromRequest(req, { strict: true }), { code: 'TENANT_LOOKUP_FAILED' });
    brandService.isWhiteLabelEntitled = async () => true;
    state.orgExistsError = new Error('org lookup down');
    await assert.rejects(() => domainService.resolveTenantFromRequest(req, { strict: true }), { code: 'TENANT_LOOKUP_FAILED' });
  });

  it('D11b: strict mode still answers null for no tenant, a platform host or no header, without a lookup', async () => {
    state.activeDomain = null;
    const strict = { strict: true };
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'unknown.acme-agency.com' } }, strict), null);
    Domain.findOne = () => {
      throw new Error('must not query');
    };
    assert.equal(await domainService.resolveTenantFromRequest({ headers: {} }, strict), null);
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.suparank.ai' } }, strict), null);
  });

  it('D11b: strict mode with customDomains dark is null (behavior unchanged with the flag off)', async () => {
    state.flag = { enabled: false, implemented: true };
    Domain.findOne = () => {
      throw new Error('must not query');
    };
    assert.equal(
      await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.acme-agency.com' } }, { strict: true }),
      null
    );
  });

  it('D11b: strict mode throws when the flag lookup itself fails', async () => {
    FeatureFlag.findOne = () => ({
      select: () => ({
        lean: async () => {
          throw new Error('flag store down');
        },
      }),
    });
    await assert.rejects(
      () => domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.acme-agency.com' } }, { strict: true }),
      { code: 'TENANT_LOOKUP_FAILED' }
    );
    assert.equal(await domainService.resolveTenantFromRequest({ headers: { 'x-tenant-host': 'app.acme-agency.com' } }), null);
  });
});

describe('removeAllForOrg (C3) and removeDomain (DOM-7)', () => {
  it('deletes rows whose Cloudflare hostname is gone and keeps failed ones as removing', async () => {
    setCloudflare(true);
    const ok = makeDoc({ cloudflareId: 'cf-ok' });
    const bad = makeDoc({ cloudflareId: 'cf-bad', hostname: 'b.acme-agency.com' });
    const none = makeDoc({ cloudflareId: '', hostname: 'c.acme-agency.com' });
    state.findList = [ok, bad, none];
    cloudflareService.deleteCustomHostname = async (id) => {
      if (id === 'cf-bad') throw new Error('Cloudflare API error: HTTP 502');
      return true;
    };
    const r = await domainService.removeAllForOrg(ok.organizationId);
    assert.equal(r.removed, 2);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].hostname, 'b.acme-agency.com');
    assert.deepEqual(calls.deleteOne.map((f) => String(f._id)), [String(ok._id), String(none._id)]);
    const removing = calls.updateOne.find((c) => String(c.filter._id) === String(bad._id));
    assert.equal(removing.update.$set.status, 'removing');
    assert.equal(removing.update.$set.claimed, true);
  });

  it('removeDomain marks the row removing when the Cloudflare delete fails', async () => {
    setCloudflare(true);
    cloudflareService.deleteCustomHostname = async () => {
      throw new Error('Cloudflare API error: HTTP 500');
    };
    const r = await domainService.removeDomain(makeDoc({ cloudflareId: 'cf-1' }));
    assert.deepEqual(r, { removed: false, removing: true });
    assert.equal(calls.deleteOne.length, 0);
  });
});

// ─── D23 daily re-check ──────────────────────────────────────────

describe('recheck of a live domain (D23)', () => {
  const NOW = new Date('2026-12-11T03:00:00Z');

  it('a transient DNS error is not a strike', async () => {
    const doc = makeDoc({ status: 'active' });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: dnsErr('ETIMEOUT') } }));
    const outcome = await domainService.refreshDomainStatus(doc, { now: NOW });
    assert.equal(outcome, 'transient');
    assert.equal(calls.findOneAndUpdate.length, 0);
    assert.ok(!calls.updateOne.some((c) => c.update.$set.status === 'failed'));
  });

  it('a SERVFAIL on the flattened fallback is not a strike either', async () => {
    const doc = makeDoc({ status: 'active' });
    domainService._setDnsResolver(
      resolverFrom({ cname: { [doc.hostname]: dnsErr('ENODATA') }, a: { [doc.hostname]: dnsErr('ESERVFAIL') }, aaaa: { [doc.hostname]: dnsErr('ESERVFAIL') } })
    );
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'transient');
  });

  it('a definitive failure counts one strike per UTC day and warns', async () => {
    const doc = makeDoc({ status: 'active' });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: ['other.example.com'] } }));
    state.findOneAndUpdateResult = { consecutiveFailures: 1 };
    const outcome = await domainService.refreshDomainStatus(doc, { now: NOW });
    assert.equal(outcome, 'warned');
    const { filter, update } = calls.findOneAndUpdate[0];
    assert.equal(filter.status, 'active');
    assert.deepEqual(filter.lastFailureDay, { $ne: '2026-12-11' });
    assert.deepEqual(update.$inc, { consecutiveFailures: 1 });
    assert.match(calls.updateOne[0].update.$set.statusDetail, /1 of 3/);
    assert.equal(calls.emails.length, 0);
  });

  it('a second instance on the same day does not count again', async () => {
    const doc = makeDoc({ status: 'active' });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: dnsErr('ENOTFOUND') } }));
    state.findOneAndUpdateResult = null;
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'already-counted');
  });

  it('the third strike demotes once and emails the owner', async () => {
    const doc = makeDoc({ status: 'active', consecutiveFailures: 2 });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: dnsErr('ENOTFOUND') } }));
    state.findOneAndUpdateResult = { consecutiveFailures: 3 };
    const outcome = await domainService.refreshDomainStatus(doc, { now: NOW });
    assert.equal(outcome, 'demoted');
    const demote = calls.updateOne.find((c) => c.update.$set.status === 'failed');
    assert.equal(demote.filter.status, 'active', 'compare-and-set on the status');
    assert.equal(demote.update.$set.failureReason, 'dns');
    assert.equal(calls.emails.length, 1);
    assert.equal(calls.emails[0].to, 'owner@acme.test');
    assert.match(calls.emails[0].subject, /stopped working/);
    assert.ok(calls.emails[0].orgId, 'sent through the org brand');
    assert.doesNotMatch(calls.emails[0].html, /—/);
  });

  it('no email when another instance already demoted it', async () => {
    const doc = makeDoc({ status: 'active', consecutiveFailures: 2 });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: dnsErr('ENOTFOUND') } }));
    state.findOneAndUpdateResult = { consecutiveFailures: 3 };
    state.updateOneResult = { modifiedCount: 0 };
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'already-demoted');
    assert.equal(calls.emails.length, 0);
  });

  it('a passing check resets the strike counter', async () => {
    const doc = makeDoc({ status: 'active', consecutiveFailures: 2, lastFailureDay: '2026-12-10' });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: [ORIGIN] } }));
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'ok');
    assert.equal(calls.updateOne[0].update.$set.consecutiveFailures, 0);
  });

  it('with Cloudflare, an active hostname and certificate is healthy without a DNS lookup', async () => {
    setCloudflare(true);
    const doc = makeDoc({ status: 'active', cloudflareId: 'cf-1' });
    domainService._setDnsResolver({ resolveCname: async () => { throw new Error('must not reach DNS'); } });
    cloudflareService.getCustomHostname = async () => ({ status: 'active', sslStatus: 'active' });
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'ok');
  });

  it('with Cloudflare, an API outage is not a strike', async () => {
    setCloudflare(true);
    const doc = makeDoc({ status: 'active', cloudflareId: 'cf-1' });
    cloudflareService.getCustomHostname = async () => {
      throw Object.assign(new Error('Cloudflare API unreachable'), { status: 0 });
    };
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'transient');
  });

  it('with Cloudflare, an expired certificate is a strike and validation restarts', async () => {
    setCloudflare(true);
    const doc = makeDoc({ status: 'active', cloudflareId: 'cf-1' });
    cloudflareService.getCustomHostname = async () => ({ status: 'active', sslStatus: 'expired' });
    cloudflareService.retryValidation = async (id) => { calls.cf.push(['retry', id]); return {}; };
    state.findOneAndUpdateResult = { consecutiveFailures: 1 };
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'warned');
    assert.deepEqual(calls.cf, [['retry', 'cf-1']]);
  });
});

describe('recheck of failed and pending domains (D23, DOM-7)', () => {
  const NOW = new Date('2026-12-11T03:00:00Z');

  it('a demoted domain whose DNS works again recovers and the owner is emailed', async () => {
    const doc = makeDoc({ status: 'failed', failureReason: 'dns', demotedAt: new Date('2026-12-01') });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: [ORIGIN] } }));
    const outcome = await domainService.refreshDomainStatus(doc, { now: NOW });
    assert.equal(outcome, 'recovered');
    const cas = calls.updateOne.at(-1);
    assert.equal(cas.filter.status, 'failed');
    assert.equal(cas.update.$set.status, 'active');
    assert.equal(cas.update.$set.consecutiveFailures, 0);
    assert.equal(calls.emails.length, 1);
    assert.match(calls.emails[0].subject, /works again/);
  });

  it('a recovered domain records recoveredAt, a branding-gate recovery does not', async () => {
    const doc = makeDoc({ status: 'failed', failureReason: 'dns', demotedAt: new Date('2026-12-01') });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: [ORIGIN] } }));
    await domainService.refreshDomainStatus(doc, { now: NOW });
    const set = calls.updateOne.at(-1).update.$set;
    assert.ok(set.recoveredAt instanceof Date);
    assert.equal(set.demotedAt, null);

    calls.updateOne.length = 0;
    const legal = makeDoc({ status: 'failed', failureReason: 'legal', hostname: 'b.acme-agency.com' });
    domainService._setDnsResolver(resolverFrom({ cname: { [legal.hostname]: [ORIGIN] } }));
    await domainService.refreshDomainStatus(legal, { now: NOW });
    assert.equal(calls.updateOne.at(-1).update.$set.recoveredAt, null);
  });

  it('a failed domain of an unentitled org is not recovered (D5)', async () => {
    const doc = makeDoc({ status: 'failed', failureReason: 'dns' });
    state.entitled.set(String(doc.organizationId), false);
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: [ORIGIN] } }));
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'skipped');
    assert.equal(calls.emails.length, 0);
  });

  it('a domain failed by the Branding gate stays failed until Branding is ready', async () => {
    state.brandConfig = { productName: 'Acme', termsUrl: '', privacyUrl: '' };
    const doc = makeDoc({ status: 'failed', failureReason: 'legal' });
    domainService._setDnsResolver(resolverFrom({ cname: { [doc.hostname]: [ORIGIN] } }));
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'failed');
    assert.ok(!calls.updateOne.some((c) => c.update.$set.status === 'active'));
  });

  it('pending_ssl with no Cloudflare id (failed create) is retried and adopts a duplicate', async () => {
    setCloudflare(true);
    const doc = makeDoc({ status: 'pending_ssl', cloudflareId: '' });
    cloudflareService.createCustomHostname = async () => {
      throw Object.assign(new Error('Duplicate'), { duplicate: true });
    };
    cloudflareService.findCustomHostnameByName = async () => ({ id: 'cf-adopt', status: 'active', sslStatus: 'active' });
    const outcome = await domainService.refreshDomainStatus(doc, { now: NOW });
    assert.equal(outcome, 'activated');
    assert.equal(doc.cloudflareId, 'cf-adopt');
    assert.equal(doc.status, 'active');
  });

  it('pending_ssl of an unentitled org is not promoted (D5)', async () => {
    setCloudflare(true);
    const doc = makeDoc({ status: 'pending_ssl', cloudflareId: 'cf-1' });
    state.entitled.set(String(doc.organizationId), false);
    cloudflareService.getCustomHostname = async () => ({ status: 'active', sslStatus: 'active' });
    assert.equal(await domainService.refreshDomainStatus(doc, { now: NOW }), 'skipped');
    assert.equal(doc.status, 'pending_ssl');
  });
});

describe('recheckDomains (C3 cron entry)', () => {
  it('purges stale unverified pending claims, retries removing rows and re-checks the rest', async () => {
    setCloudflare(true);
    const removing = makeDoc({ status: 'removing', cloudflareId: 'cf-r' });
    const active = makeDoc({ status: 'active', hostname: 'ok.acme-agency.com' });
    Domain.find = async (filter) => (filter.status === 'removing' ? [removing] : [active]);
    cloudflareService.deleteCustomHostname = async () => true;
    domainService._setDnsResolver(resolverFrom({ cname: { [active.hostname]: [ORIGIN] } }));

    const now = new Date('2026-12-11T03:00:00Z');
    const summary = await domainService.recheckDomains({ now });

    const purge = calls.deleteMany[0];
    assert.equal(purge.status, 'pending_dns');
    assert.equal(purge.verifiedAt, null);
    assert.equal(purge.createdAt.$lt.getTime(), now.getTime() - domainService.PENDING_CLAIM_TTL_MS);
    assert.equal(summary.purged, 2);
    assert.equal(summary.removed, 1);
    assert.deepEqual(calls.deleteOne[0], { _id: removing._id, status: 'removing' });
    assert.equal(summary.checked, 1);
  });

  it('removes the domains of a deleted org instead of re-checking them (ORG-4)', async () => {
    const orphan = makeDoc({ status: 'active', cloudflareId: '' });
    const live = makeDoc({ status: 'active', hostname: 'ok.acme-agency.com' });
    state.deletedOrgs.add(String(orphan.organizationId));
    Domain.find = async (filter) => {
      if (filter.status === 'removing') return [];
      if (filter.organizationId) return String(filter.organizationId) === String(orphan.organizationId) ? [orphan] : [];
      return [orphan, live];
    };
    domainService._setDnsResolver(resolverFrom({ cname: { [live.hostname]: [ORIGIN] } }));
    const summary = await domainService.recheckDomains({ now: new Date('2026-12-11T03:00:00Z') });
    assert.equal(summary.orphansRemoved, 1);
    assert.deepEqual(calls.deleteOne.map((f) => String(f._id)), [String(orphan._id)]);
    assert.equal(summary.checked, 1);
  });

  it('also removes suspended rows of a deleted org (they are not re-checked)', async () => {
    const suspended = makeDoc({ status: 'suspended', cloudflareId: '' });
    state.deletedOrgs.add(String(suspended.organizationId));
    state.idleOrgIds = [suspended.organizationId];
    Domain.find = async (filter) => {
      if (filter.status === 'removing') return [];
      if (filter.organizationId) return String(filter.organizationId) === String(suspended.organizationId) ? [suspended] : [];
      return [];
    };
    const summary = await domainService.recheckDomains({ now: new Date('2026-12-11T03:00:00Z') });
    assert.equal(summary.orphansRemoved, 1);
    assert.deepEqual(calls.deleteOne.map((f) => String(f._id)), [String(suspended._id)]);
    assert.equal(summary.checked, 0);
  });

  it('R4-10: with customDomains dark the cron keeps housekeeping but never emails owners', async () => {
    state.flag = { enabled: false, implemented: true };
    const now = new Date('2026-12-11T03:00:00Z');
    const live = makeDoc({ status: 'active', consecutiveFailures: 2, hostname: 'a.acme-agency.com' });
    const demoted = makeDoc({
      status: 'failed', failureReason: 'dns', demotedAt: new Date('2026-12-01'), hostname: 'b.acme-agency.com',
    });
    Domain.find = async (filter) => (filter.status === 'removing' ? [] : [live, demoted]);
    domainService._setDnsResolver(
      resolverFrom({ cname: { [live.hostname]: dnsErr('ENOTFOUND'), [demoted.hostname]: [ORIGIN] } })
    );
    state.findOneAndUpdateResult = { consecutiveFailures: 3 };

    // Through the real cron wiring (tenantDailyJobs), sender re-check stubbed.
    const emailIdentityService = require('../src/services/emailIdentityService');
    const realRecheckEmail = emailIdentityService.recheckEmailDomains;
    emailIdentityService.recheckEmailDomains = async () => ({ checked: 0 });
    try {
      const { runDomainRechecks } = require('../src/services/tenantDailyJobs');
      const quiet = { log() {}, error() {}, warn() {} };
      const { domains } = await runDomainRechecks({ log: quiet });
      assert.equal(domains.ok, true);
      assert.equal(calls.deleteMany.length, 1, 'stale claims are still purged');
      assert.equal(domains.value.demoted, 1, 'state stays accurate for a re-enable');
      assert.equal(domains.value.recovered, 1);
    } finally {
      emailIdentityService.recheckEmailDomains = realRecheckEmail;
    }
    assert.equal(calls.emails.length, 0, 'no owner email for a feature that is off');

    // Same run with the flag live emails both owners (behavior unchanged).
    state.flag = { enabled: true, implemented: true };
    flagService.clearFlagCache();
    domainService.clearDomainCache();
    calls.emails.length = 0;
    const live2 = makeDoc({ status: 'active', consecutiveFailures: 2, hostname: 'a.acme-agency.com' });
    const demoted2 = makeDoc({
      status: 'failed', failureReason: 'dns', demotedAt: new Date('2026-12-01'), hostname: 'b.acme-agency.com',
    });
    Domain.find = async (filter) => (filter.status === 'removing' ? [] : [live2, demoted2]);
    await domainService.recheckDomains({ now });
    assert.equal(calls.emails.length, 2);
  });

  it('never throws when the database is down', async () => {
    Domain.deleteMany = async () => { throw new Error('db down'); };
    Domain.find = async () => { throw new Error('db down'); };
    Domain.distinct = async () => { throw new Error('db down'); };
    const summary = await domainService.recheckDomains();
    assert.ok(summary.errors >= 3);
  });
});

// ─── cloudflareService (DOM-7) ───────────────────────────────────

describe('cloudflareService errors (DOM-7)', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  function fakeFetch(status, body) {
    global.fetch = async () => ({ ok: status < 400, status, json: async () => body });
  }

  it('a 404 on delete counts as removed', async () => {
    setCloudflare(true);
    fakeFetch(404, { success: false, errors: [{ code: 1436, message: 'Custom hostname not found' }] });
    assert.equal(await cloudflareService.deleteCustomHostname('cf-x'), true);
  });

  it('a duplicate create is flagged so callers can adopt it', async () => {
    setCloudflare(true);
    fakeFetch(409, { success: false, errors: [{ code: 1406, message: 'Duplicate custom hostname found.' }] });
    await assert.rejects(() => cloudflareService.createCustomHostname('app.acme.com'), (err) => err.duplicate === true);
  });

  it('shapes validation errors from the hostname object', async () => {
    setCloudflare(true);
    fakeFetch(200, {
      success: true,
      result: {
        id: 'cf-1', hostname: 'app.acme.com', status: 'pending',
        ssl: { status: 'validation_timed_out', validation_errors: [{ message: 'CAA blocks' }] },
      },
    });
    const info = await cloudflareService.getCustomHostname('cf-1');
    assert.equal(info.sslStatus, 'validation_timed_out');
    assert.deepEqual(info.validationErrors, ['CAA blocks']);
  });

  it('a network failure is an error with status 0 (transient), not notFound', async () => {
    setCloudflare(true);
    global.fetch = async () => { throw new Error('ECONNRESET'); };
    await assert.rejects(() => cloudflareService.getCustomHostname('cf-1'), (err) => err.status === 0 && !err.notFound);
  });
});

// ─── Controller guards (D5, DOM-3, DOM-7) ────────────────────────

describe('domainController', () => {
  function loadController() {
    delete require.cache[require.resolve('../src/controllers/domainController')];
    return require('../src/controllers/domainController');
  }
  function res() {
    return {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
  }
  const org = { _id: new ObjectId() };
  const req = (domainId) => ({ params: { domainId }, user: { userId: 'u1', email: 'u@x.test' }, body: {} });

  it('verify refuses an unentitled org with UPGRADE_REQUIRED', async () => {
    orgMemberController.resolveOrgWithAccess = async () => ({ org, callerRole: 'owner', accessScope: 'all' });
    const controller = loadController();
    const doc = makeDoc({ organizationId: org._id });
    Domain.findOne = async () => doc;
    state.entitled.set(String(org._id), false);
    const r = res();
    await controller.verifyDomain(req(doc._id), r);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'UPGRADE_REQUIRED');
  });

  it('list exposes the D23 strike counter, threshold, demotedAt and recoveredAt', async () => {
    orgMemberController.resolveOrgWithAccess = async () => ({ org, callerRole: 'owner', accessScope: 'all' });
    const controller = loadController();
    const recoveredAt = new Date('2026-12-09T03:00:00Z');
    const rows = [
      makeDoc({ organizationId: org._id, status: 'active', consecutiveFailures: 2, recoveredAt }),
      makeDoc({ organizationId: org._id, status: 'suspended', hostname: 'b.acme-agency.com' }),
    ];
    Domain.find = () => ({ sort: () => ({ lean: async () => rows }) });
    const r = res();
    await controller.listDomains(req(), r);
    assert.equal(r.statusCode, 200);
    const [a, b] = r.body.domains;
    assert.equal(a.consecutiveFailures, 2);
    assert.equal(a.failureThreshold, 3);
    assert.equal(a.recoveredAt, recoveredAt);
    assert.equal(a.demotedAt, null);
    assert.equal(b.status, 'suspended');
    assert.equal(b.consecutiveFailures, 0);
    assert.equal(b.recoveredAt, null);
  });

  it('R4-8: failureReason stays a code and failureMessage is a ready sentence', async () => {
    orgMemberController.resolveOrgWithAccess = async () => ({ org, callerRole: 'owner', accessScope: 'all' });
    const controller = loadController();
    const rows = [
      makeDoc({ organizationId: org._id, status: 'failed', failureReason: 'dns', hostname: 'a.acme-agency.com' }),
      makeDoc({ organizationId: org._id, status: 'failed', failureReason: 'legal', hostname: 'b.acme-agency.com' }),
      makeDoc({ organizationId: org._id, status: 'active', hostname: 'c.acme-agency.com' }),
    ];
    Domain.find = () => ({ sort: () => ({ lean: async () => rows }) });
    const r = res();
    await controller.listDomains(req(), r);
    const [dnsRow, legalRow, okRow] = r.body.domains;
    assert.equal(dnsRow.failureReason, 'dns');
    assert.match(dnsRow.failureMessage, /DNS/);
    assert.match(dnsRow.failureMessage, new RegExp(ORIGIN.replace(/\./g, '\\.')));
    assert.equal(legalRow.failureReason, 'legal');
    assert.match(legalRow.failureMessage, /Branding/);
    assert.doesNotMatch(legalRow.failureMessage, /DNS/);
    assert.equal(okRow.failureReason, '');
    assert.equal(okRow.failureMessage, '');
    for (const m of [dnsRow.failureMessage, legalRow.failureMessage]) {
      assert.doesNotMatch(m, /[—;]|suparank/i);
    }
  });

  it('verify refuses a suspended domain', async () => {
    orgMemberController.resolveOrgWithAccess = async () => ({ org, callerRole: 'owner', accessScope: 'all' });
    const controller = loadController();
    Domain.findOne = async () => makeDoc({ organizationId: org._id, status: 'suspended' });
    const r = res();
    await controller.verifyDomain(req('d1'), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'DOMAIN_SUSPENDED');
  });

  it('delete keeps the row as removing when Cloudflare fails, and says so', async () => {
    setCloudflare(true);
    orgMemberController.resolveOrgWithAccess = async () => ({ org, callerRole: 'owner', accessScope: 'all' });
    const controller = loadController();
    Domain.findOne = async () => makeDoc({ organizationId: org._id, cloudflareId: 'cf-1', status: 'active' });
    cloudflareService.deleteCustomHostname = async () => {
      throw new Error('Cloudflare API error: HTTP 503');
    };
    const auditService = require('../src/services/auditService');
    const realRecord = auditService.record;
    auditService.record = () => {};
    try {
      const r = res();
      await controller.deleteDomain(req('d1'), r);
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.body, { success: true, removing: true });
      assert.equal(calls.deleteOne.length, 0);
      assert.equal(calls.updateOne[0].update.$set.status, 'removing');
    } finally {
      auditService.record = realRecord;
    }
  });
});

// ─── Migration (D24) ─────────────────────────────────────────────

describe('migrateDomainIndexes', () => {
  const { runMigration, isLegacyHostnameIndex } = require('../src/scripts/migrateDomainIndexes');

  function fakeModel(indexes) {
    const log = { updates: [], dropped: [], synced: 0 };
    return {
      log,
      model: {
        collection: {
          indexes: async () => indexes,
          dropIndex: async (name) => { log.dropped.push(name); },
        },
        countDocuments: async () => 3,
        updateMany: async (filter, update) => { log.updates.push({ filter, update }); return { modifiedCount: 1 }; },
        syncIndexes: async () => { log.synced += 1; return []; },
      },
    };
  }

  it('recognizes only the legacy global hostname index', () => {
    assert.equal(isLegacyHostnameIndex({ name: 'hostname_1', key: { hostname: 1 }, unique: true }), true);
    assert.equal(
      isLegacyHostnameIndex({ name: 'hostname_claimed_unique', key: { hostname: 1 }, unique: true, partialFilterExpression: { claimed: true } }),
      false
    );
    assert.equal(isLegacyHostnameIndex({ name: 'hostname_org_unique', key: { hostname: 1, organizationId: 1 }, unique: true }), false);
  });

  it('backfills, drops the legacy index and syncs (idempotent second run drops nothing)', async () => {
    const first = fakeModel([{ name: '_id_', key: { _id: 1 } }, { name: 'hostname_1', key: { hostname: 1 }, unique: true }]);
    const r1 = await runMigration({ model: first.model, log: () => {} });
    assert.deepEqual(first.log.dropped, ['hostname_1']);
    assert.equal(first.log.synced, 1);
    assert.equal(first.log.updates.length, 3); // claimed true, claimed false, verifiedAt
    assert.equal(r1.dryRun, false);

    const second = fakeModel([{ name: 'hostname_claimed_unique', key: { hostname: 1 }, unique: true, partialFilterExpression: { claimed: true } }]);
    await runMigration({ model: second.model, log: () => {} });
    assert.deepEqual(second.log.dropped, []);
  });

  it('dry run writes nothing', async () => {
    const m = fakeModel([{ name: 'hostname_1', key: { hostname: 1 }, unique: true }]);
    const r = await runMigration({ model: m.model, dryRun: true, log: () => {} });
    assert.deepEqual(m.log.dropped, []);
    assert.equal(m.log.updates.length, 0);
    assert.equal(m.log.synced, 0);
    assert.deepEqual(r.droppedIndexes, ['hostname_1']);
  });
});

describe('Domain model (D24)', () => {
  it('hostname is no longer globally unique; the claim index is partial', () => {
    const indexes = Domain.schema.indexes();
    const claim = indexes.find(([, opts]) => opts.name === 'hostname_claimed_unique');
    assert.ok(claim);
    assert.deepEqual(claim[1].partialFilterExpression, { claimed: true });
    assert.notEqual(Domain.schema.path('hostname').options.unique, true);
  });

  it('save derives claimed from the status', async () => {
    const doc = new Domain({ hostname: 'app.acme.com', organizationId: new ObjectId(), verificationToken: 'x', status: 'active' });
    await doc.validate();
    // Run the pre-save hook body directly (no DB).
    const hooks = Domain.schema.s.hooks._pres.get('save') || [];
    const derive = hooks.find((h) => h.fn && h.fn.name === 'deriveClaimed');
    assert.ok(derive);
    derive.fn.call(doc);
    assert.equal(doc.claimed, true);
    doc.status = 'pending_dns';
    derive.fn.call(doc);
    assert.equal(doc.claimed, false);
  });
});
