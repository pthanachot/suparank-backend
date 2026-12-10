/**
 * Public newsletter HTTP API (routes/publicNewsletterRoutes.js) end to end:
 * a tiny express app with the same body parsers as index.js, a real
 * in-memory MongoDB, and fakes for the mailer, the system settings and the
 * per-IP rate limiter.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.NEWSLETTER_SECRET = process.env.NEWSLETTER_SECRET || 'test-newsletter-secret';
process.env.APP_URL = 'https://app.test';

const SRC = path.join(__dirname, '../../src');
const sent = [];
const systemSettings = { emailNotificationsEnabled: true };
const rate = { allowed: true, throws: false, calls: [] };
const fake = (rel, exports) => {
  const p = require.resolve(path.join(SRC, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
fake('utils/emailService.js', { sendEmail: async (o) => { sent.push(o); return {}; } });
fake('services/systemSettingsService.js', { getSettings: () => systemSettings });
fake('services/publicToolsService.js', {
  consumeRateLimit: async (ip, id, max) => {
    rate.calls.push({ ip, id, max });
    if (rate.throws) throw new Error('MongoNetworkError');
    return { allowed: rate.allowed, remaining: 0 };
  },
});

const express = require('express');
const db = require('../helpers/memoryMongo');
const svc = require(path.join(SRC, 'services/newsletter/subscriberService.js'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService.js'));
const links = require(path.join(SRC, 'services/newsletter/links.js'));
const { webhookKey, randomToken } = require(path.join(SRC, 'services/newsletter/tokens.js'));
const Sub = require(path.join(SRC, 'models/NewsletterSubscriber.js'));
const Send = require(path.join(SRC, 'models/NewsletterSend.js'));
const Campaign = require(path.join(SRC, 'models/NewsletterCampaign.js'));
const Click = require(path.join(SRC, 'models/NewsletterLinkClick.js'));

let server;
let base;

before(async () => {
  await db.connect();
  await Promise.all([Sub.init(), Send.init()]);
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));
  app.use('/api/public/newsletter', require(path.join(SRC, 'routes/publicNewsletterRoutes.js')));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/public/newsletter`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await db.disconnect();
});
beforeEach(async () => {
  await db.clear();
  settingsService._resetCache();
  sent.length = 0;
  rate.allowed = true;
  rate.throws = false;
  rate.calls.length = 0;
});

const postJson = (p, body) =>
  fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
const json = async (res) => ({ status: res.status, body: await res.json() });

/** Opens and clicks are recorded after the response: poll for the row. */
async function waitFor(fn) {
  for (let i = 0; i < 80; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}
const settle = () => new Promise((r) => setTimeout(r, 200));

async function seedSend(status = 'subscribed') {
  const sub = await Sub.create({ email: `${status}-${Date.now()}@x.co`, status, unsubToken: randomToken() });
  const camp = await Campaign.create({ subject: 'S' });
  const send = await Send.create({ campaignId: camp._id, subscriberId: sub._id, email: sub.email, status: 'sent' });
  return { sub, camp, send };
}

describe('GET /info', () => {
  it('returns the public identity with a cache header', async () => {
    const res = await fetch(`${base}/info`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /max-age=300/);
    // promo (growth feature: pop-up and inline block config) is covered in growth.test.js.
    const { promo, ...identity } = await res.json();
    assert.deepEqual(identity, {
      name: 'The SupaRank Newsletter',
      description: 'Practical SEO and AI search tips from the SupaRank team. Unsubscribe anytime.',
      doubleOptIn: true,
    });
    assert.ok(promo && typeof promo === 'object' && !Array.isArray(promo));
  });
});

describe('POST /subscribe', () => {
  it('signs up, generic 200, consent text from source', async () => {
    const r = await json(await postJson('/subscribe', { email: 'A@x.co', name: 'Ann', source: 'footer' }));
    assert.deepEqual(r, { status: 200, body: { ok: true, doubleOptIn: true } });
    await svc._flushBackground();
    const s = await Sub.findOne({ email: 'a@x.co' }).lean();
    assert.equal(s.status, 'pending');
    assert.equal(s.sourceDetail, 'footer');
    assert.equal(s.source, 'site');
    assert.equal(s.consent.text, 'Subscribed via footer');
    assert.equal(sent.length, 1);
    assert.deepEqual(rate.calls[0].id, 'newsletter-subscribe');
    assert.equal(rate.calls[0].max, 10);
  });

  it('default consent text', async () => {
    await postJson('/subscribe', { email: 'b@x.co' });
    assert.equal((await Sub.findOne({ email: 'b@x.co' })).consent.text, 'Subscribed via site form');
  });

  it('no enumeration: identical answers for new, pending, subscribed, unsubscribed, bounced', async () => {
    await Sub.create({ email: 's@x.co', status: 'subscribed', unsubToken: randomToken() });
    await Sub.create({ email: 'b@x.co', status: 'bounced', unsubToken: randomToken() });
    await Sub.create({ email: 'u@x.co', status: 'unsubscribed', unsubToken: randomToken() });
    await Sub.create({ email: 'p@x.co', status: 'pending', unsubToken: randomToken(), confirmSentAt: new Date() });
    const bodies = [];
    for (const email of ['new@x.co', 's@x.co', 'b@x.co', 'u@x.co', 'p@x.co']) {
      const res = await postJson('/subscribe', { email });
      bodies.push([res.status, await res.text()]);
    }
    for (const b of bodies) assert.deepEqual(b, bodies[0]);
  });

  it('honeypot -> 400 invalid request, nothing stored, no rate limit consumed', async () => {
    const r = await json(await postJson('/subscribe', { email: 'h@x.co', _hp: 'http://spam' }));
    assert.deepEqual(r, { status: 400, body: { error: 'invalid request' } });
    assert.equal(await Sub.countDocuments(), 0);
    assert.equal(rate.calls.length, 0);
  });

  it('invalid email -> 400 before the rate limiter', async () => {
    for (const email of ['', 'nope', 'a@b', { $ne: null }, ['a@b.co'], 'a@b.co,c@d.co']) {
      const r = await json(await postJson('/subscribe', { email }));
      assert.deepEqual(r, { status: 400, body: { error: 'Enter a valid email address' } });
    }
    assert.equal(rate.calls.length, 0);
  });

  it('name over 120 chars -> 400', async () => {
    const r = await json(await postJson('/subscribe', { email: 'n@x.co', name: 'x'.repeat(121) }));
    assert.equal(r.status, 400);
  });

  it('rate limited -> 429', async () => {
    rate.allowed = false;
    const r = await json(await postJson('/subscribe', { email: 'r@x.co' }));
    assert.equal(r.status, 429);
    assert.equal(await Sub.countDocuments(), 0);
  });

  it('rate limiter DB failure fails open', async () => {
    rate.throws = true;
    const r = await json(await postJson('/subscribe', { email: 'open@x.co' }));
    assert.equal(r.status, 200);
    assert.equal(await Sub.countDocuments({ email: 'open@x.co' }), 1);
  });

  it('mailer failure still answers 200', async () => {
    const real = sent.push;
    sent.push = () => {
      throw new Error('SMTP down');
    };
    try {
      const r = await json(await postJson('/subscribe', { email: 'mf@x.co' }));
      assert.equal(r.status, 200);
      await svc._flushBackground();
    } finally {
      sent.push = real;
    }
  });
});

describe('POST /confirm', () => {
  it('confirmed / already / invalid / expired, all 200 with the newsletter name', async () => {
    await postJson('/subscribe', { email: 'c@x.co' });
    await svc._flushBackground();
    const token = /confirm\?t=([a-f0-9]{64})/.exec(sent[0].html)[1];
    assert.deepEqual(await json(await postJson('/confirm', { token })), { status: 200, body: { status: 'confirmed', newsletterName: 'The SupaRank Newsletter' } });
    assert.equal((await json(await postJson('/confirm', { token }))).body.status, 'already');
    assert.equal((await json(await postJson('/confirm', { token: randomToken() }))).body.status, 'invalid');
    await Sub.create({ email: 'e@x.co', status: 'pending', unsubToken: randomToken(), confirmToken: 'f'.repeat(64), confirmSentAt: new Date(Date.now() - 8 * 86400000) });
    assert.equal((await json(await postJson('/confirm', { token: 'f'.repeat(64) }))).body.status, 'expired');
  });

  it('malformed body -> 400', async () => {
    assert.equal((await postJson('/confirm', {})).status, 400);
    assert.equal((await postJson('/confirm', { token: { $gt: '' } })).status, 400);
  });
});

describe('unsubscribe', () => {
  it('GET /unsubscribe/info: masked email + status; 404 invalid', async () => {
    const { sub } = await seedSend();
    const r = await json(await fetch(`${base}/unsubscribe/info?t=${sub.unsubToken}`));
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'subscribed');
    assert.match(r.body.email, /^s\*\*\*@x\*\*\*\.co$/);
    assert.equal(r.body.newsletterName, 'The SupaRank Newsletter');
    assert.deepEqual(await json(await fetch(`${base}/unsubscribe/info?t=nope`)), { status: 404, body: { status: 'invalid' } });
    assert.equal((await fetch(`${base}/unsubscribe/info`)).status, 404);
  });

  it('our page: JSON token + reason + sendId', async () => {
    const { sub, send, camp } = await seedSend();
    const r = await json(await postJson('/unsubscribe', { token: sub.unsubToken, reason: 'Too often', sendId: String(send._id) }));
    assert.deepEqual(r, { status: 200, body: { status: 'unsubscribed' } });
    const s = await Sub.findById(sub._id);
    assert.equal(s.status, 'unsubscribed');
    assert.equal(s.unsubscribeReason, 'Too often');
    assert.equal(String(s.unsubscribeCampaignId), String(camp._id));
    assert.ok((await Send.findById(send._id)).unsubscribedAt);
    // idempotent
    assert.equal((await postJson('/unsubscribe', { token: sub.unsubToken })).status, 200);
  });

  it('RFC 8058 one-click: form body, token + send id in the query (exact List-Unsubscribe URL)', async () => {
    const { sub, send } = await seedSend();
    const header = links.listUnsubscribeHeaders(sub.unsubToken, String(send._id))['List-Unsubscribe'];
    const url = new URL(header.slice(1, -1));
    assert.equal(url.pathname, '/api/public-newsletter/unsubscribe');
    const res = await fetch(`${base}/unsubscribe${url.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    assert.equal((await Sub.findById(sub._id)).status, 'unsubscribed');
    assert.ok((await Send.findById(send._id)).unsubscribedAt);
  });

  it('GET on the List-Unsubscribe URL: 302 to our page, never unsubscribes', async () => {
    const { sub, send } = await seedSend();
    const header = links.listUnsubscribeHeaders(sub.unsubToken, String(send._id))['List-Unsubscribe'];
    const url = new URL(header.slice(1, -1));
    const res = await fetch(`${base}/unsubscribe${url.search}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), links.unsubscribePageUrl(sub.unsubToken, String(send._id)));
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    assert.equal((await Sub.findById(sub._id)).status, 'subscribed', 'a GET never unsubscribes');
    // Malformed token / send id: still the page (it says "not valid"), nothing echoed.
    for (const q of ['?t=nope&s=x', '?t=%3Cscript%3E', '', `?t=${sub.unsubToken}&s=not-an-id`]) {
      const r = await fetch(`${base}/unsubscribe${q}`, { redirect: 'manual' });
      assert.equal(r.status, 302, q);
      const loc = r.headers.get('location');
      assert.ok(loc.startsWith('https://app.test/newsletter/unsubscribe?t='), q);
      assert.ok(!/script|nope|not-an-id/.test(loc), q);
    }
  });

  it('invalid token -> 404 invalid', async () => {
    assert.deepEqual(await json(await postJson('/unsubscribe', { token: randomToken() })), { status: 404, body: { status: 'invalid' } });
    assert.equal((await postJson('/unsubscribe', {})).status, 404);
  });

  it('POST /resubscribe: only from unsubscribed', async () => {
    const { sub } = await seedSend();
    assert.equal((await postJson('/resubscribe', { token: sub.unsubToken })).status, 409);
    await postJson('/unsubscribe', { token: sub.unsubToken });
    assert.deepEqual(await json(await postJson('/resubscribe', { token: sub.unsubToken })), { status: 200, body: { status: 'subscribed' } });
    assert.equal((await postJson('/resubscribe', { token: 'x' })).status, 404);
    const b = await seedSend('bounced');
    const r = await json(await postJson('/resubscribe', { token: b.sub.unsubToken }));
    assert.equal(r.status, 409);
    assert.equal(r.body.status, 'bounced');
  });
});

