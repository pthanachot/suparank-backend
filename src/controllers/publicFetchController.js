/**
 * The free page checks: POST /api/public/tools/{pages,status,site,sitemap}.
 * Reached only through publicFetchGuard, which validated the body with the
 * read* functions below and took the units. A page that fails is a normal
 * answer (its `error` says why), never a 4xx or 5xx of ours.
 */
const publicFetch = require('../services/publicFetch');

const MAX_PAGES = 10;
const MAX_STATUS = 25;
const MAX_CHARS = 4096;
const SITE_UNITS = 3;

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

const handler = (run) => async (req, res, next) => {
  const { input, signal, settle } = req.publicFetch;
  try {
    const { answer, unused } = await run(input, signal);
    await settle(unused);
    if (res.destroyed) return;
    res.set('Cache-Control', 'no-store');
    res.json(answer);
  } catch (err) {
    next(err);
  }
};

const pages = handler(async ({ urls, as, want, obeyRobots }, signal) => {
  const { results, unused } = await publicFetch.readPages(urls, { as, want, obeyRobots, signal });
  return { answer: { results }, unused };
});

const status = handler(async ({ urls, obeyRobots }, signal) => {
  const { results, unused } = await publicFetch.readStatuses(urls, { obeyRobots, signal });
  return { answer: { results }, unused };
});

const site = handler(async (input, signal) => {
  const { facts, notStarted } = await publicFetch.readSite(input.site, { signal });
  return { answer: facts, unused: notStarted ? SITE_UNITS : 0 };
});

const sitemap = handler(async ({ url }, signal) => {
  const { facts, notStarted } = await publicFetch.readSitemap(url, { signal });
  return { answer: facts, unused: notStarted ? 1 : 0 };
});

module.exports = { pages, status, site, sitemap, readPagesBody, readStatusBody, readSiteBody, readSitemapBody };
