/**
 * Sites / GSC fix pass, group BE-A (routes, controller, models, auth glue).
 *
 * Real sitesRoutes + the /api/gsc/callback and /api/gsc/state-origin mounts
 * as index.js has them, real controllers / services / models, in-memory
 * MongoDB, googleapis faked (no network).
 *
 * Covers: S1 (callback binding), S2/S3 (org-wide manager), S4 (dateRange),
 * S5 (email only for managers), S7 (key format), S8/U7/U8/W2 (createSite
 * validation, server-derived url), S9 (audit), U6 (duplicate before quota,
 * names the workspace), U9 (parallel creates), C1/C4 (createSite ignores
 * persistData), C3 (persist-data OFF purges), L3 (delete locked site),
 * L4 (status + error mapping), L5 (switch account only after success),
 * L6 (preference + computed fields), L9 (syncErrorCode), S13 (state-origin),
 * and the W2 migration script. Round 2: L7b (callback syncs what it
 * unlocks), C3 (last site removed purges the workspace), an incomplete purge
 * on persist-data OFF, and the L6 syncFrequency migration step.
 *
 *   node --test tests/sitesFixBEA.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'bea-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.GOOGLE_CLIENT_ID = 'bea-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'bea-client-secret';
process.env.APP_URL = 'http://127.0.0.1:9';
process.env.NODE_ENV = 'test';

// ─── Fake googleapis (no network) ──────────────────────────────────────────
const { google } = require('googleapis');
const ACCOUNTS = {
  'code-a': { rt: 'rt-a', email: 'a@gmail.com', sub: 'sub-a', props: [
    ['https://a.example/', 'siteOwner'],
    ['https://b.example/', 'siteOwner'],
    ['sc-domain:dom.example', 'siteFullUser'],
    ['https://old.example/', 'siteUnverifiedUser'],
    ['https://c.example/', 'siteOwner'],
    ['https://d.example/', 'siteOwner'],
  ] },
  'code-a-again': { rt: 'rt-a2', email: 'a@gmail.com', sub: 'sub-a', props: [['https://a.example/', 'siteOwner']] },
  'code-b': { rt: 'rt-b', email: 'b@gmail.com', sub: 'sub-b', props: [['https://new.example/', 'siteOwner']] },
};
const revoked = [];
class FakeOAuth2 {
  constructor() { this.credentials = {}; this.handlers = {}; }
  generateAuthUrl(o) { return `https://accounts.google.test/auth?state=${encodeURIComponent(o.state)}`; }
  async getToken(code) {
    const a = ACCOUNTS[code];
    if (!a) throw new Error('invalid_grant');
    return { tokens: { access_token: `at-${a.rt}`, refresh_token: a.rt, id_token: code,
      scope: 'https://www.googleapis.com/auth/webmasters.readonly openid email', expiry_date: Date.now() + 3600e3 } };
  }
  async verifyIdToken({ idToken }) {
    const a = ACCOUNTS[idToken];
    return { getPayload: () => ({ email: a.email, sub: a.sub }) };
  }
  async revokeToken(t) { revoked.push(t); }
  setCredentials(c) { this.credentials = c; }
  on(ev, fn) { this.handlers[ev] = fn; }
}
google.auth.OAuth2 = FakeOAuth2;
const queryLog = [];
google.searchconsole = ({ auth }) => {
  const rt = auth.credentials.refresh_token;
  const acct = Object.values(ACCOUNTS).find((a) => a.rt === rt);
  return {
    sites: { list: async () => ({ data: { siteEntry: (acct ? acct.props : []).map(([siteUrl, permissionLevel]) => ({ siteUrl, permissionLevel })) } }) },
    searchanalytics: { query: async ({ siteUrl, requestBody }) => { queryLog.push({ siteUrl, requestBody }); return { data: { rows: [] } }; } },
  };
};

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
const GscPeriodStat = require('../src/models/GscPeriodStat');
const AuditLog = require('../src/models/AuditLog');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const gscService = require('../src/services/gscService');
const sitesController = require('../src/controllers/sitesController');
const { authenticateToken } = require('../src/middleware/auth');
const { isOrgWideManager } = require('../src/middleware/orgWideManage');
const { migrateSiteDomainUrls } = require('../src/scripts/migrateSiteDomainUrls');

// Keep fire-and-forget refreshes out of the way (they are BE-B's subject).
const realRefresh = gscService.refreshSiteStats;
const refreshCalls = [];
gscService.refreshSiteStats = async (id) => { refreshCalls.push(String(id)); };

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
let n = 880000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function addWorkspace(org, name) {
  return Workspace.create({ workspaceNumber: n++, userId: org.ownerId, organizationId: org._id, name });
}
/** Org with owner, workspace A, workspace B. */
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await addWorkspace(org, 'Client A');
  const wsB = await addWorkspace(org, 'Client B');
  return { org, owner, wsA, wsB };
}
async function addMember(t, tag, role, scope, ws) {
  const m = await addUser(tag);
  await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  if (ws) await WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role });
  return m;
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/sites`;

/** Real connect flow: auth-url -> callback with the nonce header. */
async function connectGsc(t, ws, code = 'code-a', who = t.owner, { force = false } = {}) {
  const au = await api('GET', `${W(ws)}/gsc/auth-url${force ? '?force=true' : ''}`, { token: who.token });
  assert.equal(au.status, 200, au.raw);
  assert.ok(au.body.authUrl && au.body.nonce, 'auth-url returns { authUrl, nonce }');
  const cb = await api('GET', `/api/gsc/callback?code=${code}&state=${encodeURIComponent(stateOf(au.body.authUrl))}`, {
    token: who.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
  return cb;
}
async function setTier({ maxSites = 10, sitesSyncFrequency = 'daily' } = {}) {
  await TierConfig.deleteMany({ tier: 'free' });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxSites, sitesSyncFrequency });
  tierService.clearTierCache();
}
const settle = () => new Promise((r) => setTimeout(r, 150));

// mongod refuses to build indexes below 500 MB of free disk. That guard is
// about real data, not a throwaway test DB, so it is lowered for this run.
let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({
      instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] },
    });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Site.init();
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/sitesRoutes'));
  app.get('/api/gsc/callback', authenticateToken, sitesController.handleGscCallback); // as index.js
  app.get('/api/gsc/state-origin', sitesController.getStateOrigin); // as index.js
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'sites', displayName: 'Sites', enabled: true, implemented: true });
  await setTier();
  permissions.clearPermissionCache();
  revoked.length = 0;
  refreshCalls.length = 0;
});

after(async () => {
  gscService.refreshSiteStats = realRefresh;
  await settle();
  if (server) server.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── Decision 1: org-wide manager (S2, S3, S5, L3) ─────────────────────────

test('S2/S3: an assigned-scope admin cannot run org-wide GSC actions; owner and all-scope admin can', async () => {
  const t = await seedOrg('s2');
  assert.equal((await connectGsc(t, t.wsA)).status, 200);
  const x = await addMember(t, 'assigned-admin', 'admin', 'assigned', t.wsB);
  const all = await addMember(t, 'all-admin', 'admin', 'all');

  for (const [method, path, body] of [
    ['GET', `${W(t.wsB)}/gsc/auth-url?force=true`],
    ['GET', `${W(t.wsB)}/gsc/properties`],
    ['DELETE', `${W(t.wsB)}/gsc/disconnect`],
    ['PATCH', `${W(t.wsB)}/gsc/persist-data`, { persistData: false }],
    ['POST', W(t.wsB), { gscPropertyId: 'https://a.example/' }],
  ]) {
    const r = await api(method, path, { token: x.token, body });
    assert.equal(r.status, 403, `${method} ${path}: ${r.raw}`);
    assert.equal(r.body.code, 'GSC_FORBIDDEN_ORG');
  }
  // Nothing changed for the org.
  const conn = await GscConnection.findOne({ organizationId: t.org._id }).lean();
  assert.ok(conn.refreshToken);
  assert.equal(conn.persistData, true);

  const props = await api('GET', `${W(t.wsB)}/gsc/properties`, { token: all.token });
  assert.equal(props.status, 200, props.raw);
  assert.equal(await isOrgWideManager(t.org._id, t.owner.user._id), true);
  assert.equal(await isOrgWideManager(t.org._id, x.user._id), false);
  assert.equal(await isOrgWideManager(t.org._id, all.user._id), true);
});

test('S5 + decision 9: status hides googleEmail from non-managers and reports permissions', async () => {
  const t = await seedOrg('s5');
  await connectGsc(t, t.wsA);
  const x = await addMember(t, 'assigned-admin', 'admin', 'assigned', t.wsB);
  const viewer = await addMember(t, 'viewer', 'viewer', 'all');

  const own = await api('GET', `${W(t.wsA)}/gsc/status`, { token: t.owner.token });
  assert.deepEqual(own.body, {
    connected: true, googleEmail: 'a@gmail.com', persistData: true, needsReconnect: false,
    reconnectReason: null, canManageConnection: true, canManageSites: true,
  });
  const ax = await api('GET', `${W(t.wsB)}/gsc/status`, { token: x.token });
  assert.equal(ax.body.connected, true);
  assert.equal(ax.body.googleEmail, null);
  assert.equal(ax.body.canManageConnection, false);
  assert.equal(ax.body.canManageSites, true);
  const v = await api('GET', `${W(t.wsA)}/gsc/status`, { token: viewer.token });
  assert.equal(v.body.googleEmail, null);
  assert.equal(v.body.canManageSites, false);

  // L4: a revoked grant shows up as needsReconnect.
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { needsReconnect: true, needsReconnectReason: 'revoked' } });
  const r = await api('GET', `${W(t.wsA)}/gsc/status`, { token: t.owner.token });
  assert.equal(r.body.needsReconnect, true);
  assert.equal(r.body.reconnectReason, 'revoked');
});

test('S2: disconnect is refused from a locked workspace even though it is a DELETE', async () => {
  const t = await seedOrg('lockws');
  await connectGsc(t, t.wsA);
  await Workspace.updateOne({ _id: t.wsB._id }, { $set: { locked: true } });
  const r = await api('DELETE', `${W(t.wsB)}/gsc/disconnect`, { token: t.owner.token });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'WORKSPACE_LOCKED');
  assert.ok((await GscConnection.findOne({ organizationId: t.org._id }).lean()).refreshToken);
});

test('L3: a locked site can be deleted by a workspace-scoped manager of its workspace', async () => {
  const t = await seedOrg('l3');
  await connectGsc(t, t.wsA);
  const x = await addMember(t, 'assigned-admin', 'admin', 'assigned', t.wsB);
  const site = await Site.create({ organizationId: t.org._id, workspaceId: t.wsB._id, url: 'https://gone.example/', gscPropertyId: 'https://gone.example/', locked: true, verified: true });
  const r = await api('DELETE', `${W(t.wsB)}/${site._id}`, { token: x.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(await Site.countDocuments({ _id: site._id }), 0);
  await settle();
  assert.ok(await AuditLog.findOne({ action: 'site.delete', resourceId: String(site._id) }));
});

// ─── S1 / decision 6: the callback trusts nothing blindly ──────────────────

test('S1: callback needs the nonce header, the same user, and a still-valid org-wide manager', async () => {
  const t = await seedOrg('s1');
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url`, { token: t.owner.token });
  const state = encodeURIComponent(stateOf(au.body.authUrl));

  // No nonce (the link was sent to someone else / replayed): 400.
  const noNonce = await api('GET', `/api/gsc/callback?code=code-b&state=${state}`, { token: t.owner.token });
  assert.equal(noNonce.status, 400);
  assert.equal(noNonce.body.code, 'GSC_BAD_STATE');

  // A logged-in user of another org with the right nonce still fails: wrong user.
  const victim = await seedOrg('victim');
  const other = await api('GET', `/api/gsc/callback?code=code-b&state=${state}`, {
    token: victim.owner.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
  assert.equal(other.status, 400);
  assert.equal(other.body.code, 'GSC_BAD_STATE');

  // Tampered state: 400.
  const bad = await api('GET', `/api/gsc/callback?code=code-a&state=${state}x`, {
    token: t.owner.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
  assert.equal(bad.status, 400);
  assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id, refreshToken: { $ne: null } }), 0);

  // An all-scope admin starts a connect, is then removed from the org: 403.
  const admin = await addMember(t, 'ex-admin', 'admin', 'all');
  const au2 = await api('GET', `${W(t.wsA)}/gsc/auth-url`, { token: admin.token });
  assert.equal(au2.status, 200, au2.raw);
  await OrgMember.deleteOne({ userId: admin.user._id });
  const removed = await api('GET', `/api/gsc/callback?code=code-b&state=${encodeURIComponent(stateOf(au2.body.authUrl))}`, {
    token: admin.token, headers: { 'X-GSC-Nonce': au2.body.nonce },
  });
  assert.equal(removed.status, 403);
  assert.equal(removed.body.code, 'GSC_FORBIDDEN_ORG');
  assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id, refreshToken: { $ne: null } }), 0);

  // The owner with the right nonce connects; the connect is audited.
  const ok = await api('GET', `/api/gsc/callback?code=code-a&state=${state}`, {
    token: t.owner.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(String(ok.body.workspaceNumber), String(t.wsA.workspaceNumber));
  await settle();
  const audit = await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.connect' }).lean();
  assert.ok(audit, 'gsc.connect audited');
  assert.equal(audit.meta.googleEmail, 'a@gmail.com');
});

