/**
 * Microsoft OAuth 2.0 for Bing Webmaster Tools (ints/SPEC.md "Research-driven
 * updates", Bing auth; research B1).
 *
 *   authorize  GET  https://www.bing.com/webmasters/oauth/authorize
 *                   ?response_type=code&client_id&redirect_uri&scope&state
 *   token      POST https://www.bing.com/webmasters/oauth/token (form-encoded)
 *                   grant_type=authorization_code (code valid 5 min) or
 *                   grant_type=refresh_token; access tokens last ~3600 s.
 *   API        {BING_WMT_OAUTH_API_BASE}/{Method} with Authorization: Bearer.
 *
 * Configured = BING_CLIENT_ID + BING_CLIENT_SECRET set and a usable
 * GSC_TOKEN_ENCRYPTION_KEY (tokens are stored encrypted with the GSC helpers).
 * Not configured = the API key path only.
 *
 * The state is signed like the GSC one (HMAC, 10 minutes, orgId,
 * workspaceNumber, userId, nonce, product 'bing') but with its own derived key,
 * so a Google state can never be replayed at the Bing callback (and the
 * reverse). The nonce goes to the Next proxy, which keeps it in the httpOnly
 * bing_oauth_nonce cookie and relays it as X-Bing-Nonce to the callback.
 *
 * Test seams (read per call): BING_OAUTH_AUTHORIZE_URL, BING_OAUTH_TOKEN_URL,
 * BING_WMT_OAUTH_API_BASE. In production only an https override is used
 * (urlOverride); http is for the e2e rig outside production.
 *
 * Never logs a code, a token or the client secret.
 */

const crypto = require('crypto');
const { appUrl } = require('../config/appUrl');
const { encryptionKeyProblem } = require('../models/GscConnection');

const DEFAULT_AUTHORIZE_URL = 'https://www.bing.com/webmasters/oauth/authorize';
const DEFAULT_TOKEN_URL = 'https://www.bing.com/webmasters/oauth/token';
const DEFAULT_OAUTH_API_BASE = 'https://www.bing.com/webmaster/api.svc/json';
// webmaster.manage: SubmitUrlBatch (the IndexNow fallback) needs write access.
const BING_SCOPE = 'webmaster.manage';
const STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 20000;
const MAX_TOKEN_BYTES = 64 * 1024;
const DEFAULT_EXPIRES_IN_S = 3600;
const DEV_STATE_BASE = 'suparank-dev-only-bing-state-base';

const env = (name) => String(process.env[name] || '').trim();

// Overrides already reported as ignored (one loud line per name and value).
const ignoredOverrides = new Set();

/**
 * A Bing URL override from env (test seam), or `fallback`. The API key rides
 * in the query string and the client secret in the token POST body, so in
 * production only an https override is used; anything else (http, junk, a URL
 * with user:password) is ignored with one loud log line. Outside production
 * http is allowed for the e2e rig. Never logs the value itself.
 */
function urlOverride(name, fallback) {
  const raw = env(name);
  if (!raw) return fallback;
  let ok = false;
  try {
    const u = new URL(raw);
    const isProd = process.env.NODE_ENV === 'production';
    ok = !u.username && !u.password && (u.protocol === 'https:' || (!isProd && u.protocol === 'http:'));
  } catch {
    ok = false;
  }
  if (ok) return raw;
  const seen = `${name}=${raw}`;
  if (!ignoredOverrides.has(seen)) {
    ignoredOverrides.add(seen);
    console.error(`[bing] ${name} is set but is not an allowed https URL here; using the default Bing address instead`);
  }
  return fallback;
}

function authorizeUrl() {
  return urlOverride('BING_OAUTH_AUTHORIZE_URL', DEFAULT_AUTHORIZE_URL);
}

function tokenUrl() {
  return urlOverride('BING_OAUTH_TOKEN_URL', DEFAULT_TOKEN_URL);
}

function oauthApiBase() {
  return urlOverride('BING_WMT_OAUTH_API_BASE', DEFAULT_OAUTH_API_BASE).replace(/\/+$/, '');
}

/** Must equal the redirect URI registered with the OAuth client in Bing. */
function redirectUri() {
  return `${appUrl()}/api/bing/callback`;
}

