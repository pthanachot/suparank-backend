const { google } = require('googleapis');
const crypto = require('crypto');
const GscConnection = require('../models/GscConnection');
const { encrypt, decrypt } = GscConnection;
const Site = require('../models/Site');
const GscPeriodStat = require('../models/GscPeriodStat');
const Organization = require('../models/Organization');
const tierService = require('./tierService');

const { appUrl } = require('../config/appUrl');

const FRONTEND_URL = appUrl();
const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const EMAIL_SCOPES = ['openid', 'email'];
const DAY_MS = 24 * 60 * 60 * 1000;
// GSC caps one searchanalytics.query response at 25,000 rows.
const GSC_MAX_ROWS = 25000;

// ─── In-memory cache (5-minute TTL, bounded LRU) ──────────────────────────
// Bounded so a caller cycling through distinct keys cannot grow memory
// without limit (S4). Map keeps insertion order: a hit is re-inserted at the
// end, and the first key is the least recently used one.
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.data;
}

function cacheSet(key, data, orgId) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { data, ts: Date.now(), orgId: orgId != null ? String(orgId) : null });
  while (cache.size > CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

// getQueryPositions keeps up to 25,000 rows per site for hours, so it has its
// own cache with a limit on the rows of all sites together.
const POSITIONS_TTL_MS = 6 * 60 * 60 * 1000;
const POSITIONS_MAX_ROWS = 250000;
// One shared request never blocks the next one longer than this.
const POSITIONS_GIVE_UP_MS = 60 * 1000;
const positionsCache = new Map(); // key -> { data, ts, orgId }
const positionsRunning = new Map(); // key -> { promise, orgId }

/** Drop every cached GSC response of one org (connect, switch, disconnect, revoke). */
function invalidateOrgCache(orgId) {
  const id = String(orgId);
  for (const [key, entry] of cache) {
    if (entry.orgId === id) cache.delete(key);
  }
  for (const map of [positionsCache, positionsRunning]) {
    for (const [key, entry] of map) {
      if (entry.orgId === id) map.delete(key);
    }
  }
  // The dashboards' answers too, in memory and in the database.
  require('./dashboardData/cache').purgeSource(id, 'gsc');
}

// ─── Error classification (decision 8) ─────────────────────────────────────

const GSC_ERROR_MESSAGES = {
  GSC_NOT_CONNECTED: 'Google Search Console is not connected.',
  GSC_REVOKED: 'Google access was removed or has expired. Reconnect Google Search Console.',
  GSC_PROPERTY_FORBIDDEN: 'This Google account cannot open this Search Console property.',
  GSC_QUOTA: 'Google Search Console is busy right now. Try again in a few minutes.',
  GSC_UPSTREAM: 'Google Search Console did not respond. Try again later.',
};

function gscErrorMessage(code) {
  return GSC_ERROR_MESSAGES[code] || GSC_ERROR_MESSAGES.GSC_UPSTREAM;
}

function gscError(code, cause) {
  const err = new Error(gscErrorMessage(code));
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

const QUOTA_REASONS = new Set([
  'rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded', 'RATE_LIMIT_EXCEEDED',
]);

// Token-endpoint errors caused by this server's own OAuth client (a wrong,
// rotated or deleted GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). They hit every
// org alike and say nothing about the user's grant, so they are GSC_UPSTREAM
// and never flag needsReconnect (R4-1).
const CLIENT_CONFIG_ERRORS = new Set(['invalid_client', 'unauthorized_client', 'deleted_client']);
const CLIENT_CONFIG_RE = /\b(invalid_client|unauthorized_client|deleted_client)\b/;

function isClientConfigError(err) {
  if (!err) return false;
  const oauthError = err.response?.data?.error;
  if (typeof oauthError === 'string' && CLIENT_CONFIG_ERRORS.has(oauthError)) return true;
  return CLIENT_CONFIG_RE.test(String(err.message || ''));
}

// A 403 because the Search Console API is not enabled (or is blocked) for the
// Google Cloud project of this server's OAuth client. Like the client errors
// above it hits every org and every site alike, so it is a server config
// problem (GSC_UPSTREAM, reason 'server_config'), not a property the user
// cannot open. A per-property 403 has none of these markers.
const API_DISABLED_REASONS = new Set(['accessNotConfigured', 'SERVICE_DISABLED', 'API_KEY_SERVICE_BLOCKED']);
const API_DISABLED_RE = /has not been used in project|\b(accessNotConfigured|SERVICE_DISABLED|API_KEY_SERVICE_BLOCKED)\b/;

function isApiDisabledError(err) {
  if (!err) return false;
  const apiError = err.response?.data?.error && typeof err.response.data.error === 'object'
    ? err.response.data.error : null;
  const reasons = [
    ...((apiError?.errors) || []),
    ...((Array.isArray(err.errors) && err.errors) || []),
    ...((apiError?.details) || []),
  ].map((e) => e && e.reason).filter(Boolean);
  if (reasons.some((r) => API_DISABLED_REASONS.has(r))) return true;
  return API_DISABLED_RE.test(String(err.message || '')) || API_DISABLED_RE.test(String(apiError?.message || ''));
}

function isServerConfigError(err) {
  return isClientConfigError(err) || isApiDisabledError(err);
}

function isInvalidGrant(err) {
  if (!err) return false;
  return err.response?.data?.error === 'invalid_grant' || /\binvalid_grant\b/.test(String(err.message || ''));
}

// The loud alert is rate limited: a broken client config fails every call of
// every org, and one alert an hour is enough to find it in the logs.
const SERVER_CONFIG_ALERT_INTERVAL_MS = 60 * 60 * 1000;
let lastServerConfigAlertAt = 0;

function alertServerConfig(detail, now = Date.now()) {
  if (lastServerConfigAlertAt && now - lastServerConfigAlertAt < SERVER_CONFIG_ALERT_INTERVAL_MS) return false;
  lastServerConfigAlertAt = now;
  console.error(
    '[gsc] ALERT: Google refused a call because of this server\'s OAuth client setup, not a user\'s grant. '
    + 'Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (wrong, rotated or deleted client), '
    + 'and that the Search Console API is enabled in that client\'s Google Cloud project. '
    + 'Connections are left as they are; no org is asked to reconnect. Detail:', detail
  );
  return true;
}

/**
 * Map any failure from a Google call to one decision-8 code. Pure: reads
 * gaxios / googleapis error shapes (response.status, response.data.error,
 * errors[].reason) and network error codes. Already-coded errors pass through.
 * GSC_REVOKED only for invalid_grant and an API 401 (UNAUTHENTICATED); a
 * server OAuth client error (invalid_client and the like) and a 403 for the
 * API being disabled on the project (accessNotConfigured, SERVICE_DISABLED)
 * are GSC_UPSTREAM. Any other 403 stays GSC_PROPERTY_FORBIDDEN.
 */
function classifyGoogleError(err) {
  if (!err) return 'GSC_UPSTREAM';
  if (typeof err.code === 'string' && GSC_ERROR_MESSAGES[err.code]) return err.code;

  const data = err.response?.data;
  let status = err.response?.status ?? err.status;
  if (status == null && err.code != null && /^\d{3}$/.test(String(err.code))) status = Number(err.code);
  status = status != null ? Number(status) : undefined;

  const oauthError = typeof data?.error === 'string' ? data.error : null; // token endpoint shape
  const apiError = data?.error && typeof data.error === 'object' ? data.error : null; // API shape
  const apiStatus = apiError?.status || null;
  const reasons = [
    ...((apiError?.errors) || []),
    ...((Array.isArray(err.errors) && err.errors) || []),
    ...((apiError?.details) || []),
  ].map((e) => e && e.reason).filter(Boolean);
  const message = String(err.message || '');

  if (isServerConfigError(err)) return 'GSC_UPSTREAM';
  if (oauthError === 'invalid_grant' || /\binvalid_grant\b/.test(message)) return 'GSC_REVOKED';
  // A 401 from the API itself. Any other token-endpoint error (a string
  // error code) is not about the user's grant.
  if (apiStatus === 'UNAUTHENTICATED' || (status === 401 && !oauthError)) return 'GSC_REVOKED';
  if (status === 429 || apiStatus === 'RESOURCE_EXHAUSTED' || reasons.some((r) => QUOTA_REASONS.has(r))) {
    return 'GSC_QUOTA';
  }
  if (status === 403 || status === 404 || apiStatus === 'PERMISSION_DENIED') return 'GSC_PROPERTY_FORBIDDEN';
  return 'GSC_UPSTREAM';
}

/**
 * The API answered 401. That alone does not prove the user's grant is gone:
 * only a token refresh that fails with invalid_grant does. A refresh that
 * works means the grant is alive and the 401 has another cause on our side;
 * an invalid_client style failure is the server's own config. Neither of
 * those flags the connection (R4-1). A successful refresh is saved by the
 * 'tokens' listener, so the next call uses the new access token.
 */
async function confirmRevoked(ctx) {
  if (typeof ctx.client?.refreshAccessToken !== 'function') return { code: 'GSC_UPSTREAM' };
  try {
    await ctx.client.refreshAccessToken();
  } catch (refreshErr) {
    if (isInvalidGrant(refreshErr)) return { code: 'GSC_REVOKED' };
    if (isClientConfigError(refreshErr)) {
      return { code: 'GSC_UPSTREAM', reason: 'server_config', detail: refreshErr.message };
    }
    console.warn(`[gsc] Token refresh after a 401 failed for org ${ctx.orgId}:`, refreshErr?.message);
    return { code: 'GSC_UPSTREAM' };
  }
  return { code: 'GSC_UPSTREAM', reason: 'server_config', detail: 'API answered 401 although the token refresh worked' };
}

/**
 * Turn a raw Google failure into a coded, plain-sentence error. Raw Google
 * text only goes to the log. GSC_REVOKED also flags the connection as
 * needing reconnect (only the connection whose token failed), and only when
 * the user's grant is really gone: invalid_grant, or an API 401 whose token
 * refresh then fails with invalid_grant. A server OAuth client problem is
 * GSC_UPSTREAM with err.reason 'server_config', logged loudly, connections
 * untouched (R4-1).
 */
async function toGscError(err, ctx) {
  let code = classifyGoogleError(err);
  if (err && err.code === code && err.message === gscErrorMessage(code)) return err;
  let reason = null;
  let detail = err?.message;
  if (code === 'GSC_UPSTREAM' && isServerConfigError(err)) reason = 'server_config';
  if (code === 'GSC_REVOKED' && !isInvalidGrant(err)) {
    // One check per auth context: parallel queries (and one org's sites in a
    // sweep) share it instead of refreshing once per failed call.
    if (ctx && !ctx.revokeCheck) ctx.revokeCheck = confirmRevoked(ctx);
    const check = ctx ? await ctx.revokeCheck : { code: 'GSC_UPSTREAM' };
    code = check.code;
    reason = check.reason || null;
    if (check.detail) detail = check.detail;
  }
  console.warn(`[gsc] Google call failed (${code}) for org ${ctx?.orgId || '?'}:`, err?.message);
  if (reason === 'server_config') alertServerConfig(detail);
  if (code === 'GSC_REVOKED' && ctx) {
    await markNeedsReconnect(ctx.orgId, ctx.refreshTokenEnc, 'revoked');
  }
  const out = gscError(code, err);
  if (reason) out.reason = reason;
  return out;
}

async function markNeedsReconnect(orgId, refreshTokenEnc, reason = 'revoked') {
  try {
    const filter = { organizationId: orgId, needsReconnect: { $ne: true } };
    if (refreshTokenEnc) filter.refreshToken = refreshTokenEnc;
    await GscConnection.updateOne(
      filter,
      { $set: { needsReconnect: true, needsReconnectAt: new Date(), needsReconnectReason: reason } }
    );
  } catch (err) {
    console.error('[gsc] Could not flag connection for reconnect:', err.message);
  }
  invalidateOrgCache(orgId);
}

/** "Connected" everywhere means a connection with a refresh token (decision 4). */
function isConnected(conn) {
  return !!(conn && conn.refreshToken);
}

// ─── Property helpers (decisions 2 and 3) ─────────────────────────────────

/** Canonical GSC property id: `sc-domain:` + lowercase domain, or a URL-prefix
    with lowercase scheme/host and the path (and trailing slash) kept. */
function normalizePropertyId(id) {
  if (typeof id !== 'string') return null;
  const raw = id.trim();
  if (!raw) return null;
  if (/^sc-domain:/i.test(raw)) {
    const domain = raw.slice('sc-domain:'.length).trim().toLowerCase();
    return domain ? `sc-domain:${domain}` : null;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return raw;
  }
}

function propertyTypeOf(id) {
  return /^sc-domain:/i.test(String(id || '').trim()) ? 'DOMAIN' : 'URL_PREFIX';
}

/** Site URL derived from the property (decision 3): DOMAIN -> https://<domain>/. */
function propertyToSiteUrl(propertyId) {
  const norm = normalizePropertyId(propertyId);
  if (!norm) return null;
  if (norm.startsWith('sc-domain:')) return `https://${norm.slice('sc-domain:'.length)}/`;
  if (!/^https?:\/\//.test(norm)) return null;
  return norm;
}

// ─── OAuth state (decision 6) ─────────────────────────────────────────────

const STATE_TTL_MS = 10 * 60 * 1000;
const DEV_STATE_BASE = 'suparank-dev-only-gsc-state-base';
let stateKeyMemo = null;

// A separate HMAC key: GSC_STATE_SECRET when set, else derived (HKDF) from the
// token encryption key so the AES key itself never signs anything (S6).
function stateKey() {
  const explicit = process.env.GSC_STATE_SECRET;
  let base = explicit || process.env.GSC_TOKEN_ENCRYPTION_KEY;
  if (!base) {
    // Same rule as the token key (S7): the fixed fallback is for dev/test only.
    const env = process.env.NODE_ENV;
    if (env !== 'development' && env !== 'test') {
      throw Object.assign(new Error('GSC state secret is not configured'), { code: 'GSC_NOT_CONFIGURED' });
    }
    base = DEV_STATE_BASE;
  }
  const memoKey = `${explicit ? 's' : 'k'}:${base}`;
  if (stateKeyMemo && stateKeyMemo.memoKey === memoKey) return stateKeyMemo.key;
  const key = explicit
    ? crypto.createHash('sha256').update(String(explicit)).digest()
    : Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(base), 'utf8'), Buffer.alloc(0), 'suparank:gsc-oauth-state:v1', 32));
  stateKeyMemo = { memoKey, key };
  return key;
}

