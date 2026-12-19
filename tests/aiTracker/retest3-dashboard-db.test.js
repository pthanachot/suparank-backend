'use strict';
/**
 * QA Retest 3, lane B, through the real handlers and a real Mongo
 * (helpers/db): the report's "Pipedrive AI Visibility" monitor (pipedrive.com)
 * with its 6 Dec scan (analyzer order, split names) and the 7 Dec 21:51 scan
 * (text order), answers stored like production.
 *  - GET monitor: T1 change list (own items first, the Perplexity rank drop,
 *    the rule items, no "HubSpot gained 8"), T4 names, R1 rank fields,
 *    T13 recordedValue + pausedPromptCount, R13 own tracked rows dropped.
 *  - recordFullScanMetrics: `recorded` written as the headline; the summary.
 *  - POST competitors: 400 OWN_BRAND, 409 ALREADY_TRACKED (case aware).
 *  - GET monitors: `visibility`; scan status: progress fields.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
// Engine keys so the mocked vendors run (helpers/vendorMock answers them).
process.env.CHATGPT_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
const db = require('./helpers/db');
const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const AiTrackerCompetitor = require('../../src/models/AiTrackerCompetitor');
const controller = require('../../src/controllers/aiTrackerController');

const { recordFullScanMetrics } = controller.__test;

let wsCounter = 873000;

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

async function seedReportMonitor() {
  const ws = await Workspace.create({
    workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
    organizationId: new mongoose.Types.ObjectId(), name: `Retest3 ${wsCounter}`,
  });
  const tracker = await AiTracker.create({
    workspaceId: ws._id, domain: 'pipedrive.com', name: `Pipedrive AI Visibility ${wsCounter}`,
    defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready',
  });
  const now = Date.now();
  const mk = (prompt, extra = {}) => AiTrackerPrompt.create({ trackerId: tracker._id, prompt, lastScannedAt: new Date(now - 60 * 60 * 1000), ...extra });
  const pCrm = await mk('best CRM software for sales teams');
  const pAlt = await mk('best Pipedrive alternatives');
  const pPaused = await mk('pipedrive pricing', { active: false });

  const crmChat = 'For most sales teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline. **Salesforce** fits large teams.';
  const altChat = 'The best Pipedrive alternatives are **HubSpot**, **Zoho** and **Freshsales**.';
  const altPpx = 'Top alternatives to Pipedrive include **Salesforce**, **HubSpot** and **Close**.';
  const old = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
    startedAt: new Date(now - 25 * 60 * 60 * 1000), completedAt: new Date(now - 24 * 60 * 60 * 1000),
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 4, aiResponse: crmChat, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
        plat('perplexity', {
          mentioned: true, position: 1,
          aiResponse: 'For sales teams, **Pipedrive** is the strongest pick. **HubSpot** offers a free CRM. **Salesforce** suits large enterprises. **Zoho CRM** is affordable. **Close** is built for calling. **Attio** is flexible. **Copper** works inside Google Workspace.',
          brandRanking: brands('Pipedrive*', 'HubSpot', 'Salesforce', 'Zoho CRM', 'Close', 'Attio', 'Copper'),
        }),
      ] },
      { promptId: pAlt._id, prompt: pAlt.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 1, aiResponse: altChat, brandRanking: brands('Pipedrive*', 'HubSpot', 'Zoho', 'Freshsales') }),
        plat('perplexity', { mentioned: true, position: 1, aiResponse: altPpx, brandRanking: brands('Pipedrive*', 'Salesforce', 'HubSpot', 'Close') }),
      ] },
      { promptId: pPaused._id, prompt: pPaused.prompt, platforms: [
        plat('chatgpt', { aiResponse: 'Plans start at 14 USD.', brandRanking: [] }),
      ] },
    ],
    competitorResults: [
      { competitorId: new mongoose.Types.ObjectId(), name: 'Pipedrive', isOwn: true, mentions: 4, citations: 0, visibility: 100 },
      { competitorId: new mongoose.Types.ObjectId(), name: 'HubSpot', isOwn: false, mentions: 19, citations: 0, visibility: 100 },
      { competitorId: new mongoose.Types.ObjectId(), name: 'HubSpot CRM', isOwn: false, mentions: 8, citations: 0, visibility: 50 },
      { competitorId: new mongoose.Types.ObjectId(), name: 'HubSpot Sales Hub', isOwn: false, mentions: 3, citations: 0, visibility: 25 },
    ],
  });
  const latest = await AiTrackerScan.create({
    trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
    startedAt: new Date(now - 20 * 60 * 1000), completedAt: new Date(now - 5 * 60 * 1000),
    results: [
      { promptId: pCrm._id, prompt: pCrm.prompt, platforms: [
        plat('chatgpt', { mentioned: true, position: 4, rank: 2, rankTotal: 3, rankMethod: 'text-order', aiResponse: crmChat, brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce') }),
        plat('perplexity', {
          mentioned: true, position: 3, rank: 2, rankTotal: 7, rankMethod: 'text-order',
          aiResponse: '**HubSpot** leads for sales teams. **Pipedrive** is the best pipeline tool. **Salesforce** suits large enterprises. **Zoho** is affordable. **Close** is built for calling. **Attio** is flexible. **Copper** works inside Google Workspace.',
          brandRanking: brands('HubSpot', 'Pipedrive*', 'Salesforce', 'Zoho', 'Close', 'Attio', 'Copper'),
        }),
      ] },
      { promptId: pAlt._id, prompt: pAlt.prompt, platforms: [
        plat('chatgpt', { rankMethod: 'text-order', aiResponse: altChat, brandRanking: brands('HubSpot', 'Zoho', 'Freshsales') }),
        plat('perplexity', { rankMethod: 'text-order', aiResponse: altPpx, brandRanking: brands('Salesforce', 'HubSpot', 'Close') }),
      ] },
    ],
    competitorResults: [
      { competitorId: new mongoose.Types.ObjectId(), name: 'pipedrive', isOwn: true, mentions: 2, citations: 0, visibility: 50 },
      { competitorId: new mongoose.Types.ObjectId(), name: 'HubSpot', isOwn: false, mentions: 27, citations: 0, visibility: 100 },
    ],
  });
  return { ws, tracker, old, latest, pCrm, pAlt, pPaused };
}

const vendorMock = require('./helpers/vendorMock');
const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');
const Notification = require('../../src/models/Notification');

before(async () => {
  await db.connect();
  await db.clear();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

describe('executeScan records the full scan and reports progress (T13, UX5)', () => {
  it('writes `recorded`, the per-prompt progress and a notification with the score', { timeout: 90_000 }, async () => {
    vendorMock.script({
      chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
    });
    const ws = await Workspace.create({
      workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
      organizationId: new mongoose.Types.ObjectId(), name: `Retest3 scan ${wsCounter}`,
    });
    const tracker = await AiTracker.create({ workspaceId: ws._id, domain: 'suparank.com', name: `Scan ${wsCounter}`, defaultModels: ['chatgpt'], scanStatus: 'ready' });
    await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'first prompt', models: ['chatgpt'] });
    await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'second prompt', models: ['chatgpt'] });
    await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'paused prompt', models: ['chatgpt'], active: false });
    const userId = new mongoose.Types.ObjectId();
    await controller.executeScan(tracker._id, userId, { force: true, bill: false, trigger: 'manual' });

    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, status: 'ready' }).lean();
    assert.ok(scan && scan.recorded, 'the full scan records its headline numbers');
    assert.equal(scan.recorded.promptCount, 2);
    assert.equal(scan.recorded.pausedCount, 1);
    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(scan.recorded.visibility, dash.body.metrics.visibility);
    assert.equal(dash.body.trendData[dash.body.trendData.length - 1].recordedValue, scan.recorded.visibility);

    const t = await AiTracker.findById(tracker._id).lean();
    assert.deepEqual([t.scanPromptsDone, t.scanPromptsTotal], [2, 2]);
    assert.ok(t.scanStartedAt instanceof Date);

    let note = null;
    for (let i = 0; i < 50 && !note; i++) {
      note = await Notification.findOne({ userId, type: 'tracker.scan_ready' }).lean();
      if (!note) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(note);
    assert.match(note.body, new RegExp(`2 of 2 prompts answered\\. Visibility ${scan.recorded.visibility}/100\\.`));
  });
});

describe('GET monitor after the first text-order scan (the report\'s 21:51 state)', () => {
  it('serves the T1 change list, real ranks, recorded trend values and drops own tracked rows', { timeout: 60_000 }, async () => {
    const { ws, tracker, pCrm, pAlt } = await seedReportMonitor();
    // R13: rows tracked before the own brand was refused.
    await AiTrackerCompetitor.create({ trackerId: tracker._id, name: 'pipedrive.com', isOwn: false });
    await AiTrackerCompetitor.create({ trackerId: tracker._id, name: 'pipedrive', isOwn: false });

    const res = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(res.statusCode, 200);
    const body = res.body;

    const lines = body.changes.map((c) => `${c.own ? 'own' : '---'} ${c.type}${c.kind ? `/${c.kind}` : ''}: ${c.detail}`);
    // Test report v3 (H1): "best Pipedrive alternatives" names the brand only
    // as the subject on EVERY engine, and stored scans are read the same way,
    // so its 6 Dec answers no longer count a mention either: nothing is lost
    // there. The two "own lost/rule ... only the subject" items encoded the
    // old read (a stored mention on that prompt still counted).
    assert.deepEqual(lines.slice(0, 1), [
      'own declined: Rank dropped on Perplexity: 1st → 2nd of 7, now behind HubSpot',
    ]);
    assert.ok(!lines.some((l) => /lost\/rule/.test(l)), lines.join('\n'));
    assert.ok(!lines.some((l) => /HubSpot gained/.test(l)), lines.join('\n'));
    assert.equal(body.changes[0].promptId, pCrm._id.toString());

    // R1 / T6: rank fields and the subject-only flag on the rows.
    const crm = body.trackedPrompts.find((p) => p.id === pCrm._id.toString());
    const ppx = crm.platforms.find((p) => p.platformId === 'perplexity');
    assert.deepEqual([ppx.rank, ppx.rankTotal, ppx.ownSubjectOnly], [2, 7, false]);
    const alt = body.trackedPrompts.find((p) => p.id === pAlt._id.toString());
    assert.ok(alt.platforms.every((p) => p.ownSubjectOnly === true && p.rank === null));
    // Test report v3 (H1): 6 Dec is read with the subject-only rule too (it
    // was "mentioned, not cited" = 0), so neither point has a mention: gaps.
    assert.deepEqual(alt.citationHistory, [null, null]);
    // Average real rank of the newest point: ChatGPT 2nd, Perplexity 2nd.
    assert.equal(body.metrics.averagePosition, 2);
    assert.equal(crm.positionHistory[crm.positionHistory.length - 1], 2);

    // T13: one paused prompt; every point carries the recorded value.
    assert.equal(body.pausedPromptCount, 1);
    assert.ok(body.trendData.every((p) => Number.isFinite(p.recordedValue)));

    // R13: the own brand appears once, and no tracked row is the own domain.
    assert.equal(body.competitors.filter((c) => c.isOwn).length, 1);
    assert.ok(!body.competitors.some((c) => /pipedrive/i.test(c.name) && !c.isOwn));

    // GET scan-details for the newest scan: the same list as the dashboard.
    const details = await call(controller.getScanDetails, { workspace: ws, params: { monitorId: tracker._id.toString() }, query: { scanId: body.trendData[body.trendData.length - 1].scanId } });
    assert.equal(details.statusCode, 200);
    assert.deepEqual(details.body.changes.map((c) => c.detail), body.changes.map((c) => c.detail));
    assert.equal(body.trendData[body.trendData.length - 1].changeCount, details.body.changes.length);
  });

  it('a finished full scan records its headline numbers and the notification summary', { timeout: 60_000 }, async () => {
    const { ws, tracker, latest, old } = await seedReportMonitor();
    const summary = await recordFullScanMetrics(tracker, latest._id);
    const stored = await AiTrackerScan.findById(latest._id).lean();
    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(stored.recorded.visibility, dash.body.metrics.visibility);
    assert.equal(stored.recorded.pausedCount, 1);
    assert.equal(stored.recorded.promptCount, 2);
    assert.equal(summary.topChange.detail, 'Rank dropped on Perplexity: 1st → 2nd of 7, now behind HubSpot');
    // Pausing a prompt later does not move the recorded point.
    await AiTrackerPrompt.updateMany({ trackerId: tracker._id }, { $set: { active: false } });
    await AiTrackerPrompt.updateOne({ trackerId: tracker._id, prompt: 'best CRM software for sales teams' }, { $set: { active: true } });
    const after = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const point = after.body.trendData.find((p) => p.scanId === latest._id.toString());
    assert.equal(point.recordedValue, stored.recorded.visibility);
    assert.equal(after.body.pausedPromptCount, 2);
    // An older scan is not the newest: nothing recorded.
    assert.equal(await recordFullScanMetrics(tracker, old._id), null);
  });
});

describe('POST competitors refuses the own brand and second spellings (R13/R14)', () => {
  it('400 OWN_BRAND for the brand or domain, 409 ALREADY_TRACKED for another spelling', { timeout: 30_000 }, async () => {
    const { ws, tracker } = await seedReportMonitor();
    const req = (name) => ({ workspace: ws, params: { monitorId: tracker._id.toString() }, body: { name } });
    const own = await call(controller.addMonitorCompetitor, req('pipedrive.com'));
    assert.equal(own.statusCode, 400);
    assert.equal(own.body.code, 'OWN_BRAND');
    assert.equal(own.body.error, 'pipedrive.com is your own brand. It already shows as Pipedrive (you).');
    assert.equal((await call(controller.addMonitorCompetitor, req('Pipedrive'))).body.code, 'OWN_BRAND');

    const first = await call(controller.addMonitorCompetitor, req('Salesflare'));
    assert.equal(first.statusCode, 201);
    const dup = await call(controller.addMonitorCompetitor, req('salesflare'));
    assert.equal(dup.statusCode, 409);
    assert.deepEqual(dup.body, { error: 'Salesflare is already pinned.', code: 'ALREADY_TRACKED' });
    const alias = await call(controller.addMonitorCompetitor, req('Salesflare CRM'));
    assert.equal(alias.statusCode, 409);
    assert.equal(await AiTrackerCompetitor.countDocuments({ trackerId: tracker._id }), 1);
  });
});

describe('GET monitors and scan status (UX4/UX5)', () => {
  it('monitor cards carry the score; scan status carries per-prompt progress while running', { timeout: 30_000 }, async () => {
    const { ws, tracker, old, latest } = await seedReportMonitor();
    // UX audit (D1): a recorded score counts only at the current score version
    // (test report v3: read from the module; the literal 2 became an older
    // method when H1 moved SCORE_VERSION to 3).
    const currentVersion = require('../../src/services/aiTrackerVisibility').SCORE_VERSION;
    await AiTrackerScan.updateOne({ _id: latest._id }, { $set: { recorded: { visibility: 61, scoreVersion: currentVersion } } });
    await AiTrackerScan.updateOne({ _id: old._id }, { $set: { recorded: { visibility: 65, scoreVersion: currentVersion } } });
    const empty = await AiTracker.create({ workspaceId: ws._id, domain: 'example.com', name: 'No scans yet', defaultModels: ['chatgpt'] });
    const list = await call(controller.listMonitors, { workspace: ws });
    const byId = new Map(list.body.monitors.map((m) => [m.id, m]));
    assert.equal(byId.get(tracker._id.toString()).visibility, 61);
    assert.equal(byId.get(empty._id.toString()).visibility, null);
    // UX audit M17: the card's score trend (recorded, oldest first) and its
    // freshness inputs; additive fields.
    const card = byId.get(tracker._id.toString());
    assert.deepEqual([card.scoreHistory, card.visibilityDelta], [[65, 61], -4]);
    assert.deepEqual([byId.get(empty._id.toString()).scoreHistory, byId.get(empty._id.toString()).visibilityDelta], [[], null]);
    assert.equal(typeof card.scheduled, 'boolean');
    assert.equal(card.scanCadence, card.scheduled ? 'weekly' : 'manual');
    assert.deepEqual([card.nextScanAt, card.scanError, card.scanPromptsDone, card.scanPromptsTotal], [null, null, null, null]);
    // At most 8 points, newest last.
    for (let i = 0; i < 9; i++) {
      await AiTrackerScan.create({ trackerId: empty._id, status: 'ready', trigger: 'refresh_all', startedAt: new Date(Date.now() - (20 - i) * 3600_000), completedAt: new Date(Date.now() - (20 - i) * 3600_000), recorded: { visibility: 40 + i, scoreVersion: currentVersion }, results: [] });
    }
    const capped = (await call(controller.listMonitors, { workspace: ws })).body.monitors.find((m) => m.id === empty._id.toString());
    assert.deepEqual(capped.scoreHistory, [41, 42, 43, 44, 45, 46, 47, 48]);
    assert.equal(capped.visibilityDelta, 1);
    // A scan from before scores were recorded: computed from its answers.
    await AiTrackerScan.updateOne({ _id: latest._id }, { $unset: { recorded: 1 } });
    const legacy = await call(controller.listMonitors, { workspace: ws });
    const legacyCard = legacy.body.monitors.find((m) => m.id === tracker._id.toString());
    assert.ok(Number.isFinite(legacyCard.visibility));
    // Review fix (M17/D1): the trend too is computed from the answers, as the
    // dashboard chart computes it; it is served only when it ends with the
    // card's score (a paused prompt's answer can make the two differ).
    const legacyDash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(legacyCard.visibility, legacyDash.body.metrics.visibility);
    const chart = legacyDash.body.trendData.map((p) => p.recordedValue);
    assert.deepEqual(legacyCard.scoreHistory, chart[chart.length - 1] === legacyCard.visibility ? chart : []);

    const startedAt = new Date();
    await AiTracker.updateOne({ _id: tracker._id }, { $set: { scanStatus: 'scanning', scanPromptsDone: 2, scanPromptsTotal: 5, scanStartedAt: startedAt } });
    const status = await call(controller.getMonitorScanStatus, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.deepEqual([status.body.promptsDone, status.body.promptsTotal, status.body.startedAt], [2, 5, startedAt.toISOString()]);
    const doc = await AiTracker.findById(tracker._id);
    assert.deepEqual([doc.toTrackerState().scanPromptsDone, doc.toTrackerState().scanPromptsTotal], [2, 5]);
    await AiTracker.updateOne({ _id: tracker._id }, { $set: { scanStatus: 'ready' } });
    const idle = await call(controller.getMonitorScanStatus, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.deepEqual([idle.body.promptsDone, idle.body.promptsTotal, idle.body.startedAt], [null, null, null]);
  });
});

describe('Fix round (VERIFY-1 #7, VERIFY-3 #5, #7)', () => {
  it('VERIFY-3 #5: a brand tracked twice before R14 shows as one row', { timeout: 60_000 }, async () => {
    const { ws, tracker } = await seedReportMonitor();
    await AiTrackerCompetitor.create({ trackerId: tracker._id, name: 'Salesflare', isOwn: false });
    await AiTrackerCompetitor.create({ trackerId: tracker._id, name: 'salesflare', isOwn: false });
    const res = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    const rows = res.body.competitors.filter((c) => /salesflare/i.test(c.name));
    assert.deepEqual(rows.map((c) => [c.name, c.isTracked]), [['Salesflare', true]]);
  });

  it('VERIFY-1 #7: prompt history names brands as the competitor table does', { timeout: 60_000 }, async () => {
    const { ws, tracker, pCrm, latest } = await seedReportMonitor();
    // The table spells the brand "monday.com"; this answer's list says "monday".
    await AiTrackerScan.updateOne({ _id: latest._id }, { $push: { competitorResults: { competitorId: new mongoose.Types.ObjectId(), name: 'monday.com', isOwn: false, mentions: 3, citations: 0, visibility: 10 } } });
    await AiTrackerScan.updateOne(
      { _id: latest._id, 'results.promptId': pCrm._id },
      { $push: { 'results.$.platforms.0.brandRanking': { brandName: 'monday', isTargetBrand: false, mentionCount: 1 } }, $set: { 'results.$.platforms.0.aiResponse': 'For most sales teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline. **Salesforce** fits large teams. **monday** is visual.' } },
    );
    const res = await call(controller.getPromptHistory, { workspace: ws, params: { monitorId: tracker._id.toString(), promptId: pCrm._id.toString() }, query: {} });
    assert.equal(res.statusCode, 200);
    const chat = res.body.entries[0].platforms.find((p) => p.platformId === 'chatgpt');
    assert.ok(chat.brandRanking.some((b) => b.brandName === 'monday.com'), JSON.stringify(chat.brandRanking));
  });

  it('VERIFY-3 #7: queuing a scan clears the previous run\'s progress', { timeout: 90_000 }, async () => {
    vendorMock.script({
      chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
    });
    const ws = await Workspace.create({
      workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(),
      organizationId: new mongoose.Types.ObjectId(), name: `Retest3 pending ${wsCounter}`,
    });
    // A finished run left "5 of 5" behind; the first scan never delivered (free re-run).
    const tracker = await AiTracker.create({
      workspaceId: ws._id, domain: 'suparank.com', name: `Pending ${wsCounter}`, defaultModels: ['chatgpt'], scanStatus: 'ready',
      scanPromptsDone: 5, scanPromptsTotal: 5, scanStartedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    const first = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'first prompt', models: ['chatgpt'] });
    let seen = null;
    const realUpdate = AiTracker.findByIdAndUpdate.bind(AiTracker);
    AiTracker.findByIdAndUpdate = async (id, update, ...rest) => {
      if (!seen && update?.$set?.scanStatus === 'pending') seen = { ...update.$set };
      return realUpdate(id, update, ...rest);
    };
    try {
      const res = await call(controller.triggerMonitorScan, { workspace: ws, user: { userId: new mongoose.Types.ObjectId().toString() }, params: { monitorId: tracker._id.toString() }, body: {} });
      assert.equal(res.statusCode, 200);
    } finally {
      AiTracker.findByIdAndUpdate = realUpdate;
    }
    // UX audit H6: the old "5 of 5" is replaced by THIS run's start ("0 of 1
    // prompts", its prompt queued, no engine counts), not by nulls (which
    // showed "0%" until the engine reached step 6).
    assert.deepEqual([seen.scanPromptsDone, seen.scanPromptsTotal], [0, 1]);
    assert.ok(seen.scanStartedAt instanceof Date);
    assert.deepEqual(seen.scanPromptIds.map(String), [first._id.toString()]);
    assert.deepEqual(seen.platformStatuses, []);
    for (let i = 0; i < 300; i++) {
      const t = await AiTracker.findById(tracker._id).lean();
      if (!['pending', 'scanning'].includes(t.scanStatus)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
});
