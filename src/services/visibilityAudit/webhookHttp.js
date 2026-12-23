/**
 * One POST to a webhook address an agency typed (aud/SPEC.md section 4).
 *
 * The address is untrusted, so:
 *  - https only, no credentials, no IP address, never one of our own hosts or
 *    another tenant's domain (a hook could call back into the app);
 *  - the name is resolved once, every answer is checked, and the socket can
 *    only connect to those checked addresses (ssrfGuard.pinnedLookup), so a
 *    second DNS answer cannot point it at our network;
 *  - a redirect is a failure, never followed;
 *  - the answer body is read to the end politely (16 KB at most) and thrown
 *    away. The agency sees a status code and one of the fixed reasons below.
 *    Showing the body would let anyone read what our server can reach.
 *
 * Never log the address: a webhook path often is the key.
 */

const https = require('https');
const net = require('net');
const brandService = require('../brandService');
const { resolveAllowedAddresses, pinnedLookup, isBlockedHostname } = require('../ssrfGuard');

const TIMEOUT_MS = 10 * 1000;
const MAX_ANSWER_BYTES = 16 * 1024;
const URL_MAX = 2048;
// Neutral on purpose: the platform's name must not reach an agency's tools.
const USER_AGENT = 'Webhook/1.0';

/** What the agency reads beside a failed delivery (60 characters at most). */
const REASONS = Object.freeze({
  invalid: 'Use a full https address.',
  blocked: 'This address is not allowed.',
  dns: 'We could not find this address.',
  timeout: 'No answer within 10 seconds.',
  tls: 'The security certificate is not valid.',
  network: 'We could not connect.',
  redirect: 'It redirects. Use the final address.',
  gone: 'The address is gone (410).',
  off: 'The webhook was turned off.',
  paused: 'The webhook is paused.',
});

// Reserved ranges the shared guard does not list: test and benchmark nets,
// 6to4, Teredo, local NAT64, old site-local and multicast IPv6.
const RESERVED = new net.BlockList();
[
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
].forEach(([a, p]) => RESERVED.addSubnet(a, p, 'ipv4'));
[
  ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fec0::', 10], ['ff00::', 8],
].forEach(([a, p]) => RESERVED.addSubnet(a, p, 'ipv6'));

const isReserved = (a) => RESERVED.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4');

const bareHost = (host) => String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

function parseHookUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > URL_MAX) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/** True when the host is one of ours: the platform, or a tenant's domain. */
async function isOwnHost(host, { Domain = require('../../models/Domain') } = {}) {
  const own = [...brandService.platformHostnames()];
  if (own.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  // Verified claims only: anyone can hold an unverified claim on any name.
  return Boolean(await Domain.exists({ hostname: host, claimed: true }));
}

/**
 * The error sentence for a webhook address on save, or null when it is fine.
 * The network address is checked again on every send.
 */
async function checkUrl(value, deps = {}) {
  const u = parseHookUrl(value);
  if (!u) return 'Enter a full address that starts with https://.';
  const host = bareHost(u.hostname);
  if (net.isIP(host)) return 'Use a web address with a name, not an IP address.';
  // The usual web ports only: a hook must not probe other services.
  if (u.port && Number(u.port) < 1024) return 'Use an address without a port number.';
  if (!host.includes('.') || isBlockedHostname(host)) return 'This address is not allowed.';
  if (await isOwnHost(host, deps)) return 'This address belongs to this app. Use the address your other tool gives you.';
  return null;
}

const TLS_ERROR = /^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH|EPROTO)/;

function failureReason(err, signal) {
  const code = String((err && err.code) || '');
  if (code === 'SSRF_BLOCKED') return REASONS.blocked;
  if (code === 'SSRF_DNS') return REASONS.dns;
  if (signal.aborted || code === 'ETIMEDOUT' || code === 'ABORT_ERR') return REASONS.timeout;
  if (TLS_ERROR.test(code)) return REASONS.tls;
  return REASONS.network;
}

function requestOnce(url, { lookup, headers, body, signal, request }) {
  return new Promise((resolve, reject) => {
    const host = bareHost(url.hostname);
    let settled = false;
    let answered = 0; // the status, once the headers are in
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    let req;
    try {
      req = request(
        {
          protocol: url.protocol,
          hostname: host,
          port: url.port ? Number(url.port) : undefined,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: { ...headers, host: url.host, 'content-length': String(Buffer.byteLength(body)) },
          lookup,
          agent: false,
          signal,
          servername: host,
        },
        (res) => {
          let read = 0;
          answered = res.statusCode || 0;
          res.on('data', (chunk) => {
            read += chunk.length;
            if (read > MAX_ANSWER_BYTES) res.destroy();
          });
          // The status is the answer. A body that breaks off changes nothing.
          res.on('error', () => {});
          res.on('close', () => done(resolve, answered));
          res.on('end', () => done(resolve, answered));
        }
      );
    } catch (err) {
      done(reject, err);
      return;
    }
    req.on('error', (err) => (answered ? done(resolve, answered) : done(reject, err)));
    req.end(body);
  });
}

/**
 * POST `body` (a string) and answer { ok, status, reason, gone }. Never
 * throws: a failure is an answer with ok false and a fixed reason.
 * deps: { resolver, request, Domain, timeoutMs } for tests.
 */
async function post(value, { headers = {}, body }, deps = {}) {
  const fail = (reason, status = null) => ({ ok: false, status, reason, gone: status === 410 });
  const url = parseHookUrl(value);
  if (!url || net.isIP(bareHost(url.hostname))) return fail(REASONS.invalid);
  const signal = AbortSignal.timeout(deps.timeoutMs || TIMEOUT_MS);
  let status;
  try {
    if (await isOwnHost(bareHost(url.hostname), deps)) return fail(REASONS.blocked);
    const { addresses } = await resolveAllowedAddresses(url.href, { resolver: deps.resolver });
    if (addresses.some(isReserved)) return fail(REASONS.blocked);
    status = await requestOnce(url, {
      lookup: pinnedLookup(addresses),
      headers: { 'content-type': 'application/json', accept: '*/*', 'user-agent': USER_AGENT, ...headers },
      body,
      signal,
      request: deps.request || https.request,
    });
  } catch (err) {
    return fail(failureReason(err, signal));
  }
  if (status >= 200 && status < 300) return { ok: true, status, reason: null, gone: false };
  if (status === 410) return fail(REASONS.gone, status);
  if (status >= 300 && status < 400) return fail(REASONS.redirect, status);
  return fail(`The address answered ${status}.`, status);
}

module.exports = { post, checkUrl, REASONS, USER_AGENT, TIMEOUT_MS };
