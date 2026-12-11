/**
 * Provider status pages for the monitor (pub/SPEC.md D17.3).
 *
 * Shopify, Webflow, HubSpot and Wix all run Atlassian Statuspage, which
 * serves GET <base>/api/v2/status.json as
 *   { page: {...}, status: { indicator: none|minor|major|critical, description } }
 * WordPress has none (each self-hosted site is its own status).
 *
 * Never throws: an unreachable page or an odd body is { ok: false }.
 */

const INDICATORS = ['none', 'minor', 'major', 'critical', 'maintenance'];
const STATUS_MAX_BYTES = 256 * 1024;
const MAX_DESCRIPTION = 200;
// The monitor reads the status pages every 10 minutes (monitorService
// runQuickChecks). A read older than this no longer drives the customer
// banner, so a cleared incident never stays up for a day.
const STATUS_STALE_MS = 30 * 60 * 1000;

function statusUrl(base) {
  return `${String(base || '').replace(/\/+$/, '')}/api/v2/status.json`;
}

/** { indicator, description } from a status.json body, or null. */
function parseStatus(json) {
  const s = json && typeof json === 'object' ? json.status : null;
  if (!s || typeof s !== 'object' || typeof s.indicator !== 'string') return null;
  const indicator = s.indicator.trim().toLowerCase();
  const description = typeof s.description === 'string'
    ? s.description.replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION)
    : '';
  return { indicator: INDICATORS.includes(indicator) ? indicator : 'unknown', description };
}

/**
 * Reads one status page through `fetcher(url, opts)`.
 * Returns { ok, indicator, description, url (the public page) }. Never throws.
 */
async function fetchStatus(base, fetcher, { publicUrl } = {}) {
  const page = publicUrl || base;
  try {
    if (!base) return { ok: false, indicator: null, description: null, url: null };
    const res = await fetcher(statusUrl(base), { maxBytes: STATUS_MAX_BYTES, accept: 'application/json', json: true });
    const parsed = res && res.ok ? parseStatus(res.json) : null;
    if (!parsed) return { ok: false, indicator: null, description: null, url: page };
    return { ok: true, ...parsed, url: page };
  } catch {
    return { ok: false, indicator: null, description: null, url: page };
  }
}

/** True when the indicator means customers may see failures. */
function isIncident(indicator) {
  return indicator === 'minor' || indicator === 'major' || indicator === 'critical';
}

/**
 * The customer banner for a stored statusPage ({ indicator, description,
 * checkedAt }): { indicator, description } while the last good read is an
 * incident and at most STATUS_STALE_MS old, else null.
 */
function bannerFor(statusPage, now = Date.now()) {
  const sp = statusPage && typeof statusPage === 'object' ? statusPage : null;
  if (!sp || !isIncident(sp.indicator)) return null;
  const at = sp.checkedAt ? new Date(sp.checkedAt).getTime() : NaN;
  if (!Number.isFinite(at) || now - at > STATUS_STALE_MS) return null;
  return { indicator: sp.indicator, description: sp.description || null };
}

module.exports = { fetchStatus, parseStatus, statusUrl, isIncident, bannerFor, INDICATORS, STATUS_STALE_MS };
