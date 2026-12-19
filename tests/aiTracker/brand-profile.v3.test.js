'use strict';
/**
 * Test report v3 (lane G): M7 (website field case), UX #2 "Confirm your
 * brand" (contract 5: brandAliases, ownDomains, ignoreNames, ignoreDomains)
 * and contract 2 (POST …/own-domains, "This is my site").
 *  - pure: services/aiTrackerBrandProfile (normalisers, caps, the profile in
 *    scope during a scan, look-alikes, read-time citation credit);
 *  - analyzer: parseAnalyzerOutput / urlMatchesDomain with a profile in scope
 *    (the tester's AceQuiz strings);
 *  - DB: updateMonitor, the own-domains endpoint, the dashboard and the
 *    monitor list through the real handlers and a real Mongo (helpers/db).
 * Run: node --test tests/aiTracker/brand-profile.v3.test.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const bp = require('../../src/services/aiTrackerBrandProfile');

const ACEQUIZ = {
  domain: 'acequiz.ai',
  brandAliases: ['AceQuiz', 'Ace Quiz'],
  ownDomains: ['acequiz.app'],
  ignoreNames: ['The Ace Quiz'],
  ignoreDomains: ['acequiz.io'],
};

describe('M7: website input, any letter case', () => {
  it('the tester\'s inputs all give acequiz.ai', () => {
    for (const input of [
      'Https://acequiz.ai', 'HTTPS://WWW.AceQuiz.ai', 'https://www.acequiz.ai/pricing', 'http://acequiz.ai',
      ' acequiz.ai. ', 'acequiz.ai:8080/x?y=1#z', 'HTTP://AceQuiz.AI/', 'Www.AceQuiz.ai', '//acequiz.ai/a', 'user:pw@AceQuiz.ai',
    ]) {
      assert.equal(bp.normalizeDomainInput(input), 'acequiz.ai', input);
      assert.ok(bp.isValidHost(bp.normalizeDomainInput(input)), input);
    }
  });
  it('keeps subdomains and refuses what is not a domain', () => {
    assert.equal(bp.normalizeDomainInput('https://Blog.AceQuiz.ai/x'), 'blog.acequiz.ai');
    for (const bad of ['Https:', 'acequiz', 'ace quiz.ai', '', 'https://', 42, null, 'evil.com/<script>', 'https://evil.com/"x"']) {
      assert.equal(bp.isValidHost(bp.normalizeDomainInput(bad)), false, String(bad));
    }
  });
});

describe('contract 5: readBrandProfileBody', () => {
  it('normalises, dedupes, keeps spelling variants and drops the main domain', () => {
    const { update, error } = bp.readBrandProfileBody({
      brandAliases: ['AceQuiz', ' Ace   Quiz ', 'acequiz', 'ACEQUIZ'],
      ownDomains: ['acequiz.ai', 'Https://WWW.AceQuiz.app/pricing', 'acequiz.app'],
      ignoreNames: ['The Ace Quiz', 'Ace Quiz', 'the ace quiz'],
      ignoreDomains: ['ACEQUIZ.IO', 'acequiz.app'],
    }, 'acequiz.ai');
    assert.equal(error, undefined);
    assert.deepEqual(update.brandAliases, ['AceQuiz', 'Ace Quiz']);
    assert.deepEqual(update.ownDomains, ['acequiz.app']);
    // "Ace Quiz" is the brand: it cannot also be a look-alike.
    assert.deepEqual(update.ignoreNames, ['The Ace Quiz']);
    // acequiz.app is one of your domains: never ignored.
    assert.deepEqual(update.ignoreDomains, ['acequiz.io']);
  });
  it('only the fields sent are in the update', () => {
    assert.deepEqual(bp.readBrandProfileBody({ name: 'x' }, 'acequiz.ai').update, {});
    assert.deepEqual(bp.readBrandProfileBody({ ignoreDomains: [] }, 'acequiz.ai').update, { ignoreDomains: [] });
  });
  it('refuses bad input with a clear message', () => {
    assert.match(bp.readBrandProfileBody({ brandAliases: 'AceQuiz' }, 'acequiz.ai').error, /must be a list/);
    assert.match(bp.readBrandProfileBody({ ownDomains: ['not a domain'] }, 'acequiz.ai').error, /not a valid domain/);
    assert.match(bp.readBrandProfileBody({ brandAliases: Array.from({ length: 11 }, (_, i) => `Name ${i}`) }, 'acequiz.ai').error, /up to 10/);
    assert.match(bp.readBrandProfileBody({ ownDomains: Array.from({ length: 11 }, (_, i) => `site${i}.com`) }, 'acequiz.ai').error, /up to 10/);
    assert.match(bp.readBrandProfileBody({ ignoreNames: ['x'.repeat(61)] }, 'acequiz.ai').error, /too long/);
  });
  it('seeds competitors without the brand or the look-alikes', () => {
    assert.deepEqual(
      bp.readSeedCompetitors({ competitors: ['Quizlet', 'Anki', 'quizlet', 'AceQuiz', 'The Ace Quiz', ' Knowt ', 'NotebookLM', 7] }, 'acequiz.ai', ['Ace Quiz'], ['The Ace Quiz']),
      ['Quizlet', 'Anki', 'Knowt', 'NotebookLM'],
    );
    assert.deepEqual(bp.readSeedCompetitors({}, 'acequiz.ai'), []);
  });
  it('serves the main domain first', () => {
    assert.deepEqual(bp.servedProfile({ domain: 'acequiz.ai', ownDomains: ['acequiz.app'] }), {
      brandAliases: [], ownDomains: ['acequiz.ai', 'acequiz.app'], ignoreNames: [], ignoreDomains: [],
    });
    assert.deepEqual(bp.servedProfile({ domain: 'acequiz.ai' }).ownDomains, ['acequiz.ai']);
  });
});

describe('UX #2 prefill: readSuggestedBrand', () => {
  it('cleans the analysis brand object', () => {
    const got = bp.readSuggestedBrand({
      brand: {
        name: 'AceQuiz', spellings: ['Ace Quiz', 'AceQuiz', 'ace quiz'],
        competitors: ['Quizlet', 'Anki', 'Knowt', 'NotebookLM', 'AceQuiz', 'Quizgecko', 'Brainscape'],
        lookalikes: ['acequiz.io', 'The Ace Quiz', 'AceQuiz', 'https://acequiz.ai'],
      },
    }, 'acequiz.ai');
    assert.deepEqual(got, {
      name: 'AceQuiz',
      spellings: ['Ace Quiz'],
      competitors: ['Quizlet', 'Anki', 'Knowt', 'NotebookLM', 'Quizgecko'],
      lookalikes: ['acequiz.io', 'The Ace Quiz'],
    });
  });
  it('null without a usable brand object', () => {
    assert.equal(bp.readSuggestedBrand({ suggestions: [] }, 'acequiz.ai'), null);
    assert.equal(bp.readSuggestedBrand({ brand: { name: '', spellings: [], competitors: [], lookalikes: [] } }, 'acequiz.ai'), null);
  });
});

describe('the profile in scope', () => {
  it('no profile: every helper is a no-op', () => {
    assert.equal(bp.activeProfile(), null);
    assert.equal(bp.isAliasName('Ace Quiz'), false);
    assert.equal(bp.isIgnoredName('The Ace Quiz'), false);
    assert.equal(bp.hostIsOwn('acequiz.app', 'acequiz.ai', false), false);
    assert.equal(bp.hostIsOwn('acequiz.ai', 'acequiz.ai', true), true);
    assert.equal(bp.analyzerBrandNote(), '');
  });
  it('aliases, look-alikes and own domains', () => bp.runWithTracker(ACEQUIZ, () => {
    assert.equal(bp.isAliasName('Ace Quiz'), true);
    assert.equal(bp.isAliasName('ace-quiz'), true);
    assert.equal(bp.isAliasName('The Ace Quiz'), false);
    assert.equal(bp.isIgnoredName('the ace quiz'), true);
    assert.equal(bp.isIgnoredName('acequiz.io'), true);
    assert.equal(bp.isIgnoredName('Quizlet'), false);
    assert.equal(bp.hostIsOwn('acequiz.app', 'acequiz.ai', false), true);
    assert.equal(bp.hostIsOwn('www.acequiz.app', 'acequiz.ai', false), true, 'a subdomain of an own domain');
    assert.equal(bp.hostIsOwn('help.acequiz.app', 'acequiz.ai', false), true);
    assert.equal(bp.hostIsOwn('acequiz.io', 'acequiz.ai', false), false);
    assert.equal(bp.hostIsOwn('acequiz.app', 'quizlet.com', false), false, 'only for the monitor\'s own domain');
    const note = bp.analyzerBrandNote();
    assert.match(note, /Other names of the target brand: "AceQuiz", "Ace Quiz"\./);
    assert.match(note, /NOT the target brand.*"The Ace Quiz", acequiz\.io\./);
  }));
  it('concurrent runs never see each other\'s profile', async () => {
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const seen = [];
    await Promise.all([
      bp.runWithTracker(ACEQUIZ, async () => { await tick(); seen.push(['a', bp.isAliasName('Ace Quiz')]); await tick(); seen.push(['a', bp.isAliasName('Pipe Drive')]); }),
      bp.runWithTracker({ domain: 'pipedrive.com', brandAliases: ['Pipe Drive'] }, async () => { await tick(); seen.push(['p', bp.isAliasName('Pipe Drive')]); await tick(); seen.push(['p', bp.isAliasName('Ace Quiz')]); }),
    ]);
    assert.deepEqual(seen.filter(([k]) => k === 'a').map(([, v]) => v), [true, false]);
    assert.deepEqual(seen.filter(([k]) => k === 'p').map(([, v]) => v), [true, false]);
    assert.equal(bp.activeProfile(), null);
  });
  it('a place inside a written look-alike is not the brand', () => bp.runWithTracker(ACEQUIZ, () => {
    const prose = "AceQuiz is a study app. 'The Ace Quiz' also refers to an unrelated casual trivia mobile game. See acequiz.io.";
    assert.equal(bp.insideIgnoredName(prose, 0, 7), false);
    const at = prose.indexOf('Ace Quiz');
    assert.equal(bp.insideIgnoredName(prose, at, 8), true);
    assert.equal(bp.insideIgnoredName(prose, prose.indexOf('acequiz.io'), 7), true);
  }));
  it('read time: an answer citing another own domain counts as citing you', () => bp.runWithTracker(ACEQUIZ, () => {
    const match = (url, d) => {
      const h = new URL(url).hostname.replace(/^www\./, '');
      return bp.hostIsOwn(h, d, h === d || h.endsWith(`.${d}`));
    };
    const scans = [{ results: [{ platforms: [
      { platformId: 'chatgpt', cited: false, citedUrls: ['https://www.acequiz.app/pricing'] },
      { platformId: 'perplexity', cited: false, citedUrls: ['https://acequiz.io/'] },
      { platformId: 'gemini', cited: true, citedUrls: ['https://acequiz.ai/'] },
    ] }] }];
    assert.equal(bp.creditOwnDomainsInPlace(scans, match), 1);
    assert.deepEqual(scans[0].results[0].platforms.map((p) => p.cited), [true, false, true]);
  }));
});

describe('analyzer with the AceQuiz profile (tester strings)', () => {
  let engine = null;
  before(() => { engine = require('../../src/services/aiTrackerScanEngine'); });

  const ANSWER = "Ace Quiz is an AI-powered study and exam-prep platform. Quizlet and Anki are other options. 'The Ace Quiz' also refers to an unrelated casual trivia mobile game modeled after Who Wants to Be a Millionaire?";
  const RAW = JSON.stringify({
    brands: [{ name: 'Ace Quiz', mentions: 1 }, { name: 'Quizlet', mentions: 1 }, { name: 'Anki', mentions: 1 }, { name: 'The Ace Quiz', mentions: 1 }],
    citationUrls: ['https://acequiz.app/features', 'https://acequiz.io/'],
    sentiment: { label: 'positive', score: 80 },
  });

  it('the alias is the brand, the look-alike is never a competitor, an own domain is cited', () => bp.runWithTracker(ACEQUIZ, () => {
    const a = engine.__test && engine.__test.parseAnalyzerOutput
      ? engine.__test.parseAnalyzerOutput(RAW, 'acequiz', 'acequiz.ai', ANSWER)
      : engine.parseAnalyzerOutput(RAW, 'acequiz', 'acequiz.ai', ANSWER);
    assert.equal(a.mentioned, true);
    assert.equal(a.rank, 1);
    const names = a.brandRanking.map((b) => b.brandName);
    assert.ok(!names.includes('The Ace Quiz'), names.join(', '));
    assert.ok(names.includes('Quizlet'));
    assert.ok(a.excludedBrands.some((x) => x.name === 'The Ace Quiz' && x.reason === 'ignored'));
    assert.equal(a.cited, true, 'acequiz.app is one of your domains');
  }));

  it('only the look-alike named: not a mention', () => bp.runWithTracker(ACEQUIZ, () => {
    const answer = "'The Ace Quiz' is a casual trivia mobile game. Quizlet is the best study app.";
    const raw = JSON.stringify({ brands: [{ name: 'The Ace Quiz', mentions: 1 }, { name: 'Quizlet', mentions: 1 }], citationUrls: ['https://acequiz.io/'], sentiment: { label: 'neutral', score: 50 } });
    const fn = (engine.__test && engine.__test.parseAnalyzerOutput) || engine.parseAnalyzerOutput;
    const a = fn(raw, 'acequiz', 'acequiz.ai', answer);
    assert.equal(a.mentioned, false);
    assert.equal(a.cited, false, 'acequiz.io is a look-alike');
    assert.deepEqual(a.brandRanking.map((b) => b.brandName), ['Quizlet']);
  }));

  it('highlights: a look-alike is never marked as your brand', () => {
    const text = "AceQuiz is a study app. 'The Ace Quiz' is an unrelated trivia game.";
    const list = [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }];
    const ownSpans = (spans) => spans.filter((s) => s.own).map((s) => text.slice(s.at, s.at + s.len));
    bp.runWithTracker(ACEQUIZ, () => {
      assert.deepEqual(ownSpans(engine.answerMentionSpans(text, list, 'acequiz')), ['AceQuiz']);
    });
  });

  it('urlMatchesDomain: own domains and look-alikes with the profile, unchanged without', () => {
    assert.equal(engine.urlMatchesDomain('https://acequiz.app/x', 'acequiz.ai'), false);
    bp.runWithTracker(ACEQUIZ, () => {
      assert.equal(engine.urlMatchesDomain('https://www.acequiz.app/x', 'acequiz.ai'), true);
      assert.equal(engine.urlMatchesDomain('https://acequiz.io/x', 'acequiz.ai'), false);
      assert.equal(engine.urlMatchesDomain('https://blog.acequiz.ai/x', 'acequiz.ai'), true);
    });
  });
});

describe('DB: updateMonitor, own-domains, dashboard, monitor list', () => {
  let db = null;
  let controller = null;
  let Workspace = null;
  let AiTracker = null;
  let AiTrackerPrompt = null;
  let AiTrackerScan = null;
  let wsCounter = 887300;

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

  before(async () => {
    process.env.CHATGPT_API_KEY = process.env.CHATGPT_API_KEY || 'test-key';
    db = require('./helpers/db');
    controller = require('../../src/controllers/aiTrackerController');
    Workspace = require('../../src/models/Workspace');
    AiTracker = require('../../src/models/AiTracker');
    AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
    AiTrackerScan = require('../../src/models/AiTrackerScan');
    await db.connect();
    await db.clear();
  }, { timeout: 300_000 });

  after(async () => {
    if (db) await db.disconnect();
  });

  async function seed() {
    const userId = new mongoose.Types.ObjectId();
    const ws = await Workspace.create({
      workspaceNumber: wsCounter++, userId, organizationId: new mongoose.Types.ObjectId(), name: `AceQuiz ${wsCounter}`,
    });
    const tracker = await AiTracker.create({
      workspaceId: ws._id, domain: 'acequiz.ai', name: `AceQuiz AI Visibility ${wsCounter}`,
      defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready', lastScanAt: new Date(Date.now() - 3600e3),
    });
    const scannedAt = new Date(Date.now() - 3600e3);
    const p = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'What is AceQuiz?', lastScannedAt: scannedAt });
    await AiTrackerScan.create({
      trackerId: tracker._id, status: 'ready', trigger: 'refresh_all',
      startedAt: new Date(Date.now() - 2 * 3600e3), completedAt: scannedAt,
      results: [{ promptId: p._id, prompt: p.prompt, platforms: [
        { platformId: 'chatgpt', mentioned: true, cited: false, error: false, position: 1, rank: 1, rankTotal: 1, citedUrls: ['https://www.acequiz.app/pricing'], citationCount: 1, brandRanking: [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }], response: 'AceQuiz is an AI study app.' },
        { platformId: 'perplexity', mentioned: true, cited: false, error: false, position: 1, rank: 1, rankTotal: 1, citedUrls: ['https://acequiz.io/'], citationCount: 1, brandRanking: [{ brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 }], response: 'AceQuiz is an AI study app.' },
      ] }],
      competitorResults: [],
    });
    return { ws, tracker, userId };
  }
  const req = (s, extra = {}) => ({
    workspace: s.ws,
    user: { userId: s.userId },
    params: { workspaceNumber: String(s.ws.workspaceNumber), monitorId: s.tracker._id.toString(), ...(extra.params || {}) },
    query: {},
    body: extra.body || {},
  });
  // Every served platform result of one engine (wherever the dashboard puts them).
  function servedCited(body, platformId) {
    const out = [];
    const walk = (v) => {
      if (Array.isArray(v)) { v.forEach(walk); return; }
      if (v && typeof v === 'object') {
        if (v.platformId === platformId && Object.prototype.hasOwnProperty.call(v, 'cited')) out.push(v.cited);
        Object.values(v).forEach(walk);
      }
    };
    walk(body.prompts || body.keywords || body);
    return out;
  }

  it('updateMonitor stores the normalised profile and serves it; look-alike names are hidden competitors', async () => {
    const s = await seed();
    const res = await call(controller.updateMonitor, req(s, { body: {
      brandAliases: ['Ace Quiz', 'ace quiz'], ownDomains: ['HTTPS://WWW.AceQuiz.app/'], ignoreNames: ['The Ace Quiz', 'Who Wants to Be a Millionaire?'], ignoreDomains: ['Acequiz.io'],
    } }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.tracker.brandAliases, ['Ace Quiz']);
    assert.deepEqual(res.body.tracker.ownDomains, ['acequiz.ai', 'acequiz.app']);
    assert.deepEqual(res.body.tracker.ignoreNames, ['The Ace Quiz', 'Who Wants to Be a Millionaire?']);
    assert.deepEqual(res.body.tracker.ignoreDomains, ['acequiz.io']);
    const doc = await AiTracker.findById(s.tracker._id).lean();
    assert.deepEqual(doc.dismissedCompetitors, ['The Ace Quiz', 'Who Wants to Be a Millionaire?']);

    // Taking a name off the ignore list shows it again.
    const res2 = await call(controller.updateMonitor, req(s, { body: { ignoreNames: ['The Ace Quiz'] } }));
    assert.equal(res2.statusCode, 200);
    assert.deepEqual((await AiTracker.findById(s.tracker._id).lean()).dismissedCompetitors, ['The Ace Quiz']);

    const bad = await call(controller.updateMonitor, req(s, { body: { ownDomains: ['not a domain'] } }));
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.code, 'BRAND_PROFILE_INVALID');
  });

  it('POST own-domains adds (any case), refuses the main domain removal and bad input, removes', async () => {
    const s = await seed();
    let res = await call(controller.updateOwnDomains, req(s, { body: { domain: 'Https://WWW.AceQuiz.app/pricing' } }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { ok: true, ownDomains: ['acequiz.ai', 'acequiz.app'] });
    res = await call(controller.updateOwnDomains, req(s, { body: { domain: 'acequiz.app' } }));
    assert.deepEqual(res.body.ownDomains, ['acequiz.ai', 'acequiz.app'], 'no duplicate');
    res = await call(controller.updateOwnDomains, req(s, { body: { domain: 'acequiz.ai', remove: true } }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'MAIN_DOMAIN');
    res = await call(controller.updateOwnDomains, req(s, { body: { domain: 'Https:' } }));
    assert.equal(res.statusCode, 400);
    res = await call(controller.updateOwnDomains, req(s, { body: { domain: 'acequiz.app', remove: true } }));
    assert.deepEqual(res.body, { ok: true, ownDomains: ['acequiz.ai'] });
  });

  it('updateOwnDomains: foreign monitorId', async () => {
    const mine = await seed();
    const other = await seed();
    const res = await call(controller.updateOwnDomains, {
      workspace: mine.ws, user: { userId: mine.userId }, query: {},
      params: { workspaceNumber: String(mine.ws.workspaceNumber), monitorId: other.tracker._id.toString() },
      body: { domain: 'evil.example' },
    });
    assert.equal(res.statusCode, 404);
    assert.deepEqual((await AiTracker.findById(other.tracker._id).lean()).ownDomains, []);
  });

  it('read routes run with the monitor profile in scope (scan details, What changed, history)', async () => {
    const s = await seed();
    const inScope = (r) => new Promise((resolve) => { bp.scopeMiddleware(r, {}, () => resolve(bp.activeProfile())); });
    // No profile yet: the monitor's main domain is in scope and nothing else
    // (lead, v3 review: scan details, What changed and history credit decoded
    // Google citations of the main domain at read time, like the dashboard).
    const bare = await inScope({ workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });
    assert.equal(bare.mainDomain, 'acequiz.ai');
    assert.deepEqual(bare.aliases, []);
    assert.deepEqual(bare.ownDomains, []);
    assert.equal(bp.runWithTracker({ domain: 'acequiz.ai' }, () => bp.profileKey()), '', 'an empty profile keys no memo');
    await AiTracker.updateOne({ _id: s.tracker._id }, { $set: { ownDomains: ['acequiz.app'] } });
    const p = await inScope({ workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });
    assert.equal(p.mainDomain, 'acequiz.ai');
    assert.deepEqual(p.ownDomains, ['acequiz.app']);
    // A foreign monitor id finds nothing: no profile, the handler answers 404 itself.
    const other = await seed();
    assert.equal(await inScope({ workspace: s.ws, params: { monitorId: other.tracker._id.toString() } }), null);
    assert.equal(await inScope({ workspace: s.ws, params: { monitorId: 'nope' } }), null);
  });

  it('"This is my site" moves a look-alike domain to your domains', async () => {
    const s = await seed();
    await AiTracker.updateOne({ _id: s.tracker._id }, { $set: { ignoreDomains: ['acequiz.app'] } });
    const res = await call(controller.updateOwnDomains, req(s, { body: { domain: 'acequiz.app' } }));
    assert.deepEqual(res.body.ownDomains, ['acequiz.ai', 'acequiz.app']);
    assert.deepEqual((await AiTracker.findById(s.tracker._id).lean()).ignoreDomains, []);
  });

  it('the dashboard credits a stored answer that cites an own domain at read time; the list serves the profile', async () => {
    const s = await seed();
    let dash = await call(controller.getMonitor, { workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });
    assert.equal(dash.statusCode, 200);
    assert.ok(servedCited(dash.body, 'chatgpt').length > 0, 'served chatgpt results');
    assert.ok(servedCited(dash.body, 'chatgpt').every((c) => c === false), 'not yet');

    await call(controller.updateOwnDomains, req(s, { body: { domain: 'acequiz.app' } }));
    dash = await call(controller.getMonitor, { workspace: s.ws, params: { monitorId: s.tracker._id.toString() } });
    assert.ok(servedCited(dash.body, 'chatgpt').every((c) => c === true), 'acequiz.app counts as your site');
    assert.ok(servedCited(dash.body, 'perplexity').every((c) => c === false), 'acequiz.io never does');
    assert.deepEqual(dash.body.tracker.ownDomains, ['acequiz.ai', 'acequiz.app']);

    const list = await call(controller.listMonitors, { workspace: s.ws, params: {}, query: {} });
    const mine = list.body.monitors.find((m) => m.id === s.tracker._id.toString());
    assert.deepEqual(mine.ownDomains, ['acequiz.ai', 'acequiz.app']);
    assert.deepEqual(mine.brandAliases, []);
  });

  // New monitor with "Confirm your brand" (UX #2) and the tester's M7 input.
  // Org-less workspace (no quota); the first scan runs against the vendor mock.
  it('createMonitor: "HTTPS://WWW.AceQuiz.ai", the confirmed profile, look-alikes hidden, competitors pinned', { timeout: 60_000 }, async () => {
    const vendorMock = require('./helpers/vendorMock');
    const AiTrackerCompetitor = require('../../src/models/AiTrackerCompetitor');
    process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'test-key';
    vendorMock.install();
    try {
      vendorMock.script({
        chatgpt: [{ ...vendorMock.jsonReply(require('./fixtures/chatgpt-responses-clean.json')), repeat: true }],
        kimi: [{ ...vendorMock.jsonReply(require('./fixtures/kimi-analyzer-clean.json')), repeat: true }],
      });
      const ws = await Workspace.create({
        workspaceNumber: wsCounter++, userId: new mongoose.Types.ObjectId(), organizationId: null, name: `Create ${wsCounter}`,
      });
      const res = makeRes();
      await controller.createMonitor({
        workspace: ws, user: {}, params: { workspaceNumber: String(ws.workspaceNumber) }, query: {},
        body: {
          domain: 'HTTPS://WWW.AceQuiz.ai', name: 'AceQuiz AI Visibility', prompts: ['best AI study apps'], platforms: ['chatgpt'],
          brandAliases: ['AceQuiz', 'Ace Quiz'], ownDomains: ['acequiz.ai'], ignoreNames: ['The Ace Quiz'], ignoreDomains: ['acequiz.io'],
          competitors: ['Quizlet', 'Anki', 'Knowt', 'NotebookLM', 'AceQuiz'],
        },
      }, res);
      assert.equal(res.statusCode, 201, JSON.stringify(res.body));
      const doc = await AiTracker.findOne({ workspaceId: ws._id }).lean();
      assert.equal(doc.domain, 'acequiz.ai');
      assert.deepEqual(doc.brandAliases, ['AceQuiz', 'Ace Quiz']);
      assert.deepEqual(doc.ownDomains, [], 'the main domain is implicit');
      assert.deepEqual(doc.ignoreNames, ['The Ace Quiz']);
      assert.deepEqual(doc.ignoreDomains, ['acequiz.io']);
      assert.deepEqual(doc.dismissedCompetitors, ['The Ace Quiz']);
      const pinned = (await AiTrackerCompetitor.find({ trackerId: doc._id }).lean()).map((c) => c.name).sort();
      assert.deepEqual(pinned, ['Anki', 'Knowt', 'NotebookLM', 'Quizlet'], 'the own brand is never pinned');

      const bad = makeRes();
      await controller.createMonitor({
        workspace: ws, user: {}, params: {}, query: {},
        body: { domain: 'acequiz.ai', name: 'Bad', prompts: ['p'], ownDomains: ['not a domain'] },
      }, bad);
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.body.code, 'BRAND_PROFILE_INVALID');

      // The fire-and-forget first scan must finish before the test ends.
      const t0 = Date.now();
      while (await AiTracker.countDocuments({ workspaceId: ws._id, scanStatus: { $in: ['pending', 'scanning'] } }) > 0) {
        if (Date.now() - t0 > 30_000) throw new Error('first scan never finished');
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      vendorMock.uninstall();
    }
  });
});

describe('suggest-prompts: M7 input and the brand object for the prefill', () => {
  it('"Https://AceQuiz.ai" is analysed as acequiz.ai and the cleaned brand object is served', async () => {
    const controller = require('../../src/controllers/aiTrackerController');
    const creditService = require('../../src/services/creditService');
    const AiCostLedger = require('../../src/models/AiCostLedger');
    const realDeduct = creditService.deductForRequest;
    const realLedger = AiCostLedger.create;
    const realFetch = global.fetch;
    const realKey = process.env.CHATGPT_API_KEY;
    const sent = [];
    try {
      creditService.deductForRequest = async () => ({ deducted: 10 });
      AiCostLedger.create = async (doc) => doc;
      process.env.CHATGPT_API_KEY = 'sk-test';
      const payload = JSON.stringify({
        suggestions: [{ prompt: 'best AI study apps for college STEM courses', category: 'industry', reason: 'x' }],
        brand: { name: 'AceQuiz', spellings: ['Ace Quiz'], competitors: ['Quizlet', 'Anki', 'Knowt', 'NotebookLM', 'AceQuiz'], lookalikes: ['acequiz.io', 'The Ace Quiz'] },
      });
      global.fetch = async (url, init) => {
        sent.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: payload }] }] }), text: async () => payload };
      };
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await controller.suggestPrompts({
        workspace: { _id: 'ws_brand_v3' }, user: { userId: 'u1' }, body: { domain: 'Https://AceQuiz.ai' },
        creditContext: { deductionEnabled: true, orgId: 'org1', userId: 'u1', workspaceId: 'ws1', estimatedCredits: 10, featureKey: 'promptResearch' },
      }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(sent[0].input, 'Domain: acequiz.ai');
      assert.deepEqual(res.body.brand, {
        name: 'AceQuiz', spellings: ['Ace Quiz'], competitors: ['Quizlet', 'Anki', 'Knowt', 'NotebookLM'], lookalikes: ['acequiz.io', 'The Ace Quiz'],
      });
      // The strict schema asks for the brand object too.
      assert.deepEqual(sent[0].text.format.schema ? sent[0].text.format.schema.required : ['suggestions', 'brand'], ['suggestions', 'brand']);
    } finally {
      creditService.deductForRequest = realDeduct;
      AiCostLedger.create = realLedger;
      global.fetch = realFetch;
      if (realKey === undefined) delete process.env.CHATGPT_API_KEY;
      else process.env.CHATGPT_API_KEY = realKey;
    }
  });
});

/* ───────────── v3 review (lane G): fixes found by the adversarial review ───────────── */

