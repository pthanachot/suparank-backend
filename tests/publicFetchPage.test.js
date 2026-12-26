/**
 * publicFetch/parsePage: what one HTML page says, with the edge cases the free
 * tools depend on, plus the worker that reads pages off the main thread.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parsePage, parseRobotsHeader, parseLinkHeader, noindexOf, decodeHtml, countWords, MAX } = require('../src/services/publicFetch/parsePage');
const pool = require('../src/services/publicFetch/parserPool');
const publicFetch = require('../src/services/publicFetch');
const { createPublicWeb } = require('./helpers/publicWeb');

const ALL = ['headings', 'links', 'text', 'jsonld', 'images'];
const parse = (html, o = {}) => parsePage({
  bytes: Buffer.isBuffer(html) ? html : Buffer.from(html), contentType: 'text/html; charset=utf-8', finalUrl: 'https://site.test/dir/page', want: ALL, ...o,
});
const page = (head, body = '') => parse(`<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`);

describe('titles and descriptions', () => {
  it('keeps every page title in order, and no SVG title', () => {
    const f = page('<title> One\n  two </title><title>Second</title>', '<svg><title>Icon</title></svg><h1>x</h1>');
    assert.deepEqual(f.titles, ['One two', 'Second']);
    assert.deepEqual(page('', '<svg><title>Icon</title></svg>').titles, []);
    assert.deepEqual(page('<title></title>').titles, [''], 'an empty tag is not a missing one');
  });
  it('reads names in any case, entities, and an empty description', () => {
    assert.deepEqual(page('<META NAME="Description" CONTENT="Tea &amp; caf&eacute;"><meta name="description" content="">').descriptions, ['Tea & caf\u00e9', '']);
    assert.deepEqual(page('<meta property="og:description" content="x">').descriptions, []);
  });
  it('ignores what sits in a template or in noscript', () => {
    const f = page('<title>T</title>', '<template><h1>no</h1><title>no</title></template><noscript><h1>no</h1><img src="/p.gif"></noscript><h1>yes</h1>');
    assert.deepEqual([f.h1, f.titles, f.imageCount], [['yes'], ['T'], 0]);
  });
  it('keeps the content of declarative shadow DOM, also one inside another', () => {
    const f = page('', '<my-page><template shadowrootmode="open"><main><h1>Real</h1><my-box><template shadowrootmode="CLOSED"><p>inner text</p></template></my-box></main></template></my-page><template shadowrootmode="x"><h1>no</h1></template><template><h1>no</h1></template>');
    assert.deepEqual([f.h1, f.text], [['Real'], 'Real\ninner text']);
  });
});

describe('robots directives', () => {
  it('lists each robots meta tag with its bot', () => {
    const f = page('<meta name="ROBOTS" content="noindex, follow"><meta name="googlebot" content="nosnippet"><meta name="author" content="A"><meta name="bingbot" content="none">');
    assert.deepEqual(f.metaRobots, [{ name: 'robots', content: 'noindex, follow' }, { name: 'googlebot', content: 'nosnippet' }, { name: 'bingbot', content: 'none' }]);
  });
  it('X-Robots-Tag: a bot name counts for its own line, directives with a value are no bot', () => {
    assert.deepEqual(parseRobotsHeader(['googlebot: noindex, nofollow', 'max-snippet: 50, unavailable_after: 25 Jun 2030 15:00:00 PST']), [
      { agent: 'googlebot', directive: 'noindex' }, { agent: 'googlebot', directive: 'nofollow' },
      { agent: '', directive: 'max-snippet: 50' }, { agent: '', directive: 'unavailable_after: 25 jun 2030 15:00:00 pst' },
    ]);
  });
  it('noindex for Google: meta first, then header, and never from another bot\'s rule', () => {
    const meta = (name, content) => ({ metaRobots: [{ name, content }] });
    assert.equal(noindexOf(meta('robots', 'NOINDEX')), 'meta');
    assert.equal(noindexOf(meta('robots', 'none')), 'meta');
    assert.equal(noindexOf(meta('googlebot', 'noindex')), 'meta');
    assert.equal(noindexOf(meta('bingbot', 'noindex')), null);
    assert.equal(noindexOf(meta('robots', 'max-image-preview:none, nosnippet')), null);
    assert.equal(noindexOf({ robotsHeader: 'noindex' }), 'header');
    assert.equal(noindexOf({ robotsHeader: ['otherbot: noindex', 'googlebot: nofollow'] }), null);
    assert.equal(noindexOf({ robotsHeader: ['otherbot: noindex, nofollow', 'none'] }), 'header');
    assert.equal(noindexOf({ ...meta('robots', 'noindex'), robotsHeader: 'noindex' }), 'meta');
  });
  it('an unavailable_after date that has passed is a noindex, also one with a comma in it', () => {
    const header = (robotsHeader) => noindexOf({ robotsHeader });
    assert.deepEqual(parseRobotsHeader('unavailable_after: Fri, 25 Jun 2010 15:00:00 GMT, nofollow').map((r) => r.directive), ['unavailable_after: fri, 25 jun 2010 15:00:00 gmt', 'nofollow']);
    for (const past of ['25 Jun 2010 15:00:00 PST', 'Fri, 25 Jun 2010 15:00:00 GMT', '2020-01-01', 'Friday, 25-Jun-10 15:00:00 UTC']) assert.equal(header(`unavailable_after: ${past}`), 'header', past);
    for (const open of ['25 Jun 2090 15:00:00 PST', 'Fri, 25 Jun 2090 15:00:00 GMT', 'someday soon', '']) assert.equal(header(`unavailable_after: ${open}`), null, open);
    assert.equal(noindexOf({ metaRobots: [{ name: 'robots', content: 'unavailable_after: 2020-01-01' }] }), 'meta');
    assert.equal(header('otherbot: unavailable_after: 2020-01-01'), null);
  });
});

describe('canonicals, hreflang and the base tag', () => {
  it('resolves relative ones, keeps the raw text, and says which are in the body', () => {
    const f = page('<link rel="canonical" href="/a?x=1#part"><link rel="CANONICAL alternate" href="../b"><link rel="canonical" href="">', '<link rel="canonical" href="https://site.test/c">');
    assert.deepEqual(f.canonicals, [
      { href: 'https://site.test/a?x=1#part', raw: '/a?x=1#part', from: 'html', inHead: true },
      { href: 'https://site.test/b', raw: '../b', from: 'html', inHead: true },
      { href: '', raw: '', from: 'html', inHead: true },
      { href: 'https://site.test/c', raw: 'https://site.test/c', from: 'html', inHead: false },
    ]);
  });
  it('a stray tag ends the head, as in a browser, so the canonical after it is in the body', () => {
    assert.equal(page('<div>oops</div><link rel="canonical" href="/a">').canonicals[0].inHead, false);
  });
  it('base href moves canonicals, links and images', () => {
    const f = page('<base href="/other/"><link rel="canonical" href="a">', '<a href="b">B</a><img src="c.png" alt="">');
    assert.deepEqual([f.canonicals[0].href, f.links[0].href, f.images[0].src], ['https://site.test/other/a', 'https://site.test/other/b', 'https://site.test/other/c.png']);
    assert.equal(page('<base href="javascript:x"><link rel="canonical" href="a">').canonicals[0].href, 'https://site.test/dir/a');
  });
  it('reads both from the Link header, also for a file that is no page', () => {
    const linkHeader = '<https://site.test/x>; rel="canonical", </de>; rel="alternate"; hreflang="de", <https://site.test/a,b>; rel=alternate; hreflang=x-default, </s.css>; rel=preload';
    const f = parse('%PDF-1.7', { contentType: 'application/pdf', linkHeader });
    assert.equal(f.isHtml, false);
    assert.deepEqual(f.canonicals, [{ href: 'https://site.test/x', raw: 'https://site.test/x', from: 'header', inHead: true }]);
    assert.deepEqual(f.hreflang, [{ lang: 'de', href: 'https://site.test/de', from: 'header', inHead: true }, { lang: 'x-default', href: 'https://site.test/a,b', from: 'header', inHead: true }]);
    assert.deepEqual([f.text, f.links, f.titles], ['', [], []]);
  });
  it('a Link header with a comma in quotes or an open bracket stays in order', () => {
    assert.deepEqual(parseLinkHeader('<a>; title="x, <b>"; rel="canonical", <c>; rel=next').map((l) => [l.target, l.params.rel]), [['a', 'canonical'], ['c', 'next']]);
    assert.deepEqual(parseLinkHeader('<unclosed; rel=canonical'), []);
  });
  it('hreflang keeps codes as typed', () => {
    assert.deepEqual(page('<link rel="alternate" hreflang="en-UK" href="/uk"><link rel="alternate" hreflang="de" href=""><link rel="alternate" type="application/rss+xml" href="/feed">').hreflang, [
      { lang: 'en-UK', href: 'https://site.test/uk', from: 'html', inHead: true }, { lang: 'de', href: '', from: 'html', inHead: true },
    ]);
  });
  it('says when an hreflang tag stands in the body, where Google ignores it', () => {
    const f = page('<link rel="alternate" hreflang="en" href="/en"><div>oops</div><link rel="alternate" hreflang="de" href="/de">');
    assert.deepEqual(f.hreflang.map((h) => [h.lang, h.inHead]), [['en', true], ['de', false]]);
  });
});

describe('headings and text', () => {
  it('marks hidden headings and reads an image heading by its alt text', () => {
    const f = page('', '<h1 style="color:red; display : none">A</h1><h2 hidden>B</h2><div aria-hidden="true"><h3>C</h3></div><div style="visibility:hidden"><p><h4>D</h4></p></div><h1><img src="l.png" alt="Logo text"></h1><h5>  </h5>');
    assert.deepEqual(f.headings, [
      { level: 1, text: 'A', hidden: true }, { level: 2, text: 'B', hidden: true }, { level: 3, text: 'C', hidden: true }, { level: 4, text: 'D', hidden: true },
      { level: 1, text: 'Logo text' }, { level: 5, text: '' },
    ]);
    assert.deepEqual([f.h1Count, f.h1], [2, ['A', 'Logo text']]);
  });
  it('keeps blocks apart and inline parts together', () => {
    const f = page('', '<main><h1>Head</h1><p>One <b>bold</b>er word.<br>Next</p><ul><li>a1</li><li>b2</li></ul><table><tr><td>c3</td><td>d4</td></tr></table><div>e5<div>f6</div>g7</div></main>');
    assert.equal(f.text, 'Head\nOne bolder word.\nNext\na1\nb2\nc3 d4\ne5\nf6\ng7');
  });
  it('leaves menus, the page header, the footer, side columns and hidden parts out, and keeps an article\'s own header', () => {
    const words = 'word '.repeat(40);
    const f = page('', `<header>Top bar</header><nav>Menu</nav><div role="navigation">Role menu</div><article><header><h1>Title</h1></header><p>${words}</p><aside>Side</aside><p hidden>Secret</p><script>var a = 1</script><style>p{}</style></article><footer>Foot</footer>`);
    assert.equal(f.text, `Title\n${words.trim()}`);
    assert.equal(f.wordCount, 41);
  });
  it('counts the words of scripts without spaces, so a short main part is not taken for an empty one', () => {
    const cases = {
      ja: ['水出しコーヒーの作り方を詳しく説明します。', 60, 120],
      zh: ['我们的咖啡豆每天都是新鲜烘焙的。', 45, 120],
      th: ['กาแฟสกัดเย็นเป็นเครื่องดื่มที่ทำง่ายและอร่อยมาก ', 60, 150],
    };
    const scripts = '<script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script>';
    for (const [lang, [sentence, min, max]] of Object.entries(cases)) {
      const f = page(scripts, `<main><p>${sentence.repeat(8)}</p></main><footer>${`${sentence}FOOT `.repeat(30)}</footer>`);
      assert.ok(f.wordCount >= min && f.wordCount <= max, `${lang}: ${f.wordCount}`);
      assert.doesNotMatch(f.text, /FOOT/, lang);
      assert.equal(page(scripts, `<p>${sentence.repeat(8)}</p>`).needsJavascript, false, lang);
    }
    assert.deepEqual(['SEO対策2026年', '한국어 단어 세 개', 'plain English text'].map(countWords), [4, 4, 3]);
  });
  it('a number with separators, a soft hyphen and a Persian joiner do not split a word', () => {
    assert.deepEqual(['3,000 people paid 1,500.50 dollars', 'one,two', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'].map(countWords), [5, 2, 1]);
    const f = page('<title>Donau&shy;dampf&shy;schiff</title>', '<h1>Donau&shy;dampf&shy;schiff</h1>');
    assert.deepEqual([f.titles[0], f.h1[0], f.text, f.wordCount], ['Donaudampfschiff', 'Donaudampfschiff', 'Donaudampfschiff', 1]);
  });
  it('falls back to the whole body when the main part is nearly empty', () => {
    const f = page('', `<main><p>Loading</p></main><div>${'real text '.repeat(30)}</div>`);
    assert.equal(f.wordCount, 61);
  });
  it('a page nested very deep does not break it', () => {
    const f = page('', `${'<div>'.repeat(3000)}deep${'</div>'.repeat(3000)}`);
    assert.match(f.text, /deep/);
  });
});

describe('links and images', () => {
  it('absolute, without the hash, with area, rel and anchor text', () => {
    const f = page('', `<header><a href="/">Home</a><nav><a href="/m">Menu</a></nav></header>
      <main><a href="https://www.site.test/x#y" rel="NoFollow UGC">Same site</a><a href="//other.test/z"><img src="i.png" alt="Pic"></a><a href="https://blog.site.test/">Sub</a>
      <a href="#top">jump</a><a href="mailto:a@b.c">mail</a><a href="tel:1">tel</a><a href="javascript:void(0)">js</a><a href="http://%zz">broken</a><a name="x">none</a>
      <article><footer><a href="/tag">Tag</a></footer></article></main><aside><a href="/s">Side</a></aside><footer><a href="/f">Foot</a></footer>`);
    assert.deepEqual(f.links.map((l) => [l.href, l.text, l.rel, l.internal, l.area]), [
      ['https://site.test/', 'Home', '', true, 'header'], ['https://site.test/m', 'Menu', '', true, 'nav'],
      ['https://www.site.test/x', 'Same site', 'nofollow ugc', true, 'main'], ['https://other.test/z', 'Pic', '', false, 'main'], ['https://blog.site.test/', 'Sub', '', false, 'main'],
      ['https://site.test/tag', 'Tag', '', true, 'main'], ['https://site.test/s', 'Side', '', true, 'aside'], ['https://site.test/f', 'Foot', '', true, 'footer'],
    ]);
    assert.deepEqual(f.linkCount, { internal: 6, external: 2, nofollow: 1 });
  });
  it('an icon link or heading takes its name from the label inside', () => {
    const f = page('', `<h1><a aria-label="Acme" href="/1"><svg></svg></a></h1><a href="/2"><svg aria-label="B"></svg></a><a href="/3"><svg><title>C</title></svg></a>
      <a href="/4" aria-label="D"><img alt=""><img alt=""></a><a href="/5"><svg aria-hidden="true"><title>no</title></svg></a><a href="/6">Text<svg aria-label="no"></svg></a>`);
    assert.deepEqual([f.h1, f.links.map((l) => l.text)], [['Acme'], ['Acme', 'B', 'C', 'D', '', 'Text']]);
  });
  it('missing alt is null, an empty alt is fine, a lazy image shows its real address', () => {
    const f = page('', '<img src="/a.png"><img src="/b.png" alt="" width="10" height="20"><img src="data:image/gif;base64,AAAA" data-src="/c.png" alt="C"><img src="data:image/gif;base64,AAAA" alt="D">');
    assert.deepEqual(f.images, [
      { src: 'https://site.test/a.png', alt: null, width: null, height: null }, { src: 'https://site.test/b.png', alt: '', width: '10', height: '20' },
      { src: 'https://site.test/c.png', alt: 'C', width: null, height: null }, { src: 'data:', alt: 'D', width: null, height: null },
    ]);
    assert.deepEqual([f.imageCount, f.imagesMissingAlt], [4, 1]);
  });
});

describe('structured data and byline', () => {
  const ld = (x) => `<script type="application/ld+json">${typeof x === 'string' ? x : JSON.stringify(x)}</script>`;
  it('reads arrays, @graph, nested types and type lists, and counts broken blocks', () => {
    const f = page(ld([{ '@type': 'Event' }, { '@type': ['Place', 'Cafe'] }]) + ld({ '@graph': [{ '@type': 'http://schema.org/Organization' }, { '@type': 'Product', offers: { '@type': 'Offer' } }] }) + ld('{ "@type": "Oops", }') + ld('') + '<script type="text/javascript">{</script>',
      '<div itemscope itemtype="https://schema.org/Recipe"></div>');
    assert.deepEqual(f.schemaTypes, ['Event', 'Place', 'Cafe', 'Organization', 'Product', 'Offer', 'Recipe']);
    assert.deepEqual([f.jsonLdErrors, f.jsonld.length], [2, 2]);
  });
  it('reads RDFa types of schema.org, and of no other vocabulary', () => {
    const f = page('', '<div vocab="https://schema.org/" typeof="Product foaf:Thing"><span typeof="Offer"></span></div><p typeof="schema:Person"></p><p typeof="http://schema.org/Event"></p><p typeof="sioc:Item"></p><p typeof="Loose"></p><div vocab="http://xmlns.com/foaf/0.1/" typeof="Agent"></div>');
    assert.deepEqual(f.schemaTypes, ['Product', 'Offer', 'Person', 'Event']);
  });
  it('accepts blocks wrapped in comments or CDATA', () => {
    const f = page(ld('<!-- {"@type":"A"} -->') + ld('//<![CDATA[\n{"@type":"B"}\n//]]>') + ld('/*<![CDATA[*/{"@type":"C"}/*]]>*/'));
    assert.deepEqual([f.schemaTypes, f.jsonLdErrors], [['A', 'B', 'C'], 0]);
  });
  it('byline: JSON-LD first (also by @id), then meta tags, then marked up text', () => {
    const g = ld({ '@graph': [{ '@type': 'WebPage', datePublished: '2020-01-01' }, { '@type': 'BlogPosting', author: { '@id': '#me' }, datePublished: '2025-03-04', dateModified: '2025-04-05' }, { '@type': 'Person', '@id': '#me', name: 'Maya L' }] });
    assert.deepEqual(page(g).byline, { author: 'Maya L', published: '2025-03-04', modified: '2025-04-05' });
    assert.deepEqual(page('<meta name="author" content="Kim"><meta property="article:published_time" content="2024-01-02"><meta property="article:author" content="https://facebook.com/kim">').byline, { author: 'Kim', published: '2024-01-02', modified: null });
    assert.deepEqual(page('', '<article><a rel="author" href="/kim">Kim P</a><time datetime="2023-05-06">May</time></article>').byline, { author: 'Kim P', published: '2023-05-06', modified: null });
    assert.deepEqual(page('', '<p>By nobody</p>').byline, { author: null, published: null, modified: null });
  });
  it('social tags, language and viewport', () => {
    const f = page('<meta property="og:title" content="A"><meta property="og:title" content="B"><meta name="twitter:card" content="summary"><meta name="viewport" content="width=device-width">');
    assert.deepEqual([f.og, f.lang, f.viewport], [{ 'og:title': 'A', 'twitter:card': 'summary' }, 'en', 'width=device-width']);
  });
});

