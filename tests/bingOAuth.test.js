/**
 * Bing Webmaster Tools: Microsoft OAuth 2.0 (ints/SPEC.md "Research-driven
 * updates", Bing auth; group BE-BING-OAUTH).
 *
 * Real bingRoutes + the GET /api/bing/callback mount (as index.js does it),
 * real controller / services / models, in-memory MongoDB, and ONE local fake
 * HTTP server playing the Microsoft token endpoint, the OAuth (Bearer) API and
 * the API-key API (BING_OAUTH_TOKEN_URL, BING_WMT_OAUTH_API_BASE,
 * BING_WMT_API_BASE seams). No network.
 *
 * Covers: oauthAvailable / 503 when not configured, the consent URL (scope,
 * redirect URI, signed state, nonce), org-wide gating of auth-url, every
 * callback check (nonce, user, product, expiry, still org-wide manager,
 * denied consent, refused code), tokens stored encrypted, Bearer calls without
 * an apikey param, key -> OAuth and OAuth -> key switches that only replace the
 * credential after GetUserSites, refresh ~60 s before expiry (with refresh
 * token rotation and one shared refresh for parallel calls), a refused token
 * retried once after a forced refresh, invalid_grant -> BING_REVOKED 409 +
 * needsReconnect.
 *
 *   node --test tests/bingOAuth.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'bing-oauth-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.suparank.test';
delete process.env.GSC_STATE_SECRET;

const CLIENT_ID = 'bing-client-id-123';
const CLIENT_SECRET = 'bing-client-secret-xyz';
const GOOD_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

// ─── Fake Microsoft token endpoint + Bing API ────────────────────────────
const fake = {
  calls: [], // { path, method, auth, apikey, form }
  codes: {}, // code -> token answer
  refresh: {}, // refresh token -> answer (or { error })
  tokens: {}, // access token -> sites
  keys: { [GOOD_KEY]: [{ Url: 'https://www.alpha.test/', IsVerified: true }] },
  rejectTokens: new Set(),
  refreshDelayMs: 0,
};

const fakeServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', async () => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const auth = req.headers.authorization || null;
    if (url.pathname === '/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(raw));
      fake.calls.push({ path: url.pathname, method: req.method, contentType: req.headers['content-type'], form });
      if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) return send(401, { error: 'invalid_client' });
      if (form.grant_type === 'authorization_code') {
        const answer = fake.codes[form.code];
        if (!answer || form.redirect_uri !== 'https://app.suparank.test/api/bing/callback') return send(400, { error: 'invalid_grant' });
        delete fake.codes[form.code];
        return send(200, answer);
      }
      if (form.grant_type === 'refresh_token') {
        if (fake.refreshDelayMs) await new Promise((r) => setTimeout(r, fake.refreshDelayMs));
        const answer = fake.refresh[form.refresh_token];
        if (!answer) return send(400, { error: 'invalid_grant' });
        if (answer.error) return send(400, answer);
        return send(200, answer);
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    const method = url.pathname.split('/').pop();
    const apikey = url.searchParams.get('apikey');
    fake.calls.push({ path: url.pathname, method, auth, apikey, siteUrl: url.searchParams.get('siteUrl') });
    if (url.pathname.startsWith('/oauthapi/')) {
      const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
      if (!token || !fake.tokens[token] || fake.rejectTokens.has(token)) return send(401, { ErrorCode: 14, Message: 'NotAuthorized' });
      if (method === 'GetUserSites') return send(200, { d: fake.tokens[token] });
      if (method === 'GetUrlSubmissionQuota') return send(200, { d: { DailyQuota: 10, MonthlyQuota: 300 } });
      return send(400, { ErrorCode: 16, Message: 'Deprecated' });
    }
    if (url.pathname.startsWith('/keyapi/')) {
      if (!fake.keys[apikey]) return send(400, { ErrorCode: 3, Message: 'InvalidApiKey' });
      if (method === 'GetUserSites') return send(200, { d: fake.keys[apikey] });
      return send(400, { ErrorCode: 16, Message: 'Deprecated' });
    }
    return send(404, {});
  });
});

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const FeatureFlag = require('../src/models/FeatureFlag');
const TierConfig = require('../src/models/TierConfig');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const Site = require('../src/models/Site');
const BingConnection = require('../src/models/BingConnection');
const BingSiteLink = require('../src/models/BingSiteLink');
const { decrypt } = require('../src/models/GscConnection');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const bingService = require('../src/services/bingService');
const bingOAuth = require('../src/services/bingOAuth');

let server;
function api(method, path, { token, body, headers: extra = {} } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path, method, headers }, (res) => {
      let raw = ''; res.on('data', (d) => { raw += d; });
      res.on('end', () => { let j = null; try { j = raw ? JSON.parse(raw) : null; } catch { /* */ } resolve({ status: res.statusCode, body: j, raw }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}

