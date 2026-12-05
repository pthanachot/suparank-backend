'use strict';

// QA R11 M2: the engine lists a client fact or price the brief does not give
// (and other brief asks not met) as a "brief_check" review item. The relay
// drops unknown kinds, so without this the agency never saw "Check with
// Nimbus CRM" in the stored list.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeReviewList, REVIEW_KINDS } = require('../src/services/reviewList');

test('brief_check items survive the relay sanitizer', () => {
  assert.ok(REVIEW_KINDS.has('brief_check'));
  const out = sanitizeReviewList({
    total: 2,
    items: [
      { id: 'aaaaaaaaaaaa', kind: 'brief_check', severity: 'high', text: 'Check with Nimbus CRM', heading: 'Comparison', message: 'The draft said "Free plan: Yes" about Nimbus CRM.' },
      { id: 'bbbbbbbbbbbb', kind: 'made_up_kind', severity: 'high', text: 'x', heading: '', message: 'm' },
    ],
  });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].kind, 'brief_check');
  assert.equal(out.items[0].text, 'Check with Nimbus CRM');
});
