/**
 * AI Visits: install details for managers (aiv/SPEC.md D6, section 6).
 *
 *   ingestBase(orgId)          env AI_VISITS_INGEST_BASE (full base URL with
 *                              its path) when set, else the org's app origin
 *                              (white-label domain or the platform URL) plus
 *                              /api/public-ai-visits (the Next rewrite to the
 *                              backend's /api/public/ai-visits)
 *   installFor(site, wn)       InstallResponse: collect and tag URLs, keys,
 *                              the snippets (lane C snippets.build) and the
 *                              plugin download path
 *   pluginZipFor(site)         the pre-configured WordPress plugin zip
 *
 * The server key is opened from its sealed copy (keys.openSecret). Nothing
 * here names the platform: snippets and the plugin are brand neutral.
 */

const { appUrl } = require('../../config/appUrl');
const { AivError, aivModule } = require('./sites');
const zip = require('./zip');

const INGEST_PATH = '/api/public-ai-visits';
// InstallResponse.snippets (FE lib/types.ts). nextjs is proxy.ts (Next.js 16),
// nextjsMiddleware is middleware.ts (Next.js 15 or older).
const SNIPPET_KEYS = ['tag', 'cloudflare', 'nextjs', 'nextjsMiddleware', 'express', 'php', 'curl', 'wpConfig'];

const trimSlash = (s) => String(s || '').trim().replace(/\/+$/, '');

/** The public ingest base URL for snippets and the plugin (no trailing slash). */
async function ingestBase(orgId) {
  const env = trimSlash(process.env.AI_VISITS_INGEST_BASE);
  if (env) return env;
  let origin = '';
  try {
    origin = trimSlash(await require('../tenantAccess').baseUrlForOrg(orgId));
  } catch (err) {
    console.error('[aiVisits] org base URL lookup failed:', err.message);
  }
  return `${origin || trimSlash(appUrl())}${INGEST_PATH}`;
}

/** AI assistant referrer hosts (as GET /patterns serves them). */
function assistantHosts(catalog) {
  if (catalog && typeof catalog.referrerHosts === 'function') return catalog.referrerHosts();
  const out = new Set();
  for (const a of require('../aiReferrers').listAssistants()) {
    for (const h of [...a.hosts, ...a.domains]) out.add(h);
  }
  return [...out];
}

function openSecretOf(site, keys) {
  let secret = null;
  try {
    secret = keys.openSecret(site.secretSealed);
  } catch (err) {
    console.error(`[aiVisits] opening the server key of site ${site._id} failed:`, err.message);
  }
  if (!secret) {
    throw new AivError(503, 'AIV_KEY_UNAVAILABLE', 'The server key cannot be shown right now. Create a new key to continue.');
  }
  return secret;
}

/** Everything a manager needs to install tracking on the site. */
async function installFor(site, workspaceNumber) {
  const keys = aivModule('keys');
  const catalog = aivModule('catalog');
  const snippets = aivModule('snippets');
  const base = await ingestBase(site.organizationId);
  const collectUrl = `${base}/collect`;
  const tagUrl = `${base}/t.js`;
  const secret = openSecretOf(site, keys);
  const built = snippets.build({
    collectUrl,
    tagUrl,
    publicKey: site.publicKey,
    secret,
    tokens: catalog.trackerTokens(),
    hosts: assistantHosts(catalog),
  });
  return {
    collectUrl,
    tagUrl,
    publicKey: site.publicKey,
    secret,
    snippets: Object.fromEntries(SNIPPET_KEYS.map((k) => [k, built && typeof built[k] === 'string' ? built[k] : ''])),
    pluginUrl: `/api/workspace/${encodeURIComponent(String(workspaceNumber))}/ai-visits/${site._id}/plugin.zip`,
    tokensVersion: String(catalog.CATALOG_VERSION),
  };
}

/**
 * The pre-configured plugin zip of the site (Buffer). 'endpoint' is the
 * ingest base (no /collect), like AIVT_ENDPOINT in the wp-config snippet: the
 * plugin adds /collect and /patterns itself.
 */
async function pluginZipFor(site) {
  const keys = aivModule('keys');
  const base = await ingestBase(site.organizationId);
  const secret = openSecretOf(site, keys);
  const buf = zip.buildPluginZip({
    endpoint: base,
    key: secret,
    tag: `${base}/t.js`,
    publicKey: site.publicKey,
  });
  if (!buf) throw new AivError(503, 'AIV_NOT_READY', 'The WordPress plugin is not ready yet. Try again in a few minutes.');
  return buf;
}

module.exports = { ingestBase, installFor, pluginZipFor, assistantHosts, INGEST_PATH };