const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let n = 880000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client A' });
  const alpha = await Site.create({ organizationId: org._id, workspaceId: wsA._id, url: 'https://alpha.test/', gscPropertyId: `sc-domain:alpha-${n++}.test`, gscPropertyType: 'DOMAIN' });
  return { org, owner, wsA, alpha };
}
async function addMember(t, tag, role, scope, ws) {
  const m = await addUser(tag);
  const om = await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  if (ws) await WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role });
  return { ...m, orgMember: om };
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/sites`;

function configure() {
  process.env.BING_CLIENT_ID = CLIENT_ID;
  process.env.BING_CLIENT_SECRET = CLIENT_SECRET;
}
function unconfigure() {
  delete process.env.BING_CLIENT_ID;
  delete process.env.BING_CLIENT_SECRET;
}

/** auth-url as `who`, returns { state, nonce, authUrl }. */
async function startConsent(t, who = t.owner) {
  const r = await api('GET', `${W(t.wsA)}/bing/auth-url`, { token: who.token });
  assert.equal(r.status, 200, r.raw);
  const u = new URL(r.body.authUrl);
  return { state: u.searchParams.get('state'), nonce: r.body.nonce, authUrl: u };
}
function callback(who, { code, state, nonce, extraQuery = '' }) {
  const q = new URLSearchParams();
  if (code !== undefined) q.set('code', code);
  if (state !== undefined) q.set('state', state);
  return api('GET', `/api/bing/callback?${q.toString()}${extraQuery}`, {
    token: who.token,
    headers: nonce === undefined ? {} : { 'X-Bing-Nonce': nonce },
  });
}
/** Registers a code at the fake token endpoint whose access token sees `sites`. */
function issueCode(code, { access = `at-${code}`, refresh = `rt-${code}`, expiresIn = 3600, sites } = {}) {
  fake.codes[code] = { token_type: 'bearer', access_token: access, refresh_token: refresh, expires_in: expiresIn, scope: 'webmaster.manage' };
  fake.tokens[access] = sites || [{ Url: 'https://www.alpha.test/', IsVerified: true }, { Url: 'https://beta.test/', IsVerified: false }];
}
async function connectOAuth(t, code = 'code-1', opts = {}) {
  issueCode(code, opts);
  const { state, nonce } = await startConsent(t);
  const r = await callback(t.owner, { code, state, nonce });
  assert.equal(r.status, 200, r.raw);
  return r;
}
const tokenCalls = () => fake.calls.filter((c) => c.path === '/oauth/token');

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([Site.init(), BingConnection.init(), BingSiteLink.init()]);
  await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${fakeServer.address().port}`;
  process.env.BING_OAUTH_AUTHORIZE_URL = `${base}/oauth/authorize`;
  process.env.BING_OAUTH_TOKEN_URL = `${base}/oauth/token`;
  process.env.BING_WMT_OAUTH_API_BASE = `${base}/oauthapi/`;
  process.env.BING_WMT_API_BASE = `${base}/keyapi`;
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/sitesRoutes'));
  app.use('/api/workspace', require('../src/routes/bingRoutes'));
  // As index.js mounts it, next to the GSC callback.
  const { authenticateToken } = require('../src/middleware/auth');
  app.get('/api/bing/callback', authenticateToken, require('../src/controllers/bingController').handleOAuthCallback);
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'sites', displayName: 'Sites', enabled: true, implemented: true });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxSites: 10, sitesSyncFrequency: 'daily' });
  tierService.clearTierCache();
  permissions.clearPermissionCache();
  bingService._cache.clear();
  bingService._refreshing.clear();
  require('../src/controllers/bingController')._keyTries.clear();
  fake.calls.length = 0;
  fake.codes = {};
  fake.refresh = {};
  fake.tokens = {};
  fake.rejectTokens.clear();
  fake.refreshDelayMs = 0;
  configure();
});

