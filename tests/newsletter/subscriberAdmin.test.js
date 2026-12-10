/**
 * Admin subscriber API (BLOCK A of routes/adminRoutes.js +
 * controllers/newsletterSubscriberAdminController.js).
 *
 * The handlers are taken from the REAL admin router, in its registration
 * order, and re-mounted behind a fake admin user (auth itself is covered by
 * tests/adminAuthzCoverage.test.js). Real in-memory MongoDB, real audit log;
 * the mailer and system settings are faked.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.NEWSLETTER_SECRET = process.env.NEWSLETTER_SECRET || 'test-newsletter-secret';
process.env.APP_URL = 'https://app.test';

const SRC = path.join(__dirname, '../../src');
const sent = [];
const systemSettings = { emailNotificationsEnabled: true };
const fake = (rel, exports) => {
  const p = require.resolve(path.join(SRC, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
fake('utils/emailService.js', {
  sendEmail: async (o) => {
    sent.push(o);
    return {};
  },
  sendVerificationCodeEmail: async () => {},
  sendPasswordResetCodeEmail: async () => {},
});
fake('services/systemSettingsService.js', {
  getSettings: () => systemSettings,
  updateSettings: async () => systemSettings,
  loadSettings: async () => systemSettings,
  onSettingsChange: () => {},
  DEFAULTS: {},
});

const express = require('express');
const db = require('../helpers/memoryMongo');
const adminRouter = require(path.join(SRC, 'routes/adminRoutes.js'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService.js'));
const svc = require(path.join(SRC, 'services/newsletter/subscriberService.js'));
const { randomToken } = require(path.join(SRC, 'services/newsletter/tokens.js'));
const Sub = require(path.join(SRC, 'models/NewsletterSubscriber.js'));
const Send = require(path.join(SRC, 'models/NewsletterSend.js'));
const AdminAuditLog = require(path.join(SRC, 'models/AdminAuditLog.js'));
const A = require(path.join(SRC, 'services/adminAuditActions.js'));

const BLOCK_A = /^\/newsletter\/(subscribers|tags|audience-count)/;

let server;
let base;

function blockARoutes() {
  const out = [];
  for (const layer of adminRouter.stack) {
    if (!layer.route || !BLOCK_A.test(layer.route.path)) continue;
    for (const method of Object.keys(layer.route.methods)) {
      const handles = layer.route.stack.map((s) => s.handle);
      out.push({ method, path: layer.route.path, handle: handles[handles.length - 1] });
    }
  }
  return out;
}

before(async () => {
  await db.connect();
  await Promise.all([Sub.init(), Send.init()]);
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const router = express.Router();
  require(path.join(SRC, 'middleware/validateIdParams'))(router);
  const asAdmin = (req, _res, next) => {
    req.user = { userId: '507f191e810c19729de860ea', email: 'boss@suparank.ai' };
    next();
  };
  for (const r of blockARoutes()) router[r.method](r.path, asAdmin, r.handle);
  app.use('/api/admin', router);
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/admin/newsletter`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await db.disconnect();
});
beforeEach(async () => {
  await db.clear();
  settingsService._resetCache();
  sent.length = 0;
});

const call = async (method, p, body) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
};

/** Audit writes are fire-and-forget: poll briefly. */
async function auditRows(action) {
  for (let i = 0; i < 40; i++) {
    const rows = await AdminAuditLog.find({ action }).lean();
    if (rows.length) return rows;
    await new Promise((r) => setTimeout(r, 25));
  }
  return [];
}

describe('route table', () => {
  it('BLOCK A registers every route, literal paths before /:id', () => {
    const keys = blockARoutes().map((r) => `${r.method.toUpperCase()} ${r.path}`);
    for (const k of [
      'GET /newsletter/subscribers',
      'POST /newsletter/subscribers',
      'GET /newsletter/subscribers/export',
      'POST /newsletter/subscribers/import',
      'GET /newsletter/subscribers/:id',
      'PATCH /newsletter/subscribers/:id',
      'POST /newsletter/subscribers/:id/send-confirmation',
      'DELETE /newsletter/subscribers/:id',
      'GET /newsletter/tags',
      'GET /newsletter/audience-count',
    ]) {
      assert.ok(keys.includes(k), `missing ${k}`);
    }
    assert.ok(keys.indexOf('GET /newsletter/subscribers/export') < keys.indexOf('GET /newsletter/subscribers/:id'));
  });
});

