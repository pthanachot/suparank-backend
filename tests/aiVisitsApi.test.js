/**
 * AI Visits workspace API (aiv/SPEC.md section 6), over real HTTP.
 *
 * Real aiVisitsRoutes + controller + services + models, in-memory MongoDB,
 * JWTs, the Permission grid from configPermissions, the aiVisits feature
 * flag and a TierConfig row. Outbound fetches (install check, access audit)
 * go through the access fetcher seam: no network.
 *
 * Covers: feature flag off -> 404, roles (owner/admin manage; editor, viewer
 * and client read and get 403 on every manage route; the client reads the
 * overview), host validation, duplicate 409, the per-org plan limit 429,
 * PATCH / DELETE / rotate, install (no-store, snippets, ingest base), the
 * plugin zip, the install check (+ 15 s throttle), the data routes and their
 * query whitelist, the access audit cache and 10 minute throttle, catalog,
 * and workspace scoping (404) and id validation (400).
 *
 *   node --test tests/aiVisitsApi.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const zlib = require('node:zlib');
const express = require('express');
const jwt = require('jsonwebtoken');
const { ObjectId } = require('mongoose').Types;

process.env.ACCESS_TOKEN_SECRET = 'aiv-access-secret';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.platform.test';
delete process.env.AI_VISITS_INGEST_BASE;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const FeatureFlag = require('../src/models/FeatureFlag');
const TierConfig = require('../src/models/TierConfig');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const AiVisitSite = require('../src/models/AiVisitSite');
const AiVisitDay = require('../src/models/AiVisitDay');
const AiVisitPage = require('../src/models/AiVisitPage');
const permissions = require('../src/middleware/permissions');
const tierService = require('../src/services/tierService');
const access = require('../src/services/aiVisits/access');
const keys = require('../src/services/aiVisits/keys');
const aggregator = require('../src/services/aiVisits/aggregator');
const catalog = require('../src/services/aiVisits/catalog');
const zip = require('../src/services/aiVisits/zip');

let server;
function api(method, path, { token, body, raw = false } = {}) {
  const addr = server.address();
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: addr.address, port: addr.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let j = null;
        if (!raw) { try { j = buf.length ? JSON.parse(buf.toString('utf8')) : null; } catch { /* not JSON */ } }
        resolve({ status: res.statusCode, body: j, raw: buf.toString('utf8'), buf, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let n = 881000;
async function addUser(tag) {
  const i = n++;
  const user = await User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
  return { user, token: tokenFor(user) };
}
async function seedOrg(tag) {
  const owner = await addUser(`${tag}-owner`);
  const org = await Organization.create({ name: `Org ${tag}`, ownerId: owner.user._id, slug: `org-${tag}-${n++}` });
  const wsA = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client A' });
  const wsB = await Workspace.create({ workspaceNumber: n++, userId: owner.user._id, organizationId: org._id, name: 'Client B' });
  return { org, owner, wsA, wsB };
}
/** An org-wide member (admin, editor, viewer) or a client with a grant on `ws`. */
async function addMember(t, tag, role, ws) {
  const m = await addUser(tag);
  if (role === 'client') {
    await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role: 'viewer', status: 'active', accessScope: 'assigned' });
    await WorkspaceMember.create({ workspaceId: ws._id, organizationId: t.org._id, userId: m.user._id, email: m.user.email, role: 'client' });
  } else {
    await OrgMember.create({ organizationId: t.org._id, ownerId: t.org.ownerId, userId: m.user._id, email: m.user.email, role, status: 'active', accessScope: 'all' });
  }
  return m;
}
const W = (ws) => `/api/workspace/${ws.workspaceNumber}/ai-visits`;
async function createSite(t, host = 'example.com', ws = t.wsA, token = t.owner.token) {
  const r = await api('POST', W(ws), { token, body: { host, label: 'Main site' } });
  assert.equal(r.status, 201, r.raw);
  return r.body;
}

/** Fake outbound fetch: per-URL answers, records the calls. */
let fetchCalls = [];
let fetchRoutes = {};
function fakeFetch(url, opts) {
  fetchCalls.push({ url, opts });
  const key = Object.keys(fetchRoutes).find((k) => url.startsWith(k));
  const r = key ? fetchRoutes[key] : { status: 404, body: '' };
  if (r instanceof Error) return Promise.reject(r);
  return Promise.resolve({ status: r.status, body: r.body || '', contentType: r.contentType || 'text/plain', truncated: false, url });
}

/** Tiny zip reader (central directory -> entries). */
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'zip end record');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let i = 0; i < total; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(zip._crc32Table(data), crc, `${name} CRC`);
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([AiVisitSite.init(), AiVisitDay.init(), AiVisitPage.init()]);
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', require('../src/routes/aiVisitsRoutes'));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  await FeatureFlag.create({ key: 'aiVisits', displayName: 'AI Visits', enabled: true, implemented: true });
  await TierConfig.create({ tier: 'free', displayName: 'Free', maxAiVisitSites: 2, aiVisitsDailyEventCap: 2000 });
  tierService.clearTierCache();
  permissions.clearPermissionCache();
  keys._reset();
  aggregator._reset();
  fetchCalls = [];
  fetchRoutes = {};
  access._setFetcher(fakeFetch);
  delete process.env.AI_VISITS_INGEST_BASE;
});