after(async () => {
  if (server) server.close();
  fakeServer.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── configuration + consent URL ──────────────────────────────────────────

test('not configured: status says oauthAvailable false, auth-url and callback answer 503, the API key path still works', async () => {
  unconfigure();
  const t = await seedOrg('nocfg');
  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.status, 200, st.raw);
  assert.equal(st.body.oauthAvailable, false);
  assert.equal(st.body.authType, null);

  const au = await api('GET', `${W(t.wsA)}/bing/auth-url`, { token: t.owner.token });
  assert.equal(au.status, 503, au.raw);
  assert.equal(au.body.code, 'BING_OAUTH_NOT_CONFIGURED');
  assert.doesNotMatch(au.body.error, /[–—]/);

  const cb = await callback(t.owner, { code: 'x', state: 'y', nonce: 'z' });
  assert.equal(cb.status, 503, cb.raw);

  const put = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: GOOD_KEY } });
  assert.equal(put.status, 200, put.raw);
  const st2 = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st2.body.authType, 'apikey');
  assert.equal(st2.body.keyHint, GOOD_KEY.slice(-4));

  // The client id alone is not enough.
  process.env.BING_CLIENT_ID = CLIENT_ID;
  assert.equal(bingOAuth.isOAuthAvailable(), false);
});

test('auth-url: org-wide managers only; consent URL carries code flow, client id, redirect URI, webmaster.manage and a signed bing state', async () => {
  const t = await seedOrg('authurl');
  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.body.oauthAvailable, true);

  const { authUrl, state, nonce } = await startConsent(t);
  assert.equal(`${authUrl.origin}${authUrl.pathname}`, process.env.BING_OAUTH_AUTHORIZE_URL);
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://app.suparank.test/api/bing/callback');
  assert.equal(authUrl.searchParams.get('scope'), 'webmaster.manage');
  assert.ok(!authUrl.toString().includes(CLIENT_SECRET), 'the secret never goes to the browser');
  assert.match(nonce, /^[0-9a-f]{32}$/);
  const payload = bingOAuth.verifyState(state, { nonce });
  assert.equal(payload.orgId, String(t.org._id));
  assert.equal(payload.userId, String(t.owner.user._id));
  assert.equal(payload.workspaceNumber, String(t.wsA.workspaceNumber));
  assert.equal(payload.product, 'bing');
  assert.ok(payload.exp > Date.now() + 9 * 60 * 1000 && payload.exp <= Date.now() + 10 * 60 * 1000);

  const assigned = await addMember(t, 'assigned', 'admin', 'assigned', t.wsA);
  const r = await api('GET', `${W(t.wsA)}/bing/auth-url`, { token: assigned.token });
  assert.equal(r.status, 403, r.raw);
  const all = await addMember(t, 'alladmin', 'admin', 'all');
  const r2 = await api('GET', `${W(t.wsA)}/bing/auth-url`, { token: all.token });
  assert.equal(r2.status, 200, r2.raw);
});

// ─── callback ─────────────────────────────────────────────────────────────

