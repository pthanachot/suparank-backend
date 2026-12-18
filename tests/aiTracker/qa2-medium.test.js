/**
 * QA (AI Tracker report, Dec 2026), medium items: regression tests for the
 * backend fixes that were verified live on real engine output (session
 * scratchpad live/medium-api.js).
 *  - S5: rows, histories and "Last checked" use each prompt's latest DELIVERED
 *    answer (a scan where every engine failed no longer becomes the row).
 *  - S2 / M3: every trend point carries the pooled headline numbers, and the
 *    latest point equals the headline.
 *  - S6: GET .../prompts/:promptId/history.
 *  - M4: setup stores the picked engines; a newly enabled engine reaches every
 *    prompt's own list.
 *  - M14: a scan the user started leaves an in-app notification.
 *  - M15: cited URLs lose click-tracking parameters.
 *
 * Real Mongo (helpers/db); the two full-scan tests replay recorded vendor
 * answers (helpers/vendorMock), as the rest of this suite does.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./helpers/db');
const vendorMock = require('./helpers/vendorMock');

const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');
const perplexityFixture = require('./fixtures/perplexity-clean.json');

process.env.NODE_ENV = 'test';
process.env.CHATGPT_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';
process.env.PERPLEXITY_API_KEY = 'test-key';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const Notification = require('../../src/models/Notification');
const TierConfig = require('../../src/models/TierConfig');
const UsageTracker = require('../../src/models/UsageTracker');
const tierService = require('../../src/services/tierService');
const creditService = require('../../src/services/creditService');
const aiTrackerController = require('../../src/controllers/aiTrackerController');
const engine = require('../../src/services/aiTrackerScanEngine');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
let wsCounter = 996000;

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

async function seedWorkspace() {
  const orgId = new mongoose.Types.ObjectId();
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++,
    userId: new mongoose.Types.ObjectId(),
    organizationId: orgId,
    name: `QA2 WS ${wsCounter}`,
  });
  return { orgId: orgId.toString(), ws };
}

async function seedTracker(ws, extra = {}) {
  return AiTracker.create({
    workspaceId: ws._id,
    domain: 'suparank.com',
    name: `QA2 Monitor ${wsCounter}-${Math.random().toString(36).slice(2, 7)}`,
    defaultModels: ['chatgpt'],
    scanStatus: 'ready',
    lastScanAt: new Date(),
    ...extra,
  });
}

function row({ mentioned = false, cited = false, position = null, brands = [], answer = '', urls = [], error = false } = {}) {
  return {
    platformId: 'chatgpt',
    mentioned,
    cited,
    position,
    citationCount: urls.length,
    citedUrls: urls,
    brandRanking: brands.map(([brandName, mentionCount = 1, isTargetBrand = false]) => ({ brandName, mentionCount, isTargetBrand })),
    aiResponse: answer,
    error,
  };
}

async function waitForScanToSettle(trackerId, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await AiTracker.findById(trackerId).lean();
    if (t && !['pending', 'scanning'].includes(t.scanStatus)) return t;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('scan did not settle in time');
}

before(async () => {
  await db.connect();
  await db.clear();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

beforeEach(async () => {
  vendorMock.script({});
  await TierConfig.deleteMany({});
  tierService.clearTierCache();
});

describe('S5: prompt rows use the latest delivered answer', () => {
  it('a scan where the engine failed keeps the previous answer, its time, and no zero dip', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws);
    const now = Date.now();
    const p1 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'prompt one', models: ['chatgpt'], lastScannedAt: new Date(now - 3 * HOUR) });
    const p2 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'never answered', models: ['chatgpt'] });
    const delivered = new Date(now - 2 * HOUR);
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'manual', startedAt: new Date(delivered - MIN), completedAt: delivered,
      results: [{ promptId: p1._id, prompt: p1.prompt, platforms: [row({ mentioned: true, cited: true, position: 1, brands: [['Suparank', 1, true]], answer: 'the delivered answer', urls: ['https://suparank.com/a'] })] }],
    });
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'refresh_all', startedAt: new Date(now - HOUR - MIN), completedAt: new Date(now - HOUR),
      results: [
        { promptId: p1._id, prompt: p1.prompt, platforms: [row({ error: true })] },
        { promptId: p2._id, prompt: p2.prompt, platforms: [row({ error: true })] },
      ],
    });

    const res = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(res.statusCode, 200);
    const never = res.body.trackedPrompts.find((x) => x.prompt === 'never answered');
    assert.equal(never.platforms[0].error, true, 'a prompt no engine ever answered still shows its failed attempt');
    assert.equal(never.lastChecked, 'Pending');
    const r = res.body.trackedPrompts.find((x) => x.prompt === 'prompt one');
    assert.equal(r.platforms[0].error, false, 'the row shows the delivered answer, not the failed attempt');
    assert.equal(r.platforms[0].aiResponse, 'the delivered answer', 'its text was re-read (answers are loaded only for these scans)');
    assert.equal(r.lastCheckedAt, delivered.toISOString(), 'last checked = when an engine last answered');
    assert.notEqual(r.trend, 'down', 'a failed attempt is not a drop');
    assert.ok(r.trendHistory.every((v) => v > 0), `no zero dip: ${r.trendHistory}`);
  });
});

describe('S2 / M3: pooled numbers on every trend point', () => {
  it('stores mention rate, citation rate, own citations and share of voice per scan; the last point equals the headline', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws);
    const now = Date.now();
    const p1 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'p1', models: ['chatgpt'], lastScannedAt: new Date(now - 3 * HOUR) });
    const p2 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'p2', models: ['chatgpt'], lastScannedAt: new Date(now - 3 * HOUR) });
    const own = (n) => Array.from({ length: n }, (_, i) => `https://suparank.com/page-${i}`);
    // Scan A: 6 own-site pages cited (4 + 2). Scan B: 5 (4 + 1).
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'cron', startedAt: new Date(now - 2 * HOUR - MIN), completedAt: new Date(now - 2 * HOUR),
      results: [
        { promptId: p1._id, prompt: 'p1', platforms: [row({ mentioned: true, cited: true, position: 1, brands: [['Suparank', 2, true], ['Ahrefs', 2]], urls: own(4) })] },
        { promptId: p2._id, prompt: 'p2', platforms: [row({ mentioned: true, cited: true, position: 4, brands: [['Moz'], ['Suparank', 1, true]], urls: own(2) })] },
      ],
    });
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'refresh_all', startedAt: new Date(now - HOUR - MIN), completedAt: new Date(now - HOUR),
      results: [
        { promptId: p1._id, prompt: 'p1', platforms: [row({ mentioned: true, cited: true, position: 1, brands: [['Suparank', 2, true], ['Ahrefs', 2]], urls: own(4) })] },
        { promptId: p2._id, prompt: 'p2', platforms: [row({ mentioned: false, cited: false, brands: [['Moz', 3]], urls: own(1) })] },
      ],
    });

    const res = await call(aiTrackerController.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const pts = res.body.trendData;
    assert.equal(pts.length, 2);
    assert.deepEqual(pts.map((p) => p.totalCitationCount), [6, 5], 'the citation count drop is visible');
    // UX audit M5: unique own pages (page-0..3 in both scans) and the answers
    // that link to the site, each answer once.
    assert.deepEqual(pts.map((p) => p.ownPagesCited), [4, 4]);
    assert.deepEqual(pts.map((p) => p.answersCitingYou), [2, 2]);
    assert.deepEqual(pts.map((p) => p.answersMeasured), [2, 2]);
    assert.equal(res.body.metrics.ownPagesCited, pts[pts.length - 1].ownPagesCited);
    assert.deepEqual(pts.map((p) => p.mentionRate), [100, 50]);
    assert.deepEqual(pts.map((p) => p.citationRate), [100, 100]);
    // Share of voice A: own 3 of 3 + Ahrefs 2 + Moz 1 = 50%. B: own 2 of 2 + 2 + 3 = 29%.
    assert.deepEqual(pts.map((p) => p.shareOfVoice), [50, 29]);
    const last = pts[pts.length - 1];
    const m = res.body.metrics;
    assert.deepEqual(
      [last.mentionRate, last.citationRate, last.totalCitationCount, last.shareOfVoice, last.averagePosition],
      [m.mentionRate, m.citationRate, m.totalCitationCount, m.shareOfVoice, m.averagePosition],
    );
  });
});

describe('S6: prompt answer history', () => {
  it('returns delivered answers newest first, skips failed scans, and refuses other monitors\' prompts', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws);
    const other = await seedTracker(ws);
    const now = Date.now();
    const p1 = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'history prompt', models: ['chatgpt'] });
    const foreign = await AiTrackerPrompt.create({ trackerId: other._id, prompt: 'other prompt', models: ['chatgpt'] });
    const mk = (hoursAgo, platform, trigger) => AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger, startedAt: new Date(now - hoursAgo * HOUR - MIN), completedAt: new Date(now - hoursAgo * HOUR),
      results: [{ promptId: p1._id, prompt: p1.prompt, platforms: [platform] }],
    });
    await mk(3, row({ mentioned: true, answer: 'oldest' }), 'manual');
    await mk(2, row({ error: true }), 'cron');
    await mk(1, row({ mentioned: true, answer: 'newest', brands: [['Suparank', 1, true]] }), 'refresh_all');

    const base = { workspace: ws, query: {}, params: { monitorId: tracker._id.toString(), promptId: p1._id.toString() } };
    const res = await call(aiTrackerController.getPromptHistory, base);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.entries.map((e) => e.platforms[0].aiResponse), ['newest', 'oldest']);
    assert.deepEqual(res.body.entries.map((e) => e.trigger), ['refresh_all', 'manual']);
    assert.equal(res.body.entries[0].platforms[0].brandRanking[0].isTargetBrand, true);

    const limited = await call(aiTrackerController.getPromptHistory, { ...base, query: { limit: '1' } });
    assert.equal(limited.body.entries.length, 1);

    const cross = await call(aiTrackerController.getPromptHistory, { ...base, params: { ...base.params, promptId: foreign._id.toString() } });
    assert.equal(cross.statusCode, 404, 'a prompt of another monitor is not found here');
    const bad = await call(aiTrackerController.getPromptHistory, { ...base, params: { ...base.params, promptId: 'nope' } });
    assert.equal(bad.statusCode, 400);
  });
});

describe('M4: prompt engine lists', () => {
  it('a newly enabled engine is added to every prompt list; an empty list (all engines) is left alone', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws, { defaultModels: ['chatgpt'] });
    const listed = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'listed', models: ['chatgpt'] });
    const everything = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'everything', models: [] });
    const res = await call(aiTrackerController.updateMonitor, {
      workspace: ws, params: { monitorId: tracker._id.toString() }, body: { defaultModels: ['chatgpt', 'perplexity'] },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual((await AiTrackerPrompt.findById(listed._id).lean()).models.sort(), ['chatgpt', 'perplexity']);
    assert.deepEqual((await AiTrackerPrompt.findById(everything._id).lean()).models, []);
  });

  it('Google surfaces: ai_overview / ai_mode are valid engine ids, the tier engine cap still applies', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws, { defaultModels: ['chatgpt'] });
    const params = { monitorId: tracker._id.toString() };
    const ok = await call(aiTrackerController.updateMonitor, {
      workspace: ws, params, body: { defaultModels: ['chatgpt', 'ai_overview', 'ai_mode', 'bogus'] },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.body.tracker.defaultModels, ['chatgpt', 'ai_overview', 'ai_mode']);
    assert.equal(typeof ok.body.tracker.googleMarket?.label, 'string', 'the tracker state carries the Google market');

    const added = await call(aiTrackerController.addMonitorPrompt, {
      workspace: ws, params, body: { prompt: 'google only prompt', models: ['ai_mode', 'bogus'] },
    });
    assert.equal(added.statusCode, 201);
    assert.deepEqual((await AiTrackerPrompt.findById(added.body.id).lean()).models, ['ai_mode']);

    // Free allows 2 engines: three are refused.
    await TierConfig.create({ tier: 'free', displayName: 'Free', maxAiTrackerPlatforms: 2 });
    tierService.clearTierCache();
    const capped = await call(aiTrackerController.updateMonitor, {
      workspace: ws, params, body: { defaultModels: ['chatgpt', 'ai_overview', 'ai_mode'] },
    });
    assert.equal(capped.statusCode, 400);
    assert.equal(capped.body.code, 'PLATFORM_LIMIT');
  });

  it('setup stores the picked engines on its prompts, and the user gets an in-app notification when the first scan ends (M14)', { timeout: 90_000 }, async () => {
    const { orgId, ws } = await seedWorkspace();
    await creditService.grantGeneralCredits(orgId, 100, 'qa2 seed');
    vendorMock.script({
      chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
      perplexity: [{ ...vendorMock.jsonReply(perplexityFixture), repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
    });
    const userId = new mongoose.Types.ObjectId();
    const res = await call(aiTrackerController.setup, {
      workspace: ws, user: { userId: userId.toString() },
      body: { domain: 'suparank.com', prompts: ['first prompt', 'second prompt'], platforms: ['chatgpt'] },
    });
    assert.equal(res.statusCode, 201);
    const prompts = await AiTrackerPrompt.find({ trackerId: res.body.trackerId }).lean();
    assert.ok(prompts.every((p) => JSON.stringify(p.models) === JSON.stringify(['chatgpt'])), `models: ${prompts.map((p) => p.models)}`);
    await waitForScanToSettle(res.body.trackerId);
    let note = null;
    for (let i = 0; i < 50 && !note; i++) {
      note = await Notification.findOne({ userId, type: 'tracker.scan_ready' }).lean();
      if (!note) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(note, 'a tracker.scan_ready notification for the user who started the scan');
    assert.match(note.body, /2 of 2 prompts answered/);
    assert.equal(note.link, `/workspace/${ws.workspaceNumber}/ai-tracker?monitor=${res.body.trackerId}`);
  });
});

describe('H1: the backup analyzers (gate A test gap)', () => {
  const answer = 'Salesforce leads, then Pipedrive [pipedrive.com](https://www.pipedrive.com/en/pricing?utm_source=openai) and HubSpot.';
  const analysis = { brands: [{ name: 'Salesforce', mentions: 2 }, { name: 'Pipedrive', mentions: 3 }, { name: 'HubSpot', mentions: 1 }], citationUrls: ['https://www.pipedrive.com/en/pricing?utm_source=openai'], sentiment: { label: 'positive', score: 80 } };
  const openAiReply = (content) => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 10 }, model: 'gpt-4o-mini' });

  it('with no OpenRouter key, the OpenAI backup answers with Structured Outputs and the result is a real analysis', { timeout: 30_000 }, async () => {
    const savedKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      vendorMock.script({ chatgpt: [vendorMock.jsonReply(openAiReply(JSON.stringify(analysis)))] });
      const out = await engine.analyzeResponse(answer, 'best crm', 'pipedrive', 'pipedrive.com');
      assert.equal(out.fallback, undefined, 'not the regex fallback');
      // QA retest 2 (N2): the own brand's count is the places the prose names
      // it (once here; the [pipedrive.com] link is not a mention), not the
      // analyzer's 3. Order = first appearance in the text.
      assert.deepEqual(out.brandRanking.map((b) => [b.brandName, b.mentionCount]), [['Salesforce', 2], ['Pipedrive', 1], ['HubSpot', 1]]);
      assert.equal(out.rankMethod, 'text-order');
      assert.equal(out.position, 6, 'rank 2 of 3 on the 1-10 scale');
      assert.deepEqual(out.citedUrls, ['https://www.pipedrive.com/en/pricing']);
      const call = vendorMock.calls.find((c) => c.vendor === 'chatgpt');
      const body = JSON.parse(call.body);
      assert.match(call.url, /api\.openai\.com\/v1\/chat\/completions/);
      // Tracker 2.0 (T4, R11): gpt-6-luna, reasoning off, no temperature,
      // max_completion_tokens, json_schema (strict).
      assert.equal(body.model, 'gpt-6-luna');
      assert.equal(body.reasoning_effort, 'none');
      assert.equal('temperature' in body, false);
      assert.equal('max_tokens' in body, false);
      assert.equal(body.max_completion_tokens, 4096);
      assert.equal(body.response_format.type, 'json_schema');
      assert.equal(body.response_format.json_schema.strict, true);
      assert.match(body.messages[0].content, /List each brand ONCE/);
    } finally {
      process.env.OPENROUTER_API_KEY = savedKey;
    }
  });

  it('an exhausted OpenAI account is not retried; Gemini answers next', { timeout: 30_000 }, async () => {
    const savedKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    process.env.GEMINI_API_KEY = 'test-key';
    try {
      vendorMock.script({
        chatgpt: [{ status: 429, text: JSON.stringify({ error: { type: 'insufficient_quota', message: 'You have no credits remaining.' } }) }],
        gemini: [vendorMock.jsonReply({ candidates: [{ content: { parts: [{ text: JSON.stringify(analysis) }] } }], usageMetadata: {} })],
      });
      const out = await engine.analyzeResponse(answer, 'best crm', 'pipedrive', 'pipedrive.com');
      assert.equal(vendorMock.calls.filter((c) => c.vendor === 'chatgpt').length, 1, 'no retry on an exhausted account');
      assert.equal(out.brandRanking.length, 3, 'Gemini produced the analysis');
      const gem = JSON.parse(vendorMock.calls.find((c) => c.vendor === 'gemini').body);
      assert.equal(gem.generationConfig.responseMimeType, 'application/json');
    } finally {
      process.env.OPENROUTER_API_KEY = savedKey;
      delete process.env.GEMINI_API_KEY;
    }
  });

  it('JSON of the wrong shape is not an analysis (gate A9)', () => {
    assert.throws(() => engine.__test.parseAnalyzerOutput('[1,2]', 'pipedrive', 'pipedrive.com'));
    assert.throws(() => engine.__test.parseAnalyzerOutput('{"brands":"Pipedrive"}', 'pipedrive', 'pipedrive.com'));
    // A missing or null "brands" reads as "no brands" (no backup calls).
    assert.equal(engine.__test.parseAnalyzerOutput('{"citationUrls":[]}', 'pipedrive', 'pipedrive.com').mentioned, false);
    assert.equal(engine.__test.parseAnalyzerOutput('{"brands":null,"citationUrls":[]}', 'pipedrive', 'pipedrive.com').mentioned, false);
  });
});

describe('M15 / M13: citation URLs and the engines\' date line', () => {
  it('strips click-tracking parameters and fragments, keeps real query parameters', () => {
    const n = engine.normalizeCitationUrl;
    // Gate A12: the remaining pairs keep their encoding; client routes stay.
    assert.equal(n('https://a.com/login?next=/a&utm_source=x'), 'https://a.com/login?next=/a');
    assert.equal(n('https://app.example.com/#/pricing?utm_source=x'), 'https://app.example.com/#/pricing?utm_source=x');
    assert.equal(n('https://www.g2.com/categories/crm?utm_source=openai'), 'https://www.g2.com/categories/crm');
    assert.equal(n('https://zapier.com/blog/best-crm/?utm_source=openai&utm_medium=x#:~:text=Pipedrive'), 'https://zapier.com/blog/best-crm/');
    assert.equal(n('https://example.com/p?id=7&fbclid=abc&gclid=1'), 'https://example.com/p?id=7');
    assert.equal(n('not a url'), 'not a url');
  });

  it('the analyzer de-duplicates URLs that differ only by tracking parameters', () => {
    const out = engine.__test.parseAnalyzerOutput(JSON.stringify({
      brands: [{ name: 'Pipedrive', mentions: 1 }],
      citationUrls: ['https://www.pipedrive.com/en/pricing?utm_source=openai', 'https://www.pipedrive.com/en/pricing', 'https://g2.com/x#frag'],
      sentiment: null,
    }), 'pipedrive', 'pipedrive.com');
    assert.deepEqual(out.citedUrls, ['https://www.pipedrive.com/en/pricing', 'https://g2.com/x']);
    assert.equal(out.citationCount, 2);
  });

  it('every engine prompt starts with today\'s date', () => {
    const line = engine.__test.currentDateLine(new Date('2026-12-05T15:00:00Z'));
    assert.equal(line, "Today's date is December 5, 2026. Search for information that is current as of today.");
  });
});

// Google surfaces: engines this server cannot run (TRACKER_GOOGLE_ENGINES off,
// DataForSEO credentials set). A monitor made of them scanned nothing and
// showed no reason; an org-less workspace ignored the pick and saved all 6.
describe('Google surfaces: engines this server cannot run, and the org-less engine pick', () => {
  const GOOGLE_ENV = ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_GOOGLE_ENGINES'];
  let savedGoogleEnv;
  beforeEach(() => {
    savedGoogleEnv = Object.fromEntries(GOOGLE_ENV.map((k) => [k, process.env[k]]));
    process.env.DATAFORSEO_LOGIN = 'dfs-login';
    process.env.DATAFORSEO_PASSWORD = 'dfs-password';
    process.env.TRACKER_GOOGLE_ENGINES = 'off';
  });
  afterEach(() => {
    for (const k of GOOGLE_ENV) {
      if (savedGoogleEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedGoogleEnv[k];
    }
  });

  const freeMonthly = async () => {
    await TierConfig.create({ tier: 'free', displayName: 'Free', maxAiTrackerPlatforms: 2, maxAiTrackerMonitors: 5, maxAiTrackerPromptsPerMonth: 10, aiTrackerPromptLimitType: 'monthly' });
    tierService.clearTierCache();
  };
  const promptsUsed = (orgId) => UsageTracker.getCount(orgId, 'aiTrackerPromptsCreated', tierService.getPeriod('monthly'));
  const happyChatgpt = () => vendorMock.script({
    chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
    kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
  });

  for (const handler of ['setup', 'createMonitor']) {
    it(`${handler} with only the Google engines is refused (PLATFORM_UNAVAILABLE) and spends no prompt allowance`, { timeout: 30_000 }, async () => {
      const { orgId, ws } = await seedWorkspace();
      await freeMonthly();
      const res = await call(aiTrackerController[handler], {
        workspace: ws, user: { userId: new mongoose.Types.ObjectId().toString() },
        body: { domain: 'suparank.com', prompts: ['first prompt', 'second prompt'], platforms: ['ai_overview', 'ai_mode'] },
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.code, 'PLATFORM_UNAVAILABLE');
      assert.deepEqual(res.body.unavailable, ['ai_overview', 'ai_mode']);
      assert.equal(res.body.error, 'AI Overviews and AI Mode are turned off right now. Pick another engine.');
      assert.equal(await AiTracker.countDocuments({ workspaceId: ws._id }), 0, 'no monitor');
      assert.equal(await promptsUsed(orgId), 0, 'the prompt allowance is untouched');
    });

    it(`${handler} keeps a mixed pick as chosen (the Google engines start once they are turned back on)`, { timeout: 90_000 }, async () => {
      const { orgId, ws } = await seedWorkspace();
      await freeMonthly();
      happyChatgpt();
      const res = await call(aiTrackerController[handler], {
        workspace: ws, user: { userId: new mongoose.Types.ObjectId().toString() },
        body: { domain: 'suparank.com', prompts: ['first prompt', 'second prompt'], platforms: ['chatgpt', 'ai_overview'] },
      });
      assert.equal(res.statusCode, 201);
      const t = await waitForScanToSettle(res.body.trackerId || res.body.monitorId);
      assert.deepEqual(t.defaultModels, ['chatgpt', 'ai_overview']);
      assert.equal(await promptsUsed(orgId), 2);
      assert.equal(vendorMock.calls.filter((c) => c.vendor === 'dataforseo').length, 0, 'the Google engines did not run');
    });

    it(`${handler} in an org-less workspace stores the picked engines, not all 6`, { timeout: 90_000 }, async () => {
      const ws = await Workspace.create({
        workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(), organizationId: null, name: `QA2 personal ${wsCounter}`,
      });
      happyChatgpt();
      const res = await call(aiTrackerController[handler], {
        workspace: ws, user: { userId: new mongoose.Types.ObjectId().toString() },
        body: { domain: 'suparank.com', prompts: ['first prompt'], platforms: ['chatgpt'] },
      });
      assert.equal(res.statusCode, 201);
      const id = res.body.trackerId || res.body.monitorId;
      const t = await waitForScanToSettle(id);
      assert.deepEqual(t.defaultModels, ['chatgpt']);
      const prompts = await AiTrackerPrompt.find({ trackerId: id }).lean();
      assert.deepEqual(prompts.map((p) => p.models), [['chatgpt']]);
      // An org-less pick with no valid engine is refused like any other.
      const bad = await call(aiTrackerController[handler], {
        workspace: ws, user: {}, body: { domain: 'suparank.com', prompts: ['x'], platforms: ['bogus'] },
      });
      assert.equal(bad.statusCode, 400);
    });
  }

  it('updateTracker / updateMonitor refuse a list of only engines that cannot run, keep a mixed one', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const tracker = await seedTracker(ws, { defaultModels: ['chatgpt'] });
    for (const [handler, params] of [['updateTracker', {}], ['updateMonitor', { monitorId: tracker._id.toString() }]]) {
      const off = await call(aiTrackerController[handler], { workspace: ws, params, body: { defaultModels: ['ai_overview', 'ai_mode'] } });
      assert.equal(off.statusCode, 400, handler);
      assert.equal(off.body.code, 'PLATFORM_UNAVAILABLE');
      assert.deepEqual((await AiTracker.findById(tracker._id).lean()).defaultModels, ['chatgpt'], 'unchanged');
    }
    const mixed = await call(aiTrackerController.updateMonitor, {
      workspace: ws, params: { monitorId: tracker._id.toString() }, body: { defaultModels: ['chatgpt', 'ai_overview'] },
    });
    assert.equal(mixed.statusCode, 200);
    assert.deepEqual(mixed.body.tracker.defaultModels, ['chatgpt', 'ai_overview']);
  });

  it('the dashboard and the not-set-up 404 say which engines this server can run', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const none = await call(aiTrackerController.getTracker, { workspace: ws });
    assert.equal(none.statusCode, 404);
    assert.ok(Array.isArray(none.body.serverPlatformIds));
    assert.ok(none.body.serverPlatformIds.includes('chatgpt'));
    assert.ok(!none.body.serverPlatformIds.includes('ai_overview'));
    assert.equal(typeof none.body.googleMarket?.label, 'string');
    await seedTracker(ws, { defaultModels: ['chatgpt'] });
    const dash = await call(aiTrackerController.getTracker, { workspace: ws });
    assert.equal(dash.statusCode, 200);
    assert.deepEqual(dash.body.serverPlatformIds, none.body.serverPlatformIds);
  });

  it('a scan of a monitor whose engines are all turned off tells the user why; F4-19 (engines on, prompts skip them) stays quiet', { timeout: 30_000 }, async () => {
    const { ws } = await seedWorkspace();
    const lastGood = new Date(Date.now() - 3 * HOUR);
    const google = await seedTracker(ws, { scanStatus: 'pending', defaultModels: ['ai_overview', 'ai_mode'], lastScanAt: lastGood });
    await AiTrackerPrompt.create({ trackerId: google._id, prompt: 'google prompt', models: ['ai_overview', 'ai_mode'] });
    await aiTrackerController.executeScan(google._id, null, { force: true, bill: false, trigger: 'refresh_all' });
    const t = await AiTracker.findById(google._id).lean();
    assert.equal(t.scanStatus, 'ready');
    assert.equal(t.scanError, 'The AI engines this monitor uses are not available right now. Nothing was charged.');
    assert.equal(t.lastScanAt.getTime(), lastGood.getTime(), 'not a scan');
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'dataforseo').length, 0);

    // F4-19: the monitor's engine runs here, but its only prompt asks for another one.
    const f419 = await seedTracker(ws, { scanStatus: 'pending', defaultModels: ['chatgpt'], lastScanAt: lastGood });
    await AiTrackerPrompt.create({ trackerId: f419._id, prompt: 'perplexity only prompt', models: ['perplexity'] });
    await aiTrackerController.executeScan(f419._id, null, { force: true, bill: false, trigger: 'refresh_all' });
    const q = await AiTracker.findById(f419._id).lean();
    assert.equal(q.scanStatus, 'ready');
    assert.equal(q.scanError, null);
  });
});
