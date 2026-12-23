'use strict';
/**
 * AI Audits: the website check. What could not be checked is unknown, a
 * block page is never read as the site, training bots are not search bots.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkReadiness, CHECKS, PROBE_UA } = require('../../src/services/visibilityAudit/siteReadiness');
const { readPage, mentions, scriptsDiffer, latestDate, robotsFix, countWords, isQuestion } = require('../../src/services/visibilityAudit/siteRules');
const { renderReadiness, describeProblem, schemaCode } = require('../../src/services/visibilityAudit/siteCopy');
const { readPageApart } = require('../../src/services/visibilityAudit/sitePageThread');
const { parseRobots, verdictsFor } = require('../../src/services/aiVisits/access');

const NOW = new Date('2026-12-23T09:00:00Z');
const FILL = 'We fix leaks, drains and water heaters for homes and shops all day long with care. '.repeat(12);
const GOOD = `<html lang="en"><head><title>Emergency plumber in Austin | Smith Plumbing</title>
<meta name="description" content="Plumber in Austin, TX"><meta property="og:site_name" content="Smith Plumbing">
<link rel="canonical" href="https://smithplumbing.com/">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Plumber","name":"Smith Plumbing LLC","telephone":"512","address":{"addressLocality":"Austin"},"dateModified":"2026-11-02"}</script></head>
<body><h1>Emergency plumber in Austin</h1><a href="/about-us">About us</a><a href="/contact">Contact</a><a href="/faq">FAQ</a><a href="/water-damage-restoration/">Water</a>
<h2>How much does a plumber cost?</h2><h2>How fast can you come?</h2><h2>Do you work on Sundays?</h2><p>${FILL}</p><a href="tel:+15125550100">Call</a></body></html>`;

/** `routes`: full URL -> { status, body, type, headers, vendor } or an error word. Anything else is a 404. */
function site(routes, { probe, log = [] } = {}) {
  const fetch = async (url, opts = {}) => {
    log.push({ url, ua: opts.ua, timeoutMs: opts.timeoutMs });
    const r = opts.ua === PROBE_UA && probe ? probe : routes[url] || { status: 404, body: 'none', type: 'text/plain' };
    if (typeof r === 'string') return { ok: false, error: r, url, chain: [], ...(r === 'CERT' && { certCode: 'CERT_HAS_EXPIRED' }) };
    const status = r.status || 200;
    const type = r.type || 'text/html';
    return {
      ok: status < 300 && !r.vendor, refused: !!r.vendor || [401, 403, 429, 503].includes(status), vendor: r.vendor || null,
      status, headers: r.headers || {}, type, body: r.body || '', truncated: !!r.truncated, url: r.url || url, chain: [], html: /html/.test(type),
    };
  };
  return { fetch, wait: async () => {} };
}
const run = (routes, more = {}, opts = {}) => checkReadiness({ host: 'smithplumbing.com', service: 'emergency plumber', area: 'Austin, TX', now: NOW, deps: site(routes, opts), ...more });
const statusOf = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
const HOME = 'https://smithplumbing.com/';
const text = (body, status = 200) => ({ body, status, type: 'text/plain' });

test('a good site passes, with its identity for the name search', async () => {
  const log = [];
  const r = await run({
    [HOME]: { body: GOOD },
    'https://smithplumbing.com/robots.txt': text('User-agent: *\nDisallow: /cart\nSitemap: https://smithplumbing.com/map.xml'),
    'https://smithplumbing.com/map.xml': { type: 'application/xml', body: '<urlset><url><loc>https://smithplumbing.com/</loc></url></urlset>' },
    'https://smithplumbing.com/about-us': { body: GOOD }, 'https://smithplumbing.com/contact': { body: GOOD }, 'https://smithplumbing.com/faq': { body: GOOD },
  }, {}, { log });
  assert.equal(r.state, 'ok');
  assert.deepEqual(r.counts, { pass: 14, warn: 0, fail: 0, unknown: 0 });
  assert.equal(r.sortScore, 100);
  assert.deepEqual(r.identity.schemaNames, ['Smith Plumbing LLC']);
  assert.equal(r.identity.siteName, 'Smith Plumbing');
  assert.equal(r.pagesRead.length, 4);
  assert.ok(log.length <= 12, `${log.length} requests`);
  assert.ok(!log.some((l) => /water-damage/.test(l.url)), 'a loose link match is not a team page');
  assert.equal(CHECKS.reduce((n, c) => n + c.weight, 0), 100);
});