test('callback: stores the grant encrypted, Bearer calls carry no apikey, status reports oauth', async () => {
  const t = await seedOrg('cb');
  const r = await connectOAuth(t, 'code-ok');
  assert.deepEqual(r.body, { success: true, product: 'bing', workspaceNumber: String(t.wsA.workspaceNumber) });

  const ex = tokenCalls()[0];
  assert.equal(ex.method, 'POST');
  assert.match(ex.contentType, /application\/x-www-form-urlencoded/);
  assert.equal(ex.form.grant_type, 'authorization_code');
  assert.equal(ex.form.code, 'code-ok');

  const conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.authType, 'oauth');
  assert.equal(conn.apiKey, null);
  assert.notEqual(conn.accessToken, 'at-code-ok');
  assert.notEqual(conn.refreshToken, 'rt-code-ok');
  assert.equal(decrypt(conn.accessToken), 'at-code-ok');
  assert.equal(decrypt(conn.refreshToken), 'rt-code-ok');
  assert.ok(new Date(conn.tokenExpiresAt).getTime() > Date.now() + 3500 * 1000);
  assert.equal(conn.sitesCount, 2);
  assert.equal(String(conn.connectedBy), String(t.owner.user._id));

  const apiCall = fake.calls.find((c) => c.method === 'GetUserSites');
  assert.equal(apiCall.auth, 'Bearer at-code-ok');
  assert.equal(apiCall.apikey, null);
  assert.match(apiCall.path, /^\/oauthapi\//);

  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.body.connected, true);
  assert.equal(st.body.authType, 'oauth');
  assert.equal(st.body.keyHint, null);
  assert.equal(st.body.sitesCount, 2);
  assert.ok(!st.raw.includes('at-code-ok') && !st.raw.includes('rt-code-ok'));

  // Data routes work through the grant.
  const sites = await api('GET', `${W(t.wsA)}/bing/sites`, { token: t.owner.token });
  assert.equal(sites.status, 200, sites.raw);
  assert.equal(sites.body.sites[0].suggestedSiteIds[0], String(t.alpha._id));
});

test('callback: rejects a missing or wrong nonce, another user, a forged, expired or non-bing state, and a denied consent', async () => {
  const t = await seedOrg('cbbad');
  issueCode('code-x');
  const { state, nonce } = await startConsent(t);

  for (const bad of [
    { code: 'code-x', state, nonce: undefined },
    { code: 'code-x', state, nonce: 'f'.repeat(32) },
    { code: 'code-x', state: `${state}x`, nonce },
    { code: undefined, state, nonce },
    { code: 'code-x', state: undefined, nonce },
  ]) {
    const r = await callback(t.owner, bad);
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.code, 'BING_BAD_STATE');
  }

  const other = await addMember(t, 'other', 'admin', 'all');
  const r1 = await callback(other, { code: 'code-x', state, nonce });
  assert.equal(r1.status, 400, r1.raw);
  assert.equal(r1.body.code, 'BING_BAD_STATE');

  // A state signed with the GSC key (product 'gsc') is not accepted here.
  const gsc = require('../src/services/gscService').createOAuthState(t.org._id, t.wsA.workspaceNumber, { userId: t.owner.user._id, product: 'gsc' });
  const r2 = await callback(t.owner, { code: 'code-x', state: gsc.state, nonce: gsc.nonce });
  assert.equal(r2.status, 400, r2.raw);

  // Expired.
  const old = bingOAuth.createOAuthState(t.org._id, t.wsA.workspaceNumber, { userId: t.owner.user._id, now: Date.now() - 11 * 60 * 1000 });
  const r3 = await callback(t.owner, { code: 'code-x', state: old.state, nonce: old.nonce });
  assert.equal(r3.status, 400, r3.raw);

  const r4 = await callback(t.owner, { state, nonce, extraQuery: '&error=access_denied' });
  assert.equal(r4.status, 403, r4.raw);
  assert.equal(r4.body.code, 'BING_OAUTH_DENIED');

  assert.equal(tokenCalls().length, 0, 'no code was exchanged');
  assert.equal(await BingConnection.countDocuments({}), 0);
});

test('callback: a user who stopped being an org-wide manager is refused before the code is exchanged', async () => {
  const t = await seedOrg('demoted');
  const admin = await addMember(t, 'admin', 'admin', 'all');
  issueCode('code-d');
  const { state, nonce } = await startConsent(t, admin);
  await OrgMember.updateOne({ _id: admin.orgMember._id }, { $set: { accessScope: 'assigned' } });
  permissions.clearPermissionCache();
  const r = await callback(admin, { code: 'code-d', state, nonce });
  assert.equal(r.status, 403, r.raw);
  assert.equal(r.body.code, 'BING_FORBIDDEN_ORG');
  assert.equal(tokenCalls().length, 0);
});

test('callback: an expired or used code answers BING_OAUTH_EXCHANGE_FAILED and stores nothing', async () => {
  const t = await seedOrg('used');
  const { state, nonce } = await startConsent(t);
  const r = await callback(t.owner, { code: 'never-issued', state, nonce });
  assert.equal(r.status, 400, r.raw);
  assert.equal(r.body.code, 'BING_OAUTH_EXCHANGE_FAILED');
  assert.equal(await BingConnection.countDocuments({}), 0);
});

