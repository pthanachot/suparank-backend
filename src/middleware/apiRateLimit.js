/**
 * The global /api/ rate limiter (QA Nov 2026: N2, B36).
 *
 * THE BUG. All browser traffic reaches this server through the Next.js server,
 * so an IP-keyed limiter saw ONE client: every user of the app shared a single
 * 100-requests-per-15-minutes bucket in production. One writer autosaving and
 * scoring could 429 everybody.
 *
 * THE FIX.
 *  - Key by the authenticated USER when the request carries a valid access
 *    token, else by req.ip. The token is verified exactly as authenticateToken
 *    verifies it (HS256 pinned, ACCESS_TOKEN_SECRET, expiry enforced) but
 *    WITHOUT the user/session lookups: this runs on every request, and an
 *    unverified id is never trusted, so a forged or expired token simply falls
 *    back to the IP bucket. (A revoked-but-unexpired token still keys to its
 *    own user, which only ever rate-limits that user: harmless.)
 *  - Two ceilings: a per-USER bucket sized for an editor that autosaves and
 *    scores, and a strict per-IP ceiling for unauthenticated traffic (the
 *    numbers are in the QA R12 note below). Admin override: SystemSettings.rateLimit.max
 *    (per-user bucket, as before the only knob) and the new optional
 *    rateLimit.ipMax (per-IP bucket).
 *  - req.ip must be the CLIENT, not the Next hop: index.js trusts
 *    TRUST_PROXY_HOPS (default 1) proxy hops, so the Next server must APPEND the
 *    browser's address as the LAST X-Forwarded-For entry.
 *  - A JSON 429 the frontend can act on:
 *      HTTP 429, header Retry-After: <seconds>
 *      { "error": "rate_limited", "message": "<friendly>", "retryAfter": <seconds> }
 *
 * QA R12 (Round 3 retest, "rate limit locks normal users out"). A tester was
 * locked out of the editor for 9.5 minutes: every request, the autosave and
 * the sign-in check of a new tab included, answered 429 until one 15 minute
 * window ended. Four changes:
 *  - The window is ONE MINUTE (was 15). A burst now costs a wait of at most a
 *    minute. Per-minute ceilings: 200 per user, 60 per IP in production. The
 *    admin override (rateLimit.max / ipMax / windowMs) still wins.
 *  - Saving and the session calls have their OWN per-user buckets (fixed
 *    numbers, not the admin override), so a burst of reads, or a low override,
 *    can never block a save or a sign-in check:
 *      save     PUT /api/workspace/:n/content/:n
 *      session  GET /api/auth/verify, /api/auth/profile, /api/organizations,
 *               /api/org/tier-info
 *  - The credential routes (login, signup, codes, password reset) keep the
 *    pre-R12 ceiling exactly: 100 per 15 minutes per IP, always keyed by IP
 *    (a token must not buy a bigger bucket for guessing passwords).
 *  - Every 429 writes one log line (bucket, key, route, count) so the next
 *    lockout can be explained. Never the token, an email or a body.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { visitorKey } = require('../utils/visitorKey');

const PROD = process.env.NODE_ENV === 'production';
// THE NUMBERS, in one place (QA R12). Each is "requests per window".
// General bucket: everything that is not listed below. Admin can override the
// window and both ceilings (SystemSettings.rateLimit).
const DEFAULT_WINDOW_MS = 60 * 1000;
const USER_DEFAULT_MAX = PROD ? 200 : 3000;
const IP_DEFAULT_MAX = PROD ? 60 : 1000;
// Own per-user buckets for saving and for the session calls. Fixed on purpose:
// an admin override of the general bucket must never be able to block these.
const PROTECTED_WINDOW_MS = 60 * 1000;
const SAVE_MAX = PROD ? 120 : 3000;
const SESSION_MAX = PROD ? 120 : 3000;
// Credential routes: the ceiling they had before R12 (the old anonymous
// bucket), per IP. rateLimit.ipMax can lower it, never raise it.
const CREDENTIAL_WINDOW_MS = 15 * 60 * 1000;
const CREDENTIAL_DEFAULT_MAX = PROD ? 100 : 1000;

const RATE_LIMITED_MESSAGE = 'You are sending requests faster than we can handle. Please wait a moment and try again.';

/**
 * Resolve (and memoise on req) who this request is for rate-limit purposes.
 * @returns {{ key: string, kind: 'user'|'ip' }}
 */
