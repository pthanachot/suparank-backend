/**
 * Phase E — the async analyze client (analyzeViaEngine, exercised through
 * runAnalysis). Pins the submit → poll protocol against the engine's
 * /api/analyze/jobs API:
 *   - submit 202 → poll until done → result consumed like a sync response
 *   - submit 404 (old engine) → synchronous /api/analyze fallback
 *   - poll 404 (engine restarted, job lost) → analysis fails, not hangs
 *   - job failed → analysis fails with the job's error
 *   - opts.refresh → body refresh: true (re-analysis bypasses the engine cache)
 *   - result cache_hit: true → cost ledger records NOTHING (the original run
 *     already paid; re-recording would double-count COGS)
 *
 * ENGINE_JOB_POLL_MS is read at module load, so it is set before requiring
 * the controller (each test file runs in its own process under node --test).
 */

process.env.ENGINE_JOB_POLL_MS = '5';
// AI Search re-trace N-A7: a fast heartbeat so the lost-row stop is testable.
// Content.updateOne (the heartbeat) is stubbed to match in every test below.
process.env.ANALYSIS_HEARTBEAT_MS = '20';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const tierService = require('../src/services/tierService');
const costLedger = require('../src/services/costLedgerService');
const { runAnalysis } = require('../src/controllers/analysisController');

const creditService = require('../src/services/creditService');

const originals = {
  cFindById: Content.findById,
  cFindByIdAndUpdate: Content.findByIdAndUpdate,
  cFindOneAndUpdate: Content.findOneAndUpdate,
  cUpdateOne: Content.updateOne,
  cExists: Content.exists,
  wFindById: Workspace.findById,
  tierCfg: tierService.getOrgTierConfig,
  incQuota: tierService.incrementQuota,
  decQuota: tierService.decrementQuota,
  ledger: costLedger.record,
  settle: creditService.settle,
  refund: creditService.refund,
  fetch: global.fetch,
};
after(() => {
  Content.findById = originals.cFindById;
  Content.findByIdAndUpdate = originals.cFindByIdAndUpdate;
  Content.findOneAndUpdate = originals.cFindOneAndUpdate;
  Content.updateOne = originals.cUpdateOne;
  Content.exists = originals.cExists;
  Workspace.findById = originals.wFindById;
  tierService.getOrgTierConfig = originals.tierCfg;
  tierService.incrementQuota = originals.incQuota;
  tierService.decrementQuota = originals.decQuota;
  costLedger.record = originals.ledger;
  creditService.settle = originals.settle;
  creditService.refund = originals.refund;
  global.fetch = originals.fetch;
});

