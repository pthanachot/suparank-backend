'use strict';
/**
 * Report PDF network rules (review fixes 1 and 2): the PDF's headless
 * Chrome only talks to the frontend; an image on another origin is fetched
 * server-side through the SSRF guard and handed to Chrome as bytes.
 *
 * No network and no Chrome: the DNS resolver and https.request are injected
 * fakes, and the request handler gets fake puppeteer requests.
 *  - classifyPdfRequest: the frontend's origin, data: and blob: continue; an
 *    https image elsewhere is fetched; everything else is aborted.
 *  - createExternalImages: at most N distinct URLs, one fetch per URL.
 *  - createPdfRequestHandler: exactly one continue / respond / abort per
 *    request, also when something throws; it never rejects.
 *  - fetchExternalImage: https only, private and blocked hosts refused,
 *    every redirect hop checked again (at most 3), image/* only, 5 MB cap,
 *    5 s cap, sockets pinned to the checked addresses.
 *  - Untyped images (regression fix): a body sent with no type, or as
 *    application/octet-stream or binary/octet-stream (S3 and GCS defaults),
 *    passes when its first bytes are a raster image (sniffImageType), with
 *    that type. Chrome renders those without interception, so the PDF must
 *    too. HTML, SVG and anything else sent that way is still refused.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const zlib = require('zlib');

const pdf = require('../src/services/reportPdfService');

const APP = 'https://app.example.test';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** An ISO BMFF file head: one ftyp box (major brand, minor version 0, compatible brands). */
function ftyp(major, compatible = []) {
  const box = Buffer.alloc(16 + 4 * compatible.length);
  box.writeUInt32BE(box.length, 0);
  box.write(`ftyp${major}`, 4, 'latin1');
  box.write(compatible.join(''), 16, 'latin1');
  return box;
}

// Other formats' leading bytes (the signature is all a sniff reads).
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 2]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00', 'latin1');
const WEBP = Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00\x2f', 'latin1');
const AVIF = ftyp('avif', ['mif1', 'miaf', 'MA1B']);
const ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
const BMP = Buffer.from('BM\x46\x00\x00\x00\x00\x00\x00\x00\x36\x00\x00\x00\x28\x00', 'latin1');
const HTML = Buffer.from('<!doctype html><html><body>NoSuchKey</body></html>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
const XML_SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>');
const MP4 = ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']);

// ─── Fakes ───────────────────────────────────────────────────────

/** DNS: every name is public unless listed. Records the names asked. */
function fakeResolver(map = {}) {
  const asked = [];
  const resolver = async (host) => {
    asked.push(host);
    const v = map[host];
    if (v === 'hang') return new Promise(() => {});
    if (v instanceof Error) throw v;
    return (Array.isArray(v) ? v : [v || '93.184.216.34']).map((address) => ({ address }));
  };
  return { resolver, asked };
}

/**
 * https.request: `routes` maps 'https://host[:port]/path?query' to a reply
 * { status, headers, body | chunks }, a function (options) => reply, or
 * 'hang' (headers never come). An unknown URL fails like a refused
 * connection. The signal destroys the request, as Node's does.
 */
function fakeHttps(routes) {
  const calls = [];
  const request = (options, onResponse) => {
    const key = `https://${options.hostname}${options.port ? `:${options.port}` : ''}${options.path}`;
    const req = new EventEmitter();
    const call = { key, options, destroyed: false };
    calls.push(call);
    req.destroy = (err) => {
      call.destroyed = true;
      if (err) req.emit('error', err);
    };
    req.end = () => {
      if (options.signal) {
        if (options.signal.aborted) {
          process.nextTick(() => req.destroy(new Error('AbortError')));
          return;
        }
        options.signal.addEventListener('abort', () => req.destroy(new Error('AbortError')), { once: true });
      }
      const route = routes[key];
      const reply = typeof route === 'function' ? route(options) : route;
      if (reply === 'hang') return;
      if (!reply) {
        process.nextTick(() => req.emit('error', new Error('ECONNREFUSED')));
        return;
      }
      process.nextTick(() => {
        const chunks = reply.chunks || (reply.body === undefined ? [] : [Buffer.from(reply.body)]);
        const res = reply.stream || Readable.from(chunks, { objectMode: false });
        res.statusCode = reply.status || 200;
        res.headers = reply.headers || {};
        onResponse(res);
      });
    };
    return req;
  };
  return { request, calls };
}

const image = (body = PNG, type = 'image/png') => ({ status: 200, headers: { 'content-type': type }, body });
const redirect = (location, status = 302) => ({ status, headers: { location } });

function lookupAll(lookup, host) {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
  });
}