describe('open pixel', () => {
  const gifOk = async (res) => {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/gif');
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.length, 43);
    assert.equal(buf.slice(0, 6).toString(), 'GIF89a');
  };

  it('valid signature records the open (exact URL from links.openPixelUrl)', async () => {
    const { send } = await seedSend();
    const url = new URL(links.openPixelUrl(String(send._id)));
    const res = await fetch(`${base}${url.pathname.replace('/api/public-newsletter', '')}`);
    await gifOk(res);
    const s = await waitFor(async () => (await Send.findOne({ _id: send._id, openedAt: { $ne: null } })));
    assert.ok(s, 'open recorded');
    assert.equal(s.openCount, 1);
    assert.ok(s.openedAt);
  });

  it('bad signature, bad id, unknown id: still the gif, nothing recorded', async () => {
    const { send } = await seedSend();
    await gifOk(await fetch(`${base}/o/${send._id}/${'0'.repeat(32)}.gif`));
    await gifOk(await fetch(`${base}/o/not-an-id/abc.gif`));
    const unknown = '507f1f77bcf86cd799439011';
    const url = new URL(links.openPixelUrl(unknown));
    await gifOk(await fetch(`${base}${url.pathname.replace('/api/public-newsletter', '')}`));
    await settle();
    assert.equal((await Send.findById(send._id)).openCount, 0);
  });
});