test('S13: state-origin verifies the HMAC and returns the origin and workspace number only', async () => {
  const t = await seedOrg('s13');
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url`, { token: t.owner.token });
  const state = encodeURIComponent(stateOf(au.body.authUrl));
  const r = await api('GET', `/api/gsc/state-origin?state=${state}`);
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.body, { returnOrigin: null, workspaceNumber: String(t.wsA.workspaceNumber) });
  const bad = await api('GET', `/api/gsc/state-origin?state=${state}AA`);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'GSC_BAD_STATE');
});

// ─── L5 / decision 7: switch account ──────────────────────────────────────

test('L5: switch account keeps the old grant until the new one is stored, then revokes it and relocks sites', async () => {
  const t = await seedOrg('l5');
  await connectGsc(t, t.wsA, 'code-a');
  const add = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  assert.equal(add.status, 201, add.raw);

  // Starting a switch (force auth-url) changes nothing; cancelling at Google leaves it intact.
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url?force=true`, { token: t.owner.token });
  assert.equal(au.status, 200);
  const before = await GscConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(GscConnection.decrypt(before.refreshToken), 'rt-a');
  assert.equal((await Site.findById(add.body.site._id).lean()).locked, false);
  assert.deepEqual(revoked, []);

  const cb = await api('GET', `/api/gsc/callback?code=code-b&state=${encodeURIComponent(stateOf(au.body.authUrl))}`, {
    token: t.owner.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
  assert.equal(cb.status, 200, cb.raw);
  const afterConn = await GscConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(GscConnection.decrypt(afterConn.refreshToken), 'rt-b');
  assert.equal(afterConn.googleEmail, 'b@gmail.com');
  assert.deepEqual(revoked, ['rt-a'], 'old grant revoked after the switch');
  assert.equal((await Site.findById(add.body.site._id).lean()).locked, true, 'site of the old account locked');
  await settle();
  const audit = await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.switch_account' }).lean();
  assert.ok(audit);
  assert.equal(audit.meta.previousGoogleEmail, 'a@gmail.com');
  assert.equal(audit.meta.googleEmail, 'b@gmail.com');
});

test('L5: reconnecting the same Google account never revokes the grant', async () => {
  const t = await seedOrg('l5same');
  await connectGsc(t, t.wsA, 'code-a');
  const cb = await connectGsc(t, t.wsA, 'code-a-again', t.owner, { force: true });
  assert.equal(cb.status, 200, cb.raw);
  assert.deepEqual(revoked, []);
});

// ─── createSite (C1, C4, S3, S8, U6, U7, U8, U9, W2, L6) ───────────────────

test('C1/C4: adding a site never changes the org storage preference', async () => {
  const t = await seedOrg('c1');
  await connectGsc(t, t.wsA);
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { persistData: false } });
  const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/', persistData: true } });
  assert.equal(r.status, 201, r.raw);
  assert.equal((await GscConnection.findOne({ organizationId: t.org._id }).lean()).persistData, false);
  assert.deepEqual(refreshCalls, [], 'no first sync while storage is off');

  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { persistData: true } });
  const r2 = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/', persistData: false } });
  assert.equal(r2.status, 201, r2.raw);
  assert.equal((await GscConnection.findOne({ organizationId: t.org._id }).lean()).persistData, true);
});

