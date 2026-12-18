'use strict';

// Pricing launch A2 (delta re-score), A4 (partial free retry) and A6
// (discover data fees in the ledger). Models, services and global.fetch are
// monkey-patched: no DB, no engine, no vendor.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const tierService = require('../src/services/tierService');
const costLedger = require('../src/services/costLedgerService');
const delta = require('../src/services/analysisDelta');
const { runAnalysis } = require('../src/controllers/analysisController');

const DAY = 24 * 60 * 60 * 1000;

function analysedContent(over = {}) {
  const now = Date.now();
  return {
    _id: 'c1',
    workspaceId: 'w1',
    targetKeywords: ['CRM Software', 'crm tools'],
    country: '',
    language: 'en',
    contentType: '',
    analysisStatus: 'ready',
    analyzedAt: new Date(now - 3 * DAY),
    analyzedInputs: { keywords: ['crm software', 'crm tools'], country: '', language: 'en', contentType: '' },
    analysisDegraded: null,
    aiSearchState: { status: 'ok', reason: '', engines: [{ engine: 'chatgpt', status: 'ok', answers: 2 }], at: new Date(now - 3 * DAY) },
    aiConversations: [{ engine: 'chatgpt', prompt: 'crm software', answer: 'stored answer', citations: ['https://a.com'] }],
    aiAnswerAnalysis: { query_groups: [{ query: 'crm software', nlp_phrases: ['crm'] }] },
    aiFormatData: { recommendedFormat: 'listicle' },
    keywordVolumes: [{ keyword: 'crm software', search_volume: 5400, difficulty: 40, cpc: 12.5 }, { keyword: 'crm tools', search_volume: 0 }],
    relatedSearches: [{ query: 'best crm', search_volume: 2900, difficulty: 30 }, { query: 'crm free', search_volume: 0 }],
    contentBrief: { terms: [{ term: 'pipeline', searchVolume: 720, difficulty: 10 }, { term: 'CRM Software', searchVolume: 1 }] },
    ...over,
  };
}

describe('deltaReuseOf (A2 conditions)', () => {
  afterEach(() => { delete process.env.DELTA_RESCORE; delete process.env.RESCORE_AI_MAX_AGE_DAYS; });

  test('recent ok AI answers and stored volumes are both reused', () => {
    const r = delta.deltaReuseOf(analysedContent());
    assert.equal(r.ai, true);
    assert.equal(r.volumes, true);
    assert.ok(r.aiAt instanceof Date);
  });

  test('AI answers older than 14 days are not reused (volumes still are)', () => {
    const c = analysedContent({ aiSearchState: { status: 'ok', at: new Date(Date.now() - 15 * DAY) } });
    const r = delta.deltaReuseOf(c);
    assert.equal(r.ai, false);
    assert.equal(r.volumes, true);
    process.env.RESCORE_AI_MAX_AGE_DAYS = '30';
    assert.equal(delta.deltaReuseOf(c).ai, true, 'the age limit is configurable');
  });

  test('a changed primary keyword or market makes it a full run', () => {
    assert.deepEqual(
      { ...delta.deltaReuseOf(analysedContent({ targetKeywords: ['hubspot crm'] })), aiAt: null, volumesAt: null },
      { ai: false, volumes: false, aiAt: null, volumesAt: null },
    );
    assert.equal(delta.deltaReuseOf(analysedContent({ country: 'DE' })).ai, false);
    // A secondary keyword change keeps the AI answers (sampled for keywords[0]) but not the volumes.
    const sec = delta.deltaReuseOf(analysedContent({ targetKeywords: ['crm software', 'crm apps'] }));
    assert.equal(sec.ai, true);
    assert.equal(sec.volumes, false);
  });

  test('failed or degraded AI search, or missing data, is never reused', () => {
    assert.equal(delta.deltaReuseOf(analysedContent({ aiSearchState: { status: 'failed', at: new Date() } })).ai, false);
    assert.equal(delta.deltaReuseOf(analysedContent({ analysisDegraded: { parts: ['format'] } })).ai, false);
    assert.equal(delta.deltaReuseOf(analysedContent({ aiConversations: [] })).ai, false);
    assert.equal(delta.deltaReuseOf(analysedContent({ analysisDegraded: { parts: ['discover'] } })).volumes, false);
    assert.equal(delta.deltaReuseOf(analysedContent({ keywordVolumes: [] })).volumes, false);
    assert.equal(delta.deltaReuseOf(analysedContent({ analyzedAt: new Date(Date.now() - 31 * DAY) })).volumes, false);
    assert.equal(delta.deltaReuseOf(analysedContent({ analyzedAt: null })).ai, false);
    assert.equal(delta.deltaReuseOf(null).ai, false);
  });

  test('DELTA_RESCORE=off makes every run a full run', () => {
    process.env.DELTA_RESCORE = 'off';
    const r = delta.deltaReuseOf(analysedContent());
    assert.equal(r.ai || r.volumes, false);
  });

  // Review (A2 medium): volumes are dated by when they were fetched, not by
  // the last run (every run resets analyzedAt).
  test('volumes are dated by volumesFetchedAt, not analyzedAt', () => {
    const now = Date.now();
    const old = analysedContent({ analyzedAt: new Date(now - DAY), volumesFetchedAt: new Date(now - 31 * DAY) });
    assert.equal(delta.deltaReuseOf(old).volumes, false, 'fetched 31 days ago: not reused, however recent the last run');
    const recent = analysedContent({ analyzedAt: new Date(now - DAY), volumesFetchedAt: new Date(now - 10 * DAY) });
    const r = delta.deltaReuseOf(recent);
    assert.equal(r.volumes, true);
    assert.equal(+r.volumesAt, now - 10 * DAY, 'known_volumes_at is the fetch date');
    // A row from before the field: its last (full) run.
    const legacy = analysedContent({ analyzedAt: new Date(now - 3 * DAY) });
    assert.equal(+delta.deltaReuseOf(legacy).volumesAt, now - 3 * DAY);
    // A date in the future is not trusted.
    assert.equal(delta.deltaReuseOf(analysedContent({ volumesFetchedAt: new Date(now + 2 * DAY) })).volumes, false);
  });
});

