'use strict';

/**
 * Publish render + images (SPEC D11, D12): the editor-parity body, the CMS
 * profile, image tokens, the hero as featured image, finalizeHtml, and
 * resolveImage for every stored src form with a fake fetch, resolver and
 * image storage. No network, no database.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const render = require('../src/services/publish/render');
const images = require('../src/services/publish/images');
const realImageStorage = require('../src/services/imageStorage');

const FIX = path.join(__dirname, 'fixtures', 'publishRender');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const article = readJson(path.join(FIX, 'article.json'));
const parity = readJson(path.join(FIX, 'parity-cases.json'));
const golden = fs.readFileSync(path.join(FIX, 'article.cms.html'), 'utf8').replace(/\n$/, '');
const goldenEmbeds = fs.readFileSync(path.join(FIX, 'article.cms-embeds.html'), 'utf8').replace(/\n$/, '');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }];

/* ── Render: editor parity ───────────────────────────────────────────────── */

test('the parity fixture has cases for every block type', () => {
  const types = new Set(parity.cases.flatMap((c) => c.blocks.map((b) => b.type)));
  for (const t of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'ol', 'quote', 'img', 'toc', 'faq', 'cta', 'table', 'code', 'divider', 'toggle', 'embed']) {
    assert.ok(types.has(t), `missing ${t}`);
  }
});

for (const c of parity.cases) {
  test(`renderBodyHtml matches the editor export: ${c.name}`, () => {
    assert.equal(render.renderBodyHtml(c.blocks, { siteOrigin: parity.siteOrigin }), c.body);
  });
}

test('heroImageIndex matches the shared export-structure fixture', () => {
  const shared = readJson(path.join(__dirname, 'fixtures', 'exportStructure', 'export-structure-r11.json'));
  assert.ok(shared.hero.length > 3);
  for (const c of shared.hero) assert.equal(render.heroImageIndex(c.blocks), c.hero, c.name);
});

/* ── Render: CMS profile ─────────────────────────────────────────────────── */

test('renderForCms matches the golden body (featured image, no embeds)', () => {
  const out = render.renderForCms(article, { provider: 'webflow' });
  assert.equal(out.html, golden);
});

test('renderForCms matches the golden body (hero kept, YouTube embed allowed)', () => {
  const out = render.renderForCms(article, { provider: 'wordpress', featuredFromFirstImage: false, allowEmbeds: true });
  assert.equal(out.html, goldenEmbeds);
});

test('the CMS body carries no h1, TOC, markers, handlers, scripts or blank lines', () => {
  for (const html of [golden, goldenEmbeds]) {
    assert.doesNotMatch(html, /<h1[\s>]/);
    assert.doesNotMatch(html, /<nav[\s>]/);
    assert.doesNotMatch(html, /data-sr-/);
    assert.doesNotMatch(html, /\son[a-z]+=/i);
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /<(script|style|html|head|body)[\s>]/i);
    assert.doesNotMatch(html, /application\/ld\+json/);
    assert.doesNotMatch(html, /position:fixed/);
    // Line breaks only inside <pre> (wpautop protects <pre>).
    assert.doesNotMatch(html.replace(/<pre>[\s\S]*?<\/pre>/g, ''), /\n/);
    for (const m of html.matchAll(/<img\s[^>]*src="([^"]*)"/g)) assert.match(m[1], /^sr-img:\d+$/);
  }
  assert.doesNotMatch(golden, /<iframe/);
  assert.match(goldenEmbeds, /<iframe src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ"/);
  assert.equal((goldenEmbeds.match(/<iframe/g) || []).length, 1, 'only the YouTube embed is an iframe');
});

