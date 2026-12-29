'use strict';
/**
 * The audit job (maps/job-model.md 9): claim, resume, sweep, shutdown, fence,
 * fairness, and what a failed audit costs (nothing). The real queue, pipeline,
 * ask loop and report with fake engines, in-memory MongoDB.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const run = require('./helpers/run');
const { seedOrg, seedLead, seedAudit, seedTiers, seedPage, until, vendor, queue, config, VisibilityAudit, VisibilityAuditLead, FORM, CONTACT } = run;
const AiCostLedger = require('../../src/models/AiCostLedger');
const Organization = require('../../src/models/Organization');
const allowance = require('../../src/services/visibilityAudit/allowance');
const { createAudit } = require('../../src/services/visibilityAudit/createAudit');
const view = require('../../src/services/visibilityAudit/publicView');

const MINUTE = 60 * 1000;
const TOTAL = config.ENGINES.reduce((n, e) => n + e.questions, 0); // 36
const STAGES = ['queued', 'site', 'questions', 'ask', 'read', 'report', 'done'];
const realKick = queue.kick;
const realUpdateOne = VisibilityAudit.updateOne;
let org;

before(run.connect, { timeout: 180000 });
after(async () => { run.restore(); await run.db.disconnect(); });
beforeEach(async () => {
  await run.db.clear();
  await seedTiers();
  run.resetRun();
  queue.__test.setDeps({ timings: { retryAfterMs: [5, 5], heartbeatMs: 40 } });
  queue.kick = () => {}; // the tests start the queue themselves
  org = await seedOrg({ tier: 'pro' });
  await seedPage(org._id);
});
afterEach(async () => {
  VisibilityAudit.updateOne = realUpdateOne;
  if (vendor.open) vendor.open();
  await run.settle();
  queue.kick = realKick;
});

const start = (over = {}) => createAudit({ org, source: 'form', input: FORM, contact: CONTACT, ...over });
const read = (id) => VisibilityAudit.findById(id._id || id).lean();
const leadOf = async (audit) => VisibilityAuditLead.findById(audit.leadId).lean();
const used = async (o = org) => (await allowance.getUsage(o._id)).used;
const status = (id, wanted) => until(async () => {
  const a = await read(id);
  return a.status === wanted ? a : null;
}, `status ${wanted}`);
const keysOf = (audit) => Object.keys(audit.answers || {});

/** Engines answer until `n` calls came in, then hang until vendor.open(). */
function holdAfter(n) {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  vendor.open = open;
  vendor.gate = async (engine, question, call) => { if (call > n) await opened; };
}

/** What a killed process leaves: no more writes, no more heartbeats, the row as it was. */
async function kill(audit) {
  const entry = queue.__test.running.get(String(audit._id));
  entry.lost = true;
  queue.__test.running.delete(String(audit._id));
  // A write that was already on its way lands later and brings a new heartbeat:
  // make it old again until nothing comes any more.
  for (let quiet = 0; quiet < 5; quiet += 1) {
    const r = await realUpdateOne.call(VisibilityAudit, { _id: audit._id, heartbeatAt: { $gt: new Date(Date.now() - 2.5 * MINUTE) } }, { $set: { heartbeatAt: new Date(Date.now() - 3 * MINUTE) } });
    if (r.matchedCount) quiet = 0;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

describe('from start to report', () => {
  test('36 answers, a report, the unit is spent, the lead and the prospect know', async () => {
    const { audit } = await start();
    await queue.pump();
    const done = await status(audit, 'done');
    assert.equal(vendor.calls.length, TOTAL);
    assert.deepEqual([vendor.sites, vendor.research, vendor.readings], [1, 1, config.QUESTION_COUNT]);
    assert.equal(done.stage, 'done');
    assert.equal(done.active, false);
    assert.equal(done.runToken, null);
    assert.equal(done.attempts, 1);
    assert.equal(done.result.score.measured, TOTAL);
    assert.equal(done.result.score.value, 0);
    assert.equal(done.result.headline, 'none');
    assert.equal(done.result.rivals[0].named, TOTAL);
    assert.equal(done.progress.done, TOTAL);
    assert.equal(done.progress.total, TOTAL);
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'settled');
    assert.equal(await used(), 1);
    const lead = await leadOf(done);
    assert.equal(lead.latest.state, 'done');
    assert.equal(lead.latest.measured, TOTAL);
    assert.equal(lead.latest.topRival, done.result.summary.topRival);
    assert.equal(lead.businessName, 'Smith Plumbing');
    // The event is written behind the email.
    await until(async () => (await leadOf(done)).events.some((e) => e.type === 'emailed'), 'the report email');
    assert.ok(run.mailbox.sent.some((m) => m.to === CONTACT.email));
    assert.deepEqual((await leadOf(done)).events.map((e) => e.type), ['submitted', 'started', 'report_ready', 'emailed']);
  });

  test('every vendor call is booked on the organization and on this audit', async () => {
    let seen;
    run.pipeline.__test.setDeps({ analyzeAll: async (p) => { seen = p.ctx; throw Object.assign(new Error('x'), { code: 'ANALYSIS_FAILED' }); } });
    const { audit } = await start();
    await queue.pump();
    await queue.__test.idle();
    assert.equal(seen.ledgerAction, 'visibility_audit');
    assert.equal(String(seen.organizationId), String(org._id));
    assert.equal(seen.runId, String(audit._id));
    assert.ok(!JSON.stringify(seen).includes('smithplumbing'));
  });

  test('the engines are chosen once', async () => {
    const { audit } = await start();
    holdAfter(6);
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 5, 'the first answers');
    await kill(audit);
    config.availableEngines = () => config.ENGINES.slice(0, 1);
    await queue.sweepStale();
    vendor.open();
    await queue.pump();
    const done = await status(audit, 'done');
    assert.deepEqual(done.engines, config.ENGINE_IDS);
    assert.equal(done.result.engines.length, 5);
  });
});

