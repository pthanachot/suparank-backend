/**
 * BE-BRD integration round (white-label production pass):
 *   - reportController public report: 503 + Retry-After when the resolver
 *     throws status 503 (BRD-11), else 500; 404 for dead links.
 *   - GET /api/public/reports/:token/meta (link previews, never counts an
 *     open): route wired, 200 / 404 / 503.
 *   - DOM-13: /api/tenant/brand and /api/tenant/resolve skip the general
 *     anonymous bucket and use their own per-IP limiter.
 *
 * Run: node --test tests/brdPublicReportAndTenantLimits.test.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const reportService = require('../src/services/reportService');
const reportController = require('../src/controllers/reportController');
const publicRoutes = require('../src/routes/publicRoutes');
const tenantRoutes = require('../src/routes/tenantRoutes');
const {
  skip,
  buildApiLimiter,
  buildTenantLookupLimiter,
  TENANT_LOOKUP_MAX,
} = require('../src/middleware/apiRateLimit');

function mockRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  return res;
}

const real = {
  resolve: reportService.resolvePublicReport,
  meta: reportService.resolvePublicReportMeta,
  consoleError: console.error,
};

beforeEach(() => {
  console.error = () => {};
});
afterEach(() => {
  reportService.resolvePublicReport = real.resolve;
  reportService.resolvePublicReportMeta = real.meta;
  console.error = real.consoleError;
});

function unavailable() {
  const err = new Error('This report is temporarily unavailable. Try again in a moment.');
  err.status = 503;
  err.code = 'BRAND_UNAVAILABLE';
  return err;
}

for (const [name, handler, stubKey] of [
  ['publicReport', 'publicReport', 'resolvePublicReport'],
  ['publicReportMeta', 'publicReportMeta', 'resolvePublicReportMeta'],
]) {
  describe(`reportController.${name}`, () => {
    const call = async () => {
      const res = mockRes();
      await reportController[handler]({ params: { token: 'a'.repeat(64) } }, res);
      return res;
    };

    it('answers 503 with Retry-After when the resolver throws status 503', async () => {
      reportService[stubKey] = async () => {
        throw unavailable();
      };
      const res = await call();
      assert.equal(res.statusCode, 503);
      assert.equal(res.headers['retry-after'], String(reportController.PUBLIC_REPORT_RETRY_AFTER_S));
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.body.code, 'BRAND_UNAVAILABLE');
      assert.equal(res.body.error, 'This report is temporarily unavailable. Try again in a moment.');
    });

    it('answers 500 (no Retry-After) for any other error', async () => {
      reportService[stubKey] = async () => {
        throw new Error('mongo down');
      };
      const res = await call();
      assert.equal(res.statusCode, 500);
      assert.equal(res.headers['retry-after'], undefined);
      assert.equal(res.body.error, 'Failed to load report');
    });

    it('answers 404 for an unknown, revoked or offboarded link', async () => {
      reportService[stubKey] = async () => null;
      const res = await call();
      assert.equal(res.statusCode, 404);
      assert.equal(res.body.error, 'This report link is invalid or has expired');
    });

    it('answers the resolved payload', async () => {
      reportService[stubKey] = async () => ({ title: 'Acme · June 2026 report', brand: null });
      const res = await call();
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.title, 'Acme · June 2026 report');
    });
  });
}

describe('publicRoutes', () => {
  const routes = publicRoutes.stack
    .filter((l) => l.route)
    .map((l) => `${Object.keys(l.route.methods).join(',')} ${l.route.path}`);

  it('wires GET /reports/:token/meta next to the full payload route', () => {
    assert.ok(routes.includes('get /reports/:token/meta'), routes.join('\n'));
    assert.ok(routes.includes('get /reports/:token'));
    const layer = publicRoutes.stack.find((l) => l.route && l.route.path === '/reports/:token/meta');
    assert.equal(layer.route.stack.at(-1).handle, reportController.publicReportMeta);
  });
});

describe('DOM-13: tenant brand and resolve limiter', () => {
  it('the general limiter skips /api/tenant/brand and /api/tenant/resolve only', () => {
    for (const url of ['/api/tenant/brand', '/api/tenant/brand?host=app.acme.com', '/api/tenant/resolve', '/api/tenant/Resolve/', '/api/tenant/resolve?host=x']) {
      assert.equal(skip({ originalUrl: url }), true, url);
    }
    for (const url of ['/api/tenant/checkout', '/api/tenant/checkout-context', '/api/tenant/brandx', '/api/tenant/brand/extra', '/api/auth/email-login?x=/api/tenant/brand']) {
      assert.equal(skip({ originalUrl: url }), false, url);
    }
  });

  it('tenantRoutes puts the lookup limiter in front of brand and resolve', () => {
    for (const path of ['/brand', '/resolve']) {
      const layer = tenantRoutes.stack.find((l) => l.route && l.route.path === path);
      assert.ok(layer, path);
      assert.equal(layer.route.stack.length, 2, `${path}: limiter + handler`);
    }
  });

  it('has a high ceiling', () => {
    assert.ok(TENANT_LOOKUP_MAX >= 600);
  });

  it('end to end: one client IP fills its own bucket; the general anonymous bucket is untouched', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use('/api/', buildApiLimiter(() => ({ rateLimit: { max: 2, ipMax: 1, windowMs: 60000 } })));
    const limiter = buildTenantLookupLimiter({ max: 3, windowMs: 60000 });
    app.get('/api/tenant/brand', limiter, (_req, res) => res.json({ ok: true }));
    app.get('/api/tenant/resolve', limiter, (_req, res) => res.json({ ok: true }));
    app.get('/api/ping', (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const hit = (path, ip) => fetch(`${base}${path}`, { headers: { 'x-forwarded-for': ip } });
    try {
      // Three lookups pass for one visitor, though the general ipMax is 1.
      assert.equal((await hit('/api/tenant/brand?host=a.example', '198.51.100.1')).status, 200);
      assert.equal((await hit('/api/tenant/resolve?host=b.example', '198.51.100.1')).status, 200);
      assert.equal((await hit('/api/tenant/brand?host=c.example', '198.51.100.1')).status, 200);
      const limited = await hit('/api/tenant/brand?host=d.example', '198.51.100.1');
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) > 0);
      assert.equal((await limited.json()).error, 'rate_limited');
      // Another visitor (forwarded client IP) is unaffected.
      assert.equal((await hit('/api/tenant/brand?host=a.example', '198.51.100.2')).status, 200);
      // The flood did not use up the general anonymous bucket.
      assert.equal((await hit('/api/ping', '198.51.100.1')).status, 200);
    } finally {
      server.close();
    }
  });
});
