/**
 * Batch 2 backend coverage:
 *  - Rec 5: POST /reanalyze now consumes the monthly audit pool. The controller
 *    increments the quota once (mirroring triggerAnalysis) and must NOT charge
 *    when a run is already in progress. The 429 gate itself lives in the
 *    requireQuota middleware and is covered by workspaceQuota.test.js.
 *  - Rec 3: curateCitationAppearance maps the engine's snake_case appearance
 *    stats to camelCase for the frontend, tolerating old/absent data.
 *
 * Models/services monkey-patched; no DB/network. runAnalysis is neutralized by
 * pointing Content.findById at null (it returns immediately).
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const Content = require('../src/models/Content');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const analysisController = require('../src/controllers/analysisController');

const real = {
  findByNumber: Content.findByNumber,
  findById: Content.findById,
  findByIdAndUpdate: Content.findByIdAndUpdate,
  findOneAndUpdate: Content.findOneAndUpdate,
  incrementQuota: tierService.incrementQuota,
  decrementQuota: tierService.decrementQuota,
  getOrgTierConfig: tierService.getOrgTierConfig,
  deductForRequest: creditService.deductForRequest,
  chargeAction: creditService.chargeAction,
  preDeduct: creditService.preDeduct,
  refund: creditService.refund,
  getBalance: creditService.getBalance,
};
after(() => {
  Content.findByNumber = real.findByNumber;
  Content.findById = real.findById;
  Content.findByIdAndUpdate = real.findByIdAndUpdate;
  Content.findOneAndUpdate = real.findOneAndUpdate;
  tierService.incrementQuota = real.incrementQuota;
  tierService.decrementQuota = real.decrementQuota;
  tierService.getOrgTierConfig = real.getOrgTierConfig;
  creditService.deductForRequest = real.deductForRequest;
  creditService.chargeAction = real.chargeAction;
  creditService.preDeduct = real.preDeduct;
  creditService.refund = real.refund;
  creditService.getBalance = real.getBalance;
});

function res() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

let incCalls, decCalls, content, deductCalls, chargeCalls, claims, claimWins;
beforeEach(() => {
  incCalls = [];
  decCalls = [];
  deductCalls = [];
  chargeCalls = [];
  claims = [];
  claimWins = true;
  // A real re-analysis needs a target keyword (the controller now 400s without
  // one) — these tests exercise the quota/charge path of a VALID re-analysis.
  content = { _id: 'c1', analysisStatus: 'ready', targetKeywords: ['crm software'] };
  Content.findByNumber = async () => content;
  Content.findById = async () => null; // neutralize the fire-and-forget runAnalysis
  Content.findByIdAndUpdate = async () => ({});
  // AI Search audit A2: the run is claimed with one atomic findOneAndUpdate.
  Content.findOneAndUpdate = async (filter, update) => { claims.push({ filter, update }); return claimWins ? { _id: 'c1' } : null; };
  tierService.incrementQuota = async (q) => { incCalls.push(q); };
  tierService.decrementQuota = async (q) => { decCalls.push(q); };
  creditService.deductForRequest = async (...a) => { deductCalls.push(a); return { deducted: 0 }; };
  creditService.chargeAction = async (...a) => { chargeCalls.push(a); return { charged: true, deducted: 10 }; };
});

describe('reanalyze — quota increment (Rec 5)', () => {
  const tierQuota = { orgId: 'o1', counterKey: 'auditsRun', period: '2026-07' };

  // QA B04/B40 then AI Search re-trace A3: counted at completion, N parallel
  // paid runs all passed a one-left allowance. It is now counted when the paid
  // run is CLAIMED (stored on the claim) and given back when the run does not
  // deliver a complete result.
  it('counts the audit once at the claim and stores it on the claim', async () => {
    const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' }, tierQuota };
    const r = res();
    await analysisController.reanalyze(req, r);
    assert.equal(r.body.analysisStatus, 'pending');
    assert.equal(incCalls.length, 1, 'counted as the paid run is claimed');
    assert.equal(incCalls[0].counterKey, 'auditsRun');
    assert.deepEqual(claims[0].update.$set.analysisAuditQuota, {
      counterKey: 'auditsRun', orgId: 'o1', userId: null, period: '2026-07', isUserLevel: false, workspaceId: null, workspacePeriod: null,
    });
    // The neutralized run (findById → null) finds the article gone: the audit
    // it never delivered is given back, once.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(decCalls.length, 1);
    assert.equal(decCalls[0].counterKey, 'auditsRun');
  });

  it('countAudit counts nothing without a quota (first analysis, free retry, rq failed open)', async () => {
    assert.equal(await analysisController.countAudit({}), null);
    assert.equal(await analysisController.countAudit(null), null);
    assert.equal(await analysisController.countAudit(undefined), null);
    assert.equal(incCalls.length, 0);
  });

  it('a failing counter never throws, and then nothing is stored to give back', async () => {
    tierService.incrementQuota = async () => { throw new Error('db down'); };
    assert.equal(await analysisController.countAudit(tierQuota), null);
    const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' }, tierQuota };
    const r = res();
    await analysisController.reanalyze(req, r);
    assert.equal(r.body.analysisStatus, 'pending');
    assert.equal(claims[0].update.$set.analysisAuditQuota, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(decCalls.length, 0);
  });

  it('the audit is counted in one place (the paid claim), never by the run itself', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/controllers/analysisController'), 'utf8');
    assert.equal(src.split('await countAudit(req.tierQuota);').length - 1, 1, 'counted in exactly one place');
    const run = src.slice(src.indexOf('async function runAnalysis('), src.indexOf('const startAnalysis ='));
    assert.equal(run.includes('incrementQuota'), false, 'runAnalysis never counts an audit');
  });

  it('does not increment when no tierQuota is present (quota-less path)', async () => {
    const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' } };
    const r = res();
    await analysisController.reanalyze(req, r);
    assert.equal(r.body.analysisStatus, 'pending');
    assert.equal(incCalls.length, 0);
  });

  it('409s and does NOT consume quota when a run is already in progress', async () => {
    for (const analysisStatus of ['analyzing', 'pending']) {
      content = { _id: 'c1', analysisStatus };
      const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' }, tierQuota };
      const r = res();
      await analysisController.reanalyze(req, r);
      assert.equal(r.statusCode, 409);
      // AI Search audit A2/C3: 'pending' is refused too, with a stable code.
      assert.equal(r.body.code, 'ANALYSIS_IN_PROGRESS', analysisStatus);
    }
    assert.equal(incCalls.length, 0, 'must not double-charge an in-flight run');
    assert.equal(claims.length, 0, 'no claim attempted');
  });

  // Phase 6 review MAJOR: re-score must NOT be charged at trigger time — the
  // charge moved INTO runAnalysis's success hook so an engine outage or a
  // zero-keyword run never bills. At the reanalyze level, no charge fires.
  it('does NOT charge re-score at trigger (charge deferred to runAnalysis success)', async () => {
    const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' }, user: { userId: 'u1' }, tierQuota };
    const r = res();
    await analysisController.reanalyze(req, r);
    assert.equal(r.body.analysisStatus, 'pending');
    assert.equal(deductCalls.length, 0, 'no deductForRequest at trigger');
    // runAnalysis is neutralized (findById → null returns before the success hook),
    // so nothing is charged here either. (AI Search audit D2: with an org the
    // price is RESERVED here and settled on success, see below.)
    assert.equal(chargeCalls.length, 0, 'no charge until runAnalysis succeeds');
  });
});

// AI Search audit D2/A3: the re-analysis price is reserved before the run is
// claimed, and the reservation rides the claim and the run.
describe('reanalyze — credit reservation (AI Search audit D2)', () => {
  const paidReq = () => ({
    params: { contentNumber: '1' }, workspace: { _id: 'ws1', organizationId: 'org1' },
    user: { userId: 'u1' }, tierQuota: { orgId: 'org1', counterKey: 'auditsRun', period: '2026-11' },
  });
  let reserved, refunded;
  beforeEach(() => {
    reserved = [];
    refunded = [];
    content = { _id: 'c1', analysisStatus: 'ready', analyzedAt: new Date(), targetKeywords: ['crm software'] };
    tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: { creditDeductionFlags: {} } });
    creditService.preDeduct = async (...a) => { reserved.push(a); return { transactionId: 'tx1' }; };
    creditService.refund = async (id) => { refunded.push(id); return { refunded: 10 }; };
  });

  it('reserves reScore at the trigger and stores the tx on the claim', async () => {
    const r = res();
    await analysisController.reanalyze(paidReq(), r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.free, false);
    assert.equal(typeof r.body.runId, 'string');
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0][0], 'org1');
    assert.equal(reserved[0][2], 10, 'resolveCredits(reScore)');
    assert.equal(claims[0].update.$set.analysisCreditTxId, 'tx1');
    assert.equal(claims[0].update.$set.analysisRunId, r.body.runId);
    // The neutralized run (findById → null) finds the article gone: A14, the
    // reservation is given back and nothing is charged.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(refunded, ['tx1']);
  });

  it('a lost claim refunds the reservation and answers 409 ANALYSIS_IN_PROGRESS', async () => {
    claimWins = false;
    const r = res();
    await analysisController.reanalyze(paidReq(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'ANALYSIS_IN_PROGRESS');
    assert.deepEqual(refunded, ['tx1']);
    // AI Search re-trace A3: the audit counted for the claim is given back.
    assert.equal(incCalls.length, 1);
    assert.equal(decCalls.length, 1);
  });

  it('an unaffordable re-analysis is a 402 in the credit gate shape, with nothing claimed', async () => {
    creditService.preDeduct = async () => { throw creditService.insufficientCreditsError(); };
    creditService.getBalance = async () => ({ total: 3 });
    const r = res();
    await analysisController.reanalyze(paidReq(), r);
    assert.equal(r.statusCode, 402);
    assert.equal(r.body.code, 'INSUFFICIENT_CREDITS');
    assert.equal(r.body.balance, 3);
    assert.equal(r.body.required, 10);
    assert.equal(claims.length, 0);
    assert.equal(incCalls.length, 0, 'no audit counted for a refused start');
  });

  // AI Search re-trace N-A4: two tabs with credit for one run.
  it('a failed reservation while another tab\'s run is starting answers 409 ANALYSIS_IN_PROGRESS, not 402', async () => {
    creditService.preDeduct = async () => { throw creditService.insufficientCreditsError(); };
    creditService.getBalance = async () => ({ total: 0 });
    // The route read the row as ready; the re-read after the failed
    // reservation sees the other tab's claim.
    Content.findByNumber = async (_ws, _n, projection) => (projection ? { analysisStatus: 'pending' } : content);
    const r = res();
    await analysisController.reanalyze(paidReq(), r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'ANALYSIS_IN_PROGRESS');
    assert.equal(claims.length, 0);
    assert.equal(incCalls.length, 0);
  });

  it('a busy credit store is a 503 with friendly copy, never a 402', async () => {
    creditService.preDeduct = async () => { throw creditService.creditsBusyError(); };
    const r = res();
    await analysisController.reanalyze(paidReq(), r);
    assert.equal(r.statusCode, 503);
    assert.doesNotMatch(r.body.error, /—/);
    assert.equal(claims.length, 0);
  });

  it('a never-analysed article is served free even on the paid route (D1)', async () => {
    content = { _id: 'c1', analysisStatus: 'idle', targetKeywords: ['crm software'] };
    const r = res();
    await analysisController.reanalyze(paidReq(), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.free, true);
    assert.equal(reserved.length, 0, 'a first analysis reserves nothing');
  });
});

describe('curateCitationAppearance — mapping (Rec 3)', () => {
  it('maps snake_case engine output to camelCase', () => {
    const out = analysisController.curateCitationAppearance([
      { domain: 'x.com', appearances: 3, samples: 4, rate: 0.75, example_urls: ['https://x.com/1'] },
    ]);
    assert.deepEqual(out, [
      { domain: 'x.com', appearances: 3, samples: 4, rate: 0.75, exampleUrls: ['https://x.com/1'] },
    ]);
  });

  it('returns [] for null / undefined / non-array (old briefs)', () => {
    assert.deepEqual(analysisController.curateCitationAppearance(undefined), []);
    assert.deepEqual(analysisController.curateCitationAppearance(null), []);
    assert.deepEqual(analysisController.curateCitationAppearance({}), []);
  });

  it('defaults missing example_urls to []', () => {
    const out = analysisController.curateCitationAppearance([
      { domain: 'y.com', appearances: 1, samples: 2, rate: 0.5 },
    ]);
    assert.deepEqual(out[0].exampleUrls, []);
  });
});

describe('reanalyze: free fallthrough ahead of the quota and credit gates (QA B40)', () => {
  const tierQuota = { orgId: 'o1', counterKey: 'auditsRun', period: '2026-07' };
  const run = async (c) => {
    content = c;
    const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' }, user: { userId: 'u1' }, tierQuota };
    const r = res();
    let nexted = false;
    await analysisController.reanalyzeFreeFallthrough(req, r, () => { nexted = true; });
    return { r, nexted };
  };

  it('a stored free-retry failure is served by the free retry: no gate, no audit, no charge', async () => {
    const { r, nexted } = await run({ _id: 'c1', analysisStatus: 'failed', analysisErrorCode: 'engine_timeout', analysisError: 'x', targetKeywords: ['crm'] });
    assert.equal(nexted, false, 'the paid gates (rq/rc) never run');
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.message, 'Retrying analysis');
    assert.equal(incCalls.length, 0);
    assert.equal(chargeCalls.length, 0);
    assert.equal(deductCalls.length, 0);
  });

  // AI Search audit D1: only an ANALYSED article can take the paid path (the
  // paid-class failure row now carries analyzedAt; without it, it is a first
  // analysis and free, pinned below).
  it('a paid-class failure, a healthy article and a missing article continue to the paid path', async () => {
    for (const c of [
      { _id: 'c1', analysisStatus: 'failed', analysisErrorCode: 'no_serp_results', analysisError: 'x', analyzedAt: new Date(), targetKeywords: ['crm'] },
      { _id: 'c1', analysisStatus: 'ready', targetKeywords: ['crm'] },
      null,
    ]) {
      const { r, nexted } = await run(c);
      assert.equal(nexted, true, JSON.stringify(c));
      assert.equal(r.body, null, 'nothing answered by the fallthrough');
    }
  });

  it('a never-analysed article is served free, whatever its last failure (D1)', async () => {
    const { r, nexted } = await run({ _id: 'c1', analysisStatus: 'failed', analysisErrorCode: 'no_serp_results', analysisError: 'x', targetKeywords: ['crm'] });
    assert.equal(nexted, false);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.free, true);
    assert.equal(r.body.message, 'Analysis started');
  });

  it('a free retry whose inputs changed goes to the paid path (D4)', async () => {
    const { nexted } = await run({
      _id: 'c1', analysisStatus: 'failed', analysisErrorCode: 'engine_timeout', analysisError: 'x', analyzedAt: new Date(),
      targetKeywords: ['new topic'], analysisRetryFreeInputs: { keywords: ['crm'], country: '', language: 'en', contentType: '' },
    });
    assert.equal(nexted, true);
  });

  it('a run in progress is answered 409 by the fallthrough, never by the paid gates', async () => {
    const { r, nexted } = await run({ _id: 'c1', analysisStatus: 'pending', analyzedAt: new Date(), targetKeywords: ['crm'] });
    assert.equal(nexted, false);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'ANALYSIS_IN_PROGRESS');
  });

  it('a lookup error continues to the paid path (never a 500 from the fallthrough)', async () => {
    Content.findByNumber = async () => { throw new Error('db down'); };
    const req = { params: { contentNumber: '1' }, workspace: { _id: 'ws1' } };
    const r = res();
    let nexted = false;
    await analysisController.reanalyzeFreeFallthrough(req, r, () => { nexted = true; });
    assert.equal(nexted, true);
  });

  it('is mounted before the quota and credit gates on the route', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/routes/workspaceRoutes'), 'utf8');
    const line = src.split('\n').find((l) => l.includes("/reanalyze'"));
    assert.ok(line.indexOf('reanalyzeFreeFallthrough') > 0);
    assert.ok(line.indexOf('reanalyzeFreeFallthrough') < line.indexOf("rq('auditsRun'"));
    assert.ok(line.indexOf('reanalyzeFreeFallthrough') < line.indexOf("rc('reScore'"));
  });
});
