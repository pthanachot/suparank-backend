'use strict';
/**
 * v3 QA (changes lane, H3): GET .../changes?from=&to= through the real
 * handler and a real Mongo (helpers/db), on the AceQuiz engine sets: the
 * first scan asked ChatGPT, Gemini, Perplexity and AI Overviews; Claude and
 * AI Mode were turned on before the second. The scan pair compares only the
 * 4 shared engines: no item from Claude or AI Mode, and the response names
 * them as added (the page's "not compared yet" line).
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

let wsCounter = 874900;

function makeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

const SOURCE = { chatgpt: 'app', gemini: 'app', perplexity: 'api', ai_overview: 'app', claude: 'api', ai_mode: 'app' };
const SHARED = ['ai_overview', 'chatgpt', 'gemini', 'perplexity'];
// One answer: AceQuiz named `own` times (0 = not named), Quizlet once.
const plat = (platformId, own) => ({
  platformId, source: SOURCE[platformId], error: false, cited: false, citedUrls: [], citationCount: 0,
  rankMethod: 'text-order', mentioned: own > 0, position: own > 0 ? 1 : null,
  rank: own > 0 ? 1 : null, rankTotal: own > 0 ? 2 : 1,
  aiResponse: own > 0 ? '**AceQuiz** turns notes into quizzes. **Quizlet** is an option too.' : '**Quizlet** has flashcards.',
  brandRanking: [
    ...(own > 0 ? [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: own }] : []),
    { brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 },
  ],
});

let ws;
let tracker;
let prompts;
const S = {};

before(async () => {
  await db.connect();
  ws = await Workspace.create({
    workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
    organizationId: new mongoose.Types.ObjectId(), name: `v3 changes ${wsCounter}`,
  });
  tracker = await AiTracker.create({ workspaceId: ws._id, domain: 'acequiz.ai', name: 'AceQuiz AI Visibility', defaultModels: Object.keys(SOURCE), scanStatus: 'ready' });
  prompts = [];
  for (const text of ['best ai study apps', 'what is acequiz', 'ai quiz maker from notes']) {
    prompts.push(await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: text, models: Object.keys(SOURCE), frequency: 'Weekly', active: true }));
  }
  const mk = (at, perPrompt, engines) => AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'manual', completedAt: new Date(at),
    engines: engines.map((id) => ({ id, source: SOURCE[id] })),
    results: prompts.map((p, i) => ({ promptId: p._id, prompt: p.prompt, platforms: perPrompt[i] })),
    competitorResults: [],
  });
  S.first = await mk('2026-12-19T08:10:00Z', [
    [plat('chatgpt', 2), plat('gemini', 2), plat('perplexity', 2), plat('ai_overview', 1)],
    [plat('chatgpt', 2), plat('gemini', 2), plat('perplexity', 2), plat('ai_overview', 2)],
    [plat('chatgpt', 2), plat('gemini', 2), plat('perplexity', 1), plat('ai_overview', 1)],
  ], SHARED);
  S.second = await mk('2026-12-19T08:30:00Z', [
    [plat('chatgpt', 2), plat('gemini', 2), plat('perplexity', 2), plat('ai_overview', 1), plat('claude', 3), plat('ai_mode', 2)],
    [plat('chatgpt', 2), plat('gemini', 2), plat('perplexity', 2), plat('ai_overview', 2), plat('claude', 3), plat('ai_mode', 2)],
    [plat('chatgpt', 2), plat('gemini', 2), plat('perplexity', 0), plat('ai_overview', 1), plat('claude', 2), plat('ai_mode', 2)],
  ], [...SHARED, 'claude', 'ai_mode']);
}, { timeout: 300_000 });

after(async () => {
  await db.disconnect();
});

async function call(query) {
  const res = makeRes();
  await controller.getRangeChanges({
    workspace: ws, user: {},
    params: { workspaceNumber: String(ws.workspaceNumber), monitorId: tracker._id.toString() },
    query, body: {},
  }, res);
  return res;
}

describe('v3 H3: a scan pair across an engine change (real handler)', () => {
  it('compares the 4 shared engines only and names Claude and AI Mode as added', async () => {
    const res = await call({ from: S.first._id.toString(), to: S.second._id.toString() });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const { changes, comparison } = res.body;
    assert.deepEqual([...comparison.engines].sort(), SHARED);
    assert.deepEqual(comparison.excluded.map((x) => `${x.id}:${x.reason}`).sort(), ['ai_mode:added', 'claude:added']);
    assert.equal(comparison.newBaseline, false);
    for (const c of changes) {
      assert.ok(SHARED.includes(c.platformId), `item from ${c.platformId}: ${c.detail}`);
    }
    assert.ok(!changes.some((c) => /Claude|AI Mode|newly tracked/.test(c.detail || '')), JSON.stringify(changes.map((c) => c.detail)));
    // The real change on a shared engine is still there.
    const lost = changes.find((c) => c.type === 'lost' && c.platformId === 'perplexity');
    assert.ok(lost, JSON.stringify(changes.map((c) => c.detail)));
    assert.equal(lost.promptId, prompts[2]._id.toString());
  });
});
