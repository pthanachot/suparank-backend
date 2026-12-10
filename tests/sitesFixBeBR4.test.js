/**
 * Sites / GSC fix pass, group BE-B, round 4 (gscService).
 *
 *  - R4-1: a Google 401 caused by the server's own OAuth client config
 *    (invalid_client, unauthorized_client, deleted_client, or an API 401
 *    while the token refresh works) is GSC_UPSTREAM, logged loudly, and
 *    never sets needsReconnect. Only invalid_grant (directly, or from the
 *    refresh that confirms an API 401) flags the connection.
 *  - R4-2: a scope-denied (or no offline access) callback drops the new
 *    grant at Google only when no org's live connection uses that Google
 *    account (googleSub, else email). Google revokes the whole user+app
 *    grant, so a blind revoke would kill those connections.
 *
 * googleapis is faked (no network); Mongo is in-memory.
 *
 *   node --test tests/sitesFixBeBR4.test.js
 */

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY
  || 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';

// ─── Fake googleapis ───────────────────────────────────────────────────────

const { google } = require('googleapis');

const fake = {};
function resetFake() {
  fake.queryError = null;
  fake.listError = null;
  fake.calls = 0;
  fake.refreshCalls = 0;
  fake.refreshError = null;
  fake.revoked = [];
  fake.tokens = null;
  fake.tokenError = null;
  fake.idPayload = null;
  fake.idError = null;
  fake.idCalls = 0;
}
resetFake();

class FakeOAuth2 extends EventEmitter {
  setCredentials(c) { this.credentials = c; }
  generateAuthUrl(opts) { return `https://accounts.google.test/o/oauth2/auth?state=${encodeURIComponent(opts.state)}`; }
  async getToken() {
    if (fake.tokenError) throw fake.tokenError;
    return { tokens: fake.tokens };
  }
  async verifyIdToken() {
    fake.idCalls++;
    if (fake.idError) throw fake.idError;
    return { getPayload: () => fake.idPayload };
  }
  async revokeToken(t) { fake.revoked.push(t); }
  // Same contract as google-auth-library: a successful refresh emits 'tokens'.
  async refreshAccessToken() {
    fake.refreshCalls++;
    if (fake.refreshError) throw fake.refreshError;
    const tokens = { access_token: 'fresh-access', expiry_date: Date.now() + 3600e3 };
    this.emit('tokens', tokens);
    this.credentials = { ...this.credentials, ...tokens };
    return { credentials: this.credentials };
  }
}

google.auth.OAuth2 = FakeOAuth2;
google.searchconsole = () => ({
  sites: {
    list: async () => {
      if (fake.listError) throw fake.listError;
      return { data: { siteEntry: [] } };
    },
  },
  searchanalytics: {
    query: async () => {
      fake.calls++;
      if (fake.queryError) throw fake.queryError;
      return { data: { rows: [] } };
    },
  },
});

const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const GscConnection = require('../src/models/GscConnection');
const Site = require('../src/models/Site');
const Organization = require('../src/models/Organization');
const tierService = require('../src/services/tierService');
const gsc = require('../src/services/gscService');

const { ObjectId } = mongoose.Types;
const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const NOW = new Date('2026-08-07T12:00:00Z');

