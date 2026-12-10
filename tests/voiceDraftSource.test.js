'use strict';
/**
 * Brand Voice QA round 3, 7.3(a): draft a voice from the client's content.
 * The fetch is SSRF guarded on every hop, the page text is extracted, and the
 * model's JSON is checked and clamped field by field. No network: the DNS
 * resolver and the HTTP request are injected.
 *
 * Round 3 trace (D2): each hop resolves its host once and the socket's lookup
 * is pinned to the checked addresses, so a DNS answer that changes between the
 * check and the connect (rebinding) can't reach a private address. Every
 * failure to load a page gets one message (no port mapping), and the title is
 * capped. N8: the summary has no em dash.
 */
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const {
  DraftSourceError, extractReadableText, fetchReadableText, readPastedText, parseDraftSettings, buildDraftPrompt,
  cleanSummary, checkUrl, LOAD_FAILED, MAX_TITLE_CHARS,
} = require('../src/services/voiceDraftSource');
const { resolveAllowedAddresses, pinnedLookup, assertUrlAllowed } = require('../src/services/ssrfGuard');

const LONG = Array.from({ length: 80 }, (_, i) => `word${i % 7 === 0 ? '.' : ''}`).join(' ');
const PUBLIC_IP = '93.184.216.34';
const PUBLIC = async () => [{ address: PUBLIC_IP }];
const NOT_PUBLIC = /public web page/;

/**
 * A fake http(s).request. On end() it "connects" the way net.connect does:
 * through options.lookup (the pinned one), records the address it got, and
 * answers with `route(options)`: { status, headers, body } or an Error.
 */
function fakeHttp(route, log = []) {
  const request = (options, onResponse) => {
    const req = new EventEmitter();
    req.destroy = (err) => { if (err) req.emit('error', err); };
    req.end = () => {
      options.lookup(options.hostname, { all: true }, (err, addrs) => {
        if (err) { req.emit('error', err); return; }
        const address = addrs[0].address;
        log.push({ host: options.hostname, address, path: options.path, agent: options.agent, lookup: options.lookup });
        const out = route({ ...options, address });
        if (out instanceof Error) { req.emit('error', out); return; }
        const res = Readable.from(out.body === undefined ? [] : [Buffer.isBuffer(out.body) ? out.body : Buffer.from(out.body)]);
        res.statusCode = out.status || 200;
        res.headers = { 'content-type': 'text/html; charset=utf-8', ...(out.headers || {}) };
        onResponse(res);
      });
    };
    return req;
  };
  request.log = log;
  return request;
}

const page = (html, extra = {}) => () => ({ status: 200, body: html, ...extra });

test('extractReadableText keeps the main text and drops scripts, menus and footers', () => {
  const html = `<html><head><title>Acme CRM</title><script>var x = "secret";</script></head>
    <body><nav>Home Pricing</nav><main><h1>Close deals faster</h1><p>Folks, here is a heads-up.</p><p>${LONG}</p></main>
    <footer>Copyright</footer></body></html>`;
  const { title, text } = extractReadableText(html);
  assert.strictEqual(title, 'Acme CRM');
  assert.match(text, /Close deals faster/);
  assert.match(text, /heads-up/);
  assert.doesNotMatch(text, /secret|Pricing|Copyright/);
});

test('D2: the page title is capped (it goes back to the page as it is)', () => {
  const { title } = extractReadableText(`<title>${'T'.repeat(5000)}</title><p>${LONG}</p>`);
  assert.strictEqual([...title].length, MAX_TITLE_CHARS);
});

test('fetchReadableText refuses loopback, private and metadata addresses before any request', async () => {
  const http = fakeHttp(page(`<p>${LONG}</p>`));
  for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://localhost:4001/', 'http://10.0.0.5/', 'http://[::1]/']) {
    await assert.rejects(fetchReadableText(url, { httpRequest: http, resolver: PUBLIC }), NOT_PUBLIC);
  }
  await assert.rejects(fetchReadableText('ftp://example.com/', { httpRequest: http, resolver: PUBLIC }), /Enter a web address/);
  assert.strictEqual(http.log.length, 0);
});

