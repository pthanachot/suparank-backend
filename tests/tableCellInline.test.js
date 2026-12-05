'use strict';

/**
 * QA R10 C3: AI tables published raw markdown. The data export's HTML renders
 * a table cell's markdown subset (bold, italic, code, checked links) with the
 * same rules as the editor's HTML export.
 *
 * The fixture is duplicated at
 * suparank/components/editor/__fixtures__/table-cell-inline.json (separate
 * repos): edit BOTH copies or the parity silently stops being checked.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { cellInlineHtml, cellPlainText, cellLinks } = require('../src/services/tableCellInline');
const { renderBlocksHtml } = require('../src/services/exportService');
const { blocksToMarkdown } = require('../src/services/blocksToMarkdown');

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/tableCellInline/table-cell-inline.json'), 'utf8'),
);

test('fixture is non-trivial', () => {
  assert.ok(Array.isArray(fixture.cases) && fixture.cases.length >= 25);
});

for (const c of fixture.cases) {
  test(`renders ${JSON.stringify(c.in)} like the editor`, () => {
    assert.strictEqual(cellInlineHtml(c.in), c.html);
    assert.strictEqual(cellPlainText(c.in), c.plain);
    assert.deepStrictEqual(cellLinks(c.in), c.links);
  });
}

const hubspot = '**[HubSpot CRM](https://www.hubspot.com/)**';
const table = (headers, rows) => ({ id: 't', type: 'table', text: '', tableData: { headers, rows } });

test('the export HTML renders a bold link cell instead of raw stars', () => {
  const html = renderBlocksHtml([table(['Tool', 'Plan'], [[hubspot, '*Free* plan']])]);
  assert.ok(html.includes('<td><strong><a href="https://www.hubspot.com/" target="_blank" rel="noopener noreferrer">HubSpot CRM</a></strong></td>'), html);
  assert.ok(html.includes('<td><em>Free</em> plan</td>'), html);
  assert.ok(!html.includes('**'));
});

test('the export HTML never emits live markup from a cell', () => {
  const html = renderBlocksHtml([table(['<script>alert(1)</script>'], [
    ['[x](javascript:alert(1))', '<img src=x onerror=alert(1)>', '**[y](&#106;avascript:alert(1))**'],
  ])]);
  assert.ok(!/<script|<img|javascript:/i.test(html), html);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('<td>x</td>'));
  assert.ok(html.includes('<td><strong>y</strong></td>'));
});

test('the engine markdown still writes the raw cell (byte-identical)', () => {
  const md = blocksToMarkdown([table(['Tool'], [[hubspot]])]);
  assert.ok(md.includes(`| ${hubspot} |`), md);
});
