'use strict';

// CE10: stale-outline guard on PATCH /plan (expectSections) and the voice
// rules the fast outline forwards to the engine.

const test = require('node:test');
const assert = require('node:assert/strict');

const planValidator = require('../src/services/planValidator');

const outline = [
  { id: 's1', heading: 'Intro', headingLevel: 2, wordTarget: 150, keyPoints: [{ text: 'x' }] },
  { id: 's2', heading: 'How it works', headingLevel: 2, wordTarget: 400 },
];

test('sameOutline: identical outline matches (extra fields ignored)', () => {
  const expected = outline.map(({ id, heading, headingLevel, wordTarget }) => ({ id, heading, headingLevel, wordTarget }));
  assert.equal(planValidator.sameOutline(expected, outline), true);
});

test('sameOutline: heading whitespace and missing level default to 2', () => {
  const expected = [
    { id: 's1', heading: ' Intro ', wordTarget: 150 },
    { id: 's2', heading: 'How it works', headingLevel: 2, wordTarget: 400 },
  ];
  assert.equal(planValidator.sameOutline(expected, outline), true);
});

test('sameOutline: reorder, rename, resize, level change and length change all differ', () => {
  assert.equal(planValidator.sameOutline([outline[1], outline[0]], outline), false);
  assert.equal(planValidator.sameOutline([{ ...outline[0], heading: 'Start' }, outline[1]], outline), false);
  assert.equal(planValidator.sameOutline([{ ...outline[0], wordTarget: 200 }, outline[1]], outline), false);
  assert.equal(planValidator.sameOutline([{ ...outline[0], headingLevel: 3 }, outline[1]], outline), false);
  assert.equal(planValidator.sameOutline([outline[0]], outline), false);
});

test('sameOutline: junk input never throws', () => {
  assert.equal(planValidator.sameOutline(null, outline), false);
  assert.equal(planValidator.sameOutline([null, 5], outline), false);
  assert.equal(planValidator.sameOutline([], []), true);
  assert.equal(planValidator.sameOutline([], undefined), true);
});

test('generateFastPlan forwards voice rules only when present', async () => {
  const writingEngine = require('../src/services/writingEngine');
  const bodies = [];
  const origFetch = global.fetch;
  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ plan: { sections: [] } }) };
  };
  try {
    await writingEngine.generateFastPlan('s1', { brief: { keyword: 'k' }, rules: { habits: ['question_headings'] } });
    await writingEngine.generateFastPlan('s1', { brief: { keyword: 'k' }, rules: null });
  } finally {
    global.fetch = origFetch;
  }
  assert.deepEqual(bodies[0].rules, { habits: ['question_headings'] });
  assert.equal('rules' in bodies[1], false);
});
