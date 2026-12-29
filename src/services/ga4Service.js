/**
 * Google Analytics 4 integration (GA4 SPEC decisions 2, 4, 6, 7, 8, 9).
 *
 * Same Google OAuth client, HMAC state, nonce cookie and redirect URI as
 * Search Console (the state carries product 'ga4'); its own org-level grant
 * in Ga4Connection. Reads:
 *   - Admin API v1beta: accountSummaries.list (properties) and
 *     properties.dataStreams.list (web stream defaultUri, for suggestions);
 *   - Data API v1beta: properties.runReport.
 * Nothing GA4 returns is stored: responses are cached in memory only (bounded
 * LRU, 10 minutes). The googleapis clients are built at call time so a test
 * rig can point them at a fake server.
 *
 * Units: rates and shares are in percent (12.34 means 12.34%), like the GSC
 * CTR. Durations in seconds. Money in the property currency (currencyCode).
 */
const { google } = require('googleapis');
const Ga4Connection = require('../models/Ga4Connection');
const GscConnection = require('../models/GscConnection');
const gscService = require('./gscService');
const aiReferrers = require('./aiReferrers');

const { encrypt, decrypt } = Ga4Connection;

const GA4_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const EMAIL_SCOPES = ['openid', 'email'];
const ADMIN_VERSION = 'v1beta';
const DATA_VERSION = 'v1beta';
const DAY_MS = 24 * 60 * 60 * 1000;

// ─── In-memory cache (10-minute TTL, bounded LRU) ─────────────────────────
// Bounded by entry count AND by approximate size: one Search Console page
// map can hold 5,000 paths (about 1 MB of heap), so a count alone does not
// bound memory (V-GA4-BE-4).
const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const cacheLimits = {
  maxBytes: 48 * 1024 * 1024, // approximate heap for all entries together
  maxEntryBytes: 12 * 1024 * 1024, // one bigger entry is not cached at all
};
let cacheBytes = 0;

