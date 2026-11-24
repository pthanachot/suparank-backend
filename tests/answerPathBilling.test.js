'use strict';

// QA B75 review: the engine now attaches the article to every answer-only chat
// question, which raises input tokens. Owner rule: a question must never cost
// more than the label, and a run that produced no answer costs 0.
//
// Label = tier-info creditCosts.aiChatMessage = what the chat route reserves
// (CHAT_RESERVE_TOKENS tier = 2). Settlement is clamped to the reservation.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeSettlement } = require('../src/services/billing/computeSettlement');
const { resolveCredits } = require('../src/config/creditRules');
const { CHAT_RESERVE_TOKENS } = require('../src/config/creditCosts');

const LABEL = resolveCredits('aiChatMessage', { tier: 'pro', tokens: CHAT_RESERVE_TOKENS });

test('the chat label is 2 and equals the reservation', () => {
  assert.equal(LABEL, 2);
});

test('a chat question (nothing written) costs 0 however many tokens the attached article adds', () => {
  for (const tokens of [500, 8000, 8001, 30000, 200000]) {
    const r = computeSettlement({ kind: 'chat', reserved: LABEL, stopReason: 'done', wrote: false, tokens, tier: 'pro' });
    assert.equal(r.credits, 0, `${tokens} tokens`);
    assert.equal(r.reason, 'no_write');
  }
});

test('a no_answer run costs 0 and is not reported as an engine error', () => {
  for (const kind of ['chat', 'agent']) {
    const r = computeSettlement({ kind, billingClass: 'inlineAction', reserved: 2, stopReason: 'no_answer', wrote: false, tokens: 30000, tier: 'pro' });
    assert.deepEqual(r, { credits: 0, reason: 'no_write', errored: false });
  }
});

test('a chat turn that did edit never settles above the label, at any token count', () => {
  for (const tokens of [0, 7999, 8000, 8001, 30000, 1e9]) {
    const r = computeSettlement({ kind: 'chat', reserved: LABEL, stopReason: 'done', wrote: true, tokens, tier: 'pro' });
    assert.ok(r.credits <= LABEL, `${tokens} tokens settled ${r.credits}`);
    assert.equal(r.credits, tokens > 8000 ? 2 : 1);
  }
});