describe('review: alias word boundaries', () => {
  const engine = require('../../src/services/aiTrackerScanEngine');
  const ownCount = (text, aliases, label = 'acequiz') => bp.runWithTracker({ domain: 'acequiz.ai', brandAliases: aliases }, () => {
    const r = engine.rankByAnswerText([{ brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 }], text, label);
    const own = r.find((b) => b.isTargetBrand);
    return own ? own.mentionCount : 0;
  });
  it('a 3-letter alias ("Ace") never counts "ace the exam", "Ace Hardware" or "space"', () => {
    assert.equal(ownCount("You'll ace the exam with Quizlet. Use space wisely. Ace Hardware sells tools.", ['Ace']), 0);
    assert.equal(bp.aliasRule('Ace').searchable, false);
    bp.runWithTracker({ domain: 'acequiz.ai', brandAliases: ['Ace'] }, () => assert.deepEqual(bp.aliasSpellings(), []));
  });
  it('a capitalised alias only matches capitalised text; the domain label as before', () => {
    assert.equal(ownCount('Ace Quiz is great. Try Quizlet. Every ace quiz you take helps.', ['Ace Quiz']), 1);
    assert.equal(ownCount('ACE QUIZ and Ace-Quiz both work with Quizlet.', ['Ace Quiz']), 2);
    assert.equal(ownCount('acequiz is lower case here, with Quizlet.', ['Ace Quiz']), 1, 'the label always matches');
  });
  it('an acronym alias matches in capitals only; Thai aliases match as written', () => {
    assert.equal(ownCount('SAP and Quizlet. Some sap flows.', ['SAP'], 'sapcrm'), 1);
    assert.equal(ownCount('เอซควิซ ดีมาก และ Quizlet', ['เอซควิซ']), 1);
  });
});

