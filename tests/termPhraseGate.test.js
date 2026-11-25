// QA C11 (B41, B49, B77, B21): read-time repair of stored analyses.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  aiSearchStatus,
  isPhraseShaped, servedBenchmark, servedContentBrief, topicTermCeiling, clampHeadingTargets,
} = require('../src/services/termPhraseGate');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');

const KW = 'how to write a content brief';
const FRAGMENTS = ['briefs ensure', 'helps guide', 'creators understand', 'success metrics include', 'clearly define', 'specify target'];
// QA R5 B41: search-query modifiers are hidden on read too ("template" is
// one, and this keyword does not contain it).
const MODIFIERS = ['content brief template'];
const GOOD = [
  'content brief', 'target audience', 'search intent', 'brand voice',
  'create flashcards', 'classroom use', 'keyword research', 'content strategy', 'style guide',
  'word count', 'internal links', 'call to action', 'buyer persona', 'competitor analysis',
  'success metrics', 'user friendly', 'define target audience', 'how to define goals', 'experience required',
];

function storedContent(extra = {}) {
  return {
    targetKeywords: [KW],
    contentBrief: { language: 'en', terms: [...FRAGMENTS, ...MODIFIERS, ...GOOD].map((term) => ({ term })) },
    benchmark: {
      keywords: [KW],
      avgWordCount: 1900,
      avgH2Count: 12,
      avgH3Count: 17,
      topNlpTerms: [
        { term: 'Content briefs', usageRange: { min: 1, recommended: 3, max: 4 }, category: 'nlp' },
        { term: 'write a content brief', usageRange: { min: 1, recommended: 2, max: 3 }, category: 'nlp' },
        { term: 'brand voice', usageRange: { min: 1, recommended: 2, max: 3 }, category: 'nlp' },
        ...FRAGMENTS.map((term) => ({ term, usageRange: { min: 1, recommended: 2, max: 3 }, category: 'headings' })),
        ...MODIFIERS.map((term) => ({ term, usageRange: { min: 1, recommended: 2, max: 3 }, category: 'nlp' })),
        ...GOOD.map((term) => ({ term, usageRange: { min: 2, recommended: 3, max: 5 }, category: 'nlp' })),
      ],
    },
    ...extra,
  };
}

describe('phrase gate (JS twin of the engine gate)', () => {
  it('rejects the tester fragments', () => {
    for (const f of FRAGMENTS) assert.equal(isPhraseShaped(f, 'en', KW), false, f);
  });
  it('keeps real phrases', () => {
    for (const g of GOOD) assert.equal(isPhraseShaped(g, 'en', KW), true, g);
  });
  it('keeps the keyword and its sub-phrases', () => {
    assert.equal(isPhraseShaped(KW, 'en', KW), true);
    assert.equal(isPhraseShaped('ensure consistency', 'en', 'how to ensure consistency'), true);
  });
  it('never filters Thai or Korean analyses', () => {
    assert.equal(isPhraseShaped('การเขียน บรีฟ', 'th', KW), true);
    assert.equal(isPhraseShaped('콘텐츠 브리프', 'ko', KW), true);
    assert.equal(isPhraseShaped('briefs ensure', 'th', KW), true);
    // Language unknown: non-ASCII terms are kept.
    assert.equal(isPhraseShaped('การเขียน ensure', '', KW), true);
  });
});

describe('servedBenchmark', () => {
  it('removes fragments from stored terms without touching the document', () => {
    const content = storedContent();
    const before = content.benchmark.topNlpTerms.length;
    const served = servedBenchmark(content);
    const names = served.topNlpTerms.map((t) => t.term);
    for (const f of [...FRAGMENTS, ...MODIFIERS]) assert.ok(!names.includes(f), `${f} was served`);
    for (const g of GOOD) assert.ok(names.includes(g), `${g} was dropped`);
    assert.equal(served.hiddenTermCount, FRAGMENTS.length + MODIFIERS.length);
    assert.equal(content.benchmark.topNlpTerms.length, before);
    assert.equal(content.benchmark.avgH2Count, 12);
  });

  it('keeps every term of a Thai analysis', () => {
    const content = storedContent();
    content.contentBrief.language = 'th';
    assert.equal(servedBenchmark(content).topNlpTerms.length, content.benchmark.topNlpTerms.length);
  });

  it('B77: 29 uses of the topic phrase in a 1,900-word article is not over the ceiling', () => {
    const served = servedBenchmark(storedContent());
    const topic = served.topNlpTerms.find((t) => t.term === 'Content briefs');
    assert.ok(topic.usageRange.max >= 29, `max ${topic.usageRange.max}`);
    assert.ok(Number.isFinite(topic.usageRange.max));
    const sub = served.topNlpTerms.find((t) => t.term === 'write a content brief');
    assert.ok(sub.usageRange.max >= 8);
    // A term outside the keyword keeps its measured range.
    assert.equal(served.topNlpTerms.find((t) => t.term === 'brand voice').usageRange.max, 3);
    assert.equal(topicTermCeiling(1800, 2), 36);
  });

  it('B21: heading targets are clamped to what the word target can hold', () => {
    const served = servedBenchmark(storedContent());
    assert.ok(served.avgH2Count + served.avgH3Count <= Math.round(1900 / 150), `${served.avgH2Count}+${served.avgH3Count}`);
    assert.ok(served.avgH2Count >= 1);
    assert.deepEqual(clampHeadingTargets(6, 4, 1900), { avgH2Count: 6, avgH3Count: 4 });
  });

  it('flags hidden terms on contentBrief.terms', () => {
    const brief = servedContentBrief(storedContent());
    const hidden = brief.terms.filter((t) => t.hidden).map((t) => t.term);
    assert.deepEqual(hidden.sort(), [...FRAGMENTS, ...MODIFIERS].sort());
  });

  it('returns null when nothing is stored', () => {
    assert.equal(servedBenchmark({}), null);
    assert.equal(servedContentBrief({}), null);
  });
});