test('a challenge or a refusal gives no verdict about the content', async () => {
  const wall = '<html><head><meta name="robots" content="noindex"><title>Just a moment</title></head><body>wait</body></html>';
  for (const [page, reason] of [[{ status: 403, vendor: 'Cloudflare', body: wall }, 'BOT_PROTECTION'], [{ status: 403, body: wall }, 'REFUSED']]) {
    const r = await run({ [HOME]: page, 'https://smithplumbing.com/robots.txt': text('User-agent: OAI-SearchBot\nDisallow: /') });
    assert.equal(r.state, 'blocked');
    assert.equal(r.reason, reason);
    const s = statusOf(r);
    for (const id of ['indexable', 'readable_text', 'page_basics', 'service_place', 'questions', 'trust', 'business_schema', 'firewall', 'canonical']) assert.equal(s[id], 'unknown', id);
    assert.equal(s.search_bots, 'fail', 'robots.txt was still readable');
    assert.equal(r.identity.title, '', 'the title of a block page is not a business name');
    assert.equal(r.sortScore, null);
    const view = renderReadiness(r, { businessName: 'Smith', host: 'smithplumbing.com' });
    assert.ok(view.stateText);
    assert.deepEqual(view.checks.filter((c) => c.status === 'unknown'), []);
  }
});

test('unreachable sites say why and stop early', async () => {
  const dns = await run({ [HOME]: 'DNS', 'https://www.smithplumbing.com/': 'DNS' });
  assert.deepEqual([dns.state, dns.reason, dns.counts.fail], ['unreachable', 'DNS', 0]);
  const cert = await run({ [HOME]: 'CERT', 'https://www.smithplumbing.com/': 'CERT', 'http://smithplumbing.com/': 'CERT' });
  assert.deepEqual([cert.reason, statusOf(cert).https], ['CERT', 'fail']);
  const down = await run({ [HOME]: { status: 502 }, 'https://www.smithplumbing.com/': { status: 502 }, 'http://smithplumbing.com/': { status: 502 } });
  assert.deepEqual([down.state, down.reason], ['unreachable', 'NETWORK']);
  const gone = await run({ [HOME]: text('gone', 404) });
  assert.equal(gone.reason, 'NOT_HTML');
  const boom = await checkReadiness({ host: 'a.example', service: 's', now: NOW, deps: { fetch: async () => { throw new Error('bug'); }, wait: async () => {} } });
  assert.equal(boom.state, 'unreachable', 'never throws');
});

test('the www twin and http are tried after an error or a 5xx', async () => {
  const twin = await run({ [HOME]: { status: 525 }, 'https://www.smithplumbing.com/': { body: GOOD } });
  assert.deepEqual([twin.state, twin.finalUrl, statusOf(twin).https], ['ok', 'https://www.smithplumbing.com/', 'pass']);
  const plain = await run({ [HOME]: 'NETWORK', 'https://www.smithplumbing.com/': 'NETWORK', 'http://smithplumbing.com/': { body: GOOD } });
  assert.deepEqual([plain.state, statusOf(plain).https], ['ok', 'fail']);
});

test('unreadable robots.txt is unknown, a missing one allows everything', async () => {
  for (const status of [503, 500, 401, 403, 429]) {
    const r = await run({ [HOME]: { body: GOOD }, 'https://smithplumbing.com/robots.txt': text('x', status) });
    assert.equal(statusOf(r).search_bots, 'unknown', String(status));
  }
  assert.equal(statusOf(await run({ [HOME]: { body: GOOD } })).search_bots, 'pass');
  assert.equal(statusOf(await run({ [HOME]: { body: GOOD }, 'https://smithplumbing.com/robots.txt': { body: '<html>home</html>' } })).search_bots, 'pass');
});

