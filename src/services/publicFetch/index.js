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
 * the caller can give their units back.
 */
const { fetchUrl, checkUrl, timer, decodeHeader, LIMITS } = require('./fetcher');
const { AGENT_IDS } = require('./agents');
const { PublicFetchError, MESSAGES } = require('./errors');
const { emptyFacts, emptyParts, linkHeaderFacts, noindexOf } = require('./parsePage');
const { parseInWorker } = require('./parserPool');
const robots = require('./robots');
const sitemap = require('./sitemap');
const { detectBotProtection } = require('../sitemapCrawlerService')._internals;

const PAGE_PARTS = Object.freeze(['headings', 'links', 'text', 'jsonld', 'images']);
const SHOWN_HEADERS = ['x-robots-tag', 'link', 'content-language', 'last-modified', 'cache-control', 'content-type', 'server'];
const STATUS_BODY_BYTES = 1024 * 1024;
const PARSE_SAFETY_MS = 1000;
const GUESSED_SITEMAPS = ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml', '/sitemap-index.xml', '/sitemap.xml.gz'];
const MAX_SITEMAP_CHECKS = 20;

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

/** Runs `parse` in the worker, but never past the call's deadline. */
async function parseBefore(signal, input) {
  let onAbort;
  const late = new Promise((resolve, reject) => {
    // The download may finish right at the deadline: the page still gets a moment to be read.
    onAbort = () => setTimeout(() => reject(new PublicFetchError('TIMEOUT')), PARSE_SAFETY_MS).unref();
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  late.catch(() => {});
  try {
    return await Promise.race([parseInWorker(input), late]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** 0 when no page answered: after a redirect whose target failed, `res.status` is still the redirect's own. */
const answeredStatus = (res) => {
  const last = res.hops[res.hops.length - 1];
  return last && last.location === null ? res.status : 0;
};

async function readOne(url, { as, want = [], obeyRobots, signal, headOnly = false }) {
  const res = await fetchUrl(url, {
    as,
    signal,
    maxBytes: headOnly ? STATUS_BODY_BYTES : LIMITS.MAX_BODY_BYTES,
    beforeHop: obeyRobots ? robots.assertAllowed : null,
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
      });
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

async function readStatus(url, { obeyRobots, signal }) {
  const { res, base, facts } = await readOne(url, { obeyRobots, signal, headOnly: true });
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

async function readMany(urls, read, { deadlineMs = LIMITS.CALL_DEADLINE_MS, signal: parent } = {}) {
  const clock = timer(deadlineMs, parent);
  try {
    const answers = await Promise.all(urls.map((u) => read(u, clock.signal)));
    return { results: answers.map((a) => a.page), unused: answers.filter((a) => a.notStarted).length };
  } finally {
    clock.stop();
  }
}

const readPages = (urls, { as = 'bot', want = [], obeyRobots = false, ...call } = {}) =>
  readMany(urls, (u, signal) => readPage(u, { as, want, obeyRobots, signal }), call);

const readStatuses = (urls, { obeyRobots = false, ...call } = {}) =>
  readMany(urls, (u, signal) => readStatus(u, { obeyRobots, signal }), call);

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

async function checkSitemap(url, signal) {
  const res = await fetchUrl(url, {
    accept: 'application/xml,text/xml,*/*;q=0.8',
    maxBytes: 64 * 1024,
    timeoutMs: 10_000,
    signal,
    bodyOptions: () => ({ sniffGzip: true, keepPartial: true }),
  });
  const status = answeredStatus(res);
  return { status, finalUrl: res.finalUrl, ok: status >= 200 && status < 300 && !isBlocked(res) && sitemap.looksLikeSitemap(res.body) };
}

async function readLlms(origin, signal) {
  const url = `${origin}/llms.txt`;
  const res = await fetchUrl(url, { accept: 'text/plain,text/markdown,*/*;q=0.8', maxBytes: 512 * 1024, timeoutMs: 8000, signal });
  const status = answeredStatus(res);
  const text = res.body.toString('utf8').replace(/^\ufeff/, '');
  // Many sites answer every unknown address with a web page and status 200.
  const isPage = /text\/html/i.test(res.contentType) || /^\s*<(?:!doctype|html|head|body)/i.test(text.slice(0, 500));
  const present = status >= 200 && status < 300 && text.trim().length > 0 && !isPage;
  return { url, status, present, bytes: present ? res.bytes : 0, preview: present ? text.slice(0, 4000) : '' };
}

async function readSite(site, { deadlineMs = LIMITS.CALL_DEADLINE_MS, signal: parent } = {}) {
  const input = String(site || '').trim();
  const empty = {
    site: input.slice(0, 300), origin: '', homeStatus: 0, error: null,
    robots: { url: '', status: 0, text: '', sitemaps: [], bots: {} },
    llmsTxt: { url: '', status: 0, present: false, bytes: 0, preview: '' },
    sitemaps: [],
  };
  const start = homeUrl(input);
  if (!start) return { facts: { ...empty, error: { code: 'BAD_URL', message: MESSAGES.BAD_URL } }, notStarted: true };
  const clock = timer(deadlineMs, parent);
  const { signal } = clock;
  try {
    const open = (url) => fetchUrl(url, { signal, wantBody: () => false });
    let home = await open(start);
    // The visitor typed a name, not a scheme: a site without https still counts.
    if (home.error && !home.hops.length && start.startsWith('https:') && ['REFUSED', 'TLS', 'NETWORK', 'TIMEOUT'].includes(home.error.code)) {
      const plain = await open(start.replace(/^https:/, 'http:'));
      if (!plain.error) home = plain;
    }
    const lastUrl = home.error ? start : home.finalUrl;
    const { origin } = new URL(lastUrl);
    if (home.error && home.error.code !== 'TOO_MANY_REDIRECTS') {
      return {
        facts: {
          ...empty, origin, error: home.error.toJSON(),
          robots: { ...empty.robots, url: `${origin}/robots.txt` },
          llmsTxt: { ...empty.llmsTxt, url: `${origin}/llms.txt` },
        },
        notStarted: home.error.notStarted,
      };
    }
    const [file, llmsTxt] = await Promise.all([robots.fetchRobots(origin, { signal }), readLlms(origin, signal)]);
    const listed = robots.sitemapLines(file.text, origin);
    const from = listed.length ? 'robots' : 'guess';
    const candidates = listed.length ? listed.slice(0, MAX_SITEMAP_CHECKS) : GUESSED_SITEMAPS.map((p) => origin + p);
    const checked = await Promise.all(candidates.map(async (url) => ({ url, ...(await checkSitemap(url, signal)) })));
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
        robots: { url: file.url, status: file.status, text: file.text, sitemaps: listed, bots: robots.botRules(file.text, file.status) },
        llmsTxt,
        sitemaps,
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
