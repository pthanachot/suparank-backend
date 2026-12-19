'use strict';

// Pricing launch A4: free retry caps (D7: lifetime 6 per article on top of 3
// per 24 h; partial retries) and the first-attempt cap (D8: 3 free attempts
// on an article that never reached ready, then the paid route).

const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const Content = require('../src/models/Content');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const errors = require('../src/services/analysisErrors');
const analysisController = require('../src/controllers/analysisController');

const DAY = 24 * 60 * 60 * 1000;

describe('analysisErrors caps', () => {
  const failed = (over = {}) => ({
    analysisStatus: 'failed', analysisErrorCode: 'engine_timeout', analyzedAt: new Date(Date.now() - DAY),
    targetKeywords: ['crm'], analysisRetryFreeInputs: { keywords: ['crm'], country: '', language: 'en', contentType: '' },
    ...over,
  });

  test('the lifetime cap of 6 closes the free retry even with none today', () => {
    assert.equal(errors.FREE_RETRY_LIFETIME_CAP, 6);
    assert.equal(errors.retryFreeAvailable(failed({ analysisFreeRetryTotal: 5 })), true);
    const used = failed({ analysisFreeRetryTotal: 6 });
    assert.equal(errors.retryFreeAvailable(used), false);
    assert.equal(errors.freeRetriesUsedUp(used), true);
    const p = errors.presentAnalysisError(used);
    assert.equal(p.analysisRetryFree, false);
    assert.equal(p.analysisErrorMessage, errors.FREE_RETRIES_LIFETIME_USED_UP_MESSAGE);
    assert.doesNotMatch(p.analysisErrorMessage, /\u2014/, 'no em dash in rendered copy');
  });

  test('the 24 h cap keeps its own message', () => {
    const now = Date.now();
    const c = failed({ analysisFreeRetryLog: [new Date(now - 1000), new Date(now - 2000), new Date(now - 3000)], analysisFreeRetryTotal: 3 });
    assert.equal(errors.presentAnalysisError(c).analysisErrorMessage, errors.FREE_RETRIES_USED_UP_MESSAGE);
  });

  test('the claim filter carries the lifetime condition and the $inc counts it', () => {
    const f = errors.freeRetryCapFilter(Date.now());
    assert.deepEqual(f.analysisFreeRetryTotal, { $not: { $gte: 6 } });
    assert.ok(Array.isArray(f.$and), 'the 24 h condition is kept');
    assert.deepEqual(errors.freeRetryLifetimeInc(), { analysisFreeRetryTotal: 1 });
  });

  test('first attempts: 3 free on a never-ready article, then no free retry', () => {
    assert.equal(errors.FIRST_ATTEMPT_CAP, 3);
    const never = (n, over = {}) => ({ analysisStatus: 'failed', analysisErrorCode: 'engine_timeout', targetKeywords: ['crm'], analysisFirstAttempts: n, ...over });
    assert.equal(errors.firstAttemptsUsedUp(never(2)), false);
    assert.equal(errors.firstAttemptsUsedUp(never(3)), true);
    assert.equal(errors.firstAttemptsUsedUp(never(9, { analyzedAt: new Date() })), false, 'an analysed article is not capped by this');
    assert.equal(errors.retryFreeAvailable(never(3)), false);
    const p = errors.presentAnalysisError(never(3));
    assert.equal(p.analysisRetryFree, false);
    assert.equal(p.analysisErrorMessage, errors.FIRST_ATTEMPTS_USED_UP_MESSAGE);
    assert.deepEqual(errors.firstAttemptCapFilter(), { analysisFirstAttempts: { $not: { $gte: 3 } } });
  });
});

// ─── routes ────────────────────────────────────────────────────

const real = {
  findByNumber: Content.findByNumber,
  findById: Content.findById,
  findOneAndUpdate: Content.findOneAndUpdate,
  incrementQuota: tierService.incrementQuota,
  decrementQuota: tierService.decrementQuota,
  getOrgTierConfig: tierService.getOrgTierConfig,
  preDeduct: creditService.preDeduct,
  refund: creditService.refund,
};
after(() => Object.assign(Content, { findByNumber: real.findByNumber, findById: real.findById, findOneAndUpdate: real.findOneAndUpdate }));
after(() => Object.assign(tierService, { incrementQuota: real.incrementQuota, decrementQuota: real.decrementQuota, getOrgTierConfig: real.getOrgTierConfig }));
after(() => Object.assign(creditService, { preDeduct: real.preDeduct, refund: real.refund }));

