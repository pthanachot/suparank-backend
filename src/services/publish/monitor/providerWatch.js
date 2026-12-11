/**
 * What the provider monitor watches, per provider (pub/SPEC.md D7, D17).
 *
 * Every URL below was fetched and confirmed in the provider research
 * (pub/research/provider-*.md section 9). For each provider:
 *   feeds         changelog feeds: url, format (rss | atom | jsonfeed) and
 *                 the words and categories feeds.flagEntry reads: keywords
 *                 (the APIs we call, whole words), categories (a breaking
 *                 change), watchCategories (products we call), Shopify's
 *                 API families, HubSpot's date versions. An entry alerts
 *                 only when its title or product tag is about our API AND
 *                 it says something breaks or changes. Tuned on the live
 *                 feeds of 2026-12-11: about 7 alerts a month in all.
 *   statusPage    statuspage.io base URL (null when the provider has none).
 *   versionSource which version check versions.js runs.
 *   apiPaths      the API paths our adapter depends on (shown in admin).
 *   pinned / verified  read from the adapter meta first, constants second.
 *
 * The adapter meta also wins for two addresses: meta.changelogFeedUrl (the
 * feed named '<provider>.changelog') and meta.statusPageUrl. Doc pages come
 * from the adapter's listDocPages() (Webflow: endpoints the spec does not
 * list). Adapter addresses must be https without a user name or password;
 * anything else falls back to the constants here.
 *
 * URL overrides for tests: PUBLISH_MONITOR_URL_OVERRIDES is a JSON object
 * keyed by a watch name (for example "shopify.status") or by the default
 * URL. An override must be https in production and may not carry a user
 * name or password; anything else is ignored with one log line. Doc pages
 * are named '<provider>.doc.<last path part without .md>'.
 */

const registry = require('../providers');

// Code constants (D7). The adapter meta wins when it is loaded.
const FALLBACK = Object.freeze({
  wordpress: { pinned: 'wp/v2', verified: '7.2' },
  webflow: { pinned: 'v2', verified: 'v2' },
  shopify: { pinned: '2026-10', verified: '2026-10' },
  hubspot: { pinned: '2026-09', verified: '2026-09', supportedUntil: '2028-03', filesVersion: '2026-03' },
  wix: { pinned: 'v3', verified: 'v3' },
});

// Shopify "accessible until" dates from the versioning table (research 1.2).
// A version not listed falls back to the rule: released month + 12 months,
// on the 16th at 15:00 UTC.
const SHOPIFY_SUPPORT_ENDS = Object.freeze({
  '2026-01': '2027-01-16T15:00:00Z',
  '2026-04': '2027-04-16T15:00:00Z',
  '2026-07': '2027-07-16T15:00:00Z',
  '2026-10': '2027-10-16T15:00:00Z',
  '2027-01': '2028-01-16T15:00:00Z',
});

// Shopify API families we never call: an "Action Required" entry tagged only
// with these is not about us (Storefront API metafields, POS, checkout UI).
const SHOPIFY_OTHER_APIS = [
  'Storefront API', 'Customer Account API', 'Customer Accounts', 'Functions', 'POS Extensions', 'Hydrogen', 'Polaris',
  'Payments Apps API', 'Themes', 'Checkout UI', 'UCP', 'Shopify CLI', 'Admin Extensions', 'ShopifyQL', 'App Bridge', 'Liquid',
  'Shopify Theme Store', 'Ajax API', 'Catalog', 'App Events API', 'AI Toolkit', 'Events & webhooks',
];

