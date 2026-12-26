/**
 * publicFetch against files and visitors that mean harm. The reader runs in
 * the process that serves paying customers, so nothing a stranger sends may
 * fill its memory, hold its event loop, keep its slots, or turn it on somebody
 * else's website. Each test is one hole that was open before 2026-12-26.
 * What the HTTP side adds (units, slow readers, forms) is in
 * publicFetchRoutes.test.js.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const dns = require('node:dns');
const { setMaxListeners } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createPublicWeb } = require('./helpers/publicWeb');
const publicFetch = require('../src/services/publicFetch');
const fetcher = require('../src/services/publicFetch/fetcher');
const pool = require('../src/services/publicFetch/parserPool');
const robots = require('../src/services/publicFetch/robots');
const sitemap = require('../src/services/publicFetch/sitemap');
const { parsePage } = require('../src/services/publicFetch/parsePage');
const { detectBotProtection } = require('../src/services/botProtection');
const { MESSAGES, TEXT } = require('../src/services/publicFetch/errors');

const web = createPublicWeb();
const NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
const ENV = ['PUBLIC_FETCH_REFUSED_HOSTS', 'PUBLIC_FETCH_HOST_PER_DAY', 'PUBLIC_FETCH_ADDRESS_PER_DAY'];
const clearEnv = () => { for (const k of ENV) delete process.env[k]; };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (test) => { for (let i = 0; i < 300 && !test(); i += 1) await sleep(10); };
const range = (n) => [...Array(n).keys()];
const redirect = (location) => ({ status: 302, headers: { location } });
const requestsTo = (host) => web.log.filter((l) => new URL(l.url).hostname === host).length;
/** Pages on hosts of their own, each on a server of its own. */
const ALL_FREE = [{ outbound: 0, waiting: 0, hosts: 0 }, { visitors: 0, addresses: 0, addressWaiting: 0 }];
const manyHosts = (name, n, answer) => range(n).map((i) => { web.page(`${name}${i}.test`, '/', answer).dns.set(`${name}${i}.test`, [`93.184.${name.length}.${i + 1}`]); return `http://${name}${i}.test/`; });

before(() => web.start());
after(async () => { clearEnv(); await web.stop(); });
beforeEach(() => { clearEnv(); web.reset(); fetcher._resetDnsCache(); fetcher._targets.day = ''; });

/** Runs `test` with a worker of our own: it answers the facts that `code` makes of (kind, job). */
async function withWorker(code, options, test) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfa-'));
  const file = path.join(dir, 'w.js');
  fs.writeFileSync(file, `const { parentPort } = require('worker_threads');
    parentPort.on('message', ({ id, kind, job }) => { ${code} });`);
  pool._drop();
  pool._setOptions({ file, ...options });
  try {
    return await test();
  } finally {
    pool._drop();
    pool._setOptions({ file: path.join(__dirname, '../src/services/publicFetch/parseWorker.js'), timeoutMs: pool.PARSE_TIMEOUT_MS });
    fs.rmSync(dir, { recursive: true });
  }
}