test('blocking training bots is a choice, not a fault', async () => {
  const managed = '# BEGIN Cloudflare Managed content\nUser-agent: GPTBot\nDisallow: /\nUser-agent: ClaudeBot\nDisallow: /\nUser-agent: Google-Extended\nDisallow: /\n';
  const r = await run({ [HOME]: { body: GOOD }, 'https://smithplumbing.com/robots.txt': text(managed) });
  const s = statusOf(r);
  assert.equal(s.search_bots, 'pass');
  assert.equal(s.live_bots, 'warn');
  assert.equal(s.training_bots, 'info');
  const view = renderReadiness(r, { businessName: 'Smith', host: 'smithplumbing.com', service: 'plumber' });
  assert.match(view.checks.find((c) => c.id === 'training_bots').detail, /does not remove you/);
  assert.match(view.checks.find((c) => c.id === 'live_bots').fix, /Cloudflare/);
  assert.equal(view.checks.find((c) => c.id === 'live_bots').code, null, 'editing a managed file does not help');
});

test('blocked search bots are a blocker with a rule to paste that keeps the other rules', async () => {
  const r = await run({ [HOME]: { body: GOOD }, 'https://smithplumbing.com/robots.txt': text('User-agent: *\nDisallow: /cart\nDisallow: /wp-admin/\n\nUser-agent: OAI-SearchBot\nUser-agent: PerplexityBot\nDisallow: /') });
  const c = r.checks.find((x) => x.id === 'search_bots');
  assert.deepEqual(c.evidence.names, ['OAI-SearchBot', 'PerplexityBot']);
  assert.deepEqual(r.blockers, ['search_bots']);
  assert.ok(r.sortScore <= 49);
  const fixed = parseRobots(c.evidence.code);
  assert.equal(verdictsFor(fixed, ['oai-searchbot'])['oai-searchbot'].verdict, 'partial');
  assert.match(c.evidence.code, /Disallow: \/cart/);
  assert.doesNotMatch(robotsFix(parseRobots('User-agent: *\nDisallow: /'), ['OAI-SearchBot']), /Disallow/);
});

test('a refused probe is a warning, never a failure', async () => {
  const r = await run({ [HOME]: { body: GOOD } }, {}, { probe: { status: 403, body: 'no' } });
  assert.equal(statusOf(r).firewall, 'warn');
  assert.equal(statusOf(await run({ [HOME]: { body: GOOD } }, {}, { probe: 'NETWORK' })).firewall, 'unknown');
});

test('noindex, script-only pages and a foreign canonical are found', async () => {
  const r = await run({ [HOME]: { body: '<html><head><title>App</title><link rel="canonical" href="https://other.com/"></head><body><div id="root"></div><script src="a.js"></script></body></html>', headers: { 'x-robots-tag': 'noindex' } } });
  const s = statusOf(r);
  assert.deepEqual([s.indexable, s.readable_text, s.canonical, s.service_place], ['fail', 'fail', 'fail', 'unknown']);
  assert.deepEqual(r.blockers, ['indexable', 'readable_text']);
});

test('a page that was cut never gets a "not found"', async () => {
  const r = await run({ [HOME]: { truncated: true, body: '<html><head><title>T</title><meta name="description" content="d"></head><body><h1>Shop</h1><p>hello</p></body></html>' } });
  const s = statusOf(r);
  for (const id of ['service_place', 'questions', 'trust', 'business_schema', 'readable_text']) assert.equal(s[id], 'unknown', id);
});

test('service and place: said, not seen, or not comparable', async () => {
  const page = (body) => ({ [HOME]: { body: `<html><head><title>x</title></head><body><p>${body}</p></body></html>` } });
  assert.equal(statusOf(await run(page(`Emergency plumbers for Austin homes. ${FILL}`)))
    .service_place, 'pass', 'the state beside the town is not needed');
  const r = await run(page(`We are a family company. ${FILL}`));
  const c = r.checks.find((x) => x.id === 'service_place');
  assert.deepEqual([c.status, c.evidence.missing], ['warn', ['service', 'area']]);
  assert.match(renderReadiness(r, { service: 'emergency plumber', area: 'Austin, TX', businessName: 'S', host: 'h' }).checks.find((x) => x.id === 'service_place').detail, /did not see "emergency plumber" and "Austin, TX"/);
  const thai = await run(page('คลินิกทันตกรรมของเราให้บริการทำฟันโดยทันตแพทย์ผู้เชี่ยวชาญ '.repeat(20)), { service: 'dentist', area: 'Bangkok' });
  assert.equal(statusOf(thai).service_place, 'unknown');
});

