'use strict';
/**
 * THE FAQ heading rule: does a heading name an FAQ? QA R5 F8: twin of the
 * writing engine's internal/seo/faq_heading.go (IsFAQHeadingText, read by its
 * scorer and its edit policy) and of the editor's
 * components/editor/scoring/faqHeading.ts. Keep the three identical:
 * tests/faqHeadingTwin.test.js compares them when the engine and the
 * frontend are checked out beside the backend.
 */

// The words that make a heading an FAQ heading wherever they appear in it:
// English plus the Thai and Korean FAQ titles.
const FAQ_HEADING_WORDS = ['faq', 'f.a.q', 'frequently asked', 'frequently-asked', 'คำถามที่พบบ่อย', 'คำถามพบบ่อย', '자주 묻는 질문', '자주묻는질문', '자주 하는 질문'];

// Headings that name an FAQ only at their start ("Common questions",
// "Questions and answers").
const FAQ_HEADING_OPENER = /^(common questions\b|questions? (and|&) answers?\b)/;

/** Whether a heading's text names an FAQ. Any case; heading marks and the
 *  emphasis around the text ("## **Common questions**:") are ignored. */
function isFaqHeadingText(heading) {
  const text = String(heading || '').toLowerCase()
    .replace(/^[#\s]+/, '').replace(/[#\s]+$/, '').replace(/^[*_:]+|[*_:]+$/g, '').trim();
  return FAQ_HEADING_WORDS.some((w) => text.includes(w)) || FAQ_HEADING_OPENER.test(text);
}

module.exports = { FAQ_HEADING_WORDS, FAQ_HEADING_OPENER, isFaqHeadingText };
