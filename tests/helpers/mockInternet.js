/**
 * A mock internet for the sitemap crawler (retest of the 7 Dec 2026 report).
 *
 * One local HTTP server plays every site. The crawler's fetch seam rewrites
 * each request to that server and carries the real host and scheme in two
 * headers, so requests travel over a real socket with real HTTP: status
 * codes, Location headers, Content-Encoding: gzip (decoded by fetch), raw
 * .xml.gz bodies and streamed bodies all behave as on the web. Nothing leaves
 * the machine: a host with no mock site answers 502 and fails DNS.
 *
 *   const net = createMockInternet();
 *   net.site('backlinko.com', (req) => ({ status: 200, headers: {...}, body: '...' }));
 *   await net.start();
 *   crawler.__setTestDeps({ fetchImpl: net.fetchImpl, resolver: net.resolver });
 */

const http = require('node:http');

const PUBLIC_IP = '93.184.216.34';

function createMockInternet() {
  const sites = new Map();
  const log = [];
  let server = null;
  let port = 0;

  function site(host, handler) {
    sites.set(host.toLowerCase(), handler);
  }

  async function handle(req, res) {
    const host = String(req.headers['x-mock-host'] || '').toLowerCase();
    const scheme = String(req.headers['x-mock-scheme'] || 'https');
    const u = new URL(req.url, `${scheme}://${host || 'unknown.invalid'}`);
    const entry = {
      scheme, host, path: u.pathname, search: u.search, url: u.href,
      headers: { ...req.headers }, at: Date.now(),
    };
    log.push(entry);
    const handler = sites.get(host);
    if (!handler) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('no mock site');
      return;
    }
    let out;
    try {
      out = await handler({ scheme, host, path: u.pathname, search: u.search, query: u.searchParams, url: u.href, headers: req.headers });
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`mock error: ${err.message}`);
      return;
    }
    if (!out) out = { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><title>404 Not Found</title><h1>Not Found</h1>' };
    if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs));
    if (out.destroy) { req.socket.destroy(); return; }
    const body = out.body == null ? '' : out.body;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    res.writeHead(out.status || 200, { 'content-length': buf.length, ...(out.headers || {}) });
    res.end(buf);
  }

  async function start() {
    server = http.createServer((req, res) => { handle(req, res); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  }

  async function stop() {
    if (!server) return;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    server = null;
  }

  // The crawler's fetch seam: same fetch, same options, sent to the local
  // server with the real host and scheme in headers.
  function fetchImpl(url, opts = {}) {
    const u = new URL(url);
    const headers = new Headers(opts.headers || {});
    headers.set('x-mock-host', u.host);
    headers.set('x-mock-scheme', u.protocol.slice(0, -1));
    const { dispatcher, ...rest } = opts; // eslint-disable-line no-unused-vars
    return globalThis.fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, { ...rest, headers });
  }

  // DNS seam: mock sites resolve to a public address; anything else does not
  // exist (so nothing is fetched from the real web), except the private names
  // the SSRF tests need.
  const privateHosts = new Map([['localhost', '127.0.0.1'], ['intranet.test', '10.0.0.5']]);
  async function resolver(hostname) {
    const h = String(hostname).toLowerCase();
    if (privateHosts.has(h)) return [{ address: privateHosts.get(h), family: 4 }];
    if (sites.has(h)) return [{ address: PUBLIC_IP, family: 4 }];
    const err = new Error(`getaddrinfo ENOTFOUND ${h}`);
    err.code = 'ENOTFOUND';
    throw err;
  }

  function requests(filter = {}) {
    return log.filter((e) => (!filter.host || e.host === filter.host) && (!filter.path || e.path === filter.path));
  }

  return { site, start, stop, fetchImpl, resolver, log, requests, clearLog: () => { log.length = 0; } };
}

// ─── Response builders ───────────────────────────────────────────────────────

const htmlPage = (body, status = 200, headers = {}) => ({ status, headers: { 'content-type': 'text/html; charset=UTF-8', ...headers }, body });
const xmlDoc = (body, headers = {}) => ({ status: 200, headers: { 'content-type': 'application/xml; charset=UTF-8', ...headers }, body });
const textDoc = (body, status = 200) => ({ status, headers: { 'content-type': 'text/plain; charset=UTF-8' }, body });
const redirectTo = (location, status = 301) => ({ status, headers: { location, 'content-type': 'text/html; charset=iso-8859-1' }, body: `<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN"><html><head><title>${status} Moved Permanently</title></head><body><h1>Moved Permanently</h1><p>The document has moved <a href="${location}">here</a>.</p></body></html>` });
const notFoundPage = () => ({ status: 404, headers: { 'content-type': 'text/html; charset=UTF-8' }, body: '<!doctype html><html><head><title>Page not found</title></head><body><h1>404</h1></body></html>' });

module.exports = { createMockInternet, htmlPage, xmlDoc, textDoc, redirectTo, notFoundPage, PUBLIC_IP };
