/**
 * Sites / GSC fix pass, group BE-B (gscService + GscPeriodStat).
 *
 * Every number is checked on synthetic GSC data with a known answer:
 * a flat site has a flat trend, "28 days" is 28 days, a page that lost all
 * its traffic is the worst decline, CTR = clicks / impressions.
 * googleapis is faked (no network); Mongo is in-memory.
 *
 *   node --test tests/sitesFixBeB.test.js
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY
  || 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';

// ─── Fake googleapis ───────────────────────────────────────────────────────

const { google } = require('googleapis');

const fake = {
  handler: () => ({ rows: [] }),
  sites: [],
  calls: [],
  clients: 0,
  revoked: [],
  tokens: null,
  idPayload: null,
  listError: null,
  queryError: null,
  emitTokens: null,
  onQuery: null,
};

function resetFake() {
  fake.handler = () => ({ rows: [] });
  fake.sites = [];
  fake.calls = [];
  fake.clients = 0;
  fake.revoked = [];
  fake.tokens = null;
  fake.idPayload = null;
  fake.listError = null;
  fake.queryError = null;
  fake.emitTokens = null;
  fake.onQuery = null;
}

class FakeOAuth2 extends EventEmitter {
  constructor() {
    super();
    fake.clients++;
  }
  setCredentials(c) { this.credentials = c; }
  generateAuthUrl(opts) {
    fake.lastAuthOpts = opts;
    return `https://accounts.google.test/o/oauth2/auth?state=${encodeURIComponent(opts.state)}`;
  }
  async getToken() { return { tokens: fake.tokens }; }
  async verifyIdToken() { return { getPayload: () => fake.idPayload }; }
  async revokeToken(t) { fake.revoked.push(t); }
}

google.auth.OAuth2 = FakeOAuth2;
google.searchconsole = ({ auth }) => ({
  sites: {
    list: async () => {
      if (fake.listError) throw fake.listError;
      return { data: { siteEntry: fake.sites } };
    },
  },
  searchanalytics: {
    query: async ({ siteUrl, requestBody }) => {
      fake.calls.push({ siteUrl, requestBody });
      if (fake.emitTokens) auth.emit('tokens', fake.emitTokens);
      if (fake.onQuery) await fake.onQuery({ siteUrl, requestBody });
      if (fake.queryError) throw fake.queryError;
      return { data: fake.handler({ siteUrl, requestBody }) };
    },
  },
});

const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const GscConnection = require('../src/models/GscConnection');
const Site = require('../src/models/Site');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Organization = require('../src/models/Organization');
const tierService = require('../src/services/tierService');
const gsc = require('../src/services/gscService');

const { ObjectId } = mongoose.Types;
const DAY = 86400000;

// ─── Synthetic GSC data ────────────────────────────────────────────────────

function daysBetween(start, end) {
  const out = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += DAY) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Aggregating fake of searchanalytics.query over a per-day dataset.
 * dataset(page, date) -> { clicks, impressions, position } | null (no row).
 * keywordOf(page) gives one query per page for ['query'] / ['page','query'].
 */
function makeHandler(dataset, pages, keywordOf = (p) => `kw${p}`) {
  return ({ requestBody }) => {
    const { startDate, endDate } = requestBody;
    const dims = requestBody.dimensions || [];
    const agg = new Map();
    for (const day of daysBetween(startDate, endDate)) {
      for (const p of pages) {
        const v = dataset(p, day);
        if (!v || !v.impressions) continue;
        let keys;
        if (dims.length === 0) keys = [];
        else if (dims[0] === 'date') keys = [day];
        else if (dims[0] === 'page' && dims[1] === 'query') keys = [p, keywordOf(p)];
        else if (dims[0] === 'page') keys = [p];
        else if (dims[0] === 'query') keys = [keywordOf(p)];
        else continue;
        const k = JSON.stringify(keys);
        const a = agg.get(k) || { keys, clicks: 0, impressions: 0, posW: 0 };
        a.clicks += v.clicks;
        a.impressions += v.impressions;
        a.posW += v.position * v.impressions;
        agg.set(k, a);
      }
    }
    const rows = [...agg.values()].map((a) => ({
      keys: a.keys,
      clicks: a.clicks,
      impressions: a.impressions,
      ctr: a.impressions ? a.clicks / a.impressions : 0,
      position: a.impressions ? a.posW / a.impressions : 0,
    }));
    if (dims[0] === 'date') rows.sort((x, y) => (x.keys[0] < y.keys[0] ? -1 : 1));
    else rows.sort((x, y) => y.clicks - x.clicks);
    return { rows: rows.slice(0, requestBody.rowLimit || 1000) };
  };
}

const NOW = new Date('2026-08-07T12:00:00Z'); // Pacific Aug 7 -> latest final day Aug 4
const END = '2026-08-04';

async function connectOrg(orgId, extra = {}) {
  return GscConnection.create({
    organizationId: orgId,
    accessToken: GscConnection.encrypt('access-1'),
    refreshToken: GscConnection.encrypt(extra.rawRefresh || 'refresh-1'),
    googleEmail: extra.googleEmail || 'owner@example.com',
    googleSub: extra.googleSub || 'sub-1',
    ...extra.fields,
  });
}

/** The sweep ignores sites of orgs that no longer exist, so tests create the org. */
async function ensureOrg(orgId) {
  await Organization.updateOne(
    { _id: orgId },
    { $setOnInsert: { name: 'Test org', slug: `test-${orgId}`, ownerId: new ObjectId() } },
    { upsert: true }
  );
}

let propN = 0;
async function makeSite(orgId, extra = {}) {
  propN++;
  if (!extra.noOrg) await ensureOrg(orgId);
  return Site.create({
    organizationId: orgId,
    workspaceId: extra.workspaceId || new ObjectId(),
    url: `https://s${propN}.test/`,
    gscPropertyId: extra.gscPropertyId || `sc-domain:s${propN}.test`,
    gscPropertyType: 'DOMAIN',
    verified: true,
    ...extra.fields,
  });
}

before(async () => {
  await connect();
}, { timeout: 180000 });

after(async () => {
  await disconnect();
});

beforeEach(async () => {
  resetFake();
  await clear();
});

// ─── S1 / S6: OAuth state ─────────────────────────────────────────────────

