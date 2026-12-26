/**
 * publicFetch: robots.txt rules (RFC 9309), obeyRobots, /site, and the sitemap
 * reader with its list of problems and its limits.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createPublicWeb } = require('./helpers/publicWeb');
const publicFetch = require('../src/services/publicFetch');
const robots = require('../src/services/publicFetch/robots');
const sitemap = require('../src/services/publicFetch/sitemap');
const { TEXT } = require('../src/services/publicFetch/errors');

const { parseRobots, decide, botRules, sitemapLines } = robots;
const web = createPublicWeb();
before(() => web.start());
after(() => web.stop());
beforeEach(() => web.reset());

describe('robots.txt rules', () => {
  const allowed = (text, token, path) => decide(parseRobots(text), token, path).allowed;
  it('longest match wins, Allow wins a tie, * and $ work', () => {
    const t = 'User-agent: *\nDisallow: /shop\nAllow: /shop/open\nDisallow: /*?sort=\nDisallow: /*.pdf$\nAllow: /same\nDisallow: /same\nDisallow: /dir/*/x';
    const cases = [['/', true], ['/shop', false], ['/shopping', false], ['/shop/open/1', true], ['/a?sort=x', false], ['/f.pdf', false], ['/f.pdf?x', true], ['/same', true], ['/dir/a/b/x1', false], ['/dir/x', true], ['/Shop', true]];
    for (const [p, want] of cases) assert.equal(allowed(t, 'gptbot', p), want, p);
  });
  it('a bot follows its own groups, all of them, and only then "*"', () => {
    const t = 'User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nUser-agent: OtherBot/2.0\nDisallow: /a\n\nUser-agent: gptbot\nDisallow: /b\n\nUser-agent: Google\nDisallow: /';
    assert.deepEqual(decide(parseRobots(t), 'gptbot', '/'), { allowed: true, group: 'gptbot', rule: null });
    assert.deepEqual([allowed(t, 'gptbot', '/a'), allowed(t, 'gptbot', '/b')], [false, false]);
    assert.deepEqual(decide(parseRobots(t), 'google-extended', '/'), { allowed: false, group: '*', rule: 'Disallow: /' }, 'a group for "Google" is not one for Google-Extended');
    assert.equal(decide(parseRobots('User-agent: a\nDisallow: /'), 'gptbot', '/').group, null);
  });
  it('reads the bot name as Google does: "Googlebot*", a version and a comma list', () => {
    const t = (name) => `User-agent: *\nDisallow: /\n\nUser-agent: ${name}\nAllow: /`;
    for (const name of ['Googlebot*', 'googlebot/1.2', 'Googlebot, GPTBot', 'Googlebot (all)']) assert.deepEqual(decide(parseRobots(t(name)), 'googlebot', '/'), { allowed: true, group: 'googlebot', rule: 'Allow: /' }, name);
    assert.equal(decide(parseRobots(t('Googlebot, GPTBot')), 'gptbot', '/').group, '*', 'only the first name of a line counts');
    assert.equal(decide(parseRobots('User-agent: * (everybody)\nDisallow: /'), 'gptbot', '/').group, '*');
    assert.equal(decide(parseRobots('User-agent: *bot\nDisallow: /'), 'gptbot', '/').group, null);
  });
  it('an empty Disallow blocks nothing, comments and spaces are fine, a rule before any group is ignored', () => {
    assert.equal(allowed('Disallow: /\nUser-agent: * # all\nDisallow: # nothing', 'gptbot', '/x'), true);
    assert.equal(allowed(' user-agent : *\r\n  disallow :/x', 'gptbot', '/x'), false);
  });
  it('compares paths in one spelling', () => {
    assert.equal(allowed('User-agent: *\nDisallow: /caf\u00e9', 'gptbot', '/caf%c3%a9/menu'), false);
    assert.equal(allowed('User-agent: *\nDisallow: /%7Ejoe', 'gptbot', '/~joe/'), false);
    assert.equal(allowed('User-agent: *\nDisallow: /a%2Fb', 'gptbot', '/a/b'), true, 'an encoded slash is not a slash');
    // RFC 9309, figure 6
    assert.equal(allowed('User-agent: *\nDisallow: /path/file-with-a-%2A.html', 'gptbot', '/path/file-with-a-*.html'), false);
    assert.equal(allowed('User-agent: *\nDisallow: /path/foo-%24', 'gptbot', '/path/foo-$'), false);
    assert.deepEqual(['/a$b', '/a', '/a/x$'].map((p) => allowed('User-agent: *\nDisallow: /a$b\nDisallow: /a/*$', 'gptbot', p)), [false, true, false]);
  });
  it('Applebot falls back to the Googlebot group, as Apple documents', () => {
    const t = 'User-agent: *\nDisallow: /\nUser-agent: Googlebot\nAllow: /';
    assert.deepEqual([decide(parseRobots(t), 'applebot', '/').group, decide(parseRobots(t), 'applebot-extended', '/').group], ['googlebot', '*']);
  });
  it('one row per bot for the home page', () => {
    const rows = botRules('User-agent: *\nDisallow: /private\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: CCBot\nDisallow:', 200);
    assert.deepEqual(Object.keys(rows).sort(), [...robots.BOT_TOKENS].sort());
    assert.equal(robots.BOT_TOKENS.length, 18);
    assert.deepEqual(rows.gptbot, { allowed: false, partial: false, group: 'gptbot', rule: 'Disallow: /' });
    assert.deepEqual(rows.ccbot, { allowed: true, partial: false, group: 'ccbot', rule: null });
    assert.deepEqual(rows.googlebot, { allowed: true, partial: true, group: '*', rule: null });
  });
  it('partial only when a path is really closed', () => {
    const partial = (rules) => { const r = botRules(`User-agent: *\n${rules}`, 200).gptbot; return [r.allowed, r.partial]; };
    for (const none of ['Disallow: private/', 'Disallow: /\nAllow: /', 'Disallow: /x\nAllow: /x', 'Disallow: /%7Ex\nAllow: /~x']) assert.deepEqual(partial(none), [true, false], none);
    for (const some of ['Disallow: /x\nAllow: /', 'Disallow: /x\nAllow: /x/y', 'Disallow: *.pdf']) assert.deepEqual(partial(some), [true, true], some);
  });
  it('4xx allows all, 429, 5xx and no answer block all', () => {
    const all = (status) => Object.values(botRules('User-agent: *\nDisallow: /', status)).every((r) => r.allowed);
    assert.deepEqual([all(404), all(403), all(410), all(429), all(500), all(503), all(0)], [true, true, true, false, false, false, false]);
  });
  it('finds every Sitemap line once, whatever group it stands in', () => {
    assert.deepEqual(sitemapLines('Sitemap: https://a.test/1.xml\nuser-agent: x\nSITEMAP:/2.xml\nsitemap: https://a.test/1.xml # again\nSitemap: ftp://x/y\nSitemap:', 'https://a.test'), ['https://a.test/1.xml', 'https://a.test/2.xml']);
  });
});

