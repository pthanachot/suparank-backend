/**
 * Newsletter tokens and signatures.
 *
 * - randomToken(): 32 random bytes as hex, for subscriber unsubToken / confirmToken.
 * - sign(...parts) / verify(sig, ...parts): HMAC-SHA256 (hex, first 32 chars)
 *   used for the open pixel, click redirects and the Brevo webhook key. Signing
 *   the click target stops the redirect endpoint being an open redirect.
 *
 * Secret: NEWSLETTER_SECRET when set, else derived from ACCESS_TOKEN_SECRET
 * (required at boot), so the pilot needs no new env var. Rotating either one
 * invalidates old open/click links (they then do nothing harmful: the pixel
 * still returns a gif, a click lands on the newsletter page) but NOT
 * unsubscribe links, which use the stored random unsubToken.
 *
 * Resolved per call (tests set env between cases).
 */
const crypto = require('crypto');

function secret() {
  const own = String(process.env.NEWSLETTER_SECRET || '').trim();
  if (own) return own;
  const base = String(process.env.ACCESS_TOKEN_SECRET || '').trim();
  if (!base) throw new Error('newsletter secret unavailable: set NEWSLETTER_SECRET or ACCESS_TOKEN_SECRET');
  return crypto.createHmac('sha256', base).update('suparank-newsletter-v1').digest('hex');
}

function randomToken() {
  return crypto.randomBytes(32).toString('hex');
}

function sign(...parts) {
  return crypto
    .createHmac('sha256', secret())
    .update(parts.map((p) => String(p)).join('\n'))
    .digest('hex')
    .slice(0, 32);
}

const SIG_RE = /^[a-f0-9]{32}$/;

function verify(sig, ...parts) {
  // Shape first: a 32-character string of multi-byte characters would make
  // the two buffers differ in length, and timingSafeEqual throws on that.
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return false;
  const expected = sign(...parts);
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

/** Shape check for stored random tokens before hitting the DB. */
function isTokenShape(t) {
  return typeof t === 'string' && /^[a-f0-9]{64}$/.test(t);
}

/** Path key for the Brevo webhook URL (stable for a given secret). */
function webhookKey() {
  return sign('brevo-webhook');
}

module.exports = { randomToken, sign, verify, isTokenShape, webhookKey };
