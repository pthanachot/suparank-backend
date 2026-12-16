/**
 * AI Visits: IP range verification (aiv/SPEC.md D8, section 5). Parsers,
 * verify states, Cloudflare and private addresses, pickIp, and refreshAll
 * with a stubbed fetch (keeps the last good copy). The last test stores and
 * reloads the ranges through AiVisitIpRange on an in-memory MongoDB.
 *
 *   node --test tests/aiVisitsIpRanges.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const ipRanges = require('../src/services/aiVisits/ipRanges');
const { IP_SOURCES } = require('../src/services/aiVisits/catalog');

const GOOGLE_SHAPE = {
  creationTime: '2026-12-15T00:00:00.000000',
  prefixes: [
    { ipv4Prefix: '20.15.240.64/28' },
    { ipv4Prefix: '20.15.240.80/28' },
    { ipv6Prefix: '2600:1900:4000::/44' },
  ],
};

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

// url -> a function that answers it; anything else fails with HTTP 404.
function stubFetch(routes, calls = []) {
  return async (url) => {
    calls.push(url);
    const handler = routes[url];
    if (!handler) return jsonResponse({ error: 'not found' }, 404);
    return handler();
  };
}

const saved = {};
beforeEach(() => {
  ipRanges._reset();
  for (const k of ['AI_VISITS_IP_REFRESH', 'AI_VISITS_IP_SOURCE_OVERRIDES', 'NODE_ENV']) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

test('parseRanges reads the Google shape (IPv4 and IPv6), bare IPs, plain arrays and odd nesting', () => {
  assert.deepEqual(ipRanges.parseRanges(GOOGLE_SHAPE), ['20.15.240.64/28', '20.15.240.80/28', '2600:1900:4000::/44']);
  // Amazon: bare addresses, no /32.
  assert.deepEqual(ipRanges.parseRanges({ ips: ['52.70.240.171', '52.70.240.172'] }), ['52.70.240.171/32', '52.70.240.172/32']);
  assert.deepEqual(ipRanges.parseRanges(['3.4.5.0/24', '2001:4860:4801:10::/64', 'not an ip', 42, null]), ['3.4.5.0/24', '2001:4860:4801:10::/64']);
  assert.deepEqual(ipRanges.parseRanges({ a: { b: [{ c: '8.8.4.0/24' }] }, note: 'hello' }), ['8.8.4.0/24']);
  // A raw text body that is not JSON.
  assert.deepEqual(ipRanges.parseRanges('1.2.3.4\n5.6.7.0/24, 2001:db8::1'), ['1.2.3.4/32', '5.6.7.0/24', '2001:db8::1/128']);
  assert.deepEqual(ipRanges.parseRanges(JSON.stringify(GOOGLE_SHAPE)).length, 3, 'a JSON string is parsed');
  // Deduped, uppercase IPv6 folded.
  assert.deepEqual(ipRanges.parseRanges(['2001:DB8::/32', '2001:db8::/32', '1.2.3.4', '1.2.3.4/32']), ['2001:db8::/32', '1.2.3.4/32']);
});

test('parseRanges refuses prefixes that would verify far too much, bad prefixes, and caps the count', () => {
  assert.deepEqual(ipRanges.parseRanges(['0.0.0.0/0', '1.0.0.0/7', '2001::/8', '1.2.3.0/33', '1.2.3.0/x', '1.2.3.0/', '1.0.0.0/8']), ['1.0.0.0/8']);
  const many = Array.from({ length: 50 }, (_, i) => `10.0.${i}.0/24`);
  assert.equal(ipRanges.parseRanges(many, { max: 20 }).length, 20);
  const huge = Array.from({ length: 25000 }, (_, i) => `11.${Math.floor(i / 256)}.${i % 256}.0/24`);
  assert.equal(ipRanges.parseRanges(huge).length, ipRanges.MAX_PREFIXES_PER_SOURCE);
});

test('normalizeIp accepts ports, brackets, zone ids and IPv4-mapped IPv6', () => {
  assert.equal(ipRanges.normalizeIp(' 20.15.240.70 '), '20.15.240.70');
  assert.equal(ipRanges.normalizeIp('20.15.240.70:443'), '20.15.240.70');
  assert.equal(ipRanges.normalizeIp('[2600:1900:4000::1]:443'), '2600:1900:4000::1');
  assert.equal(ipRanges.normalizeIp('::ffff:20.15.240.70'), '20.15.240.70');
  assert.equal(ipRanges.normalizeIp('fe80::1%eth0'), 'fe80::1');
  assert.equal(ipRanges.normalizeIp('2600:1900:4000::ABCD'), '2600:1900:4000::abcd');
  for (const bad of ['', 'garbage', '999.1.1.1', null, undefined, 42, 'x'.repeat(100)]) assert.equal(ipRanges.normalizeIp(bad), null, String(bad));
});

test('Cloudflare edges and private or reserved addresses are recognised', () => {
  for (const ip of ['173.245.48.1', '104.16.0.1', '172.64.1.1', '131.0.72.5', '2606:4700::1', '2a06:98c0::1', '::ffff:162.158.1.1']) {
    assert.equal(ipRanges.isCloudflareIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '20.15.240.70', '2001:4860::1', 'garbage', '']) assert.equal(ipRanges.isCloudflareIp(ip), false, ip);
  for (const ip of ['10.1.2.3', '192.168.1.1', '172.16.5.4', '127.0.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '224.0.0.1']) {
    assert.equal(ipRanges.isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '20.15.240.70', '2600:1900::1', '172.32.0.1', 'garbage']) assert.equal(ipRanges.isPrivateIp(ip), false, ip);
});

test('pickIp: CF-Connecting-IP behind a Cloudflare edge, the RIGHT-most public X-Forwarded-For behind a private proxy, else the address', () => {
  assert.equal(ipRanges.pickIp({ ip: '173.245.48.1', cfip: '20.15.240.70' }), '20.15.240.70');
  assert.equal(ipRanges.pickIp({ ip: '173.245.48.1' }), '173.245.48.1', 'no cfip: the edge (verify says unknown)');
  assert.equal(ipRanges.pickIp({ ip: '173.245.48.1', cfip: 'garbage' }), '173.245.48.1');
  // The client writes the left of the chain; the site's proxy appends on the right.
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '10.0.0.2, 20.15.240.70, 8.8.8.8' }), '8.8.8.8');
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '20.15.240.70, 8.8.8.8, 10.0.0.2, 192.168.1.4' }), '8.8.8.8', 'private hops are skipped');
  assert.equal(ipRanges.pickIp({ ip: '127.0.0.1', xff: '192.168.0.9' }), '127.0.0.1', 'no public entry');
  assert.equal(ipRanges.pickIp({ ip: '127.0.0.1' }), '127.0.0.1');
  // A Cloudflare edge in the chain hands over to CF-Connecting-IP, else the walk goes on.
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '45.1.1.1, 162.158.1.1', cfip: '20.15.240.70' }), '20.15.240.70');
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '45.1.1.1, 162.158.1.1' }), '45.1.1.1');
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '45.1.1.1, 162.158.1.1', cfip: '162.158.9.9' }), '45.1.1.1', 'a cfip that is itself an edge is no answer');
  // A non-address entry stops the walk: whatever is left of it may be the client's own text.
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '20.15.240.70, unknown' }), '10.0.0.5');
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.5', xff: '20.15.240.70, , 10.0.0.2' }), '20.15.240.70', 'empty entries are skipped');
  // A public address is the client: a forged cfip or xff is ignored.
  assert.equal(ipRanges.pickIp({ ip: '8.8.8.8', cfip: '20.15.240.70', xff: '20.15.240.70' }), '8.8.8.8');
  // A Cloudflare Worker has no socket address of its own, only CF-Connecting-IP.
  assert.equal(ipRanges.pickIp({ cfip: '20.15.240.70', source: 'cloudflare' }), '20.15.240.70');
  assert.equal(ipRanges.pickIp({ cfip: '20.15.240.70', source: 'wordpress' }), null);
  // No socket address: an X-Forwarded-For alone could be anyone's.
  assert.equal(ipRanges.pickIp({ xff: '20.15.240.70', source: 'nextjs' }), null);
  assert.equal(ipRanges.pickIp({}), null);
  assert.equal(ipRanges.pickIp(), null);
});

test('capXff keeps the right-most 300 characters of whole entries: left padding never pushes out the proxy end', () => {
  assert.equal(ipRanges.capXff('1.2.3.4, 5.6.7.8'), '1.2.3.4, 5.6.7.8');
  const pad = Array.from({ length: 60 }, (_, i) => `20.15.240.${i % 16 + 64}`).join(', ');
  const capped = ipRanges.capXff(`${pad}, 8.8.8.8`);
  assert.ok(capped.length <= ipRanges.XFF_MAX_CHARS);
  assert.ok(capped.endsWith('8.8.8.8'));
  assert.ok(capped.split(',').every((e) => ipRanges.normalizeIp(e)), 'no cut entry is left');
  assert.equal(ipRanges.capXff('x'.repeat(400)), '', 'one huge entry is dropped');
  assert.equal(ipRanges.capXff(null), '');
  assert.equal(ipRanges.pickIp({ ip: '10.0.0.1', xff: `${pad}, 8.8.8.8` }), '8.8.8.8');
});

test('verifyHit: a forged left entry is never verified; a CDN hop with a real bot further left is unknown, not a possible fake', () => {
  ipRanges._setRanges('openai-gptbot', ['20.15.240.64/28']);
  const v = (hit) => ipRanges.verifyHit('gptbot', hit);
  assert.equal(v({ ip: '10.0.0.4', xff: '20.15.240.70' }), 'verified', 'the proxy appended an in-range address');
  assert.equal(v({ ip: '10.0.0.4', xff: '45.10.10.10, 20.15.240.70' }), 'verified');
  // The review case: nginx forwards "<forged GPTBot address>, <scraper>".
  assert.equal(v({ ip: '127.0.0.1', xff: '20.15.240.71, 198.51.100.7' }), 'unknown');
  assert.equal(v({ ip: '127.0.0.1', xff: '9.9.9.9, 198.51.100.7' }), 'unverified');
  assert.equal(v({ ip: '198.51.100.7', xff: '20.15.240.71' }), 'unverified', 'a public socket: XFF ignored');
  assert.equal(v({ ip: '173.245.48.1', cfip: '20.15.240.72' }), 'verified');
  assert.equal(v({ ip: '173.245.48.1', cfip: '198.51.100.7', xff: '20.15.240.72' }), 'unverified');
  assert.equal(v({ xff: '20.15.240.72' }), 'unknown', 'no socket address');
  assert.equal(v({}), 'unknown');
});

test('verify: verified, unverified, unknown', () => {
  ipRanges._setRanges('openai-gptbot', ['20.15.240.64/28']);
  ipRanges._setRanges('google-user-fetchers-google', ['2600:1900:4000::/44']);
  assert.equal(ipRanges.verify('gptbot', '20.15.240.70'), 'verified');
  assert.equal(ipRanges.verify({ id: 'gptbot', ipSources: ['openai-gptbot'] }, '20.15.240.70'), 'verified', 'a bot entry works too');
  assert.equal(ipRanges.verify('gptbot', '8.8.8.8'), 'unverified');
  assert.equal(ipRanges.verify('gptbot', '::ffff:20.15.240.70'), 'verified');
  // Gemini Notebook checks all of its files; only one is loaded here.
  assert.equal(ipRanges.verify('google-gemininotebook', '2600:1900:4000::1'), 'verified');
  assert.equal(ipRanges.verify('google-gemininotebook', '2001:4860::1'), 'unverified');
  // unknown: no address, a bad one, private, a Cloudflare edge.
  for (const ip of [undefined, null, '', 'garbage', '10.0.0.1', '127.0.0.1', '173.245.48.1']) {
    assert.equal(ipRanges.verify('gptbot', ip), 'unknown', String(ip));
  }
  // unknown: the operator publishes no ranges, or its file is not loaded.
  assert.equal(ipRanges.verify('meta-externalagent', '8.8.8.8'), 'unknown');
  assert.equal(ipRanges.verify('perplexitybot', '8.8.8.8'), 'unknown');
  assert.equal(ipRanges.verify('no-such-bot', '8.8.8.8'), 'unknown');
  assert.equal(ipRanges.verify(null, '8.8.8.8'), 'unknown');
});

test('refreshAll: loads what answers, keeps the last good copy of what fails, never throws', async () => {
  const urls = ipRanges.sourceUrls();
  const calls = [];
  const routes = {
    [urls['openai-gptbot'].url]: () => jsonResponse(GOOGLE_SHAPE),
    [urls.anthropic.url]: () => jsonResponse({ prefixes: [{ ipv4Prefix: '216.73.216.0/22' }] }),
    [urls['amazon-bot'].url]: () => jsonResponse(['52.70.240.171', '52.70.240.172']),
    [urls['perplexity-bot'].url]: () => jsonResponse('not json at all {'),
    [urls.apple.url]: () => jsonResponse({ prefixes: [] }),
    [urls.commoncrawl.url]: () => { throw new Error('connection refused'); },
    [urls['mistral-user'].url]: () => jsonResponse('x'.repeat(ipRanges.MAX_BODY_BYTES + 10)),
    [urls['kimi-bot'].url]: () => jsonResponse({}, 200, { 'content-length': String(ipRanges.MAX_BODY_BYTES + 1) }),
  };
  ipRanges._setFetch(stubFetch(routes, calls));
  const first = await ipRanges.refreshAll();
  assert.equal(first.total, Object.keys(IP_SOURCES).length);
  assert.equal(first.ok, 3);
  assert.equal(first.failed, first.total - 3);
  assert.equal(calls.length, first.total, 'every source was fetched once');
  const failure = (id) => first.failures.find((f) => f.id === id).error;
  assert.match(failure('perplexity-bot'), /no IP ranges/);
  assert.match(failure('apple'), /no IP ranges/);
  assert.match(failure('commoncrawl'), /fetch failed/);
  assert.match(failure('mistral-user'), /larger than 2 MB/);
  assert.match(failure('kimi-bot'), /larger than 2 MB/);
  assert.match(failure('openai-searchbot'), /HTTP 404/);
  assert.equal(ipRanges.verify('gptbot', '20.15.240.70'), 'verified');
  assert.equal(ipRanges.verify('claudebot', '216.73.216.5'), 'verified');
  assert.equal(ipRanges.verify('amazonbot', '52.70.240.171'), 'verified');
  assert.equal(ipRanges.verify('amazonbot', '52.70.240.173'), 'unverified');

  // Next day OpenAI answers 500 and Anthropic an empty file: both keep their copy.
  ipRanges._setFetch(stubFetch({
    [urls['openai-gptbot'].url]: () => jsonResponse({ error: 'down' }, 500),
    [urls.anthropic.url]: () => jsonResponse({ prefixes: [] }),
  }));
  const second = await ipRanges.refreshAll();
  assert.equal(second.ok, 0);
  assert.equal(ipRanges.verify('gptbot', '20.15.240.70'), 'verified', 'last good copy kept');
  assert.equal(ipRanges.verify('claudebot', '216.73.216.5'), 'verified');
  assert.equal(ipRanges.status()['openai-gptbot'].count, 3);
});

test('refreshAll runs once at a time, and AI_VISITS_IP_REFRESH=off skips the network', async () => {
  let n = 0;
  ipRanges._setFetch(async () => {
    n += 1;
    await new Promise((r) => setTimeout(r, 5));
    return jsonResponse({ error: 'x' }, 503);
  });
  const [a, b] = [ipRanges.refreshAll(), ipRanges.refreshAll()];
  assert.equal(a, b, 'the second call joins the running refresh');
  await a;
  assert.equal(n, Object.keys(IP_SOURCES).length);

  process.env.AI_VISITS_IP_REFRESH = 'off';
  n = 0;
  const r = await ipRanges.refreshAll();
  assert.equal(r.skipped, true);
  assert.equal(n, 0);
});

test('only https is fetched; the override seam works outside production only', async () => {
  process.env.AI_VISITS_IP_SOURCE_OVERRIDES = JSON.stringify({ 'openai-gptbot': 'http://127.0.0.1:9/gptbot.json', anthropic: 'ftp://example.com/x', 'not-a-source': 'https://x' });
  process.env.NODE_ENV = 'test';
  let urls = ipRanges.sourceUrls();
  assert.deepEqual(urls['openai-gptbot'], { url: 'http://127.0.0.1:9/gptbot.json', allowHttp: true });
  assert.equal(urls['not-a-source'], undefined);
  const fetched = [];
  ipRanges._setFetch(async (url) => {
    fetched.push(url);
    return jsonResponse(GOOGLE_SHAPE);
  });
  const r = await ipRanges.refreshAll();
  assert.ok(fetched.includes('http://127.0.0.1:9/gptbot.json'), 'an override may be http (a local test server)');
  assert.match(r.failures.find((f) => f.id === 'anthropic').error, /only https/);
  assert.ok(!fetched.some((u) => u.startsWith('ftp:')));

  process.env.NODE_ENV = 'production';
  urls = ipRanges.sourceUrls();
  assert.deepEqual(urls['openai-gptbot'], { url: IP_SOURCES['openai-gptbot'], allowHttp: false });
  process.env.AI_VISITS_IP_SOURCE_OVERRIDES = '{not json';
  process.env.NODE_ENV = 'test';
  assert.equal(ipRanges.sourceUrls().anthropic.url, IP_SOURCES.anthropic, 'bad JSON falls back to the published URLs');
});

test('isStale: never tried, a new source, or older than 24 hours', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  assert.equal(ipRanges.isStale(null, now), true);
  assert.equal(ipRanges.isStale({ lastAttemptAt: null, missing: 0 }, now), true);
  assert.equal(ipRanges.isStale({ lastAttemptAt: new Date(now - 60 * 60 * 1000), missing: 1 }, now), true);
  assert.equal(ipRanges.isStale({ lastAttemptAt: new Date(now - 60 * 60 * 1000), missing: 0 }, now), false);
  assert.equal(ipRanges.isStale({ lastAttemptAt: new Date(now - 25 * 60 * 60 * 1000), missing: 0 }, now), true);
});

// ─── stored copies (in-memory MongoDB) ────────────────────────────────────

const db = require('./helpers/memoryMongo');
let dbReady = false;

before(async () => {
  await db.connect();
  dbReady = true;
}, { timeout: 120000 });

after(async () => {
  ipRanges._reset();
  if (dbReady) await db.disconnect();
});

test('refreshAll stores the last good copy in AiVisitIpRange; loadFromDb brings it back after a restart', async () => {
  const AiVisitIpRange = require('../src/models/AiVisitIpRange');
  await db.clear();
  const urls = ipRanges.sourceUrls();
  ipRanges._setFetch(stubFetch({ [urls['openai-gptbot'].url]: () => jsonResponse(GOOGLE_SHAPE) }));
  await ipRanges.refreshAll();
  const good = await AiVisitIpRange.findById('openai-gptbot').lean();
  assert.equal(good.ok, true);
  assert.equal(good.count, 3);
  assert.deepEqual(good.prefixes, ['20.15.240.64/28', '20.15.240.80/28', '2600:1900:4000::/44']);
  assert.ok(good.fetchedAt instanceof Date);
  const bad = await AiVisitIpRange.findById('anthropic').lean();
  assert.equal(bad.ok, false);
  assert.match(bad.error, /HTTP 404/);
  assert.deepEqual(bad.prefixes, []);
  assert.equal(await AiVisitIpRange.countDocuments(), Object.keys(IP_SOURCES).length);

  // A failed refresh keeps the stored prefixes and records the error.
  ipRanges._setFetch(stubFetch({}));
  await ipRanges.refreshAll();
  const kept = await AiVisitIpRange.findById('openai-gptbot').lean();
  assert.equal(kept.ok, false);
  assert.equal(kept.count, 3);
  assert.equal(kept.prefixes.length, 3);
  assert.deepEqual(kept.fetchedAt, good.fetchedAt, 'fetchedAt is the last good fetch');

  // Restart: memory is empty until loadFromDb.
  ipRanges._reset();
  assert.equal(ipRanges.verify('gptbot', '20.15.240.70'), 'unknown');
  const info = await ipRanges.loadFromDb();
  assert.equal(info.loaded, 1);
  assert.equal(info.missing, 0);
  assert.ok(info.lastAttemptAt instanceof Date);
  assert.equal(ipRanges.isStale(info), false, 'just tried');
  assert.equal(ipRanges.verify('gptbot', '20.15.240.70'), 'verified');
  assert.equal(ipRanges.verify('gptbot', '8.8.8.8'), 'unverified');
  assert.equal(ipRanges.verify('claudebot', '216.73.216.5'), 'unknown', 'never loaded');
});
