'use strict';

/**
 * QA R9 item 8: does an article already have body content?
 *
 * Plan mode (/plan, /fast-plan, Write the draft) is only for a new, empty
 * article. The owner's definition: an article "has content" when its SAVED
 * blocks hold at least one non-empty block other than the H1 (a paragraph,
 * heading, list, table, image or FAQ). The editor's state is never read here.
 *
 * Twin of the editor's articleHasBody (suparank components/editor/utils.ts).
 * Both run the same cases: tests/fixtures/articleBody/cases.json here and
 * components/editor/__fixtures__/article-body-cases.json there, kept equal by
 * tests/qaR9PlanContent.test.js. Edit both rules and both copies together.
 *
 * Rules, per block (the FIRST h1 of the list is skipped):
 *   h1 after the first, h2-h6, p, li, ol, quote: text, tags stripped and
 *     no-break and zero-width spaces dropped, is not blank
 *   img: a src
 *   table: a header or a cell with text
 *   faq: a question or an answer with text
 *   code: code that is not blank
 *   toggle: a summary or content with text
 *   embed: a url
 *   cta: a button text, description or url
 *   toc, divider: never
 *   any other type: its text, as for a paragraph
 * Missing or non-array blocks: no content.
 */

// Same tag strip as services/blocksToMarkdown.js stripHtml.
function textOf(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;|&#x0*a0;/gi, ' ')
    .replace(/[\u00a0\u200b\u200c\u200d\u2060\ufeff]/g, ' ')
    .trim();
}

function anyText(values) {
  return Array.isArray(values) && values.some((v) => textOf(v) !== '');
}

function blockHasContent(block) {
  if (!block || typeof block !== 'object') return false;
  switch (block.type) {
    case 'toc':
    case 'divider':
      return false;
    case 'img':
      return typeof block.src === 'string' && block.src.trim() !== '';
    case 'table': {
      const t = block.tableData;
      if (!t || typeof t !== 'object') return false;
      return anyText(t.headers) || (Array.isArray(t.rows) && t.rows.some((row) => anyText(row)));
    }
    case 'faq':
      return Array.isArray(block.faqItems)
        && block.faqItems.some((it) => !!it && (textOf(it.question) !== '' || textOf(it.answer) !== ''));
    case 'code':
      return !!block.codeData && typeof block.codeData.code === 'string' && block.codeData.code.trim() !== '';
    case 'toggle':
      return !!block.toggleData && (textOf(block.toggleData.summary) !== '' || textOf(block.toggleData.content) !== '');
    case 'embed':
      return !!block.embedData && typeof block.embedData.url === 'string' && block.embedData.url.trim() !== '';
    case 'cta':
      return !!block.ctaData && anyText([block.ctaData.buttonText, block.ctaData.description, block.ctaData.url]);
    default:
      return textOf(block.text) !== '';
  }
}

/**
 * @param {Array<object>|undefined|null} blocks the article's saved blocks
 * @returns {boolean} true when a block other than the first h1 has content
 */
function hasArticleBody(blocks) {
  if (!Array.isArray(blocks)) return false;
  let titleSeen = false;
  for (const block of blocks) {
    if (!titleSeen && block && block.type === 'h1') {
      titleSeen = true;
      continue;
    }
    if (blockHasContent(block)) return true;
  }
  return false;
}

module.exports = { hasArticleBody, blockHasContent };
