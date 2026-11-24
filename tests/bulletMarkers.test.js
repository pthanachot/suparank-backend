'use strict';

/**
 * QA B63/B65: "* item" and "+ item" are bullets in both markdown parsers, and
 * a paragraph that starts with a literal "* " is escaped by both serializers.
 *
 * The CASES table is duplicated in
 * suparank/components/editor/bulletMarkers.test.ts: the two parsers read the
 * same documents and must agree. Edit both.
 */

const test = require('node:test');
const assert = require('node:assert');

const { markdownToBlocks } = require('../src/services/markdownToBlocks');
const { blocksToMarkdown } = require('../src/services/blocksToMarkdown');

const CASES = [
  { md: '* Reduced revision cycles', type: 'li', text: 'Reduced revision cycles' },
  { md: '*   Faster approvals', type: 'li', text: 'Faster approvals' },
  { md: '+ plus bullet', type: 'li', text: 'plus bullet' },
  { md: '- dash bullet', type: 'li', text: 'dash bullet' },
  { md: '  * nested', type: 'li', text: 'nested', indent: 1 },
  { md: '*italic* start', type: 'p', text: '<em>italic</em> start' },
  { md: '**Bold** lead', type: 'p', text: '<strong>Bold</strong> lead' },
  { md: '***', type: 'divider' },
  { md: '* * *', type: 'divider' },
  { md: '---', type: 'divider' },
  { md: '\\* a typed note', type: 'p', text: '* a typed note' },
  { md: '\\+ 1 point', type: 'p', text: '+ 1 point' },
];

for (const c of CASES) {
  test(`parses ${JSON.stringify(c.md)} as ${c.type}`, () => {
    const blocks = markdownToBlocks(`Intro.\n\n${c.md}\n\nOutro.`);
    assert.deepStrictEqual(blocks.map((b) => b.type), ['p', c.type, 'p']);
    if (c.text !== undefined) assert.strictEqual(blocks[1].text, c.text);
    assert.strictEqual(blocks[1].indent || 0, c.indent || 0);
  });
}

test('a typed paragraph starting with "* " stays a paragraph through the engine round trip', () => {
  const typed = [
    { id: 'a', type: 'p', text: '* a typed note' },
    { id: 'b', type: 'p', text: '+ 1 point' },
    { id: 'c', type: 'li', text: 'a real bullet' },
    { id: 'd', type: 'p', text: '<em>italic</em> start' },
  ];
  const md = blocksToMarkdown(typed);
  assert.strictEqual(md, '\\* a typed note\n\n\\+ 1 point\n\n- a real bullet\n\n*italic* start');
  const back = markdownToBlocks(md);
  assert.deepStrictEqual(back.map((b) => [b.type, b.text]), typed.map((b) => [b.type, b.text]));
});

test('the FAQ section detector reads "FAQs" as well as "FAQ" (QA B70)', () => {
  for (const heading of ['FAQ', 'FAQs', 'Frequently Asked Questions', 'Frequently asked question']) {
    const blocks = markdownToBlocks(`## ${heading}\n\n### What is a brief?\n\nA short plan.`);
    assert.deepStrictEqual(blocks.map((b) => b.type), ['faq'], heading);
  }
  const other = markdownToBlocks('## Facts\n\n### What is a brief?\n\nA short plan.');
  assert.deepStrictEqual(other.map((b) => b.type), ['h2', 'h3', 'p']);
});
