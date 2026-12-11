/**
 * Publish core primitives (pub/SPEC.md section 4): errors, the shared HTTP
 * client (providerFetch / siteFetch / classifyHttp), traffic signals,
 * credentials, OAuth state, the provider registry and the model indexes.
 * Local http servers on 127.0.0.1 and in-memory MongoDB. No network.
 *
 *   node --test tests/publishPrimitives.test.js
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const mongoose = require('mongoose');

process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
delete process.env.PUBLISH_TEST_ALLOW_LOOPBACK;
delete process.env.PUBLISH_TEST_HOST_MAP;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const errors = require('../src/services/publish/errors');
const httpc = require('../src/services/publish/http');
const signals = require('../src/services/publish/signals');
const credentials = require('../src/services/publish/credentials');
const oauthState = require('../src/services/publish/oauthState');
const registry = require('../src/services/publish/providers');
const PublishSignal = require('../src/models/PublishSignal');
const PublishJob = require('../src/models/PublishJob');
const PublishConnection = require('../src/models/PublishConnection');
const PublishRecord = require('../src/models/PublishRecord');
require('../src/models/PublishProviderStatus');

const { PublishError, CODES } = errors;
const oid = () => new mongoose.Types.ObjectId();

// ─── tiny local server ────────────────────────────────────────────────────

const routes = new Map();
let server;
let port;
const seen = [];

function route(path, handler) { routes.set(path, handler); }

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = req.url.split('?')[0];
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      const h = routes.get(path);
      if (!h) { res.statusCode = 404; res.end('{}'); return; }
      h(req, res, Buffer.concat(chunks));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  await connect();
  await Promise.all([PublishSignal.init(), PublishJob.init(), PublishConnection.init(), PublishRecord.init()]);
});

after(async () => {
  signals.__reset();
  await new Promise((r) => server.close(r));
  await disconnect();
});

beforeEach(async () => {
  routes.clear();
  seen.length = 0;
  httpc.__resetTestDeps();
  signals.__reset();
  process.env.NODE_ENV = 'test';
  delete process.env.PUBLISH_TEST_ALLOW_LOOPBACK;
  delete process.env.PUBLISH_TEST_HOST_MAP;
  await clear();
});

const base = () => `http://127.0.0.1:${port}`;

// ─── errors ───────────────────────────────────────────────────────────────

describe('errors', () => {
  test('codes, statuses and retryable defaults', () => {
    const e = new PublishError(CODES.RATE_LIMITED, undefined, { retryAfter: 12.2, provider: 'shopify' });
    assert.equal(e.status, 429);
    assert.equal(e.retryable, true);
    assert.equal(e.retryAfter, 13);
    assert.match(e.message, /^Shopify asked us to slow down\./);
    assert.equal(new PublishError(CODES.VALIDATION).retryable, false);
    assert.equal(new PublishError(CODES.VALIDATION).status, 422);
    assert.equal(new PublishError(CODES.CONTENT_LOCKED).status, 403);
    assert.equal(new PublishError(CODES.NOT_CONFIGURED).status, 503);
    assert.equal(new PublishError(CODES.UPSTREAM, 'x', { retryable: false }).retryable, false);
    for (const code of Object.values(CODES)) {
      assert.ok(errors.STATUS[code], `status for ${code}`);
      const msg = errors.userMessage(code, 'hubspot');
      assert.ok(msg && !msg.includes('—'), `copy for ${code}`);
    }
    assert.ok(errors.isPublishError(e));
    assert.ok(!errors.isPublishError(new Error('x')));
  });

  test('toHttp maps PublishError and hides unknown errors', () => {
    const r = errors.toHttp(new PublishError(CODES.RATE_LIMITED, undefined, { retryAfter: 30 }));
    assert.deepEqual(r, { status: 429, body: { error: errors.userMessage(CODES.RATE_LIMITED), code: CODES.RATE_LIMITED, retryAfter: 30 } });
    const origError = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(' '));
    try {
      const u = errors.toHttp(new Error('boom https://x.test/a?token=supersecret shpat_abcdef123456'));
      assert.equal(u.status, 500);
      assert.equal(u.body.code, 'PUBLISH_INTERNAL');
      assert.ok(!JSON.stringify(u).includes('boom'));
    } finally {
      console.error = origError;
    }
    assert.ok(!logged.join(' ').includes('supersecret'));
    assert.ok(!logged.join(' ').includes('shpat_abcdef123456'));
  });

  test('scrubSecrets keeps slugs, hides tokens', () => {
    const s = errors.scrubSecrets('slug my-very-long-article-slug-about-seo-in-2026 Bearer abc.def password=hunter2 eyJhbGciOiJIUzI1NiJ9abcdefghijklmnop123');
    assert.match(s, /my-very-long-article-slug-about-seo-in-2026/);
    assert.ok(!s.includes('abc.def'));
    assert.ok(!s.includes('hunter2'));
    assert.ok(!s.includes('eyJhbGciOiJIUzI1NiJ9'));
  });
});

// ─── providerFetch + classifyHttp ─────────────────────────────────────────

describe('providerFetch', () => {
  test('parses JSON and keeps a snippet of HTML', async () => {
    route('/json', (req, res) => { res.setHeader('content-type', 'application/json; charset=utf-8'); res.end('{"a":1}'); });
    route('/html', (req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<html><body>${'x'.repeat(5000)}</body></html>`); });
    const j = await httpc.providerFetch('webflow', `${base()}/json`);
    assert.equal(j.status, 200);
    assert.equal(j.ok, true);
    assert.deepEqual(j.json, { a: 1 });
    assert.equal(typeof j.headers.get, 'function');
    const h = await httpc.providerFetch('webflow', `${base()}/html`);
    assert.equal(h.json, null);
    assert.equal(h.text.length, 2048);
    const err = httpc.classifyHttp('webflow', h);
    assert.equal(err.code, CODES.BLOCKED);
    // A text caller (feeds) gets the whole body.
    const t = await httpc.providerFetch('webflow', `${base()}/html`, { expectJson: false });
    assert.ok(t.text.length > 5000);
    assert.equal(httpc.classifyHttp('webflow', t), null);
  });

  test('sends json and form bodies', async () => {
    route('/echo', (req, res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ct: req.headers['content-type'], body: body.toString() })); });
    const a = await httpc.providerFetch('hubspot', `${base()}/echo`, { method: 'POST', json: { x: 1 } });
    assert.equal(a.json.ct, 'application/json');
    assert.equal(a.json.body, '{"x":1}');
    const b = await httpc.providerFetch('hubspot', `${base()}/echo`, { method: 'POST', form: { grant_type: 'x' } });
    assert.equal(b.json.ct, 'application/x-www-form-urlencoded');
    assert.equal(b.json.body, 'grant_type=x');
  });

  test('times out with UPSTREAM', async () => {
    route('/slow', (req, res) => { setTimeout(() => { try { res.end('{}'); } catch { /* closed */ } }, 500); });
    await assert.rejects(
      httpc.providerFetch('wix', `${base()}/slow`, { timeoutMs: 50 }),
      (e) => e.code === CODES.UPSTREAM && e.detail.reason === 'timeout' && e.retryable === true
    );
  });

  test('caps the body', async () => {
    route('/big', (req, res) => { res.setHeader('content-type', 'application/json'); res.end(`"${'y'.repeat(4000)}"`); });
    await assert.rejects(
      httpc.providerFetch('wix', `${base()}/big`, { maxBytes: 1000 }),
      (e) => e.code === CODES.UPSTREAM && e.detail.reason === 'too_large' && e.retryable === false
    );
  });

  test('does not follow redirects', async () => {
    route('/moved', (req, res) => { res.statusCode = 301; res.setHeader('location', `${base()}/json`); res.end(); });
    route('/json', (req, res) => { res.end('{}'); });
    const r = await httpc.providerFetch('shopify', `${base()}/moved`);
    assert.equal(r.status, 301);
    assert.equal(seen.filter((s) => s.url === '/json').length, 0);
    assert.equal(httpc.classifyHttp('shopify', r).code, CODES.UNEXPECTED_RESPONSE);
  });

  test('network error is UPSTREAM', async () => {
    httpc.__setTestDeps({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    await assert.rejects(httpc.providerFetch('wix', 'https://www.wixapis.com/x'), (e) => e.code === CODES.UPSTREAM && e.detail.reason === 'network');
  });
});

