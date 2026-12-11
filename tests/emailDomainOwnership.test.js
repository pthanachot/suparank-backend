/**
 * BE-EML: sender-domain ownership on the shared Brevo account (D25, EML-2,
 * ISO-12, EML-6, EML-15) and contract C4 (removeEmailDomainForOrg,
 * recheckEmailDomains).
 *
 * In-memory fakes: EmailSenderDomain (a tiny Mongo-filter matcher), the
 * BrandConfig claim lookups, brandService, Brevo and DNS. No network.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const mails = [];
require.cache[require.resolve('../src/utils/emailService')] = {
  exports: {
    sendEmail: async (opts) => {
      mails.push(opts);
      return {};
    },
    isSingleRecipient: () => true,
  },
};
let access;
require.cache[require.resolve('../src/controllers/orgMemberController')] = {
  exports: {
    resolveOrgWithAccess: async (req, res) => {
      if (!access) {
        res.status(403).json({ error: 'no' });
        return null;
      }
      return access;
    },
  },
};
require.cache[require.resolve('../src/services/auditService')] = { exports: { record: () => {} } };

const controller = require('../src/controllers/emailDomainController');
const EmailSenderDomain = require('../src/models/EmailSenderDomain');
const BrandConfig = require('../src/models/BrandConfig');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const brandService = require('../src/services/brandService');
const brevoService = require('../src/services/brevoService');
const senderDomainService = require('../src/services/senderDomainService');
const identityService = require('../src/services/emailIdentityService');
const settingsService = require('../src/services/newsletter/settingsService');

const ORG_A = '507f191e810c19729de860aa';
const ORG_B = '507f191e810c19729de860bb';

// ─── fake collection ────────────────────────────────────────────
let docs; // EmailSenderDomain rows
let brandClaims; // { [orgId]: { domain, status } }
let brevo; // { domains: Map(domain → info), calls: [], failDelete, failGet }
let txt; // { [name]: [values] }
let nextId = 1;

const eq = (a, b) => (a == null && b == null) || (a != null && b != null && String(a) === String(b));
function matchValue(v, cond) {
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date) && !cond._bsontype) {
    if ('$ne' in cond) return !eq(v, cond.$ne);
    if ('$in' in cond) return cond.$in.some((c) => eq(v, c));
    if ('$lt' in cond) return v != null && v < cond.$lt;
  }
  return eq(v, cond);
}
function match(doc, filter) {
  for (const [k, cond] of Object.entries(filter || {})) {
    if (k === '$or') {
      if (!cond.some((f) => match(doc, f))) return false;
      continue;
    }
    if (!matchValue(doc[k], cond)) return false;
  }
  return true;
}
const q = (v) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
function applyUpdate(doc, update, inserting) {
  if (inserting && update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
  if (update.$set) Object.assign(doc, update.$set);
  return doc;
}

function installFakes() {
  EmailSenderDomain.findOne = (f) => q(docs.find((d) => match(d, f)) || null);
  EmailSenderDomain.find = (f) => q(docs.filter((d) => match(d, f)));
  EmailSenderDomain.exists = async (f) => (docs.some((d) => match(d, f)) ? { _id: 1 } : null);
  EmailSenderDomain.findOneAndUpdate = (f, update) => {
    let doc = docs.find((d) => match(d, f));
    if (!doc) {
      doc = { _id: nextId++, verifiedAt: null, consecutiveFailures: 0, createdAt: new Date(), ...f };
      applyUpdate(doc, update, true);
      docs.push(doc);
    } else applyUpdate(doc, update, false);
    return q({ ...doc });
  };
  EmailSenderDomain.updateOne = async (f, update) => {
    const doc = docs.find((d) => match(d, f));
    if (doc) applyUpdate(doc, update, false);
    return {};
  };
  EmailSenderDomain.deleteOne = async (f) => {
    docs = docs.filter((d) => !match(d, f));
    return {};
  };
  BrandConfig.exists = async (f) => {
    const hit = Object.entries(brandClaims).some(
      ([org, c]) =>
        c.domain === f['emailDomain.domain'] &&
        !eq(org, f.organizationId.$ne) &&
        (!f['emailDomain.status'] || c.status === f['emailDomain.status'])
    );
    return hit ? { _id: 1 } : null;
  };
  BrandConfig.updateOne = async (f, update) => {
    const c = brandClaims[String(f.organizationId)];
    if (!c) return {};
    if (f['emailDomain.domain'] && c.domain !== f['emailDomain.domain']) return {};
    const s = update.$set || {};
    if ('emailDomain.domain' in s) c.domain = s['emailDomain.domain'];
    if ('emailDomain.status' in s) c.status = s['emailDomain.status'];
    return {};
  };
  brandService.getBrandForOrg = async (orgId) => {
    const c = brandClaims[String(orgId)] || { domain: '', status: 'unverified' };
    return {
      entitled: true,
      config: { productName: 'Acme', emailDomain: { ...c } },
      brand: { isCustom: true, productName: 'Acme', supportEmail: '' },
    };
  };
  brandService.isWhiteLabelEntitled = async () => true;
  brandService.updateBrand = async (orgId, patch) => {
    const c = (brandClaims[String(orgId)] = brandClaims[String(orgId)] || { domain: '', status: 'unverified' });
    if ('emailDomain.domain' in patch) c.domain = patch['emailDomain.domain'];
    if ('emailDomain.status' in patch) c.status = patch['emailDomain.status'];
    return {};
  };
  brandService.clearBrandCache = () => {};
  brevoService.isConfigured = () => true;
  brevoService.createSenderDomain = async (domain) => {
    brevo.calls.push(['create', domain]);
    if (brevo.domains.has(domain)) throw Object.assign(new Error('Domain already exists'), { status: 400 });
    brevo.domains.set(domain, { verified: false, authenticated: false, dns_records: {} });
    return { dns_records: { dkim_record: { status: false } } };
  };
  brevoService.getSenderDomain = async (domain) => {
    brevo.calls.push(['get', domain]);
    if (brevo.failGet) throw brevo.failGet;
    if (!brevo.domains.has(domain)) throw Object.assign(new Error('not found'), { status: 404 });
    return brevo.domains.get(domain);
  };
  brevoService.authenticateSenderDomain = async (domain) => {
    brevo.calls.push(['auth', domain]);
    if (brevo.failAuth) throw brevo.failAuth;
    return {};
  };
  brevoService.deleteSenderDomain = async (domain) => {
    brevo.calls.push(['delete', domain]);
    if (brevo.failDelete) throw brevo.failDelete;
    brevo.domains.delete(domain);
    return null;
  };
  brevoService.createSender = async ({ email }) => {
    brevo.calls.push(['sender', email]);
    return {};
  };
  settingsService.getSettings = async () => ({ fromEmail: 'news@letters.suparank.ai' });
  senderDomainService._setDnsResolver({
    resolveTxt: async (name) => {
      if (!txt[name]) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return txt[name].map((v) => [v]);
    },
  });
  Organization.findById = () => ({ select: () => ({ lean: async () => ({ ownerId: 'owner1' }) }) });
  User.findById = () => ({ select: () => ({ lean: async () => ({ email: 'owner@acme.io' }) }) });
}

const saved = {};
for (const k of ['findOne', 'find', 'exists', 'findOneAndUpdate', 'updateOne', 'deleteOne']) saved[`esd.${k}`] = EmailSenderDomain[k];
for (const k of ['exists', 'updateOne']) saved[`bc.${k}`] = BrandConfig[k];
for (const k of ['getBrandForOrg', 'isWhiteLabelEntitled', 'updateBrand', 'clearBrandCache']) saved[`brand.${k}`] = brandService[k];
for (const k of ['isConfigured', 'createSenderDomain', 'getSenderDomain', 'authenticateSenderDomain', 'deleteSenderDomain', 'createSender'])
  saved[`brevo.${k}`] = brevoService[k];
saved.getSettings = settingsService.getSettings;
saved.orgFindById = Organization.findById;
saved.userFindById = User.findById;

beforeEach(() => {
  docs = [];
  brandClaims = {};
  brevo = { domains: new Map(), calls: [] };
  txt = {};
  mails.length = 0;
  access = { org: { _id: ORG_A }, callerRole: 'owner', accessScope: 'all' };
  installFakes();
});

afterEach(() => {
  for (const k of ['findOne', 'find', 'exists', 'findOneAndUpdate', 'updateOne', 'deleteOne']) EmailSenderDomain[k] = saved[`esd.${k}`];
  for (const k of ['exists', 'updateOne']) BrandConfig[k] = saved[`bc.${k}`];
  for (const k of ['getBrandForOrg', 'isWhiteLabelEntitled', 'updateBrand', 'clearBrandCache']) brandService[k] = saved[`brand.${k}`];
  for (const k of ['isConfigured', 'createSenderDomain', 'getSenderDomain', 'authenticateSenderDomain', 'deleteSenderDomain', 'createSender'])
    brevoService[k] = saved[`brevo.${k}`];
  settingsService.getSettings = saved.getSettings;
  Organization.findById = saved.orgFindById;
  User.findById = saved.userFindById;
  senderDomainService._setDnsResolver();
});

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
}
const req = (body = {}, user = {}) => ({ params: { orgId: String(access.org._id) }, body, user: { userId: 'u1', email: 'o@a.io', ...user }, ip: '1' });
const asOrg = (orgId) => {
  access = { org: { _id: orgId }, callerRole: 'owner', accessScope: 'all' };
};
const authenticate = (domain) => brevo.domains.set(domain, { verified: true, authenticated: true, dns_records: {} });

async function put(domain, user) {
  const res = mockRes();
  await controller.setEmailDomain(req({ domain }, user), res);
  return res;
}
async function verify() {
  const res = mockRes();
  await controller.verifyEmailDomain(req(), res);
  return res;
}
async function del(user) {
  const res = mockRes();
  await controller.removeEmailDomain(req({}, user), res);
  return res;
}

describe('normalizeEmailDomain', () => {
  it('normalizes scheme, path, port, case, trailing dot, an address and IDN', () => {
    assert.deepEqual(senderDomainService.normalizeEmailDomain('https://Mail.Acme.com:443/x'), { ok: true, domain: 'mail.acme.com' });
    assert.deepEqual(senderDomainService.normalizeEmailDomain('no-reply@acme.com.'), { ok: true, domain: 'acme.com' });
    assert.equal(senderDomainService.normalizeEmailDomain('bücher.de').domain, 'xn--bcher-kva.de');
    assert.equal(senderDomainService.normalizeEmailDomain('not a domain').ok, false);
  });
});

describe('platform sending domains are never claimable (D25)', () => {
  for (const d of ['suparank.ai', 'mail.suparank.ai', 'letters.suparank.ai']) {
    it(`refuses ${d}`, async () => {
      const res = await put(d);
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.code, 'PLATFORM_DOMAIN');
      assert.equal(brevo.calls.length, 0);
    });
  }

  it('refuses the newsletter sender domain and EMAIL_FROM domain', async () => {
    const prev = process.env.EMAIL_FROM;
    process.env.EMAIL_FROM = 'Team <team@sendmail.example.org>';
    try {
      assert.equal(await senderDomainService.isPlatformSendingDomain('sendmail.example.org'), true);
      assert.equal(await senderDomainService.isPlatformSendingDomain('letters.suparank.ai'), true);
      assert.equal(await senderDomainService.isPlatformSendingDomain('acme.com'), false);
    } finally {
      if (prev === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = prev;
    }
  });
});

describe('claim and verify (D25, EML-2, ISO-12)', () => {
  it('a domain this org created verifies without TXT proof', async () => {
    const res = await put('mail.acme.com');
    assert.equal(res.statusCode, 201);
    assert.equal(docs[0].createdByOrg, ORG_A);
    assert.equal(res.body.verification.required, false);
    authenticate('mail.acme.com');
    const v = await verify();
    assert.equal(v.body.verified, true);
    assert.equal(brandClaims[ORG_A].status, 'verified');
    assert.ok(brevo.calls.some(([op, e]) => op === 'sender' && e === 'no-reply@mail.acme.com'));
  });

  it('an existing Brevo domain is adopted only with the TXT proof', async () => {
    authenticate('acme.com'); // left behind on the shared account, DKIM still live
    const res = await put('acme.com');
    assert.equal(res.statusCode, 201);
    assert.equal(docs[0].createdByOrg, null);
    assert.equal(res.body.verification.required, true);
    assert.equal(res.body.verification.name, '_wl-verify.acme.com');

    const v1 = await verify();
    assert.equal(v1.body.verified, false);
    assert.equal(v1.body.proofMissing, true);
    assert.equal(brandClaims[ORG_A].status, 'pending');

    txt['_wl-verify.acme.com'] = [docs[0].verificationToken];
    const v2 = await verify();
    assert.equal(v2.body.verified, true);
  });

  it('accepts the legacy _suparank-verify record name', async () => {
    authenticate('acme.com');
    await put('acme.com');
    txt['_suparank-verify.acme.com'] = [docs[0].verificationToken];
    assert.equal((await verify()).body.verified, true);
  });

  it("another org's TXT token does not count", async () => {
    authenticate('acme.com');
    await put('acme.com');
    txt['_wl-verify.acme.com'] = ['someone-elses-token'];
    assert.equal((await verify()).body.verified, false);
  });

  it('a pending claim does not block another org; a verified one does', async () => {
    await put('acme.com'); // org A creates it, pending
    asOrg(ORG_B);
    const res = await put('acme.com');
    assert.equal(res.statusCode, 201, 'pending claims never squat');
    assert.equal(res.body.verification.required, true);

    // Contested: the creator must prove too, so A cannot win the race on B's DNS.
    asOrg(ORG_A);
    authenticate('acme.com');
    assert.equal((await verify()).body.verified, false);

    asOrg(ORG_B);
    txt['_wl-verify.acme.com'] = [docs.find((d) => d.organizationId === ORG_B).verificationToken];
    assert.equal((await verify()).body.verified, true);

    const c = 'org C';
    asOrg('507f191e810c19729de860cc');
    const blocked = await put('acme.com');
    assert.equal(blocked.statusCode, 409, c);
  });

  it('replacing a domain requires removing the current one first', async () => {
    await put('mail.acme.com');
    const res = await put('mail2.acme.com');
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'EMAIL_DOMAIN_EXISTS');
  });

  it('PUT and DELETE are refused while impersonating', async () => {
    assert.equal((await put('mail.acme.com', { impersonatedBy: 'admin' })).body.code, 'IMPERSONATION_FORBIDDEN');
    assert.equal((await del({ impersonatedBy: 'admin' })).body.code, 'IMPERSONATION_FORBIDDEN');
  });

  it('verify: a Brevo outage fails once with 503 (authenticate 5xx is not swallowed)', async () => {
    await put('mail.acme.com');
    brevo.failAuth = Object.assign(new Error('The email provider did not answer in time'), { status: 503, code: 'BREVO_TIMEOUT' });
    const v = await verify();
    assert.equal(v.statusCode, 503);
    assert.equal(v.body.code, 'BREVO_TIMEOUT');
    assert.equal(brevo.calls.filter(([op]) => op === 'get').length, 0);
  });

  it('verify: authenticate 4xx (DNS missing) still reads the status', async () => {
    await put('mail.acme.com');
    brevo.failAuth = Object.assign(new Error('DNS missing'), { status: 400 });
    const v = await verify();
    assert.equal(v.statusCode, 200);
    assert.equal(v.body.verified, false);
  });
});

describe('DELETE (D25)', () => {
  it('removes the Brevo domain when this org created it and nobody else claims it', async () => {
    await put('mail.acme.com');
    const res = await del();
    assert.equal(res.body.success, true);
    assert.ok(brevo.calls.some(([op]) => op === 'delete'));
    assert.equal(docs.length, 0);
    assert.equal(brandClaims[ORG_A].domain, '');
  });

  it('never removes an adopted domain from Brevo', async () => {
    authenticate('acme.com');
    await put('acme.com');
    await del();
    assert.equal(brevo.calls.some(([op]) => op === 'delete'), false);
    assert.ok(brevo.domains.has('acme.com'));
  });

  it('keeps the Brevo domain while another org claims it', async () => {
    await put('acme.com');
    asOrg(ORG_B);
    await put('acme.com');
    asOrg(ORG_A);
    await del();
    assert.equal(brevo.calls.some(([op]) => op === 'delete'), false);
  });

  it('a failed Brevo delete leaves a tombstone that the re-check retries', async () => {
    await put('mail.acme.com');
    brevo.failDelete = Object.assign(new Error('timeout'), { status: 503 });
    const res = await del();
    assert.equal(res.body.cleanupPending, true);
    assert.equal(docs[0].status, 'removing');
    assert.equal(brandClaims[ORG_A].domain, '', 'the org is free of it at once');

    brevo.failDelete = null;
    const out = await identityService.recheckEmailDomains();
    assert.equal(out.cleaned, 1);
    assert.equal(docs.length, 0);
    assert.equal(brevo.domains.has('mail.acme.com'), false);
  });
});

describe('C4 removeEmailDomainForOrg', () => {
  it('releases every claim and clears the brand claim; never throws', async () => {
    await put('mail.acme.com');
    await identityService.removeEmailDomainForOrg(ORG_A);
    assert.equal(docs.length, 0);
    assert.ok(brevo.calls.some(([op]) => op === 'delete'));
    assert.equal(brandClaims[ORG_A].domain, '');

    EmailSenderDomain.find = () => {
      throw new Error('db down');
    };
    await identityService.removeEmailDomainForOrg(ORG_A); // resolves
  });
});

describe('C4 recheckEmailDomains (EML-6)', () => {
  async function verifiedDomain() {
    await put('mail.acme.com');
    authenticate('mail.acme.com');
    await verify();
    mails.length = 0;
  }

  it('demotes after 3 failed checks in a row, emails the owner, then recovers', async () => {
    await verifiedDomain();
    brevo.domains.set('mail.acme.com', { verified: false, authenticated: false, dns_records: {} });
    await identityService.recheckEmailDomains();
    await identityService.recheckEmailDomains();
    assert.equal(brandClaims[ORG_A].status, 'verified');
    const out = await identityService.recheckEmailDomains();
    assert.equal(out.demoted, 1);
    assert.equal(brandClaims[ORG_A].status, 'pending');
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /needs attention/);
    assert.doesNotMatch(mails[0].html, /SupaRank/);

    authenticate('mail.acme.com');
    const back = await identityService.recheckEmailDomains();
    assert.equal(back.recovered, 1);
    assert.equal(brandClaims[ORG_A].status, 'verified');
    assert.match(mails[1].subject, /works again/);
  });

  it('a Brevo outage is not a failure', async () => {
    await verifiedDomain();
    brevo.failGet = Object.assign(new Error('timeout'), { status: 503 });
    for (let i = 0; i < 4; i++) await identityService.recheckEmailDomains();
    assert.equal(brandClaims[ORG_A].status, 'verified');
    assert.equal(docs[0].consecutiveFailures, 0);
  });

  it('a healthy domain resets failures and re-registers its sender', async () => {
    await verifiedDomain();
    docs[0].consecutiveFailures = 2;
    brevo.calls.length = 0;
    await identityService.recheckEmailDomains();
    assert.equal(docs[0].consecutiveFailures, 0);
    assert.ok(brevo.calls.some(([op]) => op === 'sender'));
  });

  it('purges pending claims older than 14 days', async () => {
    await put('mail.acme.com');
    docs[0].createdAt = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    const out = await identityService.recheckEmailDomains();
    assert.equal(out.purged, 1);
    assert.equal(docs.length, 0);
    assert.equal(brandClaims[ORG_A].domain, '');
  });
});

describe('Brevo client timeouts (EML-15)', () => {
  it('passes an AbortSignal and maps a timeout to a tagged 503', async () => {
    for (const k of ['isConfigured', 'getSenderDomain']) brevoService[k] = saved[`brevo.${k}`];
    const prevKey = process.env.BREVO_API_KEY;
    const prevFetch = globalThis.fetch;
    process.env.BREVO_API_KEY = 'test-key';
    let signal;
    globalThis.fetch = async (url, init) => {
      signal = init.signal;
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    };
    try {
      await assert.rejects(brevoService.getSenderDomain('mail.acme.com'), (err) => {
        assert.equal(err.status, 503);
        assert.equal(err.code, 'BREVO_TIMEOUT');
        assert.doesNotMatch(err.message, /aborted/);
        return true;
      });
      assert.ok(signal instanceof AbortSignal);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.BREVO_API_KEY;
      else process.env.BREVO_API_KEY = prevKey;
    }
  });
});
