/**
 * IndexNow (ints/SPEC.md decisions 1, 9, 10, 11; group BE-INDEXNOW).
 *
 * Real indexNowRoutes (auth, workspace role, feature flag, permissions),
 * real controller / service / models, in-memory MongoDB. Two local HTTP
 * servers stand in for the outside world:
 *   - a fake client site that serves key files by Host header (reached
 *     through the INDEXNOW_TEST_HOST_MAP + INDEXNOW_TEST_ALLOW_LOOPBACK seams),
 *   - a fake IndexNow endpoint (INDEXNOW_ENDPOINT seam) that records requests.
 * The Bing fallback uses a fake bingService (__setTestDeps). No network.
 *
 *   node --test tests/indexNow.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ACCESS_TOKEN_SECRET = 'indexnow-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.INDEXNOW_TEST_ALLOW_LOOPBACK = '1';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const FeatureFlag = require('../src/models/FeatureFlag');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const Workspace = require('../src/models/Workspace');
const Site = require('../src/models/Site');
const AuditLog = require('../src/models/AuditLog');
const IndexNowConfig = require('../src/models/IndexNowConfig');
const IndexNowSubmission = require('../src/models/IndexNowSubmission');
const BingConnection = require('../src/models/BingConnection');
const BingSiteLink = require('../src/models/BingSiteLink');
const permissions = require('../src/middleware/permissions');
const indexNow = require('../src/services/indexNowService');

const { _internals: I } = indexNow;

// ─── Fake client site (key files by Host header) ───────────────────────────
// files: 'host/path' -> { status, body, headers }
const files = new Map();
const siteHits = [];
const fakeSite = http.createServer((req, res) => {
  const host = String(req.headers.host || '').split(':')[0];
  siteHits.push({ host, path: req.url, ua: req.headers['user-agent'] });
  const f = files.get(`${host}${req.url}`);
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
  res.writeHead(f.status || 200, { 'Content-Type': 'text/plain; charset=utf-8', ...(f.headers || {}) });
  res.end(f.body || '');
});

// ─── Fake IndexNow endpoint ────────────────────────────────────────────────
const posts = [];
let endpointReply = { status: 200, headers: {} };
const fakeEndpoint = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(raw); } catch { /* keep null */ }
    posts.push({ method: req.method, path: req.url, contentType: req.headers['content-type'], body });
    res.writeHead(endpointReply.status, endpointReply.headers || {});
    res.end();
  });
});

let server;
function api(method, path, { token, body } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path, method, headers }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        let j = null;
        try { j = raw ? JSON.parse(raw) : null; } catch { /* */ }
        resolve({ status: res.statusCode, body: j, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let n = 770000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seed({ siteUrl = 'https://www.alpha.test/' } = {}) {
  const owner = await addUser('owner');
  const org = await Organization.create({ name: 'Org', ownerId: owner.user._id, slug: `org-${n++}` });
  const ws = await Workspace.create({ workspaceNumber: n++, userId: org.ownerId, organizationId: org._id, name: 'Client A' });
  const wsB = await Workspace.create({ workspaceNumber: n++, userId: org.ownerId, organizationId: org._id, name: 'Client B' });
  const site = await Site.create({ organizationId: org._id, workspaceId: ws._id, url: siteUrl, gscPropertyId: siteUrl });
  const siteB = await Site.create({ organizationId: org._id, workspaceId: wsB._id, url: 'https://beta.test/', gscPropertyId: 'https://beta.test/' });
  const member = async (tag, role) => {
    const m = await addUser(tag);
    await OrgMember.create({ organizationId: org._id, ownerId: org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: 'all' });
    return m;
  };
  return { owner, org, ws, wsB, site, siteB, admin: await member('admin', 'admin'), editor: await member('editor', 'editor'), viewer: await member('viewer', 'viewer') };
}
const P = (t, site = t.site, ws = t.ws) => `/api/workspace/${ws.workspaceNumber}/sites/${site._id}/indexnow`;

let clock;
const advance = (ms) => { clock += ms; };

function serveKey(host, key, { body = key, status = 200, path = `/${key}.txt`, headers } = {}) {
  files.set(`${host}${path}`, { status, body, headers });
}

/** Set up + serve the key + verify. Returns the key. */
async function verified(t, who = t.owner) {
  const s = await api('POST', `${P(t)}/setup`, { token: who.token });
  assert.ok([200, 201].includes(s.status), s.raw);
  serveKey('www.alpha.test', s.body.key);
  advance(10000);
  const v = await api('POST', `${P(t)}/verify`, { token: who.token });
  assert.equal(v.status, 200, v.raw);
  assert.equal(v.body.ok, true, v.raw);
  return s.body.key;
}

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([IndexNowConfig.init(), IndexNowSubmission.init()]);
  await new Promise((r) => fakeSite.listen(0, '127.0.0.1', r));
  await new Promise((r) => fakeEndpoint.listen(0, '127.0.0.1', r));
  const sitePort = fakeSite.address().port;
  process.env.INDEXNOW_TEST_HOST_MAP = JSON.stringify({
    'www.alpha.test': `127.0.0.1:${sitePort}`,
    'alpha.test': `127.0.0.1:${sitePort}`,
  });
  process.env.INDEXNOW_ENDPOINT = `http://127.0.0.1:${fakeEndpoint.address().port}/indexnow`;
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/workspace', require('../src/routes/indexNowRoutes'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'sites', displayName: 'Sites', enabled: true, implemented: true });
  permissions.clearPermissionCache();
  files.clear();
  siteHits.length = 0;
  posts.length = 0;
  endpointReply = { status: 200, headers: {} };
  indexNow.__resetTestDeps();
  clock = Date.now();
  indexNow.__setTestDeps({ now: () => clock, bingService: { /* no Bing in this build unless a test adds it */ } });
});