// Google error shapes (gaxios): the token endpoint answers a string error
// code, the Search Console API an object with a status.
function tokenEndpointError(error, status) {
  return Object.assign(new Error(error), {
    status,
    response: { status, data: { error, error_description: 'Unauthorized' } },
  });
}
function apiUnauthenticated() {
  return Object.assign(new Error('Request had invalid authentication credentials.'), {
    status: 401,
    response: { status: 401, data: { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' } } },
  });
}

async function connectOrg(orgId, extra = {}) {
  return GscConnection.create({
    organizationId: orgId,
    accessToken: GscConnection.encrypt('access-1'),
    refreshToken: GscConnection.encrypt(extra.rawRefresh || 'refresh-1'),
    googleEmail: extra.googleEmail === undefined ? 'owner@example.com' : extra.googleEmail,
    googleSub: extra.googleSub === undefined ? 'sub-1' : extra.googleSub,
    ...extra.fields,
  });
}

let propN = 0;
async function makeSite(orgId) {
  propN++;
  await Organization.updateOne(
    { _id: orgId },
    { $setOnInsert: { name: 'Test org', slug: `test-${orgId}`, ownerId: new ObjectId() } },
    { upsert: true }
  );
  return Site.create({
    organizationId: orgId,
    workspaceId: new ObjectId(),
    url: `https://r4s${propN}.test/`,
    gscPropertyId: `sc-domain:r4s${propN}.test`,
    gscPropertyType: 'DOMAIN',
    verified: true,
  });
}

async function flagOf(orgId) {
  const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
  return { needsReconnect: conn.needsReconnect, reason: conn.needsReconnectReason ?? null };
}

/** Collect console.error lines while fn runs (the loud alert goes there). */
async function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return lines.filter((l) => l.includes('ALERT'));
}

const origWarn = console.warn;

before(async () => {
  await connect();
}, { timeout: 180000 });

after(async () => {
  await disconnect();
});

beforeEach(async () => {
  resetFake();
  gsc._resetServerConfigAlert();
  console.warn = () => {}; // expected failures log a warn line each
  await clear();
});

afterEach(() => {
  console.warn = origWarn;
});

// ─── R4-1: server OAuth client config errors ──────────────────────────────

describe('R4-1 classification', () => {
  test('invalid_client and the like are GSC_UPSTREAM; invalid_grant and an API 401 stay GSC_REVOKED', () => {
    const table = [
      [tokenEndpointError('invalid_client', 401), 'GSC_UPSTREAM'],
      [tokenEndpointError('deleted_client', 401), 'GSC_UPSTREAM'],
      [tokenEndpointError('unauthorized_client', 400), 'GSC_UPSTREAM'],
      [tokenEndpointError('unauthorized_client', 401), 'GSC_UPSTREAM'],
      [{ message: 'invalid_client' }, 'GSC_UPSTREAM'],
      [{ message: 'invalid_client: The OAuth client was not found.', code: 401 }, 'GSC_UPSTREAM'],
      // Another token-endpoint error on a 401 is not about the user's grant
      [tokenEndpointError('invalid_request', 401), 'GSC_UPSTREAM'],
      // The user's grant is gone
      [tokenEndpointError('invalid_grant', 400), 'GSC_REVOKED'],
      [{ message: 'invalid_grant' }, 'GSC_REVOKED'],
      // An API 401 is a revoke candidate; toGscError confirms it with a refresh
      [apiUnauthenticated(), 'GSC_REVOKED'],
    ];
    for (const [err, code] of table) assert.equal(gsc.classifyGoogleError(err), code, JSON.stringify(err.response?.data || err.message));
  });
});

describe('R4-1 no needsReconnect for a server config problem', () => {
  test('a token refresh refused with invalid_client: GSC_UPSTREAM, connection untouched, Google still asked next time', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = tokenEndpointError('invalid_client', 401);

    const alerts = await captureErrors(async () => {
      await assert.rejects(gsc.getOverviewData(orgId, 'sc-domain:a.test', '28d', { now: NOW }), (err) => {
        assert.equal(err.code, 'GSC_UPSTREAM');
        assert.equal(err.reason, 'server_config');
        assert.equal(err.message, gsc.gscErrorMessage('GSC_UPSTREAM'));
        assert.doesNotMatch(err.message, /invalid_client/);
        return true;
      });
    });
    assert.equal(alerts.length, 1, 'logged loudly');
    assert.match(alerts[0], /GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET/);
    assert.deepEqual(await flagOf(orgId), { needsReconnect: false, reason: null });

    // After ops fixes the secret the same connection simply works again
    fake.queryError = null;
    const before = fake.calls;
    await gsc.getTopPages(orgId, 'sc-domain:a.test', '28d');
    assert.ok(fake.calls > before, 'no fail-fast: the org was never flagged');
  });

  test('unauthorized_client and deleted_client on listProperties do not flag either', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    for (const [error, status] of [['unauthorized_client', 400], ['deleted_client', 401]]) {
      fake.listError = tokenEndpointError(error, status);
      await captureErrors(async () => {
        await assert.rejects(gsc.listProperties(orgId, { fresh: true }),
          (err) => err.code === 'GSC_UPSTREAM' && err.reason === 'server_config');
      });
    }
    assert.deepEqual(await flagOf(orgId), { needsReconnect: false, reason: null });
  });

  test('the loud alert fires once, not once per org or call', async () => {
    const orgs = [new ObjectId(), new ObjectId(), new ObjectId()];
    for (const o of orgs) await connectOrg(o);
    fake.queryError = tokenEndpointError('invalid_client', 401);
    const alerts = await captureErrors(async () => {
      for (const o of orgs) {
        await assert.rejects(gsc.getOverviewData(o, 'sc-domain:b.test', '28d', { now: NOW, fresh: true }),
          (err) => err.code === 'GSC_UPSTREAM');
        await assert.rejects(gsc.getTopPages(o, 'sc-domain:b.test', '28d'), (err) => err.code === 'GSC_UPSTREAM');
      }
    });
    assert.equal(alerts.length, 1);
    for (const o of orgs) assert.equal((await flagOf(o)).needsReconnect, false);
  });

  test('an API 401 while the token refresh works: GSC_UPSTREAM, not flagged, the fresh token is saved', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = apiUnauthenticated();
    const alerts = await captureErrors(async () => {
      await assert.rejects(gsc.getOverviewData(orgId, 'sc-domain:c.test', '28d', { now: NOW }),
        (err) => err.code === 'GSC_UPSTREAM' && err.reason === 'server_config');
    });
    assert.equal(fake.refreshCalls, 1, 'the 401 is checked with one token refresh');
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /refresh worked/);
    assert.deepEqual(await flagOf(orgId), { needsReconnect: false, reason: null });
    await new Promise((r) => setTimeout(r, 30)); // the 'tokens' listener writes async
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(GscConnection.decrypt(conn.accessToken), 'fresh-access');
  });

  test('an API 401 whose refresh is refused with invalid_client is a config problem too', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = apiUnauthenticated();
    fake.refreshError = tokenEndpointError('invalid_client', 401);
    const alerts = await captureErrors(async () => {
      await assert.rejects(gsc.getKeywordStats(orgId, 'sc-domain:d.test', 'kw', '28d'),
        (err) => err.code === 'GSC_UPSTREAM' && err.reason === 'server_config');
    });
    assert.equal(alerts.length, 1);
    assert.equal((await flagOf(orgId)).needsReconnect, false);
  });

  test('an API 401 whose refresh fails on the network: GSC_UPSTREAM, no alert, no flag', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = apiUnauthenticated();
    fake.refreshError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const alerts = await captureErrors(async () => {
      await assert.rejects(gsc.getOverviewData(orgId, 'sc-domain:e.test', '28d', { now: NOW }), (err) => {
        assert.equal(err.code, 'GSC_UPSTREAM');
        assert.equal(err.reason, undefined);
        return true;
      });
    });
    assert.equal(alerts.length, 0);
    assert.equal((await flagOf(orgId)).needsReconnect, false);
  });
});