describe('review: no profile leaks across interleaved async work', () => {
  const engine = require('../../src/services/aiTrackerScanEngine');
  const PIPE = { domain: 'pipedrive.com', brandAliases: ['Pipe Drive CRM'], ownDomains: ['pipedrive.io'], ignoreNames: ['Ace Quiz'], ignoreDomains: ['acequiz.app'] };
  it('timers, immediates, microtasks and a shared promise keep each monitor\'s profile', async () => {
    let release;
    const shared = new Promise((r) => { release = r; });
    const seen = { a: [], p: [] };
    const probe = (k) => {
      seen[k].push([
        engine.urlMatchesDomain('https://acequiz.app/x', 'acequiz.ai'),
        engine.urlMatchesDomain('https://pipedrive.io/x', 'pipedrive.com'),
        bp.isAliasName('Ace Quiz'),
        bp.isIgnoredName('Ace Quiz'),
      ]);
    };
    const step = (k) => new Promise((r) => setTimeout(() => { probe(k); setImmediate(() => { probe(k); queueMicrotask(() => { probe(k); r(); }); }); }, 2));
    const runA = bp.runWithTracker(ACEQUIZ, async () => { await step('a'); await shared; probe('a'); await step('a'); });
    const runP = bp.runWithTracker(PIPE, async () => { await step('p'); release(); await shared; probe('p'); await step('p'); });
    await Promise.all([runA, runP]);
    for (const row of seen.a) assert.deepEqual(row, [true, false, true, false]);
    for (const row of seen.p) assert.deepEqual(row, [false, true, false, true]);
    assert.equal(seen.a.length, 7);
    assert.equal(seen.p.length, 7);
    assert.equal(bp.activeProfile(), null);
    // Outside any run: only the plain match.
    assert.equal(engine.urlMatchesDomain('https://acequiz.app/x', 'acequiz.ai'), false);
  });
  it('a monitor without a profile inside another scope never borrows it', () => bp.runWithTracker(ACEQUIZ, () => {
    bp.runWithTracker({ domain: 'other.com' }, () => {
      assert.equal(engine.urlMatchesDomain('https://acequiz.app/x', 'acequiz.ai'), false);
      assert.equal(bp.isAliasName('Ace Quiz'), false);
    });
    assert.equal(bp.isAliasName('Ace Quiz'), true);
  }));
});

