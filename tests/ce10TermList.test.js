// CE10 Major 4 + Thai: the served term list (termPhraseGate.servedBenchmark,
// also what benchmarkToContentBrief hands the writing engine).
//  - phrase fragments that start or end on a connector ("ai flashcards vs",
//    "flashcards vs traditional") are not targets, even inside the keyword
//  - competitor calls to action ("paste text", "start free", "free account",
//    "user testimonials") are not targets
//  - every target keyword is a tracked term (the Thai primary keyword was not)
//  - a Thai article does not get English terms unless every competitor page
//    uses them
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { phraseShapeReason, servedBenchmark, foreignScriptTerm } = require('../src/services/termPhraseGate');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');

const term = (t, extra = {}) => ({ term: t, category: 'nlp', count: 10, docFrequency: 3, usageRange: { min: 1, recommended: 3, max: 6 }, ...extra });

describe('CE10: fragments and calls to action', () => {
  const KW = 'ai flashcards vs traditional flashcards';
  it('a comparison cut in half is a fragment, even as a run of the keyword', () => {
    assert.equal(phraseShapeReason('ai flashcards vs', 'en', KW), 'connector_edge');
    assert.equal(phraseShapeReason('vs traditional flashcards', 'en', KW), 'connector_edge');
    assert.equal(phraseShapeReason('flashcards vs traditional', 'en', KW), 'partial_comparison');
    assert.equal(phraseShapeReason(KW, 'en', KW), '');
    assert.equal(phraseShapeReason('ai flashcards', 'en', KW), '');
    assert.equal(phraseShapeReason('quizlet vs anki', 'en', 'best flashcard app'), '');
  });
  it('competitor calls to action are not targets', () => {
    for (const t of ['paste text', 'start free', 'free account', 'user testimonials', 'testimonials']) {
      assert.equal(phraseShapeReason(t, 'en', 'ai quiz generator'), 'call_to_action', t);
    }
    // a call to action the keyword names stays
    assert.equal(phraseShapeReason('free trial', 'en', 'free trial software'), '');
    // software terms stay
    assert.equal(phraseShapeReason('log in', 'en', 'crm for small business'), '');
  });
  it('the served list drops them', () => {
    const content = {
      targetKeywords: [KW],
      contentBrief: { language: 'en' },
      benchmark: {
        keywords: [KW], pageCount: 5, avgWordCount: 1300,
        topNlpTerms: [term(KW), term('ai flashcards vs'), term('flashcards vs traditional'), term('paste text'), term('start free'), term('spaced repetition')],
      },
    };
    const names = servedBenchmark(content).topNlpTerms.map((t) => t.term);
    assert.deepEqual(names, [KW, 'spaced repetition']); // KW is stored, so not added again
  });
});

describe('CE10: every target keyword is a tracked term', () => {
  it('adds the primary and secondary keywords the engine left out', () => {
    const content = {
      targetKeywords: ['ai quiz generator', 'pdf to quiz'],
      contentBrief: { language: 'en' },
      targetWordCount: 1200,
      benchmark: {
        keywords: ['ai quiz generator'], pageCount: 5, avgWordCount: 1241, avgKeywordDensity: 0.5,
        topNlpTerms: [term('pdf to quiz'), term('question bank')],
      },
    };
    const served = servedBenchmark(content).topNlpTerms;
    assert.deepEqual(served.map((t) => t.term), ['pdf to quiz', 'question bank', 'ai quiz generator']);
    const kw = served[2];
    assert.equal(kw.usageRange.min, 1);
    assert.ok(kw.usageRange.max >= 8);
    assert.equal(kw.targetKeyword, true);
    // and the writing engine gets it too
    const brief = benchmarkToContentBrief(content);
    assert.ok(brief.nlpTerms.some((t) => t.term === 'ai quiz generator'));
  });
});

describe('CE10 Thai: English terms in a Thai article', () => {
  const content = () => ({
    targetKeywords: ['ai สร้างข้อสอบ', 'สร้างแบบทดสอบออนไลน์'],
    contentBrief: { language: 'th' },
    benchmark: {
      keywords: ['ai สร้างข้อสอบ'], pageCount: 3, avgWordCount: 597,
      topNlpTerms: [
        term('quiz generator', { docFrequency: 2 }),
        term('artificial intelligence', { docFrequency: 1 }),
        term('Google Forms', { docFrequency: 3 }),
        term('ข้อสอบ', { docFrequency: 3 }),
        term('แบบทดสอบ', { docFrequency: 2 }),
      ],
    },
  });
  it('drops English terms unless every competitor page uses them, and tracks the Thai keyword', () => {
    const names = servedBenchmark(content()).topNlpTerms.map((t) => t.term);
    assert.deepEqual(names, ['Google Forms', 'ข้อสอบ', 'แบบทดสอบ', 'ai สร้างข้อสอบ', 'สร้างแบบทดสอบออนไลน์']);
  });
  it('a Latin word of a target keyword stays', () => {
    const targets = { list: ['ai สร้างข้อสอบ'], set: new Set(['ai สร้างข้อสอบ']) };
    assert.equal(foreignScriptTerm({ term: 'ai', docFrequency: 1 }, 'th', targets, 3), false);
    assert.equal(foreignScriptTerm({ term: 'quiz generator', docFrequency: 1 }, 'th', targets, 3), true);
    assert.equal(foreignScriptTerm({ term: 'quiz generator', docFrequency: 1 }, 'en', targets, 3), false);
  });
});