describe('S1/S6 OAuth state', () => {
  const orgId = new ObjectId();
  const userId = new ObjectId();

  function stateOf(authUrl) {
    return decodeURIComponent(new URL(authUrl).searchParams.get('state'));
  }

  test('generateAuthUrl binds org, user, nonce and a 10-minute expiry', () => {
    const before = Date.now();
    const { authUrl, nonce } = gsc.generateAuthUrl(orgId, '7', { userId, returnOrigin: 'https://seo.agency.test' });
    assert.match(nonce, /^[0-9a-f]{32}$/);
    const payload = gsc.verifyState(stateOf(authUrl), { nonce });
    assert.equal(payload.orgId, String(orgId));
    assert.equal(payload.userId, String(userId));
    assert.equal(payload.workspaceNumber, '7');
    assert.equal(payload.returnOrigin, 'https://seo.agency.test');
    assert.ok(payload.exp >= before + 10 * 60 * 1000 - 5 && payload.exp <= Date.now() + 10 * 60 * 1000);
    assert.equal(fake.lastAuthOpts.access_type, 'offline');
    assert.match(fake.lastAuthOpts.prompt, /select_account/);
  });

  test('generateAuthUrl refuses to sign a state without a user', () => {
    assert.throws(() => gsc.generateAuthUrl(orgId, '7', {}), /userId/);
  });

  test('verifyState rejects bad format, signature, nonce and expiry with GSC_BAD_STATE', () => {
    const { authUrl, nonce } = gsc.generateAuthUrl(orgId, '7', { userId });
    const state = stateOf(authUrl);
    const [encoded, mac] = state.split('.');
    const forged = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(encoded, 'base64url').toString()), orgId: String(new ObjectId()),
    })).toString('base64url');
    const cases = [
      ['garbage', 'garbage', { nonce }],
      ['three parts', `${state}.x`, { nonce }],
      ['non-hex mac', `${encoded}.${'z'.repeat(64)}`, { nonce }],
      ['forged payload', `${forged}.${mac}`, { nonce }],
      ['missing nonce', state, {}],
      ['wrong nonce', state, { nonce: 'f'.repeat(32) }],
      ['expired', state, { nonce, now: Date.now() + 11 * 60 * 1000 }],
      ['not a string', null, { nonce }],
    ];
    for (const [label, s, opts] of cases) {
      assert.throws(() => gsc.verifyState(s, opts), (err) => err.code === 'GSC_BAD_STATE', label);
    }
  });

  test('the state MAC uses its own key, not the raw token encryption key', () => {
    const { authUrl } = gsc.generateAuthUrl(orgId, '7', { userId });
    const [encoded, mac] = stateOf(authUrl).split('.');
    const rawKeyMac = crypto.createHmac('sha256', process.env.GSC_TOKEN_ENCRYPTION_KEY).update(encoded).digest('hex');
    assert.notEqual(mac, rawKeyMac);
  });

  test('decodeStateOrigin checks the MAC and returns the white-label origin', () => {
    const { authUrl } = gsc.generateAuthUrl(orgId, '7', { userId, returnOrigin: 'https://seo.agency.test' });
    assert.equal(gsc.decodeStateOrigin(stateOf(authUrl)), 'https://seo.agency.test');
    const plain = gsc.generateAuthUrl(orgId, '7', { userId });
    assert.equal(gsc.decodeStateOrigin(stateOf(plain.authUrl)), null);
    assert.throws(() => gsc.decodeStateOrigin('abc.def'), (err) => err.code === 'GSC_BAD_STATE');
  });

  test('exchangeCodeAndStore only takes a verified payload of the same user', async () => {
    await assert.rejects(gsc.exchangeCodeAndStore('code', 'raw-state-string', String(userId)),
      (err) => err.code === 'GSC_BAD_STATE');
    const payload = { orgId: String(orgId), workspaceNumber: '7', userId: String(userId) };
    await assert.rejects(gsc.exchangeCodeAndStore('code', payload, String(new ObjectId())),
      (err) => err.code === 'GSC_BAD_STATE');
  });
});

// ─── C2 / L5 / S12: connection lifecycle ──────────────────────────────────

describe('C2/L5/S12 connection lifecycle', () => {
  const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
  function grant(refresh, sub, email) {
    fake.tokens = { access_token: `acc-${refresh}`, refresh_token: refresh, scope: `${GSC_SCOPE} openid email`, expiry_date: Date.now() + 3600e3, id_token: 'idt' };
    fake.idPayload = { sub, email };
  }
  const userId = String(new ObjectId());

  test('C2: storage opt-out survives disconnect and reconnect', async () => {
    const orgId = new ObjectId();
    const payload = { orgId: String(orgId), workspaceNumber: '1', userId };
    grant('R1', 'sub-1', 'a@x.test');
    await gsc.exchangeCodeAndStore('code', payload, userId);
    await GscConnection.updateOne({ organizationId: orgId }, { $set: { persistData: false } });

    await gsc.revokeAndDisconnect(orgId);
    const off = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.ok(off, 'the document is kept');
    assert.equal(off.persistData, false);
    assert.equal(off.refreshToken, undefined);
    assert.equal(off.accessToken, undefined);
    assert.equal(off.googleEmail, null);
    assert.equal(gsc.isConnected(off), false);

    grant('R2', 'sub-1', 'a@x.test');
    const res = await gsc.exchangeCodeAndStore('code', payload, userId);
    assert.equal(res.previous, null, 'nothing to revoke after a disconnect');
    const back = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(back.persistData, false, 'reconnect keeps the opt-out');
    assert.equal(gsc.isConnected(back), true);
    assert.equal(back.googleSub, 'sub-1');
  });

  test('L5: switching accounts returns the previous grant; revoke only when the account changed', async () => {
    const orgId = new ObjectId();
    const payload = { orgId: String(orgId), workspaceNumber: '1', userId };
    grant('R1', 'sub-1', 'a@x.test');
    await gsc.exchangeCodeAndStore('code', payload, userId);

    // Same Google account again: never revoke (it would kill the new token)
    grant('R1b', 'sub-1', 'a@x.test');
    const same = await gsc.exchangeCodeAndStore('code', payload, userId);
    assert.deepEqual(same.previous, { refreshToken: 'R1', googleSub: 'sub-1', googleEmail: 'a@x.test' });
    assert.deepEqual(await gsc.revokePreviousGrant(orgId, same.previous, same), { revoked: false, reason: 'same_account' });

    // Different account: the old grant is revoked after the new one is stored
    grant('R2', 'sub-2', 'b@x.test');
    const switched = await gsc.exchangeCodeAndStore('code', payload, userId);
    assert.equal(switched.previous.refreshToken, 'R1b');
    const stored = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(GscConnection.decrypt(stored.refreshToken), 'R2');
    assert.deepEqual(await gsc.revokePreviousGrant(orgId, switched.previous, switched), { revoked: true });
    assert.deepEqual(fake.revoked, ['R1b']);
  });

  test('S12: a Google account shared with another org is never revoked', async () => {
    const orgA = new ObjectId();
    const orgB = new ObjectId();
    await connectOrg(orgB, { rawRefresh: 'RB', googleSub: 'sub-1', googleEmail: 'a@x.test' });
    grant('RA', 'sub-1', 'a@x.test');
    await gsc.exchangeCodeAndStore('code', { orgId: String(orgA), userId }, userId);

    // Switch org A to another account: old (shared) grant must stay
    grant('RA2', 'sub-2', 'b@x.test');
    const res = await gsc.exchangeCodeAndStore('code', { orgId: String(orgA), userId }, userId);
    assert.deepEqual(await gsc.revokePreviousGrant(orgA, res.previous, res), { revoked: false, reason: 'shared' });

    // Plain disconnect of org B (sub-1) after A moved away: not shared any more
    await gsc.revokeAndDisconnect(orgB);
    assert.deepEqual(fake.revoked, ['RB']);

    // Disconnect while shared: local tokens cleared, Google grant kept
    const orgC = new ObjectId();
    await connectOrg(orgC, { rawRefresh: 'RC', googleSub: 'sub-2', googleEmail: 'b@x.test' });
    await gsc.revokeAndDisconnect(orgC);
    assert.deepEqual(fake.revoked, ['RB'], 'org A still uses sub-2');
    assert.equal(gsc.isConnected(await GscConnection.findOne({ organizationId: orgC }).lean()), false);
  });

  test('L4: a successful callback clears needsReconnect', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId, { fields: { needsReconnect: true, needsReconnectAt: new Date(), needsReconnectReason: 'revoked' } });
    grant('R9', 'sub-1', 'owner@example.com');
    await gsc.exchangeCodeAndStore('code', { orgId: String(orgId), userId }, userId);
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(conn.needsReconnect, false);
    assert.equal(conn.needsReconnectAt ?? null, null);
    assert.equal(conn.needsReconnectReason ?? null, null);
  });
});