function rateLimitIdentity(req, secret = process.env.ACCESS_TOKEN_SECRET) {
  if (req._rateLimitIdentity) return req._rateLimitIdentity;
  let identity = null;
  const header = req.headers?.authorization;
  if (secret && typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) {
      try {
        const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
        const uid = decoded && decoded.userId != null ? String(decoded.userId) : '';
        if (uid) identity = { key: `u:${uid}`, kind: 'user' };
      } catch { /* invalid/expired/forged → fall back to IP */ }
    }
  }
  if (!identity) identity = { key: `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`, kind: 'ip' };
  req._rateLimitIdentity = identity;
  return identity;
}

function keyGenerator(req) {
  const key = rateLimitIdentity(req).key;
  req._rateLimitKey = key;
  return key;
}

// Credential routes are ALWAYS keyed by IP, token or not.
function credentialKeyGenerator(req) {
  const key = `cred:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
  req._rateLimitKey = key;
  return key;
}

// The admin's per-IP number can TIGHTEN this ceiling, never loosen it: that
// number is now read as "per minute" for general traffic, and a value sized
// for one minute must not become the password-guessing allowance.
function credentialMaxFor(settings) {
  const rl = (settings && settings.rateLimit) || {};
  return rl.ipMax ? Math.min(rl.ipMax, CREDENTIAL_DEFAULT_MAX) : CREDENTIAL_DEFAULT_MAX;
}

/**
 * The request PATH the bucket and skip decisions read (QA R12 review).
 *  - Never the query string: "/api/auth/email-login?x=/ai/autocomplete" must
 *    not match a rule written for another path.
 *  - An absolute-form request target ("POST http://host/api/auth/email-login")
 *    is routed by Express on its path, so the limiter reads that same path.
 */
function limiterPath(req) {
  let url = String(req.originalUrl || req.url || '');
  const abs = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(.*)$/i.exec(url);
  if (abs) url = abs[1] || '/';
  const q = url.search(/[?#]/);
  return q === -1 ? url : url.slice(0, q);
}

// Case-insensitive on purpose: Express routes "/api/auth/Email-Login" to the
// login handler (case sensitive routing is off), so a case-variant path must
// land in the same bucket and not in the larger general one.
const SAVE_ROUTE_RE = /^\/api\/workspace\/[^/?]+\/content\/\d+\/?(?:\?|$)/i;
// Report builder autosave (PATCH a design) shares the protected save bucket,
// so a busy editing session can never lock the user out of the rest of the app.
const REPORT_DESIGN_SAVE_RE = /^\/api\/workspace\/[^/?]+\/report-designs\/[a-f0-9]{24}\/?(?:\?|$)/i;
// Client Dashboard autosave (PATCH a dashboard): the same bucket, same reason.
const DASHBOARD_SAVE_RE = /^\/api\/workspace\/[^/?]+\/client-dashboards\/[a-f0-9]{24}\/?(?:\?|$)/i;
const SESSION_ROUTE_RE = /^\/api\/(?:auth\/(?:verify|profile)|organizations|org\/tier-info)\/?(?:\?|$)/i;
// Every route that checks a password, a code or a reset token. change-password
// checks the CURRENT password, so it belongs here too: a stolen session must
// not be able to guess it at the general per-user rate.
const CREDENTIAL_ROUTE_RE = /^\/api\/(?:auth\/(?:email-signup|email-login|google-auth|verify-email|resend-verification|send-verification-code|forgot-password|verify-reset-code|reset-password|validate-reset-token)|users\/change-password)\/?(?:\?|$)/i;
// Settings routes that check the current password (D4 email change, D5 delete
// account). PUT /profile only when it carries one, so ordinary profile saves
// do not use up the login allowance of the address. Needs the parsed body
// (index.js mounts the body parsers before this limiter).
const PROFILE_ROUTE_RE = /^\/api\/users\/profile\/?$/i;
const DELETE_ME_ROUTE_RE = /^\/api\/users\/me\/?$/i;

function isReauthRequest(req, url) {
  const method = String(req.method || '').toUpperCase();
  if (method === 'DELETE' && DELETE_ME_ROUTE_RE.test(url)) return true;
  if (method === 'PUT' && PROFILE_ROUTE_RE.test(url)) {
    const body = req.body;
    return !!body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'currentPassword');
  }
  return false;
}

/**
 * Which bucket a request counts against. A request with no valid token never
 * gets a protected bucket: it will be refused anyway, and anonymous traffic
 * must stay inside the one per-IP ceiling.
 * @returns {'general'|'save'|'session'|'credential'}
 */
function bucketFor(req) {
  const url = limiterPath(req);
  if (CREDENTIAL_ROUTE_RE.test(url) || isReauthRequest(req, url)) return 'credential';
  if (rateLimitIdentity(req).kind !== 'user') return 'general';
  if (req.method === 'PUT' && SAVE_ROUTE_RE.test(url)) return 'save';
  if (req.method === 'PATCH' && (REPORT_DESIGN_SAVE_RE.test(url) || DASHBOARD_SAVE_RE.test(url))) return 'save';
  if (req.method === 'GET' && SESSION_ROUTE_RE.test(url)) return 'session';
  return 'general';
}

// The default ceilings are "per DEFAULT_WINDOW_MS". When an admin has stored a
// longer window (the old settings form always saved 15 minutes) but no max,
// the defaults scale with that window, so a stored window alone can never make
// the limit stricter than the defaults intend. A stored max is used as it is.
function defaultScaleFor(windowMs) {
  const w = Number(windowMs);
  if (!Number.isFinite(w) || w <= DEFAULT_WINDOW_MS) return 1;
  return w / DEFAULT_WINDOW_MS;
}

function maxFor(req, settings, scale = 1) {
  const rl = (settings && settings.rateLimit) || {};
  return rateLimitIdentity(req).kind === 'user'
    ? (rl.max || Math.round(USER_DEFAULT_MAX * scale))
    : (rl.ipMax || Math.round(IP_DEFAULT_MAX * scale));
}

function retryAfterSeconds(req, windowMs) {
  const reset = req.rateLimit?.resetTime;
  const ms = reset instanceof Date ? reset.getTime() - Date.now() : windowMs;
  return Math.max(1, Math.ceil(ms / 1000));
}

// The path only, with long opaque segments (ids, invite or reset tokens)
// masked. Never the query string: it can carry a token.
function safeRoute(req) {
  const path = String(req.originalUrl || req.url || '').split('?')[0].slice(0, 300);
  return path.split('/').map((seg) => (seg.length >= 20 ? ':id' : seg)).join('/');
}

// One line per 429 (QA R12): who (user id or IP), which bucket, which route,
// and the count, so a lockout can be explained afterwards.
function logRateLimited(req, bucket, retryAfter) {
  try {
    const info = req.rateLimit || {};
    // The per-route limiters (sync, score-terms) key by req.user themselves.
    const key = req._rateLimitKey || req._rateLimitIdentity?.key
      || (req.user?.userId ? `u:${req.user.userId}` : `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
    const count = info.used ?? info.current ?? '?';
    const limit = info.limit ?? '?';
    console.warn(`[rate-limit] 429 bucket=${bucket} key=${key} route=${req.method || '-'} ${safeRoute(req)} count=${count} max=${limit} retryAfter=${retryAfter}s`);
  } catch { /* logging must never break the response */ }
}

