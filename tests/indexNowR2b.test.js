/**
 * IndexNow round 2 leftovers (backend side, R2b):
 *   - V-BING-BE-4 / FE-BING: the Bing fallback keeps bingService's BING_BAD_URLS
 *     (400, its own plain sentence) and BING_REVOKED (409, reconnect) instead
 *     of turning them into BING_UPSTREAM "Bing did not answer".
 *   - SEC-3 (IndexNow half): GET status only asks Bing for the URL quota when
 *     the caller can manage the site; read-only callers get dailyQuota null and
 *     spend nothing.
 *   - V-FE-6: the IndexNow submit route keeps the global 10mb JSON parser
 *     before the global 10mb one, and only that route.
 * Real service and models on in-memory MongoDB; Bing is faked through
 * indexNowService.__setTestDeps. No network.
 *
 *   node --test tests/indexNowR2b.test.js
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const express = require('express');
const mongoose = require('mongoose');

process.env.GSC_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
delete process.env.INDEXNOW_TEST_HOST_MAP;
delete process.env.INDEXNOW_TEST_ALLOW_LOOPBACK;

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Site = require('../src/models/Site');
const IndexNowConfig = require('../src/models/IndexNowConfig');
const IndexNowSubmission = require('../src/models/IndexNowSubmission');
const BingConnection = require('../src/models/BingConnection');
const BingSiteLink = require('../src/models/BingSiteLink');
const { encrypt } = require('../src/models/GscConnection');
const indexNow = require('../src/services/indexNowService');

const oid = () => new mongoose.Types.ObjectId();
const HOST = 'www.alpha.test';

const bingCalls = { submit: [], quota: 0 };
let submitError = null;
const fakeBing = {
  submitUrlBatch: async (orgId, siteUrl, urls) => {
    if (submitError) throw submitError;
    bingCalls.submit.push(urls);
    return {};
  },
  getUrlSubmissionQuota: async () => { bingCalls.quota += 1; return { dailyQuota: 100, monthlyQuota: 1000 }; },
};

before(async () => {
  await connect();
  await Promise.all([IndexNowSubmission.init(), IndexNowConfig.init()]);
}, { timeout: 120000 });
after(async () => { indexNow.__resetTestDeps(); await disconnect(); });
beforeEach(async () => {
  await clear();
  bingCalls.submit.length = 0;
  bingCalls.quota = 0;
  submitError = null;
  indexNow.__resetTestDeps();
  indexNow.__setTestDeps({ bingService: fakeBing, fetchImpl: async () => { throw new Error('no network in tests'); } });
});

async function seedBingSite({ setUp = true } = {}) {
  const site = await Site.create({ organizationId: oid(), workspaceId: oid(), url: `https://${HOST}/`, gscPropertyId: `https://${HOST}/` });
  if (setUp) {
    const key = crypto.randomBytes(16).toString('hex');
    await IndexNowConfig.create({
      siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId,
      host: HOST, key: encrypt(key), keyLocation: `https://${HOST}/${key}.txt`, verifiedAt: null,
      autoSubmit: { published: false, sitemap: false },
    });
  }
  await BingConnection.collection.insertOne({ organizationId: site.organizationId, apiKey: encrypt('bing-key-1234567890'), needsReconnect: false });
  await BingSiteLink.collection.insertOne({ siteId: site._id, organizationId: site.organizationId, workspaceId: site.workspaceId, bingSiteUrl: `https://${HOST}/` });
  return site;
}

function bingErr(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// ─── V-BING-BE-4 / FE-BING: Bing codes survive the fallback ────────────────

test('ERROR_STATUS and messages know BING_BAD_URLS (400) and BING_REVOKED (409)', () => {
  assert.equal(indexNow.ERROR_STATUS.BING_BAD_URLS, 400);
  assert.equal(indexNow.ERROR_STATUS.BING_REVOKED, 409);
  const bad = new indexNow.IndexNowError('BING_BAD_URLS');
  assert.equal(bad.status, 400);
  assert.match(bad.message, /Bing did not accept one or more of these URLs/);
  const revoked = new indexNow.IndexNowError('BING_REVOKED');
  assert.equal(revoked.status, 409);
  assert.match(revoked.message, /Connect Bing again/);
  for (const m of [bad.message, revoked.message]) assert.doesNotMatch(m, /[–—]/, 'no en or em dash');
});

test('Bing fallback: SubmitUrlBatch BING_BAD_URLS keeps its code, 400 and bingService\'s plain sentence', async () => {
  const site = await seedBingSite();
  submitError = bingErr('BING_BAD_URLS', 'Bing could not find one or more of these URLs on this site.', { reason: 'not_found' });
  await assert.rejects(
    indexNow.submitManual(site, [`https://${HOST}/a`]),
    (e) => e.code === 'BING_BAD_URLS' && e.status === 400
      && e.message === 'Bing could not find one or more of these URLs on this site.',
  );
  const rows = await IndexNowSubmission.find({ siteId: site._id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].channel, 'bing');
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].error, 'Bing could not find one or more of these URLs on this site.');
});

test('Bing fallback: a revoked Microsoft grant is BING_REVOKED 409 (reconnect), not BING_UPSTREAM', async () => {
  const site = await seedBingSite();
  submitError = bingErr('BING_REVOKED', 'Bing no longer accepts the Microsoft sign-in. Connect Bing again.', { reason: 'revoked' });
  await assert.rejects(
    indexNow.submitManual(site, [`https://${HOST}/b`]),
    (e) => e.code === 'BING_REVOKED' && e.status === 409 && /Connect Bing again/.test(e.message),
  );
});

test('Bing fallback: an unknown Bing code still becomes BING_UPSTREAM 502', async () => {
  const site = await seedBingSite();
  submitError = bingErr('BING_SOMETHING_NEW', 'raw text');
  await assert.rejects(
    indexNow.submitManual(site, [`https://${HOST}/c`]),
    (e) => e.code === 'BING_UPSTREAM' && e.status === 502 && e.message === 'Bing did not answer. Try again later.',
  );
});

// ─── SEC-3: read-only callers never spend the Bing quota call ──────────────

test('statusView: a read-only caller gets dailyQuota null and causes no GetUrlSubmissionQuota call', async () => {
  const site = await seedBingSite();
  const view = await indexNow.statusView(site, { canManage: false });
  assert.deepEqual(view.bingFallback, { available: true, dailyQuota: null });
  assert.equal(bingCalls.quota, 0);
  assert.equal(view.key, null);
});

test('statusView: a manager of an unverified site gets the Bing daily quota', async () => {
  const site = await seedBingSite();
  const view = await indexNow.statusView(site, { canManage: true });
  assert.deepEqual(view.bingFallback, { available: true, dailyQuota: 100 });
  assert.equal(bingCalls.quota, 1);
});

test('statusView: no config yet, read-only caller: still no quota call', async () => {
  const site = await seedBingSite({ setUp: false });
  const view = await indexNow.statusView(site);
  assert.equal(view.setUp, false);
  assert.deepEqual(view.bingFallback, { available: true, dailyQuota: null });
  assert.equal(bingCalls.quota, 0);
});

// ─── V-FE-6: the IndexNow submit route keeps the global 10mb parser ────────

/** The body-parsing block of src/index.js, run on a fresh app. */
function appWithIndexJsParsers() {
  const src = fs.readFileSync(require.resolve('../src/index.js'), 'utf8');
  const start = src.indexOf("app.use(['/api/auth', '/api/invites'], express.json(");
  const end = src.indexOf("app.use(require('./middleware/mongoSanitize'))");
  assert.ok(start > 0 && end > start, 'body parsing block found in index.js');
  const block = src.slice(start, end);
  const app = express();
  // eslint-disable-next-line no-new-func
  new Function('app', 'express', 'require', block)(app, express, createRequire(require.resolve('../src/index.js')));
  const echo = (req, res) => res.json({ count: Array.isArray(req.body && req.body.urls) ? req.body.urls.length : null });
  app.post('/api/workspace/:workspaceNumber/sites/:siteId/indexnow/submit', echo);
  app.post('/api/workspace/:workspaceNumber/sites/:siteId/indexnow/verify', echo);
  app.post('/api/other', echo);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.type === 'entity.too.large' ? 413 : 500).json({ type: err.type || null }));
  return { app, block };
}

function post(server, path, payload) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('index.js: the IndexNow submit route uses the global 10mb parser (the Next proxy caps a submit at 10 MB)', async () => {
  const { app, block } = appWithIndexJsParsers();
  // No route-specific raise: one request carries at most 10 MB, so 10,000
  // typical URLs fit and a list of very long URLs is split in the panel.
  assert.equal(block.indexOf("limit: '25mb'"), -1);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const typical = JSON.stringify({ urls: Array.from({ length: 10000 }, (_, i) => `https://${HOST}/blog/${i}/a-normal-article-slug-of-ordinary-length`) });
    assert.ok(typical.length < 1_000_000, '10,000 typical URLs are under 1 MB');
    let r = await post(server, `/api/workspace/12/sites/${oid()}/indexnow/submit`, typical);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.count, 10000);

    const over = JSON.stringify({ urls: ['x'.repeat(11 * 1024 * 1024)] });
    r = await post(server, `/api/workspace/12/sites/${oid()}/indexnow/submit`, over);
    assert.equal(r.status, 413, 'the submit route stops at 10mb like every other route');
  } finally {
    server.close();
  }
});
