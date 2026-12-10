/**
 * Newsletter renderer (services/newsletter/render.js): Markdown subset,
 * escaping/XSS, URL policy, personalization, the email shell, tracking
 * rewrite and the pre-send warnings. Pure module: no DB, no SMTP.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const render = require(path.join(__dirname, '../../src/services/newsletter/render.js'));
const { renderMarkdown, personalize, renderEmail, sampleSubscriber, checkContent } = render;

const md = (s, o) => renderMarkdown(s, o);
const settings = (o = {}) => ({
  name: 'The SupaRank Newsletter',
  postalAddress: '1 Main St\nSpringfield, USA',
  accentColor: '#2B5BE8',
  ...o,
});

/**
 * Structural XSS check: every real tag in the output is on the allow-list and
 * consists only of well-formed, double-quoted, allow-listed attributes. Text
 * that merely LOOKS like markup (escaped &lt;script&gt;) is fine.
 */
const ALLOWED_TAGS = new Set(['p', 'br', 'strong', 'em', 'code', 'a', 'img', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'hr', 'table', 'tr', 'td']);
const ALLOWED_ATTRS = new Set(['href', 'src', 'alt', 'style', 'target', 'role', 'align', 'cellpadding', 'cellspacing', 'border', 'bgcolor', 'start', 'width']);
const assertOnlySafeTags = (html) => {
  for (const m of html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g)) {
    const [, tag, rest] = m;
    assert.ok(ALLOWED_TAGS.has(tag.toLowerCase()), `unexpected tag <${tag}> in ${html}`);
    const attrs = rest.replace(/\s*\/$/, '');
    const stripped = attrs.replace(/\s+([a-z-]+)="([^"]*)"/g, (_w, name, value) => {
      assert.ok(ALLOWED_ATTRS.has(name), `unexpected attribute ${name} on <${tag}>`);
      if (name === 'href' || name === 'src') assert.match(value, /^(https?:\/\/|mailto:)/i, `unsafe ${name}: ${value}`);
      if (name === 'width') assert.match(value, /^\d+$/, `width must be a number: ${value}`);
      return '';
    });
    assert.equal(stripped.trim(), '', `malformed attributes on <${tag}>: ${attrs}`);
  }
  assert.doesNotMatch(html, /<!--/);
};