after(async () => {
  indexNow.__resetTestDeps();
  if (server) server.close();
  fakeSite.close();
  fakeEndpoint.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── Set-up, permissions, key visibility ───────────────────────────────────

test('setup: sites:manage only, idempotent, 32-hex key stored encrypted, key only for managers', async () => {
  const t = await seed();
  for (const who of [t.viewer, t.editor]) {
    const r = await api('POST', `${P(t)}/setup`, { token: who.token });
    assert.equal(r.status, 403, r.raw);
  }
  const first = await api('POST', `${P(t)}/setup`, { token: t.admin.token });
  assert.equal(first.status, 201, first.raw);
  assert.match(first.body.key, /^[0-9a-f]{32}$/);
  assert.equal(first.body.host, 'www.alpha.test');
  assert.equal(first.body.keyFileUrl, `https://www.alpha.test/${first.body.key}.txt`);
  assert.equal(first.body.setUp, true);
  assert.equal(first.body.verifiedAt, null);
  assert.deepEqual(first.body.autoSubmit, { published: false, sitemap: false });
  assert.deepEqual(first.body.today, { submittedUrls: 0, limit: 10000 });
  assert.deepEqual(first.body.hostOptions, ['www.alpha.test', 'alpha.test']);

  const again = await api('POST', `${P(t)}/setup`, { token: t.owner.token });
  assert.equal(again.status, 200);
  assert.equal(again.body.key, first.body.key, 'same key on a second set-up');

  const row = await IndexNowConfig.findOne({ siteId: t.site._id }).lean();
  assert.notEqual(row.key, first.body.key, 'key is not stored in plain text');
  assert.ok(!row.key.includes(first.body.key));
  assert.equal(I.readKey(row), first.body.key);

  const asViewer = await api('GET', P(t), { token: t.viewer.token });
  assert.equal(asViewer.status, 200);
  assert.equal(asViewer.body.setUp, true);
  assert.equal(asViewer.body.key, null, 'no key for sites:read');
  assert.equal(asViewer.body.keyFileUrl, null, 'the file URL holds the key too');
  const asEditor = await api('GET', P(t), { token: t.editor.token });
  assert.equal(asEditor.body.key, null);
  const asOwner = await api('GET', P(t), { token: t.owner.token });
  assert.equal(asOwner.body.key, first.body.key);

  const audit = await AuditLog.findOne({ action: 'indexnow.setup' }).lean();
  assert.ok(audit, 'set-up is audited');
  assert.equal(JSON.stringify(audit).includes(first.body.key), false, 'the key is not in the audit log');
});

test('setup: host may be the www twin only; a new host resets verification', async () => {
  const t = await seed();
  const bad = await api('POST', `${P(t)}/setup`, { token: t.owner.token, body: { host: 'evil.test' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'INDEXNOW_BAD_HOST');
  const badType = await api('POST', `${P(t)}/setup`, { token: t.owner.token, body: { host: { $ne: 1 } } });
  assert.equal(badType.status, 400);
  assert.equal(badType.body.code, 'INVALID_INPUT');

  const key = await verified(t);
  await IndexNowConfig.updateOne({ siteId: t.site._id }, { $set: { 'autoSubmit.published': true } });
  const twin = await api('POST', `${P(t)}/setup`, { token: t.owner.token, body: { host: 'ALPHA.test' } });
  assert.equal(twin.status, 200, twin.raw);
  assert.equal(twin.body.host, 'alpha.test');
  assert.equal(twin.body.key, key, 'same key');
  assert.equal(twin.body.keyFileUrl, `https://alpha.test/${key}.txt`);
  assert.equal(twin.body.verifiedAt, null, 'checked again on the new host');
  assert.deepEqual(twin.body.autoSubmit, { published: false, sitemap: false });
});

test('the key stays with the site when its workspace moves to another org', async () => {
  const t = await seed();
  const key = (await api('POST', `${P(t)}/setup`, { token: t.owner.token })).body.key;
  const newOrg = new (require('mongoose').Types.ObjectId)();
  const moved = { ...(await Site.findById(t.site._id).lean()), organizationId: newOrg };
  const view = await indexNow.statusView(moved, { canManage: true });
  assert.equal(view.key, key);
  const row = await IndexNowConfig.findOne({ siteId: t.site._id }).lean();
  assert.equal(String(row.organizationId), String(newOrg), 'organizationId follows the site');
  const again = await indexNow.setupSite(moved);
  assert.equal(again.created, false);
});

test('site scoping: another workspace site is 404, a bad id 400, no token 401', async () => {
  const t = await seed();
  const other = await api('GET', P(t, t.siteB, t.ws), { token: t.owner.token });
  assert.equal(other.status, 404);
  const otherSetup = await api('POST', `${P(t, t.siteB, t.ws)}/setup`, { token: t.owner.token });
  assert.equal(otherSetup.status, 404);
  assert.equal(await IndexNowConfig.countDocuments({}), 0);
  const bad = await api('GET', `/api/workspace/${t.ws.workspaceNumber}/sites/not-an-id/indexnow`, { token: t.owner.token });
  assert.equal(bad.status, 400);
  const anon = await api('GET', P(t));
  assert.equal(anon.status, 401);
});

test('locked site: readable and removable, nothing else', async () => {
  const t = await seed();
  await api('POST', `${P(t)}/setup`, { token: t.owner.token });
  await Site.updateOne({ _id: t.site._id }, { $set: { locked: true } });
  assert.equal((await api('GET', P(t), { token: t.owner.token })).status, 200);
  for (const [m, p, body] of [['POST', `${P(t)}/setup`], ['POST', `${P(t)}/verify`], ['PATCH', P(t), { autoSubmit: { published: false } }], ['POST', `${P(t)}/submit`, { urls: ['https://www.alpha.test/a'] }]]) {
    const r = await api(m, p, { token: t.owner.token, body });
    assert.equal(r.status, 403, `${m} ${p}`);
    assert.equal(r.body.code, 'SITE_LOCKED');
  }
  const del = await api('DELETE', P(t), { token: t.owner.token });
  assert.equal(del.status, 200);
  assert.equal(del.body.removed, true);
});

// ─── Key-file check ────────────────────────────────────────────────────────

test('verify: not found, mismatch, then a match (BOM + newline ignored); throttled', async () => {
  const t = await seed();
  const none = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(none.status, 409);
  assert.equal(none.body.code, 'INDEXNOW_NOT_SET_UP');

  const s = await api('POST', `${P(t)}/setup`, { token: t.owner.token });
  const key = s.body.key;
  const nf = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(nf.status, 200);
  assert.deepEqual({ ok: nf.body.ok, code: nf.body.code }, { ok: false, code: 'INDEXNOW_KEY_FILE_NOT_FOUND' });
  // F6 / SEC-1 (round 2): the sentence names the host, never the key.
  assert.match(nf.body.error, /www\.alpha\.test/);
  assert.ok(!nf.body.error.includes(key));
  assert.ok(siteHits.some((h) => h.host === 'www.alpha.test' && h.path === `/${key}.txt` && /SupaRankBot/.test(h.ua)));

  const soon = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(soon.status, 429);
  assert.equal(soon.body.code, 'INDEXNOW_VERIFY_TOO_SOON');
  assert.ok(soon.body.retryAfter >= 1);

  advance(6000);
  serveKey('www.alpha.test', key, { body: 'something-else' });
  const mm = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(mm.body.code, 'INDEXNOW_KEY_MISMATCH');

  advance(6000);
  serveKey('www.alpha.test', key, { body: `﻿${key}\r\n` });
  const ok = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(ok.body.ok, true, ok.raw);
  assert.ok(ok.body.verifiedAt);

  const view = await api('GET', P(t), { token: t.viewer.token });
  assert.ok(view.body.verifiedAt);
  assert.deepEqual({ ok: view.body.lastCheck.ok, code: view.body.lastCheck.code, error: view.body.lastCheck.error }, { ok: true, code: null, error: null });

  // A later failed check clears verifiedAt.
  advance(6000);
  files.clear();
  const gone = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(gone.body.ok, false);
  const after = await api('GET', P(t), { token: t.owner.token });
  assert.equal(after.body.verifiedAt, null);
  assert.equal(after.body.lastCheck.code, 'INDEXNOW_KEY_FILE_NOT_FOUND');
});

test('verify: same-host redirect is followed; a redirect to the www twin is refused with a suggestion', async () => {
  const t = await seed();
  const key = (await api('POST', `${P(t)}/setup`, { token: t.owner.token })).body.key;
  files.set(`www.alpha.test/${key}.txt`, { status: 301, headers: { Location: `/files/${key}.txt` } });
  serveKey('www.alpha.test', key, { path: `/files/${key}.txt` });
  const ok = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(ok.body.ok, true, ok.raw);

  advance(6000);
  files.set(`www.alpha.test/${key}.txt`, { status: 302, headers: { Location: `https://alpha.test/${key}.txt` } });
  const off = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(off.body.ok, false);
  assert.equal(off.body.code, 'INDEXNOW_FETCH_FAILED');
  assert.equal(off.body.suggestedHost, 'alpha.test');
  assert.doesNotMatch(off.body.error, /[—–]/);
});

test('verify: a key file over 1 KB is a mismatch; server errors are FETCH_FAILED', async () => {
  const t = await seed();
  const key = (await api('POST', `${P(t)}/setup`, { token: t.owner.token })).body.key;
  serveKey('www.alpha.test', key, { body: `${key}${' '.repeat(3000)}` });
  const big = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(big.body.code, 'INDEXNOW_KEY_MISMATCH');
  advance(6000);
  serveKey('www.alpha.test', key, { status: 503 });
  const down = await api('POST', `${P(t)}/verify`, { token: t.owner.token });
  assert.equal(down.body.code, 'INDEXNOW_FETCH_FAILED');
  assert.match(down.body.error, /503/);
});

test('SSRF: private answers, loopback without the seam, and production all refuse the key-file fetch', async () => {
  const key = 'a'.repeat(32);
  // A public-looking host that resolves to a private address.
  indexNow.__setTestDeps({ resolver: async () => [{ address: '10.0.0.5', family: 4 }] });
  const priv = await I.checkKeyFile({ host: 'evil.example', key, keyLocation: `https://evil.example/${key}.txt` });
  assert.equal(priv.ok, false);
  assert.equal(priv.code, 'INDEXNOW_FETCH_FAILED');
  assert.match(priv.error, /public internet/);
  indexNow.__setTestDeps({ resolver: async () => [{ address: '169.254.169.254', family: 4 }] });
  const meta = await I.checkKeyFile({ host: 'meta.example', key, keyLocation: `https://meta.example/${key}.txt` });
  assert.match(meta.error, /public internet/);

  // Loopback needs the seam.
  const port = fakeSite.address().port;
  serveKey('127.0.0.1', key);
  process.env.INDEXNOW_TEST_ALLOW_LOOPBACK = '0';
  try {
    const lb = await I.checkKeyFile({ host: '127.0.0.1', key, keyLocation: `http://127.0.0.1:${port}/${key}.txt` });
    assert.match(lb.error, /public internet/);
  } finally {
    process.env.INDEXNOW_TEST_ALLOW_LOOPBACK = '1';
  }
  const lbOk = await I.checkKeyFile({ host: '127.0.0.1', key, keyLocation: `http://127.0.0.1:${port}/${key}.txt` });
  assert.equal(lbOk.ok, true, JSON.stringify(lbOk));

  // Production ignores every test seam.
  process.env.NODE_ENV = 'production';
  try {
    assert.equal(I.loopbackAllowed(), false);
    assert.equal(I.testHostMap(), null);
    const prodLb = await I.checkKeyFile({ host: '127.0.0.1', key, keyLocation: `http://127.0.0.1:${port}/${key}.txt` });
    assert.match(prodLb.error, /public internet/);
    assert.equal(I.endpointUrl(), indexNow.DEFAULT_ENDPOINT, 'an http endpoint override is refused in production');
  } finally {
    process.env.NODE_ENV = 'test';
  }
  // Other private ranges stay blocked even with the seam on.
  const ten = await I.checkKeyFile({ host: '10.1.2.3', key, keyLocation: `http://10.1.2.3/${key}.txt` });
  assert.match(ten.error, /public internet/);
});

// ─── Settings ──────────────────────────────────────────────────────────────

test('PATCH autoSubmit: validated, ON needs a verified key, OFF always allowed', async () => {
  const t = await seed();
  const notSetUp = await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { published: true } } });
  assert.equal(notSetUp.status, 409);
  assert.equal(notSetUp.body.code, 'INDEXNOW_NOT_SET_UP');
  await api('POST', `${P(t)}/setup`, { token: t.owner.token });
  for (const body of [{}, { autoSubmit: {} }, { autoSubmit: { published: 'yes' } }, { autoSubmit: { other: true } }, { autoSubmit: { published: true }, x: 1 }, { autoSubmit: [true] }, { autoSubmit: { published: { $ne: false } } }]) {
    const r = await api('PATCH', P(t), { token: t.owner.token, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.code, 'INVALID_INPUT');
  }
  const early = await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { published: true } } });
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'INDEXNOW_NOT_VERIFIED');
  const off = await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { sitemap: false } } });
  assert.equal(off.status, 200);
  const viewer = await api('PATCH', P(t), { token: t.viewer.token, body: { autoSubmit: { sitemap: false } } });
  assert.equal(viewer.status, 403);

  await verified(t);
  const on = await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { published: true, sitemap: true } } });
  assert.equal(on.status, 200, on.raw);
  assert.deepEqual(on.body.autoSubmit, { published: true, sitemap: true });
});

