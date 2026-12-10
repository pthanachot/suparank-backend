'use strict';

/**
 * CE10 Critical 1: checks warn, they never block. Backend half of the
 * writing-readiness parity suite: checkPlanForWriting (planValidator.js) and
 * CheckPlanForWriting (writing-engine plan_writing.go) read the same cases.
 * The fixture is duplicated at
 * writing-engine/internal/engine/testdata/plan_writing_cases.json.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const planValidator = require('../src/services/planValidator');

const FIXTURE = path.join(__dirname, 'fixtures', 'planCompleteness', 'writing-cases.json');
const { brief, cases } = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

test('writing fixture is non-trivial', () => {
  assert.ok(cases.length >= 6);
  assert.ok(cases.some((c) => c.expected.some((e) => e.endsWith(':block'))));
  assert.ok(cases.some((c) => c.expected.length === 0));
});

for (const c of cases) {
  test(`writing parity: ${c.name}`, () => {
    const r = planValidator.checkPlanForWriting(c.plan, brief);
    const got = [...r.blockers, ...r.warnings].map((x) => `${x.rule}:${x.level || 'block'}`).sort();
    assert.deepStrictEqual(got, [...c.expected].sort());
    assert.strictEqual(r.ok, !c.expected.some((e) => e.endsWith(':block')));
  });
}

test('the report case: an outline 2x the target with the FAQ in the middle can be written', () => {
  const sections = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, heading: i === 4 ? 'FAQ' : `S${i}`, headingLevel: 2, wordTarget: 170 }));
  const r = planValidator.checkPlanForWriting({ sections }, { targetWordCount: 1241, subtopics: Array(12).fill({ label: 'x' }) });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.blockers, []);
  assert.ok(r.warnings.some((w) => w.rule === 'wordBudget' && w.action === 'resize'));
  assert.ok(r.warnings.some((w) => w.rule === 'faq.notLast' && w.action === 'moveFaq'));
});

test('writer-facing copy: no em dashes and no semicolons', () => {
  const sections = [{ id: 'a', heading: 'FAQ', wordTarget: 10 }, { id: 'b', heading: 'faq', wordTarget: 10 }, { id: 'c', heading: '', wordTarget: 0 }];
  const r = planValidator.checkPlanForWriting({ sections, constraints: { maxSections: 1 } }, { targetWordCount: 3000 });
  for (const x of [...r.blockers, ...r.warnings]) {
    assert.ok(!/[—;]/.test(x.message), x.message);
  }
});

test('suggestedSectionCount: about one H2 per 250 words, no fixed minimum', () => {
  assert.strictEqual(planValidator.suggestedSectionCount(0), 0);
  assert.strictEqual(planValidator.suggestedSectionCount(300), 1);
  assert.strictEqual(planValidator.suggestedSectionCount(1241), 4);
  assert.strictEqual(planValidator.suggestedSectionCount(4000), 16);
});

test('one-click fixes: applying a warning\'s ops clears it', () => {
  const { applyPatch } = require('../src/services/jsonPatch');
  const plan = {
    sections: [
      { id: 'a', heading: 'A', wordTarget: 300 },
      { id: 'faq', heading: 'FAQ', wordTarget: 300 },
      { id: 'b', heading: 'B', wordTarget: 600 },
      { id: 'c', heading: 'Conclusion', wordTarget: 300 },
    ],
  };
  const brief = { targetWordCount: 800 };
  let r = planValidator.checkPlanForWriting(plan, brief);
  const resize = r.warnings.find((w) => w.rule === 'wordBudget');
  const move = r.warnings.find((w) => w.rule === 'faq.notLast');
  assert.ok(resize && move);
  assert.ok(planValidator.validateOps(resize.ops).ok);
  assert.ok(planValidator.validateOps(move.ops).ok);
  applyPatch(plan, resize.ops);
  applyPatch(plan, move.ops);
  assert.deepStrictEqual(plan.sections.map((s) => s.id), ['a', 'b', 'faq', 'c']);
  assert.strictEqual(plan.sections.reduce((n, s) => n + s.wordTarget, 0), 800);
  r = planValidator.checkPlanForWriting(plan, brief);
  assert.ok(!r.warnings.some((w) => w.rule === 'wordBudget' || w.rule === 'faq.notLast'), JSON.stringify(r.warnings));
});