function makeHandler(windowMs, bucket = 'api') {
  return (req, res) => {
    const retryAfter = retryAfterSeconds(req, windowMs);
    logRateLimited(req, bucket, retryAfter);
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'rate_limited', message: RATE_LIMITED_MESSAGE, retryAfter });
  };
}

const IMAGE_ROUTE_PREFIX = '/api/b2-image/';
const IMAGE_MAX = PROD ? 3000 : 10000;
const IMAGE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Limiter for the public image route (security review, QA round 4). Exported
 * articles point at absolute /api/b2-image/ URLs, so anonymous readers of a
 * customer's page load them: under the strict anonymous bucket (100 per 15
 * minutes, shared with login) a page with a few images, or a handful of
 * readers behind one address, would get 429s. This is a flood guard only:
 * always per IP (a token must not buy a second bucket), and sized so normal
 * reading never reaches it. Responses are cacheable, which keeps real traffic
 * far below it.
 */
function buildImageLimiter() {
  return rateLimit({
    windowMs: IMAGE_WINDOW_MS,
    max: IMAGE_MAX,
    keyGenerator: (req) => `img:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(IMAGE_WINDOW_MS, 'image'),
  });
}

const REPORT_ASSET_ROUTE_PREFIX = '/api/public/report-assets/';

/**
 * Limiter for the public report image route (Client Reports v3). Report
 * pages load their page art and images with no token (client links, the PDF
 * renderer, the monthly email's link), several per page, often through one
 * proxy address, so like the image route it skips the global limiter and
 * gets this per-IP flood guard sized far above normal use. Responses are
 * cached for a year (immutable), which keeps real traffic far below it.
 */
function buildReportAssetLimiter() {
  return rateLimit({
    windowMs: IMAGE_WINDOW_MS,
    max: IMAGE_MAX,
    keyGenerator: (req) => `rasset:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(IMAGE_WINDOW_MS, 'report-asset'),
  });
}