test('S8/W2: url and type are derived from the live property; client url is ignored', async () => {
  const t = await seedOrg('w2');
  await connectGsc(t, t.wsA);
  const dom = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'sc-domain:DOM.example', url: 'javascript:alert(1)', gscPropertyType: 'URL_PREFIX' } });
  assert.equal(dom.status, 201, dom.raw);
  assert.equal(dom.body.site.url, 'https://dom.example/');
  assert.equal(dom.body.site.gscPropertyId, 'sc-domain:dom.example');
  assert.equal(dom.body.site.gscPropertyType, 'DOMAIN');
  assert.equal(dom.body.site.label, 'https://dom.example/');

  const missing = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://not-mine.example/' } });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, 'GSC_PROPERTY_NOT_FOUND');
  // A spelling variant resolves to Google's own id, so it cannot slip past
  // the duplicate check (the S3 trick).
  const noSlash = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://A.example' } });
  assert.equal(noSlash.status, 201, noSlash.raw);
  assert.equal(noSlash.body.site.gscPropertyId, 'https://a.example/');
  const again = await api('POST', W(t.wsB), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  assert.equal(again.status, 409);
});

test('U7: an unverified property is rejected', async () => {
  const t = await seedOrg('u7');
  await connectGsc(t, t.wsA);
  const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://old.example/' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'GSC_PROPERTY_UNVERIFIED');
  assert.equal(await Site.countDocuments({ organizationId: t.org._id }), 0);
});

