/**
 * Cloudflare Turnstile gate (K8 / P17, px/SPEC.md; billing map 3.10 D17).
 *
 *   requireTurnstile({ mode: 'signup' | 'tool' })  -> Express middleware
 *   isTurnstileConfigured()                        -> boolean
 *
 * The browser solves the widget (frontend components/security/Turnstile.tsx)
 * and sends the token as header `cf-turnstile-response` or body field
 * `turnstileToken`. The gate checks it with Cloudflare's siteverify API
 * (one POST, bounded by a timeout). A token is single use.
 *
 * Behaviour by environment and mode:
 *
 *                         | secret unset                 | secret set
 *  -----------------------+------------------------------+--------------------------------
 *  not production         | skip (dev, test, CI)         | verify
 *  production, 'signup'   | skip + warning log           | verify
 *  production, 'tool'     | 503 TURNSTILE_NOT_CONFIGURED | verify
 *
 * When the secret is set:
 *  - no token              -> 403 TURNSTILE_REQUIRED
 *  - Cloudflare says no    -> 403 TURNSTILE_FAILED
 *  - Cloudflare unreachable, timed out, or rejects OUR secret:
 *      'signup' -> let the request through with an error log (signup still
 *                  needs the emailed code or Google, and an outage at
 *                  Cloudflare must not close signups);
 *      'tool'   -> 503 TURNSTILE_UNAVAILABLE (the paid public tools fail
 *                  closed: they spend vendor money for anonymous visitors).
 *
 * The middleware is an async function that always either calls next() or
 * answers before its promise settles, so a controller can also run it inline
 * (authController does, for the paths that only sometimes need it).
 * `remoteip` is not sent: behind the Next proxy req.ip may be a proxy address
 * (px/understand/switchon.md 5.3) and it is optional for siteverify.
 */

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const DEFAULT_TIMEOUT_MS = 5000;
// Cloudflare documents tokens of up to 2048 characters.
const MAX_TOKEN_LENGTH = 2048;
const MODES = new Set(['signup', 'tool']);
// Our own configuration is wrong: not the visitor's fault.
const CONFIG_ERROR_CODES = new Set(['missing-input-secret', 'invalid-input-secret']);

const BODIES = Object.freeze({
  TURNSTILE_REQUIRED: Object.freeze({
    error: 'Please complete the security check and try again.',
    code: 'TURNSTILE_REQUIRED',
  }),
  TURNSTILE_FAILED: Object.freeze({
    error: 'The security check did not pass. Refresh the page and try again.',
    code: 'TURNSTILE_FAILED',
  }),
  TURNSTILE_NOT_CONFIGURED: Object.freeze({
    error: 'This free tool is paused for now. You can run the same check in the app.',
    code: 'TURNSTILE_NOT_CONFIGURED',
    paused: true,
  }),
  TURNSTILE_UNAVAILABLE: Object.freeze({
    error: 'We could not run the security check. Try again in a minute.',
    code: 'TURNSTILE_UNAVAILABLE',
  }),
});

function secret() {
  return String(process.env.TURNSTILE_SECRET_KEY || '').trim();
}

/** Is a Turnstile secret configured on this backend? (switchon readiness reads it.) */
function isTurnstileConfigured() {
  return secret() !== '';
}

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function timeoutMs() {
  const n = Number(process.env.TURNSTILE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 30000) : DEFAULT_TIMEOUT_MS;
}

function tokenFrom(req) {
  const header = req.headers ? req.headers['cf-turnstile-response'] : undefined;
  if (typeof header === 'string' && header.trim()) return header.trim();
  const body = req.body && typeof req.body === 'object' ? req.body.turnstileToken : undefined;
  if (typeof body === 'string' && body.trim()) return body.trim();
  return '';
}

/**
 * One siteverify call. Resolves
 *   { ok: true } | { ok: false, reason: 'rejected', codes } |
 *   { ok: false, reason: 'unavailable', detail }
 * Never throws.
 */
async function siteverify(token) {
  try {
    const form = new URLSearchParams({ secret: secret(), response: token });
    const res = await globalThis.fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs()),
    });
    if (!res || !res.ok) return { ok: false, reason: 'unavailable', detail: `http ${res && res.status}` };
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return { ok: false, reason: 'unavailable', detail: 'bad json' };
    if (data.success === true) return { ok: true };
    const codes = Array.isArray(data['error-codes']) ? data['error-codes'].map(String) : [];
    if (codes.some((c) => CONFIG_ERROR_CODES.has(c))) {
      return { ok: false, reason: 'unavailable', detail: `config ${codes.join(',')}` };
    }
    return { ok: false, reason: 'rejected', codes };
  } catch (err) {
    return { ok: false, reason: 'unavailable', detail: err && (err.name === 'TimeoutError' ? 'timeout' : err.message) };
  }
}

let warnedUnconfigured = false;

const refuse = (status, key) => ({ status, body: BODIES[key] });
const pass = (info) => ({ pass: info });

/** The verdict for one request: { pass: info } or { status, body }. */
async function decide(mode, req) {
  if (!isTurnstileConfigured()) {
    if (!isProduction()) return pass({ verified: false, skipped: 'unconfigured' });
    if (mode === 'tool') return refuse(503, 'TURNSTILE_NOT_CONFIGURED');
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn('[turnstile] TURNSTILE_SECRET_KEY is not set: signup runs without the bot check');
    }
    return pass({ verified: false, skipped: 'unconfigured' });
  }

  const token = tokenFrom(req);
  if (!token) return refuse(403, 'TURNSTILE_REQUIRED');
  if (token.length > MAX_TOKEN_LENGTH) return refuse(403, 'TURNSTILE_FAILED');

  const result = await siteverify(token);
  if (result.ok) return pass({ verified: true });
  if (result.reason === 'rejected') return refuse(403, 'TURNSTILE_FAILED');
  // Unavailable (network, timeout, our secret refused).
  if (mode === 'tool') {
    console.error(`[turnstile] siteverify unavailable (tool, refused): ${result.detail}`);
    return refuse(503, 'TURNSTILE_UNAVAILABLE');
  }
  console.error(`[turnstile] siteverify unavailable (signup, let through): ${result.detail}`);
  return pass({ verified: false, skipped: 'unavailable' });
}

/**
 * @param {{ mode: 'signup'|'tool' }} opts
 * @returns {(req, res, next) => Promise<void>}
 */
function requireTurnstile({ mode } = {}) {
  if (!MODES.has(mode)) throw new Error(`requireTurnstile: unknown mode "${mode}"`);

  return async function turnstileGate(req, res, next) {
    let verdict;
    try {
      verdict = await decide(mode, req);
    } catch (err) {
      // Defensive: decide() does not throw, but a gate must never hang a request.
      console.error('[turnstile] gate error:', err && err.message);
      verdict = mode === 'tool' ? refuse(503, 'TURNSTILE_UNAVAILABLE') : pass({ verified: false, skipped: 'error' });
    }
    if (verdict.pass) {
      req.turnstile = verdict.pass;
      return next();
    }
    return res.status(verdict.status).json({ ...verdict.body });
  };
}

module.exports = { requireTurnstile, isTurnstileConfigured };
