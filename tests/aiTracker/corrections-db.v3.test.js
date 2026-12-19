'use strict';
/**
 * Test report v3 (19 Dec 2026), UX #1 contract 1 (lane E): POST
 * …/prompts/:promptId/corrections through the real handler and a real Mongo
 * (helpers/db), and the read-time application on the dashboard: the prompt
 * score, the monitor score, the engine breakdown and the served `correction`.
 * Also H1 end to end: "best Pipedrive alternatives" is "only as the subject"
 * on every engine and left out of the monitor score.
 * Run: node --test tests/aiTracker/corrections-db.v3.test.js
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
const controller = require('../../src/controllers/aiTrackerController');

let wsCounter = 893000;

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
    workspaceNumber: wsCounter++, userId, organizationId: new mongoose.Types.ObjectId(), name: `Corrections ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'pipedrive.com', name: `Pipedrive ${wsCounter}`,
    defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready', lastScanAt: new Date(Date.now() - 3600e3),
  });
  const scannedAt = new Date(Date.now() - 3600e3);
  const pCrm = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'best CRM software for sales teams', lastScannedAt: scannedAt });
  const pAlt = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'best Pipedrive alternatives', lastScannedAt: scannedAt });
  const scan = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
    startedAt: new Date(Date.now() - 2 * 3600e3), completedAt: scannedAt,
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 1, rank: 1, rankTotal: 2, brandRanking: brands('Pipedrive*', 'HubSpot') }),
        plat('perplexity', { mentioned: true, position: 1, rank: 1, rankTotal: 2, brandRanking: brands('Pipedrive*', 'HubSpot') }),
      ] },
      // H1: the tester's prompt. ChatGPT ranks Pipedrive 7th ("what you're
      // missing in Pipedrive"); Perplexity was already flagged.
      { promptId: pAlt._id, prompt: pAlt.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 7, rank: 7, rankTotal: 10, brandRanking: brands('A', 'B', 'C', 'D', 'E', 'F', 'Pipedrive*', 'G', 'H', 'I'), ownSubjectOnly: false }),
        plat('perplexity', { ownSubjectOnly: true, brandRanking: brands('HubSpot', 'Zoho') }),
      ] },
    ],
    competitorResults: [],
  });
  return { ws, tracker, pCrm, pAlt, scan, userId };
}

const req = (s, promptId, body, { monitor = true } = {}) => ({
  workspace: s.ws,
  user: { userId: s.userId },
  params: { workspaceNumber: String(s.ws.workspaceNumber), ...(monitor ? { monitorId: s.tracker._id.toString() } : {}), promptId: String(promptId) },
  query: {},
  body,
});
const dashboard = (s) => call(controller.getMonitor, { workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });
const rowOf = (res, promptId) => (res.body.trackedPrompts || []).find((p) => String(p.id) === String(promptId));

before(async () => {
  await db.connect();
  await db.clear();
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

describe('H1 on the dashboard (real handler)', () => {
  it('every engine of "best Pipedrive alternatives" is only the subject, and the prompt is left out of the score', async () => {
    const s = await seed();
    const res = await dashboard(s);
    assert.equal(res.statusCode, 200);
    const alt = rowOf(res, s.pAlt._id);
    assert.ok(alt, 'alternatives row served');
    assert.equal(alt.subjectOnlyPrompt, true);
    assert.equal(alt.notScoredReason, 'subject');
    for (const p of alt.platforms) {
      assert.equal(p.ownSubjectOnly, true, p.platformId);
      assert.equal(p.mentioned, false, p.platformId);
      assert.equal(p.rank, null, p.platformId);
    }
    assert.equal(alt.platforms.find((p) => p.platformId === 'chatgpt').mentionedAsSubject, true);
    // The monitor score is the CRM prompt alone (the alternatives prompt is out).
    const m = res.body.metrics;
    assert.equal(m.notScoredPromptCount, 1);
    assert.equal(m.scoredPromptCount, 1);
  });
});

describe('POST …/prompts/:promptId/corrections', () => {
  it('validates the engine, the kind, the ids and the tenancy', async () => {
    const s = await seed();
    const other = await seed();
    assert.equal((await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'bing', kind: 'not_my_brand' }))).statusCode, 400);
    assert.equal((await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'chatgpt', kind: 'wrong' }))).statusCode, 400);
    assert.equal((await call(controller.setPromptCorrection, req(s, 'nope', { engine: 'chatgpt', kind: 'not_my_brand' }))).statusCode, 400);
    assert.equal((await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'chatgpt', kind: 'not_my_brand', scanId: 'x' }))).statusCode, 400);
    // Another monitor's prompt / scan: 404.
    assert.equal((await call(controller.setPromptCorrection, req(s, other.pCrm._id, { engine: 'chatgpt', kind: 'not_my_brand' }))).statusCode, 404);
    assert.equal((await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'chatgpt', kind: 'not_my_brand', scanId: String(other.scan._id) }))).statusCode, 404);
    // No answer from that engine to correct: 400 with words.
    const none = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'gemini', kind: 'not_my_brand' }));
    assert.equal(none.statusCode, 400);
  });

  it('not_my_brand: stored on the prompt for the latest scan, applied at read time, and undone with clear', async () => {
    const s = await seed();
    const before = await dashboard(s);
    const crmBefore = rowOf(before, s.pCrm._id);
    assert.equal(crmBefore.platforms.find((p) => p.platformId === 'chatgpt').mentioned, true);
    const scoreBefore = before.body.metrics.visibility;

    const res = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'chatgpt', kind: 'not_my_brand' }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.corrections.length, 1);
    assert.deepEqual(
      { engine: res.body.corrections[0].engine, kind: res.body.corrections[0].kind, scanId: res.body.corrections[0].scanId },
      { engine: 'chatgpt', kind: 'not_my_brand', scanId: String(s.scan._id) },
    );
    assert.ok(res.body.corrections[0].createdAt);
    const stored = await AiTrackerPrompt.findById(s.pCrm._id).lean();
    assert.equal(stored.corrections.length, 1);

    const afterRes = await dashboard(s);
    const chatgpt = rowOf(afterRes, s.pCrm._id).platforms.find((p) => p.platformId === 'chatgpt');
    assert.equal(chatgpt.correction, 'not_my_brand');
    assert.equal(chatgpt.mentioned, false);
    assert.equal(chatgpt.rank, null);
    // The monitor score (one scored prompt) drops: a miss now counts.
    assert.ok(afterRes.body.metrics.visibility < scoreBefore, `${afterRes.body.metrics.visibility} < ${scoreBefore}`);
    // Engine breakdown follows.
    const engineStat = (afterRes.body.platformStats || []).find((p) => p.platformId === 'chatgpt');
    const perplexityStat = (afterRes.body.platformStats || []).find((p) => p.platformId === 'perplexity');
    if (engineStat && perplexityStat) assert.ok(engineStat.visibility < perplexityStat.visibility);

    // The answer view (prompt history) shows the same correction.
    const history = await call(controller.getPromptHistory, { workspace: s.ws, params: { monitorId: s.tracker._id.toString(), promptId: s.pCrm._id.toString() }, query: {} });
    assert.equal(history.statusCode, 200);
    const hp = history.body.entries[0].platforms.find((p) => p.platformId === 'chatgpt');
    assert.equal(hp.correction, 'not_my_brand');
    assert.equal(hp.mentioned, false);

    // Undo (the workspace-level route: no monitorId).
    const undo = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'chatgpt', kind: 'not_my_brand', clear: true }, { monitor: false }));
    // Legacy route resolves the workspace's tracker: same tracker here.
    assert.equal(undo.statusCode, 200);
    assert.deepEqual(undo.body.corrections, []);
    const back = await dashboard(s);
    assert.equal(rowOf(back, s.pCrm._id).platforms.find((p) => p.platformId === 'chatgpt').correction, undefined);
    assert.equal(back.body.metrics.visibility, scoreBefore);
  });

  it('subject_only: that answer is not scored', async () => {
    const s = await seed();
    const res = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'perplexity', kind: 'subject_only', scanId: String(s.scan._id) }));
    assert.equal(res.statusCode, 200);
    const d = await dashboard(s);
    const p = rowOf(d, s.pCrm._id).platforms.find((x) => x.platformId === 'perplexity');
    assert.equal(p.correction, 'subject_only');
    assert.equal(p.ownSubjectOnly, true);
    assert.equal(p.mentioned, false);
    // A second correction of the same engine and scan replaces the first.
    const again = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'perplexity', kind: 'not_my_brand', scanId: String(s.scan._id) }));
    assert.equal(again.body.corrections.length, 1);
    assert.equal(again.body.corrections[0].kind, 'not_my_brand');
  });
});

// Review of lane E (v3): confirmed problems fixed by the reviewer.
describe('review fixes: an explicit scanId, carried answers', () => {
  it('a scan with no answer of this prompt from that engine is refused (nothing stored)', async () => {
    const s = await seed();
    const res = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'gemini', kind: 'not_my_brand', scanId: String(s.scan._id) }));
    assert.equal(res.statusCode, 400);
    const stored = await AiTrackerPrompt.findById(s.pCrm._id).lean();
    assert.equal((stored.corrections || []).length, 0);
    // Clearing what is not there is still fine (idempotent Undo).
    const clear = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'gemini', kind: 'not_my_brand', scanId: String(s.scan._id), clear: true }));
    assert.equal(clear.statusCode, 200);
    assert.deepEqual(clear.body.corrections, []);
  });

  it('a carried answer (engine not due on the newest run) is corrected where the dashboard shows it', async () => {
    const s = await seed();
    // A newer run that asked ChatGPT only; Perplexity's answer is carried from the first scan.
    const newer = await AiTrackerScan.create({
      trackerId: s.tracker._id, status: 'ready', trigger: 'refresh_all',
      startedAt: new Date(Date.now() - 20 * 60e3), completedAt: new Date(Date.now() - 10 * 60e3),
      results: [
        { promptId: s.pCrm._id, prompt: s.pCrm.prompt, platforms: [
          plat('chatgpt', { mentioned: true, position: 1, rank: 1, rankTotal: 2, brandRanking: brands('Pipedrive*', 'HubSpot') }),
          plat('perplexity', { mentioned: true, position: 1, rank: 1, rankTotal: 2, brandRanking: brands('Pipedrive*', 'HubSpot'), carried: true, carriedFrom: { scanId: s.scan._id, answeredAt: s.scan.completedAt } }),
        ] },
        { promptId: s.pAlt._id, prompt: s.pAlt.prompt, platforms: [plat('chatgpt', {})] },
      ],
      competitorResults: [],
    });
    await AiTrackerPrompt.updateMany({ trackerId: s.tracker._id }, { $set: { lastScannedAt: newer.completedAt } });
    // Default key: the scan that delivered the answer.
    const res = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'perplexity', kind: 'not_my_brand' }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.corrections[0].scanId, String(s.scan._id));
    const d = await dashboard(s);
    const p = rowOf(d, s.pCrm._id).platforms.find((x) => x.platformId === 'perplexity');
    assert.equal(p.carried, true);
    assert.equal(p.correction, 'not_my_brand');
    assert.equal(p.mentioned, false);
    // An explicit scanId naming the newer run (the copy) is keyed on the delivering scan too.
    const again = await call(controller.setPromptCorrection, req(s, s.pCrm._id, { engine: 'perplexity', kind: 'subject_only', scanId: String(newer._id) }));
    assert.equal(again.statusCode, 200);
    assert.equal(again.body.corrections.length, 1);
    assert.equal(again.body.corrections[0].scanId, String(s.scan._id));
    assert.equal(again.body.corrections[0].kind, 'subject_only');
  });
});
