/**
 * Sites / GSC fix pass, group BE-B, round 5 (gscService).
 *
 *  - R5: a server-side 403, the Search Console API disabled (or blocked) for
 *    the Google Cloud project of the OAuth client (errors[].reason
 *    accessNotConfigured, details[].reason SERVICE_DISABLED or
 *    API_KEY_SERVICE_BLOCKED, or the "has not been used in project" text),
 *    is GSC_UPSTREAM with reason 'server_config', gets the same once-an-hour
 *    ops alert as R4-1, and stops the org in the sweep. A per-property 403
 *    stays GSC_PROPERTY_FORBIDDEN, with no alert.
 *
 * googleapis is faked (no network); Mongo is in-memory.
 *
 *   node --test tests/sitesFixBeBR5.test.js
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
}
resetFake();

class FakeOAuth2 extends EventEmitter {
  setCredentials(c) { this.credentials = c; }
  async revokeToken() {}
  async refreshAccessToken() {
    fake.refreshCalls++;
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
const NOW = new Date('2026-08-07T12:00:00Z');

const DISABLED_TEXT = 'Google Search Console API has not been used in project 123456789 before or it is disabled. '
  + 'Enable it by visiting https://console.developers.google.com/apis/api/searchconsole.googleapis.com/overview?project=123456789 then retry.';

// The gaxios error Google returns when the API is off for the project.
function apiDisabledError({ reason = 'accessNotConfigured', detailReason = 'SERVICE_DISABLED' } = {}) {
  const errors = [{ message: DISABLED_TEXT, domain: 'usageLimits', reason }];
  return Object.assign(new Error(DISABLED_TEXT), {
    status: 403,
    code: 403,
    errors,
    response: {
      status: 403,
      data: {
        error: {
          code: 403,
          message: DISABLED_TEXT,
          errors,
          status: 'PERMISSION_DENIED',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: detailReason,
            domain: 'googleapis.com',
            metadata: { service: 'searchconsole.googleapis.com', consumer: 'projects/123456789' },
          }],
        },
      },
    },
  });
}

// The 403 Google returns when this account cannot open the property.
function propertyForbiddenError() {
  const text = "User does not have sufficient permission for site 'sc-domain:x.test'. See also: https://support.google.com/webmasters/answer/2451999.";
  const errors = [{ message: text, domain: 'global', reason: 'forbidden' }];
  return Object.assign(new Error(text), {
    status: 403,
    code: 403,
    errors,
    response: { status: 403, data: { error: { code: 403, message: text, errors, status: 'PERMISSION_DENIED' } } },
  });
}

async function connectOrg(orgId, extra = {}) {
  return GscConnection.create({
    organizationId: orgId,
    accessToken: GscConnection.encrypt('access-1'),
    refreshToken: GscConnection.encrypt(extra.rawRefresh || 'refresh-1'),
    googleEmail: extra.googleEmail || 'owner@example.com',
    googleSub: extra.googleSub || 'sub-1',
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
    url: `https://r5s${propN}.test/`,
    gscPropertyId: `sc-domain:r5s${propN}.test`,
    gscPropertyType: 'DOMAIN',
    verified: true,
  });
}

async function flagOf(orgId) {
  const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
  return { needsReconnect: conn.needsReconnect, reason: conn.needsReconnectReason ?? null };
}

/** Collect console.error ALERT lines while fn runs. */
async function captureAlerts(fn) {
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
  console.warn = () => {};
  await clear();
});

afterEach(() => {
  console.warn = origWarn;
});

describe('R5 classification of a 403', () => {
  test('the API disabled for the project is GSC_UPSTREAM; a per-property 403 stays GSC_PROPERTY_FORBIDDEN', () => {
    const table = [
      [apiDisabledError(), 'GSC_UPSTREAM'],
      [apiDisabledError({ reason: 'forbidden', detailReason: 'SERVICE_DISABLED' }), 'GSC_UPSTREAM'],
      [apiDisabledError({ reason: 'forbidden', detailReason: 'API_KEY_SERVICE_BLOCKED' }), 'GSC_UPSTREAM'],
      // Only the text survived (a plain Error with the status)
      [{ message: DISABLED_TEXT, code: 403 }, 'GSC_UPSTREAM'],
      [{ message: 'denied', code: 403, errors: [{ reason: 'accessNotConfigured' }] }, 'GSC_UPSTREAM'],
      // The user's account cannot open the property
      [propertyForbiddenError(), 'GSC_PROPERTY_FORBIDDEN'],
      [{ message: 'denied', code: 403, errors: [{ reason: 'forbidden' }] }, 'GSC_PROPERTY_FORBIDDEN'],
      [{ message: 'nope', response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'nope' } } } }, 'GSC_PROPERTY_FORBIDDEN'],
      // Quota still wins over a plain 403
      [{ message: 'slow', code: 403, errors: [{ reason: 'rateLimitExceeded' }] }, 'GSC_QUOTA'],
    ];
    for (const [err, code] of table) {
      assert.equal(gsc.classifyGoogleError(err), code, JSON.stringify(err.response?.data || err.message));
    }
  });
});

