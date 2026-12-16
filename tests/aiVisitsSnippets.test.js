'use strict';
/**
 * AI Visits lane C: the code that runs on client websites (aiv/SPEC.md D5,
 * D9, D14, D17, sections 5 and 6).
 *
 * Every JavaScript snippet is EXECUTED, not just read:
 *  - the Cloudflare Worker is imported as a real ES module (temp .mjs file)
 *    and called with real Request objects, a fake ctx and a stubbed fetch;
 *  - the Express middleware runs in a real express app on an ephemeral port;
 *  - the Next.js proxy runs with its TypeScript annotations stripped and
 *    minimal NextRequest / NextResponse / NextFetchEvent stand-ins;
 *  - the visitor tag that GET /t.js serves (TAG_JS) runs in a vm sandbox
 *    with a fake document, location and navigator.
 * The PHP (WordPress plugin and the php snippet) is checked as text here;
 * its syntax is parsed with php-parser outside the repo (lane C report).
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { once } = require('events');
const { pathToFileURL } = require('url');
const express = require('express');

const { build, cleanTokens, ingestBase, XFF_MAX, PHP_REQUIRE } = require('../src/services/aiVisits/snippets');
const { TAG_JS, buildTag, assistantLists, refRegexLiteral } = require('../src/services/aiVisits/tagScript');
const { listAssistants } = require('../src/services/aiReferrers');

const AIV_DIR = path.join(__dirname, '..', 'src', 'services', 'aiVisits');
const PHP_PLUGIN = fs.readFileSync(path.join(AIV_DIR, 'assets', 'ai-visits-tracker.php'), 'utf8');

let catalog = null;
try {
  catalog = require('../src/services/aiVisits/catalog');
} catch {
  catalog = null; // lane A not merged yet: the token-equality test is skipped below
}

const TOKENS = catalog
  ? catalog.trackerTokens()
  : ['gptbot', 'oai-searchbot', 'chatgpt-user', 'claudebot', 'perplexity-user', 'aivisitscheck'];
const INPUT = {
  collectUrl: 'https://agency.example.com/api/public-ai-visits/collect',
  tagUrl: 'https://agency.example.com/api/public-ai-visits/t.js',
  publicKey: 'aiv_pk_AbCdEfGhIjKlMnOpQrStUvWx',
  secret: 'aiv_sk_0123456789abcdefghijABCDEFGHIJ0123456789',
  tokens: TOKENS,
  hosts: ['chatgpt.com', 'perplexity.ai'],
};
const SNIPPETS = build(INPUT);
const BEARER = `Bearer ${INPUT.secret}`;

const GPTBOT_UA = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot';
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHECK_UA = 'Mozilla/5.0 (compatible; AIVisitsCheck/1.0)';
const DASHES = /[\u2013\u2014]/;

/** The parsed JSON body of a captured ingest call, ts checked and removed. */
function hitBody(init) {
  const body = JSON.parse(init.body);
  for (const hit of body.hits || []) {
    assert.equal(typeof hit.ts, 'number');
    assert.ok(Math.abs(hit.ts - Date.now()) < 60_000, 'ts is epoch milliseconds, now');
    delete hit.ts;
  }
  return body;
}

// ─── build() ──────────────────────────────────────────────────────────────

test('build returns every InstallResponse snippet as a non-empty string', () => {
  assert.deepEqual(Object.keys(SNIPPETS).sort(), ['cloudflare', 'curl', 'express', 'nextjs', 'nextjsMiddleware', 'php', 'tag', 'wpConfig']);
  for (const [name, text] of Object.entries(SNIPPETS)) {
    assert.equal(typeof text, 'string', name);
    assert.ok(text.trim().length > 0, name);
  }
});

test('snippets are brand neutral, name "AI Visits" in their header and use no em or en dashes (D17)', () => {
  for (const [name, text] of Object.entries(SNIPPETS)) {
    assert.doesNotMatch(text, /suparank/i, name);
    assert.doesNotMatch(text, DASHES, name);
    const header = text.replace(/^<\?php\s*/, '').split('\n').slice(0, 3).join('\n');
    assert.match(header, /AI Visits/, `${name} header`);
  }
});

test('the hosts input does not change any snippet (server snippets carry bot hits only, D5)', () => {
  assert.deepEqual(build({ ...INPUT, hosts: [] }), SNIPPETS);
  assert.deepEqual(build({ ...INPUT, hosts: undefined }), SNIPPETS);
});

test('tag, curl and wp-config snippets are exact', () => {
  assert.match(
    SNIPPETS.tag,
    /\n<script async src="https:\/\/agency\.example\.com\/api\/public-ai-visits\/t\.js" data-key="aiv_pk_AbCdEfGhIjKlMnOpQrStUvWx"><\/script>\n$/,
  );
  assert.ok(SNIPPETS.curl.includes(`curl -sS -X POST '${INPUT.collectUrl}'`));
  assert.ok(SNIPPETS.curl.includes(`-H 'Authorization: ${BEARER}'`));
  assert.ok(SNIPPETS.curl.includes(`--data '{"v":1,"source":"api","test":true}'`));
  const lines = SNIPPETS.wpConfig.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\/\/ AI Visits Tracker plugin/);
  assert.equal(lines[1], "define( 'AIVT_ENDPOINT', 'https://agency.example.com/api/public-ai-visits' );");
  assert.equal(lines[2], `define( 'AIVT_KEY', '${INPUT.secret}' );`);
  assert.equal(ingestBase('https://a.example/api/public-ai-visits/collect/'), 'https://a.example/api/public-ai-visits');
});

