/**
 * Sites / GSC fix pass, group BE-A, round 4.
 *
 * Same harness as sitesFixBEAR3.test.js (real routes, controllers, models,
 * in-memory MongoDB, googleapis faked, no network).
 *
 * Covers: R4-3 (no key in development/test uses the dev fallback, connect
 * works), R4-4 (migrateSiteDomainUrls is a dry run unless --apply, CLI run
 * included), R4-5 (a failed Site index build is logged with the migration to
 * run; failed saves are not), decision 23 revised (POST /api/gsc/hop is 404
 * unless GSC_WHITELABEL_TICKET_HOP=1; refused, expired and unclaimed tickets
 * go through gscService.discardExchangedGrant), and GSC_SERVER_CONFIG -> 502.
 *
 *   node --test tests/sitesFixBEAR4.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'bea4-access-secret';
const KEY = crypto.randomBytes(32).toString('hex');
process.env.GSC_TOKEN_ENCRYPTION_KEY = KEY;
process.env.GOOGLE_CLIENT_ID = 'bea4-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'bea4-client-secret';
process.env.APP_URL = 'http://127.0.0.1:9';
process.env.NODE_ENV = 'test';
delete process.env.GSC_WHITELABEL_TICKET_HOP;

// ─── Fake googleapis (no network) ──────────────────────────────────────────
const { google } = require('googleapis');
const ACCOUNTS = {
  'code-a': { rt: 'rt-a', email: 'a@gmail.com', sub: 'sub-a', props: [['https://a.example/', 'siteOwner']] },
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
google.searchconsole = ({ auth }) => {
  const rt = auth.credentials.refresh_token;
  const acct = Object.values(ACCOUNTS).find((a) => a.rt === rt);
  return {
    sites: { list: async () => ({ data: { siteEntry: (acct ? acct.props : []).map(([siteUrl, permissionLevel]) => ({ siteUrl, permissionLevel })) } }) },
    searchanalytics: { query: async () => ({ data: { rows: [] } }) },
  };
};

const { clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const FeatureFlag = require('../src/models/FeatureFlag');
const TierConfig = require('../src/models/TierConfig');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const Site = require('../src/models/Site');
const GscConnection = require('../src/models/GscConnection');
const PendingGscGrant = require('../src/models/PendingGscGrant');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const gscService = require('../src/services/gscService');
const domainService = require('../src/services/domainService');
const sitesController = require('../src/controllers/sitesController');
const { authenticateToken } = require('../src/middleware/auth');
const { parseArgs } = require('../src/scripts/migrateSiteDomainUrls');

const realRefresh = gscService.refreshSiteStats;
gscService.refreshSiteStats = async () => {};

// Spy on discardExchangedGrant, calling through to the real one.
const realDiscard = gscService.discardExchangedGrant;
const discards = [];
gscService.discardExchangedGrant = async (exchanged) => {
  const r = await realDiscard(exchanged);
  discards.push({ rt: exchanged && exchanged.tokens && exchanged.tokens.refresh_token, ...r });
  return r;
};

const TENANT = 'agency4.example';
const realResolve = domainService.resolveOrgByHost;
const tenantHosts = new Map();
domainService.resolveOrgByHost = async (host) => tenantHosts.get(host) || null;

let server;
function api(method, p, { token, body, headers: extra } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = { ...(extra || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path: p, method, headers }, (res) => {
      let raw = ''; res.on('data', (d) => { raw += d; });
      res.on('end', () => { let j = null; try { j = raw ? JSON.parse(raw) : null; } catch { /* */ } resolve({ status: res.statusCode, body: j, raw }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}