// ─── Manual submit ─────────────────────────────────────────────────────────

test('submit: validated per URL, de-duplicated, POSTed as { host, key, keyLocation, urlList }, logged', async () => {
  const t = await seed();
  const notSetUp = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(notSetUp.status, 409);
  assert.equal(notSetUp.body.code, 'INDEXNOW_NOT_SET_UP');
  await api('POST', `${P(t)}/setup`, { token: t.owner.token });
  const notVerified = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(notVerified.status, 409);
  assert.equal(notVerified.body.code, 'INDEXNOW_NOT_VERIFIED');
  assert.equal(posts.length, 0);

  const key = await verified(t);
  const urls = [
    'https://www.alpha.test/a',
    'https://www.alpha.test/a#section',     // same URL once the fragment is dropped
    '  https://WWW.alpha.test/b?x=1  ',
    'https://alpha.test/c',                  // www twin
    'https://evil.test/d',
    'ftp://www.alpha.test/e',
    'https://user:pw@www.alpha.test/f',
    'https://www.alpha.test:8443/g',
    'not a url',
    42,
    '',
  ];
  const r = await api('POST', `${P(t)}/submit`, { token: t.admin.token, body: { urls } });
  assert.equal(r.status, 202, r.raw);
  assert.equal(r.body.channel, 'indexnow');
  assert.equal(r.body.accepted, 2);
  assert.equal(r.body.rejectedCount, 7);
  const reasons = Object.fromEntries(r.body.rejected.map((x) => [x.url, x.reason]));
  assert.match(reasons['https://alpha.test/c'], /Use the address on www\.alpha\.test/);
  assert.match(reasons['https://evil.test/d'], /not on www\.alpha\.test/);
  assert.match(reasons['ftp://www.alpha.test/e'], /http or https/);
  for (const reason of Object.values(reasons)) assert.doesNotMatch(reason, /[—–]/);
  assert.equal(r.body.submission.status, 'ok');
  assert.equal(r.body.submission.httpStatus, 200);
  assert.equal(r.body.submission.trigger, 'manual');

  assert.equal(posts.length, 1);
  assert.equal(posts[0].method, 'POST');
  assert.match(posts[0].contentType, /application\/json; charset=utf-8/);
  assert.deepEqual(posts[0].body, {
    host: 'www.alpha.test',
    key,
    keyLocation: `https://www.alpha.test/${key}.txt`,
    urlList: ['https://www.alpha.test/a', 'https://www.alpha.test/b?x=1'],
  });

  const rows = await IndexNowSubmission.find({ siteId: t.site._id }).select('+urlHashes').lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].urlCount, 2);
  assert.equal(rows[0].urlHashes.length, 2);
  assert.equal(rows[0].channel, 'indexnow');

  const view = await api('GET', P(t), { token: t.owner.token });
  assert.equal(view.body.today.submittedUrls, 2);

  // Nothing valid -> 400 with reasons; body checks.
  const none = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://evil.test/x'] } });
  assert.equal(none.status, 400);
  assert.equal(none.body.code, 'INDEXNOW_BAD_URLS');
  assert.equal(none.body.rejected.length, 1);
  for (const body of [{}, { urls: 'https://www.alpha.test/a' }, { urls: { $gt: '' } }]) {
    const b = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body });
    assert.equal(b.status, 400, JSON.stringify(body));
    assert.equal(b.body.code, 'INDEXNOW_BAD_URLS');
  }
  const badChannel = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/z'], channel: 'google' } });
  assert.equal(badChannel.status, 400);
  const tooMany = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: Array.from({ length: 10001 }, (_, i) => `https://www.alpha.test/p${i}`) } });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body.code, 'INDEXNOW_BAD_URLS');
  const viewer = await api('POST', `${P(t)}/submit`, { token: t.viewer.token, body: { urls: ['https://www.alpha.test/z'] } });
  assert.equal(viewer.status, 403);
});

