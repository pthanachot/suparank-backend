/**
 * Admin newsletter HTTP API (controllers/newsletterAdminController.js) over
 * real HTTP and a real in-memory MongoDB.
 *
 * The routes are taken from the REAL admin router (routes/adminRoutes.js,
 * BLOCK B) and re-mounted without the auth gate (adminAuthzCoverage.test.js
 * proves the gate), behind a fake admin user. Only the mailer and the system
 * settings cache are faked: render.js, subscriberService, campaignService and
 * the real send worker (kicked in-process by "send") all run for real, so the
 * campaign flow is tested end to end: create -> edit -> test -> send ->
 * materialize -> tick -> sent rows -> report.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';
process.env.EMAIL_HOST = 'smtp.test';
process.env.EMAIL_USER = 'user';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', '..', 'src');

const outbox = [];
let sendImpl = async (opts) => {
  outbox.push(opts);
};
const mailPath = require.resolve(path.join(SRC, 'utils/emailService.js'));
require.cache[mailPath] = {
  id: mailPath,
  filename: mailPath,
  loaded: true,
  exports: {
    sendEmail: (opts) => sendImpl(opts),
    sendVerificationCodeEmail: async () => {},
    sendPasswordResetCodeEmail: async () => {},
  },
};
const systemState = { emailNotificationsEnabled: true, maintenanceMode: false };
const sysPath = require.resolve(path.join(SRC, 'services/systemSettingsService.js'));
require.cache[sysPath] = {
  id: sysPath,
  filename: sysPath,
  loaded: true,
  exports: {
    getSettings: () => systemState,
    loadSettings: async () => systemState,
    updateSettings: async () => systemState,
    onSettingsChange: () => {},
    DEFAULTS: {},
  },
};

const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const NewsletterCampaign = require(path.join(SRC, 'models/NewsletterCampaign'));
const NewsletterSend = require(path.join(SRC, 'models/NewsletterSend'));
const NewsletterSubscriber = require(path.join(SRC, 'models/NewsletterSubscriber'));
const AdminAuditLog = require(path.join(SRC, 'models/AdminAuditLog'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const tokens = require(path.join(SRC, 'services/newsletter/tokens'));
const adminRouter = require(path.join(SRC, 'routes/adminRoutes'));
const controller = require(path.join(SRC, 'controllers/newsletterAdminController'));
const AUDIT = require(path.join(SRC, 'services/adminAuditActions'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BLOCK_B_HANDLERS = new Set(
  Object.entries(controller)
    .filter(([k, fn]) => typeof fn === 'function' && !k.startsWith('_'))
    .map(([, fn]) => fn)
);

let server;
let base;

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    req.user = { userId: '507f191e810c19729de860ea', email: 'admin@x.co' };
    next();
  });
  const r = express.Router();
  require(path.join(SRC, 'middleware/validateIdParams'))(r);
  let mounted = 0;
  for (const layer of adminRouter.stack) {
    if (!layer.route) continue;
    const handles = layer.route.stack.map((s) => s.handle);
    const handler = handles[handles.length - 1];
    if (!BLOCK_B_HANDLERS.has(handler)) continue;
    for (const m of Object.keys(layer.route.methods)) {
      r[m](layer.route.path, handler);
      mounted += 1;
    }
  }
  app.use('/api/admin', r);
  return { app, mounted };
}

async function call(method, url, body) {
  const res = await fetch(`${base}/api/admin${url}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

async function addSubscribers(n, over = {}) {
  const docs = [];
  for (let i = 0; i < n; i += 1) {
    docs.push({
      email: `user${Math.random().toString(36).slice(2)}@example.com`,
      name: 'Sam Doe',
      status: 'subscribed',
      subscribedAt: new Date(),
      unsubToken: tokens.randomToken(),
      ...over,
    });
  }
  return NewsletterSubscriber.insertMany(docs);
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}

before(async () => {
  await connect();
  await Promise.all([NewsletterSend.init(), NewsletterSubscriber.init(), NewsletterCampaign.init()]);
  const { app, mounted } = buildApp();
  assert.equal(mounted, 19, 'every BLOCK B route is mounted from the real admin router');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await disconnect();
});
beforeEach(async () => {
  await clear();
  settingsService._resetCache();
  outbox.length = 0;
  sendImpl = async (opts) => {
    outbox.push(opts);
  };
  systemState.emailNotificationsEnabled = true;
});

const noEmDash = (body) => assert.ok(!JSON.stringify(body).includes('—'), 'no em dash in API messages');

describe('settings', () => {
  it('GET returns settings + setup; PUT validates, saves and audits', async () => {
    const g = await call('GET', '/newsletter/settings');
    assert.equal(g.status, 200);
    assert.equal(g.body.settings.name, 'The SupaRank Newsletter');
    assert.equal(g.body.settings._id, undefined);
    assert.equal(g.body.settings.key, undefined);
    // sendingDomain: own-domain state for the Settings panel (its own shape is
    // pinned in tests/newsletter/sendingDomain.test.js).
    assert.deepEqual(Object.keys(g.body.setup).sort(), [
      'emailEnabled',
      'fromAddress',
      'postalAddress',
      'sendingDomain',
      'smtpConfigured',
      'webhookUrl',
    ]);
    assert.equal(g.body.setup.postalAddress, false);
    assert.equal(g.body.setup.smtpConfigured, true);
    assert.equal(g.body.setup.emailEnabled, true);
    assert.ok(g.body.setup.webhookUrl.startsWith('https://app.test/api/public-newsletter/webhooks/brevo/'));

    const bad = await call('PUT', '/newsletter/settings', { sendRatePerMinute: 0 });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /sendRatePerMinute/);

    const ok = await call('PUT', '/newsletter/settings', { postalAddress: '1 Main St', fromEmail: 'news@suparank.ai' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.settings.postalAddress, '1 Main St');
    assert.equal(ok.body.settings.updatedBy, 'admin@x.co');
    assert.equal(ok.body.setup.postalAddress, true);
    assert.equal(ok.body.setup.fromAddress, 'news@suparank.ai');

    const log = await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_SETTINGS_UPDATE }).lean());
    assert.equal(log.targetType, 'newsletter');
    assert.equal(log.actorEmail, 'admin@x.co');
    assert.deepEqual(log.meta.changed.sort(), ['fromEmail', 'postalAddress']);
  });
});

describe('overview', () => {
  it('returns the exact SPEC shape', async () => {
    systemState.emailNotificationsEnabled = false;
    await addSubscribers(3);
    await addSubscribers(1, { status: 'pending', subscribedAt: null });
    await addSubscribers(1, { status: 'unsubscribed', unsubscribedAt: new Date() });
    const r = await call('GET', '/newsletter/overview');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['averages', 'counts', 'growth', 'last30', 'recentCampaigns', 'sending', 'setup']);
    assert.deepEqual(r.body.counts, { total: 5, pending: 1, subscribed: 3, unsubscribed: 1, bounced: 0, complained: 0 });
    assert.equal(r.body.growth.length, 30);
    assert.equal(r.body.growth[29].date, new Date().toISOString().slice(0, 10));
    assert.deepEqual(r.body.last30, { newSubscribers: 4, unsubscribes: 1 }); // the unsubscribed one also has subscribedAt
    assert.deepEqual(r.body.recentCampaigns, []);
    assert.deepEqual(r.body.averages, { openRate: null, clickRate: null, campaigns: 0 });
    assert.equal(r.body.sending, null);
    assert.equal(r.body.setup.emailEnabled, false);
    assert.equal(r.body.setup.smtpConfigured, true);
  });

  it('normalizes counts/growth defensively', () => {
    assert.deepEqual(controller._normalizeCounts({ subscribed: 2, pending: 1 }), {
      total: 3, pending: 1, subscribed: 2, unsubscribed: 0, bounced: 0, complained: 0,
    });
    const g = controller._normalizeGrowth([{ date: '2026-12-09', subscribed: 2, unsubscribed: 1 }], 3, new Date('2026-12-10T05:00:00Z'));
    assert.deepEqual(g, [
      { date: '2026-12-08', subscribed: 0, unsubscribed: 0 },
      { date: '2026-12-09', subscribed: 2, unsubscribed: 1 },
      { date: '2026-12-10', subscribed: 0, unsubscribed: 0 },
    ]);
  });
});

describe('campaign flow end to end', () => {
  it('create -> edit -> test -> send -> worker -> report', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St', fromName: 'SupaRank News' });
    const subs = await addSubscribers(3);
    await addSubscribers(1, { status: 'unsubscribed' });

    const created = await call('POST', '/newsletter/campaigns', { name: 'Dec', subject: 'December' });
    assert.equal(created.status, 201);
    const id = created.body.campaign.id;
    assert.equal(created.body.campaign.status, 'draft');
    assert.equal(created.body.campaign.version, 1);
    assert.equal(created.body.campaign.content, '');

    const patched = await call('PATCH', `/newsletter/campaigns/${id}`, {
      version: 1,
      content: 'Hi {{first_name|there}}.\n\n[button: Read it](https://suparank.ai/blog)',
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.campaign.version, 2);

    const conflict = await call('PATCH', `/newsletter/campaigns/${id}`, { version: 1, subject: 'x' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'version_conflict');
    assert.equal(conflict.body.version, 2);
    assert.ok(conflict.body.error);

    const got = await call('GET', `/newsletter/campaigns/${id}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.audienceCount, 3);
    assert.deepEqual(got.body.warnings, []);

    const preview = await call('POST', '/newsletter/preview', { subject: 'December', content: 'Hi {{name}}' });
    assert.equal(preview.status, 200);
    assert.ok(preview.body.html.includes('Alex Rivera'));

    const test = await call('POST', `/newsletter/campaigns/${id}/test`, { emails: ['me@x.co'] });
    assert.equal(test.status, 200);
    assert.deepEqual(test.body, { sent: ['me@x.co'], failed: [] });
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].subject, '[Test] December');
    outbox.length = 0;

    const noConfirm = await call('POST', `/newsletter/campaigns/${id}/send`, {});
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.body.code, 'confirm_required');

    const sent = await call('POST', `/newsletter/campaigns/${id}/send`, { confirm: true });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.campaign.status, 'sending');

    // The in-process kick runs the real worker.
    await waitFor(async () => (await NewsletterCampaign.findById(id).lean()).status === 'sent');
    assert.equal(outbox.length, 3);
    assert.deepEqual(outbox.map((m) => m.to).sort(), subs.map((s) => s.email).sort());
    assert.ok(outbox.every((m) => m.headers['List-Unsubscribe'] && /^<[a-f0-9]{24}@newsletter\.suparank\.ai>$/.test(m.messageId)));

    // Real tracking (BE-A) feeding the report: a click (implies an open), an
    // open, and a Brevo hard bounce matched by the Message-ID we sent.
    const tracking = require(path.join(SRC, 'services/newsletter/tracking'));
    const rows = await NewsletterSend.find({ campaignId: id }).sort({ _id: 1 }).lean();
    const clickTarget = 'https://suparank.ai/blog';
    const clickMail = outbox.find((m) => m.to === rows[0].email);
    assert.ok(clickMail.html.includes(encodeURIComponent(clickTarget)), 'button link is click-tracked');
    await tracking.recordClick(String(rows[0]._id), clickTarget);
    await tracking.recordClick(String(rows[0]._id), clickTarget);
    await tracking.recordOpen(String(rows[1]._id));
    await tracking.handleBrevoEvents({ event: 'hard_bounce', email: rows[2].email, 'message-id': rows[2].messageId });

    const report = await call('GET', `/newsletter/campaigns/${id}/report`);
    assert.equal(report.status, 200);
    assert.equal(report.body.campaign.status, 'sent');
    assert.equal(report.body.campaign.recipientCount, 3);
    assert.equal(report.body.stats.sent, 3);
    assert.equal(report.body.stats.opened, 2);
    assert.equal(report.body.stats.clicked, 1);
    assert.equal(report.body.stats.bounced, 1);
    assert.equal(report.body.stats.openRate, 2 / 3);
    assert.equal(report.body.stats.clickRate, 1 / 3);
    assert.deepEqual(report.body.links, [{ url: clickTarget, clicks: 2, uniqueClicks: 1 }]);
    assert.equal(report.body.timeline.reduce((n, b) => n + b.opens, 0), 2);
    assert.equal(report.body.timeline.reduce((n, b) => n + b.clicks, 0), 1);

    const bounced = await call('GET', `/newsletter/campaigns/${id}/recipients?filter=bounced`);
    assert.deepEqual(bounced.body.recipients.map((r) => r.email), [rows[2].email]);

    const recips = await call('GET', `/newsletter/campaigns/${id}/recipients?limit=2`);
    assert.equal(recips.status, 200);
    assert.equal(recips.body.recipients.length, 2);
    assert.equal(recips.body.pagination.total, 3);

    const list = await call('GET', '/newsletter/campaigns?status=sent');
    assert.equal(list.body.campaigns.length, 1);
    assert.equal(list.body.campaigns[0].stats.sent, 3);

    const overview = await call('GET', '/newsletter/overview');
    assert.equal(overview.body.recentCampaigns.length, 1);
    assert.equal(overview.body.averages.campaigns, 1);
    assert.equal(overview.body.averages.openRate, 2 / 3);
    assert.equal(overview.body.counts.bounced, 1);

    // Locked after sending.
    const late = await call('PATCH', `/newsletter/campaigns/${id}`, { version: 2, subject: 'late' });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'not_editable');
    const del = await call('DELETE', `/newsletter/campaigns/${id}`);
    assert.equal(del.status, 409);

    const dup = await call('POST', `/newsletter/campaigns/${id}/duplicate`);
    assert.equal(dup.status, 201);
    assert.equal(dup.body.campaign.name, 'Copy of Dec');

    const actions = await waitFor(async () => {
      const rows = await AdminAuditLog.find({ targetType: 'newsletter' }).lean();
      // create, update (the 409 is not a mutation), test, send, duplicate
      return rows.length >= 5 ? rows : null;
    });
    const names = actions.map((a) => a.action);
    for (const a of [
      AUDIT.NEWSLETTER_CAMPAIGN_CREATE,
      AUDIT.NEWSLETTER_CAMPAIGN_UPDATE,
      AUDIT.NEWSLETTER_TEST_SEND,
      AUDIT.NEWSLETTER_CAMPAIGN_SEND,
    ]) {
      assert.ok(names.includes(a), `audited ${a}`);
    }
  });

  it('schedule / unschedule / pause / resume / cancel over HTTP', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' });
    await addSubscribers(2);
    const { body } = await call('POST', '/newsletter/campaigns', { subject: 'S', content: 'C' });
    const id = body.campaign.id;
    const when = new Date(Date.now() + 3600 * 1000).toISOString();
    const s = await call('POST', `/newsletter/campaigns/${id}/schedule`, { scheduledAt: when });
    assert.equal(s.status, 200);
    assert.equal(s.body.campaign.status, 'scheduled');
    assert.equal(s.body.campaign.scheduledAt, when);
    const u = await call('POST', `/newsletter/campaigns/${id}/unschedule`);
    assert.equal(u.body.campaign.status, 'draft');

    // Pause before the worker gets to it.
    await NewsletterCampaign.updateOne({ _id: id }, { $set: { status: 'sending', startedAt: new Date() } });
    const p = await call('POST', `/newsletter/campaigns/${id}/pause`);
    assert.equal(p.status, 200);
    assert.equal(p.body.campaign.status, 'paused');
    systemState.emailNotificationsEnabled = false;
    const blocked = await call('POST', `/newsletter/campaigns/${id}/resume`);
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.code, 'email_disabled');
    systemState.emailNotificationsEnabled = true;
    const c = await call('POST', `/newsletter/campaigns/${id}/cancel`);
    assert.equal(c.status, 200);
    assert.equal(c.body.campaign.status, 'canceled');
    const del = await call('DELETE', `/newsletter/campaigns/${id}`);
    assert.deepEqual(del.body, { success: true });
    await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_CAMPAIGN_DELETE }).lean());
    assert.ok(await AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_CAMPAIGN_SCHEDULE }).lean());
    assert.ok(await AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_CAMPAIGN_PAUSE }).lean());
    assert.ok(await AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_CAMPAIGN_CANCEL }).lean());
  });
});

describe('errors', () => {
  it('readable { error, code } bodies', async () => {
    const badId = await call('GET', '/newsletter/campaigns/not-an-id');
    assert.equal(badId.status, 400);

    const missing = await call('GET', '/newsletter/campaigns/507f1f77bcf86cd799439011');
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'Campaign not found.', code: 'not_found' });

    const { body } = await call('POST', '/newsletter/campaigns', { subject: 'S', content: 'C' });
    const id = body.campaign.id;
    const noAddr = await call('POST', `/newsletter/campaigns/${id}/send`, { confirm: true });
    assert.equal(noAddr.status, 400);
    assert.equal(noAddr.body.code, 'missing_postal_address');
    noEmDash(noAddr.body);

    const badSchedule = await call('POST', `/newsletter/campaigns/${id}/schedule`, { scheduledAt: 'tomorrow-ish' });
    assert.equal(badSchedule.status, 400);
    assert.equal(badSchedule.body.code, 'invalid_date');

    const badTest = await call('POST', `/newsletter/campaigns/${id}/test`, { emails: ['nope'] });
    assert.equal(badTest.status, 400);
    assert.equal(badTest.body.code, 'invalid_emails');

    const badCreate = await call('POST', '/newsletter/campaigns', { subject: 'a\nb' });
    assert.equal(badCreate.status, 400);
    assert.equal(badCreate.body.code, 'invalid_input');
    noEmDash(badCreate.body);

    const badList = await call('GET', '/newsletter/campaigns?status=nope');
    assert.equal(badList.status, 400);

    const badFilter = await call('GET', `/newsletter/campaigns/${id}/recipients?filter=nope`);
    assert.equal(badFilter.status, 400);
  });
});
