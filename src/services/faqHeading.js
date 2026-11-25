'use strict';
/**
 * THE FAQ heading rule: does a heading name an FAQ? QA R5 F8: twin of the
 * writing engine's internal/seo/faq_heading.go (IsFAQHeadingText, read by its
 * scorer and its edit policy) and of the editor's
 * components/editor/scoring/faqHeading.ts. Keep the three identical:
 * tests/faqHeadingTwin.test.js compares them when the engine and the
 * frontend are checked out beside the backend.
 */

// Latin-script FAQ names, matched as words: "FAQ", "FAQs", "F.A.Q.",
// "Frequently asked" / "Frequently-asked" ("FAQPage" is not one: QA R5
// follow-up N3). \b is ASCII here and in the engine's RE2 alike.
const FAQ_HEADING_WORD_RE = /\b(faqs?|f\.a\.q|frequently[ -]asked)\b/;

// The Thai and Korean FAQ titles, matched wherever they appear (Thai writes
// no spaces between words).
const FAQ_HEADING_WORDS = ['คำถามที่พบบ่อย', 'คำถามพบบ่อย', '자주 묻는 질문', '자주묻는질문', '자주 하는 질문'];

// Headings that name an FAQ only at their start ("Common questions",
// "Questions and answers").
const FAQ_HEADING_OPENER = /^(common questions\b|questions? (and|&) answers?\b)/;

/** Whether a heading's text names an FAQ. Any case; heading marks and the
 *  emphasis around the text ("## **Common questions**:") are ignored. Text
 *  only: the title (H1) is never the FAQ section (QA R5 E4); the plan
 *  fitter never sees it, because a planned section named like the title is
 *  dropped before the FAQ is looked for. */
function isFaqHeadingText(heading) {
  const text = String(heading || '').toLowerCase()
    .replace(/^[#\s]+/, '').replace(/[#\s]+$/, '').replace(/^[*_:]+|[*_:]+$/g, '').trim();
  return FAQ_HEADING_WORD_RE.test(text) || FAQ_HEADING_OPENER.test(text) || FAQ_HEADING_WORDS.some((w) => text.includes(w));
}

module.exports = { FAQ_HEADING_WORD_RE, FAQ_HEADING_WORDS, FAQ_HEADING_OPENER, isFaqHeadingText };