describe('click redirect', () => {
  const pathOf = (u) => {
    const url = new URL(u);
    return `${url.pathname.replace('/api/public-newsletter', '')}${url.search}`;
  };

  it('valid signature: 302 to the target and records the click', async () => {
    const { send } = await seedSend();
    const target = 'https://example.com/post?a=1&b=two%20words&c=%C3%A9#frag';
    const res = await fetch(`${base}${pathOf(links.clickUrl(String(send._id), target))}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), target);
    assert.ok(await waitFor(() => Click.countDocuments({ sendId: send._id, url: target })));
    const s = await Send.findById(send._id);
    assert.equal(s.clickCount, 1);
  });

  it('tampered target, missing sig, non-http target: 302 to the landing page (no open redirect)', async () => {
    const { send } = await seedSend();
    const id = String(send._id);
    const good = new URL(links.clickUrl(id, 'https://example.com/'));
    const sig = good.searchParams.get('s');
    const cases = [
      `/c/${id}?u=${encodeURIComponent('https://evil.example/')}&s=${sig}`,
      `/c/${id}?u=${encodeURIComponent('https://example.com/')}`,
      `/c/${id}?u=${encodeURIComponent('javascript:alert(1)')}&s=${sig}`,
      `/c/${id}?u=${encodeURIComponent('https://example.com/')}&u=x&s=${sig}`,
      `/c/not-an-id?u=${encodeURIComponent('https://example.com/')}&s=${sig}`,
    ];
    for (const c of cases) {
      const res = await fetch(`${base}${c}`, { redirect: 'manual' });
      assert.equal(res.status, 302, c);
      assert.equal(res.headers.get('location'), 'https://app.test/newsletter', c);
    }
    // A signed javascript: URL is still refused.
    const signedJs = links.clickUrl(id, 'javascript:alert(1)');
    const res = await fetch(`${base}${pathOf(signedJs)}`, { redirect: 'manual' });
    assert.equal(res.headers.get('location'), 'https://app.test/newsletter');
    await settle();
    assert.equal((await Send.findById(send._id)).clickCount, 0);
  });
});

describe('tracking limiter (per IP, pixel + click)', () => {
  let lserver;
  let lbase;
  before(async () => {
    // Same controller behind the same limiter factory, with a tiny ceiling.
    const { buildNewsletterTrackingLimiter } = require(path.join(SRC, 'middleware/apiRateLimit.js'));
    const c = require(path.join(SRC, 'controllers/newsletterPublicController.js'));
    const limiter = buildNewsletterTrackingLimiter({ max: 2 });
    const app = express();
    app.get('/o/:sendId/:sig.gif', limiter, c.openPixel);
    app.get('/c/:sendId', limiter, c.click);
    await new Promise((resolve) => {
      lserver = app.listen(0, resolve);
    });
    lbase = `http://127.0.0.1:${lserver.address().port}`;
  });
  after(async () => {
    await new Promise((r) => lserver.close(r));
  });

  it('over the limit: still the gif and still the redirect, but nothing recorded', async () => {
    const { send } = await seedSend();
    const id = String(send._id);
    const pixel = new URL(links.openPixelUrl(id)).pathname.replace('/api/public-newsletter', '');
    const target = 'https://example.com/x';
    const click = new URL(links.clickUrl(id, target));
    const clickPath = `${click.pathname.replace('/api/public-newsletter', '')}${click.search}`;
    // 2 allowed hits (one open, one click), then over the limit.
    assert.equal((await fetch(`${lbase}${pixel}`)).status, 200);
    assert.equal((await fetch(`${lbase}${clickPath}`, { redirect: 'manual' })).status, 302);
    await waitFor(async () => (await Send.findById(send._id)).clickCount === 1 && (await Send.findById(send._id)).openCount >= 1);
    for (let i = 0; i < 3; i++) {
      const p = await fetch(`${lbase}${pixel}`);
      assert.equal(p.status, 200);
      assert.equal(p.headers.get('content-type'), 'image/gif');
      assert.equal(Buffer.from(await p.arrayBuffer()).length, 43);
      const r = await fetch(`${lbase}${clickPath}`, { redirect: 'manual' });
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), target);
    }
    await settle();
    const s = await Send.findById(send._id);
    assert.equal(s.openCount, 1, 'opens over the limit not recorded');
    assert.equal(s.clickCount, 1, 'clicks over the limit not recorded');
    assert.equal(await Click.countDocuments({ sendId: send._id }), 1);
  });

  it('a 32-character multi-byte signature is refused cleanly (no timingSafeEqual throw)', async () => {
    const { send } = await seedSend();
    const { verify } = require(path.join(SRC, 'services/newsletter/tokens.js'));
    assert.equal(verify('é'.repeat(32), 'o', String(send._id)), false);
    assert.equal(verify('A'.repeat(32), 'o', String(send._id)), false);
    assert.equal(verify('0'.repeat(32), 'o', String(send._id)), false);
  });
});

describe('Brevo webhook', () => {
  it('wrong key -> 404, right key -> 200 and events applied', async () => {
    const { sub } = await seedSend();
    const bad = await fetch(`${base}/webhooks/brevo/${'0'.repeat(32)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 404);
    assert.equal((await fetch(`${base}/webhooks/brevo/short`, { method: 'POST' })).status, 404);
    const url = new URL(links.brevoWebhookUrl());
    assert.ok(url.pathname.endsWith(`/webhooks/brevo/${webhookKey()}`));
    const ok = await postJson(`/webhooks/brevo/${webhookKey()}`, [{ event: 'hard_bounce', email: sub.email }]);
    assert.deepEqual(await json(ok), { status: 200, body: { ok: true } });
    assert.equal((await Sub.findById(sub._id)).status, 'bounced');
  });

  it('junk payloads still get 200', async () => {
    for (const body of ['{}', '[1,2,3]', '[null,"x"]', '{"event":{"$ne":1}}', '{"event":"hard_bounce","email":["a@b.co"]}']) {
      const res = await fetch(`${base}/webhooks/brevo/${webhookKey()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.equal(res.status, 200, body);
    }
  });
});