/** A fake puppeteer request; `fail` names the action that throws. */
function fakeRequest(url, type = 'image', { fail, urlThrows = false } = {}) {
  const actions = [];
  const act = (name) => async (arg) => {
    actions.push(arg === undefined ? [name] : [name, arg]);
    if (fail === name) throw new Error(`${name}: Request is already handled!`);
  };
  return {
    actions,
    url: () => {
      if (urlThrows) throw new Error('target closed');
      return url;
    },
    resourceType: () => type,
    continue: act('continue'),
    respond: act('respond'),
    abort: act('abort'),
  };
}

// ─── classifyPdfRequest ──────────────────────────────────────────

describe('classifyPdfRequest', () => {
  const classify = (url, type) => pdf.classifyPdfRequest(url, type, APP);

  it("continues the frontend's own origin, data: and blob: URLs", () => {
    assert.equal(classify('https://app.example.test/r/abc?pdf=1', 'document'), 'continue');
    assert.equal(classify('https://app.example.test/_next/static/chunks/app.js', 'script'), 'continue');
    assert.equal(classify('https://app.example.test/api/public/reports/abc', 'fetch'), 'continue');
    assert.equal(classify('https://app.example.test/logos/chatgpt.svg', 'image'), 'continue');
    assert.equal(classify('https://app.example.test:443/x.png', 'image'), 'continue', 'default port is the same origin');
    assert.equal(classify('data:image/png;base64,iVBORw0KGgo=', 'image'), 'continue');
    assert.equal(classify('blob:https://app.example.test/3f1c', 'image'), 'continue');
    assert.equal(classify('DATA:text/plain,hi', 'other'), 'continue');
  });

  it('fetches an https image on any other origin through the guard', () => {
    assert.equal(classify('https://cdn.example/logo.png', 'image'), 'fetch');
    assert.equal(classify('https://10.0.0.12:8443/render/panel.png', 'image'), 'fetch', 'the guard refuses it later');
    assert.equal(classify('https://app.example.test.evil.example/x.png', 'image'), 'fetch', 'a look-alike host is another origin');
  });

  it('aborts everything else', () => {
    assert.equal(classify('http://cdn.example/logo.png', 'image'), 'abort', 'https only');
    assert.equal(classify('https://www.googletagmanager.com/gtag/js?id=G-1', 'script'), 'abort');
    assert.equal(classify('https://fonts.example/a.woff2', 'font'), 'abort');
    assert.equal(classify('https://api.example/track', 'fetch'), 'abort');
    assert.equal(classify('https://frame.example/', 'document'), 'abort');
    assert.equal(classify('http://app.example.test/x.js', 'script'), 'abort', 'another scheme is another origin');
    assert.equal(classify('https://app.example.test:8443/x.js', 'script'), 'abort', 'another port is another origin');
    assert.equal(classify('ftp://cdn.example/x.png', 'image'), 'abort');
    assert.equal(classify('not a url', 'image'), 'abort');
    assert.equal(classify('', 'image'), 'abort');
    assert.equal(classify(undefined, 'image'), 'abort');
  });

  it('with no origin configured nothing but data: and blob: continues', () => {
    assert.equal(pdf.classifyPdfRequest('https://app.example.test/r/x', 'document', ''), 'abort');
    assert.equal(pdf.classifyPdfRequest('data:,x', 'image', ''), 'continue');
  });
});

// ─── createExternalImages ────────────────────────────────────────

