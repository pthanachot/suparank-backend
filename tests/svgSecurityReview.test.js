/**
 * QA Nov 2026 round 4, independent security review of Phase 8:
 * SVG sanitiser bypass classes, the public image route, and its rate limit.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const { sanitizeSvg, sanitizeSvgBuffer, looksLikeMarkup, MAX_SVG_BYTES } = require('../src/utils/sanitizeSvg');
const imageStorage = require('../src/services/imageStorage');
const imageRoutes = require('../src/routes/imageRoutes');
const apiRateLimit = require('../src/middleware/apiRateLimit');

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XHTML = 'http://www.w3.org/1999/xhtml';

/** Nothing that can run, load or link out survives. */
function assertInert(out, label) {
  if (out === null) return; // refused outright is always safe
  assert.doesNotMatch(out, /<\s*(?:[a-z0-9]+:)?(?:script|foreignObject|iframe|embed|object|handler|listener|html|body|img|video|audio|link|meta|base)\b/i, label);
  assert.doesNotMatch(out, /\son[a-z]+\s*=/i, label);
  assert.doesNotMatch(out, /(?:java|vb|live)script\s*:/i, label);
  assert.doesNotMatch(out, /evil/i, label);
  assert.doesNotMatch(out, /1999\/xhtml/i, label);
  assert.doesNotMatch(out, /<!DOCTYPE|<!ENTITY|<\?|<!--/i, label);
  assert.doesNotMatch(out, /data:(?!image\/(?:png|jpe?g|gif|webp);base64,)/i, label);
  assert.equal(sanitizeSvg(out), out, `${label}: fixed point`);
}