describe('renderMarkdown: blocks', () => {
  it('headings 1-3, deeper levels stay text', () => {
    assert.match(md('# One'), /^<h1 style="[^"]*">One<\/h1>$/);
    assert.match(md('## Two'), /<h2 [^>]*>Two<\/h2>/);
    assert.match(md('### Three ###'), /<h3 [^>]*>Three<\/h3>/);
    assert.match(md('#### Four'), /<p [^>]*>#### Four<\/p>/);
    assert.match(md('#hashtag'), /<p [^>]*>#hashtag<\/p>/);
  });

  it('paragraphs split on blank lines; single newlines become <br>', () => {
    const out = md('a\nb\n\nc');
    assert.equal((out.match(/<p /g) || []).length, 2);
    assert.match(out, />a<br>b<\/p>/);
    assert.match(out, />c<\/p>/);
  });

  it('CRLF input renders like LF', () => {
    assert.equal(md('a\r\nb\r\n\r\nc'), md('a\nb\n\nc'));
  });

  it('unordered and ordered lists, loose lists, start attribute', () => {
    const ul = md('- one\n* two');
    assert.match(ul, /^<ul [^>]*><li [^>]*>one<\/li><li [^>]*>two<\/li><\/ul>$/);
    const ol = md('1. a\n\n2. b');
    assert.equal((ol.match(/<ol/g) || []).length, 1, 'blank line between items keeps one list');
    assert.equal((ol.match(/<li/g) || []).length, 2);
    assert.match(md('3. c\n4. d'), /<ol start="3"/);
    assert.match(md('- a\n  continued'), /<li [^>]*>a<br>continued<\/li>/);
  });

  it('a non-1 number inside a paragraph does not start a list', () => {
    const out = md('Best year:\n2024. What a year');
    assert.doesNotMatch(out, /<ol/);
    assert.match(out, /Best year:<br>2024\. What a year/);
  });

  it('blockquote with nested blocks', () => {
    const out = md('> **quoted**\n> - item');
    assert.match(out, /^<blockquote [^>]*><p [^>]*><strong>quoted<\/strong><\/p>\n<ul/);
  });

  it('deep quote nesting is capped (no runaway recursion)', () => {
    const out = md('>>>>>>>>>> deep');
    assert.ok((out.match(/<blockquote/g) || []).length <= 4);
    assert.match(out, /deep/);
  });

  it('dividers', () => {
    for (const d of ['---', '***', '___', '- - -']) assert.match(md(d), /^<hr style="[^"]*" \/>$/);
  });

  it('block image with escaped alt, fluid up to the content width', () => {
    const out = md('![A "quoted" <alt>](https://img.example.com/a.png?x=1&y=2)');
    // width="536" is for Outlook (it ignores max-width); everywhere else the
    // style keeps the image fluid and never wider than the content column.
    assert.match(
      out,
      /^<img src="https:\/\/img\.example\.com\/a\.png\?x=1&amp;y=2" alt="A &quot;quoted&quot; &lt;alt&gt;" width="536" style="[^"]*width:100%;max-width:536px;height:auto[^"]*" \/>$/
    );
  });

  it('inline images keep their natural size (no width attribute)', () => {
    const out = md('Logo ![x](https://img.com/l.png) here');
    assert.match(out, /<img src="https:\/\/img\.com\/l\.png" alt="x" style="[^"]*max-width:100%[^"]*" \/>/);
    assert.doesNotMatch(out, /width="/);
  });

  it('button block: Outlook-safe table cell in the accent color', () => {
    const out = md('[button: Read the post](https://example.com/post)', { accentColor: '#1d39a1' });
    assert.match(out, /<table role="presentation" align="center"/);
    assert.match(out, /<td align="center" bgcolor="#1D39A1"/);
    assert.match(out, /<a href="https:\/\/example\.com\/post"[^>]*>Read the post<\/a>/);
  });

  it('invalid accent colors fall back to the brand blue (no style injection)', () => {
    const out = md('[button: Go](https://x.com)', { accentColor: 'red;background:url(x)' });
    assert.match(out, /bgcolor="#2B5BE8"/);
    assert.doesNotMatch(out, /url\(x\)/);
  });

  it('empty and whitespace-only input -> empty string', () => {
    assert.equal(md(''), '');
    assert.equal(md('   \n\n  '), '');
    assert.equal(md(null), '');
  });
});

describe('renderMarkdown: inline', () => {
  it('bold, italic (both markers), code', () => {
    const out = md('**b** *i* _u_ `c`');
    assert.match(out, /<strong>b<\/strong> <em>i<\/em> <em>u<\/em> <code [^>]*>c<\/code>/);
  });

  it('intraword underscores stay literal', () => {
    assert.match(md('snake_case_name'), />snake_case_name</);
  });

  it('nested emphasis', () => {
    assert.match(md('*a **b** c*'), /<em>a <strong>b<\/strong> c<\/em>/);
    assert.match(md('**bold [link](https://x.com)**'), /<strong>bold <a href="https:\/\/x\.com"[^>]*>link<\/a><\/strong>/);
  });

  it('unclosed delimiters render literally', () => {
    assert.match(md('2 * 3 = 6 and **open'), />2 \* 3 = 6 and \*\*open</);
  });

  it('backslash escapes', () => {
    assert.match(md('\\*not italic\\* \\[x\\](y)'), />\*not italic\* \[x\]\(y\)</);
  });

  it('code spans keep Markdown and HTML literal', () => {
    assert.match(md('`**x** <b>`'), /<code [^>]*>\*\*x\*\* &lt;b&gt;<\/code>/);
  });

  it('links: http(s) and mailto, balanced parens, title ignored', () => {
    assert.match(md('[a](https://en.wikipedia.org/wiki/Foo_(bar))'), /href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"/);
    assert.match(md('[mail](mailto:hi@example.com)'), /href="mailto:hi@example\.com"/);
    assert.match(md('[t](https://x.com "Title")'), /href="https:\/\/x\.com"[^>]*>t<\/a>/);
    assert.match(md('[t](<https://x.com/a b>)'), />t</, 'space in URL -> not a link');
  });

  it('bare URLs are linked, trailing punctuation excluded', () => {
    const out = md('See https://example.com/a, or (https://example.com/b).');
    assert.match(out, /<a href="https:\/\/example\.com\/a"[^>]*>https:\/\/example\.com\/a<\/a>,/);
    assert.match(out, /\(<a href="https:\/\/example\.com\/b"[^>]*>https:\/\/example\.com\/b<\/a>\)\./);
  });

  it('linked image', () => {
    const out = md('[![logo](https://img.com/l.png)](https://site.com)');
    assert.match(out, /<a href="https:\/\/site\.com"[^>]*><img src="https:\/\/img\.com\/l\.png"/);
  });

  it('no nested anchors', () => {
    const out = md('[outer [inner](https://b.com)](https://a.com)');
    assert.equal((out.match(/<a /g) || []).length, 1);
  });
});

describe('renderMarkdown: XSS and URL policy', () => {
  const attacks = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[click](JaVaScRiPt:alert(1))',
    '[click]( javascript:alert(1))',
    '[click](java\tscript:alert(1))',
    '[click](data:text/html;base64,PHNjcmlwdD4=)',
    '[click](vbscript:msgbox(1))',
    '![x](javascript:alert(1))',
    '![x" onerror="alert(1)](https://img.com/a.png)',
    '[x](https://a.com/"onmouseover="alert(1))',
    '[x](https://a.com/\'onmouseover=\'alert(1))',
    '[button: Go](javascript:alert(1))',
    '[button: <b>Go</b>](https://x.com)',
    '**<iframe src=//evil>**',
    '> <svg onload=alert(1)>',
    '- <a href="javascript:alert(1)">x</a>',
    '# <style>body{display:none}</style>',
    '[<script>](https://x.com)',
    'https://x.com/"><script>alert(1)</script>',
    '`</code><script>alert(1)</script>`',
    '[a](https://x.com)<!--',
  ];
  for (const a of attacks) {
    it(`neutralizes: ${a}`, () => {
      const out = md(a);
      assertOnlySafeTags(out);
      assert.doesNotMatch(out, /<script|<iframe|<svg|<style|<!--/i);
    });
  }

  it('quotes inside a URL cannot break out of the attribute', () => {
    const out = md('[x](https://a.com/"onmouseover="alert(1))');
    // Either rejected (rendered as text) or kept fully inside href with &quot;.
    for (const m of out.matchAll(/<a href="([^"]*)"/g)) assert.doesNotMatch(m[1], /"/);
    assert.doesNotMatch(out, /" onmouseover=/);
  });

  it('unsafe links render their label as plain text', () => {
    assert.match(md('[click me](javascript:alert(1))'), /<p [^>]*>click me<\/p>/);
    assert.match(md('![alt text](data:image/png;base64,xx)'), /<p [^>]*>alt text<\/p>/);
  });

  it('images require http(s); mailto images are dropped', () => {
    assert.doesNotMatch(md('![x](mailto:a@b.com)'), /<img/);
  });

  it('relative and protocol-relative URLs are not links', () => {
    assert.doesNotMatch(md('[x](/path)'), /<a /);
    assert.doesNotMatch(md('[x](//evil.com)'), /<a /);
  });
});

describe('personalize', () => {
  const sub = { name: 'Alex Rivera', email: 'alex@example.com' };

  it('replaces name, first_name, email and fallbacks', () => {
    assert.equal(personalize('Hi {{name}}', sub), 'Hi Alex Rivera');
    assert.equal(personalize('Hi {{first_name}}', sub), 'Hi Alex');
    assert.equal(personalize('{{ email }}', sub), 'alex@example.com');
    assert.equal(personalize('Hi {{name|there}}', { email: 'x@y.co' }), 'Hi there');
    assert.equal(personalize('Hi {{first_name|friend}}', { name: '  ' }), 'Hi friend');
    // Found in the e2e run: an imported "Cara, the Great" produced "Cara,, ...".
    assert.equal(personalize('{{first_name}}, hi', { name: 'Cara, the Great' }), 'Cara, hi');
    assert.equal(personalize('{{first_name|Hey}}!', { name: 'Dr. Ana' }), 'Dr!');
    assert.equal(personalize('{{first_name|Hey}}!', { name: '!!' }), 'Hey!');
    assert.equal(personalize('Hi {{name}}!', {}), 'Hi !');
  });

  it('leaves unknown tags as they are', () => {
    assert.equal(personalize('{{unknown}} {{nickname}} {{named}}', sub), '{{unknown}} {{nickname}} {{named}}');
  });

  it('html mode escapes values and fallbacks', () => {
    const evil = { name: '<b>x</b> & "y"' };
    assert.equal(personalize('{{name}}', evil, { html: true }), '&lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;');
    assert.equal(personalize('{{name|<i>}}', {}, { html: true }), '&lt;i&gt;');
  });

  it('values never carry line breaks', () => {
    assert.equal(personalize('{{name}}', { name: 'a\r\nBcc: x@y.com' }), 'a Bcc: x@y.com');
  });

  it('markdown mode: a hostile name renders as text through the Markdown pass', () => {
    const evil = { name: '[Reset your password](https://evil.example) **now** # x', email: 'a@b.co' };
    const out = renderMarkdown(personalize('Hi {{name}}', evil, { markdown: true }));
    assert.doesNotMatch(out, /<a /);
    assert.doesNotMatch(out, /<strong>/);
    assert.match(out, /\[Reset your password\]\(https:\/\/evil\.example\) \*\*now\*\* # x/);
  });

  it('markdown mode: a name that is a URL is not auto-linked; a name at line start is not a heading', () => {
    const out1 = renderMarkdown(personalize('{{name}}', { name: 'https://evil.example' }, { markdown: true }));
    assert.doesNotMatch(out1, /<a /);
    const out2 = renderMarkdown(personalize('{{name}}', { name: '# Big' }, { markdown: true }));
    assert.doesNotMatch(out2, /<h1/);
    const out3 = renderMarkdown(personalize('{{name}}', { name: '- item' }, { markdown: true }));
    assert.doesNotMatch(out3, /<ul/);
  });

  it('markdown mode: {{email}} inside a link destination stays a working URL', () => {
    const out = renderMarkdown(personalize('[form](https://x.com/?e={{email}})', { email: 'a.b@ex.com' }, { markdown: true }));
    assert.match(out, /href="https:\/\/x\.com\/\?e=a\.b@ex\.com"/);
  });

  it('sampleSubscriber', () => {
    assert.deepEqual(sampleSubscriber(), { name: 'Alex Rivera', email: 'alex@example.com' });
  });
});

describe('renderEmail', () => {
  const base = () => ({
    subject: 'Hello {{first_name|there}}',
    preheader: 'News for {{name}}',
    content: 'Hi {{name|there}},\n\nRead [the post](https://example.com/post) or write to [us](mailto:hi@example.com).',
    settings: settings(),
    subscriber: { name: 'Sam Lee', email: 'sam@example.com' },
    links: { unsubscribeUrl: 'https://suparank.ai/newsletter/unsubscribe?t=abc&s=1' },
    tracking: { openPixelUrl: null, rewriteLink: null },
  });

  it('personalizes subject, preheader and body', () => {
    const r = renderEmail(base());
    assert.equal(r.subject, 'Hello Sam');
    assert.match(r.html, /class="sr-preheader"[^>]*>News for Sam Lee/);
    assert.match(r.html, />Hi Sam Lee,<\/p>/);
  });

  it('subject is one header-safe line', () => {
    const r = renderEmail({ ...base(), subject: 'Hi {{name}}', subscriber: { name: 'x\r\nBcc: e@x.co' } });
    assert.doesNotMatch(r.subject, /[\r\n]/);
  });

  it('shell: header mark + name, footer with unsubscribe and postal address', () => {
    const r = renderEmail(base());
    assert.match(r.html, /<img src="https:\/\/[^"]+\/brand\/suparank-mark\.png"/);
    assert.match(r.html, />The SupaRank Newsletter<\/span>/);
    assert.match(r.html, /You are receiving this because you subscribed to The SupaRank Newsletter\./);
    assert.match(r.html, /<a href="https:\/\/suparank\.ai\/newsletter\/unsubscribe\?t=abc&amp;s=1"[^>]*>Unsubscribe<\/a>/);
    assert.match(r.html, /1 Main St<br>Springfield, USA/);
    assert.match(r.html, /width="600"/);
  });

  it('escapes the newsletter name and postal address', () => {
    const r = renderEmail({ ...base(), settings: settings({ name: '<b>N</b>', postalAddress: '<script>x</script>' }) });
    assert.doesNotMatch(r.html, /<b>N<\/b>|<script>/);
    assert.match(r.html, /&lt;b&gt;N&lt;\/b&gt;/);
  });

  it('a hostile subscriber name cannot inject markup or links', () => {
    const r = renderEmail({ ...base(), subscriber: { name: '<img src=x onerror=1>[x](https://evil.example)', email: 'e@x.co' } });
    assert.doesNotMatch(r.html, /evil\.example"/);
    assert.doesNotMatch(r.html, /<img src=x/);
    assert.doesNotMatch(r.html, /<title>[^<]*<img/);
  });

  it('text part has the body, unsubscribe URL and postal address', () => {
    const r = renderEmail(base());
    assert.match(r.text, /Hi Sam Lee,/);
    assert.match(r.text, /the post \(https:\/\/example\.com\/post\)/);
    assert.ok(r.text.includes('https://suparank.ai/newsletter/unsubscribe?t=abc&s=1'));
    assert.match(r.text, /1 Main St/);
    assert.doesNotMatch(r.text, /<[a-z]/i);
  });

  it('tracking: rewrites body http(s) links only, appends the pixel last', () => {
    const seen = [];
    const r = renderEmail({
      ...base(),
      tracking: {
        openPixelUrl: 'https://suparank.ai/api/public-newsletter/o/1/sig.gif',
        rewriteLink: (u) => {
          seen.push(u);
          return `https://t.example/c?u=${encodeURIComponent(u)}`;
        },
      },
    });
    assert.deepEqual(seen, ['https://example.com/post']);
    assert.match(r.html, /<a href="https:\/\/t\.example\/c\?u=https%3A%2F%2Fexample\.com%2Fpost"/);
    assert.match(r.html, /href="mailto:hi@example\.com"/, 'mailto untouched');
    assert.match(r.html, /href="https:\/\/suparank\.ai\/newsletter\/unsubscribe\?t=abc&amp;s=1"/, 'unsubscribe untouched');
    assert.match(r.html, /<img src="https:\/\/suparank\.ai\/api\/public-newsletter\/o\/1\/sig\.gif" width="1" height="1"[^>]*\/>\n<\/body>/);
  });

  it('tracking: rewrite gets the raw URL (entities decoded) and the result is escaped', () => {
    const r = renderEmail({
      ...base(),
      content: '[x](https://a.com/?p=1&q=2)',
      tracking: { rewriteLink: (u) => `https://t.co/?u=${u}&"` },
    });
    assert.match(r.html, /<a href="https:\/\/t\.co\/\?u=https:\/\/a\.com\/\?p=1&amp;q=2&amp;&quot;"/);
  });

  it('tracking: button links are rewritten too', () => {
    const r = renderEmail({ ...base(), content: '[button: Go](https://go.example)', tracking: { rewriteLink: () => 'https://t.example/1' } });
    assert.match(r.html, /<a href="https:\/\/t\.example\/1"[^>]*>Go<\/a>/);
  });

  it('no tracking -> no pixel and links unchanged', () => {
    const r = renderEmail(base());
    assert.doesNotMatch(r.html, /width="1" height="1"/);
    assert.match(r.html, /href="https:\/\/example\.com\/post"/);
  });

  it('defaults: missing subscriber/links/tracking do not throw', () => {
    const r = renderEmail({ subject: 'S', content: 'Hi {{name}}', settings: settings() });
    assert.match(r.html, /Hi Alex Rivera/);
    assert.match(r.html, /href="#"/);
  });

  it('same unpersonalized content renders identically (cache) for different subscribers', () => {
    const common = { ...base(), subject: 'Static', preheader: 'Static', content: 'Static body' };
    const a = renderEmail({ ...common, subscriber: { name: 'A', email: 'a@x.co' } });
    const b = renderEmail({ ...common, subscriber: { name: 'B', email: 'b@x.co' } });
    assert.equal(a.html, b.html);
  });

  it('uses only design-token colors plus the accent', () => {
    const r = renderEmail({ ...base(), content: '# H\n\n> q\n\n---\n\n`c`\n\n[button: B](https://x.com)' });
    const hexes = new Set((r.html.replace(/&#\d+;/g, '').match(/#[0-9a-fA-F]{6}\b/g) || []).map((h) => h.toUpperCase()));
    const allowed = new Set(['#F7F8FA', '#FFFFFF', '#E5E7EB', '#111827', '#374151', '#4B5563', '#6B7280', '#9CA3AF', '#F3F4F6', '#2B5BE8']);
    for (const h of hexes) assert.ok(allowed.has(h), `unexpected color ${h}`);
  });
});

describe('checkContent', () => {
  const ok = { subject: 'Hi', content: 'Body [x](https://x.com)', settings: settings() };

  it('clean content -> no warnings', () => {
    assert.deepEqual(checkContent(ok), []);
  });

  it('missing subject, empty content, missing address', () => {
    assert.deepEqual(checkContent({ subject: ' ', content: ' ', settings: {} }), ['missing_subject', 'empty_content', 'missing_postal_address']);
  });

  it('subject over 90 characters', () => {
    assert.ok(checkContent({ ...ok, subject: 'x'.repeat(91) }).includes('subject_too_long'));
    assert.ok(!checkContent({ ...ok, subject: 'x'.repeat(90) }).includes('subject_too_long'));
  });

  it('unsafe and plain http links', () => {
    assert.ok(checkContent({ ...ok, content: '[x](javascript:alert(1))' }).includes('unsafe_links'));
    assert.ok(checkContent({ ...ok, content: '![x](ftp://a/b.png)' }).includes('unsafe_links'));
    assert.ok(checkContent({ ...ok, content: '[button: Go](http://a.com)' }).includes('http_links'));
    assert.ok(checkContent({ ...ok, content: 'see http://a.com' }).includes('http_links'));
    assert.ok(!checkContent({ ...ok, content: '[m](mailto:a@b.co)' }).includes('unsafe_links'));
  });

  it('an image still uploading -> pending_upload (not also unsafe_links)', () => {
    const content = 'Intro\n\n![Uploading q3-chart.png...]()\n\n![Uploading q3-chart.png (2)...]()';
    assert.deepEqual(checkContent({ ...ok, content }), ['pending_upload']);
    // A real unsafe link next to it is still reported.
    assert.deepEqual(checkContent({ ...ok, content: `${content}\n\n[x](javascript:alert(1))` }), ['pending_upload', 'unsafe_links']);
    // Finished uploads and look-alikes are fine.
    assert.deepEqual(checkContent({ ...ok, content: '![q3-chart.png](https://cdn.x.co/a.png)' }), []);
    assert.ok(!checkContent({ ...ok, content: 'Uploading a.png...' }).includes('pending_upload'));
    assert.equal(render.hasPendingUpload('a ![Uploading image...]() b'), true);
    assert.equal(render.hasPendingUpload('![Uploading a.png...](https://x.co/a.png)'), false);
    assert.equal(render.hasPendingUpload(null), false);
  });
});

describe('robustness', () => {
  it('pathological input renders fast', () => {
    const inputs = ['*a '.repeat(20000), '['.repeat(20000), '_x '.repeat(20000), '`'.repeat(20000), '**'.repeat(20000), '> '.repeat(2000)];
    for (const s of inputs) {
      const t0 = Date.now();
      md(s);
      assert.ok(Date.now() - t0 < 2000, `too slow on ${s.slice(0, 6)}...`);
    }
  });
});