const WATCH = Object.freeze({
  wordpress: {
    feeds: [
      {
        name: 'wordpress.releases',
        url: 'https://wordpress.org/news/category/releases/feed/',
        format: 'rss',
        // A new major or minor release is already a version reason (the
        // version check), so betas and security releases are only shown.
        keywords: ['beta', 'release candidate', 'security'],
        categories: [],
        watchCategories: [],
      },
      {
        name: 'wordpress.devnotes',
        url: 'https://make.wordpress.org/core/tag/dev-notes/feed/',
        format: 'rss',
        keywords: ['rest api', 'application password', 'kses', 'media', 'media library', 'posts controller',
          'authorize-application', 'authorize application', 'wp/v2'],
        categories: [],
        watchCategories: [],
      },
      {
        name: 'wordpress.restapi',
        url: 'https://make.wordpress.org/core/tag/rest-api/feed/',
        format: 'rss',
        keywords: ['rest api', 'application password', 'posts', 'media', 'terms', 'users', 'authorize'],
        categories: [],
        watchCategories: [],
      },
    ],
    statusPage: null, // self-hosted sites have no provider status page
    versionSource: 'wordpress_core',
    versionCheckUrl: 'https://api.wordpress.org/core/version-check/1.7/',
    releasesUrl: 'https://wordpress.org/news/category/releases/',
    // The release notes page of one version (versions.wpReleaseNotesUrl).
    releaseNotesTemplate: 'https://wordpress.org/documentation/wordpress-version/version-{major}-{minor}/',
    apiPaths: [
      'GET /wp-json/', 'GET /wp/v2/users/me', 'GET /wp/v2/users/me/application-passwords/introspect',
      'GET|POST /wp/v2/posts', 'GET|POST /wp/v2/posts/:id', 'POST /wp/v2/media', 'GET /wp/v2/categories',
      'GET /wp/v2/tags', 'GET /wp/v2/users', 'POST /rankmath/v1/updateMeta',
    ],
  },
  webflow: {
    feeds: [
      {
        name: 'webflow.changelog',
        url: 'https://developers.webflow.com/home/changelog.rss',
        format: 'rss',
        keywords: ['cms', 'collection', 'item', 'publish', 'publishing', 'isdraft', 'rich text', 'richtext', 'asset',
          'custom domain', 'oauth', 'token', 'scope', 'rate limit', 'data api'],
        categories: [],
        watchCategories: [],
      },
    ],
    statusPage: 'https://status.webflow.com',
    versionSource: 'webflow_spec',
    specUrl: 'https://developers.webflow.com/openapi/api-reference.json',
    // Fallback when the adapter does not export listSpecPaths().
    apiPaths: [
      'GET /token/introspect', 'GET /sites', 'GET /sites/{site_id}', 'GET /sites/{site_id}/custom_domains',
      'GET /sites/{site_id}/collections', 'GET /collections/{collection_id}', 'GET /collections/{collection_id}/items',
      'GET /collections/{collection_id}/items/{item_id}', 'POST /collections/{collection_id}/items/insert',
      'POST /collections/{collection_id}/items/live', 'POST /collections/{collection_id}/items/publish',
      'POST /sites/{site_id}/assets',
    ],
  },
  shopify: {
    feeds: [
      {
        name: 'shopify.changelog',
        url: 'https://shopify.dev/changelog/feed.xml',
        format: 'rss',
        // Our objects, mutations, scopes and the app types our auth relies on
        // (client credentials and legacy custom app tokens). Not 'scope' or
        // 'api version': they appear on most entries about other APIs.
        keywords: ['article', 'articlecreate', 'articleupdate', 'blog', 'metafield', 'filecreate', 'stageduploadscreate',
          'staged upload', 'files', 'access token', 'offline token', 'api token', 'client credentials', 'oauth',
          'write_content', 'read_content', 'write_files', 'ip allowlist', 'dev dashboard', 'custom app',
          'app store requirement', 'rate limit'],
        // The feed tags these on many unrelated APIs, so on their own they
        // flag nothing. With one of our keywords in the title they alert.
        categories: ['Action Required', 'Breaking API Change', 'Deprecation announcement'],
        watchCategories: [],
        apiCategories: ['GraphQL Admin API', 'Admin REST API', 'Platform', 'Dev Dashboard', 'Metafields and metaobjects', 'App store'],
        otherApiCategories: SHOPIFY_OTHER_APIS,
      },
    ],
    statusPage: 'https://www.shopifystatus.com',
    versionSource: 'shopify_window',
    releaseNotesUrl: 'https://shopify.dev/changelog/release-notes/',
    apiPaths: [
      'POST /admin/api/{version}/graphql.json (shop, currentAppInstallation, blogs, articles, articleCreate, articleUpdate, fileCreate, stagedUploadsCreate, publicApiVersions)',
      'POST /admin/oauth/access_token',
    ],
  },
  hubspot: {
    feeds: [
      {
        name: 'hubspot.changelog',
        url: 'https://developers.hubspot.com/changelog/rss.xml',
        format: 'rss',
        // HubSpot has no categories. Breaking words are read from the title
        // (feeds.flagEntry). A title naming a date version newer than the
        // one we pin alerts on its own: HubSpot writes '2027.03' there.
        // No 'v3': our blog and file calls use date versions only.
        keywords: ['blog', 'cms', 'content', 'scope', 'oauth', 'token', 'files', 'file manager', 'service key',
          'private app', 'rate limit', 'api endpoints', 'date-based versioning'],
        categories: [],
        watchCategories: [],
        dateVersions: true,
      },
    ],
    statusPage: 'https://status.hubspot.com',
    versionSource: 'hubspot_window',
    apiPaths: [
      'GET|POST|PATCH /cms/blogs/{version}/posts', 'POST /cms/blogs/{version}/posts/schedule', 'GET /cms/blog-settings/{version}/settings',
      'GET /cms/blogs/{version}/authors', 'GET /cms/blogs/{version}/tags', 'POST /files/{filesVersion}/files', 'POST /oauth/{version}/token',
    ],
  },
  wix: {
    feeds: [
      {
        name: 'wix.changelog',
        url: 'https://dev.wix.com/changelog/json',
        format: 'jsonfeed',
        keywords: ['blog', 'draft post', 'ricos', 'rich content', 'media manager', 'site media', 'members', 'oauth',
          'api key', 'app instance'],
        categories: ['Deprecated', 'Breaking Change'],
        // Product tags for the APIs we call: shown on their own, an alert
        // with a Deprecated tag or a breaking word in the title.
        watchCategories: ['Blog', 'Rich Content', 'Ricos', 'Media'],
      },
    ],
    statusPage: 'https://status.wix.com',
    versionSource: 'changelog_only',
    apiPaths: [
      'POST /blog/v3/draft-posts', 'PATCH /blog/v3/draft-posts/{id}', 'POST /blog/v3/draft-posts/{id}/publish',
      'GET /blog/v3/posts/{id}', 'GET /blog/v3/categories', 'POST /blog/v3/tags/query', 'POST /ricos/v1/ricos-document/convert/to-ricos',
      'POST /site-media/v1/files/import', 'GET /members/v1/members',
    ],
  },
});

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