describe('CE10 review: legitimate terms the new filters hid', () => {
  it('an article about testimonials keeps its testimonial terms', () => {
    assert.equal(phraseShapeReason('testimonials', 'en', 'customer testimonial examples'), '');
    assert.equal(phraseShapeReason('video testimonials', 'en', 'customer testimonial examples'), '');
    assert.equal(phraseShapeReason('testimonials', 'en', 'ai quiz generator'), 'call_to_action');
    assert.equal(phraseShapeReason('user testimonials', 'en', 'ai quiz generator'), 'call_to_action');
  });
  it('a Latin brand or acronym in a Thai article stays when half the pages use it', () => {
    const targets = { list: ['ai สร้างข้อสอบ'], set: new Set(['ai สร้างข้อสอบ']) };
    assert.equal(foreignScriptTerm({ term: 'canva', docFrequency: 2 }, 'th', targets, 4), false);
    assert.equal(foreignScriptTerm({ term: 'PDF', docFrequency: 2 }, 'th', targets, 3), false);
    assert.equal(foreignScriptTerm({ term: 'canva', docFrequency: 1 }, 'th', targets, 4), true);
    // A Latin phrase still needs every page.
    assert.equal(foreignScriptTerm({ term: 'quiz generator', docFrequency: 2 }, 'th', targets, 3), true);
  });
});

// CE10 T-lows: the reviewer's Low findings. Gate rows are also in the shared
// fixture (topic "ce10-lows"); these check the served list end to end.
describe('CE10 T-lows: keyword edges, secondary keywords, near-duplicates', () => {
  const served = (primary, secondaries, terms) => servedBenchmark({
    targetKeywords: [primary, ...secondaries],
    contentBrief: { language: 'en' },
    targetWordCount: 1200,
    benchmark: { keywords: [primary], pageCount: 5, avgWordCount: 1300, avgKeywordDensity: 0.5, topNlpTerms: terms.map((t) => term(t)) },
  }).topNlpTerms.map((t) => t.term);

  it('a connector-led prefix or suffix of a target keyword stays', () => {
    assert.equal(phraseShapeReason('the ordinary', 'en', 'the ordinary niacinamide'), '');
    assert.equal(phraseShapeReason('for sale', 'en', 'homes for sale'), '');
    assert.equal(phraseShapeReason('for sale', 'en', 'real estate', ['homes for sale']), '');
    assert.deepEqual(served('the ordinary niacinamide', [], ['the ordinary', 'the ordinary serum', 'niacinamide']),
      ['the ordinary', 'niacinamide', 'the ordinary niacinamide']);
  });

  it('cuts on a trailing connector or a vs/and/or/of lead stay hidden', () => {
    const KW = 'ai flashcards vs traditional flashcards';
    assert.equal(phraseShapeReason('ai flashcards vs', 'en', KW), 'connector_edge');
    assert.equal(phraseShapeReason('vs traditional flashcards', 'en', KW), 'connector_edge');
    assert.equal(phraseShapeReason('vs traditional', 'en', KW), 'connector_edge');
    assert.equal(phraseShapeReason('and pepper', 'en', 'salt and pepper'), 'connector_edge');
    assert.equal(phraseShapeReason('of meditation', 'en', 'benefits of meditation'), 'connector_edge');
    assert.equal(phraseShapeReason('for sale', 'en', 'real estate listings'), 'connector_edge');
  });

  it('a secondary keyword exempts the call to action it names', () => {
    assert.equal(phraseShapeReason('free trial', 'en', 'project management tool', ['free trial software']), '');
    assert.equal(phraseShapeReason('free trial', 'en', 'project management tool'), 'call_to_action');
    assert.deepEqual(served('project management tool', ['free trial software'], ['free trial', 'start free', 'gantt chart']),
      ['free trial', 'gantt chart', 'project management tool', 'free trial software']);
  });

  it('legal page furniture stays hidden unless a target keyword names it', () => {
    assert.deepEqual(served('gdpr compliance checklist', [], ['privacy policy', 'terms of service', 'data processing agreement']),
      ['data processing agreement', 'gdpr compliance checklist']);
    assert.deepEqual(served('privacy policy generator', [], ['privacy policy', 'terms of service']),
      ['privacy policy', 'privacy policy generator']);
    assert.deepEqual(served('saas legal pages', ['terms of service template'], ['terms of service', 'privacy policy']),
      ['terms of service', 'saas legal pages', 'terms of service template']);
  });

  it('a plural or singular near-duplicate of a listed term is not added again', () => {
    assert.deepEqual(served('ai quiz generator', ['quiz makers'], ['ai quiz generators', 'quiz maker', 'question bank']),
      ['ai quiz generators', 'quiz maker', 'question bank']);
    // a different keyword is still added
    assert.deepEqual(served('ai quiz generator', [], ['quiz maker']), ['quiz maker', 'ai quiz generator']);
    // two targets that are near-duplicates of each other are added once
    assert.deepEqual(served('ai quiz generator', ['ai quiz generators'], ['question bank']),
      ['question bank', 'ai quiz generator']);
  });
});
