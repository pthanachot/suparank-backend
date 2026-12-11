/**
 * Publish errors (pub/SPEC.md D18, section 4).
 *
 * Every failure the Publish module reports carries a stable code, an HTTP
 * status and a plain sentence the customer can read. Routes answer
 * { error, code, retryAfter? } through toHttp(). Messages never contain a
 * secret: provider text is scrubbed before it is shown (scrubSecrets) and
 * unknown errors are logged without their payloads.
 */

const CODES = Object.freeze({
  NOT_CONFIGURED: 'PUBLISH_NOT_CONFIGURED',
  AUTH_FAILED: 'PUBLISH_AUTH_FAILED',
  FORBIDDEN: 'PUBLISH_FORBIDDEN',
  SITE_UNREACHABLE: 'PUBLISH_SITE_UNREACHABLE',
  BLOCKED: 'PUBLISH_BLOCKED',
  NOT_FOUND: 'PUBLISH_NOT_FOUND',
  VALIDATION: 'PUBLISH_VALIDATION',
  RATE_LIMITED: 'PUBLISH_RATE_LIMITED',
  UPSTREAM: 'PUBLISH_UPSTREAM',
  UNEXPECTED_RESPONSE: 'PUBLISH_UNEXPECTED_RESPONSE',
  INTERRUPTED: 'PUBLISH_INTERRUPTED',
  PLAN_REQUIRED: 'PUBLISH_PLAN_REQUIRED',
  HTTPS_REQUIRED: 'PUBLISH_HTTPS_REQUIRED',
  NOT_WORDPRESS: 'PUBLISH_NOT_WORDPRESS',
  APP_PASSWORDS_DISABLED: 'PUBLISH_APP_PASSWORDS_DISABLED',
  INVALID_SITE_URL: 'PUBLISH_INVALID_SITE_URL',
  INVALID_CREDENTIALS_FORMAT: 'PUBLISH_INVALID_CREDENTIALS_FORMAT',
  CONNECTION_EXISTS: 'PUBLISH_CONNECTION_EXISTS',
  CONNECTION_LIMIT: 'PUBLISH_CONNECTION_LIMIT',
  CONTENT_EMPTY: 'PUBLISH_CONTENT_EMPTY',
  CONTENT_LOCKED: 'PUBLISH_CONTENT_LOCKED',
  IN_PROGRESS: 'PUBLISH_IN_PROGRESS',
  LIMIT: 'PUBLISH_LIMIT',
  LIVE_NOT_ALLOWED: 'PUBLISH_LIVE_NOT_ALLOWED',
  BAD_STATE: 'PUBLISH_BAD_STATE',
  OAUTH_DENIED: 'PUBLISH_OAUTH_DENIED',
  NOT_CONNECTED: 'PUBLISH_NOT_CONNECTED',
  TOO_MANY_TRIES: 'PUBLISH_TOO_MANY_TRIES',
  SCHEDULE_INVALID: 'PUBLISH_SCHEDULE_INVALID',
  // A legacy workspace outside any organization (connections are org scoped).
  NO_ORG: 'PUBLISH_NO_ORG',
});

const C = CODES;

/** HTTP status per code (SPEC section 4). */
const STATUS = Object.freeze({
  [C.NOT_CONFIGURED]: 503,
  [C.AUTH_FAILED]: 409,
  [C.FORBIDDEN]: 409,
  [C.SITE_UNREACHABLE]: 502,
  [C.BLOCKED]: 502,
  [C.NOT_FOUND]: 404,
  [C.VALIDATION]: 422,
  [C.RATE_LIMITED]: 429,
  [C.UPSTREAM]: 502,
  [C.UNEXPECTED_RESPONSE]: 502,
  [C.INTERRUPTED]: 409,
  [C.PLAN_REQUIRED]: 409,
  [C.HTTPS_REQUIRED]: 400,
  [C.NOT_WORDPRESS]: 400,
  [C.APP_PASSWORDS_DISABLED]: 400,
  [C.INVALID_SITE_URL]: 400,
  [C.INVALID_CREDENTIALS_FORMAT]: 400,
  [C.CONNECTION_EXISTS]: 409,
  [C.CONNECTION_LIMIT]: 429,
  [C.CONTENT_EMPTY]: 400,
  [C.CONTENT_LOCKED]: 403,
  [C.IN_PROGRESS]: 409,
  [C.LIMIT]: 429,
  [C.LIVE_NOT_ALLOWED]: 403,
  [C.BAD_STATE]: 400,
  [C.OAUTH_DENIED]: 403,
  [C.NOT_CONNECTED]: 409,
  [C.TOO_MANY_TRIES]: 429,
  [C.SCHEDULE_INVALID]: 400,
  [C.NO_ORG]: 400,
});