const SITE_ICON_ROUTE_PREFIX = '/api/public/site-icons/';

/** The logos of websites in reports and dashboards: as report images, many small ones per page. */
function buildSiteIconLimiter() {
  return rateLimit({
    windowMs: IMAGE_WINDOW_MS,
    max: IMAGE_MAX,
    keyGenerator: (req) => `sicon:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(IMAGE_WINDOW_MS, 'site-icon'),
  });
}

const REPORT_IMPORT_MAX = PROD ? 20 : 500;
const REPORT_IMPORT_WINDOW_MS = 10 * 60 * 1000;

/**
 * Own per-user limiter for the report import routes (Dec 20, SPEC-ASSETS:
 * POST report-assets/import/pdf and /docx). A PDF import runs a Chrome for
 * up to 100 s and a Word import unpacks up to 15 MB, so each user gets 20
 * imports per 10 minutes on top of the general bucket (which still counts
 * them). Keyed by the signed-in user (authenticateToken runs at the router
 * mount), else the client IP. A JSON 429 with Retry-After past it.
 */
function buildReportImportLimiter({ max = REPORT_IMPORT_MAX, windowMs = REPORT_IMPORT_WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => {
      const key = req.user?.userId ? `rimport:u:${req.user.userId}` : `rimport:ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
      req._rateLimitKey = key;
      return key;
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(windowMs, 'report-import'),
  });
}

const NEWSLETTER_TRACKING_MAX = 300;
const NEWSLETTER_TRACKING_WINDOW_MS = 60 * 1000;

/**
 * Own per-IP limiter for the newsletter open pixel and click redirect
 * (routes/publicNewsletterRoutes.js). They skip the global limiter (mail
 * clients and link scanners burst through one proxy IP right after a send)
 * but each hit writes to the database, so a flood is capped here.
 *
 * Over the limit the request is NOT refused: a 429 would show a broken image
 * or break the reader's link. It is flagged (req.newsletterTrackingLimited)
 * and the controller still answers (the gif, the redirect) without recording.
 */
function buildNewsletterTrackingLimiter({ max = NEWSLETTER_TRACKING_MAX, windowMs = NEWSLETTER_TRACKING_WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => `nl-track:${req.ip || req.socket?.remoteAddress || 'unknown'}`,
    standardHeaders: false,
    legacyHeaders: false,
    handler: (req, _res, next) => {
      req.newsletterTrackingLimited = true;
      next();
    },
  });
}

const TENANT_LOOKUP_ROUTE_RE = /^\/api\/tenant\/(?:brand|resolve)\/?$/i;
const TENANT_LOOKUP_MAX = PROD ? 600 : 10000;
const TENANT_LOOKUP_WINDOW_MS = 60 * 1000;

/**
 * Own per-IP limiter for GET /api/tenant/brand and /api/tenant/resolve
 * (DOM-13). Every tenant login page and every server render on a tenant
 * host asks for these before anyone signs in, so under the general
 * anonymous bucket (60 per minute per IP) one visitor looping unique ?host=
 * values could 429 every tenant's brand and org pinning. The global limiter
 * skips these two paths; this one is sized far above normal use (a page
 * load costs one or two calls) and only caps floods. Always keyed by the
 * forwarded client IP (req.ip: the Next proxies send the browser's address
 * as the last X-Forwarded-For entry), never by a token.
 */