// ─── L4 / L8: Google error classification ─────────────────────────────────

describe('L4 error classification', () => {
  test('classifyGoogleError maps every failure class', () => {
    const table = [
      [{ message: 'invalid_grant', response: { status: 400, data: { error: 'invalid_grant' } } }, 'GSC_REVOKED'],
      [{ message: 'Unauthorized', response: { status: 401, data: { error: { status: 'UNAUTHENTICATED' } } } }, 'GSC_REVOKED'],
      [{ message: 'denied', code: 403, errors: [{ reason: 'forbidden' }] }, 'GSC_PROPERTY_FORBIDDEN'],
      [{ message: 'slow', code: 403, errors: [{ reason: 'rateLimitExceeded' }] }, 'GSC_QUOTA'],
      [{ message: 'busy', response: { status: 429 } }, 'GSC_QUOTA'],
      [{ message: 'x', response: { status: 429, data: { error: { status: 'RESOURCE_EXHAUSTED' } } } }, 'GSC_QUOTA'],
      [{ message: 'boom', response: { status: 503 } }, 'GSC_UPSTREAM'],
      [{ message: 'socket hang up', code: 'ECONNRESET' }, 'GSC_UPSTREAM'],
      [Object.assign(new Error('x'), { code: 'GSC_NOT_CONNECTED' }), 'GSC_NOT_CONNECTED'],
    ];
    for (const [err, code] of table) assert.equal(gsc.classifyGoogleError(err), code, JSON.stringify(err));
  });

  test('a revoked grant flags the connection and later calls fail fast', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } } });

    await assert.rejects(gsc.getOverviewData(orgId, 'sc-domain:r.test', '28d', { now: NOW }), (err) => {
      assert.equal(err.code, 'GSC_REVOKED');
      assert.doesNotMatch(err.message, /invalid_grant|Token has been/);
      return true;
    });
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(conn.needsReconnect, true);
    assert.equal(conn.needsReconnectReason, 'revoked');
    assert.ok(conn.needsReconnectAt instanceof Date);

    const callsBefore = fake.calls.length;
    await assert.rejects(gsc.getTopPages(orgId, 'sc-domain:r.test', '28d'), (err) => err.code === 'GSC_REVOKED');
    assert.equal(fake.calls.length, callsBefore, 'no Google call while a reconnect is needed');
  });

  test('listProperties maps quota and forbidden errors, and not connected', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.listError = Object.assign(new Error('Quota'), { response: { status: 429 } });
    await assert.rejects(gsc.listProperties(orgId, { fresh: true }), (err) => err.code === 'GSC_QUOTA');
    fake.listError = Object.assign(new Error('nope'), { code: 403, errors: [{ reason: 'forbidden' }] });
    await assert.rejects(gsc.listProperties(orgId, { fresh: true }), (err) => err.code === 'GSC_PROPERTY_FORBIDDEN');
    await assert.rejects(gsc.listProperties(new ObjectId()), (err) => err.code === 'GSC_NOT_CONNECTED');
  });

  test('listProperties is cached per org and can be bypassed with fresh', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.sites = [{ siteUrl: 'sc-domain:a.test', permissionLevel: 'siteOwner' }];
    assert.equal((await gsc.listProperties(orgId)).length, 1);
    fake.sites = [];
    assert.equal((await gsc.listProperties(orgId)).length, 1, 'cached');
    assert.equal((await gsc.listProperties(orgId, { fresh: true })).length, 0, 'fresh');
  });

  test('L8: a failed token save after a refresh does not crash the process', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const origUpdateOne = GscConnection.updateOne;
    GscConnection.updateOne = async () => { throw new Error('mongo failover'); };
    try {
      fake.emitTokens = { access_token: 'new-access', expiry_date: Date.now() + 3600e3 };
      fake.handler = () => ({ rows: [] });
      await gsc.getKeywordStats(orgId, 'sc-domain:l8.test', 'kw', '28d');
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      GscConnection.updateOne = origUpdateOne;
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);

    // And when the write works, the refreshed token is stored
    await gsc.getKeywordStats(orgId, 'sc-domain:l8.test', 'kw2', '28d');
    await new Promise((r) => setTimeout(r, 50));
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    assert.equal(GscConnection.decrypt(conn.accessToken), 'new-access');
  });
});

