'use strict';
/**
 * AI Audits: asking the engines (D6). Vendor calls are stubs. A cell without
 * an answer is an error, never "not named", and nothing is asked twice.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { askAll, planCells, callOrder } = require('../../src/services/visibilityAudit/ask');
const { ENGINE_IDS } = require('../../src/services/visibilityAudit/config');

const QUESTIONS = Array.from({ length: 8 }, (_, i) => ({ id: `q${i + 1}`, text: `Question ${i + 1} in Austin?`, promptId: `p${i + 1}`, intent: 'best' }));
const answer = (over = {}) => ({ answer: 'Call **Ajax Plumbing** [yelp.com](https://www.yelp.com/biz/ajax).', citations: ['https://www.yelp.com/biz/ajax'], source: 'app', provider: 'scraper', answeredAt: '2026-12-23T09:00:00Z', ...over });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const noRetry = () => Object.assign(new Error('bad key'), { noRetry: true });

/** Stub engines. `behave(engine, question, n)` returns or throws; n = how often this cell was asked. */
function engines(behave = () => answer()) {
  const log = [];
  let now = 0;
  const stats = { log, most: 0 };
  stats.calls = Object.fromEntries(ENGINE_IDS.map((e) => [e, async (q, ctx) => {
    log.push({ engine: e, q, ctx });
    now += 1;
    stats.most = Math.max(stats.most, now);
    try {
      await wait(1);
      return await behave(e, q, log.filter((x) => x.engine === e && x.q === q).length);
    } finally { now -= 1; }
  }]));
  return stats;
}
const run = (s, more = {}) => askAll({ questions: QUESTIONS, engines: ENGINE_IDS, ctx: { organizationId: 'o1' }, deps: { calls: s.calls }, ...more });
const quiet = async (fn) => {
  const { warn } = console;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try { return [await fn(), lines]; } finally { console.warn = warn; }
};

test('8 questions to four engines and the first 4 to Claude', () => {
  const cells = planCells({ questions: QUESTIONS, engines: ENGINE_IDS });
  assert.equal(cells.length, 36);
  assert.deepEqual(cells.filter((c) => c.engine === 'claude').map((c) => c.questionId), ['q1', 'q2', 'q3', 'q4']);
  assert.equal(cells[0].key, 'q1_chatgpt');
  assert.equal(planCells({ questions: QUESTIONS, engines: ['gemini', 'nope'] }).length, 8);
  assert.equal(callOrder(cells)[0].engine, 'perplexity');
  assert.equal(new Set(callOrder(cells)).size, 36);
});

test('one call per cell, plain text, clean citations, cost under this feature', async () => {
  const s = engines();
  const seen = [];
  const { answers } = await run(s, { onAnswer: (k, v) => { seen.push([k, v.status]); } });
  assert.equal(s.log.length, 36);
  assert.equal(seen.length, 36);
  const a = answers.q1_chatgpt;
  assert.equal(a.text, 'Call Ajax Plumbing.');
  assert.deepEqual([a.status, a.from, a.provider, a.askedAt], ['ok', 'app', 'scraper', '2026-12-23T09:00:00.000Z']);
  assert.deepEqual(a.citations.map((c) => Object.keys(c)), [['url', 'title']]);
  const { ctx } = s.log[0];
  assert.deepEqual([ctx.ledgerAction, ctx.organizationId, ctx.platform, ctx.promptId], ['visibility_audit', 'o1', 'perplexity', 'p1']);
});

test('never more calls at once than the slots', async (t) => {
  process.env.VISIBILITY_AUDIT_CALL_SLOTS = '3';
  t.after(() => { delete process.env.VISIBILITY_AUDIT_CALL_SLOTS; });
  const s = engines();
  await run(s);
  assert.equal(s.most, 3);
});

test('no AI answer is a result, an empty answer is an error', async () => {
  const s = engines((e) => (e === 'ai_overview' ? { noAnswer: true, answer: '', source: 'app' } : e === 'gemini' ? answer({ answer: '  ' }) : answer()));
  const [{ answers }] = await quiet(() => run(s));
  assert.equal(answers.q1_ai_overview.status, 'no_answer');
  assert.equal(answers.q1_gemini.status, 'error');
  assert.equal(s.log.filter((x) => x.engine === 'ai_overview').length, 8, 'not asked again');
});

test('a failed cell is asked once more, a hopeless one is not', async () => {
  const s = engines((e, q, n) => {
    if (e === 'chatgpt' && q === QUESTIONS[0].text && n === 1) throw new Error('flaky');
    if (e === 'claude' && q === QUESTIONS[0].text) throw noRetry();
    return answer();
  });
  const [{ answers }, lines] = await quiet(() => run(s));
  assert.equal(answers.q1_chatgpt.status, 'ok');
  assert.equal(answers.q1_claude.status, 'error');
  assert.equal(s.log.length, 37);
  assert.ok(!lines.some((l) => /Austin|flaky|bad key/.test(l)), 'questions and vendor messages stay out of the log');
});