describe('classifyHttp', () => {
  const res = (status, { json = null, text = '', headers = {}, isHtml = false, expectJson = true } = {}) => ({
    status, json, text, isHtml, expectJson, headers: new Headers(headers), ok: status >= 200 && status < 300,
  });

  test('maps statuses', () => {
    assert.equal(httpc.classifyHttp('webflow', res(200, { json: {} })), null);
    assert.equal(httpc.classifyHttp('webflow', res(401)).code, CODES.AUTH_FAILED);
    assert.equal(httpc.classifyHttp('webflow', res(403, { json: { message: 'no scope' } })).code, CODES.FORBIDDEN);
    assert.equal(httpc.classifyHttp('webflow', res(403, { text: '<html>Attention Required! | Cloudflare</html>', isHtml: true })).code, CODES.BLOCKED);
    assert.equal(httpc.classifyHttp('webflow', res(404)).code, CODES.NOT_FOUND);
    assert.equal(httpc.classifyHttp('wordpress', res(404), { notFoundCode: CODES.NOT_WORDPRESS }).code, CODES.NOT_WORDPRESS);
    assert.equal(httpc.classifyHttp('webflow', res(502)).code, CODES.UPSTREAM);
    assert.equal(httpc.classifyHttp('webflow', res(503, { headers: { 'cf-mitigated': 'challenge' } })).code, CODES.BLOCKED);
    assert.equal(httpc.classifyHttp('webflow', res(200, { text: '<!doctype html><p>hi', isHtml: true })).code, CODES.BLOCKED);
  });

  test('validation carries the trimmed provider message, never a secret', () => {
    const e = httpc.classifyHttp('webflow', res(422, { json: { message: `Field slug is taken token=abc123secret ${'z'.repeat(400)}` } }));
    assert.equal(e.code, CODES.VALIDATION);
    assert.equal(e.status, 422);
    assert.equal(e.providerStatus, 422);
    assert.ok(e.detail.providerMessage.length <= 300);
    assert.match(e.message, /^Webflow did not accept the post\. Webflow said: Field slug is taken/);
    assert.ok(!e.message.includes('abc123secret'));
    const e2 = httpc.classifyHttp('hubspot', res(400, { json: { errors: [{ message: 'metaDescription is required' }] } }));
    assert.match(e2.message, /metaDescription is required\.$/);
    assert.equal(httpc.classifyHttp('hubspot', res(409, { json: {} })).code, CODES.VALIDATION);
  });

  test('429 surfaces Retry-After (seconds and HTTP date)', () => {
    const a = httpc.classifyHttp('shopify', res(429, { headers: { 'retry-after': '7' } }));
    assert.equal(a.code, CODES.RATE_LIMITED);
    assert.equal(a.retryAfter, 7);
    assert.equal(a.retryable, true);
    httpc.__setTestDeps({ now: () => Date.parse('2026-12-10T00:00:00Z') });
    const b = httpc.classifyHttp('shopify', res(429, { headers: { 'retry-after': 'Thu, 10 Dec 2026 00:01:00 GMT' } }));
    assert.equal(b.retryAfter, 60);
    assert.equal(errors.toHttp(b).body.retryAfter, 60);
  });

  test('a real 429 from the server end to end', async () => {
    route('/limited', (req, res2) => { res2.statusCode = 429; res2.setHeader('retry-after', '3'); res2.setHeader('content-type', 'application/json'); res2.end('{"message":"slow"}'); });
    const r = await httpc.providerFetch('hubspot', `${base()}/limited`);
    const e = httpc.classifyHttp('hubspot', r);
    assert.equal(e.code, CODES.RATE_LIMITED);
    assert.equal(e.retryAfter, 3);
  });
});