test('submit: a URL sent less than 5 minutes ago is not sent again (IndexNow FAQ)', async () => {
  const t = await seed();
  await verified(t);
  const a = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(a.status, 202);
  const again = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a', 'https://www.alpha.test/b'] } });
  assert.equal(again.status, 202);
  assert.equal(again.body.accepted, 1);
  assert.match(again.body.rejected[0].reason, /5 minutes/);
  assert.deepEqual(posts[1].body.urlList, ['https://www.alpha.test/b']);
  advance(6 * 60 * 1000);
  const later = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(later.status, 202);
  assert.equal(posts.length, 3);
});

test('submit: 202 from IndexNow is accepted; 403 un-verifies; 422 / 400 are upstream failures', async () => {
  const t = await seed();
  await verified(t);
  endpointReply = { status: 202 };
  const acc = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(acc.status, 202);
  assert.equal(acc.body.submission.status, 'accepted');
  assert.equal(acc.body.submission.httpStatus, 202);

  endpointReply = { status: 422 };
  const bad = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/b'] } });
  assert.equal(bad.status, 502);
  assert.equal(bad.body.code, 'INDEXNOW_UPSTREAM');
  assert.match(bad.body.error, /not on this host/);
  assert.equal(bad.body.submission.status, 'failed');

  endpointReply = { status: 403 };
  const forbidden = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/c'] } });
  assert.equal(forbidden.status, 502);
  assert.match(forbidden.body.error, /key/);
  const view = await api('GET', P(t), { token: t.owner.token });
  assert.equal(view.body.verifiedAt, null, '403 means the engines cannot see the key');
  assert.equal(view.body.lastCheck.code, 'INDEXNOW_KEY_REJECTED');
  const next = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/d'] } });
  assert.equal(next.status, 409);
  assert.equal(next.body.code, 'INDEXNOW_NOT_VERIFIED');

  const log = await api('GET', `${P(t)}/submissions`, { token: t.viewer.token });
  assert.equal(log.status, 200);
  assert.deepEqual(log.body.submissions.map((s) => s.status), ['failed', 'failed', 'accepted']);
  assert.deepEqual(log.body.submissions.map((s) => s.httpStatus), [403, 422, 202]);
  for (const s of log.body.submissions) {
    assert.deepEqual(Object.keys(s).sort(), ['channel', 'createdAt', 'error', 'httpStatus', 'id', 'status', 'trigger', 'urlCount', 'urls'].sort());
  }
});

