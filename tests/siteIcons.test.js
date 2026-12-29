'use strict';
/**
 * Logos of websites in reports and dashboards (services/siteIcons): which
 * pictures are taken, which website a brand name leads to, what an answer holds
 * and what happens in the background, the stored rows and the public address.
 * No network: every fetch is a fake. In-memory MongoDB for the last part.
 *   node --test tests/siteIcons.test.js
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

process.env.NODE_ENV = 'test';
delete process.env.SITE_ICONS;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const siteIcons = require('../src/services/siteIcons');
const { siteOf, brandKey, siteInName } = require('../src/services/siteIcons/domains');
const { readImage, MAX_BYTES } = require('../src/services/siteIcons/images');
const { fetchIcon } = require('../src/services/siteIcons/fetchIcon');
const { parseHead } = require('../src/services/siteIcons/homePage');
const { findBrandSite, isDistinct } = require('../src/services/siteIcons/brandSite');
const { KNOWN } = require('../src/services/siteIcons/knownBrands');
const { createWork } = require('../src/services/siteIcons/work');
const { mongoStore } = require('../src/services/siteIcons/store');
const { MESSAGES } = require('../src/services/publicFetch/errors');
const SiteIcon = require('../src/models/SiteIcon');
const BrandSite = require('../src/models/BrandSite');

/** A real PNG of one colour, RGBA. */
function png(side, [r, g, b, a] = [200, 30, 30, 255], height = side) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(side * 4, Buffer.from([r, g, b, a]))]);
  const data = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
}

/** A made-up internet: { 'https://a.example/': '<html>' | Buffer | { status, to } }. Unknown hosts do not exist. */
function web(pages) {
  const asked = [];
  const hosts = new Set(Object.keys(pages).map((u) => new URL(u).host));
  const fetchUrl = async (url) => {
    asked.push(url);
    let page = pages[url];
    let finalUrl = url;
    if (page && page.to) { finalUrl = page.to; page = pages[page.to]; }
    const out = { finalUrl, status: 404, error: null, contentType: 'text/html', body: Buffer.alloc(0), truncated: false };
    if (page === undefined) return hosts.has(new URL(url).host) ? out : { ...out, status: 0, error: { code: 'DNS', message: MESSAGES.DNS } };
    if (page.error) return { ...out, status: 0, error: { code: page.error, message: page.error } };
    if (Buffer.isBuffer(page)) return { ...out, status: 200, contentType: 'image/png', body: page };
    return typeof page === 'string' ? { ...out, status: 200, body: Buffer.from(page) } : { ...out, status: page.status };
  };
  return { fetchUrl, asked };
}
const home = (title, head = '') => `<html><head><title>${title}</title>${head}</head><body>${'text '.repeat(10)}</body></html>`;
const google = (domain) => `https://www.google.com/s2/favicons?domain=${domain}&sz=64`;

describe('names', () => {
  it('a website is its registrable name, and shared hosts have many owners', () => {
    assert.equal(siteOf('https://docs.Example.co.uk/x?y=1'), 'example.co.uk');
    assert.equal(siteOf('www.example.com'), 'example.com');
    assert.equal(siteOf('shop.example.com.au'), 'example.com.au');
    assert.equal(siteOf('anna.github.io'), 'anna.github.io');
    assert.equal(siteOf('github.io'), 'github.io');
    for (const bad of ['com.au', 'localhost', '127.0.0.1', '[::1]', '', null, 'not a site', 'https://user:x@/']) assert.equal(siteOf(bad), null, String(bad));
  });

  it('one spelling per brand', () => {
    for (const name of ['HubSpot', 'Hub Spot', 'HubSpot CRM', 'hubspot, Inc.', 'HubSpot.com']) assert.equal(brandKey(name), 'hubspot', name);
    assert.equal(brandKey("Domino's"), 'dominos');
    assert.equal(siteInName('Booking.com'), 'booking.com');
    assert.equal(siteInName('Dr. Smith'), null);
  });
});

describe('pictures', () => {
  it('takes a small picture and says what it is by its bytes', () => {
    assert.deepEqual(readImage(png(64)), { mime: 'image/png', width: 64, height: 64 });
  });

  it('refuses everything else', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const html = Buffer.from(`<!doctype html>${' '.repeat(100)}`);
    for (const [what, bytes] of Object.entries({
      svg, html, 'a counting pixel': png(1), 'a wide banner': png(120, undefined, 20), 'white on nothing': png(64, [255, 255, 255, 0]),
      'a white logo': png(64, [255, 255, 255, 255]), 'too heavy': Buffer.concat([png(64), Buffer.alloc(MAX_BYTES)]), cut: png(64).subarray(0, 60), text: 'x',
    })) assert.equal(readImage(bytes), null, what);
  });
});