describe('apiBase and monitorUrl', () => {
  test('overrides are https only in production', () => {
    const origError = console.error;
    console.error = () => {};
    try {
      process.env.PUBLISH_WEBFLOW_API_BASE = 'http://127.0.0.1:9/v2/';
      assert.equal(httpc.apiBase('webflow', 'https://api.webflow.com/v2'), 'http://127.0.0.1:9/v2');
      process.env.NODE_ENV = 'production';
      assert.equal(httpc.apiBase('webflow', 'https://api.webflow.com/v2'), 'https://api.webflow.com/v2');
      process.env.PUBLISH_WEBFLOW_API_BASE = 'https://user:pw@evil.test/v2';
      assert.equal(httpc.apiBase('webflow', 'https://api.webflow.com/v2'), 'https://api.webflow.com/v2');
      process.env.NODE_ENV = 'test';
      process.env.PUBLISH_SHOPIFY_API_BASE = 'http://127.0.0.1:9/{shop}/admin';
      assert.equal(httpc.apiBase('shopify', 'https://{shop}/admin'), 'http://127.0.0.1:9/{shop}/admin');
      process.env.PUBLISH_MONITOR_URL_OVERRIDES = JSON.stringify({ 'https://status.wix.com/api/v2/status.json': 'http://127.0.0.1:9/s.json' });
      assert.equal(httpc.monitorUrl('https://status.wix.com/api/v2/status.json'), 'http://127.0.0.1:9/s.json');
      assert.equal(httpc.monitorUrl('https://other.test/'), 'https://other.test/');
    } finally {
      console.error = origError;
      delete process.env.PUBLISH_WEBFLOW_API_BASE;
      delete process.env.PUBLISH_SHOPIFY_API_BASE;
      delete process.env.PUBLISH_MONITOR_URL_OVERRIDES;
      process.env.NODE_ENV = 'test';
    }
  });
});