test('an engine that is down gets one test call, not eight', async () => {
  const s = engines((e) => { if (e === 'gemini') throw new Error('down'); return answer(); });
  const seen = [];
  const [{ answers }] = await quiet(() => run(s, { onAnswer: (k, v) => { seen.push([k, v.status]); } }));
  assert.equal(s.log.filter((x) => x.engine === 'gemini').length, 9);
  assert.equal(Object.values(answers).filter((a) => a.status === 'error').length, 8);
  assert.equal(seen.length, 36, 'every cell is reported once, failures too');
});

test('the paid API is asked only when the owner allows it and the whole engine was silent', async (t) => {
  t.after(() => { delete process.env.VISIBILITY_AUDIT_API_FALLBACK; });
  const make = () => engines((e, q) => { if (e === 'chatgpt') throw noRetry(); if (e === 'gemini' && q === QUESTIONS[2].text) throw noRetry(); return answer(); });
  const paid = [];
  const deps = (s) => ({ calls: s.calls, searchPlatform: async (engine, q) => { paid.push(engine); return answer({ source: 'api', provider: 'openai' }); } });
  let s = make();
  await quiet(() => run(s, { deps: deps(s) }));
  assert.equal(paid.length, 0);
  process.env.VISIBILITY_AUDIT_API_FALLBACK = 'on';
  s = make();
  const [{ answers }] = await quiet(() => run(s, { deps: deps(s) }));
  assert.deepEqual([...new Set(paid)], ['chatgpt']);
  assert.equal(paid.length, 8);
  assert.equal(answers.q1_chatgpt.from, 'api');
  assert.equal(answers.q3_gemini.status, 'error');
});

test('a second attempt asks only what is missing', async () => {
  const s = engines();
  const saved = { q1_chatgpt: { status: 'ok', text: 'kept' }, q2_chatgpt: { status: 'no_answer' }, q3_chatgpt: { status: 'error' } };
  const { answers } = await run(s, { saved });
  assert.equal(s.log.length, 34);
  assert.equal(answers.q1_chatgpt.text, 'kept');
  assert.equal(answers.q3_chatgpt.status, 'ok');
});

test('a stop ends the stage at once and reports nothing more', async () => {
  let stopped = false;
  const s = engines(async () => { stopped = true; await wait(5000); return answer(); });
  const seen = [];
  const start = Date.now();
  const { answers } = await run(s, { isStopped: () => stopped, onAnswer: (k) => { seen.push(k); } });
  assert.ok(Date.now() - start < 3000);
  assert.deepEqual(seen, []);
  assert.deepEqual(answers, {});
});

test('the deadline ends the stage, what is missing is an error', async () => {
  const s = engines((e) => (e === 'claude' ? new Promise(() => {}) : answer()));
  const seen = [];
  const start = Date.now();
  const [{ answers }] = await quiet(() => run(s, { deadlineAt: Date.now() + 300, deps: { calls: s.calls, minCallMs: 50 }, onAnswer: (k) => { seen.push(k); } }));
  assert.ok(Date.now() - start < 2000);
  assert.equal(Object.keys(answers).length, 36);
  assert.equal(seen.length, 36);
  assert.deepEqual(Object.keys(answers).filter((k) => answers[k].status === 'error').sort(), ['q1_claude', 'q2_claude', 'q3_claude', 'q4_claude']);
  const asked = s.log.length;
  const late = await askAll({ questions: QUESTIONS, engines: ENGINE_IDS, deadlineAt: Date.now() + 5000, deps: { calls: s.calls } });
  assert.equal(s.log.length, asked, 'no call is started that cannot finish');
  assert.ok(Object.values(late.answers).every((a) => a.status === 'error'));
});

test('a call that hangs keeps its slot, so we never flood a slow vendor', async (t) => {
  process.env.VISIBILITY_AUDIT_CALL_SLOTS = '2';
  t.after(() => { delete process.env.VISIBILITY_AUDIT_CALL_SLOTS; });
  const s = engines(() => new Promise(() => {}));
  await quiet(() => run(s, { deadlineAt: Date.now() + 250, deps: { calls: s.calls, minCallMs: 10, callMs: 20 } }));
  assert.equal(s.log.length, 2);
});

test('an answer that cannot be saved does not stop the others', async () => {
  const s = engines();
  const [{ answers }] = await quiet(() => run(s, { onAnswer: async () => { throw new Error('db'); } }));
  assert.equal(Object.keys(answers).length, 36);
});
