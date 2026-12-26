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
 *  - a token solved for the other gate (siteverify `action` is not this
 *    mode: the widgets use action 'signup' or 'tool')  -> 403 TURNSTILE_FAILED
 *  - Cloudflare unreachable, timed out, answers 'internal-error' (its own
 *    failure, documented as retryable), or rejects OUR secret:
 *      'signup' -> let the request through with an error log (signup still
 *                  needs the emailed code or Google, and an outage at
 *                  Cloudflare must not close signups);
 *      'tool'   -> 503 TURNSTILE_UNAVAILABLE (fails closed).
 *
 * No route uses mode 'tool' any more: it guarded the free tools that spent
 * vendor money for anonymous visitors, and those are gone (2026-12-26). It
 * stays for the day a public endpoint costs money again.
 *
 * `hostname` is not checked: the site key's hostname list in the Cloudflare
 * dashboard already limits where a token can be solved, and a second list
 * here could drift from it (staging, preview hosts) and close signups.
 *
 * Rollout (review fix): the frontend's site key is baked in at build time and
 * the backend secret is read at runtime. Set NEXT_PUBLIC_TURNSTILE_SITE_KEY
 * and wait for the frontend rebuild to be live BEFORE setting
 * TURNSTILE_SECRET_KEY, or every self-serve signup gets 403 with no widget on
 * screen. The signup pages report whether they rendered a widget (header
 * `x-turnstile-site` or body `turnstileSite`: 'on' | 'off'); a tokenless
 * signup from an 'off' frontend while the secret is set logs a MISMATCH line
 * (at most every 10 minutes) and /health shows turnstileFrontendMismatch for
 * an hour. That report comes from the client, so it is a hint for ops only
 * and never changes the verdict.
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
// Cloudflare's own failure (documented as retryable): not the visitor's fault.
const CLOUDFLARE_ERROR_CODES = new Set(['internal-error']);
// Cloudflare's dummy test secrets (1x/2x/3x then zeros then AA) answer without
// the widget's real action, so the action check is skipped for them.
const TEST_SECRET_RE = /^[123]x0+AA$/;

// The signup pages say whether they rendered a widget (see the header).
const SITE_HEADER = 'x-turnstile-site';
const MISMATCH_LOG_EVERY_MS = 10 * 60 * 1000;
const MISMATCH_WINDOW_MS = 60 * 60 * 1000;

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

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

let warnedTestSecret = false;

/**
 * Security review: one of Cloudflare's dummy TEST secrets in production
 * (copied from staging). It accepts any token, the public dummy one too, so
 * the bot gate would be off for signup with no log line.
 * Treated as not configured there (signup logged), logged once
 * and shown on /health (turnstileTestSecretInProduction).
 */
function testSecretInProduction() {
  return isProduction() && TEST_SECRET_RE.test(secret());
}

/** Is a Turnstile secret configured on this backend? (switchon readiness reads it.) */
function isTurnstileConfigured() {
  if (secret() === '') return false;
  if (testSecretInProduction()) {
    if (!warnedTestSecret) {
      warnedTestSecret = true;
      console.error('[turnstile] TURNSTILE_SECRET_KEY is a Cloudflare TEST secret in production: treated as '
        + 'not configured (signup without the bot check). Set the real secret.');
    }
    return false;
  }
  return true;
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
 * One siteverify call. `expectedAction` is the gate's mode: a token whose
 * reported action differs is refused. Resolves
 *   { ok: true } | { ok: false, reason: 'rejected', codes } |
 *   { ok: false, reason: 'unavailable', detail }
 * Never throws.
 */
async function siteverify(token, expectedAction) {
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
    if (data.success === true) {
      // A token solved on the other gate's widget. Only checked when
      // Cloudflare reports an action (it always does for a real secret).
      if (expectedAction && typeof data.action === 'string' && data.action !== expectedAction
        && !TEST_SECRET_RE.test(secret())) {
        console.warn(`[turnstile] token action "${String(data.action).slice(0, 40)}" is not "${expectedAction}": refused`);
        return { ok: false, reason: 'rejected', codes: ['action-mismatch'] };
      }
      return { ok: true };
    }
    const codes = Array.isArray(data['error-codes']) ? data['error-codes'].map(String) : [];
    if (codes.some((c) => CONFIG_ERROR_CODES.has(c))) {
      return { ok: false, reason: 'unavailable', detail: `config ${codes.join(',')}` };
    }
    if (codes.some((c) => CLOUDFLARE_ERROR_CODES.has(c))) {
      return { ok: false, reason: 'unavailable', detail: `cloudflare ${codes.join(',')}` };
    }
    return { ok: false, reason: 'rejected', codes };
  } catch (err) {
    return { ok: false, reason: 'unavailable', detail: err && (err.name === 'TimeoutError' ? 'timeout' : err.message) };
  }
}

let warnedUnconfigured = false;
let lastMismatchAt = 0;
let lastMismatchLogAt = 0;

/** The page that sent this request says it rendered no widget (no site key in its build). */
function frontendReportsNoWidget(req) {
  const header = req.headers ? req.headers[SITE_HEADER] : undefined;
  const body = req.body && typeof req.body === 'object' ? req.body.turnstileSite : undefined;
  return header === 'off' || body === 'off';
}

function noteFrontendMismatch(now = Date.now()) {
  lastMismatchAt = now;
  if (now - lastMismatchLogAt < MISMATCH_LOG_EVERY_MS) return;
  lastMismatchLogAt = now;
  console.error('[turnstile] MISMATCH: TURNSTILE_SECRET_KEY is set but the frontend build has no '
    + 'NEXT_PUBLIC_TURNSTILE_SITE_KEY. Self-serve signups are refused (403 TURNSTILE_REQUIRED) with no '
    + 'widget on screen. Set the site key and rebuild the frontend, or unset the secret.');
}

/**
 * /health: a signup page without a site key sent a tokenless signup in the
 * last hour while the secret is set. Client-reported: a hint for ops only.
 */
function turnstileFrontendMismatchSeen(now = Date.now()) {
  return isTurnstileConfigured() && lastMismatchAt > 0 && now - lastMismatchAt < MISMATCH_WINDOW_MS;
}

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
  if (!token) {
    if (mode === 'signup' && frontendReportsNoWidget(req)) noteFrontendMismatch();
    return refuse(403, 'TURNSTILE_REQUIRED');
  }
  if (token.length > MAX_TOKEN_LENGTH) return refuse(403, 'TURNSTILE_FAILED');

  const result = await siteverify(token, mode);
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

/** Tests only: forget the mismatch state. */
function _resetForTests() {
  lastMismatchAt = 0;
  lastMismatchLogAt = 0;
  warnedUnconfigured = false;
  warnedTestSecret = false;
}

module.exports = { requireTurnstile, isTurnstileConfigured, testSecretInProduction, turnstileFrontendMismatchSeen, _resetForTests };