describe('the icon of a website', () => {
  const PAGE = 'https://acme.example/';

  it('reads the icons of the head: no SVG, no icon for dark pages, a base address counts', () => {
    const { icons, title, names } = parseHead(`<head><base href="/static/"><title>Acme &amp; Co | Shoes</title><meta property="og:site_name" content="Acme">
      <link rel="icon" href="a.svg"><link rel="icon" type="image/svg+xml" href="b"><link rel="icon" media="(prefers-color-scheme: dark)" href="c.png">
      <link rel="mask-icon" href="d.png"><link rel="icon" href="data:image/png;base64,xx"><link rel="shortcut icon" href="e.png" sizes="16x16 48x48"><link rel=apple-touch-icon href=f.png></head>
      <body><link rel="icon" href="late.png"></body>`, PAGE);
    assert.deepEqual(icons, [{ url: `${PAGE}static/e.png`, side: 48 }, { url: `${PAGE}static/f.png`, side: 180 }]);
    assert.equal(title, 'Acme & Co | Shoes');
    assert.deepEqual(names, ['Acme']);
  });

  it('the best size first, then /favicon.ico, then Google, which gets the name only', async () => {
    const links = '<link rel="icon" href="/16.png" sizes="16x16"><link rel="icon" href="/96.png" sizes="96x96"><link rel="icon" href="/512.png" sizes="512x512">';
    const all = { [PAGE]: home('Acme', links), [`${PAGE}16.png`]: png(16), [`${PAGE}96.png`]: png(96), [`${PAGE}512.png`]: png(512) };
    const one = web(all);
    const got = await fetchIcon('acme.example', one);
    assert.deepEqual([got.status, got.icon.source, one.asked], ['ok', 'page', [PAGE, `${PAGE}96.png`]]);
    assert.match(got.icon.key, siteIcons.KEY_RE);

    const two = await fetchIcon('acme.example', web({ [PAGE]: home('Acme'), [`${PAGE}favicon.ico`]: png(32) }));
    assert.equal(two.icon.source, 'favicon');
    const three = web({ [PAGE]: { status: 403 }, [google('acme.example')]: png(64) });
    assert.equal((await fetchIcon('acme.example', three)).icon.source, 'google');
    assert.equal(three.asked.at(-1), google('acme.example'));
  });

  it('nothing usable: "none" when the site answered, "failed" when it did not', async () => {
    assert.deepEqual(await fetchIcon('acme.example', web({ [PAGE]: home('Acme'), [`${PAGE}favicon.ico`]: png(1) })), { status: 'none', icon: null });
    assert.deepEqual(await fetchIcon('acme.example', web({ [PAGE]: { error: 'TIMEOUT' } })), { status: 'failed', icon: null });
  });

  it('the stand-in of a website builder and the logo of who sells the name are not taken', async () => {
    const wp = `${PAGE}wp-includes/images/w-logo-blue-white-bg.png`;
    assert.equal((await fetchIcon('acme.example', web({ [PAGE]: home('Acme'), [`${PAGE}favicon.ico`]: { to: wp }, [wp]: png(80) }))).status, 'none');
    const shop = 'https://www.hugedomains.com/x';
    const sold = web({ [PAGE]: { to: shop }, [shop]: home('acme.example is for sale', '<link rel="icon" href="/i.png" sizes="96x96">'), 'https://www.hugedomains.com/i.png': png(96), [google('acme.example')]: png(64) });
    assert.deepEqual(await fetchIcon('acme.example', sold), { status: 'none', icon: null });
  });
});

