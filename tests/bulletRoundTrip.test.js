'use strict';

/**
 * Reviewer property test (QA B63/B65 follow-up): a block written by the
 * engine-audience serializer and read back by the parser keeps its TYPE and
 * its TEXT. The paragraphs below all start with something a markdown parser
 * could take for a list marker, a divider or a checklist.
 *
 * The BLOCKS table is duplicated in
 * suparank/components/editor/bulletRoundTrip.test.ts. Edit both.
 */

const test = require('node:test');
const assert = require('node:assert');

const { markdownToBlocks } = require('../src/services/markdownToBlocks');
const { blocksToMarkdown } = require('../src/services/blocksToMarkdown');

const BLOCKS = [
  { type: 'p', text: '* note' },
  { type: 'p', text: '<em>bold</em> start' },
  { type: 'p', text: '<strong>bold</strong> start' },
  { type: 'p', text: '+1 for this' },
  { type: 'p', text: '+ 1 for this' },
  { type: 'p', text: '- dash' },
  { type: 'p', text: '* * *' },
  { type: 'p', text: '- - -' },
  { type: 'p', text: '<strong><em>bold-italic</em></strong>' },
  { type: 'p', text: '1. numbered' },
  { type: 'p', text: '\\* literal' },
  { type: 'p', text: '*' },
  { type: 'p', text: '-5 degrees' },
  { type: 'p', text: '*not closed' },
  { type: 'li', text: 'note' },
  { type: 'li', text: '* star in a bullet' },
  { type: 'li', text: '[ ] typed brackets, plain bullet' },
  { type: 'li', text: 'todo', checked: false },
  { type: 'li', text: 'done', checked: true },
  { type: 'ol', text: 'first' },
  { type: 'divider', text: '' },
];

const shape = (b) => [b.type, b.text || '', typeof b.checked === 'boolean' ? b.checked : null];

for (const b of BLOCKS) {
  test(`round trip keeps ${JSON.stringify(shape(b))}`, () => {
    const doc = [{ id: 'a', type: 'p', text: 'Intro.' }, { id: 'b', ...b }, { id: 'c', type: 'p', text: 'Outro.' }];
    const md = blocksToMarkdown(doc);
    const back = markdownToBlocks(md);
    assert.deepStrictEqual(back.map(shape), doc.map(shape), `markdown was ${JSON.stringify(md)}`);
  });
}

test('"***bold-italic***" is a paragraph, never a divider', () => {
  for (const md of ['***bold-italic***', '***bold*** start', '**bold** start', '*italic* start']) {
    const blocks = markdownToBlocks(`Intro.\n\n${md}\n\nOutro.`);
    assert.deepStrictEqual(blocks.map((b) => b.type), ['p', 'p', 'p'], md);
  }
});

test('checklist markdown still parses (B26 not broken by the "* " / "+ " bullets)', () => {
  const blocks = markdownToBlocks('- [ ] todo\n- [x] done\n* [ ] star todo\n- plain');
  assert.deepStrictEqual(blocks.map((b) => [b.type, b.text, typeof b.checked === 'boolean' ? b.checked : null]), [
    ['li', 'todo', false], ['li', 'done', true], ['li', 'star todo', false], ['li', 'plain', null],
  ]);
});
