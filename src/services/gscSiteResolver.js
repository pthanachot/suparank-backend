'use strict';

/**
 * Sites fix (decision 20): how downstream features pick a workspace's site.
 *
 * A workspace can hold several sites, and after a Switch account some of
 * them are locked (the new Google account cannot read them). Every consumer
 * used to take Site.findOne({ workspaceId }), which is the oldest site,
 * locked or not. The rules now:
 *  - GSC features (opportunities, outcomes, movement) use only UNLOCKED sites
 *    that carry a property. They pick the site whose property covers the
 *    article URL (URL-prefix: the article URL starts with it; DOMAIN: the host
 *    is the domain or a subdomain of it), else the oldest unlocked site.
 *  - URL-only features (tracker domain, topic, bot access) prefer the oldest
 *    unlocked site and fall back to the oldest locked one: they read only
 *    the site's address, which a lock does not change.
 * URL matching ignores the scheme, "www.", a trailing slash and host case.
 */

const Site = require('../models/Site');
const { matchKey } = require('./urlNormalize');

// Oldest first, with a fixed tiebreak, so "the first site" never depends on
// index order.
const SITE_SORT = { createdAt: 1, _id: 1 };

/**
 * "Connected" per decision 4: a GscConnection can now exist without tokens.
 * Delegates to gscService.isConnected when it exists (lazy require: avoids a
 * load-order cycle and keeps this module usable in tests).
 */
function isGscConnected(conn) {
  try {
    const gscService = require('./gscService');
    if (typeof gscService.isConnected === 'function') return !!gscService.isConnected(conn);
  } catch {
    // fall through to the documented rule
  }
  return !!(conn && conn.refreshToken);
}

/** Connected and storage not turned off (decision 5: persistData OFF stores no GSC metrics). */
function gscStorageAllowed(conn) {
  return isGscConnected(conn) && conn.persistData !== false;
}

function isDomainProperty(site) {
  const prop = String(site?.gscPropertyId || '');
  return site?.gscPropertyType === 'DOMAIN' || /^sc-domain:/i.test(prop);
}

/** The domain of a DOMAIN property, lowercased, without "www.". */
function domainOf(site) {
  const prop = String(site?.gscPropertyId || '').trim();
  const raw = /^sc-domain:/i.test(prop) ? prop.slice('sc-domain:'.length) : (site?.url || prop);
  const key = matchKey(raw);
  return key ? key.split(/[/?]/)[0].split(':')[0] : '';
}

/** Host part of a matchKey (no port, no path). */
function hostOfKey(key) {
  return key ? key.split(/[/?]/)[0].split(':')[0] : '';
}

/**
 * How specifically `site` covers `url`: 0 = not covered, 1 = domain property,
 * 2 + prefix length = URL-prefix property (longer prefix = more specific).
 */
function coverageScore(site, url) {
  const key = matchKey(url);
  if (!key || !site) return 0;
  if (isDomainProperty(site)) {
    const domain = domainOf(site);
    const host = hostOfKey(key);
    if (!domain || !host) return 0;
    return host === domain || host.endsWith(`.${domain}`) ? 1 : 0;
  }
  const propKey = matchKey(site.gscPropertyId || site.url || '');
  if (!propKey) return 0;
  if (key === propKey || key.startsWith(`${propKey}/`) || key.startsWith(`${propKey}?`)) {
    return 2 + propKey.length;
  }
  return 0;
}

function siteCoversUrl(site, url) {
  return coverageScore(site, url) > 0;
}

/**
 * Pure pick from sites already sorted oldest first: the most specific site
 * covering articleUrl, else the first one. Locked sites are never returned.
 */
function pickSite(sites, articleUrl = '') {
  const usable = (sites || []).filter((s) => s && !s.locked);
  if (usable.length === 0) return null;
  if (articleUrl) {
    let best = null;
    let bestScore = 0;
    for (const s of usable) {
      const score = coverageScore(s, articleUrl);
      if (score > bestScore) {
        best = s;
        bestScore = score;
      }
    }
    if (best) return best;
  }
  return usable[0];
}

/** Unlocked sites with a GSC property, oldest first. */
async function listGscSites(workspaceId) {
  return Site.find({
    workspaceId,
    locked: { $ne: true },
    gscPropertyId: { $nin: [null, ''] },
  }).sort(SITE_SORT).lean();
}

/** The site a GSC feature should query for this workspace / article, or null. */
async function resolveGscSite(workspaceId, { articleUrl = '' } = {}) {
  const sites = await listGscSites(workspaceId);
  return pickSite(sites, articleUrl);
}

/**
 * The site whose ADDRESS represents the workspace (tracker domain, topic, bot
 * access): oldest unlocked site with a url, else the oldest locked one.
 */
async function resolveWorkspaceSite(workspaceId) {
  const base = { workspaceId, url: { $nin: [null, ''] } };
  const unlocked = await Site.findOne({ ...base, locked: { $ne: true } }).sort(SITE_SORT).lean();
  if (unlocked) return unlocked;
  return Site.findOne(base).sort(SITE_SORT).lean();
}

/**
 * True when property `a` already includes all of property `b`'s traffic
 * (so adding both double counts). A DOMAIN property covers URL-prefix
 * properties on the domain or its subdomains and DOMAIN properties of its
 * subdomains. A URL-prefix property covers longer URL-prefix properties with
 * the same scheme and host. Scheme and "www." matter for URL-prefix
 * properties here: they are separate properties in Search Console.
 */