test('submit: 429 pauses the site for at least 10 minutes, then sending resumes', async () => {
  const t = await seed();
  await verified(t);
  endpointReply = { status: 429, headers: { 'Retry-After': '30' } };
  const r = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, 'INDEXNOW_RATE_LIMITED');
  assert.ok(r.body.retryAfter >= 600, String(r.body.retryAfter));
  assert.equal(r.headers['retry-after'], String(r.body.retryAfter));
  endpointReply = { status: 200 };
  advance(60 * 1000);
  const paused = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/b'] } });
  assert.equal(paused.status, 429);
  assert.equal(paused.body.code, 'INDEXNOW_RATE_LIMITED');
  // The same wording as the 429 log row: the real resume time.
  assert.match(paused.body.error, /^IndexNow asked us to slow down\. We send again in 9 minutes, at \d\d:\d\d UTC\.$/);
  assert.equal(posts.length, 1, 'nothing sent while paused');
  const view = await api('GET', P(t), { token: t.owner.token });
  assert.ok(view.body.pausedUntil);
  advance(10 * 60 * 1000);
  const ok = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/b'] } });
  assert.equal(ok.status, 202, ok.raw);
});

test('submit: the 10,000-per-day cap sends what fits and then answers 429 until the next UTC day', async () => {
  const t = await seed();
  await verified(t);
  const day = new Date(clock).toISOString().slice(0, 10);
  await IndexNowConfig.updateOne({ siteId: t.site._id }, { $set: { daily: { day, count: 9999 } } });
  const r = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a', 'https://www.alpha.test/b', 'https://www.alpha.test/c'] } });
  assert.equal(r.status, 202, r.raw);
  assert.equal(r.body.accepted, 1);
  assert.equal(r.body.rejected.filter((x) => /daily limit/.test(x.reason)).length, 2);
  assert.deepEqual(posts[0].body.urlList, ['https://www.alpha.test/a']);
  const full = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/d'] } });
  assert.equal(full.status, 429);
  assert.equal(full.body.code, 'INDEXNOW_DAILY_LIMIT');
  assert.ok(full.body.retryAfter >= 1 && full.body.retryAfter <= 86400);
  // A new UTC day starts from zero.
  advance(full.body.retryAfter * 1000 + 1000);
  const next = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/d'] } });
  assert.equal(next.status, 202);
  const cfg = await IndexNowConfig.findOne({ siteId: t.site._id }).lean();
  assert.equal(cfg.daily.count, 1);
});

