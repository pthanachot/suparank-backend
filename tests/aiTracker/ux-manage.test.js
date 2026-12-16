/**
 * AI Tracker UX pass (Dec 2026, "manage" lane).
 *
 * - H5: a prompt must keep at least one engine its monitor scans
 *   (NO_TRACKED_ENGINES), on the legacy and the monitor-scoped route.
 * - M10: dashboard prompts carry createdAt (ISO) for "Added Dec 5".
 * - M4: subject-only prompts ("best Pipedrive alternatives") are detected the
 *   same way the scan engine reads answers, and are never suggested.
 *
 * Run: node --test tests/aiTracker/ux-manage.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.CHATGPT_API_KEY = process.env.CHATGPT_API_KEY || 'test-key';
process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'test-key';

const rules = require('../../src/services/aiTrackerPromptRules');
const scanEngine = require('../../src/services/aiTrackerScanEngine');
const aiTrackerController = require('../../src/controllers/aiTrackerController');

/* ── Pure rules ─────────────────────────────────────────────────────────── */

describe('trackedEnginesError (H5)', () => {
  it('keeps NO_ENGINES for an empty list', () => {
    assert.deepEqual(rules.trackedEnginesError([], ['chatgpt']), {
      error: 'Pick at least one AI engine for this prompt.',
      code: 'NO_ENGINES',
    });
  });

  it('refuses a list with no engine the monitor scans', () => {
    const err = rules.trackedEnginesError(['gemini', 'claude'], ['chatgpt', 'perplexity']);
    assert.equal(err.code, 'NO_TRACKED_ENGINES');
    assert.equal(err.error, 'Turn on at least one engine this monitor scans.');
    assert.ok(!/—/.test(err.error), 'no em dash');
  });

  it('accepts a list with one tracked engine, and any list when the monitor lists none', () => {
    assert.equal(rules.trackedEnginesError(['gemini', 'perplexity'], ['chatgpt', 'perplexity']), null);
    assert.equal(rules.trackedEnginesError(['gemini'], []), null);
    assert.equal(rules.trackedEnginesError(['gemini'], undefined), null);
  });
});

describe('isSubjectOnlyPrompt (M4)', () => {
  const domain = 'pipedrive.com';
  const yes = [
    'best Pipedrive alternatives',
    'alternatives to Pipedrive',
    'Pipedrive competitors',
    'best free alternatives to Pipedrive',
    'what to use instead of Pipedrive',
    "Pipedrive's competitors for small teams",
    'pipedrive.com alternatives',
    'switching away from Pipe Drive',
  ];
  const no = [
    'what is Pipedrive',
    'Pipedrive vs HubSpot',
    'Pipedrive vs HubSpot for small sales teams',
    'best CRM software for sales teams',
    'top tools like Pipedrive',
    'Pipedrive alternatives and Pipedrive pricing',
    'pipedriveX alternatives',
  ];
  for (const t of yes) it(`true for "${t}"`, () => assert.equal(rules.isSubjectOnlyPrompt(t, domain), true));
  for (const t of no) it(`false for "${t}"`, () => assert.equal(rules.isSubjectOnlyPrompt(t, domain), false));

  it('false without a domain or text', () => {
    assert.equal(rules.isSubjectOnlyPrompt('best Pipedrive alternatives', ''), false);
    assert.equal(rules.isSubjectOnlyPrompt('', domain), false);
  });

  it('uses the same reference phrases as the scan engine (parity with ownMentionOffsets)', () => {
    const { ownMentionOffsets } = scanEngine.__test;
    for (const t of [...yes, ...no]) {
      // The scan engine finds no own mention exactly when every naming is a
      // reference; compare only prompts that name the brand at all.
      const engineSaysSubjectOnly = ownMentionOffsets(t, ['Pipedrive']).length === 0;
      const named = /pipe[\s-]?drive(?![\p{L}\p{N}])/iu.test(t);
      if (!named) continue;
      if (/pipedrive\.com/i.test(t)) continue; // the engine reads the label, not the host
      assert.equal(rules.isSubjectOnlyPrompt(t, domain), engineSaysSubjectOnly, t);
    }
  });
});