const ATTACKS = {
  'onload on root': `<svg ${NS} onload="alert(1)"><rect/></svg>`,
  'uppercase handler': `<svg ${NS} ONLOAD="alert(1)" OnClick="alert(1)"><rect ONMOUSEOVER="alert(1)"/></svg>`,
  'script mixed case': `<svg ${NS}><ScRiPt>alert(1)</ScRiPt><SCRIPT href="https://evil.example/x.js"/></svg>`,
  'script in svg prefix': `<svg ${NS} xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>`,
  'script in xhtml prefix': `<svg ${NS} xmlns:h="${XHTML}"><h:script>alert(1)</h:script><h:img src="x" onerror="alert(1)"/><h:iframe src="https://evil.example"/></svg>`,
  'allowed local name bound to xhtml': `<svg ${NS} xmlns:h="${XHTML}"><h:a href="javascript:alert(1)">x</h:a><h:style>*{background:url(https://evil.example/x)}</h:style><h:image src="https://evil.example/x"/></svg>`,
  'default namespace switched to xhtml': `<svg ${NS}><g xmlns="${XHTML}"><a href="#" onclick="alert(1)">x</a><style>@import 'https://evil.example/a.css';</style></g></svg>`,
  'root in xhtml namespace': `<svg xmlns="${XHTML}"><a href="javascript:alert(1)">x</a></svg>`,
  'xlink javascript': `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>`,
  'href whitespace and entities': `<svg ${NS}><a href=" &#9;java&#10;script&#x3A;alert(1)"><text>x</text></a><a href="&#106;avascript:alert(1)"><text>y</text></a><a href="jav\u200bascript:alert(1)"><text>z</text></a></svg>`,
  'use data svg': `<svg ${NS}><use href="data:image/svg+xml,&lt;svg xmlns='http://www.w3.org/2000/svg'&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;/svg&gt;#x"/></svg>`,
  'use external': `<svg ${NS}><use href="https://evil.example/s.svg#x"/><use href="//evil.example/s.svg#x"/></svg>`,
  'image external and data svg': `<svg ${NS}><image href="https://evil.example/p.svg"/><image href="data:image/svg+xml;base64,PHN2Zz4="/><image href="data:text/html,x"/><feImage href="https://evil.example/x"/></svg>`,
  'foreignObject': `<svg ${NS}><foreignObject><div xmlns="${XHTML}"><script>alert(1)</script></div></foreignObject><FOREIGNOBJECT><p>x</p></FOREIGNOBJECT></svg>`,
  'iframe embed object': `<svg ${NS}><iframe src="https://evil.example"/><embed src="https://evil.example"/><object data="https://evil.example"/></svg>`,
  'style import and url': `<svg ${NS}><style>@import url(https://evil.example/a.css);</style><style>@IMPORT 'https://evil.example/b.css';</style><style>a{background:URL( "https://evil.example/c" )}</style><style>a{width:expression(alert(1))}</style></svg>`,
  'style css escapes': `<svg ${NS}><style>a{background:\\75rl(https://evil.example/c)}</style><rect style="background:\\75 rl(https://evil.example/d)"/><rect fill="\\75rl(https://evil.example/e)"/></svg>`,
  'style unclosed url': `<svg ${NS}><style>a{background:url(https://evil.example/c</style><rect style="background:url(https://evil.example/d"/><rect fill="url(https://evil.example/e"/></svg>`,
  'style image-set': `<svg ${NS}><style>a{background:image-set('https://evil.example/c' 1x)}</style><rect style="background:image-set('https://evil.example/d' 1x)"/></svg>`,
  'style closes into markup': `<svg ${NS}><style><![CDATA[</style><script>alert(1)</script>]]></style></svg>`,
  'style attribute': `<svg ${NS}><rect style="behavior:url(x.htc)"/><rect style="background:url(javascript:alert(1))"/><rect style="-moz-binding:url(https://evil.example/x.xml#x)"/></svg>`,
  'animate href': `<svg ${NS}><a href="#x"><animate attributeName="href" to="javascript:alert(1)"/><animate attributeName=" xlink:HREF " values="javascript:alert(1)"/><set attributeName="href" to="https://evil.example"/><text>t</text></a></svg>`,
  'animate handler': `<svg ${NS}><rect><set attributeName="onmouseover" to="alert(1)"/><animate attributeName="onclick" values="alert(1)"/></rect></svg>`,
  'animate value scheme': `<svg ${NS}><a href="#x"><animate attributeName="fill" values="#a;java&#9;script:alert(1)"/></a></svg>`,
  'handler and listener': `<svg ${NS} xmlns:ev="http://www.w3.org/2001/xml-events"><handler ev:event="load">alert(1)</handler><ev:listener event="load" handler="#h"/></svg>`,
  'doctype entity': `<!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>"><!ENTITY ext SYSTEM "file:///etc/passwd">]><svg ${NS}><text>&x;&ext;</text></svg>`,
  'cdata script': `<svg ${NS}><script><![CDATA[alert(1)]]></script><text><![CDATA[<script>alert(1)</script>]]></text></svg>`,
  'processing instruction': `<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?><svg ${NS}><?php evil ?><rect/></svg>`,
  'unclosed tags': `<svg ${NS}><g><rect><script>alert(1)`,
  'attribute name smuggling': `<svg ${NS}><rect x"onload="alert(1)" a<b="c" y='1' "onload"="alert(1)"/></svg>`,
  'tag name smuggling': `<svg ${NS}><rect<script>alert(1)</script> /><g/onload=alert(1)><rect/></g></svg>`,
  'comment tricks': `<svg ${NS}><!--><script>alert(1)</script>--><rect/><!-- --!><script>alert(1)</script></svg>`,
  'xml:base': `<svg ${NS} xml:base="https://evil.example/"><use href="#x"/></svg>`,
  'trailing second root': `<svg ${NS}><rect/></svg><script xmlns="http://www.w3.org/2000/svg">alert(1)</script>`,
};

test('SVG sanitiser: every classic bypass comes out inert (or is refused)', () => {
  for (const [label, svg] of Object.entries(ATTACKS)) {
    assertInert(sanitizeSvg(svg), label);
  }
});