describe('the website of a brand', () => {
  const find = async (name, pages) => (await findBrandSite(name, web(pages))).domain;

  it('takes the website that says exactly this name', async () => {
    assert.equal(await find('Zorbly', { 'https://zorbly.com/': home('Invoices in minutes | Zorbly') }), 'zorbly.com');
    assert.equal(await find('Zorbly', { 'https://zorbly.com/': home('Welcome', '<meta property="og:site_name" content="ZORBLY">') }), 'zorbly.com');
    assert.equal(await find('Peec AI', { 'https://peec.ai/': home('Peec AI - AI search analytics') }), 'peec.ai');
  });

  it('leaves it open when it is not certain', async () => {
    const says = home('Zorbly | Invoices');
    for (const [why, pages] of Object.entries({
      'the page says another name': { 'https://zorbly.com/': home('Zorbly Bakery | Bread') },
      'an empty shell': { 'https://zorbly.com/': home('zorbly.com') },
      'the name is for sale': { 'https://zorbly.com/': home('Zorbly | This domain is for sale') },
      'it leads to another company': { 'https://zorbly.com/': { to: 'https://bigcorp.example/' }, 'https://bigcorp.example/': says },
      'a second owner': { 'https://zorbly.com/': says, 'https://zorbly.io/': home('Zorbly Games') },
      'a second owner on .org': { 'https://zorbly.com/': says, 'https://zorbly.org/': home('Zorbly Foundation') },
      'the .com is used by somebody we cannot read': { 'https://zorbly.com/': { status: 403 }, 'https://zorbly.io/': says },
      'only another ending': { 'https://zorbly.io/': says },
    })) assert.equal(await find('Zorbly', pages), null, why);
  });

  it('the site of a country is the same company', async () => {
    assert.equal(await find('Zorbly', { 'https://zorbly.com/': { to: 'https://www.zorbly.co.th/' }, 'https://www.zorbly.co.th/': home('Zorbly | Invoices') }), 'zorbly.com');
  });

  it('a name that many companies share is never looked for', async () => {
    const shared = ['Delta', 'Mercury', 'Apex', 'GreenLeaf', 'BrightSmile', 'SilverLine', 'Bright Smile Dental', 'Smith Law Group', 'Morgan & Morgan', 'Rossi', 'Kensington', 'Lumina', 'Terra', 'ABC', 'AI', 'Nguyen Law', 'Nakamura Sushi', 'Kinetik', 'Luminar', 'Centrica', 'Aventura', 'Odessa', 'Esprit', 'Yara'];
    for (const name of shared) {
      const net = web({});
      assert.equal(isDistinct(name), false, name);
      assert.deepEqual(await findBrandSite(name, net), { domain: null, sure: true }, name);
      assert.equal(net.asked.length, 0, name);
    }
  });

  it('a website that did not answer is asked again soon', async () => {
    assert.deepEqual(await findBrandSite('Zorbly', web({ 'https://zorbly.com/': { error: 'TIMEOUT' }, 'https://www.zorbly.com/': { error: 'TIMEOUT' } })), { domain: null, sure: false });
  });

  it('the list of known brands is clean', () => {
    for (const [key, site] of KNOWN) assert.deepEqual([brandKey(key), siteOf(site)], [key, site]);
  });

  it('a known brand needs no lookup, also with "&", an accent mark or a hyphen in its name', async () => {
    const wanted = { BigCommerce: 'bigcommerce.com', 'H&M': 'hm.com', 'H&R Block': 'hrblock.com', "Levi's": 'levi.com', 'Chick-fil-A': 'chick-fil-a.com', 'Mercedes-Benz': 'mercedes-benz.com', 'L.L.Bean': 'llbean.com', 'Zoho CRM': 'zoho.com', '1Password': '1password.com', 'Estée Lauder': 'esteelauder.com', 'RE/MAX': 'remax.com' };
    for (const [name, site] of Object.entries(wanted)) {
      const net = web({});
      assert.deepEqual([(await findBrandSite(name, net)).domain, net.asked.length], [site, 0], name);
    }
    // Two well-known owners each: they stay out of the list.
    for (const name of ['Delta', 'Apollo', 'Headspace', 'Peloton', 'Mercury']) assert.equal(KNOWN.has(brandKey(name)), false, name);
  });

  it('a cited website with the name of the brand wins, unless two companies carry it', () => {
    const cited = (name, list, own = null) => siteIcons.citedSite(brandKey(name), list, own);
    assert.equal(cited('Mercury', ['blog.mercury.com', 'nytimes.com']), 'mercury.com');
    assert.equal(cited('Acme', ['acme.de', 'acme.com']), 'acme.com');
    assert.equal(cited('Apollo', ['apollo.io', 'apollo.com']), null);
    assert.equal(cited('Acme', ['acme.wordpress.com']), null, 'a shared host');
    assert.equal(cited('Acme', ['acme.com'], 'acme.com'), null, 'the client itself');
  });
});

