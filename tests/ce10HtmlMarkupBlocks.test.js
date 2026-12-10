/**
 * CE10 Critical 2 (agency report, 10 Dec 2026): a Thai draft printed 76 HTML
 * tags as text. A whole line of HTML block markup in the engine's markdown is
 * read as the block it stands for, so the conformance section word counts see
 * the headings. The engine converts such markup before it stores the document
 * (writing engine internal/mdhtml); this is the backend's safety net.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { markdownToBlocks } = require('../src/services/markdownToBlocks');

test('HTML heading, paragraph and list lines become blocks (Thai)', () => {
  const md = [
    '# ai สร้างข้อสอบ',
    '',
    '<h2>ทำไมต้องใช้ AI</h2>',
    '<p>ครูประหยัดเวลา <strong>หลายชั่วโมง</strong></p>',
    '<ul>',
    '<li>เร็ว</li>',
    '<li>แม่นยำ</li>',
    '</ul>',
    '<h3 class="x">ข้อดี</h3>',
  ].join('\n');
  const blocks = markdownToBlocks(md, { faqBlocks: false });
  assert.deepEqual(blocks.map((b) => b.type), ['h1', 'h2', 'p', 'li', 'li', 'h3']);
  assert.equal(blocks[1].text, 'ทำไมต้องใช้ AI');
  assert.equal(blocks[2].text, 'ครูประหยัดเวลา <strong>หลายชั่วโมง</strong>');
  assert.equal(blocks[5].text, 'ข้อดี');
  for (const b of blocks) assert.ok(!/<\/?(h\d|p|li|ul)\b/.test(b.text), b.text);
});

test('a paragraph line followed by an HTML heading line stays two blocks', () => {
  const blocks = markdownToBlocks('Intro text.\n<h2>Next</h2>\nBody.', { faqBlocks: false });
  assert.deepEqual(blocks.map((b) => b.type), ['p', 'h2', 'p']);
});

test('a tag named in prose stays a paragraph', () => {
  const blocks = markdownToBlocks('Use the <h2> tag for subheadings.', { faqBlocks: false });
  assert.deepEqual(blocks.map((b) => b.type), ['p']);
  assert.equal(blocks[0].text, 'Use the <h2> tag for subheadings.');
});
