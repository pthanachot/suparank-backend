/**
 * Pricing launch S3: the free public tools switched on.
 *  - master and per-tool env kill switches, default ON (all tools have a page
 *    since the 2026-12 free tools release, Gemini included);
 *  - the paid-call endpoints need Turnstile (K8) and stay paused in
 *    production while it is not configured;
 *  - a global per-tool daily run cap;
 *  - a fee-aware daily budget (estimated per-request fees on search rows that
 *    carry no fee fields yet: LEDGER-FEES);
 *  - guard order: nothing is metered for a paused tool, a spent budget or a
 *    reached cap.
 * Route tests run the real router on an ephemeral local port with the
 * service stubbed; cached payloads stand in for the controllers, so no
 * vendor is ever called. Budget and cap tests use the in-memory Mongo.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');

const svc = require('../src/services/publicToolsService');
const guard = require('../src/middleware/publicToolsGuard');
const { requireTurnstile, isTurnstileConfigured } = require('../src/middleware/turnstile');

const ENV_KEYS = [
  'NODE_ENV', 'PUBLIC_TOOLS_ENABLED', 'TURNSTILE_SECRET_KEY', 'PUBLIC_TOOLS_MAX_RUNS_PER_DAY',
  'PUBLIC_TOOL_MAX_RUNS_SHARE_OF_VOICE', 'PUBLIC_TOOLS_DAILY_BUDGET_USD',
  ...Object.values(svc.TOOL_SWITCHES).map((t) => t.env),
];
const savedEnv = {};
function saveEnv() { for (const k of ENV_KEYS) savedEnv[k] = process.env[k]; }
function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

describe('switches (default ON)', () => {
  it('envSwitch: unset or junk = default, off/false/0/no = off, on/true/1/yes = on', () => {
    assert.equal(svc.envSwitch('X', true, {}), true);
    assert.equal(svc.envSwitch('X', false, {}), false);
    for (const v of ['off', 'OFF', 'false', '0', 'no', ' off ']) assert.equal(svc.envSwitch('X', true, { X: v }), false, v);
    for (const v of ['on', 'true', '1', 'yes']) assert.equal(svc.envSwitch('X', false, { X: v }), true, v);
    assert.equal(svc.envSwitch('X', true, { X: 'maybe' }), true);
    assert.equal(svc.toolsEnabled({}), true, 'master switch defaults on');
    assert.equal(svc.toolsEnabled({ PUBLIC_TOOLS_ENABLED: 'false' }), false);
  });

  it('every page tool defaults on, with one env switch each; an old slug follows its new page', () => {
    const pages = Object.entries(svc.TOOL_SWITCHES).filter(([, t]) => !t.oldSlug);
    assert.deepEqual(pages.map(([id]) => id).sort(), ['am-i-cited-by-chatgpt', 'claude-rank-tracker', 'gemini-visibility-tracker', 'lsi-keyword-generator', 'perplexity-visibility-tracker', 'query-fan-out-tool', 'seo-content-brief-generator', 'share-of-voice-calculator']);
    assert.ok(Object.values(svc.TOOL_SWITCHES).every((t) => t.defaultOn));
    assert.equal(new Set(pages.map(([, t]) => t.env)).size, pages.length, 'one env switch per tool');
    const old = Object.entries(svc.TOOL_SWITCHES).filter(([, t]) => t.oldSlug);
    assert.deepEqual(old.map(([id]) => id).sort(), ['ai-share-of-voice', 'claude-visibility-checker', 'content-brief-generator', 'gemini-visibility', 'perplexity-citation-checker']);
    for (const [id, t] of old) {
      const { oldSlug, ...same } = t; // eslint-disable-line no-unused-vars
      assert.ok(pages.some(([, p]) => JSON.stringify(p) === JSON.stringify(same)), id);
    }
  });

  it('toolForRequest maps an endpoint (and engine) to its page tool', () => {
    assert.equal(svc.toolForRequest('visibility-check', { engine: 'claude' }), 'claude-rank-tracker');
    assert.equal(svc.toolForRequest('visibility-check', { engine: 'chatgpt' }), 'am-i-cited-by-chatgpt');
    assert.equal(svc.toolForRequest('visibility-check', { engine: 'perplexity' }), 'perplexity-visibility-tracker');
    assert.equal(svc.toolForRequest('visibility-check', { engine: 'gemini' }), 'gemini-visibility-tracker');
    assert.equal(svc.toolForRequest('visibility-check', { engine: 'bing' }), null);
    assert.equal(svc.toolForRequest('visibility-check', null), null);
    assert.equal(svc.toolForRequest('content-brief', {}), 'seo-content-brief-generator');
    assert.equal(svc.toolForRequest('share-of-voice', {}), 'share-of-voice-calculator');
    assert.equal(svc.toolForRequest('related-terms', {}), 'lsi-keyword-generator');
    assert.equal(svc.toolForRequest('query-fan-out', {}), 'query-fan-out-tool');
  });

  it('toolAvailability: production without Turnstile pauses the paid-call tools; dev skips it', () => {
    const a = (id, env, turnstileConfigured) => svc.toolAvailability(id, { env, turnstileConfigured });
    assert.deepEqual(a('ai-share-of-voice', { NODE_ENV: 'production' }, false), { available: false, reason: 'turnstile' });
    assert.deepEqual(a('ai-share-of-voice', { NODE_ENV: 'production' }, true), { available: true, reason: null });
    assert.deepEqual(a('ai-share-of-voice', { NODE_ENV: 'development' }, false), { available: true, reason: null });
    assert.deepEqual(a('ai-share-of-voice', { NODE_ENV: 'production', PUBLIC_TOOL_SHARE_OF_VOICE: 'off' }, true), { available: false, reason: 'off' });
    assert.deepEqual(a('content-brief-generator', { PUBLIC_TOOLS_ENABLED: '0' }, true), { available: false, reason: 'off' });
    for (const id of ['gemini-visibility-tracker', 'gemini-visibility']) {
      assert.deepEqual(a(id, {}, true), { available: true, reason: null }, id);
      assert.deepEqual(a(id, { PUBLIC_TOOL_GEMINI_VISIBILITY: 'off' }, true), { available: false, reason: 'off' }, id);
    }
    assert.deepEqual(a('no-such-tool', {}, true), { available: false, reason: 'off' });
  });

  it('Turnstile (K8 surface): reads TURNSTILE_SECRET_KEY; unconfigured skips outside production', async () => {
    saveEnv();
    try {
      delete process.env.TURNSTILE_SECRET_KEY;
      assert.equal(isTurnstileConfigured(), false);
      let nexted = false;
      // The abuse lane's real gate is async (siteverify); outside production an
      // unconfigured 'tool' gate lets the request through.
      await requireTurnstile({ mode: 'tool' })({ headers: {}, body: {}, ip: '127.0.0.1' }, { status() { return this; }, json() { return this; } }, () => { nexted = true; });
      assert.equal(nexted, true);
      process.env.TURNSTILE_SECRET_KEY = '  ';
      assert.equal(isTurnstileConfigured(), false, 'blank is unset');
      process.env.TURNSTILE_SECRET_KEY = 'secret';
      assert.equal(isTurnstileConfigured(), true);
    } finally {
      restoreEnv();
    }
  });
});

describe('caps and fee-aware budget (pure)', () => {
  it('maxRunsPerDay: per-endpoint override, then the global env, then 300', () => {
    assert.equal(svc.maxRunsPerDay('share-of-voice', {}), svc.DEFAULT_MAX_RUNS_PER_DAY);
    assert.equal(svc.DEFAULT_MAX_RUNS_PER_DAY, 300);
    assert.equal(svc.maxRunsPerDay('share-of-voice', { PUBLIC_TOOLS_MAX_RUNS_PER_DAY: '50' }), 50);
    assert.equal(svc.maxRunsPerDay('share-of-voice', { PUBLIC_TOOLS_MAX_RUNS_PER_DAY: '50', PUBLIC_TOOL_MAX_RUNS_SHARE_OF_VOICE: '7' }), 7);
    assert.equal(svc.maxRunsPerDay('content-brief', { PUBLIC_TOOL_MAX_RUNS_SHARE_OF_VOICE: '7' }), 300);
    assert.equal(svc.maxRunsPerDay('share-of-voice', { PUBLIC_TOOLS_MAX_RUNS_PER_DAY: 'junk' }), 300);
    assert.equal(svc.maxRunsPerDay('share-of-voice', { PUBLIC_TOOLS_MAX_RUNS_PER_DAY: '0' }), 0, '0 closes the tool');
    assert.equal(svc.globalKey('share-of-voice', '2026-12-18'), 'global:share-of-voice:2026-12-18');
  });

  it('feeAwareTotal adds the estimated fee per unbooked search row only', () => {
    const F = svc.ESTIMATED_SEARCH_FEE_USD;
    const total = svc.feeAwareTotal([
      { engine: 'gemini', step: 'search', feeBooked: false, total: 0.003, rows: 2 },
      { engine: 'chatgpt', step: 'search', feeBooked: false, total: 0.01, rows: 1 },
      { engine: 'claude', step: 'search', feeBooked: true, total: 0.05, rows: 4 },
      { engine: 'kimi', step: 'analyze', feeBooked: false, total: 0.002, rows: 3 },
      { engine: undefined, step: undefined, feeBooked: false, total: 0.08, rows: 1 },
    ]);
    const expected = 0.003 + 2 * F.gemini + 0.01 + F.chatgpt + 0.05 + 0.002 + 0.08;
    assert.ok(Math.abs(total - expected) < 1e-9, `${total} vs ${expected}`);
    assert.equal(svc.feeAwareTotal([]), 0);
    // A Share of Voice run (4 engine searches) now reads at least the fees.
    const sov = svc.feeAwareTotal(['chatgpt', 'gemini', 'claude', 'perplexity'].map((engine) => ({ engine, step: 'search', feeBooked: false, total: 0, rows: 1 })));
    assert.ok(sov >= 0.06, `SoV fees ${sov}`);
  });

  it('the content brief estimate covers the measured ~$0.08 run (LEDGER-FEES)', () => {
    const c = require('../src/controllers/publicToolsController');
    assert.equal(c.BRIEF_COST_ESTIMATE_USD, 0.08);
    assert.ok(c.BRIEF_DISCOVER_COST_ESTIMATE_USD > 0 && c.BRIEF_DISCOVER_COST_ESTIMATE_USD < c.BRIEF_COST_ESTIMATE_USD);
  });
});

describe('budget + global cap against Mongo', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const AiCostLedger = require('../src/models/AiCostLedger');
  const PublicToolUsage = require('../src/models/PublicToolUsage');

  before(connect, { timeout: 120000 });
  after(disconnect);
  beforeEach(async () => { await clear(); svc._resetMemo(); saveEnv(); });
  afterEach(restoreEnv);

  it('budgetSpentTodayUsd estimates fees for pre-ledger rows and trusts rows that carry fee fields', async () => {
    const now = new Date();
    await AiCostLedger.collection.insertMany([
      // pre-ledger search rows: tokens only
      { action: 'public_tool', model: 'm', costUsd: 0.002, metadata: { engine: 'gemini', step: 'search' }, createdAt: now },
      { action: 'public_tool', model: 'm', costUsd: 0.001, metadata: { engine: 'perplexity', step: 'search' }, createdAt: now },
      // a row written after the ledger lane ships: fee already inside costUsd
      { action: 'public_tool', model: 'm', costUsd: 0.04, feeUsd: 0.035, metadata: { engine: 'gemini', step: 'search' }, createdAt: now },
      { action: 'public_tool', model: 'm', costUsd: 0.02, pricing: 'vendor_reported', metadata: { engine: 'perplexity', step: 'search' }, createdAt: now },
      // brief override row
      { action: 'public_tool', model: 'brief-lite-pipeline', costUsd: 0.08, metadata: { tool: 'content-brief' }, createdAt: now },
      // not public tools, or yesterday: ignored
      { action: 'tracker_scan', model: 'm', costUsd: 5, metadata: { engine: 'gemini', step: 'search' }, createdAt: now },
      { action: 'public_tool', model: 'm', costUsd: 5, metadata: { engine: 'gemini', step: 'search' }, createdAt: new Date(Date.now() - 2 * 86400000) },
    ]);
    const F = svc.ESTIMATED_SEARCH_FEE_USD;
    const expected = 0.002 + F.gemini + 0.001 + F.perplexity + 0.04 + 0.02 + 0.08;
    const spent = await svc.budgetSpentTodayUsd();
    assert.ok(Math.abs(spent - expected) < 1e-9, `${spent} vs ${expected}`);
  });

  it('budgetExhausted trips on fees the token-only sum would miss', async () => {
    process.env.PUBLIC_TOOLS_DAILY_BUDGET_USD = '0.1';
    const now = new Date();
    // 3 Gemini checks: tokens alone ~$0.003, with grounding fees ~$0.108.
    await AiCostLedger.collection.insertMany([1, 2, 3].map(() => ({ action: 'public_tool', model: 'm', costUsd: 0.001, metadata: { engine: 'gemini', step: 'search' }, createdAt: now })));
    assert.equal(await svc.budgetExhausted(), true);
  });

  it('global run cap: read-only check, atomic take, race gives the run back, refunds', async () => {
    process.env.PUBLIC_TOOLS_MAX_RUNS_PER_DAY = '2';
    assert.equal(await svc.globalCapReached('share-of-voice'), false);
    assert.equal(await svc.consumeGlobalRun('share-of-voice'), true);
    assert.equal(await svc.consumeGlobalRun('share-of-voice'), true);
    assert.equal(await svc.globalCapReached('share-of-voice'), true);
    assert.equal(await svc.consumeGlobalRun('share-of-voice'), false, 'over the cap');
    assert.equal(await svc.globalRunsToday('share-of-voice'), 2, 'the losing take was given back');
    assert.equal(await svc.globalCapReached('content-brief'), false, 'per endpoint');
    // A failed run gives the visitor's check back, never the global run: the
    // vendor may have billed it while the ledger booked nothing (review M2).
    await svc.consumeRateLimit('1.2.3.4', 'share-of-voice', 2);
    await svc.refundRateLimit('1.2.3.4', 'share-of-voice');
    assert.equal(await svc.globalRunsToday('share-of-voice'), 2, 'the global run stays taken');
    const ipRow = await PublicToolUsage.findOne({ key: new RegExp('^1\\.2\\.3\\.4:share-of-voice:') }).lean();
    assert.equal(ipRow.count, 0);
    assert.equal(await svc.globalCapReached('share-of-voice'), true, 'repeated failing runs still use up the cap');
  });
});

describe('routes: kill switches, Turnstile, status and guard order', () => {
  const router = require('../src/routes/publicToolsRoutes');
  const stubbed = ['fetchCapReached', 'getCached', 'budgetExhausted', 'globalCapReached', 'consumeRateLimit', 'consumeGlobalRun', 'refundRateLimit'];
  const realSvc = {};
  let server;
  let base;
  let calls;
  let state;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/public/tools', router);
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/public/tools`;
    for (const k of stubbed) realSvc[k] = svc[k];
  });
  after(async () => {
    for (const k of stubbed) svc[k] = realSvc[k];
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    saveEnv();
    process.env.NODE_ENV = 'test';
    delete process.env.PUBLIC_TOOLS_ENABLED;
    delete process.env.TURNSTILE_SECRET_KEY;
    for (const t of Object.values(svc.TOOL_SWITCHES)) delete process.env[t.env];
    calls = [];
    state = { cached: { engine: 'claude', results: [] }, budget: false, cap: false, ipAllowed: true, globalOk: true };
    svc.getCached = async (...a) => { calls.push(['getCached', ...a]); return state.cached; };
    svc.budgetExhausted = async () => { calls.push(['budgetExhausted']); return state.budget; };
    svc.globalCapReached = async (t) => { calls.push(['globalCapReached', t]); return state.cap; };
    svc.consumeRateLimit = async (ip, t) => { calls.push(['consumeRateLimit', t]); return { allowed: state.ipAllowed, remaining: 1 }; };
    svc.consumeGlobalRun = async (t) => { calls.push(['consumeGlobalRun', t]); return state.globalOk; };
    svc.fetchCapReached = async () => false;
    svc.refundRateLimit = async (ip, t, opts) => { calls.push(['refundRateLimit', t, opts]); };
  });
  afterEach(restoreEnv);

  const post = (p, body, headers = {}) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const VIS = { engine: 'claude', brand: 'Acme', prompts: ['best tools for acme users'] };
  const SOV = { brand: 'Acme', competitors: ['Globex'], prompt: 'best tools for teams' };
  const BRIEF = { keyword: 'build backlinks' };

  it('master switch: on by default, off = every route 404 TOOL_PAUSED', async () => {
    assert.equal((await fetch(`${base}/status`)).status, 200);
    calls = [];
    process.env.PUBLIC_TOOLS_ENABLED = 'off';
    for (const r of [await fetch(`${base}/status`), await post('/visibility-check', VIS)]) {
      assert.equal(r.status, 404);
      assert.equal((await r.json()).code, 'TOOL_PAUSED');
    }
    assert.equal(calls.length, 0, 'nothing metered');
  });

  it('status lists every page tool; production without Turnstile pauses the paid-call tools', async () => {
    let body = await (await fetch(`${base}/status`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.degraded, false);
    assert.deepEqual(Object.keys(body.tools).sort(), Object.keys(svc.TOOL_SWITCHES).sort(), 'new slugs, and the old ones for one release');
    for (const [id, t] of Object.entries(body.tools)) assert.deepEqual(t, { available: true, paused: false }, id);
    assert.deepEqual(body.fetch, { available: true, paused: false });
    assert.doesNotMatch(JSON.stringify(body), /usd|budget|TURNSTILE/i, 'no spend numbers or config names');

    process.env.NODE_ENV = 'production';
    body = await (await fetch(`${base}/status`)).json();
    for (const id of Object.keys(svc.TOOL_SWITCHES)) assert.deepEqual(body.tools[id], { available: false, paused: true }, id);
    assert.deepEqual(body.fetch, { available: true, paused: false }, 'the page checks need no Turnstile');
    for (const [p, b] of [['/visibility-check', VIS], ['/share-of-voice', SOV], ['/content-brief', BRIEF], ['/related-terms', BRIEF], ['/query-fan-out', { query: 'best crm' }]]) {
      const r = await post(p, b);
      assert.equal(r.status, 404, p);
      assert.equal((await r.json()).code, 'TOOL_PAUSED', p);
    }
    assert.equal(calls.filter((c) => c[0] !== 'budgetExhausted' && c[0] !== 'globalCapReached').length, 0, 'paused tools meter nothing');
  });

  it('status: a spent budget or a reached cap makes tools unavailable but not paused', async () => {
    state.cap = true;
    const body = await (await fetch(`${base}/status`)).json();
    assert.deepEqual(body.tools['ai-share-of-voice'], { available: false, paused: false });
    state.cap = false;
    state.budget = true;
    const b2 = await (await fetch(`${base}/status`)).json();
    assert.equal(b2.degraded, true);
    assert.deepEqual(b2.tools['content-brief-generator'], { available: false, paused: false });
  });

  it('a per-tool switch pauses only that tool (by engine on the visibility endpoint)', async () => {
    process.env.PUBLIC_TOOL_PERPLEXITY_CITATIONS = 'off';
    const off = await post('/visibility-check', { ...VIS, engine: 'perplexity' });
    assert.equal(off.status, 404);
    const on = await post('/visibility-check', VIS);
    assert.equal(on.status, 200);
    assert.equal((await on.json()).cached, true);
    const gem = await post('/visibility-check', { ...VIS, engine: 'gemini' });
    assert.equal(gem.status, 200, 'Gemini has its page now and is on by default');
  });

  it('an unknown engine still gets the guard\'s 400', async () => {
    const r = await post('/visibility-check', { ...VIS, engine: 'bing' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'invalid engine');
  });

  it('Turnstile runs before the guard: configured + no valid token = refused, nothing metered', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret';
    const r = await post('/share-of-voice', SOV);
    assert.equal(r.status, 403);
    assert.match((await r.json()).code, /^TURNSTILE/);
    assert.equal(calls.length, 0);
  });

  it('guard order: budget, then the global cap, then the visitor cap, then the global take', async () => {
    state.cached = null;
    state.budget = true;
    let r = await post('/share-of-voice', SOV);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).degraded, true);
    assert.ok(!calls.some((c) => c[0] === 'consumeRateLimit'), 'a spent budget burns no allowance');

    calls = []; state.budget = false; state.cap = true;
    r = await post('/share-of-voice', SOV);
    assert.equal(r.status, 503);
    assert.ok(!calls.some((c) => c[0] === 'consumeRateLimit'), 'a reached cap burns no allowance');
    assert.deepEqual(calls.find((c) => c[0] === 'globalCapReached'), ['globalCapReached', 'share-of-voice']);

    calls = []; state.cap = false; state.ipAllowed = false;
    r = await post('/share-of-voice', SOV);
    assert.equal(r.status, 429);
    assert.ok(!calls.some((c) => c[0] === 'consumeGlobalRun'), 'over the visitor cap takes no global run');

    calls = []; state.ipAllowed = true; state.globalOk = false;
    r = await post('/share-of-voice', SOV);
    assert.equal(r.status, 503);
    assert.deepEqual(calls.find((c) => c[0] === 'refundRateLimit'), ['refundRateLimit', 'share-of-voice', undefined], 'lost the race: the visitor gets the check back');
  });

  it('PAUSED and CAPACITY bodies carry no em dash (rendered copy)', () => {
    assert.doesNotMatch(JSON.stringify([guard.PAUSED_BODY, guard.CAPACITY_BODY]), /\u2014/);
  });
});
