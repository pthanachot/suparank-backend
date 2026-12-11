/**
 * Changelog feeds for the provider monitor (pub/SPEC.md D17.2).
 *
 * Parses RSS 2.0, Atom and JSON Feed into one entry shape:
 *   { id, title, url, at (Date|null), categories [String], summary }
 * and flags entries (flagEntry): 'watch' (alerts) only when the entry is
 * about an API we call AND says something breaks or changes; 'info'
 * (shown on the admin card, never alerted) when it is only about our API.
 *
 * Feed content is untrusted text: titles are trimmed plain text, URLs are
 * kept only when they are http(s), and the summary is used for matching
 * only (never stored). Nothing here throws: a bad feed comes back as
 * { ok: false, error } with no entries.
 */

const cheerio = require('cheerio');

const MAX_ENTRIES = 200;
const MAX_TITLE = 300;
const MAX_SUMMARY = 2000;
const FEED_MAX_BYTES = 4 * 1024 * 1024; // the Webflow RSS is about 2.1 MB

function cleanText(s, max) {
  return String(s == null ? '' : s)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** An http(s) URL or null (feeds could carry javascript: or data: links). */
function cleanUrl(s) {
  const raw = String(s == null ? '' : s).trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

function toDate(s) {
  if (!s) return null;
  const t = Date.parse(String(s).trim());
  return Number.isFinite(t) ? new Date(t) : null;
}

/** The direct children of `el` whose tag name is one of `names` (namespaced names allowed). */
function childrenNamed($, el, names) {
  const wanted = names.map((n) => n.toLowerCase());
  return $(el).children().filter((i, c) => c.type === 'tag' && wanted.includes(String(c.name).toLowerCase()));
}

function childText($, el, names) {
  for (const name of names) {
    const found = childrenNamed($, el, [name]).first();
    if (found.length) {
      const t = found.text();
      if (t && t.trim()) return t.trim();
    }
  }
  return '';
}

function entry({ id, title, url, at, categories, summary }) {
  const cleanTitle = cleanText(title, MAX_TITLE);
  const link = cleanUrl(url);
  return {
    id: String(id || link || cleanTitle).slice(0, 500),
    title: cleanTitle,
    url: link,
    at: at || null,
    categories: [...new Set((categories || []).map((c) => cleanText(c, 100)).filter(Boolean))],
    summary: cleanText(summary, MAX_SUMMARY),
  };
}

function parseRss($) {
  const out = [];
  $('item').each((i, el) => {
    if (out.length >= MAX_ENTRIES) return false;
    const link = childText($, el, ['link']);
    const categories = childrenNamed($, el, ['category']).map((j, c) => $(c).text()).get();
    out.push(entry({
      id: childText($, el, ['guid']) || link,
      title: childText($, el, ['title']),
      url: link,
      at: toDate(childText($, el, ['pubDate', 'atom:published', 'dc:date', 'published'])),
      categories,
      // Descriptions carry escaped HTML: .text() decodes it, cleanText strips it.
      summary: childText($, el, ['description', 'content:encoded']),
    }));
    return undefined;
  });
  return out;
}

function atomLink($, el) {
  const links = childrenNamed($, el, ['link']);
  let href = null;
  links.each((i, l) => {
    const rel = $(l).attr('rel');
    if (!href && (!rel || rel === 'alternate')) href = $(l).attr('href') || null;
  });
  return href || links.first().attr('href') || null;
}

function parseAtom($) {
  const out = [];
  $('entry').each((i, el) => {
    if (out.length >= MAX_ENTRIES) return false;
    const categories = childrenNamed($, el, ['category'])
      .map((j, c) => $(c).attr('term') || $(c).attr('label') || $(c).text()).get();
    out.push(entry({
      id: childText($, el, ['id']) || atomLink($, el),
      title: childText($, el, ['title']),
      url: atomLink($, el),
      at: toDate(childText($, el, ['published', 'updated'])),
      categories,
      summary: childText($, el, ['summary', 'content']),
    }));
    return undefined;
  });
  return out;
}

function parseJsonFeed(json) {
  const items = json && Array.isArray(json.items) ? json.items : null;
  if (!items) return null;
  return items.slice(0, MAX_ENTRIES).filter((it) => it && typeof it === 'object').map((it) => entry({
    id: it.id,
    title: it.title,
    url: it.url || it.external_url,
    at: toDate(it.date_published || it.date_modified),
    categories: Array.isArray(it.tags) ? it.tags : [],
    summary: it.summary || it.content_text || it.content_html,
  }));
}

/**
 * Entries from a feed body. `format` is a hint: the body decides (Wix's
 * "rss" URL serves Atom). Returns null when the body is not a feed.
 */
function parseFeed(text, format) {
  const body = String(text == null ? '' : text);
  const trimmed = body.trimStart();
  try {
    if (format === 'jsonfeed' || trimmed.startsWith('{')) {
      return parseJsonFeed(JSON.parse(trimmed));
    }
    const $ = cheerio.load(body, { xml: { xmlMode: true, decodeEntities: true } });
    if ($('rss, rdf\\:RDF').length || $('channel > item').length) return parseRss($);
    if ($('feed').length) return parseAtom($);
    return null;
  } catch {
    return null;
  }
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A keyword matches at a word start, case-insensitive ('deprecat' matches 'deprecated'). */
function keywordMatches(keyword, text) {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRe(String(keyword).toLowerCase())}`, 'i');
  return re.test(text);
}

/**
 * A topic keyword matches as a whole word or phrase, with an optional
 * plural ('custom app' matches 'custom apps'; 'metafield' does not match
 * 'metafieldInteger').
 */
function topicMatches(keyword, text) {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRe(String(keyword).toLowerCase())}(s|es)?(?![a-z0-9])`, 'i');
  return re.test(text);
}

// Words that say something breaks or goes away (title, or a category).
const BREAKING_WORDS = ['breaking', 'deprecat', 'sunset', 'removed', 'removal', 'will break', 'action required',
  'unsupported', 'end of life', 'no longer'];
// Words that say something changes. They count only in a title that also
// names one of our APIs ('REST API changes in WordPress 7.2').
const CHANGE_WORDS = ['changes to', 'changes in', 'changes for', 'require', 'must', 'migrat', 'retire', 'will stop', 'will become'];

/**
 * Date versions (HubSpot writes 2027.03 or 2027-03) named in `text` that are
 * newer than `pinned` ('YYYY-MM'). Returns ['2027-03'].
 */
function newerDateVersions(text, pinned) {
  if (!/^\d{4}-\d{2}$/.test(String(pinned || ''))) return [];
  const out = new Set();
  const re = /(^|[^0-9])(20\d\d)[.-](0[1-9]|1[0-2])(?![0-9])/g;
  let m = re.exec(text);
  while (m) {
    const v = `${m[2]}-${m[3]}`;
    if (v > pinned) out.add(v);
    m = re.exec(text);
  }
  return [...out];
}

/**
 * Flags one entry. `cfg` is a feed config (providerWatch):
 *   keywords            words for the APIs we call (whole words)
 *   categories          categories that mark a breaking change (Action Required, Deprecated)
 *   watchCategories     product categories of the APIs we call (Wix Blog, Ricos)
 *   apiCategories / otherApiCategories  API families we do / do not call:
 *                       an entry tagged only with families we do not call
 *                       never alerts (Shopify Storefront API, POS)
 *   dateVersions        a title naming a date version newer than
 *                       `pinnedVersion` alerts (HubSpot)
 * Returns { flagged, matched [String], severity }:
 *   'watch' = a title keyword or a watch category, plus a breaking category,
 *             a breaking or change word in the title; or a newer date version
 *   'info'  = a title keyword or a watch category alone, or a breaking
 *             category or title word with a keyword in the summary
 *   null    = anything else (a keyword only in a long summary, or a
 *             breaking change of an API we do not call).
 */
function flagEntry(e, cfg = {}) {
  const {
    keywords = [], categories = [], watchCategories = [], apiCategories = [], otherApiCategories = [],
    dateVersions = false, pinnedVersion = null,
  } = cfg;
  const title = String(e.title || '').toLowerCase();
  const summary = String(e.summary || '').toLowerCase();
  const cats = (e.categories || []).map((c) => String(c).toLowerCase());
  const tagged = (list) => list.filter((c) => cats.includes(String(c).toLowerCase()));

  const titleTopics = keywords.filter((k) => topicMatches(k, title));
  const summaryTopics = keywords.filter((k) => !titleTopics.includes(k) && topicMatches(k, summary));
  const topicCats = tagged(watchCategories);
  const breakingCats = tagged(categories);
  const breakingWords = BREAKING_WORDS.filter((k) => keywordMatches(k, title));
  const changeWords = CHANGE_WORDS.filter((k) => keywordMatches(k, title));
  const versionsNamed = dateVersions ? newerDateVersions(title, pinnedVersion) : [];
  const notOurApi = tagged(otherApiCategories).length > 0 && tagged(apiCategories).length === 0;

  const matched = [...new Set([
    ...titleTopics, ...topicCats, ...breakingCats, ...breakingWords, ...changeWords,
    ...versionsNamed.map((v) => `date version ${v}`), ...summaryTopics,
  ])];
  const aboutUs = titleTopics.length > 0 || topicCats.length > 0;
  const breaks = breakingCats.length > 0 || breakingWords.length > 0 || changeWords.length > 0;
  if (versionsNamed.length || (aboutUs && breaks && !notOurApi)) return { flagged: true, matched, severity: 'watch' };
  if (aboutUs || ((breakingCats.length || breakingWords.length) && summaryTopics.length)) {
    return { flagged: true, matched, severity: 'info' };
  }
  return { flagged: false, matched: [], severity: null };
}

/**
 * Fetches and parses one feed config ({ url, format, keywords, categories,
 * watchCategories }) through `fetcher(url, { maxBytes, accept })`.
 * Returns { ok, url, entries (each with flagged/matched/severity), error }.
 * Entries are newest first. Never throws.
 */
async function fetchFeed(feed, fetcher) {
  try {
    const accept = feed.format === 'jsonfeed'
      ? 'application/feed+json, application/json'
      : 'application/rss+xml, application/atom+xml, application/xml, text/xml';
    const res = await fetcher(feed.url, { maxBytes: FEED_MAX_BYTES, accept });
    if (!res || !res.ok) return { ok: false, url: feed.url, entries: [], error: res && res.status ? `http_${res.status}` : (res && res.error) || 'network' };
    const parsed = parseFeed(res.text, feed.format);
    if (!parsed) return { ok: false, url: feed.url, entries: [], error: 'not_a_feed' };
    const entries = parsed
      .map((e) => ({ ...e, ...flagEntry(e, feed) }))
      .sort((a, b) => (b.at ? b.at.getTime() : 0) - (a.at ? a.at.getTime() : 0));
    return { ok: true, url: feed.url, entries, error: null };
  } catch {
    return { ok: false, url: feed.url, entries: [], error: 'parse' };
  }
}

module.exports = {
  parseFeed,
  flagEntry,
  fetchFeed,
  keywordMatches,
  topicMatches,
  newerDateVersions,
  FEED_MAX_BYTES,
  _internals: { cleanText, cleanUrl, toDate },
};