test('daily reservation is atomic under parallel submits and is given back when the request never left', async () => {
  const t = await seed();
  await verified(t);
  const cfg = await IndexNowConfig.findOne({ siteId: t.site._id }).lean();
  const day = new Date(clock).toISOString().slice(0, 10);
  await IndexNowConfig.updateOne({ _id: cfg._id }, { $set: { daily: { day, count: 9990 } } });
  const grants = await Promise.all(Array.from({ length: 8 }, () => I.reserveDaily(cfg._id, 3)));
  assert.equal(grants.reduce((s, g) => s + g.granted, 0), 10, 'never more than the cap');
  const after = await IndexNowConfig.findById(cfg._id).lean();
  assert.equal(after.daily.count, 10000);

  await IndexNowConfig.updateOne({ _id: cfg._id }, { $set: { daily: { day, count: 0 } } });
  indexNow.__setTestDeps({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  const r = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /Could not reach IndexNow/);
  assert.equal((await IndexNowConfig.findById(cfg._id).lean()).daily.count, 0, 'reservation released');
});

test('submissions list: limit validated, newest first, at most 20 URLs each, nothing secret', async () => {
  const t = await seed();
  const key = await verified(t);
  const urls = Array.from({ length: 30 }, (_, i) => `https://www.alpha.test/p${i}`);
  await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls } });
  advance(1000);
  await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/last'] } });
  for (const q of ['0', '101', 'abc', '-1', '1.5']) {
    const r = await api('GET', `${P(t)}/submissions?limit=${q}`, { token: t.owner.token });
    assert.equal(r.status, 400, q);
  }
  const one = await api('GET', `${P(t)}/submissions?limit=1`, { token: t.owner.token });
  assert.equal(one.body.submissions.length, 1);
  assert.deepEqual(one.body.submissions[0].urls, ['https://www.alpha.test/last']);
  const all = await api('GET', `${P(t)}/submissions`, { token: t.viewer.token });
  assert.equal(all.body.submissions.length, 2);
  assert.equal(all.body.submissions[1].urlCount, 30);
  assert.equal(all.body.submissions[1].urls.length, 20);
  assert.equal(all.raw.includes(key), false, 'no key in the log');
  assert.equal(all.raw.includes('urlHashes'), false);
});

test('DELETE removes the key and stops automatic sending; the log stays', async () => {
  const t = await seed();
  await verified(t);
  await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { published: true } } });
  await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal((await api('DELETE', P(t), { token: t.viewer.token })).status, 403);
  const del = await api('DELETE', P(t), { token: t.admin.token });
  assert.equal(del.status, 200);
  assert.deepEqual(del.body, { setUp: false, removed: true });
  const view = await api('GET', P(t), { token: t.owner.token });
  assert.equal(view.body.setUp, false);
  assert.equal(view.body.key, null);
  assert.equal(await IndexNowSubmission.countDocuments({ siteId: t.site._id }), 1);
  const res = await indexNow.onContentPublished({ workspaceId: t.ws._id, url: 'https://www.alpha.test/new' });
  assert.equal(res.skipped, 'not-enabled');
  const again = await api('DELETE', P(t), { token: t.admin.token });
  assert.deepEqual(again.body, { setUp: false, removed: false });
});

// ─── Bing fallback ─────────────────────────────────────────────────────────