/** null when OAuth can be used here, else 'client' or the encryption-key problem. */
function oauthConfigProblem() {
  if (!env('BING_CLIENT_ID') || !env('BING_CLIENT_SECRET')) return 'client';
  return encryptionKeyProblem() || null;
}

const isOAuthAvailable = () => oauthConfigProblem() === null;

// ─── state ────────────────────────────────────────────────────────────────

let stateKeyMemo = null;

/** HMAC key: from GSC_STATE_SECRET or the token key, with a Bing-only label. */
function stateKey() {
  const explicit = process.env.GSC_STATE_SECRET;
  let base = explicit || process.env.GSC_TOKEN_ENCRYPTION_KEY;
  if (!base) {
    const nodeEnv = process.env.NODE_ENV;
    if (nodeEnv !== 'development' && nodeEnv !== 'test') {
      throw Object.assign(new Error('Bing state secret is not configured'), { code: 'BING_OAUTH_NOT_CONFIGURED' });
    }
    base = DEV_STATE_BASE;
  }
  const memoKey = `${explicit ? 's' : 'k'}:${base}`;
  if (stateKeyMemo && stateKeyMemo.memoKey === memoKey) return stateKeyMemo.key;
  const key = Buffer.from(crypto.hkdfSync(
    'sha256',
    Buffer.from(String(base), 'utf8'),
    Buffer.alloc(0),
    'suparank:bing-oauth-state:v1',
    32
  ));
  stateKeyMemo = { memoKey, key };
  return key;
}

function badState(reason) {
  const err = new Error('The Microsoft sign-in link is invalid or has expired. Start again.');
  err.code = 'BING_BAD_STATE';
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

function signState(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', stateKey()).update(encoded).digest('hex');
  return `${encoded}.${mac}`;
}

function createOAuthState(orgId, workspaceNumber, { userId, now = Date.now() } = {}) {
  if (!orgId) throw new Error('createOAuthState: orgId is required');
  if (!userId) throw new Error('createOAuthState: userId is required');
  const nonce = crypto.randomBytes(16).toString('hex');
  const state = signState({
    orgId: String(orgId),
    workspaceNumber: workspaceNumber == null ? null : String(workspaceNumber),
    userId: String(userId),
    nonce,
    exp: now + STATE_TTL_MS,
    product: 'bing',
  });
  return { state, nonce };
}

/**
 * Format, HMAC (constant time), expiry, product 'bing' and the nonce from the
 * caller's cookie. Throws err.code = 'BING_BAD_STATE'.
 */
function verifyState(state, { nonce, now = Date.now() } = {}) {
  if (typeof state !== 'string' || state.length > 4096) throw badState('format');
  const parts = state.split('.');
  if (parts.length !== 2 || !parts[0] || !/^[0-9a-f]{64}$/.test(parts[1])) throw badState('format');
  const expected = crypto.createHmac('sha256', stateKey()).update(parts[0]).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(parts[1], 'hex'))) throw badState('signature');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw badState('format');
  }
  if (!payload || typeof payload !== 'object' || !payload.orgId || !payload.userId
      || typeof payload.nonce !== 'string' || typeof payload.exp !== 'number') {
    throw badState('format');
  }
  if (payload.product !== 'bing') throw badState('product');
  if (payload.exp <= now) throw badState('expired');
  if (!safeEqualString(nonce, payload.nonce)) throw badState('nonce');
  return {
    orgId: String(payload.orgId),
    workspaceNumber: payload.workspaceNumber ?? null,
    userId: String(payload.userId),
    nonce: payload.nonce,
    exp: payload.exp,
    product: 'bing',
  };
}

/** { authUrl, nonce } for one org, one user and a 10-minute window. */
function generateAuthUrl(orgId, workspaceNumber, { userId } = {}) {
  const { state, nonce } = createOAuthState(orgId, workspaceNumber, { userId });
  const url = new URL(authorizeUrl());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', env('BING_CLIENT_ID'));
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('scope', BING_SCOPE);
  url.searchParams.set('state', state);
  return { authUrl: url.toString(), nonce };
}

// ─── token endpoint ───────────────────────────────────────────────────────

