/**
 * The free public tools: their switches, GET /status, and what is left of the
 * routes now that none of them calls a paid service (2026-12-26).
 *  - PUBLIC_TOOLS_ENABLED and PUBLIC_TOOL_FETCH, default ON, read per request;
 *  - /status answers { ok, fetch, tools: {} }: `tools` stays for a frontend
 *    build that still looks for the paid tools;
 *  - the five paid endpoints are gone;
 *  - consumeRateLimit, which the contact form and the newsletter signup use
 *    for their own daily limit.
 * The page checks themselves are in publicFetchRoutes.test.js.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const svc = require('../src/services/publicToolsService');
const guard = require('../src/middleware/publicFetchGuard');
const router = require('../src/routes/publicToolsRoutes');
const PublicToolUsage = require('../src/models/PublicToolUsage');

const ENV = ['NODE_ENV', 'PUBLIC_TOOLS_ENABLED', 'PUBLIC_TOOL_FETCH', 'PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY', 'TURNSTILE_SECRET_KEY'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const restoreEnv = () => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
const REMOVED = {
  '/visibility-check': { engine: 'claude', brand: 'Acme', prompts: ['best tools for acme users'] },
  '/content-brief': { keyword: 'build backlinks' },
  '/share-of-voice': { brand: 'Acme', competitors: ['Globex'], prompt: 'best tools for teams' },
  '/related-terms': { keyword: 'cold brew' },
  '/query-fan-out': { query: 'best crm' },
};
let server;
let base;

before(async () => {
  await connect();
  const app = express();
  app.use('/api/public/tools', router.readBody);
  app.use('/api/public/tools', router);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/public/tools`;
}, { timeout: 120000 });
after(async () => {
  restoreEnv();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await disconnect();
});
beforeEach(async () => { restoreEnv(); for (const k of ENV.slice(1)) delete process.env[k]; await clear(); });

const get = async (path) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() }; };
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('switches (default ON)', () => {
  it('envSwitch: unset or junk = default, off/false/0/no = off, on/true/1/yes = on', () => {
    assert.equal(svc.envSwitch('X', true, {}), true);
    assert.equal(svc.envSwitch('X', false, {}), false);
    for (const v of ['off', 'OFF', 'false', '0', 'no', ' off ']) assert.equal(svc.envSwitch('X', true, { X: v }), false, v);
    for (const v of ['on', 'true', '1', 'yes']) assert.equal(svc.envSwitch('X', false, { X: v }), true, v);
    assert.equal(svc.envSwitch('X', true, { X: 'maybe' }), true);
  });

  it('the master switch closes everything, PUBLIC_TOOL_FETCH only the page checks', () => {
    assert.deepEqual([svc.toolsEnabled({}), svc.fetchAvailable({})], [true, true]);
    assert.deepEqual([svc.toolsEnabled({ PUBLIC_TOOLS_ENABLED: 'false' }), svc.fetchAvailable({ PUBLIC_TOOLS_ENABLED: 'false' })], [false, false]);
    assert.deepEqual([svc.toolsEnabled({ PUBLIC_TOOL_FETCH: 'off' }), svc.fetchAvailable({ PUBLIC_TOOL_FETCH: 'off' })], [true, false]);
  });

  it('master switch off: every route answers 404 TOOL_PAUSED', async () => {
    assert.equal((await get('/status')).status, 200);
    process.env.PUBLIC_TOOLS_ENABLED = 'off';
    const status = await get('/status');
    assert.deepEqual([status.status, status.body.code, status.body.paused], [404, 'TOOL_PAUSED', true]);
    const pages = await post('/pages', { urls: ['http://site.test/'] });
    assert.deepEqual([pages.status, (await pages.json()).code], [404, 'TOOL_PAUSED']);
    assert.equal(await PublicToolUsage.countDocuments(), 0, 'nothing counted');
  });
});

describe('GET /status', () => {
  it('has exactly ok, fetch and an empty tools, in production without Turnstile too', async () => {
    const open = { ok: true, fetch: { available: true, paused: false }, tools: {} };
    assert.deepEqual((await get('/status')).body, open);
    process.env.NODE_ENV = 'production';
    assert.deepEqual((await get('/status')).body, open);
  });

  it('switched off is paused; a used-up day is unavailable but not paused', async () => {
    process.env.PUBLIC_TOOL_FETCH = 'off';
    assert.deepEqual((await get('/status')).body, { ok: true, fetch: { available: false, paused: true }, tools: {} });
    delete process.env.PUBLIC_TOOL_FETCH;
    process.env.PUBLIC_FETCH_GLOBAL_UNITS_PER_DAY = '4';
    await svc.consumeFetchUnits('198.51.100.7', 4);
    assert.deepEqual((await get('/status')).body, { ok: true, fetch: { available: false, paused: false }, tools: {} });
  });
});

describe('the paid endpoints', () => {
  it('are gone: 404, and nothing is counted', async () => {
    for (const [path, body] of Object.entries(REMOVED)) assert.equal((await post(path, body)).status, 404, path);
    assert.equal(await PublicToolUsage.countDocuments(), 0);
  });

  it('only the status and the four page checks are left, each check behind its guard', () => {
    const routes = router.stack.filter((l) => l.route).map(({ route }) => [Object.keys(route.methods)[0], route.path, route.stack.length, route.stack.some((l) => l.handle.name === 'fetchGuard')]);
    assert.deepEqual(routes, [['get', '/status', 1, false], ['post', '/pages', 2, true], ['post', '/status', 2, true], ['post', '/site', 2, true], ['post', '/sitemap', 2, true]]);
  });

  it('the paused and used-up answers carry no em dash (rendered copy)', () => {
    assert.equal(guard.PAUSED_BODY.code, 'TOOL_PAUSED');
    assert.equal(guard.CAPACITY_BODY.degraded, true);
    assert.doesNotMatch(JSON.stringify([guard.PAUSED_BODY, guard.CAPACITY_BODY]), /\u2014/);
  });
});

describe('consumeRateLimit (contact form and newsletter signup)', () => {
  it('counts per visitor, per id and per day, and says when the limit is reached', async () => {
    const take = (ip, id) => svc.consumeRateLimit(ip, id, 2);
    assert.deepEqual(await take('1.2.3.4', 'public-contact'), { allowed: true, remaining: 1 });
    assert.deepEqual(await take('1.2.3.4', 'public-contact'), { allowed: true, remaining: 0 });
    assert.deepEqual(await take('1.2.3.4', 'public-contact'), { allowed: false, remaining: 0 });
    assert.deepEqual(await take('1.2.3.4', 'newsletter'), { allowed: true, remaining: 1 });
    assert.deepEqual(await take('1.2.3.5', 'public-contact'), { allowed: true, remaining: 1 });
    const day = new Date().toISOString().slice(0, 10);
    const row = await PublicToolUsage.findOne({ key: svc.counterKey('1.2.3.4', 'public-contact', day) }).lean();
    assert.equal(row.count, 3);
    assert.ok(row.expiresAt > new Date(Date.now() + 47 * 3600 * 1000));
    const stored = JSON.stringify(await PublicToolUsage.find().lean());
    assert.doesNotMatch(stored, /1\.2\.3\.[45]/, 'the address of a visitor is not in the table');
    assert.notEqual(svc.counterKey('1.2.3.4', 'x', '2026-01-01').slice(0, 64), svc.counterKey('1.2.3.4', 'x', '2026-01-02').slice(0, 64), 'nobody can be followed from day to day');
  });

  it('two first requests at the same moment are both counted', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, () => svc.consumeRateLimit('1.2.3.4', 'public-contact', 5)));
    assert.equal(all.filter((r) => r.allowed).length, 5);
  });
});