const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const stateOf = (authUrl) => decodeURIComponent(new URL(authUrl).searchParams.get('state'));
let n = 990000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: org.ownerId, organizationId: org._id, name: 'Client A' });
  return { org, owner, wsA };
}
async function addMember(t, tag, role, scope) {
  const m = await addUser(tag);
  await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: scope });
  return m;
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/sites`;

async function connectGsc(t, code = 'code-a') {
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url`, { token: t.owner.token });
  assert.equal(au.status, 200, au.raw);
  return api('GET', `/api/gsc/callback?code=${code}&state=${encodeURIComponent(stateOf(au.body.authUrl))}`, {
    token: t.owner.token, headers: { 'X-GSC-Nonce': au.body.nonce },
  });
}
async function startOnTenant(t, who = t.owner) {
  tenantHosts.set(TENANT, String(t.org._id));
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url?force=true`, { token: who.token, headers: { 'X-Tenant-Host': TENANT } });
  assert.equal(au.status, 200, au.raw);
  return { state: stateOf(au.body.authUrl), nonce: au.body.nonce };
}
async function withHop(fn) {
  process.env.GSC_WHITELABEL_TICKET_HOP = '1';
  try { return await fn(); } finally { delete process.env.GSC_WHITELABEL_TICKET_HOP; }
}
/** A pending grant made through the real hop (hop switched on). */
async function hopTicket(t, code = 'code-a', who = t.owner) {
  const { state, nonce } = await startOnTenant(t, who);
  const hop = await api('POST', '/api/gsc/hop', { body: { code, state } });
  assert.equal(hop.status, 200, hop.raw);
  return { ticket: hop.body.ticket, nonce };
}
const settle = () => new Promise((r) => setTimeout(r, 150));

let ownMongod = null;
let mongoUri = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({
      instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] },
    });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  mongoUri = process.env.MONGO_TEST_URI;
  mongoose.set('strictQuery', false);
  await mongoose.connect(mongoUri);
  await Site.init();
  await PendingGscGrant.init();
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/sitesRoutes'));
  app.get('/api/gsc/callback', authenticateToken, sitesController.handleGscCallback); // as index.js
  app.post('/api/gsc/hop', sitesController.gscHop); // as index.js
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'sites', displayName: 'Sites', enabled: true, implemented: true });
  await TierConfig.deleteMany({ tier: 'free' });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxSites: 10, sitesSyncFrequency: 'daily' });
  tierService.clearTierCache();
  permissions.clearPermissionCache();
  revoked.length = 0;
  discards.length = 0;
  delete process.env.GSC_WHITELABEL_TICKET_HOP;
  process.env.GSC_TOKEN_ENCRYPTION_KEY = KEY;
});

after(async () => {
  gscService.refreshSiteStats = realRefresh;
  gscService.discardExchangedGrant = realDiscard;
  domainService.resolveOrgByHost = realResolve;
  await settle();
  if (server) server.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── R4-3: dev fallback key ───────────────────────────────────────────────

test('R4-3: no key in development or test is not a config problem; production still is; a malformed key always is', () => {
  const env = process.env.NODE_ENV;
  try {
    delete process.env.GSC_TOKEN_ENCRYPTION_KEY;
    process.env.NODE_ENV = 'test';
    assert.equal(GscConnection.encryptionKeyProblem(), null);
    process.env.NODE_ENV = 'development';
    assert.equal(GscConnection.encryptionKeyProblem(), null);
    process.env.NODE_ENV = 'production';
    assert.equal(GscConnection.encryptionKeyProblem(), 'missing');
    process.env.NODE_ENV = 'staging';
    assert.equal(GscConnection.encryptionKeyProblem(), 'missing');
    process.env.NODE_ENV = 'test';
    process.env.GSC_TOKEN_ENCRYPTION_KEY = 'xyz';
    assert.equal(GscConnection.encryptionKeyProblem(), 'invalid');
  } finally {
    process.env.NODE_ENV = env;
    process.env.GSC_TOKEN_ENCRYPTION_KEY = KEY;
  }
});

test('R4-3: with no key in test, connect works end to end on the dev fallback key', async () => {
  const t = await seedOrg('devkey');
  const warn = console.warn;
  console.warn = () => {};
  try {
    delete process.env.GSC_TOKEN_ENCRYPTION_KEY;
    const cb = await connectGsc(t);
    assert.equal(cb.status, 200, cb.raw);
    const conn = await GscConnection.findOne({ organizationId: t.org._id }).lean();
    assert.equal(GscConnection.decrypt(conn.refreshToken), 'rt-a');
  } finally {
    console.warn = warn;
    process.env.GSC_TOKEN_ENCRYPTION_KEY = KEY;
  }
});

// ─── R4-4: migration is a dry run unless --apply ──────────────────────────

test('R4-4: migration flags: dry run by default, --apply writes, old flags are harmless', () => {
  assert.deepEqual(parseArgs([]), { dryRun: true, keepUrlIndex: false });
  assert.deepEqual(parseArgs(['--dry-run']), { dryRun: true, keepUrlIndex: false });
  assert.deepEqual(parseArgs(['--drop-url-index']), { dryRun: true, keepUrlIndex: false });
  assert.deepEqual(parseArgs(['--apply']), { dryRun: false, keepUrlIndex: false });
  assert.deepEqual(parseArgs(['--apply', '--keep-url-index']), { dryRun: false, keepUrlIndex: true });
});

test('R4-4: the CLI writes nothing without --apply and prints how to apply; --apply writes', async () => {
  const dbName = 'bea4_cli';
  const db = mongoose.connection.getClient().db(dbName);
  await db.dropDatabase();
  const orgId = new mongoose.Types.ObjectId();
  await db.collection('sites').insertMany([
    { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'sc-domain:cli.example', gscPropertyId: 'sc-domain:cli.example', gscPropertyType: 'URL_PREFIX', syncFrequency: 'weekly' },
  ]);
  const script = path.join(__dirname, '..', 'src', 'scripts', 'migrateSiteDomainUrls.js');
  const env = { ...process.env, MONGODB_URI: mongoUri, DB_NAME: dbName };
  // Async on purpose: a blocking spawnSync would also stall the in-memory
  // mongod, whose log pipe this process drains.
  const run = (args) => new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 60000 }, (err, stdout, stderr) => {
      resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr });
    });
  });

  const dry = await run([]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /"dryRun": true/);
  assert.match(dry.stdout, /Run again with --apply/);
  let row = await db.collection('sites').findOne({ organizationId: orgId });
  assert.equal(row.url, 'sc-domain:cli.example', 'dry run by default: url untouched');
  assert.equal(row.syncFrequency, 'weekly', 'dry run by default: frequency untouched');

  const applied = await run(['--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /"dryRun": false/);
  row = await db.collection('sites').findOne({ organizationId: orgId });
  assert.equal(row.url, 'https://cli.example/');
  assert.equal(row.gscPropertyType, 'DOMAIN');
  assert.equal(row.syncFrequency, 'daily');
  await db.dropDatabase();
}, { timeout: 120000 });

// ─── R4-5: Site index build failures are logged ───────────────────────────

test('R4-5: a failed Site index build is logged with the migration to run', async () => {
  const conn = await mongoose.createConnection(mongoUri, { dbName: 'bea4_idx' }).asPromise();
  try {
    await conn.db.dropDatabase();
    const orgId = new mongoose.Types.ObjectId();
    // Legacy data: one property attached twice in one org.
    await conn.db.collection('sites').insertMany([
      { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://dup.example/', gscPropertyId: 'https://dup.example/' },
      { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://dup.example/', gscPropertyId: 'https://dup.example/' },
    ]);
    const logged = [];
    const M = conn.model('Site', Site.schema);
    const ok = await Site.watchIndexBuild(M, (msg) => logged.push(msg));
    assert.equal(ok, false);
    assert.equal(logged.length, 1, logged.join('\n'));
    assert.match(logged[0], /\[Site\] index build failed: .*E11000/);
    assert.match(logged[0], /migrateSiteDomainUrls\.js/);
    assert.match(logged[0], /--apply/);
    const idx = await conn.db.collection('sites').indexes();
    assert.equal(idx.some((i) => i.key && i.key.gscPropertyId === 1 && i.unique), false, 'the unique index really is missing');
    await conn.db.dropDatabase();
  } finally {
    await conn.close();
  }
});

// R5: the migration advice is only for duplicate key errors.
test('R5: an index build that fails for another reason (closed client) is logged neutrally, without the migration advice', async () => {
  const fake = (err) => ({ init: () => Promise.reject(err) });
  const logged = [];
  const closed = new Error('Operation interrupted because client was closed');
  assert.equal(await Site.watchIndexBuild(fake(closed), (msg) => logged.push(msg)), false);
  assert.equal(logged.length, 1);
  assert.equal(logged[0], '[Site] index build did not finish: Operation interrupted because client was closed');
  assert.doesNotMatch(logged[0], /migrateSiteDomainUrls|index is missing|index build failed/);

  const dup = Object.assign(new Error('Index build failed: duplicate key'), { code: 11000 });
  logged.length = 0;
  assert.equal(await Site.watchIndexBuild(fake(dup), (msg) => logged.push(msg)), false);
  assert.match(logged[0], /\[Site\] index build failed: .*migrateSiteDomainUrls\.js/);
});

test('R4-5: a clean index build logs nothing, and failed saves are never logged as index failures', async () => {
  const conn = await mongoose.createConnection(mongoUri, { dbName: 'bea4_idx_ok' }).asPromise();
  try {
    await conn.db.dropDatabase();
    const logged = [];
    const M = conn.model('Site', Site.schema);
    assert.equal(await Site.watchIndexBuild(M, (msg) => logged.push(msg)), true);
    assert.deepEqual(logged, []);
    await conn.db.dropDatabase();
  } finally {
    await conn.close();
  }

  assert.equal(Site.listenerCount('error'), 0, 'no model error listener (it would receive every failed save)');
  const doc = { organizationId: new mongoose.Types.ObjectId(), workspaceId: new mongoose.Types.ObjectId(), url: 'https://save.example/', gscPropertyId: 'https://save.example/' };
  await Site.create(doc);
  const errors = [];
  const realError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    await assert.rejects(Site.create(doc), (err) => err.code === 11000);
    await settle();
  } finally {
    console.error = realError;
  }
  assert.equal(errors.filter((l) => /index build failed/.test(l)).length, 0, errors.join('\n'));
});

// ─── Decision 23 revised: the hop is off by default ───────────────────────

test('Decision 23: POST /api/gsc/hop answers 404 unless GSC_WHITELABEL_TICKET_HOP is exactly "1"', async () => {
  const t = await seedOrg('hopoff');
  const { state } = await startOnTenant(t);
  const off = await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state } });
  assert.equal(off.status, 404);
  assert.ok(!off.raw.includes('ticket'));
  process.env.GSC_WHITELABEL_TICKET_HOP = 'true';
  try {
    assert.equal((await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state } })).status, 404, '"true" is not "1"');
  } finally {
    delete process.env.GSC_WHITELABEL_TICKET_HOP;
  }
  assert.equal(await PendingGscGrant.countDocuments({}), 0, 'nothing exchanged or stored');

  const on = await withHop(() => api('POST', '/api/gsc/hop', { body: { code: 'code-a', state } }));
  assert.equal(on.status, 200, on.raw);
  assert.match(on.body.ticket, /^[0-9a-f]{64}$/);
});

test('Decision 23: with the hop off, a ticket is refused and its grant discarded', async () => {
  const t = await seedOrg('hopoffclaim');
  const { ticket, nonce } = await withHop(() => hopTicket(t));
  const r = await api('GET', `/api/gsc/callback?ticket=${ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'GSC_BAD_STATE');
  assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id, refreshToken: { $ne: null } }), 0);
  // The row waits for the cleanup, which discards it once expired.
  await PendingGscGrant.updateOne({ ticket }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await sitesController.discardExpiredPendingGrants(), 1);
  assert.deepEqual(revoked, ['rt-a']);
});

