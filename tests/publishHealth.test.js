/**
 * Publish connection health (pub/SPEC.md D15) and the remote status sync
 * (D16), plus the adapter context's token rules they run through: refresh
 * of an expiring token once per connection (compare-and-set save), one
 * forced refresh and retry after a refused sign-in, and needs_reconnect only
 * while the refused credential is still the stored one.
 *
 * In-memory MongoDB and a fake adapter registered with __setTestAdapter.
 * The IndexNow hook and the outcome snapshot are spies.
 *
 *   node --test tests/publishHealth.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { syncPermissions } = require('../src/scripts/configPermissions');
const User = require('../src/models/User');
const Organization = require('../src/models/Organization');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const Notification = require('../src/models/Notification');
const PublishConnection = require('../src/models/PublishConnection');
const PublishRecord = require('../src/models/PublishRecord');
const PublishJob = require('../src/models/PublishJob');
const registry = require('../src/services/publish/providers');
const credentials = require('../src/services/publish/credentials');
const connectionService = require('../src/services/publish/connectionService');
const healthService = require('../src/services/publish/healthService');
const publishService = require('../src/services/publish/publishService');
const { alertCopy } = require('../src/services/opsAlert');
const { PublishError, CODES } = require('../src/services/publish/errors');

const DAY = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── fake adapter ─────────────────────────────────────────────────────────

let fake;
function makeFake({ canRefresh = true } = {}) {
  const state = {
    calls: [],
    health: async () => ({ ok: true, detected: { apiVersion: 'v2' } }),
    refresh: async () => ({ credentials: { token: 'fresh-token' }, tokenExpiresAt: new Date(Date.now() + 3600 * 1000) }),
    statuses: new Map(),
  };
  const adapter = {
    id: 'webflow',
    name: 'Webflow',
    meta: { apiLabel: 'Data API', apiVersion: 'v2', docsUrl: 'https://developers.webflow.test' },
    authMethods: [{ id: 'site_token', label: 'Site API token', kind: 'paste', available: () => true, fields: [{ name: 'token', label: 'API token', secret: true }] }],
    capabilities: { categories: false, tags: false, authors: false, featuredImage: true, seo: 'mapped', bodyImages: 'url', embeds: false },
    async healthCheck(conn, ctx) {
      state.calls.push({ op: 'health', token: conn.credentials.token, ctxToken: ctx.credentials.token });
      return state.health(conn, ctx);
    },
    async getStatus(conn, remoteId) {
      state.calls.push({ op: 'status', remoteId });
      return state.statuses.get(remoteId) || { exists: false };
    },
  };
  if (canRefresh) {
    adapter.refreshCredentials = async (conn, ctx) => {
      state.calls.push({ op: 'refresh', from: conn.credentials.token });
      return state.refresh(conn, ctx);
    };
  }
  return { adapter, state };
}

// ─── seed ─────────────────────────────────────────────────────────────────

let n = 880000;
async function addUser(tag) {
  const i = n++;
  return User.create({ userId: i, email: `${tag}-${i}@test.local`, password: 'x', name: tag, status: 'active', tokenVersion: 0 });
}
async function seedOrg() {
  const owner = await addUser('owner');
  const org = await Organization.create({ name: `Org ${n}`, ownerId: owner._id, slug: `org-${n++}` });
  const ws = await Workspace.create({ workspaceNumber: n++, userId: owner._id, organizationId: org._id, name: 'Client A' });
  const member = async (tag, role, scope = 'all', wsRole = null) => {
    const u = await addUser(tag);
    await OrgMember.create({ organizationId: org._id, ownerId: owner._id, userId: u._id, email: u.email, role, status: 'active', accessScope: scope });
    if (wsRole) await WorkspaceMember.create({ workspaceId: ws._id, organizationId: org._id, userId: u._id, email: u.email, role: wsRole });
    return u;
  };
  return {
    owner,
    org,
    ws,
    admin: await member('admin', 'admin'),
    editor: await member('editor', 'editor'),
    viewer: await member('viewer', 'viewer'),
    // 'assigned' members: their role in THIS workspace decides.
    scopedAdmin: await member('scoped-admin', 'viewer', 'assigned', 'admin'),
    scopedEditor: await member('scoped-editor', 'admin', 'assigned', 'editor'),
  };
}
async function seedConnection(t, over = {}) {
  return (await PublishConnection.create({
    organizationId: t.org._id,
    workspaceId: t.ws._id,
    provider: 'webflow',
    name: 'Alpha site',
    siteUrl: 'https://alpha.test',
    siteKey: `site-${n++}`,
    authMethod: 'site_token',
    credentials: credentials.seal({ token: 'old-token' }),
    health: { status: 'ok', checkedAt: new Date(Date.now() - DAY), lastOkAt: new Date(Date.now() - DAY), consecutiveFailures: 0 },
    ...over,
  })).toObject();
}
const reload = (conn) => PublishConnection.findById(conn._id).select('+credentials').lean();
const notices = async (userId) => Notification.find({ userId, type: 'publish.connection_broken' }).lean();
async function noticeCounts(t) {
  const out = {};
  for (const k of ['owner', 'admin', 'editor', 'viewer', 'scopedAdmin', 'scopedEditor']) out[k] = (await notices(t[k]._id)).length;
  return out;
}

const indexNowCalls = [];
const snapshots = [];

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([PublishConnection.init(), PublishRecord.init(), PublishJob.init(), Content.init(), Workspace.init()]);
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
  await syncPermissions();
  connectionService.__reset();
  healthService.__resetTestDeps();
  fake = makeFake();
  registry.__setTestAdapter('webflow', fake.adapter);
  indexNowCalls.length = 0;
  snapshots.length = 0;
  publishService.__resetTestDeps();
  publishService.__setTestDeps({
    indexNow: () => ({ onContentPublished: async (args) => { indexNowCalls.push(args); return { skipped: 'test' }; } }),
    outcome: () => ({ snapshotContent: async (doc, opts) => { snapshots.push({ doc, opts }); } }),
  });
});

after(async () => {
  registry.__resetTestAdapters();
  publishService.__resetTestDeps();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── checks ───────────────────────────────────────────────────────────────

test('ok: health ok, failures reset, detected merged, nobody told', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t, { health: { status: 'ok', consecutiveFailures: 1, code: CODES.UPSTREAM, message: 'x' }, detected: { seoPlugin: null, platformVersion: 'x1' } });
  const check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, true);
  assert.ok(check.checkedAt instanceof Date);
  const row = await reload(conn);
  assert.equal(row.health.status, 'ok');
  assert.equal(row.health.consecutiveFailures, 0);
  assert.equal(row.health.code, null);
  assert.ok(row.health.lastOkAt);
  assert.equal(row.detected.apiVersion, 'v2');
  assert.equal(row.detected.platformVersion, 'x1', 'merged, not replaced');
  assert.deepEqual(fake.state.calls, [{ op: 'health', token: 'old-token', ctxToken: 'old-token' }], 'the adapter got the opened credentials');
  assert.equal(await Notification.countDocuments(), 0);
});

test('failures: the first keeps the health, the second turns it to error and tells the managers once; recovery is silent', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  fake.state.health = async () => { throw new PublishError(CODES.SITE_UNREACHABLE, undefined, { provider: 'webflow' }); };

  let check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, false);
  assert.equal(check.code, CODES.SITE_UNREACHABLE);
  let row = await reload(conn);
  assert.equal(row.health.status, 'ok', 'one failure is not a problem yet');
  assert.equal(row.health.consecutiveFailures, 1);
  assert.equal(row.health.code, CODES.SITE_UNREACHABLE);
  assert.equal(await Notification.countDocuments(), 0);

  await healthService.checkConnection(conn._id);
  row = await reload(conn);
  assert.equal(row.health.status, 'error');
  assert.equal(row.health.consecutiveFailures, 2);
  assert.equal(row.status, 'connected', 'publishing is not blocked by a down site');
  assert.deepEqual(await noticeCounts(t), { owner: 1, admin: 1, editor: 0, viewer: 0, scopedAdmin: 1, scopedEditor: 0 });
  const [notice] = await notices(t.owner._id);
  assert.equal(notice.link, `/workspace/${t.ws.workspaceNumber}/publish/connections`);
  assert.doesNotMatch(`${notice.title} ${notice.body}`, /—/);

  await healthService.checkConnection(conn._id);
  assert.deepEqual(await noticeCounts(t), { owner: 1, admin: 1, editor: 0, viewer: 0, scopedAdmin: 1, scopedEditor: 0 }, 'one notice per transition');

  // A rate limit or our own setup problem is not the site's fault.
  fake.state.health = async () => { throw new PublishError(CODES.RATE_LIMITED, undefined, { provider: 'webflow', retryAfter: 30 }); };
  await healthService.checkConnection(conn._id);
  assert.equal((await reload(conn)).health.consecutiveFailures, 3);

  fake.state.health = async () => ({ ok: true });
  check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, true);
  row = await reload(conn);
  assert.equal(row.health.status, 'ok');
  assert.equal(row.health.consecutiveFailures, 0);
  assert.equal(await Notification.countDocuments(), 3, 'recovery says nothing');
});

test('a healthCheck that answers ok with a code is a warning', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  fake.state.health = async () => ({ ok: true, code: 'SEO_PLUGIN_MISSING', message: 'No SEO plugin was found.' });
  const check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, true);
  const row = await reload(conn);
  assert.equal(row.health.status, 'warning');
  assert.equal(row.health.message, 'No SEO plugin was found.');
});

test('sign-in refused: needs_reconnect at once with one notice; a credential replaced meanwhile is never flagged', async () => {
  fake = makeFake({ canRefresh: false });
  registry.__setTestAdapter('webflow', fake.adapter);
  const t = await seedOrg();
  const conn = await seedConnection(t);
  fake.state.health = async () => { throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: 'webflow' }); };
  const check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, false);
  assert.equal(check.code, CODES.AUTH_FAILED);
  let row = await reload(conn);
  assert.equal(row.status, 'needs_reconnect');
  assert.equal(row.statusReason, 'auth_failed');
  assert.ok(row.needsReconnectAt);
  assert.equal(row.health.status, 'error');
  assert.deepEqual(await noticeCounts(t), { owner: 1, admin: 1, editor: 0, viewer: 0, scopedAdmin: 1, scopedEditor: 0 });
  const [notice] = await notices(t.admin._id);
  assert.match(notice.title, /^Reconnect Alpha site$/);

  // Test connection again: no second notice for the same state.
  await healthService.checkConnection(conn._id);
  assert.equal(await Notification.countDocuments({ userId: t.owner._id }), 1);

  // Someone reconnects while a check with the old credential is failing.
  const other = await seedConnection(t);
  fake.state.health = async (c) => {
    if (String(c._id) === String(other._id)) {
      await PublishConnection.updateOne({ _id: other._id }, { $set: { credentials: credentials.seal({ token: 'reconnected' }) } });
    }
    throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: 'webflow' });
  };
  await healthService.checkConnection(other._id);
  row = await reload(other);
  assert.equal(row.status, 'connected', 'the newer credential is not flagged');
  assert.equal(credentials.open(row.credentials).token, 'reconnected');

  // A refusal reported as a value takes the same path.
  const third = await seedConnection(t);
  fake.state.health = async () => ({ ok: false, code: CODES.AUTH_FAILED, message: 'Refused.' });
  await healthService.checkConnection(third._id);
  assert.equal((await reload(third)).status, 'needs_reconnect');

  // The stored sign-in works again: connected again, silently.
  fake.state.health = async () => ({ ok: true });
  const before = await Notification.countDocuments();
  await healthService.checkConnection(conn._id);
  row = await reload(conn);
  assert.equal(row.status, 'connected');
  assert.equal(row.statusReason, null);
  assert.equal(await Notification.countDocuments(), before);
});

test('an unreadable stored credential flags the connection; a missing server key does not', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t, { credentials: 'aa:bb:cc' });
  const check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, false);
  const row = await reload(conn);
  assert.equal(row.status, 'needs_reconnect');
  assert.equal(row.statusReason, 'unreadable');
  assert.equal(fake.state.calls.length, 0, 'the site was not called');

  // Our own key problem is an ops problem: the customer's connection is left alone.
  const fine = await seedConnection(t);
  const key = process.env.GSC_TOKEN_ENCRYPTION_KEY;
  process.env.GSC_TOKEN_ENCRYPTION_KEY = 'not-a-hex-key';
  try {
    const res = await healthService.checkConnection(fine._id);
    assert.equal(res.ok, false);
    assert.equal(res.code, CODES.NOT_CONFIGURED);
  } finally {
    process.env.GSC_TOKEN_ENCRYPTION_KEY = key;
  }
  const after = await reload(fine);
  assert.equal(after.status, 'connected');
  assert.equal(after.health.status, 'ok');
  assert.equal(after.health.consecutiveFailures, 0);
});

// ─── token refresh (adapter context) ──────────────────────────────────────

test('refresh: an expiring token is refreshed once for parallel calls, saved with compare-and-set, used by both', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t, { tokenExpiresAt: new Date(Date.now() + 30 * 1000) });
  const later = new Date(Date.now() + 3600 * 1000);
  fake.state.refresh = async () => {
    await sleep(30);
    return { credentials: { token: 'fresh-token' }, tokenExpiresAt: later };
  };
  const [a, b] = await Promise.all([healthService.checkConnection(conn._id), healthService.checkConnection(conn._id)]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(fake.state.calls.filter((c) => c.op === 'refresh').length, 1, 'single-flight per connection');
  assert.deepEqual(fake.state.calls.filter((c) => c.op === 'health').map((c) => c.token), ['fresh-token', 'fresh-token']);
  const row = await reload(conn);
  assert.equal(credentials.open(row.credentials).token, 'fresh-token');
  assert.equal(new Date(row.tokenExpiresAt).getTime(), later.getTime());
});

test('refresh: a reconnect stored meanwhile is never overwritten by the refreshed token', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t, { tokenExpiresAt: new Date(Date.now() + 10 * 1000) });
  fake.state.refresh = async () => {
    await PublishConnection.updateOne({ _id: conn._id }, { $set: { credentials: credentials.seal({ token: 'reconnected' }) } });
    return { credentials: { token: 'fresh-token' }, tokenExpiresAt: new Date(Date.now() + 3600 * 1000) };
  };
  const check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, true, 'this run still uses its fresh token');
  const row = await reload(conn);
  assert.equal(credentials.open(row.credentials).token, 'reconnected');
});

test('refresh: a refused call gets one forced refresh and one retry; a refused refresh needs a reconnect', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  fake.state.health = async (c) => {
    if (c.credentials.token === 'old-token') throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: 'webflow' });
    return { ok: true };
  };
  const check = await healthService.checkConnection(conn._id);
  assert.equal(check.ok, true);
  assert.deepEqual(fake.state.calls.map((c) => c.op), ['health', 'refresh', 'health']);
  let row = await reload(conn);
  assert.equal(row.status, 'connected');
  assert.equal(credentials.open(row.credentials).token, 'fresh-token');

  const second = await seedConnection(t);
  fake.state.calls.length = 0;
  fake.state.refresh = async () => { throw new PublishError(CODES.AUTH_FAILED, undefined, { provider: 'webflow' }); };
  await healthService.checkConnection(second._id);
  assert.deepEqual(fake.state.calls.map((c) => c.op), ['health', 'refresh'], 'no retry without a fresh credential');
  row = await reload(second);
  assert.equal(row.status, 'needs_reconnect');
});

// ─── the 6-hourly cron ────────────────────────────────────────────────────

test('runHealthChecks: skips connections that need a reconnect and ones checked in the last 5 hours', async () => {
  const t = await seedOrg();
  const due = await seedConnection(t);
  const never = await seedConnection(t, { health: { status: 'unknown', checkedAt: null } });
  const recent = await seedConnection(t, { health: { status: 'ok', checkedAt: new Date(Date.now() - 60 * 60 * 1000) } });
  const flagged = await seedConnection(t, { status: 'needs_reconnect' });
  const totals = await healthService.runHealthChecks({ limit: 50 });
  assert.deepEqual(totals, { checked: 2, ok: 2, failed: 0 });
  assert.equal((await reload(due)).health.status, 'ok');
  assert.equal((await reload(never)).health.status, 'ok');
  assert.ok(new Date((await reload(recent)).health.checkedAt).getTime() < Date.now() - 50 * 60 * 1000, 'not checked again');
  assert.equal((await reload(flagged)).status, 'needs_reconnect', 'not called (repeated refused sign-ins can lock an account)');
});

// ─── remote status sync (D16) ─────────────────────────────────────────────

async function seedContent(t, over = {}) {
  return Content.create({
    userId: t.owner._id, workspaceId: t.ws._id, contentNumber: n++, title: 'Best CRM for agencies',
    blocks: [{ id: 'b1', type: 'p', text: 'Hello' }], targetKeywords: ['best crm'], revision: 4, ...over,
  });
}
async function seedRecord(t, conn, content, over = {}) {
  return PublishRecord.create({
    organizationId: t.org._id, workspaceId: t.ws._id, contentId: content._id, contentNumber: content.contentNumber,
    connectionId: conn._id, provider: 'webflow', remoteId: `p-${n++}`, remoteStatus: 'draft', lastSentAt: new Date(), trackUrl: true, ...over,
  });
}

test('sync: a draft the client published in the CMS gets its live URL recorded (article, IndexNow, snapshot)', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  const live = await seedContent(t);
  const rec = await seedRecord(t, conn, live);
  fake.state.statuses.set(rec.remoteId, { exists: true, remoteStatus: 'published', url: 'https://alpha.test/blog/best-crm', editUrl: 'https://webflow.test/edit/1' });

  const totals = await healthService.syncRemoteStatuses();
  assert.deepEqual(totals, { checked: 1, live: 1, missing: 0, failed: 0 });
  const r = await PublishRecord.findById(rec._id).lean();
  assert.equal(r.remoteStatus, 'published');
  assert.equal(r.url, 'https://alpha.test/blog/best-crm');
  assert.ok(r.firstPublishedAt && r.lastPublishedAt);
  const c = await Content.findById(live._id).lean();
  assert.equal(c.publishedUrl, 'https://alpha.test/blog/best-crm');
  assert.equal(c.status, 'published');
  assert.equal(c.platform, 'Webflow');
  assert.ok(c.publishedAt);
  assert.equal(c.revision, 4, 'a non-body write');
  assert.deepEqual(indexNowCalls.map((x) => [String(x.workspaceId), x.url, String(x.contentId)]), [[String(t.ws._id), 'https://alpha.test/blog/best-crm', String(live._id)]]);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].opts.source, 'publish');
  assert.equal(snapshots[0].doc.publishedUrl, 'https://alpha.test/blog/best-crm');
  assert.equal(await Notification.countDocuments({ type: 'publish.succeeded' }), 0, 'the client published it, not a job');
});

test('sync: missing posts become unknown, a scheduled draft stays scheduled, old and untracked records follow their rules', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  const gone = await seedRecord(t, conn, await seedContent(t));
  const sched = await seedRecord(t, conn, await seedContent(t), { remoteStatus: 'scheduled', scheduledAt: new Date(Date.now() + DAY) });
  fake.state.statuses.set(sched.remoteId, { exists: true, remoteStatus: 'draft' });
  const old = await seedRecord(t, conn, await seedContent(t), { lastSentAt: new Date(Date.now() - 61 * DAY) });
  const untrackedContent = await seedContent(t, { status: 'done' });
  const untracked = await seedRecord(t, conn, untrackedContent, { trackUrl: false });
  fake.state.statuses.set(untracked.remoteId, { exists: true, remoteStatus: 'published', url: 'https://alpha.test/other' });
  const deleted = await seedRecord(t, conn, await seedContent(t), { connectionDeleted: true });

  const totals = await healthService.syncRemoteStatuses();
  assert.equal(totals.checked, 3);
  assert.equal(totals.missing, 1);
  assert.equal(totals.live, 1);
  const g = await PublishRecord.findById(gone._id).lean();
  assert.equal(g.remoteStatus, 'unknown');
  assert.equal(g.lastError.code, CODES.NOT_FOUND);
  assert.equal((await PublishRecord.findById(sched._id).lean()).remoteStatus, 'scheduled', 'our scheduler still owns it');
  const asked = fake.state.calls.filter((c) => c.op === 'status').map((c) => c.remoteId);
  assert.ok(!asked.includes(old.remoteId), 'older than 60 days: skipped');
  assert.ok(!asked.includes(deleted.remoteId), 'a removed connection: skipped');
  const u = await PublishRecord.findById(untracked._id).lean();
  assert.equal(u.remoteStatus, 'published');
  const uc = await Content.findById(untrackedContent._id).lean();
  assert.equal(uc.publishedUrl, '', 'trackUrl false: the article URL is not touched');
  assert.equal(uc.status, 'done', 'a done article keeps its status');
});

test('sync: a connection that needs a reconnect is not asked', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t, { status: 'needs_reconnect' });
  await seedRecord(t, conn, await seedContent(t));
  assert.deepEqual(await healthService.syncRemoteStatuses(), { checked: 0, live: 0, missing: 0, failed: 0 });
  assert.equal(fake.state.calls.length, 0);
});

// ─── several replicas, stale reads, reconnects during a check ────────────

test('runHealthChecks on two replicas at once checks a connection once: one failed round is one failure', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  fake.state.health = async () => {
    await sleep(20);
    throw new PublishError(CODES.SITE_UNREACHABLE, undefined, { provider: 'webflow' });
  };
  const [a, b] = await Promise.all([healthService.runHealthChecks(), healthService.runHealthChecks()]);
  assert.equal(a.checked + b.checked, 1, 'one replica claimed it');
  assert.equal(fake.state.calls.filter((c) => c.op === 'health').length, 1, 'the site was asked once');
  const row = await reload(conn);
  assert.equal(row.health.consecutiveFailures, 1);
  assert.equal(row.health.status, 'ok', 'one failure is not a problem yet');
  assert.equal(await Notification.countDocuments(), 0);
});

test('sync on two replicas at once records a post that went live once', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  const content = await seedContent(t);
  const rec = await seedRecord(t, conn, content);
  fake.state.statuses.set(rec.remoteId, { exists: true, remoteStatus: 'published', url: 'https://alpha.test/blog/twice' });
  const [a, b] = await Promise.all([healthService.syncRemoteStatuses(), healthService.syncRemoteStatuses()]);
  assert.equal(a.live + b.live, 1);
  assert.equal(indexNowCalls.length, 1, 'IndexNow told once');
  assert.equal(snapshots.length, 1, 'one outcome snapshot');
  assert.equal((await PublishRecord.findById(rec._id).lean()).remoteStatus, 'published');
});

test('sync: a record a job changed while the site was asked is never rolled back', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  const rec = await seedRecord(t, conn, await seedContent(t));
  // The site still says draft, but a job made the post live meanwhile.
  fake.adapter.getStatus = async () => {
    await PublishRecord.updateOne({ _id: rec._id }, { $set: { remoteStatus: 'published', url: 'https://alpha.test/blog/live' } });
    return { exists: true, remoteStatus: 'draft', editUrl: 'https://webflow.test/edit/old' };
  };
  await healthService.syncRemoteStatuses();
  let r = await PublishRecord.findById(rec._id).lean();
  assert.equal(r.remoteStatus, 'published');
  assert.equal(r.url, 'https://alpha.test/blog/live');

  // The old post is gone, but a job already sent the article as a new post.
  const moved = await seedRecord(t, conn, await seedContent(t));
  fake.adapter.getStatus = async () => {
    await PublishRecord.updateOne({ _id: moved._id }, { $set: { remoteId: 'p-new' } });
    return { exists: false };
  };
  const totals = await healthService.syncRemoteStatuses();
  assert.equal(totals.missing, 0);
  r = await PublishRecord.findById(moved._id).lean();
  assert.equal(r.remoteId, 'p-new');
  assert.equal(r.remoteStatus, 'draft');
  assert.equal(r.lastError.code, null);
});

test('recordLive never undoes a done status set while it ran (D10)', async () => {
  const t = await seedOrg();
  const conn = await seedConnection(t);
  const content = await seedContent(t, { status: 'optimizing' });
  const rec = await seedRecord(t, conn, content);
  // The person marks the article done right after recordLive read it.
  const findById = Content.findById;
  let once = true;
  Content.findById = function patched(...args) {
    const q = findById.apply(this, args);
    if (!once) return q;
    once = false;
    const lean = q.lean.bind(q);
    q.lean = (...a) => lean(...a).then(async (doc) => {
      await Content.collection.updateOne({ _id: content._id }, { $set: { status: 'done' } });
      return doc;
    });
    return q;
  };
  try {
    await publishService.recordLive({ record: rec.toObject(), connection: conn, live: { remoteId: rec.remoteId, url: 'https://alpha.test/blog/done' } });
  } finally {
    Content.findById = findById;
  }
  const c = await Content.findById(content._id).lean();
  assert.equal(c.status, 'done', 'the done lock holds');
  assert.equal(c.publishedUrl, 'https://alpha.test/blog/done', 'the URL is still recorded');
  assert.ok(c.publishedAt);
});

test('a check that used the old credential never marks a just-reconnected connection as broken', async () => {
  fake = makeFake({ canRefresh: false });
  registry.__setTestAdapter('webflow', fake.adapter);
  const t = await seedOrg();
  const reconnect = (conn) => PublishConnection.updateOne({ _id: conn._id }, {
    $set: {
      credentials: credentials.seal({ token: 'reconnected' }),
      status: 'connected',
      health: { status: 'ok', checkedAt: new Date(), lastOkAt: new Date(), consecutiveFailures: 0, code: null, message: null },
    },
  });
  for (const code of [CODES.AUTH_FAILED, CODES.UPSTREAM]) {
    const conn = await seedConnection(t, { health: { status: 'ok', checkedAt: new Date(Date.now() - DAY), consecutiveFailures: 1 } });
    fake.state.health = async () => {
      await reconnect(conn);
      throw new PublishError(code, undefined, { provider: 'webflow' });
    };
    const check = await healthService.checkConnection(conn._id);
    assert.equal(check.ok, false, 'the old credential did fail');
    const row = await reload(conn);
    assert.equal(row.status, 'connected', code);
    assert.equal(row.health.status, 'ok', code);
    assert.equal(row.health.consecutiveFailures, 0, code);
    assert.equal(row.health.code, null, code);
  }
  assert.equal(await Notification.countDocuments(), 0);
});

test('the broken connection notice says what happened: not reached, blocked, or an error answer', async () => {
  const t = await seedOrg();
  const bodies = {};
  for (const code of [CODES.SITE_UNREACHABLE, CODES.BLOCKED, CODES.UNEXPECTED_RESPONSE, CODES.FORBIDDEN]) {
    const conn = await seedConnection(t, { name: code });
    fake.state.health = async () => { throw new PublishError(code, undefined, { provider: 'webflow' }); };
    await healthService.checkConnection(conn._id);
    await healthService.checkConnection(conn._id);
    const [notice] = await Notification.find({ userId: t.owner._id, title: `${code} has a connection problem` }).lean();
    assert.ok(notice, code);
    bodies[code] = notice.body;
    assert.doesNotMatch(notice.body, /—/);
  }
  assert.match(bodies[CODES.SITE_UNREACHABLE], /could not reach/);
  assert.match(bodies[CODES.BLOCKED], /blocked/);
  for (const code of [CODES.UNEXPECTED_RESPONSE, CODES.FORBIDDEN]) {
    assert.doesNotMatch(bodies[code], /could not reach/, code);
    assert.match(bodies[code], /answered with an error/, code);
  }
});

// ─── the Publish crons in src/index.js ────────────────────────────────────

test('index.js runs the provider monitor daily and its quick checks every 10 minutes, both behind the kill switch', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(require.resolve('../src/index.js'), 'utf8');
  const start = src.indexOf("if (process.env.PUBLISH_MONITOR_ENABLED !== 'false') {");
  const end = src.indexOf('} else {', start);
  assert.ok(start > 0 && end > start, 'the monitor block is found');
  const block = src.slice(start, end);
  const monitor = require('../src/services/publish/monitor/monitorService');
  const schedules = [...block.matchAll(/cron\.schedule\('([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(schedules, [monitor.MONITOR_SCHEDULE, monitor.QUICK_SCHEDULE]);
  assert.match(block, /require\('\.\/services\/publish\/monitor\/monitorService'\)\.runQuickChecks\(\)/, 'loaded per run');
  assert.equal(block.match(/readyState !== 1\) return;/g).length, 2, 'both skip without a database');
  assert.equal(block.match(/timezone: 'Etc\/UTC'/g).length, 2);
  assert.doesNotMatch(block, /console\.error\([^\n]*e\.message/, 'errors are logged scrubbed');
  assert.match(block, /scrubSecrets\(/);
});

// ─── ops alert copy for the provider monitor ──────────────────────────────

test('opsAlert: publish.* alerts read as plain sentences', () => {
  const c = alertCopy('publish.wordpress.version.latest', 'watch', { count: 1, firstSeenAt: new Date('2026-12-10T05:10:00Z'), detail: 'WordPress 7.3 is out. We verified 7.2' });
  assert.equal(c.title, 'WordPress publishing needs an API version check');
  assert.equal(c.subject, 'SupaRank alert: WordPress publishing needs an API version check');
  assert.match(c.body, /WordPress 7\.3 is out\. We verified 7\.2\./);
  assert.match(c.body, /Publishing to WordPress may fail for customers\./);
  assert.match(c.resolvedTitle, /^Resolved: the WordPress publishing check is clear again$/);
  assert.equal(alertCopy('publish.shopify.status', 'incident').title, 'Shopify reports an incident');
  assert.equal(alertCopy('publish.hubspot.errors.spike', 'x').title, 'Publishing to HubSpot fails for several customers');
  assert.equal(alertCopy('publish.wix.something_new', 'x').title, 'The Wix publishing check found something to review');
  for (const copy of [c, alertCopy('publish.webflow.feed.1', 'x')]) {
    assert.doesNotMatch(Object.values(copy).join(' '), /—/);
  }
});