// ─── S4: bounded cache ────────────────────────────────────────────────────

describe('S4 bounded cache', () => {
  test('unknown dateRange values share the 28d cache entry', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    await gsc.getOverviewData(orgId, 'sc-domain:s4.test', '28d');
    const calls = fake.calls.length;
    await gsc.getOverviewData(orgId, 'sc-domain:s4.test', '28d-1');
    await gsc.getOverviewData(orgId, 'sc-domain:s4.test', '28d-2');
    assert.equal(fake.calls.length, calls, 'no new Google calls for junk ranges');
  });

  test('the cache never grows past its cap', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = () => ({ rows: [{ keys: ['q'], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }] });
    for (let i = 0; i < gsc.CACHE_MAX_ENTRIES + 60; i++) {
      await gsc.getKeywordStats(orgId, 'sc-domain:s4.test', `kw-${i}`, '28d');
    }
    assert.ok(gsc._cacheSize() <= gsc.CACHE_MAX_ENTRIES, `size ${gsc._cacheSize()}`);
  });
});

// ─── D5 / D13: date windows ───────────────────────────────────────────────

describe('D5/D13 date windows', () => {
  test('an N-day range covers exactly N days ending at Pacific today minus 3', () => {
    for (const [range, n] of [['7d', 7], ['28d', 28], ['3m', 90], ['6m', 180], ['12m', 365]]) {
      const w = gsc.parseDateRange(range, NOW);
      assert.equal(w.endDate, END, range);
      assert.equal(daysBetween(w.startDate, w.endDate).length, n, range);
    }
  });

  test('the end day follows the Pacific date, so 03:00 UTC is still "yesterday"', () => {
    assert.equal(gsc.parseDateRange('28d', new Date('2026-08-07T03:00:00Z')).endDate, '2026-08-03');
    // Summer (PDT, UTC-7): the Pacific day starts at 07:00 UTC
    assert.equal(gsc.parseDateRange('28d', new Date('2026-08-07T06:59:00Z')).endDate, '2026-08-03');
    assert.equal(gsc.parseDateRange('28d', new Date('2026-08-07T07:00:00Z')).endDate, '2026-08-04');
    // Winter (PST, UTC-8): the Pacific day starts at 08:00 UTC
    assert.equal(gsc.parseDateRange('7d', new Date('2026-12-10T07:30:00Z')).endDate, '2026-12-06');
    assert.equal(gsc.parseDateRange('7d', new Date('2026-12-10T08:00:00Z')).endDate, '2026-12-07');
  });

  test('unknown ranges fall back to 28 days', () => {
    assert.equal(gsc.normalizeDateRange('28d-1'), '28d');
    assert.equal(gsc.normalizeDateRange('__proto__'), '28d');
    assert.equal(gsc.normalizeDateRange('3m'), '3m');
  });
});

// ─── D2 / D12 / D3b: overview ─────────────────────────────────────────────

describe('D2/D12 overview totals', () => {
  test('CTR is clicks / impressions and position is impression-weighted, matching the card', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const weekday = (p, d) => {
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      return dow === 0 || dow === 6
        ? { clicks: 8, impressions: 400, position: 18 }
        : { clicks: 30, impressions: 1000, position: 12 };
    };
    fake.handler = makeHandler(weekday, ['/']);
    const site = await makeSite(orgId);
    const ov = await gsc.getOverviewData(orgId, site.gscPropertyId, '28d', { now: NOW });

    // Ground truth: 20 weekdays + 8 weekend days in any 28-day window
    const clicks = 20 * 30 + 8 * 8;
    const impressions = 20 * 1000 + 8 * 400;
    assert.equal(ov.totals.clicks, clicks);
    assert.equal(ov.totals.impressions, impressions);
    assert.equal(ov.totals.ctr, +((clicks / impressions) * 100).toFixed(2));
    assert.equal(ov.totals.position, +((20 * 1000 * 12 + 8 * 400 * 18) / impressions).toFixed(1));
    assert.deepEqual(ov.range, { startDate: '2026-07-08', endDate: END });
    assert.equal(ov.timeSeries.dates.length, 28);

    // Equal preceding window, same weekly pattern -> same totals
    assert.deepEqual(ov.previousRange, { startDate: '2026-06-10', endDate: '2026-07-07' });
    assert.equal(ov.previousTotals.clicks, clicks);
    assert.equal(ov.previousTotals.ctr, ov.totals.ctr);

    // Card snapshot agrees with the detail view
    await gsc.refreshSiteStats(site._id, { now: NOW });
    const s = (await Site.findById(site._id).lean()).snapshotStats;
    assert.equal(s.clicks, ov.totals.clicks);
    assert.equal(s.ctr, ov.totals.ctr);
    assert.equal(s.position, ov.totals.position);
  });

  test('one spike day does not get averaged away', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const spikeDay = '2026-07-25';
    fake.handler = makeHandler((p, d) => (d === spikeDay
      ? { clicks: 1200, impressions: 20000, position: 3 }
      : { clicks: 2, impressions: 500, position: 25 }), ['/']);
    const ov = await gsc.getOverviewData(orgId, 'sc-domain:spike.test', '28d', { now: NOW });
    const clicks = 1200 + 27 * 2;
    const impressions = 20000 + 27 * 500;
    assert.equal(ov.totals.ctr, +((clicks / impressions) * 100).toFixed(2));
    assert.ok(ov.totals.ctr > 3.5, `weighted CTR ${ov.totals.ctr}`);
  });

  test('D3b: missing days are zero-filled with no position; previousTotals null without history', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    // Data only on even days of the current window, nothing before it
    fake.handler = makeHandler((p, d) => (d >= '2026-07-08' && Number(d.slice(-2)) % 2 === 0
      ? { clicks: 10, impressions: 100, position: 4 } : null), ['/']);
    const ov = await gsc.getOverviewData(orgId, 'sc-domain:gaps.test', '28d', { now: NOW });
    assert.equal(ov.timeSeries.dates.length, 28);
    assert.deepEqual(ov.timeSeries.dates, daysBetween('2026-07-08', END));
    const odd = ov.timeSeries.dates.findIndex((d) => Number(d.slice(-2)) % 2 === 1);
    assert.equal(ov.timeSeries.clicks[odd], 0);
    assert.equal(ov.timeSeries.impressions[odd], 0);
    assert.equal(ov.timeSeries.position[odd], null);
    assert.equal(ov.previousTotals, null);
  });
});

