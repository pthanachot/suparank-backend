'use strict';
/**
 * Speed (Dec 2026): the tracker reads less and waits less, and says the same.
 *  - the dashboard's scans: the recent ones are read once, not twice, and the
 *    list is still every ready scan of the window, newest first;
 *  - the dashboard answers without a second copy of each prompt's text, and
 *    a failed read of the tracked competitors still leaves only them out;
 *  - GET scan-details?view=baseline and view=changes are the full answer with
 *    parts left out, field by field; anything else is the full answer.
 * Through the real handlers and a real Mongo (helpers/db).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const db = require('./helpers/db');
const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiTrackerCompetitor = require('../../src/models/AiTrackerCompetitor');
const controller = require('../../src/controllers/aiTrackerController');

let wsCounter = 874900;
const DAY = 86400000;
const NOW = Date.now();
const at = (days) => new Date(NOW - days * DAY);

function makeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = JSON.parse(JSON.stringify(body)); return res; };
  return res;
}

/** One engine's stored answer; `*` marks the own brand. */
function plat(platformId, names, extra = {}) {
  const target = names.findIndex((n) => n.endsWith('*'));
  const plain = names.map((n) => n.replace('*', ''));
  return {
    platformId, error: false, rankMethod: 'text-order', source: 'app', provider: 'dataforseo',
    mentioned: target >= 0, position: target >= 0 ? target + 1 : null,
    rank: target >= 0 ? target + 1 : null, rankTotal: target >= 0 ? names.length : null,
    cited: names.length % 2 === 0, citationCount: 1, citedUrls: [`https://${plain[0].toLowerCase()}.com/a`],
    sentiment: 'positive', sentimentScore: 70,
    fanoutQueries: [`${platformId} sub query`], sources: [{ url: 'https://g2.com/x', domain: 'g2.com', title: 'Best', snippet: 'Text' }],
    aiResponse: plain.map((n) => `**${n}** is a CRM.`).join(' '),
    brandRanking: names.map((n, i) => ({ brandName: plain[i], isTargetBrand: n.endsWith('*'), mentionCount: 1 })),
    ...extra,
  };
}

let ws; let tracker; let prompts; const scans = [];

before(async () => {
  await db.connect();
  ws = await Workspace.create({ workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(), name: 'Speed reads' });
  tracker = await AiTracker.create({ workspaceId: ws._id, domain: 'pipedrive.com', name: 'Speed monitor', defaultModels: ['chatgpt', 'gemini', 'ai_overview'], scanStatus: 'ready', dismissedCompetitors: ['Zoho'] });
  const mk = (prompt, extra) => AiTrackerPrompt.create({ trackerId: tracker._id, prompt, models: [], frequency: 'Weekly', active: true, lastScannedAt: at(3), ...extra });
  prompts = [
    await mk('best crm for small teams'),
    await mk('pipedrive alternatives'),
    await mk('crm with a phone app', { lastScannedAt: at(40) }), // a slow one: the window reaches back to it
    await mk('crm for estate agents', { active: false }),
  ];
  // 16 full scans, single refreshes between them, one failed scan.
  const lists = [['HubSpot', 'Pipedrive*', 'Zoho CRM'], ['Pipedrive*', 'HubSpot'], ['Salesforce', 'hubspot', 'Close'], ['Close', 'Pipedrive*', 'Attio', 'HubSpot Sales Hub']];
  for (let i = 0; i < 16; i += 1) {
    const some = i % 5 === 0 ? prompts : prompts.slice(0, 2 + (i % 2));
    const results = some.map((p, k) => ({
      promptId: p._id, prompt: p.prompt,
      platforms: [
        plat('chatgpt', lists[(i + k) % 4], i % 6 === 5 ? { rankMethod: null, rank: null, rankTotal: null, ownSubjectOnly: null } : {}),
        i % 4 === 1 ? { platformId: 'gemini', error: true, mentioned: false, cited: false } : plat('gemini', lists[(i + k + 1) % 4], i % 7 === 3 ? { analysisDegraded: true, brandRanking: [], rank: null, rankTotal: null } : {}),
        k === 0 ? { platformId: 'ai_overview', error: false, noAnswer: true, mentioned: false, cited: false, rank: null } : plat('ai_overview', lists[(i + k + 2) % 4]),
      ],
    }));
    scans.push(await AiTrackerScan.create({ trackerId: tracker._id, status: 'ready', trigger: i % 3 ? 'cron' : 'refresh_all', startedAt: at(3 * i + 3), completedAt: at(3 * i + 3), results, competitorResults: [] }));
    if (i % 4 === 2) {
      scans.push(await AiTrackerScan.create({
        trackerId: tracker._id, status: 'ready', trigger: 'single', completedAt: at(3 * i + 2),
        results: [{ promptId: prompts[0]._id, prompt: prompts[0].prompt, platforms: [plat('chatgpt', lists[(i + 3) % 4])] }], competitorResults: [],
      }));
    }
  }
  await AiTrackerScan.create({ trackerId: tracker._id, status: 'failed', trigger: 'cron', completedAt: at(1), results: [], competitorResults: [] });
  await AiTrackerCompetitor.create({ trackerId: tracker._id, name: 'Copper', isOwn: false });
}, { timeout: 300_000 });

after(async () => { await db.disconnect(); });