describe('a crash', () => {
  test('goes on where it stopped: only the missing answers are asked again', async () => {
    const { audit } = await start();
    holdAfter(10);
    await queue.pump();
    const before = await until(async () => {
      const a = await read(audit);
      return keysOf(a).length >= 10 ? a : null;
    }, '10 answers');
    const saved = keysOf(before);
    const inFlight = vendor.calls.length - saved.length;
    await kill(audit);
    config.available = () => false; // the sweep starts the queue again: look first
    assert.deepEqual(await queue.sweepStale(), { requeued: 1, failed: 0 });
    const waiting = await read(audit);
    config.available = () => true;
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.active, true);
    assert.equal(waiting.stage, 'ask', 'the visitor is not taken back');
    assert.equal(await used(), 1);

    const asked = vendor.calls.length;
    vendor.gate = null;
    await queue.pump();
    const done = await status(audit, 'done');
    vendor.open();
    const again = vendor.calls.slice(asked);
    assert.equal(again.length, TOTAL - saved.length);
    assert.equal(vendor.calls.length, TOTAL + inFlight, 'only the calls in flight are paid twice');
    const repeated = again.filter((c) => saved.includes(`q${c.question.match(/Question (\d+)/)[1]}_${c.engine}`));
    assert.deepEqual(repeated, []);
    assert.deepEqual([vendor.sites, vendor.research], [1, 1], 'the website and the questions are kept');
    assert.equal(done.attempts, 2);
    assert.equal(done.startedAt.getTime(), before.startedAt.getTime());
    for (const key of saved) assert.deepEqual(done.answers[key].askedAt, before.answers[key].askedAt);
    await run.settle();
    assert.equal(await used(), 1, 'one unit for one report');
    assert.equal((await leadOf(done)).events.filter((e) => e.type === 'started').length, 1);
  });

  test('the worker that came back from the dead writes nothing', async () => {
    const { audit } = await start();
    holdAfter(10);
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 10, '10 answers');
    // Another server took it over: a new token, its own heartbeat.
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { runToken: 'other-server', heartbeatAt: new Date() } });
    const before = await read(audit);
    vendor.open();
    await queue.__test.idle();
    const after = await read(audit);
    assert.deepEqual(keysOf(after), keysOf(before));
    assert.equal(after.status, 'running');
    assert.equal(after.runToken, 'other-server');
    assert.equal(after.result, null);
    assert.equal(after.funding.state, 'reserved', 'it is not ours to give back');
    assert.equal(run.mailbox.sent.length, 0);
  });

  test('a running audit with a heartbeat is left alone', async () => {
    const { audit } = await start();
    holdAfter(3);
    await queue.pump();
    await until(async () => (await read(audit)).stage === 'ask', 'the ask stage');
    assert.deepEqual(await queue.sweepStale(), { requeued: 0, failed: 0 });
    assert.equal((await read(audit)).status, 'running');
  });

  test('a heartbeat between the look and the write of the sweep saves the run', async () => {
    const { audit } = await start();
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, {
      $set: { status: 'running', runToken: 'slow', attempts: 3, startedAt: new Date(), heartbeatAt: new Date(Date.now() - 3 * MINUTE) },
    });
    const realFind = VisibilityAudit.find;
    VisibilityAudit.find = function find(...args) {
      const query = realFind.apply(VisibilityAudit, args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        const rows = await exec();
        await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { heartbeatAt: new Date() } });
        return rows;
      };
      return query;
    };
    try { assert.deepEqual(await queue.sweepStale(), { requeued: 0, failed: 0 }); } finally { VisibilityAudit.find = realFind; }
    const alive = await read(audit);
    assert.deepEqual([alive.status, alive.runToken, alive.funding.state], ['running', 'slow', 'reserved']);
  });

  test('the third crash is the last: failed, unit back, the agency can run it again', async () => {
    const { audit, lead } = await start();
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, {
      $set: { status: 'running', runToken: 'dead', attempts: 3, startedAt: new Date(), heartbeatAt: new Date(Date.now() - 3 * MINUTE) },
    });
    assert.deepEqual(await queue.sweepStale(), { requeued: 0, failed: 1 });
    const failed = await read(audit);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.active, false);
    assert.equal(failed.error.code, 'INTERRUPTED');
    assert.ok(failed.finishedAt);
    assert.equal(failed.funding.state, 'released');
    assert.equal(await used(), 0);
    assert.equal((await leadOf(failed)).latest.state, 'failed');
    const next = await createAudit({ org, existingLead: lead });
    assert.equal(next.audit.status, 'queued');
  });

  test('recoverOnBoot starts what waits, and puts a lead right that a crash left behind', async () => {
    queue.kick = realKick;
    const lead = await seedLead(org._id, { latest: { state: 'running' } });
    const ended = await seedAudit(org._id, {
      leadId: lead._id, status: 'done', active: false, finishedAt: new Date(Date.now() - 10 * MINUTE),
      result: { headline: 'low', score: { value: 6, level: 'rarely' }, summary: { score: 6, named: 2, measured: 36, topRival: 'Moss Heating', topRivalNamed: 9 } },
    });
    await VisibilityAuditLead.updateOne({ _id: lead._id }, { $set: { latestAuditId: ended._id } });
    const { audit } = await start();
    await queue.recoverOnBoot();
    await status(audit, 'done');
    const after = await VisibilityAuditLead.findById(lead._id).lean();
    assert.equal(after.latest.state, 'done');
    assert.equal(after.latest.score, 6);
    assert.equal(after.latest.topRival, 'Moss Heating');
  });
});