function signState(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', stateKey()).update(encoded).digest('hex');
  return `${encoded}.${mac}`;
}

function badState(reason) {
  const err = new Error('The Google sign-in link is invalid or has expired. Start again.');
  err.code = 'GSC_BAD_STATE';
  err.reason = reason;
  return err;
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Signature + expiry only. */
function verifySignedState(state, now) {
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
  if (!payload || typeof payload !== 'object' || !payload.orgId
      || typeof payload.nonce !== 'string' || typeof payload.exp !== 'number') {
    throw badState('format');
  }
  if (payload.exp <= now) throw badState('expired');
  return payload;
}

const GSC_REDIRECT_URI = `${FRONTEND_URL}/api/gsc/callback`;

function getOAuth2Client(redirectUri) {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri
  );
}

// Google products that share this OAuth client, the HMAC state, the nonce
// cookie and the /api/gsc/callback redirect URI. The callback dispatches on
// the state's product (GA4 SPEC decision 2).
const OAUTH_PRODUCTS = new Set(['gsc', 'ga4']);

/**
 * Signed OAuth state + nonce for one org, one user and a 10-minute window.
 * Shared by the GSC and GA4 consent URLs; `product` says which one the
 * callback must complete.
 */
function createOAuthState(orgId, workspaceNumber, { userId, returnOrigin = null, product = 'gsc' } = {}) {
  if (!orgId) throw new Error('createOAuthState: orgId is required');
  if (!userId) throw new Error('createOAuthState: userId is required');
  if (!OAUTH_PRODUCTS.has(product)) throw new Error('createOAuthState: unknown product');
  const nonce = crypto.randomBytes(16).toString('hex');
  const state = signState({
    orgId: String(orgId),
    workspaceNumber: workspaceNumber == null ? null : String(workspaceNumber),
    userId: String(userId),
    nonce,
    exp: Date.now() + STATE_TTL_MS,
    returnOrigin: returnOrigin || null,
    product,
  });
  return { state, nonce };
}

/** The product a verified state payload belongs to ('gsc' for older states). */
function stateProduct(payload) {
  return payload && payload.product === 'ga4' ? 'ga4' : 'gsc';
}

/**
 * Consent URL bound to one org, one user and a 10-minute window. The nonce
 * goes back to the caller (the Next proxy keeps it in an httpOnly cookie);
 * verifyState requires it again at the callback.
 */
function generateAuthUrl(orgId, workspaceNumber, { userId, returnOrigin = null } = {}) {
  if (!orgId) throw new Error('generateAuthUrl: orgId is required');
  if (!userId) throw new Error('generateAuthUrl: userId is required');
  const { state, nonce } = createOAuthState(orgId, workspaceNumber, { userId, returnOrigin, product: 'gsc' });
  const client = getOAuth2Client(GSC_REDIRECT_URI);
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    scope: [GSC_SCOPE, ...EMAIL_SCOPES],
    // select_account lets Switch account pick a different Google account.
    prompt: 'select_account consent',
    state,
  });
  return { authUrl, nonce };
}

/**
 * Verify a callback state: format, HMAC (constant time), expiry and the
 * nonce from the caller's cookie. Throws err.code = 'GSC_BAD_STATE'.
 */
function verifyState(state, { nonce, now = Date.now() } = {}) {
  const payload = verifySignedState(state, now);
  if (!safeEqualString(nonce, payload.nonce)) throw badState('nonce');
  return {
    orgId: String(payload.orgId),
    workspaceNumber: payload.workspaceNumber ?? null,
    userId: payload.userId ? String(payload.userId) : null,
    nonce: payload.nonce,
    exp: payload.exp,
    returnOrigin: payload.returnOrigin || null,
    product: stateProduct(payload),
  };
}

/** White-label hop (S13): returnOrigin after checking the HMAC and expiry only. */
function decodeStateOrigin(state, { now = Date.now() } = {}) {
  return verifySignedState(state, now).returnOrigin || null;
}

function exchangeError(message, cause) {
  const err = new Error(message);
  err.code = 'GSC_EXCHANGE_FAILED';
  if (cause) err.cause = cause;
  return err;
}

function grantedScopesOf(tokens) {
  return tokens && typeof tokens.scope === 'string' ? tokens.scope.split(' ').filter(Boolean) : [];
}

function checkStatePayload(statePayload, userId) {
  if (!statePayload || typeof statePayload !== 'object' || !statePayload.orgId) {
    throw badState('unverified');
  }
  if (statePayload.userId && userId && String(statePayload.userId) !== String(userId)) {
    throw badState('user');
  }
}

/**
 * Exchange the OAuth code at Google. No database write, so the white-label
 * hop (S13) can run it on the platform host and park the result until the
 * tenant host claims it. Returns `{ tokens, googleEmail, googleSub }` where
 * tokens = `{ access_token, refresh_token, scope, expiry_date }` (raw: the
 * caller must encrypt them before storing anything). Throws SCOPE_DENIED when
 * the Search Console scope was not granted, GSC_EXCHANGE_FAILED otherwise.
 */