test('U8: label and syncFrequency are validated (400, not 500)', async () => {
  const t = await seedOrg('u8');
  await connectGsc(t, t.wsA);
  const long = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/', label: 'x'.repeat(101) } });
  assert.equal(long.status, 400);
  const freq = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/', syncFrequency: 'hourly' } });
  assert.equal(freq.status, 400);
  const ok = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/', label: '  My site  ' } });
  assert.equal(ok.status, 201, ok.raw);
  assert.equal(ok.body.site.label, 'My site');
});

test('S3/U6: a property already added elsewhere in the org is a 409 naming the workspace, before the plan limit', async () => {
  const t = await seedOrg('u6');
  await connectGsc(t, t.wsA);
  assert.equal((await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } })).status, 201);
  await setTier({ maxSites: 1 });

  const dup = await api('POST', W(t.wsB), { token: t.owner.token, body: { gscPropertyId: 'HTTPS://A.EXAMPLE/' } });
  assert.equal(dup.status, 409, dup.raw);
  assert.equal(dup.body.code, 'SITE_EXISTS');
  assert.match(dup.body.error, /Client A/);
  assert.equal(dup.body.workspaceNumber, t.wsA.workspaceNumber);

  const quota = await api('POST', W(t.wsB), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } });
  assert.equal(quota.status, 429);
  assert.equal(quota.body.code, 'QUOTA_EXCEEDED');

  // Properties list marks where each property is used (decision 10).
  const props = await api('GET', `${W(t.wsB)}/gsc/properties`, { token: t.owner.token });
  const a = props.body.properties.find((p) => p.siteUrl === 'https://a.example/');
  assert.equal(a.addedInWorkspace, t.wsA.workspaceNumber);
  assert.equal(a.addedHere, false);
  assert.equal(a.usable, true);
  const old = props.body.properties.find((p) => p.siteUrl === 'https://old.example/');
  assert.equal(old.usable, false);
  assert.equal(old.addedInWorkspace, null);
});