test('volumesFetchedAtOf: carried on reuse, the engine\'s date otherwise, never later than the ask', () => {
  const asked = new Date('2026-12-18T02:00:00Z');
  const carried = new Date('2026-12-01T00:00:00Z');
  assert.equal(+delta.volumesFetchedAtOf({ reuse: { volumes: true, volumesAt: carried }, discoverData: { volumes_fetched_at: '2026-12-17T00:00:00Z' }, askedAt: asked }), +carried, 'a reuse never resets it');
  assert.equal(+delta.volumesFetchedAtOf({ discoverData: { volumes_fetched_at: '2026-11-20T00:00:00Z', keyword_volumes: [{}] }, askedAt: asked }), Date.parse('2026-11-20T00:00:00Z'), 'a cache hit keeps its age');
  assert.equal(+delta.volumesFetchedAtOf({ discoverData: { volumes_fetched_at: '2026-12-19T00:00:00Z' }, askedAt: asked }), +asked, 'never later than the ask');
  assert.equal(+delta.volumesFetchedAtOf({ discoverData: { keyword_volumes: [{ keyword: 'crm' }] }, askedAt: asked }), +asked, 'an older engine: the ask');
  assert.equal(delta.volumesFetchedAtOf({ discoverData: { keyword_volumes: [] }, askedAt: asked }), null, 'no volumes, no date');
  assert.equal(delta.volumesFetchedAtOf(), null);
});

test('knownVolumesOf: positive volumes only, deduped, engine wire shape', () => {
  const kv = delta.knownVolumesOf(analysedContent());
  assert.deepEqual(kv, [
    { keyword: 'crm software', search_volume: 5400, difficulty: 40, cpc: 12.5 },
    { keyword: 'best crm', search_volume: 2900, difficulty: 30 },
    { keyword: 'pipeline', search_volume: 720, difficulty: 10 },
  ]);
});

test('withStoredVolumes restores keyword and related-search volumes', () => {
  const merged = delta.withStoredVolumes({
    candidates: [],
    related_searches: [{ query: 'crm free' }, { query: 'Best CRM' }, { query: 'new query' }],
  }, analysedContent());
  assert.equal(merged.keyword_volumes.length, 2);
  assert.deepEqual(merged.related_searches[0], { query: 'Best CRM', search_volume: 2900, difficulty: 30 });
  assert.equal(merged.related_searches.length, 3);
});