describe('a deploy', () => {
  test('stop() gives the audit back at once, with its try and its answers', async () => {
    const { audit } = await start();
    holdAfter(8);
    await queue.pump();
    const before = await until(async () => {
      const a = await read(audit);
      return keysOf(a).length >= 8 ? a : null;
    }, '8 answers');
    assert.equal(await queue.stop(), 1);
    const back = await read(audit);
    assert.equal(back.status, 'queued');
    assert.equal(back.runToken, null);
    assert.equal(back.attempts, 0, 'a deploy costs no try');
    assert.equal(back.stage, 'ask');
    vendor.open();
    await queue.__test.idle();
    const later = await read(audit);
    assert.deepEqual(keysOf(later), keysOf(before), 'the old process writes nothing more');
    assert.equal(later.status, 'queued');
    assert.equal(later.funding.state, 'reserved');
    await queue.pump();
    assert.equal((await read(audit)).status, 'queued', 'and claims nothing more');

    // The next process.
    queue.__test.reset();
    const asked = vendor.calls.length;
    await queue.pump();
    await status(audit, 'done');
    assert.equal(vendor.calls.length - asked, TOTAL - keysOf(before).length);
  });

  test('the spend stop holds after a deploy too (M8)', async () => {
    const { audit } = await start();
    holdAfter(26);
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 26, '26 answers');
    await AiCostLedger.create({ action: 'visibility_audit', runId: String(audit._id), organizationId: org._id, model: 'fake', costUsd: 0.45 });
    await queue.stop();
    vendor.open();
    await queue.__test.idle();
    queue.__test.reset();
    const asked = vendor.calls.length;
    await queue.pump();
    const done = await status(audit, 'done');
    assert.equal(done.attempts, 1);
    assert.equal(vendor.calls.length, asked, 'no more paid calls');
  });

  test('a claim that lands during stop() is given back too', async () => {
    const { audit } = await start();
    const pumping = queue.pump();
    await queue.stop();
    await pumping;
    await queue.__test.idle();
    const back = await read(audit);
    assert.equal(back.status, 'queued');
    assert.equal(back.attempts, 0);
  });
});