test('Bing fallback: unverified IndexNow + linked Bing site -> SubmitUrlBatch within the quota, logged as bing', async () => {
  const t = await seed();
  const calls = [];
  let quota = 2;
  indexNow.__setTestDeps({
    bingService: {
      async getUrlSubmissionQuota(orgId, siteUrl, opts) { calls.push(['quota', String(orgId), siteUrl, !!(opts && opts.fresh)]); return { dailyQuota: quota, monthlyQuota: 100 }; },
      async submitUrlBatch(orgId, siteUrl, urls) { calls.push(['submit', String(orgId), siteUrl, urls]); return { submitted: urls.length, batches: 1 }; },
    },
  });
  // Not linked: no fallback.
  const noLink = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(noLink.status, 409);
  assert.equal(noLink.body.code, 'INDEXNOW_NOT_SET_UP');

  await BingConnection.create({ organizationId: t.org._id, apiKey: 'iv:tag:cipher', connectedAt: new Date() });
  await BingSiteLink.create({ siteId: t.site._id, organizationId: t.org._id, workspaceId: t.ws._id, bingSiteUrl: 'https://www.alpha.test/' });
  // SEC-3 (R2b): a viewer's GET never spends the org's Bing quota call.
  const status = await api('GET', P(t), { token: t.viewer.token });
  assert.deepEqual(status.body.bingFallback, { available: true, dailyQuota: null });
  assert.equal(calls.filter((c) => c[0] === 'quota').length, 0, 'no quota call for a viewer');
  const managed = await api('GET', P(t), { token: t.owner.token });
  assert.deepEqual(managed.body.bingFallback, { available: true, dailyQuota: 2 });
  calls.length = 0;

  const r = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a', 'https://www.alpha.test/b', 'https://www.alpha.test/c', 'https://evil.test/x'] } });
  assert.equal(r.status, 202, r.raw);
  assert.equal(r.body.channel, 'bing');
  assert.equal(r.body.accepted, 2);
  assert.ok(r.body.rejected.some((x) => /Bing URL quota/.test(x.reason)));
  assert.ok(r.body.rejected.some((x) => x.url === 'https://evil.test/x'));
  assert.equal(r.body.submission.channel, 'bing');
  const submit = calls.find((c) => c[0] === 'submit');
  assert.deepEqual(submit, ['submit', String(t.org._id), 'https://www.alpha.test/', ['https://www.alpha.test/a', 'https://www.alpha.test/b']]);
  assert.ok(calls.some((c) => c[0] === 'quota' && c[3] === true), 'the quota is read fresh before sending');
  assert.equal(posts.length, 0, 'nothing went to IndexNow');

  // The 5-minute repeat rule holds on the Bing channel too.
  const repeat = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/a'] } });
  assert.equal(repeat.status, 400);
  assert.equal(repeat.body.code, 'INDEXNOW_BAD_URLS');
  assert.match(repeat.body.rejected[0].reason, /5 minutes/);
  assert.equal(calls.filter((c) => c[0] === 'submit').length, 1);

  quota = 0;
  const empty = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/d'] } });
  assert.equal(empty.status, 429);
  assert.equal(empty.body.code, 'BING_QUOTA');

  // Bing errors keep their code; a non-Bing error becomes BING_UPSTREAM with a plain sentence.
  quota = 5;
  indexNow.__setTestDeps({
    bingService: {
      async getUrlSubmissionQuota() { return { dailyQuota: 5 }; },
      async submitUrlBatch() { throw Object.assign(new Error('raw upstream text'), { code: 'ECONNRESET' }); },
    },
  });
  const up = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/e'] } });
  assert.equal(up.status, 502);
  assert.equal(up.body.code, 'BING_UPSTREAM');
  assert.doesNotMatch(up.body.error, /raw upstream/);

  // Once IndexNow is verified, 'auto' uses IndexNow, never both.
  indexNow.__setTestDeps({ bingService: { async getUrlSubmissionQuota() { return { dailyQuota: 5 }; }, async submitUrlBatch() { throw new Error('must not be called'); } } });
  await verified(t);
  const viaIndexNow = await api('POST', `${P(t)}/submit`, { token: t.owner.token, body: { urls: ['https://www.alpha.test/f'] } });
  assert.equal(viaIndexNow.status, 202, viaIndexNow.raw);
  assert.equal(viaIndexNow.body.channel, 'indexnow');
  const verifiedView = await api('GET', P(t), { token: t.owner.token });
  assert.deepEqual(verifiedView.body.bingFallback, { available: true, dailyQuota: null });
});

// ─── Automatic triggers ────────────────────────────────────────────────────