describe('R4-1 a revoked grant still flags', () => {
  test('an API 401 confirmed by an invalid_grant refresh: GSC_REVOKED and needsReconnect', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = apiUnauthenticated();
    fake.refreshError = tokenEndpointError('invalid_grant', 400);
    await assert.rejects(gsc.getOverviewData(orgId, 'sc-domain:f.test', '28d', { now: NOW }),
      (err) => err.code === 'GSC_REVOKED' && err.reason === undefined);
    assert.deepEqual(await flagOf(orgId), { needsReconnect: true, reason: 'revoked' });
  });

  test('invalid_grant from the refresh itself flags without an extra refresh', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.listError = tokenEndpointError('invalid_grant', 400);
    await assert.rejects(gsc.listProperties(orgId, { fresh: true }), (err) => err.code === 'GSC_REVOKED');
    assert.equal(fake.refreshCalls, 0);
    assert.deepEqual(await flagOf(orgId), { needsReconnect: true, reason: 'revoked' });
  });
});

describe('R4-1 background sync', () => {
  const origTier = tierService.getOrgTierConfig;
  before(() => {
    tierService.getOrgTierConfig = async () => ({ tier: 'pro', config: { sitesSyncFrequency: 'daily', maxSites: 10 } });
  });
  after(() => {
    tierService.getOrgTierConfig = origTier;
  });

  test('refreshSiteStats records GSC_UPSTREAM and leaves the connection alone', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const site = await makeSite(orgId);
    fake.queryError = tokenEndpointError('invalid_client', 401);
    let result;
    await captureErrors(async () => {
      result = await gsc.refreshSiteStats(site._id, { now: NOW });
    });
    assert.deepEqual(result, { status: 'failed', code: 'GSC_UPSTREAM', reason: 'server_config' });
    const s = await Site.findById(site._id).lean();
    assert.equal(s.syncStatus, 'error');
    assert.equal(s.syncErrorCode, 'GSC_UPSTREAM');
    assert.doesNotMatch(s.syncError, /invalid_client/);
    assert.equal((await flagOf(orgId)).needsReconnect, false);
  });

  test('the sweep stops an org after a config failure, flags nothing, and the next sweep runs again', async () => {
    const orgA = new ObjectId();
    const orgB = new ObjectId();
    await connectOrg(orgA);
    await connectOrg(orgB, { rawRefresh: 'refresh-b', googleSub: 'sub-b', googleEmail: 'b@example.com' });
    for (let i = 0; i < 3; i++) await makeSite(orgA);
    await makeSite(orgB);
    fake.queryError = tokenEndpointError('invalid_client', 401);

    let result;
    const alerts = await captureErrors(async () => {
      result = await gsc.sweepDueSiteStats({ now: NOW, concurrency: 1 });
    });
    // One failure per org, the rest of org A waits for the next sweep
    assert.deepEqual(result, { due: 4, refreshed: 0, failed: 2, skipped: 2 });
    assert.equal(alerts.length, 1);
    assert.equal((await flagOf(orgA)).needsReconnect, false);
    assert.equal((await flagOf(orgB)).needsReconnect, false);

    // Config fixed: the next sweep is not blocked by any reconnect flag
    fake.queryError = null;
    const next = await gsc.sweepDueSiteStats({ now: NOW, concurrency: 1 });
    assert.equal(next.refreshed, 4);
    assert.equal(next.skipped, 0);
  });
});