// ─── switching ────────────────────────────────────────────────────────────

test('key -> OAuth replaces the key only after GetUserSites accepts the token; OAuth -> key drops the grant', async () => {
  const t = await seedOrg('switch');
  const put = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: GOOD_KEY } });
  assert.equal(put.status, 200, put.raw);

  // The new token is refused by the API: the key stays.
  issueCode('code-bad', { access: 'at-bad' });
  fake.rejectTokens.add('at-bad');
  let c = await startConsent(t);
  const bad = await callback(t.owner, { code: 'code-bad', state: c.state, nonce: c.nonce });
  assert.equal(bad.status, 409, bad.raw);
  assert.equal(bad.body.code, 'BING_REVOKED');
  let conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.authType, 'apikey');
  assert.equal(decrypt(conn.apiKey), GOOD_KEY);
  assert.equal(conn.refreshToken, null);

  // A working grant replaces it.
  issueCode('code-good');
  c = await startConsent(t);
  const good = await callback(t.owner, { code: 'code-good', state: c.state, nonce: c.nonce });
  assert.equal(good.status, 200, good.raw);
  conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.authType, 'oauth');
  assert.equal(conn.apiKey, null);
  assert.equal(conn.keyHint, null);

  // A bad key does not touch the grant.
  const badKey = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: 'f'.repeat(32) } });
  assert.equal(badKey.status, 409, badKey.raw);
  conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.authType, 'oauth');

  // A good key replaces the grant.
  const back = await api('PUT', `${W(t.wsA)}/bing/connection`, { token: t.owner.token, body: { apiKey: GOOD_KEY } });
  assert.equal(back.status, 200, back.raw);
  conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.authType, 'apikey');
  assert.equal(conn.accessToken, null);
  assert.equal(conn.refreshToken, null);
  assert.equal(conn.tokenExpiresAt, null);
  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.body.authType, 'apikey');
  assert.equal(st.body.oauthAvailable, true);
});

test('switch Microsoft account (RIG, R2b): old tokens are overwritten, connectedAt restarts, the switch and unmatched links are audited', async () => {
  const auditService = require('../src/services/auditService');
  const realRecord = auditService.record;
  const audits = [];
  auditService.record = (entry) => { audits.push(entry); };
  try {
    const t = await seedOrg('acctswitch');
    // User A sees alpha and beta.
    issueCode('code-a', { access: 'at-a', refresh: 'rt-a' });
    fake.codes['code-a'].email = 'User.A@outlook.test';
    let c = await startConsent(t);
    assert.equal((await callback(t.owner, { code: 'code-a', state: c.state, nonce: c.nonce })).status, 200);
    await BingSiteLink.collection.insertOne({ siteId: t.alpha._id, organizationId: t.org._id, workspaceId: t.wsA._id, bingSiteUrl: 'https://beta.test/' });
    const longAgo = new Date('2026-01-01T00:00:00Z');
    await BingConnection.updateOne({ organizationId: t.org._id }, { $set: { connectedAt: longAgo } });

    // Same account again (case differs): a reconnect keeps connectedAt.
    issueCode('code-a2', { access: 'at-a2', refresh: 'rt-a2' });
    fake.codes['code-a2'].email = 'user.a@outlook.test';
    c = await startConsent(t);
    assert.equal((await callback(t.owner, { code: 'code-a2', state: c.state, nonce: c.nonce })).status, 200);
    let conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
    assert.equal(conn.connectedAt.toISOString(), longAgo.toISOString());
    assert.equal(audits.at(-1).action, 'bing.reconnect_oauth');
    assert.equal(audits.at(-1).meta.accountChanged, false);

    // User B sees only alpha: beta's link no longer matches.
    issueCode('code-b', { access: 'at-b', refresh: 'rt-b', sites: [{ Url: 'https://www.alpha.test/', IsVerified: true }] });
    fake.codes['code-b'].email = 'user.b@outlook.test';
    c = await startConsent(t);
    const r = await callback(t.owner, { code: 'code-b', state: c.state, nonce: c.nonce });
    assert.equal(r.status, 200, r.raw);
    conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
    // Microsoft has no revoke API: the old grant is wiped from our database.
    assert.equal(decrypt(conn.refreshToken), 'rt-b');
    assert.equal(decrypt(conn.accessToken), 'at-b');
    assert.equal(conn.microsoftAccount, 'user.b@outlook.test');
    assert.ok(conn.connectedAt > longAgo, 'another account is a new connection');
    const raw = JSON.stringify(conn);
    for (const old of ['rt-a', 'at-a', 'rt-a2', 'at-a2']) assert.ok(!raw.includes(old), `${old} is gone`);
    const last = audits.at(-1);
    assert.equal(last.action, 'bing.switch_oauth_account');
    assert.deepEqual(last.meta, { sitesCount: 1, replacedCredential: 'oauth', accountChanged: true, unmatchedLinks: 1 });
    assert.ok(!JSON.stringify(last).includes('user.a@outlook.test'), 'the audit row names no Microsoft account');
    // The link is kept (the account may get access later).
    assert.equal(await BingSiteLink.countDocuments({ organizationId: t.org._id }), 1);

    // Bing does not name the account: the switch cannot be told, connectedAt stays.
    await BingConnection.updateOne({ organizationId: t.org._id }, { $set: { connectedAt: longAgo } });
    issueCode('code-c', { access: 'at-c', refresh: 'rt-c' });
    c = await startConsent(t);
    assert.equal((await callback(t.owner, { code: 'code-c', state: c.state, nonce: c.nonce })).status, 200);
    conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
    assert.equal(conn.connectedAt.toISOString(), longAgo.toISOString());
    assert.equal(conn.microsoftAccount, null);
    assert.equal(audits.at(-1).action, 'bing.reconnect_oauth');
    assert.equal(audits.at(-1).meta.accountChanged, null);
    assert.equal(audits.at(-1).meta.unmatchedLinks, 0);
  } finally {
    auditService.record = realRecord;
  }
});