// ─── D1: declining pages ──────────────────────────────────────────────────

describe('D1 declining pages', () => {
  test('vanished and 30%-down pages are found and ranked by clicks lost', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const recentStart = '2026-07-29'; // last 7 days: Jul 29 .. Aug 4
    const dataset = (p, d) => {
      const recent = d >= recentStart;
      switch (p) {
        case '/gone': return recent ? null : { clicks: 20, impressions: 400, position: 5 };
        case '/halved': return { clicks: recent ? 5 : 10, impressions: 200, position: 6 };
        case '/down30': return { clicks: recent ? 7 : 10, impressions: 200, position: 6 };
        case '/tiny': return d === '2026-07-15' ? { clicks: 2, impressions: 3, position: 40 } : { clicks: 0, impressions: 1, position: 40 };
        case '/flat': return { clicks: 10, impressions: 200, position: 6 };
        default: return null;
      }
    };
    fake.handler = makeHandler(dataset, ['/gone', '/halved', '/down30', '/tiny', '/flat']);
    const r = await gsc.getDecliningPages(orgId, 'sc-domain:d1.test', { now: NOW });

    assert.deepEqual(r.pages.map((p) => p.page), ['/gone', '/halved', '/down30']);
    const [gone, halved, down30] = r.pages;
    assert.equal(gone.clicksLost, 140); // 20/day * 7
    assert.equal(gone.clicks7, 0);
    assert.equal(gone.delta, -100);
    assert.equal(gone.clicks28, 420); // 21 baseline days * 20
    assert.equal(gone.topKeyword, 'kw/gone', 'keyword from the full window');
    assert.equal(halved.clicksLost, 35);
    assert.equal(halved.delta, -50);
    assert.equal(down30.clicksLost, 21);
    assert.equal(down30.delta, -30);
    assert.deepEqual(r.recentRange, { startDate: recentStart, endDate: END });
    assert.deepEqual(r.baselineRange, { startDate: '2026-07-08', endDate: '2026-07-28' });
  });

  test('a recent list cut at the row limit never invents a zero', () => {
    const base = [{ keys: ['/p'], clicks: 300 }];
    assert.equal(gsc.rankDecliningPages(base, [], { recentTruncated: true }).length, 0);
    assert.equal(gsc.rankDecliningPages(base, [], { recentTruncated: false }).length, 1);
  });

  test('pages under the 5 clicks/week baseline are ignored; top 50 only', () => {
    const base = [];
    for (let i = 0; i < 60; i++) base.push({ keys: [`/p${i}`], clicks: 30 + i * 3 });
    base.push({ keys: ['/small'], clicks: 14 }); // 4.7/week
    const out = gsc.rankDecliningPages(base, []);
    assert.equal(out.length, 50);
    assert.ok(!out.some((p) => p.page === '/small'));
    assert.equal(out[0].page, '/p59');
  });
});

// ─── D7: top pages keyword counts ─────────────────────────────────────────

describe('D7 top pages keyword counts', () => {
  // Round 3: exact per-page counting (one 25k-row request per page) was
  // removed for quota reasons; capped counts are "at least" values instead.
  test('counts from a capped site-wide request are flagged as lower bounds, with no per-page requests', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const counts = { '/c': 50, '/a': 20000, '/b': 10000 };
    const clicksPerQuery = { '/c': 100, '/a': 1, '/b': 1 };
    fake.handler = ({ requestBody }) => {
      const dims = requestBody.dimensions;
      const limit = requestBody.rowLimit;
      if (dims[0] === 'page' && dims.length === 1) {
        return { rows: ['/c', '/a', '/b'].map((p) => ({ keys: [p], clicks: counts[p] * clicksPerQuery[p], impressions: counts[p] * 10, ctr: 0.1, position: 5 })) };
      }
      const filter = requestBody.dimensionFilterGroups?.[0]?.filters?.[0];
      const pages = filter ? [filter.expression] : ['/c', '/a', '/b'];
      const rows = [];
      for (const p of pages) {
        for (let i = 0; i < counts[p] && rows.length < limit; i++) {
          rows.push({ keys: dims.length === 2 ? [p, `${p}-q${i}`] : [`${p}-q${i}`], clicks: clicksPerQuery[p], impressions: 10, ctr: 0.1, position: 5 });
        }
      }
      return { rows };
    };
    const r = await gsc.getTopPages(orgId, 'sc-domain:d7.test', '28d', { now: NOW });
    const byPage = Object.fromEntries(r.pages.map((p) => [p.page, p]));
    // Site-wide rows: /c 50, /a 20000, then /b cut at the 25k cap (4950)
    assert.equal(r.keywordCountsPartial, true);
    assert.equal(byPage['/c'].keywordsCount, 50);
    assert.equal(byPage['/a'].keywordsCount, 20000);
    assert.equal(byPage['/b'].keywordsCount, 4950);
    assert.ok(r.pages.every((p) => p.keywordsCountCapped === true));
    assert.equal(fake.calls.length, 2, 'no per-page requests');
  });
});

// ─── D3 / D3b / D6 / D7 / L9: snapshot ────────────────────────────────────