describe('suggestions (M4)', () => {
  it('the deterministic ideas have no subject-only prompt', () => {
    const list = rules.buildDefaultSuggestions('pipedrive.com');
    assert.equal(list.length, 8);
    for (const s of list) {
      assert.equal(rules.isSubjectOnlyPrompt(s.prompt, 'pipedrive.com'), false, s.prompt);
      assert.ok(!/alternative/i.test(s.prompt), s.prompt);
    }
    assert.ok(list.some((s) => s.prompt === 'pipedrive pricing plans'));
    assert.ok(list.some((s) => s.prompt === 'pipedrive integrations'));
  });

  it('dropSubjectOnlySuggestions removes "alternatives to <brand>" ideas and keeps the rest', () => {
    const out = rules.dropSubjectOnlySuggestions([
      { prompt: 'best Pipedrive alternatives' },
      { prompt: 'best CRM for small teams' },
      { prompt: 'what is Pipedrive' },
      { prompt: 'alternatives to Pipedrive for startups' },
    ], 'pipedrive.com');
    assert.deepEqual(out.map((s) => s.prompt), ['best CRM for small teams', 'what is Pipedrive']);
  });
});

describe('formatTrackedPrompts carries createdAt (M10)', () => {
  const { formatTrackedPrompts } = aiTrackerController.__test;
  const created = new Date('2026-12-05T09:30:00Z');
  const prompt = {
    _id: new mongoose.Types.ObjectId(),
    prompt: 'best CRM software',
    models: ['chatgpt'],
    frequency: 'Weekly',
    active: true,
    createdAt: created,
  };

  it('as ISO before the first scan', () => {
    const [row] = formatTrackedPrompts([prompt], null, null, [], 'pipedrive.com');
    assert.equal(row.createdAt, created.toISOString());
  });

  it('as ISO with a scan, and null when the document has none', () => {
    const scan = {
      _id: new mongoose.Types.ObjectId(),
      completedAt: new Date('2026-12-08T10:00:00Z'),
      results: [{ promptId: prompt._id, prompt: prompt.prompt, platforms: [{ platformId: 'chatgpt', mentioned: true, cited: false }] }],
      competitorResults: [],
    };
    const rows = formatTrackedPrompts([prompt, { ...prompt, _id: new mongoose.Types.ObjectId(), createdAt: undefined }], scan, null, [scan], 'pipedrive.com');
    assert.equal(rows[0].createdAt, created.toISOString());
    assert.equal(rows[1].createdAt, null);
  });
});

/* ── Through the handlers (memory Mongo) ─────────────────────────────────── */

describe('updatePrompt routes refuse a prompt with no tracked engine (H5)', () => {
  const db = require('./helpers/db');
  const Workspace = require('../../src/models/Workspace');
  const AiTracker = require('../../src/models/AiTracker');
  const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
  let ws;
  let tracker;
  let prompt;

  function makeRes() {
    return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  }
  async function call(handler, { params = {}, body = {} } = {}) {
    const res = makeRes();
    await aiTrackerController[handler]({
      workspace: ws,
      user: {},
      params: { workspaceNumber: String(ws.workspaceNumber), ...params },
      body,
      query: {},
    }, res);
    return res;
  }

  before(async () => {
    await db.connect();
    await db.clear();
    ws = await Workspace.create({
      workspaceNumber: 998311,
      userId: new mongoose.Types.ObjectId(),
      organizationId: null,
      name: 'UX manage WS',
    });
    tracker = await AiTracker.create({
      workspaceId: ws._id, domain: 'pipedrive.com', name: 'Manage Monitor',
      defaultModels: ['chatgpt', 'perplexity'], scanStatus: 'ready',
    });
    prompt = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'best CRM software', models: ['chatgpt', 'perplexity'] });
  }, { timeout: 300_000 });

  after(async () => {
    await db.disconnect();
  });

  it('monitor route: only untracked engines → 400 NO_TRACKED_ENGINES, nothing saved', async () => {
    const res = await call('updateMonitorPrompt', {
      params: { monitorId: tracker._id.toString(), promptId: prompt._id.toString() },
      body: { models: ['gemini', 'claude'] },
    });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'NO_TRACKED_ENGINES');
    const saved = await AiTrackerPrompt.findById(prompt._id).lean();
    assert.deepEqual(saved.models, ['chatgpt', 'perplexity']);
  });

  it('legacy route: the same guard', async () => {
    const res = await call('updatePrompt', {
      params: { promptId: prompt._id.toString() },
      body: { models: ['gemini'] },
    });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'NO_TRACKED_ENGINES');
  });

  it('an empty list still answers NO_ENGINES', async () => {
    const res = await call('updateMonitorPrompt', {
      params: { monitorId: tracker._id.toString(), promptId: prompt._id.toString() },
      body: { models: [] },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'NO_ENGINES');
  });

  it('a list that keeps one tracked engine saves', async () => {
    const res = await call('updateMonitorPrompt', {
      params: { monitorId: tracker._id.toString(), promptId: prompt._id.toString() },
      body: { models: ['chatgpt', 'gemini'] },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const saved = await AiTrackerPrompt.findById(prompt._id).lean();
    assert.deepEqual(saved.models, ['chatgpt', 'gemini']);
  });
});
