'use strict';

/**
 * One key per page of the client's site, so the same page of Search Console
 * (a whole address), Analytics and AI Visits (a path) and AI answers (an
 * address with tracking parts) meets in one row. Pure.
 *
 * "www.", the query, #parts, the trailing slash and the case do not make
 * another page. Another host (docs.site.com) does.
 */

/** The host of an address or a bare domain, without "www."; '' when there is none. */
function hostOf(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const raw = value.trim().replace(/^sc-domain:/i, '');
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** { host, path } of an address, or of a path on `home`; null when it is no page. */
function partsOf(value, home) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw === '(not set)' || raw.length > 4096) return null;
  let u;
  try {
    u = new URL(raw, `https://${home || 'site.invalid'}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  let path = u.pathname;
  try {
    path = decodeURI(path);
  } catch {
    // keep the encoded form
  }
  return { host: u.hostname.toLowerCase().replace(/^www\./, ''), path: path.replace(/\/+$/, '') || '/' };
}

/** The key two sources share for one page, or null. */
function pageKey(value, home) {
  const p = partsOf(value, home);
  return p ? `${p.host}${p.path}`.toLowerCase() : null;
}

/** What a person reads: "/blog/post" on the site itself, "docs.site.com/x" elsewhere. */
function pagePath(value, home) {
  const p = partsOf(value, home);
  if (!p) return typeof value === 'string' ? value : '';
  return !home || p.host === home ? p.path : `${p.host}${p.path === '/' ? '' : p.path}`;
}

module.exports = { hostOf, pageKey, pagePath };
