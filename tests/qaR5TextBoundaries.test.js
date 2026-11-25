'use strict';

/**
 * QA R5 phase p2: text vs markup at the boundaries (backend half).
 *
 * - The serializer the engine reads (services/blocksToMarkdown) had no
 *   <code> rule, so every AI run stripped inline code from paragraphs it never
 *   touched: the editor compared its own form (with backticks) to what came
 *   back (without) and applied the re-parsed paragraph. A <br> fused two words
 *   the same way.
 * - QA B126: Chrome's bold/italic command writes
 *   <span style="font-weight: normal;"> (or font-style) to "remove" a heading's
 *   or quote's own style; the save sanitizer now unwraps such a span.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { blocksToMarkdown, htmlInlineToMd } = require('../src/services/blocksToMarkdown');
const { sanitizeInlineHtml, sanitizeBlocks } = require('../src/utils/sanitizeBlockHtml');

// The wire contract the frontend test (components/editor/aiMarkdownText.test.ts)
// pins on its side: what the engine is sent for each block. Character
// references stay as stored; the frontend parser keeps them on the way back.
const WIRE = [
  { html: 'Run <code>npm install</code> before you start.', wire: 'Run `npm install` before you start.' },
  { html: 'Map headings to <code>&lt;h2&gt;</code> and &lt;h3&gt; tags, Fish &amp; Chips.', wire: 'Map headings to `&lt;h2&gt;` and &lt;h3&gt; tags, Fish &amp; Chips.' },
  { html: 'First line<br>second line', wire: 'First line second line' },
  // Review round 2 (N1): a writer's own backslash before an angle bracket.
  { html: 'Save it to C:\\&lt;user&gt;\\docs', wire: 'Save it to C:\\&lt;user&gt;\\docs' },
  { html: "Search with grep '\\&lt;the\\&gt;' for whole words.", wire: "Search with grep '\\&lt;the\\&gt;' for whole words." },
];

for (const { html, wire } of WIRE) {
  test(`serializer wire form: ${wire}`, () => {
    assert.equal(blocksToMarkdown([{ id: 'p', type: 'p', text: html }]), wire);
  });
}

test('inline code reaches the engine in every block type that carries text', () => {
  const md = blocksToMarkdown([
    { id: 'h', type: 'h2', text: 'Install <code>npm</code>' },
    { id: 'l', type: 'li', text: 'Run <code>npm ci</code>' },
    { id: 'q', type: 'quote', text: 'Use <code>--save</code>' },
  ]);
  assert.equal(md, '## Install `npm`\n\n- Run `npm ci`\n\n> Use `--save`');
});

test('formatting inside code and links around code serialize like the frontend form', () => {
  assert.equal(htmlInlineToMd('<a href="https://npmjs.com"><code>npm</code></a>'), '[`npm`](https://npmjs.com)');
  assert.equal(htmlInlineToMd('<strong><a href="/x">x</a></strong> and <span class="y">z</span>'), '**[x](/x)** and z');
});

test('B126: a font-weight/font-style:normal-only span is unwrapped, the text kept', () => {
  assert.equal(
    sanitizeInlineHtml('Common content brief <span style="font-weight: normal;">mistakes</span> to avoid'),
    'Common content brief mistakes to avoid',
  );
  assert.equal(sanitizeInlineHtml('A <span style="font-style: normal;">quoted</span> word'), 'A quoted word');
  assert.equal(sanitizeInlineHtml('<span style="font-weight:normal;font-style:normal">x</span>'), 'x');
  assert.equal(sanitizeInlineHtml('<span style="font-weight: normal;"><span style="font-style: normal;">x</span></span>'), 'x');
  // The block is reported as changed, so the cleaned text is what gets stored.
  const { blocks, changed } = sanitizeBlocks([{ id: 'h', type: 'h2', text: 'a <span style="font-weight: normal;">b</span>' }]);
  assert.equal(changed, true);
  assert.equal(blocks[0].text, 'a b');
});

test('B126: any other span is kept as it was', () => {
  for (const kept of [
    '<span style="font-weight: normal; color: red">x</span>',
    '<span style="font-weight: bold;">x</span>',
    '<span style="font-size: 24px;">x</span>',
    '<span class="hl" style="font-weight: normal;">x</span>',
    '<span>x</span>',
  ]) {
    assert.equal(sanitizeInlineHtml(kept), kept, kept);
  }
});

test('B92: escaped tag names from the editor are stored as the text they are', () => {
  // What the frontend now produces for "`<title>`" / "`<textarea>`": nothing to
  // drop, so the rest of the paragraph is no longer deleted on save.
  for (const text of [
    'Put the keyword in the <code>&lt;title&gt;</code> tag and keep it under 60 characters.',
    'Use a <code>&lt;textarea&gt;</code> for long answers in your brief template form.',
    'Map headings to &lt;h2&gt; and &lt;h3&gt; tags.',
  ]) {
    const { blocks, changed } = sanitizeBlocks([{ id: 'p', type: 'p', text }]);
    assert.equal(changed, false, text);
    assert.equal(blocks[0].text, text);
  }
});

// ── Review round 1 ──────────────────────────────────────────────────────────

test('the data export .md shows a code span as its text; the engine form keeps the references', () => {
  const blocks = [{ id: 'p', type: 'p', text: 'Put it in the <code>&lt;title&gt;</code> tag &amp; go' }];
  assert.equal(blocksToMarkdown(blocks, { audience: 'export' }), 'Put it in the `<title>` tag &amp; go');
  assert.equal(blocksToMarkdown(blocks), 'Put it in the `&lt;title&gt;` tag &amp; go');
  // The fence outgrows any backtick run inside; a typed "&amp;" shows as typed.
  assert.equal(blocksToMarkdown([{ id: 'p', type: 'p', text: 'A <code>a`b</code> and <code>`x</code>' }], { audience: 'export' }), 'A ``a`b`` and `` `x ``');
  assert.equal(blocksToMarkdown([{ id: 'p', type: 'p', text: 'Use <code>&amp;amp;</code> here' }], { audience: 'export' }), 'Use `&amp;` here');
  // Placeholder characters in stored text cannot forge a code span.
  assert.equal(blocksToMarkdown([{ id: 'p', type: 'p', text: 'x\u00010\u0002y <code>a</code>' }], { audience: 'export' }), 'x0y `a`');
});

test('the data export asks for the export audience', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../src/services/exportService.js'), 'utf8');
  assert.match(src, /blocksToMarkdown\(blocks, \{ audience: 'export' \}\)/);
});
