/**
 * ARCHIVE feature: "View in browser" + public archive.
 *
 *   - render.js prints the web version link only when links.webVersionUrl is
 *     set (never in previews / test sends), and renderWeb() gives the body
 *     only, personalized for an anonymous reader;
 *   - archiveService slugs + publish / unpublish rules;
 *   - the public endpoints (/view, /archive, /issues) over real HTTP;
 *   - the admin endpoint from the REAL admin router (BLOCK E), re-mounted
 *     without the auth gate (adminAuthzCoverage proves the gate);
 *   - end to end: the real send worker puts a signed web version link in the
 *     email, and that link opens the recipient's own copy.
 * Real in-memory MongoDB. Only the mailer and the system settings are faked.
 */
process.env.NEWSLETTER_SECRET = process.env.NEWSLETTER_SECRET || 'test-newsletter-secret';
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', '..', 'src');

const outbox = [];
const systemState = { emailNotificationsEnabled: true, maintenanceMode: false };
const fake = (rel, exports) => {
  const p = require.resolve(path.join(SRC, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
fake('utils/emailService.js', {
  sendEmail: async (o) => {
    outbox.push(o);
    return {};
  },
  sendVerificationCodeEmail: async () => {},
  sendPasswordResetCodeEmail: async () => {},
});
fake('services/systemSettingsService.js', {
  getSettings: () => systemState,
  loadSettings: async () => systemState,
  updateSettings: async () => systemState,
  onSettingsChange: () => {},
  DEFAULTS: {},
});

const db = require('../helpers/memoryMongo');
const Campaign = require(path.join(SRC, 'models/NewsletterCampaign'));
const Send = require(path.join(SRC, 'models/NewsletterSend'));
const Sub = require(path.join(SRC, 'models/NewsletterSubscriber'));
const AdminAuditLog = require(path.join(SRC, 'models/AdminAuditLog'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const render = require(path.join(SRC, 'services/newsletter/render'));
const links = require(path.join(SRC, 'services/newsletter/links'));
const tokens = require(path.join(SRC, 'services/newsletter/tokens'));
const archiveService = require(path.join(SRC, 'services/newsletter/archiveService'));
const sender = require(path.join(SRC, 'services/newsletter/sender'));
const adminRouter = require(path.join(SRC, 'routes/adminRoutes'));
const archiveController = require(path.join(SRC, 'controllers/newsletterArchiveController'));
const AUDIT = require(path.join(SRC, 'services/adminAuditActions'));

let server;
let base;

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/public/newsletter', require(path.join(SRC, 'routes/publicNewsletterRoutes')));
  // Admin: only BLOCK E handlers, taken from the real router.
  const r = express.Router();
  require(path.join(SRC, 'middleware/validateIdParams'))(r);
  let mounted = 0;
  for (const layer of adminRouter.stack) {
    if (!layer.route) continue;
    const handles = layer.route.stack.map((s) => s.handle);
    if (handles[handles.length - 1] !== archiveController.publishCampaign) continue;
    for (const m of Object.keys(layer.route.methods)) {
      r[m](layer.route.path, handles[handles.length - 1]);
      mounted += 1;
    }
  }
  app.use(
    '/api/admin',
    (req, res, next) => {
      req.user = { userId: '507f191e810c19729de860ea', email: 'admin@x.co' };
      next();
    },
    r
  );
  return { app, mounted };
}

before(async () => {
  await db.connect();
  await Promise.all([Campaign.init(), Send.init(), Sub.init()]);
  const { app, mounted } = buildApp();
  assert.equal(mounted, 1, 'BLOCK E route is mounted from the real admin router');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await db.disconnect();
});
beforeEach(async () => {
  await db.clear();
  settingsService._resetCache();
  outbox.length = 0;
  systemState.emailNotificationsEnabled = true;
});

const get = async (p) => {
  const res = await fetch(`${base}${p}`);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
};
const post = async (p, body) => {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

let seq = 0;
async function sentCampaign(over = {}) {
  seq += 1;
  const done = over.completedAt || new Date(Date.UTC(2026, 10, 1 + seq));
  return Campaign.create({
    subject: 'Hello {{first_name|reader}}',
    preheader: 'News for {{name|everyone}}',
    content: 'Hi {{name|there}},\n\nRead [the post](https://example.com/post).',
    status: 'sent',
    kind: 'campaign',
    startedAt: done,
    completedAt: done,
    ...over,
  });
}

async function subscriber(over = {}) {
  seq += 1;
  return Sub.create({
    email: `p${seq}@example.com`,
    name: 'Sam Lee',
    status: 'subscribed',
    unsubToken: tokens.randomToken(),
    ...over,
  });
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ─── render ─────────────────────────────────────────────────────────────────

describe('render: View in browser', () => {
  const input = (linksIn) => ({
    subject: 'S',
    content: 'Read [this](https://example.com/a)',
    settings: { name: 'N', postalAddress: '1 Main St' },
    subscriber: { name: 'Sam', email: 's@x.co' },
    links: linksIn,
    tracking: { openPixelUrl: null, rewriteLink: (u) => `https://t.example/?u=${encodeURIComponent(u)}` },
  });

  it('prints the link at the top of the html and in the text part when set', () => {
    const url = 'https://app.test/newsletter/view/507f191e810c19729de860ea?s=abc';
    const r = render.renderEmail(input({ unsubscribeUrl: 'https://app.test/u', webVersionUrl: url }));
    const at = r.html.indexOf('View in browser');
    assert.ok(at > 0);
    assert.ok(at < r.html.indexOf('class="sr-card"'), 'above the card');
    assert.ok(r.html.includes(`href="${url}"`), 'not click-tracked');
    assert.ok(r.text.includes(url));
    assert.ok(r.text.indexOf(url) < r.text.indexOf('Read this'), 'first in the text part');
    // The body link is still rewritten.
    assert.match(r.html, /href="https:\/\/t\.example\/\?u=https%3A%2F%2Fexample\.com%2Fa"/);
  });

  it('is absent without a webVersionUrl (preview, test send) and for unsafe URLs', () => {
    for (const l of [{ unsubscribeUrl: '#' }, { unsubscribeUrl: '#', webVersionUrl: 'javascript:alert(1)' }, undefined]) {
      const r = render.renderEmail(input(l));
      assert.ok(!r.html.includes('View in browser'));
      assert.ok(!r.text.includes('View in browser'));
    }
  });

  it('renderWeb: body only, anonymous fallbacks, escaped, no shell or tracking', () => {
    const r = render.renderWeb({
      subject: 'Hello {{first_name|reader}}',
      preheader: 'For {{name|everyone}}',
      content: 'Hi {{name|there}} <script>x</script>\n\n[ok](https://ok.example) [bad](javascript:alert(1))',
      settings: { accentColor: '#112233' },
    });
    assert.equal(r.subject, 'Hello reader');
    assert.equal(r.preheader, 'For everyone');
    assert.match(r.bodyHtml, /Hi there &lt;script&gt;x&lt;\/script&gt;/);
    assert.match(r.bodyHtml, /href="https:\/\/ok\.example"/);
    assert.ok(!r.bodyHtml.includes('javascript:'));
    assert.ok(!/<html|<body|sr-card|Unsubscribe|<img[^>]+width="1"/i.test(r.bodyHtml));
    assert.match(r.bodyHtml, /#112233/);
  });

  it('renderWeb: a hostile subscriber name stays text', () => {
    const r = render.renderWeb({ subject: 'S', content: 'Hi {{name}}', subscriber: { name: '[x](https://evil.example)' } });
    assert.ok(!r.bodyHtml.includes('href="https://evil.example"'));
  });
});

// ─── slugs ──────────────────────────────────────────────────────────────────

describe('archiveService.slugify / cleanCustomSlug', () => {
  it('slugifies subjects', () => {
    assert.equal(archiveService.slugify('Hello, World!'), 'hello-world');
    assert.equal(archiveService.slugify('  Café crème & SEO  '), 'cafe-creme-and-seo');
    assert.equal(archiveService.slugify("What's new in AI search?"), 'whats-new-in-ai-search');
    assert.equal(archiveService.slugify('🚀🚀'), '');
    const long = archiveService.slugify('word '.repeat(40));
    assert.ok(long.length <= 80 && !long.endsWith('-'));
  });

  it('validates custom slugs', () => {
    assert.equal(archiveService.cleanCustomSlug(' My-Issue-1 '), 'my-issue-1');
    for (const bad of ['-a', 'a-', 'a--b', 'a b', 'a/b', '', 'x'.repeat(81), 5]) {
      assert.throws(() => archiveService.cleanCustomSlug(bad), (e) => e.status === 400 && e.code === 'invalid_slug');
    }
  });
});

// ─── admin: publish ─────────────────────────────────────────────────────────

describe('POST /api/admin/newsletter/campaigns/:id/archive', () => {
  it('publishes a sent campaign with a slug from the anonymous subject, audited', async () => {
    const c = await sentCampaign();
    const r = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.campaign.id, String(c._id));
    assert.equal(r.body.campaign.archive.published, true);
    assert.equal(r.body.campaign.archive.slug, 'hello-reader');
    assert.ok(r.body.campaign.archive.publishedAt);
    const log = await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_ARCHIVE_PUBLISH }).lean());
    assert.ok(log);
    assert.equal(log.targetType, 'newsletter');
    assert.equal(log.targetId, String(c._id));
    assert.deepEqual(log.meta, { published: true, slug: 'hello-reader' });
  });

  it('suffixes a taken slug: -2, -3', async () => {
    const a = await sentCampaign();
    const b = await sentCampaign();
    const d = await sentCampaign();
    const slugs = [];
    for (const c of [a, b, d]) {
      const r = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: true });
      slugs.push(r.body.campaign.archive.slug);
    }
    assert.deepEqual(slugs, ['hello-reader', 'hello-reader-2', 'hello-reader-3']);
  });

  it('falls back to issue-<date> when the subject has no letters', async () => {
    const c = await sentCampaign({ subject: '🚀', completedAt: new Date('2026-11-05T10:00:00Z') });
    const r = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: true });
    assert.equal(r.body.campaign.archive.slug, 'issue-2026-11-05');
  });

  it('409 not_publishable for drafts, sending and automation steps', async () => {
    const draft = await Campaign.create({ subject: 'D', status: 'draft' });
    const sending = await Campaign.create({ subject: 'S', status: 'sending' });
    const auto = await sentCampaign({ kind: 'automation' });
    for (const c of [draft, sending, auto]) {
      const r = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: true });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'not_publishable');
    }
    const after = await Campaign.findById(draft._id).lean();
    assert.equal(after.archive.published, false);
  });

  it('custom slug: validated, 409 slug_taken when another issue has it', async () => {
    const a = await sentCampaign();
    const b = await sentCampaign();
    let r = await post(`/api/admin/newsletter/campaigns/${a._id}/archive`, { published: true, slug: 'Best-Of-2026' });
    assert.equal(r.status, 200);
    assert.equal(r.body.campaign.archive.slug, 'best-of-2026');
    r = await post(`/api/admin/newsletter/campaigns/${b._id}/archive`, { published: true, slug: 'best-of-2026' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'slug_taken');
    r = await post(`/api/admin/newsletter/campaigns/${b._id}/archive`, { published: true, slug: 'bad slug!' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_slug');
    // Re-saving its own slug is fine.
    r = await post(`/api/admin/newsletter/campaigns/${a._id}/archive`, { published: true, slug: 'best-of-2026' });
    assert.equal(r.status, 200);
  });

  it('unpublish keeps the slug; republish restores the same URL', async () => {
    const c = await sentCampaign();
    const first = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: true });
    const off = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.campaign.archive.published, false);
    assert.equal(off.body.campaign.archive.slug, first.body.campaign.archive.slug);
    const on = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: true });
    assert.equal(on.body.campaign.archive.slug, first.body.campaign.archive.slug);
  });

  it('400 without a boolean, 404 for an unknown id', async () => {
    const c = await sentCampaign();
    let r = await post(`/api/admin/newsletter/campaigns/${c._id}/archive`, { published: 'yes' });
    assert.equal(r.status, 400);
    r = await post('/api/admin/newsletter/campaigns/507f191e810c19729de860ea/archive', { published: true });
    assert.equal(r.status, 404);
  });
});