/** Codes the job queue retries on its own (D14). */
const RETRYABLE = new Set([C.SITE_UNREACHABLE, C.UPSTREAM, C.RATE_LIMITED]);

const INTERNAL_CODE = 'PUBLISH_INTERNAL';
const INTERNAL_MESSAGE = 'Something went wrong on our side. Try again in a few minutes.';

// Display names live here as well as in the registry so this module never
// loads an adapter (adapters require errors.js).
const PROVIDER_NAMES = Object.freeze({
  wordpress: 'WordPress', webflow: 'Webflow', shopify: 'Shopify', hubspot: 'HubSpot', wix: 'Wix',
});

/** 'wordpress' -> 'WordPress'; a display name passes through; empty -> null. */
function displayName(provider) {
  if (!provider) return null;
  const s = String(provider).trim();
  return PROVIDER_NAMES[s.toLowerCase()] || s;
}

// One plain sentence or two per code. `p` is the provider display name or
// a neutral stand in ("The site") when the caller does not know it.
const COPY = {
  [C.NOT_CONFIGURED]: () => 'Publishing is not set up on this server yet. Contact support.',
  [C.AUTH_FAILED]: (p) => `${p} did not accept the sign-in. Check it, or connect the site again.`,
  [C.FORBIDDEN]: (p) => `${p} refused this action. Check that the account can create and publish posts.`,
  [C.SITE_UNREACHABLE]: (p) => `We could not reach ${p === 'The site' ? 'the site' : p}. Try again in a few minutes.`,
  [C.BLOCKED]: () => 'The site blocked our request. A firewall or security plugin may be in the way. Allow our requests, then try again.',
  [C.NOT_FOUND]: (p) => `${p} could not find this post. It may have been deleted.`,
  [C.VALIDATION]: (p) => `${p} did not accept the post. Check the fields, then try again.`,
  [C.RATE_LIMITED]: (p) => `${p} asked us to slow down. We will try again shortly.`,
  [C.UPSTREAM]: (p) => `${p} had a problem on its side. Try again in a few minutes.`,
  [C.UNEXPECTED_RESPONSE]: (p) => `${p} sent an answer we did not expect. Our team has been told.`,
  [C.INTERRUPTED]: () => 'The publish stopped before it finished. Check the site, then try again.',
  [C.PLAN_REQUIRED]: (p) => `${p} needs a paid site plan for this. Upgrade the site plan, then try again.`,
  [C.HTTPS_REQUIRED]: () => 'The site must use https. Use the https address of the site.',
  [C.NOT_WORDPRESS]: () => 'This address does not look like a WordPress site. Check the address.',
  [C.APP_PASSWORDS_DISABLED]: () => 'Application passwords are turned off on this WordPress site. Turn them on, then try again.',
  [C.INVALID_SITE_URL]: () => 'This site address is not valid. Use the public address of the site.',
  [C.INVALID_CREDENTIALS_FORMAT]: () => 'These details do not look right. Check each field, then try again.',
  [C.CONNECTION_EXISTS]: () => 'This site is already connected to this workspace.',
  [C.CONNECTION_LIMIT]: () => 'This workspace has reached its limit of connected sites. Remove one to add another.',
  [C.CONTENT_EMPTY]: () => 'This article has no text yet. Write it, then publish.',
  // Content.locked (a plan downgrade). A done article is not locked: it can be published (D10).
  [C.CONTENT_LOCKED]: () => 'This article is locked. Upgrade your plan to unlock it.',
  [C.IN_PROGRESS]: () => 'This article is already being sent to this site. Wait for it to finish.',
  [C.LIMIT]: () => 'This workspace sent too many articles in the last hour. Try again later.',
  [C.LIVE_NOT_ALLOWED]: () => 'You can send drafts only. Ask an owner or admin to publish live.',
  [C.BAD_STATE]: () => 'The sign-in link is invalid or has expired. Start again.',
  [C.OAUTH_DENIED]: (p) => `${p} access was not granted. Start again and allow access.`,
  [C.NOT_CONNECTED]: () => 'This site is not connected. Connect it again.',
  [C.TOO_MANY_TRIES]: () => 'Too many tries. Wait a few minutes, then try again.',
  [C.SCHEDULE_INVALID]: () => 'Pick a time in the future for the schedule.',
  [C.NO_ORG]: () => 'This workspace is not part of an organization. Contact support.',
};