describe('createExternalImages (the per-PDF cap)', () => {
  it('fetches each URL once and at most `max` distinct URLs; an admitted URL is still served past the cap', async () => {
    const fetched = [];
    const images = pdf.createExternalImages({
      max: 2,
      fetchImage: async (url) => {
        fetched.push(url);
        return { contentType: 'image/png', body: Buffer.from(url) };
      },
    });
    const a = images.get('https://a.example/1.png');
    assert.equal(images.get('https://a.example/1.png'), a, 'the probe and the <img> share one fetch');
    const b = images.get('https://a.example/2.png');
    assert.equal(images.get('https://a.example/3.png'), null, 'past the cap');
    assert.equal(images.get('https://a.example/1.png'), a);
    assert.equal(images.size, 2);
    assert.deepEqual((await a).body.toString(), 'https://a.example/1.png');
    await b;
    assert.deepEqual(fetched, ['https://a.example/1.png', 'https://a.example/2.png']);

    images.close();
    assert.equal(images.get('https://a.example/1.png'), null, 'nothing after the render ended');
  });

  it(`the default cap is ${pdf.MAX_EXTERNAL_IMAGES} images per PDF`, () => {
    assert.equal(pdf.MAX_EXTERNAL_IMAGES, 50);
    const images = pdf.createExternalImages({ fetchImage: async () => ({ contentType: 'image/png', body: PNG }) });
    for (let i = 0; i < 50; i += 1) assert.ok(images.get(`https://cdn.example/${i}.png`));
    assert.equal(images.get('https://cdn.example/50.png'), null);
  });

  it('a fetch that throws (even synchronously) is a rejection, never an unhandled one', async () => {
    const images = pdf.createExternalImages({
      fetchImage: () => {
        throw new Error('boom');
      },
    });
    await assert.rejects(images.get('https://cdn.example/x.png'), /boom/);
  });
});

// ─── createPdfRequestHandler ─────────────────────────────────────

describe('createPdfRequestHandler (exactly one answer per request)', () => {
  const okImages = (onFetch = () => {}) =>
    pdf.createExternalImages({
      fetchImage: async (url) => {
        onFetch(url);
        return { contentType: 'image/webp', body: PNG };
      },
    });

  it('continues the frontend, refuses third parties, answers an external image with its bytes', async () => {
    const handler = pdf.createPdfRequestHandler({ appOrigin: APP, images: okImages() });
    const page = fakeRequest('https://app.example.test/r/t?pdf=1', 'document');
    const script = fakeRequest('https://www.googletagmanager.com/gtag/js', 'script');
    const plainHttp = fakeRequest('http://cdn.example/a.png', 'image');
    const img = fakeRequest('https://cdn.example/a.png', 'image');
    await Promise.all([page, script, plainHttp, img].map((r) => handler(r)));
    assert.deepEqual(page.actions, [['continue']]);
    assert.deepEqual(script.actions, [['abort', 'blockedbyclient']]);
    assert.deepEqual(plainHttp.actions, [['abort', 'blockedbyclient']]);
    assert.deepEqual(img.actions, [['respond', { status: 200, contentType: 'image/webp', body: PNG }]]);
  });

  it('one image asked for twice is fetched once and both requests get the bytes', async () => {
    const fetched = [];
    const handler = pdf.createPdfRequestHandler({ appOrigin: APP, images: okImages((u) => fetched.push(u)) });
    const probe = fakeRequest('https://cdn.example/a.png');
    const tag = fakeRequest('https://cdn.example/a.png');
    await Promise.all([handler(probe), handler(tag)]);
    assert.deepEqual(fetched, ['https://cdn.example/a.png']);
    assert.equal(probe.actions[0][0], 'respond');
    assert.equal(tag.actions[0][0], 'respond');
  });

  it('a refused or failed fetch aborts the request; past the cap nothing is fetched', async () => {
    const fetched = [];
    const images = pdf.createExternalImages({
      max: 1,
      fetchImage: async (url) => {
        fetched.push(url);
        throw new Error('SSRF: private IP not allowed');
      },
    });
    const handler = pdf.createPdfRequestHandler({ appOrigin: APP, images });
    const first = fakeRequest('https://10.0.0.12/a.png');
    const over = fakeRequest('https://cdn.example/b.png');
    await handler(first);
    await handler(over);
    assert.deepEqual(first.actions, [['abort', 'failed']]);
    assert.deepEqual(over.actions, [['abort', 'blockedbyclient']]);
    assert.deepEqual(fetched, ['https://10.0.0.12/a.png']);
  });

  it('a handler that throws still answers once (abort), and never rejects', async () => {
    const handler = pdf.createPdfRequestHandler({ appOrigin: APP, images: okImages() });
    const broken = fakeRequest('https://app.example.test/x', 'script', { urlThrows: true });
    await handler(broken);
    assert.deepEqual(broken.actions, [['abort', 'failed']]);

    const noImages = pdf.createPdfRequestHandler({ appOrigin: APP, images: null });
    const img = fakeRequest('https://cdn.example/a.png');
    await noImages(img); // images.get throws: still one abort
    assert.deepEqual(img.actions, [['abort', 'failed']]);
  });

  it('an answer that throws is not followed by a second one (no continue then abort)', async () => {
    const handler = pdf.createPdfRequestHandler({ appOrigin: APP, images: okImages() });
    const cont = fakeRequest('https://app.example.test/a.js', 'script', { fail: 'continue' });
    const resp = fakeRequest('https://cdn.example/a.png', 'image', { fail: 'respond' });
    const abrt = fakeRequest('https://tracker.example/t.js', 'script', { fail: 'abort' });
    const results = await Promise.allSettled([handler(cont), handler(resp), handler(abrt)]);
    assert.ok(results.every((r) => r.status === 'fulfilled'), 'the handler never rejects');
    assert.deepEqual(cont.actions, [['continue']]);
    assert.equal(resp.actions.length, 1);
    assert.equal(resp.actions[0][0], 'respond');
    assert.deepEqual(abrt.actions, [['abort', 'blockedbyclient']]);
  });
});

