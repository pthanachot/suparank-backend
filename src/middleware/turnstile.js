// STUB: abuse lane owns this file (px/SPEC.md contract K8). The switchon lane
// created this minimal stub only so its branch builds and tests run before the
// merge. The integrator keeps the abuse lane's version and drops this one.
//
// K8 exports:
//   requireTurnstile({ mode: 'signup'|'tool' })  Express middleware; the token
//     comes from header `cf-turnstile-response` or body field `turnstileToken`.
//   isTurnstileConfigured()                       TURNSTILE_SECRET_KEY is set.
//
// Stub behaviour (fail closed, never calls Cloudflare): not configured means
// skip (the switchon lane keeps paid tools paused in production on its own);
// configured means refuse, because a stub cannot verify a token.

function isTurnstileConfigured() {
  const v = process.env.TURNSTILE_SECRET_KEY;
  return typeof v === 'string' && v.trim() !== '';
}

function requireTurnstile({ mode = 'tool' } = {}) {
  return function turnstileStub(req, res, next) {
    if (!isTurnstileConfigured()) return next();
    return res.status(403).json({
      error: 'Please complete the check and try again.',
      code: 'TURNSTILE_FAILED',
      mode,
    });
  };
}

module.exports = { requireTurnstile, isTurnstileConfigured };