test('U9: parallel creates cannot pass the plan limit, and a double click is a 409 not a 500', async () => {
  const t = await seedOrg('u9');
  await connectGsc(t, t.wsA);
  await setTier({ maxSites: 1 });
  const props = ['https://a.example/', 'https://b.example/', 'https://c.example/', 'https://d.example/', 'sc-domain:dom.example'];
  const results = await Promise.all(props.map((p) => api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: p } })));
  assert.equal(results.filter((r) => r.status === 201).length, 1, results.map((r) => r.status).join(','));
  assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 429));
  assert.equal(await Site.countDocuments({ organizationId: t.org._id }), 1);

  await Site.deleteMany({});
  await setTier({ maxSites: 10 });
  const twice = await Promise.all([0, 1].map(() => api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } })));
  assert.deepEqual(twice.map((r) => r.status).sort(), [201, 409]);
  assert.equal(twice.find((r) => r.status === 409).body.code, 'SITE_EXISTS');
});

test('L6: syncFrequency stores the preference; list returns effectiveSyncFrequency and overPlanLimit', async () => {
  const t = await seedOrg('l6');
  await connectGsc(t, t.wsA);
  await setTier({ maxSites: 10, sitesSyncFrequency: 'weekly' });
  const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/', syncFrequency: 'weekly' } });
  assert.equal(r.status, 201, r.raw);
  assert.equal(r.body.site.syncFrequency, 'daily', 'a weekly-only plan stores daily so an upgrade gets daily');
  assert.equal(r.body.site.effectiveSyncFrequency, 'weekly');
  await new Promise((res) => setTimeout(res, 20));
  assert.equal((await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } })).status, 201);

  await setTier({ maxSites: 1, sitesSyncFrequency: 'daily' });
  const list = await api('GET', W(t.wsA), { token: t.owner.token });
  assert.equal(list.status, 200);
  const byUrl = Object.fromEntries(list.body.sites.map((s) => [s.url, s]));
  assert.equal(byUrl['https://a.example/'].overPlanLimit, false, 'oldest kept');
  assert.equal(byUrl['https://b.example/'].overPlanLimit, true);
  assert.equal(byUrl['https://a.example/'].effectiveSyncFrequency, 'daily', 'upgrade reaches existing sites');
  assert.ok('syncErrorCode' in byUrl['https://a.example/'], 'L9: syncErrorCode exposed');

  // Over the limit now: no more adds.
  const over = await api('POST', W(t.wsB), { token: t.owner.token, body: { gscPropertyId: 'https://c.example/' } });
  assert.equal(over.status, 429);

  // A deliberate weekly choice on a daily plan is kept.
  await setTier({ maxSites: 10, sitesSyncFrequency: 'daily' });
  const w = await api('POST', W(t.wsB), { token: t.owner.token, body: { gscPropertyId: 'https://c.example/', syncFrequency: 'weekly' } });
  assert.equal(w.status, 201, w.raw);
  assert.equal(w.body.site.syncFrequency, 'weekly');
  assert.equal(w.body.site.effectiveSyncFrequency, 'weekly');
});

test('createSite: not connected is 400 GSC_NOT_CONNECTED; needs reconnect is 409 GSC_REVOKED', async () => {
  const t = await seedOrg('nc');
  const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'GSC_NOT_CONNECTED');
  await connectGsc(t, t.wsA);
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { needsReconnect: true } });
  const r2 = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  assert.equal(r2.status, 409);
  assert.equal(r2.body.code, 'GSC_REVOKED');
});

// ─── Data endpoints (S4, L4) ──────────────────────────────────────────────

test('S4: an unknown dateRange is a 400 and fires no Google query', async () => {
  const t = await seedOrg('s4');
  await connectGsc(t, t.wsA);
  const add = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  const before = queryLog.length;
  for (const path of ['overview', 'top-pages', 'striking-distance']) {
    const r = await api('GET', `${W(t.wsA)}/${add.body.site._id}/${path}?dateRange=28d-1`, { token: t.owner.token });
    assert.equal(r.status, 400, `${path}: ${r.raw}`);
    assert.equal(r.body.code, 'INVALID_DATE_RANGE');
  }
  assert.equal(queryLog.length, before);
});

test('L4: data endpoints map coded GSC errors (revoked 409, not connected 400)', async () => {
  const t = await seedOrg('l4');
  await connectGsc(t, t.wsA);
  const add = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  const id = add.body.site._id;
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { needsReconnect: true } });
  for (const path of ['overview', 'declining', 'top-pages', 'striking-distance']) {
    const r = await api('GET', `${W(t.wsA)}/${id}/${path}`, { token: t.owner.token });
    assert.equal(r.status, 409, `${path}: ${r.raw}`);
    assert.equal(r.body.code, 'GSC_REVOKED');
    assert.ok(r.body.error);
  }
  await GscConnection.updateOne({ organizationId: t.org._id }, { $unset: { refreshToken: 1 }, $set: { needsReconnect: false } });
  const nc = await api('GET', `${W(t.wsA)}/${id}/overview`, { token: t.owner.token });
  assert.equal(nc.status, 400);
  assert.equal(nc.body.code, 'GSC_NOT_CONNECTED');
});