describe('reading while others are still asked', () => {
  const shownOf = ({ result }) => ({ score: result.score, headline: result.headline, rivals: result.rivals, openQuestions: result.openQuestions, engines: result.engines, fixes: result.fixes });

  test('complete questions are read early, each once, and the visitor stays at "ask"', async () => {
    const readings = [];
    vendor.read = async (items, question) => { readings.push({ question, engines: items.map((i) => i.engine) }); };
    const { audit } = await start();
    holdAfter(30); // the answers of the last six questions by Perplexity are missing
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 30, '30 answers');
    await until(() => readings.length >= 2, 'the first two questions');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.deepEqual(readings.map((r) => r.question.slice(0, 10)).sort(), ['Question 1', 'Question 2'], 'only what is complete');
    const running = await read(audit);
    assert.equal(running.stage, 'ask');
    assert.ok(Object.values(running.answers).every((a) => !a.analysis));

    vendor.open();
    const done = await status(audit, 'done');
    assert.equal(readings.length, config.QUESTION_COUNT, 'each question is paid for once');
    assert.equal(new Set(readings.map((r) => r.question)).size, config.QUESTION_COUNT);
    // The same answers in the same order as when everything is read at the end.
    for (const r of readings) assert.deepEqual(r.engines, config.ENGINES.filter((e) => e.questions > Number(r.question.match(/\d+/)[0]) - 1).map((e) => e.id));
    assert.ok(Object.values(done.answers).every((a) => a.analysis && !a.analysis.degraded));

    // The report of an audit that reads everything at the end, as before.
    run.resetRun();
    run.pipeline.__test.setDeps({ analyzeOne: async () => ({}) });
    org = await seedOrg({ tier: 'pro' });
    await seedPage(org._id);
    const late = await start();
    await queue.pump();
    assert.deepEqual(shownOf(done), shownOf(await status(late.audit, 'done')));
  });

  test('nothing is read early while a second try is still possible', async () => {
    config.availableEngines = () => config.ENGINES.slice(0, 2); // enough for a report, never for a score
    const { audit } = await start();
    holdAfter(14);
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 14, '14 answers');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.equal(vendor.readings, 0);
    vendor.open();
    await status(audit, 'done');
    assert.equal(vendor.readings, config.QUESTION_COUNT);
  });

  test('an early reading that fails is done again with the others', async () => {
    let failed = 0;
    vendor.read = async (items, question, n) => { if (n <= 2) { failed += 1; throw new Error('503'); } };
    const { audit } = await start();
    await queue.pump();
    const done = await status(audit, 'done');
    assert.equal(failed, 2);
    assert.equal(vendor.readings, config.QUESTION_COUNT + 2);
    assert.ok(Object.values(done.answers).every((a) => a.analysis && !a.analysis.degraded));
  });
});

