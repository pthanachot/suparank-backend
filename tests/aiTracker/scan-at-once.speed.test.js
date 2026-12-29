'use strict';
/**
 * Speed (Dec 2026): a scan a person started asks each engine a few prompts at
 * once (TRACKER_USER_SCAN_AT_ONCE, services/aiTrackerScanSlots). Pinned here:
 *  - a scheduled scan, a retry and the setting 1 keep one prompt at a time;
 *  - same answers, credits and refunds as one after another;
 *  - one limit per engine for all scans of the process, given back every time;
 *  - the progress: never backwards, no overlapping writes, right checks,
 *    prompts and time left while prompts finish out of order.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const db = require('./helpers/db');
const ledger = require('./helpers/ledger');
const perplexityFixture = require('./fixtures/perplexity-clean.json');
const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');

const ENV = ['CHATGPT_API_KEY', 'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_USER_SCAN_AT_ONCE', 'TRACKER_ANALYZER_MODE'];
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
for (const k of ENV) delete process.env[k];
process.env.CHATGPT_API_KEY = 'test-key';
process.env.PERPLEXITY_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';

const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const Subscription = require('../../src/models/Subscription');
const creditService = require('../../src/services/creditService');
const engine = require('../../src/services/aiTrackerScanEngine');
const slots = require('../../src/services/aiTrackerScanSlots');
const sp = require('../../src/services/aiTrackerScanProgress');
const controller = require('../../src/controllers/aiTrackerController');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOST = { 'api.openai.com': 'chatgpt', 'api.perplexity.ai': 'perplexity', 'openrouter.ai': 'kimi', 'api.anthropic.com': 'batch' };

/* The engines: one answer per question after `msOf(engine, question)`, with
 * how many each had open at the same time. */
const vendors = { msOf: () => 5, failOf: () => false, asked: [], open: {}, most: {}, batches: 0 };
const numberIn = (text) => Number((/question (\d+)/.exec(text) || [])[1]);
let realFetch;
async function fakeFetch(input, init = {}) {
  const name = HOST[new URL(typeof input === 'string' ? input : input.url).hostname];
  if (!name) throw new Error(`no such host in this test: ${input}`);
  const reply = (status, json) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => JSON.parse(JSON.stringify(json)), text: async () => JSON.stringify(json) });
  if (name === 'kimi') return reply(200, kimiFixture);
  if (name === 'batch') { // the batched analyzer: one call per prompt, an entry per answer
    vendors.batches += 1;
    const ids = [...JSON.parse(init.body).messages[0].content.matchAll(/<answer id="([^"]+)"/g)].map((m) => m[1]);
    const answers = ids.map((id) => ({ id, brands: [{ name: 'SupaRank', mentions: 1 }, { name: 'Ahrefs', mentions: 1 }, { name: 'Semrush', mentions: 1 }], sentiment: { label: 'positive', score: 70 } }));
    return reply(200, { content: [{ type: 'text', text: JSON.stringify({ answers }) }], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 9 } });
  }
  const q = numberIn(String(init.body));
  vendors.asked.push(`${name} ${q}`);
  vendors.open[name] = (vendors.open[name] || 0) + 1;
  vendors.most[name] = Math.max(vendors.most[name] || 0, vendors.open[name]);
  try { await sleep(vendors.msOf(name, q)); } finally { vendors.open[name] -= 1; }
  if (vendors.failOf(name, q)) return reply(400, { error: 'bad request' });
  const body = JSON.parse(JSON.stringify(name === 'chatgpt' ? chatgptFixture : perplexityFixture));
  if (name === 'perplexity') body.choices[0].message.content += ` Answer to question ${q}.`;
  return reply(200, body);
}
const freshVendors = (over = {}) => Object.assign(vendors, { msOf: () => 5, failOf: () => false, asked: [], open: {}, most: {}, batches: 0, ...over });