// ─── fetchExternalImage ──────────────────────────────────────────

describe('fetchExternalImage (server-side, through the SSRF guard)', () => {
  it('fetches a public https image: bytes, the bare type, and a socket pinned to the checked address', async () => {
    const dns = fakeResolver({ 'img.example': '93.184.216.34' });
    const http = fakeHttps({ 'https://img.example/a.png?v=2': image(PNG, 'image/png; charset=binary') });
    const out = await pdf.fetchExternalImage('https://img.example/a.png?v=2', { resolver: dns.resolver, httpsRequest: http.request });
    assert.equal(out.contentType, 'image/png');
    assert.deepEqual(out.body, PNG);

    assert.deepEqual(dns.asked, ['img.example'], 'resolved once');
    const { options } = http.calls[0];
    assert.equal(options.method, 'GET');
    assert.equal(options.protocol, 'https:');
    assert.equal(options.hostname, 'img.example');
    assert.equal(options.servername, 'img.example', 'TLS checks the name');
    assert.equal(options.path, '/a.png?v=2');
    assert.equal(options.agent, false, 'no pooled socket');
    assert.deepEqual(await lookupAll(options.lookup, 'img.example'), [{ address: '93.184.216.34', family: 4 }]);
  });

  it('svg and other image/* types pass; a non-image type is refused, and so is untyped text', async () => {
    const http = fakeHttps({
      'https://img.example/a.svg': image('<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml'),
      'https://img.example/page': image('<html></html>', 'text/html'),
      'https://img.example/none': { status: 200, headers: {}, body: 'x' },
      'https://img.example/json': image('{}', 'application/json'),
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    assert.equal((await pdf.fetchExternalImage('https://img.example/a.svg', deps)).contentType, 'image/svg+xml');
    for (const p of ['page', 'none', 'json']) {
      await assert.rejects(pdf.fetchExternalImage(`https://img.example/${p}`, deps), /not an image/, p);
    }
  });

  it('refuses plain http before any DNS or request', async () => {
    const dns = fakeResolver();
    const http = fakeHttps({});
    await assert.rejects(pdf.fetchExternalImage('http://img.example/a.png', { resolver: dns.resolver, httpsRequest: http.request }), /https only/);
    await assert.rejects(pdf.fetchExternalImage('not a url', { resolver: dns.resolver, httpsRequest: http.request }), /invalid URL/);
    assert.equal(dns.asked.length, 0);
    assert.equal(http.calls.length, 0);
  });

  it('refuses private, loopback, link-local, internal and credentialed targets before any request', async () => {
    const dns = fakeResolver({
      'rebind.example': '10.0.0.12',
      'mixed.example': ['93.184.216.34', '192.168.1.5'],
      'v6.example': 'fd00::1',
    });
    const http = fakeHttps({});
    const deps = { resolver: dns.resolver, httpsRequest: http.request };
    for (const url of [
      'https://10.0.0.12:8443/render/panel.png',
      'https://127.0.0.1/x.png',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/x.png',
      'https://[::ffff:7f00:1]/x.png',
      'https://localhost/x.png',
      'https://svc.railway.internal/x.png',
      'https://metadata.google.internal/x.png',
      'https://rebind.example/x.png',
      'https://mixed.example/x.png',
      'https://v6.example/x.png',
      'https://user:pw@img.example/x.png',
    ]) {
      await assert.rejects(pdf.fetchExternalImage(url, deps), /SSRF/, url);
    }
    assert.equal(http.calls.length, 0, 'no request ever left');
  });

  it('a name that does not resolve is refused', async () => {
    const dns = fakeResolver({ 'gone.example': new Error('ENOTFOUND') });
    const http = fakeHttps({});
    await assert.rejects(pdf.fetchExternalImage('https://gone.example/x.png', { resolver: dns.resolver, httpsRequest: http.request }), /SSRF/);
    assert.equal(http.calls.length, 0);
  });

  it('checks every redirect hop again: a hop to a private address or to http never gets a request', async () => {
    const dns = fakeResolver({ 'internal.example': '10.0.0.12' });
    const http = fakeHttps({
      'https://attacker.example/r': redirect('https://internal.example/panel.png'),
      'https://attacker.example/down': redirect('http://img.example/a.png', 301),
      'https://attacker.example/ip': redirect('https://192.168.0.10/a.png', 307),
    });
    const deps = { resolver: dns.resolver, httpsRequest: http.request };
    await assert.rejects(pdf.fetchExternalImage('https://attacker.example/r', deps), /SSRF/);
    await assert.rejects(pdf.fetchExternalImage('https://attacker.example/down', deps), /https only/);
    await assert.rejects(pdf.fetchExternalImage('https://attacker.example/ip', deps), /SSRF/);
    assert.deepEqual(http.calls.map((c) => c.key), ['https://attacker.example/r', 'https://attacker.example/down', 'https://attacker.example/ip']);
  });

  it('follows at most 3 redirects (relative locations resolve against the hop)', async () => {
    const http = fakeHttps({
      'https://img.example/0': redirect('/1'),
      'https://img.example/1': redirect('https://cdn.example/2', 301),
      'https://cdn.example/2': redirect('/3', 308),
      'https://cdn.example/3': image(),
      'https://img.example/a': redirect('/b'),
      'https://img.example/b': redirect('/c'),
      'https://img.example/c': redirect('/d'),
      'https://img.example/d': redirect('/e'),
      'https://img.example/e': image(),
    });
    const dns = fakeResolver();
    const deps = { resolver: dns.resolver, httpsRequest: http.request };
    const out = await pdf.fetchExternalImage('https://img.example/0', deps);
    assert.deepEqual(out.body, PNG);
    assert.deepEqual(dns.asked, ['img.example', 'img.example', 'cdn.example', 'cdn.example'], 'every hop resolved and checked');

    await assert.rejects(pdf.fetchExternalImage('https://img.example/a', deps), /too many redirects/);
    assert.ok(!http.calls.some((c) => c.key === 'https://img.example/e'), 'the 4th redirect is never followed');
    assert.equal(pdf.EXTERNAL_IMAGE_MAX_REDIRECTS, 3);
  });

  it('refuses an error status and a redirect without a location', async () => {
    const http = fakeHttps({
      'https://img.example/404': { status: 404, headers: { 'content-type': 'image/png' }, body: 'nope' },
      'https://img.example/304': { status: 304, headers: {} },
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    await assert.rejects(pdf.fetchExternalImage('https://img.example/404', deps), /status 404/);
    await assert.rejects(pdf.fetchExternalImage('https://img.example/304', deps), /status 304/);
  });

  it('caps the size: a declared length over the cap, or a body that grows past it, is refused', async () => {
    const http = fakeHttps({
      'https://img.example/declared': { status: 200, headers: { 'content-type': 'image/png', 'content-length': '11' }, body: 'x'.repeat(11) },
      'https://img.example/streamed': { status: 200, headers: { 'content-type': 'image/png' }, chunks: [Buffer.alloc(6), Buffer.alloc(6)] },
      'https://img.example/exact': { status: 200, headers: { 'content-type': 'image/png' }, chunks: [Buffer.alloc(4), Buffer.alloc(6)] },
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request, maxBytes: 10 };
    await assert.rejects(pdf.fetchExternalImage('https://img.example/declared', deps), /too large/);
    await assert.rejects(pdf.fetchExternalImage('https://img.example/streamed', deps), /too large/);
    assert.equal((await pdf.fetchExternalImage('https://img.example/exact', deps)).body.length, 10);
    assert.equal(pdf.EXTERNAL_IMAGE_MAX_BYTES, 5 * 1024 * 1024);
  });

  it('a compressed body is decoded and the cap counts the decoded bytes; an unknown coding is refused', async () => {
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(200)}</svg>`);
    const http = fakeHttps({
      'https://img.example/gz': { status: 200, headers: { 'content-type': 'image/svg+xml', 'content-encoding': 'gzip' }, body: zlib.gzipSync(svg) },
      'https://img.example/br': { status: 200, headers: { 'content-type': 'image/svg+xml', 'content-encoding': 'br' }, body: zlib.brotliCompressSync(svg) },
      'https://img.example/odd': { status: 200, headers: { 'content-type': 'image/png', 'content-encoding': 'compress' }, body: 'x' },
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    assert.deepEqual((await pdf.fetchExternalImage('https://img.example/gz', deps)).body, svg);
    assert.deepEqual((await pdf.fetchExternalImage('https://img.example/br', deps)).body, svg);
    await assert.rejects(pdf.fetchExternalImage('https://img.example/gz', { ...deps, maxBytes: 100 }), /too large/);
    await assert.rejects(pdf.fetchExternalImage('https://img.example/odd', deps), /unknown content encoding/);
  });

  it('gives up after the time cap: a host that never answers, a body that never ends, DNS that hangs', async () => {
    const stalled = new Readable({ read() {} });
    stalled.push(Buffer.alloc(3));
    const http = fakeHttps({
      'https://tarpit.example/a.png': 'hang',
      'https://slow.example/a.png': { status: 200, headers: { 'content-type': 'image/png' }, stream: stalled },
    });
    const dns = fakeResolver({ 'nodns.example': 'hang' });
    const deps = { resolver: dns.resolver, httpsRequest: http.request, timeoutMs: 60 };
    for (const url of ['https://tarpit.example/a.png', 'https://slow.example/a.png', 'https://nodns.example/a.png']) {
      const started = Date.now();
      await assert.rejects(pdf.fetchExternalImage(url, deps), /timed out/, url);
      assert.ok(Date.now() - started < 1000, `${url} stopped at the cap`);
    }
    assert.ok(http.calls.find((c) => c.key === 'https://tarpit.example/a.png').destroyed, 'the hung request is torn down');
    assert.ok(stalled.destroyed, 'the endless body is torn down');
    assert.equal(pdf.EXTERNAL_IMAGE_TIMEOUT_MS, 5000);
  });

  it('stops when the render ends (its signal), before or during the fetch', async () => {
    const http = fakeHttps({ 'https://tarpit.example/a.png': 'hang', 'https://img.example/a.png': image() });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    const done = new AbortController();
    const pending = pdf.fetchExternalImage('https://tarpit.example/a.png', { ...deps, signal: done.signal });
    setTimeout(() => done.abort(), 10);
    await assert.rejects(pending, /cancelled/);

    await assert.rejects(pdf.fetchExternalImage('https://img.example/a.png', { ...deps, signal: done.signal }), /cancelled/);
  });
});

// ─── Untyped images (regression fix) ─────────────────────────────

describe('fetchExternalImage: an image sent with no type or a generic binary type', () => {
  const reply = (body, type) => ({ status: 200, headers: type === undefined ? {} : { 'content-type': type }, body });

  it('a PNG served as binary/octet-stream (an S3 upload with no type) resolves as image/png', async () => {
    const http = fakeHttps({ 'https://bucket.example/logo.png': reply(PNG, 'binary/octet-stream') });
    const out = await pdf.fetchExternalImage('https://bucket.example/logo.png', { resolver: fakeResolver().resolver, httpsRequest: http.request });
    assert.equal(out.contentType, 'image/png');
    assert.deepEqual(out.body, PNG);
  });

  it('a JPEG served with no Content-Type at all resolves as image/jpeg', async () => {
    const http = fakeHttps({ 'https://bucket.example/logo': reply(JPEG) });
    const out = await pdf.fetchExternalImage('https://bucket.example/logo', { resolver: fakeResolver().resolver, httpsRequest: http.request });
    assert.equal(out.contentType, 'image/jpeg');
    assert.deepEqual(out.body, JPEG);
  });

  it('every raster format passes with the type its bytes show, however the generic type is written, also after a redirect', async () => {
    const cases = [
      ['gcs.png', PNG, 'application/octet-stream', 'image/png'],
      ['param.png', PNG, 'Application/Octet-Stream; charset=binary', 'image/png'],
      ['blank-type.jpg', JPEG, '', 'image/jpeg'],
      ['a.gif', GIF, 'binary/octet-stream', 'image/gif'],
      ['a.webp', WEBP, 'application/octet-stream', 'image/webp'],
      ['a.avif', AVIF, 'binary/octet-stream', 'image/avif'],
      ['favicon.ico', ICO, undefined, 'image/x-icon'],
      ['a.bmp', BMP, 'application/octet-stream', 'image/bmp'],
    ];
    const http = fakeHttps({
      ...Object.fromEntries(cases.map(([path, body, type]) => [`https://bucket.example/${path}`, reply(body, type)])),
      'https://cdn.example/logo': redirect('https://bucket.example/gcs.png'),
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    for (const [path, body, , expected] of cases) {
      const out = await pdf.fetchExternalImage(`https://bucket.example/${path}`, deps);
      assert.equal(out.contentType, expected, path);
      assert.deepEqual(out.body, body, path);
    }
    assert.equal((await pdf.fetchExternalImage('https://cdn.example/logo', deps)).contentType, 'image/png', 'through a redirect');
  });

  it('HTML, SVG and any other bytes sent that way are still refused (Chrome needs image/svg+xml for SVG too)', async () => {
    const cases = [
      ['error-page', HTML, 'application/octet-stream'],
      ['logo.svg', SVG, 'binary/octet-stream'],
      ['plain.svg', SVG, 'application/octet-stream'],
      ['untyped.svg', XML_SVG, undefined],
      ['data.json', Buffer.from('{"logo":true}'), 'application/octet-stream'],
      ['clip.mp4', MP4, 'binary/octet-stream'],
    ];
    const http = fakeHttps({
      ...Object.fromEntries(cases.map(([path, body, type]) => [`https://bucket.example/${path}`, reply(body, type)])),
      'https://bucket.example/empty': { status: 200, headers: { 'content-type': 'binary/octet-stream' }, chunks: [] },
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    for (const path of [...cases.map(([p]) => p), 'empty']) {
      await assert.rejects(pdf.fetchExternalImage(`https://bucket.example/${path}`, deps), /not an image/, path);
    }
  });

  it('only those types are sniffed: image bytes under another type are refused, a declared image type is kept', async () => {
    const http = fakeHttps({
      'https://img.example/html': image(PNG, 'text/html'),
      'https://img.example/text': image(PNG, 'text/plain'),
      'https://img.example/json': image(JPEG, 'application/json'),
      'https://img.example/labelled': image(JPEG, 'image/png'),
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    for (const p of ['html', 'text', 'json']) {
      await assert.rejects(pdf.fetchExternalImage(`https://img.example/${p}`, deps), /not an image/, p);
    }
    const labelled = await pdf.fetchExternalImage('https://img.example/labelled', deps);
    assert.equal(labelled.contentType, 'image/png', 'a declared image type is used as sent');
    assert.deepEqual(labelled.body, JPEG);
  });

  it('keeps every cap: the size (declared, streamed or decoded) and the time', async () => {
    const stalled = new Readable({ read() {} });
    stalled.push(PNG.subarray(0, 8));
    const gzip = (body) => ({ status: 200, headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' }, body: zlib.gzipSync(body) });
    const http = fakeHttps({
      'https://bucket.example/declared': { status: 200, headers: { 'content-length': '17' }, body: Buffer.concat([PNG, Buffer.alloc(6)]) },
      'https://bucket.example/streamed': { status: 200, headers: { 'content-type': 'binary/octet-stream' }, chunks: [PNG, PNG] },
      'https://bucket.example/gz': gzip(PNG),
      'https://bucket.example/inflates': gzip(Buffer.concat([PNG, Buffer.alloc(64)])),
      'https://bucket.example/slow': { status: 200, headers: { 'content-type': 'binary/octet-stream' }, stream: stalled },
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request, maxBytes: 16 };
    await assert.rejects(pdf.fetchExternalImage('https://bucket.example/declared', deps), /too large/);
    await assert.rejects(pdf.fetchExternalImage('https://bucket.example/streamed', deps), /too large/);
    await assert.rejects(pdf.fetchExternalImage('https://bucket.example/inflates', deps), /too large/);
    const gz = await pdf.fetchExternalImage('https://bucket.example/gz', deps);
    assert.equal(gz.contentType, 'image/png', 'decoded before the sniff');
    assert.deepEqual(gz.body, PNG);

    const started = Date.now();
    await assert.rejects(pdf.fetchExternalImage('https://bucket.example/slow', { ...deps, timeoutMs: 60 }), /timed out/);
    assert.ok(Date.now() - started < 1000, 'stopped at the cap');
    assert.ok(stalled.destroyed, 'the endless body is torn down');
  });

  it("the PDF's request for an S3 logo is answered as image/png, no longer aborted; an HTML page in its place still is", async () => {
    const http = fakeHttps({
      'https://bucket.example/logo': reply(PNG, 'binary/octet-stream'),
      'https://bucket.example/missing': reply(HTML, 'application/octet-stream'),
    });
    const deps = { resolver: fakeResolver().resolver, httpsRequest: http.request };
    const handler = pdf.createPdfRequestHandler({
      appOrigin: APP,
      images: pdf.createExternalImages({ fetchImage: (url) => pdf.fetchExternalImage(url, deps) }),
    });
    const logo = fakeRequest('https://bucket.example/logo');
    const missing = fakeRequest('https://bucket.example/missing');
    await Promise.all([handler(logo), handler(missing)]);
    assert.deepEqual(logo.actions, [['respond', { status: 200, contentType: 'image/png', body: PNG }]]);
    assert.deepEqual(missing.actions, [['abort', 'failed']]);
  });
});

// ─── sniffImageType ──────────────────────────────────────────────

describe('sniffImageType (the first bytes of an untyped body)', () => {
  it('names each raster format by its signature', () => {
    const cases = [
      ['png', PNG, 'image/png'],
      ['jpeg', JPEG, 'image/jpeg'],
      ['gif87a', Buffer.from('GIF87a\x01\x00', 'latin1'), 'image/gif'],
      ['gif89a', GIF, 'image/gif'],
      ['webp', WEBP, 'image/webp'],
      ['ico', ICO, 'image/x-icon'],
      ['cur', Buffer.from([0x00, 0x00, 0x02, 0x00, 0x01, 0x00]), 'image/x-icon'],
      ['bmp', BMP, 'image/bmp'],
      ['avif', AVIF, 'image/avif'],
      ['avif sequence', ftyp('avis', ['avis', 'msf1', 'miaf']), 'image/avif'],
      ['avif as a compatible brand', ftyp('mif1', ['mif1', 'avif']), 'image/avif'],
      ['heic', ftyp('heic', ['mif1', 'heic']), 'image/heic'],
      ['heif', ftyp('mif1', ['mif1']), 'image/heif'],
      ['heic sequence', ftyp('hevc', ['msf1', 'hevc']), 'image/heic-sequence'],
    ];
    for (const [name, bytes, type] of cases) assert.equal(pdf.sniffImageType(bytes), type, name);
  });

  it('is null for anything else: text, SVG, a video, a WAV, a cut signature, nothing', () => {
    const cases = [
      ['html', HTML],
      ['svg', SVG],
      ['xml svg', XML_SVG],
      ['json', Buffer.from('{"a":1}')],
      ['mp4', MP4],
      ['quicktime', ftyp('qt  ', ['qt  '])],
      ['wav', Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')],
      ['cut png', PNG.subarray(0, 7)],
      ['cut jpeg', JPEG.subarray(0, 2)],
      ['cut gif', Buffer.from('GIF8', 'latin1')],
      ['avif brand past the ftyp box', Buffer.concat([ftyp('isom'), Buffer.from('avif', 'latin1')])],
      ['ftyp box too short for a brand', Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('ftypavif\x00\x00\x00\x00', 'latin1')])],
      ['empty', Buffer.alloc(0)],
      ['not a buffer', 'GIF89a'],
      ['nothing', undefined],
    ];
    for (const [name, bytes] of cases) assert.equal(pdf.sniffImageType(bytes), null, name);
  });
});