describe('D3/D6 snapshot (refreshSiteStats)', () => {
  async function snapshot(dataset, pages = ['/']) {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(dataset, pages);
    const site = await makeSite(orgId);
    const result = await gsc.refreshSiteStats(site._id, { now: NOW });
    const doc = await Site.findById(site._id).lean();
    return { result, s: doc.snapshotStats, doc, site, orgId };
  }

  test('a flat site gets a flat trend over exactly 28 days, with prev totals', async () => {
    const { result, s } = await snapshot(() => ({ clicks: 10, impressions: 100, position: 5 }));
    assert.deepEqual(result, { status: 'refreshed' });
    assert.deepEqual(s.clicksTrend, [40, 40, 40, 40, 40, 40, 40]);
    assert.equal(s.trendDirection, 'flat');
    assert.equal(s.clicks, 280);
    assert.equal(s.ctr, 10);
    assert.deepEqual(s.range, { startDate: '2026-07-08', endDate: END });
    assert.deepEqual(s.prev, { clicks: 280, impressions: 2800, ctr: 10, position: 5 });
    assert.equal(s.pagesCountCapped, false);
    assert.equal(s.keywordsCountCapped, false);
    assert.equal(s.notEnoughData, false);
  });

  test('a 1-click blip stays inside the 5% dead band', async () => {
    const { s } = await snapshot((p, d) => ({ clicks: d === END ? 11 : 10, impressions: 100, position: 5 }));
    assert.equal(s.trendDirection, 'flat');
  });

  test('real growth and decline are labelled', async () => {
    const up = await snapshot((p, d) => ({ clicks: d >= '2026-07-22' ? 20 : 10, impressions: 100, position: 5 }));
    assert.equal(up.s.trendDirection, 'up');
    const down = await snapshot((p, d) => ({ clicks: d >= '2026-07-22' ? 5 : 10, impressions: 100, position: 5 }));
    assert.equal(down.s.trendDirection, 'down');
  });

  test('D3b: a new site is "not enough data", not "down"; gaps do not fake a trend', async () => {
    // First data on Aug 1: only the last 4-day bucket (Aug 1..4) has clicks
    const young = await snapshot((p, d) => (d >= '2026-08-01' ? { clicks: 10, impressions: 100, position: 5 } : null));
    assert.deepEqual(young.s.clicksTrend, [0, 0, 0, 0, 0, 0, 40]);
    assert.equal(young.s.notEnoughData, true);
    assert.equal(young.s.trendDirection, 'flat');

    const thirteen = await snapshot((p, d) => (d >= '2026-07-23' ? { clicks: 10, impressions: 100, position: 5 } : null));
    assert.equal(thirteen.s.daysWithData, 13);
    assert.equal(thirteen.s.notEnoughData, true);

    // Flat traffic with every third day missing (5 gaps in each half of the
    // window, so the true clicks per half are equal). The old row-count
    // bucketing called this 'up'.
    const days = daysBetween('2026-07-08', END);
    const sparse = await snapshot((p, d) => (days.indexOf(d) % 3 === 0 ? null : { clicks: 10, impressions: 100, position: 5 }));
    assert.equal(sparse.s.daysWithData, 18);
    assert.equal(sparse.s.trendDirection, 'flat');
  });

  test('D7: counts that hit the 25k row cap are flagged', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = ({ requestBody }) => {
      const dims = requestBody.dimensions;
      if (dims[0] === 'page' || dims[0] === 'query') {
        return { rows: Array.from({ length: requestBody.rowLimit }, (_, i) => ({ keys: [`k${i}`], clicks: 1, impressions: 1, ctr: 1, position: 1 })) };
      }
      return { rows: [] };
    };
    const site = await makeSite(orgId);
    await gsc.refreshSiteStats(site._id, { now: NOW });
    const s = (await Site.findById(site._id).lean()).snapshotStats;
    assert.equal(s.pagesCount, 25000);
    assert.equal(s.pagesCountCapped, true);
    assert.equal(s.keywordsCountCapped, true);
  });

  test('L9: a failed sync stores a plain sentence and a code, never Google text', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.queryError = Object.assign(new Error('Quota exceeded for quota metric \'Queries\' of service searchconsole.googleapis.com'), { response: { status: 429 } });
    const site = await makeSite(orgId);
    const result = await gsc.refreshSiteStats(site._id, { now: NOW });
    assert.deepEqual(result, { status: 'failed', code: 'GSC_QUOTA' });
    const doc = await Site.findById(site._id).lean();
    assert.equal(doc.syncStatus, 'error');
    assert.equal(doc.syncErrorCode, 'GSC_QUOTA');
    assert.equal(doc.syncError, gsc.gscErrorMessage('GSC_QUOTA'));
    assert.doesNotMatch(doc.syncError, /quota metric|googleapis/);
  });

  test('L7b: locked and disconnected sites are skipped without calling Google', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    const locked = await makeSite(orgId, { fields: { locked: true } });
    assert.deepEqual(await gsc.refreshSiteStats(locked._id, { now: NOW }), { status: 'skipped', reason: 'locked' });
    const lonely = await makeSite(new ObjectId());
    assert.deepEqual(await gsc.refreshSiteStats(lonely._id, { now: NOW }), { status: 'skipped', reason: 'not_connected' });
    assert.equal(fake.calls.length, 0);
  });
});

// ─── C5 / N1: writes re-check storage and site existence ──────────────────

describe('C5/N1 in-flight sync races', () => {
  const flat = () => ({ clicks: 10, impressions: 100, position: 5 });

  test('C5: storage turned off while Google answers writes nothing', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(flat, ['/']);
    const site = await makeSite(orgId);
    let flipped = false;
    fake.onQuery = async () => {
      if (!flipped) {
        flipped = true;
        await GscConnection.updateOne({ organizationId: orgId }, { $set: { persistData: false } });
      }
    };
    const result = await gsc.refreshSiteStats(site._id, { now: NOW });
    assert.deepEqual(result, { status: 'skipped', reason: 'persist_off' });
    const doc = await Site.findById(site._id).lean();
    assert.equal(doc.snapshotStats, null);
    assert.equal(doc.syncStatus, 'idle');
    assert.equal(await GscPeriodStat.countDocuments({ siteId: site._id }), 0);
  });

  test('C5: storage turned off right after the snapshot write is rolled back', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(flat, ['/']);
    const site = await makeSite(orgId);
    const origUpdateOne = Site.updateOne;
    Site.updateOne = async function patched(filter, update, opts) {
      const res = await origUpdateOne.call(this, filter, update, opts);
      if (update?.$set?.snapshotStats) {
        await GscConnection.updateOne({ organizationId: orgId }, { $set: { persistData: false } });
      }
      return res;
    };
    try {
      const result = await gsc.refreshSiteStats(site._id, { now: NOW });
      assert.deepEqual(result, { status: 'skipped', reason: 'persist_off' });
    } finally {
      Site.updateOne = origUpdateOne;
    }
    assert.equal((await Site.findById(site._id).lean()).snapshotStats, null);
    assert.equal(await GscPeriodStat.countDocuments({ siteId: site._id }), 0);
  });

  test('C5: storage turned off during the period-row queries leaves no rows', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(flat, ['/']);
    const site = await makeSite(orgId);
    fake.onQuery = async ({ requestBody }) => {
      if (requestBody.rowLimit === 31) {
        await GscConnection.updateOne({ organizationId: orgId }, { $set: { persistData: false } });
      }
    };
    await gsc.refreshSiteStats(site._id, { now: NOW });
    assert.equal(await GscPeriodStat.countDocuments({ siteId: site._id }), 0);
  });

  test('N1: a site deleted during its first sync leaves no period rows', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler(flat, ['/']);
    const site = await makeSite(orgId);
    let periodQueries = 0;
    fake.onQuery = async ({ requestBody }) => {
      // Delete after the first month's queries ran (its row is written next)
      if (requestBody.rowLimit === 31 && ++periodQueries === 2) {
        await Site.deleteOne({ _id: site._id });
      }
    };
    await gsc.refreshSiteStats(site._id, { now: NOW });
    assert.equal(await GscPeriodStat.countDocuments({ siteId: site._id }), 0);
  });
});

