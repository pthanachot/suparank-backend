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
 *    scores (600 / 15 min in production), and the old strict per-IP ceiling for
 *    unauthenticated traffic (100 / 15 min), so login/signup brute force stays
 *    as constrained as before. Admin override: SystemSettings.rateLimit.max
 *    (per-user bucket, as before the only knob) and the new optional
 *    rateLimit.ipMax (per-IP bucket).
 *  - req.ip must be the CLIENT, not the Next hop: index.js trusts
 *    TRUST_PROXY_HOPS (default 1) proxy hops, so the Next server must APPEND the
 *    browser's address as the LAST X-Forwarded-For entry.
 *  - A JSON 429 the frontend can act on:
 *      HTTP 429, header Retry-After: <seconds>
 *      { "error": "rate_limited", "message": "<friendly>", "retryAfter": <seconds> }
 */

const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');

const PROD = process.env.NODE_ENV === 'production';
const USER_DEFAULT_MAX = PROD ? 600 : 3000;
const IP_DEFAULT_MAX = PROD ? 100 : 1000;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;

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
  return rateLimitIdentity(req).key;
}

function maxFor(req, settings) {
  const rl = (settings && settings.rateLimit) || {};
  return rateLimitIdentity(req).kind === 'user'
    ? (rl.max || USER_DEFAULT_MAX)
    : (rl.ipMax || IP_DEFAULT_MAX);
}

function retryAfterSeconds(req, windowMs) {
  const reset = req.rateLimit?.resetTime;
  const ms = reset instanceof Date ? reset.getTime() - Date.now() : windowMs;
  return Math.max(1, Math.ceil(ms / 1000));
}

function makeHandler(windowMs) {
  return (req, res) => {
    const retryAfter = retryAfterSeconds(req, windowMs);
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
    handler: makeHandler(IMAGE_WINDOW_MS),
  });
}

// Server-to-server and separately-limited paths (see each limiter's comment).
function skip(req) {
  const url = req.originalUrl || '';
  return url.startsWith('/api/internal/') ||
    // Images are loaded by <img> with no token, several per page, and by the
    // readers of exported articles. Own, much larger per-IP limiter below.
    url.startsWith(IMAGE_ROUTE_PREFIX) ||
    // The notification bell polls every ~90s per tab and has its own per-user
    // limiter (notificationRoutes).
    url.startsWith('/api/notifications') ||
    // Telemetry batches have their own per-user limiter (observeRoutes).
    url.startsWith('/api/observe') ||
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
 */
function buildApiLimiter(getSettings) {
  const windowMs = getSettings().rateLimit?.windowMs || DEFAULT_WINDOW_MS;
  return rateLimit({
    windowMs,
    max: (req) => maxFor(req, getSettings()),
    keyGenerator,
    standardHeaders: true,
    legacyHeaders: false,
    skip,
    handler: makeHandler(windowMs),
  });
}

module.exports = {
  buildApiLimiter,
  buildImageLimiter,
  IMAGE_ROUTE_PREFIX,
  IMAGE_MAX,
  IMAGE_WINDOW_MS,
  rateLimitIdentity,
  keyGenerator,
  maxFor,
  makeHandler,
  skip,
  USER_DEFAULT_MAX,
  IP_DEFAULT_MAX,
  RATE_LIMITED_MESSAGE,
};