const ignoredOverrides = new Set();

/** The override map, or {} when unset or not valid JSON. */
function overrideMap() {
  const raw = String(process.env.PUBLISH_MONITOR_URL_OVERRIDES || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function allowedOverride(value) {
  try {
    const u = new URL(String(value));
    if (u.username || u.password) return false;
    return u.protocol === 'https:' || (!isProduction() && u.protocol === 'http:');
  } catch {
    return false;
  }
}

/**
 * The URL to call for watch `name` (default `url`), after the overrides.
 * Never logs the override value (a test value could be anything).
 */
function resolveUrl(name, url) {
  const map = overrideMap();
  const candidate = typeof map[name] === 'string' ? map[name] : (typeof map[url] === 'string' ? map[url] : null);
  if (!candidate) return url;
  if (allowedOverride(candidate)) return candidate;
  if (!ignoredOverrides.has(name)) {
    ignoredOverrides.add(name);
    console.error(`[publish-monitor] the URL override for ${name} is not an allowed https URL here; using the default address`);
  }
  return url;
}

function adapterOf(id) {
  try {
    return registry.getAdapter(id);
  } catch {
    return null;
  }
}

function metaOf(id) {
  const adapter = adapterOf(id);
  return (adapter && adapter.meta && typeof adapter.meta === 'object' && adapter.meta) || {};
}

/** An address from adapter code: kept as written when https without credentials, else null. */
function adapterUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' && !u.username && !u.password ? value.trim() : null;
  } catch {
    return null;
  }
}