function buildTenantLookupLimiter({ max = TENANT_LOOKUP_MAX, windowMs = TENANT_LOOKUP_WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => {
      const key = `tenant:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
      req._rateLimitKey = key;
      return key;
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(windowMs, 'tenant-lookup'),
  });
}

// AI Audits (aud/SPEC.md section 4): the progress of one running audit.
const AUDIT_STATUS_ROUTE_RE = /^\/api\/public\/visibility-audits\/runs\/[^/]+\/?$/i;
const AUDIT_STATUS_MAX = PROD ? 240 : 10000;
const AUDIT_STATUS_WINDOW_MS = 60 * 1000;

/**
 * Own per-IP limiter for GET /api/public/visibility-audits/runs/:token. A
 * visitor's page asks every few seconds for about three minutes, so under the
 * general anonymous bucket (60 per minute per IP) three people in one office
 * would stop each other's audit page. One small read by an unguessable token;
 * sized for a dozen audits behind one address. Always keyed by the client IP.
 */
function buildAuditStatusLimiter({ max = AUDIT_STATUS_MAX, windowMs = AUDIT_STATUS_WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => {
      const key = `audit-status:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
      req._rateLimitKey = key;
      return key;
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(windowMs, 'audit-status'),
  });
}

const DASHBOARD_PUBLIC_ROUTE_RE = /^\/api\/public\/dashboards\//i;
const DASHBOARD_WINDOW_MS = 60 * 1000;
// A whole office behind one address may open the same link at once (first), or
// several dashboards (second). A link that went around the world still cannot
// cost more than the third. These protect our server. What a link may ask
// Google has its own, much lower limit (services/dashboards/limits.js).
const DASHBOARD_PER_VISITOR_AND_LINK = PROD ? 300 : 3000;
const DASHBOARD_PER_VISITOR = PROD ? 600 : 6000;
const DASHBOARD_PER_LINK = PROD ? 900 : 9000;

/**
 * Own limiters for the client link of a dashboard (GET /api/public/dashboards
 * /:token, /data, /meta). A page asks once per tab and date range, so under
 * the general anonymous bucket (60 per minute per IP) three clients in one
 * office would stop each other. Three counters: visitor and link, visitor over
 * all links (somebody trying addresses), link over all visitors. The token
 * never reaches the store or the log line, only the start of its hash.
 */
function buildDashboardLimiters({
  perVisitorAndLink = DASHBOARD_PER_VISITOR_AND_LINK,
  perVisitor = DASHBOARD_PER_VISITOR,
  perLink = DASHBOARD_PER_LINK,
  windowMs = DASHBOARD_WINDOW_MS,
} = {}) {
  const linkOf = (req) => crypto.createHash('sha256').update(String(req.params.token || '')).digest('hex').slice(0, 16);
  const visitorOf = (req) => visitorKey(req.ip || req.socket?.remoteAddress);
  const limiter = (max, keyOf) => rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => {
      const key = keyOf(req);
      req._rateLimitKey = key;
      return key;
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(windowMs, 'dashboard-link'),
  });
  return [
    limiter(perVisitor, (req) => `dash:v:${visitorOf(req)}`),
    limiter(perVisitorAndLink, (req) => `dash:vl:${visitorOf(req)}:${linkOf(req)}`),
    limiter(perLink, (req) => `dash:l:${linkOf(req)}`),
  ];
}

const PUBLIC_FETCH_ROUTE_RE = /^\/api\/public\/tools\/(?:pages|status|site|sitemap)\/?$/i;
const PUBLIC_FETCH_MAX = PROD ? 240 : 5000;
const PUBLIC_FETCH_WINDOW_MS = 60 * 1000;

/**
 * Own limiter per visitor (utils/visitorKey: an IPv6 /64 is one) for the free
 * page checks (POST /api/public/tools/pages, /status, /site, /sitemap). The
 * browser drives a crawl in many short calls, so one honest visitor passes the
 * anonymous 60 a minute, and would then find the login page rate limited too.
 * The daily fetch units and the calls in flight are the real bound
 * (middleware/publicFetchGuard). This caps a flood of calls that cost no unit,
 * broken bodies included: it runs before the body is read.
 */