test('the whole check ends within its 30 seconds', async () => {
  let t = 0;
  const log = [];
  const deps = site({ [HOME]: { body: GOOD } }, { log });
  const slow = async (url, opts) => { t += Math.min(opts.timeoutMs, 9000); return deps.fetch(url, opts); };
  const r = await checkReadiness({ host: 'smithplumbing.com', service: 'plumber', area: 'Austin', now: NOW, deps: { fetch: slow, clock: () => t, wait: async () => {} } });
  assert.equal(r.state, 'ok');
  assert.ok(t <= 30000, `${t} ms`);
  assert.ok(log.every((l) => l.timeoutMs >= 300));
});

test('page rules', () => {
  const p = readPage(GOOD, { url: HOME });
  assert.equal(p.links.about, 'https://smithplumbing.com/about-us');
  assert.equal(readPage('<h1><img alt="Smith Dental"></h1>', { url: HOME }).h1, 'Smith Dental');
  assert.equal(readPage('<script type="application/ld+json">{bad</script>', { url: HOME }).schema.invalid, 1);
  const reviewed = readPage('<script type="application/ld+json">{"@type":"Product","brand":{"@type":"Organization","name":"Kohler"},"review":{"author":{"@type":"Organization","name":"Fan"}}}</script>', { url: HOME });
  assert.deepEqual(reviewed.schema.business, [], 'a brand sold or a reviewer is not this business');
  assert.ok(countWords('คลินิกทันตกรรมในกรุงเทพ') >= 3);
  assert.ok(isQuestion('จัดฟันราคาเท่าไหร่'));
  assert.equal(mentions('Austin plumbing repairs', 'plumber'), true);
  assert.equal(mentions('Water heaters', 'dentist'), false);
  assert.equal(mentions('x', 'best services'), null);
  assert.equal(scriptsDiffer('ทันตกรรม'.repeat(20), 'dentist'), true);
  const stamped = Array(10).fill('2026-12-22');
  assert.deepEqual(latestDate(['2021-01-01'], stamped, NOW.getTime()), { latest: '2021-01-01', stamped: true });
  assert.equal(latestDate(['2031-01-01'], [], NOW.getTime()).latest, null);
});

test('the schema block holds known facts only and cannot break out of its tag', () => {
  const code = schemaCode({ businessName: 'A</script><script>alert(1)', host: 'a.com' });
  assert.equal(code.match(/<\/script>/g).length, 1);
  assert.doesNotMatch(code, /telephone|address|openingHours/);
  assert.equal(schemaCode({ businessName: '', host: 'a.com' }), null);
});

test('every check has words for every result, and none of our texts has a long dash', async () => {
  const pages = [
    await run({ [HOME]: { body: '<html><body><div id="root"></div><script src="a"></script></body></html>' }, 'https://smithplumbing.com/robots.txt': text('User-agent: *\nDisallow: /') }, {}, { probe: { status: 403 } }),
    await run({ [HOME]: { body: GOOD } }),
    null,
  ];
  for (const s of pages) {
    const view = renderReadiness(s, { businessName: 'Smith \u2014 Plumbing', service: 'plumber', area: null, host: 'smithplumbing.com', questions: ['Who is good?'] });
    for (const c of view.checks) {
      assert.ok(c.title && c.detail, c.id);
      if (c.status === 'warn' || c.status === 'fail') assert.ok(c.fix, c.id);
      assert.doesNotMatch(`${c.title}${c.detail}${c.fix}${c.code}`, /[\u2013\u2014]|undefined|null \b|\bnull,/, c.id);
    }
  }
  const dir = path.join(__dirname, '../../src/services/visibilityAudit');
  for (const f of ['ask', 'names', 'questions', 'result', 'siteCopy', 'siteFetch', 'sitePage', 'sitePageThread', 'siteReadiness', 'siteRules', 'text']) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, `${f}.js`), 'utf8'), /[\u2013\u2014]/, `${f}.js`);
  }
});

// ─── True and plain sentences ───────────────────────────────────────────────

const detailOf = (r, id) => renderReadiness(r, { businessName: 'S', service: 'plumber', area: 'Austin', host: 'smithplumbing.com' }).checks.find((c) => c.id === id);