describe('obeyRobots', () => {
  const ok = { body: '<title>ok</title>' };
  const check = async (paths, o = { obeyRobots: true }) => (await publicFetch.readStatuses(paths.map((p) => (p.startsWith('http') ? p : `http://site.test${p}`)), o)).results.map((r) => (r.error ? r.error.code : r.status));

  it('refuses disallowed pages, reads the file once, and is off unless asked', async () => {
    web.page('site.test', '/robots.txt', { headers: { 'content-type': 'text/plain' }, body: 'User-agent: SupaRankBot\nDisallow: /no\nUser-agent: *\nDisallow: /' }).page('site.test', '/no', ok).page('site.test', '/yes', ok);
    assert.deepEqual(await check(['/no', '/yes']), ['ROBOTS', 200]);
    assert.deepEqual(await check(['/yes']), [200]);
    assert.equal(web.log.filter((l) => l.url.endsWith('/robots.txt')).length, 1);
    assert.ok(!web.log.some((l) => l.url.endsWith('/no')), 'never requested');
    assert.deepEqual(await check(['/no'], {}), [200]);
  });
  it('checks the target of a redirect too, on its own host, even with every slot of the host in use', async () => {
    web.page('site.test', '/robots.txt', { status: 404 });
    web.page('other.test', '/robots.txt', { body: 'User-agent: *\nDisallow: /' }).page('other.test', '/', ok);
    for (const i of [1, 2, 3, 4]) web.page('site.test', `/${i}`, { status: 301, headers: { location: `https://site.test/s${i}` } }).page('site.test', `/s${i}`, ok);
    web.page('site.test', '/away', { status: 302, headers: { location: 'http://other.test/' } });
    const t = Date.now();
    assert.deepEqual(await check(['/1', '/2', '/3', '/4', '/away']), [200, 200, 200, 200, 'ROBOTS']);
    assert.ok(Date.now() - t < 3000, 'no waiting on ourselves');
  });
  it('a server error on robots.txt means stay away, a missing site is still DNS', async () => {
    web.page('down.test', '/robots.txt', { status: 503 }).page('down.test', '/', ok);
    assert.deepEqual(await check(['http://down.test/', 'http://nowhere.test/']), ['ROBOTS', 'DNS']);
    web.page('silent.test', '/robots.txt', (req) => req.socket.destroy()).page('silent.test', '/', ok);
    const { results } = await publicFetch.readStatuses(['http://down.test/', 'http://silent.test/'], { obeyRobots: true });
    assert.deepEqual(results.map((r) => r.error.message), [TEXT.ROBOTS_DOWN, TEXT.ROBOTS_SILENT]);
  });
});

