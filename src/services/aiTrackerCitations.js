/**
 * AI Tracker UX audit (Dec 2026, M5): the two own-site citation numbers the
 * dashboard shows, with one definition each.
 *
 * - ownPagesCited: DIFFERENT pages on your site (subdomains included) that the
 *   answers link to. A page cited by two engines counts once.
 * - answersCitingYou: answers that link to at least one page on your site.
 *   Each answer counts once.
 * - answersMeasured: answers that came back without an error (the "of N").
 *   Google surfaces: a noAnswer result (Google showed no AI answer) is not a
 *   measured answer either (isMeasured), so "2 of 10 answers cite you" counts
 *   only answers there were.
 *
 * `totalCitationCount` (pooledMetrics) keeps its old per-answer meaning for
 * older clients and is no longer shown under "Your pages cited".
 *
 * The page key mirrors the frontend's citationPageKey (citationStats.ts):
 * tracking parameters, `ref` and #fragments dropped (a "#/" route is kept),
 * host without "www.", no trailing slash, lower case. Both sides count the
 * same pages.
 */
const { urlMatchesDomain, normalizeCitationUrl } = require('./aiTrackerScanEngine');
const { isMeasured } = require('./aiTrackerVisibility');

/** One key per page: "pipedrive.com/en/crm" for
 *  "https://www.pipedrive.com/en/crm/?utm_source=x". Unparseable input is
 *  lower-cased as is. */
function citationPageKey(url) {
  if (typeof url !== 'string') return '';
  const clean = normalizeCitationUrl(url.trim());
  let parsed;
  try { parsed = new URL(clean); } catch { return clean.toLowerCase(); }
  const kept = parsed.search.replace(/^\?/, '').split('&').filter((pair) => pair && pair.split('=')[0].toLowerCase() !== 'ref');
  const host = parsed.hostname.replace(/^www\./, '');
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${host}${path}${kept.length > 0 ? `?${kept.join('&')}` : ''}${parsed.hash}`.toLowerCase();
}

/** The own-site citation numbers over a set of answers (platform results). */
function ownCitationTotals(platforms, domain) {
  const pages = new Set();
  let answersCitingYou = 0;
  let answersMeasured = 0;
  for (const p of platforms || []) {
    if (!isMeasured(p)) continue;
    answersMeasured++;
    if (!domain || !Array.isArray(p.citedUrls)) continue;
    let citesYou = false;
    for (const u of p.citedUrls) {
      if (typeof u !== 'string' || !urlMatchesDomain(u, domain)) continue;
      citesYou = true;
      pages.add(citationPageKey(u));
    }
    if (citesYou) answersCitingYou++;
  }
  return { ownPagesCited: pages.size, answersCitingYou, answersMeasured };
}

module.exports = { citationPageKey, ownCitationTotals };
