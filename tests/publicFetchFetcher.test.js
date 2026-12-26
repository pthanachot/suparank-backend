/**
 * publicFetch/fetcher: one safe GET for a stranger's address. Addresses that
 * are not public, redirects, body limits and encodings, time limits, and how
 * many requests may run at once.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createPublicWeb, PUBLIC_IP } = require('./helpers/publicWeb');
const fetcher = require('../src/services/publicFetch/fetcher');
const { AGENTS, DEFAULT_BOT_UA } = require('../src/services/publicFetch/agents');
const { toFetchError, MESSAGES, TEXT } = require('../src/services/publicFetch/errors');

const { fetchUrl } = fetcher;
const web = createPublicWeb();
const redirect = (location, status = 301) => ({ status, headers: { location } });
const codeOf = async (url, o) => (await fetchUrl(url, o)).error?.code ?? null;

before(() => web.start());
after(() => web.stop());
beforeEach(() => { web.reset(); fetcher._resetDnsCache(); });

describe('only public web addresses', () => {
  it('refuses private, loopback, link-local and reserved addresses before any request', async () => {
    for (const url of [
      'http://127.0.0.1/', 'http://10.1.2.3/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/',
      'http://0.0.0.0/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://0x7f.1/',
      'http://localhost/', 'http://metadata.google.internal/', 'http://printer.local/', 'http://intranet/',
      'http://198.18.0.1/', 'http://192.0.0.170/', 'http://[2002:7f00:1::]/', 'http://[2001:0:1234::1]/', 'http://[64:ff9b::a00:1]/',
    ]) assert.equal(await codeOf(url), 'PRIVATE', url);
    assert.equal(web.log.length, 0);
  });

  it('refuses a name when any of its addresses is private', async () => {
    web.page('mixed.test', '/', { body: 'x' }).dns.set('mixed.test', [PUBLIC_IP, '10.0.0.5']);
    assert.equal(await codeOf('http://mixed.test/'), 'PRIVATE');
    web.dns.set('six.test', ['2002:a00:1::1']);
    assert.equal(await codeOf('http://six.test/'), 'PRIVATE');
    assert.equal(web.log.length, 0);
  });

  it('pins the socket to the address it checked, so a changing DNS answer changes nothing', async () => {
    let n = 0;
    web.page('rebind.test', '/', { body: 'ok' }).dns.set('rebind.test', () => { n += 1; return [n === 1 ? PUBLIC_IP : '127.0.0.1']; });
    const r = await fetchUrl('http://rebind.test/');
    assert.equal(r.error, null);
    assert.deepEqual(web.dnsCalls, ['rebind.test'], 'resolved once');
    assert.equal(web.log[0].address, PUBLIC_IP);
    fetcher._resetDnsCache();
    assert.equal(await codeOf('http://rebind.test/'), 'PRIVATE', 'the next answer is checked again');
  });

  it('refuses a redirect to a private place, on every kind of hop', async () => {
    web.page('site.test', '/ip', redirect('http://169.254.169.254/latest/'));
    web.page('site.test', '/name', redirect('http://inside.test/'));
    web.dns.set('inside.test', ['192.168.0.9']);
    web.page('site.test', '/port', redirect('http://site.test:6379/'));
    web.page('site.test', '/login', redirect('http://a:b@site.test/'));
    web.page('site.test', '/file', redirect('file:///etc/passwd'));
    for (const p of ['/ip', '/name']) {
      const r = await fetchUrl(`http://site.test${p}`);
      assert.deepEqual([r.error.code, r.error.message, r.hops.length], ['PRIVATE', TEXT.PRIVATE_REDIRECT, 1]);
    }
    for (const p of ['/port', '/login', '/file']) {
      const r = await fetchUrl(`http://site.test${p}`);
      assert.deepEqual([r.error.code, r.error.message], ['BAD_URL', TEXT.BAD_REDIRECT], p);
    }
    assert.equal(web.log.length, 5, 'only the first hop of each was requested');
  });

  it('refuses other ports, logins, other schemes and things that are no address', async () => {
    for (const url of ['http://site.test:8080/', 'https://site.test:8443/', 'http://user:pw@site.test/', 'ftp://site.test/', 'file:///etc/passwd', 'gopher://site.test/', 'data:text/html,x', 'javascript:alert(1)', 'nonsense', '', null, 'http://', 'http://site test/']) {
      assert.equal(await codeOf(url), 'BAD_URL', String(url));
    }
    assert.equal(web.log.length, 0);
    web.page('site.test', '/', { body: 'ok' });
    assert.equal(await codeOf('https://site.test:80/'), null, 'both normal ports are fine with both schemes');
  });

  it('a failure never carries an address, a raw error or a stack', () => {
    const raw = Object.assign(new Error('connect ECONNREFUSED 10.2.3.4:80'), { code: 'ECONNREFUSED' });
    for (const [err, code] of [
      [raw, 'REFUSED'], [Object.assign(new Error('x 10.2.3.4'), { code: 'ECONNRESET' }), 'NETWORK'], [Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' }), 'TLS'],
      [Object.assign(new Error('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), 'TLS'], [Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'TLS'],
      [Object.assign(new Error('x'), { code: 'SSRF_DNS' }), 'DNS'], [Object.assign(new Error('x'), { code: 'SSRF_BLOCKED' }), 'PRIVATE'], [Object.assign(new Error('x'), { name: 'AbortError' }), 'TIMEOUT'], [undefined, 'NETWORK'], ['text', 'NETWORK'],
    ]) {
      const e = toFetchError(err);
      assert.equal(e.code, code);
      assert.deepEqual(e.toJSON(), { code, message: MESSAGES[code] });
    }
  });

  it('error sentences are plain copy: no dash used as a pause, no semicolon', () => {
    for (const s of [...Object.values(MESSAGES), ...Object.values(TEXT)]) {
      assert.doesNotMatch(s, /[\u2013\u2014;]| - /, s);
      for (const one of s.split(/(?<=\.) /)) assert.ok(one.split(' ').length <= 25, one);
    }
  });

  it('an unknown host is DNS', async () => {
    assert.equal(await codeOf('http://nowhere.test/'), 'DNS');
  });
});

describe('redirects', () => {
  it('follows by hand and records every hop', async () => {
    web.page('site.test', '/1', redirect('/2', 302)).page('site.test', '/2', redirect('https://www.site.test/3#part', 308)).page('www.site.test', '/3', { body: 'end' });
    const r = await fetchUrl('http://site.test/1#top');
    assert.equal(r.error, null);
    assert.equal(r.requestedUrl, 'http://site.test/1#top');
    assert.equal(r.finalUrl, 'https://www.site.test/3');
    assert.deepEqual(r.hops, [
      { url: 'http://site.test/1', status: 302, location: 'http://site.test/2' },
      { url: 'http://site.test/2', status: 308, location: 'https://www.site.test/3#part' },
      { url: 'https://www.site.test/3', status: 200, location: null },
    ]);
    assert.equal(r.body.toString(), 'end');
  });

  it('finds loops and stops after 8 redirects', async () => {
    web.page('site.test', '/a', redirect('/b')).page('site.test', '/b', redirect('/a'));
    const loop = await fetchUrl('http://site.test/a');
    assert.deepEqual([loop.error.code, loop.error.message, loop.hops.length], ['TOO_MANY_REDIRECTS', TEXT.LOOP, 2]);
    for (let i = 0; i < 12; i += 1) web.page('long.test', `/${i}`, redirect(`/${i + 1}`));
    const long = await fetchUrl('http://long.test/0');
    assert.deepEqual([long.error.code, long.hops.length], ['TOO_MANY_REDIRECTS', 9]);
    web.page('long.test', '/8', { body: 'made it' });
    assert.equal((await fetchUrl('http://long.test/0')).error, null, 'exactly 8 is fine');
  });

  it('a 3xx without a Location is an answer, and a broken Location is an error', async () => {
    web.page('site.test', '/304', { status: 304 }).page('site.test', '/none', { status: 301 }).page('site.test', '/bad', redirect('http://%zz'));
    assert.deepEqual([(await fetchUrl('http://site.test/304')).status, (await fetchUrl('http://site.test/none')).status], [304, 301]);
    assert.equal(await codeOf('http://site.test/bad'), 'BAD_URL');
  });

  it('reads a Location with raw UTF-8 like a browser does', async () => {
    web.page('site.test', '/u', (req, res) => { res.writeHead(301, { location: Buffer.from('/caf\u00e9', 'utf8').toString('latin1') }); res.end(); });
    web.page('site.test', '/caf%C3%A9', { body: 'ok' });
    assert.equal((await fetchUrl('http://site.test/u')).finalUrl, 'http://site.test/caf%C3%A9');
  });
});

describe('what we send', () => {
  it('sends our own bot by default, the env string instead, and each vendor agent on request', async () => {
    web.page('site.test', '/', { body: 'ok' });
    const saved = process.env.PUBLIC_FETCH_USER_AGENT;
    try {
      delete process.env.PUBLIC_FETCH_USER_AGENT;
      await fetchUrl('http://site.test/');
      assert.equal(web.log.at(-1).headers['User-Agent'], DEFAULT_BOT_UA);
      process.env.PUBLIC_FETCH_USER_AGENT = 'Example/1.0';
      await fetchUrl('http://site.test/');
      assert.equal(web.log.at(-1).headers['User-Agent'], 'Example/1.0');
      process.env.PUBLIC_FETCH_USER_AGENT = 'bad\nheader';
      await fetchUrl('http://site.test/');
      assert.equal(web.log.at(-1).headers['User-Agent'], DEFAULT_BOT_UA, 'a value that would break every request is ignored');
      process.env.PUBLIC_FETCH_USER_AGENT = 'Example/1.0';
      await fetchUrl('http://site.test/', { as: 'gptbot' });
      assert.equal(web.log.at(-1).headers['User-Agent'], AGENTS.gptbot, 'the env string replaces only our own bot');
      assert.match(AGENTS.googlebot, /Googlebot\/2\.1/);
      assert.match(AGENTS.browser, /^Mozilla\/5\.0 \(Macintosh/);
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_FETCH_USER_AGENT;
      else process.env.PUBLIC_FETCH_USER_AGENT = saved;
    }
    const { headers } = web.log[0];
    assert.equal(headers.Host, 'site.test');
    assert.ok(!('Cookie' in headers) && !('Referer' in headers));
  });
});

describe('bodies', () => {
  const text = 'h\u00e9llo '.repeat(2000);
  it('unpacks gzip, br and both kinds of deflate', async () => {
    const forms = { gzip: zlib.gzipSync(text), br: zlib.brotliCompressSync(text), deflate: zlib.deflateSync(text) };
    for (const [enc, body] of Object.entries(forms)) web.page('site.test', `/${enc}`, { headers: { 'content-encoding': enc }, body });
    web.page('site.test', '/raw', { headers: { 'content-encoding': 'deflate' }, body: zlib.deflateRawSync(text) });
    for (const p of ['gzip', 'br', 'deflate', 'raw']) {
      const r = await fetchUrl(`http://site.test/${p}`);
      assert.deepEqual([r.error, r.truncated, r.body.toString()], [null, false, text], p);
    }
  });

  it('cuts a long body instead of failing, and counts unpacked bytes', async () => {
    web.page('site.test', '/big', { body: 'a'.repeat(5000) });
    web.page('site.test', '/bomb', { headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024)) });
    const big = await fetchUrl('http://site.test/big', { maxBytes: 1000 });
    assert.deepEqual([big.error, big.truncated, big.bytes, big.body.length], [null, true, 1000, 1000]);
    const bomb = await fetchUrl('http://site.test/bomb');
    assert.deepEqual([bomb.error, bomb.truncated, bomb.body.length], [null, true, fetcher.LIMITS.MAX_BODY_BYTES]);
    assert.equal((await fetchUrl('http://site.test/big', { maxBytes: 5000 })).truncated, false, 'exactly the limit is whole');
  });

  it('keeps what arrived when the body breaks, and survives an empty or unknown coding', async () => {
    web.page('site.test', '/cut', { headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(text).subarray(0, 60) });
    web.page('site.test', '/junk', { headers: { 'content-encoding': 'gzip' }, body: 'this is not gzip' });
    web.page('site.test', '/odd', { headers: { 'content-encoding': 'zstd' }, body: 'xx' });
    web.page('site.test', '/empty', { headers: { 'content-encoding': 'gzip' }, body: '' });
    web.page('site.test', '/drop', (req, res) => { res.writeHead(200, { 'content-length': '1000' }); res.write('some text'); setTimeout(() => req.socket.destroy(), 30); });
    web.page('site.test', '/hangup', (req) => req.socket.destroy());
    const cut = await fetchUrl('http://site.test/cut');
    assert.equal(cut.error, null);
    assert.equal(await codeOf('http://site.test/junk'), 'NETWORK');
    assert.deepEqual([(await fetchUrl('http://site.test/odd')).truncated, (await fetchUrl('http://site.test/empty')).bytes], [true, 0]);
    const drop = await fetchUrl('http://site.test/drop');
    assert.deepEqual([drop.error, drop.truncated, drop.body.toString()], [null, true, 'some text']);
    assert.equal(await codeOf('http://site.test/hangup'), 'NETWORK');
  });

  it('gives the body piece by piece and unpacks a .gz file when asked', async () => {
    web.page('site.test', '/f.gz', { headers: { 'content-type': 'application/octet-stream' }, body: zlib.gzipSync(text) });
    web.page('site.test', '/twice', { headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(zlib.gzipSync(text)) });
    for (const p of ['/f.gz', '/twice']) {
      const parts = [];
      const r = await fetchUrl(`http://site.test${p}`, { bodyOptions: () => ({ sniffGzip: true, onChunk: (c) => { parts.push(Buffer.from(c)); } }) });
      assert.deepEqual([r.gzipped, r.body.length, Buffer.concat(parts).toString()], [true, 0, text], p);
    }
    assert.equal((await fetchUrl('http://site.test/f.gz')).gzipped, false, 'not for normal pages');
  });

  it('wantBody false reads only status and headers', async () => {
    web.page('site.test', '/', { body: 'text' });
    const r = await fetchUrl('http://site.test/', { wantBody: () => false });
    assert.deepEqual([r.status, r.bytes], [200, 0]);
  });
});

describe('time limits', () => {
  const never = () => {};
  it('a server that never answers, or stops in the middle, is TIMEOUT', async () => {
    web.page('site.test', '/never', never);
    web.page('site.test', '/half', (req, res) => { res.writeHead(200); res.write('half'); });
    const t = Date.now();
    const [a, b] = await Promise.all([fetchUrl('http://site.test/never', { timeoutMs: 150 }), fetchUrl('http://site.test/half', { timeoutMs: 150 })]);
    assert.deepEqual([a.error.code, a.status, b.error.code, b.status], ['TIMEOUT', 0, 'TIMEOUT', 200]);
    assert.ok(Date.now() - t < 1500);
    assert.ok(!a.error.notStarted, 'it did leave our server');
    assert.equal(a.error.message, MESSAGES.TIMEOUT);
    const kept = await fetchUrl('http://site.test/half', { timeoutMs: 150, bodyOptions: () => ({ keepPartial: true }) });
    assert.deepEqual([kept.error, kept.truncated, kept.body.toString()], [null, true, 'half']);
  });

  it('the caller\'s deadline ends requests that run and requests that wait, and marks the ones that never left', async () => {
    for (let i = 0; i < 6; i += 1) web.page('slow.test', `/${i}`, never);
    const clock = fetcher.timer(200);
    const all = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => fetchUrl(`http://slow.test/${i}`, { signal: clock.signal })));
    clock.stop();
    assert.ok(all.every((r) => r.error.code === 'TIMEOUT'));
    assert.deepEqual(all.map((r) => !!r.error.notStarted), [false, false, false, true, true, true]);
    assert.deepEqual(all.map((r) => r.error.message), [0, 1, 2, 3, 4, 5].map((i) => (i < 3 ? TEXT.CUT_SHORT : TEXT.NOT_STARTED)), 'the website had less than its own time');
    assert.equal(web.log.length, 3);
    assert.deepEqual(fetcher._state(), { outbound: 0, waiting: 0, hosts: 0 }, 'every slot came back');
  });
});

describe('how many at once', () => {
  const after30 = (req, res) => setTimeout(() => res.end('ok'), 30);
  it('at most 3 to one host, more to different hosts', async () => {
    for (let i = 0; i < 9; i += 1) web.page('one.test', `/${i}`, after30);
    const r = await Promise.all([...Array(9).keys()].map((i) => fetchUrl(`http://one.test/${i}`)));
    assert.ok(r.every((x) => x.error === null));
    assert.equal(web.maxActive, 3);
    web.maxActive = 0;
    for (let i = 0; i < 9; i += 1) web.page(`h${i}.test`, '/', after30);
    await Promise.all([...Array(9).keys()].map((i) => fetchUrl(`http://h${i}.test/`)));
    assert.ok(web.maxActive > 3, `${web.maxActive}`);
  });

  it('at most 40 in the whole process', async () => {
    for (let i = 0; i < 50; i += 1) web.page(`p${i}.test`, '/', after30).dns.set(`p${i}.test`, [`93.184.216.${i + 1}`]);
    const r = await Promise.all([...Array(50).keys()].map((i) => fetchUrl(`http://p${i}.test/`)));
    assert.ok(r.every((x) => x.error === null));
    assert.ok(web.maxActive > 20 && web.maxActive <= 40, `${web.maxActive}`);
    assert.deepEqual(fetcher._state(), { outbound: 0, waiting: 0, hosts: 0 });
  });

  it('leaves a short gap between two starts on one host', async () => {
    fetcher._setDeps({ hostGapMs: 60 });
    try {
      const starts = [];
      for (let i = 0; i < 3; i += 1) web.page('gap.test', `/${i}`, (req, res) => { starts.push(Date.now()); res.end('ok'); });
      await Promise.all([0, 1, 2].map((i) => fetchUrl(`http://gap.test/${i}`)));
      assert.ok(starts[2] - starts[0] >= 100, `${starts[2] - starts[0]} ms`);
    } finally {
      fetcher._setDeps({ hostGapMs: 0 });
    }
  });
});