describe('R5 the API disabled for the project is a server config problem', () => {
  test('a data call: GSC_UPSTREAM with reason server_config, plain message, one alert, no reconnect flag', async () => {
    const orgs = [new ObjectId(), new ObjectId()];
    await connectOrg(orgs[0]);
    await connectOrg(orgs[1], { rawRefresh: 'refresh-b', googleSub: 'sub-b', googleEmail: 'b@example.com' });
    fake.queryError = apiDisabledError();

    const alerts = await captureAlerts(async () => {
      for (const o of orgs) {
        await assert.rejects(gsc.getOverviewData(o, 'sc-domain:a.test', '28d', { now: NOW, fresh: true }), (err) => {
          assert.equal(err.code, 'GSC_UPSTREAM');
          assert.equal(err.reason, 'server_config');
          assert.equal(err.message, gsc.gscErrorMessage('GSC_UPSTREAM'));
          assert.doesNotMatch(err.message, /has not been used/);
          return true;
        });
        await assert.rejects(gsc.getTopPages(o, 'sc-domain:a.test', '28d'),
          (err) => err.code === 'GSC_UPSTREAM' && err.reason === 'server_config');
      }
    });
    assert.equal(alerts.length, 1, 'the R4-1 alert, once an hour, not once per org or call');
    assert.match(alerts[0], /Search Console API is enabled/);
    assert.match(alerts[0], /has not been used in project/, 'the raw Google text is in the log detail');
    assert.equal(fake.refreshCalls, 0, 'a 403 is not checked with a token refresh');
    for (const o of orgs) assert.deepEqual(await flagOf(o), { needsReconnect: false, reason: null });
  });

  test('listProperties maps it the same way', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.listError = apiDisabledError({ reason: 'forbidden' });
    const alerts = await captureAlerts(async () => {
      await assert.rejects(gsc.listProperties(orgId, { fresh: true }),
        (err) => err.code === 'GSC_UPSTREAM' && err.reason === 'server_config');
    });
    assert.equal(alerts.length, 1);
    assert.equal((await flagOf(orgId)).needsReconnect, false);
  });

  test('a per-property 403 stays GSC_PROPERTY_FORBIDDEN with no alert', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = propertyForbiddenError();
    const alerts = await captureAlerts(async () => {
      await assert.rejects(gsc.getOverviewData(orgId, 'sc-domain:x.test', '28d', { now: NOW }), (err) => {
        assert.equal(err.code, 'GSC_PROPERTY_FORBIDDEN');
        assert.equal(err.reason, undefined);
        return true;
      });
    });
    assert.equal(alerts.length, 0);
    assert.equal((await flagOf(orgId)).needsReconnect, false);
  });
});

describe('R5 background sync', () => {
  const origTier = tierService.getOrgTierConfig;
  before(() => {
    tierService.getOrgTierConfig = async () => ({ tier: 'pro', config: { sitesSyncFrequency: 'daily', maxSites: 10 } });
  });
  after(() => {
    tierService.getOrgTierConfig = origTier;
  });

  test('refreshSiteStats records GSC_UPSTREAM with reason server_config, not the property message', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const site = await makeSite(orgId);
    fake.queryError = apiDisabledError();
    let result;
    await captureAlerts(async () => {
      result = await gsc.refreshSiteStats(site._id, { now: NOW });
    });
    assert.deepEqual(result, { status: 'failed', code: 'GSC_UPSTREAM', reason: 'server_config' });
    const s = await Site.findById(site._id).lean();
    assert.equal(s.syncStatus, 'error');
    assert.equal(s.syncErrorCode, 'GSC_UPSTREAM');
    assert.equal(s.syncError, gsc.gscErrorMessage('GSC_UPSTREAM'));
    assert.notEqual(s.syncError, gsc.gscErrorMessage('GSC_PROPERTY_FORBIDDEN'));
  });

  test('the sweep stops each org after one such failure and alerts once', async () => {
    const orgA = new ObjectId();
    const orgB = new ObjectId();
    await connectOrg(orgA);
    await connectOrg(orgB, { rawRefresh: 'refresh-b', googleSub: 'sub-b', googleEmail: 'b@example.com' });
    for (let i = 0; i < 3; i++) await makeSite(orgA);
    await makeSite(orgB);
    fake.queryError = apiDisabledError();

    let result;
    const alerts = await captureAlerts(async () => {
      result = await gsc.sweepDueSiteStats({ now: NOW, concurrency: 1 });
    });
    assert.deepEqual(result, { due: 4, refreshed: 0, failed: 2, skipped: 2 });
    assert.equal(alerts.length, 1);
    assert.equal((await flagOf(orgA)).needsReconnect, false);
    assert.equal((await flagOf(orgB)).needsReconnect, false);
  });

  test('a per-property 403 in the sweep does not stop the org', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    for (let i = 0; i < 2; i++) await makeSite(orgId);
    fake.queryError = propertyForbiddenError();
    const result = await gsc.sweepDueSiteStats({ now: NOW, concurrency: 1 });
    assert.deepEqual(result, { due: 2, refreshed: 0, failed: 2, skipped: 0 });
  });
});
