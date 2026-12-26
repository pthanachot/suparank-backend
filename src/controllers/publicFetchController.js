/**
 * The free page checks: POST /api/public/tools/{pages,status,site,sitemap}.
 * Reached only through publicFetchGuard, which validated the body with the
 * read* functions below and took the units. A page that fails is a normal
 * answer (its `error` says why), never a 4xx or 5xx of ours.
 *
 * An answer can be megabytes, and traffic and memory are what these tools cost
 * us. So answers are compressed, a heavy one costs more units, a reader gets
 * SEND_MS to take it, and all unread answers together have a limit.
 */
const zlib = require('zlib');
const { promisify } = require('util');
const publicFetch = require('../services/publicFetch');

const MAX_PAGES = 10;
const MAX_STATUS = 25;
const MAX_CHARS = 4096;
const SITE_UNITS = 3;
const MB = 1024 * 1024; // each started one after the first costs one more unit
const COMPRESS_FROM = 1024;
const MAX_UNREAD_BYTES = 96 * MB;
const SEND_MS = 30_000;

/** An address that is not one costs nothing: it is answered without a request. */
const unitsOf = (urls) => urls.filter(publicFetch.isFetchable).length;

function readUrls(body, max) {
  const { urls } = body;
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > max) return { error: `urls must be a list of 1 to ${max} addresses` };
  if (urls.some((u) => typeof u !== 'string' || !u.trim() || u.length > MAX_CHARS)) return { error: 'each address must be text of at most 4,096 characters' };
  if (body.obeyRobots != null && typeof body.obeyRobots !== 'boolean') return { error: 'obeyRobots must be true or false' };
  return { urls: urls.map((u) => u.trim()), obeyRobots: body.obeyRobots === true };
}

function readPagesBody(body) {
  const base = readUrls(body, MAX_PAGES);
  if (base.error) return base;
  const as = body.as == null ? 'bot' : body.as;
  if (!publicFetch.AGENT_IDS.includes(as)) return { error: 'unknown user agent' };
  const want = body.want == null ? [] : body.want;
  if (!Array.isArray(want) || want.length > 10 || want.some((p) => !publicFetch.PAGE_PARTS.includes(p))) return { error: 'unknown page part' };
  return { input: { ...base, as, want: [...new Set(want)] }, units: unitsOf(base.urls) };
}

function readStatusBody(body) {
  const base = readUrls(body, MAX_STATUS);
  return base.error ? base : { input: base, units: unitsOf(base.urls) };
}

function readSiteBody({ site }) {
  if (typeof site !== 'string' || !site.trim() || site.length > MAX_CHARS) return { error: 'site must be a web address' };
  return { input: { site: site.trim() }, units: publicFetch.homeUrl(site) ? SITE_UNITS : 0 };
}

function readSitemapBody({ url }) {
  if (typeof url !== 'string' || !url.trim() || url.length > MAX_CHARS) return { error: 'url must be a web address' };
  return { input: { url: url.trim() }, units: unitsOf([url]) };
}

const gzip = promisify(zlib.gzip);
let unreadBytes = 0; // answers on their way out, all visitors together
let sendMs = SEND_MS;

async function pack(req, answer) {
  const body = Buffer.from(JSON.stringify(answer));
  if (body.length < COMPRESS_FROM || !req.acceptsEncodings('gzip')) return { body, encoding: null };
  return { body: await gzip(body, { level: zlib.constants.Z_BEST_SPEED }), encoding: 'gzip' };
}

/** Sends the answer and counts it until the visitor has it, left, or was too slow. No await in here: 'close' comes once. */
function send(res, { body, encoding }) {
  if (unreadBytes + body.length > MAX_UNREAD_BYTES) {
    res.set('Retry-After', '5').status(429).json({ error: 'too many checks at once', code: 'FETCH_BUSY', message: 'We are very busy right now. Wait a few seconds, then try again.' });
    return;
  }
  unreadBytes += body.length;
  const timer = setTimeout(() => res.destroy(), sendMs);
  res.once('close', () => { clearTimeout(timer); unreadBytes -= body.length; });
  res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(body.length) });
  if (encoding) res.set('Content-Encoding', encoding);
  res.end(body);
}

const handler = (run) => async (req, res, next) => {
  const { input, visitor, signal, settle } = req.publicFetch;
  try {
    const { answer, unused } = await run(input, { visitor, signal });
    const packed = res.destroyed ? null : await pack(req, answer);
    await settle(unused, packed ? Math.floor((packed.body.length - 1) / MB) : 0);
    if (res.destroyed) return;
    res.set('Cache-Control', 'no-store');
    res.vary('Accept-Encoding');
    send(res, packed);
  } catch (err) {
    next(err);
  }
};

const pages = handler(async ({ urls, as, want, obeyRobots }, who) => {
  const { results, unused } = await publicFetch.readPages(urls, { as, want, obeyRobots, ...who });
  return { answer: { results }, unused };
});

const status = handler(async ({ urls, obeyRobots }, who) => {
  const { results, unused } = await publicFetch.readStatuses(urls, { obeyRobots, ...who });
  return { answer: { results }, unused };
});

const site = handler(async (input, who) => {
  const { facts, notStarted } = await publicFetch.readSite(input.site, who);
  return { answer: facts, unused: notStarted ? SITE_UNITS : 0 };
});

const sitemap = handler(async ({ url }, who) => {
  const { facts, notStarted } = await publicFetch.readSitemap(url, who);
  return { answer: facts, unused: notStarted ? 1 : 0 };
});

module.exports = {
  pages, status, site, sitemap, readPagesBody, readStatusBody, readSiteBody, readSitemapBody,
  _setSendMs: (ms = SEND_MS) => { sendMs = ms; },
  _unread: () => unreadBytes,
};