let quiet;
before(async () => {
  await db.connect();
  await db.clear();
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  quiet = [console.log, console.warn, console.error];
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
}, { timeout: 300_000 });
after(async () => {
  globalThis.fetch = realFetch;
  [console.log, console.warn, console.error] = quiet;
  for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  await db.disconnect();
});
beforeEach(() => { freshVendors(); delete process.env.TRACKER_USER_SCAN_AT_ONCE; delete process.env.TRACKER_ANALYZER_MODE; delete process.env.ANTHROPIC_API_KEY; });

const TWO = { domain: 'suparank.com', defaultModels: ['chatgpt', 'perplexity'] };
const promptsOf = (n, modelsOf = () => []) => Array.from({ length: n }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), prompt: `question ${i}`, models: modelsOf(i), active: true }));
const plain = (v) => JSON.parse(JSON.stringify(v));
/** Results without their times, engines in one order. */
const comparable = (results) => plain(results).map((r) => ({
  ...r, platforms: r.platforms.map(({ answeredAt, ...p }) => p).sort((a, b) => a.platformId.localeCompare(b.platformId)),
}));

describe('the setting', () => {
  it('2 by default, 1 to 4, anything unreadable is the default', () => {
    for (const [raw, n] of [[undefined, 2], ['', 2], ['1', 1], ['3', 3], ['0', 1], ['-4', 1], ['99', 4], ['2.9', 2], ['two', 2]]) {
      if (raw === undefined) delete process.env.TRACKER_USER_SCAN_AT_ONCE; else process.env.TRACKER_USER_SCAN_AT_ONCE = raw;
      assert.equal(slots.userScanAtOnce(), n, String(raw));
    }
  });
});