// ─── public: archive + issue ────────────────────────────────────────────────

describe('GET /archive and /issues/:slug', () => {
  async function publishAll(...cs) {
    for (const c of cs) await archiveService.setPublished(String(c._id), { published: true });
  }

  it('lists published sent campaigns only, newest first, anonymous subject, cacheable', async () => {
    const older = await sentCampaign({ subject: 'Older {{name|issue}}', completedAt: new Date('2026-10-01T00:00:00Z') });
    const newer = await sentCampaign({ subject: 'Newer', completedAt: new Date('2026-11-01T00:00:00Z') });
    const hidden = await sentCampaign({ subject: 'Hidden' });
    await publishAll(older, newer, hidden);
    await archiveService.setPublished(String(hidden._id), { published: false });
    await sentCampaign({ subject: 'Never published' });
    await Campaign.create({ subject: 'Draft', status: 'draft' });

    const r = await get('/api/public/newsletter/archive');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /public, max-age=300/);
    assert.deepEqual(
      r.body.issues.map((i) => i.subject),
      ['Newer', 'Older issue']
    );
    assert.deepEqual(Object.keys(r.body.issues[0]).sort(), ['date', 'preheader', 'slug', 'subject']);
    assert.equal(r.body.issues[1].preheader, 'News for everyone');
    assert.equal(r.body.issues[0].date, '2026-11-01T00:00:00.000Z');
    assert.deepEqual(r.body.pagination, { page: 1, limit: 12, total: 2, pages: 1 });
  });

  it('paginates', async () => {
    const cs = [];
    for (let i = 0; i < 3; i += 1) cs.push(await sentCampaign({ subject: `Issue ${i}` }));
    await publishAll(...cs);
    const r = await get('/api/public/newsletter/archive?page=2&limit=2');
    assert.equal(r.body.issues.length, 1);
    assert.equal(r.body.issues[0].subject, 'Issue 0');
    assert.deepEqual(r.body.pagination, { page: 2, limit: 2, total: 3, pages: 2 });
  });

  it('one issue: body, metadata, prev (older) and next (newer)', async () => {
    const a = await sentCampaign({ subject: 'A', completedAt: new Date('2026-09-01T00:00:00Z') });
    const b = await sentCampaign({ subject: 'B', completedAt: new Date('2026-10-01T00:00:00Z') });
    const c = await sentCampaign({ subject: 'C', completedAt: new Date('2026-11-01T00:00:00Z') });
    await publishAll(a, b, c);
    const r = await get('/api/public/newsletter/issues/b');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /public, max-age=300/);
    assert.equal(r.body.slug, 'b');
    assert.equal(r.body.subject, 'B');
    assert.equal(r.body.preheader, 'News for everyone');
    assert.equal(r.body.date, '2026-10-01T00:00:00.000Z');
    assert.equal(r.body.newsletterName, 'The SupaRank Newsletter');
    assert.match(r.body.bodyHtml, /Hi there,/);
    assert.match(r.body.bodyHtml, /href="https:\/\/example\.com\/post"/);
    assert.ok(!r.body.bodyHtml.includes('/api/public-newsletter/c/'), 'no click tracking');
    assert.deepEqual(r.body.prev, { slug: 'a', subject: 'A' });
    assert.deepEqual(r.body.next, { slug: 'c', subject: 'C' });
    const first = await get('/api/public/newsletter/issues/a');
    assert.equal(first.body.prev, null);
    assert.deepEqual(first.body.next, { slug: 'b', subject: 'B' });
  });

  it('404 for unknown, unpublished, malformed slugs and for automation steps', async () => {
    const c = await sentCampaign({ subject: 'Gone' });
    await archiveService.setPublished(String(c._id), { published: true });
    await archiveService.setPublished(String(c._id), { published: false });
    // A welcome-series step can never show up, even if flagged in the DB.
    await sentCampaign({ subject: 'Step', kind: 'automation', archive: { published: true, slug: 'step', publishedAt: new Date() } });
    for (const slug of ['gone', 'nope', 'step', 'UPPER', '..%2F..', 'a'.repeat(81)]) {
      const r = await get(`/api/public/newsletter/issues/${slug}`);
      assert.equal(r.status, 404, slug);
    }
    const list = await get('/api/public/newsletter/archive');
    assert.deepEqual(list.body.issues, []);
  });

  it('archive off: list and issues are 404', async () => {
    const c = await sentCampaign({ subject: 'Live' });
    await archiveService.setPublished(String(c._id), { published: true });
    await settingsService.updateSettings({ archive: { enabled: false } }, { by: 'a@x.co' });
    assert.equal((await get('/api/public/newsletter/archive')).status, 404);
    assert.equal((await get('/api/public/newsletter/issues/live')).status, 404);
  });
});

