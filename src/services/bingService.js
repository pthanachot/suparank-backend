/**
 * Bing Webmaster Tools API client (ints/SPEC.md decisions 3, 4, 8, 9).
 *
 * Auth: one Bing connection per organization (BingConnection, secrets stored
 * encrypted with the GSC helpers), either
 *   authType 'apikey': GET|POST {BING_WMT_API_BASE}/{Method}?apikey=KEY&...
 *                      (default https://ssl.bing.com/webmaster/api.svc/json)
 *   authType 'oauth':  GET|POST {BING_WMT_OAUTH_API_BASE}/{Method}?...
 *                      with Authorization: Bearer (default
 *                      https://www.bing.com/webmaster/api.svc/json). The access
 *                      token is refreshed about 60 s before it expires
 *                      (bingOAuth.refreshAccessToken); a refused refresh
 *                      (invalid_grant) flags needsReconnect -> BING_REVOKED.
 * SOAP and POX were retired on 2026-08-31. Responses are wrapped as { "d": ... }; errors come
 * back as HTTP 400 { ErrorCode, Message }. Dates look like
 * "/Date(1316156400000-0700)/" (epoch ms plus the offset of the local day).
 *
 * None of the stats methods takes a date range, so the window is cut here:
 *   GetRankAndTrafficStats  daily clicks + impressions (Web, Chat/Copilot,
 *                           News, Images, Videos blended since 2023-03-24)
 *   GetQueryStats/PageStats weekly rows per query / page (Query = page URL)
 *   GetCrawlStats           daily crawl counters (about 6 months)
 *   GetCrawlIssues          URLs with crawl problems (flags)
 *   GetUrlSubmissionQuota   { DailyQuota, MonthlyQuota }
 *   SubmitUrlBatch          POST { siteUrl, urlList } (max 500 per call)
 * Copilot / AI Performance reporting exists only in the Bing UI (public
 * preview since 2026-02-10); the API has no method for it, so ai.available is
 * always false here and nothing is invented.
 *
 * Nothing is stored: Bing's raw answers are cached in memory once per (org,
 * Bing site, method) (bounded LRU, 10 minutes) and every period is cut from
 * them, so a range switch does not call Bing again. Weekly tables cover whole
 * weeks only (range = the week-aligned span, at most 52 weeks for 12m).
 * ai.reportUrl opens the linked site in Bing Webmaster Tools (the AI
 * Performance page URL is not confirmed; the note says to choose it there).
 *
 * Errors thrown carry err.code (decision 9): BING_NOT_CONNECTED,
 * BING_INVALID_KEY (also sets needsReconnect on the stored key), BING_REVOKED
 * (the same for an OAuth connection), BING_NOT_LINKED,
 * BING_SITE_NOT_VERIFIED, BING_QUOTA, BING_UPSTREAM, and BING_BAD_URLS (400:
 * a URL submission Bing refused for the URLs sent, err.reason invalid_url /
 * not_found / invalid_parameter). err.bingErrorCode holds Bing's numeric
 * ErrorCode when there was one.
 *
 * Used by IndexNow (Bing fallback channel): getConnection, isConnected,
 * getSiteLink, getUrlSubmissionQuota, submitUrlBatch.
 */

const BingConnection = require('../models/BingConnection');
const BingSiteLink = require('../models/BingSiteLink');
const { encrypt, decrypt, encryptionKeyProblem } = require('../models/GscConnection');
const bingOAuth = require('./bingOAuth');

const DEFAULT_API_BASE = 'https://ssl.bing.com/webmaster/api.svc/json';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const SUBMIT_BATCH_MAX = 500;

/**
 * Read per call so the e2e rig can point it at a fake server (SPEC test
 * seams). In production only an https override is used: the API key travels
 * in the query string (bingOAuth.urlOverride logs an ignored override).
 */
function apiBase() {
  return bingOAuth.urlOverride('BING_WMT_API_BASE', DEFAULT_API_BASE).replace(/\/+$/, '');
}

// ─── errors ───────────────────────────────────────────────────────────────

const BING_ERROR_MESSAGES = {
  BING_NOT_CONNECTED: 'Bing Webmaster Tools is not connected.',
  BING_INVALID_KEY: 'Bing did not accept the saved API key. Add a new API key from Bing Webmaster Tools.',
  BING_REVOKED: 'Bing no longer accepts the Microsoft sign-in. Connect Bing again.',
  BING_NOT_LINKED: 'This site is not linked to a Bing Webmaster Tools site yet.',
  BING_SITE_NOT_VERIFIED: 'This site is not verified in Bing Webmaster Tools for the saved API key.',
  BING_QUOTA: 'Bing Webmaster Tools is busy right now. Try again in a few minutes.',
  BING_UPSTREAM: 'Bing Webmaster Tools did not respond. Try again later.',
  BING_BAD_URLS: 'Bing did not accept one or more of these URLs. Check that each one is a full web address on this site.',
};

// URL submission refusals that are about the URLs sent, not the site (reason -> message).
const BAD_URL_MESSAGES = {
  invalid_url: 'Bing did not accept one or more of these URLs as valid web addresses for this site.',
  not_found: 'Bing could not find one or more of these URLs on this site.',
  invalid_parameter: 'Bing did not accept this list of URLs. Check that each one is a full web address on this site.',
};

const BING_ERROR_STATUS = {
  BING_NOT_CONNECTED: 400,
  BING_INVALID_KEY: 409,
  BING_REVOKED: 409,
  BING_NOT_LINKED: 409,
  BING_SITE_NOT_VERIFIED: 409,
  BING_QUOTA: 429,
  BING_UPSTREAM: 502,
  BING_BAD_URLS: 400,
};

// Methods that send URLs; their InvalidUrl / NotFound / InvalidParameter are per URL.
const SUBMIT_METHODS = new Set(['SubmitUrlBatch', 'SubmitUrl']);