describe('subscribers CRUD', () => {
  it('POST requires consent: true', async () => {
    const r = await call('POST', '/subscribers', { email: 'a@x.co' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'consent_required');
    const r2 = await call('POST', '/subscribers', { email: 'a@x.co', consent: 'true' });
    assert.equal(r2.status, 400);
  });

  it('POST creates (201), audits, 409 on duplicates, 400 on bad input', async () => {
    const r = await call('POST', '/subscribers', { email: 'New@X.co', name: 'N', tags: ['A b'], status: 'subscribed', consent: true });
    assert.equal(r.status, 201);
    assert.equal(r.body.subscriber.email, 'new@x.co');
    assert.deepEqual(r.body.subscriber.tags, ['a-b']);
    assert.equal(r.body.subscriber.consent.by, 'boss@suparank.ai');
    for (const k of ['id', 'email', 'name', 'status', 'tags', 'source', 'sourceDetail', 'createdAt', 'subscribedAt', 'confirmedAt', 'unsubscribedAt', 'unsubscribeReason', 'bouncedAt', 'complainedAt', 'lastSentAt', 'lastOpenedAt', 'lastClickedAt', 'consent']) {
      assert.ok(k in r.body.subscriber, `Subscriber shape is missing ${k}`);
    }
    const rows = await auditRows(A.NEWSLETTER_SUBSCRIBER_CREATE);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].targetType, 'newsletter');
    assert.equal(rows[0].targetId, r.body.subscriber.id);
    assert.equal(rows[0].actorEmail, 'boss@suparank.ai');
    const dup = await call('POST', '/subscribers', { email: 'new@x.co', consent: true });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'exists');
    assert.equal((await call('POST', '/subscribers', { email: 'bad', consent: true })).status, 400);
    assert.equal((await call('POST', '/subscribers', { email: 'ok@x.co', status: 'bounced', consent: true })).status, 400);
    assert.equal((await call('POST', '/subscribers', { email: 'ok@x.co', tags: 'x', consent: true })).status, 400);
  });

  it('POST pending sends a confirmation email', async () => {
    const r = await call('POST', '/subscribers', { email: 'p@x.co', status: 'pending', consent: true });
    assert.equal(r.status, 201);
    assert.equal(r.body.subscriber.status, 'pending');
    assert.equal(r.body.emailSent, true);
    assert.equal(sent.length, 1);
  });

  it('GET list with pagination and validation', async () => {
    for (let i = 0; i < 3; i++) await Sub.create({ email: `l${i}@x.co`, status: 'subscribed', unsubToken: randomToken() });
    const r = await call('GET', '/subscribers?limit=2&page=2&sort=email');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.pagination, { page: 2, limit: 2, total: 3, pages: 2 });
    assert.equal(r.body.subscribers[0].email, 'l2@x.co');
    assert.equal((await call('GET', '/subscribers?status=weird')).status, 400);
    assert.equal((await call('GET', '/subscribers?q[$ne]=x')).status, 200, 'object query params are ignored');
  });

  it('GET /:id with sends; 404; 400 on a bad id', async () => {
    const s = await Sub.create({ email: 'g@x.co', status: 'subscribed', unsubToken: randomToken() });
    const r = await call('GET', `/subscribers/${s._id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.subscriber.email, 'g@x.co');
    assert.deepEqual(r.body.sends, []);
    assert.equal((await call('GET', '/subscribers/507f1f77bcf86cd799439011')).status, 404);
    assert.equal((await call('GET', '/subscribers/nope')).status, 400);
  });

  it('PATCH: name/tags, unsubscribe, refuses resubscribe; audited with a diff', async () => {
    const s = await Sub.create({ email: 'u@x.co', status: 'subscribed', unsubToken: randomToken() });
    const r = await call('PATCH', `/subscribers/${s._id}`, { name: 'Una', tags: ['x'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.subscriber.name, 'Una');
    const rows = await auditRows(A.NEWSLETTER_SUBSCRIBER_UPDATE);
    assert.deepEqual(rows[0].before, { name: '', tags: [] });
    assert.deepEqual(rows[0].after, { name: 'Una', tags: ['x'] });
    assert.equal((await call('PATCH', `/subscribers/${s._id}`, { status: 'unsubscribed' })).body.subscriber.status, 'unsubscribed');
    const back = await call('PATCH', `/subscribers/${s._id}`, { status: 'subscribed' });
    assert.equal(back.status, 400);
    assert.equal(back.body.code, 'status_not_allowed');
    assert.equal((await Sub.findById(s._id)).status, 'unsubscribed');
  });

  it('send-confirmation: 409 for subscribed, works for unsubscribed', async () => {
    const s = await Sub.create({ email: 'sc@x.co', status: 'subscribed', unsubToken: randomToken() });
    const r = await call('POST', `/subscribers/${s._id}/send-confirmation`);
    assert.equal(r.status, 409);
    await Sub.updateOne({ _id: s._id }, { status: 'unsubscribed' });
    const r2 = await call('POST', `/subscribers/${s._id}/send-confirmation`);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.subscriber.status, 'pending');
    assert.equal(sent.length, 1);
  });

  it('DELETE erases and audits with a masked address only', async () => {
    const s = await Sub.create({ email: 'erase.me@example.com', status: 'subscribed', unsubToken: randomToken() });
    const r = await call('DELETE', `/subscribers/${s._id}`);
    assert.deepEqual(r.body, { success: true });
    assert.equal(await Sub.countDocuments(), 0);
    const rows = await auditRows(A.NEWSLETTER_SUBSCRIBER_DELETE);
    assert.equal(rows[0].meta.email, 'e***@e***.com');
    assert.doesNotMatch(JSON.stringify(rows[0]), /erase\.me@example\.com/);
    assert.equal((await call('DELETE', `/subscribers/${s._id}`)).status, 404);
  });

  it('create / update / send-confirmation audit meta holds a masked address only', async () => {
    const r = await call('POST', '/subscribers', { email: 'keep.private@example.com', consent: true });
    const id = r.body.subscriber.id;
    await call('PATCH', `/subscribers/${id}`, { name: 'Kim' });
    await call('PATCH', `/subscribers/${id}`, { status: 'unsubscribed' });
    await call('POST', `/subscribers/${id}/send-confirmation`);
    const created = await auditRows(A.NEWSLETTER_SUBSCRIBER_CREATE);
    assert.equal(created[0].meta.email, 'k***@e***.com');
    for (let i = 0; i < 40 && (await AdminAuditLog.countDocuments({ action: A.NEWSLETTER_SUBSCRIBER_UPDATE })) < 3; i++) {
      await new Promise((res) => setTimeout(res, 25));
    }
    const updates = await AdminAuditLog.find({ action: A.NEWSLETTER_SUBSCRIBER_UPDATE }).lean();
    assert.equal(updates.length, 3);
    assert.ok(updates.some((u) => u.meta.op === 'send_confirmation'));
    for (const row of [...created, ...updates]) {
      assert.equal(row.targetId, id);
      assert.doesNotMatch(JSON.stringify(row), /keep\.private@example\.com/);
    }
  });

  it('POST an erased address -> 409 suppressed with the readable message', async () => {
    const s = await Sub.create({ email: 'gone@x.co', status: 'unsubscribed', unsubToken: randomToken() });
    await call('DELETE', `/subscribers/${s._id}`);
    const r = await call('POST', '/subscribers', { email: 'Gone@x.co', consent: true });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body, {
      error: 'This address asked not to be emailed. Only the person can sign up again, through the form on your site.',
      code: 'suppressed',
    });
    assert.equal(await Sub.countDocuments({ email: 'gone@x.co' }), 0);
  });
});

describe('import / export', () => {
  it('import requires consent, returns the ImportResult, audits', async () => {
    assert.equal((await call('POST', '/subscribers/import', { csv: 'a@x.co' })).status, 400);
    const r = await call('POST', '/subscribers/import', { csv: 'email,name\na@x.co,A\nbad\n', tags: ['csv'], status: 'subscribed', consent: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.created, 1);
    assert.deepEqual(r.body.skipped, { invalid: 1, duplicate: 0, suppressed: 0 });
    assert.equal(r.body.errors.length, 1);
    const rows = await auditRows(A.NEWSLETTER_IMPORT);
    assert.equal(rows[0].meta.created, 1);
    assert.equal((await call('POST', '/subscribers/import', { csv: '', consent: true })).status, 400);
  });

  it('export: CSV attachment with filters', async () => {
    await Sub.create({ email: 'e1@x.co', status: 'subscribed', tags: ['t'], unsubToken: randomToken() });
    await Sub.create({ email: 'e2@x.co', status: 'pending', unsubToken: randomToken() });
    const r = await call('GET', '/subscribers/export?status=subscribed');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="newsletter-subscribers-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = r.body.replace(/^﻿/, '').trim().split('\r\n');
    assert.equal(lines[0], 'email,name,status,tags,source,created_at,confirmed_at,unsubscribed_at');
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^e1@x\.co,,subscribed,t,site,/);
  });
});

describe('tags + audience count', () => {
  it('GET /tags counts all statuses, sorted by count', async () => {
    await Sub.create({ email: 't1@x.co', status: 'subscribed', tags: ['a', 'b'], unsubToken: randomToken() });
    await Sub.create({ email: 't2@x.co', status: 'unsubscribed', tags: ['b'], unsubToken: randomToken() });
    const r = await call('GET', '/tags');
    assert.deepEqual(r.body, { tags: [{ tag: 'b', count: 2 }, { tag: 'a', count: 1 }] });
  });

  it('GET /audience-count: subscribed only, by tags', async () => {
    await Sub.create({ email: 'a1@x.co', status: 'subscribed', tags: ['vip'], unsubToken: randomToken() });
    await Sub.create({ email: 'a2@x.co', status: 'subscribed', tags: ['news'], unsubToken: randomToken() });
    await Sub.create({ email: 'a3@x.co', status: 'pending', tags: ['vip'], unsubToken: randomToken() });
    await Sub.create({ email: 'a4@x.co', status: 'unsubscribed', tags: ['vip'], unsubToken: randomToken() });
    assert.deepEqual((await call('GET', '/audience-count')).body, { count: 2 });
    assert.deepEqual((await call('GET', '/audience-count?type=all')).body, { count: 2 });
    assert.deepEqual((await call('GET', '/audience-count?type=tags&tags=VIP')).body, { count: 1 });
    assert.deepEqual((await call('GET', '/audience-count?type=tags&tags=vip,news')).body, { count: 2 });
    assert.deepEqual((await call('GET', '/audience-count?type=tags')).body, { count: 0 });
    assert.equal((await call('GET', '/audience-count?type=x')).status, 400);
  });
});

describe('service contract used by BE-B', () => {
  it('counts() and growth() shapes', async () => {
    const c = await svc.counts();
    assert.deepEqual(Object.keys(c).sort(), ['bounced', 'complained', 'pending', 'subscribed', 'total', 'unsubscribed']);
    const g = await svc.growth(30);
    assert.equal(g.length, 30);
    assert.deepEqual(Object.keys(g[0]).sort(), ['date', 'subscribed', 'unsubscribed']);
    assert.match(g[0].date, /^\d{4}-\d{2}-\d{2}$/);
  });
});