after(async () => {
  access._setFetcher(null);
  if (server) server.close();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

const SITE_KEYS = ['id', 'host', 'label', 'extraHosts', 'enabled', 'createdAt', 'firstEventAt', 'lastEventAt', 'lastBotAt', 'lastRefAt', 'lastBySource', 'status', 'check', 'plugin'];

// ─── gates ────────────────────────────────────────────────────────────────

test('feature flag off or missing: 404 on every route; no token: 401', async () => {
  const t = await seedOrg('flag');
  const { site } = await createSite(t);
  await FeatureFlag.updateOne({ key: 'aiVisits' }, { $set: { enabled: false } });
  permissions.clearPermissionCache();
  for (const [m, p] of [['GET', W(t.wsA)], ['POST', W(t.wsA)], ['GET', `${W(t.wsA)}/catalog`], ['GET', `${W(t.wsA)}/${site.id}/overview`]]) {
    const r = await api(m, p, { token: t.owner.token, body: m === 'POST' ? { host: 'x.com' } : undefined });
    assert.equal(r.status, 404, `${m} ${p}: ${r.raw}`);
  }
  await FeatureFlag.deleteOne({ key: 'aiVisits' });
  permissions.clearPermissionCache();
  assert.equal((await api('GET', W(t.wsA), { token: t.owner.token })).status, 404);
  assert.equal((await api('GET', W(t.wsA))).status, 401);
});

test('roles: owner and admin manage; editor, viewer and client read and get 403 on every manage route', async () => {
  const t = await seedOrg('roles');
  const admin = await addMember(t, 'admin', 'admin');
  const editor = await addMember(t, 'editor', 'editor');
  const viewer = await addMember(t, 'viewer', 'viewer');
  const client = await addMember(t, 'client', 'client', t.wsA);

  const { site } = await createSite(t, 'example.com', t.wsA, admin.token);
  const S = `${W(t.wsA)}/${site.id}`;

  for (const who of [editor, viewer, client]) {
    const list = await api('GET', W(t.wsA), { token: who.token });
    assert.equal(list.status, 200, list.raw);
    assert.equal(list.body.canManage, false);
    assert.equal(list.body.sites.length, 1);
    assert.deepEqual(Object.keys(list.body.sites[0]).sort(), [...SITE_KEYS].sort(), 'no keys for readers');
    assert.deepEqual(list.body.limits, { maxSites: null, used: 1, dailyEventCap: null }, 'org usage hidden from readers');
    for (const [m, p, body] of [
      ['POST', W(t.wsA), { host: 'other.com' }],
      ['PATCH', S, { label: 'x' }],
      ['DELETE', S],
      ['POST', `${S}/rotate`, {}],
      ['GET', `${S}/install`],
      ['GET', `${S}/plugin.zip`],
      ['POST', `${S}/check`, {}],
    ]) {
      const r = await api(m, p, { token: who.token, body });
      assert.equal(r.status, 403, `${m} ${p}: ${r.raw}`);
    }
    for (const p of [`${S}/overview`, `${S}/pages`, `${S}/referrals`, `${S}/access`, `${W(t.wsA)}/catalog`]) {
      const r = await api('GET', p, { token: who.token });
      assert.equal(r.status, 200, `${p}: ${r.raw}`);
    }
    const csv = await api('GET', `${S}/pages.csv`, { token: who.token });
    assert.equal(csv.status, 200);
  }
  // The client reads the overview of its workspace (the agency report).
  const ov = await api('GET', `${S}/overview?range=7d`, { token: client.token });
  assert.equal(ov.status, 200, ov.raw);
  assert.equal(ov.body.site.host, 'example.com');
  // A client has no grant on workspace B.
  assert.equal((await api('GET', W(t.wsB), { token: client.token })).status, 403);

  const ownerList = await api('GET', W(t.wsA), { token: t.owner.token });
  assert.equal(ownerList.body.canManage, true);
  assert.ok(ownerList.body.sites[0].publicKey.startsWith('aiv_pk_'));
  assert.equal(ownerList.body.sites[0].secretHint.length, 4);
  assert.equal(ownerList.headers['cache-control'], 'no-store, private');
  const adminPatch = await api('PATCH', S, { token: admin.token, body: { label: 'By admin' } });
  assert.equal(adminPatch.status, 200, adminPatch.raw);
});

// ─── create, validate, limits ─────────────────────────────────────────────

test('create: host normalized, keys stored hashed and sealed, secret shown once, no-store', async () => {
  const t = await seedOrg('create');
  const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { host: 'https://WWW.Example.COM:8443/blog?x=1#top', label: '  Main   site ' } });
  assert.equal(r.status, 201, r.raw);
  assert.equal(r.headers['cache-control'], 'no-store, private');
  const { site, secret } = r.body;
  assert.equal(site.host, 'example.com');
  assert.equal(site.label, 'Main site');
  assert.equal(site.status, 'waiting');
  assert.equal(site.enabled, true);
  assert.deepEqual(site.extraHosts, []);
  assert.equal(site.check, null);
  assert.equal(site.plugin, null);
  assert.deepEqual(site.lastBySource, {});
  assert.match(secret, /^aiv_sk_[0-9A-Za-z]{40}$/);
  assert.match(site.publicKey, /^aiv_pk_[0-9A-Za-z]{24}$/);
  assert.equal(site.secretHint, secret.slice(-4));
  const row = await AiVisitSite.findById(site.id).lean();
  assert.equal(row.secretHash, crypto.createHash('sha256').update(secret).digest('hex'));
  assert.ok(row.secretSealed && !row.secretSealed.includes(secret), 'sealed, not plain');
  assert.equal(keys.openSecret(row.secretSealed), secret);
  assert.equal(String(row.organizationId), String(t.org._id));
  assert.equal(String(row.createdBy), String(t.owner.user._id));

  const idn = await api('POST', W(t.wsA), { token: t.owner.token, body: { host: 'bücher.example' } });
  assert.equal(idn.status, 201, idn.raw);
  assert.equal(idn.body.site.host, 'xn--bcher-kva.example');
});

