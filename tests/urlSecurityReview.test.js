/**
 * QA Nov 2026 round 4, independent security review of Phase 8: URL scheme
 * policy on the save path, and the Published URL rule for legacy values.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { safeHref, sanitizeBlock } = require('../src/utils/sanitizeBlockHtml');
const { normalizePublishedUrl, isUnchangedPublishedUrl } = require('../src/services/urlNormalize');

const SCRIPT_URLS = [
  'javascript:alert(1)', 'JaVaScRiPt:alert(1)', '  javascript:alert(1)', '\tjavascript:alert(1)', '\u0000javascript:alert(1)',
  'java\tscript:alert(1)', 'java\nscript:alert(1)', 'java\r\nscript:alert(1)', 'javascript\t:alert(1)',
  '&#106;avascript:alert(1)', '&#x6A;avascript:alert(1)', '&#106avascript:alert(1)', 'javascript&colon;alert(1)', 'javascript&#58;alert(1)',
  'java&Tab;script:alert(1)', 'java&NewLine;script:alert(1)', '&amp;#106;avascript:alert(1)', '&#0000106;avascript:alert(1)',
  'data:text/html,<script>alert(1)</script>', 'DATA:text/html;base64,PHNjcmlwdD4=', 'vbscript:msgbox(1)', 'blob:https://evil.example/uuid',
  'file:///etc/passwd', 'livescript:x', 'jar:https://evil.example!/x', 'view-source:javascript:alert(1)',
];

test('save path: no encoding of a script scheme is stored in a CTA or an embed', () => {
  for (const url of SCRIPT_URLS) {
    assert.equal(safeHref(url), null, JSON.stringify(url));
    const cta = sanitizeBlock({ id: 'c', type: 'cta', text: 'x', ctaData: { buttonText: 'Go', url, style: 'primary' } });
    assert.equal(cta.block.ctaData.url, '', JSON.stringify(url));
    assert.equal(cta.block.ctaData.buttonText, 'Go');
    assert.equal(cta.changed, true);
    const embed = sanitizeBlock({ id: 'e', type: 'embed', text: '', embedData: { url, embedUrl: url, embedType: 'youtube' } });
    assert.equal(embed.block.embedData.url, '', JSON.stringify(url));
    assert.equal(embed.block.embedData.embedUrl, '', JSON.stringify(url));
  }
});

test('save path: ordinary links are stored untouched', () => {
  for (const url of ['https://ok.example/a?x=1&y=2&amp=3#h', '/pricing?a=1&b=2', '#section', 'mailto:a@b.co?subject=x&body=y', 'tel:+6621234567', 'HTTPS://OK.EXAMPLE/', '//cdn.ok.example/x']) {
    assert.equal(safeHref(url), url, url);
    const r = sanitizeBlock({ id: 'c', type: 'cta', text: 'x', ctaData: { buttonText: 'Go', url, style: 'primary' } });
    assert.equal(r.block.ctaData.url, url);
  }
  // An embed must be a web address: a relative or mail link is not one.
  for (const url of ['/local', 'mailto:a@b.co', '//evil.example/x']) {
    const r = sanitizeBlock({ id: 'e', type: 'embed', text: '', embedData: { url, embedType: 'generic' } });
    assert.equal(r.block.embedData.url, '', url);
  }
});

test('Published URL: script schemes, host tricks and oversize values are refused', () => {
  const bad = [
    ...SCRIPT_URLS, '//evil.example', '/relative', '#x', 'mailto:a@b.co', 'not a url', 'https://', 'https://localhost', 'http://user:pw@ok.example/',
    'https://ok.example/a b', 'https://ok.example/\nx', 'ftp://ok.example/x', 'https://ex"ample.com/', `https://ok.example/${'a'.repeat(3000)}`,
    42, {}, [],
  ];
  for (const v of bad) assert.equal(normalizePublishedUrl(v).ok, false, JSON.stringify(v).slice(0, 80));
  assert.deepEqual(normalizePublishedUrl('example.com/post'), { ok: true, value: 'https://example.com/post' });
  assert.deepEqual(normalizePublishedUrl(' https://Example.com/Post?a=1&b=2 '), { ok: true, value: 'https://Example.com/Post?a=1&b=2' });
  assert.deepEqual(normalizePublishedUrl(''), { ok: true, value: '' });
  assert.deepEqual(normalizePublishedUrl(null), { ok: true, value: '' });
  // Backslashes: whatever is accepted must not be stored with a backslash host.
  const r = normalizePublishedUrl('https:\\\\evil.example\\x');
  assert.equal(r.ok, false);
});

test('Published URL: an article that already stores an invalid value can still be saved', () => {
  const legacy = { publishedUrl: 'not a url' };
  assert.equal(isUnchangedPublishedUrl('not a url', legacy), true);
  assert.equal(isUnchangedPublishedUrl(' not a url ', legacy), true);
  // A different invalid value is a change, and is still refused.
  assert.equal(isUnchangedPublishedUrl('javascript:alert(1)', legacy), false);
  assert.equal(isUnchangedPublishedUrl('not a url', { publishedUrl: '' }), false);
  assert.equal(isUnchangedPublishedUrl('not a url', null), false);
  assert.equal(isUnchangedPublishedUrl(42, legacy), false);

  // The handler uses it: an unchanged legacy value is dropped from the update
  // (not written, not a 400); anything else that fails the rule is a 400.
  const src = fs.readFileSync(path.join(__dirname, '../src/controllers/contentController.js'), 'utf8');
  const block = src.slice(src.indexOf('normalizePublishedUrl(updates.publishedUrl)'), src.indexOf('updates.publishedUrl = r.value'));
  assert.match(block, /if \(!isUnchangedPublishedUrl\(updates\.publishedUrl, stored\)\) \{\s*return res\.status\(400\)/);
  assert.match(block, /delete updates\.publishedUrl;/);
  assert.match(block, /workspaceId: workspace\._id/, 'the stored value is read inside the caller\'s workspace');
});