test('SVG sanitiser: namespaces are written by the serializer, never copied', () => {
  const out = sanitizeSvg(`<svg xmlns="${XHTML}" xmlns:xlink="javascript:alert(1)" xmlns:h="${XHTML}"><g xmlns="${XHTML}"><use xlink:href="#a"/><rect h:onclick="x" inkscape:label="l"/></g></svg>`);
  assert.equal(out, `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><g><use xlink:href="#a"/><rect/></g></svg>`);
});

test('SVG sanitiser: wrong-case or prefixed roots, binary, UTF-16 and gzip are refused', () => {
  assert.equal(sanitizeSvg(`<SVG ${NS}><rect/></SVG>`), null);
  assert.equal(sanitizeSvg('<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:rect/></s:svg>'), null);
  const plain = `<svg ${NS}><script>alert(1)</script><rect/></svg>`;
  assert.equal(sanitizeSvgBuffer(Buffer.from('\ufeff' + plain, 'utf16le')), null, 'UTF-16LE with BOM');
  assert.equal(sanitizeSvgBuffer(Buffer.from(plain, 'utf16le')), null, 'UTF-16LE');
  assert.equal(sanitizeSvgBuffer(zlib.gzipSync(Buffer.from(plain))), null, 'gzip (.svgz)');
  assert.equal(sanitizeSvg(`<svg ${NS}><text>a\u0000b</text></svg>`), null, 'NUL');
  // A UTF-8 BOM is fine and is not echoed.
  assert.equal(sanitizeSvgBuffer(Buffer.from('\ufeff' + plain, 'utf8')).toString('utf8'), `<svg ${NS}><rect/></svg>`);
});

test('SVG sanitiser: bounded on size, nesting and entity bombs (no hang, no crash)', () => {
  const t0 = Date.now();
  // Billion laughs: entities are never expanded, the DOCTYPE is dropped.
  const lol = `<!DOCTYPE svg [<!ENTITY a "lol"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;"><!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;">]><svg ${NS}><text>&d;&d;&d;</text></svg>`;
  const out = sanitizeSvg(lol);
  assert.ok(out.length < 200, 'entities not expanded');
  assert.doesNotMatch(out, /lol/);
  // Nesting bomb.
  assert.equal(sanitizeSvg(`<svg ${NS}>${'<g>'.repeat(200000)}`), null);
  assert.equal(sanitizeSvg(`<svg ${NS}>${'<g>'.repeat(100)}<rect/>${'</g>'.repeat(100)}</svg>`), null, 'deeper than the cap');
  assert.equal(sanitizeSvg(`<svg ${NS}><style>${'<a>'.repeat(200000)}</style></svg>`), null);
  // Oversize.
  assert.equal(sanitizeSvg(`<svg ${NS}><text>${'a'.repeat(MAX_SVG_BYTES)}</text></svg>`), null);
  assert.equal(sanitizeSvgBuffer(Buffer.alloc(MAX_SVG_BYTES + 1, 0x20)), null);
  // Pathological regex input stays linear.
  assert.doesNotThrow(() => sanitizeSvg(`<svg ${NS}><rect style="${'url('.repeat(50000)}"/><style>${'url( '.repeat(50000)}</style></svg>`));
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
});

