'use strict';
/**
 * AI Audits: the fetch of a stranger's website. No network: DNS goes through
 * `resolver`, the socket through `httpRequest`.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { Readable, PassThrough } = require('node:stream');
const { auditFetch } = require('../../src/services/visibilityAudit/siteFetch');

const PUBLIC = async () => [{ address: '93.184.216.34' }];

/** A fake http(s).request: `routes` maps a full URL to { status, headers, body } or an error code. */
function stub(routes, seen = []) {
  return (opts, onResponse) => {
    const url = `${opts.protocol}//${opts.hostname}${opts.path}`;
    seen.push({ url, opts });
    const req = new PassThrough();
    const route = routes[url];
    process.nextTick(() => {
      if (!route || typeof route === 'string') {
        req.emit('error', Object.assign(new Error('x'), { code: route || 'ECONNREFUSED' }));
        return;
      }
      const res = Readable.from([route.body === undefined ? Buffer.from('ok') : route.body].filter((b) => b.length));
      res.statusCode = route.status || 200;
      res.headers = route.headers || { 'content-type': 'text/html' };
      onResponse(res);
    });
    return req;
  };
}
const get = (url, routes = {}, opts = {}) => auditFetch(url, { resolver: PUBLIC, httpRequest: stub(routes, opts.seen), ...opts });

test('refuses every address that is not a public website', async () => {
  for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://localhost/', 'http://[::1]/', 'http://user:pw@example.com/', 'ftp://example.com/', 'http://example.com:8080/', 'https://db.internal/']) {
    const r = await get(url);
    assert.equal(r.ok, false, url);
    assert.equal(r.error, 'BLOCKED', url);
  }
  const priv = await auditFetch('https://evil.example/', { resolver: async () => [{ address: '10.0.0.5' }], httpRequest: stub({}) });
  assert.equal(priv.error, 'BLOCKED');
});

test('checks every redirect hop again and stops a loop', async () => {
  const seen = [];
  const r = await get('https://a.example/', { 'https://a.example/': { status: 302, headers: { location: 'http://169.254.169.254/' } } }, { seen });
  assert.equal(r.error, 'BLOCKED');
  assert.equal(seen.length, 1, 'the metadata address is never asked');
  const loop = await get('https://b.example/', { 'https://b.example/': { status: 301, headers: { location: '/' } } });
  assert.equal(loop.error, 'REDIRECTS');
  const fine = await get('https://c.example/', {
    'https://c.example/': { status: 301, headers: { location: 'https://www.c.example/en' } },
    'https://www.c.example/en': { body: Buffer.from('<html><body>hi</body></html>') },
  });
  assert.equal(fine.ok, true);
  assert.equal(fine.url, 'https://www.c.example/en');
  assert.deepEqual(fine.chain, [{ url: 'https://c.example/', status: 301 }]);
});

test('the socket only gets addresses that were checked', async () => {
  const seen = [];
  await get('https://a.example/', { 'https://a.example/': {} }, { seen });
  const { lookup, servername } = seen[0].opts;
  assert.equal(servername, 'a.example');
  const address = await new Promise((resolve, reject) => { lookup('a.example', {}, (e, a) => (e ? reject(e) : resolve(a))); });
  assert.equal(address, '93.184.216.34');
});

test('names DNS, certificate and network errors', async () => {
  const dns = await auditFetch('https://nope.example/', { resolver: async () => { throw new Error('ENOTFOUND'); }, httpRequest: stub({}) });
  assert.equal(dns.error, 'DNS');
  const cert = await get('https://a.example/', { 'https://a.example/': 'CERT_HAS_EXPIRED' });
  assert.equal(cert.error, 'CERT');
  assert.equal(cert.certCode, 'CERT_HAS_EXPIRED');
  assert.equal((await get('https://a.example/', { 'https://a.example/': 'ECONNRESET' })).error, 'NETWORK');
});

test('a site that never answers ends as TIMEOUT', async () => {
  const hang = (opts) => {
    const req = new PassThrough();
    opts.signal.addEventListener('abort', () => req.emit('error', Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })));
    return req;
  };
  // A listening server keeps the event loop alive while the timer runs.
  const alive = setTimeout(() => {}, 5000);
  const r = await auditFetch('https://slow.example/', { resolver: PUBLIC, httpRequest: hang, timeoutMs: 40 });
  clearTimeout(alive);
  assert.equal(r.error, 'TIMEOUT');
});

test('cuts a gzip bomb at the cap and decodes the page charset', async () => {
  const bomb = await get('https://a.example/', { 'https://a.example/': { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024, 97)) } }, { maxBytes: 100000 });
  assert.equal(bomb.truncated, true);
  assert.equal(bomb.body.length, 100000);
  const big = await get('https://a.example/', { 'https://a.example/': { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 97)) } });
  assert.deepEqual([big.truncated, big.body.length], [true, 1024 * 1024], 'a page is read up to 1 MB');
  const sjis = Buffer.concat([Buffer.from('<html><meta charset="Shift_JIS"><body>'), Buffer.from([0x8e, 0x95, 0x89, 0xc8]), Buffer.from('</body></html>')]);
  assert.match((await get('https://a.example/', { 'https://a.example/': { body: sjis } })).body, /歯科/);
  const odd = await get('https://a.example/', { 'https://a.example/': { headers: { 'content-type': 'text/html; charset=nonsense' }, body: Buffer.from('<p>caf\u00e9') } });
  assert.match(odd.body, /caf\u00e9/);
});

test('a challenge page and a plain refusal are not the site', async () => {
  const challenge = await get('https://a.example/', { 'https://a.example/': { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: Buffer.from('<title>Just a moment...</title>') } });
  assert.deepEqual([challenge.ok, challenge.refused, challenge.vendor], [false, true, 'Cloudflare']);
  const plain = await get('https://a.example/', { 'https://a.example/': { status: 403, body: Buffer.from('not available in your country') } });
  assert.deepEqual([plain.ok, plain.refused, plain.vendor], [false, true, null]);
});

test('the rig host map works outside production only', async (t) => {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<html><body>${req.headers.host}</body></html>`); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const before = process.env.NODE_ENV;
  process.env.VISIBILITY_AUDIT_TEST_HOST_MAP = JSON.stringify({ 'rig.example': `127.0.0.1:${server.address().port}`, 'bad.example': '10.0.0.1:80' });
  t.after(() => {
    delete process.env.VISIBILITY_AUDIT_TEST_HOST_MAP;
    if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
    server.close();
  });
  const r = await auditFetch('https://rig.example/', { resolver: async () => [] });
  assert.equal(r.ok, true);
  assert.match(r.body, /rig\.example/);
  assert.equal((await auditFetch('https://bad.example/', { resolver: async () => [] })).error, 'DNS', 'only loopback targets are mapped');
  process.env.NODE_ENV = 'production';
  assert.equal((await auditFetch('https://rig.example/', { resolver: async () => [] })).error, 'DNS');
});
