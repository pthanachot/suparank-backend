/**
 * AI Visits: URL path normalisation and page kinds (aiv/SPEC.md section 4).
 *
 * normalizePath(input) turns what a tracker reports (a path, or a full URL)
 * into the path AiVisitPage stores:
 *  - the path of a full URL (scheme and host dropped),
 *  - no query string and no fragment (they can carry personal data),
 *  - percent-decoded when that is valid (the original is kept otherwise),
 *  - control characters removed, runs of "/" collapsed, a leading "/",
 *  - at most 512 characters.
 * The result always starts with "/", so it can never collide with the
 * "(other)" bucket the aggregator uses past the daily distinct path cap.
 *
 * pathKind(path) -> robots | llms | sitemap | feed | asset | page.
 */

const MAX_PATH_CHARS = 512;
// Longest input looked at: anything longer is cut before parsing.
const MAX_INPUT_CHARS = 8192;

const STATIC_EXTENSIONS = new Set([
  'css', 'js', 'mjs', 'map',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp4', 'webm', 'mp3', 'pdf', 'zip',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const ABSOLUTE_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

function cutAt(s, max) {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  // Never end on half of a surrogate pair.
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/**
 * @param {string} input a path ("/blog/a?x=1") or a full URL
 * @returns {string} the normalised path, "/" at least
 */
function normalizePath(input) {
  let s = typeof input === 'string' ? input.trim() : '';
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS);
  const abs = ABSOLUTE_URL_RE.exec(s);
  if (abs) s = s.slice(abs[0].length);
  const end = s.search(/[?#]/);
  if (end !== -1) s = s.slice(0, end);
  if (s.includes('%')) {
    try {
      s = decodeURIComponent(s);
    } catch {
      // Not valid percent-encoding: keep the original.
    }
  }
  s = s.replace(CONTROL_CHARS_RE, '').replace(/\/{2,}/g, '/');
  if (!s.startsWith('/')) s = `/${s}`;
  return cutAt(s, MAX_PATH_CHARS);
}

/**
 * The kind of a normalised path.
 * @returns {'robots'|'llms'|'sitemap'|'feed'|'asset'|'page'}
 */
function pathKind(path) {
  const p = (typeof path === 'string' && path ? path : '/').toLowerCase();
  if (p === '/robots.txt') return 'robots';
  if (p === '/llms.txt' || p === '/llms-full.txt') return 'llms';
  const base = p.slice(p.lastIndexOf('/') + 1);
  // sitemap.xml, sitemap_index.xml, post-sitemap.xml, wp-sitemap-posts-1.xml (and .xml.gz)
  if (/sitemap[^/]*\.xml(?:\.gz)?$/.test(base)) return 'sitemap';
  if (/^\/(?:feed|rss)\/?$/.test(p) || /\/feed\/?$/.test(p) || /\.(?:rss|atom)$/.test(base) || /^(?:rss|atom|feed)\.xml$/.test(base)) {
    return 'feed';
  }
  const dot = base.lastIndexOf('.');
  if (dot !== -1 && STATIC_EXTENSIONS.has(base.slice(dot + 1))) return 'asset';
  return 'page';
}

module.exports = { normalizePath, pathKind, MAX_PATH_CHARS, STATIC_EXTENSIONS };