function propertyCovers(a, b) {
  if (!a || !b || a === b) return false;
  const propA = String(a.gscPropertyId || '');
  const propB = String(b.gscPropertyId || '');
  if (!propA || !propB || propA.toLowerCase() === propB.toLowerCase()) return false;
  if (isDomainProperty(a)) {
    const domain = /^sc-domain:/i.test(propA) ? propA.slice(10).toLowerCase() : domainOf(a);
    let host = '';
    if (isDomainProperty(b)) {
      host = /^sc-domain:/i.test(propB) ? propB.slice(10).toLowerCase() : domainOf(b);
    } else {
      try {
        host = new URL(propB).hostname.toLowerCase();
      } catch {
        return false;
      }
    }
    return !!domain && !!host && (host === domain || host.endsWith(`.${domain}`));
  }
  if (isDomainProperty(b)) return false;
  let ua;
  let ub;
  try {
    ua = new URL(propA);
    ub = new URL(propB);
  } catch {
    return false;
  }
  if (ua.protocol !== ub.protocol || ua.host.toLowerCase() !== ub.host.toLowerCase()) return false;
  const pa = ua.pathname.endsWith('/') ? ua.pathname : `${ua.pathname}/`;
  return ub.pathname.startsWith(pa) && ub.pathname !== ua.pathname;
}

/** Ids of the sites in `sites` that another site in the list already covers. */
function coveredSiteIds(sites) {
  const out = new Set();
  const list = (sites || []).filter((s) => s && s._id);
  for (const b of list) {
    if (list.some((a) => a !== b && !out.has(String(a._id)) && propertyCovers(a, b))) out.add(String(b._id));
  }
  return out;
}

function escapeRe2(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A Search Console `includingRegex` (RE2) for the page dimension that matches
 * an article URL in any of its usual forms: http or https, with or without
 * "www.", with or without a trailing slash. '' when the URL is unusable.
 */
function pageRegexForUrl(url) {
  const key = matchKey(url);
  if (!key) return '';
  const qAt = key.indexOf('?');
  const base = qAt === -1 ? key : key.slice(0, qAt);
  const query = qAt === -1 ? '' : key.slice(qAt);
  const slash = base.indexOf('/');
  const host = slash === -1 ? base : base.slice(0, slash);
  const path = slash === -1 ? '' : base.slice(slash);
  return `^https?://(www\\.)?${escapeRe2(host)}${escapeRe2(path)}/?${escapeRe2(query)}$`;
}

/**
 * D10: the form Search Console stores queries in (lowercase, single spaces).
 * Its 'equals' filter is case-sensitive, so "Best CRM" never matched.
 */
function gscQueryForm(keyword) {
  return String(keyword || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Usable https address of a site (decision 3 url, or derived from the property). */
function siteHomeUrl(site) {
  if (!site) return '';
  const url = String(site.url || '').trim();
  if (/^https?:\/\//i.test(url)) return url;
  const prop = String(site.gscPropertyId || '').trim();
  if (/^sc-domain:/i.test(prop)) return `https://${prop.slice(10).toLowerCase()}/`;
  if (/^https?:\/\//i.test(prop)) return prop;
  return url;
}

// Decision 8: coded Google errors and the HTTP answer every GSC route gives.
const GSC_ERROR_RESPONSES = {
  GSC_NOT_CONNECTED: [400, 'Google Search Console is not connected.'],
  GSC_REVOKED: [409, 'Google Search Console access was revoked. Reconnect it on the Sites page.'],
  GSC_PROPERTY_FORBIDDEN: [409, 'This Google account can no longer read this site in Search Console.'],
  GSC_QUOTA: [429, 'Search Console is limiting requests right now. Try again in a few minutes.'],
  GSC_UPSTREAM: [502, 'Search Console did not respond. Try again later.'],
};

/**
 * { status, body: { error, code } } for a GSC failure, or null when the error
 * is not a Google one. Uncoded errors go through gscService.classifyGoogleError
 * when it exists; a bare 429 still maps to GSC_QUOTA.
 */
function gscErrorResponse(err) {
  if (!err) return null;
  let code = typeof err.code === 'string' && GSC_ERROR_RESPONSES[err.code] ? err.code : null;
  // Only Google client errors (gaxios carries .response / .config) are
  // classified; a database error must stay a 500.
  if (!code && (err.response || err.config)) {
    try {
      const gscService = require('./gscService');
      if (typeof gscService.classifyGoogleError === 'function') {
        const c = gscService.classifyGoogleError(err);
        if (c && GSC_ERROR_RESPONSES[c]) code = c;
      }
    } catch {
      // keep the fallback below
    }
  }
  if (!code && (err.code === 429 || err.status === 429)) code = 'GSC_QUOTA';
  if (!code) return null;
  const [status, fallbackMessage] = GSC_ERROR_RESPONSES[code];
  // Same sentence as the Sites routes when gscService provides one.
  let error = fallbackMessage;
  try {
    const shared = require('./gscService').GSC_ERROR_MESSAGES;
    if (shared && typeof shared[code] === 'string') error = shared[code];
  } catch {
    // keep the local sentence
  }
  return { status, body: { error, code } };
}

module.exports = {
  SITE_SORT,
  GSC_ERROR_RESPONSES,
  gscErrorResponse,
  isGscConnected,
  gscStorageAllowed,
  siteCoversUrl,
  pickSite,
  listGscSites,
  resolveGscSite,
  resolveWorkspaceSite,
  propertyCovers,
  coveredSiteIds,
  pageRegexForUrl,
  gscQueryForm,
  siteHomeUrl,
};