// Bing ApiErrorCode enum (research B4).
const BING_API_ERRORS = {
  INTERNAL: 1,
  UNKNOWN: 2,
  INVALID_API_KEY: 3,
  THROTTLE_USER: 4,
  THROTTLE_HOST: 5,
  USER_BLOCKED: 6,
  INVALID_URL: 7,
  INVALID_PARAMETER: 8,
  TOO_MANY_SITES: 9,
  USER_NOT_FOUND: 10,
  NOT_FOUND: 11,
  ALREADY_EXISTS: 12,
  NOT_ALLOWED: 13,
  NOT_AUTHORIZED: 14,
  UNEXPECTED_STATE: 15,
  DEPRECATED: 16,
};

// Seconds the client is told to wait after BING_QUOTA (limits are not published).
const QUOTA_RETRY_AFTER_S = 60;

function bingErrorMessage(code) {
  return BING_ERROR_MESSAGES[code] || BING_ERROR_MESSAGES.BING_UPSTREAM;
}

function bingError(code, { bingErrorCode = null, httpStatus = null, reason = null } = {}) {
  const err = new Error(
    code === 'BING_BAD_URLS' && reason && BAD_URL_MESSAGES[reason] ? BAD_URL_MESSAGES[reason] : bingErrorMessage(code)
  );
  err.code = code;
  err.bingErrorCode = bingErrorCode;
  err.httpStatus = httpStatus;
  if (reason) err.reason = reason;
  if (code === 'BING_QUOTA') err.retryAfter = QUOTA_RETRY_AFTER_S;
  return err;
}

/**
 * Map one failed call to a decision-9 code. `siteScoped`: the call named a
 * siteUrl, so "not found / not allowed / not authorized / invalid url" means
 * the site is not (or no longer) verified for this key. On a URL submission
 * (`method` SubmitUrlBatch / SubmitUrl) InvalidUrl, NotFound and
 * InvalidParameter are about the URLs sent: BING_BAD_URLS with a plain reason;
 * NotAllowed / NotAuthorized still mean the site.
 */
function classifyBingError({ httpStatus, bingErrorCode, siteScoped, method = null }) {
  const E = BING_API_ERRORS;
  if (method && SUBMIT_METHODS.has(method)) {
    if (bingErrorCode === E.INVALID_URL) return { code: 'BING_BAD_URLS', reason: 'invalid_url' };
    if (bingErrorCode === E.NOT_FOUND) return { code: 'BING_BAD_URLS', reason: 'not_found' };
    if (bingErrorCode === E.INVALID_PARAMETER) return { code: 'BING_BAD_URLS', reason: 'invalid_parameter' };
  }
  switch (bingErrorCode) {
    case E.INVALID_API_KEY:
      return { code: 'BING_INVALID_KEY', reason: 'invalid_key' };
    case E.USER_NOT_FOUND:
      return { code: 'BING_INVALID_KEY', reason: 'user_not_found' };
    case E.USER_BLOCKED:
      return { code: 'BING_INVALID_KEY', reason: 'user_blocked' };
    case E.THROTTLE_USER:
    case E.THROTTLE_HOST:
      return { code: 'BING_QUOTA' };
    case E.NOT_FOUND:
    case E.NOT_ALLOWED:
    case E.NOT_AUTHORIZED:
    case E.INVALID_URL:
      return { code: siteScoped ? 'BING_SITE_NOT_VERIFIED' : 'BING_UPSTREAM' };
    default:
      break;
  }
  if (httpStatus === 401) return { code: 'BING_INVALID_KEY', reason: 'invalid_key' };
  if (httpStatus === 429) return { code: 'BING_QUOTA' };
  return { code: 'BING_UPSTREAM' };
}

// ─── HTTP ─────────────────────────────────────────────────────────────────

