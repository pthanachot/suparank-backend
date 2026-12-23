'use strict';

/**
 * AI Audits: what one page and one robots.txt tell us (aud/maps/
 * site-readiness.md 6). Pure. The HTML itself is read by sitePage.js;
 * siteReadiness.js turns the facts into check results.
 */

const { _internals: { robotsSaysNoindex }, registrableDomain } = require('../sitemapCrawlerService');
const { selectGroup } = require('../aiVisits/access');
const { NO_SPACE, BUSINESS_TYPES, readRaw, countWords, isQuestion } = require('./sitePage');

/** What sitePage.readRaw needs to know. `headers`: lower-case keys. */
const readOptions = ({ url, headers = {}, truncated = false }) => ({
  url, truncated, site: registrableDomain(new URL(url).hostname), robotsHeader: String(headers['x-robots-tag'] || '').slice(0, 5000),
});

/** The facts of a page as the checks read them. */
const finishPage = ({ directives, ...page }) => ({ ...page, noindex: directives.some(robotsSaysNoindex) });

/** Reads a page on THIS thread: for tests only. An audit uses sitePageThread.readPageApart. */
const readPage = (html, opts) => finishPage(readRaw(html, readOptions(opts)));

// ─── "Did not see it", never "you do not have it" ───────────────────────────

const fold = (s) => String(s || '').normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const STOP = new Set('and or the a an of in for near me my best top services service company companies agency local professional cheap affordable'.split(' '));
const stem = (w) => (w.length > 5 ? w.replace(/(?:ings?|ers?|ies|ists?|ion|s)$/, '') : w.replace(/s$/, ''));

/** Does the text say this phrase? true, false, or null when the phrase says nothing to look for. */
function mentions(text, phrase) {
  const t = fold(text);
  const p = fold(phrase).trim();
  if (!p) return null;
  if (t.includes(p)) return true;
  if (NO_SPACE.test(p)) return false;
  const words = p.split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w)).map(stem);
  if (!words.length) return null;
  const have = new Set(t.split(/[^\p{L}\p{N}]+/u).map(stem));
  return words.every((w) => have.has(w));
}

/**
 * The form was typed in Latin letters but the page is mostly in a script
 * without spaces ("dentist" on a Thai page): not seeing the word says nothing.
 */
function scriptsDiffer(text, phrase) {
  const letters = String(text || '').slice(0, 20000).match(/\p{L}/gu) || [];
  if (letters.length < 50) return false;
  const other = letters.filter((c) => !/\p{Script=Latin}/u.test(c)).length / letters.length;
  const latin = /\p{Script=Latin}/u.test(phrase || '');
  return latin ? other > 0.5 : /\p{L}/u.test(phrase || '') && other < 0.2;
}

/** JS-only: almost no text in the HTML and a sign that scripts build the page. */
function textVerdict(p) {
  if (p.words >= 150) return 'pass';
  const scripted = p.mount || p.noscriptJs || p.scripts >= 3;
  if (p.words < 50) return scripted ? 'fail' : 'warn';
  return 'warn';
}

/** A credible date. Sitemap lastmods that are all the same day are a build stamp, not news. */
function latestDate(pageDates, lastmods, now) {
  const ok = (d) => {
    const t = Date.parse(d);
    return Number.isFinite(t) && t <= now + 864e5 && t > Date.parse('1995-01-01') ? t : null;
  };
  const own = pageDates.map(ok).filter(Boolean);
  const lm = lastmods.map(ok).filter(Boolean);
  const days = new Map();
  lm.forEach((t) => {
    const k = new Date(t).toISOString().slice(0, 10);
    days.set(k, (days.get(k) || 0) + 1);
  });
  const stamped = lm.length >= 5 && Math.max(...days.values()) / lm.length >= 0.9;
  const all = stamped || lm.length < 2 ? own : [...own, ...lm];
  return { latest: all.length ? new Date(all.reduce((a, b) => Math.max(a, b))).toISOString().slice(0, 10) : null, stamped };
}

/**
 * Lines that let the blocked bots in. A bot with its own group stops reading
 * the "*" group, so the site's other rules (/cart, /wp-admin) are repeated.
 */
function robotsFix(groups, botNames) {
  const keep = selectGroup(groups, '*').rules
    .filter((r) => r.path && !/^\/?\*?$/.test(r.path) && !/[\r\n]/.test(r.path) && r.path.length <= 200)
    .slice(0, 50);
  return [...botNames.map((b) => `User-agent: ${b}`), 'Allow: /', ...keep.map((r) => `${r.allow ? 'Allow' : 'Disallow'}: ${r.path}`)].join('\n');
}

module.exports = {
  NO_SPACE, BUSINESS_TYPES, readPage, readOptions, finishPage, countWords, mentions, scriptsDiffer, textVerdict, latestDate, isQuestion, robotsFix,
};
