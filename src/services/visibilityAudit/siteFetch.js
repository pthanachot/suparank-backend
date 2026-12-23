'use strict';

/**
 * AI Audits: one GET of a stranger's website (aud/maps/site-readiness.md 5).
 *
 * The host was typed by anyone on the internet, so every hop goes through the
 * SSRF guard and the socket only gets addresses that were checked. Unlike
 * aiVisits/access.fetchPublic this returns headers, the redirect chain and
 * the certificate error, decodes the page's own charset and says which bot
 * protection answered: the readiness rules need all of these.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const { resolveAllowedAddresses, pinnedLookup } = require('../ssrfGuard');
const { BROWSER_UA } = require('../aiVisits/access');
const { _internals: { detectBotProtection } } = require('../sitemapCrawlerService');

const TIMEOUT_MS = 10 * 1000;
/** A page is cut here. sitePageThread.js reads this much of an ordinary page in time. */
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;

const CERT = /^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|ERR_TLS_CERT)/;
const REFUSED = new Set([401, 403, 406, 429, 451, 503]);

function failCode(err, signal) {
  if (err && (err.code === 'SSRF_BLOCKED' || err.code === 'BAD_PORT')) return 'BLOCKED';
  if (err && err.code === 'SSRF_DNS') return 'DNS';
  if (signal.aborted) return 'TIMEOUT';
  return CERT.test(String(err && err.code)) ? 'CERT' : 'NETWORK';
}

/**
 * QA rig seam, ignored in production: VISIBILITY_AUDIT_TEST_HOST_MAP is a JSON
 * map { "<host>": "127.0.0.1:<port>" }. A mapped host is read over plain http
 * from that loopback address with its own Host header (the same shape as
 * AI_VISITS_TEST_HOST_MAP).
 */
function testTarget(u) {
  if (process.env.NODE_ENV === 'production') return null;
  const raw = process.env.VISIBILITY_AUDIT_TEST_HOST_MAP;
  if (!raw) return null;
  try {
    const target = JSON.parse(raw)[u.hostname];
    const m = /^127\.0\.0\.1:(\d{1,5})$/.exec(String(target));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function requestOnce(u, addresses, { ua, accept, acceptLanguage, signal, httpRequest, testPort }) {
  const isHttps = u.protocol === 'https:' && !testPort;
  const headers = {
    'User-Agent': ua, Accept: accept, 'Accept-Encoding': 'gzip, deflate, br', 'Accept-Language': acceptLanguage,
  };
  return new Promise((resolve, reject) => {
    const req = (httpRequest || (isHttps ? https.request : http.request))(testPort
      ? { protocol: 'http:', hostname: '127.0.0.1', port: testPort, path: `${u.pathname}${u.search}`, method: 'GET', headers: { ...headers, Host: u.hostname }, agent: false, signal }
      : {
        protocol: u.protocol, hostname: u.hostname, path: `${u.pathname}${u.search}`, method: 'GET', headers,
        lookup: pinnedLookup(addresses), agent: false, signal,
        ...(isHttps && !net.isIP(u.hostname) ? { servername: u.hostname } : {}),
      }, resolve);
    req.on('error', reject);
    req.end();
  });
}

function decoderFor(encoding) {
  if (/gzip/.test(encoding)) return zlib.createGunzip();
  if (encoding === 'deflate') return zlib.createInflate();
  if (encoding === 'br') return zlib.createBrotliDecompress();
  return null;
}

function decodeBody(buf, type) {
  const charset = (/charset=["']?([\w-]+)/i.exec(type)
    || /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1')) || [])[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

/**
 * One GET. Never throws.
 * @returns {Promise<{ ok: true|false, refused, vendor, status, headers, type, body, truncated, url, chain, html }
 *   | { ok: false, error: 'BLOCKED'|'DNS'|'TIMEOUT'|'CERT'|'NETWORK'|'REDIRECTS', certCode, url, chain }>}
 */
async function auditFetch(rawUrl, {
  ua = BROWSER_UA, accept = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', acceptLanguage = 'en;q=0.8,*;q=0.5',
  timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, maxRedirects = MAX_REDIRECTS, resolver, httpRequest,
} = {}) {
  const signal = AbortSignal.timeout(Math.max(1, Math.round(timeoutMs)));
  const chain = [];
  let url = rawUrl;
  let res;
  try {
    for (;;) {
      const u = new URL(url);
      const testPort = testTarget(u);
      let addresses = [];
      if (!testPort) {
        if (u.port) throw Object.assign(new Error('port'), { code: 'BAD_PORT' }); // URL drops 80 and 443
        ({ addresses } = await resolveAllowedAddresses(url, { resolver }));
      }
      res = await requestOnce(u, addresses, { ua, accept, acceptLanguage, signal, httpRequest, testPort });
      const location = res.statusCode >= 300 && res.statusCode < 400 ? res.headers.location : null;
      if (!location) break;
      res.on('error', () => {});
      res.destroy();
      chain.push({ url, status: res.statusCode });
      if (chain.length > maxRedirects) return { ok: false, error: 'REDIRECTS', url, chain };
      url = new URL(String(location), url).href;
    }
    const decoder = decoderFor(String(res.headers['content-encoding'] || '').toLowerCase());
    if (decoder) res.on('error', (e) => decoder.destroy(e));
    const chunks = [];
    let size = 0;
    let truncated = false;
    for await (const c of decoder ? res.pipe(decoder) : res) {
      if (size + c.length > maxBytes) {
        chunks.push(c.subarray(0, maxBytes - size));
        truncated = true;
        break;
      }
      chunks.push(c);
      size += c.length;
    }
    if (truncated) res.destroy();
    const { statusCode: status, headers } = res;
    const type = String(headers['content-type'] || '').toLowerCase();
    const body = decodeBody(Buffer.concat(chunks), type);
    // detectBotProtection wants a Headers-like object.
    const get = (k) => {
      const v = headers[k.toLowerCase()];
      return Array.isArray(v) ? v.join(', ') : v || null;
    };
    const vendor = detectBotProtection(status, { get }, body);
    return {
      ok: status >= 200 && status < 300 && !vendor,
      refused: !!vendor || REFUSED.has(status),
      vendor: vendor || null,
      status, headers, type, body, truncated, url, chain,
      html: /html/.test(type) || /^\s*<(!doctype|html|head|body)/i.test(body.slice(0, 512)),
    };
  } catch (err) {
    if (res && !res.destroyed) res.destroy();
    const error = failCode(err, signal);
    return { ok: false, error, ...(error === 'CERT' && { certCode: String(err.code) }), url, chain };
  }
}

module.exports = { auditFetch };