// ─── persistData (C3, S9) ─────────────────────────────────────────────────

test('C3/S9: turning storage OFF purges stored GSC data and is audited; disconnect keeps the preference', async () => {
  const t = await seedOrg('c3');
  await connectGsc(t, t.wsA);
  const add = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  await Site.updateOne({ _id: add.body.site._id }, { $set: { snapshotStats: { clicks: 5, impressions: 50 } } });
  await GscPeriodStat.collection.insertOne({ organizationId: t.org._id, siteId: new mongoose.Types.ObjectId(add.body.site._id), workspaceId: t.wsA._id, period: '2026-11', clicks: 3 });

  const off = await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } });
  assert.equal(off.status, 200, off.raw);
  assert.equal((await Site.findById(add.body.site._id).lean()).snapshotStats, null);
  assert.equal(await GscPeriodStat.countDocuments({ organizationId: t.org._id }), 0);
  await settle();
  const audit = await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.persist_data' }).lean();
  assert.equal(audit.meta.from, true);
  assert.equal(audit.meta.to, false);

  const dis = await api('DELETE', `${W(t.wsA)}/gsc/disconnect`, { token: t.owner.token });
  assert.equal(dis.status, 200);
  const conn = await GscConnection.findOne({ organizationId: t.org._id }).lean();
  assert.ok(conn, 'row kept');
  assert.equal(conn.persistData, false, 'preference survives disconnect');
  await settle();
  const dAudit = await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.disconnect' }).lean();
  assert.equal(dAudit.meta.googleEmail, 'a@gmail.com');
  const st = await api('GET', `${W(t.wsA)}/gsc/status`, { token: t.owner.token });
  assert.equal(st.body.connected, false);
  assert.equal(st.body.persistData, false);
});

test('persist-data before any connect is kept (upsert)', async () => {
  const t = await seedOrg('pre');
  const r = await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } });
  assert.equal(r.status, 200, r.raw);
  const conn = await GscConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.persistData, false);
  assert.equal(gscService.isConnected(conn), false);
});

// ─── S7: key format ───────────────────────────────────────────────────────

test('S7: a malformed encryption key disables connect with 503 before any exchange', async () => {
  const t = await seedOrg('s7');
  const good = process.env.GSC_TOKEN_ENCRYPTION_KEY;
  try {
    process.env.GSC_TOKEN_ENCRYPTION_KEY = 'a'.repeat(32);
    assert.equal(GscConnection.encryptionKeyProblem(), 'invalid');
    const r = await api('GET', `${W(t.wsA)}/gsc/auth-url`, { token: t.owner.token });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'GSC_NOT_CONFIGURED');
    const cb = await api('GET', '/api/gsc/callback?code=code-a&state=x.y', { token: t.owner.token });
    assert.equal(cb.status, 503);
    assert.throws(() => GscConnection.encrypt('t'), /64 hex/);
  } finally {
    process.env.GSC_TOKEN_ENCRYPTION_KEY = good;
  }
  assert.equal(GscConnection.encryptionKeyProblem(), null);
});

// ─── W2 migration ─────────────────────────────────────────────────────────

test('W2 migration: backfills Domain site urls, dry-run writes nothing, second run is a no-op', async () => {
  const orgId = new mongoose.Types.ObjectId();
  const wsId = new mongoose.Types.ObjectId();
  await Site.collection.insertMany([
    { organizationId: orgId, workspaceId: wsId, url: 'sc-domain:legacy.example', gscPropertyId: 'sc-domain:legacy.example', gscPropertyType: 'URL_PREFIX' },
    { organizationId: orgId, workspaceId: wsId, url: 'https://keep.example/', gscPropertyId: 'https://keep.example/', gscPropertyType: 'URL_PREFIX' },
  ]);
  const quiet = () => {};
  const dry = await migrateSiteDomainUrls({ dryRun: true, log: quiet });
  assert.equal(dry.toChange, 1);
  assert.equal((await Site.findOne({ gscPropertyId: 'sc-domain:legacy.example' }).lean()).url, 'sc-domain:legacy.example');

  const run = await migrateSiteDomainUrls({ log: quiet });
  assert.equal(run.updated, 1);
  const s = await Site.findOne({ gscPropertyId: 'sc-domain:legacy.example' }).lean();
  assert.equal(s.url, 'https://legacy.example/');
  assert.equal(s.gscPropertyType, 'DOMAIN');
  assert.equal((await Site.findOne({ gscPropertyId: 'https://keep.example/' }).lean()).url, 'https://keep.example/');

  const again = await migrateSiteDomainUrls({ log: quiet });
  assert.equal(again.toChange, 0);
  assert.deepEqual(again.duplicates, []);
});