describe('no report', () => {
  const dead = async () => { throw new Error('503'); };

  test('every engine is down: tried twice, then failed, the unit is back and no 0 is shown', async () => {
    vendor.answer = dead;
    const { audit } = await start();
    await queue.pump();
    await until(async () => (await read(audit)).error.code === 'TOO_FEW_ANSWERS', 'the first try');
    await until(async () => { await queue.pump(); return (await read(audit)).status === 'failed'; }, 'the end');
    const failed = await read(audit);
    assert.equal(failed.attempts, 2);
    assert.equal(failed.result, null);
    assert.equal(failed.error.code, 'TOO_FEW_ANSWERS');
    assert.ok(failed.error.message);
    assert.equal(vendor.readings, 0, 'nothing is paid for reading');
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'released');
    assert.equal(await used(), 0);
    const lead = await leadOf(failed);
    assert.equal(lead.latest.state, 'failed');
    assert.equal(lead.latest.score, null);
    assert.equal(lead.latest.named, null);
    assert.ok(!run.mailbox.sent.some((m) => m.to === CONTACT.email), 'the prospect gets no empty report');
    assert.equal(lead.events.at(-1).type, 'failed');
    const shown = view.toRunStatus({ audit: failed, publicBrand: {} });
    assert.equal(shown.state, 'failed');
    assert.equal(shown.preview, null);
    assert.equal(shown.reportPath, null);
  });

  test('only one engine answered: no report, and nobody is paid to read its answers', async () => {
    vendor.answer = (engine) => { if (engine !== 'chatgpt') throw new Error('503'); };
    const { audit } = await start();
    await until(async () => { await queue.pump(); return (await read(audit)).status === 'failed'; }, 'the end');
    const failed = await read(audit);
    assert.equal(failed.error.code, 'TOO_FEW_ANSWERS');
    assert.equal(Object.values(failed.answers).filter((a) => a.status === 'ok').length, 8);
    assert.equal(vendor.calls.filter((c) => c.engine === 'chatgpt').length, 8, 'its answers are kept for the second try');
    assert.equal(vendor.readings, 0);
    assert.equal(failed.result, null);
    await run.settle();
    assert.equal(await used(), 0);
  });

  test('credits are given back as well', async () => {
    org = await seedOrg({ tier: 'standard', credits: 60 });
    for (let i = 0; i < 5; i += 1) await allowance.reserve({ orgId: org._id });
    vendor.answer = dead;
    const creditService = require('../../src/services/creditService');
    const balance = async () => (await creditService.getBalance(String(org._id), null)).total;
    const had = await balance();
    const { audit } = await createAudit({ org, source: 'agency', userId: org.ownerId, input: FORM, useCredits: true });
    assert.equal(await balance(), had - config.CREDITS_PER_AUDIT);
    await until(async () => { await queue.pump(); return (await read(audit)).status === 'failed'; }, 'the end');
    await run.settle();
    assert.equal(await balance(), had);
  });

  test('a new check that fails does not hide the report that is there', async () => {
    const lead = await seedLead(org._id);
    const older = await seedAudit(org._id, {
      leadId: lead._id, status: 'done', active: false, finishedAt: new Date(Date.now() - 5 * 24 * 60 * MINUTE), createdAt: new Date(Date.now() - 5 * 24 * 60 * MINUTE),
      result: { headline: 'low', score: { value: 6, level: 'rarely' }, summary: { score: 6, named: 2, measured: 36, topRival: 'Moss Heating', topRivalNamed: 9 } },
    });
    vendor.answer = dead;
    const { audit } = await createAudit({ org, userId: org.ownerId, existingLead: lead });
    assert.equal(String((await leadOf(audit)).latestAuditId), String(audit._id));
    await until(async () => { await queue.pump(); return (await read(audit)).status === 'failed'; }, 'the end');
    await run.settle();
    const after = await leadOf(audit);
    assert.equal(String(after.latestAuditId), String(older._id));
    assert.equal(after.latest.state, 'done');
    assert.equal(after.latest.score, 6);
  });

  test('some engines down: a report from the others, the failed ones are asked once more only', async () => {
    vendor.answer = (engine) => { if (engine === 'gemini' || engine === 'claude') throw new Error('500'); };
    run.pipeline.__test.setDeps({
      // Less than 30 s left: no second round inside the ask stage.
      askAll: ((real) => (p) => real({ ...p, deadlineAt: Date.now() + 20000 }))(run.pipeline.__test.getDeps().askAll),
    });
    const { audit } = await start();
    await queue.pump();
    const done = await status(audit, 'done');
    assert.equal(done.result.score.measured, 24);
    assert.equal(done.answers.q1_gemini.status, 'error');
    assert.equal(done.result.engines.find((e) => e.id === 'gemini').failed, 8);
    assert.equal(done.progress.done, TOTAL, 'a failed answer is an outcome too: progress reaches the end');
  });

  test('the answers cannot be read: tried again without asking or paying for them again', async () => {
    const real = run.pipeline.__test.getDeps().analyzeAll;
    let times = 0;
    run.pipeline.__test.setDeps({
      analyzeAll: async (p) => { times += 1; if (times < 3) throw Object.assign(new Error('down'), { code: 'ANALYSIS_FAILED' }); return real(p); },
    });
    const { audit } = await start();
    await until(async () => { await queue.pump(); return (await read(audit)).status === 'done'; }, 'the report');
    assert.equal(times, 3);
    assert.equal(vendor.calls.length, TOTAL);
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'settled');
  });

  test('the agency was suspended while it waited: nothing is asked, the unit is back', async () => {
    const { audit } = await start();
    await Organization.updateOne({ _id: org._id }, { $set: { lifecycleStatus: 'suspended' } });
    await queue.pump();
    const failed = await status(audit, 'failed');
    assert.equal(failed.error.code, 'ORG_INACTIVE');
    assert.equal(vendor.sites + vendor.calls.length, 0);
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'released');
  });

  test('a run that hangs is ended after the time limit and tried again', async () => {
    queue.__test.setDeps({ timings: { maxRunMs: 300, heartbeatMs: 40, retryAfterMs: [60000, 60000] } });
    let hang;
    run.pipeline.__test.setDeps({ checkReadiness: () => new Promise((resolve) => { hang = resolve; }) });
    const { audit } = await start();
    await queue.pump();
    const waiting = await until(async () => {
      const a = await read(audit);
      return a.error.code === 'INTERRUPTED' ? a : null;
    }, 'the time limit');
    assert.equal(waiting.status, 'queued');
    assert.ok(waiting.runAt.getTime() > Date.now() + 30000, 'it waits before the next try');
    hang({ ...run.SITE });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await read(audit)).site, null, 'the old run writes nothing more');
    assert.equal(vendor.research, 0);
  });

  test('older than an hour since its first start: no further try', async () => {
    vendor.answer = dead;
    const { audit } = await start();
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { startedAt: new Date(Date.now() - 61 * MINUTE) } });
    await queue.pump();
    const failed = await status(audit, 'failed');
    assert.equal(failed.attempts, 1);
  });

  test('a second try stops asking when the audit cost enough already', async () => {
    const { audit } = await start();
    holdAfter(30);
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 30, '30 answers');
    await kill(audit);
    await AiCostLedger.create({ action: 'visibility_audit', runId: String(audit._id), organizationId: org._id, model: 'fake', costUsd: 0.31 });
    await queue.sweepStale();
    vendor.gate = null;
    const asked = vendor.calls.length;
    await queue.pump();
    const done = await status(audit, 'done');
    vendor.open();
    assert.equal(vendor.calls.length, asked);
    assert.equal(done.result.score.measured, 30);
  });
});

