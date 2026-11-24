/**
 * normalizeUrl — canonicalize a URL for equality matching between GSC page URLs
 * and stored publishedUrl values. Lowercases scheme + host, strips a single
 * trailing slash from the path (keeping root "/"), drops tracking query params
 * (utm_*, gclid, fbclid, mc_cid, mc_eid), and removes the fragment. Returns ''
 * for empty/unparseable input.
 *
 * Shared by Rec 15 (decay page ↔ content matching); Rec 10 (drift detection)
 * should reuse this rather than duplicate normalization.
 */
function normalizeUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return '';
  }
  u.protocol = u.protocol.toLowerCase();
  u.hostname = u.hostname.toLowerCase();
  u.hash = '';

  const TRACKING = new Set(['gclid', 'fbclid', 'mc_cid', 'mc_eid']);
  const drop = [];
  for (const key of u.searchParams.keys()) {
    if (/^utm_/i.test(key) || TRACKING.has(key.toLowerCase())) drop.push(key);
  }
  for (const key of drop) u.searchParams.delete(key);

  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.slice(0, -1);
  }
  return u.toString();
}

/**
 * QA B85: validate the Published URL a writer saves. Accepts an empty value
 * (clears the field) or an absolute http(s) URL with a real host. A bare
 * domain ("example.com/post") is what people naturally type, so it gets
 * https:// in front. Anything else ("not a url", "/relative", "mailto:",
 * "javascript:") is refused: the value feeds page matching and the exported
 * canonical tag, and a value that cannot match only fails silently later.
 * Returns { ok, value }.
 */
function normalizePublishedUrl(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, value: '' };
  let url = raw.trim();
  if (!url) return { ok: true, value: '' };
  if (url.length > 2048 || /\s/.test(url)) return { ok: false, value: '' };
  // "example.com:8080/x" is a host and port, not a scheme.
  if (!/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(url)) {
    if (!/^[^\s/:]+\.[^\s/]{2,}/.test(url)) return { ok: false, value: '' };
    url = `https://${url}`;
  }
  if (!/^https?:\/\//i.test(url)) return { ok: false, value: '' };
  let u;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, value: '' };
  }
  const host = u.hostname;
  if (!host || !host.includes('.') || !/^[a-z0-9._-]+$/i.test(host)) return { ok: false, value: '' };
  if (u.username || u.password) return { ok: false, value: '' };
  return { ok: true, value: url };
}

/**
 * True when a submitted Published URL is the value the document already
 * stores (so the request is not changing it). Used only for a value that
 * fails normalizePublishedUrl: a legacy invalid value must not make every
 * later save of that article fail.
 */
function isUnchangedPublishedUrl(submitted, storedDoc) {
  if (typeof submitted !== 'string' || !storedDoc) return false;
  const stored = typeof storedDoc.publishedUrl === 'string' ? storedDoc.publishedUrl : '';
  return stored !== '' && submitted.trim() === stored.trim();
}

module.exports = { normalizeUrl, normalizePublishedUrl, isUnchangedPublishedUrl };