test('D2: a name with any private record is refused before any request', async () => {
  const http = fakeHttp(page(`<p>${LONG}</p>`));
  const mixed = async () => [{ address: PUBLIC_IP }, { address: '10.1.2.3' }];
  await assert.rejects(fetchReadableText('https://mixed.example/', { httpRequest: http, resolver: mixed }), NOT_PUBLIC);
  assert.strictEqual(http.log.length, 0);
});

test('D2 (DNS rebinding): the connection goes only to the address that was checked', async () => {
  // A rebinding name: public to the first question, loopback to every later one.
  let asked = 0;
  const rebinding = async () => (asked++ === 0 ? [{ address: PUBLIC_IP }] : [{ address: '127.0.0.1' }]);
  const http = fakeHttp(page(`<article><p>${LONG}</p></article>`));
  const result = await fetchReadableText('https://rebind.example/about', { httpRequest: http, resolver: rebinding });
  assert.strictEqual(result.host, 'rebind.example');
  assert.strictEqual(http.log.length, 1);
  assert.strictEqual(http.log[0].address, PUBLIC_IP);
  // One DNS question per hop: the socket never asked again.
  assert.strictEqual(asked, 1);
  // The pinned lookup keeps answering the checked address, whatever DNS says now.
  const again = await new Promise((resolve) => http.log[0].lookup('rebind.example', {}, (err, address) => resolve(address)));
  assert.strictEqual(again, PUBLIC_IP);
  assert.strictEqual(asked, 1);
  // No pooled socket can carry the request to another address.
  assert.strictEqual(http.log[0].agent, false);
});

test('D2: every redirect hop is resolved, checked and pinned again', async () => {
  const resolver = async (host) => (host === 'a.example' ? [{ address: PUBLIC_IP }] : host === 'b.example' ? [{ address: '93.184.216.35' }] : [{ address: '192.168.1.1' }]);
  const http = fakeHttp((o) => (o.hostname === 'a.example'
    ? { status: 301, headers: { location: 'https://b.example/next' } }
    : { status: 200, body: `<main><p>${LONG}</p></main>` }));
  const result = await fetchReadableText('https://a.example/start', { httpRequest: http, resolver });
  assert.strictEqual(result.host, 'b.example');
  assert.deepStrictEqual(http.log.map((l) => [l.host, l.address]), [['a.example', PUBLIC_IP], ['b.example', '93.184.216.35']]);

  // A hop to a private address is refused before it is requested.
  const toPrivate = fakeHttp(() => ({ status: 302, headers: { location: 'http://internal.example/admin' } }));
  await assert.rejects(fetchReadableText('https://a.example/start', { httpRequest: toPrivate, resolver }), NOT_PUBLIC);
  assert.deepStrictEqual(toPrivate.log.map((l) => l.host), ['a.example']);
  const toLiteral = fakeHttp(() => ({ status: 302, headers: { location: 'http://192.168.1.1/admin' } }));
  await assert.rejects(fetchReadableText('https://a.example/start', { httpRequest: toLiteral, resolver }), NOT_PUBLIC);
  assert.strictEqual(toLiteral.log.length, 1);
});