test('the hero image becomes the featured image and leaves the body with its figure', () => {
  const out = render.renderForCms(article, {});
  assert.deepEqual(out.featuredImage, {
    token: render.FEATURED_TOKEN,
    src: '/api/b2-image/images/64b000000000000000000001/12345678/1700000000000-abcdef12.png',
    alt: 'CRM dashboard',
    caption: 'The dashboard & its pipeline',
    width: 1200,
    height: 630,
    blockId: 'b3',
  });
  assert.doesNotMatch(out.html, /CRM dashboard/);
  assert.doesNotMatch(out.html, /The dashboard/);
  assert.doesNotMatch(out.html, /fetchpriority/);
});

test('image tokens are numbered in body order and map to images[]', () => {
  const out = render.renderForCms(article, {});
  const tokens = [...out.html.matchAll(/src="(sr-img:\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(tokens, out.images.map((i) => i.token));
  assert.deepEqual(tokens, ['sr-img:0', 'sr-img:1', 'sr-img:2', 'sr-img:3']);
  assert.deepEqual(out.images.map((i) => i.blockId), ['b17', 'b18', 'b19', 'b20']);
  assert.equal(out.images[1].caption, 'Old upload');
  assert.equal(out.images[3].width, 800);
  assert.equal(out.images[3].height, 533);
  // The caption stays in the body as a figcaption.
  assert.match(out.html, /<img src="sr-img:1" alt="Legacy chart"[^>]*><figcaption>Old upload<\/figcaption><\/figure>/);
});

test('featuredFromFirstImage false keeps the hero in the body as the first token', () => {
  const out = render.renderForCms(article, { featuredFromFirstImage: false });
  assert.equal(out.featuredImage, null);
  assert.equal(out.images[0].blockId, 'b3');
  assert.match(out.html, /<figure><img src="sr-img:0" alt="CRM dashboard"/);
});

test('an image below the first section heading is not a featured image', () => {
  const blocks = [
    { id: 'a', type: 'h1', text: 'T' },
    { id: 'b', type: 'h2', text: 'Section' },
    { id: 'c', type: 'img', src: 'https://cdn.example.com/x.png', alt: 'x' },
  ];
  const out = render.renderForCms({ blocks }, {});
  assert.equal(out.featuredImage, null);
  assert.equal(out.images.length, 1);
});

test('warnings are plain sentences, once each', () => {
  const out = render.renderForCms(article, {});
  assert.deepEqual(out.warnings, [
    render.WARN.h1,
    render.WARN.toc,
    render.WARN.imageUnsafe,
    render.WARN.imageEmpty,
    render.WARN.youtubeLink,
    render.WARN.embedLink,
    render.WARN.ctaNoLink,
  ]);
  for (const w of out.warnings) {
    assert.doesNotMatch(w, /—/, 'no em dashes');
    assert.match(w, /\.$/);
  }
});

test('embeds without allowEmbeds are links; twitter is a link with no warning', () => {
  const blocks = [{ id: 'a', type: 'embed', embedData: { url: 'https://twitter.com/x/status/1', embedType: 'twitter' } }];
  const out = render.renderForCms(blocks, {});
  assert.equal(out.html, '<p><a href="https://twitter.com/x/status/1">https://twitter.com/x/status/1</a></p>');
  assert.deepEqual(out.warnings, []);
});

test('youtubeId reads every YouTube URL shape', () => {
  assert.equal(render.youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1'), 'dQw4w9WgXcQ');
  assert.equal(render.youtubeId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(render.youtubeId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(render.youtubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(render.youtubeId('https://m.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(render.youtubeId('https://evil.test/embed/dQw4w9WgXcQ'), '');
  assert.equal(render.youtubeId('https://www.youtube.com/watch?v=short'), '');
  assert.equal(render.youtubeId('not a url', 'https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
});

test('a YouTube embed with no readable id stays a link even when embeds are allowed', () => {
  const blocks = [{ id: 'a', type: 'embed', embedData: { url: 'https://www.youtube.com/channel/abc', embedType: 'youtube', embedUrl: 'https://www.youtube.com/channel/abc' } }];
  const out = render.renderForCms(blocks, { allowEmbeds: true });
  assert.equal(out.html, '<p><a href="https://www.youtube.com/channel/abc">https://www.youtube.com/channel/abc</a></p>');
});

test('sanitizeCmsHtml is a strict allowlist', () => {
  const dirty = '<p data-sr-x="1" onclick="x()" style="color:red;background:url(javascript:x)">a<script>alert(1)</script>'
    + '<style>p{}</style><a href="javascript:alert(1)">b</a><a href="https://ok.test" onmouseover="x">c</a>'
    + '<iframe src="https://evil.test"></iframe><img src="https://cdn.test/x.png"><img src="sr-img:2" onerror="x">'
    + '<font color="red">d</font><svg><circle/></svg><!-- c --></p>'
    + '<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" srcdoc="x" allowfullscreen></iframe>';
  assert.equal(
    render.sanitizeCmsHtml(dirty),
    '<p style="color:red">ab<a href="https://ok.test">c</a><img src="sr-img:2">d</p>',
  );
  assert.equal(
    render.sanitizeCmsHtml(dirty, { allowEmbeds: true }),
    '<p style="color:red">ab<a href="https://ok.test">c</a><img src="sr-img:2">d</p>'
      + '<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" allowfullscreen></iframe>',
  );
});

test('blocks from a hydrated document (toObject) and null slots render', () => {
  const doc = {
    blocks: [
      null,
      { toObject: () => ({ id: 'a', type: 'p', text: 'Hello' }) },
      { id: 'b', type: 'h2', text: 'Next' },
    ],
  };
  assert.equal(render.renderForCms(doc, {}).html, '<p>Hello</p><h2 id="next">Next</h2>');
  assert.deepEqual(render.renderForCms({ blocks: [] }, {}), { html: '', images: [], featuredImage: null, warnings: [] });
  assert.equal(render.renderForCms(null, {}).html, '');
});

test('more than 40 images adds a warning', () => {
  const blocks = [{ id: 'h', type: 'h2', text: 'Gallery' }];
  for (let i = 0; i < 42; i++) blocks.push({ id: `i${i}`, type: 'img', src: `https://cdn.example.com/${i}.png`, alt: '' });
  const out = render.renderForCms(blocks, {});
  assert.equal(out.images.length, 42);
  assert.ok(out.warnings.includes('This article has 42 images. Only the first 40 are sent.'));
});

/* ── finalizeHtml ────────────────────────────────────────────────────────── */

test('finalizeHtml writes the final URL and alt for each token', () => {
  const { html } = render.renderForCms(article, {});
  const out = images.finalizeHtml(html, {
    'sr-img:0': { url: 'https://site.test/wp-content/uploads/pixel.png' },
    'sr-img:1': { url: 'https://site.test/wp-content/uploads/legacy.jpg?a=1&b=2', alt: 'Legacy chart, 2023' },
    'sr-img:2': { url: 'https://site.test/wp-content/uploads/engine.png' },
    'sr-img:3': { url: 'https://site.test/wp-content/uploads/team.jpg' },
  });
  assert.doesNotMatch(out, /sr-img:/);
  assert.match(out, /<img src="https:\/\/site\.test\/wp-content\/uploads\/legacy\.jpg\?a=1&amp;b=2" alt="Legacy chart, 2023"/);
  // Everything that is not an image is untouched.
  assert.equal(out.replace(/<img [^>]*>/g, '<img>'), html.replace(/<img [^>]*>/g, '<img>'));
});

test('finalizeHtml removes a left-out image with its figure and alignment wrapper', () => {
  const { html } = render.renderForCms(article, {});
  const out = images.finalizeHtml(html, {
    'sr-img:0': null, // centered, inside <div style="text-align:center">
    'sr-img:1': { url: 'javascript:alert(1)' }, // not a usable URL: removed
    'sr-img:3': { url: 'https://site.test/team.jpg' },
    // sr-img:2 missing: removed
  });
  assert.doesNotMatch(out, /sr-img:/);
  assert.doesNotMatch(out, /<div style="text-align:(center|right)">/);
  assert.doesNotMatch(out, /Old upload/);
  assert.doesNotMatch(out, /javascript:/);
  assert.equal((out.match(/<figure>/g) || []).length, 1);
  assert.match(out, /<figure><img src="https:\/\/site\.test\/team\.jpg" alt="Team at work"/);
});

test('finalizeHtml leaves a body without tokens as it is', () => {
  assert.equal(images.finalizeHtml('<p>a &amp; b</p>', {}), '<p>a &amp; b</p>');
  assert.equal(images.finalizeHtml('', {}), '');
});

/* ── resolveImage ────────────────────────────────────────────────────────── */

function fakeStorage({ enabled = true, objects = {}, uploads = [] } = {}) {
  return {
    isEnabled: () => enabled,
    isServableImageKey: realImageStorage.isServableImageKey,
    prepareImageForStorage: realImageStorage.prepareImageForStorage,
    migratePublicUrl: (src) => {
      const prefix = 'https://s3.us-west-004.backblazeb2.com/suparank-test/';
      return src.startsWith(prefix) ? `/api/b2-image/${src.slice(prefix.length)}` : null;
    },
    getObjectBuffer: async (key, maxBytes) => {
      if (!(key in objects)) throw new Error('NoSuchKey');
      if (objects[key].length > maxBytes) throw new Error('object too large');
      return objects[key];
    },
    uploadImage: async (buffer, mime, ws, cn) => {
      uploads.push({ size: buffer.length, mime, ws, cn });
      return `/api/b2-image/images/${ws}/${cn}/up-${uploads.length}.png`;
    },
  };
}

function fakeFetch(routes, calls = []) {
  return async (url, opts) => {
    calls.push(url);
    const route = routes[url];
    if (!route) return new Response('missing', { status: 404 });
    if (typeof route === 'function') return route(opts);
    return route;
  };
}

const imageResponse = (bytes, type = 'image/png', extra = {}) => new Response(bytes, { status: 200, headers: { 'content-type': type, ...extra } });

function setup(t, { storageOpts, routes = {}, resolver, calls } = {}) {
  images.__setTestDeps({
    imageStorage: fakeStorage(storageOpts),
    fetchImpl: fakeFetch(routes, calls),
    resolver: resolver || (async () => PUBLIC_IP),
    appUrl: () => 'https://app.suparank.test',
  });
  t.after(() => images.__resetTestDeps());
}

const CTX = { workspaceId: '64b000000000000000000001', contentNumber: 12345678 };
const B2_KEY = 'images/64b000000000000000000001/12345678/1700000000000-abcdef12.png';

test('resolveImage: relative /api/b2-image path reads bytes from storage', async (t) => {
  setup(t, { storageOpts: { objects: { [B2_KEY]: PNG } } });
  const r = await images.resolveImage({ token: 'sr-img:0', src: `/api/b2-image/${B2_KEY}`, alt: 'CRM dashboard' }, CTX);
  assert.equal(r.skipped, null);
  assert.equal(r.mime, 'image/png');
  assert.equal(r.filename, 'crm-dashboard.png');
  assert.ok(r.bytes.equals(PNG));
  assert.equal(r.publicUrl, `https://app.suparank.test/api/b2-image/${B2_KEY}`);
  assert.match(r.hash, /^[0-9a-f]{64}$/);
});

test('resolveImage: storage off, missing object and foreign keys are skipped', async (t) => {
  setup(t, { storageOpts: { enabled: false } });
  let r = await images.resolveImage({ token: 'sr-img:0', src: `/api/b2-image/${B2_KEY}` }, CTX);
  assert.equal(r.skipped, images.REASON.storageOff);
  assert.equal(r.bytes, null);
  images.__setTestDeps({ imageStorage: fakeStorage({ objects: {} }) });
  r = await images.resolveImage({ token: 'sr-img:0', src: `/api/b2-image/${B2_KEY}` }, CTX);
  assert.equal(r.skipped, images.REASON.storageRead);
  r = await images.resolveImage({ token: 'sr-img:0', src: '/api/b2-image/brand-voice/secret.pdf' }, CTX);
  assert.equal(r.skipped, images.REASON.badKey);
  r = await images.resolveImage({ token: 'sr-img:0', src: '/api/b2-image/images/../x.png' }, CTX);
  assert.equal(r.skipped, images.REASON.badKey);
});

test('resolveImage: data URI is decoded, typed by content and size capped', async (t) => {
  setup(t);
  const src = `data:image/png;base64,${PNG.toString('base64')}`;
  let r = await images.resolveImage({ token: 'sr-img:4', src, alt: '' }, CTX);
  assert.equal(r.skipped, null);
  assert.ok(r.bytes.equals(PNG));
  assert.equal(r.mime, 'image/png');
  assert.equal(r.publicUrl, null);
  assert.equal(r.filename, 'image-5.png');

  // Declared as png, really a jpeg: the content decides.
  r = await images.resolveImage({ token: 'sr-img:0', src: `data:image/png;base64,${JPEG.toString('base64')}`, alt: 'Ünïcode café' }, CTX);
  assert.equal(r.mime, 'image/jpeg');
  assert.equal(r.filename, 'unicode-cafe.jpg');

  r = await images.resolveImage({ token: 'sr-img:0', src }, { ...CTX, maxBytes: 10 });
  assert.equal(r.skipped, images.REASON.tooLarge);
  r = await images.resolveImage({ token: 'sr-img:0', src: 'data:text/html;base64,PHNjcmlwdD4=' }, CTX);
  assert.equal(r.skipped, images.REASON.badData);
  r = await images.resolveImage({ token: 'sr-img:0', src: `data:image/png;base64,${Buffer.from('not an image').toString('base64')}` }, CTX);
  assert.equal(r.skipped, images.REASON.notImage);
});

test('resolveImage: an SVG data URI is cleaned like an upload', async (t) => {
  setup(t);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10" onclick="x()"/></svg>';
  const r = await images.resolveImage({ token: 'sr-img:0', src: `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`, alt: 'Logo' }, CTX);
  assert.equal(r.skipped, null);
  assert.equal(r.mime, 'image/svg+xml');
  assert.equal(r.filename, 'logo.svg');
  assert.doesNotMatch(r.bytes.toString('utf8'), /script|onclick/i);
});

test('resolveImage: a legacy public B2 URL reads through storage', async (t) => {
  const key = 'images/64b000000000000000000001/12345678/1690000000000-11111111.jpg';
  setup(t, { storageOpts: { objects: { [key]: JPEG } } });
  const r = await images.resolveImage({ token: 'sr-img:1', src: `https://s3.us-west-004.backblazeb2.com/suparank-test/${key}`, alt: 'Legacy chart' }, CTX);
  assert.equal(r.skipped, null);
  assert.equal(r.mime, 'image/jpeg');
  assert.equal(r.publicUrl, `https://app.suparank.test/api/b2-image/${key}`);
});

test('resolveImage: a loopback writing-engine URL is skipped without a request', async (t) => {
  const calls = [];
  setup(t, { calls });
  const r = await images.resolveImage({ token: 'sr-img:2', src: 'http://localhost:8090/api/images/img_abc123.png' }, CTX);
  assert.equal(r.skipped, images.REASON.engineHost);
  assert.equal(r.bytes, null);
  assert.equal(r.publicUrl, null);
  const r2 = await images.resolveImage({ token: 'sr-img:2', src: 'http://127.0.0.1:9000/pic.png' }, CTX);
  assert.equal(r2.skipped, images.REASON.privateHost);
  assert.deepEqual(calls, []);
});

test('resolveImage: SSRF guard refuses a host that resolves to a private address', async (t) => {
  const calls = [];
  setup(t, { calls, resolver: async (host) => (host === 'intranet.example.com' ? [{ address: '10.0.0.5', family: 4 }] : PUBLIC_IP) });
  const r = await images.resolveImage({ token: 'sr-img:0', src: 'https://intranet.example.com/x.png' }, CTX);
  assert.equal(r.skipped, images.REASON.privateHost);
  const meta = await images.resolveImage({ token: 'sr-img:0', src: 'http://169.254.169.254/latest/meta-data' }, CTX);
  assert.equal(meta.skipped, images.REASON.privateHost);
  assert.deepEqual(calls, []);
});

test('resolveImage: an external image is downloaded and keeps its own URL', async (t) => {
  const url = 'https://cdn.example.com/photos/team.jpg';
  setup(t, { routes: { [url]: imageResponse(JPEG, 'image/jpeg') } });
  const r = await images.resolveImage({ token: 'sr-img:3', src: url, alt: 'Team at work' }, CTX);
  assert.equal(r.skipped, null);
  assert.equal(r.mime, 'image/jpeg');
  assert.equal(r.filename, 'team-at-work.jpg');
  assert.equal(r.publicUrl, url);
});

test('resolveImage: redirects are followed through the guard on every hop', async (t) => {
  const start = 'https://cdn.example.com/a.png';
  const next = 'https://images.example.net/a.png';
  setup(t, {
    routes: {
      [start]: new Response(null, { status: 302, headers: { location: next } }),
      [next]: imageResponse(PNG),
      'https://cdn.example.com/to-private': new Response(null, { status: 301, headers: { location: 'https://internal.example.com/a.png' } }),
      'https://cdn.example.com/downgrade': new Response(null, { status: 302, headers: { location: 'http://cdn.example.com/a.png' } }),
    },
    resolver: async (host) => (host === 'internal.example.com' ? [{ address: '192.168.1.10', family: 4 }] : PUBLIC_IP),
  });
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: start }, CTX)).mime, 'image/png');
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: 'https://cdn.example.com/to-private' }, CTX)).skipped, images.REASON.privateHost);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: 'https://cdn.example.com/downgrade' }, CTX)).skipped, images.REASON.fetchFailed);
});