const MAX_DOC_PAGES = 10;

/**
 * The doc pages the monitor hashes for `id` (adapter listDocPages()), as
 * [{ name, url (after overrides), defaultUrl }]. [] when the adapter has none.
 */
function docPagesFor(id) {
  const adapter = adapterOf(id);
  if (!adapter || typeof adapter.listDocPages !== 'function') return [];
  let list;
  try {
    list = adapter.listDocPages();
  } catch {
    return [];
  }
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const base = adapterUrl(raw);
    if (!base || out.some((p) => p.defaultUrl === base)) continue;
    const last = new URL(base).pathname.split('/').filter(Boolean).pop() || 'page';
    const name = `${id}.doc.${last.replace(/\.md$/i, '')}`;
    out.push({ name, url: resolveUrl(name, base), defaultUrl: base });
    if (out.length >= MAX_DOC_PAGES) break;
  }
  return out;
}

/**
 * The pinned API version and the verified version for `id`, plus the
 * HubSpot Files API version (image uploads pin their own date version).
 */
function versionsFor(id) {
  const meta = metaOf(id);
  const fb = FALLBACK[id] || {};
  return {
    pinned: meta.apiVersion || fb.pinned || null,
    verified: meta.verifiedUpTo || fb.verified || null,
    supportedUntil: meta.supportedUntil || fb.supportedUntil || null,
    filesVersion: meta.filesApiVersion || fb.filesVersion || null,
  };
}

/** The API paths we depend on: the adapter's own list when it has one. */
function apiPathsFor(id) {
  const adapter = adapterOf(id);
  if (adapter && typeof adapter.listSpecPaths === 'function') {
    try {
      const list = adapter.listSpecPaths();
      if (Array.isArray(list) && list.length) return list.map(String);
    } catch { /* fall back to the constant */ }
  }
  return (WATCH[id] && WATCH[id].apiPaths.slice()) || [];
}

/**
 * The full watch config for `id`, with URLs after overrides, or null.
 * `meta` is what the admin page shows about the API we call.
 */
function watchFor(id) {
  const w = WATCH[id];
  if (!w) return null;
  const v = versionsFor(id);
  const meta = metaOf(id);
  const metaFeed = adapterUrl(meta.changelogFeedUrl);
  const statusBase = adapterUrl(meta.statusPageUrl) || w.statusPage || null;
  return {
    id,
    name: registry.providerName(id),
    feeds: w.feeds.map((f) => {
      const base = (f.name === `${id}.changelog` && metaFeed) || f.url;
      return { ...f, url: resolveUrl(f.name, base), defaultUrl: base, pinnedVersion: v.pinned };
    }),
    statusPage: statusBase ? resolveUrl(`${id}.status`, statusBase) : null,
    statusPageDefault: statusBase,
    versionSource: w.versionSource,
    versionCheckUrl: w.versionCheckUrl ? resolveUrl(`${id}.version`, w.versionCheckUrl) : null,
    specUrl: w.specUrl ? resolveUrl(`${id}.spec`, w.specUrl) : null,
    docPages: docPagesFor(id),
    releasesUrl: w.releasesUrl || null,
    releaseNotesUrl: w.releaseNotesUrl || null,
    releaseNotesTemplate: w.releaseNotesTemplate || null,
    apiPaths: apiPathsFor(id),
    pinned: v.pinned,
    verified: v.verified,
    supportedUntil: v.supportedUntil,
    filesVersion: v.filesVersion,
    meta: {
      apiLabel: typeof meta.apiLabel === 'string' && meta.apiLabel.trim() ? meta.apiLabel.trim() : null,
      apiVersion: v.pinned,
      filesApiVersion: v.filesVersion,
    },
  };
}

module.exports = {
  WATCH,
  FALLBACK,
  SHOPIFY_SUPPORT_ENDS,
  PROVIDER_IDS: registry.PROVIDER_IDS,
  watchFor,
  versionsFor,
  apiPathsFor,
  docPagesFor,
  resolveUrl,
  adapterUrl,
  adapterOf,
};