describe('memory: a small page never becomes a huge answer', () => {
  const pairs = (n) => `<link rel="canonical" href="a"><link rel="alternate" hreflang="en" href="b">`.repeat(n);

  it('ignores a base address of a million characters', async () => {
    const html = `<head><base href="https://evil.test/${'x'.repeat(1_000_000)}/">${pairs(100)}</head><p>Hi</p>`;
    const facts = parsePage({ bytes: Buffer.from(html), contentType: 'text/html', finalUrl: 'https://site.test/dir/', want: [] });
    assert.equal(facts.canonicals[0].href, 'https://site.test/dir/a');
    assert.ok(JSON.stringify(facts).length < 100_000);
    web.page('site.test', '/', { headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(html) });
    const { results } = await publicFetch.readPages(range(10).map((i) => `http://site.test/${i ? '?' : ''}`), { want: [] });
    assert.ok(JSON.stringify(results).length < 1_000_000);
  });

  it('an address too long to be one is empty, in the page and in the Link header', () => {
    const long = `https://site.test/${'x'.repeat(3000)}`;
    const facts = parsePage({
      bytes: Buffer.from(`<head><link rel="canonical" href="${long}"><link rel="alternate" hreflang="en" href="${long}"></head>`),
      contentType: 'text/html', finalUrl: 'https://site.test/', linkHeader: `<${long}>; rel="canonical", <${long}>; rel="alternate"; hreflang="de"`, want: [],
    });
    assert.deepEqual(facts.canonicals.map((c) => c.href), ['', '']);
    assert.deepEqual(facts.hreflang.map((c) => c.href), ['', '']);
    assert.ok(facts.canonicals.every((c) => c.raw.startsWith('https://site.test/xxx')), 'the tool can still show how it starts');
  });

  it('whatever is multiplied on the way stops in the worker, and one call has a limit too', async () => {
    const facts = (chars) => `const facts = { isHtml: true, canonicals: [], pad: 'x'.repeat(${chars}) }; parentPort.postMessage({ id, facts, size: ${chars} });`;
    manyHosts('big', 4, { body: 'x' });
    const urls = range(4).map((i) => `http://big${i}.test/`);
    await withWorker(facts(4_900_000), {}, async () => {
      const { results } = await publicFetch.readPages(urls);
      assert.deepEqual(results.map((r) => r.error?.code ?? 'ok').sort(), ['TOO_LARGE', 'TOO_LARGE', 'ok', 'ok'], '12 million characters for one call');
    });
    // The real worker: a base of 2,000 characters in front of every link and image.
    const html = `<base href="https://site.test/${'y'.repeat(1900)}/">${range(60_000).map((i) => `<a href="${i}">\u0001\u0001</a><img src="${i}">`).join('')}`;
    const got = await pool.parseInWorker({ bytes: Buffer.from(html), contentType: 'text/html', finalUrl: 'https://site.test/', want: ['links', 'images', 'text'] }).then((f) => JSON.stringify(f).length, (e) => e.code);
    assert.equal(got, 'TOO_LARGE');
  });

  it('the robots.txt cache holds our own rules only, and never more than its limit', async () => {
    const open = (host, body) => { web.page(host, '/', { body: 'ok' }).page(host, '/robots.txt', { headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' }, body: zlib.gzipSync(body) }); return `http://${host}/`; };
    const others = 'user-agent:a\nallow:/\n'.repeat(24_000);
    const { results } = await publicFetch.readStatuses(range(20).map((i) => open(`o${i}.test`, others)), { obeyRobots: true });
    assert.ok(results.every((r) => r.status === 200));
    assert.ok(robots._cached().chars < 10_000, `${robots._cached().chars} characters for 20 files of 500 KB`);
    // Rules for everybody are ours too. Each file keeps about 450,000 characters.
    const ours = `User-agent: *\n${range(8000).map((i) => `Disallow: /${String(i).padStart(50, 'p')}\n`).join('')}`;
    for (const from of [0, 25]) await publicFetch.readStatuses(range(25).map((i) => open(`p${from + i}.test`, ours)), { obeyRobots: true });
    const { files, chars } = robots._cached();
    assert.ok(chars <= robots.CACHE_MAX_CHARS && chars > robots.CACHE_MAX_CHARS / 2, `${chars}`);
    assert.ok(files < 70, `${files}`);
    const [first] = (await publicFetch.readStatuses([`http://p49.test/${String(7999).padStart(50, 'p')}`], { obeyRobots: true })).results;
    assert.equal(first.error.code, 'ROBOTS', 'the last rule of a long honest file still counts');
  });
});

describe('slots: every request gives its slot back', () => {
  it('"101 Switching Protocols" is an error at once', async () => {
    web.page('up.test', '/', (req) => { req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'); });
    const t = Date.now();
    const r = await fetcher.fetchUrl('http://up.test/');
    assert.deepEqual([r.error.code, fetcher._state()], ['NETWORK', { outbound: 0, waiting: 0, hosts: 0 }]);
    assert.ok(Date.now() - t < 1000);
    web.page('ok.test', '/', { headers: { connection: 'upgrade', upgrade: 'h2c' }, body: 'fine' });
    assert.equal((await fetcher.fetchUrl('http://ok.test/')).body.toString(), 'fine', 'a normal answer that offers an upgrade is fine');
  });

  it('a hop that hangs for any other reason ends with its time', async () => {
    fetcher._setDeps({ resolver: () => new Promise(() => {}) });
    try {
      const r = await fetcher.fetchUrl('http://hang.test/', { timeoutMs: 100 });
      assert.deepEqual([r.error.code, fetcher._state().outbound], ['TIMEOUT', 0]);
      assert.ok(r.ms < 2500, `${r.ms}`);
    } finally { await web.stop(); await web.start(); }
  });

  it('one visitor cannot hold them all, and free ones go round', async () => {
    const slow = manyHosts('dead', 30, () => {});
    const fine = manyHosts('ok', 1, { body: 'ok' });
    const stop = new AbortController();
    const hold = range(3).map(() => publicFetch.readStatuses(slow.splice(0, 10), { visitor: 'a', signal: stop.signal }));
    await until(() => web.log.length >= 10);
    await sleep(50);
    assert.deepEqual([fetcher._state().outbound, web.log.length], [10, 10]);
    const t = Date.now();
    const { results } = await publicFetch.readStatuses(fine, { visitor: 'b' });
    assert.equal(results[0].status, 200);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
    stop.abort();
    await Promise.all(hold);
    assert.deepEqual([fetcher._state(), fetcher._busy()], ALL_FREE);
  });

  it('a busy server: one visitor gets 3 places on it, and who waits holds no slot', async () => {
    const dead = range(10).map((i) => { web.page(`dead${i}.test`, '/', () => {}); return `http://dead${i}.test/`; });
    web.page('honest.test', '/', { body: 'ok' });
    const stop = new AbortController();
    const hold = publicFetch.readStatuses(dead, { visitor: 'a', signal: stop.signal });
    await until(() => web.log.length >= 3 && fetcher._busy().addressWaiting === 7);
    assert.deepEqual([web.log.length, fetcher._state(), fetcher._busy().addressWaiting], [3, { outbound: 3, waiting: 0, hosts: 3 }, 7]);
    const t = Date.now();
    const { results } = await publicFetch.readStatuses(['http://honest.test/'], { visitor: 'b' });
    assert.equal(results[0].status, 200);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
    stop.abort();
    assert.equal((await hold).unused, 7);
    assert.deepEqual([fetcher._state(), fetcher._busy()], ALL_FREE);
  });

  it('waiting behind other visitors does not use up the time of the page, of robots.txt or of a redirect', async () => {
    const later = (ms, body) => (req, res) => { setTimeout(() => res.end(body), ms); };
    const busy = range(fetcher.LIMITS.PER_ADDRESS).map((i) => { web.page(`busy${i}.test`, '/', later(900, 'x')); return fetcher.fetchUrl(`http://busy${i}.test/`, { visitor: `v${i % 7}` }); });
    await until(() => web.log.length === busy.length);
    web.page('mine.test', '/', later(250, 'mine')).page('mine.test', '/robots.txt', later(250, 'User-agent: *'));
    web.page('elsewhere.test', '/', redirect('http://mine.test/')).dns.set('elsewhere.test', ['93.184.216.40']);
    const o = { timeoutMs: 500, visitor: 'me' };
    const [page, file, moved] = await Promise.all([fetcher.fetchUrl('http://mine.test/', o), robots.fetchRobots('http://mine.test', o), fetcher.fetchUrl('http://elsewhere.test/', o)]);
    assert.deepEqual([page.error, page.body.toString(), file.status, moved.error, moved.hops.length], [null, 'mine', 200, null, 2]);
    assert.ok(page.ms >= 240 && page.ms < 500, `${page.ms} ms is the time of the website alone`);
    assert.ok((await Promise.all(busy)).every((r) => r.status === 200));
    assert.deepEqual([fetcher._state(), fetcher._busy()], ALL_FREE);
  });

  it('a name with two servers waits for both of them', async () => {
    const [X, Y] = ['93.184.216.50', '93.184.216.51'];
    const ended = [];
    const get = (name, addresses, ms) => {
      web.page(`${name}.test`, '/', (req, res) => { setTimeout(() => res.end('x'), ms); }).dns.set(`${name}.test`, addresses);
      return fetcher.fetchUrl(`http://${name}.test/`, { visitor: 'a' }).then((r) => { if (!r.error) ended.push(name); });
    };
    const busy = [get('x1', [X], 150), get('x2', [X], 500), get('x3', [X], 500), get('y1', [Y], 600), get('y2', [Y], 900), get('y3', [Y], 900)];
    await until(() => web.log.length === 6);
    await Promise.all([...busy, get('both', [X, Y], 0), get('only', [X], 0)]);
    assert.deepEqual([ended.length, ...ended.slice(0, 2)], [8, 'x1', 'only'], 'the free place on the first server goes to the next one in line');
    assert.ok(ended.indexOf('both') > ended.indexOf('y1'), ended.join(' '));
    assert.deepEqual([fetcher._state(), fetcher._busy()], ALL_FREE);
  });
});

describe('names are asked for without the shared threads of the process', () => {
  /**
   * A name server on this machine. Names have one IPv4 address, but "dead"
   * never gets an answer, "half" none about IPv6, "slow" needs 2.5 s for the
   * first one, "gone" does not exist and "broken" is an error of the server.
   */
  async function nameServer() {
    const socket = dgram.createSocket('udp4');
    const readyAt = new Map();
    socket.on('message', (q, from) => {
      let end = 12;
      while (q[end]) end += q[end] + 1;
      const name = q.toString('latin1', 13, end);
      const wantsV4 = q.readUInt16BE(end + 1) === 1;
      if (name.startsWith('dead') || (name.startsWith('half') && !wantsV4)) return;
      const code = name.startsWith('gone') ? 3 : name.startsWith('broken') ? 2 : 0;
      const found = wantsV4 && !code;
      const head = Buffer.from([q[0], q[1], 0x81, 0x80 + code, 0, 1, 0, found ? 1 : 0, 0, 0, 0, 0]);
      const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34]);
      const reply = Buffer.concat([head, q.subarray(12, end + 5), ...(found ? [answer] : [])]);
      if (!readyAt.has(name)) readyAt.set(name, Date.now() + (name.startsWith('slow') ? 2500 : 0));
      setTimeout(() => socket.send(reply, from.port, from.address), readyAt.get(name) - Date.now());
    });
    await new Promise((resolve) => { socket.bind(0, '127.0.0.1', resolve); });
    return socket;
  }

  it('never calls dns.lookup, waits for a slow name server, ends a dead name inside five seconds, and needs only one kind of address', async () => {
    const server = await nameServer();
    const saved = [dns.lookup, dns.promises.lookup, fetcher._dnsResolver.getServers()];
    let lookups = 0;
    let pinned = null;
    let tryMs = 0;
    fetcher._resetDeps();
    fetcher._setDeps({
      hostGapMs: 0,
      httpRequest: (options) => { tryMs = options.autoSelectFamilyAttemptTimeout; options.lookup(options.hostname, { all: false }, (e, address) => { pinned = address; }); throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); },
    });
    fetcher._dnsResolver.setServers([`127.0.0.1:${server.address().port}`]);
    dns.lookup = (...a) => { lookups += 1; return saved[0](...a); };
    dns.promises.lookup = (...a) => { lookups += 1; return saved[1](...a); };
    try {
      const ask = async (name) => {
        const t = Date.now();
        const { error } = await fetcher.fetchUrl(`http://${name}.example/`, { visitor: 'v' });
        return { code: error.code, message: error.message, ms: Date.now() - t };
      };
      // A name server that answers fast is given less time for each question after that.
      for (const i of range(20)) await ask(`good${i}`);
      assert.deepEqual([pinned, tryMs], ['93.184.216.34', 2000], 'IPv4 only is enough, and it gets 2 s to connect');
      const [half, slow, gone, broken, ...dead] = await Promise.all(['half', 'slow', 'gone', 'broken', ...range(5).map((i) => `dead${i}`)].map(ask));
      assert.equal(half.code, 'REFUSED');
      assert.ok(half.ms < 1000, `${half.ms} ms: nobody answered the question about IPv6`);
      assert.deepEqual([slow.code, slow.ms >= 2400], ['REFUSED', true], 'the name was found');
      assert.deepEqual([gone.code, gone.message], ['DNS', MESSAGES.DNS]);
      for (const one of [broken, ...dead]) assert.deepEqual([one.code, one.message], ['DNS', TEXT.NAME_SERVER], 'not a word about typos');
      assert.ok(dead.every((r) => r.ms < 5500), JSON.stringify(dead));
      assert.equal(lookups, 0);
    } finally {
      [dns.lookup, dns.promises.lookup] = saved;
      await web.stop();
      await web.start();
      server.close();
      // This throws while a question is still open: the last try may end a moment after we stopped waiting.
      let restored = false;
      while (!restored) { try { fetcher._dnsResolver.setServers(saved[2]); restored = true; } catch { await sleep(50); } }
    }
  });
});

describe('when our own questions reach no name server', () => {
  it('does not believe the names of a visitor: dead ones in a fresh process never lead to the shared threads', async () => {
    const socket = dgram.createSocket('udp4'); // says "no such name" about every name but the dead ones
    socket.on('message', (q, from) => {
      if (q.toString('latin1', 13, 17) !== 'dead') socket.send(Buffer.concat([q.subarray(0, 2), Buffer.from([0x81, 0x83]), q.subarray(4)]), from.port, from.address);
    });
    await new Promise((resolve) => { socket.bind(0, '127.0.0.1', resolve); });
    const saved = [dns.promises.lookup, fetcher._dnsResolver.getServers(), { ...fetcher._dnsSystem }];
    let lookups = 0;
    fetcher._resetDeps();
    fetcher._dnsResolver.setServers([`127.0.0.1:${socket.address().port}`]);
    Object.assign(fetcher._dnsSystem, { until: 0, heard: false });
    dns.promises.lookup = (...a) => { lookups += 1; return saved[0](...a); };
    try {
      const answers = await Promise.all(range(4).map((i) => fetcher.fetchUrl(`http://dead${i}.example/`, { visitor: 'v' })));
      assert.deepEqual(answers.map((r) => r.error.message), range(4).map(() => TEXT.NAME_SERVER));
      await sleep(600); // the last question may end after we stopped waiting
      assert.deepEqual([fetcher._dnsSystem.until, fetcher._dnsSystem.heard, lookups], [0, true, 0]);
    } finally {
      [dns.promises.lookup] = saved;
      Object.assign(fetcher._dnsSystem, saved[2]);
      await web.stop();
      await web.start();
      socket.close();
      let restored = false;
      while (!restored) { try { fetcher._dnsResolver.setServers(saved[1]); restored = true; } catch { await sleep(50); } }
    }
  });


  it('uses the lookup of the system for a minute, one at a time, drops names that waited too long, and still refuses private addresses', async () => {
    const saved = [dns.promises.lookup, fetcher._dnsResolver.getServers(), { ...fetcher._dnsSystem }, console.warn];
    const asked = [];
    const warned = [];
    let busy = 0;
    let most = 0;
    fetcher._resetDeps();
    fetcher._setDeps({ hostGapMs: 0, httpRequest: () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } });
    fetcher._dnsResolver.setServers(['127.0.0.1:1']); // nobody listens there
    Object.assign(fetcher._dnsSystem, { until: 0, heard: true });
    console.warn = (text) => warned.push(text);
    dns.promises.lookup = async (name) => {
      asked.push(name);
      busy += 1;
      most = Math.max(most, busy);
      await sleep(20);
      busy -= 1;
      if (name.startsWith('gone')) throw Object.assign(new Error('x'), { code: 'ENOTFOUND' });
      if (name.startsWith('later')) throw Object.assign(new Error('x'), { code: 'EAI_AGAIN' });
      return [{ address: name.startsWith('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }];
    };
    try {
      const ask = async (name) => { const { error } = await fetcher.fetchUrl(`http://${name}.example/`, { visitor: 'v' }); return [error.code, error.message]; };
      assert.equal((await ask('good'))[0], 'REFUSED', 'the name was found, and the site itself refuses');
      const answers = await Promise.all(['inside', 'gone', 'later', 'a', 'b', 'c'].map(ask));
      assert.deepEqual(answers.map((a) => a[0]), ['PRIVATE', 'DNS', 'DNS', 'REFUSED', 'REFUSED', 'REFUSED']);
      assert.deepEqual([answers[1][1], answers[2][1]], [MESSAGES.DNS, TEXT.NAME_SERVER]);
      assert.deepEqual([asked.length, most, warned.length], [7, 1, 1]);
      assert.ok(fetcher._dnsSystem.until > Date.now() + 50_000);
      fetcher._dnsSystem.waitMs = 10; // each lookup takes 20 ms, and nobody listens after 10
      assert.deepEqual((await Promise.all(['d', 'e', 'f'].map(ask))).map((a) => a[0]), ['REFUSED', 'DNS', 'DNS']);
      assert.equal(asked.length, 8);
    } finally {
      [dns.promises.lookup] = saved;
      console.warn = saved[3];
      Object.assign(fetcher._dnsSystem, saved[2]);
      await web.stop();
      await web.start();
      let restored = false;
      while (!restored) { try { fetcher._dnsResolver.setServers(saved[1]); restored = true; } catch { await sleep(50); } }
    }
  });

  it('a name with very many addresses uses eight of them, after all are checked', async () => {
    fetcher._setDeps({ resolver: async (host) => [...range(3000).map((i) => ({ address: `93.184.${i >> 8}.${i & 255}`, family: 4 })), ...(host.startsWith('mixed') ? [{ address: '127.0.0.1', family: 4 }] : [])] });
    let offered = null;
    fetcher._setDeps({ httpRequest: (options) => { options.lookup(options.hostname, { all: true }, (e, list) => { offered = list; }); throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } });
    try {
      assert.equal((await fetcher.fetchUrl('http://many.example/', { visitor: 'v' })).error.code, 'REFUSED');
      await sleep(5); // the lookup answers one tick later
      assert.equal(offered.length, 8);
      assert.equal((await fetcher.fetchUrl('http://mixed.example/', { visitor: 'v' })).error.code, 'PRIVATE');
    } finally {
      await web.stop();
      await web.start();
    }
  });
});

describe('the event loop: long work is done in a thread', () => {
  it('a sitemap is never scanned on the main thread, and has a limit for its reading time', async () => {
    const { write } = sitemap.SitemapReader.prototype;
    sitemap.SitemapReader.prototype.write = () => { throw new Error('scanned on the main thread'); };
    try {
      const file = `<urlset ${NS}><!-- ${'x'.repeat(3_000_000)} --><url><loc><![CDATA[http://site.test/a]]></loc></url></urlset>`;
      web.page('site.test', '/s.xml', { body: file });
      const { facts } = await publicFetch.readSitemap('http://site.test/s.xml');
      assert.deepEqual([facts.error, facts.entries.map((e) => e.loc)], [null, ['http://site.test/a']]);
      assert.ok(!facts.problems.some((p) => p.code === 'BROKEN_XML'), 'an honest file with a very long comment is fine');
      const slow = await publicFetch.readSitemap('http://site.test/s.xml', { workMs: 0 });
      assert.deepEqual([slow.facts.error.code, slow.facts.entries], ['TOO_LARGE', []]);
      const again = await publicFetch.readSitemap('http://site.test/s.xml');
      assert.equal(again.facts.total, 1, 'the next file is read');
    } finally { sitemap.SitemapReader.prototype.write = write; }
  });

  it('a tag that never ends stops the read after 64 KB, also when it arrives byte by byte', async () => {
    let sent = 0;
    web.page('site.test', '/s.xml', (req, res) => {
      res.write(`<urlset ${NS}><a ${'"" '.repeat(20_000)}`);
      const drip = setInterval(() => { sent += 1; res.write('"" '.repeat(2000)); }, 2);
      res.on('close', () => clearInterval(drip));
    });
    const { facts } = await publicFetch.readSitemap('http://site.test/s.xml');
    assert.deepEqual([facts.kind, facts.problems.some((p) => p.code === 'BROKEN_XML')], ['urlset', true]);
    assert.ok(sent < 200, `${sent}`);
  });

  it('a long robots.txt goes to a worker, a normal one does not', async () => {
    const bots = robots.BOT_TOKENS.map((t) => `User-agent: ${t}\n`).join('');
    const long = `${bots}Disallow: /x\n${'Allow:/\u00e9\n'.repeat(45_000)}Sitemap: http://site.test/s.xml\n`;
    web.page('site.test', '/', { body: 'x' }).page('site.test', '/robots.txt', { body: long }).page('small.test', '/', { body: 'x' }).page('small.test', '/robots.txt', { body: 'User-agent: *\nDisallow: /a' });
    const { facts } = await publicFetch.readSite('http://site.test');
    assert.deepEqual([facts.robots.bots.gptbot, facts.robots.sitemaps], [{ allowed: true, partial: true, group: 'gptbot', rule: null }, ['http://site.test/s.xml']]);
    await withWorker("parentPort.postMessage({ id, facts: kind === 'page' ? { isHtml: true, canonicals: [] } : kind === 'robotsFile' ? { bots: { seen: 'worker' }, sitemaps: [] } : { rules: '-/', allowed: false } });", {}, async () => {
      assert.deepEqual((await publicFetch.readSite('http://site.test')).facts.robots.bots, { seen: 'worker' });
      assert.equal((await publicFetch.readSite('http://small.test')).facts.robots.bots.gptbot.group, '*');
      const { results } = await publicFetch.readStatuses(['http://site.test/', 'http://small.test/'], { obeyRobots: true });
      assert.deepEqual(results.map((r) => r.error?.code ?? 'ok'), ['ROBOTS', 'ok']);
    });
  });

  it('a long robots.txt that cannot be read in time is an error, not "all bots allowed"', async () => {
    web.page('site.test', '/', { body: 'x' }).page('site.test', '/robots.txt', { body: `User-agent: *\n${'Disallow: /\n'.repeat(5000)}` });
    await withWorker("if (kind === 'robotsFile') for (;;) {}", { timeoutMs: 200 }, async () => {
      const { facts } = await publicFetch.readSite('http://site.test');
      assert.deepEqual([facts.error.code, facts.robots.bots], ['TOO_LARGE', {}]);
    });
  });

  it('bots that share a group share one evaluation', () => {
    const shared = robots.BOT_TOKENS.map((t) => `User-agent: ${t}\n`).join('');
    const rules = `${'Allow:/\u00e9\n'.repeat(20_000)}Disallow: /$\n`;
    const time = (text) => { const t = performance.now(); const out = robots.botRules(text, 200); return [performance.now() - t, out]; };
    time(`User-agent: gptbot\n${rules}`);
    const [one] = time(`User-agent: gptbot\n${rules}`);
    const [all, out] = time(shared + rules);
    assert.ok(all < one * 6 + 20, `${all.toFixed(0)} ms for 18 bots, ${one.toFixed(0)} ms for one`);
    assert.deepEqual([out.gptbot, out.ccbot.group], [{ allowed: false, partial: false, group: 'gptbot', rule: 'Disallow: /$' }, 'ccbot']);
  });

  it('the title of a block page is found with plain searches', async () => {
    const hostile = '<title '.repeat(4300);
    manyHosts('t', 25, { status: 503, body: hostile });
    const t = performance.now();
    const { results } = await publicFetch.readStatuses(range(25).map((i) => `http://t${i}.test/`));
    assert.ok(results.every((r) => r.status === 503 && !r.blocked));
    assert.ok(performance.now() - t < 2500, `${(performance.now() - t).toFixed(0)} ms for 25 pages`);
    const none = { get: () => undefined };
    assert.ok(detectBotProtection(503, none, '<html><TITLE lang="en">\n Just a moment... </title>'));
    assert.ok(!detectBotProtection(503, none, '<title>Just a moment...'), 'as before: a title without its end is none');
    assert.ok(!detectBotProtection(503, none, '<title>Down for repairs</title>'));
  });
});

describe('the parse line', () => {
  const job = (s, o) => pool.parseInWorker({ bytes: Buffer.from(s) }, o).then((f) => f.ok, (e) => e.code);
  const SLOW = "const s = Buffer.from(job.bytes).toString(); if (s === 'loop') for (;;) {} setTimeout(() => parentPort.postMessage({ id, facts: { ok: s } }), 5);";

  it('drops the pages of a call that has ended, waiting or running', async () => {
    await withWorker(SLOW, { timeoutMs: 60_000 }, async () => {
      const left = new AbortController();
      setMaxListeners(0, left.signal);
      const all = range(30).map(() => job('loop', { visitor: 'a', signal: left.signal }));
      await sleep(100);
      const other = job('b', { visitor: 'b' });
      left.abort();
      assert.deepEqual([...new Set(await Promise.all(all))], ['TIMEOUT']);
      assert.equal(await other, 'b');
      assert.deepEqual([pool._state().waiting, pool._state().bytes, pool._state().visitors], [0, 0, 0]);
    });
  });

  it('takes the visitors in turn', async () => {
    await withWorker(SLOW, { timeoutMs: 60_000 }, async () => {
      const done = [];
      const note = (name) => () => done.push(name);
      const a = range(20).map((i) => job('a', { visitor: 'a' }).then(note(`a${i}`)));
      const b = job('b', { visitor: 'b' }).then(note('b'));
      await Promise.all([...a, b]);
      assert.ok(done.indexOf('b') < 6, done.join(' '));
    });
  });

  it('keeps a part of the line for visitors with little in it', async () => {
    await withWorker(SLOW, { timeoutMs: 60_000 }, async () => {
      const left = new AbortController();
      setMaxListeners(0, left.signal);
      const send = (visitor, text) => pool.parseInWorker({ bytes: Buffer.from(text) }, { visitor, signal: left.signal }).catch((e) => e.message);
      const many = ['a', 'b', 'c', 'd', 'e'].flatMap((v) => range(pool.LINE.VISITOR_JOBS).map(() => send(v, 'loop')));
      const full = pool._state().waiting;
      const honest = range(10).map(() => send('new', 'x'));
      assert.deepEqual([full < pool.LINE.JOBS, pool._state().waiting], [true, full + 10], 'all ten pages of a new visitor stand in the line');
      left.abort();
      const busy = (list) => list.filter((m) => /very busy/.test(m)).length;
      assert.ok(busy(await Promise.all(many)) > 100, 'the others were told that we are busy');
      assert.equal(busy(await Promise.all(honest)), 0);
    });
  });

  it('has a limit per visitor, so others still get in', async () => {
    await withWorker(SLOW, { timeoutMs: 60_000 }, async () => {
      const left = new AbortController();
      setMaxListeners(0, left.signal);
      const mine = range(pool.LINE.VISITOR_JOBS + 10).map(() => pool.parseInWorker({ bytes: Buffer.from('loop') }, { visitor: 'a', signal: left.signal }).catch((e) => e.message));
      const big = Buffer.alloc(20 * 1024 * 1024);
      const heavy = range(4).map(() => pool.parseInWorker({ bytes: big }, { visitor: 'c', signal: left.signal }).catch((e) => e.message));
      const other = pool.parseInWorker({ bytes: Buffer.from('b') }, { visitor: 'b', signal: left.signal }).catch((e) => e.message);
      await sleep(20);
      assert.ok(pool._state().waiting <= pool.LINE.VISITOR_JOBS + 3 && pool._state().bytes <= pool.LINE.VISITOR_BYTES + 1000, JSON.stringify(pool._state()));
      left.abort();
      const busy = (list) => list.filter((m) => /very busy/.test(m)).length;
      assert.deepEqual([busy(await Promise.all(mine)), busy(await Promise.all(heavy)), busy([await other])], [8, 2, 0]);
    });
  });

  it('gives up on a page nested without end right away, for /status too, but not on a sloppy one', async () => {
    web.page('site.test', '/deep', { body: '<div>'.repeat(200_000) });
    const t = Date.now();
    const pages = await publicFetch.readPages(['http://site.test/deep']);
    const status = await publicFetch.readStatuses(['http://site.test/deep']);
    assert.deepEqual([pages.results[0].error.code, status.results[0].error.code], ['TOO_LARGE', 'TOO_LARGE']);
    assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
    const sloppy = `<title>Hi</title><ul>${'<li><a href="/x">text'.repeat(3000)}</ul>${'<p><b>word'.repeat(3000)}`;
    assert.deepEqual(parsePage({ bytes: Buffer.from(sloppy), contentType: 'text/html', finalUrl: 'https://site.test/', want: [] }).titles, ['Hi']);
  });
});

describe('traffic', () => {
  it('a compressed body that never gives a byte is stopped by what arrives', async () => {
    let sent = 0;
    web.page('site.test', '/', (req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      const empty = Buffer.concat(range(3000).map(() => zlib.gzipSync('')));
      const more = () => { while (!res.destroyed && sent < 200e6 && res.write(empty)) sent += empty.length; sent += empty.length; };
      res.on('drain', more);
      more();
    });
    const r = await fetcher.fetchUrl('http://site.test/');
    assert.equal(r.error.code, 'TOO_LARGE');
    assert.ok(sent < 30e6, `${sent} bytes for a page of at most 3 MB`);
    // Bytes that cannot be made smaller are a little longer when "compressed": still an honest page.
    const noise = Buffer.from(range(400_000).map((i) => (i * 7919 + (i >> 3) * 31) % 251));
    web.page('site.test', '/n', { headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync(noise, { level: 0 }) });
    assert.equal((await fetcher.fetchUrl('http://site.test/n')).bytes, 400_000);
  });

  it('a sitemap answer is counted as it is sent: control characters, long addresses and letters of three bytes', async () => {
    web.page('site.test', '/c.txt', { body: `http://site.test/ok\n${`http://site.test/${'\u0001'.repeat(900)}\n`.repeat(20_000)}` });
    const control = (await publicFetch.readSitemap('http://site.test/c.txt')).facts;
    assert.deepEqual([control.total, control.entries, control.truncated], [20_001, [{ loc: 'http://site.test/ok' }], false]);
    assert.ok(JSON.stringify(control).length < 2000);
    assert.equal(control.problems.find((p) => p.code === 'BAD_URL').count, 20_000);

    web.page('site.test', '/l.txt', { body: `http://site.test/${'x'.repeat(3000)}\nhttp://site.test/b` });
    const long = (await publicFetch.readSitemap('http://site.test/l.txt')).facts;
    assert.deepEqual(long.entries.map((e) => [e.loc.length, e.cut]), [[2048, true], [18, undefined]]);

    web.page('site.test', '/u.txt', { body: range(20_000).map((i) => `http://site.test/${i}${'\u4e00'.repeat(300)}`).join('\n') });
    const wide = (await publicFetch.readSitemap('http://site.test/u.txt')).facts;
    assert.ok(Buffer.byteLength(JSON.stringify(wide)) < 6.1 * 1024 * 1024);
    assert.deepEqual([wide.truncated, wide.total], [true, 20_000]);
  });
});

describe("somebody else's website", () => {
  it('many names on one server count together: 3 at once for one visitor, 20 for all', async () => {
    let now = 0;
    let most = 0;
    for (const i of range(50)) web.page(`n${i}.test`, '/', (req, res) => { now += 1; most = Math.max(most, now); setTimeout(() => { now -= 1; res.end('ok'); }, 20); });
    const list = (from, n) => range(n).map((i) => `http://n${from + i}.test/`);
    const one = await publicFetch.readStatuses(list(0, 10), { visitor: 'a' });
    assert.deepEqual([most, one.results.every((r) => r.status === 200)], [3, true]);
    const all = await Promise.all(range(10).map((v) => publicFetch.readStatuses(list(v * 5, 5), { visitor: `v${v}` })));
    assert.ok(all.every((c) => c.results.every((r) => r.status === 200)));
    assert.ok(most > 10 && most <= 20, `${most} at once`);
  });

  it('/site opens the sitemaps of the site itself, at most 5, and names the ones it did not check', async () => {
    const mine = range(8).map((i) => `http://cdn.site.test/${i}.xml`);
    const lines = ['http://victim.test/search?q=1', ...mine, 'http://site.test.victim.test/'];
    web.page('site.test', '/', { body: 'x' }).page('victim.test', '*', { body: 'x' }).page('cdn.site.test', '*', { body: '<urlset/>' });
    web.page('site.test', '/robots.txt', { body: lines.map((l) => `Sitemap: ${l}`).join('\n') });
    const { facts } = await publicFetch.readSite('http://site.test');
    assert.equal(requestsTo('victim.test'), 0);
    assert.deepEqual(facts.sitemaps.map((m) => m.url), mine.slice(0, 5));
    assert.deepEqual(facts.sitemapsNotChecked, [lines[0], ...mine.slice(5), lines[9]]);
    assert.deepEqual(facts.robots.sitemaps, lines, 'the list in the file stays complete');
    web.page('shop.co.uk', '/', { body: 'x' }).page('shop.co.uk', '/robots.txt', { body: 'Sitemap: http://victim.co.uk/s.xml' });
    assert.deepEqual((await publicFetch.readSite('http://shop.co.uk')).facts.sitemapsNotChecked, ['http://victim.co.uk/s.xml']);
  });

  it('redirects between two sites end soon, a login that comes back is fine', async () => {
    let n = 0;
    const next = () => { n += 1; return n; };
    web.page('evil.test', '*', (req, res) => { res.writeHead(302, { location: `http://victim.test/${next()}` }); res.end(); });
    web.page('victim.test', '*', (req, res) => { res.writeHead(302, { location: `http://evil.test/${next()}` }); res.end(); });
    const r = await fetcher.fetchUrl('http://evil.test/');
    assert.deepEqual([r.error.code, requestsTo('victim.test')], ['TOO_MANY_REDIRECTS', 2]);
    web.page('app.test', '/', redirect('http://login.test/')).page('login.test', '/', redirect('http://app.test/in')).page('app.test', '/in', { body: 'in' });
    assert.equal((await fetcher.fetchUrl('http://app.test/')).status, 200);
  });

  it('one /site call stops after 40 requests', async () => {
    let n = 0;
    web.page('site.test', '/', { body: 'x' }).page('site.test', '/robots.txt', { body: range(5).map((i) => `Sitemap: http://site.test/m${i}`).join('\n') });
    web.page('site.test', '*', (req, res) => { n += 1; res.writeHead(302, { location: `/r${n}` }); res.end(); });
    await publicFetch.readSite('http://site.test');
    assert.ok(web.log.length <= 40 && web.log.length > 30, `${web.log.length} requests`);
  });

  it('one website and one server have a limit for the day, and the units come back', async () => {
    process.env.PUBLIC_FETCH_HOST_PER_DAY = '2';
    web.page('site.test', '*', { body: 'x' }).page('other.test', '/', { body: 'x' });
    const list = range(4).map((i) => `http://site.test/${i}`);
    const { results, unused } = await publicFetch.readStatuses([...list, 'http://other.test/']);
    assert.deepEqual([requestsTo('site.test'), results[4].status, unused], [2, 200, 2]);
    assert.match(results.find((r) => r.error).error.message, /Try again tomorrow/);
    delete process.env.PUBLIC_FETCH_HOST_PER_DAY;
    process.env.PUBLIC_FETCH_ADDRESS_PER_DAY = '3';
    assert.equal((await publicFetch.readStatuses(['http://other.test/'])).unused, 1, 'both names are on one server, which had 3 requests');
    process.env.PUBLIC_FETCH_ADDRESS_PER_DAY = '0';
    assert.equal((await publicFetch.readStatuses(['http://other.test/'])).results[0].status, 200, 'a value that is no limit is ignored');
  });

  it('one visitor cannot use up the day of a website, not by redirects either', async () => {
    process.env.PUBLIC_FETCH_HOST_PER_DAY = '20'; // a share of 15% is 3
    web.page('site.test', '*', { body: 'x' }).page('from.test', '*', redirect('http://site.test/'));
    const { results, unused } = await publicFetch.readStatuses(['http://site.test/a', 'http://from.test/1', 'http://from.test/2'], { visitor: 'a' });
    assert.deepEqual([results.map((r) => r.status), unused], [[200, 200, 200], 0]);
    const more = await publicFetch.readStatuses(['http://site.test/b'], { visitor: 'a' });
    assert.deepEqual([more.results[0].error.message, more.unused, requestsTo('site.test')], [TEXT.YOUR_SHARE_TODAY, 1, 3]);
    assert.equal((await publicFetch.readStatuses(['http://site.test/b'], { visitor: 'b' })).results[0].status, 200);
  });

  it('a site whose owner asked us to stay away is refused: its name, its subdomains, its address, and by redirect', async () => {
    process.env.PUBLIC_FETCH_REFUSED_HOSTS = ' Shop.test, 93.184.216.99 ,';
    for (const h of ['shop.test', 'www.shop.test', 'myshop.test', 'from.test']) web.page(h, '/', h === 'from.test' ? redirect('http://www.shop.test/') : { body: 'x' });
    web.page('hidden.test', '/', { body: 'x' }).dns.set('hidden.test', ['93.184.216.99']);
    const { results } = await publicFetch.readStatuses(['http://shop.test/', 'http://WWW.shop.test./', 'http://93.184.216.99/', 'http://hidden.test/', 'http://from.test/', 'http://myshop.test/']);
    assert.deepEqual(results.map((r) => r.error?.message ?? r.status), [...Array(5).fill('The owner of this website asked us not to open it.'), 200]);
    assert.deepEqual([requestsTo('shop.test') + requestsTo('www.shop.test') + requestsTo('hidden.test'), publicFetch.isFetchable('http://shop.test/')], [0, false]);
  });
});
