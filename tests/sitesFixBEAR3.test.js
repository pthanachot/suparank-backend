/**
 * Sites / GSC fix pass, group BE-A, round 3.
 *
 * Same harness as sitesFixBEA.test.js (real routes, controllers, models,
 * in-memory MongoDB, googleapis faked, no network), plus the S13 hop mount.
 *
 * Covers: L10 (removing a site with storage ON keeps GSC history, only
 * expires its open GSC opportunities; storage OFF still purges), L6 (every
 * legacy weekly preference becomes daily), L9 (POST /sites/:id/refresh and
 * its refusals), the Site model error listener (save failures are not
 * logged as index failures), S13 (POST /api/gsc/hop + ticket claim in the
 * callback), and the migration dropping the legacy url index before the
 * url backfill.
 *
 *   node --test tests/sitesFixBEAR3.test.js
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
// Decision 23 revised: the hop is off unless this is "1" (R4 tests cover off).
process.env.GSC_WHITELABEL_TICKET_HOP = '1';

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
let n = 980000;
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
  app.post('/api/gsc/hop', sitesController.gscHop); // as index.js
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

const Opportunity = require('../src/models/Opportunity');
const PendingGscGrant = require('../src/models/PendingGscGrant');
const domainService = require('../src/services/domainService');
const { LEGACY_URL_INDEX, migrateSyncFrequency } = require('../src/scripts/migrateSiteDomainUrls');

// ─── L10: removing a site keeps history while storage is ON ─────────────────

async function seedGscHistory(t, siteId) {
  const db = mongoose.connection.db;
  const contentId = new mongoose.Types.ObjectId();
  await db.collection('contents').insertOne({ _id: contentId, workspaceId: t.wsA._id, strikingSnapshot: { positionAtStart: 12, keyword: 'kw' } });
  const outcomeId = new mongoose.Types.ObjectId();
  await db.collection('contentoutcomes').insertOne({ _id: outcomeId, workspaceId: t.wsA._id, gscPosition: 9, gscClicks: 30, gscImpressions: 900 });
  const metrics = { position: 12, impressions: 300, clicks: 4, opportunity: 9, potentialClicks: 20 };
  const open = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_striking', query: 'kw', metrics, siteId });
  const legacy = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_decay', query: '', page: 'https://a.example/x', metrics });
  const applied = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_striking', query: 'done', metrics, siteId, status: 'applied' });
  return { contentId, outcomeId, open, legacy, applied };
}

test('L10: removing the only site with storage ON keeps GSC history and only expires its open GSC opportunities', async () => {
  const t = await seedOrg('l10on');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  assert.equal(a.status, 201, a.raw);
  const h = await seedGscHistory(t, a.body.site._id);

  const del = await api('DELETE', `${W(t.wsA)}/${a.body.site._id}`, { token: t.owner.token });
  assert.equal(del.status, 200, del.raw);

  const db = mongoose.connection.db;
  assert.equal((await db.collection('contents').findOne({ _id: h.contentId })).strikingSnapshot.positionAtStart, 12, 'start position kept');
  const outcome = await db.collection('contentoutcomes').findOne({ _id: h.outcomeId });
  assert.equal(outcome.gscPosition, 9);
  assert.equal(outcome.gscClicks, 30);
  const open = await Opportunity.findById(h.open._id).lean();
  assert.equal(open.status, 'expired');
  assert.ok(open.expiredAt instanceof Date);
  assert.equal(open.metrics.clicks, 4, 'metrics kept while storage is on');
  assert.equal((await Opportunity.findById(h.legacy._id).lean()).status, 'expired', 'legacy rows without siteId leave with the last site');
  assert.equal((await Opportunity.findById(h.applied._id).lean()).status, 'applied', 'applied rows are history');
});

test('L10: removing one of two sites with storage ON expires only that site\'s open rows', async () => {
  const t = await seedOrg('l10two');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  const b = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } });
  const metrics = { position: 12, impressions: 300, clicks: 4 };
  const ra = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_striking', query: 'a', metrics, siteId: a.body.site._id });
  const rb = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_striking', query: 'b', metrics, siteId: b.body.site._id });
  const legacy = await Opportunity.create({ workspaceId: t.wsA._id, source: 'gsc_striking', query: 'legacy', metrics });

  assert.equal((await api('DELETE', `${W(t.wsA)}/${a.body.site._id}`, { token: t.owner.token })).status, 200);
  assert.equal((await Opportunity.findById(ra._id).lean()).status, 'expired');
  assert.equal((await Opportunity.findById(rb._id).lean()).status, 'open');
  assert.equal((await Opportunity.findById(legacy._id).lean()).status, 'open', 'a site remains: legacy rows stay');
});

test('L10: removing the last site with storage OFF still purges the workspace GSC data', async () => {
  const t = await seedOrg('l10off');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  assert.equal((await api('PATCH', `${W(t.wsA)}/gsc/persist-data`, { token: t.owner.token, body: { persistData: false } })).status, 200);
  // Leftovers written after the purge (a racing writer, say).
  const h = await seedGscHistory(t, a.body.site._id);

  assert.equal((await api('DELETE', `${W(t.wsA)}/${a.body.site._id}`, { token: t.owner.token })).status, 200);
  const db = mongoose.connection.db;
  assert.equal((await db.collection('contents').findOne({ _id: h.contentId })).strikingSnapshot.positionAtStart, null);
  assert.equal((await db.collection('contentoutcomes').findOne({ _id: h.outcomeId })).gscPosition, null);
  assert.equal((await Opportunity.findById(h.open._id).lean()).metrics.clicks, null);
});

// ─── L6: migration converts every legacy weekly preference ─────────────────

test('L6 migration: every legacy weekly row becomes daily (also on daily plans); dry run writes nothing; rerun is a no-op', async () => {
  const weeklyOrg = await seedOrg('mig3-weekly');
  const dailyOrg = await seedOrg('mig3-daily');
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
  assert.equal((await Site.findOne({ url: 'https://d1.example/' }).lean()).syncFrequency, 'weekly', 'dry run writes nothing');

  const run = await migrateSyncFrequency({ log: () => {} });
  assert.equal(run.updated, 2);
  const d1 = await Site.findOne({ url: 'https://d1.example/' }).lean();
  assert.equal(d1.syncFrequency, 'daily', 'the Standard-to-Pro upgrade case now syncs daily');
  assert.equal(gscService.effectiveSyncFrequency(d1, (await tierService.getOrgTierConfig(dailyOrg.org._id)).config), 'daily');
  const w1 = await Site.findOne({ url: 'https://w1.example/' }).lean();
  assert.equal(w1.syncFrequency, 'daily');
  assert.equal(gscService.effectiveSyncFrequency(w1, (await tierService.getOrgTierConfig(weeklyOrg.org._id)).config), 'weekly', 'still capped by the plan');

  const again = await migrateSyncFrequency({ log: () => {} });
  assert.equal(again.toChange, 0);
  assert.equal(again.updated, 0);
});

// R5: the weekly to daily step runs at most once ever (marker document).
test('L6 migration runs once ever: the marker is recorded on --apply and a later weekly choice survives every rerun', async () => {
  const { MARKERS_COLLECTION, WEEKLY_TO_DAILY_MARKER } = require('../src/scripts/migrateSiteDomainUrls');
  const markers = mongoose.connection.db.collection(MARKERS_COLLECTION);
  const orgId = new mongoose.Types.ObjectId();
  const mk = (u, f) => Site.collection.insertOne({ organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: u, gscPropertyId: u, syncFrequency: f });
  await mk('https://legacy.example/', 'weekly');

  const dry = await migrateSyncFrequency({ dryRun: true, log: () => {} });
  assert.equal(dry.skipped, false);
  assert.equal(dry.toChange, 1);
  assert.equal(await markers.countDocuments({}), 0, 'a dry run records no marker');

  const first = await migrateSiteDomainUrls({ log: () => {} });
  assert.equal(first.syncFrequency.updated, 1);
  assert.equal(first.syncFrequency.skipped, false);
  const marker = await markers.findOne({ _id: WEEKLY_TO_DAILY_MARKER });
  assert.ok(marker && marker.ranAt instanceof Date, 'marker with ranAt');
  assert.deepEqual(first.nextSteps, ['Done. Nothing else to do. A second run is a no-op.']);

  // A user picks Weekly after the migration ran (createSite stores it).
  await mk('https://chosen.example/', 'weekly');
  const second = await migrateSiteDomainUrls({ log: () => {} });
  assert.equal(second.syncFrequency.skipped, true);
  assert.equal(second.syncFrequency.updated, 0);
  assert.equal(String(second.syncFrequency.ranAt), String(marker.ranAt));
  assert.equal((await Site.findOne({ url: 'https://chosen.example/' }).lean()).syncFrequency, 'weekly', 'the later choice is kept');
  assert.deepEqual(second.nextSteps, ['Done. Nothing else to do. A second run is a no-op.']);
  assert.equal((await migrateSyncFrequency({ dryRun: true, log: () => {} })).skipped, true, 'a dry run reports the step as done');
  assert.equal(await markers.countDocuments({}), 1);
});

test('L6 migration: a failed weekly to daily update releases the marker and says to run again', async () => {
  const { MARKERS_COLLECTION } = require('../src/scripts/migrateSiteDomainUrls');
  const markers = mongoose.connection.db.collection(MARKERS_COLLECTION);
  await Site.collection.insertOne({ organizationId: new mongoose.Types.ObjectId(), workspaceId: new mongoose.Types.ObjectId(), url: 'https://f.example/', gscPropertyId: 'https://f.example/', syncFrequency: 'weekly' });
  const realUpdateMany = Site.updateMany;
  Site.updateMany = async () => { throw new Error('write blocked'); };
  let r;
  try {
    r = await migrateSiteDomainUrls({ log: () => {} });
  } finally {
    Site.updateMany = realUpdateMany;
  }
  assert.equal(r.syncFrequency.failed.length, 1);
  assert.equal(await markers.countDocuments({}), 0, 'claim released so a later run can retry');
  assert.ok(r.nextSteps.some((s) => /weekly to daily step did not run/.test(s)), JSON.stringify(r.nextSteps));
  assert.ok(!r.nextSteps.some((s) => /no-op/.test(s)));

  const retry = await migrateSyncFrequency({ log: () => {} });
  assert.equal(retry.updated, 1);
  assert.equal(await markers.countDocuments({}), 1);
});

// ─── Deploy step: legacy {organizationId, url} index ───────────────────────

async function withLegacyUrlIndex(fn) {
  await Site.collection.createIndex({ organizationId: 1, url: 1 }, { unique: true, name: LEGACY_URL_INDEX });
  try {
    return await fn();
  } finally {
    const idx = await Site.collection.indexes();
    if (idx.some((i) => i.name === LEGACY_URL_INDEX)) await Site.collection.dropIndex(LEGACY_URL_INDEX);
  }
}

test('Migration drops the legacy url index BEFORE the url backfill, so a Domain row that shares an address is fixed in one run', async () => {
  const orgId = new mongoose.Types.ObjectId();
  const wsId = new mongoose.Types.ObjectId();
  await withLegacyUrlIndex(async () => {
    await Site.collection.insertMany([
      { organizationId: orgId, workspaceId: wsId, url: 'https://same.example/', gscPropertyId: 'https://same.example/', gscPropertyType: 'URL_PREFIX' },
      { organizationId: orgId, workspaceId: wsId, url: 'sc-domain:same.example', gscPropertyId: 'sc-domain:same.example', gscPropertyType: 'DOMAIN' },
    ]);
    const quiet = () => {};

    const dry = await migrateSiteDomainUrls({ dryRun: true, log: quiet });
    assert.equal(dry.droppedUrlIndex, false);
    assert.equal(dry.legacyUrlIndexPresent, true);
    assert.ok(dry.nextSteps.some((s) => /drop the legacy index/.test(s)), JSON.stringify(dry.nextSteps));
    assert.ok((await Site.collection.indexes()).some((i) => i.name === LEGACY_URL_INDEX), 'dry run keeps the index');

    const run = await migrateSiteDomainUrls({ log: quiet });
    assert.equal(run.droppedUrlIndex, true);
    assert.deepEqual(run.failed, []);
    assert.equal(run.updated, 1);
    assert.equal((await Site.findOne({ gscPropertyId: 'sc-domain:same.example' }).lean()).url, 'https://same.example/');
    const idx = await Site.collection.indexes();
    assert.equal(idx.some((i) => i.name === LEGACY_URL_INDEX), false);
    assert.ok(idx.some((i) => i.key && i.key.gscPropertyId === 1 && i.unique), 'new unique property index present');
    assert.deepEqual(run.nextSteps, ['Done. Nothing else to do. A second run is a no-op.']);

    const again = await migrateSiteDomainUrls({ log: quiet });
    assert.equal(again.toChange, 0);
    assert.equal(again.droppedUrlIndex, false);
  });
});

test('Migration with --keep-url-index leaves the index, reports the blocked row and says what to do next', async () => {
  const orgId = new mongoose.Types.ObjectId();
  const wsId = new mongoose.Types.ObjectId();
  await withLegacyUrlIndex(async () => {
    await Site.collection.insertMany([
      { organizationId: orgId, workspaceId: wsId, url: 'https://keep.example/', gscPropertyId: 'https://keep.example/', gscPropertyType: 'URL_PREFIX' },
      { organizationId: orgId, workspaceId: wsId, url: 'sc-domain:keep.example', gscPropertyId: 'sc-domain:keep.example', gscPropertyType: 'DOMAIN' },
    ]);
    const r = await migrateSiteDomainUrls({ keepUrlIndex: true, log: () => {} });
    assert.equal(r.droppedUrlIndex, false);
    assert.equal(r.failed.length, 1);
    assert.ok(r.nextSteps.some((s) => /--keep-url-index/.test(s)));
    assert.ok(r.nextSteps.some((s) => /could not be updated/.test(s)));
    assert.ok((await Site.collection.indexes()).some((i) => i.name === LEGACY_URL_INDEX));
  });
});

test('Migration never drops the legacy index while a property is attached twice, and says so', async () => {
  const orgId = new mongoose.Types.ObjectId();
  await withLegacyUrlIndex(async () => {
    await Site.collection.insertMany([
      { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://twice.example/', gscPropertyId: 'https://twice.example/' },
      { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://twice.example', gscPropertyId: 'https://TWICE.example/' },
    ]);
    const r = await migrateSiteDomainUrls({ log: () => {} });
    assert.equal(r.duplicates.length, 1);
    assert.equal(r.droppedUrlIndex, false);
    assert.ok(r.nextSteps.some((s) => /more than one site/.test(s)));
    assert.ok((await Site.collection.indexes()).some((i) => i.name === LEGACY_URL_INDEX));
  });
});

// ─── Site model 'error' listener ───────────────────────────────────────────

test('Site model: a failed save is not logged as an index build failure', async () => {
  assert.equal(Site.listenerCount('error'), 0, 'no model error listener (it would receive every failed save)');
  const orgId = new mongoose.Types.ObjectId();
  const doc = { organizationId: orgId, workspaceId: new mongoose.Types.ObjectId(), url: 'https://dup.example/', gscPropertyId: 'https://dup.example/' };
  await Site.create(doc);
  const logged = [];
  const realError = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    await assert.rejects(Site.create(doc), (err) => err.code === 11000);
    await assert.rejects(Site.create({ organizationId: orgId }), mongoose.Error.ValidationError);
    await settle();
  } finally {
    console.error = realError;
  }
  assert.equal(logged.filter((l) => /index build failed/.test(l)).length, 0, logged.join('\n'));
});

// ─── L9: manual refresh ────────────────────────────────────────────────────

test('L9: refresh marks the site syncing, answers 202, runs the refresh, and allows one per 5 minutes', async () => {
  const t = await seedOrg('refresh');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  const id = a.body.site._id;
  await Site.updateOne({ _id: id }, { $set: { syncStatus: 'error', syncError: 'Google limited our requests.', syncErrorCode: 'GSC_QUOTA' } });
  refreshCalls.length = 0;

  const r = await api('POST', `${W(t.wsA)}/${id}/refresh`, { token: t.owner.token });
  assert.equal(r.status, 202, r.raw);
  assert.deepEqual(r.body, { syncStatus: 'syncing' });
  assert.equal((await Site.findById(id).lean()).syncStatus, 'syncing');
  await settle();
  assert.deepEqual(refreshCalls, [String(id)]);

  const again = await api('POST', `${W(t.wsA)}/${id}/refresh`, { token: t.owner.token });
  assert.equal(again.status, 429, again.raw);
  assert.equal(again.body.code, 'REFRESH_TOO_SOON');
  assert.ok(again.body.retryAfter > 290 && again.body.retryAfter <= 300, String(again.body.retryAfter));
  assert.ok(!/[–—]/.test(again.body.error));
  assert.equal(refreshCalls.length, 1);

  await Site.updateOne({ _id: id }, { $set: { lastManualRefreshAt: new Date(Date.now() - 5 * 60 * 1000 - 1000) } });
  assert.equal((await api('POST', `${W(t.wsA)}/${id}/refresh`, { token: t.owner.token })).status, 202);
});

test('L9: parallel refresh clicks start one refresh', async () => {
  const t = await seedOrg('refresh-race');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  await settle();
  refreshCalls.length = 0;
  const rs = await Promise.all([1, 2, 3, 4].map(() => api('POST', `${W(t.wsA)}/${a.body.site._id}/refresh`, { token: t.owner.token })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [202, 429, 429, 429]);
  await settle();
  assert.equal(refreshCalls.length, 1);
});

test('L9: refresh refuses locked, storage off, needs reconnect, over plan, not connected, and non-managers', async () => {
  const t = await seedOrg('refresh-no');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  const b = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://b.example/' } });
  const url = (s) => `${W(t.wsA)}/${s.body.site._id}/refresh`;
  const viewer = await addMember(t, 'viewer', 'viewer', 'all');

  assert.equal((await api('POST', url(a), { token: viewer.token })).status, 403, 'needs sites:manage');

  await Site.updateOne({ _id: a.body.site._id }, { $set: { locked: true } });
  let r = await api('POST', url(a), { token: t.owner.token });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'SITE_LOCKED');
  await Site.updateOne({ _id: a.body.site._id }, { $set: { locked: false } });

  await setTier({ maxSites: 1 });
  r = await api('POST', url(b), { token: t.owner.token });
  assert.equal(r.status, 409, r.raw);
  assert.equal(r.body.code, 'OVER_PLAN_LIMIT');
  await setTier({ maxSites: 10 });

  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { needsReconnect: true } });
  r = await api('POST', url(a), { token: t.owner.token });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'GSC_REVOKED');
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { needsReconnect: false } });

  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { persistData: false } });
  r = await api('POST', url(a), { token: t.owner.token });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'STORAGE_OFF');
  assert.ok(!/[–—]/.test(r.body.error));
  await GscConnection.updateOne({ organizationId: t.org._id }, { $set: { persistData: true } });

  await GscConnection.updateOne({ organizationId: t.org._id }, { $unset: { refreshToken: 1 } });
  r = await api('POST', url(a), { token: t.owner.token });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'GSC_NOT_CONNECTED');

  for (const s of [a, b]) {
    const row = await Site.findById(s.body.site._id).lean();
    assert.equal(row.lastManualRefreshAt, null, 'a refused refresh does not use up the 5-minute slot');
  }
});

test('L9: a refresh that is skipped in the background does not leave the site on syncing', async () => {
  const t = await seedOrg('refresh-skip');
  await connectGsc(t, t.wsA);
  const a = await api('POST', W(t.wsA), { token: t.owner.token, body: { gscPropertyId: 'https://a.example/' } });
  await Site.updateOne({ _id: a.body.site._id }, { $set: { syncStatus: 'error' } });
  const stub = gscService.refreshSiteStats;
  gscService.refreshSiteStats = async () => ({ status: 'skipped', reason: 'persist_off' });
  try {
    assert.equal((await api('POST', `${W(t.wsA)}/${a.body.site._id}/refresh`, { token: t.owner.token })).status, 202);
    await settle();
    assert.equal((await Site.findById(a.body.site._id).lean()).syncStatus, 'error');
  } finally {
    gscService.refreshSiteStats = stub;
  }
});

// ─── S13: white-label hop with a ticket, never the code ────────────────────

const TENANT = 'agency.example';
const realResolve = domainService.resolveOrgByHost;
const tenantHosts = new Map();
domainService.resolveOrgByHost = async (host) => tenantHosts.get(host) || null;
after(() => { domainService.resolveOrgByHost = realResolve; });

/** auth-url requested through the tenant host: the state carries returnOrigin. */
async function startOnTenant(t, who = t.owner) {
  tenantHosts.set(TENANT, String(t.org._id));
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url?force=true`, { token: who.token, headers: { 'X-Tenant-Host': TENANT } });
  assert.equal(au.status, 200, au.raw);
  return { state: stateOf(au.body.authUrl), nonce: au.body.nonce };
}

test('S13: hop exchanges the code on the platform host and returns only a ticket; the tenant callback claims it once', async () => {
  const t = await seedOrg('hop');
  const { state, nonce } = await startOnTenant(t);

  const hop = await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state } });
  assert.equal(hop.status, 200, hop.raw);
  assert.deepEqual(Object.keys(hop.body).sort(), ['returnOrigin', 'ticket', 'workspaceNumber']);
  assert.match(hop.body.ticket, /^[0-9a-f]{64}$/);
  assert.equal(hop.body.returnOrigin, `https://${TENANT}`);
  assert.equal(String(hop.body.workspaceNumber), String(t.wsA.workspaceNumber));
  assert.ok(!hop.raw.includes('code-a') && !hop.raw.includes('rt-a'), 'no code or token in the response');
  const pending = await PendingGscGrant.findOne({ ticket: hop.body.ticket }).lean();
  assert.ok(pending && !pending.tokens.includes('rt-a'), 'tokens are stored encrypted');
  assert.ok(pending.expiresAt.getTime() - Date.now() <= 10 * 60 * 1000 + 1000);
  assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id, refreshToken: { $ne: null } }), 0, 'nothing stored before the claim');

  const cbUrl = `/api/gsc/callback?ticket=${hop.body.ticket}`;
  // (R4: a refused claim now burns the ticket; see sitesFixBEAR4.test.js.)
  const cb = await api('GET', cbUrl, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
  assert.equal(cb.status, 200, cb.raw);
  assert.equal(cb.body.success, true);
  assert.equal(String(cb.body.workspaceNumber), String(t.wsA.workspaceNumber));
  assert.ok(cb.body.properties.length > 0);
  const conn = await GscConnection.findOne({ organizationId: t.org._id }).lean();
  assert.equal(conn.googleEmail, 'a@gmail.com');
  assert.equal(GscConnection.decrypt(conn.refreshToken), 'rt-a');
  assert.equal(await PendingGscGrant.countDocuments({}), 0, 'claimed grant deleted');
  await settle();
  assert.ok(await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.connect' }).lean(), 'audited');

  const twice = await api('GET', cbUrl, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
  assert.equal(twice.status, 400);
  assert.equal(twice.body.code, 'GSC_BAD_STATE');
});

test('S13: the ticket claim switches accounts like the normal callback (old grant revoked after success)', async () => {
  const t = await seedOrg('hop-switch');
  assert.equal((await connectGsc(t, t.wsA, 'code-a')).status, 200);
  const { state, nonce } = await startOnTenant(t);
  const hop = await api('POST', '/api/gsc/hop', { body: { code: 'code-b', state } });
  assert.equal(hop.status, 200, hop.raw);
  assert.equal(revoked.includes('rt-a'), false, 'nothing revoked at the hop');
  const cb = await api('GET', `/api/gsc/callback?ticket=${hop.body.ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': nonce } });
  assert.equal(cb.status, 200, cb.raw);
  assert.ok(revoked.includes('rt-a'));
  await settle();
  assert.ok(await AuditLog.findOne({ organizationId: t.org._id, action: 'gsc.switch_account' }).lean());
});

test('S13: the claim needs a still org-wide manager and an unexpired grant', async () => {
  const t = await seedOrg('hop-perm');
  const admin = await addMember(t, 'all-admin', 'admin', 'all');
  const { state, nonce } = await startOnTenant(t, admin);
  const hop = await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state } });
  assert.equal(hop.status, 200, hop.raw);
  await OrgMember.updateOne({ userId: admin.user._id }, { $set: { accessScope: 'assigned' } });
  const r = await api('GET', `/api/gsc/callback?ticket=${hop.body.ticket}`, { token: admin.token, headers: { 'X-GSC-Nonce': nonce } });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'GSC_FORBIDDEN_ORG');
  assert.equal(await GscConnection.countDocuments({ organizationId: t.org._id, refreshToken: { $ne: null } }), 0);

  const s2 = await startOnTenant(t);
  const hop2 = await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state: s2.state } });
  await PendingGscGrant.updateOne({ ticket: hop2.body.ticket }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const late = await api('GET', `/api/gsc/callback?ticket=${hop2.body.ticket}`, { token: t.owner.token, headers: { 'X-GSC-Nonce': s2.nonce } });
  assert.equal(late.status, 400);
  assert.equal(late.body.code, 'GSC_BAD_STATE');
});

test('S13: hop refuses a state without returnOrigin, a forged or expired state, and a domain no longer active', async () => {
  const t = await seedOrg('hop-no');
  // Started on the platform host: no returnOrigin.
  const au = await api('GET', `${W(t.wsA)}/gsc/auth-url`, { token: t.owner.token });
  const plain = await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state: stateOf(au.body.authUrl) } });
  assert.equal(plain.status, 400);
  assert.equal(plain.body.code, 'GSC_BAD_STATE');

  const { state } = await startOnTenant(t);
  const [body, mac] = state.split('.');
  const forged = `${body}.${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`;
  assert.equal((await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state: forged } })).status, 400);
  assert.equal((await api('POST', '/api/gsc/hop', { body: { state } })).status, 400, 'no code');

  tenantHosts.delete(TENANT);
  const gone = await api('POST', '/api/gsc/hop', { body: { code: 'code-a', state } });
  assert.equal(gone.status, 400, 'the domain must still belong to the org');
  tenantHosts.set(TENANT, String(t.org._id));

  const bad = await api('POST', '/api/gsc/hop', { body: { code: 'not-a-code', state } });
  assert.equal(bad.status, 500);
  assert.equal(bad.body.code, 'GSC_EXCHANGE_FAILED');
  assert.equal(await PendingGscGrant.countDocuments({}), 0);

  assert.equal((await api('GET', '/api/gsc/callback?ticket=xyz', { token: t.owner.token, headers: { 'X-GSC-Nonce': 'n' } })).status, 400, 'bad ticket format');
});
