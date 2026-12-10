/**
 * Newsletter list growth (GROWTH feature): signup source analytics
 * (services/newsletter/growthService.js + GET /api/admin/newsletter/growth)
 * and the public promo config on GET /api/public/newsletter/info.
 *
 * Real in-memory MongoDB. The mailer, the system settings and the per-IP
 * rate limiter are faked through require.cache, so a signup through the real
 * public route can be followed into the stats.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.NEWSLETTER_SECRET = process.env.NEWSLETTER_SECRET || 'test-newsletter-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', '..', 'src');
const fake = (rel, exports) => {
  const p = require.resolve(path.join(SRC, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
fake('utils/emailService.js', {
  sendEmail: async () => ({}),
  sendVerificationCodeEmail: async () => {},
  sendPasswordResetCodeEmail: async () => {},
});
const systemState = { emailNotificationsEnabled: true, maintenanceMode: false };
fake('services/systemSettingsService.js', {
  getSettings: () => systemState,
  loadSettings: async () => systemState,
  updateSettings: async () => systemState,
  onSettingsChange: () => {},
  DEFAULTS: {},
});
fake('services/publicToolsService.js', { consumeRateLimit: async () => ({ allowed: true, remaining: 9 }) });

const db = require('../helpers/memoryMongo');
const Sub = require(path.join(SRC, 'models/NewsletterSubscriber.js'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService.js'));
const growthService = require(path.join(SRC, 'services/newsletter/growthService.js'));
const growthController = require(path.join(SRC, 'controllers/newsletterGrowthController.js'));
const { randomToken } = require(path.join(SRC, 'services/newsletter/tokens.js'));

const DAY = 86400000;
let server;
let base;
let seq = 0;

before(async () => {
  await db.connect();
  await Sub.init();
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/public/newsletter', require(path.join(SRC, 'routes/publicNewsletterRoutes.js')));
  // The admin handler at its real path, without the auth gate
  // (adminAuthzCoverage.test.js proves the gate; the route table is checked below).
  app.get('/api/admin/newsletter/growth', growthController.getGrowth);
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await db.disconnect();
});
beforeEach(async () => {
  await db.clear();
  settingsService._resetCache();
});

/** Raw insert so createdAt is exactly what the test says (timestamps would overwrite it). */
async function seed(rows) {
  const now = Date.now();
  const docs = rows.map((r) => {
    seq += 1;
    const createdAt = new Date(now - (r.daysAgo || 0) * DAY);
    const confirmed = r.status === 'subscribed' || r.confirmed;
    return {
      email: `p${seq}-${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: '',
      status: r.status || 'pending',
      tags: [],
      source: r.source || 'site',
      sourceDetail: r.detail ?? '',
      unsubToken: randomToken(),
      confirmToken: null,
      subscribedAt: confirmed ? createdAt : null,
      confirmedAt: confirmed ? createdAt : null,
      unsubscribedAt: r.status === 'unsubscribed' ? new Date(now) : null,
      createdAt,
      updatedAt: createdAt,
    };
  });
  if (docs.length) await Sub.collection.insertMany(docs);
}

const getJson = async (url) => {
  const res = await fetch(`${base}${url}`);
  return { status: res.status, headers: res.headers, body: await res.json() };
};

describe('growthService.parseSourceDetail', () => {
  const p = growthService.parseSourceDetail;
  it('splits "placement:/path"', () => {
    assert.deepEqual(p('popup:/features/editor'), { placement: 'popup', path: '/features/editor' });
    assert.deepEqual(p('newsletter-page:/newsletter'), { placement: 'newsletter-page', path: '/newsletter' });
    assert.deepEqual(p('inline:/pricing/'), { placement: 'inline', path: '/pricing' });
    assert.deepEqual(p('footer:/'), { placement: 'footer', path: '/' });
  });
  it('drops a query or fragment from the path', () => {
    assert.deepEqual(p('footer:/pricing?utm=x#faq'), { placement: 'footer', path: '/pricing' });
  });
  it('handles labels without a path, bare paths, empty and junk', () => {
    assert.deepEqual(p('footer'), { placement: 'footer', path: '' });
    assert.deepEqual(p('FOOTER:/x'), { placement: 'footer', path: '/x' });
    assert.deepEqual(p('/pricing'), { placement: 'unknown', path: '/pricing' });
    assert.deepEqual(p(''), { placement: 'unknown', path: '' });
    assert.deepEqual(p(null), { placement: 'unknown', path: '' });
    assert.deepEqual(p(':/x'), { placement: 'unknown', path: '/x' });
    assert.deepEqual(p('footer:not-a-path'), { placement: 'footer', path: '' });
  });
  it('maps every placement the site does not render to "other"', () => {
    // The label is free text on a public route: a spoofed head never becomes its own row.
    assert.deepEqual(p('<script>:/x'), { placement: 'other', path: '/x' });
    assert.deepEqual(p('partner-promo:/a'), { placement: 'other', path: '/a' });
    assert.deepEqual(p('p123'), { placement: 'other', path: '' });
    for (const known of growthService.KNOWN_PLACEMENTS) {
      assert.equal(p(`${known}:/x`).placement, known);
    }
    assert.equal(p('confirm-retry:/newsletter/confirm').placement, 'confirm-retry');
    assert.equal(p('archive-issue:/newsletter/issues/a').placement, 'archive-issue');
  });
});

describe('growthService.parseDays', () => {
  it('accepts 7, 30, 90 (string or number), defaults to 30', () => {
    assert.equal(growthService.parseDays('7'), 7);
    assert.equal(growthService.parseDays(90), 90);
    assert.equal(growthService.parseDays(undefined), 30);
    assert.equal(growthService.parseDays(''), 30);
  });
  it('rejects anything else with 400 invalid_days', () => {
    for (const v of ['14', '0', '-7', 'abc', '30.5', '365']) {
      assert.throws(() => growthService.parseDays(v), (e) => e.status === 400 && e.code === 'invalid_days', v);
    }
  });
});

describe('growthService.signupStats', () => {
  it('empty list: zero totals, null rate, zero-filled days, empty tables', async () => {
    const s = await growthService.signupStats({ days: 7 });
    assert.equal(s.days, 7);
    assert.deepEqual(s.totals, { signups: 0, confirmed: 0, confirmRate: null, pending: 0, unsubscribedSince: 0 });
    assert.equal(s.daily.length, 7);
    assert.ok(s.daily.every((d) => d.signups === 0 && d.confirmed === 0));
    assert.equal(s.daily[6].date, new Date().toISOString().slice(0, 10));
    assert.deepEqual(s.byPlacement, []);
    assert.deepEqual(s.byPage, []);
  });

  it('counts site signups by placement and page, with confirm rates', async () => {
    await seed([
      { detail: 'popup:/features/editor', status: 'subscribed' },
      { detail: 'popup:/features/editor', status: 'pending' },
      { detail: 'popup:/pricing', status: 'subscribed', daysAgo: 2 },
      { detail: 'footer:/pricing', status: 'unsubscribed', confirmed: true, daysAgo: 1 },
      { detail: 'footer:/pricing', status: 'pending', daysAgo: 1 },
      { detail: 'inline:/pricing', status: 'subscribed' },
      { detail: 'newsletter-page:/newsletter', status: 'bounced' },
      // Not site signups: never counted.
      { source: 'admin', detail: '', status: 'subscribed' },
      { source: 'import', detail: 'csv', status: 'subscribed' },
      // Outside a 7-day window, inside 30.
      { detail: 'popup:/features/editor', status: 'subscribed', daysAgo: 20 },
    ]);
    const s = await growthService.signupStats({ days: 7 });
    assert.deepEqual(s.totals, { signups: 7, confirmed: 4, confirmRate: 4 / 7, pending: 2, unsubscribedSince: 1 });
    assert.deepEqual(s.byPlacement, [
      { placement: 'popup', signups: 3, confirmed: 2, confirmRate: 2 / 3 },
      { placement: 'footer', signups: 2, confirmed: 1, confirmRate: 0.5 },
      { placement: 'inline', signups: 1, confirmed: 1, confirmRate: 1 },
      { placement: 'newsletter-page', signups: 1, confirmed: 0, confirmRate: 0 },
    ]);
    assert.deepEqual(s.byPage, [
      { path: '/pricing', signups: 4, confirmed: 3 },
      { path: '/features/editor', signups: 2, confirmed: 1 },
      { path: '/newsletter', signups: 1, confirmed: 0 },
    ]);
    // Daily buckets add up to the totals; today holds 4 of them.
    const sum = s.daily.reduce((a, d) => ({ signups: a.signups + d.signups, confirmed: a.confirmed + d.confirmed }), { signups: 0, confirmed: 0 });
    assert.deepEqual(sum, { signups: 7, confirmed: 4 });
    assert.deepEqual(s.daily[6], { date: new Date().toISOString().slice(0, 10), signups: 4, confirmed: 2 });

    const s30 = await growthService.signupStats({ days: 30 });
    assert.equal(s30.totals.signups, 8);
    assert.equal(s30.daily.length, 30);
    assert.equal(s30.byPlacement[0].signups, 4);
  });

  it('keeps only the top 15 pages', async () => {
    const rows = [];
    for (let i = 0; i < 20; i++) {
      for (let k = 0; k <= i; k++) rows.push({ detail: `footer:/p${i}`, status: 'pending' });
    }
    await seed(rows);
    const s = await growthService.signupStats({ days: 30 });
    assert.equal(s.byPage.length, growthService.TOP_PAGES);
    assert.equal(s.byPage[0].path, '/p19');
    assert.equal(s.byPage[0].signups, 20);
    assert.equal(s.byPage[14].path, '/p5');
    // Placement totals still include every page.
    assert.equal(s.byPlacement[0].signups, rows.length);
  });

  it('legacy labels land in "unknown" without breaking the tables', async () => {
    await seed([{ detail: '' }, { detail: '/pricing' }, { detail: 'footer' }]);
    const s = await growthService.signupStats({ days: 7 });
    assert.deepEqual(
      s.byPlacement.map((p) => [p.placement, p.signups]),
      [
        ['unknown', 2],
        ['footer', 1],
      ]
    );
    assert.deepEqual(s.byPage, [{ path: '/pricing', signups: 1, confirmed: 0 }]);
  });

  it('spoofed labels collapse into one "other" row and pages stay capped', async () => {
    const rows = [{ detail: 'footer:/pricing', status: 'subscribed' }];
    for (let i = 0; i < 60; i++) rows.push({ detail: `p${i}:/a${i}` });
    rows.push({ detail: 'Partner promo:/x' });
    await seed(rows);
    const s = await growthService.signupStats({ days: 7 });
    assert.deepEqual(
      s.byPlacement.map((p) => [p.placement, p.signups, p.confirmed]),
      [
        ['other', 61, 0],
        ['footer', 1, 1],
      ]
    );
    assert.equal(s.byPage.length, growthService.TOP_PAGES);
    assert.deepEqual(s.byPage[0], { path: '/pricing', signups: 1, confirmed: 1 });
    assert.equal(s.totals.signups, 62);
  });

  it('the Mongo split agrees with parseSourceDetail on tricky labels', async () => {
    const labels = [
      'popup:/features/editor',
      'POPUP:/features/editor/',
      '  inline:/pricing?utm=x#faq  ',
      'footer:/',
      'footer://',
      'footer:/a//',
      'footer:/a#b?c',
      'footer',
      'footer:',
      'footer:not-a-path',
      '/pricing/',
      '/',
      '',
      ':/x',
      'a:b:/c',
      'x:/' + 'y'.repeat(250),
      'newsletter-page:/newsletter',
      'confirm-retry:/newsletter/confirm',
      'archive-issue:/newsletter/issues/hello',
      'partner:/deals',
      '<script>:/x',
    ];
    await seed(labels.map((detail, i) => ({ detail, status: i % 2 ? 'subscribed' : 'pending' })));
    // Expected: aggregate the JS reference split.
    const places = new Map();
    const pages = new Map();
    labels.forEach((label, i) => {
      const { placement, path: pg } = growthService.parseSourceDetail(label);
      const c = i % 2 ? 1 : 0;
      const a = places.get(placement) || { placement, signups: 0, confirmed: 0 };
      a.signups += 1;
      a.confirmed += c;
      places.set(placement, a);
      if (pg) {
        const b = pages.get(pg) || { path: pg, signups: 0, confirmed: 0 };
        b.signups += 1;
        b.confirmed += c;
        pages.set(pg, b);
      }
    });
    const s = await growthService.signupStats({ days: 7 });
    const key = (r) => JSON.stringify(r);
    assert.deepEqual(
      s.byPlacement.map(({ placement, signups, confirmed }) => ({ placement, signups, confirmed })).map(key).sort(),
      [...places.values()].map(key).sort()
    );
    // Fewer than 15 distinct pages here, so byPage holds all of them.
    assert.ok(pages.size < growthService.TOP_PAGES);
    assert.deepEqual(s.byPage.map(key).sort(), [...pages.values()].map(key).sort());
  });
});

describe('GET /api/admin/newsletter/growth', () => {
  it('is registered in the admin router behind adminMiddleware', () => {
    const adminRouter = require(path.join(SRC, 'routes/adminRoutes'));
    const layer = adminRouter.stack.find((l) => l.route && l.route.path === '/newsletter/growth' && l.route.methods.get);
    assert.ok(layer, 'route missing');
    const handles = layer.route.stack.map((s) => s.handle);
    assert.equal(handles[handles.length - 1], growthController.getGrowth);
    assert.equal(handles[0], require(path.join(SRC, 'middleware/auth')).authenticateToken);
    assert.equal(handles[1], require(path.join(SRC, 'middleware/validateAdmin')));
  });

  it('defaults to 30 days and adds doubleOptIn; never cached', async () => {
    await seed([{ detail: 'popup:/pricing', status: 'subscribed' }]);
    const r = await getJson('/api/admin/newsletter/growth');
    assert.equal(r.status, 200);
    assert.equal(r.body.days, 30);
    assert.equal(r.body.daily.length, 30);
    assert.equal(r.body.doubleOptIn, true);
    assert.equal(r.body.totals.signups, 1);
    assert.match(r.headers.get('cache-control'), /no-store/);
  });

  it('days=7 and days=90', async () => {
    assert.equal((await getJson('/api/admin/newsletter/growth?days=7')).body.daily.length, 7);
    assert.equal((await getJson('/api/admin/newsletter/growth?days=90')).body.daily.length, 90);
  });

  it('an invalid days value -> 400 invalid_days', async () => {
    const r = await getJson('/api/admin/newsletter/growth?days=12');
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_days');
    assert.match(r.body.error, /7, 30 or 90/);
  });
});

describe('GET /api/public/newsletter/info promo', () => {
  it('returns every promo field with the defaults, cacheable for 5 minutes', async () => {
    const r = await getJson('/api/public/newsletter/info');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /public, max-age=300/);
    assert.deepEqual(r.body.promo, {
      popupEnabled: false,
      popupStyle: 'slide',
      popupDelaySeconds: 20,
      popupScrollPercent: 50,
      popupFrequencyDays: 14,
      popupPaths: ['/'],
      popupTitle: 'Get practical SEO and AI search tips',
      popupBody: 'Join the SupaRank newsletter. Unsubscribe anytime.',
      popupButton: 'Subscribe',
      inlineEnabled: true,
    });
    assert.deepEqual(Object.keys(r.body).sort(), ['description', 'doubleOptIn', 'name', 'promo']);
  });

  it('reflects saved promo settings', async () => {
    await settingsService.updateSettings(
      {
        promo: {
          popupEnabled: true,
          popupStyle: 'modal',
          popupDelaySeconds: 0,
          popupScrollPercent: 30,
          popupFrequencyDays: 7,
          popupPaths: ['/features', '/pricing'],
          popupTitle: 'Tips every week',
          popupBody: '',
          popupButton: 'Join',
          inlineEnabled: false,
        },
      },
      { by: 'admin@x.co' }
    );
    const r = await getJson('/api/public/newsletter/info');
    assert.deepEqual(r.body.promo, {
      popupEnabled: true,
      popupStyle: 'modal',
      popupDelaySeconds: 0,
      popupScrollPercent: 30,
      popupFrequencyDays: 7,
      popupPaths: ['/features', '/pricing'],
      popupTitle: 'Tips every week',
      popupBody: '',
      popupButton: 'Join',
      inlineEnabled: false,
    });
  });
});

describe('end to end: a site signup shows up in the stats', () => {
  it('the source label from each form is attributed to its placement and page', async () => {
    const post = (body) =>
      fetch(`${base}/api/public/newsletter/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await post({ email: 'a@example.com', source: 'popup:/features/editor', _hp: '' })).status, 200);
    assert.equal((await post({ email: 'b@example.com', source: 'inline:/pricing', _hp: '' })).status, 200);
    assert.equal((await post({ email: 'c@example.com', source: 'popup:/pricing', _hp: '' })).status, 200);
    // The same address again: still one signup (no double count).
    assert.equal((await post({ email: 'a@example.com', source: 'footer:/', _hp: '' })).status, 200);

    const r = await getJson('/api/admin/newsletter/growth?days=7');
    assert.equal(r.body.totals.signups, 3);
    assert.equal(r.body.totals.pending, 3);
    assert.equal(r.body.totals.confirmed, 0);
    assert.equal(r.body.totals.confirmRate, 0);
    assert.deepEqual(
      r.body.byPlacement.map((p) => [p.placement, p.signups]),
      [
        ['popup', 2],
        ['inline', 1],
      ]
    );
    assert.deepEqual(
      r.body.byPage.map((p) => [p.path, p.signups]),
      [
        ['/pricing', 2],
        ['/features/editor', 1],
      ]
    );
  });
});