describe('encodings', () => {
  const latin = Buffer.from('<html><head><meta charset="windows-1252"><title>Caf\u00e9</title></head></html>', 'latin1');
  it('header, meta tag, byte order mark, and a guess', () => {
    assert.deepEqual(parse(latin, { contentType: 'text/html' }).titles, ['Caf\u00e9']);
    assert.deepEqual(parse(Buffer.from('<title>\u0416</title>', 'utf8'), { contentType: 'text/html' }).titles, ['\u0416']);
    assert.equal(decodeHtml(Buffer.from([0xe9, 0x21]), 'text/html'), '\u00e9!', 'not UTF-8 and nothing declared');
    assert.equal(decodeHtml(Buffer.from([0xc6]), 'text/html; charset="windows-1251"'), '\u0416');
    assert.equal(decodeHtml(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<p>\u00e9', 'utf16le')]), 'text/html; charset=utf-8'), '<p>\u00e9');
    assert.equal(decodeHtml(Buffer.from('\u00e9'), 'text/html; charset=no-such-thing'), '\u00e9');
    assert.equal(decodeHtml(Buffer.from('a\u00e9').subarray(0, 2), 'text/html'), 'a', 'cut inside a character is still UTF-8');
  });
  it('takes the charset only from a real declaration, wherever the head has it', () => {
    const utf8 = (html) => decodeHtml(Buffer.from(html), 'text/html');
    const cp1251 = (html) => decodeHtml(Buffer.concat([Buffer.from(html), Buffer.from([0xcf, 0xf0])]), 'text/html').slice(-2);
    assert.match(utf8('<!-- <meta charset="windows-1251"> --><meta charset="utf-8"><title>\u041f\u0440</title>'), /\u041f\u0440/);
    assert.match(utf8('<meta name="description" content="Why charset=iso-8859-1 breaks"><meta charset=utf-8><title>Caf\u00e9</title>'), /Caf\u00e9/);
    assert.match(utf8('<script>var a = \'<meta charset="windows-1251">\'</script><meta charset="utf-8"/><title>\u041f\u0440</title>'), /\u041f\u0440/);
    assert.equal(cp1251(`<script>${'x();'.repeat(5000)}</script><meta charset="windows-1251"><title>`), '\u041f\u0440', 'after 20,000 bytes of script');
    assert.equal(cp1251('<META content="text/html; charset=windows-1251" http-equiv=Content-Type>'), '\u041f\u0440');
    assert.equal(cp1251('<meta http-equiv=Content-Type content=text/html;charset=windows-1251>'), '\u041f\u0440');
    assert.equal(cp1251('<meta charset=windows-1251/>'), '\u041f\u0440');
    assert.equal(cp1251('<?xml version="1.0" encoding="windows-1251"?><html>'), '\u041f\u0440');
    const t = Date.now();
    for (const bad of ['<!--', '<meta ', '<meta "', '<script', '<meta a=\'"']) decodeHtml(Buffer.from(bad.repeat(20_000)), 'text/html');
    assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
  });
  it('what counts as a page', () => {
    assert.equal(parse('<!doctype html><title>x</title>', { contentType: '' }).isHtml, true);
    assert.equal(parse('{"a":1}', { contentType: '' }).isHtml, false);
    assert.equal(parse('<html></html>', { contentType: 'application/json' }).isHtml, false);
    assert.equal(parse('', { contentType: 'text/html' }).isHtml, true);
  });
});

describe('pages that need JavaScript', () => {
  const app = '<script src="/a.js"></script>';
  it('an empty app root, a noscript plea or a big script with no text', () => {
    assert.equal(page(app, '<div id="root"></div>').needsJavascript, true);
    assert.equal(page(app, '<noscript>You need to enable JavaScript to run this app.</noscript><div></div>').needsJavascript, true);
    assert.equal(page('', `<p>Hi</p><script>${'x();'.repeat(4000)}</script>`).needsJavascript, true);
  });
  it('not a page with text, a short page without scripts, a redirect page or an empty one', () => {
    assert.equal(page(app, `<div id="root">${'server text '.repeat(20)}</div>`).needsJavascript, false);
    assert.equal(page('', '<p>Short page.</p>').needsJavascript, false);
    assert.equal(page('<meta http-equiv="refresh" content="0;url=/x">' + app, '<div id="root"></div>').needsJavascript, false);
    assert.equal(parse('').needsJavascript, false);
    assert.equal(page('', '<p>Short page.</p><script src="/analytics.js"></script>').needsJavascript, false);
  });
});

describe('sizes', () => {
  it('heavy parts are capped and only sent when asked for', () => {
    const f = page('', `<main>${'<p>some words here</p>'.repeat(6000)}${'<a href="/x">x</a>'.repeat(3500)}</main>`);
    assert.deepEqual([f.text.length, f.links.length, f.linkCount.internal, f.wordCount > 18000], [MAX.TEXT, MAX.LINKS, 3500, true]);
    const bare = parse('<title>x</title><h1>y</h1>', { want: [] });
    for (const k of ALL) assert.ok(!(k in bare), k);
  });
});

describe('the reading worker', () => {
  it('gives the same facts as the parser', async () => {
    const input = { bytes: Buffer.from('<title>Hi</title><h1>A</h1>'), contentType: 'text/html', finalUrl: 'https://site.test/', want: ['headings'] };
    assert.deepEqual(await pool.parseInWorker(input), parsePage(input));
  });
  it('stops a page that takes too long, and goes on with the next one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfw-'));
    const file = path.join(dir, 'w.js');
    fs.writeFileSync(file, `const { parentPort } = require('worker_threads');
      parentPort.on('message', ({ id, job }) => { const s = Buffer.from(job.bytes).toString(); if (s === 'loop') for (;;) {} if (s === 'crash') process.exit(1); parentPort.postMessage({ id, facts: s === 'throw' ? null : { ok: s } }); });`);
    pool._drop();
    pool._setOptions({ file, timeoutMs: 300 });
    try {
      const run = (s) => pool.parseInWorker({ bytes: Buffer.from(s) }).then((f) => f.ok, (e) => e.code);
      assert.deepEqual(await Promise.all(['loop', 'loop', 'a', 'crash', 'throw', 'b'].map(run)), ['TOO_LARGE', 'TOO_LARGE', 'a', 'TOO_LARGE', 'TOO_LARGE', 'b']);
    } finally {
      pool._drop();
      pool._setOptions({ file: path.join(__dirname, '../src/services/publicFetch/parseWorker.js'), timeoutMs: pool.PARSE_TIMEOUT_MS });
      fs.rmSync(dir, { recursive: true });
    }
  });
});