test('deltaAnalyzeFields / deltaDiscoverFields', () => {
  const c = analysedContent();
  const reuse = delta.deltaReuseOf(c);
  const a = delta.deltaAnalyzeFields(reuse, c);
  assert.equal(a.ai_search, 'skip');
  assert.equal(a.volume_mode, 'cache_only');
  assert.equal(a.known_volumes.length, 3);
  assert.equal(a.known_volumes_at, new Date(c.analyzedAt).toISOString());
  assert.deepEqual(delta.deltaDiscoverFields(reuse), { skip_volumes: true });
  assert.deepEqual(delta.deltaAnalyzeFields(null, c), {});
  assert.deepEqual(delta.deltaDiscoverFields({ ai: true, volumes: false }), {});
});

// ─── runAnalysis with a delta (A2) ─────────────────────────────

const real = {
  fetch: global.fetch,
  findById: Content.findById,
  findOneAndUpdate: Content.findOneAndUpdate,
  updateOne: Content.updateOne,
  exists: Content.exists,
  wsFindById: Workspace.findById,
  getTier: tierService.getOrgTierConfig,
  record: costLedger.record,
};

function stubRun(content, engine) {
  const writes = [];
  const bodies = {};
  const ledger = [];
  Content.findById = (id) => {
    const p = Promise.resolve(content);
    p.select = () => ({ lean: async () => null }); // outcome snapshot: skipped
    return p;
  };
  Content.findOneAndUpdate = async (filter, update) => { writes.push(update && update.$set); return { _id: 'c1' }; };
  Content.updateOne = async () => ({ matchedCount: 1 });
  Content.exists = async () => true;
  Workspace.findById = () => ({ select: () => ({ lean: async () => ({ organizationId: 'o1' }) }) });
  tierService.getOrgTierConfig = async () => ({ tier: 'pro' });
  costLedger.record = async (row) => { ledger.push(row); return null; };
  global.fetch = async (url, opts) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    let body = null;
    try { body = JSON.parse(opts.body); } catch { /* GET */ }
    bodies[path] = body;
    // The jobs API answers 404 (an engine without it), so the run uses the
    // synchronous /api/analyze, which needs no polling.
    if (path === '/api/analyze/jobs') return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    const data = engine(path, body);
    // An engine error answer: { __status, body }.
    if (data && data.__status) return { ok: false, status: data.__status, json: async () => data.body, text: async () => JSON.stringify(data.body) };
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return { writes, bodies, ledger };
}

// The Content row after a run's writes (what the next re-score reads).
function applyRun(content, writes) {
  const done = writes.find((w) => w && w.analysisStatus === 'ready');
  assert.ok(done, 'the run delivered');
  return { ...content, ...done };
}