describe('runScan', () => {
  it('without `atOnce` (scheduled, retry): one prompt after another, and the rows are as before', async () => {
    const rows = [];
    await engine.runScan(TWO, promptsOf(5), [], async (_p, s) => { rows.push(plain(s)); });
    assert.deepEqual(vendors.most, { chatgpt: 1, perplexity: 1 });
    for (const name of ['chatgpt', 'perplexity']) assert.deepEqual(vendors.asked.filter((a) => a.startsWith(name)), [0, 1, 2, 3, 4].map((q) => `${name} ${q}`));
    assert.ok(rows.flat().every((s) => !('atOnce' in s)));
    assert.equal(rows[0][0].cells, 'qqqqq');
  });

  for (const mode of ['per_answer', 'batched']) {
    it(`two and three at once: the same results as one after another (${mode})`, async () => {
      if (mode === 'batched') Object.assign(process.env, { TRACKER_ANALYZER_MODE: 'batched', ANTHROPIC_API_KEY: 'test-key' });
      const prompts = promptsOf(7, (i) => (i === 2 ? ['perplexity'] : []));
      const plan = new Map([[String(prompts[4]._id), ['chatgpt']]]);
      const over = { msOf: (name, q) => ((q * 7 + name.length) % 5) * 6, failOf: (name, q) => name === 'perplexity' && q === 3 };
      freshVendors(over);
      const one = await engine.runScan(TWO, prompts, [], async () => {}, undefined, { plan });
      assert.equal(one.telemetry.analyzerMode, mode);
      assert.equal(vendors.batches, mode === 'batched' ? 7 : 0);
      assert.equal(one.telemetry.analyzerPerAnswer, 0);
      for (const atOnce of [2, 3]) {
        freshVendors(over);
        const many = await engine.runScan(TWO, prompts, [], async () => {}, undefined, { plan, atOnce });
        assert.deepEqual(comparable(many.results), comparable(one.results));
        assert.deepEqual(many.competitorResults, one.competitorResults);
        assert.deepEqual({ ...many.telemetry, durationMs: 0 }, { ...one.telemetry, durationMs: 0 });
        assert.equal(many.totalAnswerWords, one.totalAnswerWords);
        assert.deepEqual(vendors.most, { chatgpt: atOnce, perplexity: atOnce });
        // Every question once, started in run order.
        assert.deepEqual(vendors.asked.filter((a) => a.startsWith('chatgpt')), [0, 1, 3, 4, 5, 6].map((q) => `chatgpt ${q}`));
        assert.equal(slots.extrasInUse('chatgpt') + slots.extrasInUse('perplexity'), 0);
      }
    });
  }

  it('all scans together: one per scan and engine, and not more than the shared places on top', async () => {
    freshVendors({ msOf: () => 15 });
    const runs = Array.from({ length: 6 }, () => engine.runScan(TWO, promptsOf(6), [], async () => {}, undefined, { atOnce: 4 }));
    const out = await Promise.all(runs);
    assert.ok(out.every((r) => r.results.length === 6 && r.results.every((x) => x.platforms.length === 2)));
    for (const name of ['chatgpt', 'perplexity']) assert.equal(vendors.most[name], 6 + slots.EXTRA_PER_ENGINE);
    assert.equal(slots.extrasInUse('chatgpt') + slots.extrasInUse('perplexity'), 0);
  });

  it('a scan that found no free place takes one when it is given back', async () => {
    freshVendors({ msOf: () => 15 });
    for (let i = 0; i < slots.EXTRA_PER_ENGINE; i += 1) assert.equal(slots.takeExtra('perplexity'), true);
    assert.equal(slots.takeExtra('perplexity'), false);
    const run = engine.runScan({ ...TWO, defaultModels: ['perplexity'] }, promptsOf(6), [], async () => {}, undefined, { atOnce: 2 });
    await sleep(25);
    assert.equal(vendors.most.perplexity, 1);
    for (let i = 0; i < slots.EXTRA_PER_ENGINE; i += 1) slots.giveBackExtra('perplexity');
    await run;
    assert.equal(vendors.most.perplexity, 2);
    assert.equal(slots.extrasInUse('perplexity'), 0);
  });

  it('a progress write that fails ends the run as before, asks nothing more and gives the places back', async () => {
    freshVendors({ msOf: () => 10 });
    let n = 0;
    await assert.rejects(
      engine.runScan(TWO, promptsOf(20), [], async () => { n += 1; if (n >= 3) throw new Error('database away'); }, undefined, { atOnce: 2 }),
      /database away/,
    );
    await sleep(60);
    const asked = vendors.asked.length;
    assert.ok(asked < 20, `${asked} asked`);
    await sleep(60);
    assert.equal(vendors.asked.length, asked);
    assert.equal(slots.extrasInUse('chatgpt') + slots.extrasInUse('perplexity'), 0);
  });

  it('the progress: one write at a time, never backwards, right at every write', async () => {
    const prompts = promptsOf(8, (i) => (i === 5 ? ['chatgpt'] : []));
    const promptIds = prompts.map((p) => p._id);
    freshVendors({ msOf: (name, q) => (name === 'chatgpt' && q % 2 === 0 ? 40 : 8), failOf: (name, q) => name === 'perplexity' && q === 1 });
    let writing = 0;
    let last = { done: -1, prompts: -1, eta: Infinity };
    let etaAt = null;
    const writes = [];
    await engine.runScan(TWO, prompts, [], async (pct, statuses) => {
      writing += 1;
      assert.equal(writing, 1, 'no two writes at the same time');
      const s = plain(statuses);
      writes.push(s);
      await sleep(writes.length % 3 ? 1 : 12); // a slow write now and then
      const doc = { scanStatus: 'scanning', scanPromptIds: promptIds, platformStatuses: s };
      const p = sp.checksProgressOf(doc, Date.now());
      assert.equal(p.checksTotal, 15);
      assert.equal(p.checksDone, s.map((x) => x.cells.replace(/[qrs]/g, '').length).reduce((a, b) => a + b, 0));
      assert.equal(pct, Math.round((p.checksDone / 15) * 100));
      const promptsDone = AiTracker.promptsDoneOfStatuses(s, 8);
      const states = AiTracker.promptStatesOf(promptIds, s, 'scanning').map((x) => x.state);
      assert.equal(states.filter((x) => x === 'done').length, promptsDone);
      // The same as the website works out from the checks.
      for (const [i, id] of promptIds.entries()) {
        const own = p.cells.filter((c) => c.promptId === String(id) && c.state !== 'skipped').map((c) => c.state);
        const want = own.every((x) => x !== 'queued' && x !== 'running') ? 'done' : own.some((x) => x !== 'queued') ? 'scanning' : 'queued';
        assert.equal(states[i], want);
      }
      for (const x of s) {
        const running = x.cells.replace(/[^r]/g, '').length;
        if (x.status === 'scanning' && x.cells.includes('q')) assert.ok(running >= 1 && running <= x.atOnce, `${x.cells} with ${x.atOnce}`);
      }
      etaAt = sp.nextEtaAt(s, 8, Date.now(), etaAt);
      assert.ok(p.checksDone >= last.done && promptsDone >= last.prompts && etaAt <= last.eta);
      last = { done: p.checksDone, prompts: promptsDone, eta: etaAt };
      writing -= 1;
    }, undefined, { atOnce: 2 });
    assert.deepEqual(writes[0].map((s) => [s.cells, s.atOnce]), [['rrqqqqqq', 2], ['rrqqqsqq', 2]]);
    assert.ok(writes.some((s) => /r.*[dfn]/.test(s[0].cells)), 'a later prompt was finished before an earlier one');
    const end = writes[writes.length - 1];
    assert.ok(end.every((s) => s.status === 'completed' && !/[qr]/.test(s.cells) && s.runningSince === null));
    assert.deepEqual([last.done, last.prompts], [15, 8]);
  });
});

