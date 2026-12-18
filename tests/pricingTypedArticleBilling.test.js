'use strict';

// Pricing launch A5: a typed message that asks for the whole article is an
// article run (count-gated like Auto-write), read by the writing engine's own
// classifier. Partial edits keep their price.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { classifyAgentRun, typedRunNeedsKind, TYPED_ARTICLE_KINDS } = require('../src/config/agentBilling');
const writingEngine = require('../src/services/writingEngine');
const { makeUsageTap } = require('../src/controllers/aiController');

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  delete process.env.TYPED_ARTICLE_BILLING;
});

const typed = { mode: 'freeform', goal: 'Rewrite the whole article in a friendlier tone.' };

test('classifyAgentRun: whole and rewrite requests are articles; partial edits are not', () => {
  assert.equal(classifyAgentRun(typed, null, { requestKind: 'whole' }), 'articleGenerate');
  assert.equal(classifyAgentRun(typed, null, { requestKind: 'rewrite' }), 'articleGenerate');
  for (const k of ['narrow', 'chat_only', 'continue', 'other', null, undefined, 'WHOLE']) {
    assert.equal(classifyAgentRun(typed, null, { requestKind: k }), 'inlineAction', String(k));
  }
  assert.equal(classifyAgentRun(typed, null), 'inlineAction', 'no kind: the old price');
});

test('classifyAgentRun: a client-sent kind is never read', () => {
  assert.equal(classifyAgentRun({ ...typed, requestKind: 'whole', request: 'whole', kind: 'whole' }, null), 'inlineAction');
});

test('classifyAgentRun: commands keep their own price whatever the kind', () => {
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'grammar' }, null, { requestKind: 'whole' }), 'inlineAction');
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'faq' }, null, { requestKind: 'whole' }), 'fullDocPass');
});

test('typedRunNeedsKind: typed freeform messages only, with a kill switch', () => {
  const gate = { mode: 'freeform' };
  assert.equal(typedRunNeedsKind(typed, gate, false), true);
  assert.equal(typedRunNeedsKind({ ...typed, intent: 'auto-write' }, gate, false), false, 'Auto-write is already an article');
  assert.equal(typedRunNeedsKind(typed, gate, true), false, 'a plan draft is already an article');
  assert.equal(typedRunNeedsKind(typed, { mode: 'sequential' }, false), false, 'commands');
  assert.equal(typedRunNeedsKind({ mode: 'freeform', goal: '  ' }, gate, false), false);
  process.env.TYPED_ARTICLE_BILLING = 'off';
  assert.equal(typedRunNeedsKind(typed, gate, false), false);
  assert.deepEqual([...TYPED_ARTICLE_KINDS].sort(), ['rewrite', 'whole']);
});

test('writingEngine.requestKind: posts the goal and article size, reads the kind', async () => {
  let sent = null;
  let url = '';
  global.fetch = async (u, opts) => {
    url = String(u);
    sent = JSON.parse(opts.body);
    return { ok: true, status: 200, json: async () => ({ kind: 'rewrite' }) };
  };
  assert.equal(await writingEngine.requestKind({ goal: 'Rewrite it all', articleWords: 812.4 }), 'rewrite');
  assert.match(url, /\/api\/request-kind$/);
  assert.deepEqual(sent, { goal: 'Rewrite it all', article_words: 812, previous_kind: '' });

  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ kind: 'everything' }) });
  assert.equal(await writingEngine.requestKind({ goal: 'x' }), 'other', 'unknown answers are other');

  global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  await assert.rejects(() => writingEngine.requestKind({ goal: 'x' }), /request-kind failed \(404\)/, 'an older engine throws; the run keeps its edit price');
});

test('usage tap: reads completion.request for the post-run backstop', () => {
  const tap = makeUsageTap();
  assert.equal(tap.requestKind(), null);
  tap.addChunk(Buffer.from('data: {"type":"complete","fullText":"done","completion":{"stopReason":"done","request":"whole"}}\n\n'));
  assert.equal(tap.requestKind(), 'whole');
  const old = makeUsageTap();
  old.addChunk(Buffer.from('data: {"type":"complete","fullText":"done","completion":{"stopReason":"done"}}\n\n'));
  assert.equal(old.requestKind(), null, 'an older engine reports nothing');
});

test('aiController: the backstop counts only, never past the limit, and only typed edits', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/controllers/aiController'), 'utf8');
  const i = src.indexOf('Pricing launch A5 backstop');
  assert.ok(i > 0);
  const block = src.slice(i, i + 1400);
  assert.match(block, /billingAction === 'inlineAction'/);
  assert.match(block, /TYPED_ARTICLE_KINDS\.has\(usageTap\.requestKind\(\)\)/);
  assert.match(block, /if \(!lateGate\.blocked\)/);
  assert.doesNotMatch(block, /preDeduct|chargeAction|settle\(/, 'no credit is taken after the run');
});
