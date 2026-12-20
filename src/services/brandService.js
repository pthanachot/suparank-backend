/**
 * Brand resolution for white-label tenants (Phase 5).
 *
 * Resolution order: HARDCODED_DEFAULTS ← platform doc ← org doc.
 * Org overrides only apply while the org is white-label ENTITLED (D5): the
 * tier carries custom.whiteLabel, or the org is in its offboarding grace
 * (lifecycleStatus 'winding_down'). On downgrade the config is retained but
 * resolution falls back to the platform brand; re-upgrade restores it.
 *
 * Partial custom brands (D6): once an entitled org has saved any brand
 * field, the brand never inherits SupaRank's identity. An empty product name
 * becomes the org name, and an empty logo, favicon, support email, legal
 * link or login copy stays empty (the renderers show a text wordmark, a
 * neutral icon, and hide the support/legal links). `brand.isCustom` tells
 * renderers which case they are in.
 *
 * Failures (BRD-11 / EML-7): the default mode fails closed to the platform
 * brand (entitlement or flag read errors) and reports `degraded: true`; it
 * never caches a failed read. `{ strict: true }` throws a BrandLookupError
 * (code BRAND_LOOKUP_FAILED, retryable) instead, for client-facing sends
 * and public reports that must retry rather than go out with the wrong
 * identity.
 *
 * Caches (BRD-16): per process, no cross-instance invalidation.
 *   - BrandConfig docs: 5 min, cleared by clearBrandCache. A per-key
 *     generation counter stops a read that started before a save from
 *     re-caching the old doc after the save cleared it.
 *   - Org meta (name, lifecycleStatus): 60 s, cleared by clearBrandCache.
 *   - Tier (tierService) and flags (flagService): 5 min, their own caches.
 * Before running more than one backend process, move brand, tier, flag and
 * permission invalidation to a shared channel together (or shorten TTLs).
 */

const BrandConfig = require('../models/BrandConfig');
const Organization = require('../models/Organization');
const tierService = require('./tierService');
const flagService = require('./flagService');
const { appUrl } = require('../config/appUrl');

// What SupaRank looks like when nothing is configured.
const HARDCODED_DEFAULTS = Object.freeze({
  productName: 'SupaRank',
  logoUrl: '', // empty = frontend renders the built-in logomark
  logoIconUrl: '',
  faviconUrl: '',
  primaryColor: '#2B5BE8',
  emailFromName: 'SupaRank',
  supportEmail: 'support@suparank.ai',
  termsUrl: '/terms',
  privacyUrl: '/privacy',
  loginCopy: { headline: '', subline: '' },
  hideAttribution: false,
});

// Fields an org may override, and the shape returned to browsers.
const OVERRIDABLE_FIELDS = [
  'productName',
  'logoUrl',
  'logoIconUrl',
  'faviconUrl',
  'primaryColor',
  'emailFromName',
  'supportEmail',
  'termsUrl',
  'privacyUrl',
  'hideAttribution',
];

const URL_FIELDS = ['logoUrl', 'logoIconUrl', 'faviconUrl', 'termsUrl', 'privacyUrl'];
const IMAGE_URL_FIELDS = new Set(['logoUrl', 'logoIconUrl', 'faviconUrl']);
const LEGAL_URL_FIELDS = new Set(['termsUrl', 'privacyUrl']);
const URL_MAX = 2048;
const EMAIL_MAX = 254;
const URL_LABELS = {
  logoUrl: 'Logo URL',
  logoIconUrl: 'Icon URL',
  faviconUrl: 'Favicon URL',
  termsUrl: 'Terms of Service URL',
  privacyUrl: 'Privacy Policy URL',
};

// SPEC-ASSETS (Dec 20): an uploaded logo is stored as a brand ReportAsset
// and the field holds its same-origin path, relative so it works on every
// tenant host and in dev over http. Only this exact form, only for these
// two fields: other /api/ paths stay refused (BRD-8). brandController checks
// the asset belongs to the org (brandLogoService.brandPathError).
const REPORT_WIDGET_SPEC = require('../config/reportWidgetSpec.json');
const BRAND_ASSET_PREFIX = REPORT_WIDGET_SPEC.limits.assetPathPrefix; // '/api/public/report-assets/'
const BRAND_ASSET_ID_RE = new RegExp(REPORT_WIDGET_SPEC.limits.assetIdPattern);
const BRAND_ASSET_FIELDS = new Set(['logoUrl', 'logoIconUrl']);

