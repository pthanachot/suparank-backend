'use strict';

/**
 * publicFetch: reads public web pages for the free SEO tools.
 *
 *   readPages(urls, { as, want, obeyRobots })  PageFacts per URL, same order
 *   readStatuses(urls, { obeyRobots })         UrlStatus per URL, same order
 *   readSite(site)                             robots.txt, llms.txt, sitemaps
 *   readSitemap(url)                           one sitemap file
 *
 * Field names are the frontend's (lib/freeTools/types.ts). Change both.
 * Nothing here throws for a page that fails: the failure is in its `error`.
 * Every call ends within CALL_DEADLINE_MS. URLs that did not finish by then
 * get a TIMEOUT error. `unused` says how many URLs never left our server, so
 * the caller can give their units back. `visitor` (all four): who asked, so
 * that slots and parse workers are shared fairly.
 */
const net = require('net');
const { fetchUrl, checkUrl, timer, decodeHeader, LIMITS } = require('./fetcher');
const { AGENT_IDS } = require('./agents');
const { PublicFetchError, MESSAGES } = require('./errors');
const { emptyFacts, emptyParts, linkHeaderFacts, noindexOf } = require('./parsePage');
const { parseInWorker } = require('./parserPool');
const robots = require('./robots');
const sitemap = require('./sitemap');
const { detectBotProtection } = require('../botProtection');

const PAGE_PARTS = Object.freeze(['headings', 'links', 'text', 'jsonld', 'images']);
const SHOWN_HEADERS = ['x-robots-tag', 'link', 'content-language', 'last-modified', 'cache-control', 'content-type', 'server'];
const STATUS_BODY_BYTES = 1024 * 1024;
const PARSE_SAFETY_MS = 1000;
const GUESSED_SITEMAPS = ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml', '/sitemap-index.xml', '/sitemap.xml.gz'];
const MAX_SITEMAP_CHECKS = 5;
const SITE_REQUESTS = 40; // redirects included. An honest site needs about 15.
const CALL_FACTS_CHARS = 12_000_000; // all pages of one call together. Ten honest pages are far below 5 million.

/** Each X-Robots-Tag header by itself: a bot name in one says nothing about the next. */
const robotsLines = (res) => [].concat(res.headersDistinct['x-robots-tag'] || res.headers['x-robots-tag'] || []);

const linkHeaderOf = (res) => decodeHeader(String(res.headers.link || ''));

/** The headers a tool may show. Several lines of one header are joined with a comma, but X-Robots-Tag keeps one per line. */
function shownHeaders(res) {
  const out = {};
  for (const name of SHOWN_HEADERS) {
    const v = name === 'x-robots-tag' ? robotsLines(res).join('\n') || undefined : res.headers[name];
    if (v !== undefined) out[name] = decodeHeader(Array.isArray(v) ? v.join(', ') : String(v)).slice(0, 4000);
  }
  return out;
}

/**
 * A challenge or a block page, so we did not see the real one. A plain 403 or
 * 429 counts: whatever the reason, this server refused our visit.
 */
function isBlocked(res) {
  if (res.error || !res.status) return false;
  if (res.status === 403 || res.status === 429) return true;
  return !!detectBotProtection(res.status, { get: (k) => res.headers[k] }, res.body.subarray(0, 30_000).toString('utf8'));
}

/** Reads the page in the worker, but never past the call's deadline: then the worker drops it too. */
async function parseBefore(signal, input, { visitor, room }) {
  const late = new AbortController();
  let timeout;
  // The download may finish right at the deadline: the page still gets a moment to be read.
  const onAbort = () => { timeout = setTimeout(() => late.abort(), PARSE_SAFETY_MS); };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await parseInWorker(input, { signal: late.signal, visitor, room });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
}

/** 0 when no page answered: after a redirect whose target failed, `res.status` is still the redirect's own. */
const answeredStatus = (res) => {
  const last = res.hops[res.hops.length - 1];
  return last && last.location === null ? res.status : 0;
};

async function readOne(url, { as, want = [], obeyRobots, signal, visitor, room, headOnly = false }) {
  const res = await fetchUrl(url, {
    as,
    signal,
    visitor,
    maxBytes: headOnly ? STATUS_BODY_BYTES : LIMITS.MAX_BODY_BYTES,
    beforeHop: obeyRobots ? (hop, hopSignal) => robots.assertAllowed(hop, hopSignal, visitor) : null,
    // A PDF or an image: its status and headers are all we need.
    wantBody: ({ contentType }) => !/^\s*(?:image|audio|video|font)\/|^\s*application\/(?:pdf|zip|gzip|x-gzip|msword|vnd\.)/i.test(contentType),
  });
  const base = {
    requestedUrl: res.requestedUrl,
    finalUrl: res.finalUrl,
    status: answeredStatus(res),
    hops: res.hops,
    error: res.error,
    blocked: isBlocked(res),
    ms: res.ms,
  };
  let facts = null;
  if (!res.error) {
    try {
      facts = await parseBefore(signal, {
        bytes: res.body, contentType: res.contentType, finalUrl: res.finalUrl, linkHeader: linkHeaderOf(res), want, headOnly,
      }, { visitor, room });
      if (!facts.isHtml) base.error = new PublicFetchError('NOT_HTML');
    } catch (err) {
      base.error = err instanceof PublicFetchError ? err : new PublicFetchError('NETWORK');
    }
  }
  return { res, base, facts };
}