test('W2 migration: reports a property attached twice in one org and leaves indexes alone', async () => {
  const orgId = new mongoose.Types.ObjectId();
  // Raw inserts that bypass the unique index (variant spellings, as legacy data could hold).
  await Site.collection.insertMany([
    { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://twice.example/', gscPropertyId: 'https://twice.example/' },
    { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://twice.example', gscPropertyId: 'https://TWICE.example/' },
  ]);
  const r = await migrateSiteDomainUrls({ dropUrlIndex: true, log: () => {} });
  assert.equal(r.duplicates.length, 1);
  assert.equal(r.duplicates[0].sites.length, 2);
  assert.equal(r.droppedUrlIndex, false);
});

test('persist-data ON again resyncs only unlocked sites within the plan', async () => {
  const t = await seedOrg('on');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  await new Promise((res) => setTimeout(res, 20));
  const b = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } });
  await new Promise((res) => setTimeout(res, 20));
  const c = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://c.example/' } });
  await Site.updateOne({ _id: b.body.site._id }, { $set: { locked: true } });
  await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } });
  await setTier({ maxSites: 2 });
  refreshCalls.length = 0;
  const on = await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: true } });
  assert.equal(on.status, 200);
  assert.deepEqual(refreshCalls, [String(a.body.site._id)], `b is locked, c is over the plan: ${c.body.site._id}`);
});

test('Site model keeps every snapshot field the refresh writes (decision 14) and syncErrorCode (L9)', async () => {
  const site = await Site.create({ organizationId: new mongoose.Types.ObjectId(), workspaceId: new mongoose.Types.ObjectId(), url: 'https://m.example/', gscPropertyId: 'https://m.example/' });
  await Site.updateOne({ _id: site._id }, { $set: {
    syncErrorCode: 'GSC_QUOTA',
    snapshotStats: {
      clicks: 1, impressions: 2, ctr: 50, position: 3.1, clicksTrend: [1, 2], trendDirection: 'up',
      daysWithData: 20, notEnoughData: false, pagesCount: 25000, keywordsCount: 3,
      pagesCountCapped: true, keywordsCountCapped: false,
      prev: { clicks: 4, impressions: 5, ctr: 80, position: 2.2 },
      range: { startDate: '2026-11-01', endDate: '2026-11-28' }, updatedAt: new Date(),
    },
  } });
  const s = await Site.findById(site._id).lean();
  assert.equal(s.syncErrorCode, 'GSC_QUOTA');
  assert.equal(s.snapshotStats.pagesCountCapped, true);
  assert.equal(s.snapshotStats.daysWithData, 20);
  assert.deepEqual(s.snapshotStats.prev, { clicks: 4, impressions: 5, ctr: 80, position: 2.2 });
  assert.deepEqual(s.snapshotStats.range, { startDate: '2026-11-01', endDate: '2026-11-28' });
});

// ─── Round 2 ──────────────────────────────────────────────────────────────

const Opportunity = require('../src/models/Opportunity');
const gscPurge = require('../src/services/gscPurge');
const { migrateSyncFrequency } = require('../src/scripts/migrateSiteDomainUrls');

test('L7b: the callback syncs the sites it unlocks (and failed ones), only when storage is on and within the plan', async () => {
  const t = await seedOrg('l7b');
  await connectGsc(t, t.wsA, 'code-a');
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  await new Promise((res) => setTimeout(res, 20));
  const b = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } });
  assert.equal(a.status, 201, a.raw);
  assert.equal(b.status, 201, b.raw);

  // Reconnect the same account while everything is healthy: nothing to sync.
  refreshCalls.length = 0;
  await connectGsc(t, t.wsA, 'code-a', t.owner, { force: true });
  await settle();
  assert.deepEqual(refreshCalls, []);

  // A failed sync on the old grant is retried after the reconnect.
  await Site.updateOne({ _id: b.body.site._id }, { $set: { syncStatus: 'error', syncErrorCode: 'GSC_REVOKED' } });
  refreshCalls.length = 0;
  await connectGsc(t, t.wsA, 'code-a', t.owner, { force: true });
  await settle();
  assert.deepEqual(refreshCalls, [String(b.body.site._id)]);

  // Disconnect locks both; reconnecting an account that has only a.example
  // unlocks and syncs a, and b stays locked.
  await api('DELETE', `${W(t.wsA)}/gsc/disconnect`, { token: t.owner.token });
  refreshCalls.length = 0;
  const cb = await connectGsc(t, t.wsA, 'code-a-again');
  assert.equal(cb.status, 200, cb.raw);
  await settle();
  assert.deepEqual(refreshCalls, [String(a.body.site._id)]);
  assert.equal((await Site.findById(b.body.site._id).lean()).locked, true);

  // Storage off: the unlock happens, the sync does not.
  await api('DELETE', `${W(t.wsA)}/gsc/disconnect`, { token: t.owner.token });
  await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } });
  refreshCalls.length = 0;
  await connectGsc(t, t.wsA, 'code-a');
  await settle();
  assert.deepEqual(refreshCalls, []);
  assert.equal((await Site.findById(a.body.site._id).lean()).locked, false);

  // Over the plan: the newer site is not synced.
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { persistData: true } });
  await api('DELETE', `${W(t.wsA)}/gsc/disconnect`, { token: t.owner.token });
  await setTier({ maxSites: 1 });
  refreshCalls.length = 0;
  await connectGsc(t, t.wsA, 'code-a');
  await settle();
  assert.deepEqual(refreshCalls, [String(a.body.site._id)], 'b is over the plan limit');
});