test('SVG sanitiser: a realistic generated flowchart survives intact', () => {
  const flow = `<svg ${NS} viewBox="0 0 640 360" width="640" height="360" role="img" aria-labelledby="t d"><title id="t">Checkout flow</title><desc id="d">Cart to payment to done</desc><defs><linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#4f46e5" stop-opacity="1"/><stop offset="100%" style="stop-color:#06b6d4;stop-opacity:0.9"/></linearGradient><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#334155"/></marker><filter id="shadow" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#000" flood-opacity="0.2"/></filter><clipPath id="clip"><rect x="0" y="0" width="640" height="360" rx="12"/></clipPath></defs><style>.box{fill:url(#grad);stroke:#1e293b;stroke-width:1.5px}.label{font:600 14px "Inter",system-ui,sans-serif;fill:#fff;text-anchor:middle}.edge{stroke:#334155;stroke-width:2;fill:none}g.node &gt; rect:hover{opacity:.9}@media (prefers-color-scheme: dark){.edge{stroke:#cbd5e1}}</style><g clip-path="url(#clip)"><rect width="640" height="360" fill="#f8fafc"/><g class="node" transform="translate(40,140)" filter="url(#shadow)"><rect class="box" width="140" height="60" rx="8" ry="8"/><text class="label" x="70" y="35">Cart &amp; items</text></g><g class="node" transform="translate(250,140)"><rect class="box" width="140" height="60" rx="8" style="fill:#0ea5e9;stroke-dasharray:4 2"/><text class="label" x="70" y="28"><tspan x="70" dy="0">Payment</tspan><tspan x="70" dy="16" font-size="11">ชำระเงิน 3 &lt; 5</tspan></text></g><g class="node" transform="translate(460,140)"><polygon class="box" points="70,0 140,30 70,60 0,30"/><text class="label" x="70" y="35">Done?</text></g><path class="edge" d="M180 170 L250 170" marker-end="url(#arrow)"/><path class="edge" d="M390,170 C420,170 430,170 460,170" marker-end="url(#arrow)" stroke-linecap="round"/><line x1="530" y1="200" x2="530" y2="300" class="edge" marker-end="url(#arrow)"/><circle cx="530" cy="315" r="12" fill="#22c55e" opacity="0.8"/><ellipse cx="110" cy="300" rx="40" ry="14" fill="none" stroke="#94a3b8"/><polyline points="110,200 110,286" class="edge"/><use href="#arrow" x="10" y="10"/></g></svg>`;
  const out = sanitizeSvg(flow);
  // Byte-identical: nothing a clean diagram uses is touched.
  assert.equal(out, flow);
  assert.equal(sanitizeSvg(`<?xml version="1.0" encoding="UTF-8"?>\n<!-- generated -->\n${flow}\n`), flow);
});

test('uploads: markup is recognised by content, whatever type was declared', () => {
  const dirty = Buffer.from(`\n  <svg ${NS}><script>alert(1)</script><rect/></svg>`);
  for (const type of ['image/png', 'image/jpeg', 'application/octet-stream', 'image/x-anything', '']) {
    const r = imageStorage.prepareImageForStorage(dirty, type);
    assert.equal(r.contentType, 'image/svg+xml', type);
    assert.equal(r.buffer.toString('utf8'), `<svg ${NS}><rect/></svg>`);
  }
  assert.throws(() => imageStorage.prepareImageForStorage(Buffer.from('<html><script>alert(1)</script></html>'), 'image/png'), /Invalid SVG/);
  assert.throws(() => imageStorage.prepareImageForStorage(Buffer.from('\ufeff<svg><script>1</script></svg>', 'utf16le'), 'image/png'), /Invalid SVG/);
  assert.throws(() => imageStorage.prepareImageForStorage(zlib.gzipSync(Buffer.from('<svg/>')), 'image/svg+xml'), /Invalid SVG/);
  // Real bitmaps are not markup and pass through untouched.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const gif = Buffer.from('GIF89a');
  const webp = Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBP');
  for (const b of [png, jpg, gif, webp]) {
    assert.equal(looksLikeMarkup(b), false);
    assert.equal(imageStorage.prepareImageForStorage(b, 'image/png').buffer, b);
  }
});