// ─── siteFetch ────────────────────────────────────────────────────────────

describe('siteFetch', () => {
  test('refuses private and loopback addresses without the seam', async () => {
    await assert.rejects(httpc.siteFetch('https://10.0.0.5/wp-json/'), (e) => e.code === CODES.INVALID_SITE_URL && e.detail.reason === 'private_address');
    await assert.rejects(httpc.siteFetch(`${base()}/wp-json/`), (e) => e.code === CODES.INVALID_SITE_URL);
    httpc.__setTestDeps({ resolver: async () => [{ address: '192.168.1.10' }] });
    await assert.rejects(httpc.siteFetch('https://rebind.example.test/wp-json/'), (e) => e.code === CODES.INVALID_SITE_URL);
    httpc.__setTestDeps({ resolver: async () => { throw new Error('ENOTFOUND'); } });
    await assert.rejects(httpc.siteFetch('https://nope.example.test/'), (e) => e.code === CODES.SITE_UNREACHABLE && e.detail.reason === 'dns');
    await assert.rejects(httpc.siteFetch('ftp://x.test/'), (e) => e.code === CODES.INVALID_SITE_URL);
    assert.equal(seen.length, 0);
  });

  test('loopback seam works outside production only', async () => {
    route('/wp-json/', (req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"name":"Blog"}'); });
    process.env.PUBLISH_TEST_ALLOW_LOOPBACK = '1';
    const r = await httpc.siteFetch(`${base()}/wp-json/`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { name: 'Blog' });
    assert.equal(r.headers.get('content-type'), 'application/json');
    process.env.NODE_ENV = 'production';
    await assert.rejects(httpc.siteFetch(`${base()}/wp-json/`), (e) => e.code === CODES.INVALID_SITE_URL);
  });

  test('host map seam sends the original Host, ignored in production', async () => {
    route('/wp-json/', (req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ host: req.headers.host })); });
    process.env.PUBLISH_TEST_HOST_MAP = JSON.stringify({ 'blog.example.test': `127.0.0.1:${port}` });
    const r = await httpc.siteFetch('https://blog.example.test/wp-json/');
    assert.equal(r.json.host, 'blog.example.test');
    process.env.NODE_ENV = 'production';
    httpc.__setTestDeps({ resolver: async () => [{ address: '127.0.0.1' }] });
    await assert.rejects(httpc.siteFetch('https://blog.example.test/wp-json/'), (e) => e.code === CODES.INVALID_SITE_URL);
  });

  test('follows same-host redirects and refuses off-host ones', async () => {
    process.env.PUBLISH_TEST_ALLOW_LOOPBACK = '1';
    route('/a', (req, res) => { res.statusCode = 301; res.setHeader('location', '/b'); res.end(); });
    route('/b', (req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
    route('/off', (req, res) => { res.statusCode = 302; res.setHeader('location', 'https://other.example.test/b'); res.end(); });
    route('/port', (req, res) => { res.statusCode = 302; res.setHeader('location', 'http://127.0.0.1:1/b'); res.end(); });
    route('/loop', (req, res) => { res.statusCode = 302; res.setHeader('location', '/loop'); res.end(); });
    const r = await httpc.siteFetch(`${base()}/a`);
    assert.equal(r.status, 200);
    assert.equal(r.url, `${base()}/b`);
    await assert.rejects(httpc.siteFetch(`${base()}/off`), (e) => e.code === CODES.INVALID_SITE_URL && e.detail.reason === 'off_host' && e.detail.toHost === 'other.example.test');
    await assert.rejects(httpc.siteFetch(`${base()}/port`), (e) => e.detail.reason === 'off_host');
    await assert.rejects(httpc.siteFetch(`${base()}/loop`, { maxRedirects: 2 }), (e) => e.detail.reason === 'redirects');
  });

  test('writes: method, headers, Buffer body; no 301 follow on POST', async () => {
    process.env.PUBLISH_TEST_ALLOW_LOOPBACK = '1';
    route('/media', (req, res, body) => {
      res.statusCode = 201;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ method: req.method, len: body.length, disp: req.headers['content-disposition'], auth: !!req.headers.authorization }));
    });
    route('/moved', (req, res) => { res.statusCode = 301; res.setHeader('location', '/media'); res.end(); });
    const bytes = crypto.randomBytes(300 * 1024);
    const r = await httpc.siteFetch(`${base()}/media`, {
      method: 'POST', body: bytes, headers: { authorization: 'Basic eDp5', 'content-type': 'image/png', 'content-disposition': 'attachment; filename="a.png"' },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, { method: 'POST', len: bytes.length, disp: 'attachment; filename="a.png"', auth: true });
    const m = await httpc.siteFetch(`${base()}/moved`, { method: 'POST', json: { a: 1 } });
    assert.equal(m.status, 301);
    assert.equal(httpc.classifyHttp('wordpress', m).code, CODES.UNEXPECTED_RESPONSE);
  });

  test('credentials never go over plain http to a real host', async () => {
    httpc.__setTestDeps({ resolver: async () => [{ address: '93.184.216.34' }] });
    await assert.rejects(
      httpc.siteFetch('http://blog.example.test/wp-json/wp/v2/users/me', { headers: { authorization: 'Basic eDp5' } }),
      (e) => e.code === CODES.HTTPS_REQUIRED
    );
  });

  test('caps the body and times out', async () => {
    process.env.PUBLISH_TEST_ALLOW_LOOPBACK = '1';
    route('/big', (req, res) => { res.end('z'.repeat(5000)); });
    route('/slow', (req, res) => { setTimeout(() => { try { res.end('{}'); } catch { /* closed */ } }, 500); });
    await assert.rejects(httpc.siteFetch(`${base()}/big`, { maxBytes: 1000 }), (e) => e.code === CODES.UPSTREAM && e.detail.reason === 'too_large');
    await assert.rejects(httpc.siteFetch(`${base()}/slow`, { timeoutMs: 50 }), (e) => e.code === CODES.SITE_UNREACHABLE && e.detail.reason === 'timeout');
  });
});

