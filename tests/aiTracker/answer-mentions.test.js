'use strict';
/**
 * UX audit (Dec 2026, H8): measured mention spans per served answer.
 *  - answerMentionSpans: the rank's own rules (prose only, word boundaries,
 *    capitalised competitors, "alternatives to X" not counted, Thai).
 *  - mentionSpansOf: `b` indexes the served list; served spellings found.
 *  - The three payloads that send answer text carry `mentions` (dashboard,
 *    scan details, prompt history; history also gains rankMethod).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { answerMentionSpans } = require('../../src/services/aiTrackerScanEngine');
const { mentionSpansOf } = require('../../src/services/aiTrackerView');

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const textOf = (answer, s) => answer.substr(s.at, s.len);

describe('answerMentionSpans', () => {
  it('own counted span, and counted:false for "alternatives to Pipedrive"', () => {
    const a = 'Pipedrive is the best. Teams also look at alternatives to Pipedrive.';
    const spans = answerMentionSpans(a, brands('Pipedrive*'), 'pipedrive');
    assert.equal(spans.length, 2);
    assert.deepEqual(spans[0], { at: 0, len: 9, b: 0, own: true, counted: true });
    assert.equal(spans[1].counted, false);
    assert.equal(textOf(a, spans[1]), 'Pipedrive');
  });

  it('own brand absent from the list (subject only) gets b -1', () => {
    const a = 'The best Pipedrive alternatives are HubSpot and Zoho.';
    const spans = answerMentionSpans(a, brands('HubSpot', 'Zoho'), 'pipedrive');
    const own = spans.find((s) => s.own);
    assert.deepEqual([own.b, own.counted], [-1, false]);
    assert.deepEqual(spans.filter((s) => !s.own).map((s) => [textOf(a, s), s.b]), [['HubSpot', 0], ['Zoho', 1]]);
  });

  it('the competitor "Close" is not found in "close the deal"', () => {
    const a = 'Pipedrive helps you close the deal. Close is built for calling.';
    const spans = answerMentionSpans(a, brands('Pipedrive*', 'Close'), 'pipedrive');
    const close = spans.filter((s) => s.b === 1);
    assert.equal(close.length, 1);
    assert.equal(textOf(a, close[0]), 'Close');
    assert.equal(close[0].at, a.indexOf('Close is'));
  });

  it('a domain link label and bare URLs give no spans; a worded link label does, at its offset', () => {
    const a = 'See [attio.com](https://attio.com/crm) and https://www.hubspot.com/pricing or [HubSpot](https://hubspot.com).';
    const spans = answerMentionSpans(a, brands('Attio', 'HubSpot'), 'pipedrive');
    assert.equal(spans.filter((s) => s.b === 0).length, 0, 'attio.com is a cited source, not a mention');
    const hub = spans.filter((s) => s.b === 1);
    assert.equal(hub.length, 1);
    assert.equal(hub[0].at, a.indexOf('[HubSpot]') + 1);
    assert.equal(textOf(a, hub[0]), 'HubSpot');
  });

  it('"Pipedriveเป็น" matches; a Thai brand matches as a substring and ends after its marks', () => {
    const a = 'Pipedriveเป็นซีอาร์เอ็มที่ดี และ ไทยเครดิต ก็ดี';
    const spans = answerMentionSpans(a, brands('Pipedrive*', 'ไทยเครดิต'), 'pipedrive');
    const own = spans.find((s) => s.own);
    assert.equal(textOf(a, own), 'Pipedrive');
    assert.equal(own.counted, true);
    const t = spans.find((s) => s.b === 1);
    assert.ok(t, JSON.stringify(spans));
    assert.equal(t.at, a.indexOf('ไทยเครดิต'));
    assert.equal(textOf(a, t), 'ไทยเครดิต');
    // A spelling that stops on ด: the span runs on over the vowel mark ิ,
    // so a highlight never splits a grapheme.
    const b = 'ใช้ ไทยเครดิต';
    const marked = answerMentionSpans(b, brands('ไทยเครด'), 'pipedrive')[0];
    assert.equal(b.substr(marked.at, marked.len), 'ไทยเครดิ');
  });

  it('overlaps keep the longest span, then the own brand first', () => {
    const a = 'HubSpot Sales Hub beats Sales Hub alone.';
    const spans = answerMentionSpans(a, brands('HubSpot Sales Hub', 'HubSpot'), 'pipedrive');
    assert.equal(textOf(a, spans[0]), 'HubSpot Sales Hub');
    assert.equal(spans[0].b, 0);
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i].at >= spans[i - 1].at + spans[i - 1].len, 'no overlap');
    const tie = answerMentionSpans('Monday is great.', brands('Monday*', 'Monday'), 'monday');
    assert.equal(tie.length, 1);
    assert.equal(tie[0].own, true);
  });

  it('every span reads its term in the raw answer, case-insensitively', () => {
    const a = '# Picks\n\n1. **HubSpot**: free start.\n2. **Pipedrive**: pipelines ([pipedrive.com](https://pipedrive.com)).\n| CRM | Note |\n|---|---|\n| Zoho CRM | cheap |\n\nPIPEDRIVE again.';
    const list = brands('HubSpot', 'Pipedrive*', 'Zoho CRM');
    const spans = answerMentionSpans(a, list, 'pipedrive');
    const names = { 0: ['hubspot'], 1: ['pipedrive'], 2: ['zoho crm', 'zoho'] };
    for (const s of spans) {
      const idx = s.own ? 1 : s.b;
      assert.ok(names[idx].includes(textOf(a, s).toLowerCase()), `${textOf(a, s)} for ${idx}`);
    }
    assert.equal(spans.filter((s) => s.own).length, 2, 'the cited pipedrive.com label is not a mention');
  });

  it('returns [] for empty or non-string text, and caps the list', () => {
    assert.deepEqual(answerMentionSpans('', brands('HubSpot'), 'pipedrive'), []);
    assert.deepEqual(answerMentionSpans(null, brands('HubSpot'), 'pipedrive'), []);
    const many = Array.from({ length: 900 }, () => 'HubSpot').join(' ');
    assert.equal(answerMentionSpans(many, brands('HubSpot'), 'pipedrive').length, 400);
  });
});

describe('mentionSpansOf', () => {
  it('b indexes the served list, the served spelling is searched, errors give []', () => {
    const plat = { platformId: 'chatgpt', aiResponse: 'monday.com and Pipedrive lead.', brandRanking: brands('monday', 'Pipedrive*') };
    const spans = mentionSpansOf(plat, 'pipedrive', (n) => (n === 'monday' ? 'monday.com' : n));
    assert.deepEqual(spans.map((s) => [plat.aiResponse.substr(s.at, s.len), s.b]), [['monday.com', 0], ['Pipedrive', 1]]);
    assert.deepEqual(mentionSpansOf({ ...plat, error: true }, 'pipedrive'), []);
    assert.deepEqual(mentionSpansOf({ ...plat, aiResponse: '' }, 'pipedrive'), []);
    // Memoized results are copies.
    const again = mentionSpansOf(plat, 'pipedrive', (n) => (n === 'monday' ? 'monday.com' : n));
    again[0].at = 99;
    assert.equal(mentionSpansOf(plat, 'pipedrive', (n) => (n === 'monday' ? 'monday.com' : n))[0].at, 0);
  });
});

/* ── The three payloads, through the real handlers and an in-memory Mongo ── */