test('onContentPublished: only with the opt-in, on the key host, once per 24 h, never throws', async () => {
  const t = await seed();
  const url = 'https://www.alpha.test/blog/post';
  assert.deepEqual(await indexNow.onContentPublished({ workspaceId: t.ws._id, url }), { skipped: 'not-enabled' });
  await verified(t);
  advance(11 * 60 * 1000);
  assert.deepEqual(await indexNow.onContentPublished({ workspaceId: t.ws._id, url }), { skipped: 'not-enabled' });
  await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { published: true } } });
  advance(11 * 60 * 1000);

  const sent = await indexNow.onContentPublished({ workspaceId: t.ws._id, url: `${url}#top`, contentId: t.site._id });
  assert.deepEqual(sent, { sent: 1, status: 'ok' });
  assert.deepEqual(posts.at(-1).body.urlList, [url]);
  const row = await IndexNowSubmission.findOne({ trigger: 'published' }).lean();
  assert.ok(row);
  assert.equal(row.channel, 'indexnow');

  // In-process repeat, then the 24 h database guard.
  assert.deepEqual(await indexNow.onContentPublished({ workspaceId: t.ws._id, url }), { skipped: 'recent' });
  advance(11 * 60 * 1000);
  assert.deepEqual(await indexNow.onContentPublished({ workspaceId: t.ws._id, url }), { skipped: 'recent' });
  assert.equal(posts.length, 1);
  advance(25 * 60 * 60 * 1000);
  assert.equal((await indexNow.onContentPublished({ workspaceId: t.ws._id, url })).sent, 1);

  // Other host, other workspace, garbage: skipped, never thrown.
  advance(11 * 60 * 1000);
  assert.equal((await indexNow.onContentPublished({ workspaceId: t.ws._id, url: 'https://alpha.test/blog/post' })).skipped, 'not-enabled');
  assert.equal((await indexNow.onContentPublished({ workspaceId: t.wsB._id, url: `${url}2` })).skipped, 'not-enabled');
  for (const bad of [undefined, {}, { workspaceId: 'x', url }, { workspaceId: t.ws._id, url: 'javascript:alert(1)' }, { workspaceId: t.ws._id, url: { $ne: 1 } }]) {
    const r = await indexNow.onContentPublished(bad);
    assert.ok(r && r.skipped, JSON.stringify(bad));
  }
  // A locked site is not sent for.
  await Site.updateOne({ _id: t.site._id }, { $set: { locked: true } });
  assert.equal((await indexNow.onContentPublished({ workspaceId: t.ws._id, url: `${url}-3` })).skipped, 'no-site');
  // A database failure is swallowed.
  const realFind = IndexNowConfig.find;
  IndexNowConfig.find = () => { throw new Error('db down'); };
  try {
    assert.deepEqual(await indexNow.onContentPublished({ workspaceId: t.ws._id, url: `${url}-4` }), { skipped: 'error' });
  } finally {
    IndexNowConfig.find = realFind;
  }
});

test('onSitemapChanges: opt-in, own host only, 24 h guard, 1,000 per crawl', async () => {
  const t = await seed();
  await verified(t);
  const newUrls = ['https://www.alpha.test/n1', 'https://www.alpha.test/n2', 'https://other.test/x'];
  assert.deepEqual(await indexNow.onSitemapChanges({ workspaceId: t.ws._id, newUrls }), []);
  await api('PATCH', P(t), { token: t.owner.token, body: { autoSubmit: { sitemap: true } } });

  const res = await indexNow.onSitemapChanges({ workspaceId: t.ws._id, sitemapId: t.site._id, newUrls, changedUrls: ['https://www.alpha.test/c1', 'https://www.alpha.test/n1'] });
  assert.deepEqual(res, [{ sent: 3, status: 'ok' }]);
  assert.deepEqual(posts.at(-1).body.urlList, ['https://www.alpha.test/n1', 'https://www.alpha.test/n2', 'https://www.alpha.test/c1']);
  const row = await IndexNowSubmission.findOne({ trigger: 'sitemap' }).lean();
  assert.equal(String(row.sitemapId), String(t.site._id));

  // Same URLs within 24 h: nothing sent.
  const again = await indexNow.onSitemapChanges({ workspaceId: t.ws._id, newUrls });
  assert.deepEqual(again, [{ skipped: 'recent' }]);

  // Cap: 1,500 offered, 1,000 sent.
  advance(1000);
  const many = Array.from({ length: 1500 }, (_, i) => `https://www.alpha.test/m${i}`);
  const capped = await indexNow.onSitemapChanges({ workspaceId: t.ws._id, newUrls: many });
  assert.deepEqual(capped, [{ sent: 1000, status: 'ok' }]);
  assert.equal(posts.at(-1).body.urlList.length, 1000);
  assert.deepEqual(await indexNow.onSitemapChanges({ workspaceId: 'nope', newUrls }), []);
});

// ─── Pure helpers ──────────────────────────────────────────────────────────

test('helpers: URL check, twin, key file text, UTC day', () => {
  assert.equal(I.wwwTwin('www.a.test'), 'a.test');
  assert.equal(I.wwwTwin('A.test.'), 'www.a.test');
  assert.equal(I.siteHost({ url: 'https://WWW.Alpha.test/' }), 'www.alpha.test');
  assert.equal(I.siteHost({ url: 'sc-domain:x' }), null);
  assert.deepEqual(I.checkOneUrl('https://www.alpha.test/a#b', 'www.alpha.test'), { ok: true, url: 'https://www.alpha.test/a' });
  assert.equal(I.checkOneUrl(`https://www.alpha.test/${'a'.repeat(2100)}`, 'www.alpha.test').ok, false);
  assert.equal(I.checkOneUrl('https://www.alpha.test.evil.test/', 'www.alpha.test').ok, false);
  assert.equal(I.checkOneUrl('https://evil.test/?u=https://www.alpha.test/', 'www.alpha.test').ok, false);
  assert.equal(I.keyFileText('﻿ abc \n'), 'abc');
  assert.equal(I.utcDay(Date.UTC(2026, 11, 10, 23, 59)), '2026-12-10');
  assert.equal(I.secondsToNextUtcDay(Date.UTC(2026, 11, 10, 23, 59, 0)), 60);
  assert.equal(I.readKey(null), null);
  assert.equal(I.readKey({ key: 'not-encrypted' }), null);
  assert.deepEqual(I.readQuota({ dailyQuota: 10, monthlyQuota: 300 }), { dailyQuota: 10, monthlyQuota: 300 });
  assert.deepEqual(I.readQuota({ DailyQuota: 3 }), { dailyQuota: 3, monthlyQuota: null });
  assert.equal(I.readQuota({ dailyQuota: null }), null);
});
