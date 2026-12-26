/**
 * A small web for the publicFetch tests. One local HTTP server plays every
 * host. The fetcher's two seams point at it: `resolver` answers a public
 * address for each known host, and `httpRequest` checks what the real request
 * would have done (which address the socket was pinned to) before it sends
 * the request to the local server. Nothing leaves the machine.
 *
 *   const web = createPublicWeb();
 *   web.page('site.test', '/a', { status: 200, headers: {...}, body: '...' });   or a function (req, res)
 *   await web.start();
 */
const http = require('node:http');
const fetcher = require('../../src/services/publicFetch/fetcher');
const robots = require('../../src/services/publicFetch/robots');

const PUBLIC_IP = '203.0.113.10';

function createPublicWeb() {
  const pages = new Map(); // "host/path" -> answer
  const dns = new Map(); // host -> [addresses] | function
  const log = []; // { url, headers, address }
  let server;
  let active = 0;
  const web = {
    log,
    dns,
    dnsCalls: [],
    maxActive: 0,
    page(host, path, answer) {
      pages.set(host + path, answer);
      if (!dns.has(host)) dns.set(host, [PUBLIC_IP]);
      return web;
    },
    async start() {
      server = http.createServer((req, res) => {
        active += 1;
        web.maxActive = Math.max(web.maxActive, active);
        res.on('close', () => { active -= 1; });
        const host = String(req.headers.host).replace(/:\d+$/, '');
        const answer = pages.get(host + req.url) ?? pages.get(`${host}*`);
        if (typeof answer === 'function') { answer(req, res); return; }
        const { status = 200, headers = {}, body = '' } = answer || { status: 404, body: 'Not found' };
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
        res.end(body);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      fetcher._setDeps({
        hostGapMs: 0,
        resolver: async (host) => {
          web.dnsCalls.push(host);
          const entry = dns.get(host);
          const list = typeof entry === 'function' ? entry() : entry;
          if (!list) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
          return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
        },
        httpRequest: (options, onResponse) => {
          const entry = { url: `${options.protocol}//${options.hostname}${options.path}`, port: options.port, headers: options.headers, address: null };
          log.push(entry);
          // What a real socket would do with these options: ask the pinned lookup.
          options.lookup(options.hostname, { all: false }, (err, address) => { entry.address = err ? err.code : address; });
          const { servername, lookup, ...rest } = options; // eslint-disable-line no-unused-vars
          return http.request({ ...rest, protocol: 'http:', hostname: '127.0.0.1', port }, onResponse);
        },
      });
    },
    reset() { pages.clear(); dns.clear(); log.length = 0; web.dnsCalls.length = 0; web.maxActive = 0; robots._resetCache(); },
    async stop() {
      fetcher._resetDeps();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return web;
}

module.exports = { createPublicWeb, PUBLIC_IP };