describe('runAnalysis delta re-score', () => {
  afterEach(() => {
    global.fetch = real.fetch;
    Content.findById = real.findById;
    Content.findOneAndUpdate = real.findOneAndUpdate;
    Content.updateOne = real.updateOne;
    Content.exists = real.exists;
    Workspace.findById = real.wsFindById;
    tierService.getOrgTierConfig = real.getTier;
    costLedger.record = real.record;
  });

  const deltaEngine = (path, body) => {
    if (path === '/api/discover') {
      return {
        candidates: [],
        related_searches: [{ query: 'best crm' }],
        data_costs: [{ step: 'data:serper', model: 'serper/search', cost: 0.002 }],
      };
    }
    if (path === '/api/analyze') {
      // An engine that honours ai_search "skip".
      return {
        content_brief: { terms: [] },
        ai_answer_analysis_status: body && body.ai_search === 'skip' ? 'skipped' : 'ok',
        pipeline_steps: [{ step: 'data:dataforseo_volume', model: 'dataforseo/google_ads_search_volume_live', cost: 0.075 }],
      };
    }
    if (path === '/api/recommend-outline') return { h1: 'H1', sections: [{ h2: 'A' }] };
    if (path === '/api/ai-format-recommend') throw new Error('format must not be asked on a delta run');
    return {};
  };

  test('reuses AI answers and volumes: request flags, kept fields, not degraded', async () => {
    const content = analysedContent();
    const reuse = delta.deltaReuseOf(content);
    const { writes, bodies, ledger } = stubRun(content, deltaEngine);
    await runAnalysis('c1', { runId: 'r1', refresh: true, reuse });

    assert.equal(bodies['/api/discover'].skip_volumes, true);
    const a = bodies['/api/analyze'];
    assert.equal(a.ai_search, 'skip');
    assert.equal(a.volume_mode, 'cache_only');
    assert.equal(a.known_volumes.length, 3);
    assert.equal(bodies['/api/ai-format-recommend'], undefined, 'no format call');
    assert.deepEqual(bodies['/api/recommend-outline'].ai_conversations.map((c) => c.answer), ['stored answer'], 'outline gets the stored answers');

    const done = writes.find((w) => w && w.analysisStatus === 'ready');
    assert.ok(done, 'the run delivered');
    assert.equal(done.analysisDegraded, null, 'a delta run is complete');
    assert.equal('aiConversations' in done, false, 'stored answers are kept');
    assert.equal('aiAnswerAnalysis' in done, false);
    assert.equal('aiFormatData' in done, false);
    assert.equal(done.aiSearchState.status, 'ok');
    assert.equal(+done.aiSearchState.at, +content.aiSearchState.at, 'the answers keep their date');
    assert.ok(done.aiSearchState.reusedAt instanceof Date);
    assert.equal(done.keywordVolumes.length, 2, 'stored keyword volumes kept');
    assert.equal(done.relatedSearches[0].search_volume, 2900, 'related-search volume restored');

    // A6: discover and analyze vendor fees reach the ledger.
    const models = ledger.map((r) => `${r.model}:${r.costUsdOverride}`);
    assert.ok(models.includes('serper/search:0.002'), models.join(','));
    assert.ok(models.includes('dataforseo/google_ads_search_volume_live:0.075'), models.join(','));
  });

  test('an engine that ignores ai_search runs in full and its fresh answers are used', async () => {
    const content = analysedContent();
    const oldEngine = (path) => {
      if (path === '/api/discover') return { candidates: [] };
      if (path === '/api/analyze') {
        return {
          content_brief: { terms: [] },
          ai_answer_analysis_status: 'ok',
          ai_engine_status: [{ engine: 'chatgpt', status: 'ok', answers: 1 }],
          conversations: [{ engine: 'chatgpt', prompt: 'crm software', answer: 'fresh answer' }],
          ai_answer_analysis: { query_groups: [{ query: 'crm software', nlp_phrases: ['x'] }] },
          ai_format: { recommended_format: 'guide' },
        };
      }
      if (path === '/api/recommend-outline') return { h1: 'H1', sections: [] };
      return {};
    };
    const { writes } = stubRun(content, oldEngine);
    await runAnalysis('c1', { runId: 'r1', refresh: true, reuse: { ai: true, volumes: false, aiAt: new Date(), volumesAt: null } });
    const done = writes.find((w) => w && w.analysisStatus === 'ready');
    assert.ok(done);
    assert.deepEqual(done.aiConversations.map((c) => c.answer), ['fresh answer']);
    assert.equal(done.aiSearchState.reusedAt, undefined);
  });

  // Review (A2 medium): chained re-scores. Day 0 a full run fetched the
  // volumes; day 25 a re-score reuses them and keeps their date; day 50 they
  // are 50 days old, so that re-score asks for volumes again, although the
  // last run (day 25) is only 25 days old.
  test('chained re-scores: a reuse keeps the fetch date, so reuse stops 30 days after the fetch', async () => {
    const now = Date.now();
    const day0 = new Date(now - 25 * DAY);
    let content = analysedContent({ analyzedAt: day0, volumesFetchedAt: day0, aiSearchState: { status: 'ok', at: new Date(now - DAY) } });

    // Day 25: reuse.
    const reuse25 = delta.deltaReuseOf(content, now);
    assert.equal(reuse25.volumes, true);
    let run = stubRun(content, deltaEngine);
    await runAnalysis('c1', { runId: 'r25', refresh: true, reuse: reuse25 });
    assert.equal(run.bodies['/api/analyze'].known_volumes_at, day0.toISOString(), 'seeded with the real fetch date');
    content = applyRun(content, run.writes);
    assert.equal(+content.volumesFetchedAt, +day0, 'the reuse carried the date forward');
    assert.ok(+content.analyzedAt > +day0, 'the run itself is new');

    // Day 50 (25 days after the day-25 run).
    const day50 = now + 25 * DAY;
    const reuse50 = delta.deltaReuseOf(content, day50);
    assert.equal(reuse50.volumes, false, 'fetched 50 days before: not reused');
    assert.equal(delta.deltaReuseOf({ ...content, volumesFetchedAt: undefined }, day50).volumes, true, 'dated by analyzedAt (the old rule) it would have been');

    // The full run takes the engine's date for the fresh volumes (a cache hit
    // 5 days old here), never the run's own.
    const cacheHit = new Date(now - 5 * DAY).toISOString();
    run = stubRun(content, (path, body) => {
      if (path === '/api/discover') return { candidates: [], keyword_volumes: [{ keyword: 'crm software', search_volume: 5500 }], volumes_fetched_at: cacheHit };
      return deltaEngine(path, body);
    });
    await runAnalysis('c1', { runId: 'r50', refresh: true, reuse: reuse50.ai ? { ...reuse50, volumes: false } : null });
    assert.equal(run.bodies['/api/discover'].skip_volumes, undefined, 'volumes asked for');
    content = applyRun(content, run.writes);
    assert.equal(content.volumesFetchedAt.toISOString(), cacheHit);
  });

  test('A6 review: a failed discover still books the searches it billed', async () => {
    const content = analysedContent();
    const { ledger } = stubRun(content, (path, body) => {
      if (path === '/api/discover') return { __status: 502, body: { error: 'SERP fetch failed', data_costs: [{ step: 'data:serper', model: 'serper/search', cost: 0.001 }] } };
      return deltaEngine(path, body);
    });
    await runAnalysis('c1', { runId: 'r1', refresh: true });
    const rows = ledger.filter((r) => r.model === 'serper/search');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].costUsdOverride, 0.001);
    assert.equal(rows[0].action, 'analyze');
  });

  test('a full run sends none of the delta fields', async () => {
    const content = analysedContent();
    const { bodies } = stubRun(content, deltaEngine);
    await runAnalysis('c1', { runId: 'r1', refresh: true });
    assert.equal(bodies['/api/discover'].skip_volumes, undefined);
    const a = bodies['/api/analyze'];
    assert.equal(a.ai_search, undefined);
    assert.equal(a.known_volumes, undefined);
    assert.equal(a.volume_mode, undefined);
  });
});