describe('benchmarkToContentBrief (B49)', () => {
  it('never hands fragments to the AI', () => {
    const brief = benchmarkToContentBrief(storedContent());
    const names = brief.nlpTerms.map((t) => t.term);
    for (const f of FRAGMENTS) assert.ok(!names.includes(f), `${f} was sent to the AI`);
    assert.ok(names.includes('brand voice'));
  });

  it('drops terms explicitly marked unvalidated and keeps legacy terms', () => {
    const content = storedContent();
    content.benchmark.topNlpTerms = [
      { term: 'target audience', usageRange: { min: 1, max: 3 } },
      { term: 'search intent', validated: false, usageRange: { min: 1, max: 3 } },
      { term: 'brand voice', validated: true, usageRange: { min: 1, max: 3 } },
    ];
    assert.deepEqual(benchmarkToContentBrief(content).nlpTerms.map((t) => t.term), ['target audience', 'brand voice']);
  });

  it('an empty benchmark.keywords falls through to targetKeywords', () => {
    const content = storedContent();
    content.benchmark.keywords = [];
    content.targetKeywords = ['content brief', 'brief template'];
    const brief = benchmarkToContentBrief(content);
    assert.equal(brief.targetKeyword, 'content brief');
    assert.deepEqual(brief.secondaryKeywords, ['brief template']);
  });

  it('a floor of 1 is not sent as a "use at least once" quota', () => {
    const brief = benchmarkToContentBrief(storedContent());
    assert.equal(brief.nlpTerms.find((t) => t.term === 'brand voice').min, 0);
    // A measured minimum above 1 is still forwarded.
    assert.equal(brief.nlpTerms.find((t) => t.term === 'target audience').min, 2);
  });

  it('the topic phrase is sent with the raised ceiling', () => {
    const brief = benchmarkToContentBrief(storedContent());
    assert.ok(brief.nlpTerms.find((t) => t.term === 'Content briefs').max >= 29);
    assert.ok(brief.benchmarkAverages.h2Count + brief.benchmarkAverages.h3Count <= 13);
  });
});

describe('aiSearchStatus (B84)', () => {
  const groups = { query_groups: [{ parent_prompt: 'q', nlp_phrases: [] }] };
  it('is ok when phrases are stored', () => {
    assert.equal(aiSearchStatus({ analysisStatus: 'ready', aiAnswerAnalysis: groups }).status, 'ok');
  });
  it('says failed, with a reason, when answers exist but the analysis is missing', () => {
    const s = aiSearchStatus({ analysisStatus: 'ready', aiAnswerAnalysis: null, aiConversations: [{ prompt: 'q', answer: 'a' }] });
    assert.equal(s.status, 'failed');
    assert.ok(s.reason.length > 0);
    assert.ok(!s.reason.includes('\u2014'));
  });
  it('says no_conversations when no engine answered', () => {
    assert.equal(aiSearchStatus({ analysisStatus: 'ready', aiConversations: [] }).status, 'no_conversations');
  });
  it('has no status while analysis is still running', () => {
    assert.equal(aiSearchStatus({ analysisStatus: 'analyzing' }).status, null);
  });
});

