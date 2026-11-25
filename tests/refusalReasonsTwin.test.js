'use strict';
/**
 * p9 review N4: the live chat (frontend) and the stored thread row (backend)
 * word a command run's ending with hand-kept twin tables. A key or a sentence
 * changed on one side only would make a reload read differently from the live
 * chat. Same monorepo layout as the other mirror tests (locales.test.js,
 * agentBilling CONFORMANCE): the frontend is read from ../../suparank.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  REFUSAL_REASONS, ENGINE_TERM_WORDS, TRUNCATED_STOPS,
  QUESTION_TIMEOUT_STOP, QUESTION_TIMEOUT_KEPT_LINE, QUESTION_TIMEOUT_NOTHING_LINE,
} = require('../src/services/commandRunReply');

const FE = path.join(__dirname, '../../suparank/components/editor/layout');
const read = (file) => fs.readFileSync(path.join(FE, file), 'utf8');
// The frontend is not always checked out beside the backend (CI): say so
// loudly instead of failing, like locales.test.js.
const haveFrontend = fs.existsSync(path.join(FE, 'refusalReason.ts'));
function frontendOrSkip(t) {
  if (haveFrontend) return true;
  console.log(`# SKIP frontend twin tables not found at ${FE}`);
  t.skip('frontend not checked out beside the backend');
  return false;
}

/** The body of `export const NAME … = { … };` in a TS file. */
function block(src, name) {
  const at = src.indexOf(`export const ${name}`);
  assert.ok(at >= 0, `${name} not found`);
  const open = src.indexOf('{', src.indexOf('=', at));
  const close = src.indexOf('\n};', open);
  return src.slice(open + 1, close);
}

test('REFUSAL_REASONS: same rules, same sentences, live and stored', (t) => {
  if (!frontendOrSkip(t)) return;
  const fe = {};
  for (const m of block(read('refusalReason.ts'), 'REFUSAL_REASONS').matchAll(/^\s+([a-z_]+):\s*"((?:[^"\\]|\\.)*)",?\s*$/gm)) {
    fe[m[1]] = m[2];
  }
  assert.deepStrictEqual(Object.keys(fe).sort(), Object.keys(REFUSAL_REASONS).sort(), 'rule keys differ');
  for (const [rule, sentence] of Object.entries(REFUSAL_REASONS)) assert.strictEqual(fe[rule], sentence, `${rule} is worded differently`);
});

test('ENGINE_TERM_WORDS: same engine names, same plain words, live and stored', (t) => {
  if (!frontendOrSkip(t)) return;
  const fe = {};
  for (const m of block(read('commentaryPolicy.ts'), 'ENGINE_TERM_WORDS').matchAll(/^\s+(\w+):\s*\["([^"]+)",\s*(true|false)\],?\s*$/gm)) {
    fe[m[1]] = [m[2], m[3] === 'true'];
  }
  assert.deepStrictEqual(Object.keys(fe).sort(), Object.keys(ENGINE_TERM_WORDS).sort(), 'engine names differ');
  for (const [name, words] of Object.entries(ENGINE_TERM_WORDS)) assert.deepStrictEqual(fe[name], words, `${name} reads differently`);
});

test('the unanswered-question ending (phase p4 clarify_timeout) and the cut-short stops match', (t) => {
  if (!frontendOrSkip(t)) return;
  const chat = read('EditorChatBar.tsx');
  const constant = (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(chat);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  assert.strictEqual(constant('QUESTION_TIMEOUT_STOP'), QUESTION_TIMEOUT_STOP);
  assert.strictEqual(constant('QUESTION_TIMEOUT_KEPT_LINE'), QUESTION_TIMEOUT_KEPT_LINE);
  assert.strictEqual(constant('QUESTION_TIMEOUT_NOTHING_LINE'), QUESTION_TIMEOUT_NOTHING_LINE);
  const codes = [...read('truncation.ts').matchAll(/^\s+"([a-z_]+)",/gm)].map((m) => m[1]).sort();
  assert.deepStrictEqual(codes, [...TRUNCATED_STOPS].sort(), 'TRUNCATION_CODES and TRUNCATED_STOPS differ');
});