function buildPublicFetchLimiter({ max = PUBLIC_FETCH_MAX, windowMs = PUBLIC_FETCH_WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => {
      const key = `pfetch:${visitorKey(req.ip || req.socket?.remoteAddress)}`;
      req._rateLimitKey = key;
      return key;
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: makeHandler(windowMs, 'public-fetch'),
  });
}

const TRACK_ROUTE_RE = /^\/api\/track\/?$/i;
const TRACK_MAX = 120;
const TRACK_WINDOW_MS = 60 * 1000;

/**
 * Own limiter per visitor for POST /api/track (page views and clicks, sent at
 * most every 10 seconds per tab). It runs before the body is read. The address
 * stays in this memory for a minute: it is not stored, and on purpose there is
 * no log line with it. What one address may send in a whole day is
 * services/insights/addressLimit.
 */
function buildTrackLimiter({ max = TRACK_MAX, windowMs = TRACK_WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => `track:${visitorKey(req.ip || req.socket?.remoteAddress)}`,
    standardHeaders: false,
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: 'rate_limited' }),
  });
}

// Server-to-server and separately-limited paths (see each limiter's comment).
function skip(req) {
  // The path only (QA R12 review): with the query string included, any route
  // could skip the limiter by ending its query with "/ai/autocomplete".
  const url = limiterPath(req);
  return url.startsWith('/api/internal/') ||
    // Pre-auth tenant brand and resolve lookups: own per-IP limiter
    // (buildTenantLookupLimiter, wired in routes/tenantRoutes).
    TENANT_LOOKUP_ROUTE_RE.test(url) ||
    // Free page checks: own per-IP limiter (publicToolsRoutes). GET /status is
    // the tools' health check and stays in the general bucket.
    (req.method === 'POST' && PUBLIC_FETCH_ROUTE_RE.test(url)) ||
    // Images are loaded by <img> with no token, several per page, and by the
    // readers of exported articles. Own, much larger per-IP limiter below.
    url.startsWith(IMAGE_ROUTE_PREFIX) ||
    // Report images (v3): same reasoning, own per-IP limiter (publicRoutes).
    url.startsWith(REPORT_ASSET_ROUTE_PREFIX) ||
    // Logos of websites: the same, own per-IP limiter (publicRoutes).
    url.startsWith(SITE_ICON_ROUTE_PREFIX) ||
    // The notification bell polls every ~90s per tab and has its own per-user
    // limiter (notificationRoutes).
    url.startsWith('/api/notifications') ||
    // Telemetry batches have their own per-user limiter (observeRoutes).
    url.startsWith('/api/observe') ||
    // Page views and clicks: own limiter per visitor (buildTrackLimiter).
    TRACK_ROUTE_RE.test(url) ||
    // Newsletter tracking, unsubscribe and the Brevo webhook: mail clients,
    // link scanners and the relay hit these in bursts right after a send, often
    // through one proxy IP. Each is cheap and signature- or token-gated; the
    // pixel and the click have their own generous per-IP limiter
    // (buildNewsletterTrackingLimiter). "View in browser" (/view/:sendId) is
    // signed per send and is one indexed read. Signup (/subscribe) is NOT
    // skipped: it stays on the per-IP bucket.
    /^\/api\/public\/newsletter\/(?:o\/|c\/|view\/|unsubscribe|webhooks\/)/.test(url) ||
    // AI Visits ingest (aiv/SPEC.md section 5): a customer's web server sends
    // every AI bot hit of a site from one IP, and every visitor's beacon may
    // arrive through one edge IP. Key-gated; own in-memory limiter keyed by
    // the site key (controllers/aiVisitsIngestController).
    /^\/api\/public\/ai-visits\//i.test(url) ||
    // AI Audits: the progress poll (GET only, buildAuditStatusLimiter) and the
    // stop links of the emails, which mail providers call in bursts from one
    // address (own per-IP limiter in routes/visibilityAuditPublicRoutes).
    (req.method === 'GET' && AUDIT_STATUS_ROUTE_RE.test(url)) ||
    /^\/api\/public\/visibility-audits\/stop\/[^/]+\/?$/i.test(url) ||
    // The client link of a dashboard: own limiters per visitor and per link
    // (buildDashboardLimiters, wired in routes/dashboardPublicRoutes).
    DASHBOARD_PUBLIC_ROUTE_RE.test(url) ||
    // Ghost-text autocomplete fires on every typing pause; own limiter
    // (workspaceRoutes autocompleteLimiter).
    /\/ai\/autocomplete(?:\?|$)/.test(url) ||
    // QA R9 item 6: the editor's 3 s sync poll, and the term count a tab runs
    // after taking in another tab's save. Two tabs of one writer would fill
    // the per-user bucket and 429 the autosaves. Own limiters (workspaceRoutes).
    /^\/api\/workspace\/[^/?]+\/content\/\d+\/(?:sync|score-terms)(?:\?|$)/.test(url);
}