test('resolveImage: size cap by content-length and by the bytes read', async (t) => {
  const big = 'https://cdn.example.com/big.png';
  const sneaky = 'https://cdn.example.com/sneaky.png';
  setup(t, {
    routes: {
      [big]: imageResponse(PNG, 'image/png', { 'content-length': String(20 * 1024 * 1024) }),
      [sneaky]: () => new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(64 * 1024)); },
      }), { status: 200, headers: { 'content-type': 'image/png' } }),
    },
  });
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: big }, CTX)).skipped, images.REASON.tooLarge);
  const r = await images.resolveImage({ token: 'sr-img:0', src: sneaky }, { ...CTX, maxBytes: 200 * 1024 });
  assert.equal(r.skipped, images.REASON.tooLarge);
});

test('resolveImage: not found, not an image and a slow server are skipped', async (t) => {
  setup(t, {
    routes: {
      'https://cdn.example.com/page.png': new Response('<html><body>login</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      'https://cdn.example.com/slow.png': (opts) => new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
      }),
    },
  });
  images.__setTestDeps({ timeoutMs: 50 });
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: 'https://cdn.example.com/gone.png' }, CTX)).skipped, images.REASON.fetchFailed);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: 'https://cdn.example.com/page.png' }, CTX)).skipped, images.REASON.notImage);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: 'https://cdn.example.com/slow.png' }, CTX)).skipped, images.REASON.timeout);
});

