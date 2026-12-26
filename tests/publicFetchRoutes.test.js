/**
 * The free page checks over HTTP: POST /api/public/tools/{pages,status,site,
 * sitemap}. The real router with the in-memory Mongo; the pages come from the
 * local test web. Checks what is counted, what is given back, what is refused
 * and that a visitor's bad address never becomes an error of ours.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const express = require('express');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const { createPublicWeb } = require('./helpers/publicWeb');
const svc = require('../src/services/publicToolsService');
const guard = require('../src/middleware/publicFetchGuard');
const controller = require('../src/controllers/publicFetchController');
const bodyErrors = require('../src/middleware/bodyErrors');
const { visitorKey } = require('../src/utils/visitorKey');
const limits = require('../src/middleware/apiRateLimit');
const PublicToolUsage = require('../src/models/PublicToolUsage');

const web = createPublicWeb();
const ENV = ['PUBLIC_TOOLS_ENABLED', 'PUBLIC_TOOL_FETCH', 'PUBLIC_FETCH_UNITS_PER_DAY', 'PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY', 'TURNSTILE_SECRET_KEY', 'NODE_ENV'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const restoreEnv = () => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
const VISITOR = '198.51.100.7';
let server;
let base;

before(async () => {
  await connect();
  await web.start();
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/public/tools', require('../src/routes/publicToolsRoutes').readBody);
  app.use(express.urlencoded({ extended: true })); // the app reads forms too
  app.use('/api/public/tools', require('../src/routes/publicToolsRoutes'));
  app.use(bodyErrors);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/public/tools`;
}, { timeout: 120000 });
after(async () => {
  restoreEnv();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await web.stop();
  await disconnect();
});
beforeEach(async () => { restoreEnv(); web.reset(); await clear(); });

const post = async (path, body, { ip = VISITOR, signal } = {}) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: typeof body === 'string' ? body : JSON.stringify(body), signal });
  return { status: r.status, left: r.headers.get('x-tool-units-remaining'), headers: r.headers, body: await r.json() };
};
const today = () => new Date().toISOString().slice(0, 10);
const used = async (who = VISITOR) => (await PublicToolUsage.findOne({ key: who === 'global' ? `global:fetch:${today()}` : svc.counterKey(who, 'fetch', today()) }).lean())?.count ?? 0;
const until = async (test) => { for (let i = 0; i < 200 && !(await test()); i += 1) await new Promise((r) => { setTimeout(r, 10); }); };

describe('what a check costs', () => {
  it('one unit an address that can be opened, whatever comes back; none for one that is no address', async () => {
    web.page('site.test', '/', { body: '<title>Hi</title>' });
    const r = await post('/pages', { urls: ['http://site.test/', 'http://site.test/missing', 'http://nowhere.test/', 'junk', 'http://site.test:8080/'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.results.map((x) => x.error?.code ?? x.status), [200, 404, 'DNS', 'BAD_URL', 'BAD_URL']);
    assert.equal(r.left, '1497');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual([await used(), await used('global')], [3, 3]);
    assert.equal((await post('/status', { urls: ['junk'] })).left, null, 'free, and nothing is counted');
    assert.deepEqual([await used(), await used('global')], [3, 3]);
  });

  it('a site costs 3, a sitemap 1', async () => {
    web.page('site.test', '/', { body: 'home' }).page('site.test', '/s.xml', { body: '<urlset><url><loc>http://site.test/</loc></url></urlset>' });
    const site = await post('/site', { site: 'http://site.test' });
    assert.deepEqual([site.status, site.body.origin, site.left], [200, 'http://site.test', '1497']);
    const map = await post('/sitemap', { url: 'http://site.test/s.xml' });
    assert.deepEqual([map.status, map.body.kind, map.left], [200, 'urlset', '1496']);
    for (const [p, b] of [['/site', { site: 'not a site' }], ['/sitemap', { url: 'nope' }]]) {
      const bad = await post(p, b);
      assert.deepEqual([bad.status, bad.body.error.code, bad.left], [200, 'BAD_URL', null], p);
    }
    assert.equal(await used(), 4);
  });

  it('a list of 25 long addresses fits, and one body over the limit does not', async () => {
    web.page('site.test', '*', { body: 'x' });
    const long = (i) => `http://site.test/${i}?q=${'x'.repeat(2000)}`;
    assert.equal((await post('/status', { urls: Array.from({ length: 25 }, (_, i) => long(i)) })).status, 200);
    assert.equal((await post('/status', JSON.stringify({ urls: ['http://site.test/'], pad: 'x'.repeat(140_000) }))).status, 413);
  });
});

describe('refused before anything is counted', () => {
  const url = 'http://site.test/';
  it('bad bodies', async () => {
    const bad = [
      ['/pages', {}], ['/pages', { urls: [] }], ['/pages', { urls: Array(11).fill(url) }], ['/pages', { urls: [1] }], ['/pages', { urls: [''] }], ['/pages', { urls: [`${url}${'x'.repeat(5000)}`] }],
      ['/pages', { urls: url }], ['/pages', { urls: [url], as: 'root' }], ['/pages', { urls: [url], as: 'constructor' }], ['/pages', { urls: [url], want: ['cookies'] }], ['/pages', { urls: [url], want: 'text' }], ['/pages', { urls: [url], obeyRobots: 'yes' }],
      ['/status', { urls: Array(26).fill(url) }], ['/site', { site: '' }], ['/site', { site: { $gt: '' } }], ['/site', {}], ['/sitemap', { url: [url] }], ['/sitemap', {}], ['/sitemap', [url]],
    ];
    for (const [p, b] of bad) {
      const r = await post(p, b);
      assert.deepEqual([r.status, r.body.code], [400, 'BAD_REQUEST'], `${p} ${JSON.stringify(b).slice(0, 60)}`);
    }
    assert.equal((await post('/pages', '{oops')).status, 400);
    assert.deepEqual([await used(), web.log.length], [0, 0]);
  });
  it('the honeypot', async () => {
    const r = await post('/pages', { urls: [url], _hp: 'me@example.com' });
    assert.deepEqual([r.status, r.body.error, await used(), web.log.length], [400, 'invalid request', 0, 0]);
    web.page('site.test', '/', { body: 'x' });
    assert.equal((await post('/pages', { urls: [url], _hp: '' })).status, 200);
  });
  it('the switches, read on every request', async () => {
    web.page('site.test', '/', { body: 'x' });
    process.env.PUBLIC_TOOL_FETCH = 'off';
    for (const [p, b] of [['/pages', { urls: [url] }], ['/status', { urls: [url] }], ['/site', { site: url }], ['/sitemap', { url }]]) {
      const r = await post(p, b);
      assert.deepEqual([r.status, r.body.code, r.body.paused], [404, 'TOOL_PAUSED', true], p);
    }
    const status = await (await fetch(`${base}/status`)).json();
    assert.deepEqual(status.fetch, { available: false, paused: true });
    delete process.env.PUBLIC_TOOL_FETCH;
    process.env.PUBLIC_TOOLS_ENABLED = 'off';
    assert.equal((await post('/pages', { urls: [url] })).status, 404);
    delete process.env.PUBLIC_TOOLS_ENABLED;
    process.env.NODE_ENV = 'production';
    assert.equal((await post('/pages', { urls: [url] })).status, 200, 'no Turnstile needed, also in production');
  });
});

describe('daily limits', () => {
  const list = (n) => ({ urls: Array.from({ length: n }, (_, i) => `http://site.test/${i}`) });
  it('per visitor: a call that does not fit is refused whole and costs nothing', async () => {
    process.env.PUBLIC_FETCH_UNITS_PER_DAY = '10';
    assert.equal((await post('/status', list(8))).left, '2');
    const over = await post('/status', list(3));
    assert.deepEqual([over.status, over.body.code, over.left], [429, 'FETCH_LIMIT', '2']);
    assert.match(over.body.message, /midnight UTC/);
    assert.deepEqual([await used(), await used('global')], [8, 8]);
    assert.equal((await post('/status', list(2))).status, 200, 'the rest can still be used');
    assert.equal((await post('/status', list(2), { ip: '198.51.100.8' })).left, '8', 'another visitor has their own');
  });
  it('for everybody: 503 and the visitor keeps the units', async () => {
    process.env.PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY = '5';
    assert.equal((await post('/status', list(4))).status, 200);
    const over = await post('/status', list(3));
    assert.deepEqual([over.status, over.body.degraded], [503, true]);
    assert.deepEqual([await used(), await used('global')], [4, 4]);
    await post('/status', list(1));
    assert.deepEqual((await (await fetch(`${base}/status`)).json()).fetch, { available: false, paused: false });
  });
  it('parallel calls cannot slip past the limit together', async () => {
    process.env.PUBLIC_FETCH_UNITS_PER_DAY = '10';
    const all = await Promise.all([1, 2, 3, 4, 5, 6].map(() => post('/status', list(4))));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 429, 429, 429, 429]);
    assert.equal(await used(), 8);
  });
  it('the defaults, and an env value that is no number', () => {
    assert.deepEqual(svc.fetchUnitCaps({}), { perIp: 1500, global: 200_000 });
    assert.deepEqual(svc.fetchUnitCaps({ PUBLIC_FETCH_UNITS_PER_DAY: 'many', PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY: '-1' }), { perIp: 1500, global: 200_000 });
    assert.deepEqual(svc.fetchUnitCaps({ PUBLIC_FETCH_UNITS_PER_DAY: ' ', PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY: '0' }), { perIp: 1500, global: 0 });
  });
  it('gives units back to the day they were taken on', async () => {
    await PublicToolUsage.create([{ key: svc.counterKey('1.2.3.4', 'fetch', '2026-01-01'), count: 5, expiresAt: new Date(Date.now() + 1e6) }, { key: 'global:fetch:2026-01-01', count: 5, expiresAt: new Date(Date.now() + 1e6) }]);
    await svc.refundFetchUnits('1.2.3.4', 3, '2026-01-01');
    await svc.refundFetchUnits('1.2.3.4', 3, '2026-01-01');
    assert.deepEqual((await PublicToolUsage.find().lean()).map((r) => r.count), [2, 2], 'never below what was taken');
  });
});

describe('who a visitor is', () => {
  it('one IPv6 connection is one visitor, IPv4 stays as it is', () => {
    const k = visitorKey;
    assert.equal(k('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
    assert.equal(k('2001:DB8:1:2::9'), k('2001:0db8:0001:0002:ffff:1:2:3'));
    assert.notEqual(k('2001:db8:1:3::9'), k('2001:db8:1:2::9'));
    assert.deepEqual([k('::1'), k('fe80::1%en0'), k('::ffff:203.0.113.9'), k('203.0.113.9'), k(undefined)], ['0:0:0:0::/64', 'fe80:0:0:0::/64', '203.0.113.9', '203.0.113.9', 'unknown']);
  });
  it('two addresses of one /64 share the units', async () => {
    assert.equal((await post('/status', { urls: ['http://nowhere.test/'] }, { ip: '2001:db8::1' })).left, '1499');
    assert.equal((await post('/status', { urls: ['http://nowhere.test/'] }, { ip: '2001:db8::2' })).left, '1498');
  });
  it('the last forwarded address counts, not one the visitor made up', async () => {
    await post('/status', { urls: ['http://nowhere.test/'] }, { ip: `9.9.9.9, ${VISITOR}` });
    assert.deepEqual([await used(), await used('9.9.9.9')], [1, 0]);
  });
});

describe('calls at the same time', () => {
  it('three run, more wait their turn, and the next one after that is refused', async () => {
    guard._setWaitMs(5000);
    const open = [];
    for (let i = 0; i < 10; i += 1) web.page(`h${i}.test`, '/', (req, res) => { open.push(res); });
    const calls = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => post('/status', { urls: [`http://h${i}.test/`] }));
    await until(() => open.length === 3);
    await new Promise((r) => { setTimeout(r, 60); });
    assert.equal(open.length, 3, 'only three reached a site');
    const tenth = await post('/status', { urls: ['http://h9.test/'] });
    assert.deepEqual([tenth.status, tenth.body.code, tenth.headers.get('retry-after')], [429, 'FETCH_BUSY', '5']);
    assert.equal((await post('/status', { urls: ['http://nowhere.test/'] }, { ip: '198.51.100.9' })).status, 200, 'others are not held up');
    let done = false;
    const all = Promise.all(calls).then((r) => { done = true; return r; });
    await until(() => { while (open.length) open.pop().end('ok'); return done; });
    assert.ok((await all).every((r) => r.status === 200 && r.body.results[0].status === 200));
    assert.equal(guard._active(), 0, 'nobody is remembered afterwards');
    assert.equal(await used(), 9, 'the refused call cost nothing');
  });
  it('a call that waits too long is refused', async () => {
    guard._setWaitMs(80);
    const open = [];
    for (let i = 0; i < 4; i += 1) web.page(`h${i}.test`, '/', (req, res) => { open.push(res); });
    const three = [0, 1, 2].map((i) => post('/status', { urls: [`http://h${i}.test/`] }));
    await until(() => open.length === 3);
    assert.equal((await post('/status', { urls: ['http://h3.test/'] })).body.code, 'FETCH_BUSY');
    open.forEach((r) => r.end('ok'));
    await Promise.all(three);
    guard._setWaitMs(5000);
    assert.equal(guard._active(), 0);
  });
  it('a visitor who leaves stops the work, frees the turn and gets back what never started', async () => {
    let hit = 0;
    for (let i = 0; i < 8; i += 1) web.page('one.test', `/${i}`, () => { hit += 1; });
    const leave = new AbortController();
    const gone = post('/status', { urls: Array.from({ length: 8 }, (_, i) => `http://one.test/${i}`) }, { signal: leave.signal }).catch((e) => e.name);
    await until(() => hit === 3);
    assert.equal(await used(), 8);
    leave.abort();
    assert.equal(await gone, 'AbortError');
    await until(async () => (await used()) === 3);
    assert.deepEqual([await used(), hit, guard._active()], [3, 3, 0]);
  });
});

describe('the per-minute limiter', () => {
  const req = (method, url) => ({ method, originalUrl: url, headers: {} });
  it('the page checks skip the shared anonymous limit, and nothing else does', () => {
    for (const p of ['pages', 'status', 'site', 'sitemap']) assert.equal(limits.skip(req('POST', `/api/public/tools/${p}`)), true, p);
    for (const [m, u] of [['GET', '/api/public/tools/status'], ['POST', '/api/public/tools/visibility-check'], ['POST', '/api/public/tools/pages/x'], ['POST', '/api/auth/email-login?/api/public/tools/pages'], ['PUT', '/api/public/tools/pages']]) {
      assert.equal(limits.skip(req(m, u)), false, `${m} ${u}`);
    }
  });
  it('has its own limit per address', async () => {
    const app = express();
    app.post('/x', limits.buildPublicFetchLimiter({ max: 2 }), (q, r) => r.json({ ok: true }));
    const s = http.createServer(app);
    await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
    try {
      const go = async () => (await fetch(`http://127.0.0.1:${s.address().port}/x`, { method: 'POST' })).status;
      assert.deepEqual([await go(), await go(), await go()], [200, 200, 429]);
    } finally {
      s.closeAllConnections();
      s.close();
    }
  });
});

describe('one person cannot use up the day for everybody', () => {
  it('one IPv6 network counts together: 65,536 visitors of one /48 get what 4 visitors get', async () => {
    process.env.PUBLIC_FETCH_UNITS_PER_DAY = '5';
    const from = (net) => post('/status', { urls: Array.from({ length: 5 }, (_, i) => `http://nowhere.test/${i}`) }, { ip: `2001:db8:7:${net}::1` });
    const all = [];
    for (const n of [1, 2, 3, 4, 5]) all.push((await from(n)).status);
    assert.deepEqual(all, [200, 200, 200, 200, 429]);
    assert.deepEqual([await used('2001:db8:7::/48'), await used('2001:db8:7:5::/64'), await used('global')], [20, 0, 20], 'the refused call is given back everywhere');
    assert.equal((await post('/status', { urls: ['http://nowhere.test/'] }, { ip: '2001:db8:8:1::1' })).status, 200);
    await svc.refundFetchUnits('2001:db8:7:1::/64', 5);
    assert.equal(await used('2001:db8:7::/48'), 15);
  });
  it('when more than half of the day is gone, each visitor may use less', async () => {
    const caps = { perIp: 1500, global: 60_000 };
    assert.deepEqual([0, 30_000, 45_000, 59_000, 60_000].map((n) => svc.visitorAllowance(n, caps)), [1500, 1500, 750, 100, 100]);
    assert.deepEqual([svc.visitorAllowance(5, { perIp: 10, global: 5 }), svc.visitorAllowance(0, { perIp: 0, global: 5 }), svc.visitorAllowance(0, { perIp: 10, global: 0 })], [10, 0, 10]);
    Object.assign(process.env, { PUBLIC_FETCH_UNITS_PER_DAY: '200', PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY: '1000' });
    await svc.consumeFetchUnits('greedy', 120);
    await PublicToolUsage.updateOne({ key: `global:fetch:${today()}` }, { count: 800 });
    assert.deepEqual(await svc.consumeFetchUnits('greedy', 10), { allowed: false, reason: 'visitor', remaining: 0, day: today() });
    assert.equal((await svc.consumeFetchUnits('newcomer', 10)).allowed, true);
    assert.equal(await used('global'), 810);
  });
});

describe('what an answer costs', () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `http://site.test/${String(i).padStart(80, 'x')}`).join('\n');
  /** A POST by hand: `read` false never takes the answer from the socket. */
  const raw = (path, body, { headers = {}, read = true } = {}) => new Promise((resolve) => {
    const { port } = new URL(base);
    const text = JSON.stringify(body);
    const socket = net.connect(port, '127.0.0.1');
    const chunks = [];
    if (read) socket.on('data', (c) => chunks.push(c));
    socket.on('error', () => {});
    socket.on('close', () => resolve(Buffer.concat(chunks)));
    socket.write(`POST /api/public/tools${path} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${VISITOR}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${text}`);
    if (!read) socket.pause();
  });

  it('is compressed for a browser, and each megabyte after the first costs a unit', async () => {
    web.page('site.test', '/s.txt', { body: list(40_000) });
    const small = await post('/sitemap', { url: 'http://site.test/s.txt' }); // fetch() accepts gzip
    assert.deepEqual([small.headers.get('content-encoding'), small.body.entries.length, small.left], ['gzip', 40_000, '1499']);
    const answer = await raw('/sitemap', { url: 'http://site.test/s.txt' });
    const [head] = answer.toString('latin1').split('\r\n\r\n');
    assert.ok(answer.length > 4e6 && answer.length < 5e6, `${answer.length}`);
    assert.doesNotMatch(head, /content-encoding/i);
    assert.match(head, /X-Tool-Units-Remaining: 1494/i);
    assert.deepEqual([await used(), await used('global')], [6, 6], '1, and then 1 + 4');
  });

  it('a reader that never takes the answer is cut off, and its memory and its turn come back', async () => {
    controller._setSendMs(300);
    try {
      web.page('site.test', '/s.txt', { body: list(40_000) });
      const gone = raw('/sitemap', { url: 'http://site.test/s.txt' }, { read: false });
      await until(() => controller._unread() > 0);
      assert.ok(controller._unread() > 4e6);
      assert.equal(guard._active(), 1, 'the turn is held until the answer is out');
      await until(() => controller._unread() === 0);
      assert.deepEqual([controller._unread(), guard._active()], [0, 0]);
      await Promise.race([gone, new Promise((r) => { setTimeout(r, 500); })]);
    } finally { controller._setSendMs(); }
  });
});