/** The plain sentence for `code`; `provider` is an id or a display name. */
function userMessage(code, provider) {
  const make = COPY[code];
  if (!make) return INTERNAL_MESSAGE;
  return make(displayName(provider) || 'The site');
}

class PublishError extends Error {
  /**
   * @param {string} code one of CODES
   * @param {string} [message] plain sentence; defaults to userMessage(code, provider)
   * @param {object} [opts] { status, retryable, retryAfter (seconds), providerStatus, detail, cause, provider }
   */
  constructor(code, message, { status, retryable, retryAfter, providerStatus, detail, cause, provider } = {}) {
    super(message || userMessage(code, provider), cause ? { cause } : undefined);
    this.name = 'PublishError';
    this.code = code;
    this.status = Number.isInteger(status) ? status : (STATUS[code] || 500);
    this.retryable = typeof retryable === 'boolean' ? retryable : RETRYABLE.has(code);
    this.retryAfter = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : null;
    this.providerStatus = Number.isInteger(providerStatus) ? providerStatus : null;
    this.detail = detail === undefined ? null : detail;
    this.provider = provider || null;
  }
}

function isPublishError(err) {
  return !!err && (err instanceof PublishError || err.name === 'PublishError') && typeof err.code === 'string';
}

// Tokens and keys that can show up in provider text or exception messages.
const SECRET_PATTERNS = [
  /\b(?:shpat|shpca|shppa|shpss|shpua)_[A-Za-z0-9]+/g,           // Shopify tokens
  /\bpat-[a-z0-9]{2,}-[A-Za-z0-9-]+/g,                             // HubSpot private app tokens
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,                    // auth header values
  /\b[A-Za-z0-9_-]{4}\s[A-Za-z0-9]{4}\s[A-Za-z0-9]{4}\s[A-Za-z0-9]{4}\s[A-Za-z0-9]{4}\s[A-Za-z0-9]{4}\b/g, // WP app password
  // Long opaque tokens (letters AND digits, no hyphen, so slugs survive).
  /(?=[A-Za-z0-9._~+/=]*\d)(?=[A-Za-z0-9._~+/=]*[A-Za-z])[A-Za-z0-9._~+/=]{32,}/g,
];

/**
 * Removes query strings from URLs and anything that looks like a token.
 * Used on provider messages and on log lines.
 */
function scrubSecrets(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/(https?:\/\/[^\s?#"'<>]*)\?[^\s"'<>]*/gi, '$1');
  for (const re of SECRET_PATTERNS) s = s.replace(re, '[hidden]');
  s = s.replace(/\b(password|secret|token|api[_-]?key|client_secret|access_token|refresh_token)(["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi, '$1$2[hidden]');
  return s;
}

/**
 * Maps any error to { status, body }. Unknown errors become a generic 500 and
 * are logged by name and scrubbed message only.
 */
function toHttp(err) {
  if (isPublishError(err)) {
    const body = { error: err.message || userMessage(err.code, err.provider), code: err.code };
    if (err.retryAfter) body.retryAfter = err.retryAfter;
    return { status: err.status || STATUS[err.code] || 500, body };
  }
  const name = (err && err.name) || 'Error';
  const msg = scrubSecrets((err && err.message) || String(err)).slice(0, 300);
  console.error(`[publish] unexpected ${name}: ${msg}`);
  return { status: 500, body: { error: INTERNAL_MESSAGE, code: INTERNAL_CODE } };
}

module.exports = {
  PublishError,
  CODES,
  STATUS,
  RETRYABLE,
  INTERNAL_CODE,
  INTERNAL_MESSAGE,
  PROVIDER_NAMES,
  displayName,
  userMessage,
  toHttp,
  isPublishError,
  scrubSecrets,
};
