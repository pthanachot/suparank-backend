'use strict';
// CE10 review (independent reviewer of lane L1): the move op, the writing
// check and its one-click fixes, pinned at their edges.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const planValidator = require('../src/services/planValidator');
const { applyPatch } = require('../src/services/jsonPatch');
const Plan = require('../src/models/Plan');

const sec = (heading, wordTarget = 200, extra = {}) => ({ id: heading.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 's', heading, headingLevel: 2, keyPoints: [], wordTarget, ...extra });
const plan = (sections, extra = {}) => ({ status: 'draft', sections, evidenceMap: {}, ...extra });

describe('CE10 review: move op security and RFC 6902 semantics', () => {
  it('refuses a move out of /sections, to a protected field, through a prototype key or across lists', () => {
    const bad = [
      { op: 'move', from: '/status', path: '/sections/0' },
      { op: 'move', from: '/sections/0', path: '/status' },
      { op: 'move', from: '/sections/0', path: '/approvedAt' },
      { op: 'move', from: '/sections/0', path: '/constraints' },
      { op: 'move', from: '/sections/__proto__', path: '/sections/0' },
      { op: 'move', from: '/sections/0', path: '/sections/0/keyPoints/0' },
      { op: 'move', from: '/sections/0/keyPoints/0', path: '/sections/1/keyPoints/0' },
      { op: 'move', from: '/sections/0', path: '/sections/1/heading' },
      { op: 'move', path: '/sections/1' },
      { op: 'move', from: '/sections/0', path: '/sections/1x' },
      { op: 'move', from: '/sections/0', path: '/sections/1\n' },
    ];
    for (const op of bad) assert.equal(planValidator.validateOps([op]).ok, false, JSON.stringify(op));
  });

  it('moves like RFC 6902: the target index is read after the removal', () => {
    const p = plan([sec('A'), sec('B'), sec('C')]);
    applyPatch(p, [{ op: 'move', from: '/sections/0', path: '/sections/2' }]);
    assert.deepEqual(p.sections.map((s) => s.heading), ['B', 'C', 'A']);
    applyPatch(p, [{ op: 'move', from: '/sections/2', path: '/sections/0' }]);
    assert.deepEqual(p.sections.map((s) => s.heading), ['A', 'B', 'C']);
    applyPatch(p, [{ op: 'move', from: '/sections/1', path: '/sections/1' }]);
    assert.deepEqual(p.sections.map((s) => s.heading), ['A', 'B', 'C']);
  });

  it('an out-of-range move changes nothing and throws', () => {
    const p = plan([sec('A'), sec('B'), sec('C')]);
    for (const op of [
      { op: 'move', from: '/sections/3', path: '/sections/0' },
      { op: 'move', from: '/sections/0', path: '/sections/3' },
      { op: 'move', from: '/sections/-', path: '/sections/0' },
      { op: 'move', from: '/sections/-1', path: '/sections/0' },
    ]) {
      assert.throws(() => applyPatch(p, [op]), undefined, JSON.stringify(op));
      assert.deepEqual(p.sections.map((s) => s.heading), ['A', 'B', 'C'], JSON.stringify(op));
    }
  });
});

describe('CE10 review: normalizeSections', () => {
  it('keeps key points sent as plain strings (the model often sends them so)', () => {
    const [s] = planValidator.normalizeSections([{ heading: 'How to pick one', wordTarget: 200, keyPoints: ['Price', ' ', { text: 'Speed' }] }]);
    assert.deepEqual(s.keyPoints.map((k) => k.text), ['Price', 'Speed']);
    assert.ok(s.keyPoints.every((k) => Array.isArray(k.evidence)));
    const doc = new Plan({ contentId: '64b000000000000000000001', workspaceId: '64b000000000000000000002', version: 1, sections: [s] });
    const err = doc.validateSync();
    const sectionErrors = Object.keys((err && err.errors) || {}).filter((p) => p.startsWith('sections'));
    assert.deepEqual(sectionErrors, []);
  });

  it('gives Thai headings unique ids that the model accepts and never renames a valid id', () => {
    const out = planValidator.normalizeSections([
      { id: 'section-2', heading: 'ก', headingLevel: 2 },
      { heading: 'ข' },
      { heading: 'ค' },
    ]);
    assert.equal(out[0].id, 'section-2');
    const ids = out.map((s) => s.id);
    assert.equal(new Set(ids).size, 3, ids.join(','));
    assert.ok(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id)));
  });
});

describe('CE10 review: checkPlanForWriting one-click fixes at the edges', () => {
  const brief = (n) => ({ targetWordCount: n });
  const apply = (p, w) => { applyPatch(p, w.ops); return p; };

  for (const [target, count] of [[300, 12], [300, 9], [1241, 1], [10000, 3], [10000, 40], [1241, 12]]) {
    it(`resize clears its warning: ${count} sections, ${target} words`, () => {
      const p = plan(Array.from({ length: count }, (_, i) => sec(`S${i}`, i === 0 ? 900 : 130)));
      const w = planValidator.checkPlanForWriting(p, brief(target)).warnings.find((x) => x.rule === 'wordBudget');
      assert.ok(w, 'expected a wordBudget warning');
      apply(p, w);
      const again = planValidator.checkPlanForWriting(p, brief(target)).warnings.find((x) => x.rule === 'wordBudget');
      assert.equal(again, undefined, `sum ${p.sections.reduce((n, s) => n + s.wordTarget, 0)}`);
      assert.ok(p.sections.every((s) => s.wordTarget > 0));
    });
  }

  it('the FAQ fix clears its warning in English and Thai, before a closing section', () => {
    const cases = [
      [sec('Intro'), sec('FAQ'), sec('Body'), sec('Conclusion')],
      [sec('คำถามที่พบบ่อย'), sec('ข้อดี'), sec('บทสรุป')],
      [sec('Frequently asked questions'), sec('A'), sec('B')],
      [sec('A'), sec('Common questions'), sec('Summary'), sec('Next steps')],
    ];
    for (const sections of cases) {
      const p = plan(sections);
      const w = planValidator.checkPlanForWriting(p, {}).warnings.find((x) => x.rule === 'faq.notLast');
      assert.ok(w, sections.map((s) => s.heading).join('|'));
      apply(p, w);
      const again = planValidator.checkPlanForWriting(p, {}).warnings.find((x) => x.rule === 'faq.notLast');
      assert.equal(again, undefined, p.sections.map((s) => s.heading).join('|'));
    }
  });

  it('a 0-word target or no target gives no word warning, and never blocks', () => {
    for (const b of [{}, brief(0), brief(-5), null]) {
      const r = planValidator.checkPlanForWriting(plan([sec('A', 0)]), b);
      assert.equal(r.ok, true);
      assert.equal(r.warnings.find((x) => x.rule === 'wordBudget'), undefined);
    }
  });
});
