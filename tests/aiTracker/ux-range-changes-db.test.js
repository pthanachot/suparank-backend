'use strict';
/**
 * UX audit H2 (Dec 2026): GET .../changes?from=&to= through the real handler
 * and a real Mongo (helpers/db). The changes between two full scans: the
 * per-answer items only (no scan-wide totals), the current state when `to`
 * is the newest full scan (a later single-prompt scan included, with
 * refreshedAt), 400 on bad ids or a reversed pair, 404 on another monitor's
 * scan.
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

let wsCounter = 874500;

function makeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, list) => {
  const target = list.findIndex((n) => n.endsWith('*'));
  return {
    platformId, error: false, cited: false, citedUrls: [], citationCount: 0, rankMethod: 'text-order', position: 1,
    mentioned: target >= 0, rank: target >= 0 ? target + 1 : null, rankTotal: target >= 0 ? list.length : null,
    aiResponse: list.map((n) => `**${n.replace('*', '')}** is a CRM.`).join(' '),
    brandRanking: brands(...list),
  };
};

let ws;
let tracker;
let other;
let p1;
let p2;
const S = {};

before(async () => {
  await db.connect();
  ws = await Workspace.create({
    workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
    organizationId: new mongoose.Types.ObjectId(), name: `UX range ${wsCounter}`,
  });
  tracker = await AiTracker.create({ workspaceId: ws._id, domain: 'pipedrive.com', name: 'Range monitor', defaultModels: ['chatgpt'], scanStatus: 'ready' });
  other = await AiTracker.create({ workspaceId: ws._id, domain: 'other.com', name: 'Other monitor', defaultModels: ['chatgpt'], scanStatus: 'ready' });
  p1 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'best crm for small teams', models: ['chatgpt'], frequency: 'Weekly', active: true });
  p2 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'what is pipedrive', models: ['chatgpt'], frequency: 'Weekly', active: true });
  const mk = (trackerId, at, lists, trigger = 'manual', prompts = [p1, p2]) => AiTrackerScan.create({
    trackerId, status: 'ready', trigger, completedAt: new Date(at),
    results: prompts.map((p, i) => ({ promptId: p._id, prompt: p.prompt, platforms: [plat('chatgpt', lists[i])] })),
    competitorResults: [],
  });
  // p1: not named on Dec 6, named on Dec 7, dropped on Dec 8, named again by
  // a single-prompt scan on Dec 9. p2 is named throughout.
  S.s1 = await mk(tracker._id, '2026-12-06T11:00:00Z', [['HubSpot', 'Salesforce'], ['Pipedrive*', 'HubSpot']]);
  S.s2 = await mk(tracker._id, '2026-12-07T11:00:00Z', [['Pipedrive*', 'HubSpot'], ['Pipedrive*', 'HubSpot']]);
  S.s3 = await mk(tracker._id, '2026-12-08T11:00:00Z', [['HubSpot', 'Close'], ['Pipedrive*', 'HubSpot']]);
  S.single = await mk(tracker._id, '2026-12-09T10:12:00Z', [['Pipedrive*', 'HubSpot']], 'single', [p1]);
  S.foreign = await mk(other._id, '2026-12-07T12:00:00Z', [['HubSpot'], ['HubSpot']]);
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

async function call(query, monitorId = tracker._id.toString()) {
  const res = makeRes();
  await controller.getRangeChanges({
    workspace: ws, user: {},
    params: { workspaceNumber: String(ws.workspaceNumber), monitorId },
    query, body: {},
  }, res);
  return res;
}

describe('getRangeChanges', () => {
  it('two older scans: the per-answer changes between them, no totals', async () => {
    const res = await call({ from: S.s1._id.toString(), to: S.s2._id.toString() });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.from.scanId, S.s1._id.toString());
    assert.equal(res.body.to.scanId, S.s2._id.toString());
    assert.equal(res.body.to.date, '2026-12-07T11:00:00.000Z');
    const changes = res.body.changes;
    assert.ok(changes.every((c) => !!c.promptId), JSON.stringify(changes.map((c) => c.detail)));
    const gained = changes.find((c) => c.promptId === p1._id.toString() && c.type === 'gained');
    assert.ok(gained, JSON.stringify(changes.map((c) => c.detail)));
    assert.equal(gained.platform, 'ChatGPT');
    assert.equal(gained.refreshedAt, undefined);
  });

  it('to = the newest full scan: the current state, single-prompt scan included', async () => {
    const res = await call({ from: S.s2._id.toString(), to: S.s3._id.toString() });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    // p1 was named on Dec 7 and is named now (the Dec 9 single scan), so no
    // "lost" item for it; Close entering on Dec 8 is not in the current answer.
    const p1Items = res.body.changes.filter((c) => c.promptId === p1._id.toString());
    assert.ok(!p1Items.some((c) => c.type === 'lost'), JSON.stringify(p1Items));
    for (const c of p1Items) assert.equal(c.refreshedAt, '2026-12-09T10:12:00.000Z');
  });

  it('400 on a malformed id, a missing id and a reversed pair', async () => {
    assert.equal((await call({ from: 'nope', to: S.s2._id.toString() })).statusCode, 400);
    assert.equal((await call({ to: S.s2._id.toString() })).statusCode, 400);
    assert.equal((await call({ from: S.s3._id.toString(), to: S.s1._id.toString() })).statusCode, 400);
  });

  it("404 on another monitor's scan and on a single-prompt scan", async () => {
    assert.equal((await call({ from: S.foreign._id.toString(), to: S.s3._id.toString() })).statusCode, 404);
    assert.equal((await call({ from: S.s1._id.toString(), to: S.single._id.toString() })).statusCode, 404);
  });
});
