/**
 * AI Search Clusters platform: route gates.
 *
 *  1. Source guard: parses src/routes/aiSearchClusterRoutes.js and pins every
 *     route's gates (rwr + rf('keywords') on all; rp('keywords','read') on the
 *     reads; requirePermission('keywords.search') + rc('clusteringRun') on the
 *     same POST line, behind the per-user limiter; keywords.deleteHistory on
 *     DELETE), the :runId id validation and the index.js mount.
 *  2. Real HTTP: the REAL router on an Express app over a socket (a copy of
 *     tests/keywords/helpers/httpWorld.js startServer, mounting this router),
 *     so every request passes authenticateToken -> rwr -> rf -> rp/policy ->
 *     limiter -> rc -> controller as in production. The stage modules are
 *     stubbed through runner.__test.setDeps (no vendor, no fetch).
 *
 * Run: node --test tests/aiSearchClusters/platform-routes.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const mongoose = require('mongoose');

process.env.CREDIT_RETRY_BACKOFF_MS = '0';

const db = require('../aiTracker/helpers/db');
const { seedHttpTenant, seedGrid, request } = require('../keywords/helpers/httpWorld');
const { seedTierConfigs } = require('../keywords/helpers/world');

const AiSearchClusterRun = require('../../src/models/AiSearchClusterRun');
const creditService = require('../../src/services/creditService');
const tierService = require('../../src/services/tierService');
const permissions = require('../../src/middleware/permissions');
const runner = require('../../src/services/aiSearchClusters/runner');
const validateIdParams = require('../../src/middleware/validateIdParams');

const SRC = path.join(__dirname, '../../src');
const ROUTE_FILE = path.join(SRC, 'routes/aiSearchClusterRoutes.js');

// ═══════════════════════════════════════════════════════════════════════════
// 1. Source guard
// ═══════════════════════════════════════════════════════════════════════════

const routeSource = fs.readFileSync(ROUTE_FILE, 'utf8');
const activeLines = routeSource.split('\n').filter((l) => !l.trim().startsWith('//'));
const ROUTE_RE = /^router\.(get|post|put|patch|delete)\(\s*'([^']+)'\s*,(.*)\);\s*$/;
const routes = activeLines
  .map((l) => l.trim().match(ROUTE_RE))
  .filter(Boolean)
  .map(([line, verb, routePath, gates]) => ({ line, verb, path: routePath, gates }));

describe('route source guard', () => {
  it('exactly the five SPEC D4 routes and the map read, each on ONE line', () => {
    assert.deepEqual(routes.map((r) => `${r.verb.toUpperCase()} ${r.path}`), [
      'GET /:workspaceNumber/search-clusters/meta',
      'GET /:workspaceNumber/search-clusters',
      'POST /:workspaceNumber/search-clusters',
      'GET /:workspaceNumber/search-clusters/:runId',
      'GET /:workspaceNumber/search-clusters/:runId/map',
      'DELETE /:workspaceNumber/search-clusters/:runId',
    ]);
    // No route definition spans lines (the CI parsers are line based).
    const opened = activeLines.filter((l) => /^router\.(get|post|put|patch|delete)\(/.test(l.trim()));
    assert.equal(opened.length, routes.length, 'every router.<verb>( line closes on the same line');
  });

  it('auth on every route, rwrKw = [rwr, rf(\'keywords\')], ids validated', () => {
    assert.match(routeSource, /^router\.use\(authenticateToken\);$/m);
    assert.match(routeSource, /^const rwrKw = \[rwr, rf\('keywords'\)\];$/m);
    assert.match(routeSource, /^require\('\.\.\/middleware\/validateIdParams'\)\(router\);$/m);
    assert.ok(validateIdParams.ID_PARAMS.includes('runId'), 'runId is an ObjectId param');
  });

  it('every route carries rwr + rf(\'keywords\') and its permission gate', () => {
    for (const r of routes) {
      assert.ok(r.gates.includes('...rwrKw'), `${r.verb} ${r.path}: rwr + rf('keywords')`);
      const handler = r.gates.trim().split(',').pop().trim();
      assert.match(handler, /^aiSearchClusterController\.\w+$/, `${r.verb} ${r.path}: handler last`);
      if (r.verb === 'get') {
        assert.ok(r.gates.includes("rp('keywords', 'read')"), `${r.path}: rp('keywords','read')`);
        assert.ok(!/\brc\(/.test(r.gates), `${r.path}: a read never spends`);
      }
    }
  });

  it('POST: limiter before rwr, then keywords.search and rc(\'clusteringRun\') on the same line', () => {
    const post = routes.find((r) => r.verb === 'post');
    assert.ok(post);
    const at = (s) => post.line.indexOf(s);
    assert.ok(at("requirePermission('keywords.search')") > 0, 'keywords.search gate');
    assert.ok(at("rc('clusteringRun'") > 0, "rc('clusteringRun') gate");
    assert.ok(at('createRunLimiter') > 0 && at('createRunLimiter') < at('...rwrKw'), 'limiter placed before rwr');
    assert.ok(at('...rwrKw') < at("requirePermission('keywords.search')"), 'workspace resolved before the policy gate');
    assert.ok(at("requirePermission('keywords.search')") < at("rc('clusteringRun'"), 'permission before the credit gate');
    assert.ok(at("rc('clusteringRun'") < at('aiSearchClusterController.createRun'), 'credit gate before the handler');
    // 10 per user per hour; refused requests do not count.
    assert.match(routeSource, /RUN_LIMIT_WINDOW_MS = 60 \* 60 \* 1000/);
    assert.match(routeSource, /max: 10,/);
    assert.match(routeSource, /skipFailedRequests: true/);
  });

  it('DELETE is keywords.deleteHistory (owner/admin); meta is declared before /:runId', () => {
    const del = routes.find((r) => r.verb === 'delete');
    assert.ok(del.line.includes("requirePermission('keywords.deleteHistory')"));
    const metaIdx = routes.findIndex((r) => r.path.endsWith('/meta'));
    const byIdIdx = routes.findIndex((r) => r.path.endsWith('/:runId'));
    assert.ok(metaIdx >= 0 && metaIdx < byIdIdx);
  });

  it('index.js mounts the router on /api/workspace next to keywordRoutes and wires the sweep', () => {
    const index = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
    assert.match(index, /const aiSearchClusterRoutes = require\('\.\/routes\/aiSearchClusterRoutes'\);/);
    assert.match(index, /app\.use\('\/api\/workspace', aiSearchClusterRoutes\);/);
    assert.ok(index.indexOf("app.use('/api/workspace', aiSearchClusterRoutes)") > index.indexOf("app.use('/api/workspace', keywordRoutes)"));
    // Boot sweep and a per-minute cron with a reentrancy flag.
    assert.equal((index.match(/sweepStaleAiSearchClusterRuns\(\)/g) || []).length, 2);
    assert.match(index, /let aiSearchClusterSweepRunning = false;/);
  });

  it('credit config: clusteringRun is live at 15 (+5 aiCheck) and gated by keywords.search', () => {
    const { CREDIT_COSTS } = require('../../src/config/creditCosts');
    const { CREDIT_ACTION_TO_PERMISSION } = require('../../src/config/creditActionPermissions');
    assert.equal(CREDIT_COSTS.clusteringRun.active, true);
    assert.equal(CREDIT_COSTS.clusteringRun.credits, 15);
    assert.equal(CREDIT_COSTS.clusteringRun.aiCheckCredits, 5);
    assert.equal(CREDIT_COSTS.clusteringRun.markupClass, 'platform_ai');
    assert.equal(CREDIT_ACTION_TO_PERMISSION.clusteringRun, 'keywords.search');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. Real HTTP
// ═══════════════════════════════════════════════════════════════════════════

/** Mount the REAL router exactly as src/index.js does (copy of httpWorld.startServer). */
function startServer() {
  const aiSearchClusterRoutes = require('../../src/routes/aiSearchClusterRoutes');
  const app = express();
  app.use(express.json());
  app.use('/api/workspace', aiSearchClusterRoutes);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function fixtureClusters(n = 4) {
  return Array.from({ length: n }, (_, i) => ({
    id: `c${i + 1}`,
    name: `Cluster ${i + 1}`,
    summary: 'A summary.',
    keyword: `keyword ${i + 1}`,
    intent: 'informational',
    stage: 'learn',
    isPillar: i === 0,
    prompts: [`prompt ${i + 1} one`, `prompt ${i + 1} two`, `prompt ${i + 1} three`],
    fanout: [{ query: `search ${i + 1}`, volume: null }],
    page: { format: 'guide', title: `Title ${i + 1}`, mustCover: ['a', 'b', 'c'] },
  }));
}

const stubs = {
  gather: {
    // One question: a run with no search data at all fails NO_SEARCH_DATA (kc/SPEC-ux.md 1).
    gatherInputs: async () => ({ keywords: [], questions: ['what is project management software?'], tracked: [], inputs: { keywordSource: 'none', keywordsFetchedAt: null, googleKeywords: 0, questions: 1, trackedPrompts: 0 } }),
  },
  group: { groupClusters: async () => ({ clusters: fixtureClusters(), model: 'm', api: 'chat' }) },
  evidence: {
    aiCheckAvailable: () => false,
    marketFor: () => null,
    checkClusters: async () => { throw new Error('the check never runs in these tests'); },
  },
  demand: {
    enrichClusters: async ({ clusters }) => ({ clusters, measured: 0 }),
    applyEnrich: (clusters) => clusters,
  },
  // The real derive is pure (no I/O): the HTTP answers carry the real RunDetail.
};

const body = (extra = {}) => ({ topic: 'Project management software', countryCode: 'US', ...extra });

describe('real HTTP: role gates, tenancy, limiter', () => {
  let server;

  before(async () => {
    await db.connect();
    await db.clear();
    await AiSearchClusterRun.syncIndexes();
    await seedTierConfigs();
    await seedGrid();
    runner.__test.setDeps(stubs);
    server = await startServer();
  }, { timeout: 300_000 });

  after(async () => {
    await runner.__test.whenIdle();
    runner.__test.resetDeps();
    if (server) await new Promise((r) => server.close(r));
    await db.disconnect();
  });

  beforeEach(() => {
    permissions.clearPermissionCache();
    tierService.clearTierCache();
  });

  async function tenant(tag, role, credits = 500) {
    const t = await seedHttpTenant(tag, { role });
    if (credits > 0) await creditService.grantGeneralCredits(String(t.orgId), credits, 'ai search clusters test');
    return t;
  }
  const base = (t) => `/api/workspace/${t.ws.workspaceNumber}/search-clusters`;

  it('no token: 401 on every route', async () => {
    const t = await tenant('Anon', 'owner');
    const id = String(new mongoose.Types.ObjectId());
    for (const [m, p] of [['GET', '/meta'], ['GET', ''], ['POST', ''], ['GET', `/${id}`], ['GET', `/${id}/map`], ['DELETE', `/${id}`]]) {
      const res = await request(server, m, `${base(t)}${p}`, { body: m === 'POST' ? body() : undefined });
      assert.equal(res.status, 401, `${m} ${p}`);
    }
  });

  for (const role of ['owner', 'admin', 'editor']) {
    it(`${role} can start a run (202) and read it`, { timeout: 60_000 }, async () => {
      const t = await tenant(`Run${role}`, role);
      const res = await request(server, 'POST', base(t), { token: t.token, body: body() });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      assert.match(res.body.run.id, /^[a-f0-9]{24}$/);
      assert.equal(res.body.run.status, 'queued');
      assert.equal(res.body.run.countryName, 'United States');
      assert.equal(res.body.run.runToken, undefined);
      assert.equal(res.body.run.creditTxId, undefined);
      await runner.__test.whenIdle();
      const got = await request(server, 'GET', `${base(t)}/${res.body.run.id}`, { token: t.token });
      assert.equal(got.status, 200);
      assert.equal(got.body.run.status, 'done');
      assert.equal(got.body.run.clusterCount, 4);
      assert.deepEqual(got.body.run.credits, { charged: 15, refunded: 0 });
      assert.equal(got.body.run.aiCheck, false);
      // The fixture pages carry no keywords: the 1 fetched question was left out.
      assert.deepEqual(got.body.run.inputs, {
        keywordSource: 'none', keywordsFetchedAt: null, googleKeywords: 0, questions: 1, trackedPrompts: 0, keywordsPlaced: 0, keywordsDropped: 1,
      });
    });
  }

  for (const role of ['viewer', 'client']) {
    it(`${role} cannot start a run (403) but can read meta, the list and a run`, { timeout: 60_000 }, async () => {
      const t = await tenant(`Read${role}`, role);
      const post = await request(server, 'POST', base(t), { token: t.token, body: body() });
      assert.equal(post.status, 403);
      assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: t.ws._id }), 0, 'nothing created');

      const run = await AiSearchClusterRun.create({ organizationId: t.orgId, workspaceId: t.ws._id, topic: 'Seeded', countryCode: 'US', countryName: 'United States', status: 'done', stage: 'done', active: false });
      const meta = await request(server, 'GET', `${base(t)}/meta`, { token: t.token });
      assert.equal(meta.status, 200);
      assert.equal(meta.body.creditCost, 15);
      assert.equal(meta.body.aiCheckCost, 5);
      assert.equal(meta.body.aiCheckAvailable, false);
      assert.equal(meta.body.trackedPrompts, 0);
      assert.deepEqual(meta.body.recentSearches, []);
      assert.equal(meta.body.engine, undefined, 'engine dropped from meta');
      assert.equal(meta.body.maxPrompts, 10);
      const list = await request(server, 'GET', base(t), { token: t.token });
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.runs.map((r) => r.id), [String(run._id)]);
      const one = await request(server, 'GET', `${base(t)}/${run._id}`, { token: t.token });
      assert.equal(one.status, 200);
      const del = await request(server, 'DELETE', `${base(t)}/${run._id}`, { token: t.token });
      assert.equal(del.status, 403, 'read-only roles cannot delete');
    });
  }

  it('delete: editor 403, admin 200 on a finished run, 409 RUN_ACTIVE on an active one', { timeout: 60_000 }, async () => {
    const editor = await tenant('DelEditor', 'editor');
    const done = await AiSearchClusterRun.create({ organizationId: editor.orgId, workspaceId: editor.ws._id, topic: 'Old', countryCode: 'US', countryName: 'United States', status: 'done', stage: 'done', active: false });
    assert.equal((await request(server, 'DELETE', `${base(editor)}/${done._id}`, { token: editor.token })).status, 403);

    const admin = await tenant('DelAdmin', 'admin');
    const finished = await AiSearchClusterRun.create({ organizationId: admin.orgId, workspaceId: admin.ws._id, topic: 'Old', countryCode: 'US', countryName: 'United States', status: 'failed', stage: 'failed', active: false });
    const active = await AiSearchClusterRun.create({ organizationId: admin.orgId, workspaceId: admin.ws._id, topic: 'Live', countryCode: 'US', countryName: 'United States', status: 'running', stage: 'evidence', active: true, heartbeatAt: new Date() });
    const ok = await request(server, 'DELETE', `${base(admin)}/${finished._id}`, { token: admin.token });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true });
    const busy = await request(server, 'DELETE', `${base(admin)}/${active._id}`, { token: admin.token });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, 'RUN_ACTIVE');
  });

  it('cross-tenant: another workspace\'s run id answers 404 (GET and DELETE), never its data', { timeout: 60_000 }, async () => {
    const a = await tenant('TenantA', 'owner');
    const b = await tenant('TenantB', 'owner');
    const runA = await AiSearchClusterRun.create({ organizationId: a.orgId, workspaceId: a.ws._id, topic: 'Secret plan of A', countryCode: 'US', countryName: 'United States', status: 'done', stage: 'done', active: false });

    const probe = await request(server, 'GET', `${base(b)}/${runA._id}`, { token: b.token });
    assert.equal(probe.status, 404);
    assert.ok(!probe.raw.includes('Secret plan of A'));
    const delProbe = await request(server, 'DELETE', `${base(b)}/${runA._id}`, { token: b.token });
    assert.equal(delProbe.status, 404);
    assert.equal(await AiSearchClusterRun.countDocuments({ _id: runA._id }), 1);
    const listB = await request(server, 'GET', base(b), { token: b.token });
    assert.deepEqual(listB.body.runs, []);

    // B naming A's workspace is refused before any read.
    const foreignWs = await request(server, 'GET', `${base(a)}/${runA._id}`, { token: b.token });
    assert.ok([403, 404].includes(foreignWs.status), `status ${foreignWs.status}`);
    assert.ok(!foreignWs.raw.includes('Secret plan of A'));
    const foreignPost = await request(server, 'POST', base(a), { token: b.token, body: body() });
    assert.ok([403, 404].includes(foreignPost.status));
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: a.ws._id }), 1, 'nothing created in A');
  });

  it('a malformed run id is a 400, not a 500', async () => {
    const t = await tenant('BadId', 'owner');
    const res = await request(server, 'GET', `${base(t)}/not-an-id`, { token: t.token });
    assert.equal(res.status, 400);
    assert.equal((await request(server, 'DELETE', `${base(t)}/zzz`, { token: t.token })).status, 400);
  });

  it('the rc gate answers 402 before the controller when the balance is short', { timeout: 60_000 }, async () => {
    const t = await tenant('Broke', 'owner', 10);
    const res = await request(server, 'POST', base(t), { token: t.token, body: body() });
    assert.equal(res.status, 402);
    assert.equal(res.body.code, 'INSUFFICIENT_CREDITS');
    assert.equal(res.body.required, 15);
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: t.ws._id }), 0);
  });

  it('the rc gate prices aiCheck: 18 credits pass a plain run but not one with the check (402, required 20)', { timeout: 60_000 }, async () => {
    const t = await tenant('CheckGate', 'owner', 18);
    const res = await request(server, 'POST', base(t), { token: t.token, body: body({ aiCheck: true }) });
    assert.equal(res.status, 402);
    assert.equal(res.body.required, 20);
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: t.ws._id }), 0);
  });

  it('aiCheck while the check is unavailable: 400 VALIDATION field aiCheck, nothing held', { timeout: 60_000 }, async () => {
    const t = await tenant('CheckOff', 'owner');
    const res = await request(server, 'POST', base(t), { token: t.token, body: body({ aiCheck: true }) });
    assert.equal(res.status, 400);
    assert.deepEqual([res.body.code, res.body.field], ['VALIDATION', 'aiCheck']);
    assert.equal(await AiSearchClusterRun.countDocuments({ workspaceId: t.ws._id }), 0);
  });

  it('validation errors answer 400 VALIDATION with the field over HTTP', async () => {
    const t = await tenant('Valid', 'owner');
    const res = await request(server, 'POST', base(t), { token: t.token, body: { topic: 'x', countryCode: 'US' } });
    assert.equal(res.status, 400);
    assert.deepEqual([res.body.code, res.body.field], ['VALIDATION', 'topic']);
  });

  it('limiter: 10 started runs per user per hour, refused requests do not count, then 429 with retryAfter', { timeout: 120_000 }, async () => {
    const t = await tenant('Limit', 'owner', 1000);
    // Refused requests first: they must not use the allowance.
    for (let i = 0; i < 3; i++) {
      assert.equal((await request(server, 'POST', base(t), { token: t.token, body: { topic: '', countryCode: 'US' } })).status, 400);
    }
    for (let i = 0; i < 10; i++) {
      const res = await request(server, 'POST', base(t), { token: t.token, body: body({ topic: `Topic number ${i}` }) });
      assert.equal(res.status, 202, `run ${i + 1}: ${JSON.stringify(res.body)}`);
      await runner.__test.whenIdle();
    }
    const limited = await request(server, 'POST', base(t), { token: t.token, body: body() });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error, 'rate_limited');
    assert.ok(Number(limited.body.retryAfter) > 0);
    // Reads are not limited by it.
    assert.equal((await request(server, 'GET', base(t), { token: t.token })).status, 200);
  });
});