// ─── signals ──────────────────────────────────────────────────────────────

describe('signals', () => {
  const fakeRes = (headers, status = 200) => ({ status, headers: new Headers(headers) });

  test('capture dedupes per key and writes at most once a minute', async () => {
    let now = Date.parse('2026-12-10T10:00:00Z');
    signals.__setTestDeps({ now: () => now });
    const cid = oid();
    const res = fakeRes({ deprecation: '@1798761600', sunset: 'Wed, 01 Mar 2028 00:00:00 GMT' });
    signals.capture('hubspot', res, { endpoint: 'GET /cms/blogs/2026-09/posts/123456?archived=false', connectionId: cid });
    signals.capture('hubspot', res, { endpoint: 'GET /cms/blogs/2026-09/posts/999999', connectionId: cid });
    await signals.flush();
    let rows = await PublishSignal.find({ provider: 'hubspot' }).sort({ kind: 1 }).lean();
    assert.equal(rows.length, 2);
    const dep = rows.find((r) => r.kind === 'deprecation');
    assert.equal(dep.count, 2);
    assert.equal(dep.endpoint, 'GET /cms/blogs/2026-09/posts/:id');
    assert.equal(String(dep.sampleConnectionId), String(cid));

    // Within the minute: buffered, not written.
    signals.capture('hubspot', res, { endpoint: 'GET /cms/blogs/2026-09/posts/1' });
    await signals.flush();
    rows = await PublishSignal.find({ provider: 'hubspot', kind: 'deprecation' }).lean();
    assert.equal(rows[0].count, 2);
    now += 61 * 1000;
    await signals.flush();
    rows = await PublishSignal.find({ provider: 'hubspot', kind: 'deprecation' }).lean();
    assert.equal(rows[0].count, 3);
  });

  test('connectionIds: the newest 20 distinct connections that saw a signal, oldest dropped, never a second row', async () => {
    let now = Date.parse('2026-12-10T10:00:00Z');
    signals.__setTestDeps({ now: () => now });
    const res = fakeRes({ deprecation: 'true' });
    const [a, b] = [oid(), oid()];
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: a });
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: b });
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: a });
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: 'not-an-id' });
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts' });
    await signals.flush();
    let row = await PublishSignal.findOne({ provider: 'wordpress' }).lean();
    assert.equal(row.count, 5);
    assert.deepEqual(row.connectionIds.map(String).sort(), [String(a), String(b)].sort(), 'each connection once, ids only');

    // The next write adds new connections and keeps the ones stored.
    const c = oid();
    now += 61 * 1000;
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: c });
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: a });
    await signals.flush();
    row = await PublishSignal.findOne({ provider: 'wordpress' }).lean();
    assert.equal(row.connectionIds.length, 3);

    // A full list (20) keeps the newest 20: a new connection goes last, the
    // oldest drops out, a stored one that sees it again moves to the end, and
    // the key keeps one row.
    const full = Array.from({ length: PublishSignal.MAX_CONNECTION_IDS }, () => oid());
    await PublishSignal.updateOne({ _id: row._id }, { $set: { connectionIds: full } });
    now += 61 * 1000;
    const fresh = oid();
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: full[5] });
    signals.capture('wordpress', res, { endpoint: 'GET /wp-json/wp/v2/posts', connectionId: fresh });
    await signals.flush();
    const rows = await PublishSignal.find({ provider: 'wordpress' }).lean();
    assert.equal(rows.length, 1, 'never a duplicate row for the key');
    const expected = [...full.slice(1, 5), ...full.slice(6), full[5], fresh].map(String);
    assert.deepEqual(rows[0].connectionIds.map(String), expected);
    assert.equal(rows[0].connectionIds.length, PublishSignal.MAX_CONNECTION_IDS);
    assert.equal(rows[0].count, 9);

    // A buffer never holds more than 20 ids for one key, and they are the newest.
    const many = Array.from({ length: 30 }, () => oid());
    for (const id of many) signals.capture('webflow', res, { endpoint: 'GET /v2/sites', connectionId: id });
    const [hit] = [...signals._internals.buffer.values()].filter((h) => h.provider === 'webflow');
    assert.equal(hit.connectionIds.size, PublishSignal.MAX_CONNECTION_IDS);
    assert.deepEqual([...hit.connectionIds], many.slice(10).map(String));
    await signals.flush({ force: true });
    const wf = await PublishSignal.findOne({ provider: 'webflow' }).lean();
    assert.deepEqual(wf.connectionIds.map(String), many.slice(10).map(String));
  });

  test('shopify version mismatch, deprecated reason, drift, unexpected status; no query strings', async () => {
    signals.capture('shopify', fakeRes({ 'x-shopify-api-version': '2027-01', 'x-shopify-api-deprecated-reason': 'https://shopify.dev/changelog/x?utm=1' }), {
      endpoint: 'POST /admin/api/2026-10/graphql.json',
    });
    signals.capture('shopify', fakeRes({ 'x-shopify-api-version': '2026-10' }), { endpoint: 'POST /admin/api/2026-10/graphql.json' });
    signals.recordDrift('webflow', { endpoint: 'GET /v2/collections/5f8a9b7c6d5e4f3a2b1c0d9e/items', missing: ['items[].fieldData.slug', 'items[].id'] });
    signals.recordVersionMismatch('hubspot', { expected: '2026-09', got: '2026-03' });
    signals.capture('wordpress', fakeRes({}, 410), { endpoint: 'GET https://blog.test/sub/wp-json/wp/v2/posts/12?context=edit' });
    await signals.flush({ force: true });
    const rows = await PublishSignal.find({}).lean();
    const kinds = rows.map((r) => `${r.provider}:${r.kind}`).sort();
    assert.deepEqual(kinds, [
      'hubspot:version_mismatch', 'shopify:deprecated_reason', 'shopify:version_mismatch', 'webflow:contract_drift', 'wordpress:unexpected_status',
    ]);
    const mismatch = rows.find((r) => r.provider === 'shopify' && r.kind === 'version_mismatch');
    assert.equal(mismatch.value, 'expected 2026-10 got 2027-01');
    const reason = rows.find((r) => r.kind === 'deprecated_reason');
    assert.ok(!reason.value.includes('utm'));
    const drift = rows.find((r) => r.kind === 'contract_drift');
    assert.equal(drift.endpoint, 'GET /v2/collections/:id/items');
    assert.equal(drift.value, 'missing: items[].fieldData.slug, items[].id');
    const wp = rows.find((r) => r.provider === 'wordpress');
    assert.equal(wp.endpoint, 'GET /wp-json/wp/v2/posts/:id');
  });

  test('providerFetch captures signals on every response', async () => {
    route('/dep', (req, res) => { res.setHeader('deprecation', 'true'); res.setHeader('content-type', 'application/json'); res.end('{}'); });
    await httpc.providerFetch('webflow', `${base()}/dep`, { endpoint: 'GET /v2/sites' });
    await signals.flush({ force: true });
    const row = await PublishSignal.findOne({ provider: 'webflow' }).lean();
    assert.equal(row.kind, 'deprecation');
    assert.equal(row.endpoint, 'GET /v2/sites');
  });

  test('no-op without a connection, never throws', async () => {
    const state = mongoose.connection.readyState;
    assert.equal(state, 1);
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 0 });
    try {
      signals.capture('hubspot', fakeRes({ deprecation: 'true' }), { endpoint: 'GET /x' });
      signals.capture('hubspot', null);
      signals.capture('hubspot', { status: 200, headers: { get() { throw new Error('bad'); } } });
      signals.recordDrift('hubspot', { missing: ['a'] });
      assert.equal(signals._internals.buffer.size, 0);
    } finally {
      delete mongoose.connection.readyState;
      if (desc) assert.equal(mongoose.connection.readyState, 1);
    }
    await signals.flush({ force: true });
    assert.equal(await PublishSignal.countDocuments({}), 0);
  });
});

