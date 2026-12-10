/**
 * GA4 integration (group BE-GA4): OAuth product dispatch on the shared
 * /api/gsc/callback, Ga4Connection / Ga4SiteLink, property listing with host
 * suggestions, link / unlink, overview, AI traffic, landing pages joined with
 * GSC, error codes, and the cross-product shared-account revoke rule.
 *
 * Real ga4Routes + sitesRoutes + the callback mounts as index.js has them,
 * in-memory MongoDB, googleapis faked (no network).
 *
 *   node --test tests/ga4Integration.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'ga4-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.GOOGLE_CLIENT_ID = 'ga4-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'ga4-client-secret';
process.env.APP_URL = 'http://127.0.0.1:9';
process.env.NODE_ENV = 'test';

const GA4_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';

// ─── Fake googleapis (no network) ──────────────────────────────────────────
const { google } = require('googleapis');
const ACCOUNTS = {
  'code-gsc-a': { rt: 'rt-gsc-a', email: 'a@gmail.com', sub: 'sub-a', scope: `${GSC_SCOPE} openid email` },
  'code-ga4-a': { rt: 'rt-ga4-a', email: 'a@gmail.com', sub: 'sub-a', scope: `${GA4_SCOPE} openid email` },
  'code-ga4-a2': { rt: 'rt-ga4-a2', email: 'a@gmail.com', sub: 'sub-a', scope: `${GA4_SCOPE} openid email` },
  'code-ga4-b': { rt: 'rt-ga4-b', email: 'b@gmail.com', sub: 'sub-b', scope: `${GA4_SCOPE} openid email` },
  'code-ga4-denied-a': { rt: 'rt-denied-a', email: 'a@gmail.com', sub: 'sub-a', scope: 'openid email' },
  'code-ga4-denied-c': { rt: 'rt-denied-c', email: 'c@gmail.com', sub: 'sub-c', scope: 'openid email' },
};
const fake = { revoked: [], authOpts: null, dataLog: [], adminLog: [], dataHandler: null, refreshError: null, streamsError: null };
class FakeOAuth2 {
  constructor() { this.credentials = {}; this.handlers = {}; }
  generateAuthUrl(o) { fake.authOpts = o; return `https://accounts.google.test/auth?state=${encodeURIComponent(o.state)}`; }
  async getToken(code) {
    const a = ACCOUNTS[code];
    if (!a) throw Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    return { tokens: { access_token: `at-${a.rt}`, refresh_token: a.rt, id_token: code, scope: a.scope, expiry_date: Date.now() + 3600e3 } };
  }
  async verifyIdToken({ idToken }) { const a = ACCOUNTS[idToken]; return { getPayload: () => ({ email: a.email, sub: a.sub }) }; }
  async revokeToken(t) { fake.revoked.push(t); }
  async refreshAccessToken() { if (fake.refreshError) throw fake.refreshError; return { credentials: {} }; }
  setCredentials(c) { this.credentials = c; }
  on(ev, fn) { this.handlers[ev] = fn; }
}
google.auth.OAuth2 = FakeOAuth2;

const PROPS = {
  'rt-ga4-a': [
    { account: 'accounts/1', displayName: 'Agency A', propertySummaries: [
      { property: 'properties/111', displayName: 'Alpha site', propertyType: 'PROPERTY_TYPE_ORDINARY' },
      { property: 'properties/222', displayName: 'Beta shop', propertyType: 'PROPERTY_TYPE_ORDINARY' },
    ] },
  ],
  'rt-ga4-b': [
    { account: 'accounts/9', displayName: 'Other', propertySummaries: [{ property: 'properties/999', displayName: 'Gamma' }] },
  ],
};
PROPS['rt-ga4-a2'] = PROPS['rt-ga4-a'];
const STREAMS = {
  'properties/111': [{ type: 'WEB_DATA_STREAM', webStreamData: { defaultUri: 'https://alpha.test' } }],
  'properties/222': [
    { type: 'WEB_DATA_STREAM', webStreamData: { defaultUri: 'https://www.beta.test/shop' } },
    { type: 'ANDROID_APP_DATA_STREAM', androidAppStreamData: { packageName: 'x' } },
  ],
  'properties/999': [],
};
google.analyticsadmin = ({ version, auth }) => {
  const rt = auth.credentials.refresh_token;
  return {
    accountSummaries: { list: async (p) => { fake.adminLog.push({ version, call: 'accountSummaries.list', p }); return { data: { accountSummaries: PROPS[rt] || [] } }; } },
    properties: { dataStreams: { list: async ({ parent }) => {
      fake.adminLog.push({ version, call: 'dataStreams.list', parent });
      if (fake.streamsError) throw fake.streamsError;
      return { data: { dataStreams: STREAMS[parent] || [] } };
    } } },
  };
};
google.analyticsdata = ({ version, auth }) => ({
  properties: { runReport: async ({ property, requestBody }) => {
    fake.dataLog.push({ version, property, body: requestBody, rt: auth.credentials.refresh_token });
    const h = fake.dataHandler || defaultReport;
    return { data: await h(property, requestBody) };
  } },
});
const gscPages = [];
google.searchconsole = () => ({
  sites: { list: async () => ({ data: { siteEntry: [] } }) },
  searchanalytics: { query: async ({ requestBody }) => {
    if (fake.gscError) throw fake.gscError;
    return { data: { rows: (requestBody.dimensions || [])[0] === 'page' ? gscPages : [] } };
  } },
});

let WINDOW = null; // current 28-day window in the fake property's time zone
function report(body, rows, extra = {}) {
  const dims = (body.dimensions || []).map((d) => d.name);
  const mets = (body.metrics || []).map((m) => m.name);
  const multi = (body.dateRanges || []).length > 1;
  return {
    dimensionHeaders: [...dims, ...(multi ? ['dateRange'] : [])].map((name) => ({ name })),
    metricHeaders: mets.map((name) => ({ name, type: 'TYPE_INTEGER' })),
    rows: rows.map(([dv, mv]) => ({
      dimensionValues: dv.map((value) => ({ value })),
      metricValues: mets.map((m) => ({ value: String(mv[m] ?? 0) })),
    })),
    rowCount: rows.length,
    metadata: { currencyCode: 'EUR', timeZone: 'Europe/Berlin' },
    ...extra,
  };
}
const ymd = (s) => s.replace(/-/g, '');
function defaultReport(property, body) {
  const dims = (body.dimensions || []).map((d) => d.name).join(',');
  const ai = !!(body.dimensionFilter && body.dimensionFilter.orGroup);
  if (ai) {
    if (dims === 'sessionSource') {
      return report(body, [
        [['chatgpt.com', 'current'], { sessions: 40, engagedSessions: 30, keyEvents: 4, totalRevenue: 100 }],
        [['perplexity.ai', 'current'], { sessions: 10, engagedSessions: 5, keyEvents: 1, totalRevenue: 0 }],
        [['www.perplexity.ai', 'current'], { sessions: 5, engagedSessions: 2 }],
        [['some-new-ai.example', 'current'], { sessions: 3, engagedSessions: 1 }],
        [['chatgpt.com', 'previous'], { sessions: 20, engagedSessions: 10, keyEvents: 1, totalRevenue: 50 }],
      ]);
    }
    if (dims === 'date') return report(body, [[[ymd(WINDOW.endDate)], { sessions: 7 }]]);
    if (dims === 'landingPage,sessionSource') {
      return report(body, [
        [['/pricing', 'chatgpt.com'], { sessions: 25, keyEvents: 3, totalRevenue: 90 }],
        [['/pricing', 'perplexity.ai'], { sessions: 5 }],
        [['/blog/a', 'chatgpt.com'], { sessions: 15, keyEvents: 1, totalRevenue: 10 }],
      ]);
    }
    if (dims === 'landingPage') return report(body, [[['/pricing'], { sessions: 30, engagementRate: 0.5 }]]);
  }
  if (dims === '') {
    return report(body, [
      [['current'], { sessions: 1000, engagedSessions: 600, engagementRate: 0.6, userEngagementDuration: 90000, keyEvents: 50, sessionKeyEventRate: 0.04, totalRevenue: 1234.5, newUsers: 700 }],
      [['previous'], { sessions: 800, engagedSessions: 400, engagementRate: 0.5, userEngagementDuration: 64000, keyEvents: 40, sessionKeyEventRate: 0.035, totalRevenue: 1000, newUsers: 500 }],
    ]);
  }
  if (dims === 'date') {
    return report(body, [
      [[ymd(WINDOW.startDate)], { sessions: 30, keyEvents: 2, totalRevenue: 10 }],
      [[ymd(WINDOW.endDate)], { sessions: 40, keyEvents: 1, totalRevenue: 5.5 }],
    ]);
  }
  if (dims === 'sessionDefaultChannelGroup') {
    return report(body, [
      [['Organic Search'], { sessions: 500, engagedSessions: 300, keyEvents: 20, totalRevenue: 600 }],
      [['AI Assistant'], { sessions: 20, engagedSessions: 15, keyEvents: 2 }],
    ]);
  }
  if (dims === 'landingPage') {
    return report(body, [
      [['/pricing'], { sessions: 100, engagementRate: 0.7, keyEvents: 9, totalRevenue: 300 }],
      [['/Blog/A/'], { sessions: 50, engagementRate: 0.4, keyEvents: 1 }],
      [['(not set)'], { sessions: 5 }],
    ], { rowCount: 120 });
  }
  return report(body, []);
}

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
const GscConnection = require('../src/models/GscConnection');
const Ga4Connection = require('../src/models/Ga4Connection');
const Ga4SiteLink = require('../src/models/Ga4SiteLink');
const PendingGscGrant = require('../src/models/PendingGscGrant');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const gscService = require('../src/services/gscService');
const ga4Service = require('../src/services/ga4Service');
const aiReferrers = require('../src/services/aiReferrers');
const sitesController = require('../src/controllers/sitesController');
const { authenticateToken } = require('../src/middleware/auth');

// Fire-and-forget GSC refreshes are not this file's subject.
const realRefresh = gscService.refreshSiteStats;
gscService.refreshSiteStats = async () => ({ status: 'skipped' });

let server;
function api(method, path, { token, body, headers: extra } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = { ...(extra || {}) };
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
const stateOf = (authUrl) => decodeURIComponent(new URL(authUrl).searchParams.get('state'));
let n = 770000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: org.ownerId, organizationId: org._id, name: 'Client A' });
  const wsB = await Workspace.create({ workspaceNumber: n++, userId: org.ownerId, organizationId: org._id, name: 'Client B' });
  const site = await Site.create({
    organizationId: org._id, workspaceId: wsA._id, url: 'https://www.alpha.test/', label: 'Alpha',
    gscPropertyId: 'https://www.alpha.test/', verified: true,
  });
  return { org, owner, wsA, wsB, site };
}
async function addMember(t, tag, role, scope, ws) {
  const m = await addUser(tag);
  await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  if (ws) await WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role });
  return m;
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/sites`;

async function connectProduct(t, product, code, who = t.owner, ws = t.wsA) {
  const au = await api('GET', `${W(ws)}/${product}/auth-url?force=true`, { token: who.token });
  assert.equal(au.status, 200, au.raw);
  return api('GET', `/api/gsc/callback?code=${code}&state=${encodeURIComponent(stateOf(au.body.authUrl))}`, {
    token: who.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
}
async function linkAlpha(t) {
  const r = await api('PUT', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token, body: { propertyId: 'properties/111' } });
  assert.equal(r.status, 200, r.raw);
  return r;
}
const httpError = (status, data, message = 'google said no') => Object.assign(new Error(message), { response: { status, data } });

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([Site.init(), Ga4Connection.init(), Ga4SiteLink.init()]);
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/sitesRoutes'));
  app.use('/api/workspace', require('../src/routes/ga4Routes'));
  app.get('/api/gsc/callback', authenticateToken, sitesController.handleGscCallback); // as index.js
  app.get('/api/gsc/state-origin', sitesController.getStateOrigin); // as index.js
  app.post('/api/gsc/hop', sitesController.gscHop); // as index.js
  server =await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  WINDOW = ga4Service.windowsFor('28d', 'Europe/Berlin').current;
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'sites', displayName: 'Sites', enabled: true, implemented: true });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxSites: 10, sitesSyncFrequency: 'daily' });
  tierService.clearTierCache();
  permissions.clearPermissionCache();
  ga4Service._clearCache();
  Object.assign(fake, { revoked: [], authOpts: null, dataLog: [], adminLog: [], dataHandler: null, refreshError: null, streamsError: null, gscError: null });
  gscPages.length = 0;
});

after(async () => {
  gscService.refreshSiteStats = realRefresh;
  if (server) server.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── OAuth dispatch (decision 2) ───────────────────────────────────────────

test('GA4 connect: auth-url signs product ga4 with the GA4 scope; the shared callback stores a Ga4Connection', async () => {
  const t = await seedOrg('connect');
  const au = await api('GET', `${W(t.wsA)}/ga4/auth-url`, { token: t.owner.token });
  assert.equal(au.status, 200, au.raw);
  assert.match(au.body.nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual(fake.authOpts.scope, [GA4_SCOPE, 'openid', 'email']);
  assert.equal(fake.authOpts.access_type, 'offline');
  const payload = gscService.verifyState(stateOf(au.body.authUrl), { nonce: au.body.nonce });
  assert.equal(payload.product, 'ga4');
  assert.equal(payload.userId, String(t.owner.user._id));

  // The Next callback route learns the product from state-origin.
  const so = await api('GET', `/api/gsc/state-origin?state=${encodeURIComponent(stateOf(au.body.authUrl))}`);
  assert.deepEqual(so.body, { returnOrigin: null, workspaceNumber: String(t.wsA.workspaceNumber), product: 'ga4' });

  const cb = await api('GET', `/api/gsc/callback?code=code-ga4-a&state=${encodeURIComponent(stateOf(au.body.authUrl))}`, {
    token: t.owner.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
  assert.equal(cb.status, 200, cb.raw);
  assert.deepEqual(cb.body, { success: true, product: 'ga4', workspaceNumber: String(t.wsA.workspaceNumber) });

  const conn = await Ga4Connection.findOne({ organizationId: t.org._id }).lean();
  assert.ok(conn.refreshToken && conn.refreshToken !== 'rt-ga4-a', 'refresh token stored encrypted');
  assert.equal(Ga4Connection.decrypt(conn.refreshToken), 'rt-ga4-a');
  assert.equal(conn.googleEmail, 'a@gmail.com');
  assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id }), 0, 'GSC untouched');

  // Already connected: no new consent unless forced.
  const again = await api('GET', `${W(t.wsA)}/ga4/auth-url`, { token: t.owner.token });
  assert.deepEqual(again.body, { alreadyConnected: true, googleEmail: 'a@gmail.com' });
});

test('GSC callback is unchanged and says product gsc; a GSC state never creates a GA4 connection', async () => {
  const t = await seedOrg('gscsame');
  const cb = await connectProduct(t, 'gsc', 'code-gsc-a');
  assert.equal(cb.status, 200, cb.raw);
  assert.equal(cb.body.product, 'gsc');
  assert.ok(Array.isArray(cb.body.properties));
  assert.equal(await Ga4Connection.countDocuments({}), 0);
  assert.ok((await GscConnection.findOne({ organizationId: t.org._id }).lean()).refreshToken);

  // A GA4 code on a GSC state is refused as a GSC scope denial (GSC flow unchanged).
  const wrong = await connectProduct(t, 'gsc', 'code-ga4-b');
  assert.equal(wrong.status, 403, wrong.raw);
  assert.equal(wrong.body.code, 'SCOPE_DENIED');
});

test('GA4 callback: scope denied answers SCOPE_DENIED (product ga4) and keeps a grant another connection uses', async () => {
  const t = await seedOrg('denied');
  assert.equal((await connectProduct(t, 'gsc', 'code-gsc-a')).status, 200);
  fake.revoked.length = 0;

  const shared = await connectProduct(t, 'ga4', 'code-ga4-denied-a');
  assert.equal(shared.status, 403, shared.raw);
  assert.deepEqual(shared.body, { error: 'Google Analytics permission was not granted.', code: 'SCOPE_DENIED', product: 'ga4' });
  assert.deepEqual(fake.revoked, [], 'account A is live for GSC: Google would revoke that grant too');

  const unused = await connectProduct(t, 'ga4', 'code-ga4-denied-c');
  assert.equal(unused.status, 403);
  assert.deepEqual(fake.revoked, ['at-rt-denied-c'], 'an unused partial grant is dropped');
  assert.equal(await Ga4Connection.countDocuments({}), 0);
});

test('GA4 callback refuses a wrong nonce, another user, and a member who is no longer org-wide', async () => {
  const t = await seedOrg('bind');
  const au = await api('GET', `${W(t.wsA)}/ga4/auth-url`, { token: t.owner.token });
  const state = encodeURIComponent(stateOf(au.body.authUrl));
  const bad = await api('GET', `/api/gsc/callback?code=code-ga4-a&state=${state}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': 'f'.repeat(32) } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'GSC_BAD_STATE');
  const other = await addMember(t, 'all-admin', 'admin', 'all');
  const stolen = await api('GET', `/api/gsc/callback?code=code-ga4-a&state=${state}`, { token: other.token, headers: { 'X-GSC-Nonce': au.body.nonce } });
  assert.equal(stolen.status, 400);

  const admin = await addMember(t, 'demoted', 'admin', 'all');
  const au2 = await api('GET', `${W(t.wsA)}/ga4/auth-url`, { token: admin.token });
  assert.equal(au2.status, 200, au2.raw);
  await OrgMember.updateOne({ userId: admin.user._id }, { $set: { accessScope: 'assigned' } });
  const demoted = await api('GET', `/api/gsc/callback?code=code-ga4-a&state=${encodeURIComponent(stateOf(au2.body.authUrl))}`, {
    token: admin.token, headers: { 'X-GSC-Nonce': au2.body.nonce },
  });
  assert.equal(demoted.status, 403);
  assert.equal(await Ga4Connection.countDocuments({}), 0);
});

test('S13 ticket hop: a parked GA4 grant is stored as a GA4 connection, never as GSC', async () => {
  const t = await seedOrg('ticket');
  const prev = process.env.GSC_WHITELABEL_TICKET_HOP;
  process.env.GSC_WHITELABEL_TICKET_HOP = '1';
  try {
    const nonce = 'a'.repeat(32);
    const ticket = 'b'.repeat(64);
    await PendingGscGrant.create({
      ticket,
      statePayload: { orgId: String(t.org._id), workspaceNumber: String(t.wsA.workspaceNumber), userId: String(t.owner.user._id), nonce, exp: Date.now() + 60000, returnOrigin: 'https://seo.agency.test', product: 'ga4' },
      tokens: GscConnection.encrypt(JSON.stringify({ access_token: 'at-x', refresh_token: 'rt-ga4-a', scope: `${GA4_SCOPE} openid email` })),
      googleEmail: 'a@gmail.com',
      googleSub: 'sub-a',
      expiresAt: new Date(Date.now() + 60000),
    });
    const r = await api('GET', `/api/gsc/callback?ticket=${ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.product, 'ga4');
    assert.equal(Ga4Connection.decrypt((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).refreshToken), 'rt-ga4-a');
    assert.equal(await GscConnection.countDocuments({}), 0);
  } finally {
    if (prev === undefined) delete process.env.GSC_WHITELABEL_TICKET_HOP; else process.env.GSC_WHITELABEL_TICKET_HOP = prev;
  }
});

test('S13 ticket hop (R2b): refusals of a parked GA4 grant name product ga4; GSC refusals keep their shape', async () => {
  const t = await seedOrg('ticketno');
  const viewer = await addMember(t, 'viewer', 'viewer', 'all', t.wsA);
  const prev = process.env.GSC_WHITELABEL_TICKET_HOP;
  process.env.GSC_WHITELABEL_TICKET_HOP = '1';
  const nonce = 'a'.repeat(32);
  const park = (ticket, { product, userId = t.owner.user._id } = {}) => PendingGscGrant.create({
    ticket,
    statePayload: { orgId: String(t.org._id), workspaceNumber: String(t.wsA.workspaceNumber), userId: String(userId), nonce, exp: Date.now() + 60000, returnOrigin: 'https://seo.agency.test', ...(product ? { product } : {}) },
    tokens: GscConnection.encrypt(JSON.stringify({ access_token: 'at-x', refresh_token: `rt-${ticket.slice(0, 4)}`, scope: `${GA4_SCOPE} openid email` })),
    googleEmail: 'a@gmail.com',
    googleSub: 'sub-a',
    expiresAt: new Date(Date.now() + 60000),
  });
  try {
    // Wrong nonce on a GA4 ticket: 400 GSC_BAD_STATE with product ga4.
    await park('c'.repeat(64), { product: 'ga4' });
    let r = await api('GET', `/api/gsc/callback?ticket=${'c'.repeat(64)}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': 'f'.repeat(32) } });
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.code, 'GSC_BAD_STATE');
    assert.equal(r.body.product, 'ga4');

    // The same refusal for a GSC ticket has no product field.
    await park('d'.repeat(64));
    r = await api('GET', `/api/gsc/callback?ticket=${'d'.repeat(64)}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': 'f'.repeat(32) } });
    assert.equal(r.status, 400, r.raw);
    assert.equal(r.body.code, 'GSC_BAD_STATE');
    assert.equal(r.body.product, undefined);

    // A user who is not an org-wide manager: 403 with product ga4 and GA4 wording.
    await park('e'.repeat(64), { product: 'ga4', userId: viewer.user._id });
    r = await api('GET', `/api/gsc/callback?ticket=${'e'.repeat(64)}`, { token: viewer.token, headers: { 'X-GSC-Nonce': nonce } });
    assert.equal(r.status, 403, r.raw);
    assert.equal(r.body.code, 'GSC_FORBIDDEN_ORG');
    assert.equal(r.body.product, 'ga4');
    assert.match(r.body.error, /Google Analytics/);
    assert.doesNotMatch(r.body.error, /[–—]/);
    assert.equal(await Ga4Connection.countDocuments({}), 0);
    assert.equal(await GscConnection.countDocuments({}), 0);
  } finally {
    if (prev === undefined) delete process.env.GSC_WHITELABEL_TICKET_HOP; else process.env.GSC_WHITELABEL_TICKET_HOP = prev;
  }
});

test('S13 hop leg: a GA4 state is exchanged for the GA4 scope and parked with product ga4', async () => {
  const t = await seedOrg('hop');
  const domainService = require('../src/services/domainService');
  const realResolve = domainService.resolveOrgByHost;
  const prev = process.env.GSC_WHITELABEL_TICKET_HOP;
  process.env.GSC_WHITELABEL_TICKET_HOP = '1';
  domainService.resolveOrgByHost = async (host) => (host === 'seo.agency.test' ? t.org._id : null);
  try {
    const mk = () => ga4Service.generateAuthUrl(t.org._id, t.wsA.workspaceNumber, {
      userId: String(t.owner.user._id), returnOrigin: 'https://seo.agency.test',
    });
    // A grant without the GA4 scope is refused as a GA4 scope denial.
    const denied = mk();
    const d = await api('POST', '/api/gsc/hop', { body: { code: 'code-gsc-a', state: stateOf(denied.authUrl) } });
    assert.equal(d.status, 403, d.raw);
    assert.equal(d.body.code, 'SCOPE_DENIED');
    assert.equal(d.body.product, 'ga4');

    const { authUrl, nonce } = mk();
    const hop = await api('POST', '/api/gsc/hop', { body: { code: 'code-ga4-a', state: stateOf(authUrl) } });
    assert.equal(hop.status, 200, hop.raw);
    const parked = await PendingGscGrant.findOne({ ticket: hop.body.ticket }).lean();
    assert.equal(parked.statePayload.product, 'ga4');
    const claim = await api('GET', `/api/gsc/callback?ticket=${hop.body.ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
    assert.equal(claim.status, 200, claim.raw);
    assert.equal(claim.body.product, 'ga4');
    assert.ok((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).refreshToken);
    assert.equal(await GscConnection.countDocuments({}), 0);
  } finally {
    domainService.resolveOrgByHost = realResolve;
    if (prev === undefined) delete process.env.GSC_WHITELABEL_TICKET_HOP; else process.env.GSC_WHITELABEL_TICKET_HOP = prev;
  }
});

// ─── Who (decision 1) and status ───────────────────────────────────────────

test('org-wide actions need an org-wide manager; status hides the email from others', async () => {
  const t = await seedOrg('who');
  assert.equal((await connectProduct(t, 'ga4', 'code-ga4-a')).status, 200);
  const assigned = await addMember(t, 'assigned-admin', 'admin', 'assigned', t.wsA);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all', t.wsA);

  for (const [method, path, body] of [
    ['GET', `${W(t.wsA)}/ga4/auth-url?force=true`],
    ['GET', `${W(t.wsA)}/ga4/properties`],
    ['DELETE', `${W(t.wsA)}/ga4/disconnect`],
    ['PUT', `${W(t.wsA)}/${t.site._id}/ga4`, { propertyId: 'properties/111' }],
    ['DELETE', `${W(t.wsA)}/${t.site._id}/ga4`],
  ]) {
    const r = await api(method, path, { token: assigned.token, body });
    assert.equal(r.status, 403, `${method} ${path}: ${r.raw}`);
    assert.equal(r.body.code, 'GSC_FORBIDDEN_ORG');
    const v = await api(method, path, { token: viewer.token, body });
    assert.equal(v.status, 403, `viewer ${method} ${path}`);
  }
  assert.ok((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).refreshToken);

  const own = await api('GET', `${W(t.wsA)}/ga4/status`, { token: t.owner.token });
  assert.equal(own.status, 200);
  assert.equal(own.body.connected, true);
  assert.equal(own.body.googleEmail, 'a@gmail.com');
  assert.equal(own.body.canManageConnection, true);
  assert.equal(own.body.needsReconnect, false);
  const v = await api('GET', `${W(t.wsA)}/ga4/status`, { token: viewer.token });
  assert.equal(v.status, 200);
  assert.equal(v.body.connected, true);
  assert.equal(v.body.googleEmail, null);
  assert.equal(v.body.canManageConnection, false);
});

// ─── Properties, suggestions, link (decisions 5, 6) ────────────────────────

test('properties list the account with web stream hosts; suggestions match the site host ignoring www', async () => {
  const t = await seedOrg('props');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  const r = await api('GET', `${W(t.wsA)}/ga4/properties`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.properties.length, 2);
  const alpha = r.body.properties.find((p) => p.propertyId === 'properties/111');
  assert.deepEqual(alpha.websiteUrls, ['https://alpha.test']);
  assert.deepEqual(alpha.suggestedSiteIds, [String(t.site._id)]);
  assert.equal(alpha.accountDisplayName, 'Agency A');
  const beta = r.body.properties.find((p) => p.propertyId === 'properties/222');
  assert.deepEqual(beta.websiteUrls, ['https://www.beta.test/shop'], 'only web streams');
  assert.deepEqual(beta.suggestedSiteIds, []);
  assert.ok(fake.adminLog.every((c) => c.version === 'v1beta'));

  // Per-site: a suggestion for managers only, never an automatic link.
  const g = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token });
  assert.equal(g.status, 200, g.raw);
  assert.equal(g.body.linked, false);
  assert.deepEqual(g.body.suggestion, { propertyId: 'properties/111', displayName: 'Alpha site' });
  assert.equal(await Ga4SiteLink.countDocuments({}), 0);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all', t.wsA);
  const gv = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4`, { token: viewer.token });
  assert.equal(gv.status, 200);
  assert.equal(gv.body.suggestion, null);

  // ?suggest=false never calls the Admin API; parallel misses share one listing.
  ga4Service._clearCache();
  fake.adminLog.length = 0;
  const quiet = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4?suggest=false`, { token: t.owner.token });
  assert.equal(quiet.body.suggestion, null);
  assert.equal(fake.adminLog.length, 0);
  await Promise.all([1, 2, 3, 4].map(() => api('GET', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token })));
  assert.equal(fake.adminLog.filter((c) => c.call === 'accountSummaries.list').length, 1);
});

test('a property whose streams cannot be read has no suggestion; a dead grant stops the listing', async () => {
  const t = await seedOrg('streams');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  fake.streamsError = httpError(403, { error: { code: 403, status: 'PERMISSION_DENIED' } });
  let r = await api('GET', `${W(t.wsA)}/ga4/properties`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.ok(r.body.properties.every((p) => p.websiteUrls.length === 0 && p.suggestedSiteIds.length === 0));
  ga4Service._clearCache();
  fake.streamsError = httpError(400, { error: 'invalid_grant' }, 'invalid_grant');
  r = await api('GET', `${W(t.wsA)}/ga4/properties`, { token: t.owner.token });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'GA4_REVOKED');
});

test('link validates the property id and requires it in the account; unlink removes the link', async () => {
  const t = await seedOrg('link');
  const notConnected = await api('PUT', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token, body: { propertyId: 'properties/111' } });
  assert.equal(notConnected.status, 400);
  assert.equal(notConnected.body.code, 'GA4_NOT_CONNECTED');
  await connectProduct(t, 'ga4', 'code-ga4-a');

  for (const bad of [undefined, 123, 'properties/abc', { $gt: '' }, 'properties/111/x', 'accounts/1']) {
    const r = await api('PUT', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token, body: { propertyId: bad } });
    assert.equal(r.status, 400, `propertyId ${JSON.stringify(bad)}`);
    assert.equal(r.body.code, 'VALIDATION');
  }
  const missing = await api('PUT', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token, body: { propertyId: 'properties/999' } });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, 'GA4_PROPERTY_NOT_FOUND');

  // A site of another workspace is not reachable from this one.
  const otherWs = await api('PUT', `${W(t.wsB)}/${t.site._id}/ga4`, { token: t.owner.token, body: { propertyId: 'properties/111' } });
  assert.equal(otherWs.status, 404);

  const ok = await linkAlpha(t);
  assert.equal(ok.body.linked, true);
  assert.equal(ok.body.propertyId, 'properties/111');
  assert.equal(ok.body.displayName, 'Alpha site');
  const link = await Ga4SiteLink.findOne({ siteId: t.site._id }).lean();
  assert.equal(String(link.organizationId), String(t.org._id));
  assert.equal(String(link.workspaceId), String(t.wsA._id));
  assert.equal(String(link.linkedBy), String(t.owner.user._id));

  const g = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token });
  assert.equal(g.body.linked, true);
  assert.equal(g.body.accountDisplayName, 'Agency A');

  const del = await api('DELETE', `${W(t.wsA)}/${t.site._id}/ga4`, { token: t.owner.token });
  assert.equal(del.status, 200);
  assert.deepEqual(del.body, { linked: false });
  assert.equal(await Ga4SiteLink.countDocuments({}), 0);
});

// ─── Data (decisions 7, 8, 9) ──────────────────────────────────────────────

test('data endpoints: NOT_CONNECTED, NOT_LINKED, bad dateRange, unknown site', async () => {
  const t = await seedOrg('gates');
  const url = `${W(t.wsA)}/${t.site._id}/ga4/overview`;
  let r = await api('GET', url, { token: t.owner.token });
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { error: 'Google Analytics is not connected.', code: 'GA4_NOT_CONNECTED' });
  await connectProduct(t, 'ga4', 'code-ga4-a');
  r = await api('GET', url, { token: t.owner.token });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'GA4_NOT_LINKED');
  r = await api('GET', `${url}?dateRange=99d`, { token: t.owner.token });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'INVALID_DATE_RANGE');
  r = await api('GET', `${W(t.wsA)}/${'0'.repeat(24)}/ga4/overview`, { token: t.owner.token });
  assert.equal(r.status, 404);
  assert.equal(fake.dataLog.length, 0, 'no Data API call before the gates pass');
});

test('overview: totals, previous window, zero-filled series, channels, currency and keyEvents metrics', async () => {
  const t = await seedOrg('overview');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  await linkAlpha(t);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all', t.wsA);
  const r = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4/overview?dateRange=28d`, { token: viewer.token });
  assert.equal(r.status, 200, r.raw);
  const b = r.body;
  assert.equal(b.propertyId, 'properties/111');
  assert.deepEqual(b.range, WINDOW);
  assert.equal(b.previousRange.endDate < b.range.startDate, true);
  assert.equal(b.currencyCode, 'EUR');
  assert.equal(b.hasRevenue, true);
  assert.deepEqual(b.totals, {
    sessions: 1000, engagedSessions: 600, engagementRate: 60, avgEngagementSeconds: 90,
    keyEvents: 50, keyEventRate: 4, revenue: 1234.5, newUsers: 700,
  });
  assert.equal(b.previousTotals.sessions, 800);
  assert.equal(b.timeSeries.dates.length, 28);
  assert.equal(b.timeSeries.dates[0], WINDOW.startDate);
  assert.equal(b.timeSeries.sessions[0], 30);
  assert.equal(b.timeSeries.sessions[27], 40);
  assert.equal(b.timeSeries.sessions[10], 0, 'missing days are zero');
  assert.equal(b.timeSeries.revenue[27], 5.5);
  assert.deepEqual(b.channels[0], { channel: 'Organic Search', sessions: 500, engagedSessions: 300, keyEvents: 20, revenue: 600 });

  const bodies = fake.dataLog.map((c) => c.body);
  assert.ok(fake.dataLog.every((c) => c.version === 'v1beta' && c.property === 'properties/111'));
  const names = new Set(bodies.flatMap((x) => (x.metrics || []).map((m) => m.name)));
  assert.ok(names.has('keyEvents') && !names.has('conversions'), 'keyEvents, never conversions');
  assert.deepEqual(bodies[0].dateRanges, [
    { startDate: '28daysAgo', endDate: 'yesterday', name: 'current' },
    { startDate: '56daysAgo', endDate: '29daysAgo', name: 'previous' },
  ]);

  // Cached: a second read makes no new Google call.
  const before = fake.dataLog.length;
  assert.equal((await api('GET', `${W(t.wsA)}/${t.site._id}/ga4/overview?dateRange=28d`, { token: t.owner.token })).status, 200);
  assert.equal(fake.dataLog.length, before);
});

test('AI traffic groups sources by assistant, adds GA4 native AI channel sessions as Other AI, never double counts', async () => {
  const t = await seedOrg('ai');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  await linkAlpha(t);
  const r = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4/ai-traffic?dateRange=28d`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  const b = r.body;
  assert.equal(b.totals.sessions, 58);
  assert.equal(b.totals.keyEvents, 5);
  assert.equal(b.totals.revenue, 100);
  assert.equal(b.totals.shareOfSessions, 5.8);
  assert.equal(b.previousTotals.sessions, 20);
  assert.equal(b.previousTotals.shareOfSessions, 2.5);
  assert.deepEqual(b.assistants.map((a) => [a.assistant, a.sessions]), [['chatgpt', 40], ['perplexity', 15], ['other', 3]]);
  assert.deepEqual(b.assistants.find((a) => a.assistant === 'perplexity').sources, ['perplexity.ai', 'www.perplexity.ai']);
  assert.equal(b.assistants[0].label, 'ChatGPT');
  assert.deepEqual(b.landingPages[0], { page: '/pricing', sessions: 30, keyEvents: 3, revenue: 90, assistants: ['chatgpt', 'perplexity'] });
  assert.equal(b.timeSeries.dates.length, 28);
  assert.equal(b.timeSeries.sessions[27], 7);
  assert.equal(b.lowerBound, true);

  // One OR filter: our host list (anchored PARTIAL_REGEXP on sessionSource and
  // sessionManualSource), GA4's AI Assistant channel, the ai-assistant medium.
  const filtered = fake.dataLog.filter((c) => c.body.dimensionFilter);
  assert.equal(filtered.length, 3);
  const exprs = filtered[0].body.dimensionFilter.orGroup.expressions.map((e) => e.filter);
  assert.deepEqual(exprs.map((f) => [f.fieldName, f.stringFilter.matchType]), [
    ['sessionSource', 'PARTIAL_REGEXP'], ['sessionManualSource', 'PARTIAL_REGEXP'],
    ['sessionDefaultChannelGroup', 'EXACT'], ['sessionMedium', 'EXACT'],
  ]);
  assert.equal(exprs[2].stringFilter.value, 'AI Assistant');
});

test('landing pages join Search Console clicks by normalised path and never fail when GSC fails', async () => {
  const t = await seedOrg('landing');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  await linkAlpha(t);
  const base = `${W(t.wsA)}/${t.site._id}/ga4/landing-pages`;

  // No GSC connection: GSC columns are null.
  let r = await api('GET', `${base}?dateRange=28d`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.gsc.available, false);
  assert.equal(r.body.rows[0].gscClicks, null);
  assert.equal(r.body.truncated, true);
  assert.equal(r.body.hasRevenue, true);

  await GscConnection.create({ organizationId: t.org._id, refreshToken: GscConnection.encrypt('rt-gsc-a'), googleSub: 'sub-a', googleEmail: 'a@gmail.com' });
  gscPages.push(
    { keys: ['https://www.alpha.test/pricing'], clicks: 30, impressions: 300, position: 4 },
    { keys: ['https://alpha.test/blog/a'], clicks: 10, impressions: 100, position: 8 },
    { keys: ['https://other.alpha.test/pricing'], clicks: 99, impressions: 999, position: 1 },
  );
  r = await api('GET', `${base}?dateRange=28d&channel=organic`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.gsc.available, true);
  assert.equal(r.body.channel, 'organic');
  const byPage = Object.fromEntries(r.body.rows.map((x) => [x.page, x]));
  assert.deepEqual([byPage['/pricing'].gscClicks, byPage['/pricing'].gscImpressions, byPage['/pricing'].gscPosition], [30, 300, 4]);
  assert.equal(byPage['/Blog/A/'].gscClicks, 10, 'case and trailing slash do not break the join');
  assert.equal(byPage['(not set)'].gscClicks, null, '(not set) has no Search Console page (V-GA4-BE-7)');
  assert.equal(byPage['/pricing'].engagementRate, 70);
  const organic = fake.dataLog.at(-1).body.dimensionFilter;
  assert.deepEqual(organic, { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } } });

  // GSC fails: GA4 rows still come back, GSC columns null.
  ga4Service._clearCache();
  fake.gscError = httpError(500, { error: { code: 500, message: 'boom' } });
  r = await api('GET', `${base}?dateRange=28d`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.gsc.available, false);
  assert.equal(r.body.rows[0].gscClicks, null);

  r = await api('GET', `${base}?channel=paid`, { token: t.owner.token });
  assert.equal(r.status, 400);
  r = await api('GET', `${base}?channel[$ne]=x`, { token: t.owner.token });
  assert.equal(r.status, 400);
});

test('errors map to GA4 codes; only a dead grant flags needsReconnect, and only for GA4', async () => {
  const t = await seedOrg('errors');
  await GscConnection.create({ organizationId: t.org._id, refreshToken: GscConnection.encrypt('rt-gsc-a'), googleSub: 'sub-a', googleEmail: 'a@gmail.com' });
  await connectProduct(t, 'ga4', 'code-ga4-a');
  await linkAlpha(t);
  const url = (range) => `${W(t.wsA)}/${t.site._id}/ga4/overview?dateRange=${range}`;
  const cases = [
    ['7d', httpError(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'no access' } }), 409, 'GA4_PROPERTY_FORBIDDEN'],
    ['3m', httpError(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'tokens' } }), 429, 'GA4_QUOTA'],
    ['6m', httpError(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Google Analytics Data API has not been used in project 1', details: [{ reason: 'SERVICE_DISABLED' }] } }), 503, 'GA4_API_DISABLED'],
    ['12m', httpError(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'bad metric' } }), 502, 'GA4_UPSTREAM'],
  ];
  ga4Service._resetServerConfigAlert();
  for (const [range, err, status, code] of cases) {
    fake.dataHandler = () => { throw err; };
    const r = await api('GET', url(range), { token: t.owner.token });
    assert.equal(r.status, status, `${code}: ${r.raw}`);
    assert.equal(r.body.code, code);
    assert.doesNotMatch(r.body.error, /no access|tokens|has not been used|bad metric/, 'raw Google text never reaches the user');
    if (code === 'GA4_QUOTA') assert.equal(r.body.retryAfter, ga4Service.QUOTA_RETRY_AFTER_S);
    // A quota failure blocks the property for a while (ga4R2 tests that); start clean.
    ga4Service._clearCache();
  }
  assert.equal((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).needsReconnect, false);

  // A 401 whose refresh still works is not a revoke.
  fake.dataHandler = () => { throw httpError(401, { error: { code: 401, status: 'UNAUTHENTICATED' } }); };
  let r = await api('GET', url('28d'), { token: t.owner.token });
  assert.equal(r.body.code, 'GA4_UPSTREAM');
  assert.equal((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).needsReconnect, false);

  // invalid_grant: GA4 needs a reconnect; the GSC connection is untouched.
  ga4Service._clearCache();
  fake.dataHandler = () => { throw httpError(400, { error: 'invalid_grant' }, 'invalid_grant'); };
  r = await api('GET', url('28d'), { token: t.owner.token });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'GA4_REVOKED');
  const conn = await Ga4Connection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.needsReconnect, true);
  assert.equal(conn.needsReconnectReason, 'revoked');
  assert.notEqual((await GscConnection.findOne({ organizationId: t.org._id }).lean()).needsReconnect, true);
  const st = await api('GET', `${W(t.wsA)}/ga4/status`, { token: t.owner.token });
  assert.equal(st.body.needsReconnect, true);
  // Next calls answer GA4_REVOKED without calling Google.
  const calls = fake.dataLog.length;
  r = await api('GET', url('7d'), { token: t.owner.token });
  assert.equal(r.body.code, 'GA4_REVOKED');
  assert.equal(fake.dataLog.length, calls);
  // Reconnecting clears it.
  assert.equal((await connectProduct(t, 'ga4', 'code-ga4-a2')).status, 200);
  assert.equal((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).needsReconnect, false);
});

// ─── Disconnect and the shared-account rule ────────────────────────────────

test('disconnect revokes only when no GSC or GA4 connection uses the Google account; links stay', async () => {
  const t = await seedOrg('disc');
  await connectProduct(t, 'gsc', 'code-gsc-a');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  await linkAlpha(t);
  fake.revoked.length = 0;

  let r = await api('DELETE', `${W(t.wsA)}/ga4/disconnect`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.body, { connected: false });
  assert.deepEqual(fake.revoked, [], 'same account is live for GSC in this org: no revoke');
  assert.equal(await Ga4Connection.countDocuments({}), 0);
  assert.equal(await Ga4SiteLink.countDocuments({}), 1, 'links stay');
  r = await api('GET', `${W(t.wsA)}/${t.site._id}/ga4/overview`, { token: t.owner.token });
  assert.equal(r.body.code, 'GA4_NOT_CONNECTED');

  // GSC disconnect now: no GA4 user of account A, so GSC revokes as before.
  await api('DELETE', `${W(t.wsA)}/gsc/disconnect`, { token: t.owner.token });
  assert.deepEqual(fake.revoked, ['rt-gsc-a']);

  // GA4 with account B (no other user): revoked on disconnect.
  fake.revoked.length = 0;
  await connectProduct(t, 'ga4', 'code-ga4-b');
  await api('DELETE', `${W(t.wsA)}/ga4/disconnect`, { token: t.owner.token });
  assert.deepEqual(fake.revoked, ['rt-ga4-b']);
});

test('GSC disconnect keeps the grant when GA4 uses the same Google account (cross-product rule)', async () => {
  const t = await seedOrg('cross');
  await connectProduct(t, 'gsc', 'code-gsc-a');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  fake.revoked.length = 0;
  const r = await api('DELETE', `${W(t.wsA)}/gsc/disconnect`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(fake.revoked, [], 'revoking would kill the GA4 grant of the same account');
  assert.ok((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).refreshToken);
});

test('switching the GA4 account revokes the old grant unless it is shared; same account never revokes', async () => {
  const t = await seedOrg('switch');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  fake.revoked.length = 0;
  await connectProduct(t, 'ga4', 'code-ga4-a2'); // same account: keep
  assert.deepEqual(fake.revoked, []);
  await connectProduct(t, 'ga4', 'code-ga4-b'); // A -> B: A unused elsewhere
  assert.deepEqual(fake.revoked, ['rt-ga4-a2']);
  assert.equal((await Ga4Connection.findOne({ organizationId: t.org._id }).lean()).googleEmail, 'b@gmail.com');

  const t2 = await seedOrg('switch2');
  await connectProduct(t2, 'ga4', 'code-ga4-b'); // B is now also used by org t2
  fake.revoked.length = 0;
  await connectProduct(t, 'ga4', 'code-ga4-a'); // B -> A in org t: B shared with t2, keep
  assert.deepEqual(fake.revoked, []);
});

// ─── Pure helpers ──────────────────────────────────────────────────────────

test('aiReferrers: host matching, the regex agrees with matchSource, unknowns are null', () => {
  const re = new RegExp(`^${aiReferrers.sourceRegex()}$`, 'i');
  const yes = {
    'chatgpt.com': 'chatgpt', 'chat.openai.com': 'chatgpt', 'www.perplexity.ai': 'perplexity', 'perplexity.ai': 'perplexity',
    'gemini.google.com': 'gemini', 'bard.google.com': 'gemini', 'copilot.microsoft.com': 'copilot', 'edgeservices.bing.com': 'copilot',
    'claude.ai': 'claude', 'chat.deepseek.com': 'deepseek', 'deepseek.com': 'deepseek', 'grok.com': 'grok', 'x.ai': 'grok',
    'meta.ai': 'metaai', 'www.meta.ai': 'metaai', 'chat.mistral.ai': 'mistral', 'you.com': 'youcom', 'phind.com': 'phind', 'ChatGPT.com': 'chatgpt',
  };
  for (const [src, id] of Object.entries(yes)) {
    assert.equal(aiReferrers.matchSource(src)?.id, id, src);
    assert.ok(re.test(src), `regex matches ${src}`);
  }
  for (const src of ['google', 'bing.com', 'notchatgpt.com', 'chatgpt.com.evil.test', 'facebook.com', '', 'openai.com', 'copilot.cloud.microsoft']) {
    assert.equal(aiReferrers.matchSource(src), null, src);
    assert.equal(re.test(src), false, `regex rejects ${src}`);
  }
  assert.equal(aiReferrers.matchSource('https://chatgpt.com/c/123')?.id, 'chatgpt');
  assert.equal(aiReferrers.assistantForSource('new-ai.example').id, 'other');
});

test('normalizePath, hostOf and date windows', () => {
  assert.equal(ga4Service.normalizePath('/Blog/A/'), '/blog/a');
  assert.equal(ga4Service.normalizePath('https://www.alpha.test/blog/a?x=1'), '/blog/a');
  assert.equal(ga4Service.normalizePath('/'), '/');
  assert.equal(ga4Service.normalizePath('(not set)'), null);
  assert.equal(ga4Service.normalizePath('/caf%C3%A9'), '/café');
  assert.equal(ga4Service.hostOf('https://WWW.Alpha.test:443/x'), 'alpha.test');
  assert.equal(ga4Service.hostOf('alpha.test'), 'alpha.test');
  assert.equal(ga4Service.hostOf(''), null);
  const now = new Date('2026-03-10T23:30:00Z'); // already 2026-03-11 in Berlin
  const w = ga4Service.windowsFor('7d', 'Europe/Berlin', now);
  assert.deepEqual(w.current, { startDate: '2026-03-04', endDate: '2026-03-10' });
  assert.deepEqual(w.previous, { startDate: '2026-02-25', endDate: '2026-03-03' });
  assert.deepEqual(w.query.current, { startDate: '7daysAgo', endDate: 'yesterday' });
  assert.deepEqual(ga4Service.windowsFor('7d', 'Not/AZone', now).current, { startDate: '2026-03-03', endDate: '2026-03-09' });
  assert.equal(ga4Service.windowsFor('12m', null, now).days, 365);
});

test('low Data API quota is logged once per interval; healthy quota is silent', () => {
  const now = Date.now();
  // consumed = this request's cost; remaining = what the bucket has left (V-GA4-BE-1).
  assert.equal(ga4Service.logLowQuota('properties/q1', { tokensPerHour: { consumed: 10, remaining: 39900 } }, now), false);
  const low = { tokensPerProjectPerHour: { consumed: 12, remaining: 1000 } };
  assert.equal(ga4Service.logLowQuota('properties/q1', low, now), true);
  assert.equal(ga4Service.logLowQuota('properties/q1', low, now + 1000), false, 'rate limited');
  assert.equal(ga4Service.logLowQuota('properties/q1', null, now), false);
});

test('the response cache is bounded', async () => {
  const t = await seedOrg('bounded');
  await connectProduct(t, 'ga4', 'code-ga4-a');
  for (let i = 0; i < ga4Service.CACHE_MAX_ENTRIES + 20; i++) {
    await ga4Service.getLandingPages(t.org._id, `properties/${1000 + i}`, '7d', 'all');
  }
  assert.ok(ga4Service._cacheSize() <= ga4Service.CACHE_MAX_ENTRIES);
});