// Review: the SAME fixture is run through the Go gate
// (engine/internal/nlp/phrase_gate_test.go, TestPhraseGateSharedFixture).
describe('phrase gate parity fixture (shared with the Go gate)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { phraseShapeReason } = require('../src/services/termPhraseGate');
  const local = path.join(__dirname, 'fixtures', 'phraseGate', 'cases.json');
  const engineCopy = path.join(__dirname, '..', '..', 'engine', 'internal', 'nlp', 'testdata', 'phrase_gate_cases.json');
  const { cases } = JSON.parse(fs.readFileSync(local, 'utf8'));

  it('has 60+ cases', () => {
    assert.ok(cases.length >= 60, `only ${cases.length} cases`);
  });

  it('agrees with every row', () => {
    const wrong = [];
    for (const c of cases) {
      const got = isPhraseShaped(c.term, c.lang, c.keyword);
      if (got !== c.keep) {
        wrong.push(`[${c.topic}] "${c.term}" lang "${c.lang}": got ${got} (${phraseShapeReason(c.term, c.lang, c.keyword)}), want ${c.keep}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  it('is byte-identical to the engine copy', { skip: !fs.existsSync(engineCopy) }, () => {
    assert.equal(fs.readFileSync(local, 'utf8'), fs.readFileSync(engineCopy, 'utf8'));
  });
});

// Review: the AI's /nlp-terms/ context files read the served terms too.
describe('contextFs /nlp-terms/ uses the served accessor', () => {
  const generators = require('../src/services/contextFs/generators');
  const router = require('../src/services/contextFs/router');

  it('headings.md and body.md carry no fragments and the raised topic ceiling', () => {
    const content = storedContent();
    const headings = generators.genNlpTerms({ content, params: { location: 'headings' } }).body;
    const body = generators.genNlpTerms({ content, params: { location: 'body' } }).body;
    for (const f of FRAGMENTS) {
      assert.ok(!headings.includes(`**${f}**`), `${f} in headings.md`);
      assert.ok(!body.includes(`**${f}**`), `${f} in body.md`);
    }
    assert.ok(body.includes('**brand voice**'));
    assert.match(body, /\*\*Content briefs\*\* . 1-38 times/);
  });

  it('does not list /nlp-terms/headings.md when every heading term is a fragment', () => {
    const paths = router.list({ content: storedContent(), planContext: null }).map((e) => e.path || e);
    assert.ok(!paths.includes('/nlp-terms/headings.md'), 'headings.md listed for fragments only');
    assert.ok(paths.includes('/nlp-terms/body.md'));
  });

  it('topic ceilings stay sane for short articles and single words', () => {
    assert.equal(topicTermCeiling(300, 2), 8);
    assert.equal(topicTermCeiling(0, 2), 30);
    assert.equal(topicTermCeiling(1800, 1), 72);
    assert.equal(topicTermCeiling(1800, 6), 12);
    assert.equal(topicTermCeiling(NaN, 0), 60);
  });
});

// Review: language missing on the brief.
describe('servedBenchmark language fallback', () => {
  it('an unstamped analysis for a Thai or German article is not judged by English rules', () => {
    for (const country of ['TH', 'DE']) {
      const content = storedContent({ country });
      delete content.contentBrief.language;
      assert.equal(servedBenchmark(content).topNlpTerms.length, content.benchmark.topNlpTerms.length, country);
    }
  });
  it('no language and no country: ASCII terms get the English rules, Thai terms are kept', () => {
    const content = storedContent();
    delete content.contentBrief.language;
    content.benchmark.topNlpTerms.push({ term: 'การเขียน ensure', category: 'nlp' });
    const names = servedBenchmark(content).topNlpTerms.map((t) => t.term);
    assert.ok(names.includes('การเขียน ensure'));
    assert.ok(!names.includes('briefs ensure'));
  });
});

// Review: AI Search status for stored articles.
describe('aiSearchStatus stored-article states', () => {
  it('idle, pending, analyzing and failed analyses have no status', () => {
    for (const analysisStatus of ['idle', 'pending', 'analyzing', 'failed', undefined]) {
      assert.equal(aiSearchStatus({ analysisStatus, aiConversations: [{ prompt: 'q' }] }).status, null, String(analysisStatus));
    }
    assert.equal(aiSearchStatus(null).status, null);
  });
  it('never computed (ready, nothing stored) is no_conversations, an empty query_groups with answers is failed', () => {
    assert.equal(aiSearchStatus({ analysisStatus: 'ready' }).status, 'no_conversations');
    assert.equal(aiSearchStatus({ analysisStatus: 'ready', aiAnswerAnalysis: { query_groups: [] }, aiConversations: [{ prompt: 'q' }] }).status, 'failed');
  });
  it('reasons carry no em dash', () => {
    for (const c of [{ analysisStatus: 'ready' }, { analysisStatus: 'ready', aiConversations: [{}] }]) {
      assert.ok(!/[\u2013\u2014]/.test(aiSearchStatus(c).reason));
    }
  });
});