describe('readPages and readStatuses', () => {
  const web = createPublicWeb();
  before(() => web.start());
  after(() => web.stop());
  beforeEach(() => web.reset());

  it('every answer has every field, failed or not, in the order asked', async () => {
    web.page('site.test', '/ok', { headers: { 'x-robots-tag': 'noindex', server: 'x', 'set-cookie': 'secret=1' }, body: '<title>Hi</title>' });
    web.page('site.test', '/doc.pdf', { headers: { 'content-type': 'application/pdf', link: '<https://site.test/ok>; rel="canonical"' }, body: '%PDF' });
    const { results, unused } = await publicFetch.readPages(['http://nowhere.test/', 'http://site.test/ok', 'junk', 'http://site.test/doc.pdf', 'http://site.test/gone'], { want: ['text'] });
    assert.deepEqual(results.map((r) => [r.status, r.error && r.error.code]), [[0, 'DNS'], [200, null], [0, 'BAD_URL'], [200, 'NOT_HTML'], [404, null]]);
    for (const r of results) assert.deepEqual(Object.keys(r).sort(), Object.keys(results[1]).sort());
    assert.deepEqual(results[1].headers, { 'x-robots-tag': 'noindex', 'content-type': 'text/html; charset=utf-8', server: 'x' }, 'no cookies');
    assert.equal(results[3].canonicals[0].href, 'https://site.test/ok');
    assert.ok(!('isHtml' in results[1]));
    assert.equal(unused, 0);
  });

  it('blocked: a challenge, or a plain refusal, but not an ordinary error', async () => {
    web.page('site.test', '/cf', { status: 503, headers: { 'cf-mitigated': 'challenge' }, body: '<title>Just a moment...</title><meta name="robots" content="noindex">' });
    web.page('site.test', '/403', { status: 403, body: 'Forbidden' }).page('site.test', '/503', { status: 503, body: 'Down' });
    const { results } = await publicFetch.readStatuses(['/cf', '/403', '/503'].map((p) => `http://site.test${p}`));
    assert.deepEqual(results.map((r) => r.blocked), [true, true, false]);
    assert.deepEqual([results[0].noindex, results[0].noindexFrom], [false, null], 'the challenge\'s own noindex is not the page\'s');
  });

  it('status: noindex, canonical, and a file is a fine answer', async () => {
    web.page('site.test', '/m', { body: '<meta name="robots" content="noindex"><link rel="canonical" href="/x">' });
    web.page('site.test', '/h', (req, res) => { res.writeHead(200, [['content-type', 'text/html'], ['x-robots-tag', 'otherbot: noindex'], ['x-robots-tag', 'googlebot: noindex']].flat()); res.end('<link rel="canonical" href="">'); });
    web.page('site.test', '/other', (req, res) => { res.writeHead(200, [['content-type', 'text/html'], ['x-robots-tag', 'otherbot: noindex'], ['x-robots-tag', 'nofollow']].flat()); res.end('x'); });
    web.page('site.test', '/p.pdf', { headers: { 'content-type': 'application/pdf', 'x-robots-tag': 'noindex' }, body: '%PDF' });
    const { results } = await publicFetch.readStatuses(['/m', '/h', '/other', '/p.pdf'].map((p) => `http://site.test${p}`));
    assert.deepEqual(results.map((r) => [r.noindexFrom, r.canonical, r.error]), [['meta', 'http://site.test/x', null], ['header', null, null], [null, null, null], ['header', null, null]]);
    assert.deepEqual(Object.keys(results[0]).sort(), ['blocked', 'canonical', 'error', 'finalUrl', 'hops', 'ms', 'noindex', 'noindexFrom', 'status', 'url']);
  });

  it('keeps X-Robots-Tag lines apart, so noindex for all is not read as another bot\'s rule', async () => {
    web.page('site.test', '/x', (req, res) => { res.writeHead(200, [['content-type', 'text/html'], ['x-robots-tag', 'otherbot: nofollow'], ['x-robots-tag', 'noindex']].flat()); res.end('x'); });
    const shown = (await publicFetch.readPages(['http://site.test/x'])).results[0].headers['x-robots-tag'];
    assert.equal(shown, 'otherbot: nofollow\nnoindex');
    assert.equal(noindexOf({ robotsHeader: shown.split('\n') }), 'header');
    assert.equal((await publicFetch.readStatuses(['http://site.test/x'])).results[0].noindexFrom, 'header');
  });

  it('reads a Link header with raw UTF-8 letters in it', async () => {
    const raw = Buffer.from('<http://site.test/caf\u00e9>; rel="canonical", <http://site.test/caf\u00e9/de>; rel="alternate"; hreflang="de"').toString('latin1');
    for (const [p, type] of [['/caf%C3%A9', 'text/html'], ['/doc.pdf', 'application/pdf']]) web.page('site.test', p, { headers: { 'content-type': type, link: raw }, body: 'x' });
    const { results } = await publicFetch.readPages(['http://site.test/caf\u00e9', 'http://site.test/doc.pdf']);
    for (const r of results) {
      assert.deepEqual([r.canonicals[0].href, r.hreflang[0].href], ['http://site.test/caf%C3%A9', 'http://site.test/caf%C3%A9/de']);
      assert.match(r.headers.link, /^<http:\/\/site\.test\/caf\u00e9>/);
    }
    assert.equal((await publicFetch.readStatuses(['http://site.test/caf\u00e9'])).results[0].canonical, results[0].finalUrl);
  });

  it('the call ends at its deadline: finished pages stay, the rest is TIMEOUT, and unstarted ones are counted', async () => {
    web.page('site.test', '/ok', { body: '<title>Hi</title>' });
    for (const i of [1, 2, 3, 4, 5]) web.page('slow.test', `/${i}`, () => {});
    const t = Date.now();
    const { results, unused } = await publicFetch.readPages(['http://site.test/ok', ...[1, 2, 3, 4, 5].map((i) => `http://slow.test/${i}`)], { deadlineMs: 300 });
    assert.ok(Date.now() - t < 2000);
    assert.deepEqual(results.map((r) => r.error && r.error.code), [null, 'TIMEOUT', 'TIMEOUT', 'TIMEOUT', 'TIMEOUT', 'TIMEOUT']);
    assert.equal(unused, 2);
  });
});