describe('the time a scan takes', () => {
  const now = Date.parse('2026-12-30T02:00:00Z');
  it('checks shared by the ones at once; without the number as before', () => {
    assert.equal(sp.estimateScanSeconds(['chatgpt'], 5), 5 * 75 + sp.TAIL_SECONDS);
    assert.equal(sp.estimateScanSeconds(['chatgpt'], 5, 2), 3 * 75 + sp.TAIL_SECONDS);
    assert.equal(sp.estimateScanSeconds(['chatgpt'], 1, 2), 75 + sp.TAIL_SECONDS);
    const row = { platformId: 'chatgpt', status: 'scanning', cells: 'rrqqq', busyMs: 0, runningSince: new Date(now - 20_000) };
    assert.equal(sp.secondsLeft([{ ...row, atOnce: 2 }], 5, now), 3 * 75 - 20 + sp.TAIL_SECONDS);
    assert.equal(sp.secondsLeft([row], 5, now), 5 * 75 - 20 + sp.TAIL_SECONDS);
  });
  it('a queued scan says it with its own number', () => {
    const doc = { scanStatus: 'pending', scanPromptIds: promptsOf(5).map((p) => p._id), platformStatuses: [], defaultModels: ['chatgpt'] };
    assert.equal(sp.checksProgressOf(doc, now).etaSeconds, 390);
    assert.equal(sp.checksProgressOf({ ...doc, scanAtOnce: 2 }, now).etaSeconds, 240);
    assert.equal(controller.__test.queuedScanProgress([1, 2]).scanAtOnce, 2);
  });
  it('the schema keeps both numbers (strict mode)', () => {
    const doc = new AiTracker({ workspaceId: new mongoose.Types.ObjectId(), domain: 'x.com', scanAtOnce: 2, platformStatuses: [{ platformId: 'claude', status: 'scanning', cells: 'rr', atOnce: 2 }] });
    assert.deepEqual([doc.scanAtOnce, doc.platformStatuses[0].atOnce], [2, 2]);
  });
});