test('create: invalid hosts are 400 AIV_BAD_HOST; a duplicate in the workspace is 409 AIV_EXISTS', async () => {
  const t = await seedOrg('hosts');
  for (const host of [
    undefined, '', '   ', 'localhost', 'http://localhost:3000', '127.0.0.1', 'http://10.0.0.1/', '[::1]', '2001:db8::1',
    'intranet.local', 'db.internal', 'nodot', 'exa mple.com', 'a.com,b.com', 'app.suparank.ai', 'suparank.ai',
    'x.app.platform.test', 'wl.suparank.ai', '-bad-.com', `${'a'.repeat(64)}.com`, { $gt: '' }, ['x.com'], 42,
  ]) {
    const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { host } });
    assert.equal(r.status, 400, `${JSON.stringify(host)}: ${r.raw}`);
    assert.equal(r.body.code, 'AIV_BAD_HOST', JSON.stringify(host));
    assert.ok(r.body.error && !/[–—]/.test(r.body.error));
    assert.ok(!/suparank/i.test(r.body.error), 'tenant-safe copy');
  }
  const longLabel = await api('POST', W(t.wsA), { token: t.owner.token, body: { host: 'ok.com', label: 'x'.repeat(101) } });
  assert.equal(longLabel.status, 400);
  assert.equal(longLabel.body.code, 'AIV_BAD_BODY');
  assert.equal(await AiVisitSite.countDocuments(), 0);

  await createSite(t, 'example.com');
  const dup = await api('POST', W(t.wsA), { token: t.owner.token, body: { host: 'http://www.example.com/' } });
  assert.equal(dup.status, 409, dup.raw);
  assert.equal(dup.body.code, 'AIV_EXISTS');
  // The same host in another workspace of the org is a separate site.
  const other = await api('POST', W(t.wsB), { token: t.owner.token, body: { host: 'example.com' } });
  assert.equal(other.status, 201, other.raw);
});

test('plan limit counts the whole org: 429 QUOTA_EXCEEDED with the quota', async () => {
  const t = await seedOrg('limit');
  await createSite(t, 'one.com', t.wsA);
  await createSite(t, 'two.com', t.wsB);
  const r = await api('POST', W(t.wsA), { token: t.owner.token, body: { host: 'three.com' } });
  assert.equal(r.status, 429, r.raw);
  assert.equal(r.body.code, 'QUOTA_EXCEEDED');
  assert.deepEqual({ limit: r.body.quota.limit, used: r.body.quota.used, limitKey: r.body.quota.limitKey }, { limit: 2, used: 2, limitKey: 'maxAiVisitSites' });
  assert.match(r.body.error, /up to 2 websites/);
  const list = await api('GET', W(t.wsA), { token: t.owner.token });
  assert.deepEqual(list.body.limits, { maxSites: 2, used: 2, dailyEventCap: 2000 });

  // Parallel creates cannot pass the limit together (orgLock).
  const u = await seedOrg('race');
  const results = await Promise.all(['a1.com', 'a2.com', 'a3.com', 'a4.com'].map((host) => api('POST', W(u.wsA), { token: u.owner.token, body: { host } })));
  assert.equal(results.filter((x) => x.status === 201).length, 2, results.map((x) => x.status).join());
  assert.equal(await AiVisitSite.countDocuments({ organizationId: u.org._id }), 2);

  // Unlimited (null) plans.
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: null } });
  tierService.clearTierCache();
  const ok = await api('POST', W(t.wsA), { token: t.owner.token, body: { host: 'three.com' } });
  assert.equal(ok.status, 201, ok.raw);
});

test('over the plan limit (downgrade, workspace lock): oldest sites in open workspaces kept, the rest flagged and paused for the ingest', async () => {
  const sitesSvc = require('../src/services/aiVisits/sites');
  const t = await seedOrg('over');
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: 5 } });
  tierService.clearTierCache();
  const a = await createSite(t, 'first.com', t.wsA);
  const b = await createSite(t, 'second.com', t.wsA);
  const c = await createSite(t, 'third.com', t.wsB);
  // Downgrade to a plan of 2 sites: the newest is over the limit.
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: 2 } });
  tierService.clearTierCache();
  assert.deepEqual([...await sitesSvc.overLimitSiteIds(t.org._id, 2)], [c.site.id]);
  assert.equal((await sitesSvc.overLimitSiteIds(t.org._id, null)).size, 0, 'unlimited: none');
  const listA = await api('GET', W(t.wsA), { token: t.owner.token });
  assert.deepEqual(listA.body.sites.map((s) => [s.host, 'overPlanLimit' in s]), [['first.com', false], ['second.com', false]]);
  const listB = await api('GET', W(t.wsB), { token: t.owner.token });
  assert.equal(listB.body.sites[0].overPlanLimit, true);
  assert.deepEqual(listB.body.limits, { maxSites: 2, used: 3, dailyEventCap: 2000 });
  // The ingest treats it as paused (keys.contextFor).
  assert.equal((await keys.lookupBySecret(c.secret)).enabled, false);
  assert.equal((await keys.lookupBySecret(a.secret)).enabled, true);
  // PATCH and rotate answers carry the flag; a client of the workspace sees it too.
  const patched = await api('PATCH', `${W(t.wsB)}/${c.site.id}`, { token: t.owner.token, body: { label: 'Third' } });
  assert.equal(patched.body.site.overPlanLimit, true);
  const rotated = await api('POST', `${W(t.wsB)}/${c.site.id}/rotate`, { token: t.owner.token, body: {} });
  assert.equal(rotated.body.site.overPlanLimit, true);
  const client = await addMember(t, 'over-client', 'client', t.wsB);
  const seen = await api('GET', W(t.wsB), { token: client.token });
  assert.equal(seen.body.sites[0].overPlanLimit, true);

  // A downgrade locked workspace A: its sites rank last and are over, and
  // they no longer count as used, so workspace B can still add one.
  await Workspace.updateOne({ _id: t.wsA._id }, { $set: { locked: true } });
  assert.deepEqual(new Set(await sitesSvc.overLimitSiteIds(t.org._id, 2)), new Set([a.site.id, b.site.id]));
  assert.equal(await sitesSvc.countUsedSites(t.org._id), 1);
  const added = await api('POST', W(t.wsB), { token: t.owner.token, body: { host: 'fourth.com' } });
  assert.equal(added.status, 201, added.raw);
  assert.equal(added.body.site.overPlanLimit, undefined);
  const after = await api('GET', W(t.wsB), { token: t.owner.token });
  assert.deepEqual(after.body.sites.map((s) => [s.host, s.overPlanLimit === true]), [['third.com', false], ['fourth.com', false]]);
  assert.deepEqual(after.body.limits, { maxSites: 2, used: 2, dailyEventCap: 2000 });
  keys._reset();
  assert.equal((await keys.lookupBySecret(a.secret)).enabled, false, 'a site of a locked workspace does not collect');
  assert.equal((await keys.lookupBySecret(rotated.body.secret)).enabled, true, 'third.com is inside the limit again');
});