// A6 review: the drift sweep's discover books its Serper fees too.
test('A6 review: checkContentDrift records the discover data costs (ok and error answers)', async () => {
  const { checkContentDrift } = require('../src/services/driftService');
  const ledger = [];
  costLedger.record = async (row) => { ledger.push(row); return null; };
  try {
    global.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ candidates: [{ url: 'https://a.com' }], data_costs: [{ step: 'data:serper', model: 'serper/search', cost: 0.002 }] }),
    });
    const doc = { _id: 'c9', workspaceId: 'w1', targetKeywords: ['crm'], competitors: [{ url: 'https://a.com' }] };
    await checkContentDrift(doc, { orgId: 'o1', tier: 'pro' });
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].action, 'drift');
    assert.equal(ledger[0].organizationId, 'o1');
    assert.equal(ledger[0].costUsdOverride, 0.002);
    assert.equal(ledger[0].metadata.contentId, 'c9');

    global.fetch = async () => ({ ok: false, status: 502, text: async () => JSON.stringify({ error: 'x', data_costs: [{ step: 'data:serper', model: 'serper/search', cost: 0.001 }] }) });
    await assert.rejects(() => checkContentDrift(doc, { orgId: 'o1', tier: 'pro' }), /discover returned 502/);
    assert.equal(ledger.length, 2, 'the failed check booked its search');
  } finally {
    global.fetch = real.fetch;
    costLedger.record = real.record;
  }
});
