/**
 * Recovery of analyses stranded by a dead run (restart, crash, overlapping
 * deploy).
 *
 * runAnalysis is in-process fire-and-forget: no queue, no job row. A content
 * doc sits at 'analyzing' for the several minutes the engine pipeline takes,
 * so any process death in that window strands it. That is not cosmetic —
 * triggerAnalysis, reanalyze and retryAnalysis ALL 409 while the status reads
 * pending/analyzing, so a stranded article could never be analyzed again.
 *
 * AI Search audit A5/A16: a live run writes a heartbeat every 30 s, and the
 * sweep (boot: recoverInterruptedAnalyses, then every minute) fails only rows
 * whose heartbeat is stale, refunds their credit reservation and notifies the
 * writer. These tests pin:
 *   1. it targets both stuck states, and only stale ones (another instance's
 *      live run is left alone)
 *   2. it stores the free `server_restart` code, which is what the FREE retry
 *      accepts (an interruption is our fault)
 *   3. refund + notification per swept row, nothing for a row that came alive
 *
 * No DB / no network: Content, creditService and notifications are patched.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const creditService = require('../src/services/creditService');
const tierService = require('../src/services/tierService');
const notificationService = require('../src/services/notificationService');
const analysisController = require('../src/controllers/analysisController');

function mkRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

const ROW = {
  _id: 'c1', userId: 'u1', workspaceId: 'w1', contentNumber: 5, title: 'T',
  targetKeywords: ['Chicken Farming'], country: '', language: 'en', contentType: '',
  analysisRunId: 'run-1', analysisCreditTxId: 'tx-1',
  analysisInputs: { keywords: ['chicken farming'], country: '', language: 'en', contentType: '' },
};

// Capture the queries the sweep issues, without touching a database.
async function captureSweep({ rows = [ROW], swept = true } = {}) {
  const saved = {
    find: Content.find, fou: Content.findOneAndUpdate, refund: creditService.refund,
    ws: Workspace.findById, emit: notificationService.emit, dec: tierService.decrementQuota,
  };
  const calls = { find: null, updates: [], refunds: [], notified: [], givenBack: [] };
  Content.find = async (filter, projection, options) => { calls.find = { filter, projection, options }; return rows; };
  Content.findOneAndUpdate = async (filter, update) => { calls.updates.push({ filter, update }); return swept ? { _id: filter._id } : null; };
  creditService.refund = async (id) => { calls.refunds.push(id); return { refunded: 10 }; };
  Workspace.findById = () => ({ select: () => ({ lean: async () => ({ workspaceNumber: 7 }) }) });
  notificationService.emit = async (n) => { calls.notified.push(n); return n; };
  tierService.decrementQuota = async (q) => { calls.givenBack.push(q); };
  try {
    const recovered = await analysisController.recoverInterruptedAnalyses();
    return { calls, recovered };
  } finally {
    Content.find = saved.find;
    Content.findOneAndUpdate = saved.fou;
    creditService.refund = saved.refund;
    Workspace.findById = saved.ws;
    notificationService.emit = saved.emit;
    tierService.decrementQuota = saved.dec;
  }
}

test('sweep targets the two states a dead run can strand, and only stale rows', async () => {
  const before = Date.now();
  const { calls } = await captureSweep();
  const { filter } = calls.find;
  assert.deepEqual(filter.analysisStatus, { $in: ['pending', 'analyzing'] });
  // A run this code claimed: stale heartbeat (3 min). AI Search re-trace
  // N-A6: a row started by the older code (no run id, or no heartbeat) is
  // judged by heartbeat, else start, else updatedAt, and only after 50 min.
  assert.equal(filter.$or.length, 4);
  assert.deepEqual(filter.$or[0].analysisRunId, { $nin: [null, ''] });
  const cutoff = filter.$or[0].analysisHeartbeatAt.$lt.getTime();
  assert.ok(before - cutoff >= analysisController.STALE_RUN_MS - 50, 'a fresh heartbeat is never swept');
  assert.ok(before - cutoff < analysisController.LEGACY_STALE_RUN_MS, 'a claimed run uses the short cutoff');
  assert.deepEqual(filter.$or[1].analysisRunId, { $in: [null, ''] });
  for (const branch of filter.$or.slice(1)) {
    const legacy = (branch.analysisHeartbeatAt && branch.analysisHeartbeatAt.$lt)
      || (branch.analysisStartedAt && branch.analysisStartedAt.$lt)
      || branch.updatedAt.$lt;
    assert.ok(before - legacy.getTime() >= analysisController.LEGACY_STALE_RUN_MS - 50, 'an old-code row gets 50 minutes');
  }
  assert.deepEqual(Object.keys(filter.$or[3]).sort(), ['analysisHeartbeatAt', 'analysisStartedAt', 'updatedAt']);
});

// AI Search re-trace A3: a swept paid run gives back the audit it counted.
test('sweep gives back the audit a swept paid run counted at its claim, and clears it', async () => {
  const audit = { counterKey: 'auditsRun', orgId: 'o1', userId: 'u1', period: '2026-11', isUserLevel: false, workspaceId: null, workspacePeriod: null };
  const { calls } = await captureSweep({ rows: [{ ...ROW, analysisAuditQuota: audit }] });
  assert.match(calls.find.projection, /analysisAuditQuota/);
  assert.equal(calls.updates[0].update.$set.analysisAuditQuota, null);
  assert.deepEqual(calls.givenBack, [audit]);
  const { calls: lost } = await captureSweep({ rows: [{ ...ROW, analysisAuditQuota: audit }], swept: false });
  assert.equal(lost.givenBack.length, 0, 'a row the sweep did not win gives nothing back');
});

test('sweep fails each stranded run by its run id, with a free retry bound to its inputs', async () => {
  const { calls } = await captureSweep();
  const { filter, update } = calls.updates[0];
  assert.equal(filter.analysisRunId, 'run-1', 'never a newer run on the same row');
  assert.ok(filter.$or, 'the staleness test is repeated in the write');
  assert.equal(update.$set.analysisStatus, 'failed');
  assert.equal(update.$set.analysisErrorCode, 'server_restart');
  assert.deepEqual(update.$set.analysisRetryFreeInputs, ROW.analysisInputs);
  assert.equal(update.$set.analysisCreditTxId, '');
});

test('sweep refunds the reservation and notifies the writer (A16)', async () => {
  const { calls, recovered } = await captureSweep();
  assert.equal(recovered, 1);
  assert.deepEqual(calls.refunds, ['tx-1']);
  assert.equal(calls.notified.length, 1);
  assert.equal(calls.notified[0].type, 'analysis.failed');
  assert.equal(calls.notified[0].userId, 'u1');
});

test('a row whose run came alive between the read and the write is left alone', async () => {
  const { calls, recovered } = await captureSweep({ swept: false });
  assert.equal(recovered, 0);
  assert.equal(calls.refunds.length, 0);
  assert.equal(calls.notified.length, 0);
});

test('sweep returns how many rows it recovered, and tolerates an empty result', async () => {
  assert.equal((await captureSweep({ rows: [ROW, { ...ROW, _id: 'c2' }, { ...ROW, _id: 'c3' }] })).recovered, 3);
  assert.equal((await captureSweep({ rows: null })).recovered, 0);
  assert.equal((await captureSweep({ rows: [] })).recovered, 0);
});

// The contract that matters: whatever the sweep writes must be something
// retryAnalysis will accept for a FREE retry. Drive the real route with the
// real swept value.
test('a swept row is eligible for the free retry, not a paid re-run', async () => {
  const { calls } = await captureSweep();
  const swept = calls.updates[0].update.$set;

  const saved = {
    findByNumber: Content.findByNumber,
    fou: Content.findOneAndUpdate,
    findById: Content.findById,
  };
  const claims = [];
  Content.findByNumber = async () => ({ ...ROW, locked: false, ...swept, analyzedAt: new Date() });
  Content.findOneAndUpdate = async (filter, u) => { claims.push({ filter, u }); return { _id: 'c1' }; };
  Content.findById = async () => null; // fire-and-forget runAnalysis early-returns

  const res = mkRes();
  try {
    await analysisController.retryAnalysis(
      { params: { contentNumber: 5 }, workspace: { _id: 'w1' }, user: { userId: 'u1' } },
      res,
    );
  } finally {
    Content.findByNumber = saved.findByNumber;
    Content.findOneAndUpdate = saved.fou;
    Content.findById = saved.findById;
  }

  assert.equal(res.statusCode, 200, 'free retry must accept a restart-interrupted analysis');
  assert.equal(res.body.free, true);
  const claim = claims.find((c) => c.u.$set.analysisStatus === 'pending');
  assert.ok(claim, 'retry should re-queue the analysis');
  // AI Search re-trace N-A5: the free retry claims only the inputs it read,
  // so a keyword PUT landing before the claim makes it match nothing.
  assert.deepEqual(claim.filter.targetKeywords, ['Chicken Farming']);
  assert.deepEqual(claim.filter.country, { $in: [null, ''] });
  assert.deepEqual(claim.filter.language, { $in: [null, '', 'en'] });
  assert.deepEqual(claim.filter.contentType, { $in: [null, ''] });
});

// D4: the free retry belongs to the swept run's inputs.
test('a swept row whose keyword changed since is not a free retry', async () => {
  const { calls } = await captureSweep();
  const swept = calls.updates[0].update.$set;
  const saved = Content.findByNumber;
  Content.findByNumber = async () => ({ ...ROW, locked: false, ...swept, analyzedAt: new Date(), targetKeywords: ['duck farming'] });
  const res = mkRes();
  try {
    await analysisController.retryAnalysis({ params: { contentNumber: 5 }, workspace: { _id: 'w1' }, user: { userId: 'u1' } }, res);
  } finally {
    Content.findByNumber = saved;
  }
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'NOTHING_TO_RETRY');
});

// Guards the inverse: a content-level failure (the keyword has no SERP) stays
// paid-only, so the sweep's tag can't be mistaken for "every failure is free".
// (QA B40: an engine 500 USED to be the example here; server-side 5xx failures
// are now free — see analysisErrors.test.js.)
test('a non-transient failure is still refused by the free retry', async () => {
  const saved = Content.findByNumber;
  Content.findByNumber = async () => ({
    _id: 'c1',
    contentNumber: 5,
    locked: false,
    analysisStatus: 'failed',
    analyzedAt: new Date(),
    analysisError: 'We could not find search results for this keyword. Try a different or broader keyword.',
    analysisErrorCode: 'no_serp_results',
    targetKeywords: ['chicken farming'],
  });
  const res = mkRes();
  try {
    await analysisController.retryAnalysis(
      { params: { contentNumber: 5 }, workspace: { _id: 'w1' }, user: { userId: 'u1' } },
      res,
    );
  } finally {
    Content.findByNumber = saved;
  }
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'NOTHING_TO_RETRY');
});