describe('bodies', () => {
  const send = (body, type) => fetch(`${base}/status`, { method: 'POST', headers: { ...(type ? { 'content-type': type } : {}), 'x-forwarded-for': VISITOR }, body });
  it('only JSON: what another website can post without a preflight is refused', async () => {
    web.page('site.test', '*', { body: 'x' });
    for (const [body, type] of [['urls[]=http://site.test/', 'application/x-www-form-urlencoded'], ['{"urls":["http://site.test/"]}', 'text/plain'], [new URLSearchParams({ 'urls[]': 'http://site.test/' }), undefined]]) {
      const r = await send(body, type);
      assert.deepEqual([r.status, (await r.json()).code], [415, 'JSON_ONLY'], String(type));
    }
    const form = new FormData();
    form.set('urls[]', 'http://site.test/');
    assert.equal((await send(form)).status, 415);
    assert.deepEqual([web.log.length, await used()], [0, 0]);
    assert.equal((await send('{"urls":["http://site.test/"]}', 'application/json; charset=utf-8')).status, 200);
  });

  it('a broken one counts for the limit per minute, and nothing of it reaches the log or the answer', async (t) => {
    const lines = [];
    for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, (...a) => { lines.push(a.join(' ')); });
    const r = await send('{"urls":["http://site.test/?token=abc123", oops', 'application/json');
    assert.deepEqual([r.status, await r.json()], [400, { status: 'error', code: 'BAD_BODY', message: 'The request body could not be read.' }]);
    assert.ok(r.headers.get('ratelimit-limit'), 'the limiter ran first');
    assert.deepEqual(lines, ['[body] entity.parse.failed']);
    assert.equal((await send('{}', 'application/json; charset=latin1')).status, 415);
    assert.deepEqual([lines.length, /latin1/i.test(lines[1])], [2, false]);
  });

  it('other errors pass bodyErrors by', () => {
    for (const err of [new Error('x'), Object.assign(new Error('x'), { type: 'StripeCardError', status: 402 }), Object.assign(new Error('x'), { type: 'stream.not.readable', status: 500 })]) {
      let passed = null;
      bodyErrors(err, {}, {}, (e) => { passed = e; });
      assert.equal(passed, err);
    }
  });
});

describe('the per-minute limiter and IPv6', () => {
  it('all addresses of one /64 share it', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.post('/x', limits.buildPublicFetchLimiter({ max: 2 }), (q, r) => r.json({ ok: true }));
    const s = http.createServer(app);
    await new Promise((resolve) => { s.listen(0, '127.0.0.1', resolve); });
    try {
      const go = async (ip) => (await fetch(`http://127.0.0.1:${s.address().port}/x`, { method: 'POST', headers: { 'x-forwarded-for': ip } })).status;
      assert.deepEqual([await go('2001:db8::1'), await go('2001:db8::2'), await go('2001:db8::3'), await go('2001:db8:0:1::1')], [200, 200, 429, 200]);
    } finally {
      s.closeAllConnections();
      s.close();
    }
  });
  it('a call that costs nothing writes nothing to the database', async () => {
    for (const [p, b] of [['/status', { urls: ['junk'] }], ['/site', { site: 'not a site' }], ['/sitemap', { url: 'nope' }]]) assert.equal((await post(p, b)).status, 200);
    assert.equal(await PublicToolUsage.countDocuments(), 0);
  });
});