test('T19: a newer date than the footer is named, not denied', async () => {
  const page = (more) => ({ [HOME]: { body: `<html><head><title>x</title></head><body>${more}<p>${FILL}</p><footer>© 2023 Smith</footer></body></html>` } });
  const newer = detailOf(await run(page('<time datetime="2025-10-01">1 October</time>')), 'freshness');
  assert.equal(newer.status, 'warn');
  assert.equal(newer.detail, 'Your footer says 2023. The newest date we found is 1 October 2025. The site can look abandoned.');
  assert.match(detailOf(await run(page('')), 'freshness').detail, /and we found no newer date/);
  assert.match(detailOf(await run(page('<time datetime="2022-05-01">May</time>')), 'freshness').detail, /and we found no newer date/);
});

test('T21: headings that sell are not customer questions, and a heading is not called an answer', async () => {
  const heads = (list) => ({ [HOME]: { body: `<html><head><title>x</title></head><body>${list.map((h) => `<h2>${h}</h2>`).join('')}<p>${FILL}</p></body></html>` } });
  const sales = detailOf(await run(heads(['Need a plumber today?', 'Ready to get started?', 'Why choose us?', 'Looking for a deal?', 'Have any questions?', 'What do you charge?'])), 'questions');
  assert.equal(sales.status, 'warn');
  assert.match(sales.detail, /We found only 1 as a heading on the pages we read/);
  const real = detailOf(await run(heads(['How much does a plumber cost?', 'Do you need a permit for a new boiler?', 'Why is my drain slow?', 'Why hire a licensed plumber?'])), 'questions');
  assert.equal(real.status, 'pass');
  assert.equal(real.detail, 'We found 4 customer questions as headings on the pages we read.');
});

test('U17, T27: the owner reads product names, and Gemini is not a visitor', async () => {
  const robots = (body) => ({ [HOME]: { body: GOOD }, 'https://smithplumbing.com/robots.txt': text(body) });
  const block = (names) => names.map((n) => `User-agent: ${n}\nDisallow: /`).join('\n\n');
  const closed = await run(robots(block(['OAI-SearchBot', 'Claude-SearchBot', 'PerplexityBot'])));
  assert.equal(describeProblem(closed, 'search_bots').saw, 'A small file on your site (robots.txt) tells the search tools of ChatGPT, Claude and Perplexity to stay out.');
  assert.doesNotMatch(detailOf(closed, 'search_bots').detail, /Bot/);
  assert.match(detailOf(closed, 'search_bots').code, /User-agent: OAI-SearchBot/, 'the text to paste keeps the real names');
  const one = await run(robots(block(['OAI-SearchBot'])));
  assert.match(describeProblem(one, 'search_bots').saw, /the search tool of ChatGPT to stay out/);
  const live = detailOf(await run(robots(block(['ChatGPT-User', 'Google-Extended']))), 'live_bots');
  assert.equal(live.detail, 'Some assistants open a page while they answer. Your site asks ChatGPT not to. It also asks Gemini not to use your pages for its answers.');
  assert.doesNotMatch(live.code, /Google-Extended/);
});

test('T28: one word, no words', async () => {
  const page = (body, script = '') => ({ [HOME]: { body: `<html><head><title>x</title></head><body>${body}${script}</body></html>` } });
  const app = '<div id="root"></div><script src="a.js"></script>';
  assert.match(describeProblem(await run(page('Loading', app)), 'readable_text').saw, /^We found 1 word on your homepage/);
  assert.match(describeProblem(await run(page('', app)), 'readable_text').saw, /^We found no words on your homepage/);
  assert.match(detailOf(await run(page('Hello')), 'readable_text').detail, /^We found only 1 word on your homepage/);
  assert.match(detailOf(await run(page('')), 'readable_text').detail, /^We found no text on your homepage/);
});

// ─── A page made to stop the server (SEC-1) ─────────────────────────────────

const APART = { url: HOME, site: 'smithplumbing.com' };
/** The page of the review: 4.7 KB when gzipped, more than a minute of work for the old reader. */
const hostile = (bytes, depth = 600) => `<html><head><title>x</title></head><body><a href=/about>About</a><a href=/contact>Contact</a>${'<b aria-expanded>'.repeat(depth)}${'<i>a</i>'.repeat(Math.floor(bytes / 8))}`;

/** The longest time the main thread stood still while `work` ran. */
async function longestStop(work) {
  let last = Date.now();
  let worst = 0;
  const tick = () => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; };
  const timer = setInterval(tick, 20);
  const value = await work();
  tick();
  clearInterval(timer);
  return { value, worst };
}