/** The store as a plain object. */
function memoryStore({ icons = [], brands = [] } = {}) {
  const [iconRows, brandRows] = [new Map(icons.map((r) => [r.domain, r])), new Map(brands.map((r) => [r.name, r]))];
  const store = {
    iconRows, brandRows, reads: 0,
    ready: () => true,
    icons: async (list) => { store.reads += 1; return list.flatMap((d) => iconRows.get(d) || []); },
    iconByKey: async (key) => [...iconRows.values()].find((r) => r.key === key) || null,
    claimIcon: async () => true,
    saveIcon: async (domain, { status, icon, nextAt }) => { iconRows.set(domain, { domain, status, key: icon?.key || null, nextAt, claimedUntil: new Date(0) }); },
    brands: async (list) => list.flatMap((n) => brandRows.get(n) || []),
    claimBrand: async () => true,
    saveBrand: async (name, { domain, nextAt }) => { brandRows.set(name, { name, domain, nextAt, claimedUntil: new Date(0) }); },
  };
  return store;
}
const LATER = new Date(Date.now() + 1e9);
const stored = (domain, key, nextAt = LATER) => ({ domain, status: 'ok', key: key.repeat(32), nextAt, claimedUntil: new Date(0) });
const url = (key) => `/api/public/site-icons/${key.repeat(32)}`;
const quiet = { icon() {}, brand() {} };

describe('what an answer holds', () => {
  it('stored icons only, by the names that were asked, from one read', async () => {
    const store = memoryStore({ icons: [stored('acme.com', 'a'), { ...stored('none.com', 'b'), status: 'none', key: null }] });
    const queued = [];
    const api = siteIcons.createSiteIcons({ store, work: { ...quiet, icon: (d) => queued.push(d) } });
    assert.deepEqual(await api.iconsFor(['Blog.Acme.com', 'acme.com', 'none.com', 'new.com', 'bad', null]), { 'blog.acme.com': url('a'), 'acme.com': url('a') });
    assert.equal(store.reads, 1);
    assert.deepEqual(queued, ['new.com']);
  });

  it('an old icon stays while it is fetched again', async () => {
    const queued = [];
    const api = siteIcons.createSiteIcons({ store: memoryStore({ icons: [stored('acme.com', 'a', new Date(0))] }), work: { ...quiet, icon: (d) => queued.push(d) } });
    assert.deepEqual(await api.iconsFor(['acme.com']), { 'acme.com': url('a') });
    assert.deepEqual(queued, ['acme.com']);
  });

  it('a database that is slow or broken costs the icons, never the answer', async () => {
    const slow = siteIcons.createSiteIcons({ store: { ...memoryStore(), icons: () => new Promise((resolve) => { setTimeout(resolve, 300, [stored('acme.com', 'a')]); }) }, work: quiet, waitMs: 20 });
    assert.deepEqual(await slow.iconsFor(['acme.com']), {});
    const broken = siteIcons.createSiteIcons({ store: { ...memoryStore(), icons: async () => { throw new Error('gone'); } }, work: quiet });
    assert.deepEqual(await broken.iconsFor(['acme.com']), {});
  });

  it('SITE_ICONS=off: no address, no read, no picture', async () => {
    const store = memoryStore({ icons: [stored('acme.com', 'a')] });
    const api = siteIcons.createSiteIcons({ store, work: quiet });
    process.env.SITE_ICONS = 'off';
    try {
      assert.deepEqual(await api.iconsFor(['acme.com']), {});
      assert.deepEqual(await api.sitesOfBrands(['Slack']), {});
      assert.equal(await api.readIcon('a'.repeat(32)), null);
      assert.equal(store.reads, 0);
    } finally { delete process.env.SITE_ICONS; }
  });

  it('dashboard rows: the client, a cited rival, a known one, a website; the hint stays inside', async () => {
    const store = memoryStore({ icons: [stored('acme.com', 'a'), stored('mercury.com', 'b'), stored('slack.com', 'c'), stored('reddit.com', 'd')] });
    const api = siteIcons.createSiteIcons({ store, work: quiet });
    const results = {
      brands: { rows: [
        { key: 'own', label: 'Acme', meta: { own: true, site: 'acme.com' } }, { key: '1', label: 'Mercury', meta: { site: 'mercury.com' } },
        { key: '2', label: 'Slack' }, { key: '3', label: 'Delta' }, { key: '4', label: 'Unknown', meta: { site: 'unknown.com' } },
      ] },
      sites: { rows: [{ key: 'www', label: 'old.reddit.com', meta: { questions: 2 } }] },
      other: { rows: [{ key: 'x', label: 'reddit.com' }] },
    };
    const before = structuredClone(results);
    const out = await api.withRowIcons(results, [{ id: 'brands', dimension: 'ai.brand' }, { id: 'sites', dimension: 'ai.domain' }, { id: 'other', dimension: 'gsc.query' }]);
    assert.deepEqual(out.brands.rows.map((r) => r.meta), [{ own: true, icon: url('a') }, { icon: url('b') }, { icon: url('c') }, undefined, undefined]);
    assert.deepEqual(out.sites.rows[0].meta, { questions: 2, icon: url('d') });
    assert.equal(out.other, results.other);
    assert.deepEqual(results, before, 'kept answers are not changed');
  });

  it('a report: brands and websites it names, the client by its own website', async () => {
    const store = memoryStore({ icons: [stored('acme.com', 'a'), stored('mercury.com', 'b'), stored('reddit.com', 'd'), stored('slack.com', 'c')] });
    const api = siteIcons.createSiteIcons({ store, work: quiet });
    const report = { period: '2026-11', tracker: {
      monitorsDetail: [{ name: 'Acme', domain: 'https://www.acme.com', brandName: 'Acme Shoes' }],
      competitors: [{ name: 'Acme Shoes', isOwn: true }, { name: 'Mercury', isOwn: false }, { name: 'Delta', isOwn: false }],
      sources: { rows: [{ domain: 'mercury.com' }, { domain: 'reddit.com' }, { domain: 'acme.com', isOwn: true }] },
      highlights: [{ kind: 'competitor', competitor: 'Slack' }], promptsDetail: { rows: [{ instead: { name: 'Mercury' } }, { instead: null }] },
    } };
    const out = await api.withSiteIcons(report);
    assert.deepEqual(out.siteIcons, {
      'mercury.com': url('b'), 'reddit.com': url('d'), 'acme.com': url('a'), 'https://www.acme.com': url('a'), 'acme shoes': url('a'), mercury: url('b'), slack: url('c'),
    });
    assert.equal(report.siteIcons, undefined);
    const plain = { period: '2026-11', tracker: null };
    assert.equal(await api.withSiteIcons(plain), plain, 'nothing to show: no key');
  });
});

