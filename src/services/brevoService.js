/**
 * Brevo (Sendinblue) API client for per-tenant sender identity (Phase 11).
 *
 * SENDING stays on the existing nodemailer SMTP relay — this client only
 * manages sender-domain verification (DKIM/Brevo-code DNS records) and
 * sender registration, which raw SMTP cannot do.
 *
 * Env-gated on BREVO_API_KEY: when unset, isConfigured() is false and the
 * email-domain endpoints degrade with an explanatory message (same pattern
 * as cloudflareService).
 *
 * API (verified against developers.brevo.com, 2026-07):
 *   POST   /v3/senders/domains                 create domain, returns dns_records
 *   GET    /v3/senders/domains/{domain}        verification/auth status
 *   PUT    /v3/senders/domains/{domain}/authenticate
 *   DELETE /v3/senders/domains/{domain}
 *   POST   /v3/senders                         register a from-address
 */

const API_BASE = 'https://api.brevo.com/v3';

function isConfigured() {
  return Boolean(process.env.BREVO_API_KEY);
}

// EML-15: every call is bounded. Without a signal, undici waits up to 300 s
// for headers, so a stalled Brevo held the settings request (and an Express
// socket) for minutes. The signal also bounds the body read.
const BREVO_TIMEOUT_MS = 10000;

function _unavailable(err) {
  const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
  const e = new Error(
    timedOut ? 'The email provider did not answer in time' : 'The email provider could not be reached'
  );
  // A status-less error used to read as "rejected"; 503 tells callers this
  // is an outage (PUT/verify answer 503, GET reports brevoLookupFailed).
  e.status = 503;
  e.code = timedOut ? 'BREVO_TIMEOUT' : 'BREVO_UNAVAILABLE';
  e.transient = true;
  return e;
}

async function _call(method, path, body) {
  if (!isConfigured()) {
    throw new Error('Brevo is not configured (BREVO_API_KEY missing)');
  }
  let res;
  let text;
  try {
    res = await globalThis.fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        'api-key': process.env.BREVO_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
    });
    // DELETE returns 204; some endpoints return empty bodies
    text = await res.text();
  } catch (err) {
    throw _unavailable(err);
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message = data?.message || data?.error || `Brevo API ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    if (res.status >= 500) err.transient = true;
    throw err;
  }
  return data;
}

/**
 * Register a sender domain. Returns Brevo's DNS records to publish
 * (shape: { domain, dns_records: { dkim_record, brevo_code, ... } } —
 * we pass the records through verbatim; the UI renders name/value pairs).
 */
function createSenderDomain(domain) {
  return _call('POST', '/senders/domains', { name: domain });
}

/** Verification/authentication state + the DNS records for display. */
function getSenderDomain(domain) {
  return _call('GET', `/senders/domains/${encodeURIComponent(domain)}`);
}

/** Ask Brevo to (re)check DNS and authenticate the domain. */
function authenticateSenderDomain(domain) {
  return _call('PUT', `/senders/domains/${encodeURIComponent(domain)}/authenticate`);
}

function deleteSenderDomain(domain) {
  return _call('DELETE', `/senders/domains/${encodeURIComponent(domain)}`);
}

/**
 * Register a from-address as a Brevo sender (required before SMTP sends
 * from that address). Idempotent-ish: Brevo 400s on duplicates — callers
 * treat 'already exists' as success.
 */
async function createSender({ name, email }) {
  try {
    return await _call('POST', '/senders', { name, email });
  } catch (err) {
    if (/already exist/i.test(err.message)) return { existed: true };
    throw err;
  }
}

module.exports = {
  BREVO_TIMEOUT_MS,
  isConfigured,
  createSenderDomain,
  getSenderDomain,
  authenticateSenderDomain,
  deleteSenderDomain,
  createSender,
};
