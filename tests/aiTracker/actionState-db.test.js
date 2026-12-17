'use strict';
/**
 * UX audit H7 and H2 (D8, D28) through the real handlers and a real Mongo
 * (helpers/db): the dashboard's action item lists (all engines, per engine,
 * Done, Dismissed), POST …/action-items (done, dismissed, started, reopen),
 * its validation and tenancy, that it never moves AiTracker.updatedAt, and
 * the cascades on prompt and monitor delete. Plus POST /content storing
 * createdVia 'ai_tracker' and the brief (contentContext).
 * Run: node --test tests/aiTracker/actionState-db.test.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.CHATGPT_API_KEY = process.env.CHATGPT_API_KEY || 'test-key';
process.env.PERPLEXITY_API_KEY = process.env.PERPLEXITY_API_KEY || 'test-key';
const db = require('./helpers/db');
const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiTrackerActionState = require('../../src/models/AiTrackerActionState');
const Content = require('../../src/models/Content');
const controller = require('../../src/controllers/aiTrackerController');

let wsCounter = 886000;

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

async function seed() {
  const userId = new mongoose.Types.ObjectId();
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++, userId, organizationId: new mongoose.Types.ObjectId(), name: `Actions ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'pipedrive.com', name: `Pipedrive ${wsCounter}`,
    defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready', lastScanAt: new Date(Date.now() - 3600e3),
  });
  const scannedAt = new Date(Date.now() - 3600e3);
  const pGap = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'best CRM, for small teams', lastScannedAt: scannedAt });
  const pCite = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'what is a sales pipeline', lastScannedAt: scannedAt });
  await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
    startedAt: new Date(Date.now() - 2 * 3600e3), completedAt: scannedAt,
    results: [
      { promptId: pGap._id, prompt: pGap.prompt, platforms: [
        plat('chatgpt', { brandRanking: brands('HubSpot', 'Salesforce') }),
        plat('perplexity', { brandRanking: brands('HubSpot', 'Attio'), citedUrls: ['https://www.g2.com/crm'] }),
      ] },
      { promptId: pCite._id, prompt: pCite.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 2, brandRanking: brands('HubSpot', 'Pipedrive*'), citedUrls: ['https://zapier.com/blog'] }),
        plat('perplexity', { mentioned: true, cited: true, position: 1, brandRanking: brands('Pipedrive*'), citedUrls: ['https://www.pipedrive.com/en'] }),
      ] },
    ],
    competitorResults: [],
  });
  return { ws, tracker, pGap, pCite, userId };
}

const req = (s, extra = {}) => ({
  workspace: s.ws,
  user: { userId: s.userId },
  params: { workspaceNumber: String(s.ws.workspaceNumber), monitorId: s.tracker._id.toString(), ...(extra.params || {}) },
  query: {},
  body: extra.body || {},
});
const dashboard = (s) => call(controller.getMonitor, { workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });

before(async () => {
  await db.connect();
  await db.clear();
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

describe('dashboard lists', () => {
  it('returns stable keys, per-engine lists and empty Done / Dismissed lists', async () => {
    const s = await seed();
    const dash = await dashboard(s);
    assert.equal(dash.statusCode, 200);
    const { actionItems, actionItemsByEngine, actionItemsDone, actionItemsDismissed } = dash.body;
    const mention = actionItems.find((i) => i.key === `mention:${s.pGap._id}`);
    assert.ok(mention, 'mention item');
    assert.deepEqual(mention.engines, ['chatgpt', 'perplexity']);
    assert.equal(mention.state, null);
    assert.ok(actionItems.some((i) => i.key === `citation:${s.pCite._id}`));
    assert.deepEqual(Object.keys(actionItemsByEngine).sort(), ['chatgpt', 'perplexity']);
    for (const [engine, list] of Object.entries(actionItemsByEngine)) {
      for (const i of list) assert.deepEqual(i.engines, [engine]);
    }
    assert.ok(!actionItemsByEngine.perplexity.some((i) => i.key === `citation:${s.pCite._id}`), 'Perplexity already links');
    assert.deepEqual(actionItemsDone, []);
    assert.deepEqual(actionItemsDismissed, []);
  });
});

describe('POST …/action-items', () => {
  it('dismiss hides the item everywhere, reopen brings it back; AiTracker.updatedAt never moves', async () => {
    const s = await seed();
    const key = `mention:${s.pGap._id}`;
    const stamp = (await AiTracker.findById(s.tracker._id).lean()).updatedAt.getTime();

    const res = await call(controller.setActionItemState, req(s, { body: { key, status: 'dismissed', title: '  Get   Pipedrive in  ' } }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.state.status, 'dismissed');
    const row = await AiTrackerActionState.findOne({ trackerId: s.tracker._id, key }).lean();
    assert.equal(row.title, 'Get Pipedrive in');
    assert.equal(String(row.promptId), String(s.pGap._id));
    assert.equal(String(row.by), String(s.userId));

    let dash = await dashboard(s);
    assert.ok(!dash.body.actionItems.some((i) => i.key === key));
    assert.ok(!dash.body.actionItemsByEngine.chatgpt.some((i) => i.key === key));
    assert.deepEqual(dash.body.actionItemsDismissed.map((d) => d.key), [key]);

    const reopen = await call(controller.setActionItemState, req(s, { body: { key, status: null } }));
    assert.equal(reopen.statusCode, 200);
    assert.equal(reopen.body.state, null);
    dash = await dashboard(s);
    assert.ok(dash.body.actionItems.some((i) => i.key === key));
    assert.equal((await AiTracker.findById(s.tracker._id).lean()).updatedAt.getTime(), stamp, 'no "scan ran elsewhere" stamp');
  });

  it('done moves the item to the Done list, waiting for the next scan', async () => {
    const s = await seed();
    const key = `citation:${s.pCite._id}`;
    const res = await call(controller.setActionItemState, req(s, { body: { key, status: 'done', title: 'Get pipedrive.com cited' } }));
    assert.equal(res.statusCode, 200);
    const dash = await dashboard(s);
    assert.ok(!dash.body.actionItems.some((i) => i.key === key));
    assert.deepEqual(dash.body.actionItemsDone.map((d) => [d.key, d.status, d.checkedAt]), [[key, 'waiting', null]]);
  });

  it('started needs a draft of this workspace and stays open with its number', async () => {
    const s = await seed();
    const key = `mention:${s.pGap._id}`;
    const missing = await call(controller.setActionItemState, req(s, { body: { key, status: 'started', contentNumber: 987654 } }));
    assert.equal(missing.statusCode, 404);
    const bad = await call(controller.setActionItemState, req(s, { body: { key, status: 'started', contentNumber: 'x' } }));
    assert.equal(bad.statusCode, 400);
    const content = await Content.create({ userId: s.userId, workspaceId: s.ws._id, contentNumber: 880000 + wsCounter, title: 't' });
    const ok = await call(controller.setActionItemState, req(s, { body: { key, status: 'started', contentNumber: content.contentNumber } }));
    assert.equal(ok.statusCode, 200);
    const dash = await dashboard(s);
    const item = dash.body.actionItems.find((i) => i.key === key);
    assert.equal(item.state.status, 'started');
    assert.equal(item.state.contentNumber, content.contentNumber);
  });

  it('refuses a bad key, a bad status and another monitor\'s prompt', async () => {
    const s = await seed();
    const other = await seed();
    for (const body of [
      { key: 'mention:nope', status: 'done' },
      { key: 'engine:bing', status: 'done' },
      { key: '', status: 'done' },
      { key: `mention:${s.pGap._id}`, status: 'archived' },
    ]) {
      const res = await call(controller.setActionItemState, req(s, { body }));
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    const foreign = await call(controller.setActionItemState, req(s, { body: { key: `mention:${other.pGap._id}`, status: 'done' } }));
    assert.equal(foreign.statusCode, 404);
    assert.equal(await AiTrackerActionState.countDocuments({ trackerId: s.tracker._id }), 0);
    const engine = await call(controller.setActionItemState, req(s, { body: { key: 'engine:perplexity', status: 'dismissed' } }));
    assert.equal(engine.statusCode, 200);
  });

  it('review fix: done stores the card\'s engines; "Fixed" needs proof in those answers', async () => {
    const s = await seed();
    const key = `citation:${s.pCite._id}`;
    const res = await call(controller.setActionItemState, req(s, { body: { key, status: 'done', title: 'Get pipedrive.com cited', engines: ['chatgpt', 'bing', 'chatgpt', 7] } }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual((await AiTrackerActionState.findOne({ trackerId: s.tracker._id, key }).lean()).engines, ['chatgpt']);
    await call(controller.setActionItemState, req(s, { body: { key: 'engine:perplexity', status: 'dismissed', engines: ['chatgpt'] } }));
    assert.deepEqual((await AiTrackerActionState.findOne({ trackerId: s.tracker._id, key: 'engine:perplexity' }).lean()).engines, ['perplexity']);

    // A later scan: ChatGPT's answer failed. The item is gone, but that is no fix.
    const later = new Date(Date.now() + 60e3);
    await AiTrackerPrompt.updateOne({ _id: s.pCite._id }, { $set: { lastScannedAt: later } });
    await AiTrackerScan.updateOne({ trackerId: s.tracker._id }, { $set: { 'results.1.platforms.0': plat('chatgpt', { error: true }) } });
    let dash = await dashboard(s);
    assert.ok(!dash.body.actionItems.some((i) => i.key === key));
    assert.deepEqual(dash.body.actionItemsDone.map((d) => [d.key, d.status]), [[key, 'waiting']]);

    // Then ChatGPT names and links the site: fixed.
    await AiTrackerScan.updateOne({ trackerId: s.tracker._id }, { $set: { 'results.1.platforms.0': plat('chatgpt', { mentioned: true, cited: true, position: 1, citedUrls: ['https://pipedrive.com/pipeline'] }) } });
    dash = await dashboard(s);
    assert.deepEqual(dash.body.actionItemsDone.map((d) => [d.key, d.status]), [[key, 'fixed']]);
  });

  it('review fix: uncapped open counts per scope and no extra for two engines', async () => {
    const s = await seed();
    const dash = await dashboard(s);
    const { actionItems, actionItemsByEngine, actionItemsOpenCounts, actionItemsExtra } = dash.body;
    assert.equal(actionItemsOpenCounts.all, actionItems.length);
    assert.equal(actionItemsOpenCounts.chatgpt, actionItemsByEngine.chatgpt.length);
    assert.equal(actionItemsOpenCounts.perplexity, actionItemsByEngine.perplexity.length);
    assert.deepEqual(actionItemsExtra, []);
  });

  it('deleting a prompt or the monitor deletes its states', async () => {
    const s = await seed();
    await call(controller.setActionItemState, req(s, { body: { key: `mention:${s.pGap._id}`, status: 'done' } }));
    await call(controller.setActionItemState, req(s, { body: { key: `citation:${s.pCite._id}`, status: 'dismissed' } }));
    await call(controller.setActionItemState, req(s, { body: { key: 'engine:chatgpt', status: 'dismissed' } }));
    const del = await call(controller.removeMonitorPrompt, req(s, { params: { promptId: s.pGap._id.toString() } }));
    assert.equal(del.statusCode, 200);
    assert.deepEqual((await AiTrackerActionState.find({ trackerId: s.tracker._id }).lean()).map((r) => r.key).sort(), [`citation:${s.pCite._id}`, 'engine:chatgpt']);
    const delMonitor = await call(controller.deleteMonitor, req(s));
    assert.equal(delMonitor.statusCode, 200);
    assert.equal(await AiTrackerActionState.countDocuments({ trackerId: s.tracker._id }), 0);
  });

  it('review fix: deleting the workspace deletes its monitors\' states too', async () => {
    const Organization = require('../../src/models/Organization');
    const { deleteWorkspace } = require('../../src/controllers/workspaceController');
    const userId = new mongoose.Types.ObjectId();
    const orgId = new mongoose.Types.ObjectId();
    const wsId = new mongoose.Types.ObjectId();
    await Organization.collection.insertOne({ _id: orgId, ownerId: userId, name: 'Org' });
    await Workspace.collection.insertOne({ _id: wsId, organizationId: orgId, name: 'W', isDefault: false, createdAt: new Date() });
    const tracker = await AiTracker.create({ workspaceId: wsId, domain: 'pipedrive.com', name: 'Erase me', defaultModels: ['chatgpt'] });
    await AiTrackerActionState.create({ trackerId: tracker._id, workspaceId: wsId, key: 'engine:chatgpt', status: 'dismissed', title: 'Pipedrive on ChatGPT', by: userId, at: new Date() });
    const other = await seed();
    await call(controller.setActionItemState, req(other, { body: { key: 'engine:chatgpt', status: 'dismissed' } }));

    await deleteWorkspace({ params: { workspaceId: String(wsId) }, user: { userId, email: 'o@test' }, ip: '127.0.0.1' }, makeRes());

    assert.equal(await AiTracker.countDocuments({ _id: tracker._id }), 0);
    assert.equal(await AiTrackerActionState.countDocuments({ trackerId: tracker._id }), 0);
    // Another workspace's states stay.
    assert.equal(await AiTrackerActionState.countDocuments({ trackerId: other.tracker._id }), 1);
  });
});

describe('Content createdVia ai_tracker (H7 "Write this page")', () => {
  it('the model accepts ai_tracker and keeps the brief', async () => {
    const s = await seed();
    const doc = await Content.create({
      userId: s.userId, workspaceId: s.ws._id, contentNumber: 890000 + wsCounter, title: 'best CRM, for small teams',
      targetKeywords: ['best CRM, for small teams'], createdVia: 'ai_tracker', contentContext: 'Goal: get Pipedrive named.',
    });
    const back = await Content.findById(doc._id).lean();
    assert.equal(back.createdVia, 'ai_tracker');
    assert.equal(back.contentContext, 'Goal: get Pipedrive named.');
  });
});