// ─── refresh ──────────────────────────────────────────────────────────────

test('refresh: a token within 60 s of expiry is refreshed once (parallel calls share it) and a rotated refresh token is saved', async () => {
  const t = await seedOrg('refresh');
  await connectOAuth(t, 'code-r', { expiresIn: 30 }); // already inside the 60 s margin
  fake.refresh['rt-code-r'] = { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600, token_type: 'bearer' };
  fake.tokens['at-2'] = [{ Url: 'https://www.alpha.test/', IsVerified: true }];
  fake.refreshDelayMs = 50;
  fake.calls.length = 0;

  const [a, b] = await Promise.all([
    bingService.listUserSites(t.org._id, { fresh: true }),
    bingService.getUrlSubmissionQuota(t.org._id, 'https://www.alpha.test/', { fresh: true }),
  ]);
  assert.equal(a.length, 1);
  assert.equal(b.dailyQuota, 10);
  const refreshes = tokenCalls();
  assert.equal(refreshes.length, 1, 'one shared refresh');
  assert.equal(refreshes[0].form.grant_type, 'refresh_token');
  assert.equal(refreshes[0].form.refresh_token, 'rt-code-r');
  assert.ok(fake.calls.filter((c) => c.auth).every((c) => c.auth === 'Bearer at-2'));

  const conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(decrypt(conn.accessToken), 'at-2');
  assert.equal(decrypt(conn.refreshToken), 'rt-2');
  assert.ok(new Date(conn.tokenExpiresAt).getTime() > Date.now() + 3500 * 1000);

  // A token with time left is used as is.
  fake.calls.length = 0;
  await bingService.listUserSites(t.org._id, { fresh: true });
  assert.equal(tokenCalls().length, 0);
});

test('refresh: a token Bing refuses before its expiry is refreshed once and the call retried', async () => {
  const t = await seedOrg('retry');
  await connectOAuth(t, 'code-t');
  fake.rejectTokens.add('at-code-t');
  fake.refresh['rt-code-t'] = { access_token: 'at-3', expires_in: 3600 };
  fake.tokens['at-3'] = [{ Url: 'https://www.alpha.test/', IsVerified: true }];
  const sites = await bingService.listUserSites(t.org._id, { fresh: true });
  assert.equal(sites.length, 1);
  const conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(decrypt(conn.accessToken), 'at-3');
  assert.equal(decrypt(conn.refreshToken), 'rt-code-t', 'kept when Microsoft does not rotate it');
  assert.equal(conn.needsReconnect, false);
});

