/**
 * Cloudflare "Custom Hostnames" (SSL for SaaS) client — Phase 8.
 *
 * Env-gated: the whole feature degrades gracefully when the three env vars
 * are missing (dev machines, self-hosters). Callers MUST gate on
 * isConfigured() — every method throws a clear error when unconfigured
 * rather than firing an unauthenticated request at Cloudflare.
 *
 *   CLOUDFLARE_API_TOKEN  scoped token with SSL and Certificates:Edit
 *   CLOUDFLARE_ZONE_ID    the zone that hosts the fallback origin
 *   CF_FALLBACK_ORIGIN    hostname customers CNAME to (a neutral host, D24)
 *
 * Errors thrown by _request carry `.status` (HTTP status, 0 for network
 * errors), `.cfCodes` (Cloudflare error codes), `.notFound` and
 * `.duplicate`, so callers can tell "gone" and "already exists" apart from
 * an outage (DOM-7).
 */

const API_BASE = 'https://api.cloudflare.com/client/v4';

// Cloudflare error codes seen for custom hostnames.
const CF_DUPLICATE_CODES = new Set([1406, 1407]); // duplicate custom hostname
const CF_NOT_FOUND_CODES = new Set([1436, 1551]); // custom hostname not found

function _config() {
  return {
    token: process.env.CLOUDFLARE_API_TOKEN || '',
    zoneId: process.env.CLOUDFLARE_ZONE_ID || '',
    fallbackOrigin: process.env.CF_FALLBACK_ORIGIN || '',
  };
}

/** True when all three Cloudflare env vars are set. */
function isConfigured() {
  const { token, zoneId, fallbackOrigin } = _config();
  return Boolean(token && zoneId && fallbackOrigin);
}

function _apiError(status, data) {
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  const cfMessage =
    errors
      .map((e) => e?.message)
      .filter(Boolean)
      .join('. ') || `HTTP ${status}`;
  const err = new Error(`Cloudflare API error: ${cfMessage}`);
  err.status = status;
  err.cfCodes = errors.map((e) => Number(e?.code)).filter(Number.isFinite);
  err.notFound =
    status === 404 || err.cfCodes.some((c) => CF_NOT_FOUND_CODES.has(c));
  err.duplicate =
    err.cfCodes.some((c) => CF_DUPLICATE_CODES.has(c)) || /duplicate/i.test(cfMessage);
  return err;
}

async function _request(method, path, body) {
  if (!isConfigured()) {
    throw new Error(
      'Cloudflare is not configured (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID and CF_FALLBACK_ORIGIN are required)'
    );
  }
  const { token, zoneId } = _config();

  let res;
  try {
    res = await fetch(`${API_BASE}/zones/${zoneId}/custom_hostnames${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (networkErr) {
    const err = new Error(`Cloudflare API unreachable: ${networkErr.message}`);
    err.status = 0;
    err.cfCodes = [];
    err.notFound = false;
    err.duplicate = false;
    throw err;
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON body (gateway error page) — fall through to status check
  }

  if (!res.ok || (data && data.success === false)) {
    throw _apiError(res.status, data);
  }

  return data?.result ?? null;
}

/** Normalize a Cloudflare custom hostname object into what we use. */
function _shape(result) {
  const ssl = result?.ssl || {};
  const messages = (list) =>
    (Array.isArray(list) ? list : [])
      .map((e) => (typeof e === 'string' ? e : e?.message))
      .filter(Boolean);
  return {
    id: result?.id || '',
    hostname: result?.hostname || '',
    status: result?.status || '',
    sslStatus: ssl.status || '',
    validationErrors: messages(ssl.validation_errors),
    verificationErrors: messages(result?.verification_errors),
  };
}

/**
 * Register a custom hostname (SSL via HTTP DV validation — works because
 * the customer's CNAME already points traffic at our edge).
 * Returns { id, sslStatus, status, ... }. A duplicate throws with
 * `.duplicate = true` (callers look it up and adopt it).
 */
async function createCustomHostname(hostname) {
  const result = await _request('POST', '', {
    hostname,
    ssl: { method: 'http', type: 'dv' },
  });
  return _shape(result);
}

/**
 * Poll a custom hostname. Returns { id, status, sslStatus, validationErrors,
 * verificationErrors }. A missing hostname throws with `.notFound = true`.
 */
async function getCustomHostname(id) {
  const result = await _request('GET', `/${encodeURIComponent(id)}`);
  return _shape(result);
}

/** Find a custom hostname by name (DOM-7 adopt path). Returns the shape or null. */
async function findCustomHostnameByName(hostname) {
  const result = await _request('GET', `?hostname=${encodeURIComponent(hostname)}`);
  const list = Array.isArray(result) ? result : [];
  const match = list.find((r) => String(r?.hostname || '').toLowerCase() === String(hostname).toLowerCase());
  return match ? _shape(match) : null;
}

/**
 * Restart certificate validation (validation_timed_out, expired). Cloudflare
 * restarts DCV when the ssl settings are PATCHed again.
 */
async function retryValidation(id) {
  const result = await _request('PATCH', `/${encodeURIComponent(id)}`, {
    ssl: { method: 'http', type: 'dv' },
  });
  return _shape(result);
}

/** Remove a custom hostname (on domain delete). A hostname already gone counts as removed. */
async function deleteCustomHostname(id) {
  try {
    await _request('DELETE', `/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err.notFound) return true;
    throw err;
  }
  return true;
}

module.exports = {
  isConfigured,
  createCustomHostname,
  getCustomHostname,
  findCustomHostnameByName,
  retryValidation,
  deleteCustomHostname,
};