test('a site left behind by a failed purge (its workspace is gone) never takes a plan slot (V2-3)', async () => {
  const sitesSvc = require('../src/services/aiVisits/sites');
  const t = await seedOrg('orphan');
  const orphan = await createSite(t, 'orphan.com', t.wsA);
  const live = await createSite(t, 'live.com', t.wsB);
  // The purge failed on AiVisitSite, then the workspace row was deleted.
  await Workspace.deleteOne({ _id: t.wsA._id });
  // A downgrade to 1 site: the only site anyone can see keeps its slot.
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: 1 } });
  tierService.clearTierCache();
  const over = await sitesSvc.overLimitSiteIds(t.org._id, 1);
  assert.equal(over.has(live.site.id), false, 'the live site is inside the limit');
  assert.equal(over.has(orphan.site.id), true);
  assert.equal(await sitesSvc.countUsedSites(t.org._id), 1);
  const list = await api('GET', W(t.wsB), { token: t.owner.token });
  assert.deepEqual(list.body.sites.map((s) => [s.host, s.overPlanLimit === true]), [['live.com', false]]);
  assert.deepEqual(list.body.limits, { maxSites: 1, used: 1, dailyEventCap: 2000 });
  keys._reset();
  assert.equal((await keys.lookupBySecret(live.secret)).enabled, true, 'the live site still collects');
  assert.equal(await keys.lookupBySecret(orphan.secret), null);
  // Back on 2 sites: one more can be added (the orphan does not count).
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: 2 } });
  tierService.clearTierCache();
  const added = await api('POST', W(t.wsB), { token: t.owner.token, body: { host: 'second.com' } });
  assert.equal(added.status, 201, added.raw);
});

// ─── update, rotate, delete ───────────────────────────────────────────────

