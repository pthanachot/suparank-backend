'use strict';
/**
 * QA Retest 3, LOW items (backend), through the real handlers and a real
 * Mongo (helpers/db): the report's "Pipedrive AI Visibility" monitor
 * (pipedrive.com, ChatGPT + Perplexity).
 *  - T10: Scan History's "N changes" (trend changeCount) equals the list the
 *    entry opens (scan-details?scanId=) for the newest point after a
 *    single-prompt refresh ("17 changes" vs "16 changes detected"), and for
 *    an older point whose previous answer text the dashboard does not load
 *    (VERIFY-1 #5). The newest count equals the dashboard list.
 *  - T7: a single-prompt refresh is a history point only for its prompt.
 *  - L9: a well-formed unknown monitor id is 404 "Monitor not found".
 *  - L13: no "get mentioned" advice for "best Pipedrive alternatives".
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
const controller = require('../../src/controllers/aiTrackerController');

let wsCounter = 874000;

function makeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}
async function call(handler, req) {
  const res = makeRes();
  await handler(req, res);
  return res;
}

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], citationCount: 0, brandRanking: [], ...over });

const crmChat = 'For most sales teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline. **Salesforce** fits large teams.';
const crmChatZapier = 'For most sales teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline, and it integrates with Zapier for automations. **Salesforce** fits large teams.';
const crmPpxOld = 'For sales teams, **Pipedrive** is the strongest pick. **HubSpot** offers a free CRM. **Salesforce** suits large enterprises. **Zoho CRM** is affordable. **Close** is built for calling. **Attio** is flexible. **Copper** works inside Google Workspace.';
const crmPpxNew = '**HubSpot** leads for sales teams. **Pipedrive** is the best pipeline tool. **Salesforce** suits large enterprises. **Zoho** is affordable. **Close** is built for calling. **Attio** is flexible. **Copper** works inside Google Workspace.';
const altChat = 'The best Pipedrive alternatives are **HubSpot**, **Zoho** and **Freshsales**.';
const altPpx = 'Top alternatives to Pipedrive include **Salesforce**, **HubSpot** and **Close**.';

async function seed() {
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
    organizationId: new mongoose.Types.ObjectId(), name: `Retest3 low ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'pipedrive.com', name: `Pipedrive AI Visibility ${wsCounter}`,
    defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready',
  });
  const now = Date.now();
  const mk = (prompt) => AiTrackerPrompt.create({ trackerId: tracker._id, prompt, lastScannedAt: new Date(now - 60 * 60 * 1000) });
  const pCrm = await mk('best CRM software for sales teams');
  const pAlt = await mk('best Pipedrive alternatives');
  const comp = (name, mentions, isOwn = false) => ({ competitorId: new mongoose.Types.ObjectId(), name, isOwn, mentions, citations: 0, visibility: 50 });

  // 5 Dec: analyzer order. Its ChatGPT list still holds Zapier, which its
  // text names only as an integration (stored before the T3 filter).
  const old2 = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'cron',
    startedAt: new Date(now - 49 * 3600e3), completedAt: new Date(now - 48 * 3600e3),
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 4, aiResponse: crmChatZapier, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce', 'Zapier') }),
        plat('perplexity', { mentioned: true, position: 1, aiResponse: crmPpxOld, brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce', 'Zoho CRM', 'Close', 'Attio', 'Copper') }),
      ] },
      { promptId: pAlt._id, prompt: pAlt.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 1, aiResponse: altChat, brandRanking: brands('Pipedrive*', 'HubSpot', 'Zoho', 'Freshsales') }),
        plat('perplexity', { mentioned: true, position: 1, aiResponse: altPpx, brandRanking: brands('Pipedrive*', 'Salesforce', 'HubSpot', 'Close') }),
      ] },
    ],
    competitorResults: [comp('Pipedrive', 4, true), comp('HubSpot', 20)],
  });
  // 6 Dec 22:19: analyzer order.
  const old = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
    startedAt: new Date(now - 25 * 3600e3), completedAt: new Date(now - 24 * 3600e3),
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 4, aiResponse: crmChat, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
        plat('perplexity', { mentioned: true, position: 1, aiResponse: crmPpxOld, brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce', 'Zoho CRM', 'Close', 'Attio', 'Copper') }),
      ] },
      { promptId: pAlt._id, prompt: pAlt.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 1, aiResponse: altChat, brandRanking: brands('Pipedrive*', 'HubSpot', 'Zoho', 'Freshsales') }),
        plat('perplexity', { mentioned: true, position: 1, aiResponse: altPpx, brandRanking: brands('Pipedrive*', 'Salesforce', 'HubSpot', 'Close') }),
      ] },
    ],
    competitorResults: [comp('Pipedrive', 4, true), comp('HubSpot', 20)],
  });
  // 7 Dec 21:51: text order. Perplexity "best CRM…" drops to 2nd; Pipedrive
  // is only the subject of "best Pipedrive alternatives".
  const latest = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
    startedAt: new Date(now - 20 * 60e3), completedAt: new Date(now - 15 * 60e3),
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 4, rank: 2, rankTotal: 3, rankMethod: 'text-order', aiResponse: crmChat, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
        plat('perplexity', { mentioned: true, position: 3, rank: 2, rankTotal: 7, rankMethod: 'text-order', aiResponse: crmPpxNew, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce', 'Zoho', 'Close', 'Attio', 'Copper') }),
      ] },
      { promptId: pAlt._id, prompt: pAlt.prompt, platforms: [
        plat('chatgpt', { rankMethod: 'text-order', aiResponse: altChat, brandRanking: brands('HubSpot', 'Zoho', 'Freshsales') }),
        plat('perplexity', { rankMethod: 'text-order', aiResponse: altPpx, brandRanking: brands('Salesforce', 'HubSpot', 'Close') }),
      ] },
    ],
    competitorResults: [comp('pipedrive', 3, true), comp('HubSpot', 20)],
  });
  // 21:57: single-prompt refresh of "best CRM…": Perplexity names Pipedrive
  // first again, so the current state has no rank drop.
  const refresh = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'single',
    startedAt: new Date(now - 10 * 60e3), completedAt: new Date(now - 9 * 60e3),
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 4, rank: 2, rankTotal: 3, rankMethod: 'text-order', ownSubjectOnly: false, aiResponse: crmChat, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
        plat('perplexity', { mentioned: true, position: 1, rank: 1, rankTotal: 7, rankMethod: 'text-order', ownSubjectOnly: false, aiResponse: crmPpxOld, brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce', 'Zoho', 'Close', 'Attio', 'Copper') }),
      ] },
    ],
    competitorResults: [],
  });
  await AiTracker.updateOne({ _id: tracker._id }, { $set: { lastScanAt: latest.completedAt } });
  return { ws, tracker, old2, old, latest, refresh, pCrm, pAlt };
}

before(async () => {
  await db.connect();
  await db.clear();
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

describe('T10: one count for a scan', () => {
  it('the newest point counts the dashboard list, and its Scan History entry opens the same list', async () => {
    const { ws, tracker, latest } = await seed();
    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(dash.statusCode, 200);
    const body = dash.body;
    const newest = body.trendData[body.trendData.length - 1];
    assert.equal(newest.scanId, latest._id.toString());
    // The refresh put Pipedrive back to 1st on Perplexity: no rank drop now.
    assert.ok(!body.changes.some((c) => /Rank dropped on Perplexity/.test(c.detail)));
    assert.equal(newest.changeCount, body.changes.length, '"N changes" = "N changes detected"');
    const details = await call(controller.getScanDetails, { workspace: ws, params: { monitorId: tracker._id.toString() }, query: { scanId: newest.scanId } });
    assert.equal(details.statusCode, 200);
    assert.deepEqual(details.body.changes.map((c) => c.detail), body.changes.map((c) => c.detail));
    // The refreshed prompt's items say so.
    assert.ok(details.body.changes.filter((c) => c.promptId === body.trackedPrompts.find((p) => p.prompt.startsWith('best CRM')).id).every((c) => c.fromRefresh === true));
  });

  it('an older point (previous answer text not loaded on the dashboard) counts what its entry lists', async () => {
    const { ws, tracker, old } = await seed();
    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const point = dash.body.trendData.find((p) => p.scanId === old._id.toString());
    assert.ok(point, 'the 6 Dec scan is a trend point');
    const details = await call(controller.getScanDetails, { workspace: ws, params: { monitorId: tracker._id.toString() }, query: { scanId: point.scanId } });
    assert.equal(details.statusCode, 200);
    assert.equal(details.body.changes.length, point.changeCount);
    for (const p of dash.body.trendData) {
      const d = await call(controller.getScanDetails, { workspace: ws, params: { monitorId: tracker._id.toString() }, query: { scanId: p.scanId } });
      assert.equal(d.body.changes.length, p.changeCount, `point ${p.date}`);
    }
  });
});

describe('T7: a single-prompt refresh is a history point only for its prompt', () => {
  it('"best Pipedrive alternatives" has no point at the "best CRM…" refresh', async () => {
    const { ws, tracker, refresh, pCrm, pAlt } = await seed();
    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const crm = dash.body.trackedPrompts.find((p) => p.id === pCrm._id.toString());
    const alt = dash.body.trackedPrompts.find((p) => p.id === pAlt._id.toString());
    const at = refresh.completedAt.toISOString();
    assert.ok(crm.trendDates.includes(at));
    assert.ok(!alt.trendDates.includes(at));
    assert.equal(alt.trendDates.length, 3);
    assert.equal(crm.trendDates.length, 4);
    for (const p of [crm, alt]) {
      for (const k of ['trendHistory', 'citationHistory', 'mentionRateHistory', 'positionHistory', 'sentimentHistory']) {
        assert.equal(p[k].length, p.trendDates.length, `${k} lines up with trendDates`);
      }
    }
  });
});

describe('L9: unknown monitor', () => {
  it('a well-formed id that is not a monitor of this workspace is 404 "Monitor not found"', async () => {
    const { ws } = await seed();
    const res = await call(controller.getMonitor, { workspace: ws, params: { monitorId: new mongoose.Types.ObjectId().toString() } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { error: 'Monitor not found' });
    const bad = await call(controller.getMonitor, { workspace: ws, params: { monitorId: 'not-an-id' } });
    assert.equal(bad.statusCode, 400);
  });
});

describe('L13: action items on the dashboard', () => {
  it('never tell Pipedrive to get into "best Pipedrive alternatives"', async () => {
    const { ws, tracker } = await seed();
    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const items = dash.body.actionItems;
    assert.ok(!items.some((i) => /alternatives/i.test(`${i.title} ${i.description}`) && i.type === 'content'));
    for (const i of items) {
      assert.ok(!/\+\d+% (visibility|citation rate|cross-platform)/.test(i.impact), `specific impact: ${i.impact}`);
      assert.ok(!/—/.test(`${i.title} ${i.description} ${i.impact}`), 'no em dash');
    }
  });
});

describe('Review round', () => {
  it('#5: the monitor card score is the latest FULL scan\'s recorded score (one point read per monitor)', async () => {
    const { ws, tracker, latest, old } = await seed();
    // UX audit (D1): a recorded score counts only at the current score version
    // (test report v3: read from the module; the literal 2 became an older
    // method when H1 moved SCORE_VERSION to 3).
    await AiTrackerScan.updateOne({ _id: latest._id }, { $set: { 'recorded.visibility': 61, 'recorded.scoreVersion': require('../../src/services/aiTrackerVisibility').SCORE_VERSION } });
    await AiTrackerScan.updateOne({ _id: old._id }, { $set: { 'recorded.visibility': 66 } });
    const res = await call(controller.listMonitors, { workspace: ws, params: {} });
    assert.equal(res.statusCode, 200);
    const card = res.body.monitors.find((m) => m.id === tracker._id.toString());
    // The 21:57 single refresh is newer but is no monitor scan.
    assert.equal(card.visibility, 61);
  });

  it('#5: a full scan from before scores were recorded falls back to its own answers', async () => {
    const { ws, tracker } = await seed();
    const res = await call(controller.listMonitors, { workspace: ws, params: {} });
    const card = res.body.monitors.find((m) => m.id === tracker._id.toString());
    assert.ok(Number.isFinite(card.visibility));
  });

  it('#2: a scheduled scan records its score without building the change list', async () => {
    const { tracker, latest } = await seed();
    const t = await AiTracker.findById(tracker._id).lean();
    const cron = await controller.__test.recordFullScanMetrics(t, latest._id, { summary: false });
    assert.ok(cron && Number.isFinite(cron.recorded.visibility));
    assert.equal(cron.topChange, null);
    assert.equal(cron.previousVisibility, null);
    const stored = await AiTrackerScan.findById(latest._id).select('recorded').lean();
    assert.equal(stored.recorded.visibility, cron.recorded.visibility);
    // A user-started scan gets the same score plus the summary.
    const manual = await controller.__test.recordFullScanMetrics(t, latest._id);
    assert.equal(manual.recorded.visibility, cron.recorded.visibility);
    assert.ok(Number.isFinite(manual.previousVisibility));
  });

  it('#2/#10: scan-details by date (no trend point path) still lists the scan\'s own changes', async () => {
    const { ws, tracker, latest } = await seed();
    const res = await call(controller.getScanDetails, { workspace: ws, params: { monitorId: tracker._id.toString() }, query: { date: latest.completedAt.toISOString() } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.scanId, latest._id.toString());
    // The raw 21:51 scan against 22:19: the Perplexity rank drop is its own change.
    assert.ok(res.body.changes.some((c) => /Rank dropped on Perplexity/.test(c.detail)));
    assert.ok(res.body.changes.every((c) => !/Zapier|Gmail/.test(c.detail)));
    assert.equal(Object.keys(res.body.promptPlatforms).length, 2);
  });
});