let wsCounter = 876300;
async function world({ prompts = 5, over = {} } = {}) {
  const orgId = new mongoose.Types.ObjectId();
  await Subscription.create({ organizationId: orgId, planId: 'standard-monthly', status: 'active', stripeSubscriptionId: `sub_test_${orgId}` });
  const ws = await Workspace.create({ workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(), organizationId: orgId, name: `At once ${wsCounter}` });
  const tracker = await AiTracker.create({ workspaceId: ws._id, domain: 'suparank.com', name: `At once ${wsCounter}`, defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'pending' });
  for (let i = 0; i < prompts; i += 1) await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: `question ${i} of ${wsCounter}`, models: [], frequency: 'Weekly', active: true, ...over });
  await creditService.grantGeneralCredits(orgId.toString(), 500, 'at once seed');
  return { orgId: orgId.toString(), tracker };
}

describe('executeScan', () => {
  it('a scan a person started: two at once; the setting 1: one; a scheduled one: always one', { timeout: 60_000 }, async () => {
    const run = async (options, over) => {
      const { tracker } = await world({ over });
      freshVendors({ msOf: () => 12 });
      await controller.executeScan(tracker._id, null, options);
      const scan = await AiTrackerScan.findOne({ trackerId: tracker._id }).lean();
      assert.equal(scan.status, 'ready');
      assert.equal(scan.results.length, 5);
      assert.ok(scan.results.every((r) => r.platforms.length === 2 && r.platforms.every((p) => !p.error)));
      const end = await AiTracker.findById(tracker._id).lean();
      assert.deepEqual([end.scanStatus, end.scanProgress, end.currentScanId], ['ready', 100, null]);
      assert.ok(end.platformStatuses.every((s) => s.status === 'completed' && !('atOnce' in s)));
      return [vendors.most.chatgpt, vendors.most.perplexity];
    };
    const due = { lastScannedAt: new Date(Date.now() - 9 * 86400000) };
    for (const trigger of ['refresh_all', 'manual']) assert.deepEqual(await run({ force: true, bill: false, trigger }), [2, 2], trigger);
    assert.deepEqual(await run({ trigger: 'cron' }, due), [1, 1]);
    assert.deepEqual(await run({}, due), [1, 1], 'nobody named: treated as scheduled');
    process.env.TRACKER_USER_SCAN_AT_ONCE = '1';
    assert.deepEqual(await run({ force: true, bill: false, trigger: 'refresh_all' }), [1, 1]);
  });

  it('credits: the same charge and the same refund, whatever the setting', { timeout: 60_000 }, async () => {
    const settled = {};
    for (const setting of ['1', '2']) {
      process.env.TRACKER_USER_SCAN_AT_ONCE = setting;
      for (const [name, failOf, prompts] of [['all answered', () => false, 5], ['question 3 lost on both engines', (_n, q) => q === 3, 5], ['nothing answered', () => true, 2]]) {
        const { orgId, tracker } = await world({ prompts });
        freshVendors({ msOf: (n, q) => (q % 3) * 4, failOf });
        const before = await ledger.snapshot(orgId);
        await controller.executeScan(tracker._id, null, { force: true, bill: true, costAction: 'trackerRefreshAll', trigger: 'refresh_all' });
        const after = await ledger.snapshot(orgId);
        await ledger.assertNoPendingTx({ organizationId: orgId }, name);
        const doc = await AiTracker.findById(tracker._id).lean();
        (settled[name] ||= []).push(JSON.stringify([before.total - after.total, doc.scanStatus, doc.scanError]));
      }
    }
    for (const [name, list] of Object.entries(settled)) assert.equal(new Set(list).size, 1, `${name}: ${list.join(' ')}`);
    assert.equal(JSON.parse(settled['all answered'][0])[0], 75);
    assert.equal(JSON.parse(settled['question 3 lost on both engines'][0])[0], 60);
    assert.equal(JSON.parse(settled['nothing answered'][0])[0], 0);
  });
});
