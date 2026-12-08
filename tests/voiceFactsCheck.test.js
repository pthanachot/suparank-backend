'use strict';

// Brand Voice round 4 (M5 test box, M8 avatar test): the client's facts a
// voice rewrite must keep (src/services/voiceFactsCheck.js).

const test = require('node:test');
const assert = require('node:assert');
const { factsOf, missingFacts, factsRepairLine } = require('../src/services/voiceFactsCheck');

const CLIENT = 'Nimbus CRM keeps every lead in one place. It costs less than most competitors, and the 14-day free trial needs no card.';

test('the report: the comparison and the free trial dropped are both found', () => {
  const out = "Heads-up, folks: Nimbus keeps every lead in one place, and we think you'll love it.";
  assert.deepStrictEqual(missingFacts(CLIENT, out), ['less than most competitors', 'free', '14']);
});

test('a rewrite that keeps the facts in other words passes', () => {
  const out = 'Nimbus CRM puts every lead in one place. It is cheaper than most competitors, and the 14-day trial is free with no card.';
  assert.deepStrictEqual(missingFacts(CLIENT, out), []);
  const out2 = 'One place for every lead. Nimbus costs less than its competitors. Try it free for 14 days.';
  assert.deepStrictEqual(missingFacts(CLIENT, out2), []);
});

test('a comparison needs both a comparison word and its object', () => {
  assert.deepStrictEqual(missingFacts('It costs less than most competitors.', 'It is better value than most tools.'), ['less than most competitors']);
  assert.deepStrictEqual(missingFacts('It costs less than most competitors.', 'Competitors charge a lot.'), ['less than most competitors']);
});

test('numbers keep their digits; text without facts asks nothing', () => {
  assert.deepStrictEqual(missingFacts('Plans start at $29 and cut churn by 30%.', 'Plans start at $29 and cut churn by about a third.'), ['30']);
  assert.deepStrictEqual(factsOf('Write an intro about CRM tools for small teams.'), []);
  assert.deepStrictEqual(missingFacts(CLIENT, ''), []);
});

test('the repair line names the facts with no em dash', () => {
  const line = factsRepairLine(['less than most competitors', 'free']);
  assert.match(line, /"less than most competitors", "free"/);
  assert.ok(!line.includes('—'));
  assert.strictEqual(factsRepairLine([]), '');
});

test('round 4 trace: a comparison followed by "and" (no comma) is still about its object', () => {
  const input = 'It costs less than most competitors and comes with a free trial.';
  assert.deepStrictEqual(factsOf(input).map((f) => f.text), ['less than most competitors', 'free']);
  assert.deepStrictEqual(missingFacts(input, 'Grab a free trial, more fun for everyone.'), ['less than most competitors']);
  assert.deepStrictEqual(missingFacts(input, 'It is cheaper than most competitors, and the trial is free.'), []);
});

test('round 4 trace: a length to write is not a fact; client counts are', () => {
  assert.deepStrictEqual(factsOf('A 100-word intro: our guide has 5 steps and a 14-day trial.').map((f) => f.text), ['5', '14']);
});

test('round 4 verify: client text that opens with a verb is still checked (the caller decides what is a request)', () => {
  const input = 'Make every deal count. Nimbus costs less than most competitors, and the 14-day trial is free.';
  assert.deepStrictEqual(factsOf(input).map((f) => f.text), ['less than most competitors', 'free', '14']);
  assert.deepStrictEqual(missingFacts(input, 'Make every deal count with Nimbus, folks.'), ['less than most competitors', 'free', '14']);
});

test('round 4 verify (N8): plural stems, "feel free", and decimal numbers', () => {
  assert.deepStrictEqual(missingFacts('It is cheaper than rival services.', 'It costs less than any rival service.'), []);
  assert.deepStrictEqual(factsOf('Feel free to call our team.'), []);
  assert.deepStrictEqual(factsOf('Feel free to start: the plan is free.').map((f) => f.text), ['free']);
  assert.deepStrictEqual(missingFacts('Setup takes 1.5 hours.', 'Setup takes 15 hours.'), ['1.5']);
  assert.deepStrictEqual(missingFacts('Over 1,000 teams use it.', 'Over 1000 teams use it.'), []);
});