function oauthError(code, { reason = null, httpStatus = null } = {}) {
  const messages = {
    BING_REVOKED: 'Bing no longer accepts the Microsoft sign-in. Connect Bing again.',
    BING_OAUTH_EXCHANGE_FAILED: 'Bing did not finish the Microsoft sign-in. Start the connection again.',
    BING_UPSTREAM: 'Bing Webmaster Tools did not respond. Try again later.',
  };
  const err = new Error(messages[code] || messages.BING_UPSTREAM);
  err.code = code;
  if (reason) err.reason = reason;
  if (httpStatus) err.httpStatus = httpStatus;
  return err;
}

async function readCapped(res) {
  if (!res.body || typeof res.body.getReader !== 'function') return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_TOKEN_BYTES) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error('token response too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * POST the token endpoint. Returns { accessToken, refreshToken|null,
 * expiresAt: Date, scope|null, microsoftAccount|null }. Throws err.code
 * 'invalid_grant' (err.oauthError) when the code / refresh token is refused,
 * BING_UPSTREAM for network or server trouble.
 */
async function tokenRequest(params, { label }) {
  const form = new URLSearchParams({
    ...params,
    client_id: env('BING_CLIENT_ID'),
    client_secret: env('BING_CLIENT_SECRET'),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await fetch(tokenUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      redirect: 'manual',
      signal: controller.signal,
    });
    text = await readCapped(res);
  } catch (err) {
    const why = err && err.name === 'AbortError' ? 'timed out' : (err && err.message) || 'network error';
    console.error(`[bing-oauth] ${label} failed: ${why}`);
    throw oauthError('BING_UPSTREAM');
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }

  if (!res.ok || !json || typeof json.access_token !== 'string' || !json.access_token) {
    const oauthCode = json && typeof json.error === 'string' ? json.error : null;
    console.warn(`[bing-oauth] ${label} answered ${res.status}${oauthCode ? ` (${oauthCode})` : ''}`);
    // invalid_grant: the code expired / was used, or the refresh token was revoked.
    if (oauthCode === 'invalid_grant' || oauthCode === 'unauthorized_client') {
      const err = oauthError(label === 'refresh' ? 'BING_REVOKED' : 'BING_OAUTH_EXCHANGE_FAILED', {
        reason: 'revoked',
        httpStatus: res.status,
      });
      err.oauthError = oauthCode;
      throw err;
    }
    if (res.status >= 400 && res.status < 500) {
      const err = oauthError('BING_OAUTH_EXCHANGE_FAILED', { httpStatus: res.status });
      err.oauthError = oauthCode;
      throw err;
    }
    throw oauthError('BING_UPSTREAM', { httpStatus: res.status });
  }
  const expiresIn = Number(json.expires_in);
  const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_S;
  const account = [json.email, json.user_email, json.user_name, json.username]
    .find((v) => typeof v === 'string' && v.trim());
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
    expiresAt: new Date(Date.now() + seconds * 1000),
    scope: typeof json.scope === 'string' ? json.scope : null,
    microsoftAccount: account ? account.trim().slice(0, 254) : null,
  };
}

/** Authorization code -> tokens (the code is valid 5 minutes). */
async function exchangeCode(code) {
  if (typeof code !== 'string' || !code || code.length > 4096) {
    throw oauthError('BING_OAUTH_EXCHANGE_FAILED');
  }
  return tokenRequest(
    { grant_type: 'authorization_code', code, redirect_uri: redirectUri() },
    { label: 'exchange' }
  );
}

/** Refresh token -> a new access token (and maybe a new refresh token). */
async function refreshAccessToken(refreshToken) {
  if (typeof refreshToken !== 'string' || !refreshToken) throw oauthError('BING_REVOKED', { reason: 'revoked' });
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }, { label: 'refresh' });
}

module.exports = {
  BING_SCOPE,
  REFRESH_MARGIN_MS: 60 * 1000,
  authorizeUrl,
  tokenUrl,
  oauthApiBase,
  urlOverride,
  redirectUri,
  oauthConfigProblem,
  isOAuthAvailable,
  createOAuthState,
  verifyState,
  generateAuthUrl,
  exchangeCode,
  refreshAccessToken,
};