describe('a report without a score (M1)', () => {
  const VENDOR = ['chatgpt', 'gemini', 'ai_overview'];
  const down = (engine) => { if (VENDOR.includes(engine)) throw new Error('balance is empty'); };
  const untilDone = (audit) => until(async () => { await queue.pump(); const a = await read(audit); return a.status === 'done' ? a : null; }, 'the report');

  test('the failed answers are asked once more; with them there is a score for one unit', async () => {
    queue.__test.setDeps({ timings: { retryAfterMs: [60000, 60000] } }); // time to look between the two tries
    vendor.answer = down;
    const { audit } = await start();
    await queue.pump();
    const waiting = await until(async () => { const a = await read(audit); return a.error.code === 'NO_SCORE' ? a : null; }, 'the first try');
    assert.deepEqual([waiting.status, waiting.funding.state, waiting.result], ['queued', 'reserved', null]);
    const asked = vendor.calls.length;
    vendor.answer = null;
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { runAt: new Date() } });
    const done = await untilDone(audit);
    assert.equal(vendor.calls.length - asked, 24, 'only the ones that failed');
    assert.equal(done.result.score.measured, TOTAL);
    assert.notEqual(done.result.score.value, null);
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'settled');
    assert.equal(await used(), 1);
  });

  test('still no score: the report is delivered and the unit is back', async () => {
    vendor.answer = down;
    const { audit } = await start();
    const done = await untilDone(audit);
    assert.deepEqual([done.attempts, done.result.score.value, done.result.headline], [2, null, 'not_enough']);
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'released');
    assert.equal(await used(), 0);
    assert.equal((await leadOf(done)).latest.state, 'done');
  });

  test('credits come back too', async () => {
    org = await seedOrg({ tier: 'standard', credits: 60 });
    for (let i = 0; i < 5; i += 1) await allowance.reserve({ orgId: org._id });
    vendor.answer = down;
    const creditService = require('../../src/services/creditService');
    const { audit } = await createAudit({ org, source: 'agency', userId: org.ownerId, input: FORM, useCredits: true });
    await untilDone(audit);
    await run.settle();
    assert.equal((await creditService.getBalance(String(org._id), null)).total, 60);
  });

  test('too old for a second try: the report is delivered, not failed, and costs nothing', async () => {
    vendor.answer = down;
    const { audit } = await start();
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { startedAt: new Date(Date.now() - 61 * MINUTE) } });
    await queue.pump();
    const done = await status(audit, 'done');
    assert.deepEqual([done.attempts, done.result.score.value], [1, null]);
    await run.settle();
    assert.equal(await used(), 0);
  });
});