describe('runAnalysis async job protocol', () => {
  let statusWrites; // captured run-write $set payloads
  let ledgerRows;

  beforeEach(() => {
    statusWrites = [];
    ledgerRows = [];
    Content.findById = async () => ({
      _id: 'c1', workspaceId: 'ws1', targetKeywords: ['crm software'], contentNumber: 5,
    });
    // AI Search audit A2: every run write is a findOneAndUpdate filtered on
    // the run id (it was an unconditional findByIdAndUpdate).
    Content.findOneAndUpdate = async (_filter, u) => { statusWrites.push(u && u.$set); return {}; };
    Content.updateOne = async () => ({ matchedCount: 1 }); // heartbeat: the run owns the row
    Workspace.findById = () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1' }) }) });
    tierService.getOrgTierConfig = async () => ({ tier: 'professional', config: {} });
    costLedger.record = (row) => { ledgerRows.push(row); };
  });

  function lastStatus() {
    for (let i = statusWrites.length - 1; i >= 0; i--) {
      if (statusWrites[i] && statusWrites[i].analysisStatus) return statusWrites[i];
    }
    return {};
  }

  const jobResult = (extra = {}) => ({
    content_brief: { pipeline_cost: 0.02 },
    competitor_pages: [],
    conversations: [],
    pipeline_steps: [{ step: 's1', model: 'm', prompt_tokens: 10, completion_tokens: 5, cost: 0.02 }],
    ...extra,
  });

  // Builds a fetch stub: submitStatus/pollSequence drive the job endpoints;
  // everything else fails fast (runAnalysis tolerates those).
  function stubFetch({ submit, polls, onSync }) {
    let pollIdx = 0;
    const calls = { submits: [], syncBodies: [], pollCount: 0 };
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/api/analyze/jobs')) {
        calls.submits.push(JSON.parse(opts.body));
        return submit;
      }
      if (u.includes('/api/analyze/jobs/')) {
        calls.pollCount++;
        const p = polls[Math.min(pollIdx, polls.length - 1)];
        pollIdx++;
        return p;
      }
      if (u.endsWith('/api/analyze')) {
        calls.syncBodies.push(JSON.parse(opts.body));
        return onSync || { ok: false, status: 502, text: async () => 'down', json: async () => ({}) };
      }
      return { ok: false, status: 502, text: async () => 'down', json: async () => ({}) };
    };
    return calls;
  }

  const okJSON = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });

  it('submit 202 → polls until done → analysis succeeds', async () => {
    const calls = stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'queued' }),
      polls: [
        okJSON({ job_id: 'j1', status: 'running' }),
        okJSON({ job_id: 'j1', status: 'done', result: jobResult() }),
      ],
    });
    // The 202 body is delivered via json(); status code 202 vs 200 is not
    // material to the client — .ok is.
    await runAnalysis('c1');
    assert.equal(calls.submits.length, 1);
    assert.ok(calls.pollCount >= 2, 'should have polled through running to done');
    assert.equal(calls.syncBodies.length, 0, 'no sync fallback on a healthy engine');
    // Analysis proceeded past analyze (benchmark persisted → status ready at the end)
    assert.equal(lastStatus().analysisStatus, 'ready');
    assert.equal(ledgerRows.length, 1, 'fresh run records its pipeline step');
  });

  it('submit 404 (old engine) → falls back to synchronous /api/analyze', async () => {
    const calls = stubFetch({
      submit: { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' },
      polls: [],
      onSync: okJSON(jobResult()),
    });
    await runAnalysis('c1');
    assert.equal(calls.syncBodies.length, 1, 'must fall back to the sync endpoint');
    assert.equal(lastStatus().analysisStatus, 'ready');
  });

  it('poll 404 (job lost to an engine restart) → analysis fails, never hangs', async () => {
    stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'queued' }),
      polls: [{ ok: false, status: 404, json: async () => ({}), text: async () => 'unknown job' }],
    });
    await runAnalysis('c1');
    const s = lastStatus();
    assert.equal(s.analysisStatus, 'failed');
    // QA B09: a stable code + friendly copy, never the raw engine text.
    assert.equal(s.analysisErrorCode, 'server_restart');
    assert.match(s.analysisError || '', /^transient: /, 'a lost job is our fault → free retry');
    assert.doesNotMatch(s.analysisError || '', /job lost|engine/i);
  });

  it('job failed → analysis fails with the job error', async () => {
    stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'queued' }),
      polls: [okJSON({ job_id: 'j1', status: 'failed', error: 'could not crawl any competitor pages' })],
    });
    await runAnalysis('c1');
    const s = lastStatus();
    assert.equal(s.analysisStatus, 'failed');
    assert.equal(s.analysisErrorCode, 'no_sources');
    assert.doesNotMatch(s.analysisError || '', /could not crawl/, 'raw engine text stays in the logs');
  });

  it('transient analyze failure (context deadline) retries and succeeds — resubmits, ends ready', async () => {
    process.env.ANALYZE_RETRY_BACKOFF_MS = '0'; // no wait in tests
    let submitCount = 0;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/analyze/jobs')) {
        submitCount++;
        return { ok: true, status: 202, json: async () => ({ job_id: `j${submitCount}`, status: 'queued' }), text: async () => '' };
      }
      if (u.includes('/api/analyze/jobs/')) {
        // 1st attempt's job fails transiently; the resubmitted job is done.
        return submitCount <= 1
          ? { ok: true, status: 200, json: async () => ({ status: 'failed', error: 'structure synthesis: read response: context deadline exceeded' }) }
          : { ok: true, status: 200, json: async () => ({ status: 'done', result: jobResult() }) };
      }
      return { ok: false, status: 502, text: async () => 'down', json: async () => ({}) }; // discover/outline best-effort
    };
    await runAnalysis('c1'); // no opts.bill → the free initial analysis
    assert.equal(submitCount, 2, 'a transient failure should trigger exactly one resubmit');
    assert.equal(lastStatus().analysisStatus, 'ready', 'the retry succeeded → ready, not failed');
    delete process.env.ANALYZE_RETRY_BACKOFF_MS;
  });

  it('non-retryable engine failure (could not crawl) does NOT retry', async () => {
    process.env.ANALYZE_RETRY_BACKOFF_MS = '0';
    let submitCount = 0;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/analyze/jobs')) { submitCount++; return { ok: true, status: 202, json: async () => ({ job_id: 'j', status: 'queued' }) }; }
      if (u.includes('/api/analyze/jobs/')) return { ok: true, status: 200, json: async () => ({ status: 'failed', error: 'could not crawl any competitor pages' }) };
      return { ok: false, status: 502, text: async () => 'down', json: async () => ({}) };
    };
    await runAnalysis('c1');
    assert.equal(submitCount, 1, 'a content-level failure must not resubmit');
    const s = lastStatus();
    assert.equal(s.analysisStatus, 'failed');
    assert.ok(!/^transient:/.test(s.analysisError || ''), 'crawl failure is not tagged transient');
    delete process.env.ANALYZE_RETRY_BACKOFF_MS;
  });

  it('opts.refresh → submit body carries refresh: true', async () => {
    const calls = stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'done' }),
      polls: [okJSON({ job_id: 'j1', status: 'done', result: jobResult() })],
    });
    await runAnalysis('c1', { refresh: true });
    assert.equal(calls.submits[0].refresh, true);
  });

  it('no refresh by default (first analysis may use the engine cache)', async () => {
    const calls = stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'done' }),
      polls: [okJSON({ job_id: 'j1', status: 'done', result: jobResult() })],
    });
    await runAnalysis('c1');
    assert.equal('refresh' in calls.submits[0], false);
  });

  it('cache_hit result → cost ledger records nothing (no double-counted COGS)', async () => {
    stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'done' }),
      polls: [okJSON({ job_id: 'j1', status: 'done', result: jobResult({ cache_hit: true }) })],
    });
    await runAnalysis('c1');
    assert.equal(lastStatus().analysisStatus, 'ready', 'cache hit is still a successful analysis');
    assert.equal(ledgerRows.length, 0, 'cached pipeline_steps must not be re-recorded');
  });

  // AI Search audit A15: the job this submit joined records its own cost.
  it('deduped submit → cost ledger records nothing', async () => {
    stubFetch({
      submit: okJSON({ job_id: 'j1', status: 'running', deduped: true }),
      polls: [okJSON({ job_id: 'j1', status: 'done', result: jobResult() })],
    });
    await runAnalysis('c1');
    assert.equal(lastStatus().analysisStatus, 'ready');
    assert.equal(ledgerRows.length, 0);
  });
});