// ─── Refused, expired and unclaimed tickets use discardExchangedGrant ─────

test('S13: a refused claim (other user, wrong nonce, no nonce) burns the ticket and discards the grant', async () => {
  await withHop(async () => {
    const t = await seedOrg('refuse');
    const other = await addMember(t, 'other-admin', 'admin', 'all');
    const cases = [
      { token: other.token, nonce: 'own' },
      { token: t.owner.token, nonce: 'f'.repeat(32) },
      { token: t.owner.token, nonce: null },
    ];
    for (const c of cases) {
      revoked.length = 0;
      discards.length = 0;
      const { ticket, nonce } = await hopTicket(t);
      const headers = c.nonce === null ? {} : { 'X-GSC-Nonce': c.nonce === 'own' ? nonce : c.nonce };
      const r = await api('GET', `/api/gsc/callback?ticket=${ticket}`, { token: c.token, headers });
      assert.equal(r.status, 400, r.raw);
      assert.equal(r.body.code, 'GSC_BAD_STATE');
      assert.equal(await PendingGscGrant.countDocuments({ ticket }), 0, 'ticket burned');
      assert.equal(discards.length, 1);
      assert.deepEqual(revoked, ['rt-a'], 'no connection uses the account: revoked');
      // The rightful user cannot use it afterwards either.
      const late = await api('GET', `/api/gsc/callback?ticket=${ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
      assert.equal(late.status, 400);
    }
    assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id, refreshToken: { $ne: null } }), 0);
  });
});

test('S13: a refused or expired ticket never revokes a Google account another org is connected with', async () => {
  await withHop(async () => {
    const other = await seedOrg('sharer');
    assert.equal((await connectGsc(other, 'code-a')).status, 200);
    revoked.length = 0;

    const t = await seedOrg('shared');
    const stranger = await addMember(t, 'stranger', 'admin', 'all');
    const a = await hopTicket(t, 'code-a-again');
    const refused = await api('GET', `/api/gsc/callback?ticket=${a.ticket}`, { token: stranger.token, headers: { 'X-GSC-Nonce': a.nonce } });
    assert.equal(refused.status, 400);
    assert.equal(discards.at(-1).reason, 'shared');

    const b = await hopTicket(t, 'code-a-again');
    await PendingGscGrant.updateOne({ ticket: b.ticket }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const late = await api('GET', `/api/gsc/callback?ticket=${b.ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': b.nonce } });
    assert.equal(late.status, 400);
    assert.equal(await PendingGscGrant.countDocuments({}), 0);
    assert.equal(discards.length, 2);
    assert.deepEqual(revoked, [], 'the other org keeps its connection');
    const conn = await GscConnection.findOne({ organizationId: other.org._id }).lean();
    assert.equal(GscConnection.decrypt(conn.refreshToken), 'rt-a');
  });
});

test('S13: a claim by someone no longer an org-wide manager is 403 and discards the grant', async () => {
  await withHop(async () => {
    const t = await seedOrg('demoted');
    const admin = await addMember(t, 'all-admin', 'admin', 'all');
    const { ticket, nonce } = await hopTicket(t, 'code-b', admin);
    await OrgMember.updateOne({ userId: admin.user._id }, { $set: { accessScope: 'assigned' } });
    const r = await api('GET', `/api/gsc/callback?ticket=${ticket}`, { token: admin.token, headers: { 'X-GSC-Nonce': nonce } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'GSC_FORBIDDEN_ORG');
    assert.equal(await PendingGscGrant.countDocuments({}), 0);
    assert.deepEqual(revoked, ['rt-b']);
  });
});

test('S13: unclaimed tickets are discarded by the cleanup once expired; live ones stay', async () => {
  await withHop(async () => {
    const t = await seedOrg('unclaimed');
    const old = await hopTicket(t, 'code-a');
    const fresh = await hopTicket(t, 'code-b');
    await PendingGscGrant.updateOne({ ticket: old.ticket }, { $set: { expiresAt: new Date(Date.now() - 60 * 1000) } });
    assert.equal(await sitesController.discardExpiredPendingGrants(), 1);
    assert.deepEqual(revoked, ['rt-a']);
    assert.equal(await PendingGscGrant.countDocuments({ ticket: old.ticket }), 0);
    assert.equal(await PendingGscGrant.countDocuments({ ticket: fresh.ticket }), 1);
    assert.equal(await sitesController.discardExpiredPendingGrants(), 0, 'nothing left to discard');

    const cb = await api('GET', `/api/gsc/callback?ticket=${fresh.ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': fresh.nonce } });
    assert.equal(cb.status, 200, cb.raw);
  });
});

test('S13: the TTL index is only a one-day backstop behind the cleanup', async () => {
  const idx = await PendingGscGrant.collection.indexes();
  const ttl = idx.find((i) => i.key && i.key.expiresAt === 1);
  assert.equal(ttl.expireAfterSeconds, 86400);
});

test('S13: when the hop cannot save the pending grant, the exchanged grant is discarded', async () => {
  await withHop(async () => {
    const t = await seedOrg('savefail');
    const { state } = await startOnTenant(t);
    const realCreate = PendingGscGrant.create;
    const realError = console.error;
    PendingGscGrant.create = async () => { throw new Error('disk full'); };
    console.error = () => {};
    try {
      const r = await api('POST', '/api/gsc/hop', { body: { code: 'code-b', state } });
      assert.equal(r.status, 500);
      assert.equal(r.body.code, 'GSC_EXCHANGE_FAILED');
    } finally {
      PendingGscGrant.create = realCreate;
      console.error = realError;
    }
    assert.equal(discards.length, 1);
    assert.deepEqual(revoked, ['rt-b']);
  });
});

test('S13: when storing a claimed grant fails, the grant is discarded and the claim is 500', async () => {
  await withHop(async () => {
    const t = await seedOrg('storefail');
    const { ticket, nonce } = await hopTicket(t, 'code-b');
    const realStore = gscService.storeExchangedGrant;
    const realError = console.error;
    gscService.storeExchangedGrant = async () => { throw new Error('write failed'); };
    console.error = () => {};
    try {
      const r = await api('GET', `/api/gsc/callback?ticket=${ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
      assert.equal(r.status, 500);
      assert.equal(r.body.code, 'GSC_EXCHANGE_FAILED');
    } finally {
      gscService.storeExchangedGrant = realStore;
      console.error = realError;
    }
    assert.equal(await PendingGscGrant.countDocuments({}), 0);
    assert.equal(discards.length, 1);
    assert.deepEqual(revoked, ['rt-b']);
  });
});

// ─── R4-1 (BE-B) code mapping ─────────────────────────────────────────────

test('GSC_SERVER_CONFIG (server OAuth client refused) maps to 502 with { error, code }', async () => {
  assert.equal(sitesController.GSC_ERROR_STATUS.GSC_SERVER_CONFIG, 502);
  const t = await seedOrg('srvcfg');
  assert.equal((await connectGsc(t)).status, 200);
  const realList = gscService.listProperties;
  gscService.listProperties = async () => {
    const err = new Error(gscService.gscErrorMessage('GSC_SERVER_CONFIG'));
    err.code = 'GSC_SERVER_CONFIG';
    throw err;
  };
  try {
    const r = await api('GET', `${W(t.wsA)}/gsc/properties`, { token: t.owner.token });
    assert.equal(r.status, 502, r.raw);
    assert.equal(r.body.code, 'GSC_SERVER_CONFIG');
    assert.equal(typeof r.body.error, 'string');
    assert.ok(r.body.error.length > 0);
    assert.ok(!/[–—]/.test(r.body.error), 'no en or em dash');
  } finally {
    gscService.listProperties = realList;
  }
});