test('D2: a refused connection, a timeout and an HTTP error all get the same message', async () => {
  const refused = fakeHttp(() => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  const reset = fakeHttp(() => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  const notFound = fakeHttp(() => ({ status: 404, body: 'Not found' }));
  const serverError = fakeHttp(() => ({ status: 500, body: 'Oops' }));
  const messages = [];
  for (const http of [refused, reset, notFound, serverError]) {
    const err = await fetchReadableText('https://example.com:8443/', { httpRequest: http, resolver: PUBLIC }).catch((e) => e);
    assert.ok(err instanceof DraftSourceError);
    messages.push(err.message);
  }
  assert.deepStrictEqual(new Set(messages), new Set([LOAD_FAILED]));
  assert.doesNotMatch(LOAD_FAILED, /HTTP|\d{3}/);
});

test('D2/D9: DNS that does not answer in time is a page that can not be loaded', async () => {
  const silent = () => new Promise(() => {});
  const http = fakeHttp(page(`<p>${LONG}</p>`));
  const started = Date.now();
  await assert.rejects(fetchReadableText('https://slow.example/', { httpRequest: http, resolver: silent, dnsTimeoutMs: 30 }), (err) => err.message === LOAD_FAILED);
  assert.ok(Date.now() - started < 2000);
  assert.strictEqual(http.log.length, 0);
});

test('fetchReadableText reads a public page and names its host', async () => {
  const http = fakeHttp(page(`<html><head><title>About Acme</title></head><body><article><p>${LONG}</p></article></body></html>`));
  const result = await fetchReadableText('https://www.example.com/about', { httpRequest: http, resolver: PUBLIC });
  assert.strictEqual(result.host, 'example.com');
  assert.strictEqual(result.title, 'About Acme');
  assert.ok(result.text.length > 100);
  assert.strictEqual(http.log[0].path, '/about');
});

test('fetchReadableText reads a gzip page, and refuses one that unpacks past the cap', async () => {
  const gz = zlib.gzipSync(Buffer.from(`<main><p>${LONG}</p></main>`));
  const ok = await fetchReadableText('https://example.com/', { httpRequest: fakeHttp(() => ({ status: 200, body: gz, headers: { 'content-encoding': 'gzip' } })), resolver: PUBLIC });
  assert.ok(ok.text.includes('word'));
  const bomb = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x61));
  await assert.rejects(
    fetchReadableText('https://example.com/', { httpRequest: fakeHttp(() => ({ status: 200, body: bomb, headers: { 'content-encoding': 'gzip' } })), resolver: PUBLIC }),
    /too large/,
  );
});

test('fetchReadableText refuses pages with too little text and non-HTML files', async () => {
  await assert.rejects(
    fetchReadableText('https://example.com/', { httpRequest: fakeHttp(page('<p>Hi</p>')), resolver: PUBLIC }),
    /too little text/,
  );
  await assert.rejects(
    fetchReadableText('https://example.com/a.pdf', { httpRequest: fakeHttp(() => ({ status: 200, body: 'x', headers: { 'content-type': 'application/pdf' } })), resolver: PUBLIC }),
    /not a web page/,
  );
});

test('checkUrl needs no network and refuses what is not a full address', () => {
  assert.strictEqual(checkUrl(' https://example.com/a '), 'https://example.com/a');
  // CE10: a bare domain gets https:// (tests/ce10BrandVoiceL5.test.js).
  assert.strictEqual(checkUrl('example.com'), 'https://example.com/');
  assert.throws(() => checkUrl('example'), /Enter a web address/);
  assert.throws(() => checkUrl('javascript:alert(1)'), /Enter a web address/);
});

/* ── ssrfGuard additions (D2) ─────────────────────────────────────────── */

test('resolveAllowedAddresses resolves once, checks every record and fails closed', async () => {
  let asked = 0;
  const r = await resolveAllowedAddresses('https://example.com/', { resolver: async () => { asked += 1; return [{ address: PUBLIC_IP }, { address: '2606:2800:220:1::1' }]; } });
  assert.strictEqual(asked, 1);
  assert.deepStrictEqual(r.addresses.map((a) => a.family), [4, 6]);
  const ip = await resolveAllowedAddresses('http://93.184.216.34/', { resolver: async () => { throw new Error('no DNS for a literal'); } });
  assert.deepStrictEqual(ip.addresses, [{ address: PUBLIC_IP, family: 4 }]);
  await assert.rejects(resolveAllowedAddresses('http://localhost/'), (e) => e.code === 'SSRF_BLOCKED');
  await assert.rejects(resolveAllowedAddresses('http://x.example/', { resolver: async () => [{ address: '127.0.0.1' }] }), (e) => e.code === 'SSRF_BLOCKED');
  await assert.rejects(resolveAllowedAddresses('http://x.example/', { resolver: async () => [] }), (e) => e.code === 'SSRF_DNS');
  await assert.rejects(resolveAllowedAddresses('http://x.example/', { resolver: () => new Promise(() => {}), timeoutMs: 10 }), (e) => e.code === 'SSRF_DNS');
});