test('resolveImage: the real pinned request path, through the loopback test seam', async (t) => {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    if (req.url === '/hop') { res.writeHead(302, { location: '/pic.png' }); res.end(); return; }
    if (req.url === '/pic.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const prev = { loop: process.env.PUBLISH_TEST_ALLOW_LOOPBACK, env: process.env.NODE_ENV };
  t.after(() => {
    server.close();
    if (prev.loop === undefined) delete process.env.PUBLISH_TEST_ALLOW_LOOPBACK; else process.env.PUBLISH_TEST_ALLOW_LOOPBACK = prev.loop;
    if (prev.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev.env;
  });
  setup(t);
  images.__setTestDeps({ fetchImpl: null });
  process.env.PUBLISH_TEST_ALLOW_LOOPBACK = '1';
  const r = await images.resolveImage({ token: 'sr-img:0', src: `${base}/hop`, alt: 'Chart' }, CTX);
  assert.equal(r.skipped, null);
  assert.ok(r.bytes.equals(PNG));
  assert.equal(r.publicUrl, `${base}/hop`);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: `${base}/missing` }, CTX)).skipped, images.REASON.fetchFailed);
  // The seam is ignored in production.
  process.env.NODE_ENV = 'production';
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: `${base}/pic.png` }, CTX)).skipped, images.REASON.privateHost);
});

