/**
 * ce10 Major 5 (agency report, 10 Dec 2026): "Audit 'Fix with AI' said 'could
 * not finish' but charged 2 credits" and "Plain chat edit: charged even when
 * the run stopped part-way". Owner rule: never charge for a run that wrote
 * nothing or could not finish (computeSettlement rule 2e).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeSettlement, couldNotFinish, deliveredInFullOf, unfinishedFee, paysUnfinishedFee,
} = require('../src/services/billing/computeSettlement');
const { buildRunEnd, unfinishedFeeLine } = require('../src/services/runEnd');

test('could-not-finish stops: ceilings, failing or refused edits, engine errors', () => {
  for (const s of ['max_turns', 'max_edits', 'max_iterations', 'edits_no_effect', 'edits_refused', 'edits_failed',
    'api_error', 'token_budget', 'output_limit', 'api_error_after_edits', 'repeated_failure_after_edits', 'repeated_tool_failure']) {
    assert.equal(couldNotFinish(s), true, s);
  }
  for (const s of ['', 'done', 'nudges_exhausted', 'stale', 'writing_complete', 'all_steps_done', 'busy',
    'user_stopped', 'cancelled', 'no_answer', 'clarify_timeout', 'plan_timeout', 'scope_not_found', undefined, null]) {
    assert.equal(couldNotFinish(s), false, String(s));
  }
});

test('a typed chat edit that wrote and then hit the turn limit is free', () => {
  const r = computeSettlement({ kind: 'chat', reserved: 2, wrote: true, tokens: 20000, stopReason: 'max_turns' });
  assert.equal(r.credits, 0);
  assert.equal(r.reason, 'unfinished');
});

test('Fix with AI (a freeform agent run) that could not finish is free', () => {
  for (const stop of ['edits_failed', 'edits_refused', 'max_turns', 'api_error_after_edits']) {
    const r = computeSettlement({ kind: 'agent', billingClass: 'inlineAction', reserved: 2, wrote: true, stopReason: stop });
    assert.equal(r.credits, 0, stop);
    assert.match(r.reason, /^unfinished/, stop);
  }
});

test('a run that finished still pays as before', () => {
  assert.equal(computeSettlement({ kind: 'chat', reserved: 2, wrote: true, tokens: 100, stopReason: 'done' }).credits, 1);
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'done' }).credits, 25);
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'nudges_exhausted' }).credits, 25);
});

test('a command that delivered every asked unit keeps its price after a late ceiling', () => {
  const outcome = { kind: 'facts', requested: 2, done: 2, failedEdits: 0 };
  assert.equal(deliveredInFullOf(outcome), true);
  const r = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'max_turns', deliveredInFull: deliveredInFullOf(outcome) });
  assert.equal(r.credits, 25);
  // 1 of 2: it could not finish. A 25-credit command cut by a limit pays the
  // small fee (ce10 B-fee).
  const short = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'max_turns', deliveredInFull: deliveredInFullOf({ kind: 'facts', requested: 2, done: 1 }) });
  assert.equal(short.credits, 2);
  assert.equal(short.reason, 'unfinished_fee');
  assert.equal(deliveredInFullOf(null), null);
  assert.equal(deliveredInFullOf({ kind: 'edits', requested: 0, done: 4 }), null);
  assert.equal(deliveredInFullOf({ kind: 'facts', requested: 2, done: 2, failedEdits: 1 }), null);
});

test('an image run keeps what it bought', () => {
  const r = computeSettlement({ kind: 'agent', billingClass: 'imageGenerate', reserved: 42, wrote: true, images: 1, stopReason: 'max_turns' });
  assert.equal(r.credits, 12);
});

test('the run message of a run that could not finish says it was not charged', () => {
  const end = buildRunEnd({
    commandName: 'facts', outcome: { kind: 'facts', requested: 2, done: 1, failedEdits: 0, reasonCode: 'turn_limit' },
    stopReason: 'max_turns', docWrites: 1, documentChanged: true, charge: { charged: 0 },
  });
  assert.equal(end.state, 'partial');
  assert.match(end.text, /1 of 2 added/);
  assert.match(end.text, /You were not charged\./);
  assert.doesNotMatch(end.text, /charged \d/);
});

// ─── ce10 B-fee (lead decision): the table, one test per row ─────────
const FEE = 2; // one plain chat edit: aiChatMessage at CHAT_RESERVE_TOKENS
const LIMITS = ['max_turns', 'max_edits', 'max_iterations'];
const PROVIDER_ERRORS = ['api_error', 'api_error_after_edits', 'repeated_failure_after_edits', 'repeated_tool_failure', 'internal_error', 'output_limit', 'token_budget'];

test('B-fee: the fee is one plain chat edit, the chat price tier-info publishes', () => {
  const { resolveCredits } = require('../src/config/creditRules');
  const { CHAT_RESERVE_TOKENS } = require('../src/config/creditCosts');
  for (const tier of ['free', 'starter', 'pro', 'agency', undefined]) {
    assert.equal(unfinishedFee(tier), resolveCredits('aiChatMessage', { tier, tokens: CHAT_RESERVE_TOKENS }), String(tier));
  }
  assert.equal(unfinishedFee('pro'), FEE);
});

test('B-fee row 1: a typed chat or agent run stays at 0 on any could-not-finish ending', () => {
  for (const stop of [...LIMITS, 'edits_failed', 'edits_refused', 'edits_no_effect', ...PROVIDER_ERRORS]) {
    const chat = computeSettlement({ kind: 'chat', reserved: 2, wrote: true, tokens: 20000, stopReason: stop });
    assert.equal(chat.credits, 0, `chat ${stop}`);
    // Typed agent run, the audit "Fix with AI" run included (inlineAction).
    const typed = computeSettlement({ kind: 'agent', billingClass: 'inlineAction', reserved: 2, wrote: true, stopReason: stop });
    assert.equal(typed.credits, 0, `typed ${stop}`);
    assert.match(typed.reason, /^unfinished(_errored)?$/, stop);
  }
});

test('B-fee row 1b: a 2-credit command (/grammar) cut by a limit stays at 0', () => {
  for (const stop of LIMITS) {
    assert.equal(computeSettlement({ kind: 'agent', billingClass: 'inlineAction', reserved: 2, wrote: true, stopReason: stop }).credits, 0, stop);
  }
});

test('B-fee row 2: a provider or engine error is 0 for every run kind', () => {
  for (const stop of PROVIDER_ERRORS) {
    for (const [billingClass, reserved] of [['fullDocPass', 25], ['articleGenerate', 100], ['inlineAction', 2]]) {
      const r = computeSettlement({ kind: 'agent', billingClass, reserved, wrote: true, stopReason: stop });
      assert.equal(r.credits, 0, `${billingClass} ${stop}`);
      assert.equal(r.reason, 'unfinished_errored', `${billingClass} ${stop}`);
    }
  }
});

test('B-fee row 3: a 25-credit command that wrote and hit a limit pays the small fee', () => {
  for (const stop of LIMITS) {
    const r = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: stop, tier: 'pro' });
    assert.deepEqual(r, { credits: FEE, reason: 'unfinished_fee', errored: false }, stop);
  }
  // Not delivered in full: the outcome says 3 of 5.
  const short = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'max_iterations', deliveredInFull: deliveredInFullOf({ kind: 'faq', requested: 5, done: 3 }) });
  assert.equal(short.credits, FEE);
});

test('B-fee row 3b: failing or refused edits (not a limit) keep a 25-credit command at 0', () => {
  for (const stop of ['edits_failed', 'edits_refused', 'edits_no_effect']) {
    assert.equal(computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: stop }).credits, 0, stop);
  }
});

test('B-fee row 4: an Auto-write or draft run that wrote and hit a limit pays the small fee', () => {
  for (const stop of LIMITS) {
    const r = computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, wrote: true, stopReason: stop, tier: 'pro' });
    assert.equal(r.credits, FEE, stop);
    assert.equal(r.reason, 'unfinished_fee', stop);
  }
  // Free: the draft is in the fixed bundle and reserves 0, so it stays 0.
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 0, wrote: true, stopReason: 'max_turns', tier: 'free' }).credits, 0);
});

test('B-fee: never more than the run\'s own price', () => {
  const r = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 1, wrote: true, stopReason: 'max_turns' });
  assert.equal(r.credits, 1);
});

test('B-fee row 5: a command delivered in full keeps its full price', () => {
  const r = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'max_turns', deliveredInFull: true });
  assert.equal(r.credits, 25);
  assert.equal(r.reason, 'reserved');
});

test('B-fee row 6: an image run keeps its price', () => {
  const r = computeSettlement({ kind: 'agent', billingClass: 'imageGenerate', reserved: 42, wrote: true, images: 2, stopReason: 'max_turns' });
  assert.equal(r.credits, 22);
  assert.equal(r.reason, 'images');
});

test('B-fee row 7: a run that wrote nothing stays at 0', () => {
  for (const [billingClass, reserved] of [['fullDocPass', 25], ['articleGenerate', 100]]) {
    for (const stop of LIMITS) {
      const r = computeSettlement({ kind: 'agent', billingClass, reserved, wrote: false, stopReason: stop });
      assert.equal(r.credits, 0, `${billingClass} ${stop}`);
      assert.equal(r.reason, 'no_write');
    }
  }
});

test('B-fee row 8: Stop and Stop-and-revert are unchanged', () => {
  // Stop: the tap keeps stopReason "" (the reader is cancelled), full price.
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: '' }).credits, 25);
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, wrote: true, stopReason: 'user_stopped' }).credits, 100);
  // Stop and revert: the small edit fee, as before.
  for (const stop of ['', 'user_stopped', 'cancelled']) {
    const r = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: stop, reverted: true });
    assert.equal(r.credits, 2, stop);
    assert.equal(r.reason, 'reverted');
  }
  assert.equal(paysUnfinishedFee({ kind: 'agent', billingClass: 'fullDocPass', stopReason: 'user_stopped' }), false);
});

test('B-fee: the run message names the fee and the full price', () => {
  const end = buildRunEnd({
    commandName: 'faq', outcome: { kind: 'faq', requested: 5, done: 3, failedEdits: 0, reasonCode: 'turn_limit' },
    stopReason: 'max_iterations', docWrites: 3, documentChanged: true, charge: { charged: 2, full: 25, why: 'unfinished_fee' },
  });
  assert.equal(end.state, 'partial');
  assert.match(end.text, /You were charged a small fee of 2 credits, not 25, because the run could not finish\./);
  assert.doesNotMatch(end.text, /not charged/);
  assert.doesNotMatch(end.text, /—/);
  assert.equal(unfinishedFeeLine(1, 1), 'You were charged a small fee of 1 credit, because the run could not finish.');
});

test('integration: a draft that ends stale (sections still open) pays the small fee, like a turn-limit cut', () => {
  const r = computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, wrote: true, stopReason: 'stale', tier: 'pro' });
  assert.equal(r.credits, FEE);
  assert.equal(r.reason, 'unfinished_fee');
  // A finished draft keeps its price.
  for (const stop of ['writing_complete', 'all_steps_done', 'done']) {
    assert.equal(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, wrote: true, stopReason: stop, tier: 'pro' }).credits, 100, stop);
  }
  // Commands and typed runs that end stale keep their rule.
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'stale', tier: 'pro' }).credits, 25);
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'inlineAction', reserved: 2, wrote: true, stopReason: 'stale', tier: 'pro' }).credits, 2);
  // A stale draft that wrote nothing is free.
  assert.equal(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, wrote: false, stopReason: 'stale', tier: 'pro' }).credits, 0);
});