describe('the write that matters', () => {
  /** Break the done write: `lands` says if the database took it before the error. */
  function breakDoneWrite({ lands, times = 1 }) {
    let left = times;
    VisibilityAudit.updateOne = function updateOne(filter, update, ...rest) {
      if (update && update.$set && update.$set.status === 'done' && left > 0) {
        left -= 1;
        return (async () => {
          if (lands) await realUpdateOne.call(VisibilityAudit, filter, update, ...rest);
          throw new Error('connection reset');
        })();
      }
      return realUpdateOne.call(VisibilityAudit, filter, update, ...rest);
    };
  }

  test('saved, but the reply got lost: a report that is paid for once', async () => {
    breakDoneWrite({ lands: true });
    const { audit } = await start();
    await queue.pump();
    await queue.__test.idle();
    await run.settle();
    const done = await read(audit);
    assert.equal(done.status, 'done');
    assert.equal(done.funding.state, 'settled');
    assert.equal(await used(), 1);
    assert.equal((await leadOf(done)).latest.state, 'done');
  });

  test('not saved: the next try writes the report without asking or reading again', async () => {
    breakDoneWrite({ lands: false });
    const { audit } = await start();
    await until(async () => { await queue.pump(); return (await read(audit)).status === 'done'; }, 'the report');
    const done = await read(audit);
    assert.equal(done.attempts, 2);
    assert.equal(vendor.calls.length, TOTAL);
    assert.equal(vendor.readings, config.QUESTION_COUNT);
    await run.settle();
    assert.equal(await used(), 1);
  });

  test('an answer that could not be saved is not lost and not asked again', async () => {
    let broken = 0;
    VisibilityAudit.updateOne = function updateOne(filter, update, ...rest) {
      if (update && update.$set && update.$set['answers.q1_chatgpt'] && !broken) {
        broken += 1;
        return Promise.reject(new Error('write timeout'));
      }
      return realUpdateOne.call(VisibilityAudit, filter, update, ...rest);
    };
    const { audit } = await start();
    await queue.pump();
    const done = await status(audit, 'done');
    assert.equal(broken, 1);
    assert.equal(done.answers.q1_chatgpt.status, 'ok');
    assert.equal(vendor.calls.length, TOTAL);
  });
});

describe('who goes first', () => {
  const agency = (o, website, priority = 1) => createAudit({ org: o, source: 'agency', userId: o.ownerId, input: { ...FORM, website }, priority });
  const runningIds = async () => (await VisibilityAudit.find({ status: 'running' }).select('_id').lean()).map((a) => String(a._id)).sort();

  test('a batch leaves one place for visitors and never more than two for one agency', async () => {
    holdAfter(0);
    for (let i = 0; i < 6; i += 1) await agency(org, `client${i}.com`, 2);
    await queue.pump();
    assert.equal((await runningIds()).length, 2);
    const { audit } = await start();
    await queue.pump();
    assert.ok((await runningIds()).includes(String(audit._id)), 'the visitor does not wait for the batch');
    assert.equal((await runningIds()).length, 3);
  });

  test('the agency with fewer running audits is next, not the longest queue', async () => {
    const other = await seedOrg({ tier: 'pro' });
    holdAfter(0);
    for (let i = 0; i < 4; i += 1) await agency(org, `client${i}.com`, 2);
    const theirs = await agency(other, 'their-client.com', 2);
    await queue.pump();
    assert.ok((await runningIds()).includes(String(theirs.audit._id)));
  });

  test('visitors of other agencies do not hold an agency back until their queue is empty (M3)', async () => {
    const own = await agency(org, 'own.com', 1);
    holdAfter(0);
    for (const o of [await seedOrg({ tier: 'pro' }), await seedOrg({ tier: 'pro' })]) {
      for (let i = 0; i < 3; i += 1) await start({ org: o, input: { ...FORM, website: `v${i}.com` } });
    }
    await queue.pump();
    const now = await runningIds();
    assert.equal(now.length, 3);
    assert.ok(now.includes(String(own.audit._id)));
  });

  test('without agency audits visitors use every place', async () => {
    holdAfter(0);
    for (const o of [org, await seedOrg({ tier: 'pro' })]) {
      for (let i = 0; i < 2; i += 1) await start({ org: o, input: { ...FORM, website: `v${i}.com` } });
    }
    await queue.pump();
    assert.equal((await runningIds()).length, 3);
  });

  test('an own audit goes before a batch', async () => {
    process.env.VISIBILITY_AUDIT_CONCURRENCY = '2'; // one place for the agency
    try {
      holdAfter(0);
      await agency(org, 'batch.com', 2);
      const own = await agency(org, 'own.com', 1);
      await queue.pump();
      assert.deepEqual(await runningIds(), [String(own.audit._id)]);
    } finally { delete process.env.VISIBILITY_AUDIT_CONCURRENCY; }
  });

  test('switched off: everything keeps its place, however long it takes', async () => {
    const { audit } = await start();
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { runAt: new Date(Date.now() - 5 * 60 * MINUTE) } });
    config.available = () => false;
    await queue.pump();
    await queue.sweepStale();
    assert.equal((await read(audit)).status, 'queued');
    config.available = () => true;
    await queue.pump();
    await status(audit, 'done');
  });

  test('switched off for more than a day: ended, the unit is back, the lead can be deleted (M13)', async () => {
    const { audit } = await start();
    config.available = () => false;
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { runAt: new Date(Date.now() - 25 * 60 * MINUTE) } });
    await queue.sweepStale();
    const ended = await read(audit);
    assert.deepEqual([ended.status, ended.active, ended.error.code], ['failed', false, 'WAITED_TOO_LONG']);
    await run.settle();
    assert.equal((await read(audit)).funding.state, 'released');
    assert.equal(await used(), 0);
    assert.equal((await leadOf(audit)).latest.state, 'failed');
  });

  test('the business said no while the audit waited: nothing is asked, the unit is back (M6)', async () => {
    const { audit } = await agency(org, 'client.com');
    await realUpdateOne.call(VisibilityAudit, { _id: audit._id }, { $set: { revokedAt: new Date(), revokedBy: 'prospect' } });
    const other = await agency(org, 'client2.com');
    await VisibilityAuditLead.updateOne({ _id: other.lead._id }, { $set: { doNotContact: true } });
    await queue.pump();
    for (const a of [audit, other.audit]) assert.equal((await status(a, 'failed')).error.code, 'REMOVED');
    await run.settle();
    assert.equal(vendor.sites + vendor.calls.length, 0);
    assert.equal(await used(), 0);
  });

  test('an old run that ends does not make this process forget the new one (M12)', async () => {
    const { audit } = await start();
    holdAfter(3);
    await queue.pump();
    await until(async () => (await read(audit)).stage === 'ask', 'the ask stage');
    const id = String(audit._id);
    const old = queue.__test.running.get(id);
    old.lost = true;
    const next = { runToken: 'new', priority: 0, lost: true, promise: Promise.resolve() };
    queue.__test.running.set(id, next);
    vendor.open();
    await old.promise;
    assert.equal(queue.__test.running.get(id), next);
    queue.__test.running.delete(id);
  });

  test('a follower is never claimed; the minute job ends one whose audit is gone', async () => {
    const { audit } = await start();
    const two = await start({ contact: { email: 'other@example.com' } });
    assert.equal(String(two.audit.follows), String(audit._id));
    assert.equal(String((await queue.claimNext())._id), String(audit._id));
    assert.equal(await queue.claimNext(), null);
    await VisibilityAudit.deleteOne({ _id: audit._id });
    await queue.sweepStale();
    assert.deepEqual([(await read(two.audit)).status, (await read(two.audit)).error.code], ['failed', 'INTERNAL']);
  });

  test('two servers claim: each audit runs once', async () => {
    for (let i = 0; i < 2; i += 1) await start({ input: { ...FORM, website: `plumber${i}.com` } });
    const claims = await Promise.all([queue.claimNext(), queue.claimNext(), queue.claimNext()]);
    const ids = claims.filter(Boolean).map((a) => String(a._id));
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length, 2);
  });
});