// AI Search audit A1/A2/A14/D2/D3/E7: what a run stores and bills.
describe('runAnalysis results, degraded parts and billing', () => {
  let writes; let filters; let settles; let refunds; let audits; let givenBack; let calls;
  const okJSON = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
  const fail = { ok: false, status: 502, text: async () => 'down', json: async () => ({}) };
  const groups = { query_groups: [{ parent_prompt: 'q', nlp_phrases: [{ phrase: 'p' }] }] };
  const AI_FORMAT = { keyword: 'crm software', recommended_format: 'listicle', nlp_terms: [{ term: 't' }] };
  const INPUTS = { keywords: ['crm software'], country: '', language: 'en', contentType: '' };

  // A fully healthy engine; `over` replaces parts of it.
  function engine(over = {}) {
    calls = { formatBodies: [] };
    const result = {
      content_brief: { keyword: 'crm software' },
      competitor_pages: [],
      conversations: [{ engine: 'google_aio', prompt: 'q', answer: 'a', surface: 'ai_mode' }, { engine: 'chatgpt', prompt: 'q', answer: 'b', surface: 'x' }],
      ai_answer_analysis: groups,
      ai_answer_analysis_status: 'ok',
      ai_engine_status: [{ engine: 'chatgpt', status: 'ok', answers: 2 }],
      ai_format: AI_FORMAT,
      ai_analysis: { citation_appearance: [{ domain: 'x.com', appearances: 1, samples: 2, rate: 0.5 }] },
      crawl_errors: [{ url: 'https://a.example', reason: 'timeout' }],
      ...(over.result || {}),
    };
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/api/analyze/jobs')) return okJSON({ job_id: 'j1', status: 'done' });
      if (u.includes('/api/analyze/jobs/')) return okJSON({ status: 'done', result });
      if (u.endsWith('/api/discover')) return over.discover || okJSON({ candidates: [], related_searches: ['r'] });
      if (u.endsWith('/api/ai-format-recommend')) { calls.formatBodies.push(JSON.parse(opts.body)); return over.format || okJSON(AI_FORMAT); }
      if (u.endsWith('/api/recommend-outline')) return over.outline || okJSON({ h1: 'H', sections: [] });
      return fail;
    };
  }

  function stubContent(row = {}, { readyWins = true } = {}) {
    Content.findById = async () => ({
      _id: 'c1', workspaceId: 'ws1', userId: 'u1', contentNumber: 5, targetKeywords: ['crm software'],
      analysisRunId: 'run-1', ...row,
    });
    Content.findOneAndUpdate = async (filter, u) => {
      filters.push(filter);
      writes.push(u.$set);
      return u.$set.analysisStatus === 'ready' && !readyWins ? null : {};
    };
  }

  beforeEach(() => {
    writes = []; filters = []; settles = []; refunds = []; audits = []; givenBack = [];
    Content.updateOne = async () => ({ matchedCount: 1 }); // heartbeat: the run owns the row
    Workspace.findById = () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1' }) }) });
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: {} });
    tierService.incrementQuota = async (q) => { audits.push(q); };
    tierService.decrementQuota = async (q) => { givenBack.push(q); };
    costLedger.record = () => {};
    creditService.settle = async (id, amount) => { settles.push([id, amount]); return { refunded: 0 }; };
    creditService.refund = async (id) => { refunds.push(id); return { refunded: 10 }; };
  });

  const ready = () => writes.find((w) => w.analysisStatus === 'ready');
  const paid = { runId: 'run-1', refresh: true, quota: { counterKey: 'auditsRun' }, bill: { action: 'reScore', userId: 'u1', txId: 'tx1', amount: 10 } };

  it('every run write is filtered on its run id and on the row still being in progress', async () => {
    engine();
    stubContent();
    await runAnalysis('c1', { runId: 'run-1' });
    assert.ok(filters.length >= 2);
    for (const f of filters) {
      assert.equal(f.analysisRunId, 'run-1');
      assert.deepEqual(f.analysisStatus, { $in: ['pending', 'analyzing'] });
    }
  });

  // AI Search re-trace A3: the audit is counted when the paid run is claimed
  // (reanalyze), so a delivered run keeps it and counts nothing itself.
  it('a complete paid run settles the reservation and keeps the audit counted at its claim', async () => {
    engine();
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    await runAnalysis('c1', paid);
    const r = ready();
    assert.equal(r.analysisDegraded, null);
    assert.equal(r.analysisRetryFreeInputs, null);
    assert.equal(r.analysisAuditQuota, null, 'the row no longer holds an audit to give back');
    assert.deepEqual(settles, [['tx1', 10]]);
    assert.equal(refunds.length, 0);
    assert.equal(audits.length, 0, 'never counted by the run');
    assert.equal(givenBack.length, 0);
  });

  it('a settle that keeps failing never flips the delivered run (A8, N-A3: three tries)', async () => {
    process.env.CREDIT_RETRY_BACKOFF_MS = '0';
    engine();
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    let tries = 0;
    creditService.settle = async () => { tries++; throw new Error('credit store blip'); };
    await runAnalysis('c1', paid);
    delete process.env.CREDIT_RETRY_BACKOFF_MS;
    assert.equal(tries, 3, 'tried three times');
    assert.equal(writes.filter((w) => w.analysisStatus === 'failed').length, 0);
    assert.equal(givenBack.length, 0, 'the result was delivered: the audit stays counted');
  });

  it('a settle that fails once goes through on the retry (N-A3)', async () => {
    process.env.CREDIT_RETRY_BACKOFF_MS = '0';
    engine();
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    let tries = 0;
    creditService.settle = async (id, amount) => { tries++; if (tries === 1) throw new Error('blip'); settles.push([id, amount]); };
    await runAnalysis('c1', paid);
    delete process.env.CREDIT_RETRY_BACKOFF_MS;
    assert.equal(tries, 2);
    assert.deepEqual(settles, [['tx1', 10]]);
    assert.equal(refunds.length, 0);
  });

  it('uses the engine ai_format (no second AI pass) and keeps the citation data on it (E7)', async () => {
    engine();
    stubContent();
    await runAnalysis('c1', { runId: 'run-1' });
    assert.equal(calls.formatBodies.length, 0, 'no /api/ai-format-recommend call');
    const r = ready();
    assert.equal(r.aiFormatData.recommendedFormat, 'listicle');
    assert.equal(r.aiFormatData.citationAppearance[0].domain, 'x.com');
    assert.equal(r.aiConversations[0].surface, 'ai_mode', 'C1 surface kept');
    assert.equal('surface' in r.aiConversations[1], false, 'unknown surface dropped');
    assert.deepEqual(r.crawlErrors, [{ url: 'https://a.example', reason: 'timeout' }]);
    assert.equal(r.aiSearchState.status, 'ok');
    assert.deepEqual(r.analyzedInputs, INPUTS);
  });

  it('an engine without ai_format gets the format call with the run locale', async () => {
    // An OLDER engine: no ai_format and no ai_engine_status. (A current engine
    // omits ai_format only when it found no sources, and gets no second call.)
    engine({ result: { ai_format: undefined, ai_engine_status: undefined } });
    stubContent({ country: 'DE', language: 'de' });
    await runAnalysis('c1', { runId: 'run-1' });
    assert.equal(calls.formatBodies.length, 1);
    assert.equal(calls.formatBodies[0].gl, 'de');
    assert.equal(calls.formatBodies[0].language_code, 'de');
    assert.equal(ready().aiFormatData.recommendedFormat, 'listicle');
  });

  it('a degraded paid run is refunded, counts no audit, and earns a free retry (D3)', async () => {
    engine({ result: { ai_answer_analysis_status: 'engines_unavailable', ai_answer_analysis: null, conversations: [] } });
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    await runAnalysis('c1', paid);
    const r = ready();
    assert.deepEqual(Array.from(r.analysisDegraded.parts), ['ai_search']);
    assert.deepEqual(r.analysisRetryFreeInputs, INPUTS);
    assert.deepEqual(refunds, ['tx1']);
    assert.equal(settles.length, 0);
    assert.equal(audits.length, 0);
    assert.equal(givenBack.length, 1, 'A3: the audit counted at the claim is given back');
  });

  it('a degraded part keeps its earlier value when the inputs are unchanged', async () => {
    // An empty AI result that a provider failure explains (an `ok` result with
    // one engine down is stored as usual, see aiSearchDegraded).
    engine({ result: { ai_answer_analysis_status: 'no_conversations', ai_answer_analysis: null, conversations: [], ai_engine_status: [{ engine: 'chatgpt', status: 'rate_limited', answers: 0 }] }, outline: fail });
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    await runAnalysis('c1', { runId: 'run-1' });
    const r = ready();
    assert.deepEqual(Array.from(r.analysisDegraded.parts).sort(), ['ai_search', 'outline']);
    assert.equal('aiConversations' in r, false, 'previous AI answers kept');
    assert.equal('aiAnswerAnalysis' in r, false);
    assert.equal('recommendedOutline' in r, false, 'previous outline kept');
    assert.ok(Array.isArray(r.relatedSearches), 'healthy parts are written');
  });

  it('a degraded part is cleared when the inputs changed (format keeps its citation data as partial)', async () => {
    // An older engine whose format call really failed (503). Its 502 means "no
    // citations or crawlable sources", which is no data rather than a failure.
    const formatDown = { ok: false, status: 503, text: async () => 'down', json: async () => ({}) };
    engine({ result: { ai_format: undefined, ai_engine_status: undefined }, format: formatDown, discover: fail });
    stubContent({ analyzedAt: new Date(), analyzedInputs: { ...INPUTS, keywords: ['old topic'] } });
    await runAnalysis('c1', { runId: 'run-1' });
    const r = ready();
    assert.deepEqual(Array.from(r.analysisDegraded.parts).sort(), ['discover', 'format']);
    assert.deepEqual(r.relatedSearches, []);
    assert.equal(r.aiFormatData.partial, true);
    assert.equal(r.aiFormatData.citationAppearance[0].domain, 'x.com');
  });

  it('no_conversations with every engine empty is a real result, not degraded', async () => {
    engine({ result: { ai_answer_analysis_status: 'no_conversations', ai_answer_analysis: null, conversations: [], ai_engine_status: [{ engine: 'chatgpt', status: 'empty', answers: 0 }] } });
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    await runAnalysis('c1', paid);
    assert.equal(ready().analysisDegraded, null);
    assert.equal(ready().aiSearchState.status, 'no_conversations');
    assert.deepEqual(settles, [['tx1', 10]]);
  });

  it('a superseded or deleted run (success write matches nothing) is refunded and its audit given back (A14, A3)', async () => {
    engine();
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS }, { readyWins: false });
    await runAnalysis('c1', paid);
    assert.deepEqual(refunds, ['tx1']);
    assert.equal(settles.length, 0);
    assert.equal(audits.length, 0);
    // The row still held this run's audit (the CAS below cleared it): given back.
    assert.equal(givenBack.length, 1);
    const cas = filters.find((f) => 'analysisAuditQuota' in f);
    assert.equal(cas.analysisRunId, 'run-1');
  });

  // AI Search re-trace N-A7: the heartbeat finds the row swept.
  it('a run whose heartbeat matches nothing stops polling, writes nothing and releases its reservation', async () => {
    let polls = 0;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/analyze/jobs')) return okJSON({ job_id: 'j1', status: 'queued' });
      if (u.includes('/api/analyze/jobs/')) { polls++; return okJSON({ status: 'running' }); }
      if (u.endsWith('/api/discover')) return okJSON({ candidates: [] });
      return fail;
    };
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    // The sweep failed the row (and gave the audit back itself): the
    // heartbeat and the audit CAS match nothing, the row still exists.
    Content.updateOne = async () => ({ matchedCount: 0 });
    Content.findOneAndUpdate = async (filter, u) => {
      filters.push(filter);
      writes.push(u.$set);
      return 'analysisAuditQuota' in filter ? null : {};
    };
    Content.exists = async () => ({ _id: 'c1' });
    const started = Date.now();
    await runAnalysis('c1', paid);
    assert.ok(Date.now() - started < 5000, 'stopped long before the poll budget');
    assert.ok(polls < 200, `polled ${polls} times`);
    assert.equal(writes.filter((w) => w.analysisStatus === 'failed' || w.analysisStatus === 'ready').length, 0, 'nothing written');
    assert.deepEqual(refunds, ['tx1']);
    assert.equal(settles.length, 0);
    assert.equal(givenBack.length, 0, 'the sweep that won the row gave the audit back, not the run');
  });

  it('a failed paid run is refunded and binds its free retry to its inputs', async () => {
    process.env.ANALYZE_RETRY_BACKOFF_MS = '0';
    global.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/analyze/jobs')) return okJSON({ job_id: 'j1', status: 'queued' });
      if (u.includes('/api/analyze/jobs/')) return { ok: false, status: 404, text: async () => 'gone', json: async () => ({}) };
      return fail;
    };
    stubContent({ analyzedAt: new Date(), analyzedInputs: INPUTS });
    await runAnalysis('c1', paid);
    delete process.env.ANALYZE_RETRY_BACKOFF_MS;
    const failed = writes.find((w) => w.analysisStatus === 'failed');
    assert.equal(failed.analysisErrorCode, 'server_restart');
    assert.deepEqual(failed.analysisRetryFreeInputs, INPUTS);
    assert.equal(failed.analysisAuditQuota, null, 'A3: the failure write clears the held audit');
    assert.deepEqual(refunds, ['tx1']);
    assert.equal(audits.length, 0);
    assert.equal(givenBack.length, 1, 'and the run gives it back');
  });
});
