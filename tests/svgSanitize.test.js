/**
 * QA Nov 2026 round 4: SVG is sanitized at rest and served with a sandbox
 * policy, and the public image route serves image keys only.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeSvg, sanitizeSvgBuffer, isSvgContentType } = require('../src/utils/sanitizeSvg');
const imageStorage = require('../src/services/imageStorage');
const imageRoutes = require('../src/routes/imageRoutes');

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const noExec = (out) => {
  assert.doesNotMatch(out, /<\s*script/i);
  assert.doesNotMatch(out, /foreignObject/i);
  assert.doesNotMatch(out, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(out, /javascript:/i);
  assert.doesNotMatch(out, /https?:\/\/evil/i);
};

test('script, foreignObject and event handlers are removed; the drawing stays', () => {
  const out = sanitizeSvg(`<svg ${NS} viewBox="0 0 10 10" onload="alert(1)"><script>alert(1)</script><rect width="10" height="10" fill="#f00" onclick="alert(2)"/><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(3)"/></body></foreignObject><circle cx="5" cy="5" r="2"/></svg>`);
  noExec(out);
  assert.equal(out, `<svg ${NS} viewBox="0 0 10 10"><rect width="10" height="10" fill="#f00"/><circle cx="5" cy="5" r="2"/></svg>`);
});

test('javascript: and external hrefs are removed; local references are kept', () => {
  const out = sanitizeSvg(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs><a href="javascript:alert(1)"><text>a</text></a><a xlink:href="JaVa&#9;Script:alert(1)"><text>b</text></a><a href="https://evil.example/x"><text>c</text></a><use href="https://evil.example/s.svg#x"/><use xlink:href="#g"/><image href="https://evil.example/p.png"/><image href="data:image/png;base64,AAAA"/><image href="data:image/svg+xml;base64,PHN2Zz4="/><rect fill="url(#g)"/><rect fill="url(https://evil.example/f)"/></svg>`);
  noExec(out);
  assert.match(out, /<use xlink:href="#g"\/>/);
  assert.match(out, /<image href="data:image\/png;base64,AAAA"\/>/);
  assert.doesNotMatch(out, /svg\+xml/);
  assert.match(out, /<rect fill="url\(#g\)"\/>/);
  assert.match(out, /<a><text>a<\/text><\/a>/);
});

test('animations cannot target href or a handler, style keeps plain rules only', () => {
  const out = sanitizeSvg(`<svg ${NS}><a href="#x"><set attributeName="href" to="javascript:alert(1)"/><animate attributeName="xlink:href" values="javascript:alert(1)"/><animate attributeName="opacity" values="0;1" dur="1s"/><text>t</text></a><style>@import url(https://evil.example/a.css); .a{fill:red}</style><style>.b{fill:blue;background:url(https://evil.example/t.png)} .c{fill:url(#g)}</style><rect style="fill:red;behavior:url(x.htc)"/><rect style="fill:green"/></svg>`);
  noExec(out);
  assert.doesNotMatch(out, /attributeName="(xlink:)?href"/);
  assert.match(out, /<animate attributeName="opacity" values="0;1" dur="1s"\/>/);
  assert.doesNotMatch(out, /@import/);
  assert.match(out, /\.b\{fill:blue;background:none\} \.c\{fill:url\(#g\)\}/);
  assert.match(out, /<rect\/><rect style="fill:green"\/>/);
});

test('DOCTYPE entities, comments, processing instructions and CDATA script are dropped', () => {
  const out = sanitizeSvg(`<?xml version="1.0"?><?xml-stylesheet href="https://evil.example/x.xsl"?><!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>">]><svg ${NS}><!-- c --><text>&x;</text><script><![CDATA[alert(1)]]></script><iframe src="https://evil.example"/><unknown><rect/></unknown></svg>`);
  noExec(out);
  assert.doesNotMatch(out, /DOCTYPE|ENTITY|<\?|<!--|iframe|unknown/);
  assert.ok(out.startsWith(`<svg ${NS}>`));
});

test('a clean SVG keeps its shapes, gradients, filters and text; xmlns is added when missing', () => {
  const svg = `<svg ${NS} viewBox="0 0 100 50" width="100" height="50"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#fff"/></linearGradient><filter id="f"><feGaussianBlur stdDeviation="2"/></filter><clipPath id="c"><rect width="5" height="5"/></clipPath></defs><g fill="url(#g)" filter="url(#f)" clip-path="url(#c)"><path d="M0 0L10 10"/><text x="1" y="2" font-family="Inter, sans-serif">A &amp; B &lt; C</text></g></svg>`;
  assert.equal(sanitizeSvg(svg), svg);
  assert.equal(sanitizeSvg(sanitizeSvg(svg)), svg, 'idempotent');
  assert.equal(sanitizeSvg('<svg viewBox="0 0 1 1"><rect/></svg>'), `<svg ${NS} viewBox="0 0 1 1"><rect/></svg>`);
});

test('input that is not an SVG is refused', () => {
  assert.equal(sanitizeSvg('<html><script>alert(1)</script></html>'), null);
  assert.equal(sanitizeSvg('not xml at all'), null);
  assert.equal(sanitizeSvg(''), null);
  assert.equal(sanitizeSvgBuffer(Buffer.from('<p>x</p>')), null);
});

test('uploads: an SVG is cleaned and stored as image/svg+xml; other types pass through', () => {
  const dirty = Buffer.from(`<svg ${NS}><script>alert(1)</script><rect/></svg>`);
  for (const type of ['image/svg+xml', 'IMAGE/SVG+XML', 'image/svg+xml; charset=utf-8', 'image/xml', 'text/xml']) {
    assert.equal(isSvgContentType(type), true, type);
    const r = imageStorage.prepareImageForStorage(dirty, type);
    assert.equal(r.contentType, 'image/svg+xml');
    assert.equal(r.buffer.toString('utf8'), `<svg ${NS}><rect/></svg>`);
  }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const r = imageStorage.prepareImageForStorage(png, 'image/png');
  assert.equal(r.buffer, png);
  assert.equal(r.contentType, 'image/png');
  assert.throws(() => imageStorage.prepareImageForStorage(Buffer.from('<html></html>'), 'image/svg+xml'), /Invalid SVG/);
});

test('uploadImage sanitizes before it stores (source pin)', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/imageStorage.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function uploadImage('), src.indexOf('async function uploadFromDataUri('));
  assert.ok(fn.indexOf('prepareImageForStorage(buffer, contentType)') > -1);
  assert.ok(fn.indexOf('prepareImageForStorage(buffer, contentType)') < fn.indexOf('PutObjectCommand'));
});

test('the image route serves image keys only', () => {
  assert.equal(imageStorage.isServableImageKey('images/64a000000000000000000001/12/1700000000000-abcd1234.png'), true);
  for (const bad of ['brand-voice/64a/brand_voice.md', 'images/../brand-voice/x.md', 'images/a/./b.png', 'images//b.png', 'images/a\\b.png', '/images/a.png', '', null, 'images/' + 'a'.repeat(600)]) {
    assert.equal(imageStorage.isServableImageKey(bad), false, String(bad));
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

test('route: an SVG is sent with a safe type, a sandbox policy and nosniff', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  t.mock.method(imageStorage, 'getObjectBuffer', async () => Buffer.from(`<svg ${NS} onload="alert(1)"><script>alert(1)</script><rect/></svg>`));
  const presign = t.mock.method(imageStorage, 'getPresignedUrl', async () => 'https://storage.example/signed');
  const res = fakeRes();
  await imageRoutes.serveImage({ params: { 0: 'images/ws/1/1-abcd1234.svg' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/svg+xml; charset=utf-8');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.headers['content-security-policy'], /default-src 'none'/);
  assert.match(res.headers['content-security-policy'], /(^|;\s*)sandbox($|;)/);
  assert.doesNotMatch(res.headers['content-security-policy'], /allow-scripts|script-src/);
  assert.equal(res.body.toString('utf8'), `<svg ${NS}><rect/></svg>`);
  assert.equal(presign.mock.callCount(), 0, 'an SVG is never redirected to storage');
});

test('route: a raster image still redirects, with nosniff; a non-image key is never signed', async (t) => {
  t.mock.method(imageStorage, 'isEnabled', () => true);
  const presign = t.mock.method(imageStorage, 'getPresignedUrl', async () => 'https://storage.example/signed');
  const ok = fakeRes();
  await imageRoutes.serveImage({ params: { 0: 'images/ws/1/1-abcd1234.png' } }, ok);
  assert.equal(ok.statusCode, 302);
  assert.equal(ok.redirected, 'https://storage.example/signed');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');

  const bad = fakeRes();
  await imageRoutes.serveImage({ params: { 0: 'brand-voice/ws/brand_voice.md' } }, bad);
  assert.equal(bad.statusCode, 404);
  assert.equal(presign.mock.callCount(), 1);
});