describe('what the visitor sees never goes back', () => {
  test('stage, counts and the first answer over a crash and a second try', async () => {
    const { audit } = await start();
    const seen = [];
    const look = async () => seen.push(view.toRunStatus({ audit: await read(audit), publicBrand: {} }));
    let watching = true;
    const watcher = (async () => { while (watching) { await look(); await new Promise((resolve) => setTimeout(resolve, 3)); } })();
    await look();
    holdAfter(12);
    await queue.pump();
    await until(async () => keysOf(await read(audit)).length >= 12, '12 answers');
    await kill(audit);
    await queue.sweepStale();
    await look();
    vendor.gate = null;
    await queue.pump();
    await status(audit, 'done');
    vendor.open();
    watching = false;
    await watcher;
    await look();

    for (let i = 1; i < seen.length; i += 1) {
      assert.ok(STAGES.indexOf(seen[i].stage) >= STAGES.indexOf(seen[i - 1].stage), `${seen[i - 1].stage} -> ${seen[i].stage}`);
      assert.ok(seen[i].done >= seen[i - 1].done, `${seen[i - 1].done} -> ${seen[i].done}`);
      assert.equal(seen[i].total, TOTAL);
      seen[i].engines.forEach((e, k) => assert.ok(e.done >= seen[i - 1].engines[k].done));
      if (seen[i - 1].siteRead) assert.ok(seen[i].siteRead);
      assert.ok(!(seen[i - 1].state !== 'queued' && seen[i].state === 'queued'), 'never "queued" again');
    }
    assert.equal(seen[0].state, 'queued');
    assert.equal(seen.at(-1).state, 'done');
    assert.equal(seen.at(-1).done, TOTAL);
  });
});