async function readCapped(res) {
  if (!res.body || typeof res.body.getReader !== 'function') return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error('response too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A credential refused by Bing: a bad API key or a revoked OAuth grant. */
function isAuthError(err) {
  return !!err && (err.code === 'BING_INVALID_KEY' || err.code === 'BING_REVOKED');
}

/**
 * `auth` is an API key string, { apiKey } or { accessToken } (OAuth bearer).
 * Returns { kind, value } or null.
 */
function readAuth(auth) {
  if (typeof auth === 'string') return auth ? { kind: 'apikey', value: auth } : null;
  if (auth && typeof auth === 'object') {
    if (typeof auth.accessToken === 'string' && auth.accessToken) return { kind: 'oauth', value: auth.accessToken };
    if (typeof auth.apiKey === 'string' && auth.apiKey) return { kind: 'apikey', value: auth.apiKey };
  }
  return null;
}

/**
 * One API call. Returns the unwrapped `d` value. Never logs the key, the token
 * or the URL (an API key is in the query string). Redirects are refused.
 * With an OAuth token a refused credential is BING_REVOKED (reason
 * 'token_rejected'); the caller may refresh once and retry.
 */
async function callApi(auth, method, { params = {}, body = null } = {}) {
  const cred = readAuth(auth);
  if (!cred) throw bingError('BING_NOT_CONNECTED');
  if (!/^[A-Za-z]+$/.test(method)) throw new Error(`bad Bing method ${method}`);
  const url = new URL(`${cred.kind === 'oauth' ? bingOAuth.oauthApiBase() : apiBase()}/${method}`);
  if (cred.kind === 'apikey') url.searchParams.set('apikey', cred.value);
  for (const [k, v] of Object.entries(params)) {
    if (v != null) url.searchParams.set(k, String(v));
  }
  const siteScoped = params.siteUrl != null || (body && body.siteUrl != null);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
        ...(cred.kind === 'oauth' ? { Authorization: `Bearer ${cred.value}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
    text = await readCapped(res);
  } catch (err) {
    const why = err && err.name === 'AbortError' ? 'timed out' : (err && err.message) || 'network error';
    console.error(`[bing] ${method} failed: ${why}`);
    throw bingError('BING_UPSTREAM');
  } finally {
    clearTimeout(timer);
  }

  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }

  if (!res.ok) {
    const bingErrorCode = json && Number.isInteger(json.ErrorCode) ? json.ErrorCode : null;
    let { code, reason } = classifyBingError({ httpStatus: res.status, bingErrorCode, siteScoped, method });
    // OAuth: HTTP 401 (whatever ErrorCode comes with it) or "invalid API key"
    // means the bearer token was refused.
    if (cred.kind === 'oauth' && (res.status === 401 || code === 'BING_INVALID_KEY')) {
      code = 'BING_REVOKED';
      reason = !reason || reason === 'invalid_key' ? 'token_rejected' : reason;
    }
    console.warn(`[bing] ${method} answered ${res.status}${bingErrorCode != null ? ` ErrorCode ${bingErrorCode}` : ''} -> ${code}`);
    throw bingError(code, { bingErrorCode, httpStatus: res.status, reason });
  }
  if (json === null && text) {
    console.error(`[bing] ${method} answered ${res.status} with a body that is not JSON`);
    throw bingError('BING_UPSTREAM', { httpStatus: res.status });
  }
  if (json && typeof json === 'object' && Object.prototype.hasOwnProperty.call(json, 'd')) return json.d;
  return json;
}

// ─── dates ────────────────────────────────────────────────────────────────

const MS_DATE_RE = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/;

/**
 * Microsoft JSON date -> 'YYYY-MM-DD' of the local day it names (the offset
 * applied: "/Date(1316156400000-0700)/" is 2011-09-16). ISO strings are
 * accepted too. Null when it cannot be read.
 */
function parseBingDate(value) {
  if (value == null) return null;
  const s = String(value).trim();
  const m = MS_DATE_RE.exec(s);
  if (m) {
    let ms = Number(m[1]);
    if (!Number.isFinite(ms)) return null;
    if (m[2]) {
      const sign = m[2][0] === '-' ? -1 : 1;
      const minutes = Number(m[2].slice(1, 3)) * 60 + Number(m[2].slice(3, 5));
      ms += sign * minutes * 60 * 1000;
    }
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(s.length === 10 ? `${s}T00:00:00Z` : s);
    return Number.isNaN(d.getTime()) ? null : s.slice(0, 10);
  }
  return null;
}

const toDay = (iso) => Date.parse(`${iso}T00:00:00Z`);
const fromDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (iso, n) => fromDay(toDay(iso) + n * DAY_MS);

function listDates(startDate, endDate) {
  const out = [];
  for (let t = toDay(startDate); t <= toDay(endDate); t += DAY_MS) out.push(fromDay(t));
  return out;
}

const DATE_RANGE_DAYS = { '7d': 7, '28d': 28, '3m': 90, '6m': 180, '12m': 365 };

function normalizeDateRange(range) {
  return Object.prototype.hasOwnProperty.call(DATE_RANGE_DAYS, range) ? range : '28d';
}

/**
 * The last day a window ends on: Bing's latest data day when it is recent
 * (within `freshDays` of today), else yesterday (UTC), so a site whose data
 * stopped long ago shows an empty recent window rather than an old one.
 */
function windowEnd(latest, now, freshDays) {
  const yesterday = fromDay(toDay(new Date(now).toISOString().slice(0, 10)) - DAY_MS);
  if (!latest) return yesterday;
  if (latest > yesterday) return yesterday;
  return toDay(latest) >= toDay(yesterday) - freshDays * DAY_MS ? latest : yesterday;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const pct = (clicks, impressions) => (impressions > 0 ? +((clicks / impressions) * 100).toFixed(2) : 0);

// ─── cache (bounded LRU) ──────────────────────────────────────────────────

const cache = new Map();
const inflight = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > entry.ttl) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.data;
}

function cacheSet(key, data, orgId, ttl = CACHE_TTL_MS) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { data, ts: Date.now(), ttl, orgId: String(orgId) });
  while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
}

/** Drop every cached Bing answer of one org (key saved, removed or rejected). */
function invalidateOrgCache(orgId) {
  const id = String(orgId);
  for (const [key, entry] of cache) {
    if (entry.orgId === id) cache.delete(key);
  }
  // The dashboards' answers too, in memory and in the database.
  require('./dashboardData/cache').purgeSource(id, 'bing');
}

/** Cached + de-duplicated: parallel requests for one key share one call. */
async function cached(key, orgId, { fresh = false, ttl = CACHE_TTL_MS } = {}, load) {
  if (!fresh) {
    const hit = cacheGet(key);
    if (hit) return hit;
    if (inflight.has(key)) return inflight.get(key);
  }
  const p = (async () => {
    const data = await load();
    cacheSet(key, data, orgId, ttl);
    return data;
  })();
  inflight.set(key, p);
  try {
    return await p;
  } finally {
    if (inflight.get(key) === p) inflight.delete(key);
  }
}

// ─── connection ───────────────────────────────────────────────────────────

/** 'oauth' or 'apikey' (rows saved before OAuth existed are API keys). */
function authTypeOf(conn) {
  return conn && conn.authType === 'oauth' ? 'oauth' : 'apikey';
}

function isConnected(conn) {
  if (!conn) return false;
  return authTypeOf(conn) === 'oauth' ? !!conn.refreshToken : !!conn.apiKey;
}

async function getConnection(orgId) {
  if (!orgId) return null;
  return BingConnection.findOne({ organizationId: orgId }).lean();
}

/**
 * Bing refused the stored credential: flag the connection for a reconnect,
 * but only if the credential that failed is still the stored one (a newer key
 * or grant is left alone). `credEnc` is the encrypted API key, or for OAuth
 * { refreshToken: <encrypted refresh token> }.
 */
async function markNeedsReconnect(orgId, credEnc, reason = 'invalid_key') {
  const match = credEnc && typeof credEnc === 'object'
    ? { authType: 'oauth', refreshToken: credEnc.refreshToken }
    : { authType: { $ne: 'oauth' }, apiKey: credEnc };
  // Never a filter that could match a row without that credential.
  const credential = match.refreshToken !== undefined ? match.refreshToken : match.apiKey;
  if (typeof credential !== 'string' || !credential) {
    invalidateOrgCache(orgId);
    return;
  }
  try {
    await BingConnection.updateOne(
      { organizationId: orgId, ...match },
      { $set: { needsReconnect: true, needsReconnectAt: new Date(), needsReconnectReason: reason } }
    );
  } catch (err) {
    console.error('[bing] marking needsReconnect failed:', err.message);
  }
  invalidateOrgCache(orgId);
}

// One refresh per org at a time: parallel calls share it.
const refreshing = new Map();

/**
 * A fresh access token for an OAuth connection (stored token when it has more
 * than ~60 s left, unless `force`). Saves the new token (and a rotated refresh
 * token) only while the grant it came from is still the stored one.
 */
async function oauthAccessToken(ctx, { force = false } = {}) {
  const margin = bingOAuth.REFRESH_MARGIN_MS;
  if (!force && ctx.accessToken && ctx.tokenExpiresAt && ctx.tokenExpiresAt - Date.now() > margin) {
    return ctx.accessToken;
  }
  const key = `${ctx.orgId}:${ctx.refreshTokenEnc}`;
  if (!refreshing.has(key)) {
    const p = (async () => {
      let tokens;
      try {
        tokens = await bingOAuth.refreshAccessToken(ctx.refreshToken);
      } catch (err) {
        if (err && err.code === 'BING_REVOKED') {
          await markNeedsReconnect(ctx.orgId, { refreshToken: ctx.refreshTokenEnc }, 'revoked');
          throw bingError('BING_REVOKED', { reason: 'revoked' });
        }
        throw bingError('BING_UPSTREAM');
      }
      const $set = {
        accessToken: encrypt(tokens.accessToken),
        tokenExpiresAt: tokens.expiresAt,
      };
      if (tokens.refreshToken && tokens.refreshToken !== ctx.refreshToken) {
        $set.refreshToken = encrypt(tokens.refreshToken);
      }
      try {
        await BingConnection.updateOne(
          { organizationId: ctx.orgId, authType: 'oauth', refreshToken: ctx.refreshTokenEnc },
          { $set }
        );
      } catch (err) {
        console.error('[bing] saving the refreshed token failed:', err.message);
      }
      return {
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt.getTime(),
        refreshToken: $set.refreshToken ? tokens.refreshToken : ctx.refreshToken,
        refreshTokenEnc: $set.refreshToken || ctx.refreshTokenEnc,
      };
    })();
    refreshing.set(key, p);
    p.finally(() => { if (refreshing.get(key) === p) refreshing.delete(key); }).catch(() => {});
  }
  const fresh = await refreshing.get(key);
  ctx.accessToken = fresh.accessToken;
  ctx.tokenExpiresAt = fresh.expiresAt;
  ctx.refreshToken = fresh.refreshToken;
  ctx.refreshTokenEnc = fresh.refreshTokenEnc;
  return fresh.accessToken;
}

/**
 * The org's usable credential, or throws:
 *   apikey: { orgId, authType, apiKey, apiKeyEnc }
 *   oauth:  { orgId, authType, refreshToken, refreshTokenEnc, accessToken, tokenExpiresAt }
 */
async function getAuthContext(orgId) {
  const conn = await getConnection(orgId);
  if (!isConnected(conn)) throw bingError('BING_NOT_CONNECTED');
  const authType = authTypeOf(conn);
  const refusedCode = authType === 'oauth' ? 'BING_REVOKED' : 'BING_INVALID_KEY';
  if (conn.needsReconnect) {
    throw bingError(refusedCode, { reason: conn.needsReconnectReason || (authType === 'oauth' ? 'revoked' : 'invalid_key') });
  }
  // A server without a usable encryption key is an ops problem, not the
  // org's credential: do not flag the connection for that.
  if (encryptionKeyProblem()) {
    console.error('[bing] GSC_TOKEN_ENCRYPTION_KEY is missing or malformed; the Bing credential cannot be read');
    throw bingError('BING_UPSTREAM');
  }
  if (authType === 'oauth') {
    let refreshToken;
    let accessToken = null;
    try {
      refreshToken = decrypt(conn.refreshToken);
    } catch (err) {
      console.error('[bing] stored refresh token cannot be decrypted:', err.message);
      await markNeedsReconnect(orgId, { refreshToken: conn.refreshToken }, 'unreadable');
      throw bingError('BING_REVOKED', { reason: 'unreadable' });
    }
    if (conn.accessToken) {
      try { accessToken = decrypt(conn.accessToken); } catch { accessToken = null; }
    }
    // The access token is refreshed lazily (callWithContext), so a cached
    // answer never needs the token endpoint.
    return {
      orgId,
      authType,
      refreshToken,
      refreshTokenEnc: conn.refreshToken,
      accessToken,
      tokenExpiresAt: conn.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() : 0,
    };
  }
  let apiKey;
  try {
    apiKey = decrypt(conn.apiKey);
  } catch (err) {
    console.error('[bing] stored API key cannot be decrypted:', err.message);
    await markNeedsReconnect(orgId, conn.apiKey, 'unreadable');
    throw bingError('BING_INVALID_KEY', { reason: 'unreadable' });
  }
  return { orgId, authType, apiKey, apiKeyEnc: conn.apiKey };
}

/**
 * callApi with the org's credential; a refused credential flags the
 * connection. OAuth: a refused access token is refreshed once and retried
 * before the grant is flagged.
 */
async function callWithContext(ctx, method, opts) {
  if (ctx.authType === 'oauth') {
    try {
      return await callApi({ accessToken: await oauthAccessToken(ctx) }, method, opts);
    } catch (err) {
      if (!isAuthError(err)) throw err;
    }
    try {
      return await callApi({ accessToken: await oauthAccessToken(ctx, { force: true }) }, method, opts);
    } catch (err) {
      if (isAuthError(err)) {
        await markNeedsReconnect(ctx.orgId, { refreshToken: ctx.refreshTokenEnc }, err.reason || 'revoked');
        throw bingError('BING_REVOKED', { reason: err.reason || 'revoked' });
      }
      throw err;
    }
  }
  try {
    return await callApi(ctx.apiKey, method, opts);
  } catch (err) {
    if (err && err.code === 'BING_INVALID_KEY') await markNeedsReconnect(ctx.orgId, ctx.apiKeyEnc, err.reason);
    throw err;
  }
}

// ─── sites + host matching ────────────────────────────────────────────────

/** 'example.com' from a URL (any scheme), www. and port dropped; '' if none. */
function hostKey(url) {
  if (!url || typeof url !== 'string') return '';
  let raw = url.trim();
  if (/^sc-domain:/i.test(raw)) raw = `https://${raw.slice(10)}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** Compare two Bing site URLs: scheme and host case-insensitive, trailing slash ignored. */
function sameBingSiteUrl(a, b) {
  const norm = (u) => {
    const s = String(u || '').trim();
    try {
      const x = new URL(s);
      return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, '')}`.toLowerCase();
    } catch {
      return s.toLowerCase().replace(/\/+$/, '');
    }
  };
  return !!a && !!b && norm(a) === norm(b);
}

function shapeSites(d) {
  const list = Array.isArray(d) ? d : [];
  return list
    .filter((s) => s && typeof s.Url === 'string' && s.Url)
    .map((s) => ({ siteUrl: s.Url, isVerified: s.IsVerified === true }));
}

/** Sites of the account behind `apiKey` (no cache; used to validate a new key). */
async function listSitesWithKey(apiKey) {
  return shapeSites(await callApi(apiKey, 'GetUserSites'));
}

/** Sites of the account behind a new OAuth access token (validates a new grant). */
async function listSitesWithToken(accessToken) {
  return shapeSites(await callApi({ accessToken }, 'GetUserSites'));
}

/** Sites of the org's Bing account: [{ siteUrl, isVerified }]. Cached 10 min. */
async function listUserSites(orgId, { fresh = false } = {}) {
  const ctx = await getAuthContext(orgId);
  return cached(`sites:${orgId}`, orgId, { fresh }, async () =>
    shapeSites(await callWithContext(ctx, 'GetUserSites')));
}

/** The Bing sites whose host matches `siteUrl` (verified first). */
function matchSites(bingSites, siteUrl) {
  const host = hostKey(siteUrl);
  if (!host) return [];
  return bingSites
    .filter((b) => hostKey(b.siteUrl) === host)
    .sort((a, b) => Number(b.isVerified) - Number(a.isVerified));
}

/** The link of this site made with this org's key, or null (a moved workspace's link does not count). */
async function getSiteLink(siteId, orgId) {
  if (!siteId || !orgId) return null;
  const link = await BingSiteLink.findOne({ siteId }).lean();
  if (!link || String(link.organizationId) !== String(orgId)) return null;
  return link;
}

// ─── reports ──────────────────────────────────────────────────────────────

const AI_NOTE =
  'Bing shows Copilot citations only inside Bing Webmaster Tools, in its AI Performance report. ' +
  'Its API does not share them, so they cannot be shown here. ' +
  'The clicks and impressions above include Copilot chat results. ' +
  'The link opens this site in Bing Webmaster Tools; choose AI Performance there.';
// The research notes do not confirm a direct AI Performance page URL, so the
// link opens the site's dashboard (siteUrl selects the site) and the note says
// where to go from there.
const AI_REPORT_BASE = 'https://www.bing.com/webmasters/home/dashboard';
const AI_REPORT_FALLBACK = 'https://www.bing.com/webmasters/';

/** The Bing Webmaster Tools page for this site (exported for tests). */
function aiReportUrl(bingSiteUrl) {
  const site = typeof bingSiteUrl === 'string' ? bingSiteUrl.trim() : '';
  if (!site || !/^https?:\/\//i.test(site)) return AI_REPORT_FALLBACK;
  return `${AI_REPORT_BASE}?siteUrl=${encodeURIComponent(site)}`;
}

function aiBlock(bingSiteUrl = null) {
  return { available: false, note: AI_NOTE, reportUrl: aiReportUrl(bingSiteUrl) };
}

/** Daily traffic rows -> sorted [{ date, clicks, impressions }] (one per day). */
function normalizeDaily(d) {
  const byDate = new Map();
  for (const r of Array.isArray(d) ? d : []) {
    const date = parseBingDate(r && r.Date);
    if (!date) continue;
    const prev = byDate.get(date) || { date, clicks: 0, impressions: 0 };
    prev.clicks += num(r.Clicks);
    prev.impressions += num(r.Impressions);
    byDate.set(date, prev);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

function sumRows(rows) {
  let clicks = 0;
  let impressions = 0;
  for (const r of rows) {
    clicks += r.clicks;
    impressions += r.impressions;
  }
  return { clicks, impressions, ctr: pct(clicks, impressions), position: null };
}

/**
 * Overview for one window from daily rows (exported for tests).
 * Bing gives no average position for the whole site, so position is null.
 * When Bing's latest data day is before the window's end (its data is more
 * than a week behind), the note says so and there is no previous-period
 * comparison: a window with missing days against a full one would read as a
 * drop that did not happen.
 */
function buildOverview(daily, dateRange, now = Date.now(), bingSiteUrl = null) {
  const range = normalizeDateRange(dateRange);
  const days = DATE_RANGE_DAYS[range];
  const earliest = daily.length ? daily[0].date : null;
  const latest = daily.length ? daily[daily.length - 1].date : null;
  const endDate = windowEnd(latest, now, 7);
  let startDate = addDays(endDate, -(days - 1));
  const notes = [];

  if (!daily.length) {
    notes.push('Bing has no search data for this site yet.');
  } else if (earliest > startDate) {
    startDate = earliest > endDate ? endDate : earliest;
    notes.push(`Bing only has data from ${earliest}, so this shows a shorter period.`);
  }
  if (latest && latest < endDate) {
    notes.push(
      latest < startDate
        ? `Bing's latest data is from ${latest}, so there is no Bing data for this period yet.`
        : `Bing's latest data is from ${latest}, so the days after it show no data yet.`
    );
  }

  const inWindow = daily.filter((r) => r.date >= startDate && r.date <= endDate);
  const byDate = new Map(inWindow.map((r) => [r.date, r]));
  const dates = daily.length ? listDates(startDate, endDate) : [];
  const clicks = dates.map((d) => (byDate.get(d) ? byDate.get(d).clicks : 0));
  const impressions = dates.map((d) => (byDate.get(d) ? byDate.get(d).impressions : 0));

  // The window before, only when Bing has data for all of it.
  const prevEnd = addDays(endDate, -days);
  const prevStart = addDays(prevEnd, -(days - 1));
  const hasPrevious = !!earliest && earliest <= prevStart && notes.length === 0;
  const previousRows = hasPrevious ? daily.filter((r) => r.date >= prevStart && r.date <= prevEnd) : [];

  return {
    range: { startDate, endDate },
    previousRange: hasPrevious ? { startDate: prevStart, endDate: prevEnd } : null,
    note: notes.length ? notes.join(' ') : null,
    totals: sumRows(inWindow),
    previousTotals: hasPrevious ? sumRows(previousRows) : null,
    timeSeries: {
      dates,
      clicks,
      impressions,
      ctr: dates.map((_, i) => pct(clicks[i], impressions[i])),
    },
    includesCopilot: true,
    ai: aiBlock(bingSiteUrl),
  };
}

const TOP_ROWS = 200;

/** Weekly GetQueryStats / GetPageStats answer -> [{ key, date, clicks, impressions, pos }]. */
function parseWeeklyRows(d) {
  const rows = [];
  for (const r of Array.isArray(d) ? d : []) {
    const key = r && typeof r.Query === 'string' ? r.Query.trim() : '';
    const date = parseBingDate(r && r.Date);
    if (!key || !date) continue;
    rows.push({ key, date, clicks: num(r.Clicks), impressions: num(r.Impressions), pos: num(r.AvgImpressionPosition) });
  }
  return rows;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDay = (iso) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;

/** 'Nov 8 to Dec 5, 2026' or 'Dec 13, 2025 to Dec 5, 2026'. */
function spanLabel(startDate, endDate) {
  const y1 = startDate.slice(0, 4);
  const y2 = endDate.slice(0, 4);
  return y1 === y2
    ? `${shortDay(startDate)} to ${shortDay(endDate)}, ${y2}`
    : `${shortDay(startDate)}, ${y1} to ${shortDay(endDate)}, ${y2}`;
}

/** Whole weeks a period holds: 7d 1, 28d 4, 3m 12, 6m 25, 12m 52. */
const weeksIn = (days) => Math.max(1, Math.floor(days / 7));

/**
 * Parsed weekly rows -> one row per key over whole weeks (exported for tests
 * through buildTopRows). Bing dates each weekly row by the first day of its
 * week (Saturday to Friday per the research notes; unconfirmed live), so the
 * period is the latest `weeksIn(days)` weeks Bing has, counted back from its
 * newest week, and `range` is that week-aligned span (the end is capped at
 * yesterday while the newest week is still running). Newest week older than
 * 21 days: nothing to show for a recent period. Position is the
 * impression-weighted AvgImpressionPosition; null when Bing gives none.
 */
function topRowsFrom(rows, dateRange, field, now = Date.now()) {
  const range = normalizeDateRange(dateRange);
  const days = DATE_RANGE_DAYS[range];
  const yesterday = fromDay(toDay(new Date(now).toISOString().slice(0, 10)) - DAY_MS);
  let latest = null;
  let earliest = null;
  for (const r of rows) {
    if (!latest || r.date > latest) latest = r.date;
    if (!earliest || r.date < earliest) earliest = r.date;
  }
  const notes = ['Bing reports this data by week.'];
  const calendar = { startDate: addDays(yesterday, -(days - 1)), endDate: yesterday };
  const empty = (note) => ({ range: calendar, weeks: 0, note: [...notes, note].join(' '), rows: [], truncated: false });

  if (!latest) return empty('Bing has no data for this site yet.');
  if (toDay(latest) < toDay(yesterday) - 21 * DAY_MS) {
    return empty(`Its newest week starts on ${shortDay(latest)}, ${latest.slice(0, 4)}, which is too old for this period.`);
  }

  const firstWeek = addDays(latest, -7 * (weeksIn(days) - 1));
  const startDate = earliest > firstWeek ? earliest : firstWeek;
  const weekEnd = addDays(latest, 6);
  const endDate = weekEnd <= yesterday ? weekEnd : (latest > yesterday ? latest : yesterday);
  const weeks = Math.round((toDay(latest) - toDay(startDate)) / (7 * DAY_MS)) + 1;
  notes.push(`Showing ${weeks === 1 ? '1 week' : `${weeks} weeks`} from ${spanLabel(startDate, endDate)}.`);
  if (earliest > firstWeek) notes.push(`Bing only has data from ${earliest}, so this shows a shorter period.`);

  const agg = new Map();
  for (const r of rows) {
    if (r.date < startDate || r.date > latest) continue;
    const a = agg.get(r.key) || { key: r.key, clicks: 0, impressions: 0, posWeight: 0, posImpr: 0 };
    a.clicks += r.clicks;
    a.impressions += r.impressions;
    if (r.pos > 0 && r.impressions > 0) {
      a.posWeight += r.pos * r.impressions;
      a.posImpr += r.impressions;
    }
    agg.set(r.key, a);
  }
  const all = [...agg.values()]
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || (a.key < b.key ? -1 : 1))
    .map((a) => ({
      [field]: a.key,
      clicks: a.clicks,
      impressions: a.impressions,
      ctr: pct(a.clicks, a.impressions),
      position: a.posImpr > 0 ? +(a.posWeight / a.posImpr).toFixed(1) : null,
    }));
  return {
    range: { startDate, endDate },
    weeks,
    note: notes.join(' '),
    rows: all.slice(0, TOP_ROWS),
    truncated: all.length > TOP_ROWS,
  };
}

/** Raw weekly answer -> top rows for one period (exported for tests). */
function buildTopRows(d, dateRange, field, now = Date.now()) {
  return topRowsFrom(parseWeeklyRows(d), dateRange, field, now);
}

// UrlWithCrawlIssues.CrawlIssues flags, as documented in Microsoft's
// Microsoft.Bing.Webmaster.Api.Interfaces reference (checked 2026-12-10).
// Unknown bits read "Other".
const CRAWL_ISSUE_FLAGS = [
  [1, 'Redirect (301)'],
  [2, 'Redirect (302)'],
  [4, 'Client error (4xx)'],
  [8, 'Server error (5xx)'],
  [16, 'Blocked by robots.txt'],
  [32, 'Contains malware'],
  [64, 'Important page blocked by robots.txt'],
  [128, 'DNS error'],
  [256, 'Timed out'],
];
const KNOWN_FLAG_BITS = CRAWL_ISSUE_FLAGS.reduce((acc, [bit]) => acc | bit, 0);

function crawlIssueLabels(flags) {
  const n = Number(flags) || 0;
  const labels = CRAWL_ISSUE_FLAGS.filter(([bit]) => (n & bit) !== 0).map(([, label]) => label);
  if (n & ~KNOWN_FLAG_BITS) labels.push('Other');
  return labels;
}

const CRAWL_FIELDS = [
  ['crawledPages', 'CrawledPages'],
  ['crawlErrors', 'CrawlErrors'],
  ['inIndex', 'InIndex'],
  ['inLinks', 'InLinks'],
  ['code2xx', 'Code2xx'],
  ['code301', 'Code301'],
  ['code302', 'Code302'],
  ['code4xx', 'Code4xx'],
  ['code5xx', 'Code5xx'],
  ['otherCodes', 'AllOtherCodes'],
  ['blockedByRobotsTxt', 'BlockedByRobotsTxt'],
  ['containsMalware', 'ContainsMalware'],
];

const MAX_ISSUES = 100;

/** Crawl stats (+ issues when given) -> chart series (exported for tests). */
function buildCrawl(statsD, issuesD, dateRange = null) {
  const byDate = new Map();
  for (const r of Array.isArray(statsD) ? statsD : []) {
    const date = parseBingDate(r && r.Date);
    if (!date) continue;
    const row = { date };
    for (const [out, src] of CRAWL_FIELDS) row[out] = num(r[src]);
    byDate.set(date, row);
  }
  let rows = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  if (dateRange && rows.length) {
    const days = DATE_RANGE_DAYS[normalizeDateRange(dateRange)];
    const start = addDays(rows[rows.length - 1].date, -(days - 1));
    rows = rows.filter((r) => r.date >= start);
  }
  const timeSeries = { dates: rows.map((r) => r.date) };
  for (const [out] of CRAWL_FIELDS) timeSeries[out] = rows.map((r) => r[out]);

  let issues = null;
  let issuesTruncated = false;
  if (Array.isArray(issuesD)) {
    const all = issuesD
      .filter((i) => i && typeof i.Url === 'string' && i.Url)
      .map((i) => ({
        url: i.Url,
        httpCode: Number.isFinite(Number(i.HttpCode)) ? Number(i.HttpCode) : null,
        inLinks: num(i.InLinks),
        issues: crawlIssueLabels(i.Issues),
      }))
      .sort((a, b) => b.inLinks - a.inLinks || (a.url < b.url ? -1 : 1));
    issues = all.slice(0, MAX_ISSUES);
    issuesTruncated = all.length > MAX_ISSUES;
  }
  return {
    range: rows.length ? { startDate: rows[0].date, endDate: rows[rows.length - 1].date } : null,
    latest: rows.length ? rows[rows.length - 1] : null,
    timeSeries,
    issues,
    issuesTruncated,
    note: rows.length ? null : 'Bing has no crawl data for this site yet.',
  };
}

// ─── public data functions (orgId + the linked Bing site URL) ─────────────

// Raw answers are cached once per (org, Bing site, method) and every period
// is cut from them, so switching 7d / 28d / 3m / 6m / 12m does not call Bing
// again (Bing does not publish its throttle).

async function rawDaily(ctx, orgId, bingSiteUrl) {
  return cached(`traffic:${orgId}:${bingSiteUrl}`, orgId, {}, async () =>
    normalizeDaily(await callWithContext(ctx, 'GetRankAndTrafficStats', { params: { siteUrl: bingSiteUrl } })));
}

async function rawWeekly(ctx, orgId, bingSiteUrl, method) {
  return cached(`${method}:${orgId}:${bingSiteUrl}`, orgId, {}, async () =>
    parseWeeklyRows(await callWithContext(ctx, method, { params: { siteUrl: bingSiteUrl } })));
}

/** { stats, issues } as Bing sent them (issues null when Bing refused them). */
async function rawCrawl(ctx, orgId, bingSiteUrl) {
  return cached(`crawl:${orgId}:${bingSiteUrl}`, orgId, {}, async () => {
    const [stats, issues] = await Promise.all([
      callWithContext(ctx, 'GetCrawlStats', { params: { siteUrl: bingSiteUrl } }),
      callWithContext(ctx, 'GetCrawlIssues', { params: { siteUrl: bingSiteUrl } }).catch((err) => {
        if (isAuthError(err)) throw err;
        console.warn('[bing] GetCrawlIssues skipped:', err && err.code);
        return null;
      }),
    ]);
    return { stats, issues };
  });
}

/** Every day Bing has for the site: [{ date, clicks, impressions }], oldest first. */
async function getDaily(orgId, bingSiteUrl) {
  return rawDaily(await getAuthContext(orgId), orgId, bingSiteUrl);
}

async function getOverview(orgId, bingSiteUrl, dateRange, { now } = {}) {
  const range = normalizeDateRange(dateRange);
  const ctx = await getAuthContext(orgId);
  const daily = await rawDaily(ctx, orgId, bingSiteUrl);
  return buildOverview(daily, range, now || Date.now(), bingSiteUrl);
}

async function getTopQueries(orgId, bingSiteUrl, dateRange, { now } = {}) {
  const range = normalizeDateRange(dateRange);
  const ctx = await getAuthContext(orgId);
  return topRowsFrom(await rawWeekly(ctx, orgId, bingSiteUrl, 'GetQueryStats'), range, 'query', now || Date.now());
}

async function getTopPages(orgId, bingSiteUrl, dateRange, { now } = {}) {
  const range = normalizeDateRange(dateRange);
  const ctx = await getAuthContext(orgId);
  return topRowsFrom(await rawWeekly(ctx, orgId, bingSiteUrl, 'GetPageStats'), range, 'page', now || Date.now());
}

/** Crawl stats, plus crawl issues when Bing answers (issues never fail the call). */
async function getCrawl(orgId, bingSiteUrl, dateRange = null) {
  const ctx = await getAuthContext(orgId);
  const range = dateRange ? normalizeDateRange(dateRange) : null;
  const { stats, issues } = await rawCrawl(ctx, orgId, bingSiteUrl);
  return buildCrawl(stats, issues, range);
}

/** { dailyQuota, monthlyQuota } URL submissions left today / this month. Cached 1 min. */
async function getUrlSubmissionQuota(orgId, bingSiteUrl, { fresh = false } = {}) {
  const ctx = await getAuthContext(orgId);
  return cached(`quota:${orgId}:${bingSiteUrl}`, orgId, { fresh, ttl: 60 * 1000 }, async () => {
    const d = await callWithContext(ctx, 'GetUrlSubmissionQuota', { params: { siteUrl: bingSiteUrl } });
    return {
      dailyQuota: d && d.DailyQuota != null ? num(d.DailyQuota) : null,
      monthlyQuota: d && d.MonthlyQuota != null ? num(d.MonthlyQuota) : null,
    };
  });
}

/**
 * Bing URL Submission API (IndexNow fallback): submit `urls` in batches of
 * 500 (Bing's cap per call). The caller checks the quota and the URLs' host
 * first. Returns { submitted, batches }; throws a BING_* error on the first
 * batch Bing refuses (err.submitted = URLs accepted before it).
 */
async function submitUrlBatch(orgId, bingSiteUrl, urls) {
  const list = (Array.isArray(urls) ? urls : []).filter((u) => typeof u === 'string' && u);
  if (!list.length) return { submitted: 0, batches: 0 };
  const ctx = await getAuthContext(orgId);
  let submitted = 0;
  let batches = 0;
  for (let i = 0; i < list.length; i += SUBMIT_BATCH_MAX) {
    const chunk = list.slice(i, i + SUBMIT_BATCH_MAX);
    try {
      await callWithContext(ctx, 'SubmitUrlBatch', { body: { siteUrl: bingSiteUrl, urlList: chunk } });
    } catch (err) {
      err.submitted = submitted;
      throw err;
    }
    submitted += chunk.length;
    batches += 1;
  }
  // The quota changed.
  cache.delete(`quota:${orgId}:${bingSiteUrl}`);
  return { submitted, batches };
}

module.exports = {
  // connection
  isConnected,
  authTypeOf,
  isAuthError,
  getConnection,
  getAuthContext,
  markNeedsReconnect,
  invalidateOrgCache,
  encryptKey: (k) => encrypt(k),
  // sites
  listSitesWithKey,
  listSitesWithToken,
  listUserSites,
  matchSites,
  hostKey,
  sameBingSiteUrl,
  getSiteLink,
  // data
  getDaily, // dashboards cut any range from it
  getOverview,
  getTopQueries,
  getTopPages,
  getCrawl,
  getUrlSubmissionQuota,
  submitUrlBatch,
  // errors
  bingError,
  bingErrorMessage,
  classifyBingError,
  BING_ERROR_STATUS,
  BING_API_ERRORS,
  // exported for tests
  callApi,
  parseBingDate,
  buildOverview,
  buildTopRows,
  parseWeeklyRows,
  aiReportUrl,
  buildCrawl,
  crawlIssueLabels,
  normalizeDaily,
  apiBase,
  DATE_RANGE_DAYS,
  windowEnd,
  _cache: cache,
  _refreshing: refreshing,
};