const mongoose = require('mongoose');
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const db = require('./helpers/db');
const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const controller = require('../../src/controllers/aiTrackerController');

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

describe('payloads carry mentions', () => {
  before(async () => { await db.connect(); await db.clear(); }, { timeout: 300_000 });
  after(async () => { await db.disconnect(); });

  // Review fix (performance): spans are measured only where one prompt's
  // answers are shown (the prompt history, which the answer view reads), not
  // for every prompt x engine of the dashboard or a scan's details.
  it('prompt history serves mention spans (and rankMethod); the dashboard and scan details do not', { timeout: 60_000 }, async () => {
    const ws = await Workspace.create({
      workspaceNumber: 884001, userId: new mongoose.Types.ObjectId(),
      organizationId: new mongoose.Types.ObjectId(), name: 'H8 spans',
    });
    const tracker = await AiTracker.create({ workspaceId: ws._id, domain: 'pipedrive.com', name: 'H8', defaultModels: ['chatgpt'], scanStatus: 'ready' });
    const p = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'best CRM software', lastScannedAt: new Date(Date.now() - 60 * 60 * 1000) });
    const answer = 'For most teams **HubSpot** is the easiest start. **Pipedrive** has the clearest pipeline ([pipedrive.com](https://pipedrive.com)).';
    const scan = await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
      startedAt: new Date(Date.now() - 10 * 60 * 1000), completedAt: new Date(Date.now() - 5 * 60 * 1000),
      results: [{ promptId: p._id, prompt: p.prompt, platforms: [{
        platformId: 'chatgpt', mentioned: true, cited: true, error: false, position: 4, rank: 2, rankTotal: 2, rankMethod: 'text-order',
        citedUrls: ['https://pipedrive.com'], citationCount: 1, aiResponse: answer,
        brandRanking: brands('HubSpot', 'Pipedrive*'),
      }] }],
      competitorResults: [{ competitorId: new mongoose.Types.ObjectId(), name: 'HubSpot', isOwn: false, mentions: 1, citations: 0, visibility: 100 }],
    });
    const expectSpans = (plat, where) => {
      assert.ok(Array.isArray(plat.mentions), `${where}: mentions`);
      const shown = plat.mentions.map((s) => [plat.aiResponse.substr(s.at, s.len), s.b, !!s.own, s.counted ?? null]);
      assert.deepEqual(shown, [['HubSpot', 0, false, null], ['Pipedrive', 1, true, true]], where);
      for (const s of plat.mentions) if (s.b >= 0) assert.ok(plat.brandRanking[s.b], `${where}: b indexes brandRanking`);
    };

    const dash = await call(controller.getMonitor, { workspace: ws, params: { monitorId: tracker._id.toString() } });
    assert.equal(dash.statusCode, 200);
    assert.equal(dash.body.trackedPrompts[0].platforms[0].aiResponse, answer);
    assert.equal(dash.body.trackedPrompts[0].platforms[0].mentions, undefined, 'dashboard: no spans');

    const details = await call(controller.getScanDetails, { workspace: ws, params: { monitorId: tracker._id.toString() }, query: { scanId: scan._id.toString() } });
    assert.equal(details.statusCode, 200);
    assert.equal(details.body.promptPlatforms[p._id.toString()][0].mentions, undefined, 'scan details: no spans');

    const hist = await call(controller.getPromptHistory, { workspace: ws, params: { monitorId: tracker._id.toString(), promptId: p._id.toString() }, query: {} });
    assert.equal(hist.statusCode, 200);
    const hp = hist.body.entries[0].platforms[0];
    expectSpans(hp, 'history');
    assert.equal(hp.rankMethod, 'text-order');
  });
});