const req = (query = {}) => ({
  workspace: ws, user: {}, query, body: {},
  params: { workspaceNumber: String(ws.workspaceNumber), monitorId: tracker._id.toString() },
});
async function call(handler, query) {
  const res = makeRes();
  await handler(req(query), res);
  return res;
}
/** Runs `fn` and gives every find on the scans it made: { filter, select }. */
async function findsOf(fn) {
  const seen = [];
  const real = AiTrackerScan.find;
  AiTrackerScan.find = function find(filter, ...rest) {
    seen.push(filter);
    return real.call(this, filter, ...rest);
  };
  try { return { out: await fn(), seen }; } finally { AiTrackerScan.find = real; }
}

describe('dashboard reads', () => {
  it('no scan is read twice, and the window is still complete', async () => {
    const { out, seen } = await findsOf(() => call(controller.getMonitor));
    assert.equal(out.statusCode, 200, JSON.stringify(out.body));
    const window = seen.filter((f) => f.completedAt && f.completedAt.$gte && !f.completedAt.$lt);
    assert.equal(window.length, 1);
    const recent = await AiTrackerScan.find({ trackerId: tracker._id, status: 'ready', trigger: { $ne: 'single' } }).sort({ completedAt: -1 }).limit(12).select('_id').lean();
    assert.deepEqual(window[0]._id.$nin.map(String), recent.map((s) => String(s._id)));
    // The slow prompt's answer is from the oldest reach of the window.
    const slow = out.body.trackedPrompts.find((p) => p.id === String(prompts[2]._id));
    assert.ok(slow.platforms.length > 0);
    assert.equal(out.body.trendData.length, 12);
  });

  it('each prompt has its text once: with its engine', async () => {
    const { body } = await call(controller.getMonitor);
    for (const p of body.trackedPrompts) assert.equal('aiResponse' in p, false);
    assert.ok(body.trackedPrompts[0].platforms.some((p) => p.aiResponse.includes('is a CRM')));
  });

  it('a failed read of the tracked competitors leaves only them out', async () => {
    const good = (await call(controller.getMonitor)).body;
    assert.ok(good.competitors.some((c) => c.name === 'Copper'));
    const real = AiTrackerCompetitor.find;
    AiTrackerCompetitor.find = () => { throw new Error('down'); };
    let res;
    try { res = await call(controller.getMonitor); } finally { AiTrackerCompetitor.find = real; }
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.competitors, good.competitors.filter((c) => c.name !== 'Copper'));
    assert.deepEqual(res.body.trackedPrompts, good.trackedPrompts);
  });

  it('a failed read of the prompts is still a 500', async () => {
    const real = AiTrackerPrompt.find;
    AiTrackerPrompt.find = () => { throw new Error('down'); };
    let res;
    try { res = await call(controller.getMonitor); } finally { AiTrackerPrompt.find = real; }
    assert.equal(res.statusCode, 500);
  });
});

const LEFT_OUT = ['aiResponse', 'fanoutQueries', 'sources', 'searchResultsCount', 'brandEntities', 'checkUrl', 'vendorModel'];

describe('scan-details short forms', () => {
  it('baseline: every field it has is the full answer\'s, for every scan and for a date', async () => {
    let compared = 0;
    const queries = [...scans.map((s) => ({ scanId: String(s._id) })), { date: at(20).toISOString() }, { date: at(47).toISOString() }, { date: at(0).toISOString() }];
    for (const q of queries) {
      const full = (await call(controller.getScanDetails, q)).body;
      const short = (await call(controller.getScanDetails, { ...q, view: 'baseline' })).body;
      const expected = { ...full, promptPlatforms: Object.fromEntries(Object.entries(full.promptPlatforms).map(([id, list]) => [id, list.map((p) => Object.fromEntries(Object.entries(p).filter(([k]) => !LEFT_OUT.includes(k))))])) };
      delete expected.changes;
      delete expected.competitorResults;
      assert.deepEqual(short, expected, JSON.stringify(q));
      compared += Object.values(short.promptPlatforms).flat().length;
      assert.ok(JSON.stringify(short).length < JSON.stringify(full).length);
    }
    assert.ok(compared > 60, `${compared} answers compared`);
  });

  it('baseline reads no dashboard scans', async () => {
    const { seen } = await findsOf(() => call(controller.getScanDetails, { scanId: String(scans[4]._id), view: 'baseline' }));
    assert.equal(seen.filter((f) => f.completedAt && f.completedAt.$gte).length, 1);
    assert.equal(seen.some((f) => f.trigger), false);
  });

  it('changes: the full answer\'s list and nothing else', async () => {
    let items = 0;
    for (const s of scans) {
      const full = (await call(controller.getScanDetails, { scanId: String(s._id) })).body;
      const short = (await call(controller.getScanDetails, { scanId: String(s._id), view: 'changes' })).body;
      assert.deepEqual(short, { scanDate: full.scanDate, scanId: full.scanId, changes: full.changes });
      items += short.changes.length;
    }
    assert.ok(items > 10, `${items} changes compared`);
  });

  it('any other view is the full answer; refusals stay', async () => {
    const q = { scanId: String(scans[2]._id) };
    assert.deepEqual((await call(controller.getScanDetails, { ...q, view: 'x' })).body, (await call(controller.getScanDetails, q)).body);
    for (const view of ['baseline', 'changes']) {
      assert.equal((await call(controller.getScanDetails, { view })).statusCode, 400);
      assert.equal((await call(controller.getScanDetails, { view, scanId: 'nope' })).statusCode, 400);
      assert.equal((await call(controller.getScanDetails, { view, date: 'nope' })).statusCode, 400);
      assert.equal((await call(controller.getScanDetails, { view, scanId: String(new mongoose.Types.ObjectId()) })).statusCode, 404);
    }
  });
});
