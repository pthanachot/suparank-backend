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
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return { writes, bodies, ledger };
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