/**
 * Build the limiter. `getSettings` is read per request for `max` so an admin
 * change applies without a rebuild; windowMs is fixed at construction.
 *
 * QA R12: one middleware, four buckets (see bucketFor). Each bucket is its
 * own express-rate-limit instance with its own in-memory store, so a request
 * is counted exactly once, in exactly one bucket.
 */
function buildApiLimiter(getSettings) {
  const windowMs = getSettings().rateLimit?.windowMs || DEFAULT_WINDOW_MS;
  const defaultScale = defaultScaleFor(windowMs);
  const common = { standardHeaders: true, legacyHeaders: false };
  const limiters = {
    general: rateLimit({
      ...common,
      windowMs,
      max: (req) => maxFor(req, getSettings(), defaultScale),
      keyGenerator,
      handler: makeHandler(windowMs, 'general'),
    }),
    save: rateLimit({
      ...common,
      windowMs: PROTECTED_WINDOW_MS,
      max: SAVE_MAX,
      keyGenerator,
      handler: makeHandler(PROTECTED_WINDOW_MS, 'save'),
    }),
    session: rateLimit({
      ...common,
      windowMs: PROTECTED_WINDOW_MS,
      max: SESSION_MAX,
      keyGenerator,
      handler: makeHandler(PROTECTED_WINDOW_MS, 'session'),
    }),
    credential: rateLimit({
      ...common,
      windowMs: CREDENTIAL_WINDOW_MS,
      max: () => credentialMaxFor(getSettings()),
      keyGenerator: credentialKeyGenerator,
      handler: makeHandler(CREDENTIAL_WINDOW_MS, 'credential'),
    }),
  };
  return (req, res, next) => {
    if (skip(req)) return next();
    return limiters[bucketFor(req)](req, res, next);
  };
}

module.exports = {
  buildApiLimiter,
  buildImageLimiter,
  buildReportAssetLimiter,
  REPORT_ASSET_ROUTE_PREFIX,
  buildSiteIconLimiter,
  SITE_ICON_ROUTE_PREFIX,
  buildReportImportLimiter,
  REPORT_IMPORT_MAX,
  REPORT_IMPORT_WINDOW_MS,
  buildNewsletterTrackingLimiter,
  buildTenantLookupLimiter,
  buildAuditStatusLimiter,
  AUDIT_STATUS_MAX,
  AUDIT_STATUS_WINDOW_MS,
  buildDashboardLimiters,
  buildPublicFetchLimiter,
  PUBLIC_FETCH_MAX,
  buildTrackLimiter,
  TRACK_MAX,
  TENANT_LOOKUP_MAX,
  TENANT_LOOKUP_WINDOW_MS,
  NEWSLETTER_TRACKING_MAX,
  NEWSLETTER_TRACKING_WINDOW_MS,
  IMAGE_ROUTE_PREFIX,
  IMAGE_MAX,
  IMAGE_WINDOW_MS,
  rateLimitIdentity,
  keyGenerator,
  maxFor,
  makeHandler,
  skip,
  bucketFor,
  safeRoute,
  USER_DEFAULT_MAX,
  IP_DEFAULT_MAX,
  DEFAULT_WINDOW_MS,
  SAVE_MAX,
  SESSION_MAX,
  CREDENTIAL_DEFAULT_MAX,
  CREDENTIAL_WINDOW_MS,
  RATE_LIMITED_MESSAGE,
};
