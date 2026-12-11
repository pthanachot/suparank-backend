/**
 * Signed state for the Publish OAuth and WordPress "Authorize Application"
 * flows (pub/SPEC.md section 4, section 5 callbacks).
 *
 * Same design as the Bing state (bingOAuth.createOAuthState / verifyState):
 * HMAC-SHA256 over a base64url JSON payload, 10 minute expiry, a nonce the
 * Next proxy keeps in the httpOnly publish_oauth_nonce cookie and relays as
 * X-Publish-Nonce. The key is derived with its own HKDF label, so a Google or
 * Bing state can never be replayed here (and the reverse). The provider is
 * signed too, so a Webflow state cannot finish a HubSpot connect.
 *
 * Payload: { orgId, workspaceNumber, userId, nonce, exp, provider, extra }.
 * `extra` is for small non-secret values (for example the WordPress site URL
 * or a Shopify shop domain). The state travels in URLs: never put a secret in it.
 */

const crypto = require('crypto');
const { PublishError, CODES } = require('./errors');
const { isProviderId } = require('./providers');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_STATE_CHARS = 4096;
const MAX_EXTRA_CHARS = 1024;
const HKDF_LABEL = 'suparank:publish-oauth-state:v1';
const DEV_STATE_BASE = 'suparank-dev-only-publish-state-base';

let stateKeyMemo = null;

/** HMAC key from GSC_STATE_SECRET or the token key, with a Publish-only label. */
function stateKey() {
  const explicit = process.env.GSC_STATE_SECRET;
  let base = explicit || process.env.GSC_TOKEN_ENCRYPTION_KEY;
  if (!base) {
    const nodeEnv = process.env.NODE_ENV;
    if (nodeEnv !== 'development' && nodeEnv !== 'test') {
      throw new PublishError(CODES.NOT_CONFIGURED, undefined, { detail: { reason: 'state_secret' } });
    }
    base = DEV_STATE_BASE;
  }
  const memoKey = `${explicit ? 's' : 'k'}:${base}`;
  if (stateKeyMemo && stateKeyMemo.memoKey === memoKey) return stateKeyMemo.key;
  const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(base), 'utf8'), Buffer.alloc(0), HKDF_LABEL, 32));
  stateKeyMemo = { memoKey, key };
  return key;
}

function badState(reason) {
  const err = new PublishError(CODES.BAD_STATE, undefined, { detail: { reason } });
  err.reason = reason;
  return err;
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sign(encoded) {
  return crypto.createHmac('sha256', stateKey()).update(encoded).digest();
}

/**
 * @param {object} input { orgId, workspaceNumber, userId, provider, extra?, now? }
 * @returns {{ state: string, nonce: string }}
 */
function createState({ orgId, workspaceNumber, userId, provider, extra = null, now = Date.now() } = {}) {
  if (!orgId) throw new Error('createState: orgId is required');
  if (!userId) throw new Error('createState: userId is required');
  if (!isProviderId(provider)) throw new Error('createState: unknown provider');
  if (extra != null && (typeof extra !== 'object' || Array.isArray(extra))) throw new Error('createState: extra must be an object');
  if (extra != null && JSON.stringify(extra).length > MAX_EXTRA_CHARS) throw new Error('createState: extra is too large');
  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = {
    orgId: String(orgId),
    workspaceNumber: workspaceNumber == null ? null : String(workspaceNumber),
    userId: String(userId),
    nonce,
    exp: now + STATE_TTL_MS,
    provider,
    extra: extra || null,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { state: `${encoded}.${sign(encoded).toString('hex')}`, nonce };
}

/**
 * Checks format, HMAC (constant time), expiry, provider and the nonce from
 * the caller's cookie. Returns the payload or throws PublishError BAD_STATE
 * (err.reason: format | signature | expired | provider | nonce).
 */
function verifyState(state, { nonce, provider, now = Date.now() } = {}) {
  if (typeof state !== 'string' || !state || state.length > MAX_STATE_CHARS) throw badState('format');
  const parts = state.split('.');
  if (parts.length !== 2 || !parts[0] || !/^[0-9a-f]{64}$/.test(parts[1])) throw badState('format');
  if (!crypto.timingSafeEqual(sign(parts[0]), Buffer.from(parts[1], 'hex'))) throw badState('signature');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw badState('format');
  }
  if (!payload || typeof payload !== 'object' || !payload.orgId || !payload.userId
      || typeof payload.nonce !== 'string' || typeof payload.exp !== 'number' || !isProviderId(payload.provider)) {
    throw badState('format');
  }
  if (payload.exp <= now) throw badState('expired');
  // The caller always names the provider it expects; a missing one is refused.
  if (!provider || payload.provider !== provider) throw badState('provider');
  if (!safeEqualString(nonce, payload.nonce)) throw badState('nonce');
  return {
    orgId: String(payload.orgId),
    workspaceNumber: payload.workspaceNumber ?? null,
    userId: String(payload.userId),
    nonce: payload.nonce,
    exp: payload.exp,
    provider: payload.provider,
    extra: payload.extra && typeof payload.extra === 'object' ? payload.extra : null,
  };
}

module.exports = { createState, verifyState, STATE_TTL_MS, HKDF_LABEL };
