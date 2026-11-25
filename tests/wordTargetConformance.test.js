/**
 * QA B101 + R5 review (S3): one rule for the writer's word target, a whole
 * number from 300 to 10,000, on both sides and at every reader.
 *
 * - The rule itself (config/wordTarget.js).
 * - The frontend wizard and editor use the same bounds
 *   (suparank components/wizard/wordTarget.ts). Skips, loudly, when the
 *   frontend checkout is not next to the backend, like the other
 *   conformance tests.
 * - A value stored before the 400 (1, 50, 999999) reads as no target: it no
 *   longer sizes the plan, fails every plan's word-budget check, steers the
 *   AI brief or raises the topic-term ceiling, and the AI's context files say
 *   "not set". The validation repro was "Sum of section word targets (1799)
 *   is more than 10% off brief target (999999)".
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const rule = require('../src/config/wordTarget');
const { buildSkeleton, buildValidatorBrief } = require('../src/services/planSkeleton');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');
const { servedBenchmark } = require('../src/services/termPhraseGate');
const planValidator = require('../src/services/planValidator');
const generators = require('../src/services/contextFs/generators');

const FE = path.resolve(__dirname, '../../suparank');
const FE_RULE = path.join(FE, 'components/wizard/wordTarget.ts');
const FE_EDITOR = path.join(FE, 'components/editor/SupaEditor.tsx');
const skip = fs.existsSync(FE_RULE) ? false : 'frontend checkout not found next to the backend';

const STORED_BAD = [1, 50, 299, 10001, 999999];

test('the rule: a whole number from 300 to 10,000; anything else is no target', () => {
  assert.equal(rule.MIN_TARGET_WORDS, 300);
  assert.equal(rule.MAX_TARGET_WORDS, 10000);
  for (const v of [300, 301, 1500, 9999, 10000]) {
    assert.equal(rule.isValidTargetWordCount(v), true, String(v));
    assert.equal(rule.effectiveTargetWords(v), v, String(v));
  }
  for (const v of [0, -500, 1500.5, '1500', NaN, Infinity, null, undefined, {}, ...STORED_BAD]) {
    assert.equal(rule.isValidTargetWordCount(v), false, String(v));
    assert.equal(rule.effectiveTargetWords(v), 0, String(v));
  }
});

test('the frontend wizard and editor use the same bounds and the same read rule', { skip }, () => {
  const src = fs.readFileSync(FE_RULE, 'utf8');
  const num = (name) => {
    const m = src.match(new RegExp(`export const ${name} = ([0-9_]+);`));
    return m ? Number(m[1].replace(/_/g, '')) : null;
  };
  assert.equal(num('MIN_TARGET_WORDS'), rule.MIN_TARGET_WORDS);
  assert.equal(num('MAX_TARGET_WORDS'), rule.MAX_TARGET_WORDS);
  assert.match(src, /export function effectiveTargetWords\(/);
  // The editor's "Your target" tile reads the stored value through it.
  assert.match(fs.readFileSync(FE_EDITOR, 'utf8'), /effectiveTargetWords\(content\.targetWordCount\)/);
});

test('the create and update validator uses the shared rule (no second copy)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/controllers/contentController.js'), 'utf8');
  assert.match(src, /require\('\.\.\/config\/wordTarget'\)/);
  assert.doesNotMatch(src, /const (MIN|MAX)_TARGET_WORDS\b/);
});

test('every reader goes through effectiveTargetWords (no raw content.targetWordCount fallbacks)', () => {
  for (const rel of [
    'services/planSkeleton.js',
    'services/benchmarkToContentBrief.js',
    'services/termPhraseGate.js',
    'services/contextFs/generators.js',
  ]) {
    const src = fs.readFileSync(path.resolve(__dirname, '../src', rel), 'utf8');
    const raw = src.split('\n').filter((l) => /content\.targetWordCount/.test(l) && !/effectiveTargetWords\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    assert.deepEqual(raw, [], `${rel} reads content.targetWordCount without the rule`);
  }
});

test('a stored bad target no longer sizes the plan or fails its word-budget check', () => {
  const sections = [
    { id: 'a', heading: 'Why grind size matters', wordTarget: 600 },
    { id: 'b', heading: 'How to dial it in', wordTarget: 600 },
    { id: 'c', heading: 'Common mistakes', wordTarget: 599 },
  ];
  for (const v of STORED_BAD) {
    const content = { _id: 'c1', workspaceId: 'w1', contentNumber: 1, targetWordCount: v, benchmark: {} };
    assert.equal(buildSkeleton({ content, version: 1 }).wordBudget, 0, `wordBudget for ${v}`);
    const brief = buildValidatorBrief(content);
    assert.equal(brief.targetWordCount, 0, `validator brief for ${v}`);
    const check = planValidator.validateCompleteness({ sections }, brief);
    assert.equal(check.failures.some((f) => f.rule === 'wordBudget'), false, `no word-budget failure for ${v}`);
  }
  // A valid target still sizes the plan and still checks the budget.
  const valid = { _id: 'c1', workspaceId: 'w1', contentNumber: 1, targetWordCount: 3000, benchmark: {} };
  assert.equal(buildSkeleton({ content: valid, version: 1 }).wordBudget, 3000);
  const check = planValidator.validateCompleteness({ sections }, buildValidatorBrief(valid));
  assert.equal(check.failures.some((f) => f.rule === 'wordBudget'), true, '1799 is more than 10% off 3000');
});

test('a stored bad target no longer steers the AI brief, the topic-term ceiling or the context files', () => {
  const benchmark = {
    avgWordCount: 1800,
    topNlpTerms: [{ term: 'coffee grinder', usageRange: { min: 1, max: 2 } }],
  };
  const base = { targetKeywords: ['coffee grinder'], benchmark };
  const noTarget = servedBenchmark({ ...base }).topNlpTerms[0].usageRange.max;
  for (const v of STORED_BAD) {
    assert.equal(benchmarkToContentBrief({ ...base, targetWordCount: v }).targetWordCount, 1800, `AI brief for ${v}`);
    assert.equal(servedBenchmark({ ...base, targetWordCount: v }).topNlpTerms[0].usageRange.max, noTarget, `ceiling for ${v}`);
    const meta = JSON.stringify(generators.genDraftMeta({ content: { title: 'T', targetWordCount: v } }));
    assert.match(meta, /Target word count\*\*: not set/, `draft meta for ${v}`);
    const index = JSON.stringify(generators.genIndex({ content: { title: 'T', targetWordCount: v } }));
    assert.match(index, /Target word count: not set/, `index for ${v}`);
  }
  assert.equal(benchmarkToContentBrief({ ...base, targetWordCount: 2500 }).targetWordCount, 2500, 'a valid target still wins');
  assert.match(JSON.stringify(generators.genDraftMeta({ content: { title: 'T', targetWordCount: 2500 } })), /Target word count\*\*: 2500/);
});