describe('a rival whose website is not among the top websites of a report', () => {
  const { _rivalSites } = require('../src/services/reportService');
  const answer = (...citedUrls) => ({ domain: 'acme.com', platforms: [{ platformId: 'chatgpt', citedUrls }] });

  it('is found in all links of the answers, never on the website of the client', () => {
    const entries = [answer('https://www.brightsmile.com/prices', 'https://acme.com/blog', 'not a link'), answer('https://reddit.com/r/x', 'https://folk.app/crm')];
    assert.deepEqual(_rivalSites(['BrightSmile', 'Folk', 'Acme', 'Nobody', ''], entries), [
      { name: 'BrightSmile', site: 'brightsmile.com' },
      { name: 'Folk', site: 'folk.app' },
    ]);
    assert.deepEqual(_rivalSites(['Folk'], [{ domain: 'acme.com' }]), []);
  });

  it('gets its logo, and the hint stays on the server, also with the logos off', async () => {
    const store = memoryStore({ icons: [stored('folk.app', 'f')] });
    const api = siteIcons.createSiteIcons({ store, work: quiet });
    const report = { tracker: { competitors: [{ name: 'Acme', isOwn: true }, { name: 'Folk', isOwn: false }], rivalSites: [{ name: 'Folk', site: 'folk.app' }, { name: 'Gone', site: 'gone.com' }] } };
    const shown = await api.withSiteIcons(report);
    assert.deepEqual(shown.siteIcons, { folk: `/api/public/site-icons/${'f'.repeat(32)}` });
    assert.equal(JSON.stringify(shown).includes('rivalSites'), false);
    assert.equal(report.tracker.rivalSites.length, 2); // the stored report is not changed
    process.env.SITE_ICONS = 'off';
    try {
      assert.equal(JSON.stringify(await api.withSiteIcons(report)).includes('rivalSites'), false);
    } finally {
      delete process.env.SITE_ICONS;
    }
  });
});