// ─── public: web version ────────────────────────────────────────────────────

describe('GET /view/:sendId', () => {
  async function seed(campaignOver = {}) {
    const sub = await subscriber();
    const camp = await sentCampaign(campaignOver);
    const send = await Send.create({
      campaignId: camp._id,
      subscriberId: sub._id,
      email: sub.email,
      status: 'sent',
      sentAt: new Date('2026-11-20T09:00:00Z'),
    });
    return { sub, camp, send, sig: tokens.sign('v', String(send._id)) };
  }

  it("returns that recipient's email: personalized, untracked, their unsubscribe link, private", async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St' }, { by: 'a@x.co' });
    const { sub, send, sig } = await seed();
    const r = await get(`/api/public/newsletter/view/${send._id}?s=${sig}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.equal(r.body.subject, 'Hello Sam');
    assert.equal(r.body.sentAt, '2026-11-20T09:00:00.000Z');
    assert.equal(r.body.newsletterName, 'The SupaRank Newsletter');
    assert.equal(r.body.issueUrl, null);
    assert.match(r.body.html, />Hi Sam Lee,<\/p>/);
    assert.ok(r.body.html.includes('href="https://example.com/post"'), 'links not rewritten');
    assert.ok(!r.body.html.includes('/api/public-newsletter/o/'), 'no open pixel');
    assert.ok(!r.body.html.includes('/api/public-newsletter/c/'), 'no click redirect');
    assert.ok(!r.body.html.includes('View in browser'), 'no link to itself');
    assert.ok(r.body.html.includes(links.unsubscribePageUrl(sub.unsubToken, String(send._id)).replace(/&/g, '&amp;')));
    // Viewing is not an open.
    const row = await Send.findById(send._id).lean();
    assert.equal(row.openCount, 0);
  });

  it('issueUrl when the issue is on the public archive', async () => {
    const { camp, send, sig } = await seed();
    await archiveService.setPublished(String(camp._id), { published: true });
    const r = await get(`/api/public/newsletter/view/${send._id}?s=${sig}`);
    assert.equal(r.body.issueUrl, 'https://app.test/newsletter/issues/hello-reader');
  });

  it('404 on any mismatch, with nothing leaked', async () => {
    const { send, sig } = await seed();
    const other = await seed();
    const cases = [
      `/view/${send._id}`,
      `/view/${send._id}?s=`,
      `/view/${send._id}?s=${'0'.repeat(32)}`,
      `/view/${send._id}?s=${other.sig}`,
      `/view/${send._id}?s=${sig.toUpperCase()}`,
      `/view/not-an-id?s=${sig}`,
      `/view/507f191e810c19729de860ea?s=${tokens.sign('v', '507f191e810c19729de860ea')}`,
      `/view/${send._id}?s=${tokens.sign('o', String(send._id))}`,
    ];
    for (const p of cases) {
      const r = await get(`/api/public/newsletter${p}`);
      assert.equal(r.status, 404, p);
      assert.deepEqual(r.body, { error: 'Not found' });
      assert.equal(r.headers.get('cache-control'), 'private, no-store');
    }
  });

  it('works while the archive is off (it belongs to the recipient)', async () => {
    const { send, sig } = await seed();
    await settingsService.updateSettings({ archive: { enabled: false } }, { by: 'a@x.co' });
    const r = await get(`/api/public/newsletter/view/${send._id}?s=${sig}`);
    assert.equal(r.status, 200);
  });
});

// ─── end to end: worker -> email -> web version ─────────────────────────────

describe('send worker puts a working web version link in every campaign email', () => {
  it('the link in the sent email opens that recipient copy', async () => {
    await settingsService.updateSettings({ postalAddress: '1 Main St', sendRatePerMinute: 100 }, { by: 'a@x.co' });
    const sub = await subscriber({ name: 'Robin Park' });
    const camp = await Campaign.create({
      subject: 'Hi {{first_name}}',
      content: 'Body for {{name}}',
      status: 'sending',
      startedAt: new Date(),
    });
    await sender.tick();
    assert.equal(outbox.length, 1);
    const mail = outbox[0];
    const m = /href="(https:\/\/app\.test\/newsletter\/view\/([a-f0-9]{24})\?s=([a-f0-9]{32}))"/.exec(mail.html);
    assert.ok(m, 'html has the web version link');
    assert.ok(mail.text.includes(m[1]), 'text part has it too');
    const row = await Send.findOne({ campaignId: camp._id, subscriberId: sub._id }).lean();
    assert.equal(m[2], String(row._id));
    const r = await get(`/api/public/newsletter/view/${m[2]}?s=${m[3]}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.subject, 'Hi Robin');
    assert.match(r.body.html, /Body for Robin Park/);
  });
});