test('revoked: invalid_grant on refresh -> 409 BING_REVOKED, needsReconnect, status asks for a reconnect; a new consent clears it', async () => {
  const t = await seedOrg('revoked');
  await connectOAuth(t, 'code-v', { expiresIn: 10 });
  fake.refresh['rt-code-v'] = { error: 'invalid_grant', error_description: 'revoked' };

  const r = await api('GET', `${W(t.wsA)}/bing/sites?fresh=1`, { token: t.owner.token });
  assert.equal(r.status, 409, r.raw);
  assert.equal(r.body.code, 'BING_REVOKED');
  assert.doesNotMatch(r.body.error, /[–—]/);
  let conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, true);
  assert.equal(conn.needsReconnectReason, 'revoked');

  const st = await api('GET', `${W(t.wsA)}/bing/status`, { token: t.owner.token });
  assert.equal(st.body.needsReconnect, true);
  assert.equal(st.body.reconnectReason, 'revoked');
  assert.equal(st.body.authType, 'oauth');

  // No more calls to Bing while flagged.
  fake.calls.length = 0;
  const again = await api('GET', `${W(t.wsA)}/bing/sites?fresh=1`, { token: t.owner.token });
  assert.equal(again.status, 409, again.raw);
  assert.equal(fake.calls.length, 0);

  // The per-site link view reports it too.
  const link = await api('GET', `${W(t.wsA)}/${t.alpha._id}/bing`, { token: t.owner.token });
  assert.equal(link.status, 200, link.raw);
  assert.equal(link.body.needsReconnect, true);

  await connectOAuth(t, 'code-v2');
  conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, false);
  assert.equal(decrypt(conn.refreshToken), 'rt-code-v2');
});

test('revoked: a refused token that a forced refresh cannot fix flags the grant; a token-server outage does not', async () => {
  const t = await seedOrg('revoked2');
  await connectOAuth(t, 'code-w');
  fake.rejectTokens.add('at-code-w');
  fake.refresh['rt-code-w'] = { access_token: 'at-w2', expires_in: 3600 };
  fake.tokens['at-w2'] = [];
  fake.rejectTokens.add('at-w2');
  await assert.rejects(bingService.listUserSites(t.org._id, { fresh: true }), (err) => err.code === 'BING_REVOKED');
  let conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, true);

  // Outage: the token endpoint is unreachable -> BING_UPSTREAM, not flagged.
  const t2 = await seedOrg('outage');
  await connectOAuth(t2, 'code-o', { expiresIn: 5 });
  const saved = process.env.BING_OAUTH_TOKEN_URL;
  process.env.BING_OAUTH_TOKEN_URL = 'http://127.0.0.1:9/oauth/token';
  try {
    await assert.rejects(bingService.listUserSites(t2.org._id, { fresh: true }), (err) => err.code === 'BING_UPSTREAM');
  } finally {
    process.env.BING_OAUTH_TOKEN_URL = saved;
  }
  conn = await BingConnection.findOne({ organizationId: t2.org._id }).lean();
  assert.equal(conn.needsReconnect, false);
});

test('a grant saved over a key is not flagged by a late failure of the old key, and disconnect removes the grant', async () => {
  const t = await seedOrg('late');
  await connectOAuth(t, 'code-l');
  // markNeedsReconnect for an API key that is no longer stored: no effect.
  await bingService.markNeedsReconnect(t.org._id, 'not-the-stored-key', 'invalid_key');
  let conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, false);
  // ...nor for an older refresh token.
  await bingService.markNeedsReconnect(t.org._id, { refreshToken: 'old-enc' }, 'revoked');
  conn = await BingConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, false);

  const del = await api('DELETE', `${W(t.wsA)}/bing/connection`, { token: t.owner.token });
  assert.equal(del.status, 200, del.raw);
  assert.equal(await BingConnection.countDocuments({}), 0);
});