describe('review: every read path runs with the monitor profile', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ctl = fs.readFileSync(path.join(__dirname, '../../src/controllers/aiTrackerController.js'), 'utf8');
  const report = fs.readFileSync(path.join(__dirname, '../../src/services/reportService.js'), 'utf8');
  it('recorded scan metrics (monitor card, Scan History, scan email) and the email carry-forward', () => {
    assert.match(ctl, /function recordFullScanMetrics\(tracker, scanId, opts\) \{\n\s+return brandProfile\.runWithTracker\(tracker, \(\) => recordFullScanMetricsInScope\(tracker, scanId, opts\)\);/);
    assert.match(ctl, /brandProfile\.runWithTracker\(tracker, \(\) => normalizeScans\(prevScans,/);
  });
  it('the monitor list: computed in scope, memo keyed by the profile', () => {
    assert.match(ctl, /brandProfile\.runWithTracker\(tracker, \(\) => computeMonitorCardFromAnswers\(tracker, prompts \|\| \[\]\)\)/);
    assert.match(ctl, /JSON\.stringify\(brandProfile\.servedProfile\(tracker\)\),\n\s+\]\.join\('#'\);/);
  });
  it('the client report: each monitor in its own scope, profile fields read, own domains credited', () => {
    assert.match(report, /select\('_id name domain dismissedCompetitors brandAliases ownDomains ignoreNames ignoreDomains'\)/);
    assert.match(report, /trackers\.map\(\(t\) => require\('\.\/aiTrackerBrandProfile'\)\.runWithTracker\(t, async \(\) => \{/);
    assert.equal((report.match(/creditOwnDomainsInPlace\(/g) || []).length, 2);
  });
});

describe('review: suggest-prompts with a bad brand object still succeeds', () => {
  it('prompts served, charged once, no brand prefill', async () => {
    const controller = require('../../src/controllers/aiTrackerController');
    const creditService = require('../../src/services/creditService');
    const AiCostLedger = require('../../src/models/AiCostLedger');
    const realDeduct = creditService.deductForRequest;
    const realLedger = AiCostLedger.create;
    const realFetch = global.fetch;
    const realKey = process.env.CHATGPT_API_KEY;
    try {
      for (const brand of ['AceQuiz', null, { name: 5, spellings: 'x', competitors: [{}], lookalikes: null }, undefined]) {
        let charged = 0;
        creditService.deductForRequest = async () => { charged++; return { deducted: 10 }; };
        AiCostLedger.create = async (doc) => doc;
        process.env.CHATGPT_API_KEY = 'sk-test';
        const payload = JSON.stringify({ suggestions: [{ prompt: 'best AI study apps for college STEM courses', category: 'industry', reason: 'x' }], ...(brand !== undefined ? { brand } : {}) });
        global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: payload }] }] }), text: async () => payload });
        const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await controller.suggestPrompts({
          workspace: { _id: 'ws_brand_v3' }, user: { userId: 'u1' }, body: { domain: 'acequiz.ai' },
          creditContext: { deductionEnabled: true, orgId: 'org1', userId: 'u1', workspaceId: 'ws1', estimatedCredits: 10, featureKey: 'promptResearch' },
        }, res);
        assert.equal(res.statusCode, 200, JSON.stringify(brand));
        assert.equal(res.body.suggestions[0].prompt, 'best AI study apps for college STEM courses');
        assert.equal(res.body.brand, undefined, JSON.stringify(brand));
        assert.equal(charged, 1, JSON.stringify(brand));
      }
    } finally {
      creditService.deductForRequest = realDeduct;
      AiCostLedger.create = realLedger;
      global.fetch = realFetch;
      if (realKey === undefined) delete process.env.CHATGPT_API_KEY;
      else process.env.CHATGPT_API_KEY = realKey;
    }
  });
});

