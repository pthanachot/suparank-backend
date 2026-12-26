'use strict';

/**
 * Every way a fetch can fail, as the plain sentence the page shows. Codes are
 * the frontend's FetchErrorCode (lib/freeTools/types.ts). A raw error, an
 * internal address or a stack never leaves this folder.
 */
const MESSAGES = Object.freeze({
  BAD_URL: 'This is not a web address we can open. Check it for typos.',
  PRIVATE: 'This address does not point to a public website.',
  DNS: 'We could not find this website. Check the address for typos.',
  TIMEOUT: 'The website did not answer in time.',
  TLS: "The site's security certificate is not valid, so we stopped.",
  REFUSED: 'The server refused the connection. Check the address.',
  TOO_LARGE: 'This page is too large or too complex to read.',
  TOO_MANY_REDIRECTS: 'This address redirects too many times.',
  NOT_HTML: 'This address is a file, not a web page.',
  ROBOTS: 'The robots.txt of this site asks crawlers not to open this page.',
  NETWORK: 'The connection broke before the page arrived.',
});

const TEXT = Object.freeze({
  PORT: 'We can only open addresses on the normal web ports (80 and 443).',
  LOGIN: 'Addresses with a user name or password cannot be opened.',
  REFUSED_HTTPS: 'The server refused the secure connection. Check the address, or try it with http:// in front.',
  LOOP: 'This address redirects in a loop, so it never opens.',
  PRIVATE_REDIRECT: 'This address redirects to a place that is not a public website.',
  BAD_REDIRECT: 'This address redirects to something that is not a web address.',
  NOT_STARTED: 'We ran out of time before we could open this one. Try it again.',
  CUT_SHORT: 'We ran out of time while this one was still loading. Try it again.',
  ROBOTS_DOWN: 'The robots.txt of this site answers with a server error. Crawlers must stay away until that is fixed.',
  ROBOTS_SILENT: 'The robots.txt of this site did not answer. Crawlers must stay away until it does.',
  BUSY: 'We are very busy right now. Try this one again in a minute.',
  NAME_SERVER: 'The name server of this website did not answer. Try it again in a minute.',
  YOUR_SHARE_TODAY: 'You checked this website very often today, so we give it a rest. Try again tomorrow.',
  ENOUGH_TODAY: 'Many people checked this website today, so we give it a rest. Try again tomorrow.',
  NOT_ALLOWED: 'The owner of this website asked us not to open it.',
});

class PublicFetchError extends Error {
  /**
   * @param {string} code FetchErrorCode
   * @param {string} [message] overrides the default sentence
   * @param {{ notStarted?: boolean }} [info] notStarted: no request left our server for it
   */
  constructor(code, message, { notStarted = false } = {}) {
    super(message || MESSAGES[code] || MESSAGES.NETWORK);
    this.name = 'PublicFetchError';
    this.code = MESSAGES[code] ? code : 'NETWORK';
    this.notStarted = notStarted;
  }

  toJSON() {
    return { code: this.code, message: this.message };
  }
}

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'HOSTNAME_MISMATCH', 'INVALID_CA', 'INVALID_PURPOSE', 'PATH_LENGTH_EXCEEDED', 'EPROTO',
]);

/** Any thrown value as a PublicFetchError. */
function toFetchError(err) {
  if (err instanceof PublicFetchError) return err;
  const code = String((err && err.code) || '');
  const message = String((err && err.message) || '');
  if (code === 'SSRF_BLOCKED') return new PublicFetchError('PRIVATE');
  if (code === 'SSRF_DNS' && message.includes('timed out')) return new PublicFetchError('DNS', TEXT.NAME_SERVER);
  if (code === 'SSRF_DNS' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new PublicFetchError('DNS');
  if ((err && (err.name === 'AbortError' || err.name === 'TimeoutError')) || /^(ETIMEDOUT|ESOCKETTIMEDOUT|ABORT_ERR)$/.test(code)) return new PublicFetchError('TIMEOUT');
  if (code === 'ECONNREFUSED') return new PublicFetchError('REFUSED');
  if (TLS_CODES.has(code) || /^(CERT_|ERR_TLS_|ERR_SSL_)/.test(code) || /certificate/i.test(message)) return new PublicFetchError('TLS');
  return new PublicFetchError('NETWORK');
}

module.exports = { PublicFetchError, toFetchError, MESSAGES, TEXT };