describe('R4-1 code exchange', () => {
  test('invalid_client at the code exchange is GSC_EXCHANGE_FAILED and alerts', async () => {
    fake.tokenError = tokenEndpointError('invalid_client', 401);
    const alerts = await captureErrors(async () => {
      await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'GSC_EXCHANGE_FAILED');
    });
    assert.equal(alerts.length, 1);
  });
});

// ─── R4-2: scope-denied callback and the shared-account rule ──────────────

describe('R4-2 dropping a partial grant', () => {
  function partialGrant(sub, email, { scope = 'openid email', refresh = null } = {}) {
    fake.tokens = { access_token: 'acc-new', refresh_token: refresh, scope, expiry_date: Date.now() + 3600e3, id_token: 'idt' };
    fake.idPayload = { sub, email };
  }

  test('Switch account to the same Google account with Search Console unticked keeps the live connection', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId, { rawRefresh: 'LIVE', googleSub: 'sub-1', googleEmail: 'owner@example.com' });
    partialGrant('sub-1', 'owner@example.com');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, [], 'revoking would kill this org\'s own grant');
    assert.equal(fake.idCalls, 1, 'the id_token is verified before deciding');
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(GscConnection.decrypt(conn.refreshToken), 'LIVE');
  });

  test('an account another org uses is not revoked', async () => {
    await connectOrg(new ObjectId(), { googleSub: 'sub-2', googleEmail: 'two@example.com' });
    partialGrant('sub-2', 'two@example.com');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, []);
  });

  test('a connection that is waiting for reconnect still counts as using the account', async () => {
    await connectOrg(new ObjectId(), {
      googleSub: 'sub-3',
      googleEmail: 'three@example.com',
      fields: { needsReconnect: true, needsReconnectReason: 'revoked' },
    });
    partialGrant('sub-3', 'three@example.com');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, []);
  });

  test('an older connection without googleSub is matched by email (any case)', async () => {
    await connectOrg(new ObjectId(), { googleSub: null, googleEmail: 'Legacy@Example.com' });
    partialGrant('sub-4', 'legacy@example.com');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, []);
  });

  test('an account no org uses is dropped at Google', async () => {
    // A disconnected org (no refresh token) on the same account does not count
    await GscConnection.create({ organizationId: new ObjectId(), googleSub: 'sub-5', googleEmail: 'five@example.com', persistData: true });
    await connectOrg(new ObjectId(), { googleSub: 'sub-other', googleEmail: 'other@example.com' });
    partialGrant('sub-5', 'five@example.com');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, ['acc-new']);
  });

  test('an unverifiable id_token means an unknown account: nothing is revoked', async () => {
    await connectOrg(new ObjectId());
    partialGrant('sub-6', 'six@example.com');
    fake.idError = new Error('Wrong recipient');
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, []);
  });

  test('no offline access follows the same rule', async () => {
    await connectOrg(new ObjectId(), { googleSub: 'sub-7', googleEmail: 'seven@example.com' });
    partialGrant('sub-7', 'seven@example.com', { scope: `${GSC_SCOPE} openid email` });
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'GSC_EXCHANGE_FAILED');
    assert.deepEqual(fake.revoked, [], 'shared account kept');

    partialGrant('sub-8', 'eight@example.com', { scope: `${GSC_SCOPE} openid email` });
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'GSC_EXCHANGE_FAILED');
    assert.deepEqual(fake.revoked, ['acc-new'], 'unused account dropped');
  });

  test('a scope-denied grant with a refresh token but no access token is dropped by its refresh token', async () => {
    partialGrant('sub-9', 'nine@example.com', { refresh: 'R-new' });
    fake.tokens.access_token = null;
    await assert.rejects(gsc.exchangeCode('code'), (err) => err.code === 'SCOPE_DENIED');
    assert.deepEqual(fake.revoked, ['R-new']);
  });

  test('a full grant still exchanges and returns the verified identity', async () => {
    await connectOrg(new ObjectId(), { googleSub: 'sub-10', googleEmail: 'ten@example.com' });
    partialGrant('sub-10', 'ten@example.com', { scope: `${GSC_SCOPE} openid email`, refresh: 'R10' });
    const ex = await gsc.exchangeCode('code');
    assert.equal(ex.googleSub, 'sub-10');
    assert.equal(ex.googleEmail, 'ten@example.com');
    assert.equal(ex.tokens.refresh_token, 'R10');
    assert.deepEqual(fake.revoked, []);
  });
});
