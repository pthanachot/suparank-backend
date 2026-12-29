'use strict';

/**
 * The last crawl of the chosen sitemap for the Client Dashboard. Every number
 * is the state of one crawl (note `as_of_crawl`), so a range only picks which
 * crawl: the newest one that ended before the range did. The last 10 crawls
 * are kept (Sitemap.crawlHistory); before those nothing is known.
 */

const Sitemap = require('../../../models/Sitemap');
const { makeTotal } = require('../catalog');
const { baseResult, sameForAll, answerEach, dayAfter, dayStart, dayOf } = require('../localResult');

const FIELDS = { 'health.pages': 'totalFound', 'health.errors': 'errors', 'health.redirects': 'redirects', 'health.noindex': 'noindex' };

async function findSitemap({ workspaceId, sitemapId }) {
  if (!workspaceId || !sitemapId) return null;
  return Sitemap.findOne({ _id: sitemapId, workspaceId })
    .select('url label crawlStatus crawlStats crawlCompletedAt lastCrawlAt crawlHistory').lean();
}

/**
 * Finished crawls, newest first: [{ at, stats }]. A crawl that bot protection
 * stopped saw only a part of the site: it is no state of the site.
 */
function crawlsOf(sitemap) {
  const list = (sitemap.crawlHistory || [])
    .filter((h) => h && h.crawledAt && h.stats && h.status !== 'blocked')
    .map((h) => ({ at: new Date(h.crawledAt), stats: h.stats }));
  const at = sitemap.crawlCompletedAt || sitemap.lastCrawlAt;
  if (at && sitemap.crawlStats && sitemap.crawlStatus !== 'blocked'
    && !list.some((c) => Math.abs(c.at - new Date(at)) < 60 * 1000)
    && !list.some((c) => c.at > new Date(at))) {
    list.push({ at: new Date(at), stats: sitemap.crawlStats });
  }
  return list.sort((a, b) => b.at - a.at);
}

const crawlBefore = (crawls, date) => crawls.find((c) => c.at < date) || null;
const valuesOf = (crawl) => Object.fromEntries(Object.entries(FIELDS).map(([m, f]) => [m, crawl && Number.isFinite(crawl.stats[f]) ? crawl.stats[f] : null]));

/** The state of the last crawl that ended before `before`: { asOf, pages, errors, redirects, noindex } | null. */
function healthAt(sitemap, before) {
  const crawl = sitemap ? crawlBefore(crawlsOf(sitemap), before) : null;
  if (!crawl) return null;
  const v = valuesOf(crawl);
  return { asOf: crawl.at.toISOString(), pages: v['health.pages'], errors: v['health.errors'], redirects: v['health.redirects'], noindex: v['health.noindex'] };
}

/** A crawl of today counts at once. */
async function countsToday(ctx, today) {
  const sitemap = await findSitemap(ctx);
  return !!sitemap && crawlsOf(sitemap).some((c) => c.at >= dayStart(today));
}

async function run(ctx, plan) {
  const sitemap = await findSitemap(ctx);
  if (!sitemap) return sameForAll(plan, 'not_linked');
  const crawls = crawlsOf(sitemap);
  const now = crawlBefore(crawls, dayAfter(plan.range.end));
  const then = plan.previousRange ? crawlBefore(crawls, dayAfter(plan.previousRange.end)) : null;
  return answerEach(plan, async (q) => {
    const notes = ['as_of_crawl', ...(Object.keys(q.filters || {}).length > 0 ? ['filter_not_used'] : [])];
    if (!now) return baseResult(plan, { status: 'empty', notes });
    if (q.dimension) return baseResult(plan, { status: 'unavailable', notes });
    // The same crawl on both sides is no comparison.
    const a = valuesOf(now);
    const b = then && then !== now ? valuesOf(then) : {};
    return baseResult(plan, {
      totals: Object.fromEntries(q.metrics.map((m) => [m, makeTotal(m, a[m] ?? null, b[m] ?? null)])),
      dataThrough: dayOf(now.at), notes,
    });
  }, { source: 'health' });
}

async function state(ctx) {
  const sitemap = await findSitemap(ctx);
  if (!sitemap) return { status: 'not_linked', name: null };
  return { status: crawlsOf(sitemap).length > 0 ? 'ok' : 'empty', name: sitemap.label || sitemap.url };
}

module.exports = { run, state, countsToday, healthAt, _internals: { crawlsOf } };