test('image keys: article images and avatar pictures resolve; everything else does not', () => {
  const ws = '64a000000000000000000001';
  const av = '64a000000000000000000002';
  for (const good of [
    `images/${ws}/12/1700000000000-abcd1234.png`,
    `images/${ws}/12/1700000000000-abcd1234.svg`,
    `brand-voice/${ws}/avatars/${av}/image-abcd1234.jpg`,
    `brand-voice/${ws}/avatars/${av}/image-abcd1234.webp`,
  ]) assert.equal(imageStorage.isServableImageKey(good), true, good);
  for (const bad of [
    `brand-voice/${ws}/brand_voice.md`,
    `brand-voice/${ws}/avatars/${av}/avatar.md`,
    `brand-voice/${ws}/avatars/${av}/uploads/x.pdf`,
    `brand-voice/${ws}/avatars/${av}/image-abcd1234.svg`,
    `brand-voice/${ws}/avatars/${av}/image-abcd1234.svg+xml`,
    `brand-voice/${ws}/avatars/${av}/image-abcd1234.jpg/../avatar.md`,
    `brand-voice/${ws}/avatars/${av}/../../brand_voice.md`,
    'images/../brand-voice/x.md', 'images/..', 'images/%2e%2e/x', 'images/a/../../x', 'images//x.png',
    'images/a\\..\\b.png', 'images/a\u0000.png', 'images/a\n.png', 'images/a\u007f.png', 'Images/a.png',
    'images', '/images/a.png', ' images/a.png', `images/${'a'.repeat(600)}.png`,
  ]) {
    // "%2e%2e" reaches the function already decoded by Express, as "..".
    const k = bad.replace(/%2e/gi, '.');
    assert.equal(imageStorage.isServableImageKey(k), false, JSON.stringify(bad));
  }
});

function fakeRes() {
  const res = { headers: {}, statusCode: 200, body: undefined, redirected: null };
  res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.send = (b) => { res.body = b; return res; };
  res.redirect = (c, u) => { res.statusCode = c; res.redirected = u; return res; };
  return res;
}
const notFoundErr = () => Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });

test('route: a document stored under a raster key is never redirected; it is cleaned and sandboxed', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  const presign = t.mock.method(imageStorage, 'getPresignedUrl', async () => 'https://storage.example/signed');
  t.mock.method(imageStorage, 'getObjectBuffer', async () => Buffer.from(`<svg ${NS} onload="alert(1)"><script>alert(1)</script><circle r="1"/></svg>`));
  for (const stored of ['image/svg+xml', 'text/html', 'text/xml; charset=utf-8', 'application/xhtml+xml', 'text/plain']) {
    t.mock.method(imageStorage, 'getStoredContentType', async () => stored);
    const res = fakeRes();
    await imageRoutes.serveImage({ params: { 0: 'images/ws/1/1-abcd1234.png' } }, res);
    assert.equal(res.statusCode, 200, stored);
    assert.equal(res.headers['content-type'], 'image/svg+xml; charset=utf-8');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.match(res.headers['content-security-policy'], /(^|;\s*)sandbox($|;)/);
    assert.match(res.headers['content-security-policy'], /default-src 'none'/);
    assert.equal(res.body.toString('utf8'), `<svg ${NS}><circle r="1"/></svg>`);
  }
  // Stored as a document but not an SVG at all: nothing is served.
  t.mock.method(imageStorage, 'getStoredContentType', async () => 'text/html');
  t.mock.method(imageStorage, 'getObjectBuffer', async () => Buffer.from('<html><script>alert(1)</script></html>'));
  const html = fakeRes();
  await imageRoutes.serveImage({ params: { 0: 'images/ws/1/1-abcd1234.png' } }, html);
  assert.equal(html.statusCode, 404);
  assert.equal(presign.mock.callCount(), 0);
});

test('route: an SVG stored before sanitising existed is cleaned on the way out', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  t.mock.method(imageStorage, 'getObjectBuffer', async () => Buffer.from(`<?xml version="1.0"?><svg ${NS}><a href="javascript:alert(1)"><text>x</text></a><foreignObject><b>x</b></foreignObject></svg>`));
  const res = fakeRes();
  await imageRoutes.serveImage({ params: { 0: 'images/ws/1/1600000000000-abcd1234.svg' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.toString('utf8'), `<svg ${NS}><a><text>x</text></a></svg>`);
  assert.match(res.headers['cache-control'], /max-age=\d+/);
});

test('route: rasters redirect with headers, also when the type lookup is unavailable', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  t.mock.method(imageStorage, 'getPresignedUrl', async () => 'https://storage.example/signed');
  const cases = [async () => 'image/png', async () => 'image/jpeg', async () => '', async () => { throw new Error('storage down'); }];
  for (const impl of cases) {
    t.mock.method(imageStorage, 'getStoredContentType', impl);
    const res = fakeRes();
    await imageRoutes.serveImage({ params: { 0: 'brand-voice/64a000000000000000000001/avatars/64a000000000000000000002/image-abcd1234.jpg' } }, res);
    assert.equal(res.statusCode, 302);
    assert.equal(res.redirected, 'https://storage.example/signed');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.match(res.headers['cache-control'], /max-age=60/);
  }
});