// ─── D4: daily array in period rows ───────────────────────────────────────

describe('D4 period rows carry a daily list', () => {
  test('daily is zero-filled, one entry per day, and sums to the row clicks', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = makeHandler((p, d) => (d === '2026-08-02' ? null : { clicks: 100, impressions: 1000, position: 5 }), ['/']);
    const site = await makeSite(orgId);
    await gsc.refreshSiteStats(site._id, { now: NOW });

    const rows = await GscPeriodStat.find({ siteId: site._id }).sort({ period: 1 }).lean();
    assert.deepEqual(rows.map((r) => r.period), ['2026-07', '2026-08']);
    const [july, aug] = rows;
    assert.equal(july.daily.length, 31);
    assert.equal(july.daily.reduce((s, d) => s + d.clicks, 0), july.clicks);
    assert.equal(july.clicks, 3100);
    assert.deepEqual(aug.daily.map((d) => d.date), ['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04']);
    assert.deepEqual(aug.daily.map((d) => d.clicks), [100, 0, 100, 100]);
    assert.equal(aug.rangeEnd, END);
  });
});

// ─── L6 / L7 / L7b / N3: sweep ────────────────────────────────────────────

describe('L6/L7/L7b/N3 sweep', () => {
  const TIERS = {
    pro: { sitesSyncFrequency: 'daily', maxSites: 10 },
    standard: { sitesSyncFrequency: 'weekly', maxSites: 3 },
    free: { sitesSyncFrequency: 'weekly', maxSites: 1 },
  };
  const origTier = tierService.getOrgTierConfig;
  const origRefresh = gsc.refreshSiteStats;
  let tierOf;

  beforeEach(() => {
    tierOf = new Map();
    tierService.getOrgTierConfig = async (orgId) => ({ tier: 'x', config: tierOf.get(String(orgId)) || null });
  });

  after(() => {
    tierService.getOrgTierConfig = origTier;
    gsc.refreshSiteStats = origRefresh;
  });

  test('effectiveSyncFrequency is min(preference, plan)', () => {
    assert.equal(gsc.effectiveSyncFrequency({ syncFrequency: 'daily' }, TIERS.pro), 'daily');
    assert.equal(gsc.effectiveSyncFrequency({ syncFrequency: 'weekly' }, TIERS.pro), 'weekly');
    assert.equal(gsc.effectiveSyncFrequency({ syncFrequency: 'daily' }, TIERS.standard), 'weekly');
    assert.equal(gsc.effectiveSyncFrequency({}, TIERS.pro), 'daily');
    assert.equal(gsc.effectiveSyncFrequency({ syncFrequency: 'daily' }, null), 'weekly');
  });

  test('overPlanLimitIds keeps the oldest sites', () => {
    const sites = [
      { _id: 'c', createdAt: new Date('2026-03-01') },
      { _id: 'a', createdAt: new Date('2026-01-01') },
      { _id: 'b', createdAt: new Date('2026-02-01') },
    ];
    assert.deepEqual([...gsc.overPlanLimitIds(sites, 1)].sort(), ['b', 'c']);
    assert.equal(gsc.overPlanLimitIds(sites, null).size, 0);
  });

  test('the sweep uses the current plan, skips what cannot sync and counts outcomes', async () => {
    const now = new Date('2026-08-07T03:00:00Z');
    const ago = (h) => new Date(now.getTime() - h * 3600e3);
    const ran = [];
    gsc.refreshSiteStats = async (id) => {
      ran.push(String(id));
      return String(id) === String(ids.p1) ? { status: 'refreshed' } : { status: 'refreshed' };
    };

    const P = new ObjectId(); const S = new ObjectId(); const D = new ObjectId();
    const X = new ObjectId(); const R = new ObjectId(); const O = new ObjectId();
    tierOf.set(String(P), TIERS.pro);
    tierOf.set(String(S), TIERS.standard);
    tierOf.set(String(D), TIERS.free);
    for (const o of [X, R, O]) tierOf.set(String(o), TIERS.pro);
    await connectOrg(P);
    await connectOrg(S);
    await connectOrg(D);
    await GscConnection.create({ organizationId: X, persistData: true }); // disconnected
    await connectOrg(R, { fields: { needsReconnect: true } });
    await connectOrg(O, { fields: { persistData: false } });

    const ids = {};
    // Pro: added 05:18 UTC yesterday (N3) -> due; locked -> skipped; weekly pref synced 2 days ago -> not due
    ids.p1 = (await makeSite(P, { fields: { lastSyncAt: new Date('2026-08-06T05:18:00Z') } }))._id;
    ids.p2 = (await makeSite(P, { fields: { locked: true, lastSyncAt: ago(30) } }))._id;
    ids.p3 = (await makeSite(P, { fields: { syncFrequency: 'weekly', lastSyncAt: ago(48) } }))._id;
    // Standard: daily preference but weekly plan -> 2 days old not due, 8 days old due
    ids.s1 = (await makeSite(S, { fields: { syncFrequency: 'daily', lastSyncAt: ago(48) } }))._id;
    ids.s2 = (await makeSite(S, { fields: { syncFrequency: 'daily', lastSyncAt: ago(8 * 24) } }))._id;
    // Downgraded to Free (1 site): the oldest is kept, the newer is over the limit
    ids.d1 = (await makeSite(D, { fields: { lastSyncAt: ago(8 * 24), createdAt: new Date('2026-01-01') } }))._id;
    ids.d2 = (await makeSite(D, { fields: { lastSyncAt: ago(8 * 24), createdAt: new Date('2026-02-01') } }))._id;
    // Orgs that cannot sync
    ids.x1 = (await makeSite(X))._id;
    ids.r1 = (await makeSite(R))._id;
    ids.o1 = (await makeSite(O))._id;

    const result = await gsc.sweepDueSiteStats({ now });
    assert.deepEqual(ran.sort(), [ids.p1, ids.s2, ids.d1].map(String).sort());
    // due: p1, p2, s2, d1, d2, x1, r1, o1 = 8 ; skipped: p2, d2, x1, r1, o1 = 5
    assert.deepEqual(result, { due: 8, refreshed: 3, failed: 0, skipped: 5 });
  });

  test('L7: at most 4 refreshes run at once, sharing one auth cache, and failures are counted', async () => {
    const org = new ObjectId();
    tierOf.set(String(org), TIERS.pro);
    await connectOrg(org);
    for (let i = 0; i < 10; i++) await makeSite(org);
    let inFlight = 0;
    let peak = 0;
    const caches = new Set();
    let n = 0;
    gsc.refreshSiteStats = async (id, opts) => {
      caches.add(opts.authCache);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      // A 5xx on one site does not stop the org (a quota or revoke error does)
      return ++n % 5 === 0 ? { status: 'failed', code: 'GSC_UPSTREAM' } : { status: 'refreshed' };
    };
    const result = await gsc.sweepDueSiteStats({ now: NOW });
    assert.ok(peak <= 4, `peak ${peak}`);
    assert.equal(caches.size, 1);
    assert.deepEqual(result, { due: 10, refreshed: 8, failed: 2, skipped: 0 });
  });

  test('L7/L8: one OAuth client per org per sweep', async () => {
    gsc.refreshSiteStats = origRefresh;
    const org = new ObjectId();
    tierOf.set(String(org), TIERS.pro);
    await connectOrg(org);
    await makeSite(org);
    await makeSite(org);
    await makeSite(org);
    fake.handler = makeHandler(() => ({ clicks: 1, impressions: 10, position: 3 }), ['/']);
    const result = await gsc.sweepDueSiteStats({ now: NOW });
    assert.deepEqual(result, { due: 3, refreshed: 3, failed: 0, skipped: 0 });
    assert.equal(fake.clients, 1);
  });

  test('L7: after a revoked grant the rest of that org is skipped', async () => {
    gsc.refreshSiteStats = origRefresh;
    const org = new ObjectId();
    tierOf.set(String(org), TIERS.pro);
    await connectOrg(org);
    for (let i = 0; i < 3; i++) await makeSite(org);
    fake.queryError = Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    const result = await gsc.sweepDueSiteStats({ now: NOW, concurrency: 1 });
    assert.deepEqual(result, { due: 3, refreshed: 0, failed: 1, skipped: 2 });
    const conn = await GscConnection.findOne({ organizationId: org }).lean();
    assert.equal(conn.needsReconnect, true);
  });

  test('L7: a 429 stops the rest of that org for this sweep only', async () => {
    gsc.refreshSiteStats = origRefresh;
    const org = new ObjectId();
    tierOf.set(String(org), TIERS.pro);
    await connectOrg(org);
    for (let i = 0; i < 3; i++) await makeSite(org);
    fake.queryError = Object.assign(new Error('Too many requests'), { response: { status: 429 } });
    const result = await gsc.sweepDueSiteStats({ now: NOW, concurrency: 1 });
    assert.deepEqual(result, { due: 3, refreshed: 0, failed: 1, skipped: 2 });
    const conn = await GscConnection.findOne({ organizationId: org }).lean();
    assert.equal(conn.needsReconnect, false, 'quota is not a revoke');
  });

  test('L1: sites of an org that no longer exists are ignored, with no Google call', async () => {
    const live = new ObjectId();
    const gone = new ObjectId();
    tierOf.set(String(live), TIERS.pro);
    tierOf.set(String(gone), TIERS.pro);
    await connectOrg(live);
    // An orphan from before the deletion fix: the token row is still there.
    await connectOrg(gone, { rawRefresh: 'refresh-gone' });
    const kept = await makeSite(live);
    await makeSite(gone, { noOrg: true });
    await makeSite(gone, { noOrg: true });
    const ran = [];
    gsc.refreshSiteStats = async (id) => {
      ran.push(String(id));
      return { status: 'refreshed' };
    };
    const result = await gsc.sweepDueSiteStats({ now: NOW });
    assert.deepEqual(ran, [String(kept._id)]);
    assert.deepEqual(result, { due: 1, refreshed: 1, failed: 0, skipped: 0 });
  });
});