/** Exactly `/api/public/report-assets/<assetId>` (no host, query, fragment or suffix). */
function isBrandAssetPath(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  return v.startsWith(BRAND_ASSET_PREFIX) && BRAND_ASSET_ID_RE.test(v.slice(BRAND_ASSET_PREFIX.length));
}

/**
 * The absolute URL of a brand asset path on `origin` (default appUrl()),
 * for places that send the logo off-site (emails, pre-auth tenant pages that
 * only keep https). Any other value is returned unchanged.
 */
function absoluteBrandUrl(value, origin = null) {
  if (!isBrandAssetPath(value)) return value;
  const base = String(origin || appUrl()).trim().replace(/\/+$/, '');
  return `${base}${value.trim()}`;
}

/** A copy of a brand (or report brand) with logoUrl and logoIconUrl made absolute. */
function withAbsoluteLogos(brand, origin = null) {
  if (!brand || typeof brand !== 'object') return brand;
  const out = { ...brand };
  for (const f of ['logoUrl', 'logoIconUrl']) {
    if (typeof out[f] === 'string' && out[f]) out[f] = absoluteBrandUrl(out[f], origin);
  }
  return out;
}

// Used only when an entitled custom brand has no product name AND the org
// name cannot be read. Never the platform name (D6).
const NEUTRAL_PRODUCT_NAME = 'Client portal';

const CACHE_TTL = 5 * 60 * 1000;
const ORG_META_TTL = 60 * 1000;
const _cache = new Map(); // key → { value, ts, ttl }
const _gen = new Map(); // key → generation (bumped on every clear)
let _epoch = 0; // bumped on a full clear

class BrandLookupError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'BrandLookupError';
    this.code = 'BRAND_LOOKUP_FAILED';
    this.status = 503;
    this.retryable = true;
    if (cause) this.cause = cause;
  }
}