describe('in the background', () => {
  it('does nothing before start(), then looks once, finds the website and its icon', async () => {
    const store = memoryStore();
    const net = web({ 'https://zorbly.com/': home('Zorbly', '<link rel="icon" href="/i.png" sizes="96x96">'), 'https://zorbly.com/i.png': png(96) });
    const work = createWork({ store, fetchUrl: net.fetchUrl });
    const api = siteIcons.createSiteIcons({ store, work });
    assert.deepEqual(await api.sitesOfBrands(['Zorbly']), {});
    await work.settled();
    assert.equal(net.asked.length, 0);

    work.start();
    await Promise.all([api.sitesOfBrands(['Zorbly']), api.sitesOfBrands(['ZORBLY'])]);
    await work.settled();
    assert.deepEqual(await api.sitesOfBrands(['Zorbly']), { Zorbly: 'zorbly.com' });
    assert.ok((await api.iconsFor(['zorbly.com']))['zorbly.com']);
    assert.equal(net.asked.filter((u) => u.endsWith('i.png')).length, 1);
    const days = (row) => Math.round((row.nextAt - Date.now()) / 864e5);
    assert.deepEqual([days(store.iconRows.get('zorbly.com')), days(store.brandRows.get('zorbly'))], [30, 30]);
  });

  it('has a limit per day and in line', async () => {
    const store = memoryStore();
    const work = createWork({ store, fetchUrl: web({}).fetchUrl, perDay: 3, maxWaiting: 5 });
    work.start();
    for (let i = 0; i < 20; i += 1) work.icon(`site${i}.com`);
    assert.equal(work._state().waiting, 5);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(work._state().done, 3);
    assert.deepEqual([...store.iconRows.values()].map((r) => [r.status, Math.round((r.nextAt - Date.now()) / 864e5)]), Array(3).fill(['failed', 7]));
  });
});

describe('stored rows and the public address', () => {
  let server;
  let base;
  before(async () => {
    await connect();
    await Promise.all([SiteIcon.syncIndexes(), BrandSite.syncIndexes()]);
    const app = require('express')();
    app.use('/api/public', require('../src/routes/publicRoutes'));
    server = http.createServer(app).listen(0);
    await new Promise((resolve) => { server.once('listening', resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/public/site-icons/`;
  });
  after(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    await disconnect();
  });
  beforeEach(clear);

  const icon = { key: 'c'.repeat(32), mime: 'image/png', bytes: png(32), source: 'page' };

  it('one process gets the work, and a failed refresh keeps the picture', async () => {
    const now = new Date();
    const claims = await Promise.all(Array.from({ length: 8 }, () => mongoStore.claimIcon('acme.com', now)));
    assert.equal(claims.filter(Boolean).length, 1);
    await mongoStore.saveIcon('acme.com', { status: 'ok', icon, nextAt: LATER, now });
    assert.equal(await mongoStore.claimIcon('acme.com', new Date(+now + 1000)), false, 'not due');
    await mongoStore.saveIcon('acme.com', { status: 'failed', nextAt: LATER, now });
    assert.deepEqual(await siteIcons.iconsFor(['acme.com']), { 'acme.com': `${siteIcons.PATH}${icon.key}` });

    assert.equal(await mongoStore.claimIcon('new.com', now), true);
    await mongoStore.saveIcon('new.com', { status: 'failed', nextAt: LATER, now });
    assert.equal((await SiteIcon.findOne({ domain: 'new.com' }).lean()).status, 'failed');
    assert.deepEqual((await Promise.all([1, 2].map(() => mongoStore.claimBrand('zorbly', now)))).sort(), [false, true]);
  });

  it('gives the bytes with safe headers', async () => {
    await mongoStore.saveIcon('acme.com', { status: 'ok', icon, nextAt: LATER, now: new Date() });
    const res = await fetch(base + icon.key);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), icon.bytes);
    const headers = ['content-type', 'cache-control', 'x-content-type-options', 'content-security-policy', 'cross-origin-resource-policy'].map((h) => res.headers.get(h));
    assert.deepEqual(headers, ['image/png', 'public, max-age=604800, immutable', 'nosniff', "default-src 'none'; sandbox", 'cross-origin']);
  });

  it('is no proxy: a website, an address or an unknown key is a 404', async () => {
    for (const bad of ['acme.com', encodeURIComponent('https://acme.com/favicon.ico'), 'd'.repeat(32), 'C'.repeat(32), '..%2f..', '%00']) {
      const res = await fetch(base + bad);
      assert.equal(res.status, 404, bad);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
    }
    assert.equal(await SiteIcon.countDocuments(), 0, 'and asking stores nothing');
  });
});