// ─── credentials ──────────────────────────────────────────────────────────

describe('credentials', () => {
  test('round trip, hint and tamper', () => {
    const sealed = credentials.seal({ username: 'admin', password: 'abcd efgh ijkl mnop qrst uvwx' });
    assert.equal(typeof sealed, 'string');
    assert.ok(!sealed.includes('admin'));
    assert.deepEqual(credentials.open(sealed), { username: 'admin', password: 'abcd efgh ijkl mnop qrst uvwx' });
    assert.equal(credentials.hint('shpat_1234567890abcdef'), 'cdef');
    assert.equal(credentials.hint('short'), null);
    assert.equal(credentials.keyHint, credentials.hint);
    const tampered = `${sealed.slice(0, -2)}${sealed.slice(-2) === '00' ? '11' : '00'}`;
    assert.throws(() => credentials.open(tampered), (e) => e.code === CODES.AUTH_FAILED && e.reason === 'unreadable');
    assert.throws(() => credentials.open(''), (e) => e.code === CODES.AUTH_FAILED);
  });

  test('NOT_CONFIGURED on a key problem', () => {
    const key = process.env.GSC_TOKEN_ENCRYPTION_KEY;
    process.env.GSC_TOKEN_ENCRYPTION_KEY = 'not-hex';
    try {
      assert.throws(() => credentials.seal({ a: 1 }), (e) => e.code === CODES.NOT_CONFIGURED && e.status === 503);
      assert.throws(() => credentials.open('a:b:c'), (e) => e.code === CODES.NOT_CONFIGURED);
    } finally {
      process.env.GSC_TOKEN_ENCRYPTION_KEY = key;
    }
  });
});