// ─── Keyword lookups with a page filter (used by BE-DOWN) ─────────────────

describe('keyword lookups', () => {
  test('getKeywordStats filters by page regex and caches per filter', async () => {
    const orgId = new ObjectId();
    await connectOrg(orgId);
    fake.handler = () => ({ rows: [{ keys: ['crm'], clicks: 4, impressions: 40, ctr: 0.1, position: 7.24 }] });
    const a = await gsc.getKeywordStats(orgId, 'sc-domain:k.test', 'crm', '28d', { pageRegex: '^https?://(www\\.)?k\\.test/a/?$' });
    assert.deepEqual(a, { position: 7.2, clicks: 4, impressions: 40 });
    const filters = fake.calls[0].requestBody.dimensionFilterGroups[0].filters;
    assert.deepEqual(filters[1], { dimension: 'page', operator: 'includingRegex', expression: '^https?://(www\\.)?k\\.test/a/?$' });
    await gsc.getKeywordStats(orgId, 'sc-domain:k.test', 'crm', '28d', { page: 'https://k.test/b' });
    assert.equal(fake.calls.length, 2, 'a different page is a different cache entry');
    assert.deepEqual(fake.calls[1].requestBody.dimensionFilterGroups[0].filters[1],
      { dimension: 'page', operator: 'equals', expression: 'https://k.test/b' });
  });
});

// ─── Property helpers ─────────────────────────────────────────────────────

describe('property helpers', () => {
  test('normalizePropertyId and propertyToSiteUrl', () => {
    assert.equal(gsc.normalizePropertyId('SC-DOMAIN:Example.COM'), 'sc-domain:example.com');
    assert.equal(gsc.normalizePropertyId('HTTPS://WWW.Example.com/Blog/'), 'https://www.example.com/Blog/');
    assert.equal(gsc.normalizePropertyId('https://example.com/'), 'https://example.com/');
    assert.equal(gsc.propertyToSiteUrl('sc-domain:Example.com'), 'https://example.com/');
    assert.equal(gsc.propertyToSiteUrl('https://Example.com/blog/'), 'https://example.com/blog/');
    assert.equal(gsc.propertyTypeOf('sc-domain:x.test'), 'DOMAIN');
    assert.equal(gsc.propertyTypeOf('https://x.test/'), 'URL_PREFIX');
  });
});
