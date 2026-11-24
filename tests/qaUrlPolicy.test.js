/**
 * QA Nov 2026 round 4: URL policy for structured block fields (B82) and the
 * Published URL field (B85).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { sanitizeBlock, sanitizeBlocks, sanitizeVersions } = require('../src/utils/sanitizeBlockHtml');
const { normalizePublishedUrl } = require('../src/services/urlNormalize');

const UNSAFE = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)'];

test('B82: an unsafe scheme is stripped from ctaData.url on save', () => {
  for (const url of UNSAFE) {
    const r = sanitizeBlock({ id: 'c', type: 'cta', text: 'Head', ctaData: { buttonText: 'Go', url, style: 'primary' } });
    assert.equal(r.changed, true, url);
    assert.deepEqual(r.block.ctaData, { buttonText: 'Go', url: '', style: 'primary' });
    assert.equal(r.block.text, 'Head');
  }
});

test('B82: a safe CTA url is kept and the block is reported unchanged', () => {
  for (const url of ['https://example.com/x', 'http://example.com', '/pricing', '#top', 'mailto:a@b.co', 'tel:+123', 'https://', '']) {
    const block = { id: 'c', type: 'cta', text: 'Head', ctaData: { buttonText: 'Go', url, style: 'outline', description: 'D' } };
    const r = sanitizeBlock(block);
    assert.equal(r.changed, false, url);
    assert.deepEqual(r.block, block);
    assert.equal(r.block.ctaData, block.ctaData, 'the same object, not a rewritten copy');
  }
});

test('B82: embed url and embedUrl must be http(s)', () => {
  for (const url of [...UNSAFE, 'mailto:a@b.co', '/relative', '//evil.example/x']) {
    const r = sanitizeBlock({ id: 'e', type: 'embed', text: '', embedData: { url, embedType: 'generic', embedUrl: url } });
    assert.equal(r.changed, true, url);
    assert.deepEqual(r.block.embedData, { url: '', embedType: 'generic', embedUrl: '' });
  }
  const ok = { id: 'e', type: 'embed', text: '', embedData: { url: 'https://youtu.be/abc', embedType: 'youtube', embedUrl: 'https://www.youtube-nocookie.com/embed/abc' } };
  const r = sanitizeBlock(ok);
  assert.equal(r.changed, false);
  assert.deepEqual(r.block, ok);
  // Only the unsafe half is cleared.
  const half = sanitizeBlock({ id: 'e', type: 'embed', text: '', embedData: { url: 'https://youtu.be/abc', embedType: 'youtube', embedUrl: 'javascript:alert(1)' } });
  assert.deepEqual(half.block.embedData, { url: 'https://youtu.be/abc', embedType: 'youtube', embedUrl: '' });
});

test('B82: the input block is never mutated, and versions are covered', () => {
  const block = { id: 'c', type: 'cta', text: '', ctaData: { buttonText: 'Go', url: 'javascript:alert(1)', style: 'primary' } };
  const r = sanitizeBlocks([block]);
  assert.equal(r.changed, true);
  assert.equal(block.ctaData.url, 'javascript:alert(1)');
  assert.equal(r.blocks[0].ctaData.url, '');
  const v = sanitizeVersions([{ label: 'v', blocks: [block] }]);
  assert.equal(v.changed, true);
  assert.equal(v.versions[0].blocks[0].ctaData.url, '');
});

test('B82: a Mongoose-style subdocument is copied through toObject', () => {
  const sub = { url: 'javascript:alert(1)', buttonText: 'Go', style: 'primary', toObject() { return { url: this.url, buttonText: this.buttonText, style: this.style }; } };
  const r = sanitizeBlock({ id: 'c', type: 'cta', text: '', ctaData: sub });
  assert.deepEqual(r.block.ctaData, { url: '', buttonText: 'Go', style: 'primary' });
});

test('B85: Published URL accepts empty or an absolute http(s) URL', () => {
  assert.deepEqual(normalizePublishedUrl(''), { ok: true, value: '' });
  assert.deepEqual(normalizePublishedUrl('   '), { ok: true, value: '' });
  assert.deepEqual(normalizePublishedUrl(null), { ok: true, value: '' });
  assert.deepEqual(normalizePublishedUrl('https://example.com/post'), { ok: true, value: 'https://example.com/post' });
  assert.deepEqual(normalizePublishedUrl(' http://example.com/a?b=1#c '), { ok: true, value: 'http://example.com/a?b=1#c' });
});

test('B85: a bare domain is normalised to https://', () => {
  assert.deepEqual(normalizePublishedUrl('example.com/post'), { ok: true, value: 'https://example.com/post' });
  assert.deepEqual(normalizePublishedUrl('www.example.co.th'), { ok: true, value: 'https://www.example.co.th' });
  assert.deepEqual(normalizePublishedUrl('example.com:8080/x'), { ok: true, value: 'https://example.com:8080/x' });
});

test('B85: everything else is refused', () => {
  for (const bad of ['not a url', 'notaurl', '/relative', '#anchor', 'mailto:a@b.co', 'tel:+123', 'javascript:alert(1)', 'ftp://example.com/x', 'https://', 'https://nodot', 'https://user:pw@example.com/', 42, {}, ['https://example.com']]) {
    assert.equal(normalizePublishedUrl(bad).ok, false, String(bad));
  }
});

test('B85: updateContent validates publishedUrl before storing it', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/controllers/contentController.js'), 'utf8');
  assert.match(src, /normalizePublishedUrl\(updates\.publishedUrl\)/);
  assert.match(src, /INVALID_PUBLISHED_URL/);
});

test('B83: the CTA schema keeps the description field', () => {
  const Content = require('../src/models/Content');
  const doc = new Content({ blocks: [{ id: 'c', type: 'cta', text: 'H', ctaData: { buttonText: 'Go', url: 'https://example.com', style: 'primary', description: 'Mine' } }] });
  assert.equal(doc.blocks[0].ctaData.description, 'Mine');
});

test('B82: archive HTML export filters the CTA scheme and keeps an alt inside its attribute', () => {
  const { renderBlocksHtml } = require('../src/services/exportService');
  const out = renderBlocksHtml([
    { id: 'c', type: 'cta', text: '', ctaData: { buttonText: 'Go', url: 'javascript:alert(1)', style: 'primary' } },
    { id: 'i', type: 'img', text: '', src: 'https://cdn.example/a.png', alt: '" onerror="alert(1)' },
    { id: 'k', type: 'cta', text: '', ctaData: { buttonText: 'Ok', url: 'https://example.com/x', style: 'primary' } },
  ]);
  assert.doesNotMatch(out, /javascript:/i);
  assert.doesNotMatch(out, /" onerror="/);
  assert.match(out, /alt="&quot; onerror=&quot;alert\(1\)"/);
  assert.match(out, /<a href="https:\/\/example\.com\/x">Ok<\/a>/);
});