test('resolveImage: PUBLISH_TEST_HOST_MAP sends a fake image host to its local server (never in production)', async (t) => {
  // E2E 2026-12-11: the rig seeds http://images.alpha.test/... with the host map
  // set, but images.js only knew the loopback seam, so the body image was
  // skipped ("could not be downloaded") on every publish.
  const http = require('node:http');
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.headers.host} ${req.url}`);
    if (req.url === '/images/pic.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const prev = { map: process.env.PUBLISH_TEST_HOST_MAP, env: process.env.NODE_ENV };
  t.after(() => {
    server.close();
    if (prev.map === undefined) delete process.env.PUBLISH_TEST_HOST_MAP; else process.env.PUBLISH_TEST_HOST_MAP = prev.map;
    if (prev.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev.env;
  });
  setup(t);
  images.__setTestDeps({ fetchImpl: null, resolver: async () => { throw Object.assign(new Error('no dns'), { code: 'ENOTFOUND' }); } });
  process.env.PUBLISH_TEST_HOST_MAP = JSON.stringify({ 'images.alpha.test': `127.0.0.1:${server.address().port}` });
  const src = 'https://images.alpha.test/images/pic.png';
  const r = await images.resolveImage({ token: 'sr-img:0', src, alt: 'Diagram' }, CTX);
  assert.equal(r.skipped, null);
  assert.ok(r.bytes.equals(PNG));
  assert.equal(r.publicUrl, src);
  assert.deepEqual(seen, ['images.alpha.test /images/pic.png'], 'the original Host header is kept');
  // An unmapped host still goes through the guard (and its DNS).
  assert.notEqual((await images.resolveImage({ token: 'sr-img:0', src: 'https://other.alpha.test/a.png' }, CTX)).skipped, null);
  // The seam is ignored in production.
  process.env.NODE_ENV = 'production';
  assert.notEqual((await images.resolveImage({ token: 'sr-img:0', src }, CTX)).skipped, null);
  assert.equal(seen.length, 1);
});

test('resolveImage: empty and relative non-storage addresses are skipped', async (t) => {
  setup(t);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: '' }, CTX)).skipped, images.REASON.empty);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: '/uploads/a.png' }, CTX)).skipped, images.REASON.notAbsolute);
  assert.equal((await images.resolveImage({ token: 'sr-img:0', src: 'ftp://x.test/a.png' }, CTX)).skipped, images.REASON.notAbsolute);
  for (const reason of Object.values(images.REASON)) assert.doesNotMatch(reason, /—/);
});

/* ── ensurePublicUrl and makeImageResolvers ──────────────────────────────── */

test('ensurePublicUrl keeps an existing URL and uploads bytes when storage is on', async (t) => {
  const uploads = [];
  setup(t, { storageOpts: { uploads } });
  assert.equal(await images.ensurePublicUrl({ publicUrl: 'https://cdn.test/a.png', bytes: PNG, skipped: null }, CTX), 'https://cdn.test/a.png');
  const resolved = { bytes: PNG, mime: 'image/png', publicUrl: null, skipped: null };
  const url = await images.ensurePublicUrl(resolved, CTX);
  assert.equal(url, 'https://app.suparank.test/api/b2-image/images/64b000000000000000000001/12345678/up-1.png');
  assert.equal(resolved.publicUrl, url);
  assert.deepEqual(uploads, [{ size: PNG.length, mime: 'image/png', ws: CTX.workspaceId, cn: CTX.contentNumber }]);
  assert.equal(await images.ensurePublicUrl({ skipped: 'x' }, CTX), null);
  images.__setTestDeps({ imageStorage: fakeStorage({ enabled: false }) });
  assert.equal(await images.ensurePublicUrl({ bytes: PNG, mime: 'image/png', publicUrl: null, skipped: null }, CTX), null);
});

test('makeImageResolvers: payload shape, one download per src, one upload per src', async (t) => {
  const calls = [];
  const uploads = [];
  const ext = 'https://cdn.example.com/a.png';
  const dataSrc = `data:image/png;base64,${PNG.toString('base64')}`;
  setup(t, { calls, storageOpts: { uploads }, routes: { [ext]: () => imageResponse(PNG) } });
  const list = images.makeImageResolvers([
    { token: 'sr-img:0', src: ext, alt: 'First', caption: 'c' },
    { token: 'sr-img:1', src: ext, alt: 'Second', caption: '' },
    { token: 'sr-img:2', src: dataSrc, alt: '', caption: '' },
    { token: 'sr-img:3', src: dataSrc, alt: '', caption: '' },
  ], CTX);
  assert.deepEqual(list.map((i) => [i.token, i.alt, typeof i.resolve, typeof i.ensurePublicUrl]), [
    ['sr-img:0', 'First', 'function', 'function'],
    ['sr-img:1', 'Second', 'function', 'function'],
    ['sr-img:2', '', 'function', 'function'],
    ['sr-img:3', '', 'function', 'function'],
  ]);
  const [a, b] = await Promise.all([list[0].resolve(), list[1].resolve()]);
  assert.equal(a.filename, 'first.png');
  assert.equal(b.filename, 'second.png');
  assert.equal(calls.length, 1, 'the same src is downloaded once');
  assert.equal(await list[0].ensurePublicUrl(), ext);
  const [u2, u3] = await Promise.all([list[2].ensurePublicUrl(), list[3].ensurePublicUrl()]);
  assert.equal(u2, u3);
  assert.equal(uploads.length, 1, 'the same bytes are uploaded once');
  assert.equal((await list[2].resolve()).publicUrl, u2);
});

test('makeImageResolvers: images past the limit resolve as skipped', async (t) => {
  setup(t);
  const dataSrc = `data:image/png;base64,${PNG.toString('base64')}`;
  const list = images.makeImageResolvers(Array.from({ length: 41 }, (_, i) => ({ token: `sr-img:${i}`, src: dataSrc, alt: '' })), CTX);
  assert.equal((await list[39].resolve()).skipped, null);
  const last = await list[40].resolve();
  assert.equal(last.skipped, images.REASON.limit);
  assert.equal(last.bytes, null);
  assert.equal(await list[40].ensurePublicUrl(), null);
});

test('sniffMime knows the raster types and SVG', () => {
  assert.equal(images.sniffMime(PNG), 'image/png');
  assert.equal(images.sniffMime(JPEG), 'image/jpeg');
  assert.equal(images.sniffMime(Buffer.from('GIF89a......')), 'image/gif');
  assert.equal(images.sniffMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'image/webp');
  assert.equal(images.sniffMime(Buffer.from('<?xml version="1.0"?><svg></svg>')), 'image/svg+xml');
  assert.equal(images.sniffMime(Buffer.from('<html></html>')), '');
});