// ─── oauthState ───────────────────────────────────────────────────────────

describe('oauthState', () => {
  const input = { orgId: oid(), workspaceNumber: 3, userId: oid(), provider: 'hubspot', extra: { shop: 'x.myshopify.com' } };

  test('sign and verify', () => {
    const { state, nonce } = oauthState.createState(input);
    const p = oauthState.verifyState(state, { nonce, provider: 'hubspot' });
    assert.equal(p.orgId, String(input.orgId));
    assert.equal(p.workspaceNumber, '3');
    assert.equal(p.userId, String(input.userId));
    assert.equal(p.provider, 'hubspot');
    assert.deepEqual(p.extra, { shop: 'x.myshopify.com' });
  });

  test('expiry, wrong provider, wrong nonce, tamper', () => {
    const t0 = Date.parse('2026-12-10T10:00:00Z');
    const { state, nonce } = oauthState.createState({ ...input, now: t0 });
    const bad = (fn, reason) => assert.throws(fn, (e) => e.code === CODES.BAD_STATE && e.status === 400 && e.reason === reason);
    bad(() => oauthState.verifyState(state, { nonce, provider: 'hubspot', now: t0 + 10 * 60 * 1000 + 1 }), 'expired');
    bad(() => oauthState.verifyState(state, { nonce, provider: 'webflow', now: t0 }), 'provider');
    bad(() => oauthState.verifyState(state, { nonce, now: t0 }), 'provider');
    bad(() => oauthState.verifyState(state, { nonce: 'x'.repeat(32), provider: 'hubspot', now: t0 }), 'nonce');
    bad(() => oauthState.verifyState(state, { provider: 'hubspot', now: t0 }), 'nonce');
    const [enc, mac] = state.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(enc, 'base64url')), orgId: String(oid()) })).toString('base64url');
    bad(() => oauthState.verifyState(`${forged}.${mac}`, { nonce, provider: 'hubspot', now: t0 }), 'signature');
    bad(() => oauthState.verifyState('junk', { nonce, provider: 'hubspot' }), 'format');
    assert.throws(() => oauthState.createState({ ...input, provider: 'squarespace' }));
  });
});

