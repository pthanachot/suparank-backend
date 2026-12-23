'use strict';
/**
 * AI Audits routes (aud/SPEC.md section 4).
 *
 *  1. Source guard: exactly the rows of the spec, each on one line, static
 *     paths before params, and the index.js mounts, parser, crons, shutdown.
 *  2. Every handler name the routers call exists in the two controllers.
 *  3. Real HTTP over the real routers and auth, with recording controllers:
 *     what the wiring itself promises (sign in, flag, ids, impersonation,
 *     limits, body size, no-store) before any handler runs.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const db = require('../aiTracker/helpers/db');
const { seedHttpTenant } = require('../keywords/helpers/httpWorld');
const FeatureFlag = require('../../src/models/FeatureFlag');
const flagService = require('../../src/services/flagService');
const permissions = require('../../src/middleware/permissions');

const SRC = path.join(__dirname, '../../src');
const ORG_FILE = path.join(SRC, 'routes/visibilityAuditRoutes.js');
const PUBLIC_FILE = path.join(SRC, 'routes/visibilityAuditPublicRoutes.js');
const ORG_CONTROLLER = path.join(SRC, 'controllers/visibilityAuditController.js');
const PUBLIC_CONTROLLER = path.join(SRC, 'controllers/visibilityAuditPublicController.js');

const ROUTE_RE = /^router\.(get|post|put|patch|delete)\(\s*(?:'([^']+)'|`\$\{BASE\}([^`]*)`)\s*,(.*)\bh\('(\w+)'\)\);$/;
function routesOf(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim());
  const opened = lines.filter((l) => /^router\.(get|post|put|patch|delete)\(/.test(l));
  const routes = opened.map((l) => l.match(ROUTE_RE)).filter(Boolean)
    .map(([, verb, plain, based, gates, handler]) => ({ key: `${verb.toUpperCase()} ${plain || based}`, gates, handler }));
  assert.equal(routes.length, opened.length, 'every route is on one line and ends in h(name)');
  return routes;
}

const ORG_ROUTES = [
  'GET /overview',
  'PUT /page',
  'POST /page/webhook/secret',
  'POST /page/webhook/test',
  'GET /page/webhook/deliveries',
  'POST /page/webhook/deliveries/:deliveryId/retry',
  'GET /leads',
  'GET /leads/export',
  'GET /leads/:leadId',
  'PUT /leads/:leadId',
  'DELETE /leads/:leadId',
  'POST /leads/:leadId/run',
  'GET /leads/:leadId/convert',
  'POST /leads/:leadId/convert',
  'POST /questions/preview',
  'POST /audits',
  'POST /audits/batch',
  'PUT /audits/:auditId/edits',
  'POST /audits/:auditId/link',
  'GET /audits/:auditId/pdf',
];
const PUBLIC_ROUTES = [
  'GET /stop/:token',
  'POST /stop/:token',
  'GET /pages/:slug',
  'POST /pages/:slug/challenge',
  'POST /pages/:slug/track',
  'POST /pages/:slug/start',
  'GET /runs/:token',
  'POST /runs/:token/value',
  'GET /reports/:token',
  'GET /reports/:token/meta',
  'GET /reports/:token/answers',
  'GET /reports/:token/pdf',
  'POST /reports/:token/event',
  'POST /reports/:token/remove',
];

describe('source guard', () => {
  test('the org routes are the rows of the spec, export before :leadId', () => {
    assert.deepEqual(routesOf(ORG_FILE).map((r) => r.key), ORG_ROUTES);
  });

  test('the public routes are the rows of the spec', () => {
    assert.deepEqual(routesOf(PUBLIC_FILE).map((r) => r.key), PUBLIC_ROUTES);
  });

  test('every org write is closed to support sessions, except correcting a lead and the free preview', () => {
    const open = routesOf(ORG_FILE).filter((r) => !r.gates.includes('denyImpersonation')).map((r) => r.key);
    assert.deepEqual(open.filter((k) => !k.startsWith('GET ')), ['PUT /leads/:leadId', 'POST /questions/preview']);
    assert.ok(!open.includes('GET /leads/export'));
  });

  test('index.js: small parser first, both mounts, crons, boot and shutdown', () => {
    const src = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
    const at = (needle) => {
      const i = src.indexOf(needle);
      assert.ok(i > 0, needle);
      return i;
    };
    assert.ok(at("app.use('/api/public/visibility-audits', express.json({ limit: '16kb' })") < at("app.use(express.json({ limit: '10mb' }))"));
    assert.ok(at("app.use('/api/org', require('./routes/visibilityAuditRoutes'))") < at("app.use('/api/org', orgRoutes)"));
    at("app.use('/api/public/visibility-audits', require('./routes/visibilityAuditPublicRoutes'))");
    at("cron.schedule('* * * * *', () => require('./services/visibilityAudit/jobs').minute())");
    at("cron.schedule('35 4 * * *', () => require('./services/visibilityAudit/jobs').daily()");
    assert.ok(at("require('./services/visibilityAudit/jobs').boot()") < at("sweepOrphanedPendingCredits({ logPrefix: '[startup]' })"));
    const cleanup = src.slice(at('const cleanup = async'));
    const release = cleanup.indexOf("require('./services/visibilityAudit/jobs').shutdown(");
    assert.ok(release > 0 && release < cleanup.indexOf('await auditsReleased;'));
    assert.ok(cleanup.indexOf('await auditsReleased;') < cleanup.indexOf('mongoose.connection.close()'));
  });
});

describe('the handlers exist', () => {
  for (const [name, routeFile, controller] of [
    ['visibilityAuditController', ORG_FILE, ORG_CONTROLLER],
    ['visibilityAuditPublicController', PUBLIC_FILE, PUBLIC_CONTROLLER],
  ]) {
    test(name, () => {
      const exported = require(controller);
      const missing = routesOf(routeFile).map((r) => r.handler).filter((h) => typeof exported[h] !== 'function');
      assert.deepEqual(missing, []);
    });
  }
});

describe('over HTTP', () => {
  let server;
  let calls;
  const real = {};
  const TOKEN = 'a'.repeat(64);
  const ID = 'b'.repeat(24);
  const PUBLIC = '/api/public/visibility-audits';

  /** A controller where every handler only records its call. */
  function recorder(file) {
    return new Proxy({}, {
      get: (_t, name) => (req, res) => {
        calls.push({ name: String(name), params: { ...req.params }, body: req.body });
        if (req.query.fail) return Promise.reject(Object.assign(new Error('boom'), { status: 503 }));
        return res.json({ ok: true, handler: String(name), file: path.basename(file) });
      },
    });
  }

  function call(method, url, { token, body, type = 'application/json', headers = {} } = {}) {
    const { port } = server.address();
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: url, method,
        headers: {
          ...headers,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload === null ? {} : { 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload) }),
        },
      }, (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, body: json });
        });
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async function setFlag(on) {
    await FeatureFlag.deleteMany({ key: 'visibilityAudit' });
    await FeatureFlag.create({ key: 'visibilityAudit', displayName: 'AI Audits', enabled: on, implemented: true });
    permissions.clearPermissionCache();
    flagService.clearFlagCache();
  }

  before(async () => {
    await db.connect();
    for (const file of [ORG_CONTROLLER, PUBLIC_CONTROLLER]) {
      real[file] = require.cache[file];
      require.cache[file] = { id: file, filename: file, loaded: true, exports: recorder(file), children: [], paths: [] };
    }
    const app = express();
    app.set('trust proxy', 1);
    app.use(PUBLIC, express.json({ limit: '16kb' }), express.urlencoded({ extended: false, limit: '16kb' }));
    app.use(express.json({ limit: '10mb' }));
    app.use('/api/org', require(ORG_FILE));
    app.use(PUBLIC, require(PUBLIC_FILE));
    app.use((req, res) => res.status(404).json({ message: 'Route not found' }));
    app.use((err, req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  }, { timeout: 180000 });

  after(async () => {
    for (const [file, mod] of Object.entries(real)) {
      if (mod) require.cache[file] = mod; else delete require.cache[file];
    }
    await new Promise((resolve) => { server.close(resolve); });
    await db.disconnect();
  });

  let tenant;
  let base;
  beforeEach(async () => {
    await db.clear();
    calls = [];
    await setFlag(true);
    tenant = await seedHttpTenant('AUDIT');
    base = `/api/org/organizations/${tenant.orgId}/visibility-audits`;
  });

  test('org: a request without a session never reaches a handler', async () => {
    assert.equal((await call('GET', `${base}/overview`)).status, 401);
    assert.equal((await call('POST', `${base}/audits`, { body: {} })).status, 401);
    assert.deepEqual(calls, []);
  });

  test('org: signed in, every route reaches its own handler with its ids', async () => {
    for (const r of routesOf(ORG_FILE)) {
      const [verb, url] = r.key.split(' ');
      const res = await call(verb, base + url.replace(/:\w+/g, ID), { token: tenant.token, ...(verb === 'GET' ? {} : { body: {} }) });
      assert.deepEqual([res.status, res.body.handler], [200, r.handler], r.key);
      assert.equal(calls.at(-1).params.orgId, String(tenant.orgId));
    }
  });

  test('org: a malformed id is a 400, the flag switched off is a 404', async () => {
    for (const url of ['/leads/nope', '/leads/123456789012', `/audits/${ID}x/pdf`]) {
      assert.equal((await call('GET', base + url, { token: tenant.token })).status, 400, url);
    }
    assert.equal((await call('POST', `${base}/page/webhook/deliveries/x/retry`, { token: tenant.token, body: {} })).status, 400);
    assert.equal((await call('GET', '/api/org/organizations/nope/visibility-audits/overview', { token: tenant.token })).status, 400);
    await setFlag(false);
    assert.equal((await call('GET', `${base}/overview`, { token: tenant.token })).status, 404);
    assert.deepEqual(calls, []);
  });

  test('org: the gates are on this path only', async () => {
    // Without a session: another /api/org path falls through to its own router.
    assert.equal((await call('GET', '/api/org/tier-info')).body.message, 'Route not found');
  });

  test('org: a support session looks but does not touch', async () => {
    const support = jwt.sign(
      { userId: String(tenant.userId), email: tenant.user.email, tokenVersion: 0, impersonatedBy: String(tenant.userId) },
      process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' },
    );
    const status = async (verb, url) => (await call(verb, base + url, { token: support, ...(verb === 'GET' ? {} : { body: {} }) })).status;
    assert.equal(await status('POST', '/audits'), 403);
    assert.equal(await status('POST', '/page/webhook/test'), 403);
    assert.equal(await status('GET', '/leads/export'), 403);
    assert.deepEqual(calls, []);
  });

  test('org: five webhook tests a minute, counted per person', async () => {
    const other = await seedHttpTenant('OTHER');
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await call('POST', `${base}/page/webhook/test`, { token: tenant.token, body: {} })).status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
    assert.equal((await call('POST', `${base}/page/webhook/test`, { token: other.token, body: {} })).status, 200);
  });

  test('a handler that rejects is an answer, not a hanging request', async () => {
    assert.equal((await call('GET', `${base}/overview?fail=1`, { token: tenant.token })).status, 503);
    assert.equal((await call('GET', `${PUBLIC}/pages/north?fail=1`)).status, 503);
  });

  test('public: every route reaches its own handler, never cached, never indexed', async () => {
    for (const r of routesOf(PUBLIC_FILE)) {
      const [verb, url] = r.key.split(' ');
      const res = await call(verb, PUBLIC + url.replace(':slug', 'north-agency').replace(':token', TOKEN), verb === 'GET' ? {} : { body: {} });
      assert.deepEqual([res.status, res.body.handler], [200, r.handler], r.key);
      assert.equal(res.headers['cache-control'], 'no-store', r.key);
      assert.match(res.headers['x-robots-tag'], /noindex/, r.key);
    }
  });

  test('public: the flag switched off is a neutral 404, the stop links still work', async () => {
    await setFlag(false);
    const off = await call('GET', `${PUBLIC}/pages/north`);
    assert.deepEqual([off.status, off.body.code], [404, 'PAGE_NOT_FOUND']);
    assert.ok(!/supa ?rank/i.test(JSON.stringify(off.body)));
    assert.equal((await call('GET', `${PUBLIC}/reports/${TOKEN}`)).status, 404);
    assert.equal((await call('POST', `${PUBLIC}/stop/${TOKEN}`, { body: 'List-Unsubscribe=One-Click', type: 'application/x-www-form-urlencoded' })).status, 200);
    assert.deepEqual(calls.map((c) => c.name), ['postStop']);
    assert.equal(calls[0].body['List-Unsubscribe'], 'One-Click');
  });

  test('public: a flag that cannot be read is a 503, never "not found"', async (t) => {
    flagService.clearFlagCache();
    t.mock.method(FeatureFlag, 'findOne', () => { throw new Error('db down'); });
    const res = await call('GET', `${PUBLIC}/pages/north`);
    assert.deepEqual([res.status, res.body.code, res.headers['retry-after']], [503, 'TRY_AGAIN', '10']);
    flagService.clearFlagCache();
  });

  test('public: a body over 16 KB is refused before the handler', async () => {
    const res = await call('POST', `${PUBLIC}/pages/north/start`, { body: { website: 'x'.repeat(17 * 1024) } });
    assert.equal(res.status, 413);
    assert.deepEqual(calls, []);
  });

  test('public: ten PDFs in ten minutes per address', async () => {
    const pdf = (ip) => call('GET', `${PUBLIC}/reports/${TOKEN}/pdf`, { headers: { 'X-Forwarded-For': ip } });
    let last;
    for (let i = 0; i < 11; i++) last = await pdf('198.51.100.7');
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers['retry-after']) > 0);
    assert.equal((await pdf('198.51.100.8')).status, 200);
  });
});