test('route: a missing object is a plain 404 with no internals', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  const presign = t.mock.method(imageStorage, 'getPresignedUrl', async () => 'https://storage.example/signed');
  t.mock.method(imageStorage, 'getStoredContentType', async () => { throw notFoundErr(); });
  t.mock.method(imageStorage, 'getObjectBuffer', async () => { throw notFoundErr(); });
  for (const key of ['images/ws/1/gone.png', 'images/ws/1/gone.svg']) {
    const res = fakeRes();
    await imageRoutes.serveImage({ params: { 0: key } }, res);
    assert.equal(res.statusCode, 404, key);
    assert.deepEqual(res.body, { error: 'Image not found' });
  }
  assert.equal(presign.mock.callCount(), 0);
});

test('route: traversal and non-image keys never reach storage', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  const presign = t.mock.method(imageStorage, 'getPresignedUrl', async () => 'x');
  const head = t.mock.method(imageStorage, 'getStoredContentType', async () => 'image/png');
  const get = t.mock.method(imageStorage, 'getObjectBuffer', async () => Buffer.from('<svg/>'));
  for (const key of ['images/../brand-voice/ws/brand_voice.md', 'images/a/../../x.svg', 'images//x.png', 'images/a\\b.png', 'images/a\u0000.svg', 'brand-voice/ws/brand_voice.md', `images/${'a'.repeat(2000)}.svg`]) {
    const res = fakeRes();
    await imageRoutes.serveImage({ params: { 0: key } }, res);
    assert.equal(res.statusCode, 404, JSON.stringify(key));
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal(presign.mock.callCount() + head.mock.callCount() + get.mock.callCount(), 0);
});

test('route: only GET (and HEAD through it) is routed; other methods get 405', () => {
  const layers = imageRoutes.stack.filter((l) => l.route);
  assert.equal(layers.length, 2);
  assert.deepEqual(Object.keys(layers[0].route.methods), ['get']);
  assert.equal(layers[0].route.stack[0].handle, imageRoutes.serveImage);
  assert.equal(layers[1].route.methods._all, true);
  const res = fakeRes();
  layers[1].route.stack[0].handle({ method: 'POST' }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, 'GET, HEAD');
});

test('rate limit: the image route is outside the anonymous bucket and has its own generous one', () => {
  assert.equal(apiRateLimit.skip({ originalUrl: '/api/b2-image/images/ws/1/a.png' }), true);
  assert.equal(apiRateLimit.skip({ originalUrl: '/api/b2-image/images/ws/1/a.png?x=1' }), true);
  // Nothing else slips out of the global limiter through that exemption.
  assert.equal(apiRateLimit.skip({ originalUrl: '/api/auth/login' }), false);
  assert.equal(apiRateLimit.skip({ originalUrl: '/api/b2-imagex/auth/login' }), false);
  assert.equal(apiRateLimit.skip({ originalUrl: '/api/auth/login?next=/api/b2-image/' }), false);
  // A page of images for many readers behind one address fits comfortably.
  assert.ok(apiRateLimit.IMAGE_MAX >= 3000);
  assert.ok(apiRateLimit.IMAGE_MAX / apiRateLimit.IMAGE_WINDOW_MS > 10 * (apiRateLimit.IP_DEFAULT_MAX / (15 * 60 * 1000)));
  assert.equal(typeof apiRateLimit.buildImageLimiter(), 'function');
  // And it is actually mounted on the route.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/index.js'), 'utf8');
  assert.match(src, /app\.use\('\/api\/b2-image', require\('\.\/middleware\/apiRateLimit'\)\.buildImageLimiter\(\), imageRoutes\)/);
});
