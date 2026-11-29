'use strict';

/**
 * QA R9 item 2: the AI Search score for articles analysed before the phrase
 * step worked (QA B84), and the G7 free-retry cap.
 *   - L1 (stored answers, no phrases): a free re-score of the stored answers
 *     starts on GET benchmark, once per 24 h, and writes only AI Search data.
 *   - L2 (no stored answers) and an L1 whose re-score failed: the free full
 *     retry, bound to the primary keyword.
 *   - G7: at most 3 free retries per article per 24 h, enforced where the
 *     benchmark decides what to offer and in the atomic claim.
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const Content = require('../src/models/Content');
const analysisController = require('../src/controllers/analysisController');
const analysisEngine = require('../src/services/analysisEngine');
const trackerSeries = require('../src/services/trackerSeriesService');
const {
  retryFreeAvailable, freeRetriesUsedUp, presentAnalysisError, failureFields, freeRetryCapFilter, freeRetryLogPush,
  FREE_RETRIES_USED_UP_MESSAGE,
} = require('../src/services/analysisErrors');
const rescore = require('../src/services/aiSearchRescore');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-28T12:00:00Z');
const ANSWERS = [{ engine: 'gemini', prompt: 'What is a content brief?', answer: 'A content brief is a plan for a piece of content.', citations: [], fanout_queries: [] }];
const PHRASES = { query_groups: [{ parent_prompt: 'What is a content brief?', nlp_phrases: [{ phrase: 'a plan for a piece of content', type: 'definition', format: 'bold' }] }], recurring_concepts: [], dominant_format: 'definition' };

// A legacy ready row: analysed before aiSearchState, AI answers kept, no phrases.
const legacy = (over = {}) => ({
  _id: 'c1', contentNumber: 5, locked: false, workspaceId: 'w1',
  analysisStatus: 'ready', analyzedAt: new Date('2026-11-20T00:00:00Z'),
  targetKeywords: ['How to write a content brief', 'content brief template'],
  benchmark: { keywords: ['how to write a content brief'] },
  aiConversations: ANSWERS, aiAnswerAnalysis: null,
  ...over,
});

describe('which legacy rows get what (pure)', () => {
  test('L2 (no stored answers) gets the free full retry, also with secondary keywords', () => {
    const row = legacy({ aiConversations: [] });
    assert.equal(rescore.legacyAiSearchMissing(row), true, 'the primary keyword is compared, not the whole list');
    assert.equal(retryFreeAvailable(row, NOW), true);
    assert.equal(rescore.rescoreEligible(row, NOW), false, 'nothing stored to re-score');
  });

  test('L1 (stored answers) is re-scored first; the full retry only after the re-score failed', () => {
    const row = legacy();
    assert.equal(rescore.rescoreEligible(row, NOW), true);
    assert.equal(retryFreeAvailable(row, NOW), false, 'no full retry while the cheaper re-score has not run');
    const running = legacy({ aiSearchRescore: { status: 'running', runId: 'r', startedAt: new Date(NOW - 30 * 1000) } });
    assert.equal(rescore.rescoreRunning(running, NOW), true);
    assert.equal(rescore.rescoreEligible(running, NOW), false);
    const failed = legacy({ aiSearchRescore: { status: 'failed', runId: 'r', startedAt: new Date(NOW - 60 * 60 * 1000) } });
    assert.equal(rescore.legacyAiSearchMissing(failed), true);
    assert.equal(retryFreeAvailable(failed, NOW), true);
    assert.equal(rescore.rescoreEligible(failed, NOW), false, 'once per 24 h');
    assert.equal(rescore.rescoreEligible(failed, NOW + DAY), true, 'and again a day later');
    const dead = legacy({ aiSearchRescore: { status: 'running', runId: 'r', startedAt: new Date(NOW - 10 * 60 * 1000) } });
    assert.equal(rescore.rescoreRunning(dead, NOW), false, 'a run whose process died is not running');
    assert.equal(rescore.rescoreEligible(dead, NOW), true);
  });

  test('not legacy: a run that wrote aiSearchState, phrases present, keyword changed, or no stored keyword', () => {
    assert.equal(rescore.legacyAiSearchMissing(legacy({ aiConversations: [], aiSearchState: { status: 'no_conversations' } })), false);
    assert.equal(rescore.rescoreEligible(legacy({ aiAnswerAnalysis: PHRASES }), NOW), false);
    assert.equal(rescore.legacyAiSearchMissing(legacy({ aiConversations: [], targetKeywords: ['duck farming'] })), false, 'D4: the inputs of the stored analysis only');
    assert.equal(rescore.legacyAiSearchMissing(legacy({ aiConversations: [], benchmark: {} })), false, 'no evidence of the analysed keyword');
    assert.equal(rescore.legacyAiSearchMissing(legacy({ aiConversations: [], analysisStatus: 'pending' })), false);
    // Groups with no phrase at all (an old reply) count as no phrase data.
    assert.equal(rescore.rescoreEligible(legacy({ aiAnswerAnalysis: { query_groups: [{ parent_prompt: 'q', nlp_phrases: [] }] } }), NOW), true);
  });
});

describe('G7: 3 free retries per article per 24 h', () => {
  const degraded = (log) => ({
    analysisStatus: 'ready', analyzedAt: new Date(), targetKeywords: ['k'],
    analysisDegraded: { parts: ['ai_search'] }, analysisRetryFreeInputs: { keywords: ['k'], country: '', language: 'en', contentType: '' },
    country: '', language: 'en', contentType: '', analysisFreeRetryLog: log,
  });

  test('the cap applies to degraded, failed and legacy retries alike', () => {
    const three = [NOW - 3 * 60 * 60 * 1000, NOW - 2 * 60 * 60 * 1000, NOW - 60 * 1000].map((t) => new Date(t));
    assert.equal(retryFreeAvailable(degraded(three.slice(0, 2)), NOW), true);
    assert.equal(retryFreeAvailable(degraded(three), NOW), false);
    assert.equal(freeRetriesUsedUp(degraded(three), NOW), true);
    assert.equal(retryFreeAvailable(degraded([new Date(NOW - DAY - 1000), ...three.slice(1)]), NOW), true, 'only the last 24 h count');
    assert.equal(retryFreeAvailable(legacy({ aiConversations: [], analysisFreeRetryLog: three }), NOW), false);
    assert.equal(freeRetriesUsedUp(legacy({ aiConversations: [], analysisFreeRetryLog: three }), NOW), true);
    assert.equal(freeRetriesUsedUp(degraded(three.slice(0, 1)), NOW), false);
  });

  test('a failed analysis past the cap says so and drops the free prefix', () => {
    const recent = [1, 2, 3].map((m) => new Date(Date.now() - m * 60 * 1000));
    const row = { analysisStatus: 'failed', analyzedAt: new Date(), ...failureFields('Engine returned 502: openrouter returned status 401: x'), analysisFreeRetryLog: recent };
    assert.equal(presentAnalysisError({ ...row, analysisFreeRetryLog: [] }).analysisRetryFree, true, 'free before the cap');
    const view = presentAnalysisError(row);
    assert.equal(view.analysisRetryFree, false);
    assert.equal(view.analysisErrorMessage, FREE_RETRIES_USED_UP_MESSAGE);
    assert.ok(!view.analysisError.startsWith('transient:'), 'older clients must not offer the free route');
    assert.equal(FREE_RETRIES_USED_UP_MESSAGE, 'Free retries are used up for today. Try again tomorrow, or re-analyze (uses credits).');
    assert.doesNotMatch(FREE_RETRIES_USED_UP_MESSAGE, /[—;]/);
  });
});

function mkRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

describe('the free retry route (stubbed models)', () => {
  async function callRetry(row) {
    const saved = { findByNumber: Content.findByNumber, fou: Content.findOneAndUpdate, findById: Content.findById };
    const claims = [];
    Content.findByNumber = async () => row;
    Content.findOneAndUpdate = async (filter, update) => { claims.push({ filter, update }); return { _id: 'c1' }; };
    Content.findById = async () => null; // the fire-and-forget run ends at once
    const res = mkRes();
    try {
      await analysisController.retryAnalysis({ params: { contentNumber: 5 }, workspace: { _id: 'w1' }, user: { userId: 'u1' } }, res);
    } finally {
      Content.findByNumber = saved.findByNumber;
      Content.findOneAndUpdate = saved.fou;
      Content.findById = saved.findById;
    }
    return { res, claims };
  }

  test('a legacy L2 row retries free: claim bound to the inputs, the cap and still-legacy, and recorded', async () => {
    const { res, claims } = await callRetry(legacy({ aiConversations: [] }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { analysisStatus: 'pending', runId: res.body.runId, free: true, message: 'Retrying analysis' });
    const claim = claims.find((c) => c.update.$set && c.update.$set.analysisStatus === 'pending');
    assert.ok(claim);
    assert.equal(claim.filter.aiSearchState, null, 'only a row that is still legacy');
    assert.deepEqual(claim.filter.targetKeywords, ['How to write a content brief', 'content brief template']);
    assert.ok(claim.filter.$and && claim.filter.$and[0].$or, 'the G7 cap is part of the claim');
    assert.equal(claim.update.$push.analysisFreeRetryLog.$slice, -3);
  });

  test('past the cap the retry route answers 409 NOTHING_TO_RETRY', async () => {
    const recent = [1, 2, 3].map((m) => new Date(Date.now() - m * 60 * 1000));
    const { res, claims } = await callRetry(legacy({ aiConversations: [], analysisFreeRetryLog: recent }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'NOTHING_TO_RETRY');
    assert.equal(claims.length, 0);
  });
});

describe('with a database', () => {
  before(async () => { await connect(); });
  after(async () => { await disconnect(); });
  beforeEach(async () => { await clear(); });

  // QA R9 final review: contentNumber is unique across all content, and the
  // index is built in the background, so a shared number only failed (E11000)
  // when the index happened to be ready. Each row gets its own number.
  let nextNumber = 1000;
  const insert = async (over = {}) => {
    const doc = { ...legacy(), contentNumber: nextNumber++, _id: new mongoose.Types.ObjectId(), workspaceId: new mongoose.Types.ObjectId(), title: 't', updatedAt: new Date('2026-11-21T00:00:00Z'), createdAt: new Date('2026-11-20T00:00:00Z'), ...over };
    await Content.collection.insertOne(doc);
    return doc;
  };
  const read = (id) => Content.collection.findOne({ _id: id });

  test('the cap holds in the atomic claim, and the log keeps the last 3', async () => {
    const now = Date.now();
    const full = await insert({ analysisFreeRetryLog: [now - 3000, now - 2000, now - 1000].map((t) => new Date(t)) });
    assert.equal(await Content.findOneAndUpdate({ _id: full._id, ...freeRetryCapFilter(now) }, { $push: freeRetryLogPush(now) }), null, 'a fourth retry in 24 h is not claimed');
    const old = await insert({ analysisFreeRetryLog: [now - DAY - 1000, now - 2000, now - 1000].map((t) => new Date(t)) });
    assert.ok(await Content.findOneAndUpdate({ _id: old._id, ...freeRetryCapFilter(now) }, { $push: freeRetryLogPush(now) }));
    const log = (await read(old._id)).analysisFreeRetryLog.map((d) => d.getTime());
    assert.deepEqual(log, [now - 2000, now - 1000, now]);
    const fresh = await insert({});
    assert.ok(await Content.findOneAndUpdate({ _id: fresh._id, ...freeRetryCapFilter(now) }, { $push: freeRetryLogPush(now) }), 'no log yet');
  });

  test('a re-score is claimed once, even by two tabs at the same time', async () => {
    const doc = await insert();
    const started = [];
    const start = async (content, runId) => { started.push(runId); };
    const content = await Content.findOne({ _id: doc._id }).lean();
    const [a, b] = await Promise.all([
      rescore.maybeStartRescore(content, { start }),
      rescore.maybeStartRescore(content, { start }),
    ]);
    assert.ok(a.running || b.running);
    assert.equal(started.length, 1, 'one claim wins');
    const row = await read(doc._id);
    assert.equal(row.aiSearchRescore.status, 'running');
    assert.equal(row.aiSearchRescore.runId, started[0]);
    assert.equal(row.updatedAt.getTime(), doc.updatedAt.getTime(), 'claiming is not an edit');
    // The next poll sees it running and claims nothing.
    assert.deepEqual(await rescore.maybeStartRescore(await Content.findOne({ _id: doc._id }).lean(), { start }), { running: true });
    assert.equal(started.length, 1);
  });

  test('a good re-score writes AI Search data only, and the score can be computed', async () => {
    // QA R9 item 2 (review): an older row with a non-string citation still
    // decodes engine-side ([]string), so only the strings are sent.
    const doc = await insert({
      competitorPages: [{ url: 'https://a.example' }], recommendedOutline: { h1: 'Kept' },
      aiConversations: [{ ...ANSWERS[0], citations: ['https://cited.example/a', { url: 'https://cited.example/b' }] }],
    });
    const content = await Content.findOne({ _id: doc._id }).lean();
    const sent = [];
    await rescore.maybeStartRescore(content, { start: async (c, runId) => { sent.push(runId); } });
    const claimed = await Content.findOne({ _id: doc._id }).lean();
    const engineFetch = async (path, opts) => {
      sent.push({ path, body: opts.body });
      return { ok: true, status: 200, json: async () => ({ ai_answer_analysis: PHRASES, ai_answer_analysis_status: 'ok', pipeline_steps: [] }) };
    };
    assert.equal(await rescore.runRescore(claimed, sent[0], { engineFetch }), 'done');
    assert.equal(sent[1].path, '/api/ai-answer-analysis');
    assert.equal(sent[1].body.keyword, 'How to write a content brief');
    assert.equal(sent[1].body.conversations.length, 1);
    assert.deepEqual(sent[1].body.conversations[0].citations, ['https://cited.example/a']);
    assert.equal(sent[1].body.language_code, 'en');
    const row = await read(doc._id);
    assert.equal(row.aiAnswerAnalysis.query_groups[0].nlp_phrases.length, 1);
    assert.equal(row.aiSearchState.status, 'ok');
    assert.equal(row.aiSearchRescore.status, 'done');
    assert.deepEqual(row.benchmark, doc.benchmark, 'SEO data untouched');
    assert.deepEqual(row.recommendedOutline, { h1: 'Kept' });
    assert.equal(row.analyzedAt.getTime(), doc.analyzedAt.getTime());
    assert.equal(row.updatedAt.getTime(), doc.updatedAt.getTime(), 'not an edit');
    assert.equal(rescore.legacyAiSearchMissing(row), false, 'no longer legacy');
  });

  test('a failed re-score keeps the row legacy and opens the free full retry; no second re-score for 24 h', async () => {
    const doc = await insert();
    const content = await Content.findOne({ _id: doc._id }).lean();
    let runId = null;
    await rescore.maybeStartRescore(content, { start: async (c, id) => { runId = id; } });
    const engineFetch = async () => ({ ok: true, status: 200, json: async () => ({ ai_answer_analysis_status: 'failed', ai_answer_analysis_reason: 'no phrases' }) });
    assert.equal(await rescore.runRescore(await Content.findOne({ _id: doc._id }).lean(), runId, { engineFetch }), 'failed');
    const row = await Content.findOne({ _id: doc._id }).lean();
    assert.equal(row.aiSearchRescore.status, 'failed');
    assert.equal(row.aiSearchState ?? null, null, 'still legacy');
    assert.equal(retryFreeAvailable(row), true, 'Try again (free) is a full retry now');
    assert.deepEqual(await rescore.maybeStartRescore(row, { start: async () => { throw new Error('must not start'); } }), { running: false });
    // A 5xx fails the same way.
    const doc2 = await insert();
    let id2 = null;
    await rescore.maybeStartRescore(await Content.findOne({ _id: doc2._id }).lean(), { start: async (c, id) => { id2 = id; } });
    assert.equal(await rescore.runRescore(await Content.findOne({ _id: doc2._id }).lean(), id2, { engineFetch: async () => ({ ok: false, status: 502 }) }), 'failed');
    assert.equal((await read(doc2._id)).aiSearchRescore.reason, 'engine_502');
  });

  test('an SEO engine older than the route does not use up the 24 h: the next load tries again', async () => {
    const doc = await insert();
    let id = null;
    await rescore.maybeStartRescore(await Content.findOne({ _id: doc._id }).lean(), { start: async (c, runId) => { id = runId; } });
    assert.equal(await rescore.runRescore(await Content.findOne({ _id: doc._id }).lean(), id, { engineFetch: async () => ({ ok: false, status: 404 }) }), 'unsupported');
    const row = await Content.findOne({ _id: doc._id }).lean();
    assert.equal(row.aiSearchRescore, null);
    assert.equal(retryFreeAvailable(row), false, 'no full retry: the cheaper re-score is still to come');
    let again = 0;
    assert.deepEqual(await rescore.maybeStartRescore(row, { start: async () => { again++; } }), { running: true });
    assert.equal(again, 1);
  });

  test('an analysis started meanwhile wins: the re-score writes nothing', async () => {
    const doc = await insert();
    let runId = null;
    await rescore.maybeStartRescore(await Content.findOne({ _id: doc._id }).lean(), { start: async (c, id) => { runId = id; } });
    const claimed = await Content.findOne({ _id: doc._id }).lean();
    await Content.collection.updateOne({ _id: doc._id }, { $set: { analysisStatus: 'pending' } });
    const engineFetch = async () => ({ ok: true, status: 200, json: async () => ({ ai_answer_analysis: PHRASES, ai_answer_analysis_status: 'ok' }) });
    assert.equal(await rescore.runRescore(claimed, runId, { engineFetch }), 'dropped');
    const row = await read(doc._id);
    assert.equal(row.aiAnswerAnalysis, null);
    assert.equal(row.aiSearchRescore.status, 'failed', 'the marker does not stay running');
    assert.equal(row.aiSearchRescore.reason, 'row_changed');
  });

  describe('GET benchmark', () => {
    const real = { forContent: trackerSeries.trackingForContent, eligibility: trackerSeries.trackingEligibility, engineFetch: analysisEngine.engineFetch };
    beforeEach(() => {
      trackerSeries.trackingForContent = async () => undefined;
      trackerSeries.trackingEligibility = async () => ({ allowed: false, code: 'paid_plan_required' });
    });
    after(() => {
      trackerSeries.trackingForContent = real.forContent;
      trackerSeries.trackingEligibility = real.eligibility;
      analysisEngine.engineFetch = real.engineFetch;
    });
    const getBenchmark = async (doc) => {
      const res = mkRes();
      await analysisController.getBenchmark({ workspace: { _id: doc.workspaceId }, workspaceRole: 'editor', params: { contentNumber: String(doc.contentNumber) } }, res);
      return res;
    };

    test('an L1 row starts its re-score on load and reads running until it is scored', async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      const calls = [];
      analysisEngine.engineFetch = async (path, opts) => {
        calls.push(path);
        await gate;
        return { ok: true, status: 200, json: async () => ({ ai_answer_analysis: PHRASES, ai_answer_analysis_status: 'ok' }) };
      };
      const doc = await insert({ contentNumber: 77 });
      const first = await getBenchmark(doc);
      assert.equal(first.statusCode, 200);
      assert.equal(first.body.aiSearchStatus.status, 'running');
      assert.equal(first.body.aiSearchStatus.reason, rescore.RESCORE_RUNNING_REASON);
      assert.equal(first.body.aiSearchStatus.retryFree, false);
      assert.equal(first.body.analysisStatus, 'ready', 'the analysis itself is not re-run');
      assert.equal(first.body.analysisRetryFree, false);
      const second = await getBenchmark(doc);
      assert.equal(second.body.aiSearchStatus.status, 'running');
      release();
      for (let i = 0; i < 50 && (await read(doc._id)).aiSearchRescore.status === 'running'; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(calls, ['/api/ai-answer-analysis'], 'one engine call for two loads');
      const done = await getBenchmark(doc);
      assert.equal(done.body.aiSearchStatus.status, 'ok');
      assert.equal(done.body.aiAnswerAnalysis.query_groups[0].nlp_phrases.length, 1);
    });

    // QA R9 item 2 (review): the row is read before the claim, so a re-score
    // that failed over 24 h ago reads failed there. The new re-score is the
    // free path: no full free retry is offered beside it.
    test('a re-score claimed again after a day offers no full free retry beside it', async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      analysisEngine.engineFetch = async () => {
        await gate;
        return { ok: true, status: 200, json: async () => ({ ai_answer_analysis_status: 'failed' }) };
      };
      const old = new Date(Date.now() - DAY - 60 * 1000);
      const doc = await insert({ contentNumber: 80, aiSearchRescore: { status: 'failed', runId: 'r0', startedAt: old, finishedAt: old, reason: 'failed' } });
      assert.equal(retryFreeAvailable(await Content.findOne({ _id: doc._id }).lean()), true, 'before the load: the full retry is due');
      const r = await getBenchmark(doc);
      assert.equal(r.body.aiSearchStatus.status, 'running');
      assert.equal(r.body.aiSearchStatus.retryFree, false);
      assert.equal(r.body.analysisRetryFree, false, 'no free full retry while the re-score runs');
      assert.equal(r.body.analysisFreeRetriesUsedUp, false);
      release();
      for (let i = 0; i < 50 && (await read(doc._id)).aiSearchRescore.status === 'running'; i++) await new Promise((res) => setTimeout(res, 10));
      const after = await getBenchmark(doc);
      assert.equal(after.body.aiSearchStatus.status, 'failed');
      assert.equal(after.body.analysisRetryFree, true, 'the full free retry once the re-score failed again');
    });

    test('an L2 row offers the free retry on the card; past the cap it says the free retries are used up', async () => {
      analysisEngine.engineFetch = async () => { throw new Error('no engine call expected'); };
      const doc = await insert({ contentNumber: 78, aiConversations: [] });
      const r = await getBenchmark(doc);
      assert.equal(r.body.aiSearchStatus.status, 'no_conversations');
      assert.equal(r.body.aiSearchStatus.retryFree, true);
      assert.equal(r.body.analysisRetryFree, true);
      assert.equal(r.body.analysisFreeRetriesUsedUp, false);
      const recent = [1, 2, 3].map((m) => new Date(Date.now() - m * 60 * 1000));
      const capped = await insert({ contentNumber: 79, aiConversations: [], analysisFreeRetryLog: recent });
      const c = await getBenchmark(capped);
      assert.equal(c.body.aiSearchStatus.retryFree, false);
      assert.equal(c.body.analysisRetryFree, false);
      assert.equal(c.body.analysisFreeRetriesUsedUp, true);
    });
  });
});
