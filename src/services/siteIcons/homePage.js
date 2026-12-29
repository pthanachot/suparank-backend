'use strict';

/**
 * What the home page of a website says about itself: its icons and its name.
 * Read from the head only, with a small tag reader that takes the same time for
 * any input. The fetch is the safe one of the free tools (no private address,
 * limits per website) and keeps to robots.txt as our bot.
 *
 *  readHome(site) -> { ok, blocked, unused, url, site, title, names, icons, parked }
 */

const { fetchUrl: safeFetch } = require('../publicFetch/fetcher');
const { assertAllowed } = require('../publicFetch/robots');
const { MESSAGES } = require('../publicFetch/errors');
const { siteOf } = require('./domains');

const MAX_HTML = 600 * 1024;
const TIMEOUT_MS = 10 * 1000;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', middot: '\u00b7', bull: '\u2022', rsquo: '\u2019', lsquo: '\u2018', reg: '\u00ae', trade: '\u2122', copy: '\u00a9', raquo: '\u00bb', laquo: '\u00ab', eacute: '\u00e9' };
const decode = (text) => text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) => {
  if (name) return NAMED[name.toLowerCase()] ?? all;
  const code = dec ? Number(dec) : parseInt(hex, 16);
  return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all;
});
const tidy = (text) => decode(text).replace(/\s+/g, ' ').trim().slice(0, 300);

function attributes(text) {
  const out = {};
  for (const m of text.matchAll(/([a-z][a-z0-9:_-]{0,40})\s{0,20}=\s{0,20}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const key = m[1].toLowerCase();
    if (!(key in out)) out[key] = decode(m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  return out;
}

/** The biggest side named in sizes="32x32 16x16"; null when it says nothing. */
function sideOf(sizes) {
  const sides = [...String(sizes || '').matchAll(/(\d{1,4})x\d{1,4}/gi)].map((m) => Number(m[1]));
  return sides.length ? Math.max(...sides) : null;
}

/** { title, names, icons } of a page. icons: [{ url, side }]. */
function parseHead(html, pageUrl) {
  // The first real tag of the body ends it. A page without a head has its tags at the top.
  const end = html.search(/<\/head\b|<body\b/i);
  const head = end > 0 ? html.slice(0, end) : html.slice(0, 200 * 1024);
  const out = { title: '', names: [], icons: [] };
  let base = pageUrl;
  for (const m of head.matchAll(/<(title|meta|link|base)\b([^<>]*)>/gi)) {
    const tag = m[1].toLowerCase();
    if (tag === 'title') {
      if (!out.title) out.title = tidy(head.slice(m.index + m[0].length, m.index + m[0].length + 1000).split('<')[0]);
      continue;
    }
    const a = attributes(m[2]);
    if (tag === 'base') {
      try { base = new URL(a.href, pageUrl).href; } catch { /* the page's own address stays */ }
    } else if (tag === 'meta') {
      const name = (a.property || a.name || '').toLowerCase();
      if (['og:site_name', 'application-name', 'apple-mobile-web-app-title'].includes(name) && a.content) out.names.push(tidy(a.content));
    } else if (/(?:^|\s)(?:shortcut\s+)?(?:icon|apple-touch-icon(?:-precomposed)?)(?:\s|$)/i.test(a.rel || '') && a.href) {
      // An icon for dark pages is often white. An SVG can hold script.
      if (/dark/i.test(a.media || '') || /svg/i.test(a.type || '') || /\.svg(?:$|[?#])/i.test(a.href) || !/^(?:https?:|\/|\.|[\w-]+[./])/i.test(a.href) || /^data:/i.test(a.href)) continue;
      const touch = /apple/i.test(a.rel);
      try { out.icons.push({ url: new URL(a.href, base).href, side: sideOf(a.sizes) ?? (touch ? 180 : 32) }); } catch { /* not an address */ }
    }
  }
  return out;
}

// Pages and hosts that sell a name or only hold it.
const MARKETS = new Set(['hugedomains.com', 'dan.com', 'sedo.com', 'afternic.com', 'godaddy.com', 'undeveloped.com', 'brandbucket.com', 'squadhelp.com', 'atom.com', 'buydomains.com', 'domainmarket.com', 'namecheap.com', 'porkbun.com', 'spaceship.com', 'parkingcrew.net', 'bodis.com', 'perfectdomain.com', 'efty.com', 'domain.com', 'name.com', 'dynadot.com', 'epik.com', 'above.com', 'uniregistry.com', 'saw.com', 'grit.com', 'venture.com']);
const FOR_SALE = /domain (?:name )?(?:is |may be |could be )?(?:for sale|available|parked)|buy this domain|this domain|domain for sale|parked (?:free|domain|page)|make an offer on|inquire about this|coming soon|under construction|website is (?:almost|currently)|future home of|account suspended|default (?:web )?(?:site )?page|welcome to nginx|index of \/|site not found|just a moment|access denied|attention required|are you a robot|security check/i;

/**
 * @param {string} site registrable name
 * @returns ok: the page was read. blocked: robots.txt keeps us out. unused:
 *   there is no such name. site: where it led to in the end.
 */
async function readHome(site, { fetchUrl = safeFetch, prefixes = ['https://', 'https://www.'] } = {}) {
  let blocked = false;
  let unused = true; // the name leads nowhere
  for (const prefix of prefixes) {
    const url = `${prefix}${site}/`;
    const res = await fetchUrl(url, { maxBytes: MAX_HTML, timeoutMs: TIMEOUT_MS, beforeHop: (hop, signal) => assertAllowed(hop, signal) });
    if (res.error) {
      if (res.error.message !== MESSAGES.DNS) unused = false;
      if (res.error.code === 'ROBOTS') { blocked = true; break; }
      continue;
    }
    unused = false;
    if (res.status !== 200 || !/html/i.test(res.contentType || 'text/html')) break; // it answered: "www." says the same
    const html = res.body.toString('utf8');
    const head = parseHead(html, res.finalUrl);
    const finalSite = siteOf(res.finalUrl);
    // A small page is read whole: a page that sells the name says so in its text.
    const words = `${head.title} ${html.length < 30_000 ? html.replace(/<[^<>]*>/g, ' ') : ''}`;
    return { ok: true, blocked: false, unused: false, url: res.finalUrl, site: finalSite, ...head, parked: MARKETS.has(finalSite) && finalSite !== site ? true : FOR_SALE.test(words) };
  }
  return { ok: false, blocked, unused, url: null, site: null, title: '', names: [], icons: [], parked: false };
}

module.exports = { readHome, parseHead, MARKETS };
