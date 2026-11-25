'use strict';
/**
 * QA R5 F8 (integration review): five FAQ-heading rules with different
 * members. The backend's (src/services/faqHeading.js) is a twin of the
 * writing engine's internal/seo/faq_heading.go and of the editor's
 * components/editor/scoring/faqHeading.ts; this test compares the three
 * lists when the engine and the frontend are checked out beside the backend
 * (same monorepo layout as refusalReasonsTwin.test.js), and pins the plan
 * fitter that reads it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { FAQ_HEADING_WORD_RE, FAQ_HEADING_WORDS, FAQ_HEADING_OPENER, isFaqHeadingText } = require('../src/services/faqHeading');
const planController = require('../src/controllers/planController');

const ENGINE = path.join(__dirname, '../../writing-engine/internal/seo/faq_heading.go');
const FRONTEND = path.join(__dirname, '../../suparank/components/editor/scoring/faqHeading.ts');

function siblingOrSkip(t, file) {
  if (fs.existsSync(file)) return true;
  console.log(`# SKIP ${file} not checked out beside the backend`);
  t.skip('sibling repo not checked out');
  return false;
}

describe('F8: one FAQ heading rule, three twins', () => {
  it('is the engine file\'s word rule, list and opener', (t) => {
    if (!siblingOrSkip(t, ENGINE)) return;
    const go = fs.readFileSync(ENGINE, 'utf8');
    const wordRe = /faqHeadingWordRe = regexp\.MustCompile\(`([^`]*)`\)/.exec(go);
    const words = /faqHeadingWords = \[\]string\{([^}]*)\}/.exec(go);
    const opener = /faqHeadingOpenerRe = regexp\.MustCompile\(`([^`]*)`\)/.exec(go);
    assert.ok(wordRe && words && opener, 'engine definitions not found');
    assert.equal(wordRe[1], FAQ_HEADING_WORD_RE.source);
    assert.deepEqual(words[1].split(',').map((w) => JSON.parse(w.trim())), FAQ_HEADING_WORDS);
    assert.equal(opener[1], FAQ_HEADING_OPENER.source);
  });

  it('is the editor\'s word rule, list and opener', (t) => {
    if (!siblingOrSkip(t, FRONTEND)) return;
    const ts = fs.readFileSync(FRONTEND, 'utf8');
    const wordRe = /export const FAQ_HEADING_WORD_RE = \/(.*)\/;/.exec(ts);
    const words = /export const FAQ_HEADING_WORDS = \[([^\]]*)\]/.exec(ts);
    const opener = /export const FAQ_HEADING_OPENER = \/(.*)\/;/.exec(ts);
    assert.ok(wordRe && words && opener, 'frontend definitions not found');
    assert.equal(wordRe[1], FAQ_HEADING_WORD_RE.source);
    assert.deepEqual(words[1].split(',').map((w) => JSON.parse(w.trim())), FAQ_HEADING_WORDS);
    assert.equal(opener[1], FAQ_HEADING_OPENER.source);
  });

  // QA R5 follow-up (N3): "FAQPage" is no FAQ word.
  it('matches the Latin FAQ names as words', () => {
    for (const h of ['How to add FAQPage schema', 'FAQPage markup', 'Prefaq notes']) assert.equal(isFaqHeadingText(h), false, h);
    for (const h of ['What is FAQ schema?', "FAQ's answered", 'Frequently-asked questions']) assert.equal(isFaqHeadingText(h), true, h);
  });

  it('names the FAQ in English, Thai and Korean, any case, with heading marks', () => {
    for (const h of ['FAQ', '## FAQs', '**F.A.Q:**', 'Frequently Asked Questions', 'Internal linking FAQs', 'Common questions', 'Questions and answers', 'Questions & Answers', 'คำถามที่พบบ่อย', '자주 묻는 질문']) {
      assert.equal(isFaqHeadingText(h), true, h);
    }
    for (const h of ['Facts', 'Answers to common questions', 'Conclusion', '', null, undefined]) assert.equal(isFaqHeadingText(h), false, String(h));
  });
});

describe('F8: the /plan/fast fitter keeps the FAQ the engine sees', () => {
  const sec = (h) => ({ id: h.toLowerCase().replace(/\W+/g, '-'), heading: h, wordTarget: 200 });

  it('a planned "Questions and answers" or "F.A.Q." section survives a section maximum', () => {
    for (const faq of ['Questions and answers', 'F.A.Q.', 'Common Questions', 'คำถามที่พบบ่อย']) {
      const out = planController.fitSectionsToConstraints(['Intro', 'A', 'B', 'C', faq, 'Wrap-up'].map(sec), { maxSections: 4 }, 'T');
      assert.deepEqual(out.map((s) => s.heading), ['Intro', 'A', faq, 'Wrap-up'], faq);
    }
  });

  // QA R5 E4: the title is never the FAQ section. The fitter drops a planned
  // section named like the title before it looks for the FAQ.
  it('a section named like an FAQ-named title is not kept as the FAQ', () => {
    const out = planController.fitSectionsToConstraints(['Intro', 'A', 'B', 'FAQ Schema: A Complete Guide', 'C', 'Wrap-up'].map(sec), { maxSections: 4 }, 'FAQ Schema: A Complete Guide');
    assert.deepEqual(out.map((s) => s.heading), ['Intro', 'A', 'B', 'Wrap-up']);
  });

  it('a section that only mentions common questions is a body section', () => {
    const out = planController.fitSectionsToConstraints(['Intro', 'A', 'B', 'Answers to common questions', 'Wrap-up'].map(sec), { maxSections: 4 }, 'T');
    assert.deepEqual(out.map((s) => s.heading), ['Intro', 'A', 'B', 'Wrap-up']);
  });
});