describe('/site', () => {
  const urlset = '<urlset><url><loc>http://site.test/</loc></url></urlset>';
  it('reads robots.txt, llms.txt and the listed sitemaps, on the host the home page ends at', async () => {
    web.page('site.test', '/', { status: 301, headers: { location: 'https://www.site.test/' } });
    web.page('www.site.test', '/', { body: 'home' });
    web.page('www.site.test', '/robots.txt', { body: 'User-agent: *\nDisallow: /x\nSitemap: /a.xml\nSitemap: /gone.xml\nSitemap: /page.xml' });
    web.page('www.site.test', '/llms.txt', { headers: { 'content-type': 'text/plain' }, body: '# Site' });
    web.page('www.site.test', '/a.xml', { body: urlset }).page('www.site.test', '/page.xml', { body: '<!doctype html><p>x' });
    const { facts } = await publicFetch.readSite('site.test/some/page');
    assert.deepEqual([facts.site, facts.origin, facts.homeStatus, facts.error], ['site.test/some/page', 'https://www.site.test', 200, null]);
    assert.deepEqual([facts.robots.status, facts.robots.sitemaps.length, facts.robots.bots.gptbot.partial], [200, 3, true]);
    assert.deepEqual(facts.llmsTxt, { url: 'https://www.site.test/llms.txt', status: 200, present: true, bytes: 6, preview: '# Site' });
    assert.deepEqual(facts.sitemaps, [
      { url: 'https://www.site.test/a.xml', from: 'robots', status: 200, ok: true },
      { url: 'https://www.site.test/gone.xml', from: 'robots', status: 404, ok: false },
      { url: 'https://www.site.test/page.xml', from: 'robots', status: 200, ok: false },
    ]);
  });
  it('a robots.txt that we had no time for is our problem, not a site that is closed for all bots', async () => {
    web.page('site.test', '/', { body: 'home' }).page('site.test', '/robots.txt', () => {});
    const { facts, notStarted } = await publicFetch.readSite('http://site.test', { deadlineMs: 200 });
    assert.deepEqual([facts.error, facts.robots.bots, notStarted], [{ code: 'TIMEOUT', message: TEXT.CUT_SHORT }, {}, false]);
  });
  it('guesses the usual names only when robots.txt lists none, and counts one file once', async () => {
    web.page('site.test', '/', { body: 'home' }).page('site.test', '/robots.txt', { status: 404 });
    web.page('site.test', '/sitemap.xml', { status: 301, headers: { location: '/sitemap_index.xml' } });
    web.page('site.test', '/sitemap_index.xml', { body: '<sitemapindex><sitemap><loc>http://site.test/p.xml</loc></sitemap></sitemapindex>' });
    web.page('site.test', '/sitemap.xml.gz', { headers: { 'content-type': 'application/gzip' }, body: zlib.gzipSync(urlset) });
    web.page('site.test', '/llms.txt', { body: '<html>Not found, sorry</html>' });
    const { facts } = await publicFetch.readSite('http://site.test');
    assert.deepEqual(facts.sitemaps.map((s) => [s.url, s.from]), [['http://site.test/sitemap.xml', 'guess'], ['http://site.test/sitemap.xml.gz', 'guess']]);
    assert.equal(facts.llmsTxt.present, false, 'a web page at /llms.txt is no llms.txt');
    assert.equal(facts.robots.bots.gptbot.allowed, true);
  });
  it('a site that cannot be opened, or is no address', async () => {
    const gone = (await publicFetch.readSite('nowhere.test')).facts;
    assert.deepEqual([gone.error.code, gone.origin, gone.sitemaps, gone.robots.bots], ['DNS', 'https://nowhere.test', [], {}]);
    for (const s of ['', 'not an address', 'http://127.0.0.1:22/', 'localhost']) assert.equal((await publicFetch.readSite(s)).facts.error.code, 'BAD_URL', s);
    assert.equal((await publicFetch.readSite('127.0.0.1')).facts.error.code, 'PRIVATE');
  });
});