test('pinnedLookup answers only checked public addresses, in both callback shapes', async () => {
  const lookup = pinnedLookup([{ address: PUBLIC_IP }, { address: '127.0.0.1' }, { address: '2606:2800:220:1::1' }]);
  const all = await new Promise((resolve) => lookup('h', { all: true }, (err, list) => resolve(list)));
  assert.deepStrictEqual(all.map((a) => a.address), [PUBLIC_IP, '2606:2800:220:1::1']);
  const one = await new Promise((resolve) => lookup('h', {}, (err, address, family) => resolve([address, family])));
  assert.deepStrictEqual(one, [PUBLIC_IP, 4]);
  const v6 = await new Promise((resolve) => lookup('h', 6, (err, address) => resolve(address)));
  assert.strictEqual(v6, '2606:2800:220:1::1');
  const none = await new Promise((resolve) => pinnedLookup([{ address: '10.0.0.1' }])('h', {}, (err) => resolve(err)));
  assert.ok(none instanceof Error);
});

test('assertUrlAllowed is unchanged for its other callers', async () => {
  await assert.rejects(assertUrlAllowed('http://127.0.0.1/'), /private IP/);
  await assertUrlAllowed('https://example.com/', { resolver: PUBLIC });
});

/* ── Pasted text and the model's answer ───────────────────────────────── */

test('readPastedText needs enough words', () => {
  assert.throws(() => readPastedText('Too short.'), /at least 60 words/);
  assert.ok(readPastedText(LONG).length > 0);
});

test('parseDraftSettings clamps sliders and measures the rest from the source, never from the model (round 4, M10)', () => {
  const base = { formality: 35, warmth: 70, humor: 25, technicality: 40, perspective: 'you', sentenceStyle: 'mixed', formattingHabits: [], useWords: [], avoidWords: [] };
  const source = 'Hey folks, quick heads-up: folks like our team ship every Friday. Another heads-up for folks.';
  const raw = 'Sure! {"formality": 140, "warmth": -5, "humor": "62.4", "technicality": null, "perspective": "they", "sentenceStyle": "detailed", "formattingHabits": ["numbered-lists", "emoji-everywhere"], "useWords": ["folks", "heads-up", "synergy", "2024 launch", "quick"], "summary": "Casual and upbeat."}';
  const out = parseDraftSettings(raw, source, base);
  assert.strictEqual(out.settings.formality, 100);
  assert.strictEqual(out.settings.warmth, 0);
  assert.strictEqual(out.settings.humor, 62);
  assert.strictEqual(out.settings.technicality, 40); // missing: the base value
  // One "our" is too few to tell: the base perspective, and detected says so.
  assert.strictEqual(out.settings.perspective, 'you');
  assert.strictEqual(out.detected.perspective, null);
  assert.strictEqual(out.detected.perspectiveMixed, false);
  assert.strictEqual(out.settings.sentenceStyle, 'short'); // 2 sentences, 8 words on average
  assert.deepStrictEqual(out.settings.formattingHabits, []); // the model's "numbered-lists" is not in the text
  // Only the model's terms the text repeats: "quick" and "synergy" are not.
  assert.deepStrictEqual(out.settings.useWords, ['folks', 'heads-up']);
  assert.deepStrictEqual(out.settings.avoidWords, []);
  assert.strictEqual(out.summary, 'Casual and upbeat.');
});

test('N8: the summary the page shows has no em dash', () => {
  const out = parseDraftSettings('{"formality": 40, "summary": "Warm and plain — short sentences, no jargon — friendly to beginners."}', 'x', { avoidWords: [] });
  assert.strictEqual(out.summary, 'Warm and plain, short sentences, no jargon, friendly to beginners.');
  assert.strictEqual(cleanSummary('Direct – never stiff.'), 'Direct, never stiff.');
  assert.strictEqual(cleanSummary('Sentences of 10–20 words.'), 'Sentences of 10–20 words.');
  assert.strictEqual(cleanSummary('Bold—then calm—.'), 'Bold, then calm.');
  assert.doesNotMatch(cleanSummary('A — B'), /—/);
});

test('parseDraftSettings returns null for an answer with no usable JSON', () => {
  assert.strictEqual(parseDraftSettings('I cannot help with that.', 'x', {}), null);
  assert.strictEqual(parseDraftSettings('{"colour": "blue"}', 'x', {}), null);
});

test('the draft prompt asks for JSON only and forbids invented facts', () => {
  const p = buildDraftPrompt();
  assert.match(p, /Return ONLY one JSON object/);
  assert.match(p, /Copy them exactly from the text/);
  // Round 4: perspective, style and habits are measured, not asked.
  assert.doesNotMatch(p, /"perspective"/);
  assert.doesNotMatch(p, /—/);
});