test('a hostile page is stopped after about 3 seconds and the main thread keeps answering', async () => {
  const html = hostile(3 * 1024 * 1024);
  const t0 = Date.now();
  const { value, worst } = await longestStop(() => readPageApart(html, APART));
  assert.equal(value, null, 'could not read');
  assert.ok(Date.now() - t0 < 14000, `${Date.now() - t0} ms`);
  assert.ok(worst < 1500, `the main thread stood still for ${worst} ms`);
});

test('the whole check of a hostile site ends, says so, and keeps what robots.txt told', async () => {
  let reads = 0;
  const deps = {
    ...site({ [HOME]: { body: hostile(1000) }, 'https://smithplumbing.com/robots.txt': text('User-agent: OAI-SearchBot\nDisallow: /') }),
    readPage: (html, opts) => { reads += 1; return readPageApart(hostile(3 * 1024 * 1024), opts, { pageMs: 100 }); },
  };
  const { value: r, worst } = await longestStop(() => checkReadiness({ host: 'smithplumbing.com', service: 'plumber', area: 'Austin', now: NOW, deps }));
  assert.ok(worst < 1500, `${worst} ms`);
  assert.deepEqual([r.state, r.reason, reads], ['unreachable', 'TOO_HEAVY', 1]);
  assert.deepEqual([statusOf(r).search_bots, statusOf(r).readable_text, statusOf(r).trust], ['fail', 'unknown', 'unknown']);
  const view = renderReadiness(r, { businessName: 'S', host: 'smithplumbing.com' });
  assert.match(view.stateText, /too large or too complex for our checker/);
  assert.ok(!view.checks.some((c) => /did not find|did not see/.test(c.detail)), 'nothing is held against the site');
});

test('after one inner page had to be stopped, the others are not tried', async () => {
  let reads = 0;
  const deps = {
    ...site(Object.fromEntries([HOME, 'https://smithplumbing.com/about-us', 'https://smithplumbing.com/contact', 'https://smithplumbing.com/faq'].map((u) => [u, { body: GOOD }]))),
    readPage: async (html, opts, limits) => { reads += 1; return reads === 1 ? readPageApart(html, opts, limits) : null; },
  };
  const r = await checkReadiness({ host: 'smithplumbing.com', service: 'plumber', area: 'Austin', now: NOW, deps });
  assert.deepEqual([r.state, r.pagesRead.length, reads], ['ok', 1, 2]);
});

test('no memory, too deep or a crash is "could not read", not a crash of the server', async () => {
  const big = hostile(1024 * 1024, 10);
  assert.equal(await readPageApart(big, APART, { pageMs: 20000, limits: { maxOldGenerationSizeMb: 12, maxYoungGenerationSizeMb: 2 } }), null, 'out of memory');
  assert.equal(await readPageApart(null, APART), null, 'an error in the reader');
  assert.equal(await readPageApart(GOOD, APART, { startMs: 1 }), null, 'a thread that does not start in time');
  assert.equal(await readPageApart(GOOD, { ...APART, bad: () => {} }), null, 'input that cannot be sent to the thread');
  assert.ok(await readPageApart(GOOD, APART), 'the next page is read as always');
});

test('the thread finds what the rules find, and every fact has a cap', async () => {
  const { directives, ...page } = await readPageApart(GOOD, APART);
  assert.deepEqual(directives, ['']);
  assert.deepEqual({ ...page, noindex: false }, readPage(GOOD, { url: HOME }));
  const many = readPage(`<h1>${'<b>x</b>'.repeat(3000)}</h1>${'<link rel="canonical" href="/a">'.repeat(200)}${`<h2>Is it ${'very '.repeat(300)}good?</h2>`.repeat(900)}<a href="/about/${'a'.repeat(5000)}">About</a>`, { url: HOME });
  assert.ok(many.h1.length <= 200 && many.canonicals.length <= 20 && many.questions.length <= 20);
  assert.equal(many.links.about, null, 'an address of 5,000 characters is not opened');
  assert.ok(JSON.stringify(many).length < 400000);
});

test('words at the edge of two elements stay two words', () => {
  const p = readPage('<body><ul><li>Leaks</li><li>Drains</li></ul><script>var a = 1</script><style>b{}</style><p>One<br>two</p><svg><text>no</text></svg><i>th</i><i>ree</i></body>', { url: HOME });
  assert.equal(p.text, 'Leaks Drains One two three');
  assert.equal(p.words, 5);
});