/** Rough heap size of a cached value: twice its JSON length, plus overhead. */
function approxBytes(data) {
  try {
    const s = JSON.stringify(data);
    return (s ? s.length * 2 : 0) + 64;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function cacheDelete(key) {
  const entry = cache.get(key);
  if (!entry) return;
  cacheBytes -= entry.bytes || 0;
  cache.delete(key);
}

/** The live entry `{ data, ts, orgId, bytes }` (marked as recently used), or null. */
function cacheEntry(key, now = Date.now()) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now - entry.ts > CACHE_TTL) {
    cacheDelete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function cacheGet(key, now = Date.now()) {
  const entry = cacheEntry(key, now);
  return entry ? entry.data : null;
}

function cacheSet(key, data, orgId) {
  cacheDelete(key);
  const bytes = approxBytes(data);
  if (bytes > cacheLimits.maxEntryBytes) return false;
  cache.set(key, { data, ts: Date.now(), orgId: orgId != null ? String(orgId) : null, bytes });
  cacheBytes += bytes;
  while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > cacheLimits.maxBytes) {
    cacheDelete(cache.keys().next().value);
  }
  return cache.has(key);
}

/** Drop every cached GA4 response of one org (connect, switch, disconnect, revoke). */
function invalidateOrgCache(orgId) {
  const id = String(orgId);
  for (const [key, entry] of [...cache]) {
    if (entry.orgId === id) cacheDelete(key);
  }
  // The dashboards' answers too, in memory and in the database.
  require('./dashboardData/cache').purgeSource(id, 'ga4');
}

// ─── Errors (decision 9) ──────────────────────────────────────────────────

const GA4_ERROR_MESSAGES = {
  GA4_NOT_CONNECTED: 'Google Analytics is not connected.',
  GA4_NOT_LINKED: 'This site is not linked to a Google Analytics property yet.',
  GA4_REVOKED: 'Google Analytics access was removed or has expired. Reconnect Google Analytics.',
  GA4_PROPERTY_FORBIDDEN: 'This Google account cannot open this Google Analytics property.',
  GA4_QUOTA: 'Google Analytics limits how often this property can be read. Try again later.',
  GA4_UPSTREAM: 'Google Analytics did not respond. Try again later.',
  // RIG: a 403 SERVICE_DISABLED / accessNotConfigured on this server's Google
  // Cloud project. Retrying cannot fix it; someone has to enable the APIs.
  GA4_API_DISABLED: 'Google Analytics is turned off for this app in Google Cloud. The app owner must enable the Google Analytics Admin API and the Google Analytics Data API. Trying again will not help until then.',
};

const GA4_ERROR_STATUS = {
  GA4_NOT_CONNECTED: 400,
  GA4_NOT_LINKED: 409,
  GA4_REVOKED: 409,
  GA4_PROPERTY_FORBIDDEN: 409,
  GA4_QUOTA: 429,
  GA4_UPSTREAM: 502,
  // A server setup problem, like GA4_NOT_CONFIGURED (503).
  GA4_API_DISABLED: 503,
};

function ga4ErrorMessage(code) {
  return GA4_ERROR_MESSAGES[code] || GA4_ERROR_MESSAGES.GA4_UPSTREAM;
}

function ga4Error(code, cause) {
  const err = new Error(ga4ErrorMessage(code));
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

/**
 * The API is disabled on the project (SERVICE_DISABLED, accessNotConfigured,
 * "has not been used in project"): gscService's server-config test minus its
 * OAuth client part. Pure.
 */
function isApiDisabled(err) {
  return gscService.isServerConfigError(err) && !gscService.isClientConfigError(err);
}

const FROM_GSC_CODE = {
  GSC_REVOKED: 'GA4_REVOKED',
  GSC_QUOTA: 'GA4_QUOTA',
  GSC_PROPERTY_FORBIDDEN: 'GA4_PROPERTY_FORBIDDEN',
  GSC_UPSTREAM: 'GA4_UPSTREAM',
};

/**
 * Map any failure from a Google call to one GA4_* code. Pure. Reuses the
 * GSC classifier (same gaxios error shapes): invalid_grant and an API 401
 * are GA4_REVOKED, 429 / RESOURCE_EXHAUSTED is GA4_QUOTA, 403/404 is
 * GA4_PROPERTY_FORBIDDEN, the server's own OAuth client is GA4_UPSTREAM, and
 * the Admin or Data API being disabled (or never enabled) on the server's
 * Google Cloud project is GA4_API_DISABLED. Already-coded GA4 errors pass
 * through.
 */
function classifyGa4Error(err) {
  if (!err) return 'GA4_UPSTREAM';
  if (typeof err.code === 'string' && GA4_ERROR_MESSAGES[err.code]) return err.code;
  if (typeof err.code === 'string' && /^GSC_/.test(err.code)) {
    // A GSC-coded error that reached a GA4 path (the GSC join) is not ours.
    return 'GA4_UPSTREAM';
  }
  if (isApiDisabled(err)) return 'GA4_API_DISABLED';
  return FROM_GSC_CODE[gscService.classifyGoogleError(err)] || 'GA4_UPSTREAM';
}

// GA4_QUOTA (V-GA4-BE-8): the hourly token buckets refill within the hour,
// so callers are told to wait 10 minutes; a daily bucket waits an hour. A
// Retry-After header from Google wins when it sends one.
const QUOTA_RETRY_AFTER_S = 600;
const QUOTA_RETRY_AFTER_DAILY_S = 3600;
// Concurrent requests (10 at once per property) and the per-project share of
// the property's hourly tokens free up quickly: a short cooldown, so one busy
// moment does not block the property for 10 minutes.
const QUOTA_RETRY_AFTER_SHORT_S = 45;
const QUOTA_RETRY_AFTER_MAX_S = 24 * 60 * 60;

/** Seconds to wait after a quota failure. Pure. */
function quotaRetryAfter(err) {
  const headers = err?.response?.headers;
  let raw = null;
  if (headers) raw = typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after'];
  const n = Number(raw);
  if (raw != null && raw !== '' && Number.isFinite(n) && n > 0) {
    return Math.min(Math.ceil(n), QUOTA_RETRY_AFTER_MAX_S);
  }
  const msg = String(err?.response?.data?.error?.message || err?.message || '');
  if (/per\s*day|daily/i.test(msg)) return QUOTA_RETRY_AFTER_DAILY_S;
  if (/concurrent/i.test(msg) || /per\s*project/i.test(msg)) return QUOTA_RETRY_AFTER_SHORT_S;
  return QUOTA_RETRY_AFTER_S;
}

// While a property's quota is spent, reloads answer GA4_QUOTA from here
// instead of calling Google again. Keyed by org and property; bounded.
const quotaBlockedUntil = new Map();
const QUOTA_BLOCK_MAX_KEYS = 1000;

function quotaBlockKey(orgId, propertyId) {
  return `${orgId}:${propertyId}`;
}

function blockForQuota(orgId, propertyId, retryAfterS, now = Date.now()) {
  const key = quotaBlockKey(orgId, propertyId);
  quotaBlockedUntil.delete(key);
  quotaBlockedUntil.set(key, now + retryAfterS * 1000);
  while (quotaBlockedUntil.size > QUOTA_BLOCK_MAX_KEYS) {
    quotaBlockedUntil.delete(quotaBlockedUntil.keys().next().value);
  }
}

/** A GA4_QUOTA error with the seconds left, or null when the property is not blocked. */
function quotaBlockError(orgId, propertyId, now = Date.now()) {
  const key = quotaBlockKey(orgId, propertyId);
  const until = quotaBlockedUntil.get(key);
  if (!until) return null;
  if (until <= now) {
    quotaBlockedUntil.delete(key);
    return null;
  }
  const err = ga4Error('GA4_QUOTA');
  err.retryAfter = Math.max(1, Math.ceil((until - now) / 1000));
  return err;
}

// The loud alert is rate limited like the GSC one: a disabled API or a broken
// client fails every call of every org.
const SERVER_CONFIG_ALERT_INTERVAL_MS = 60 * 60 * 1000;
let lastServerConfigAlertAt = 0;

function alertServerConfig(detail, now = Date.now()) {
  if (lastServerConfigAlertAt && now - lastServerConfigAlertAt < SERVER_CONFIG_ALERT_INTERVAL_MS) return false;
  lastServerConfigAlertAt = now;
  console.error(
    '[ga4] ALERT: Google refused a call because of this server\'s setup, not a user\'s grant. '
    + 'Check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, and that the Google Analytics Admin API and the '
    + 'Google Analytics Data API are enabled in that client\'s Google Cloud project. '
    + 'Connections are left as they are; no org is asked to reconnect. Detail:', detail
  );
  return true;
}

/** A 401 alone does not prove the grant is gone; a failing refresh does. */
async function confirmRevoked(ctx) {
  if (typeof ctx.client?.refreshAccessToken !== 'function') return { code: 'GA4_UPSTREAM' };
  try {
    await ctx.client.refreshAccessToken();
  } catch (refreshErr) {
    if (gscService.isInvalidGrant(refreshErr)) return { code: 'GA4_REVOKED' };
    if (gscService.isClientConfigError(refreshErr)) {
      return { code: 'GA4_UPSTREAM', reason: 'server_config', detail: refreshErr.message };
    }
    console.warn(`[ga4] Token refresh after a 401 failed for org ${ctx.orgId}:`, refreshErr?.message);
    return { code: 'GA4_UPSTREAM' };
  }
  return { code: 'GA4_UPSTREAM', reason: 'server_config', detail: 'API answered 401 although the token refresh worked' };
}

/**
 * Raw Google failure -> coded, plain-sentence error. Raw Google text only
 * goes to the log. GA4_REVOKED also flags the connection (only the one whose
 * token failed) when the grant is really gone.
 */
async function toGa4Error(err, ctx) {
  let code = classifyGa4Error(err);
  if (err && err.code === code && err.message === ga4ErrorMessage(code)) return err;
  let reason = null;
  let detail = err?.message;
  if (code === 'GA4_API_DISABLED') reason = 'server_config';
  else if (code === 'GA4_UPSTREAM' && gscService.isServerConfigError(err)) reason = 'server_config';
  if (code === 'GA4_REVOKED' && !gscService.isInvalidGrant(err)) {
    if (ctx && !ctx.revokeCheck) ctx.revokeCheck = confirmRevoked(ctx);
    const check = ctx ? await ctx.revokeCheck : { code: 'GA4_UPSTREAM' };
    code = check.code;
    reason = check.reason || null;
    if (check.detail) detail = check.detail;
  }
  console.warn(`[ga4] Google call failed (${code}) for org ${ctx?.orgId || '?'}:`, err?.message);
  if (reason === 'server_config') alertServerConfig(detail);
  if (code === 'GA4_REVOKED' && ctx) {
    await markNeedsReconnect(ctx.orgId, ctx.refreshTokenEnc, 'revoked');
  }
  const out = ga4Error(code, err);
  if (reason) out.reason = reason;
  if (code === 'GA4_QUOTA') out.retryAfter = quotaRetryAfter(err);
  return out;
}

async function markNeedsReconnect(orgId, refreshTokenEnc, reason = 'revoked') {
  try {
    const filter = { organizationId: orgId, needsReconnect: { $ne: true } };
    if (refreshTokenEnc) filter.refreshToken = refreshTokenEnc;
    await Ga4Connection.updateOne(
      filter,
      { $set: { needsReconnect: true, needsReconnectAt: new Date(), needsReconnectReason: reason } }
    );
  } catch (err) {
    console.error('[ga4] Could not flag connection for reconnect:', err.message);
  }
  invalidateOrgCache(orgId);
}

function isConnected(conn) {
  return !!(conn && conn.refreshToken);
}

// ─── OAuth (decision 2) ───────────────────────────────────────────────────

/**
 * Consent URL for GA4: the shared signed state with product 'ga4', the same
 * redirect URI as GSC, analytics.readonly + openid email.
 */
function generateAuthUrl(orgId, workspaceNumber, { userId, returnOrigin = null } = {}) {
  if (!orgId) throw new Error('generateAuthUrl: orgId is required');
  if (!userId) throw new Error('generateAuthUrl: userId is required');
  const { state, nonce } = gscService.createOAuthState(orgId, workspaceNumber, {
    userId,
    returnOrigin,
    product: 'ga4',
  });
  const client = gscService.getOAuth2Client(gscService.GSC_REDIRECT_URI);
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    scope: [GA4_SCOPE, ...EMAIL_SCOPES],
    prompt: 'select_account consent',
    state,
  });
  return { authUrl, nonce };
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

async function revokeAtGoogle(token) {
  const client = gscService.getOAuth2Client('');
  await client.revokeToken(token);
}

/**
 * Revoke a GA4 grant that will not be stored (scope denied, no offline
 * access). Google revokes the whole user+client grant, which GSC shares, so
 * only when the account is known and no live GSC or GA4 connection of any
 * org uses it. Never throws.
 */
async function revokeUnusedGrant(token, identity = {}) {
  try {
    if (!token) return { revoked: false, reason: 'no_token' };
    const who = { googleSub: identity.googleSub || null, googleEmail: identity.googleEmail || null };
    if (!who.googleSub && !who.googleEmail) return { revoked: false, reason: 'unknown_account' };
    if (await gscService.isGoogleAccountInUse(who)) return { revoked: false, reason: 'shared' };
    await revokeAtGoogle(token);
    return { revoked: true };
  } catch (err) {
    console.warn('[ga4] Dropping an unused grant failed:', err.message);
    return { revoked: false, reason: 'error' };
  }
}

/**
 * Exchange the OAuth code. No database write (the white-label hop parks the
 * result). Throws SCOPE_DENIED when analytics.readonly was not granted,
 * GSC_EXCHANGE_FAILED otherwise.
 */
async function exchangeCode(code) {
  const client = gscService.getOAuth2Client(gscService.GSC_REDIRECT_URI);
  let tokens;
  try {
    ({ tokens } = await client.getToken(code));
  } catch (err) {
    console.warn('[ga4] OAuth code exchange failed:', err.message);
    if (gscService.isClientConfigError(err)) alertServerConfig(err.message);
    throw exchangeError('Google sign-in could not be completed. Try again.', err);
  }
  if (!tokens || typeof tokens !== 'object') {
    throw exchangeError('Google sign-in could not be completed. Try again.');
  }

  let googleEmail = null;
  let googleSub = null;
  if (tokens.id_token) {
    try {
      const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: process.env.GOOGLE_CLIENT_ID });
      const p = ticket.getPayload() || {};
      googleEmail = p.email || null;
      googleSub = p.sub || null;
    } catch {
      // Identity is for display and the shared-account rule only.
    }
  }
  const identity = { googleSub, googleEmail };

  if (!grantedScopesOf(tokens).includes(GA4_SCOPE)) {
    await revokeUnusedGrant(tokens.access_token || tokens.refresh_token, identity);
    const err = new Error('Google Analytics permission was not granted');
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

function checkStatePayload(statePayload, userId) {
  const bad = (reason) => {
    const err = new Error('The Google sign-in link is invalid or has expired. Start again.');
    err.code = 'GSC_BAD_STATE';
    err.reason = reason;
    return err;
  };
  if (!statePayload || typeof statePayload !== 'object' || !statePayload.orgId) throw bad('unverified');
  if (gscService.stateProduct(statePayload) !== 'ga4') throw bad('product');
  if (statePayload.userId && userId && String(statePayload.userId) !== String(userId)) throw bad('user');
}

/**
 * Store an exchanged GA4 grant on the state's org (statePayload MUST come
 * from gscService.verifyState). Clears needsReconnect. Returns
 * `{ orgId, workspaceNumber, googleEmail, googleSub, previous }`; the caller
 * revokes `previous` with revokePreviousGrant once this succeeded.
 */
async function storeExchangedGrant(statePayload, exchanged, userId) {
  checkStatePayload(statePayload, userId);
  const tokens = exchanged?.tokens;
  if (!tokens || !tokens.refresh_token || !grantedScopesOf(tokens).includes(GA4_SCOPE)) {
    throw exchangeError('Google sign-in could not be completed. Try again.');
  }
  const { orgId, workspaceNumber } = statePayload;
  const googleEmail = exchanged.googleEmail || null;
  const googleSub = exchanged.googleSub || null;

  const existing = await Ga4Connection.findOne({ organizationId: orgId }).lean();
  let previous = null;
  if (isConnected(existing)) {
    let prevToken = null;
    try {
      prevToken = decrypt(existing.refreshToken);
    } catch (err) {
      console.warn('[ga4] Could not decrypt previous refresh token:', err.message);
    }
    previous = { refreshToken: prevToken, googleSub: existing.googleSub || null, googleEmail: existing.googleEmail || null };
  }

  await Ga4Connection.findOneAndUpdate(
    { organizationId: orgId },
    {
      $set: {
        accessToken: tokens.access_token ? encrypt(tokens.access_token) : null,
        refreshToken: encrypt(tokens.refresh_token),
        tokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
        scopes: grantedScopesOf(tokens),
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

function sameGoogleAccount(a, b) {
  if (a.googleSub && b.googleSub) return a.googleSub === b.googleSub;
  if (a.googleEmail && b.googleEmail) return a.googleEmail.toLowerCase() === b.googleEmail.toLowerCase();
  return null;
}

/**
 * After a successful GA4 switch: revoke the OLD grant only when the account
 * changed and no other live connection (any org's GSC, another org's GA4)
 * uses it. Never throws.
 */
async function revokePreviousGrant(orgId, previous, current = {}) {
  try {
    if (!previous || !previous.refreshToken) return { revoked: false, reason: 'no_previous' };
    const same = sameGoogleAccount(previous, current || {});
    if (same !== false) return { revoked: false, reason: same ? 'same_account' : 'unknown_account' };
    if (await gscService.isGoogleAccountInUse(previous, { exceptGa4OrgId: orgId })) {
      return { revoked: false, reason: 'shared' };
    }
    await revokeAtGoogle(previous.refreshToken);
    return { revoked: true };
  } catch (err) {
    console.warn('[ga4] Revoking the previous grant failed:', err.message);
    return { revoked: false, reason: 'error' };
  }
}

/** Revoke one org's GA4 grant unless the Google account is in use elsewhere. Never throws. */
async function revokeConnectionGrant(orgId, conn) {
  try {
    if (!isConnected(conn)) return { revoked: false, reason: 'not_connected' };
    if (await gscService.isGoogleAccountInUse(conn, { exceptGa4OrgId: orgId })) {
      return { revoked: false, reason: 'shared' };
    }
    await revokeAtGoogle(decrypt(conn.refreshToken));
    return { revoked: true };
  } catch (err) {
    console.warn('[ga4] Token revoke failed (may already be revoked):', err.message);
    return { revoked: false, reason: 'error' };
  }
}

/**
 * Disconnect (and org deletion): revoke at Google under the shared-account
 * rule, then delete the connection row. Site links stay (decision: data
 * endpoints then answer GA4_NOT_CONNECTED). Returns the revoke result.
 */
async function revokeAndDisconnect(orgId) {
  const conn = await Ga4Connection.findOne({ organizationId: orgId }).lean();
  if (!conn) return { revoked: false, reason: 'not_connected' };
  const result = await revokeConnectionGrant(orgId, conn);
  await Ga4Connection.deleteOne({ organizationId: orgId });
  invalidateOrgCache(orgId);
  return result;
}

// ─── Authenticated client ─────────────────────────────────────────────────

async function getAuthContext(orgId) {
  const conn = await Ga4Connection.findOne({ organizationId: orgId }).lean();
  if (!isConnected(conn)) throw ga4Error('GA4_NOT_CONNECTED');
  if (conn.needsReconnect) throw ga4Error('GA4_REVOKED');

  let refreshToken;
  let accessToken = null;
  try {
    refreshToken = decrypt(conn.refreshToken);
  } catch (err) {
    console.error(`[ga4] Cannot decrypt refresh token for org ${orgId}:`, err.message);
    throw ga4Error('GA4_UPSTREAM', err);
  }
  try {
    accessToken = decrypt(conn.accessToken);
  } catch {
    accessToken = null;
  }

  const client = gscService.getOAuth2Client('');
  client.setCredentials({
    access_token: accessToken || undefined,
    refresh_token: refreshToken,
    expiry_date: conn.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() : undefined,
  });

  const ctx = {
    orgId: String(orgId),
    refreshTokenEnc: conn.refreshToken,
    client,
    // Built at call time (SPEC test seams): the rig can point them elsewhere.
    admin: google.analyticsadmin({ version: ADMIN_VERSION, auth: client }),
    data: google.analyticsdata({ version: DATA_VERSION, auth: client }),
  };

  client.on('tokens', (newTokens) => {
    saveRefreshedTokens(ctx, newTokens).catch((err) => {
      console.error(`[ga4] Saving refreshed tokens failed for org ${ctx.orgId}:`, err.message);
    });
  });
  return ctx;
}

async function saveRefreshedTokens(ctx, newTokens) {
  const update = { lastRefreshedAt: new Date() };
  if (newTokens.access_token) update.accessToken = encrypt(newTokens.access_token);
  if (newTokens.refresh_token) update.refreshToken = encrypt(newTokens.refresh_token);
  if (newTokens.expiry_date) update.tokenExpiresAt = new Date(newTokens.expiry_date);
  await Ga4Connection.updateOne({ organizationId: ctx.orgId, refreshToken: ctx.refreshTokenEnc }, { $set: update });
  if (update.refreshToken) ctx.refreshTokenEnc = update.refreshToken;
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

// ─── Hosts and suggestions (decision 6) ───────────────────────────────────

/** 'https://www.Example.com:443/x' or 'example.com' -> 'example.com'. null when unusable. */
function hostOf(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 2048) return null;
  let host;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  return host || null;
}

/** Ids of the sites whose host equals one of the property's web stream hosts. */
function suggestedSiteIdsFor(property, sites) {
  const hosts = new Set((property.websiteUrls || []).map(hostOf).filter(Boolean));
  if (!hosts.size) return [];
  return (sites || []).filter((s) => hosts.has(hostOf(s.url))).map((s) => String(s._id));
}

/** The first property whose web stream host equals the site's host, or null. */
function suggestPropertyForSite(site, properties) {
  const host = hostOf(site && site.url);
  if (!host) return null;
  const match = (properties || []).find((p) => (p.websiteUrls || []).some((u) => hostOf(u) === host));
  return match ? { propertyId: match.propertyId, displayName: match.displayName || null } : null;
}

// ─── Admin API: properties ────────────────────────────────────────────────

const MAX_SUMMARY_PAGES = 10; // 10 x 200 accounts
const MAX_STREAM_LOOKUPS = 200; // properties whose web streams are read
const STREAM_CONCURRENCY = 4;

/**
 * Every GA4 property the connected account can read:
 * `[{ propertyId, displayName, propertyType, accountName, accountDisplayName, websiteUrls }]`.
 * websiteUrls are the web data streams' defaultUri (read for the first
 * MAX_STREAM_LOOKUPS properties; a property whose streams cannot be read
 * gets []). Cached 10 minutes per org.
 */
// One listing per org at a time: parallel callers (a page that opens several
// sites at once) share it instead of each paying 1 + N Admin API calls.
// Fresh callers share it too.
const inFlightListings = new Map();

// SEC-4: a fresh listing costs up to 10 + 200 Admin API calls from the one
// shared Google Cloud project, so an org gets at most one per minute. Inside
// that minute a fresh request is served the cached list.
const FRESH_LISTING_INTERVAL_MS = 60 * 1000;
const freshListingAt = new Map();
const FRESH_LISTING_MAX_KEYS = 1000;

function freshListingAllowed(cacheKey, entry, now) {
  if (!entry) return true;
  if (now - entry.ts < FRESH_LISTING_INTERVAL_MS) return false;
  const last = freshListingAt.get(cacheKey) || 0;
  return now - last >= FRESH_LISTING_INTERVAL_MS;
}

async function listProperties(orgId, { fresh = false, now = Date.now() } = {}) {
  const cacheKey = `props:${orgId}`;
  const pending = inFlightListings.get(cacheKey);
  if (pending) return pending;
  const entry = cacheEntry(cacheKey, now);
  if (entry && (!fresh || !freshListingAllowed(cacheKey, entry, now))) return entry.data;
  if (fresh) {
    freshListingAt.delete(cacheKey);
    freshListingAt.set(cacheKey, now);
    if (freshListingAt.size > FRESH_LISTING_MAX_KEYS) freshListingAt.delete(freshListingAt.keys().next().value);
  }
  const run = fetchProperties(orgId, cacheKey);
  inFlightListings.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (inFlightListings.get(cacheKey) === run) inFlightListings.delete(cacheKey);
  }
}

async function fetchProperties(orgId, cacheKey) {
  const ctx = await getAuthContext(orgId);

  const properties = [];
  let pageToken;
  for (let page = 0; page < MAX_SUMMARY_PAGES; page++) {
    let res;
    try {
      res = await ctx.admin.accountSummaries.list({ pageSize: 200, ...(pageToken ? { pageToken } : {}) });
    } catch (err) {
      throw await toGa4Error(err, ctx);
    }
    for (const acct of res?.data?.accountSummaries || []) {
      for (const ps of acct.propertySummaries || []) {
        if (!ps || typeof ps.property !== 'string' || !/^properties\/\d{1,20}$/.test(ps.property)) continue;
        properties.push({
          propertyId: ps.property,
          displayName: ps.displayName || ps.property,
          propertyType: ps.propertyType || null,
          accountName: acct.account || null,
          accountDisplayName: acct.displayName || null,
          websiteUrls: [],
        });
      }
    }
    pageToken = res?.data?.nextPageToken;
    if (!pageToken) break;
  }

  let stopErr = null;
  await mapLimit(properties.slice(0, MAX_STREAM_LOOKUPS), STREAM_CONCURRENCY, async (p) => {
    if (stopErr) return;
    try {
      const res = await ctx.admin.properties.dataStreams.list({ parent: p.propertyId, pageSize: 200 });
      p.websiteUrls = (res?.data?.dataStreams || [])
        .filter((d) => d && d.type === 'WEB_DATA_STREAM' && d.webStreamData && typeof d.webStreamData.defaultUri === 'string')
        .map((d) => d.webStreamData.defaultUri)
        .slice(0, 20);
    } catch (err) {
      const coded = await toGa4Error(err, ctx);
      // A grant, quota or disabled-API failure stops the whole listing; one
      // property we cannot read just has no suggestion.
      if (['GA4_REVOKED', 'GA4_QUOTA', 'GA4_API_DISABLED'].includes(coded.code)) stopErr = coded;
    }
  });
  if (stopErr) throw stopErr;

  properties.sort((a, b) => String(a.accountDisplayName || '').localeCompare(String(b.accountDisplayName || ''))
    || String(a.displayName).localeCompare(String(b.displayName)));
  cacheSet(cacheKey, properties, orgId);
  return properties;
}

/**
 * The property from the account's list, or null. When it is missing, one
 * fresh retry, which the per-org throttle above turns into the cached list
 * when that list is younger than a minute (SEC-4).
 */
async function findProperty(orgId, propertyId) {
  let props = await listProperties(orgId);
  let found = props.find((p) => p.propertyId === propertyId);
  if (!found) {
    props = await listProperties(orgId, { fresh: true });
    found = props.find((p) => p.propertyId === propertyId);
  }
  return found || null;
}

// ─── Date windows (decision 8) ────────────────────────────────────────────

const DATE_RANGE_DAYS = { '7d': 7, '28d': 28, '3m': 90, '6m': 180, '12m': 365 };

function normalizeDateRange(range) {
  return Object.prototype.hasOwnProperty.call(DATE_RANGE_DAYS, range) ? range : '28d';
}

/** 'YYYY-MM-DD' of `now` in the time zone (UTC when the zone is unknown). */
function todayIn(timeZone, now = new Date()) {
  try {
    if (timeZone) {
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    }
  } catch {
    // unknown zone: UTC below
  }
  return now.toISOString().slice(0, 10);
}

function shiftDay(ymd, n) {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * N days ending yesterday (GA4 relative dates, property time zone) and the N
 * days before. `query` goes to the Data API; `label` are the same windows as
 * dates, computed in the property's time zone once it is known.
 */
function windowsFor(range, timeZone = null, now = new Date()) {
  const days = DATE_RANGE_DAYS[normalizeDateRange(range)];
  const yesterday = shiftDay(todayIn(timeZone, now), -1);
  const curStart = shiftDay(yesterday, -(days - 1));
  const prevEnd = shiftDay(curStart, -1);
  return {
    days,
    query: {
      current: { startDate: `${days}daysAgo`, endDate: 'yesterday' },
      previous: { startDate: `${days * 2}daysAgo`, endDate: `${days + 1}daysAgo` },
    },
    current: { startDate: curStart, endDate: yesterday },
    previous: { startDate: shiftDay(prevEnd, -(days - 1)), endDate: prevEnd },
  };
}

function listDates(startDate, endDate) {
  const out = [];
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let t = Date.parse(`${startDate}T00:00:00Z`); t <= end && out.length < 400; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

// ─── Data API: reports ────────────────────────────────────────────────────

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(num(n) * f) / f;
}

/** Fraction (GA4 rates are 0..1) -> percent with 2 decimals. */
function pct(fraction) {
  return round(num(fraction) * 100, 2);
}

/**
 * Report rows as plain objects keyed by header name. With 2+ date ranges
 * GA4 adds a 'dateRange' dimension; it is read by name, or as the extra last
 * value when a response leaves it out of the headers.
 */
function parseRows(data) {
  const dims = (data?.dimensionHeaders || []).map((h) => h.name);
  const mets = (data?.metricHeaders || []).map((h) => h.name);
  return (data?.rows || []).map((r) => {
    const o = {};
    const dv = r.dimensionValues || [];
    dims.forEach((d, i) => { o[d] = dv[i]?.value ?? ''; });
    if (!('dateRange' in o) && dv.length > dims.length) o.dateRange = dv[dv.length - 1]?.value ?? '';
    // Our ranges are always [current, previous]; unnamed ones come back as
    // date_range_0 / date_range_1.
    if (o.dateRange === 'date_range_0') o.dateRange = 'current';
    else if (o.dateRange === 'date_range_1') o.dateRange = 'previous';
    const mv = r.metricValues || [];
    mets.forEach((m, i) => { o[m] = num(mv[i]?.value); });
    return o;
  });
}

// Research A6: a standard property has 40,000 core tokens an hour, and one
// Google Cloud project only 14,000 per property an hour. One request per
// report asks for the quota state; a low bucket is logged (rate limited).
//
// QuotaStatus (V-GA4-BE-1): `consumed` is what THIS request cost (about 10
// tokens) and `remaining` is what is left in the bucket, so `remaining` is
// compared with the bucket's documented limit, never with consumed +
// remaining. A bucket with more left than the standard limit is a GA4 360
// property and is compared with the 360 limit.
const QUOTA_LIMITS = {
  tokensPerDay: { standard: 200000, ga360: 2000000 },
  tokensPerHour: { standard: 40000, ga360: 400000 },
  tokensPerProjectPerHour: { standard: 14000, ga360: 140000 },
};
const QUOTA_WARN_FRACTION = 0.15;
const QUOTA_LOG_INTERVAL_MS = 15 * 60 * 1000;
const quotaLoggedAt = new Map();

/** The documented limit of a token bucket, given what it has left. */
function quotaBucketLimit(bucket, remaining) {
  const limits = QUOTA_LIMITS[bucket];
  if (!limits) return null;
  return remaining > limits.standard ? limits.ga360 : limits.standard;
}

/** Buckets below QUOTA_WARN_FRACTION of their limit, as log phrases. Pure. */
function lowQuotaBuckets(quota) {
  if (!quota || typeof quota !== 'object') return [];
  const low = [];
  for (const bucket of Object.keys(QUOTA_LIMITS)) {
    const q = quota[bucket];
    if (!q || typeof q !== 'object' || q.remaining == null) continue;
    const remaining = num(q.remaining);
    const limit = quotaBucketLimit(bucket, remaining);
    if (remaining < limit * QUOTA_WARN_FRACTION) {
      low.push(`${bucket} ${remaining} of ${limit} left (this request used ${num(q.consumed)})`);
    }
  }
  return low;
}

function logLowQuota(propertyId, quota, now = Date.now()) {
  const low = lowQuotaBuckets(quota);
  if (!low.length) return false;
  const last = quotaLoggedAt.get(propertyId) || 0;
  if (now - last < QUOTA_LOG_INTERVAL_MS) return false;
  quotaLoggedAt.set(propertyId, now);
  if (quotaLoggedAt.size > 1000) quotaLoggedAt.delete(quotaLoggedAt.keys().next().value);
  console.warn(`[ga4] Data API quota low for ${propertyId}: ${low.join(', ')}`);
  return true;
}

async function runReport(ctx, propertyId, body, requestOptions = null) {
  const blocked = quotaBlockError(ctx.orgId, propertyId);
  if (blocked) throw blocked;
  try {
    // crq M13: optional gaxios request options (e.g. { timeout }) for callers
    // that must not wait on Google; absent keeps the call as it was.
    const params = { property: propertyId, requestBody: body };
    const res = requestOptions
      ? await ctx.data.properties.runReport(params, requestOptions)
      : await ctx.data.properties.runReport(params);
    const data = res?.data || {};
    if (data.propertyQuota) logLowQuota(propertyId, data.propertyQuota);
    return data;
  } catch (err) {
    const coded = await toGa4Error(err, ctx);
    if (coded.code === 'GA4_QUOTA') {
      if (!coded.retryAfter) coded.retryAfter = QUOTA_RETRY_AFTER_S;
      blockForQuota(ctx.orgId, propertyId, coded.retryAfter);
    }
    throw coded;
  }
}

/** currencyCode / timeZone from the first response that has them. */
function metaOf(...responses) {
  let currencyCode = null;
  let timeZone = null;
  for (const r of responses) {
    if (!currencyCode && r?.metadata?.currencyCode) currencyCode = r.metadata.currencyCode;
    if (!timeZone && r?.metadata?.timeZone) timeZone = r.metadata.timeZone;
  }
  return { currencyCode, timeZone };
}

const m = (...names) => names.map((name) => ({ name }));
const d = (...names) => names.map((name) => ({ name }));
const BY_SESSIONS_DESC = [{ metric: { metricName: 'sessions' }, desc: true }];

/** 'YYYYMMDD' -> 'YYYY-MM-DD'. */
function gaDate(v) {
  const s = String(v || '');
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null;
}

/** Zero-filled daily series over the label window. */
function dailySeries(rows, window, fields) {
  const byDate = new Map();
  for (const r of rows) {
    const date = gaDate(r.date);
    if (date) byDate.set(date, r);
  }
  const dates = listDates(window.startDate, window.endDate);
  const out = { dates };
  for (const [key, metric] of Object.entries(fields)) {
    out[key] = dates.map((dt) => round(byDate.get(dt)?.[metric] || 0, 2));
  }
  return out;
}

const TOTAL_METRICS = [
  'sessions', 'engagedSessions', 'engagementRate', 'userEngagementDuration',
  'keyEvents', 'sessionKeyEventRate', 'totalRevenue', 'newUsers',
];

function totalsFrom(row) {
  if (!row) return null;
  const sessions = num(row.sessions);
  return {
    sessions,
    engagedSessions: num(row.engagedSessions),
    engagementRate: pct(row.engagementRate),
    avgEngagementSeconds: sessions > 0 ? round(num(row.userEngagementDuration) / sessions, 1) : 0,
    keyEvents: round(row.keyEvents, 2),
    keyEventRate: pct(row.sessionKeyEventRate),
    revenue: round(row.totalRevenue, 2),
    newUsers: num(row.newUsers),
  };
}

function hasRevenueIn(...values) {
  return values.some((v) => num(v) !== 0);
}

/**
 * Overview of one property for a date range code: totals (current and the
 * window before), daily sessions / key events / revenue, and the default
 * channel groups.
 */
async function getOverview(orgId, propertyId, dateRange, opts = {}) {
  const range = normalizeDateRange(dateRange);
  const cacheKey = `overview:${orgId}:${propertyId}:${range}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }
  const ctx = await getAuthContext(orgId);
  const q = windowsFor(range, null, opts.now).query;

  const [totalsRes, seriesRes, channelsRes] = await Promise.all([
    runReport(ctx, propertyId, {
      dateRanges: [{ ...q.current, name: 'current' }, { ...q.previous, name: 'previous' }],
      metrics: m(...TOTAL_METRICS),
      returnPropertyQuota: true,
    }),
    runReport(ctx, propertyId, {
      dateRanges: [q.current],
      dimensions: d('date'),
      metrics: m('sessions', 'keyEvents', 'totalRevenue'),
      orderBys: [{ dimension: { dimensionName: 'date' } }],
      limit: 400,
    }),
    runReport(ctx, propertyId, {
      dateRanges: [q.current],
      dimensions: d('sessionDefaultChannelGroup'),
      metrics: m('sessions', 'engagedSessions', 'keyEvents', 'totalRevenue'),
      orderBys: BY_SESSIONS_DESC,
      limit: 50,
    }),
  ]);

  const meta = metaOf(totalsRes, seriesRes, channelsRes);
  const w = windowsFor(range, meta.timeZone, opts.now);
  const totalRows = parseRows(totalsRes);
  // A single date range has no dateRange column; two ranges always do.
  const curRow = totalRows.find((r) => r.dateRange === 'current') || null;
  const prevRow = totalRows.find((r) => r.dateRange === 'previous') || null;
  const totals = totalsFrom(curRow) || totalsFrom({});
  const previousTotals = totalsFrom(prevRow);
  const channels = parseRows(channelsRes).map((r) => ({
    channel: r.sessionDefaultChannelGroup || '(not set)',
    sessions: num(r.sessions),
    engagedSessions: num(r.engagedSessions),
    keyEvents: round(r.keyEvents, 2),
    revenue: round(r.totalRevenue, 2),
  }));

  const result = {
    range: w.current,
    previousRange: previousTotals ? w.previous : null,
    currencyCode: meta.currencyCode,
    timeZone: meta.timeZone,
    hasRevenue: hasRevenueIn(totals.revenue, previousTotals?.revenue, ...channels.map((c) => c.revenue)),
    totals,
    previousTotals,
    timeSeries: dailySeries(parseRows(seriesRes), w.current, {
      sessions: 'sessions', keyEvents: 'keyEvents', revenue: 'totalRevenue',
    }),
    channels,
  };
  cacheSet(cacheKey, result, orgId);
  return result;
}

const AI_LANDING_PAGES_MAX = 50;
// landingPage x sessionSource rows read for the per-page AI numbers. GA4
// allows 250,000; 10,000 covers e.g. 1,000 pages x 10 sources. Beyond it the
// response says landingPagesTruncated (V-GA4-BE-5).
const AI_PAGE_SOURCE_ROWS = 10000;
const AI_SOURCE_ROWS = 1000;

/**
 * Visits referred by AI assistants (decision 7): our source list OR GA4's
 * own AI Assistant channel, grouped by assistant in code. A lower bound:
 * assistant apps that send no referrer show up as Direct.
 */
async function getAiTraffic(orgId, propertyId, dateRange, opts = {}) {
  const range = normalizeDateRange(dateRange);
  const cacheKey = `ai:${orgId}:${propertyId}:${range}`;
  if (!opts.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }
  const ctx = await getAuthContext(orgId);
  const q = windowsFor(range, null, opts.now).query;
  const filter = aiReferrers.ga4AiFilterExpression();

  const [bySourceRes, seriesRes, pagesRes, siteRes] = await Promise.all([
    runReport(ctx, propertyId, {
      dateRanges: [{ ...q.current, name: 'current' }, { ...q.previous, name: 'previous' }],
      dimensions: d('sessionSource'),
      metrics: m('sessions', 'engagedSessions', 'keyEvents', 'totalRevenue'),
      dimensionFilter: filter,
      orderBys: BY_SESSIONS_DESC,
      returnPropertyQuota: true,
      limit: AI_SOURCE_ROWS,
    }),
    runReport(ctx, propertyId, {
      dateRanges: [q.current],
      dimensions: d('date'),
      metrics: m('sessions'),
      dimensionFilter: filter,
      orderBys: [{ dimension: { dimensionName: 'date' } }],
      limit: 400,
    }),
    runReport(ctx, propertyId, {
      dateRanges: [q.current],
      dimensions: d('landingPage', 'sessionSource'),
      metrics: m('sessions', 'keyEvents', 'totalRevenue'),
      dimensionFilter: filter,
      orderBys: BY_SESSIONS_DESC,
      limit: AI_PAGE_SOURCE_ROWS,
    }),
    runReport(ctx, propertyId, {
      dateRanges: [{ ...q.current, name: 'current' }, { ...q.previous, name: 'previous' }],
      metrics: m('sessions', 'totalRevenue'),
    }),
  ]);

  const meta = metaOf(bySourceRes, seriesRes, pagesRes, siteRes);
  const w = windowsFor(range, meta.timeZone, opts.now);

  const zero = () => ({ sessions: 0, engagedSessions: 0, keyEvents: 0, revenue: 0 });
  const totals = zero();
  const previous = zero();
  const byAssistant = new Map();
  for (const r of parseRows(bySourceRes)) {
    const target = r.dateRange === 'previous' ? previous : totals;
    target.sessions += num(r.sessions);
    target.engagedSessions += num(r.engagedSessions);
    target.keyEvents += num(r.keyEvents);
    target.revenue += num(r.totalRevenue);
    if (r.dateRange === 'previous') continue;
    const a = aiReferrers.assistantForSource(r.sessionSource);
    if (!byAssistant.has(a.id)) {
      byAssistant.set(a.id, { assistant: a.id, label: a.label, sources: [], ...zero() });
    }
    const row = byAssistant.get(a.id);
    const src = String(r.sessionSource || '').slice(0, 200);
    if (src && !row.sources.includes(src) && row.sources.length < 20) row.sources.push(src);
    row.sessions += num(r.sessions);
    row.engagedSessions += num(r.engagedSessions);
    row.keyEvents += num(r.keyEvents);
    row.revenue += num(r.totalRevenue);
  }

  const siteRows = parseRows(siteRes);
  const siteCur = siteRows.find((r) => r.dateRange === 'current');
  const sitePrev = siteRows.find((r) => r.dateRange === 'previous');
  const siteSessions = num(siteCur?.sessions);
  const share = (ai, all) => (all > 0 ? pct(ai / all) : 0);

  const pages = new Map();
  const pageSourceRows = parseRows(pagesRes);
  // rowCount is the total GA4 had; fewer rows back means some were cut.
  const landingPagesTruncated = num(pagesRes?.rowCount) > pageSourceRows.length;
  const sourcesTruncated = num(bySourceRes?.rowCount) > (bySourceRes?.rows || []).length;
  for (const r of pageSourceRows) {
    const page = String(r.landingPage || '(not set)').slice(0, 2048);
    if (!pages.has(page)) pages.set(page, { page, sessions: 0, keyEvents: 0, revenue: 0, _by: new Map() });
    const p = pages.get(page);
    p.sessions += num(r.sessions);
    p.keyEvents += num(r.keyEvents);
    p.revenue += num(r.totalRevenue);
    const id = aiReferrers.assistantForSource(r.sessionSource).id;
    p._by.set(id, (p._by.get(id) || 0) + num(r.sessions));
  }
  const landingPages = [...pages.values()]
    .sort((a, b) => b.sessions - a.sessions || a.page.localeCompare(b.page))
    .slice(0, AI_LANDING_PAGES_MAX)
    .map(({ _by, ...p }) => ({
      ...p,
      keyEvents: round(p.keyEvents, 2),
      revenue: round(p.revenue, 2),
      assistants: [..._by.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id),
    }));

  const fix = (t) => ({ ...t, keyEvents: round(t.keyEvents, 2), revenue: round(t.revenue, 2) });
  const assistants = [...byAssistant.values()]
    .map(fix)
    .sort((a, b) => b.sessions - a.sessions || a.assistant.localeCompare(b.assistant));
  const hasPrevious = !!sitePrev;

  const result = {
    range: w.current,
    previousRange: hasPrevious ? w.previous : null,
    currencyCode: meta.currencyCode,
    timeZone: meta.timeZone,
    hasRevenue: hasRevenueIn(totals.revenue, previous.revenue, siteCur?.totalRevenue, sitePrev?.totalRevenue),
    totals: { ...fix(totals), shareOfSessions: share(totals.sessions, siteSessions) },
    previousTotals: hasPrevious ? { ...fix(previous), shareOfSessions: share(previous.sessions, num(sitePrev.sessions)) } : null,
    siteSessions,
    assistants,
    timeSeries: dailySeries(parseRows(seriesRes), w.current, { sessions: 'sessions' }),
    landingPages,
    // More page x source rows than were read: page numbers can be low.
    landingPagesTruncated,
    // More AI sources than were read: totals can be low.
    sourcesTruncated,
    // Apps that send no referrer land in Direct, so this is a floor.
    lowerBound: true,
  };
  cacheSet(cacheKey, result, orgId);
  return result;
}

// ─── Landing pages joined with Search Console ─────────────────────────────

const LANDING_PAGES_MAX = 100;
const GSC_PAGE_ROWS = 5000;
const CHANNELS = ['all', 'organic', 'ai'];

function channelFilter(channel) {
  if (channel === 'organic') {
    return { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } } };
  }
  if (channel === 'ai') return aiReferrers.ga4AiFilterExpression();
  return null;
}

/**
 * Join key for a GA4 landing page ('/blog/x?y') and a GSC page URL: the path,
 * decoded, no trailing slash (root stays '/'), case kept (paths are case
 * sensitive on many servers). null for '(not set)'.
 */
function pathKey(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw === '(not set)' || raw.length > 4096) return null;
  let path;
  try {
    path = new URL(raw, 'https://join.invalid').pathname;
  } catch {
    return null;
  }
  try {
    path = decodeURI(path);
  } catch {
    // keep the encoded form
  }
  return path.replace(/\/+$/, '') || '/';
}

/** pathKey, lowercased: the fallback key when two paths differ only by case. */
function normalizePath(value) {
  const key = pathKey(value);
  return key == null ? null : key.toLowerCase();
}

/**
 * Give each GA4 landing page row the Search Console numbers of its page, one
 * to one (V-GA4-BE-3, V-GA4-BE-7). Pure.
 *   1. Exact path (case kept, trailing slash ignored) first.
 *   2. Then a path that differs only by case, in Search Console order.
 *   A GSC page goes to ONE row only: the row with the exact path, else the
 *   first (most sessions) row. Other rows that fold to the same page get
 *   null, so the column never adds the same clicks twice.
 *   null too for '(not set)', and for a page missing from a truncated GSC
 *   list (it may be beyond the rows read). A page missing from a complete
 *   list had no impressions: 0.
 */
function joinGscRows(gaRows, gsc) {
  const none = { gscClicks: null, gscImpressions: null, gscPosition: null };
  if (!gsc) return gaRows.map((r) => ({ ...r, ...none }));
  const byPath = gsc.byPath || {};
  const keys = gaRows.map((r) => pathKey(r.page));
  const picked = new Array(gaRows.length).fill(null);
  const claimed = new Set();

  keys.forEach((k, i) => {
    if (k && Object.prototype.hasOwnProperty.call(byPath, k) && !claimed.has(k)) {
      picked[i] = k;
      claimed.add(k);
    }
  });

  let folded = null;
  const foldedOf = (k) => {
    if (!folded) {
      folded = new Map();
      for (const gk of Object.keys(byPath)) {
        const f = gk.toLowerCase();
        if (!folded.has(f)) folded.set(f, []);
        folded.get(f).push(gk);
      }
    }
    return folded.get(k.toLowerCase()) || [];
  };
  keys.forEach((k, i) => {
    if (!k || picked[i]) return;
    const candidate = foldedOf(k).find((gk) => !claimed.has(gk));
    if (candidate) {
      picked[i] = candidate;
      claimed.add(candidate);
    }
  });

  return gaRows.map((r, i) => {
    const k = keys[i];
    if (picked[i]) {
      const g = byPath[picked[i]];
      return {
        ...r,
        gscClicks: g.clicks,
        gscImpressions: g.impressions,
        gscPosition: g.impressions > 0 ? round(g.posWeight / g.impressions, 1) : null,
      };
    }
    // (not set), a page another row already shows, or maybe beyond the rows read.
    if (!k || foldedOf(k).length || gsc.truncated) return { ...r, ...none };
    return { ...r, gscClicks: 0, gscImpressions: 0, gscPosition: null };
  });
}

/** Whole days the GA4 window ends after the GSC window (GSC data arrives later). */
function daysBetween(fromYmd, toYmd) {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / DAY_MS) : null;
}

/**
 * GSC page clicks for the site, keyed by normalizePath, or null when the
 * site has no usable GSC data (not connected, needs reconnect, locked, no
 * property, or the query failed). Never throws (decision: never fail GA4
 * because of GSC).
 */
async function gscPageStats(orgId, site, dateRange, opts = {}) {
  try {
    if (!site || !site.gscPropertyId || site.locked) return null;
    const conn = await GscConnection.findOne({ organizationId: orgId }).select('refreshToken needsReconnect').lean();
    if (!gscService.isConnected(conn) || conn.needsReconnect) return null;
    const range = normalizeDateRange(dateRange);
    const cacheKey = `gscpages:${orgId}:${site.gscPropertyId}:${range}`;
    let cached = opts.fresh ? null : cacheGet(cacheKey);
    if (!cached) {
      const { startDate, endDate } = gscService.parseDateRange(range, opts.now);
      const data = await gscService.querySearchAnalytics(orgId, site.gscPropertyId, {
        startDate, endDate, dimensions: ['page'], rowLimit: GSC_PAGE_ROWS,
      });
      const siteHost = hostOf(site.url);
      const byPath = {};
      for (const r of data.rows || []) {
        const url = r.keys?.[0];
        if (siteHost && hostOf(url) !== siteHost) continue;
        // Case kept: '/Blog/A' and '/blog/a' stay two pages (joinGscRows).
        const key = pathKey(url);
        if (!key) continue;
        const cur = byPath[key] || { clicks: 0, impressions: 0, posWeight: 0 };
        cur.clicks += num(r.clicks);
        cur.impressions += num(r.impressions);
        cur.posWeight += num(r.position) * num(r.impressions);
        byPath[key] = cur;
      }
      cached = { range: { startDate, endDate }, byPath, truncated: (data.rows || []).length >= GSC_PAGE_ROWS };
      cacheSet(cacheKey, cached, orgId);
    }
    return cached;
  } catch (err) {
    console.warn(`[ga4] Search Console join skipped for site ${site && site._id}:`, err?.code || err?.message);
    return null;
  }
}

/**
 * Top landing pages for a channel ('all' | 'organic' | 'ai') with the
 * matching Search Console clicks when the site's GSC data is available.
 */
async function getLandingPages(orgId, propertyId, dateRange, channel = 'all', opts = {}) {
  const range = normalizeDateRange(dateRange);
  const ch = CHANNELS.includes(channel) ? channel : 'all';
  const cacheKey = `landing:${orgId}:${propertyId}:${range}:${ch}`;
  let ga = opts.fresh ? null : cacheGet(cacheKey);
  if (!ga) {
    const ctx = await getAuthContext(orgId);
    const q = windowsFor(range, null, opts.now).query;
    const filter = channelFilter(ch);
    const res = await runReport(ctx, propertyId, {
      dateRanges: [q.current],
      dimensions: d('landingPage'),
      metrics: m('sessions', 'engagementRate', 'keyEvents', 'totalRevenue'),
      ...(filter ? { dimensionFilter: filter } : {}),
      orderBys: BY_SESSIONS_DESC,
      limit: LANDING_PAGES_MAX,
      returnPropertyQuota: true,
    });
    const meta = metaOf(res);
    const rows = parseRows(res).map((r) => ({
      page: String(r.landingPage || '(not set)').slice(0, 2048),
      sessions: num(r.sessions),
      engagementRate: pct(r.engagementRate),
      keyEvents: round(r.keyEvents, 2),
      revenue: round(r.totalRevenue, 2),
    }));
    ga = {
      range: windowsFor(range, meta.timeZone, opts.now).current,
      currencyCode: meta.currencyCode,
      timeZone: meta.timeZone,
      rows,
      truncated: num(res.rowCount) > rows.length,
    };
    cacheSet(cacheKey, ga, orgId);
  }

  const gsc = opts.site ? await gscPageStats(orgId, opts.site, range, opts) : null;
  const rows = joinGscRows(ga.rows, gsc);
  // V-GA4-BE-2: Search Console data arrives about 3 days late, so its window
  // ends earlier than the GA4 one (same length). Both windows are returned so
  // the table can label the Google columns with their own dates.
  const lagDays = gsc ? daysBetween(gsc.range.endDate, ga.range.endDate) : null;
  return {
    range: ga.range,
    currencyCode: ga.currencyCode,
    timeZone: ga.timeZone,
    hasRevenue: ga.rows.some((r) => r.revenue !== 0),
    channel: ch,
    rows,
    truncated: ga.truncated,
    gsc: gsc
      ? {
        available: true,
        range: gsc.range,
        ga4Range: ga.range,
        sameWindow: gsc.range.startDate === ga.range.startDate && gsc.range.endDate === ga.range.endDate,
        lagDays,
        truncated: !!gsc.truncated,
      }
      : { available: false, range: null, ga4Range: ga.range, sameWindow: null, lagDays: null, truncated: false },
  };
}

module.exports = {
  GA4_SCOPE,
  // OAuth / connection
  generateAuthUrl,
  exchangeCode,
  storeExchangedGrant,
  revokePreviousGrant,
  revokeConnectionGrant,
  revokeAndDisconnect,
  revokeUnusedGrant,
  isConnected,
  getAuthContext,
  // Errors
  GA4_ERROR_MESSAGES,
  GA4_ERROR_STATUS,
  ga4Error,
  ga4ErrorMessage,
  classifyGa4Error,
  // Properties
  listProperties,
  findProperty,
  invalidateOrgCache,
  hostOf,
  suggestedSiteIdsFor,
  suggestPropertyForSite,
  // Data
  runReport, // crq M13: reportService reads calendar months through it (quota block, coded errors)
  getOverview,
  getAiTraffic,
  getLandingPages,
  CHANNELS,
  channelFilter, // dashboards: the same organic and AI filters
  metaOf,
  // Dates
  todayIn,
  DATE_RANGES: Object.keys(DATE_RANGE_DAYS),
  normalizeDateRange,
  windowsFor,
  // Quota (V-GA4-BE-1, V-GA4-BE-8)
  QUOTA_RETRY_AFTER_S,
  QUOTA_LIMITS,
  quotaRetryAfter,
  lowQuotaBuckets,
  FRESH_LISTING_INTERVAL_MS,
  // Test seams
  normalizePath,
  pathKey,
  joinGscRows,
  parseRows,
  logLowQuota,
  _cacheSize: () => cache.size,
  _cacheBytes: () => cacheBytes,
  _cacheSet: cacheSet,
  _cacheHas: (key) => cache.has(key),
  _setCacheLimits: (limits) => Object.assign(cacheLimits, limits),
  _cacheLimits: () => ({ ...cacheLimits }),
  _clearCache: () => {
    cache.clear();
    cacheBytes = 0;
    quotaBlockedUntil.clear();
    freshListingAt.clear();
    quotaLoggedAt.clear();
  },
  CACHE_MAX_ENTRIES,
  _resetServerConfigAlert: () => { lastServerConfigAlertAt = 0; },
};