const errorJson = (e) => (e ? { code: e.code, message: e.message } : null);

async function readPage(url, opts) {
  const { res, base, facts } = await readOne(url, opts);
  const { isHtml, ...rest } = facts || { ...emptyFacts(), ...linkHeaderFacts(linkHeaderOf(res), res.finalUrl), ...emptyParts(opts.want) };
  return {
    page: {
      ...base,
      error: errorJson(base.error),
      contentType: res.contentType.slice(0, 200),
      bytes: res.bytes,
      truncated: res.truncated,
      headers: shownHeaders(res),
      ...rest,
    },
    notStarted: !!(res.error && res.error.notStarted),
  };
}

/** The canonical a crawler would use: the first usable one. */
const firstCanonical = (list) => (list.find((c) => c.href && c.inHead) || {}).href || null;

async function readStatus(url, opts) {
  const { res, base, facts } = await readOne(url, { ...opts, headOnly: true });
  // A block page says noindex about itself, not about the page behind it.
  const known = !res.error && !base.blocked;
  const noindexFrom = !known ? null : noindexOf({ metaRobots: facts ? facts.metaRobots || [] : [], robotsHeader: robotsLines(res) });
  // A PDF is a fine answer to "does this address work": no error here.
  const error = base.error && base.error.code === 'NOT_HTML' ? null : base.error;
  return {
    page: {
      url: base.requestedUrl, finalUrl: base.finalUrl, status: base.status, hops: base.hops, error: errorJson(error), blocked: base.blocked,
      noindex: noindexFrom !== null, noindexFrom, canonical: known && facts ? firstCanonical(facts.canonicals) : null, ms: base.ms,
    },
    notStarted: !!(res.error && res.error.notStarted),
  };
}

async function readMany(urls, read, { deadlineMs = LIMITS.CALL_DEADLINE_MS, signal: parent, visitor = '' } = {}) {
  const clock = timer(deadlineMs, parent);
  const call = { signal: clock.signal, visitor, room: { left: CALL_FACTS_CHARS } };
  try {
    const answers = await Promise.all(urls.map((u) => read(u, call)));
    return { results: answers.map((a) => a.page), unused: answers.filter((a) => a.notStarted).length };
  } finally {
    clock.stop();
  }
}

const readPages = (urls, { as = 'bot', want = [], obeyRobots = false, ...call } = {}) =>
  readMany(urls, (u, own) => readPage(u, { as, want, obeyRobots, ...own }), call);

const readStatuses = (urls, { obeyRobots = false, ...call } = {}) =>
  readMany(urls, (u, own) => readStatus(u, { obeyRobots, ...own }), call);

// ─── One site ───────────────────────────────────────────────────────────────

/** "example.com", "https://example.com/page" -> the home page address. null when it is not a public address. */
function homeUrl(site) {
  const raw = String(site || '').trim();
  try {
    const u = checkUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return `${u.origin}/`;
  } catch {
    return null;
  }
}

/**
 * Do two hosts belong to one owner, as far as their names say? The last two
 * labels must be the same, or three for names like example.co.uk.
 */
function sameSite(a, b) {
  const owner = (host) => {
    const labels = host.toLowerCase().replace(/\.$/, '').split('.');
    const country = labels.length > 2 && labels[labels.length - 1].length === 2 && /^(?:com?|net|org|gov|edu|ac|or|ne|go|gob|gouv|mil|sch|nom|ltd|plc|me|web|in|biz|info)$/.test(labels[labels.length - 2]);
    return net.isIP(host) ? host : labels.slice(country ? -3 : -2).join('.');
  };
  return owner(a) === owner(b);
}

async function checkSitemap(url, call) {
  const res = await fetchUrl(url, {
    ...call,
    accept: 'application/xml,text/xml,*/*;q=0.8',
    maxBytes: 64 * 1024,
    timeoutMs: 10_000,
    bodyOptions: () => ({ sniffGzip: true, keepPartial: true }),
  });
  const status = answeredStatus(res);
  return { status, finalUrl: res.finalUrl, ok: status >= 200 && status < 300 && !isBlocked(res) && sitemap.looksLikeSitemap(res.body) };
}