describe('sitemaps', () => {
  const NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
  const MORE = 'xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"';
  const NOW = Date.parse('2026-12-25T12:00:00Z');
  const read = async (body, { path = '/s.xml', scheme = 'https', ...answer } = {}) => {
    web.page('site.test', path, { headers: { 'content-type': 'application/xml' }, body, ...answer });
    return (await publicFetch.readSitemap(`${scheme}://site.test${path}`, { now: NOW })).facts;
  };
  const urls = (...rows) => `<?xml version="1.0"?><urlset ${NS} ${MORE}>${rows.map((r) => `<url>${r}</url>`).join('')}</urlset>`;
  const loc = (p, extra = '') => `<loc>https://site.test${p}</loc>${extra}`;
  const codes = (f) => f.problems.map((p) => p.code);

  it('urlset with dates, entities, CDATA, comments and languages', async () => {
    const f = await read(urls(
      loc('/a?x=1&amp;y=2', '<lastmod>2026-01-02</lastmod>'),
      '<loc>\n  <![CDATA[https://site.test/b?x=1&y=2]]>\n</loc><!-- <loc>https://site.test/no</loc> --><lastmod>2026-01-02T10:00:00+01:00</lastmod>',
      loc('/c', '<xhtml:link rel="alternate" hreflang="de" href="https://site.test/de?a=1&amp;b=2"/><xhtml:link rel="stylesheet" href="x"/><image:image><image:loc>https://cdn.test/i.png</image:loc></image:image>'),
    ));
    assert.deepEqual([f.kind, f.total, f.gzipped, f.truncated, f.error, f.problems], ['urlset', 3, false, false, null, []]);
    assert.deepEqual(f.entries, [
      { loc: 'https://site.test/a?x=1&y=2', lastmod: '2026-01-02' }, { loc: 'https://site.test/b?x=1&y=2', lastmod: '2026-01-02T10:00:00+01:00' },
      { loc: 'https://site.test/c', alternates: [{ lang: 'de', href: 'https://site.test/de?a=1&b=2' }] },
    ]);
  });
  it('leaves out a language link that is too long, because half an address is a wrong address', async () => {
    const link = (lang, href) => `<xhtml:link rel="alternate" hreflang="${lang}" href="${href}"/>`;
    const f = await read(urls(loc('/c', link('de', `https://site.test/${'x'.repeat(2100)}`) + link('fr', 'https://site.test/fr'))));
    assert.deepEqual(f.entries, [{ loc: 'https://site.test/c', alternates: [{ lang: 'fr', href: 'https://site.test/fr' }] }]);
  });
  it('index, any prefix, gz by file and by header, text list, RSS and Atom', async () => {
    const index = await read(`<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:sitemap><sm:loc>https://site.test/1.xml</sm:loc><sm:lastmod>2026-01-01</sm:lastmod></sm:sitemap></sm:sitemapindex>`);
    assert.deepEqual([index.kind, index.children, index.entries, index.problems], ['index', [{ loc: 'https://site.test/1.xml', lastmod: '2026-01-01' }], [], []]);
    const one = urls(loc('/a', '<lastmod>2026-01-01</lastmod>'));
    const gz = await read(zlib.gzipSync(one), { path: '/s.xml.gz' });
    assert.deepEqual([gz.kind, gz.gzipped, gz.total, gz.bytes], ['urlset', true, 1, one.length]);
    const sent = await read(zlib.gzipSync(one), { headers: { 'content-encoding': 'gzip' } });
    assert.deepEqual([sent.kind, sent.gzipped, sent.total], ['urlset', false, 1]);
    const text = await read('\ufeffhttps://site.test/a\r\n\r\nhttps://site.test/b', { path: '/s.txt' });
    assert.deepEqual([text.kind, text.entries, text.problems], ['text', [{ loc: 'https://site.test/a' }, { loc: 'https://site.test/b' }], []]);
    const rss = await read('<rss><channel><link>https://site.test/</link><item><link>https://site.test/p</link><pubDate>Tue, 01 Dec 2026 09:00:00 GMT</pubDate></item></channel></rss>');
    assert.deepEqual([rss.kind, rss.entries, rss.problems], ['feed', [{ loc: 'https://site.test/p', lastmod: 'Tue, 01 Dec 2026 09:00:00 GMT' }], []]);
    const atom = await read('<feed><link href="https://site.test/"/><entry><link rel="edit" href="https://site.test/e"/><link href="https://site.test/q"/><updated>2026-12-01T00:00:00Z</updated></entry></feed>');
    assert.deepEqual([atom.kind, atom.entries], ['feed', [{ loc: 'https://site.test/q', lastmod: '2026-12-01T00:00:00Z' }]]);
  });
  it('names each problem, how bad it is and how often', async () => {
    const f = await read(urls(
      loc('/a', '<lastmod>2026-13-01</lastmod>'), loc('/a', '<lastmod>yesterday</lastmod>'), '<loc>/rel</loc><lastmod>2027-02-01</lastmod>', '<loc>https://other.test/</loc>',
      '<loc>http://site.test/plain</loc>', '<lastmod>2026-01-01</lastmod>', loc('/q?a=1&b=2'), loc(`/${'x'.repeat(2100)}`), loc('/h#part'),
    ));
    const by = Object.fromEntries(f.problems.map((p) => [p.code, [p.severity, p.count]]));
    assert.deepEqual(by, {
      UNESCAPED_AMP: ['error', 1], MISSING_LOC: ['error', 1], RELATIVE_URL: ['error', 1], LONG_URL: ['error', 1], OTHER_HOST: ['warning', 1], HTTP_URL: ['warning', 1],
      DUPLICATE_URL: ['warning', 1], BAD_LASTMOD: ['warning', 2], FUTURE_LASTMOD: ['warning', 1], HASH_URL: ['info', 1],
    });
    for (const p of f.problems) assert.doesNotMatch(p.message.replace('&amp;', ''), /[\u2013\u2014;]| - /);
    assert.match(f.problems.find((p) => p.code === 'OTHER_HOST').message, /Example: https:\/\/other\.test\/$/);
  });
  it('reports what an XML parser rejects', async () => {
    const dated = (more = '') => `<url>${loc('/a', `<lastmod>2026-01-02</lastmod>${more}`)}</url>`;
    const file = (rows = dated(), { before = '', after = '', attrs = `${NS} ${MORE}` } = {}) => `${before}<?xml version="1.0" encoding="UTF-8"?>\n<urlset ${attrs}>${rows}</urlset>${after}`;
    const found = async (body) => (await read(body)).problems.map((p) => `${p.severity} ${p.code}`);
    const good = ['<!-- cached -->', '\n<?pi x?>\n<!-- a & b -->\n'];
    for (const after of good) assert.deepEqual(await found(file(dated(), { after })), [], after);
    assert.deepEqual(await found(`\n\n<urlset ${NS}>${dated()}</urlset>`), [], 'a blank line is fine without a declaration');
    assert.deepEqual(await found(`\ufeff${file()}`), [], 'and so is a byte order mark');
    const cases = [
      ['error LEADING_WHITESPACE', file(dated(), { before: '\n' }), file(dated(), { before: '<!-- x -->' })],
      ['error UNESCAPED_AMP', file(dated('<image:image><image:loc>https://site.test/i.png?w=1&h=2</image:loc></image:image>')), file(dated('<xhtml:link rel="alternate" hreflang="de" href="https://site.test/?a=1&b=2"/>')), file(`<url>${loc('/a?x=1&AMP;y=2', '<lastmod>2026-01-02</lastmod>')}</url>`)],
      ['error BROKEN_XML', file(dated(), { after: '<br /><b>Warning</b>' }), file(dated(), { after: 'Warning: x' }), file(dated(), { after: `<urlset ${NS}></urlset>` }), file(dated(), { after: '<!doctype html>' }),
        file(`<url>${loc('/a\u000b', '<lastmod>2026-01-02</lastmod>')}</url>`), file(dated(), { attrs: `${NS} id=5` }), file(dated(), { attrs: `${NS} a="1" a="2"` })],
      ['error BAD_ENCODING', Buffer.from(file(`<url>${loc('/caf\u00e9', '<lastmod>2026-01-02</lastmod>')}</url>`), 'latin1')],
      ['error BAD_NAMESPACE', file(dated(), { attrs: '' }), file(dated(), { attrs: 'xmlns="http://example.com/x"' }), file(dated(), { attrs: 'xmlns="https://www.sitemaps.org/schemas/sitemap/0.9"' })],
      ['error UNDECLARED_PREFIX', file(dated('<xhtml:link rel="alternate" hreflang="de" href="https://site.test/de"/>'), { attrs: NS }), file(dated(), { attrs: `${NS} xsi:schemaLocation="a b"` })],
      ['error DUPLICATE_TAG', file(`<url>${loc('/a', '<lastmod>2026-01-02</lastmod>')}<loc>https://site.test/b</loc></url>`)],
      ['error BAD_URL', file(`<url>${loc('/my page', '<lastmod>2026-01-02</lastmod>')}</url>`)],
    ];
    for (const [want, ...bodies] of cases) for (const body of bodies) assert.deepEqual(await found(body), [want], String(body));
    const { problems } = await read(file(`<url><loc>https://site.test/my page</loc><loc>https://site.test/b</loc></url>`, { attrs: 'xmlns="http://example.com/x" a=1', before: ' ' }));
    for (const p of problems) assert.doesNotMatch(p.message, /undefined|[\u2013\u2014;]| - /);
    assert.match(problems.find((p) => p.code === 'BAD_NAMESPACE').message, /Found: http:\/\/example\.com\/x$/);
    assert.match(problems.find((p) => p.code === 'BAD_URL').message, /space as %20/);
  });
  it('a file in the encoding it declares is fine, even when it arrives in tiny pieces', () => {
    const body = Buffer.concat([Buffer.from(`<?xml version="1.0" encoding="windows-1251"?><urlset ${NS}><url><loc>https://site.test/`), Buffer.from([0xcf]), Buffer.from('</loc></url></urlset>')]);
    const r = new sitemap.SitemapReader({ url: 'https://site.test/s.xml', now: NOW });
    for (const b of body) r.write(Buffer.from([b]));
    r.end();
    assert.deepEqual([r.entries, r.counts], [[{ loc: 'https://site.test/\u041f' }], {}]);
    r.release();
  });
  it('dates: all the same, none at all, and what counts as a date', async () => {
    const day = (n, d) => loc(`/${n}`, `<lastmod>${d}</lastmod>`);
    assert.deepEqual(codes(await read(urls(...[1, 2, 3, 4, 5].map((n) => day(n, '2026-01-01'))))), ['SAME_LASTMOD']);
    assert.deepEqual(codes(await read(urls(...[1, 2, 3, 4].map((n) => day(n, '2026-01-01'))))), []);
    assert.deepEqual(codes(await read(urls(...[1, 2, 3, 4, 5].map((n) => day(n, `2026-01-0${n}`))))), []);
    assert.deepEqual(codes(await read(urls(loc('/a')))), ['NO_LASTMOD']);
    for (const good of ['2026', '2026-02', '2024-02-29', '2026-01-01T10:00Z', '2026-01-01T10:00:00.123+07:00']) assert.notEqual(sitemap.w3cDate(good), null, good);
    for (const bad of ['2026-02-29', '01/02/2026', '2026-1-1', '2026-01-01 10:00', '2026-01-01T10:00:00', '2026-01-01T25:00Z', '']) assert.equal(sitemap.w3cDate(bad), null, bad);
  });
  it('files that are no sitemap', async () => {
    const bad = async (body, o) => { const f = await read(body, o); return [f.kind, ...codes(f)]; };
    assert.deepEqual(await bad(''), ['invalid', 'EMPTY']);
    assert.deepEqual(await bad(' \n '), ['invalid', 'EMPTY']);
    assert.deepEqual(await bad(`<urlset ${NS}></urlset>`), ['urlset', 'EMPTY']);
    assert.deepEqual(await bad(`<urlset ${NS}/>`), ['urlset', 'EMPTY']);
    assert.deepEqual(await bad('<!DOCTYPE html><html><body>Hi'), ['invalid', 'HTML_ANSWER']);
    assert.deepEqual(await bad('<html><body>Hi'), ['invalid', 'HTML_ANSWER']);
    assert.deepEqual(await bad('{"urls":[]}'), ['invalid', 'NOT_XML']);
    assert.deepEqual(await bad('<config><a/></config>'), ['invalid', 'NOT_SITEMAP']);
    assert.deepEqual(await bad(`<urlset ${NS}><url>${loc('/a')}</url>`), ['urlset', 'BROKEN_XML', 'NO_LASTMOD']);
    assert.deepEqual(await bad(`<urlset ${NS}><url><loc>https://site.test/a</url></urlset>`), ['urlset', 'BROKEN_XML', 'EMPTY', 'MISSING_LOC']);
    assert.deepEqual(await bad('gone', { status: 404 }), ['invalid', 'HTTP_STATUS']);
    assert.deepEqual(await bad('<title>Just a moment...</title>', { status: 403, headers: { 'cf-mitigated': 'challenge' } }), ['invalid', 'BLOCKED']);
    const lost = (await publicFetch.readSitemap('https://nowhere.test/s.xml')).facts;
    assert.deepEqual([lost.error.code, lost.kind, lost.status, lost.problems], ['DNS', 'invalid', 0, []]);
    assert.equal((await publicFetch.readSitemap('junk')).facts.error.code, 'BAD_URL');
  });
  it('over 50,000 addresses and over 50 MB', { timeout: 60000 }, async () => {
    const many = await read(urls(...Array.from({ length: 50_010 }, (_, i) => loc(`/${i}`, `<lastmod>2026-01-0${1 + (i % 9)}</lastmod>`))));
    assert.deepEqual([many.total, many.entries.length, many.truncated, codes(many)], [50_010, 50_000, true, ['TOO_MANY_URLS']]);
    const pad = `<!--${'x'.repeat(60_000)}-->`;
    const big = await read(zlib.gzipSync(`<urlset ${NS}>${pad.repeat(890)}<url>${loc('/last')}</url></urlset>`), { path: '/big.xml.gz' });
    assert.deepEqual([big.total, big.truncated, codes(big)], [1, false, ['TOO_LARGE_FILE', 'NO_LASTMOD']]);
    const huge = await read(zlib.gzipSync(`<urlset ${NS}><url>${loc('/first')}</url>${pad.repeat(1000)}</urlset>`), { path: '/huge.xml.gz' });
    assert.deepEqual([huge.total, huge.truncated, huge.bytes, codes(huge)], [1, true, sitemap.READ_CAP_BYTES, ['TOO_LARGE_FILE', 'NO_LASTMOD']]);
    assert.equal(sitemap._kept(), 0, 'the shared memory count is back at zero');
  });
  it('hostile files end quickly', async () => {
    const t = Date.now();
    for (const body of [`<urlset>${'<url><loc>'.repeat(200_000)}`, `<urlset><!--${'<'.repeat(3_000_000)}`, `<urlset><a b="${'>'.repeat(3_000_000)}`, `<urlset>${'<a>'.repeat(300_000)}`, `<urlset>${'&'.repeat(3_000_000)}</urlset>`, `<urlset ${'a="&" '.repeat(500_000)}`, `<urlset ${' '.repeat(900_000)}x>`, `<urlset><url><loc>${'&'.repeat(3_000_000)}`]) {
      assert.notDeepEqual(codes(await read(body)), [], body.slice(0, 20));
    }
    assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  });
  it('reads the same however the file is cut into pieces', () => {
    const file = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><!-- a --><urlset ${NS}><url><loc><![CDATA[https://site.test/caf\u00e9]]></loc><lastmod>2026-01-01</lastmod></url><url>${loc('/b?x&amp;y')}<note>a &amp; b &#x26; c & d</note></url></urlset>\n<!-- end -->`);
    const run = (size) => {
      const r = new sitemap.SitemapReader({ url: 'https://site.test/s.xml', now: NOW });
      for (let i = 0; i < file.length; i += size) if (!r.write(file.subarray(i, i + size))) break;
      r.end();
      r.release();
      return [r.kind, r.entries, r.broken, r.counts];
    };
    const whole = run(file.length);
    assert.deepEqual(whole, ['urlset', [{ loc: 'https://site.test/caf\u00e9', lastmod: '2026-01-01' }, { loc: 'https://site.test/b?x&y' }], false, { UNESCAPED_AMP: 1 }]);
    for (const size of [1, 2, 3, 7, 16, 61]) assert.deepEqual(run(size), whole, `${size}`);
  });
});