describe('review: memoized mention spans never cross profiles', () => {
  it('the same answer read by two monitors (and with no profile) gets each own spans', () => {
    const view = require('../../src/services/aiTrackerView');
    const text = "Ace Quiz is a study app. 'The Ace Quiz' is an unrelated trivia game. Quizlet too.";
    const plat = { platformId: 'chatgpt', aiResponse: text, brandRanking: [{ brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 }] };
    const own = (spans) => spans.filter((s) => s.own).map((s) => text.slice(s.at, s.at + s.len));
    const withLookalike = bp.runWithTracker(ACEQUIZ, () => own(view.mentionSpansOf(plat, 'acequiz')));
    const aliasOnly = bp.runWithTracker({ domain: 'acequiz.ai', brandAliases: ['Ace Quiz'] }, () => own(view.mentionSpansOf(plat, 'acequiz')));
    const none = own(view.mentionSpansOf(plat, 'acequiz'));
    assert.deepEqual(withLookalike, ['Ace Quiz'], 'the look-alike is not the brand');
    assert.deepEqual(aliasOnly, ['Ace Quiz', 'Ace Quiz'], 'no look-alike list: both places');
    assert.deepEqual(none, [], 'no profile: the alias is unknown');
    // Read again in the first scope: still its own result (not the last one memoized).
    assert.deepEqual(bp.runWithTracker(ACEQUIZ, () => own(view.mentionSpansOf(plat, 'acequiz'))), ['Ace Quiz']);
    assert.equal(bp.profileKey(), '');
  });
});