async function readLlms(origin, call) {
  const url = `${origin}/llms.txt`;
  const res = await fetchUrl(url, { accept: 'text/plain,text/markdown,*/*;q=0.8', maxBytes: 512 * 1024, timeoutMs: 8000, ...call });
  const status = answeredStatus(res);
  const text = res.body.toString('utf8').replace(/^\ufeff/, '');
  // Many sites answer every unknown address with a web page and status 200.
  const isPage = /text\/html/i.test(res.contentType) || /^\s*<(?:!doctype|html|head|body)/i.test(text.slice(0, 500));
  const present = status >= 200 && status < 300 && text.trim().length > 0 && !isPage;
  return { url, status, present, bytes: present ? res.bytes : 0, preview: present ? text.slice(0, 4000) : '' };
}

async function readSite(site, { deadlineMs = LIMITS.CALL_DEADLINE_MS, signal: parent, visitor = '' } = {}) {
  const input = String(site || '').trim();
  const empty = {
    site: input.slice(0, 300), origin: '', homeStatus: 0, error: null,
    robots: { url: '', status: 0, text: '', sitemaps: [], bots: {} },
    llmsTxt: { url: '', status: 0, present: false, bytes: 0, preview: '' },
    sitemaps: [], sitemapsNotChecked: [],
  };
  const start = homeUrl(input);
  if (!start) return { facts: { ...empty, error: { code: 'BAD_URL', message: MESSAGES.BAD_URL } }, notStarted: true };
  const clock = timer(deadlineMs, parent);
  const call = { signal: clock.signal, visitor, budget: { left: SITE_REQUESTS } };
  try {
    const open = (url) => fetchUrl(url, { ...call, wantBody: () => false });
    let home = await open(start);
    // The visitor typed a name, not a scheme: a site without https still counts.
    if (home.error && !home.hops.length && start.startsWith('https:') && ['REFUSED', 'TLS', 'NETWORK', 'TIMEOUT'].includes(home.error.code)) {
      const plain = await open(start.replace(/^https:/, 'http:'));
      if (!plain.error) home = plain;
    }
    const lastUrl = home.error ? start : home.finalUrl;
    const { origin } = new URL(lastUrl);
    const failed = (error) => ({
      facts: {
        ...empty, origin, error: error.toJSON(),
        robots: { ...empty.robots, url: `${origin}/robots.txt` },
        llmsTxt: { ...empty.llmsTxt, url: `${origin}/llms.txt` },
      },
      notStarted: error.notStarted,
    });
    if (home.error && home.error.code !== 'TOO_MANY_REDIRECTS') return failed(home.error);
    const [file, llmsTxt] = await Promise.all([robots.fetchRobots(origin, call), readLlms(origin, call)]);
    // We did not get to the file. "No answer" would read as "closed for every bot".
    if (robots.isOurs(file.error)) return { ...failed(file.error), notStarted: false };
    let rules;
    try {
      rules = await robots.readFile(file, origin, call);
    } catch (err) {
      return failed(err);
    }
    const listed = rules.sitemaps;
    const from = listed.length ? 'robots' : 'guess';
    // Anybody can write a stranger's address into a robots.txt of their own: we open only the site's own files.
    const candidates = listed.length
      ? listed.filter((url) => sameSite(new URL(url).hostname, new URL(origin).hostname)).slice(0, MAX_SITEMAP_CHECKS)
      : GUESSED_SITEMAPS.map((p) => origin + p);
    const checked = await Promise.all(candidates.map(async (url) => ({ url, ...(await checkSitemap(url, call)) })));
    const seen = new Set();
    const sitemaps = [];
    for (const { url, status, ok, finalUrl } of checked) {
      if (from === 'guess') {
        // Guesses that lead to the same file count once (WordPress plugins redirect one name to another).
        if (!ok || seen.has(finalUrl)) continue;
        seen.add(finalUrl);
      }
      sitemaps.push({ url, from, status, ok });
    }
    return {
      facts: {
        site: empty.site,
        origin,
        homeStatus: answeredStatus(home),
        error: home.error ? home.error.toJSON() : null,
        robots: { url: file.url, status: file.status, text: file.text, sitemaps: listed, bots: rules.bots },
        llmsTxt,
        sitemaps,
        sitemapsNotChecked: listed.filter((url) => !candidates.includes(url)),
      },
      notStarted: false,
    };
  } finally {
    clock.stop();
  }
}

async function readSitemap(url, { deadlineMs = LIMITS.CALL_DEADLINE_MS, signal: parent, ...rest } = {}) {
  const clock = timer(deadlineMs, parent);
  try {
    return await sitemap.readSitemap(url, { signal: clock.signal, ...rest });
  } finally {
    clock.stop();
  }
}

/** Could we even try this address? No network. The units of one that fails this are never taken. */
function isFetchable(url) {
  try { checkUrl(url); return true; } catch { return false; }
}

module.exports = { readPages, readStatuses, readSite, readSitemap, homeUrl, isFetchable, AGENT_IDS, PAGE_PARTS, LIMITS };
