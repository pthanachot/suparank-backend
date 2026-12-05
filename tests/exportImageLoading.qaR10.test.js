/**
 * QA R10: exported images had no loading="lazy", so a long article loaded
 * every image up front. Every image after the first loads lazily; the first
 * (usually the hero) loads at once. All get decoding="async".
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { renderBlocksHtml } = require('../src/services/exportService');

const img = (id, src) => ({ id, type: 'img', text: '', src, alt: id });

describe('exported <img> loading attributes', () => {
  test('the first image is eager, the rest are lazy, all decode async', () => {
    const html = renderBlocksHtml([
      img('hero', 'https://cdn.test/a.png'),
      { id: 'p', type: 'p', text: 'Body' },
      img('second', 'https://cdn.test/b.png'),
      img('third', 'https://cdn.test/c.png'),
    ]);
    const tags = html.match(/<img\b[^>]*>/g);
    assert.equal(tags.length, 3);
    assert.ok(!tags[0].includes('loading='), tags[0]);
    assert.ok(tags[1].includes(' loading="lazy"'), tags[1]);
    assert.ok(tags[2].includes(' loading="lazy"'), tags[2]);
    for (const t of tags) assert.ok(t.includes(' decoding="async"'), t);
  });

  test('an image block with no src does not use up the eager slot', () => {
    const html = renderBlocksHtml([img('empty', ''), img('real', 'https://cdn.test/a.png')]);
    const tags = html.match(/<img\b[^>]*>/g);
    assert.equal(tags.length, 1);
    assert.ok(!tags[0].includes('loading='), tags[0]);
  });

  test('size attributes are kept beside the new ones', () => {
    const html = renderBlocksHtml([{ ...img('a', 'https://cdn.test/a.png'), intrinsicWidth: 1024, intrinsicHeight: 1024 }]);
    // QA R11: a hero image also gets fetchpriority="high".
    assert.match(html, /<img src="https:\/\/cdn\.test\/a\.png" alt="a" width="1024" height="1024" fetchpriority="high" decoding="async">/);
  });
});