async function exchangeCode(code) {
  const client = getOAuth2Client(GSC_REDIRECT_URI);

  let tokens;
  try {
    ({ tokens } = await client.getToken(code));
  } catch (err) {
    console.warn('[gsc] OAuth code exchange failed:', err.message);
    if (isClientConfigError(err)) alertServerConfig(err.message);
    throw exchangeError('Google sign-in could not be completed. Try again.', err);
  }
  if (!tokens || typeof tokens !== 'object') {
    throw exchangeError('Google sign-in could not be completed. Try again.');
  }

  // Google account identity from the id_token (sub is stable, email may
  // change). Read first: dropping a partial grant below depends on it.
  let googleEmail = null;
  let googleSub = null;
  if (tokens.id_token) {
    try {
      const ticket = await client.verifyIdToken({
        idToken: tokens.id_token,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      const p = ticket.getPayload() || {};
      googleEmail = p.email || null;
      googleSub = p.sub || null;
    } catch {
      // Not critical: identity is used for display and the shared-account
      // rule. Unknown identity means a partial grant below is not revoked.
    }
  }
  const identity = { googleSub, googleEmail };

  // Reject if the user didn't grant the Search Console scope
  const grantedScopes = grantedScopesOf(tokens);
  if (!grantedScopes.includes(GSC_SCOPE)) {
    // Drop the partial grant so it doesn't linger at Google, unless a live
    // connection uses the same Google account (R4-2: Google would revoke
    // that connection's grant too).
    await revokeUnusedGrant(tokens.access_token || tokens.refresh_token, identity);
    const err = new Error('Search Console permission was not granted');
    err.code = 'SCOPE_DENIED';
    throw err;
  }

  if (!tokens.refresh_token) {
    await revokeUnusedGrant(tokens.access_token, identity);
    throw exchangeError('Google did not return offline access. Try again.');
  }

  return {
    tokens: {
      access_token: tokens.access_token || null,
      refresh_token: tokens.refresh_token,
      scope: tokens.scope,
      expiry_date: tokens.expiry_date || null,
    },
    googleEmail,
    googleSub,
  };
}

/**
 * Store a grant from exchangeCode on the state's org. statePayload MUST come
 * from verifyState. Keeps persistData, clears needsReconnect, and returns
 * `{ orgId, workspaceNumber, googleEmail, googleSub, previous }` so the
 * caller can revoke the previous grant with revokePreviousGrant once the
 * switch has succeeded (decision 7).
 */
async function storeExchangedGrant(statePayload, exchanged, userId) {
  checkStatePayload(statePayload, userId);
  const tokens = exchanged?.tokens;
  const grantedScopes = grantedScopesOf(tokens);
  // Defence in depth: a parked grant (S13) is re-checked before it is used.
  if (!tokens || !tokens.refresh_token || !grantedScopes.includes(GSC_SCOPE)) {
    throw exchangeError('Google sign-in could not be completed. Try again.');
  }
  const { orgId, workspaceNumber } = statePayload;
  const googleEmail = exchanged.googleEmail || null;
  const googleSub = exchanged.googleSub || null;

  const existing = await GscConnection.findOne({ organizationId: orgId }).lean();
  let previous = null;
  if (isConnected(existing)) {
    let prevToken = null;
    try {
      prevToken = decrypt(existing.refreshToken);
    } catch (err) {
      console.warn('[gsc] Could not decrypt previous refresh token:', err.message);
    }
    previous = {
      refreshToken: prevToken,
      googleSub: existing.googleSub || null,
      googleEmail: existing.googleEmail || null,
    };
  }

  await GscConnection.findOneAndUpdate(
    { organizationId: orgId },
    {
      $set: {
        accessToken: tokens.access_token ? encrypt(tokens.access_token) : null,
        refreshToken: encrypt(tokens.refresh_token),
        tokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
        scopes: grantedScopes,
        googleEmail,
        googleSub,
        connectedBy: userId,
        connectedAt: new Date(),
        needsReconnect: false,
      },
      $unset: { needsReconnectAt: 1, needsReconnectReason: 1 },
    },
    { upsert: true, new: true }
  );
  invalidateOrgCache(orgId);

  return { orgId, workspaceNumber, googleEmail, googleSub, previous };
}

/** Normal callback: exchangeCode + storeExchangedGrant (state checked first). */
async function exchangeCodeAndStore(code, statePayload, userId) {
  checkStatePayload(statePayload, userId);
  const exchanged = await exchangeCode(code);
  return storeExchangedGrant(statePayload, exchanged, userId);
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when another org's live connection uses the same Google account
 * (googleSub, else googleEmail). Google revokes the whole user+app grant, so
 * revoking then would break that other org too (S12).
 */
async function isGoogleAccountShared(orgId, { googleSub, googleEmail } = {}) {
  return isGoogleAccountInUse({ googleSub, googleEmail }, { exceptGscOrgId: orgId });
}

/**
 * True when a live Google grant of this OAuth client, other than the excluded
 * ones, belongs to the Google account (googleSub, else googleEmail). GSC and
 * GA4 share one OAuth client and Google revokes the whole user+client grant,
 * so revoking for one product would also break the other product's grant of
 * the same account, in any org (this org's included). exceptGscOrgId /
 * exceptGa4OrgId skip that org's row of that product only (the grant being
 * revoked). null/undefined excludes nothing.
 */
async function isGoogleAccountInUse({ googleSub, googleEmail } = {}, { exceptGscOrgId = null, exceptGa4OrgId = null } = {}) {
  const or = [];
  if (googleSub) or.push({ googleSub });
  if (googleEmail) or.push({ googleEmail: new RegExp(`^${escapeRegex(googleEmail)}$`, 'i') });
  if (!or.length) return false;
  const live = (exceptOrgId) => ({
    organizationId: { $ne: exceptOrgId },
    refreshToken: { $nin: [null, ''] },
    $or: or,
  });
  const other = await GscConnection.findOne(live(exceptGscOrgId)).select('_id').lean();
  if (other) return true;
  // Lazy: the GA4 model is optional for GSC-only callers and tests.
  const Ga4Connection = require('../models/Ga4Connection');
  const ga4 = await Ga4Connection.findOne(live(exceptGa4OrgId)).select('_id').lean();
  return !!ga4;
}

function sameGoogleAccount(a, b) {
  if (a.googleSub && b.googleSub) return a.googleSub === b.googleSub;
  if (a.googleEmail && b.googleEmail) return a.googleEmail.toLowerCase() === b.googleEmail.toLowerCase();
  return null; // unknown
}

async function revokeAtGoogle(refreshToken) {
  const client = getOAuth2Client('');
  await client.revokeToken(refreshToken);
}

/**
 * After a successful switch: revoke the OLD refresh token only when the
 * Google account changed and no other org uses the old account. When the
 * identity is unknown we keep the grant (revoking the same account would
 * kill the new token too). Never throws.
 */
async function revokePreviousGrant(orgId, previous, current = {}) {
  try {
    if (!previous || !previous.refreshToken) return { revoked: false, reason: 'no_previous' };
    const same = sameGoogleAccount(previous, current || {});
    if (same !== false) return { revoked: false, reason: same ? 'same_account' : 'unknown_account' };
    if (await isGoogleAccountShared(orgId, previous)) return { revoked: false, reason: 'shared' };
    await revokeAtGoogle(previous.refreshToken);
    return { revoked: true };
  } catch (err) {
    console.warn('[gsc] Revoking the previous grant failed:', err.message);
    return { revoked: false, reason: 'error' };
  }
}

/**
 * Revoke one org's stored grant at Google unless another org shares the
 * Google account. Never throws. For deletion paths (BE-LIFE) and disconnect.
 */
async function revokeConnectionGrant(orgId, conn) {
  try {
    if (!isConnected(conn)) return { revoked: false, reason: 'not_connected' };
    if (await isGoogleAccountShared(orgId, conn)) return { revoked: false, reason: 'shared' };
    await revokeAtGoogle(decrypt(conn.refreshToken));
    return { revoked: true };
  } catch (err) {
    // Token may already be invalid: continue with local cleanup
    console.warn('[gsc] Token revoke failed (may already be revoked):', err.message);
    return { revoked: false, reason: 'error' };
  }
}

/**
 * Best-effort cleanup of an exchanged grant that was never stored (an
 * unclaimed or refused S13 ticket). Google revokes the whole user+app grant,
 * so it is revoked only when the Google account is known and no org's
 * connection uses it. Never throws.
 */
async function discardExchangedGrant(exchanged) {
  return revokeUnusedGrant(exchanged?.tokens?.refresh_token, {
    googleSub: exchanged?.googleSub || null,
    googleEmail: exchanged?.googleEmail || null,
  });
}

/**
 * Revoke a grant that will not be stored (a scope-denied callback, a grant
 * without offline access, an unclaimed S13 ticket). Google revokes the whole
 * user+app grant, so this happens only when the Google account is known and
 * no org's live connection (this org's included) uses it (googleSub, else
 * email). Never throws.
 */
async function revokeUnusedGrant(token, identity = {}) {
  try {
    if (!token) return { revoked: false, reason: 'no_token' };
    const who = { googleSub: identity.googleSub || null, googleEmail: identity.googleEmail || null };
    if (!who.googleSub && !who.googleEmail) return { revoked: false, reason: 'unknown_account' };
    if (await isGoogleAccountShared(null, who)) return { revoked: false, reason: 'shared' };
    await revokeAtGoogle(token);
    return { revoked: true };
  } catch (err) {
    console.warn('[gsc] Dropping an unused grant failed:', err.message);
    return { revoked: false, reason: 'error' };
  }
}

/**
 * Disconnect: revoke at Google (skipped when shared), then UNSET the token
 * fields. The document stays so the persistData preference survives (C2).
 */
async function revokeAndDisconnect(orgId) {
  const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
  if (!conn) return;

  await revokeConnectionGrant(orgId, conn);

  await GscConnection.updateOne(
    { organizationId: orgId },
    {
      $set: { googleEmail: null },
      $unset: {
        accessToken: 1,
        refreshToken: 1,
        tokenExpiresAt: 1,
        googleSub: 1,
        needsReconnect: 1,
        needsReconnectAt: 1,
        needsReconnectReason: 1,
      },
    }
  );
  invalidateOrgCache(orgId);
}

// ─── Authenticated client ─────────────────────────────────────────────────

/**
 * One OAuth client per call chain (and per org per sweep). The 'tokens'
 * listener never rejects (L8) and only writes to the connection whose
 * refresh token it holds, so an old in-flight call cannot overwrite a
 * switched account.
 */
async function getAuthContext(orgId) {
  const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
  if (!isConnected(conn)) throw gscError('GSC_NOT_CONNECTED');
  if (conn.needsReconnect) throw gscError('GSC_REVOKED');

  let refreshToken;
  let accessToken = null;
  try {
    refreshToken = decrypt(conn.refreshToken);
  } catch (err) {
    console.error(`[gsc] Cannot decrypt refresh token for org ${orgId}:`, err.message);
    throw gscError('GSC_UPSTREAM', err);
  }
  try {
    accessToken = decrypt(conn.accessToken);
  } catch {
    accessToken = null; // refresh token alone is enough
  }

  const client = getOAuth2Client(''); // redirect_uri not needed for API calls
  client.setCredentials({
    access_token: accessToken || undefined,
    refresh_token: refreshToken,
    expiry_date: conn.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() : undefined,
  });

  const ctx = {
    orgId: String(orgId),
    refreshTokenEnc: conn.refreshToken,
    client,
    searchconsole: google.searchconsole({ version: 'v1', auth: client }),
  };

  client.on('tokens', (newTokens) => {
    saveRefreshedTokens(ctx, newTokens).catch((err) => {
      console.error(`[gsc] Saving refreshed tokens failed for org ${ctx.orgId}:`, err.message);
    });
  });

  return ctx;
}

async function saveRefreshedTokens(ctx, newTokens) {
  const update = { lastRefreshedAt: new Date() };
  if (newTokens.access_token) update.accessToken = encrypt(newTokens.access_token);
  if (newTokens.refresh_token) update.refreshToken = encrypt(newTokens.refresh_token);
  if (newTokens.expiry_date) update.tokenExpiresAt = new Date(newTokens.expiry_date);
  await GscConnection.updateOne(
    { organizationId: ctx.orgId, refreshToken: ctx.refreshTokenEnc },
    { $set: update }
  );
  if (update.refreshToken) ctx.refreshTokenEnc = update.refreshToken;
}

/** Shared per-sweep cache: one auth context per org. */
function authFrom(orgId, authCache) {
  if (!authCache) return getAuthContext(orgId);
  const key = String(orgId);
  if (!authCache.has(key)) authCache.set(key, getAuthContext(orgId));
  return authCache.get(key);
}

// Kept for callers that want the raw client (same contract as before).
async function getAuthenticatedClient(orgId) {
  return (await getAuthContext(orgId)).searchconsole;
}

// ─── GSC API queries ───────────────────────────────────────────────────────

async function listProperties(orgId, { fresh = false } = {}) {
  const cacheKey = `props:${orgId}`;
  if (!fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }
  const ctx = await getAuthContext(orgId);
  let res;
  try {
    res = await ctx.searchconsole.sites.list();
  } catch (err) {
    throw await toGscError(err, ctx);
  }
  const properties = (res.data.siteEntry || []).map((s) => ({
    siteUrl: s.siteUrl,
    permissionLevel: s.permissionLevel,
  }));
  cacheSet(cacheKey, properties, orgId);
  return properties;
}

// Google asks callers to wait 15 minutes after a load limit. The dashboards
// (requestOptions.pause) then ask nothing about that property until it is over.
// Everything else keeps asking: a person who presses Refresh wants to know.
const QUOTA_PAUSE_MS = 15 * 60 * 1000;
const QUOTA_PAUSE_MAX_KEYS = 1000;
const quotaPausedUntil = new Map();

/** A GSC_QUOTA error with the seconds left, or null when the property is not paused. */
function quotaPauseError(orgId, siteUrl, now = Date.now()) {
  const key = `${orgId}:${siteUrl}`;
  const until = quotaPausedUntil.get(key);
  if (!until) return null;
  if (until <= now) {
    quotaPausedUntil.delete(key);
    return null;
  }
  const err = gscError('GSC_QUOTA');
  err.retryAfter = Math.max(1, Math.ceil((until - now) / 1000));
  return err;
}

function pauseForQuota(orgId, siteUrl, now = Date.now()) {
  const key = `${orgId}:${siteUrl}`;
  quotaPausedUntil.delete(key);
  quotaPausedUntil.set(key, now + QUOTA_PAUSE_MS);
  while (quotaPausedUntil.size > QUOTA_PAUSE_MAX_KEYS) quotaPausedUntil.delete(quotaPausedUntil.keys().next().value);
}

/**
 * One searchanalytics.query. params: startDate, endDate, dimensions, rowLimit,
 * startRow, dimensionFilterGroups, and as Google names them type,
 * aggregationType and scope ('generativeAi' = AI Overviews and AI Mode only).
 * requestOptions (optional): { timeout } for gaxios, { pause: true } to
 * respect the pause after a load limit.
 */
async function querySearchAnalytics(orgId, siteUrl, params, auth, requestOptions = null) {
  if (requestOptions?.pause) {
    const paused = quotaPauseError(orgId, siteUrl);
    if (paused) throw paused;
  }
  const ctx = auth || await getAuthContext(orgId);
  try {
    const request = {
      siteUrl,
      requestBody: {
        startDate: params.startDate,
        endDate: params.endDate,
        dimensions: params.dimensions || [],
        rowLimit: params.rowLimit || 1000,
        startRow: params.startRow || 0,
        ...(params.dimensionFilterGroups ? { dimensionFilterGroups: params.dimensionFilterGroups } : {}),
        ...(params.type ? { type: params.type } : {}),
        ...(params.aggregationType ? { aggregationType: params.aggregationType } : {}),
        ...(params.scope ? { scope: params.scope } : {}),
      },
    };
    const res = requestOptions?.timeout
      ? await ctx.searchconsole.searchanalytics.query(request, { timeout: requestOptions.timeout })
      : await ctx.searchconsole.searchanalytics.query(request);
    return res.data || {};
  } catch (err) {
    const coded = await toGscError(err, ctx);
    if (coded.code === 'GSC_QUOTA') {
      pauseForQuota(orgId, siteUrl);
      coded.retryAfter = coded.retryAfter || QUOTA_PAUSE_MS / 1000;
    }
    throw coded;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// ─── Date helpers (decision 13) ───────────────────────────────────────────

// GSC data is final ~3 days after the Pacific day ends.
const GSC_DATA_LAG_DAYS = 3;
const PACIFIC_TZ = 'America/Los_Angeles';
const DATE_RANGE_DAYS = { '7d': 7, '28d': 28, '3m': 90, '6m': 180, '12m': 365 };
const pacificFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: PACIFIC_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});

function formatDate(date) {
  return date.toISOString().split('T')[0];
}

/** Today's calendar date in America/Los_Angeles, as a UTC-midnight Date. */
function pacificToday(now = new Date()) {
  const parts = pacificFormatter.formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
}

function addDays(date, n) {
  return new Date(date.getTime() + n * DAY_MS);
}

/** The latest day GSC data is final for: Pacific today minus the lag. */
function latestFinalDay(now = new Date()) {
  return addDays(pacificToday(now), -GSC_DATA_LAG_DAYS);
}

/** Exactly `days` days ending on `end` (inclusive), plus `offset` windows back. */
function windowEndingAt(end, days, windowsBack = 0) {
  const windowEnd = addDays(end, -days * windowsBack);
  return { startDate: formatDate(addDays(windowEnd, -(days - 1))), endDate: formatDate(windowEnd), days };
}

// GSC keeps about 16 months of Search Analytics data (~486 days). A window
// that starts earlier than this many days before the latest final day is
// partly deleted at Google, so its totals are not comparable (D12). Only the
// window before "Last 12 months" (365 to 729 days back) falls outside it.
const GSC_RETENTION_DAYS = 480;

/** True when the whole window is still inside GSC's retention. */
function previousWindowInRetention(window, now = new Date()) {
  const oldest = formatDate(addDays(latestFinalDay(now), -GSC_RETENTION_DAYS));
  return window.startDate >= oldest;
}

function normalizeDateRange(range) {
  return Object.prototype.hasOwnProperty.call(DATE_RANGE_DAYS, range) ? range : '28d';
}

function parseDateRange(range, now = new Date()) {
  const days = DATE_RANGE_DAYS[normalizeDateRange(range)];
  return windowEndingAt(latestFinalDay(now), days);
}

/** Every 'YYYY-MM-DD' from startDate to endDate inclusive. */
function listDates(startDate, endDate) {
  const out = [];
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let t = Date.parse(`${startDate}T00:00:00Z`); t <= end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** Zero-filled daily series for the window, keyed by date (D3b). */
function fillDaily(rows, startDate, endDate) {
  const byDate = new Map((rows || []).map((r) => [r.keys?.[0], r]));
  return listDates(startDate, endDate).map((date) => {
    const r = byDate.get(date);
    return r
      ? { date, clicks: r.clicks || 0, impressions: r.impressions || 0, ctr: r.ctr || 0, position: r.position ?? null, hasData: true }
      : { date, clicks: 0, impressions: 0, ctr: 0, position: null, hasData: false };
  });
}

/** Totals with CTR = clicks / impressions and an impression-weighted position. */
function weightedTotals(rows) {
  let clicks = 0;
  let impressions = 0;
  let posWeight = 0;
  for (const r of rows || []) {
    clicks += r.clicks || 0;
    impressions += r.impressions || 0;
    posWeight += (r.position || 0) * (r.impressions || 0);
  }
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? +((clicks / impressions) * 100).toFixed(2) : 0,
    position: impressions > 0 ? +(posWeight / impressions).toFixed(1) : 0,
  };
}

/** Totals from a dimensions:[] aggregate row; null when GSC has no data. */
function aggregateTotals(res) {
  const row = res?.rows?.[0];
  if (!row) return null;
  const clicks = row.clicks || 0;
  const impressions = row.impressions || 0;
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? +((clicks / impressions) * 100).toFixed(2) : 0,
    position: +(row.position || 0).toFixed(1),
  };
}

// ─── High-level data functions ─────────────────────────────────────────────

async function getOverviewData(orgId, siteUrl, dateRange, opts = {}) {
  const range = normalizeDateRange(dateRange);
  const cacheKey = `overview:${orgId}:${siteUrl}:${range}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const current = parseDateRange(range, opts.now);
  const previous = windowEndingAt(latestFinalDay(opts.now), current.days, 1);
  // D12: GSC only keeps ~16 months, so the year before "Last 12 months" is
  // mostly gone and its totals would make a flat site read +200%. No
  // comparison (null totals and range, UI hides the badges) in that case.
  const previousInRetention = previousWindowInRetention(previous, opts.now);
  const ctx = await getAuthContext(orgId);
  const q = (params) => querySearchAnalytics(orgId, siteUrl, params, ctx);

  const [timeSeriesRes, topKeywordsRes, previousRes] = await Promise.all([
    q({ startDate: current.startDate, endDate: current.endDate, dimensions: ['date'], rowLimit: 500 }),
    q({ startDate: current.startDate, endDate: current.endDate, dimensions: ['query'], rowLimit: 10 }),
    previousInRetention
      ? q({ startDate: previous.startDate, endDate: previous.endDate, dimensions: [] })
      : Promise.resolve(null),
  ]);

  const rows = timeSeriesRes.rows || [];
  const daily = fillDaily(rows, current.startDate, current.endDate);
  const result = {
    timeSeries: {
      dates: daily.map((d) => d.date),
      clicks: daily.map((d) => d.clicks),
      impressions: daily.map((d) => d.impressions),
      ctr: daily.map((d) => +(d.ctr * 100).toFixed(2)),
      // null on days GSC has no impressions (no position exists that day)
      position: daily.map((d) => (d.position == null ? null : +d.position.toFixed(1))),
    },
    topKeywords: (topKeywordsRes.rows || []).map((r) => ({
      keyword: r.keys[0],
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: +(r.ctr * 100).toFixed(2),
      position: +r.position.toFixed(1),
    })),
    totals: weightedTotals(rows),
    previousTotals: previousInRetention ? aggregateTotals(previousRes) : null,
    range: { startDate: current.startDate, endDate: current.endDate },
    previousRange: previousInRetention ? { startDate: previous.startDate, endDate: previous.endDate } : null,
  };

  cacheSet(cacheKey, result, orgId);
  return result;
}

// Declining pages (decision 15): last 7 days vs the previous 21 days scaled
// to a week. A page with no recent row counts as 0 clicks.
const DECLINE_MIN_WEEKLY_BASELINE = 5;
const DECLINE_MIN_DROP = 0.2; // at least 20% below baseline
const DECLINE_TOP_N = 50;

function rankDecliningPages(baselineRows, recentRows, { recentTruncated = false } = {}) {
  const recent = new Map((recentRows || []).map((r) => [r.keys[0], r]));
  const out = [];
  for (const base of baselineRows || []) {
    const page = base.keys[0];
    const weeklyBaseline = (base.clicks || 0) / 3; // 21 days -> 7
    if (weeklyBaseline < DECLINE_MIN_WEEKLY_BASELINE) continue;
    const row = recent.get(page);
    // When GSC cut the recent list at its row limit, a missing page may
    // simply be below the cut, so it cannot be counted as zero.
    if (!row && recentTruncated) continue;
    const clicks7 = row ? row.clicks || 0 : 0;
    const lost = weeklyBaseline - clicks7;
    if (lost <= 0 || clicks7 > weeklyBaseline * (1 - DECLINE_MIN_DROP)) continue;
    out.push({
      page,
      clicks28: (base.clicks || 0) + clicks7,
      clicks7,
      weeklyBaseline: +weeklyBaseline.toFixed(1),
      clicksLost: Math.round(lost),
      delta: Math.round(((clicks7 - weeklyBaseline) / weeklyBaseline) * 100),
      impressions: row ? row.impressions || 0 : 0,
      _lost: lost,
    });
  }
  out.sort((a, b) => b._lost - a._lost || a.page.localeCompare(b.page));
  return out.slice(0, DECLINE_TOP_N).map(({ _lost, ...p }) => p);
}

async function getDecliningPages(orgId, siteUrl, opts = {}) {
  const cacheKey = `declining:${orgId}:${siteUrl}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const end = latestFinalDay(opts.now);
  const recentRange = windowEndingAt(end, 7);
  const baselineRange = {
    startDate: formatDate(addDays(end, -27)),
    endDate: formatDate(addDays(end, -7)),
  };
  const fullRange = { startDate: baselineRange.startDate, endDate: recentRange.endDate };

  const ctx = await getAuthContext(orgId);
  const q = (params) => querySearchAnalytics(orgId, siteUrl, params, ctx);

  const [baseRes, recentRes] = await Promise.all([
    q({ ...baselineRange, dimensions: ['page'], rowLimit: GSC_MAX_ROWS }),
    q({ startDate: recentRange.startDate, endDate: recentRange.endDate, dimensions: ['page'], rowLimit: GSC_MAX_ROWS }),
  ]);
  const recentRows = recentRes.rows || [];
  const pages = rankDecliningPages(baseRes.rows || [], recentRows, {
    recentTruncated: recentRows.length >= GSC_MAX_ROWS,
  });

  // Top keyword per declining page over the full 28 days, so a page that
  // lost all its traffic still shows what it used to rank for.
  if (pages.length > 0) {
    try {
      const kwRes = await q({ ...fullRange, dimensions: ['page', 'query'], rowLimit: GSC_MAX_ROWS });
      const kwMap = new Map();
      for (const row of (kwRes.rows || [])) {
        const p = row.keys[0];
        if (!kwMap.has(p) || row.clicks > kwMap.get(p).clicks) {
          kwMap.set(p, { keyword: row.keys[1], clicks: row.clicks });
        }
      }
      for (const dp of pages) {
        dp.topKeyword = kwMap.get(dp.page)?.keyword || null;
      }
    } catch {
      // keyword enrichment is optional
    }
  }

  const result = {
    pages,
    range: fullRange,
    recentRange: { startDate: recentRange.startDate, endDate: recentRange.endDate },
    baselineRange,
  };
  cacheSet(cacheKey, result, orgId);
  return result;
}

async function getTopPages(orgId, siteUrl, dateRange, opts = {}) {
  const range = normalizeDateRange(dateRange);
  const cacheKey = `topPages:${orgId}:${siteUrl}:${range}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const { startDate, endDate } = parseDateRange(range, opts.now);
  const ctx = await getAuthContext(orgId);
  const q = (params) => querySearchAnalytics(orgId, siteUrl, params, ctx);

  const [pagesRes, kwRes] = await Promise.all([
    q({ startDate, endDate, dimensions: ['page'], rowLimit: 50 }),
    q({ startDate, endDate, dimensions: ['page', 'query'], rowLimit: GSC_MAX_ROWS }),
  ]);

  // Count unique keywords per page from one site-wide request.
  const kwCountMap = new Map();
  const kwRows = kwRes.rows || [];
  for (const row of kwRows) {
    const page = row.keys[0];
    kwCountMap.set(page, (kwCountMap.get(page) || 0) + 1);
  }

  const pageRows = pagesRes.rows || [];
  // When the site-wide request hits GSC's row limit, the long tail is missing,
  // so every count is a lower bound ("at least", shown with a "+"). Exact
  // per-page counts would cost one 25k-row request per page (D7), so we
  // flag the counts instead.
  const keywordCountsPartial = kwRows.length >= GSC_MAX_ROWS;

  const result = {
    pages: pageRows.map((r, i) => ({
      rank: i + 1,
      page: r.keys[0],
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: +(r.ctr * 100).toFixed(2),
      position: +r.position.toFixed(1),
      keywordsCount: kwCountMap.get(r.keys[0]) || 0,
      keywordsCountCapped: keywordCountsPartial,
    })),
    keywordCountsPartial,
    range: { startDate, endDate },
  };

  cacheSet(cacheKey, result, orgId);
  return result;
}

// rankStrikingDistance is the pure filter/rank step for striking-distance
// keywords. Given raw GSC ['query','page'] rows, it keeps those in the
// position band with enough impressions, dedups to one row per query (best
// ranking page), and ranks by opportunity = impressions × closeness, where
// closeness rewards being nearer the top of the band (closer to page 1).
// Exported for unit testing without a live GSC.
function rankStrikingDistance(rows, opts = {}) {
  const minPos = opts.minPos ?? 11;
  const maxPos = opts.maxPos ?? 20;
  const minImpressions = opts.minImpressions ?? 30;
  const cap = opts.cap ?? 200;         // most opportunities shown in the worklist
  const targetCTR = opts.targetCTR ?? 0.05; // assumed CTR if it reached top-5

  // Filter to the band + minimum impressions.
  const filtered = (rows || []).filter(
    (r) => r && r.position >= minPos && r.position <= maxPos && r.impressions >= minImpressions,
  );

  // Dedup: one row per query, keeping the highest-impression ranking page.
  const byQuery = new Map();
  for (const r of filtered) {
    const query = r.keys[0];
    const existing = byQuery.get(query);
    if (!existing || r.impressions > existing.impressions) byQuery.set(query, r);
  }

  const span = maxPos - minPos + 1;
  const ranked = [];
  for (const r of byQuery.values()) {
    const position = +r.position.toFixed(1);
    const closeness = (maxPos - position + 1) / span; // 1.0 at minPos → ~1/span at maxPos
    ranked.push({
      keyword: r.keys[0],
      page: r.keys[1],
      position,
      impressions: r.impressions,
      clicks: r.clicks,
      ctr: +((r.ctr || 0) * 100).toFixed(1), // percent
      opportunity: Math.round(r.impressions * closeness),
      potentialClicks: Math.max(0, Math.round(r.impressions * targetCTR) - r.clicks),
    });
  }

  ranked.sort((a, b) => b.opportunity - a.opportunity);

  const truncated = ranked.length > cap;
  return { rows: truncated ? ranked.slice(0, cap) : ranked, truncated };
}

// getStrikingDistance returns page-2 keyword opportunities for a site.
async function getStrikingDistance(orgId, siteUrl, opts = {}) {
  const dateRange = normalizeDateRange(opts.dateRange || '28d');
  const minPos = opts.minPos ?? 11;
  const maxPos = opts.maxPos ?? 20;
  const minImpressions = opts.minImpressions ?? 30;
  const FETCH_LIMIT = GSC_MAX_ROWS; // GSC per-request maximum

  const cacheKey = `striking:${orgId}:${siteUrl}:${dateRange}:${minPos}-${maxPos}:${minImpressions}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const { startDate, endDate } = parseDateRange(dateRange, opts.now);
  const data = await querySearchAnalytics(orgId, siteUrl, {
    startDate,
    endDate,
    dimensions: ['query', 'page'],
    rowLimit: FETCH_LIMIT,
  });
  const raw = data.rows || [];
  // GSC returns rows by clicks desc; page-2 keywords have low clicks, so a
  // site with more than FETCH_LIMIT query/page rows may hide some. Surface
  // that rather than implying completeness.
  const fetchTruncated = raw.length >= FETCH_LIMIT;

  const { rows, truncated: rankTruncated } = rankStrikingDistance(raw, { minPos, maxPos, minImpressions });
  const result = {
    rows, band: [minPos, maxPos], dateRange, truncated: fetchTruncated || rankTruncated,
    range: { startDate, endDate },
  };
  cacheSet(cacheKey, result, orgId);
  return result;
}

/** `promise`, or a GSC_UPSTREAM error after `ms`. */
function within(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(gscError('GSC_UPSTREAM')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function keepPositions(key, data, orgId) {
  positionsCache.delete(key);
  positionsCache.set(key, { data, ts: Date.now(), orgId: String(orgId) });
  let rows = 0;
  for (const entry of positionsCache.values()) rows += entry.data.rows.length;
  for (const [oldest, entry] of positionsCache) {
    if (rows <= POSITIONS_MAX_ROWS || oldest === key) break;
    positionsCache.delete(oldest);
    rows -= entry.data.rows.length;
  }
}

/**
 * Every query the site ranks for in the last 28 days with its average
 * position, from one request (Topical Map). Cached for hours, and parallel
 * callers share the running request. Rejects after waitMs: the request then
 * goes on, so a later call finds its rows.
 *
 * @returns {Promise<{ rows: {query, position, impressions, clicks}[] }>} the queries with
 *   the most clicks first, at most GSC_MAX_ROWS.
 */
async function getQueryPositions(orgId, siteUrl, { maxAgeMs = POSITIONS_TTL_MS, waitMs = 4000, now } = {}) {
  const key = `${orgId}:${siteUrl}`;
  const cached = positionsCache.get(key);
  if (cached && Date.now() - cached.ts <= maxAgeMs) {
    positionsCache.delete(key);
    positionsCache.set(key, cached);
    return cached.data;
  }
  let job = positionsRunning.get(key);
  if (!job) {
    const { startDate, endDate } = parseDateRange('28d', now);
    const request = querySearchAnalytics(orgId, siteUrl, { startDate, endDate, dimensions: ['query'], rowLimit: GSC_MAX_ROWS });
    job = { orgId: String(orgId) };
    job.promise = within(request, POSITIONS_GIVE_UP_MS).then((res) => {
      const data = {
        rows: (res.rows || []).map((r) => ({ query: r.keys[0], position: r.position, impressions: r.impressions, clicks: r.clicks })),
      };
      // Not when the connection changed meanwhile (invalidateOrgCache).
      if (positionsRunning.get(key) === job) keepPositions(key, data, orgId);
      return data;
    }).finally(() => {
      if (positionsRunning.get(key) === job) positionsRunning.delete(key);
    });
    positionsRunning.set(key, job);
  }
  return within(job.promise, waitMs);
}

/** Optional page filter for keyword lookups: opts.pageRegex (RE2, wins) or opts.page (exact). */
function pageFilterFrom(opts = {}) {
  if (opts.pageRegex) return { dimension: 'page', operator: 'includingRegex', expression: String(opts.pageRegex) };
  if (opts.page) return { dimension: 'page', operator: 'equals', expression: String(opts.page) };
  return null;
}

function pageFilterKey(filter) {
  return filter ? `${filter.operator}=${filter.expression}` : '';
}

// getKeywordPosition returns the site's current average position for one
// exact query over the window, or null if it doesn't rank there. Used by the
// striking-distance movement check.
async function getKeywordPosition(orgId, siteUrl, keyword, dateRange = '28d', opts = {}) {
  const range = normalizeDateRange(dateRange);
  const pageFilter = pageFilterFrom(opts);
  const cacheKey = `kwpos:${orgId}:${siteUrl}:${keyword}:${pageFilterKey(pageFilter)}:${range}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached !== null) return cached;
  }
  const { startDate, endDate } = parseDateRange(range, opts.now);
  // Filter by query AND (when known) the specific ranking page, so the
  // re-check is apples-to-apples with the snapshotted (query, page) position
  // rather than the site's aggregate position across all pages.
  const filters = [{ dimension: 'query', operator: 'equals', expression: keyword }];
  if (pageFilter) filters.push(pageFilter);
  const data = await querySearchAnalytics(orgId, siteUrl, {
    startDate,
    endDate,
    dimensions: ['query'],
    rowLimit: 1,
    dimensionFilterGroups: [{ filters }],
  });
  const row = (data.rows || [])[0];
  const position = row ? +row.position.toFixed(1) : null;
  if (position !== null) cacheSet(cacheKey, position, orgId);
  return position;
}

/**
 * getKeywordStats (Rec 14) — like getKeywordPosition, but returns the full
 * row: { position, clicks, impressions } (all null when the keyword has no
 * data). Additive sibling; getKeywordPosition is unchanged. Cached like the
 * rest of this service.
 */
async function getKeywordStats(orgId, siteUrl, keyword, dateRange = '28d', opts = {}) {
  const range = normalizeDateRange(dateRange);
  const pageFilter = pageFilterFrom(opts);
  const cacheKey = `kwstats:${orgId}:${siteUrl}:${keyword}:${pageFilterKey(pageFilter)}:${range}`;
  const cached = cacheGet(cacheKey);
  if (cached !== null) return cached;

  const { startDate, endDate } = parseDateRange(range, opts.now);
  const data = await querySearchAnalytics(orgId, siteUrl, {
    startDate,
    endDate,
    dimensions: ['query'],
    rowLimit: 1,
    dimensionFilterGroups: [{
      filters: [
        { dimension: 'query', operator: 'equals', expression: keyword },
        ...(pageFilter ? [pageFilter] : []),
      ],
    }],
  });
  const row = (data.rows || [])[0];
  const stats = row
    ? { position: +row.position.toFixed(1), clicks: row.clicks ?? null, impressions: row.impressions ?? null }
    : { position: null, clicks: null, impressions: null };
  if (row) cacheSet(cacheKey, stats, orgId);
  return stats;
}

// ─── Snapshot (decision 14) ───────────────────────────────────────────────

const SNAPSHOT_DAYS = 28;
const TREND_BUCKETS = 7; // 7 buckets of 4 days
const TREND_DEAD_BAND = 0.05;
const MIN_DAYS_FOR_TREND = 14;
// GSC is sometimes a day or more later than the usual 3-day lag. Up to this
// many trailing days with no row are treated as "not returned yet".
const LATE_DATA_SLACK_DAYS = 3;
// ...but only for a site that has rows on nearly every day: on a sparse site
// an empty last day is a normal gap and counts as zero.
const LATE_DATA_MIN_COVERAGE = 0.9;

function dayDiff(a, b) {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS);
}

/**
 * Last day of the snapshot window ('YYYY-MM-DD'). Normally `end` (the latest
 * final day). When GSC has not returned the last 1 to 3 days yet for a site
 * that otherwise has data every day, the window ends at the last returned
 * day instead, so a missing day is not read as zero clicks (a flat site would
 * read "Declining"). Gaps between returned days stay zeros. Pure.
 * dateRows: GSC ['date'] rows covering at least `days + slack` days to `end`.
 */
function snapshotEndDay(dateRows, end, { days = SNAPSHOT_DAYS, slack = LATE_DATA_SLACK_DAYS } = {}) {
  const returned = new Set();
  for (const r of dateRows || []) {
    const d = r?.keys?.[0];
    if (typeof d === 'string' && d <= end) returned.add(d);
  }
  if (!returned.size) return end;
  const last = [...returned].sort().pop();
  const gap = dayDiff(end, last);
  if (gap === 0 || gap > slack) return end;

  // Coverage of the 28 days ending at `last`, counted from the site's first
  // returned day in it (so a young site with no gaps qualifies).
  const windowStart = formatDate(addDays(new Date(`${last}T00:00:00Z`), -(days - 1)));
  let first = last;
  let covered = 0;
  for (const d of returned) {
    if (d < windowStart) continue;
    covered++;
    if (d < first) first = d;
  }
  const span = dayDiff(last, first) + 1;
  return covered / span >= LATE_DATA_MIN_COVERAGE ? last : end;
}

/** Sparkline + direction from a zero-filled 28-day series. Pure. */
function buildTrend(daily) {
  const clicks = daily.map((d) => d.clicks || 0);
  const size = Math.max(1, Math.floor(clicks.length / TREND_BUCKETS));
  const clicksTrend = [];
  for (let i = 0; i < TREND_BUCKETS; i++) {
    clicksTrend.push(clicks.slice(i * size, (i + 1) * size).reduce((s, v) => s + v, 0));
  }
  const daysWithData = daily.filter((d) => d.hasData).length;
  const half = Math.floor(clicks.length / 2);
  const firstHalf = clicks.slice(0, half).reduce((s, v) => s + v, 0);
  const secondHalf = clicks.slice(half).reduce((s, v) => s + v, 0);

  const notEnoughData = daysWithData < MIN_DAYS_FOR_TREND;
  let trendDirection = 'flat';
  if (!notEnoughData) {
    if (firstHalf === 0) {
      trendDirection = secondHalf > 0 ? 'up' : 'flat';
    } else {
      const change = (secondHalf - firstHalf) / firstHalf;
      if (change > TREND_DEAD_BAND) trendDirection = 'up';
      else if (change < -TREND_DEAD_BAND) trendDirection = 'down';
    }
  }
  return { clicksTrend, trendDirection, daysWithData, notEnoughData };
}

/**
 * Re-checked right before (and after) every write (C5, N1): the site must
 * still exist and the org must still allow storing GSC data.
 */
async function storageAllowed(siteId, orgId) {
  const [siteExists, conn] = await Promise.all([
    Site.exists({ _id: siteId }),
    GscConnection.findOne({ organizationId: orgId }).select('persistData').lean(),
  ]);
  if (!siteExists) return { ok: false, reason: 'site_deleted' };
  if (!conn || conn.persistData === false) return { ok: false, reason: 'persist_off' };
  return { ok: true };
}

/**
 * Refresh one site's snapshot and its period rows. Never throws. Returns
 * `{ status: 'refreshed' | 'failed' | 'skipped', code?, reason? }`.
 * opts.authCache: per-sweep Map, one OAuth client per org.
 */
async function refreshSiteStats(siteId, opts = {}) {
  let site;
  let conn;
  try {
    site = await Site.findById(siteId);
    if (!site) return { status: 'skipped', reason: 'site_missing' };
    if (site.locked) return { status: 'skipped', reason: 'locked' };
    // Respect org-level persistData preference and connection state
    conn = await GscConnection.findOne({ organizationId: site.organizationId }).lean();
  } catch (err) {
    console.error(`[sites] Stats refresh could not load site ${siteId}:`, err.message);
    return { status: 'failed', code: 'GSC_UPSTREAM' };
  }
  if (!isConnected(conn)) return { status: 'skipped', reason: 'not_connected' };
  if (conn.persistData === false) return { status: 'skipped', reason: 'persist_off' };
  if (conn.needsReconnect) return { status: 'skipped', reason: 'needs_reconnect' };

  const orgId = site.organizationId;
  const prop = site.gscPropertyId;
  try {
    await Site.updateOne({ _id: siteId }, { $set: { syncStatus: 'syncing' } });

    const ctx = await authFrom(orgId, opts.authCache);
    const q = (params) => querySearchAnalytics(orgId, prop, params, ctx);
    // Daily rows first, over a few extra days, to see where GSC's data ends:
    // the 28-day window ends at the last returned day (snapshotEndDay).
    const probe = windowEndingAt(latestFinalDay(opts.now), SNAPSHOT_DAYS + LATE_DATA_SLACK_DAYS);
    const trendRes = await q({ startDate: probe.startDate, endDate: probe.endDate, dimensions: ['date'], rowLimit: 500 });
    const end = new Date(`${snapshotEndDay(trendRes.rows, probe.endDate)}T00:00:00Z`);
    const current = windowEndingAt(end, SNAPSHOT_DAYS);
    const previous = windowEndingAt(end, SNAPSHOT_DAYS, 1);
    const cur = { startDate: current.startDate, endDate: current.endDate };

    const [totalsRes, prevRes, pagesCountRes, kwCountRes] = await Promise.all([
      q({ ...cur, dimensions: [] }),
      q({ startDate: previous.startDate, endDate: previous.endDate, dimensions: [] }),
      q({ ...cur, dimensions: ['page'], rowLimit: GSC_MAX_ROWS }),
      q({ ...cur, dimensions: ['query'], rowLimit: GSC_MAX_ROWS }),
    ]);

    const totals = aggregateTotals(totalsRes) || { clicks: 0, impressions: 0, ctr: 0, position: 0 };
    const daily = fillDaily(trendRes.rows || [], cur.startDate, cur.endDate);
    const trend = buildTrend(daily);
    const pagesCount = pagesCountRes.rows?.length || 0;
    const keywordsCount = kwCountRes.rows?.length || 0;

    const before = await storageAllowed(siteId, orgId);
    if (!before.ok) {
      if (before.reason === 'persist_off') {
        await Site.updateOne({ _id: siteId }, { $set: { syncStatus: 'idle' } });
      }
      return { status: 'skipped', reason: before.reason };
    }

    await Site.updateOne({ _id: siteId }, {
      $set: {
        syncStatus: 'idle',
        syncError: null,
        syncErrorCode: null,
        lastSyncAt: new Date(),
        snapshotStats: {
          clicks: totals.clicks,
          impressions: totals.impressions,
          ctr: totals.ctr,
          position: totals.position,
          clicksTrend: trend.clicksTrend,
          trendDirection: trend.trendDirection,
          daysWithData: trend.daysWithData,
          notEnoughData: trend.notEnoughData,
          pagesCount,
          keywordsCount,
          pagesCountCapped: pagesCount >= GSC_MAX_ROWS,
          keywordsCountCapped: keywordsCount >= GSC_MAX_ROWS,
          prev: aggregateTotals(prevRes),
          range: cur,
          updatedAt: new Date(),
        },
      },
    });

    // The opt-out (or a delete) may have landed while we were writing.
    const after = await storageAllowed(siteId, orgId);
    if (!after.ok) {
      if (after.reason === 'persist_off') {
        await Site.updateOne({ _id: siteId }, { $set: { snapshotStats: null, syncStatus: 'idle' } });
        await GscPeriodStat.deleteMany({ siteId });
      }
      return { status: 'skipped', reason: after.reason };
    }

    // Phase 2 (client reports): persist per-calendar-month rows so report
    // generation reads the NAMED month, not this trailing-28d snapshot.
    // Isolated failure — period rows must never fail the sync itself.
    try {
      await _upsertPeriodStats(site, {
        now: opts.now,
        latestDay: end,
        query: (o, s, params) => querySearchAnalytics(o, s, params, ctx),
        guard: () => storageAllowed(siteId, orgId),
      });
    } catch (periodErr) {
      console.error(`[sites] period stats upsert failed for ${siteId}:`, periodErr.message);
    }

    console.log(`[sites] Stats refreshed for site ${siteId}`);
    return { status: 'refreshed' };
  } catch (err) {
    const code = classifyGoogleError(err);
    console.error(`[sites] Stats refresh failed for ${siteId} (${code}):`, err.cause?.message || err.message);
    try {
      await Site.updateOne({ _id: siteId }, {
        $set: { syncStatus: 'error', syncError: gscErrorMessage(code), syncErrorCode: code },
      });
    } catch (writeErr) {
      console.error(`[sites] Could not record sync error for ${siteId}:`, writeErr.message);
    }
    return err.reason === 'server_config' ? { status: 'failed', code, reason: err.reason } : { status: 'failed', code };
  }
}

// ─── Per-calendar-month period stats (Phase 2 — client reports) ────────────

/** 'YYYY-MM' for a Date (UTC month — matches reportService period math). */
function _monthPeriod(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * GSC query range for a calendar month, clamped to the latest final day
 * (Pacific today minus GSC_DATA_LAG_DAYS). Returns null while a month has
 * no queryable days yet. endDate before the month's last day marks a
 * partial (in-progress) row — persisted as rangeEnd so readers can label it.
 * latestDay (optional): the last day GSC returned for this site, when it is
 * behind the usual lag (snapshotEndDay), so a partial row has no fake zero day.
 */
function _periodDateRange(period, now = new Date(), latestDay = null) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!m) return null;
  const monthStart = new Date(Date.UTC(+m[1], +m[2] - 1, 1));
  const monthEnd = new Date(Date.UTC(+m[1], +m[2], 0)); // last day of month
  const finalDay = latestFinalDay(now);
  const freshest = latestDay && latestDay < finalDay ? latestDay : finalDay;
  const end = monthEnd < freshest ? monthEnd : freshest;
  if (end < monthStart) return null;
  return { startDate: formatDate(monthStart), endDate: formatDate(end) };
}

/**
 * Upsert per-month GSC rows for the previous + current calendar month.
 * Two months per sync is deliberately self-healing: while a month is in
 * progress its row is partial (GSC data lag), and the first syncs of the
 * NEXT month finalize it via the previous-month upsert. Each row carries a
 * zero-filled `daily` list so reports can compare partial months like for
 * like (D4). `query`, `now` and `guard` are injectable; `guard` (async,
 * returns { ok }) is checked before and after every write (C5, N1).
 */
async function _upsertPeriodStats(site, { now = new Date(), latestDay = null, query = querySearchAnalytics, guard = null } = {}) {
  const prevMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const periods = [_monthPeriod(prevMonth), _monthPeriod(now)];

  for (const period of periods) {
    const range = _periodDateRange(period, now, latestDay);
    if (!range) continue;

    const [totalsRes, topQueriesRes, dailyRes] = await Promise.all([
      query(site.organizationId, site.gscPropertyId, {
        startDate: range.startDate,
        endDate: range.endDate,
        dimensions: [],
      }),
      query(site.organizationId, site.gscPropertyId, {
        startDate: range.startDate,
        endDate: range.endDate,
        dimensions: ['query'],
        rowLimit: 10,
      }),
      query(site.organizationId, site.gscPropertyId, {
        startDate: range.startDate,
        endDate: range.endDate,
        dimensions: ['date'],
        rowLimit: 31,
      }),
    ]);

    if (guard && !(await guard()).ok) {
      // Deleted or opted out since the last write: drop rows this sync made.
      await GscPeriodStat.deleteMany({ siteId: site._id });
      return;
    }

    const totals = totalsRes.rows?.[0] || { clicks: 0, impressions: 0, ctr: 0, position: 0 };
    const daily = fillDaily(dailyRes?.rows || [], range.startDate, range.endDate)
      .map((d) => ({ date: d.date, clicks: d.clicks, impressions: d.impressions }));
    await GscPeriodStat.findOneAndUpdate(
      { siteId: site._id, period },
      {
        $set: {
          workspaceId: site.workspaceId,
          organizationId: site.organizationId || null,
          clicks: totals.clicks || 0,
          impressions: totals.impressions || 0,
          ctr: +((totals.ctr || 0) * 100).toFixed(2), // percent, snapshotStats parity
          position: +(totals.position || 0).toFixed(1),
          topQueries: (topQueriesRes.rows || []).map((r) => ({
            query: r.keys?.[0] || '',
            clicks: r.clicks || 0,
            impressions: r.impressions || 0,
            ctr: +((r.ctr || 0) * 100).toFixed(2),
            position: +(r.position || 0).toFixed(1),
          })),
          daily,
          rangeStart: range.startDate,
          rangeEnd: range.endDate,
        },
        $setOnInsert: { siteId: site._id, period },
      },
      { upsert: true }
    );

    if (guard && !(await guard()).ok) {
      // The site was deleted or storage turned off mid-write: take ours back.
      await GscPeriodStat.deleteMany({ siteId: site._id });
      return;
    }
  }
}

// ─── Daily sweep (decision 17) ────────────────────────────────────────────

/** Effective frequency = min(site preference, plan allowance) (decision 11). */
function effectiveSyncFrequency(site, tierConfig) {
  const planAllowsDaily = tierConfig?.sitesSyncFrequency === 'daily';
  const prefersDaily = site?.syncFrequency !== 'weekly';
  return planAllowsDaily && prefersDaily ? 'daily' : 'weekly';
}

/** Ids of sites beyond maxSites, oldest kept (decision 11). Pure. */
function overPlanLimitIds(sites, maxSites) {
  const out = new Set();
  if (maxSites == null || !Number.isFinite(Number(maxSites))) return out;
  const sorted = [...(sites || [])].sort((a, b) => {
    const t = new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    return t || String(a._id).localeCompare(String(b._id));
  });
  for (const s of sorted.slice(Math.max(0, Number(maxSites)))) out.add(String(s._id));
  return out;
}

const WEEKLY_DUE_MS = 7 * DAY_MS - 60 * 60 * 1000; // 6 days 23 hours

function utcDayKey(d) {
  return new Date(d).toISOString().slice(0, 10);
}

/** Daily: last sync on an earlier UTC day (N3). Weekly: >= 6 d 23 h ago. */
function isSyncDue(site, frequency, now) {
  if (!site.lastSyncAt) return true;
  if (frequency === 'daily') return utcDayKey(site.lastSyncAt) < utcDayKey(now);
  return now.getTime() - new Date(site.lastSyncAt).getTime() >= WEEKLY_DUE_MS;
}

/**
 * Daily cron sweep. Skips locked sites, sites over the plan limit, and orgs
 * that are not connected, need a reconnect or opted out of storage. Sites of
 * deleted orgs are ignored (not counted). Runs at
 * most `concurrency` refreshes at once with one OAuth client per org, and
 * counts real outcomes: due = refreshed + failed + skipped.
 * Calls refreshSiteStats through module.exports so tests can stub it.
 */
async function sweepDueSiteStats({ now = new Date(), concurrency = 4 } = {}) {
  const counts = { due: 0, refreshed: 0, failed: 0, skipped: 0 };
  const candidates = await Site.find({ verified: true, gscPropertyId: { $ne: null } })
    .select('_id organizationId syncFrequency lastSyncAt locked createdAt')
    .lean();

  const byOrg = new Map();
  for (const s of candidates) {
    // Daily-due is the widest window; anything not due daily is not due at all.
    if (!isSyncDue(s, 'daily', now)) continue;
    const key = String(s.organizationId);
    if (!byOrg.has(key)) byOrg.set(key, []);
    byOrg.get(key).push(s);
  }

  // Orgs deleted before the deletion paths purged GSC data left orphan sites
  // (L1). They are not synced and not counted; cleanupOrphanGscData removes them.
  let liveOrgs = null;
  if (byOrg.size) {
    try {
      const orgs = await Organization.find({ _id: { $in: [...byOrg.values()].map((l) => l[0].organizationId) } })
        .select('_id')
        .lean();
      liveOrgs = new Set(orgs.map((o) => String(o._id)));
    } catch (err) {
      console.error('[sites] sweep: organization lookup failed:', err.message);
    }
  }
  let orphanSites = 0;

  const runnable = [];
  for (const [orgKey, orgSites] of byOrg) {
    if (liveOrgs && !liveOrgs.has(orgKey)) {
      orphanSites += orgSites.length;
      continue;
    }
    const orgId = orgSites[0].organizationId;
    let config = null;
    try {
      ({ config } = await tierService.getOrgTierConfig(orgId));
    } catch (err) {
      console.error(`[sites] sweep: tier lookup failed for org ${orgKey}:`, err.message);
    }
    const dueSites = orgSites.filter((s) => isSyncDue(s, effectiveSyncFrequency(s, config), now));
    if (!dueSites.length) continue;
    counts.due += dueSites.length;

    const conn = await GscConnection.findOne({ organizationId: orgId })
      .select('refreshToken persistData needsReconnect')
      .lean();
    if (!isConnected(conn) || conn.needsReconnect || conn.persistData === false) {
      counts.skipped += dueSites.length;
      continue;
    }

    let overLimit = new Set();
    if (config?.maxSites != null) {
      const all = await Site.find({ organizationId: orgId }).select('_id createdAt').lean();
      overLimit = overPlanLimitIds(all, config.maxSites);
    }
    for (const s of dueSites) {
      if (s.locked || overLimit.has(String(s._id))) counts.skipped++;
      else runnable.push(s);
    }
  }
  if (orphanSites) {
    console.warn(`[sites] sweep: ignored ${orphanSites} site(s) of deleted organizations. Run scripts/cleanupOrphanGscData.js --apply.`);
  }

  const authCache = new Map();
  // Orgs whose grant failed, whose Google account is rate limited, or whose
  // calls hit a server OAuth client problem (R4-1): the rest of their sites
  // wait for the next sweep (lastSyncAt is unchanged).
  const stoppedOrgs = new Set();
  await mapLimit(runnable, concurrency, async (s) => {
    const orgKey = String(s.organizationId);
    if (stoppedOrgs.has(orgKey)) {
      counts.skipped++;
      return;
    }
    let result;
    try {
      result = await module.exports.refreshSiteStats(s._id, { authCache, now });
    } catch (err) {
      console.error(`[sites] sweep: refresh threw for ${s._id}:`, err.message);
      counts.failed++;
      return;
    }
    const status = result?.status || 'refreshed';
    if (status === 'refreshed') counts.refreshed++;
    else if (status === 'failed') {
      counts.failed++;
      if (result.code === 'GSC_REVOKED' || result.code === 'GSC_QUOTA' || result.reason === 'server_config') {
        stoppedOrgs.add(orgKey);
      }
    } else counts.skipped++;
  });

  return counts;
}

module.exports = {
  // OAuth / connection
  generateAuthUrl,
  verifyState,
  decodeStateOrigin,
  exchangeCode,
  storeExchangedGrant,
  exchangeCodeAndStore,
  discardExchangedGrant,
  revokePreviousGrant,
  revokeConnectionGrant,
  revokeAndDisconnect,
  isGoogleAccountShared,
  isConnected,
  getAuthenticatedClient,
  // Shared with the GA4 integration (same OAuth client, state and callback)
  createOAuthState,
  stateProduct,
  getOAuth2Client,
  GSC_REDIRECT_URI,
  isGoogleAccountInUse,
  isInvalidGrant,
  isClientConfigError,
  isServerConfigError,
  querySearchAnalytics,
  // Shared with the dashboards (services/dashboardData)
  getAuthContext,
  fillDaily,
  weightedTotals,
  aggregateTotals,
  listDates,
  QUOTA_PAUSE_MS,
  _clearQuotaPause: () => quotaPausedUntil.clear(),
  // Errors
  classifyGoogleError,
  gscErrorMessage,
  GSC_ERROR_MESSAGES,
  // Properties
  listProperties,
  invalidateOrgCache,
  normalizePropertyId,
  propertyToSiteUrl,
  propertyTypeOf,
  // Data
  getOverviewData,
  getDecliningPages,
  getTopPages,
  getStrikingDistance,
  getQueryPositions,
  rankStrikingDistance,
  getKeywordPosition,
  getKeywordStats,
  refreshSiteStats,
  sweepDueSiteStats,
  // Plan helpers
  effectiveSyncFrequency,
  overPlanLimitIds,
  // Dates
  normalizeDateRange,
  parseDateRange,
  latestFinalDay,
  DATE_RANGES: Object.keys(DATE_RANGE_DAYS),
  // Exported as test seams
  rankDecliningPages,
  buildTrend,
  snapshotEndDay,
  GSC_RETENTION_DAYS,
  _upsertPeriodStats,
  _periodDateRange,
  _monthPeriod,
  _cacheSize: () => cache.size,
  CACHE_MAX_ENTRIES,
  CACHE_TTL,
  _resetServerConfigAlert: () => { lastServerConfigAlertAt = 0; },
};