function _getCached(key) {
  const entry = _cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > (entry.ttl || CACHE_TTL)) {
    _cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function _genOf(key) {
  return `${_epoch}:${_gen.get(key) || 0}`;
}

function _bump(key) {
  _gen.set(key, (_gen.get(key) || 0) + 1);
}

function clearBrandCache(organizationId = null) {
  if (organizationId) {
    const scopeKey = BrandConfig.scopeKeyFor(organizationId);
    for (const key of [scopeKey, 'resolved:' + scopeKey, 'org:' + scopeKey]) {
      _cache.delete(key);
      _bump(key);
    }
  } else {
    _cache.clear();
    _gen.clear();
    _epoch += 1;
  }
}

async function _getDoc(scopeKey) {
  const cached = _getCached(scopeKey);
  if (cached !== undefined) return cached;
  const gen = _genOf(scopeKey);
  const doc = await BrandConfig.findOne({ scopeKey }).lean();
  // BRD-16: a save that cleared this key while we were reading wins.
  if (_genOf(scopeKey) === gen) {
    _cache.set(scopeKey, { value: doc || null, ts: Date.now(), ttl: CACHE_TTL });
  }
  return doc || null;
}

/** Org name + lifecycle status (60 s cache; errors are never cached). */
async function _getOrgMeta(organizationId) {
  const key = 'org:' + BrandConfig.scopeKeyFor(organizationId);
  const cached = _getCached(key);
  if (cached !== undefined) return cached;
  const gen = _genOf(key);
  const org = await Organization.findById(organizationId).select('name lifecycleStatus').lean();
  const value = org ? { name: org.name || '', lifecycleStatus: org.lifecycleStatus || 'active' } : null;
  if (_genOf(key) === gen) _cache.set(key, { value, ts: Date.now(), ttl: ORG_META_TTL });
  return value;
}

/** Overlay non-empty override values onto a base brand. */
function _merge(base, doc) {
  if (!doc) return { ...base, loginCopy: { ...base.loginCopy } };
  const out = { ...base, loginCopy: { ...base.loginCopy } };
  for (const field of OVERRIDABLE_FIELDS) {
    const v = doc[field];
    if (typeof v === 'boolean') out[field] = v;
    else if (v != null && v !== '') out[field] = v;
  }
  if (doc.loginCopy?.headline) out.loginCopy.headline = doc.loginCopy.headline;
  if (doc.loginCopy?.subline) out.loginCopy.subline = doc.loginCopy.subline;
  return out;
}

/** The platform's own brand (hardcoded defaults + admin-editable platform doc). */
async function getPlatformBrand() {
  const platformDoc = await _getDoc('platform');
  return { ..._merge(HARDCODED_DEFAULTS, platformDoc), isCustom: false };
}

/**
 * D5: true when the org's tier carries custom.whiteLabel OR the org is in
 * its offboarding grace (lifecycleStatus 'winding_down'). Keeps brand,
 * sender identity, tenant templates and domains through the grace.
 * Lookup errors: false (fail closed), or a BrandLookupError with strict.
 * Do NOT use this for SaaS-mode decisions (see isSaasModeEntitled).
 */
async function isWhiteLabelEntitled(organizationId, { strict = false } = {}) {
  if (!organizationId) return false;
  let tierGrants = false;
  try {
    const { config } = await tierService.getOrgTierConfig(organizationId);
    tierGrants = Boolean(config?.custom?.whiteLabel);
  } catch (err) {
    if (strict) throw new BrandLookupError('White-label entitlement lookup failed', err);
    return false; // entitlement check failing must not grant white-label
  }
  if (tierGrants) return true;
  try {
    const meta = await _getOrgMeta(organizationId);
    return meta?.lifecycleStatus === 'winding_down';
  } catch (err) {
    if (strict) throw new BrandLookupError('Organization lifecycle lookup failed', err);
    return false;
  }
}

// ─── Branded client reports (px/SPEC.md P7) ─────────────────────

/**
 * The brand fields a Pro org (custom.brandedReports, no white-label) may set:
 * its name for "Prepared by", its logo and its colour on client report pages
 * and PDFs. Everything else (domain, email, portal, hiding the SupaRank
 * footer) stays white-label (Agency).
 */
const REPORT_BRAND_FIELDS = Object.freeze(['productName', 'logoUrl', 'logoIconUrl', 'primaryColor']);

/** true when the org may brand its client reports (white-label implies it). */
async function isBrandedReportsEntitled(organizationId, { strict = false } = {}) {
  if (!organizationId) return false;
  try {
    const { config } = await tierService.getOrgTierConfig(organizationId);
    return Boolean(config?.custom?.brandedReports || config?.custom?.whiteLabel);
  } catch (err) {
    if (strict) throw new BrandLookupError('Branded reports entitlement lookup failed', err);
    return false;
  }
}

/**
 * The report-only brand of an org that is entitled to branded reports:
 * { preparedBy, logoUrl, logoIconUrl, primaryColor } or null (not entitled,
 * or nothing saved). Client report pages and PDFs show it with the SupaRank
 * footer kept ("Prepared by <agency>").
 */
async function getReportBrandForOrg(organizationId, { strict = false } = {}) {
  if (!organizationId) return null;
  if (!(await isBrandedReportsEntitled(organizationId, { strict }))) return null;
  let doc;
  try {
    doc = _sanitizeOrgDoc(await _getDoc(BrandConfig.scopeKeyFor(organizationId)));
  } catch (err) {
    if (strict) throw new BrandLookupError('Brand config lookup failed', err);
    return null;
  }
  if (!doc) return null;
  const pick = (f) => (typeof doc[f] === 'string' && doc[f].trim() ? doc[f].trim() : '');
  const out = {
    preparedBy: pick('productName'),
    logoUrl: pick('logoUrl'),
    logoIconUrl: pick('logoIconUrl'),
    primaryColor: pick('primaryColor'),
  };
  return out.preparedBy || out.logoUrl || out.logoIconUrl || out.primaryColor ? out : null;
}

/**
 * True when the org's tier carries the SaaS-mode entitlement (Phase 16).
 * Deliberately TIER ONLY: lifecycleService.reconcile uses it to detect a
 * re-subscription, so a winding_down org must not count as entitled here.
 */
async function isSaasModeEntitled(organizationId) {
  try {
    const { config } = await tierService.getOrgTierConfig(organizationId);
    return Boolean(config?.custom?.saasMode);
  } catch {
    return false; // entitlement check failing must not grant SaaS mode
  }
}

// ─── URL rules (D7) ─────────────────────────────────────────────

const DEFAULT_PLATFORM_HOSTS = 'app.suparank.ai,suparank.ai,www.suparank.ai';
const DEFAULT_FALLBACK_ORIGIN = 'wl.suparank.ai';

function _hostOf(value) {
  try {
    return new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Hosts that serve this app (same-origin requests carry the session cookie). */
function platformHostnames() {
  const hosts = new Set(['localhost', '127.0.0.1']);
  for (const h of String(process.env.PLATFORM_HOSTS || DEFAULT_PLATFORM_HOSTS).split(',')) {
    const host = _hostOf(h.trim());
    if (host) hosts.add(host);
  }
  for (const v of [appUrl(), process.env.FRONTEND_URL, process.env.CF_FALLBACK_ORIGIN || DEFAULT_FALLBACK_ORIGIN]) {
    const host = v ? _hostOf(String(v).trim()) : '';
    if (host) hosts.add(host);
  }
  return hosts;
}

function _parseHttps(value) {
  if (typeof value !== 'string' || value.length > URL_MAX) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

/** Absolute https URL of at most 2048 characters (D7). */
function isAbsoluteHttpsUrl(value) {
  return _parseHttps(typeof value === 'string' ? value.trim() : value) !== null;
}

/**
 * An app API path other than the public image proxy (BRD-8). The path is
 * normalized the way the app's router would before the check (R4-2):
 * decoded, runs of slashes and backslashes collapsed to one slash (Next
 * 308-redirects '//api/...' and '/\api/...' to '/api/...'), and dot
 * segments resolved.
 */
function _isAppApiPath(pathname) {
  let p = String(pathname || '').toLowerCase();
  // Decode up to three times so '%252f' style double encoding cannot hide
  // a separator. Stop when a pass changes nothing or the value is malformed.
  for (let i = 0; i < 3; i += 1) {
    let next;
    try {
      next = decodeURIComponent(p);
    } catch {
      break; // keep the last good value
    }
    if (next === p) break;
    p = next;
  }
  p = p.replace(/[\\/]+/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  try {
    p = new URL(p, 'https://normalize.invalid').pathname;
  } catch {
    // keep the collapsed path
  }
  if (p.startsWith('/api/b2-image/')) return false;
  return p === '/api' || p.startsWith('/api/');
}

/**
 * Error sentence for an org-scoped URL value, or null when it is fine.
 * Org scope: absolute https only, max 2048. Image URLs may not point at an
 * app API path on a platform host (BRD-8). Legal URLs may not point at a
 * platform host at all (those are SupaRank's pages, and tenant hosts
 * redirect /terms and /privacy to /login).
 */
function _orgUrlError(field, value, extraHosts = null) {
  const label = URL_LABELS[field] || field;
  if (value.length > URL_MAX) return `${label} must be at most ${URL_MAX} characters.`;
  // SPEC-ASSETS: an uploaded logo (the exact brand asset path).
  if (BRAND_ASSET_FIELDS.has(field) && isBrandAssetPath(value)) return null;
  const u = _parseHttps(value);
  if (!u) return `${label} must be a full link that starts with https://.`;
  const host = u.hostname.toLowerCase();
  const appHost = platformHostnames().has(host) || Boolean(extraHosts && extraHosts.has(host));
  if (LEGAL_URL_FIELDS.has(field) && appHost) {
    return `${label} must point to a page on your own website.`;
  }
  if (IMAGE_URL_FIELDS.has(field) && appHost && _isAppApiPath(u.pathname)) {
    return `${label} must be a link to an image file.`;
  }
  return null;
}

/** Platform scope (admin-edited platform doc): https, or a same-site path. */
function _platformUrlError(field, value) {
  const label = URL_LABELS[field] || field;
  if (value.length > URL_MAX) return `${label} must be at most ${URL_MAX} characters.`;
  if (value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\')) {
    if (IMAGE_URL_FIELDS.has(field) && _isAppApiPath(value.split(/[?#]/)[0])) {
      return `${label} must be a link to an image file.`;
    }
    return null;
  }
  const u = _parseHttps(value);
  if (!u) return `${label} must be a full https:// link or a path that starts with /.`;
  if (IMAGE_URL_FIELDS.has(field) && platformHostnames().has(u.hostname.toLowerCase()) && _isAppApiPath(u.pathname)) {
    return `${label} must be a link to an image file.`;
  }
  return null;
}

/**
 * Hostnames used in the URL fields of a brand patch (lowercased). Lets the
 * controller look up custom-domain collisions (an async check).
 */
function urlHostnames(patch) {
  const hosts = new Set();
  for (const field of URL_FIELDS) {
    const v = patch && patch[field];
    if (typeof v === 'string' && v) {
      const u = _parseHttps(v);
      if (u) hosts.add(u.hostname.toLowerCase());
    }
  }
  return hosts;
}

/**
 * Re-check a patch's URL fields against extra app hosts (the custom domains
 * of every tenant). Returns an error sentence or null.
 */
function checkUrlsAgainstHosts(patch, hosts) {
  if (!hosts || hosts.size === 0) return null;
  for (const field of URL_FIELDS) {
    const v = patch && patch[field];
    if (typeof v === 'string' && v) {
      const err = _orgUrlError(field, v, hosts);
      if (err) return err;
    }
  }
  return null;
}

/** Stored org values that break the rules are dropped at render time. */
function _sanitizeOrgDoc(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  for (const field of URL_FIELDS) {
    const v = typeof out[field] === 'string' ? out[field].trim() : '';
    out[field] = v && !_orgUrlError(field, v) ? v : '';
  }
  if (out.supportEmail && !(typeof out.supportEmail === 'string' && EMAIL.test(out.supportEmail))) {
    out.supportEmail = '';
  }
  return out;
}

/** True when the doc carries any brand value the org set itself. */
function _hasCustomIdentity(doc) {
  if (!doc) return false;
  for (const field of OVERRIDABLE_FIELDS) {
    if (field === 'hideAttribution') {
      if (doc.hideAttribution === true) return true;
      continue;
    }
    const v = doc[field];
    if (typeof v === 'string' && v.trim() !== '') return true;
  }
  return Boolean(doc.loginCopy?.headline || doc.loginCopy?.subline);
}

/**
 * D6: the resolved brand of an entitled org with a custom config. Starts
 * from a NEUTRAL base (no SupaRank name, mark, favicon, support address,
 * legal pages or login copy); keeps the platform colour and attribution
 * default.
 */
function _customBrand(platformBrand, doc, orgName) {
  const neutral = {
    ...platformBrand,
    productName: orgName || NEUTRAL_PRODUCT_NAME,
    logoUrl: '',
    logoIconUrl: '',
    faviconUrl: '',
    emailFromName: '',
    supportEmail: '',
    termsUrl: '',
    privacyUrl: '',
    loginCopy: { headline: '', subline: '' },
  };
  const out = _merge(neutral, doc);
  if (!out.emailFromName) out.emailFromName = out.productName;
  out.isCustom = true;
  return out;
}

/**
 * Fully-resolved brand for an org. Falls back to the platform brand when
 * the org has no custom config, is not entitled (D5), or the whiteLabel
 * launch flag is off (Phase 8: the flag is the ops kill-switch: flipping it
 * off de-brands public reports and emails within the flag cache).
 * `entitled` reports the D5 entitlement so settings UIs can distinguish
 * "upgrade" from "switched off".
 *
 * Returns { brand, entitled, applied, hasConfig, config, degraded }.
 *   applied  entitled AND the whiteLabel flag is live (overrides in effect)
 *   config   raw stored overrides (unsanitized), for the settings form
 *   degraded true when a lookup failed and the default mode fell back
 * Options: { strict: true } throws BrandLookupError on a lookup failure
 * that could change the brand. When the reads that worked already prove the
 * answer is the platform brand, it returns that with degraded: true (R4-3).
 */
async function getBrandForOrg(organizationId, { strict = false } = {}) {
  if (!organizationId) {
    const platformBrand = await getPlatformBrand();
    return { brand: platformBrand, entitled: false, applied: false, hasConfig: false, config: null, degraded: false };
  }

  let degraded = false;
  const toLookupError = (err, label) =>
    err instanceof BrandLookupError ? err : new BrandLookupError(`${label} failed`, err);
  const settle = (fn) =>
    Promise.resolve()
      .then(fn)
      .then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error })
      );

  const [platformRes, docRes, entRes, flagRes] = await Promise.all([
    settle(() => getPlatformBrand()),
    settle(() => _getDoc(BrandConfig.scopeKeyFor(organizationId))),
    settle(() => isWhiteLabelEntitled(organizationId, { strict: true })),
    settle(() => flagService.isFlagLive('whiteLabel', { strict: true })),
  ]);

  // Without the platform brand nothing can render (both modes throw).
  if (!platformRes.ok) {
    if (strict) throw toLookupError(platformRes.error, 'Platform brand lookup');
    throw platformRes.error;
  }
  const platformBrand = platformRes.value;

  if (strict) {
    // R4-3: strict mode exists so a custom brand never silently falls back
    // to the platform brand. Throw only when a failed read could change the
    // outcome. When a read that did succeed already proves the answer is
    // the platform brand (no custom identity saved, not entitled, or the
    // whiteLabel flag off), answer it and report degraded.
    const failures = [
      [docRes, 'Brand config lookup'],
      [entRes, 'White-label entitlement lookup'],
      [flagRes, 'whiteLabel flag lookup'],
    ].filter(([r]) => !r.ok);
    if (failures.length > 0) {
      const platformCertain =
        (docRes.ok && !_hasCustomIdentity(_sanitizeOrgDoc(docRes.value))) ||
        (entRes.ok && !entRes.value) ||
        (flagRes.ok && !flagRes.value);
      if (!platformCertain) {
        const [first, label] = failures[0];
        throw toLookupError(first.error, label);
      }
      for (const [r, label] of failures) console.error(`[brand] ${label} failed (platform brand is certain):`, r.error?.message);
      const entitledKnown = entRes.ok ? Boolean(entRes.value) : false;
      return {
        brand: platformBrand,
        entitled: entitledKnown,
        applied: Boolean(entRes.ok && entRes.value && flagRes.ok && flagRes.value),
        hasConfig: docRes.ok ? Boolean(docRes.value) : false,
        config: docRes.ok ? docRes.value : null,
        degraded: true,
      };
    }
  } else {
    // Default mode: a BrandConfig read error still throws (it is never
    // cached); entitlement and flag errors fail closed to the platform brand.
    if (!docRes.ok) throw docRes.error;
    if (!entRes.ok) {
      console.error('[brand] entitlement lookup failed:', entRes.error?.message);
      degraded = true;
    }
    if (!flagRes.ok) degraded = true;
  }

  const doc = docRes.value;
  const entitled = entRes.ok ? entRes.value : false;
  const flagLive = flagRes.ok ? flagRes.value : false;

  const clean = _sanitizeOrgDoc(doc);
  let brand = platformBrand;
  if (entitled && flagLive && _hasCustomIdentity(clean)) {
    let orgName = '';
    if (!(typeof clean.productName === 'string' && clean.productName.trim())) {
      try {
        orgName = (await _getOrgMeta(organizationId))?.name || '';
      } catch (err) {
        if (strict) throw new BrandLookupError('Organization name lookup failed', err);
        console.error('[brand] org name lookup failed:', err.message);
        degraded = true;
      }
    }
    brand = _customBrand(platformBrand, clean, orgName);
  }

  return {
    brand,
    entitled,
    // The org's overrides are in effect (entitled AND whiteLabel live),
    // whether or not it has saved any (BRD-17).
    applied: Boolean(entitled && flagLive),
    hasConfig: Boolean(doc),
    config: doc, // raw overrides — saves callers a second findOne
    degraded,
  };
}

/**
 * The https origin of a tenant host for absolute brand URLs: the host itself
 * when it is not a platform host, else appUrl().
 */
function originForHost(host) {
  const hostname = _hostOf(String(host || '').trim());
  if (!hostname || platformHostnames().has(hostname)) return appUrl();
  return `https://${hostname}`;
}

/**
 * Resolve a brand from a request Host header (Phase 8): active custom
 * domain → that org's brand; anything else → the platform brand.
 */
async function resolveBrandByHost(host) {
  // Lazy require — keeps brandService free of a hard edge to domainService
  // (which may grow brand-aware features later) and avoids require cycles.
  const domainService = require('./domainService');
  const orgId = await domainService.resolveOrgByHost(host);
  if (orgId) {
    const { brand } = await getBrandForOrg(orgId);
    return brand;
  }
  return getPlatformBrand();
}

/**
 * The logo an EMAIL may show for a resolved brand (D7, EML-11): the square
 * mark, else the wide logo, only when it is an absolute https URL that is
 * not an SVG (Gmail and Outlook do not render SVG). '' means "no image":
 * the email shows a text header. Platform brands keep their own fallback in
 * the email code.
 */
function emailLogoUrl(brand, { origin = null } = {}) {
  for (const raw of [brand?.logoIconUrl, brand?.logoUrl]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    // SPEC-ASSETS: an uploaded logo is a same-origin path. Emails need the
    // absolute URL (appUrl(), or the origin the caller passes).
    const v = absoluteBrandUrl(raw.trim(), origin);
    const u = _parseHttps(v.trim());
    if (!u) continue;
    if (/\.svgz?$/i.test(u.pathname)) continue;
    return v.trim();
  }
  return '';
}

/**
 * SEC-5: emailLogoUrl for an org's email. An uploaded logo (a same-origin
 * path) is served from the org's own live custom domain while it is
 * entitled (domainService.resolveBaseUrl: cached, the host its email links
 * already use), so a white-label email never loads the platform host. An
 * https logo needs no lookup. A failed lookup keeps appUrl() (never throws).
 */
async function emailLogoUrlForOrg(brand, organizationId) {
  const uploaded = [brand?.logoIconUrl, brand?.logoUrl].some((v) => typeof v === 'string' && isBrandAssetPath(v.trim()));
  let origin = null;
  if (uploaded && organizationId) {
    try {
      // Lazy, as in resolveBrandByHost (no require cycle).
      origin = await require('./domainService').resolveBaseUrl(organizationId);
    } catch {
      origin = null;
    }
  }
  return emailLogoUrl(brand, { origin });
}

/**
 * D6/D7 domain activation gate, for domainService.verifyDomain and the
 * branding save while a domain is live. `config` is the RAW org config.
 * Returns { ok, missing: [...field], message }.
 */
function checkDomainActivation(config) {
  const missing = [];
  if (!(typeof config?.productName === 'string' && config.productName.trim())) missing.push('productName');
  for (const field of ['termsUrl', 'privacyUrl']) {
    const v = typeof config?.[field] === 'string' ? config[field].trim() : '';
    if (!v || _orgUrlError(field, v)) missing.push(field);
  }
  if (missing.length === 0) return { ok: true, missing, message: '' };
  return {
    ok: false,
    missing,
    message:
      'Add a product name and full https:// links to your Terms of Service and Privacy Policy in Branding settings. Then this domain can activate.',
  };
}

// ─── Validation ─────────────────────────────────────────────────

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
// eslint-disable-next-line no-control-regex
const SENDER_NAME_FORBIDDEN = /[<>@\u0000-\u001f\u007f]/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validates a brand patch. Returns { ok: true, patch } with only known,
 * sanitized fields, or { ok: false, error }.
 * Empty string clears an override.
 * Options: { scope: 'org' | 'platform' } (default 'org'). D7 rules (absolute
 * https only) apply to org-scoped docs; the admin-edited platform doc may
 * also use same-site paths (its defaults are '/terms' and '/privacy').
 */
function validateBrandPatch(input, { scope = 'org' } = {}) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Invalid payload' };
  }
  const patch = {};

  const strField = (name, max) => {
    if (input[name] === undefined) return null;
    // null clears the override, same as '' — never stringify it to 'null'
    if (input[name] !== null && typeof input[name] !== 'string' && typeof input[name] !== 'number') {
      return `${name} must be a string`;
    }
    const v = input[name] === null ? '' : String(input[name]).trim();
    if (v.length > max) return `${name} must be at most ${max} characters`;
    patch[name] = v;
    return null;
  };

  let err =
    strField('productName', 40) ||
    strField('emailFromName', 60);
  if (err) return { ok: false, error: err };
  // The sender name goes into the From header. Angle brackets, @ and line
  // breaks could fake an address there (sending also sanitizes it).
  if (patch.emailFromName && SENDER_NAME_FORBIDDEN.test(patch.emailFromName)) {
    return { ok: false, error: 'Sender name cannot contain <, > or @.' };
  }

  if (input.primaryColor !== undefined) {
    const v = input.primaryColor === null ? '' : String(input.primaryColor).trim();
    if (v && !HEX_COLOR.test(v)) {
      return { ok: false, error: 'primaryColor must be a #RRGGBB hex color' };
    }
    patch.primaryColor = v;
  }

  for (const name of URL_FIELDS) {
    if (input[name] === undefined) continue;
    if (input[name] !== null && typeof input[name] !== 'string') {
      return { ok: false, error: `${URL_LABELS[name]} must be text.` };
    }
    const v = input[name] === null ? '' : input[name].trim();
    if (v) {
      const urlErr = scope === 'platform' ? _platformUrlError(name, v) : _orgUrlError(name, v);
      if (urlErr) return { ok: false, error: urlErr };
    }
    patch[name] = v;
  }

  if (input.supportEmail !== undefined) {
    const v = input.supportEmail === null ? '' : String(input.supportEmail).trim().toLowerCase();
    if (v.length > EMAIL_MAX) {
      return { ok: false, error: `supportEmail must be at most ${EMAIL_MAX} characters` };
    }
    if (v && !EMAIL.test(v)) {
      return { ok: false, error: 'supportEmail must be a valid email address' };
    }
    patch.supportEmail = v;
  }

  if (input.hideAttribution !== undefined) {
    // null = 'inherit from platform' → stored as an $unset (no schema
    // default, so absent means inherit — see updateBrand)
    patch.hideAttribution = input.hideAttribution === null ? null : Boolean(input.hideAttribution);
  }

  // Partial patch via dot-paths — sending only {loginCopy:{headline}} must
  // not wipe a previously-saved subline
  if (input.loginCopy !== undefined && input.loginCopy !== null) {
    if (input.loginCopy.headline !== undefined) {
      const headline = String(input.loginCopy.headline ?? '').trim();
      if (headline.length > 80) return { ok: false, error: 'loginCopy.headline must be at most 80 characters' };
      patch['loginCopy.headline'] = headline;
    }
    if (input.loginCopy.subline !== undefined) {
      const subline = String(input.loginCopy.subline ?? '').trim();
      if (subline.length > 160) return { ok: false, error: 'loginCopy.subline must be at most 160 characters' };
      patch['loginCopy.subline'] = subline;
    }
  }

  return { ok: true, patch };
}

/** Upsert an org's brand config (or the platform default with orgId null). */
async function updateBrand(organizationId, patch) {
  const scopeKey = BrandConfig.scopeKeyFor(organizationId);
  // null values mean 'remove the override entirely' (inherit) — currently
  // used by hideAttribution, whose false is a real override
  const set = {};
  const unset = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) unset[key] = 1;
    else set[key] = value;
  }
  const update = {
    $setOnInsert: { scopeKey, organizationId: organizationId || null },
  };
  if (Object.keys(set).length > 0) update.$set = set;
  if (Object.keys(unset).length > 0) update.$unset = unset;
  const doc = await BrandConfig.findOneAndUpdate({ scopeKey }, update, {
    new: true,
    upsert: true,
  }).lean();
  clearBrandCache(organizationId);
  return doc;
}

/**
 * CONTRACT C2 (SPEC.md, D14): the org whose brand an ACCOUNT email to this
 * user should carry, or null for the platform brand.
 *   1. The request's verified tenant org, when given.
 *   2. Else, when the user owns no org and has exactly one active (unlocked)
 *      membership, and that org is white-label entitled: that org.
 *   3. Else null (platform).
 * Account emails must never fail on this: lookup errors answer the tenant
 * org or null.
 */
async function resolveAccountBrandOrg(userId, { tenantOrgId = null } = {}) {
  if (tenantOrgId) return tenantOrgId;
  if (!userId) return null;
  try {
    const OrgMember = require('../models/OrgMember');
    if (await Organization.exists({ ownerId: userId })) return null;
    const memberships = await OrgMember.find({ userId, status: 'active', locked: { $ne: true } })
      .select('organizationId')
      .limit(2)
      .lean();
    if (!Array.isArray(memberships) || memberships.length !== 1) return null;
    const orgId = memberships[0].organizationId;
    if (!orgId) return null;
    return (await isWhiteLabelEntitled(orgId)) ? orgId : null;
  } catch (err) {
    console.error('[brand] account brand lookup failed:', err.message);
    return null;
  }
}

module.exports = {
  HARDCODED_DEFAULTS,
  URL_MAX,
  BrandLookupError,
  getPlatformBrand,
  getBrandForOrg,
  resolveBrandByHost,
  isWhiteLabelEntitled,
  isBrandedReportsEntitled,
  getReportBrandForOrg,
  REPORT_BRAND_FIELDS,
  isSaasModeEntitled,
  validateBrandPatch,
  updateBrand,
  clearBrandCache,
  resolveAccountBrandOrg,
  isAbsoluteHttpsUrl,
  platformHostnames,
  urlHostnames,
  checkUrlsAgainstHosts,
  checkDomainActivation,
  emailLogoUrl,
  emailLogoUrlForOrg,
  BRAND_ASSET_PREFIX,
  isBrandAssetPath,
  absoluteBrandUrl,
  withAbsoluteLogos,
  originForHost,
};