test('PATCH: label, extra hosts (normalized, deduped, at most 10), pause; bad bodies 400; key cache invalidated', async () => {
  const t = await seedOrg('patch');
  const { site } = await createSite(t);
  const S = `${W(t.wsA)}/${site.id}`;
  const invalidated = [];
  const origInvalidate = keys.invalidate;
  keys.invalidate = (id) => { invalidated.push(String(id)); return origInvalidate(id); };
  try {
    const r = await api('PATCH', S, { token: t.owner.token, body: { label: 'Shop', extraHosts: ['Staging.Example.com', 'https://www.other.test/x', 'staging.example.com', 'example.com', ''] } });
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.site.label, 'Shop');
    assert.deepEqual(r.body.site.extraHosts, ['staging.example.com', 'other.test']);
    assert.deepEqual(invalidated, [site.id]);

    const paused = await api('PATCH', S, { token: t.owner.token, body: { enabled: false } });
    assert.equal(paused.body.site.enabled, false);
    assert.equal(paused.body.site.status, 'paused');
    const cleared = await api('PATCH', S, { token: t.owner.token, body: { label: null, extraHosts: [] } });
    assert.equal(cleared.body.site.label, null);
    assert.deepEqual(cleared.body.site.extraHosts, []);
  } finally {
    keys.invalidate = origInvalidate;
  }
  const eleven = Array.from({ length: 11 }, (_, i) => `h${i}.example.org`);
  for (const [body, code] of [
    [{ extraHosts: eleven }, 'AIV_BAD_HOSTS'],
    [{ extraHosts: ['localhost'] }, 'AIV_BAD_HOSTS'],
    [{ extraHosts: 'a.com' }, 'AIV_BAD_HOSTS'],
    [{ extraHosts: [{ $gt: '' }] }, 'AIV_BAD_HOSTS'],
    [{ enabled: 'no' }, 'AIV_BAD_BODY'],
    [{ label: 5 }, 'AIV_BAD_BODY'],
    [{}, 'AIV_BAD_BODY'],
    [{ host: 'new.com' }, 'AIV_BAD_BODY'],
  ]) {
    const r = await api('PATCH', S, { token: t.owner.token, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.raw}`);
    assert.equal(r.body.code, code, JSON.stringify(body));
  }
  const row = await AiVisitSite.findById(site.id).lean();
  assert.equal(row.host, 'example.com', 'the host never changes');
});

test('rotate: a new server key replaces the old one; the public key stays', async () => {
  const t = await seedOrg('rotate');
  const { site, secret } = await createSite(t);
  const r = await api('POST', `${W(t.wsA)}/${site.id}/rotate`, { token: t.owner.token, body: {} });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.headers['cache-control'], 'no-store, private');
  assert.match(r.body.secret, /^aiv_sk_/);
  assert.notEqual(r.body.secret, secret);
  assert.equal(r.body.site.secretHint, r.body.secret.slice(-4));
  assert.equal(r.body.site.publicKey, site.publicKey);
  const row = await AiVisitSite.findById(site.id).lean();
  assert.equal(row.secretHash, keys.hashSecret(r.body.secret));
  assert.equal(await keys.lookupBySecret(secret), null, 'old key refused');
  assert.equal((await keys.lookupBySecret(r.body.secret)).siteId, site.id);
});

test('DELETE: the site, its day and page rows go; the ingest forgets it; other sites stay', async () => {
  const t = await seedOrg('delete');
  const { site } = await createSite(t, 'gone.com');
  const { site: keep } = await createSite(t, 'keep.com');
  const rows = (s) => [
    AiVisitDay.collection.insertOne({ siteId: new ObjectId(s.id), workspaceId: t.wsA._id, day: '2026-12-01', date: new Date('2026-12-01'), hits: 1, bots: {} }),
    AiVisitPage.collection.insertOne({ siteId: new ObjectId(s.id), workspaceId: t.wsA._id, day: '2026-12-01', date: new Date('2026-12-01'), path: '/', n: 1, b: {} }),
  ];
  await Promise.all([...rows(site), ...rows(keep)]);
  const forgotten = [];
  const origForget = aggregator.forgetSite;
  aggregator.forgetSite = (id) => { forgotten.push(String(id)); return origForget(id); };
  try {
    const r = await api('DELETE', `${W(t.wsA)}/${site.id}`, { token: t.owner.token });
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(r.body, { ok: true });
  } finally {
    aggregator.forgetSite = origForget;
  }
  assert.deepEqual(forgotten, [site.id]);
  assert.equal(await AiVisitSite.countDocuments({ _id: site.id }), 0);
  assert.equal(await AiVisitDay.countDocuments({ siteId: site.id }), 0);
  assert.equal(await AiVisitPage.countDocuments({ siteId: site.id }), 0);
  assert.equal(await AiVisitDay.countDocuments({ siteId: keep.id }), 1);
  assert.equal(await AiVisitPage.countDocuments({ siteId: keep.id }), 1);
  const again = await api('DELETE', `${W(t.wsA)}/${site.id}`, { token: t.owner.token });
  assert.equal(again.status, 404);
  assert.equal(again.body.code, 'AIV_NOT_FOUND');
});

// ─── install, plugin, check ───────────────────────────────────────────────

test('install: no-store, ingest URLs on the app origin (or AI_VISITS_INGEST_BASE), keys, snippets, plugin path', async () => {
  const t = await seedOrg('install');
  const { site, secret } = await createSite(t);
  const r = await api('GET', `${W(t.wsA)}/${site.id}/install`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.headers['cache-control'], 'no-store, private');
  assert.equal(r.body.collectUrl, 'https://app.platform.test/api/public-ai-visits/collect');
  assert.equal(r.body.tagUrl, 'https://app.platform.test/api/public-ai-visits/t.js');
  assert.equal(r.body.publicKey, site.publicKey);
  assert.equal(r.body.secret, secret);
  assert.equal(r.body.pluginUrl, `/api/workspace/${t.wsA.workspaceNumber}/ai-visits/${site.id}/plugin.zip`);
  assert.equal(r.body.tokensVersion, catalog.CATALOG_VERSION);
  assert.deepEqual(Object.keys(r.body.snippets).sort(), ['cloudflare', 'curl', 'express', 'nextjs', 'nextjsMiddleware', 'php', 'tag', 'wpConfig']);
  for (const [k, v] of Object.entries(r.body.snippets)) {
    assert.equal(typeof v, 'string', k);
    assert.ok(v.length > 0, `${k} not empty`);
    assert.ok(!/suparank/i.test(v), `${k} is brand neutral`);
    assert.ok(!/[–—]/.test(v), `${k} has no en or em dashes`);
  }
  assert.ok(r.body.snippets.tag.includes(site.publicKey));
  assert.ok(r.body.snippets.cloudflare.includes(secret));

  process.env.AI_VISITS_INGEST_BASE = 'https://ingest.example.test/aiv/';
  const env = await api('GET', `${W(t.wsA)}/${site.id}/install`, { token: t.owner.token });
  assert.equal(env.body.collectUrl, 'https://ingest.example.test/aiv/collect');
  assert.equal(env.body.tagUrl, 'https://ingest.example.test/aiv/t.js');
});

test('plugin.zip: attachment, no-store, the plugin file plus aivt-config.php with this site\'s keys', async () => {
  const t = await seedOrg('plugin');
  const { site, secret } = await createSite(t);
  const r = await api('GET', `${W(t.wsA)}/${site.id}/plugin.zip`, { token: t.owner.token, raw: true });
  if (!fs.existsSync(zip.PLUGIN_ASSET)) {
    // Lane C's plugin file is not built yet: a clear 503, never a broken zip.
    assert.equal(r.status, 503, r.raw);
    assert.equal(JSON.parse(r.raw).code, 'AIV_NOT_READY');
    return;
  }
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  assert.equal(r.headers['content-type'], 'application/zip');
  assert.equal(r.headers['content-disposition'], 'attachment; filename="ai-visits-tracker.zip"');
  assert.equal(r.headers['cache-control'], 'no-store, private');
  const entries = readZip(r.buf);
  assert.ok(entries.has('ai-visits-tracker/ai-visits-tracker.php'));
  assert.deepEqual(entries.get('ai-visits-tracker/ai-visits-tracker.php'), fs.readFileSync(zip.PLUGIN_ASSET));
  const config = entries.get('ai-visits-tracker/aivt-config.php').toString('utf8');
  assert.match(config, /^<\?php\ndefined\('ABSPATH'\) \|\| exit;/);
  assert.ok(config.includes(`'key' => '${secret}'`));
  assert.ok(config.includes(`'public_key' => '${site.publicKey}'`));
  assert.ok(config.includes("'endpoint' => 'https://app.platform.test/api/public-ai-visits'"));
  assert.ok(config.includes("'tag' => 'https://app.platform.test/api/public-ai-visits/t.js'"));
});

test('check: visits the site with the AIVisitsCheck agent, stores the result, one per 15 seconds, refused when paused', async () => {
  const t = await seedOrg('check');
  const { site } = await createSite(t);
  const S = `${W(t.wsA)}/${site.id}`;
  fetchRoutes = { 'https://example.com/?aiv_check=': { status: 200, body: '<html></html>', contentType: 'text/html' } };
  const r = await api('POST', `${S}/check`, { token: t.owner.token, body: {} });
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(Object.keys(r.body).sort(), ['fetchError', 'fetchStatus', 'requestedAt', 'tagOnPage']);
  assert.equal(r.body.fetchStatus, 200);
  assert.equal(r.body.tagOnPage, 'missing');
  assert.equal(r.body.fetchError, null);
  assert.equal(fetchCalls.length, 1);
  const call = fetchCalls[0];
  const row = await AiVisitSite.findById(site.id).lean();
  assert.equal(call.url, `https://example.com/?aiv_check=${row.check.nonce}`);
  assert.equal(call.opts.userAgent, 'Mozilla/5.0 (compatible; AIVisitsCheck/1.0)');
  assert.equal(call.opts.timeoutMs, 10000);
  assert.equal(row.check.receivedAt, null);
  assert.equal(row.check.fetchStatus, 200);
  assert.equal(row.check.requestedAt.toISOString(), r.body.requestedAt);

  const again = await api('POST', `${S}/check`, { token: t.owner.token, body: {} });
  assert.equal(again.status, 429, again.raw);
  assert.equal(again.body.code, 'AIV_RATE_LIMITED');
  assert.ok(again.body.retryAfter >= 1 && again.body.retryAfter <= 15);
  assert.equal(again.headers['retry-after'], String(again.body.retryAfter));
  assert.equal(fetchCalls.length, 1, 'no second visit');

  // 15 seconds later; the site does not answer.
  await AiVisitSite.updateOne({ _id: site.id }, { $set: { 'check.requestedAt': new Date(Date.now() - 16000), 'check.receivedAt': new Date() } });
  fetchRoutes = { 'https://example.com/': new access.FetchError('TIMEOUT', 'The website did not answer in time.') };
  const slow = await api('POST', `${S}/check`, { token: t.owner.token, body: {} });
  assert.equal(slow.status, 200, slow.raw);
  assert.equal(slow.body.fetchStatus, null);
  assert.equal(slow.body.fetchError, 'The website did not answer in time.');
  assert.equal(slow.body.tagOnPage, null, 'no page, no tag verdict');
  const row2 = await AiVisitSite.findById(site.id).lean();
  assert.equal(row2.check.receivedAt, null, 'a new check clears the old receipt');

  // The list shows the check to the Setup tab.
  const list = await api('GET', W(t.wsA), { token: t.owner.token });
  assert.equal(list.body.sites[0].check.fetchError, 'The website did not answer in time.');

  await api('PATCH', S, { token: t.owner.token, body: { enabled: false } });
  await AiVisitSite.updateOne({ _id: site.id }, { $set: { 'check.requestedAt': new Date(Date.now() - 60000) } });
  const paused = await api('POST', `${S}/check`, { token: t.owner.token, body: {} });
  assert.equal(paused.status, 409);
  assert.equal(paused.body.code, 'AIV_PAUSED');
});

test('check: reads the home page for the visitor tag, like a Google Analytics tag test', async () => {
  const t = await seedOrg('check-tag');
  const { site } = await createSite(t);
  const S = `${W(t.wsA)}/${site.id}`;
  const row = await AiVisitSite.findById(site.id).lean();
  const mine = `<html><head></head><body><p>${'x'.repeat(40000)}</p><script async src="https://t.example/t.js" data-key="${row.publicKey}"></script></body></html>`;
  const otherKey = 'aiv_pk_' + 'A'.repeat(24);
  const cases = [
    [mine, 'text/html; charset=utf-8', 200, 'found'],
    [`<script data-key="${otherKey}"></script>`, 'text/html', 200, 'other'],
    ['<html><body>no tag</body></html>', 'text/html', 200, 'missing'],
    [`<script data-key="${row.publicKey}"></script>`, 'text/html', 500, null],
    ['{"ok":true}', 'application/json', 200, null],
  ];
  for (const [body, contentType, status, want] of cases) {
    await AiVisitSite.updateOne({ _id: site.id }, { $set: { 'check.requestedAt': new Date(Date.now() - 60000) } });
    fetchRoutes = { 'https://example.com/?aiv_check=': { status, body, contentType } };
    const r = await api('POST', `${S}/check`, { token: t.owner.token, body: {} });
    assert.equal(r.status, 200, r.raw);
    assert.equal(r.body.tagOnPage, want, `${status} ${contentType}`);
    const list = await api('GET', W(t.wsA), { token: t.owner.token });
    assert.equal(list.body.sites[0].check.tagOnPage, want, 'the Setup tab sees it after a reload');
  }
  const last = fetchCalls[fetchCalls.length - 1];
  assert.equal(last.opts.maxBytes, 512 * 1024, 'reads far enough for a footer tag');
});

test('check: a site past the plan limit is refused at once, like a paused one; the site inside it still checks (V6-3)', async () => {
  const t = await seedOrg('check-over');
  const kept = await createSite(t, 'example.com', t.wsA);
  const over = await createSite(t, 'second.com', t.wsA);
  await TierConfig.updateOne({ tier: 'free' }, { $set: { maxAiVisitSites: 1 } });
  tierService.clearTierCache();
  fetchRoutes = {
    'https://example.com/?aiv_check=': { status: 200, body: '<html></html>', contentType: 'text/html' },
    'https://second.com/?aiv_check=': { status: 200, body: '<html></html>', contentType: 'text/html' },
  };
  const refused = await api('POST', `${W(t.wsA)}/${over.site.id}/check`, { token: t.owner.token, body: {} });
  assert.equal(refused.status, 409, refused.raw);
  assert.equal(refused.body.code, 'AIV_OVER_LIMIT');
  assert.equal(refused.body.error, 'This website is over the plan limit, so its data is ignored. Upgrade or delete another website first.');
  assert.doesNotMatch(refused.body.error, /[–—]|SupaRank/i);
  assert.equal(fetchCalls.length, 0, 'the site is not visited');
  const row = await AiVisitSite.findById(over.site.id).lean();
  assert.ok(!row.check || !row.check.requestedAt, 'no check is started');
  const ok = await api('POST', `${W(t.wsA)}/${kept.site.id}/check`, { token: t.owner.token, body: {} });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(fetchCalls.length, 1);
});

// ─── data routes ──────────────────────────────────────────────────────────

test('overview, pages, pages.csv, referrals: shapes on a new site; range and query whitelist', async () => {
  const t = await seedOrg('data');
  const { site } = await createSite(t);
  const S = `${W(t.wsA)}/${site.id}`;
  const o = await api('GET', `${S}/overview?range=7d`, { token: t.owner.token });
  assert.equal(o.status, 200, o.raw);
  assert.deepEqual(Object.keys(o.body).sort(), ['companies', 'insights', 'range', 'recent', 'series', 'site', 'statuses', 'totals', 'tracking']);
  assert.equal(o.body.range.days.length, 7);
  assert.equal(o.body.totals.hits, 0);
  const def = await api('GET', `${S}/overview`, { token: t.owner.token });
  assert.equal(def.body.range.range, '28d', 'default range');

  const p = await api('GET', `${S}/pages?range=90d&kind=pages&sort=last&limit=200&offset=0`, { token: t.owner.token });
  assert.equal(p.status, 200, p.raw);
  assert.deepEqual(p.body, { range: p.body.range, rows: [], total: 0, truncated: false });

  const r = await api('GET', `${S}/referrals?range=28d`, { token: t.owner.token });
  assert.equal(r.status, 200, r.raw);
  // prevComparable: whether the visitor tag covered the previous range (V4-3, V6-2).
  assert.deepEqual(Object.keys(r.body).sort(), ['assistants', 'pages', 'prevComparable', 'range', 'series', 'tagSeen', 'totals']);
  assert.equal(typeof r.body.prevComparable, 'boolean');

  const csv = await api('GET', `${S}/pages.csv?range=7d`, { token: t.owner.token });
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /^text\/csv/);
  assert.match(csv.headers['content-disposition'], /^attachment; filename="ai-visits-pages-example\.com-7d-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.ok(csv.raw.includes('Path,Type,AI bot hits'));

  for (const q of ['overview?range=30d', 'overview?range=7d&range=28d', 'overview?range[$gt]=', 'referrals?range=1y', 'pages?range=2d', 'pages?range=7d&range=28d', 'pages.csv?range=x']) {
    const bad = await api('GET', `${S}/${q}`, { token: t.owner.token });
    assert.equal(bad.status, 400, `${q}: ${bad.raw}`);
    assert.equal(bad.body.code, 'AIV_BAD_RANGE', q);
  }
  for (const q of ['pages?limit=500', 'pages?sort=name', 'pages?purpose=bots', 'pages?company=nope', 'pages.csv?kind=x', 'pages?q[$ne]=1']) {
    const bad = await api('GET', `${S}/${q}`, { token: t.owner.token });
    assert.equal(bad.status, 400, `${q}: ${bad.raw}`);
    assert.equal(bad.body.code, 'AIV_BAD_QUERY', q);
  }
});

test('workspace scoping: another workspace\'s site is 404; a bad id is 400', async () => {
  const t = await seedOrg('scope');
  const { site } = await createSite(t, 'b-only.com', t.wsB);
  for (const [m, suffix] of [['GET', '/overview'], ['GET', '/pages'], ['GET', '/install'], ['PATCH', ''], ['DELETE', ''], ['POST', '/rotate'], ['GET', '/access']]) {
    const r = await api(m, `${W(t.wsA)}/${site.id}${suffix}`, { token: t.owner.token, body: m === 'PATCH' ? { label: 'x' } : undefined });
    assert.equal(r.status, 404, `${m} ${suffix}: ${r.raw}`);
    assert.equal(r.body.code, 'AIV_NOT_FOUND');
  }
  const bad = await api('GET', `${W(t.wsA)}/not-an-id/overview`, { token: t.owner.token });
  assert.equal(bad.status, 400);
  // Another org's owner cannot reach this workspace at all.
  const stranger = await seedOrg('stranger');
  assert.equal((await api('GET', `${W(t.wsB)}/${site.id}/overview`, { token: stranger.owner.token })).status, 403);
});

test('access: computed once and cached; any reader may compute, at most once per 10 minutes; refresh 429 inside it', async () => {
  const t = await seedOrg('access');
  const client = await addMember(t, 'client', 'client', t.wsA);
  const { site } = await createSite(t);
  const S = `${W(t.wsA)}/${site.id}`;
  fetchRoutes = {
    'https://example.com/robots.txt': { status: 200, body: 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\n' },
    'https://example.com/llms.txt': { status: 200, body: '# Example\n' },
  };
  await AiVisitDay.collection.insertOne({
    siteId: new ObjectId(site.id), workspaceId: t.wsA._id, day: new Date().toISOString().slice(0, 10), date: new Date(), hits: 9, bots: { gptbot: { n: 9 } },
  });
  const r = await api('GET', `${S}/access`, { token: client.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(fetchCalls.length, 2);
  assert.ok(r.body.checkedAt);
  assert.equal(r.body.stale, false);
  assert.equal(r.body.canRefresh, false);
  assert.deepEqual(r.body.robots, { url: 'https://example.com/robots.txt', status: 200, found: true, error: null });
  assert.deepEqual(r.body.llms, { url: 'https://example.com/llms.txt', status: 200, found: true });
  const gpt = r.body.bots.find((b) => b.id === 'gptbot');
  assert.deepEqual(gpt, {
    id: 'gptbot', name: 'GPTBot', company: 'openai', purpose: 'training', token: 'GPTBot',
    hits28d: 9, ignoresRobots: false, verdict: 'blocked', rule: 'specific', note: 'Blocked but still visiting',
  });
  const user = r.body.bots.find((b) => b.id === 'chatgpt-user');
  assert.equal(user.verdict, 'partial');
  assert.equal(user.rule, 'wildcard');
  assert.equal(user.note, 'Says it may ignore robots.txt');
  assert.ok(r.body.bots.find((b) => b.token === 'Google-Extended'));
  assert.ok(r.body.bots.find((b) => b.token === 'Applebot-Extended'));
  const tokens = r.body.bots.map((b) => b.token.toLowerCase());
  assert.equal(new Set(tokens).size, tokens.length, 'one row per robots token');
  assert.ok(!r.body.bots.some((b) => b.id === 'chatgpt-agent'), 'bots without a robots token have no row');

  // Cached: no new fetch.
  const cached = await api('GET', `${S}/access`, { token: t.owner.token });
  assert.equal(cached.status, 200);
  assert.equal(fetchCalls.length, 2);
  assert.equal(cached.body.checkedAt, r.body.checkedAt);

  const refresh = await api('POST', `${S}/access/refresh`, { token: client.token, body: {} });
  assert.equal(refresh.status, 429, refresh.raw);
  assert.equal(refresh.body.code, 'AIV_RATE_LIMITED');
  assert.ok(refresh.body.retryAfter > 500 && refresh.body.retryAfter <= 600);
  assert.equal(refresh.headers['retry-after'], String(refresh.body.retryAfter));
  assert.match(refresh.body.error, /minutes/);

  // 11 minutes later a refresh computes again (and the robots.txt changed).
  await AiVisitSite.updateOne({ _id: site.id }, { $set: { accessCheckedAt: new Date(Date.now() - 11 * 60 * 1000) } });
  fetchRoutes['https://example.com/robots.txt'] = { status: 404, body: '' };
  const again = await api('POST', `${S}/access/refresh`, { token: client.token, body: {} });
  assert.equal(again.status, 200, again.raw);
  assert.equal(fetchCalls.length, 4);
  assert.equal(again.body.bots.find((b) => b.id === 'gptbot').verdict, 'allowed');

  // An old cache (over 24 h) is stale; inside the throttle it is served as stale.
  await AiVisitSite.updateOne({ _id: site.id }, { $set: { 'access.checkedAt': new Date(Date.now() - 25 * 3600 * 1000) } });
  const stale = await api('GET', `${S}/access`, { token: t.owner.token });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.stale, true);
  assert.equal(fetchCalls.length, 4);
});

test('a lane module that is not built answers 503 AIV_NOT_READY (never a crash at load time)', () => {
  const sites = require('../src/services/aiVisits/sites');
  assert.throws(() => sites.aivModule('not-built-yet'), (err) => err instanceof sites.AivError && err.status === 503 && err.code === 'AIV_NOT_READY');
  assert.equal(typeof sites.aivModule('catalog').publicCatalog, 'function');
});

test('catalog: the public catalog (bots, companies, assistants, purposes)', async () => {
  const t = await seedOrg('catalog');
  const client = await addMember(t, 'client', 'client', t.wsA);
  const r = await api('GET', `${W(t.wsA)}/catalog`, { token: client.token });
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.version, catalog.CATALOG_VERSION);
  assert.ok(r.body.bots.find((b) => b.id === 'gptbot' && b.robotsToken === 'GPTBot' && typeof b.verifiable === 'boolean'));
  assert.ok(r.body.companies.find((c) => c.id === 'openai' && c.assistant === 'chatgpt'));
  assert.ok(r.body.assistants.find((a) => a.id === 'chatgpt'));
  assert.deepEqual(r.body.purposes.map((p) => p.id).sort(), ['agent', 'search', 'training', 'user']);
});