// ─── registry ─────────────────────────────────────────────────────────────

describe('providers registry', () => {
  test('ids, names, pinned versions, test adapters', () => {
    assert.deepEqual([...registry.PROVIDER_IDS], ['wordpress', 'webflow', 'shopify', 'hubspot', 'wix']);
    assert.equal(registry.providerName('hubspot'), 'HubSpot');
    assert.equal(registry.getAdapter('squarespace'), null);
    registry.__setTestAdapter('wix', { id: 'wix', name: 'Wix', meta: { apiVersion: 'v9' } });
    assert.equal(registry.pinnedVersion('wix'), 'v9');
    assert.ok(registry.listAdapters().some((a) => a.id === 'wix'));
    registry.__setTestAdapter('wix', null);
    if (!registry.getAdapter('wix')) assert.equal(registry.pinnedVersion('wix'), 'v3');
    if (!registry.getAdapter('shopify')) assert.equal(registry.pinnedVersion('shopify'), '2026-10');
  });
});

// ─── models ───────────────────────────────────────────────────────────────

describe('models', () => {
  test('one active job per content and connection, one running job per connection', async () => {
    const common = { organizationId: oid(), workspaceId: oid(), provider: 'wordpress' };
    const contentId = oid();
    const connectionId = oid();
    const a = await PublishJob.create({ ...common, contentId, connectionId });
    assert.equal(a.active, true);
    assert.equal(a.running, false);
    await assert.rejects(PublishJob.create({ ...common, contentId, connectionId }), (e) => e.code === 11000);
    // A second article on the same site may queue, but only one may run.
    const b = await PublishJob.create({ ...common, contentId: oid(), connectionId });
    const claimed = await PublishJob.findOneAndUpdate({ _id: a._id, state: 'queued' }, { $set: { state: 'running' } }, { new: true });
    assert.equal(claimed.running, true);
    await assert.rejects(PublishJob.updateOne({ _id: b._id }, { $set: { state: 'running' } }), (e) => e.code === 11000);
    await PublishJob.updateOne({ _id: a._id }, { $set: { state: 'succeeded' } });
    const done = await PublishJob.findById(a._id).lean();
    assert.equal(done.active, false);
    assert.equal(done.running, false);
    await PublishJob.create({ ...common, contentId, connectionId });
    await PublishJob.updateOne({ _id: b._id }, { $set: { state: 'running' } });
    assert.equal((await PublishJob.findById(b._id).lean()).running, true);
  });

  test('connection credentials are not selected by default; unique site per workspace', async () => {
    const doc = {
      organizationId: oid(), workspaceId: oid(), provider: 'webflow', siteKey: 'site1', authMethod: 'site_token',
      credentials: credentials.seal({ token: 'secret-token-value' }), account: { label: 'Acme', webflowSiteId: 'site1' },
    };
    await PublishConnection.create(doc);
    const lean = await PublishConnection.findOne({ siteKey: 'site1' }).lean();
    assert.equal(lean.credentials, undefined);
    assert.equal(lean.account.webflowSiteId, 'site1');
    assert.equal(lean.settings.featuredFromFirstImage, true);
    const withCreds = await PublishConnection.findOne({ siteKey: 'site1' }).select('+credentials').lean();
    assert.deepEqual(credentials.open(withCreds.credentials), { token: 'secret-token-value' });
    await assert.rejects(PublishConnection.create(doc), (e) => e.code === 11000);
  });

  test('record warnings are capped', async () => {
    const r = await PublishRecord.create({
      organizationId: oid(), workspaceId: oid(), contentId: oid(), connectionId: oid(), provider: 'wix',
      warnings: Array.from({ length: 15 }, (_, i) => `w${i}`),
    });
    assert.equal(r.warnings.length, 10);
  });
});
