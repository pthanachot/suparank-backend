'use strict';
/**
 * The webhook POST: only a public https host that is not ours, one checked DNS
 * answer, no redirects, and no answer body for the agency to read.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.APP_URL = 'https://app.suparank.test';
const { post, checkUrl, REASONS, USER_AGENT } = require('../../src/services/visibilityAudit/webhookHttp');

const Domain = { exists: async ({ hostname, claimed }) => (claimed === true && hostname === 'app.tenant.test' ? { _id: 1 } : null) };
const dns = (...addresses) => async () => addresses.map((address) => ({ address }));
const PUBLIC = dns('93.184.216.34');

// A plain local server stands in for the receiver: `request` is where the
// checked socket would open, so it also shows what we would connect to.
let server;
let answer = (req, res) => res.end();
const seen = [];
function request(options, onResponse) {
  seen.push(options);
  return http.request(
    { host: '127.0.0.1', port: server.address().port, path: options.path, method: options.method, headers: options.headers, signal: options.signal, agent: false },
    onResponse
  );
}
const send = (deps = {}, url = 'https://hooks.example.com/in?key=1') =>
  post(url, { headers: { 'x-webhook-id': 'evt_1' }, body: '{"a":1}' }, { resolver: PUBLIC, request, Domain, ...deps });

before(() => new Promise((resolve) => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => answer(Object.assign(req, { text: body }), res));
  }).listen(0, '127.0.0.1', resolve);
}));
after(() => {
  server.closeAllConnections();
  server.close();
});

describe('checkUrl', () => {
  for (const [url, ok] of [
    ['https://hooks.zapier.com/hooks/catch/1/a', true],
    ['https://n8n.example.com:5678/webhook/x', true],
    ['http://hooks.example.com/x', false],
    ['https://user:pass@hooks.example.com/x', false],
    ['https://127.0.0.1/x', false],
    ['https://2130706433/x', false],
    ['https://[::1]/x', false],
    ['https://localhost/x', false],
    ['https://intranet/x', false],
    ['https://metadata.google.internal/x', false],
    ['https://hooks.example.com:25/x', false],
    ['https://app.suparank.test/api/x', false],
    ['https://app.tenant.test/x', false],
    ['not a url', false],
    [null, false],
  ]) {
    test(`${url} is ${ok ? 'accepted' : 'refused'}`, async () => {
      const message = await checkUrl(url, { Domain });
      assert.equal(message === null, ok, String(message));
      if (!ok) assert.match(message, /\.$/);
    });
  }
});

describe('post', () => {
  test('sends the body once, with our headers and a neutral name', async () => {
    let got;
    answer = (req, res) => { got = req; res.statusCode = 202; res.end('ok'); };
    assert.deepEqual(await send(), { ok: true, status: 202, reason: null, gone: false });
    assert.equal(got.text, '{"a":1}');
    assert.equal(got.url, '/in?key=1');
    assert.equal(got.headers.host, 'hooks.example.com');
    assert.equal(got.headers['x-webhook-id'], 'evt_1');
    assert.equal(got.headers['user-agent'], USER_AGENT);
    assert.doesNotMatch(JSON.stringify(got.headers), /suparank/i);
  });

  test('the socket can only open to the address that was checked', async () => {
    answer = (req, res) => res.end();
    seen.length = 0;
    await send();
    const { lookup, servername } = seen[0];
    assert.equal(servername, 'hooks.example.com', 'the certificate is checked against the name');
    const [addresses] = await new Promise((resolve) => lookup('hooks.example.com', { all: true }, (err, list) => resolve([list, err])));
    assert.deepEqual(addresses.map((a) => a.address), ['93.184.216.34']);
  });

  for (const [name, resolver] of [
    ['a private address', dns('10.0.0.5')],
    ['the metadata address', dns('169.254.169.254')],
    ['one private answer among public ones', dns('93.184.216.34', '127.0.0.1')],
    ['a benchmark range', dns('198.18.0.1')],
    ['a mapped private address', dns('::ffff:10.0.0.5')],
    ['6to4', dns('2002:0a00:0005::1')],
  ]) {
    test(`never connects to ${name}`, async () => {
      seen.length = 0;
      assert.deepEqual(await send({ resolver }), { ok: false, status: null, reason: REASONS.blocked, gone: false });
      assert.equal(seen.length, 0);
    });
  }

  test('checks our own hosts again on every send', async () => {
    seen.length = 0;
    for (const url of ['https://app.suparank.test/x', 'https://app.tenant.test/x']) {
      assert.equal((await send({}, url)).reason, REASONS.blocked);
    }
    assert.equal((await send({}, 'http://hooks.example.com/x')).reason, REASONS.invalid);
    assert.equal((await send({}, 'https://93.184.216.34/x')).reason, REASONS.invalid);
    assert.equal(seen.length, 0);
  });

  test('a redirect is a failure and is not followed', async () => {
    let hits = 0;
    answer = (req, res) => { hits += 1; res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); };
    assert.deepEqual(await send(), { ok: false, status: 302, reason: REASONS.redirect, gone: false });
    assert.equal(hits, 1);
  });

  test('410 says gone, other codes only show the number', async () => {
    answer = (req, res) => { res.statusCode = 410; res.end('secret'); };
    assert.deepEqual(await send(), { ok: false, status: 410, reason: REASONS.gone, gone: true });
    answer = (req, res) => { res.statusCode = 500; res.end('internal secret'); };
    assert.deepEqual(await send(), { ok: false, status: 500, reason: 'The address answered 500.', gone: false });
  });

  test('an endless answer body is cut and does not hold the send', async () => {
    let timer;
    answer = (req, res) => {
      const chunk = Buffer.alloc(8 * 1024);
      timer = setInterval(() => res.write(chunk), 1);
      res.on('close', () => clearInterval(timer));
    };
    assert.equal((await send({ timeoutMs: 5000 })).ok, true);
    clearInterval(timer);
  });

  test('no answer in time, no connection and no DNS each have their own reason', async () => {
    answer = () => {};
    assert.equal((await send({ timeoutMs: 100 })).reason, REASONS.timeout);
    const refuse = (o, cb) => http.request({ host: '127.0.0.1', port: 1, method: 'POST', agent: false }, cb);
    assert.equal((await send({ request: refuse })).reason, REASONS.network);
    assert.equal((await send({ resolver: async () => { throw new Error('ENOTFOUND'); } })).reason, REASONS.dns);
    const badCert = () => { throw Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' }); };
    assert.equal((await send({ request: badCert })).reason, REASONS.tls);
  });

  test('every reason fits its column', () => {
    for (const reason of Object.values(REASONS)) assert.ok(reason.length <= 60, reason);
  });
});