test('values are escaped for each language: HTML attribute, shell, PHP and JavaScript', () => {
  const odd = build({
    ...INPUT,
    publicKey: 'aiv_pk_"><script>alert(1)</script>',
    secret: "aiv_sk_it's\\\"odd",
    collectUrl: "https://x.example/it's/collect",
  });
  assert.ok(odd.tag.includes('data-key="aiv_pk_&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
  assert.doesNotMatch(odd.tag, /<script>alert/);
  assert.ok(odd.curl.includes("-H 'Authorization: Bearer aiv_sk_it'\\''s\\\"odd'"));
  assert.ok(odd.curl.includes("'https://x.example/it'\\''s/collect'"));
  assert.ok(odd.php.includes("$key    = 'aiv_sk_it\\'s\\\\\"odd';"));
  assert.ok(odd.wpConfig.includes("define( 'AIVT_KEY', 'aiv_sk_it\\'s\\\\\"odd' );"));
  assert.ok(odd.wpConfig.includes("define( 'AIVT_ENDPOINT', 'https://x.example/it\\'s' );"));
  assert.ok(odd.express.includes(`process.env.AI_VISITS_KEY || ${JSON.stringify("aiv_sk_it's\\\"odd")}`));
});

test('cleanTokens keeps plain lower-case literals, drops unsafe ones, adds the install check token', () => {
  assert.deepEqual(cleanTokens(['GPTBot', 'gptbot', '', 'a', 'ab', 'x(y)', '.*', 'bot|x', 'chatgpt agent', 42, null]), [
    'gptbot',
    'chatgpt agent',
    'aivisitscheck',
  ]);
  assert.deepEqual(cleanTokens(['aivisitscheck', 'ccbot']), ['aivisitscheck', 'ccbot']);
  if (catalog) assert.deepEqual(cleanTokens(undefined), catalog.trackerTokens(), 'falls back to the catalog');
});

// ─── Cloudflare Worker (real ES module) ───────────────────────────────────

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiv-snippets-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
let moduleCount = 0;

async function loadWorker(code = SNIPPETS.cloudflare) {
  moduleCount += 1;
  const file = path.join(tmpDir, `worker-${moduleCount}.mjs`);
  fs.writeFileSync(file, code);
  const mod = await import(pathToFileURL(file).href);
  return mod.default;
}

async function runWorker(worker, opts = {}) {
  const {
    url = 'https://www.client.com/blog/post?utm_source=x&email=a%40b.example',
    headers = {},
    originStatus = 200,
    ingestRejects = false,
    ctxThrows = false,
  } = opts;
  const calls = { origin: 0, ingest: [], waitUntil: [], passThrough: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (input instanceof Request) {
      calls.origin += 1;
      return new Response('origin body', { status: originStatus, headers: { 'x-origin': '1' } });
    }
    calls.ingest.push({ url: String(input), init });
    if (ingestRejects) throw new TypeError('fetch failed');
    return new Response(null, { status: 202 });
  };
  try {
    const ctx = {
      passThroughOnException() {
        calls.passThrough += 1;
      },
      waitUntil(promise) {
        if (ctxThrows) throw new Error('waitUntil broke');
        calls.waitUntil.push(promise);
      },
    };
    const response = await worker.fetch(new Request(url, { headers }), {}, ctx);
    await Promise.all(calls.waitUntil); // the report never rejects
    return { response, calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('cloudflare: a GPTBot request is reported through ctx.waitUntil with the collect body', async () => {
  const worker = await loadWorker();
  assert.equal(typeof worker.fetch, 'function');
  const { response, calls } = await runWorker(worker, {
    headers: {
      'user-agent': GPTBOT_UA,
      'cf-connecting-ip': '203.0.113.7',
      cookie: 'session=abc123',
      authorization: 'Basic dXNlcjpwYXNz',
    },
  });
  assert.equal(calls.passThrough, 1, 'fails open on exceptions');
  assert.equal(calls.origin, 1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-origin'), '1');
  assert.equal(await response.text(), 'origin body');
  assert.equal(calls.waitUntil.length, 1);
  assert.equal(calls.ingest.length, 1);
  const [{ url, init }] = calls.ingest;
  assert.equal(url, INPUT.collectUrl);
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'content-type': 'application/json', authorization: BEARER }, 'no cookie, no visitor authorization');
  assert.deepEqual(hitBody(init), {
    v: 1,
    source: 'cloudflare',
    hits: [{ ua: GPTBOT_UA, path: '/blog/post', status: 200, ip: '203.0.113.7', host: 'www.client.com', sig: null, method: 'GET' }],
  });
  assert.doesNotMatch(init.body, /abc123|dXNlcjpwYXNz|email/);
});

test('cloudflare: a Chrome visit sends nothing and gets the origin response', async () => {
  const worker = await loadWorker();
  const { response, calls } = await runWorker(worker, { headers: { 'user-agent': CHROME_UA } });
  assert.equal(calls.ingest.length, 0);
  assert.equal(calls.waitUntil.length, 0);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'origin body');
});

test('cloudflare: the origin response still comes back when the ingest fetch rejects or ctx breaks', async () => {
  const worker = await loadWorker();
  const rejected = await runWorker(worker, { headers: { 'user-agent': GPTBOT_UA }, ingestRejects: true, originStatus: 404 });
  assert.equal(rejected.calls.ingest.length, 1);
  assert.equal(rejected.response.status, 404);
  assert.equal(await rejected.response.text(), 'origin body');
  const broken = await runWorker(worker, { headers: { 'user-agent': GPTBOT_UA }, ctxThrows: true });
  assert.equal(broken.response.status, 200);
});

test('cloudflare: Signature-Agent requests are reported, status comes from the origin', async () => {
  const worker = await loadWorker();
  const { calls } = await runWorker(worker, {
    url: 'https://client.com/robots.txt',
    headers: { 'user-agent': CHROME_UA, 'signature-agent': '"https://chatgpt.com"' },
    originStatus: 404,
  });
  assert.equal(calls.ingest.length, 1);
  const body = hitBody(calls.ingest[0].init);
  assert.equal(body.hits[0].sig, '"https://chatgpt.com"');
  assert.equal(body.hits[0].status, 404);
  assert.equal(body.hits[0].path, '/robots.txt');
});

test('cloudflare: the setup comment asks for routes on both the bare host and www (C45)', () => {
  const header = SNIPPETS.cloudflare.slice(0, SNIPPETS.cloudflare.indexOf('const AIV_URL'));
  assert.match(header, / example\.com\/\* /);
  assert.match(header, / www\.example\.com\/\*/);
  assert.match(header, /must cover the address your site opens on/);
});

test('cloudflare: the install check keeps its ?aiv_check query, other hits never do', async () => {
  const worker = await loadWorker();
  const { calls } = await runWorker(worker, { url: 'https://client.com/?aiv_check=n0nce', headers: { 'user-agent': CHECK_UA } });
  assert.equal(hitBody(calls.ingest[0].init).hits[0].path, '/?aiv_check=n0nce');
  const bot = await runWorker(worker, { url: 'https://client.com/?aiv_check=n0nce', headers: { 'user-agent': GPTBOT_UA } });
  assert.equal(hitBody(bot.calls.ingest[0].init).hits[0].path, '/');
});

// ─── Express middleware (real app, ephemeral port) ────────────────────────

function loadExpress({ fetchImpl, env = {} } = {}) {
  // The snippet uses the global fetch; it is passed in here instead.
  return new Function('fetch', 'process', 'AbortSignal', `${SNIPPETS.express}\nreturn aiVisits;`)(fetchImpl, { env }, AbortSignal);
}

async function withExpressApp(aiVisits, fn, { trustProxy = false } = {}) {
  const app = express();
  if (trustProxy) app.set('trust proxy', true);
  app.use(aiVisits);
  app.get('/page', (req, res) => res.send('ok'));
  app.get('/down', (req, res) => res.status(503).send('down'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

/**
 * The same app on a Unix socket, as behind nginx (proxy_pass http://unix:...)
 * or Passenger: the socket has no remote address. fn(get) sends GET requests.
 */
async function withUnixExpressApp(aiVisits, fn) {
  const app = express();
  app.use(aiVisits);
  app.get('/page', (req, res) => res.send('ok'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiv-'));
  const socketPath = path.join(dir, 's.sock');
  const server = app.listen(socketPath);
  await once(server, 'listening');
  const get = (p, headers) => new Promise((resolve, reject) => {
    http.get({ socketPath, path: p, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  try {
    return await fn(get);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A fetch stub that records calls and lets the test wait for the next one. */
function recorder({ rejects = false } = {}) {
  const calls = [];
  let waiters = [];
  const fetchImpl = (url, init) => {
    calls.push({ url: String(url), init });
    waiters.forEach((w) => w());
    waiters = [];
    return rejects ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(new Response(null, { status: 202 }));
  };
  const next = (count) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no ingest call')), 2000);
    const check = () => {
      if (calls.length >= count) {
        clearTimeout(timer);
        resolve();
      } else {
        waiters.push(check);
      }
    };
    check();
  });
  return { calls, fetchImpl, next };
}

test('express: a bot hit is sent after the response with res.statusCode, people are never sent', async () => {
  const rec = recorder();
  await withExpressApp(loadExpress({ fetchImpl: rec.fetchImpl }), async (base) => {
    const human = await fetch(`${base}/page`, { headers: { 'user-agent': CHROME_UA } });
    assert.equal(await human.text(), 'ok');
    const bot = await fetch(`${base}/missing?token=s3cret`, {
      headers: {
        'user-agent': GPTBOT_UA,
        'x-forwarded-for': '198.51.100.9, 10.0.0.1',
        cookie: 'session=abc123',
        authorization: 'Basic dXNlcjpwYXNz',
      },
    });
    assert.equal(bot.status, 404);
    await rec.next(1);
    const down = await fetch(`${base}/down`, { headers: { 'user-agent': 'Claude-User/1.0 (claudebot)' } });
    assert.equal(down.status, 503);
    await rec.next(2);
  });
  assert.equal(rec.calls.length, 2, 'the Chrome visit was never reported');
  const [first, second] = rec.calls;
  assert.equal(first.url, INPUT.collectUrl);
  assert.equal(first.init.method, 'POST');
  assert.deepEqual(first.init.headers, { 'content-type': 'application/json', authorization: BEARER });
  assert.ok(first.init.signal instanceof AbortSignal, 'the report has a timeout');
  const body = hitBody(first.init);
  assert.equal(body.v, 1);
  assert.equal(body.source, 'node');
  const hit = body.hits[0];
  assert.match(hit.ip, /127\.0\.0\.1$/);
  delete hit.ip;
  assert.deepEqual(hit, {
    ua: GPTBOT_UA,
    path: '/missing',
    status: 404,
    cfip: '',
    xff: '198.51.100.9, 10.0.0.1',
    host: '127.0.0.1',
    sig: null,
    method: 'GET',
  });
  assert.doesNotMatch(first.init.body, /abc123|dXNlcjpwYXNz|s3cret/);
  assert.equal(hitBody(second.init).hits[0].status, 503);
});

test('express: ip is the connecting address even with "trust proxy" on, xff is the whole chain, cfip is sent (C20)', async () => {
  // No advice to turn on "trust proxy", and req.ip (which it makes visitor-controlled) is not sent.
  assert.doesNotMatch(SNIPPETS.express, /app\.set\(|=\s*req\.ip\b|ip:\s*req\.ip\b/);
  for (const trustProxy of [false, true]) {
    const rec = recorder();
    await withExpressApp(
      loadExpress({ fetchImpl: rec.fetchImpl }),
      async (base) => {
        await fetch(`${base}/page`, {
          headers: {
            'user-agent': GPTBOT_UA,
            // The visitor wrote the left entry; the site's proxy added the right one.
            'x-forwarded-for': '20.15.240.70, 198.51.100.9',
            'cf-connecting-ip': '203.0.113.50',
          },
        });
        await rec.next(1);
      },
      { trustProxy },
    );
    const hit = hitBody(rec.calls[0].init).hits[0];
    assert.match(hit.ip, /127\.0\.0\.1$/, `trust proxy ${trustProxy}: the socket address, never the visitor's text`);
    assert.equal(hit.xff, '20.15.240.70, 198.51.100.9');
    assert.equal(hit.cfip, '203.0.113.50');
  }
});

test('express: on a Unix socket (nginx proxy_pass to unix:, Passenger) the hit is sent from 127.0.0.1, so the proxy entry is read (V3-1)', async () => {
  const rec = recorder();
  await withUnixExpressApp(loadExpress({ fetchImpl: rec.fetchImpl }), async (get) => {
    assert.equal(await get('/page', { 'user-agent': GPTBOT_UA, 'x-forwarded-for': '20.15.240.70' }), 200);
    await rec.next(1);
  });
  const hit = hitBody(rec.calls[0].init).hits[0];
  assert.equal(hit.ip, '127.0.0.1', 'a local proxy, never an empty address');
  assert.equal(hit.xff, '20.15.240.70');
});

test('express: a chain longer than 300 characters keeps its end, cut at an entry', async () => {
  const rec = recorder();
  const spoofed = Array.from({ length: 40 }, (_, i) => `20.15.240.${i}`).join(', ');
  await withExpressApp(loadExpress({ fetchImpl: rec.fetchImpl }), async (base) => {
    await fetch(`${base}/page`, { headers: { 'user-agent': GPTBOT_UA, 'x-forwarded-for': `${spoofed}, 198.51.100.9` } });
    await rec.next(1);
  });
  const { xff } = hitBody(rec.calls[0].init).hits[0];
  assert.equal(XFF_MAX, 300);
  assert.ok(xff.length <= XFF_MAX, `${xff.length} characters`);
  assert.ok(xff.endsWith(', 198.51.100.9'), 'the address the proxy added is kept');
  for (const entry of xff.split(',')) assert.match(entry.trim(), /^\d+\.\d+\.\d+\.\d+$/, 'no entry is cut in half');
});

test('express: a failing ingest never breaks the app, and AI_VISITS_KEY overrides the pasted key', async () => {
  const rec = recorder({ rejects: true });
  await withExpressApp(loadExpress({ fetchImpl: rec.fetchImpl, env: { AI_VISITS_KEY: 'aiv_sk_fromtheenvironment' } }), async (base) => {
    for (let i = 1; i <= 2; i += 1) {
      const res = await fetch(`${base}/page`, { headers: { 'user-agent': GPTBOT_UA } });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
      await rec.next(i);
    }
  });
  assert.equal(rec.calls[0].init.headers.authorization, 'Bearer aiv_sk_fromtheenvironment');
});

test('express: the install check keeps its query', async () => {
  const rec = recorder();
  await withExpressApp(loadExpress({ fetchImpl: rec.fetchImpl }), async (base) => {
    await fetch(`${base}/page?aiv_check=abc`, { headers: { 'user-agent': CHECK_UA } });
    await rec.next(1);
  });
  assert.equal(hitBody(rec.calls[0].init).hits[0].path, '/page?aiv_check=abc');
});

// ─── Next.js proxy (TypeScript stripped, Next objects faked) ──────────────

const NEXT = Object.freeze({ next: true });
// proxy.ts (Next.js 16) and middleware.ts (Next.js 15 or older): same logic, one name each.
const NEXT_VARIANTS = [
  ['nextjs', 'proxy'],
  ['nextjsMiddleware', 'middleware'],
];

/** The TypeScript annotations of the Next.js snippets removed (they are the only TypeScript used). */
const stripTypes = (code) => code.replace(/: NextRequest\b/g, '').replace(/: NextFetchEvent\b/g, '');

/** Runs a Next.js snippet as a function; `proxy` is its default-exported handler, whatever its name. */
function loadNext({ fetchImpl, env = {}, snippet = 'nextjs' }) {
  const fnName = NEXT_VARIANTS.find(([key]) => key === snippet)[1];
  const code = stripTypes(SNIPPETS[snippet])
    .replace(/^import .*$/gm, '')
    .replace(/^export (?:default )?(function|const) /gm, '$1 ');
  const NextResponse = { next: () => NEXT };
  return new Function('NextResponse', 'fetch', 'process', `${code}\nreturn { proxy: ${fnName}, config };`)(NextResponse, fetchImpl, { env });
}

/** The Next.js snippet as a real ES module (types stripped, next/server stubbed). */
async function importNext(snippet) {
  moduleCount += 1;
  const file = path.join(tmpDir, `next-${moduleCount}.mjs`);
  const code = stripTypes(SNIPPETS[snippet])
    .replace(/^import type .*$/gm, '')
    .replace(/^import \{ NextResponse \} from "next\/server";$/m, 'const NextResponse = { next: () => "next" };');
  fs.writeFileSync(file, code);
  return import(pathToFileURL(file).href);
}

function nextRequest(url, headers) {
  return { url, method: 'GET', headers: new Headers(headers), nextUrl: new URL(url) };
}

async function runProxy(mod, url, headers, { waitUntilThrows = false } = {}) {
  const promises = [];
  const event = {
    waitUntil(p) {
      if (waitUntilThrows) throw new Error('waitUntil broke');
      promises.push(p);
    },
  };
  const result = mod.proxy(nextRequest(url, headers), event);
  await Promise.all(promises);
  return { result, promises };
}

for (const [snippet, fnName] of NEXT_VARIANTS) {
  test(`${snippet}: a bot hit goes through event.waitUntil with status 0, the last x-forwarded-for entry as ip, the chain and cfip`, async () => {
    const rec = recorder();
    const mod = loadNext({ fetchImpl: rec.fetchImpl, snippet });
    const { result, promises } = await runProxy(mod, 'https://www.client.com/docs/page?ref=x', {
      'user-agent': GPTBOT_UA,
      // The visitor wrote the left entry; the proxy in front of Next.js added the right one.
      'x-forwarded-for': '20.15.240.70, 198.51.100.20',
      'cf-connecting-ip': '203.0.113.9',
      cookie: 'session=abc123',
    });
    assert.equal(result, NEXT);
    assert.equal(promises.length, 1);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].url, INPUT.collectUrl);
    assert.deepEqual(rec.calls[0].init.headers, { 'content-type': 'application/json', authorization: BEARER });
    assert.deepEqual(hitBody(rec.calls[0].init), {
      v: 1,
      source: 'nextjs',
      hits: [{
        ua: GPTBOT_UA,
        path: '/docs/page',
        status: 0,
        ip: '198.51.100.20',
        cfip: '203.0.113.9',
        xff: '20.15.240.70, 198.51.100.20',
        host: 'www.client.com',
        sig: null,
        method: 'GET',
      }],
    });
    assert.doesNotMatch(rec.calls[0].init.body, /abc123/);
  });

  test(`${snippet}: a single x-forwarded-for entry (Vercel) is the ip, and no header sends an empty ip`, async () => {
    const rec = recorder();
    const mod = loadNext({ fetchImpl: rec.fetchImpl, snippet });
    await runProxy(mod, 'https://client.com/a', { 'user-agent': GPTBOT_UA, 'x-forwarded-for': '198.51.100.20' });
    await runProxy(mod, 'https://client.com/b', { 'user-agent': GPTBOT_UA });
    const [vercel, bare] = rec.calls.map((c) => hitBody(c.init).hits[0]);
    assert.deepEqual([vercel.ip, vercel.xff, vercel.cfip], ['198.51.100.20', '198.51.100.20', '']);
    assert.deepEqual([bare.ip, bare.xff, bare.cfip], ['', '', '']);
  });

  test(`${snippet}: people are not sent, and reporting failures never block the page`, async () => {
    const rec = recorder({ rejects: true });
    const mod = loadNext({ fetchImpl: rec.fetchImpl, env: { AI_VISITS_KEY: 'aiv_sk_fromtheenvironment' }, snippet });
    const human = await runProxy(mod, 'https://client.com/', { 'user-agent': CHROME_UA });
    assert.equal(human.result, NEXT);
    assert.equal(human.promises.length, 0);
    assert.equal(rec.calls.length, 0);
    const rejected = await runProxy(mod, 'https://client.com/llms.txt', { 'user-agent': GPTBOT_UA });
    assert.equal(rejected.result, NEXT);
    assert.equal(rec.calls[0].init.headers.authorization, 'Bearer aiv_sk_fromtheenvironment');
    const broken = await runProxy(mod, 'https://client.com/', { 'user-agent': GPTBOT_UA }, { waitUntilThrows: true });
    assert.equal(broken.result, NEXT);
  });

  test(`${snippet}: the matcher keeps robots.txt and llms.txt and skips build files and images`, () => {
    const mod = loadNext({ fetchImpl: () => Promise.resolve(), snippet });
    assert.equal(mod.config.matcher.length, 1);
    const re = new RegExp(`^${mod.config.matcher[0]}$`);
    for (const p of ['/', '/robots.txt', '/llms.txt', '/sitemap.xml', '/blog/post']) assert.ok(re.test(p), p);
    for (const p of ['/_next/static/chunks/app.js', '/_next/image', '/_next/image/x']) assert.ok(!re.test(p), p);
  });

  test(`${snippet}: the handler is a default export, so Next.js finds it in proxy.ts and in middleware.ts (C17)`, async () => {
    const text = SNIPPETS[snippet];
    assert.match(text, new RegExp(`^export default function ${fnName}\\(request: NextRequest, event: NextFetchEvent\\) \\{$`, 'm'));
    assert.doesNotMatch(text, /^export function /m, 'no named handler export');
    const mod = await importNext(snippet);
    assert.equal(typeof mod.default, 'function');
    assert.ok(Array.isArray(mod.config.matcher));
    // next/dist/build/templates/middleware.js (12.2 to 16): (isProxy ? mod.proxy : mod.middleware) || mod.default
    for (const page of ['/proxy', '/src/proxy', '/middleware', '/src/middleware']) {
      const isProxy = page === '/proxy' || page === '/src/proxy';
      const handler = (isProxy ? mod.proxy : mod.middleware) || mod.default;
      assert.equal(typeof handler, 'function', `${snippet} saved as ${page}.ts`);
    }
  });
}

test('nextjs: the headers name the right file for each Next.js version', () => {
  const proxyHeader = SNIPPETS.nextjs.slice(0, SNIPPETS.nextjs.indexOf('import '));
  assert.match(proxyHeader, /Next\.js 16: save this file as proxy\.ts/);
  assert.match(proxyHeader, /Next\.js 15 or older: save it as middleware\.ts\./);
  assert.doesNotMatch(proxyHeader, /rename/, 'nothing to rename: the default export works under both names');
  const middlewareHeader = SNIPPETS.nextjsMiddleware.slice(0, SNIPPETS.nextjsMiddleware.indexOf('import '));
  assert.match(middlewareHeader, /Next\.js 15 or older \(12\.2 and newer\): save this file as middleware\.ts/);
  assert.match(middlewareHeader, /Next\.js 16: use the proxy\.ts version instead\./);
});

// ─── Visitor tag (TAG_JS in a vm sandbox) ─────────────────────────────────

const TAG_SRC = 'https://agency.example.com/api/public-ai-visits/t.js?v=3';
const BEACON_URL = 'https://agency.example.com/api/public-ai-visits/b';

function tagEnv(opts = {}) {
  const {
    src = TAG_SRC,
    key = 'aiv_pk_tagkey123',
    referrer = '',
    href = 'https://www.client.com/blog/post?x=1',
    currentScript = true,
    beacon = 'ok',
    // undefined: no window.performance; null: no navigation entry; else the navigation type.
    navType,
  } = opts;
  const loc = new URL(href);
  const script = { src, getAttribute: (name) => (name === 'data-key' ? key : null) };
  const beacons = [];
  const fetches = [];
  const navigator = {};
  if (beacon !== 'missing') {
    navigator.sendBeacon = (url, data) => {
      beacons.push({ url, data });
      return beacon === 'ok';
    };
  }
  const window = {
    location: { hostname: loc.hostname, pathname: loc.pathname, search: loc.search, href },
    navigator,
    fetch: (url, init) => {
      fetches.push({ url, init });
      return Promise.resolve({});
    },
  };
  if (navType !== undefined) {
    window.performance = {
      getEntriesByType: (kind) => (kind === 'navigation' && navType !== null ? [{ type: navType }] : []),
    };
  }
  const document = {
    currentScript: currentScript ? script : null,
    referrer,
    querySelector: (selector) => (selector === 'script[data-key][src*="/t.js"]' ? script : null),
  };
  const context = vm.createContext({ window, document, URL, Blob });
  const run = () => vm.runInContext(TAG_JS, context);
  return { run, beacons, fetches, window };
}

/** Runs the tag once and returns the beacon body (or null when nothing was sent). */
async function tagBeacon(opts) {
  const env = tagEnv(opts);
  env.run();
  assert.equal(env.fetches.length, 0);
  if (!env.beacons.length) return null;
  assert.equal(env.beacons.length, 1);
  assert.equal(env.beacons[0].url, BEACON_URL);
  assert.equal(env.beacons[0].data.type, 'text/plain');
  return JSON.parse(await env.beacons[0].data.text());
}

test('tag: a visit from chatgpt.com sends one text/plain beacon to /b with the documented fields', async () => {
  assert.deepEqual(await tagBeacon({ referrer: 'https://chatgpt.com/c/123' }), {
    k: 'aiv_pk_tagkey123',
    p: '/blog/post',
    r: 'chatgpt.com',
    u: '',
    h: 'www.client.com',
  });
});

test('tag: utm_source naming an assistant counts without a referrer, read in any case', async () => {
  const perplexity = await tagBeacon({ href: 'https://client.com/pricing?utm_source=perplexity&utm_medium=x' });
  assert.deepEqual(perplexity, { k: 'aiv_pk_tagkey123', p: '/pricing', r: '', u: 'perplexity', h: 'client.com' });
  assert.equal((await tagBeacon({ href: 'https://client.com/?UTM_SOURCE=ChatGPT.com' })).u, 'chatgpt.com');
  assert.equal((await tagBeacon({ href: 'https://client.com/?utm_source=aiv-check' })).u, 'aiv-check');
  assert.equal(await tagBeacon({ href: 'https://client.com/?utm_source=newsletter' }), null);
});

test('tag: search engines, look-alike hosts and same-site referrers send nothing', async () => {
  for (const referrer of [
    'https://www.google.com/',
    'https://www.bing.com/search?q=x',
    'https://notperplexity.ai/',
    'https://perplexity.ai.evil.example/',
    'https://evilchatgpt.com/',
    'https://www.client.com/other',
    'https://blog.client.com/post',
    '',
  ]) {
    assert.equal(await tagBeacon({ referrer }), null, referrer || '(no referrer)');
  }
  // An internal click keeps a utm_source from the landing page: still not a new visit.
  assert.equal(await tagBeacon({ referrer: 'https://client.com/', href: 'https://www.client.com/a?utm_source=chatgpt.com' }), null);
});

test('tag: every assistant host and domain from aiReferrers counts (www. optional, domains with subdomains)', async () => {
  const lists = assistantLists();
  assert.ok(lists.hosts.length > 5 && lists.domains.length > 0);
  for (const host of listAssistants().flatMap((a) => a.hosts)) {
    assert.equal((await tagBeacon({ referrer: `https://${host}/x` })).r, host, host);
    assert.equal((await tagBeacon({ referrer: `https://www.${host}/x` })).r, `www.${host}`, `www.${host}`);
  }
  for (const domain of listAssistants().flatMap((a) => a.domains)) {
    assert.ok(await tagBeacon({ referrer: `https://${domain}/` }), domain);
    assert.ok(await tagBeacon({ referrer: `https://chat.${domain}/` }), `chat.${domain}`);
  }
  const re = vm.runInNewContext(refRegexLiteral({ hosts: ['claude.ai'], domains: ['perplexity.ai'] }));
  assert.ok(re.test('www.claude.ai') && re.test('m.perplexity.ai') && !re.test('xclaude.ai') && !re.test('sub.claude.ai'));
});

test('tag: runs once per page, falls back to fetch keepalive, finds itself without currentScript', async () => {
  const twice = tagEnv({ referrer: 'https://claude.ai/' });
  twice.run();
  twice.run();
  assert.equal(twice.beacons.length, 1);

  for (const beacon of ['missing', 'refused']) {
    const env = tagEnv({ referrer: 'https://www.perplexity.ai/search', beacon });
    env.run();
    assert.equal(env.fetches.length, 1, beacon);
    const { url, init } = env.fetches[0];
    assert.equal(url, BEACON_URL);
    assert.deepEqual({ ...init, body: undefined }, { method: 'POST', body: undefined, keepalive: true, mode: 'no-cors', credentials: 'omit' });
    assert.equal(JSON.parse(init.body).r, 'www.perplexity.ai');
  }

  assert.ok(await tagBeacon({ referrer: 'https://gemini.google.com/app', currentScript: false }));
});

test('tag: a missing key, a foreign script URL or a hostile page never throws or sends', async () => {
  assert.equal(await tagBeacon({ referrer: 'https://chatgpt.com/', key: null }), null);
  assert.equal(await tagBeacon({ referrer: 'https://chatgpt.com/', src: 'https://cdn.example.com/other.js' }), null);
  const hostile = vm.createContext({
    window: {
      get location() {
        throw new Error('blocked');
      },
    },
    document: { currentScript: { src: TAG_SRC, getAttribute: () => 'aiv_pk_x' }, referrer: 'https://chatgpt.com/' },
    URL,
    Blob,
  });
  assert.doesNotThrow(() => vm.runInContext(TAG_JS, hostile));
});

test('tag: a reload or a Back or Forward visit sends nothing, a new navigation sends once (C33)', async () => {
  const referrer = 'https://chatgpt.com/c/1';
  assert.equal(await tagBeacon({ referrer, navType: 'reload' }), null, 'reload');
  assert.equal(await tagBeacon({ referrer, navType: 'back_forward' }), null, 'back_forward');
  assert.equal((await tagBeacon({ referrer, navType: 'navigate' })).r, 'chatgpt.com', 'navigate');
  assert.equal((await tagBeacon({ referrer, navType: 'prerender' })).r, 'chatgpt.com', 'prerender');
  // Browsers without navigation timing still count the visit.
  assert.equal((await tagBeacon({ referrer, navType: null })).r, 'chatgpt.com', 'no navigation entry');
  assert.equal((await tagBeacon({ referrer })).r, 'chatgpt.com', 'no performance API');
  // utm_source visits follow the same rule.
  assert.equal(await tagBeacon({ href: 'https://client.com/?utm_source=perplexity', navType: 'reload' }), null);
});

test('tag: the install check is sent even on a reload', async () => {
  for (const navType of ['reload', 'back_forward']) {
    const body = await tagBeacon({ href: 'https://client.com/?utm_source=aiv-check', navType });
    assert.equal(body && body.u, 'aiv-check', navType);
  }
});

test('tag: the served string is compact, brand neutral and built from the readable source', () => {
  assert.ok(Buffer.byteLength(TAG_JS) < 1600, `TAG_JS is ${Buffer.byteLength(TAG_JS)} bytes`);
  assert.doesNotMatch(TAG_JS, /suparank/i);
  assert.doesNotMatch(TAG_JS, /document\.cookie|localStorage|sessionStorage/);
  assert.equal(buildTag(), TAG_JS);
  assert.throws(() => buildTag('(function(){})();'), /placeholder/);
  assert.throws(() => buildTag('var a = /AIV_REF/; var b = `x`;'), /template literals/);
});

// ─── Contract with lane A's ingest (what the snippets send is accepted) ───

let ingest = null;
let aggregator = null;
try {
  ingest = require('../src/services/aiVisits/ingest');
  aggregator = require('../src/services/aiVisits/aggregator');
} catch {
  ingest = null; // lane A not merged yet
}
const SKIP_INGEST = ingest && aggregator ? false : 'lane A ingest.js is not merged yet';
const SITE_CTX = Object.freeze({
  siteId: '64b7f0000000000000000001',
  workspaceId: '64b7f0000000000000000002',
  organizationId: '64b7f0000000000000000003',
  host: 'client.com',
  extraHosts: [],
  enabled: true,
  dailyCap: 1000,
});

/** Runs fn with aggregator.record stubbed (no database) and returns the recorded events. */
async function recordedEvents(fn) {
  const events = [];
  const original = aggregator.record;
  aggregator.record = (ctx, event) => {
    events.push(event);
    return 'ok';
  };
  try {
    await fn();
  } finally {
    aggregator.record = original;
  }
  return events;
}

test('contract: the ingest accepts the hits of the Cloudflare, Express and Next.js snippets', { skip: SKIP_INGEST }, async () => {
  const bodies = [];
  const worker = await loadWorker();
  const cf = await runWorker(worker, { headers: { 'user-agent': GPTBOT_UA, 'cf-connecting-ip': '203.0.113.7' }, originStatus: 404 });
  bodies.push(JSON.parse(cf.calls.ingest[0].init.body));
  for (const [snippet] of NEXT_VARIANTS) {
    const nextRec = recorder();
    await runProxy(loadNext({ fetchImpl: nextRec.fetchImpl, snippet }), 'https://client.com/a', {
      'user-agent': GPTBOT_UA,
      'x-forwarded-for': '198.51.100.20',
    });
    bodies.push(JSON.parse(nextRec.calls[0].init.body));
  }
  const expRec = recorder();
  await withExpressApp(loadExpress({ fetchImpl: expRec.fetchImpl }), async (base) => {
    await fetch(`${base}/page`, { headers: { 'user-agent': GPTBOT_UA } });
    await expRec.next(1);
  });
  bodies.push(JSON.parse(expRec.calls[0].init.body));

  for (const body of bodies) {
    let result = null;
    const events = await recordedEvents(() => {
      result = ingest.processCollect(SITE_CTX, body);
    });
    assert.equal(result.accepted, 1, body.source);
    assert.equal(result.ignored, 0, body.source);
    assert.equal(result.source, body.source);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'bot', body.source);
  }
});

test('contract: behind a private proxy a visitor-written X-Forwarded-For entry never verifies a fake bot (C20)', { skip: SKIP_INGEST }, async () => {
  const ipRanges = require('../src/services/aiVisits/ipRanges');
  const GPTBOT_IP = '20.15.240.70';
  ipRanges._setRanges('openai-gptbot', ['20.15.240.64/28']);
  try {
    /** The verification of one GPTBot hit that went through the Express snippet (the app sees 127.0.0.1). */
    const verdict = async (xff, { trustProxy = false } = {}) => {
      const rec = recorder();
      await withExpressApp(
        loadExpress({ fetchImpl: rec.fetchImpl }),
        async (base) => {
          await fetch(`${base}/page`, { headers: { 'user-agent': GPTBOT_UA, 'x-forwarded-for': xff } });
          await rec.next(1);
        },
        { trustProxy },
      );
      const events = await recordedEvents(() => ingest.processCollect(SITE_CTX, JSON.parse(rec.calls[0].init.body)));
      assert.equal(events.length, 1);
      return events[0].verified;
    };
    // The real GPTBot, as the proxy in front of the app saw it.
    assert.equal(await verdict(GPTBOT_IP), 'verified');
    // A scraper that wrote a GPTBot address into X-Forwarded-For: the proxy added its real address on the right.
    for (const trustProxy of [false, true]) {
      assert.notEqual(await verdict(`${GPTBOT_IP}, 198.51.100.9`, { trustProxy }), 'verified', `trust proxy ${trustProxy}`);
    }

    // The same app on a Unix socket (V3-1): the real bot verifies, a written entry never does.
    const unixVerdict = async (xff) => {
      const rec = recorder();
      await withUnixExpressApp(loadExpress({ fetchImpl: rec.fetchImpl }), async (get) => {
        await get('/page', { 'user-agent': GPTBOT_UA, ...(xff ? { 'x-forwarded-for': xff } : {}) });
        await rec.next(1);
      });
      const events = await recordedEvents(() => ingest.processCollect(SITE_CTX, JSON.parse(rec.calls[0].init.body)));
      assert.equal(events.length, 1);
      return events[0].verified;
    };
    assert.equal(await unixVerdict(GPTBOT_IP), 'verified', 'unix socket: the proxy saw the real bot');
    assert.notEqual(await unixVerdict(`${GPTBOT_IP}, 198.51.100.9`), 'verified', 'unix socket: a visitor-written entry');
    assert.equal(await unixVerdict(''), 'unknown', 'unix socket: no proxy header');
  } finally {
    ipRanges._reset();
  }
});

test('contract: ts in epoch milliseconds is the event time, and the install check nonce arrives', { skip: SKIP_INGEST }, async () => {
  const worker = await loadWorker();
  const bot = await runWorker(worker, { headers: { 'user-agent': GPTBOT_UA } });
  const body = JSON.parse(bot.calls.ingest[0].init.body);
  const earlier = Date.now() - 5 * 60_000;
  body.hits[0].ts = earlier;
  const botEvents = await recordedEvents(() => ingest.processCollect(SITE_CTX, body));
  assert.equal(new Date(botEvents[0].at).getTime(), earlier);

  const check = await runWorker(worker, { url: 'https://client.com/?aiv_check=n0nce42', headers: { 'user-agent': CHECK_UA } });
  const checkEvents = await recordedEvents(() => ingest.processCollect(SITE_CTX, JSON.parse(check.calls.ingest[0].init.body)));
  assert.equal(checkEvents.length, 1);
  assert.equal(checkEvents[0].kind, 'check');
  assert.equal(checkEvents[0].nonce, 'n0nce42');
});

test('contract: the WordPress test and heartbeat body is accepted, an empty cache value reads as none', { skip: SKIP_INGEST }, () => {
  // The body aivt_send_test() posts (aivt_meta(): cache is '' when no page cache is found).
  const result = ingest.processCollect(SITE_CTX, {
    v: 1,
    source: 'wordpress',
    test: true,
    meta: { plugin: '1.0.0', wp: '6.8.1', php: '8.2.10', cache: '' },
  });
  assert.deepEqual(result, { test: true, source: 'wordpress', meta: { plugin: '1.0.0', wp: '6.8.1', php: '8.2.10', cache: null } });
  const curl = ingest.processCollect(SITE_CTX, JSON.parse(SNIPPETS.curl.match(/--data '([^']+)'/)[1]));
  assert.equal(curl.test, true);
  assert.equal(curl.source, 'api');
});

test('contract: the beacon of the visitor tag is parsed and counted for the right assistant', { skip: SKIP_INGEST }, async () => {
  const cases = [
    [{ referrer: 'https://chatgpt.com/' }, { kind: 'ref', assistantId: 'chatgpt' }],
    [{ href: 'https://client.com/p?utm_source=perplexity' }, { kind: 'ref', assistantId: 'perplexity' }],
    [{ referrer: 'https://claude.ai/chat/1' }, { kind: 'ref', assistantId: 'claude' }],
    [{ href: 'https://client.com/?utm_source=aiv-check' }, { kind: 'check' }],
  ];
  for (const [opts, expected] of cases) {
    const env = tagEnv(opts);
    env.run();
    const data = ingest.parseBeacon(await env.beacons[0].data.text());
    assert.ok(data, 'the beacon parses');
    let outcome = null;
    const events = await recordedEvents(() => {
      outcome = ingest.processBeacon(SITE_CTX, data, { originHost: 'www.client.com', refererHost: 'www.client.com' });
    });
    assert.notEqual(outcome, 'ignored', JSON.stringify(opts));
    assert.equal(events.length, 1);
    for (const [k, v] of Object.entries(expected)) assert.equal(events[0][k], v, `${JSON.stringify(opts)} ${k}`);
  }
});

// ─── WordPress plugin (text checks; syntax parsed with php-parser separately) ──

test('wordpress plugin: brand neutral header with the required fields (D14)', () => {
  assert.doesNotMatch(PHP_PLUGIN, /suparank/i);
  assert.doesNotMatch(PHP_PLUGIN, DASHES);
  const header = PHP_PLUGIN.slice(0, PHP_PLUGIN.indexOf('*/'));
  for (const line of [
    /\* Plugin Name: +AI Visits Tracker\n/,
    /\* Version: +1\.0\.0\n/,
    /\* Requires at least: +5\.6\n/,
    /\* Requires PHP: +7\.2\n/,
    /\* License: +GPL-2\.0-or-later\n/,
    /\* Text Domain: +ai-visits-tracker\n/,
    /\* Description: +\S/,
  ]) {
    assert.match(header, line);
  }
  assert.doesNotMatch(header, /Author|Plugin URI/);
});

test('wordpress plugin: captures on shutdown at PHP_INT_MAX and keeps the safety rules', () => {
  assert.match(PHP_PLUGIN, /add_action\( 'shutdown', 'aivt_shutdown', PHP_INT_MAX \);/);
  for (const needle of [
    "wp_unslash( $_SERVER[ $name ] )",
    'http_response_code()',
    "'HTTP_SIGNATURE_AGENT'",
    "'HTTP_CF_CONNECTING_IP'",
    "'HTTP_X_FORWARDED_FOR'",
    'fastcgi_finish_request()',
    'litespeed_finish_request()',
    "'redirection' => 0",
    "check_admin_referer( 'aivt_send_test' )",
    "wp_nonce_field( 'aivt_send_test' )",
    "settings_fields( 'aivt' )",
    "current_user_can( 'manage_options' )",
    "register_uninstall_hook( __FILE__, 'aivt_uninstall' )",
    "set_transient( 'aivt_pause'",
    "add_action( 'wp_footer', 'aivt_print_tag'",
    "'/patterns'",
    "'test'   => true",
    'wp_safe_remote_post(',
    'wp_safe_remote_get(',
  ]) {
    assert.ok(PHP_PLUGIN.replace(/\s+/g, ' ').includes(needle.replace(/\s+/g, ' ')), needle);
  }
  // Tokens are text: matched with stripos, never turned into a pattern.
  assert.doesNotMatch(PHP_PLUGIN, /preg_quote|preg_match\(\s*\$|eval\(/);
  // PHP 7.2: no arrow functions, ??=, nullsafe or match.
  assert.doesNotMatch(PHP_PLUGIN, /\bfn\s*\(|\?\?=|\?->|\bmatch\s*\(/);
});

/** The source of one PHP function of the plugin (from its line to the closing brace at column 0). */
function phpFunction(name) {
  const m = PHP_PLUGIN.match(new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{\\n[\\s\\S]*?\\n\\}\\n`));
  assert.ok(m, `function ${name} found`);
  return m[0];
}
const flat = (s) => s.replace(/\s+/g, ' ');

test('wordpress plugin: "Report AI bot visits from WordPress" is on by default and stops bot reporting when off (C18)', () => {
  assert.ok(flat(phpFunction('aivt_settings')).includes("'bots' => true,"), 'default on');
  assert.ok(flat(phpFunction('aivt_settings')).includes("$settings['bots'] = (bool) $settings['bots'];"));
  assert.ok(flat(phpFunction('aivt_sanitize_settings')).includes("'bots' => ! empty( $input['bots'] ),"));
  // No hit is built when the setting is off; the daily heartbeat still runs.
  const shutdown = flat(phpFunction('aivt_shutdown'));
  assert.ok(shutdown.includes("$hit = ( aivt_settings()['bots'] && aivt_is_tracked_request() ) ? aivt_current_hit() : null;"));
  assert.ok(shutdown.includes('$daily = aivt_daily_due();'));
  const page = flat(phpFunction('aivt_render_settings_page'));
  assert.ok(page.includes('name="aivt_settings[bots]" value="1" <?php checked( $settings[\'bots\'] ); ?>'));
  assert.ok(page.includes("esc_html_e( 'Report AI bot visits from WordPress', 'ai-visits-tracker' )"));
  assert.ok(page.includes('so bot visits are not counted twice. The visitor tag keeps working.'));
  // The page cache notice that points to the Cloudflare Worker says to turn bot reporting off.
  assert.ok(page.includes('turn off Report AI bot visits from WordPress below, so bot visits are not counted twice.'));
});

test('wordpress plugin: only wp_safe_remote_* reach the endpoint, which must be https, except on local or development sites (C32)', () => {
  const remote = phpFunction('aivt_remote');
  assert.ok(flat(remote).includes("return 'GET' === $method ? wp_safe_remote_get( $url, $args ) : wp_safe_remote_post( $url, $args );"));
  // The plain calls only exist in the local or development branch of aivt_remote().
  assert.equal(PHP_PLUGIN.replace(remote, '').match(/wp_remote_(get|post)\(/g), null, 'no other plain wp_remote_get/post call');
  assert.match(flat(remote), /if \( aivt_is_dev_site\(\) \) \{ return 'GET' === \$method \? wp_remote_get\( \$url, \$args \) : wp_remote_post\( \$url, \$args \); \}/);
  assert.ok(flat(phpFunction('aivt_post')).includes("return aivt_remote( 'POST', $conn['endpoint'] . '/collect',"));
  assert.ok(flat(phpFunction('aivt_refresh_patterns')).includes("$response = aivt_remote( 'GET', $conn['endpoint'] . '/patterns',"));
  assert.ok(
    flat(phpFunction('aivt_is_dev_site')).includes("in_array( wp_get_environment_type(), array( 'local', 'development' ), true )"),
  );
  assert.ok(flat(phpFunction('aivt_clean_endpoint')).includes("esc_url_raw( $url, aivt_is_dev_site() ? array( 'https', 'http' ) : array( 'https' ) )"));
  // On save: an http or private endpoint is refused with the https message and the old value is kept.
  assert.ok(flat(phpFunction('aivt_endpoint_allowed')).includes("0 === stripos( $endpoint, 'https://' ) && false !== wp_http_validate_url( $endpoint . '/collect' )"));
  const sanitize = flat(phpFunction('aivt_sanitize_settings'));
  assert.ok(sanitize.includes("if ( isset( $input['endpoint'] ) && '' !== $endpoint && ! aivt_endpoint_allowed( $endpoint ) ) { $endpoint = ''; }"));
  assert.ok(sanitize.indexOf('aivt_endpoint_allowed( $endpoint )') < sanitize.indexOf('must be a public web address that starts with https://'));
});

test('wordpress plugin: sends REMOTE_ADDR as ip, CF-Connecting-IP as cfip and the end of the X-Forwarded-For chain as xff (C20)', () => {
  const hit = flat(phpFunction('aivt_current_hit'));
  assert.ok(hit.includes("'ip' => aivt_ip( aivt_server( 'REMOTE_ADDR', 64 ) ),"));
  assert.ok(hit.includes("'cfip' => aivt_ip( aivt_server( 'HTTP_CF_CONNECTING_IP', 64 ) ),"));
  assert.ok(hit.includes("'xff' => aivt_xff(),"));
  assert.doesNotMatch(hit, /\$xff\[0\]/, 'not only the left-most entry');
  const xff = flat(phpFunction('aivt_xff'));
  assert.ok(xff.includes("aivt_server( 'HTTP_X_FORWARDED_FOR', 65536 )"), 'read whole, so the end is not lost');
  assert.ok(xff.includes("if ( strlen( $xff ) > 300 ) { $xff = (string) preg_replace( '/^[^,]*,?/', '', substr( $xff, -300 ) ); }"));
});

test('wordpress plugin: the built-in token list equals catalog.trackerTokens()', { skip: catalog ? false : 'lane A catalog.js is not merged yet' }, () => {
  const block = PHP_PLUGIN.match(/\/\/ aivt-tokens:start\n([\s\S]*?)\t*\/\/ aivt-tokens:end/);
  assert.ok(block, 'token markers found');
  const phpTokens = block[1].trim().split('\n').map((line) => {
    const m = line.trim().match(/^'([a-z0-9 ._-]+)',$/);
    assert.ok(m, `plain token line: ${line}`);
    return m[1];
  });
  assert.deepEqual(phpTokens, catalog.trackerTokens(), 'regenerate the PHP list: node src/scripts/aiVisitsPhpTokens.js');
  assert.ok(phpTokens.includes('aivisitscheck'));
});

test('php snippet: shutdown, finish the request first, short curl, stripos tokens, real status', () => {
  const p = SNIPPETS.php;
  assert.match(p, /^<\?php\n/);
  for (const needle of [
    'register_shutdown_function(',
    "function_exists( 'fastcgi_finish_request' )",
    "function_exists( 'litespeed_finish_request' )",
    'stripos( $ua, $token )',
    'http_response_code()',
    'CURLOPT_TIMEOUT_MS        => $detached ? 2000 : 1000',
    "'source' => 'php'",
    `'${INPUT.collectUrl}'`,
  ]) {
    assert.ok(p.includes(needle), needle);
  }
  for (const token of TOKENS) assert.ok(p.includes(`'${token}',`), token);
});

test('php snippet: a file of its own, loaded by the require line that is its first comment (C2)', () => {
  const p = SNIPPETS.php;
  assert.equal(PHP_REQUIRE, "require __DIR__ . '/ai-visits.php';");
  const lines = p.split('\n');
  assert.equal(lines[0], '<?php');
  assert.equal(lines[1], `// ${PHP_REQUIRE}`, 'the first comment is the line to add to index.php');
  const intro = lines.slice(2, 4).join('\n');
  assert.match(intro, /save this whole file as ai-visits\.php in the same folder as index\.php\. Do not paste it into index\.php\./);
  assert.match(intro, /add the require line above to index\.php, right after its <\?php line \(and after any declare or namespace line\)\./);
  // Exactly one opening tag, and nothing in the comments that would close PHP mode.
  assert.equal(p.match(/<\?php/g).length, 2, 'the opening tag plus its mention in the comment');
  assert.doesNotMatch(p, /\?>/);
  assert.doesNotMatch(p, /require_once|paste the code/i);
});

test('php snippet: pauses 5 minutes after a timeout, 429 or 503 (1 hour after 401 or 403) with a temp file (C19)', () => {
  const p = SNIPPETS.php;
  const flatP = flat(p);
  for (const needle of [
    "$pause = rtrim( (string) sys_get_temp_dir(), '/' . DIRECTORY_SEPARATOR ) . '/aiv-pause-' . md5( $url . ' ' . $key );",
    '$paused_at = (int) @filemtime( $pause );',
    'if ( ! $check && $paused_at > time() - 300 ) { return; }',
    '$code = (int) curl_getinfo( $curl, CURLINFO_RESPONSE_CODE );',
    'if ( 401 === $code || 403 === $code ) {',
    '@touch( $pause, time() + 3300 );',
    '} elseif ( curl_errno( $curl ) || 429 === $code || 503 === $code || microtime( true ) - $started >= ( $detached ? 1.5 : 0.9 ) ) {',
    '@touch( $pause );',
    '} elseif ( $paused_at > 0 && $code >= 200 && $code < 300 ) {',
    '@unlink( $pause );',
    // The 2 s timeout stays.
    'CURLOPT_CONNECTTIMEOUT_MS => $detached ? 2000 : 500,',
    'CURLOPT_TIMEOUT_MS => $detached ? 2000 : 1000,',
  ]) {
    assert.ok(flatP.includes(flat(needle)), needle);
  }
  // The pause is read for bot hits only (people never touch the disk), before any network call,
  // and written after the call.
  assert.ok(p.indexOf('@filemtime( $pause )') > p.indexOf("if ( ! $found || 'cli' === PHP_SAPI"));
  assert.ok(p.indexOf('@filemtime( $pause )') < p.indexOf('curl_init( $url )'));
  assert.ok(p.indexOf('@touch( $pause )') > p.indexOf('curl_exec( $curl )'));
});

test('php snippet: sends REMOTE_ADDR, CF-Connecting-IP and the end of the X-Forwarded-For chain (C20)', () => {
  const flatP = flat(SNIPPETS.php);
  assert.ok(flatP.includes("$xff = isset( $_SERVER['HTTP_X_FORWARDED_FOR'] ) ? (string) $_SERVER['HTTP_X_FORWARDED_FOR'] : '';"));
  assert.ok(flatP.includes("if ( strlen( $xff ) > 300 ) { $xff = (string) preg_replace( '/^[^,]*,?/', '', substr( $xff, -300 ) ); }"));
  assert.ok(flatP.includes("'xff' => $xff,"));
  assert.ok(flatP.includes("'ip' => isset( $_SERVER['REMOTE_ADDR'] ) ? (string) $_SERVER['REMOTE_ADDR'] : '',"));
  assert.ok(flatP.includes("'cfip' => isset( $_SERVER['HTTP_CF_CONNECTING_IP'] ) ? (string) $_SERVER['HTTP_CF_CONNECTING_IP'] : '',"));
  assert.doesNotMatch(flatP, /\$xff\[0\]/);
});