function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe('routes', () => {
  let content, claims, reserved;
  beforeEach(() => {
    claims = [];
    reserved = [];
    content = { _id: 'c1', analysisStatus: 'idle', targetKeywords: ['crm software'], analysisFirstAttempts: 0 };
    Content.findByNumber = async () => content;
    Content.findById = async () => null; // neutralize the fire-and-forget run
    Content.findOneAndUpdate = async (filter, update) => { claims.push({ filter, update }); return { _id: 'c1', articlesCreatedCounted: true }; };
    tierService.incrementQuota = async () => {};
    tierService.decrementQuota = async () => {};
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: { creditDeductionFlags: {} } });
    creditService.preDeduct = async (...a) => { reserved.push(a); return { transactionId: 'tx1' }; };
    creditService.refund = async () => ({ refunded: 10 });
  });

  const req = () => ({
    params: { contentNumber: '1' }, workspace: { _id: 'ws1', organizationId: 'org1' }, user: { userId: 'u1' },
  });
  const runClaim = () => claims.find((c) => c.update && c.update.$set && c.update.$set.analysisRunId);

  test('a first analysis counts the attempt in the claim and requires fewer than 3', async () => {
    const r = res();
    await analysisController.triggerAnalysis(req(), r);
    assert.equal(r.body && r.body.free, true, JSON.stringify(r.body));
    const claim = runClaim();
    assert.deepEqual(claim.update.$inc, { analysisFirstAttempts: 1 });
    assert.deepEqual(claim.filter.analysisFirstAttempts, { $not: { $gte: 3 } });
    assert.equal(claim.filter.analyzedAt, null);
  });

  test('after 3 attempts POST /analyze refuses with FREE_ATTEMPTS_USED_UP', async () => {
    content.analysisFirstAttempts = 3;
    content.analysisStatus = 'failed';
    content.analysisErrorCode = 'engine_timeout';
    const r = res();
    await analysisController.triggerAnalysis(req(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'FREE_ATTEMPTS_USED_UP');
    assert.equal(runClaim(), undefined, 'nothing claimed');
  });

  test('after 3 attempts the re-analysis takes the paid route', async () => {
    content.analysisFirstAttempts = 3;
    content.analysisStatus = 'failed';
    content.analysisErrorCode = 'engine_timeout';
    // The fallthrough sends it on (not free) ...
    let nextCalled = false;
    await analysisController.reanalyzeFreeFallthrough(req(), res(), () => { nextCalled = true; });
    assert.equal(nextCalled, true, 'not served free');
    // ... and the paid handler reserves the re-score price.
    const r = res();
    await analysisController.reanalyze(req(), r);
    assert.equal(r.body && r.body.free, false, JSON.stringify(r.body));
    assert.equal(reserved.length, 1);
    const claim = runClaim();
    assert.equal(claim.update.$inc, undefined, 'a paid run is not a free attempt');
  });

  test('a free retry counts toward the lifetime cap in the claim', async () => {
    content = {
      _id: 'c1', analysisStatus: 'failed', analysisErrorCode: 'engine_timeout', analyzedAt: new Date(Date.now() - DAY),
      targetKeywords: ['crm software'], analysisFreeRetryTotal: 2,
      analysisRetryFreeInputs: { keywords: ['crm software'], country: '', language: 'en', contentType: '' },
    };
    const r = res();
    await analysisController.retryAnalysis(req(), r);
    assert.equal(r.body && r.body.free, true, JSON.stringify(r.body));
    const claim = runClaim();
    assert.deepEqual(claim.update.$inc, { analysisFreeRetryTotal: 1 });
    assert.deepEqual(claim.filter.analysisFreeRetryTotal, { $not: { $gte: 6 } });
    assert.ok(claim.update.$push && claim.update.$push.analysisFreeRetryLog, 'the 24 h log is kept');
  });

  test('a free retry at the lifetime cap is refused', async () => {
    content = {
      _id: 'c1', analysisStatus: 'failed', analysisErrorCode: 'engine_timeout', analyzedAt: new Date(Date.now() - DAY),
      targetKeywords: ['crm software'], analysisFreeRetryTotal: 6,
      analysisRetryFreeInputs: { keywords: ['crm software'], country: '', language: 'en', contentType: '' },
    };
    const r = res();
    await analysisController.retryAnalysis(req(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'NOTHING_TO_RETRY');
  });
});