// Round 3 (L10): with storage ON the last site's removal keeps history (see
// sitesFixBEAR3.test.js); this purge now runs only with storage OFF.
test('C3: removing the last site of a workspace with storage OFF blanks its GSC opportunity data; not while a site remains', async () => {
  const t = await seedOrg('lastsite');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  const b = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } });
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { persistData: false } });
  const metrics = { position: 12, impressions: 300, clicks: 4, opportunity: 9, potentialClicks: 20 };
  const opp = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_striking', query: 'kw', metrics, siteId: a.body.site._id });
  const other = await Opportunity.create({ workspaceId: t.wsB._id, source: 'gsc_striking', query: 'kw', metrics });

  assert.equal((await api('DELETE', `${W(t.wsA)}/${a.body.site._id}`, { token: t.owner.token })).status, 200);
  assert.equal((await Opportunity.findById(opp._id).lean()).metrics.clicks, 4, 'another site remains: untouched');

  assert.equal((await api('DELETE', `${W(t.wsA)}/${b.body.site._id}`, { token: t.owner.token })).status, 200);
  const blanked = await Opportunity.findById(opp._id).lean();
  assert.equal(blanked.metrics.clicks, null);
  assert.equal(blanked.metrics.position, null);
  assert.equal((await Opportunity.findById(other._id).lean()).metrics.clicks, 4, 'other workspaces untouched');
});

test('persist-data OFF: an incomplete purge is a coded 500 and sending OFF again retries it', async () => {
  const t = await seedOrg('purgefail');
  await connectGsc(t, t.wsA);
  const real = gscPurge.purgeOrgGscData;
  let calls = 0;
  gscPurge.purgeOrgGscData = async () => {
    calls++;
    if (calls === 1) {
      const err = new Error('GSC purge failed for org: gscPeriodStats');
      err.code = 'GSC_PURGE_FAILED';
      throw err;
    }
    return {};
  };
  try {
    const r = await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } });
    assert.equal(r.status, 500);
    assert.equal(r.body.code, 'GSC_PURGE_FAILED');
    assert.ok(r.body.error && !/[–—]/.test(r.body.error));
    assert.equal((await GscConnection.findOne({ organizationId: t.org._id }).lean()).persistData, false);
    await settle();
    const audit = await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.persist_data' }).lean();
    assert.ok(audit, 'the change is audited even though the purge was incomplete');
    assert.equal(audit.meta.purgeFailed, true);
    const again = await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } });
    assert.equal(again.status, 200, again.raw);
    assert.equal(calls, 2);
  } finally {
    gscPurge.purgeOrgGscData = real;
  }
});

// Round 3: every legacy weekly row becomes daily (the old UI could not set it,
// U10), including on daily plans. Updated from "a real weekly choice stays".
test('L6 migration: every legacy weekly row becomes the daily preference', async () => {
  const weeklyOrg = await seedOrg('mig-weekly');
  const dailyOrg = await seedOrg('mig-daily');
  // The free tier (no subscription) is weekly-only; dailyOrg is on a daily plan.
  await setTier({ maxSites: 10, sitesSyncFrequency: 'weekly' });
  await TierConfig.create({ tier: 'professional', displayName: 'Pro', maxSites: 10, sitesSyncFrequency: 'daily' });
  const Subscription = require('../src/models/Subscription');
  await Subscription.collection.insertOne({ organizationId: dailyOrg.org._id, planId: 'professional-monthly', status: 'active' });
  tierService.clearTierCache();

  const mk = (t, u, f) => Site.collection.insertOne({ organizationId: t.org._id, workspaceId: t.wsA._id, url: u, gscPropertyId: u, syncFrequency: f });
  await mk(weeklyOrg, 'https://w1.example/', 'weekly');
  await mk(weeklyOrg, 'https://w2.example/', 'daily');
  await mk(dailyOrg, 'https://d1.example/', 'weekly');

  const dry = await migrateSyncFrequency({ dryRun: true, log: () => {} });
  assert.equal(dry.toChange, 2);
  assert.equal(dry.orgsToChange, 2);
  assert.equal((await Site.findOne({ url: 'https://w1.example/' }).lean()).syncFrequency, 'weekly', 'dry run writes nothing');

  const run = await migrateSyncFrequency({ log: () => {} });
  assert.equal(run.updated, 2);
  assert.equal((await Site.findOne({ url: 'https://w1.example/' }).lean()).syncFrequency, 'daily');
  assert.equal((await Site.findOne({ url: 'https://d1.example/' }).lean()).syncFrequency, 'daily', 'legacy weekly on a daily plan too');
  const w1 = await Site.findOne({ url: 'https://w1.example/' }).lean();
  const { config } = await tierService.getOrgTierConfig(weeklyOrg.org._id);
  assert.equal(gscService.effectiveSyncFrequency(w1, config), 'weekly', 'still weekly until an upgrade');

  const again = await migrateSyncFrequency({ log: () => {} });
  assert.equal(again.toChange, 0);
});