describe('review: M7 parity with the website field', () => {
  it('"https:/acequiz.ai" (one slash) is acequiz.ai, as the field cleans it; ports stay safe', () => {
    for (const input of ['https:/acequiz.ai', 'HTTPS:///AceQuiz.ai/x', 'acequiz.ai:443', 'acequiz.ai:443/x', 'Https://acequiz.ai', 'HTTPS://WWW.AceQuiz.ai']) {
      assert.equal(bp.normalizeDomainInput(input), 'acequiz.ai', input);
    }
    assert.equal(bp.isValidHost(bp.normalizeDomainInput('https://acequiz.ai/<script>')), false);
  });
  it('look-alike patterns are compiled once per profile', () => bp.runWithTracker(ACEQUIZ, () => {
    const prose = "'The Ace Quiz' is a game. AceQuiz is a study app.";
    assert.equal(bp.insideIgnoredName(prose, prose.indexOf('Ace Quiz'), 8), true);
    const first = bp.activeProfile().ignoreRes;
    assert.equal(bp.insideIgnoredName(prose, prose.indexOf('AceQuiz'), 7), false);
    assert.equal(bp.activeProfile().ignoreRes, first);
  }));
});

describe('review: "This is my site" on a subdomain of a look-alike', () => {
  it('the most specific entry wins', () => bp.runWithTracker({ domain: 'acequiz.ai', ownDomains: ['app.acequiz.io'], ignoreDomains: ['acequiz.io'] }, () => {
    assert.equal(bp.hostIsOwn('app.acequiz.io', 'acequiz.ai', false), true);
    assert.equal(bp.hostIsOwn('eu.app.acequiz.io', 'acequiz.ai', false), true);
    assert.equal(bp.hostIsOwn('acequiz.io', 'acequiz.ai', false), false);
    assert.equal(bp.hostIsOwn('www2.acequiz.io', 'acequiz.ai', false), false);
    assert.equal(bp.hostIsOwn('acequiz.ai', 'acequiz.ai', true), true);
    assert.equal(bp.hostIsOwn('quizlet.com', 'acequiz.ai', false), false);
  }));
});
