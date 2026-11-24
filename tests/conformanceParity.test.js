/**
 * Conformance parity: the Express mirror (src/services/conformance.js) and the
 * engine (writing-engine/internal/engine/conformance.go) must agree on every
 * shared case. The fixture is duplicated at
 * writing-engine/internal/engine/testdata/conformance-parity-cases.json and
 * checked there by TestConformanceParityWithExpressMirror: keep both copies
 * identical.
 *
 * Covers the four QA B64 behaviours: (a) sub-section words roll up into the
 * planned section, (b) Unicode-aware heading keys, (c) level-aware matching,
 * (d) unplanned sections are informational and never block completion.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { computeDrift, blockingDrift, driftKey, countWords } = require('../src/services/conformance');

const FIXTURE = path.join(__dirname, 'fixtures', 'conformance', 'parity-cases.json');
const { cases } = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

const slim = (v) => {
  const o = { type: v.type };
  if (v.sectionId) o.sectionId = v.sectionId;
  if (v.heading) o.heading = v.heading;
  o.severity = v.severity;
  return o;
};

test('parity fixture is non-trivial', () => {
  assert.ok(cases.length >= 15, `fixture has ${cases.length} cases, looks truncated`);
});

test('the engine copy of the fixture is identical (when the engine repo is present)', (t) => {
  const engineCopy = path.join(__dirname, '..', '..', 'writing-engine', 'internal', 'engine', 'testdata', 'conformance-parity-cases.json');
  if (!fs.existsSync(engineCopy)) return t.skip('engine repo not checked out next to the backend');
  assert.equal(fs.readFileSync(engineCopy, 'utf8'), fs.readFileSync(FIXTURE, 'utf8'));
});

for (const c of cases) {
  test(`parity: ${c.name}`, () => {
    const got = computeDrift(c.doc, { sections: c.sections });
    assert.deepEqual(got.violations.map(slim), c.violations);
    assert.deepEqual(got.blocking.map(slim), c.blocking);
    assert.deepEqual(blockingDrift(got.violations).map(slim), c.blocking);
  });
}

test('driftKey matches the engine H2Key', () => {
  assert.equal(driftKey('Gear Guide!'), 'gear-guide');
  assert.equal(driftKey('  GEO   คืออะไร '), 'text:geo คืออะไร');
  assert.notEqual(driftKey('GEO คืออะไร'), driftKey('ทำไม GEO สำคัญ'));
  assert.equal(driftKey('???'), 'text:???');
});

test('countWords is Unicode-aware and unchanged for ASCII', () => {
  assert.equal(countWords("don't stop 42 times"), 5);
  assert.equal(countWords('คำ คำ คำ'), 3);
  assert.equal(countWords('日本語'), 3);
  assert.equal(countWords(''), 0);
});

test('unplanned sections never make the result blocking, and ok keeps its meaning', () => {
  const doc = '## Mine\n\nText.\n\n## Planned\n\n' + Array(40).fill('word').join(' ') + '\n';
  const got = computeDrift(doc, { sections: [{ id: 'p', heading: 'Planned', headingLevel: 2, wordTarget: 40 }] });
  assert.equal(got.ok, true);
  assert.equal(got.violations.length, 1);
  assert.equal(got.violations[0].type, 'unplanned_section');
  assert.deepEqual(got.blocking, []);
});
