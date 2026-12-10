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
const GOOD = [
  'content brief', 'target audience', 'search intent', 'brand voice', 'content brief template',
  'create flashcards', 'classroom use', 'keyword research', 'content strategy', 'style guide',
  'word count', 'internal links', 'call to action', 'buyer persona', 'competitor analysis',
  'success metrics', 'user friendly', 'define target audience', 'how to define goals', 'experience required',
];

function storedContent(extra = {}) {
  return {
    targetKeywords: [KW],
    contentBrief: { language: 'en', terms: [...FRAGMENTS, ...GOOD].map((term) => ({ term })) },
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
    for (const f of FRAGMENTS) assert.ok(!names.includes(f), `${f} was served`);
    for (const g of GOOD) assert.ok(names.includes(g), `${g} was dropped`);
    assert.equal(served.hiddenTermCount, FRAGMENTS.length);
    assert.equal(content.benchmark.topNlpTerms.length, before);
    assert.equal(content.benchmark.avgH2Count, 12);
  });

  it('keeps every term of a Thai analysis that all its competitor pages use', () => {
    // CE10: the English fragment rules never run on Thai. A Latin-only term
    // is kept in a Thai article only when every competitor page uses it.
    const content = storedContent();
    content.contentBrief.language = 'th';
    content.benchmark.pageCount = 3;
    for (const t of content.benchmark.topNlpTerms) t.docFrequency = 3;
    // + the target keyword, which every served list tracks (CE10)
    assert.equal(servedBenchmark(content).topNlpTerms.length, content.benchmark.topNlpTerms.length + 1);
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
    assert.deepEqual(hidden.sort(), [...FRAGMENTS].sort());
  });

  it('returns null when nothing is stored', () => {
    assert.equal(servedBenchmark({}), null);
    assert.equal(servedContentBrief({}), null);
  });

  // AI Search audit B13/D9: internal COGS is never served.
  it('never serves contentBrief.pipelineCost', () => {
    const content = storedContent();
    content.contentBrief.pipelineCost = 0.0421;
    assert.equal('pipelineCost' in servedContentBrief(content), false);
    assert.equal('pipelineCost' in servedContentBrief({ contentBrief: { pipelineCost: 1 } }), false);
    assert.equal(content.contentBrief.pipelineCost, 0.0421, 'the stored brief is not mutated');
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
    // CE10: the target keyword is always a tracked term, added last.
    assert.deepEqual(benchmarkToContentBrief(content).nlpTerms.map((t) => t.term), ['target audience', 'brand voice', KW]);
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
  // AI Search audit C4: a run in progress now says so (it was null).
  it('says running while analysis is still running', () => {
    assert.equal(aiSearchStatus({ analysisStatus: 'analyzing' }).status, 'running');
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
      const got = isPhraseShaped(c.term, c.lang, c.keyword, c.secondary);
      if (got !== c.keep) {
        wrong.push(`[${c.topic}] "${c.term}" lang "${c.lang}": got ${got} (${phraseShapeReason(c.term, c.lang, c.keyword, c.secondary)}), want ${c.keep}`);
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
      // CE10: Latin terms in a Thai article need every competitor page.
      content.benchmark.pageCount = 3;
      for (const t of content.benchmark.topNlpTerms) t.docFrequency = 3;
      // + the target keyword (CE10)
      assert.equal(servedBenchmark(content).topNlpTerms.length, content.benchmark.topNlpTerms.length + 1, country);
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
  // AI Search audit C4: null only when never analysed and nothing running
  // (pending/analyzing used to be null too; they are `running` now).
  it('never-analysed idle and failed articles have no status, a run in progress is running', () => {
    for (const analysisStatus of ['idle', 'failed', undefined]) {
      assert.equal(aiSearchStatus({ analysisStatus, aiConversations: [{ prompt: 'q' }] }).status, null, String(analysisStatus));
    }
    for (const analysisStatus of ['pending', 'analyzing']) {
      assert.equal(aiSearchStatus({ analysisStatus, aiConversations: [{ prompt: 'q' }] }).status, 'running', analysisStatus);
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

// AI Search audit B5/B6/C4: running / stale / outdated and the stored state.
describe('aiSearchView (C4)', () => {
  const { aiSearchView } = require('../src/services/termPhraseGate');
  const groups = { query_groups: [{ parent_prompt: 'q', nlp_phrases: [{ phrase: 'p' }] }] };
  const inputs = { keywords: ['crm software'], country: '', language: 'en', contentType: '' };
  const analysed = (extra = {}) => ({
    analysisStatus: 'ready', analyzedAt: new Date('2026-11-01'), targetKeywords: ['CRM software'],
    analyzedInputs: inputs, aiConversations: [{ prompt: 'q', answer: 'a' }], aiAnswerAnalysis: groups, ...extra,
  });

  it('reads the stored aiSearchState, with its engines and what it was analysed for', () => {
    const v = aiSearchView(analysed({ aiSearchState: { status: 'engines_unavailable', engines: [
      { engine: 'chatgpt', status: 'error', answers: 0 },
      // Only C1 engine names and statuses are served.
      { engine: 'bing', status: 'ok', answers: 1 }, { engine: 'gemini', status: 'weird', answers: 1 },
    ] } }));
    assert.equal(v.status.status, 'engines_unavailable');
    assert.ok(v.status.reason.length > 0);
    assert.deepEqual(v.status.engines, [{ engine: 'chatgpt', status: 'error', answers: 0 }]);
    assert.deepEqual(v.status.analyzedFor.keywords, ['crm software']);
    assert.equal(v.serveAiData, true);
  });

  it('outdated when the keyword, country or language changed: data withheld', () => {
    for (const change of [{ targetKeywords: ['crm tools'] }, { country: 'DE' }, { language: 'th' }]) {
      const v = aiSearchView(analysed(change));
      assert.equal(v.status.status, 'outdated', JSON.stringify(change));
      assert.equal(v.serveAiData, false);
    }
    // contentType is not part of the AI search sample.
    assert.equal(aiSearchView(analysed({ contentType: 'blog-post' })).status.status, 'ok');
  });

  // AI Search re-trace N-B6: the AI search sample uses the primary keyword
  // only, so a secondary keyword change is not "outdated" (D4 still compares
  // the whole list for the free retry).
  it('only the primary keyword counts: a secondary keyword change is not outdated', () => {
    const added = aiSearchView(analysed({ targetKeywords: ['CRM software', 'crm pricing'] }));
    assert.equal(added.status.status, 'ok');
    assert.equal(added.serveAiData, true);
    const reordered = aiSearchView(analysed({
      targetKeywords: ['crm software', 'crm pricing'], analyzedInputs: { ...inputs, keywords: ['crm software', 'crm tools'] },
      analysisStatus: 'analyzing',
    }));
    assert.equal(reordered.serveAiData, true, 'a run for a new secondary keyword still shows the earlier answers');
    assert.equal(aiSearchView(analysed({ targetKeywords: ['crm pricing', 'crm software'] })).status.status, 'outdated');
  });

  it('running serves the previous data only for the same inputs', () => {
    const same = aiSearchView(analysed({ analysisStatus: 'analyzing' }));
    assert.equal(same.status.status, 'running');
    assert.equal(same.serveAiData, true);
    const changed = aiSearchView(analysed({ analysisStatus: 'pending', targetKeywords: ['crm tools'] }));
    assert.equal(changed.status.status, 'running');
    assert.equal(changed.serveAiData, false);
  });

  it('stale after a failed run, or a run degraded for ai_search, when earlier data exists', () => {
    assert.equal(aiSearchView(analysed({ analysisStatus: 'failed' })).status.status, 'stale');
    const degraded = aiSearchView(analysed({ analysisDegraded: { parts: ['ai_search'], at: new Date() } }));
    assert.equal(degraded.status.status, 'stale');
    assert.equal(degraded.serveAiData, true);
    // A run degraded for another part only does not make AI search stale.
    assert.equal(aiSearchView(analysed({ analysisDegraded: { parts: ['outline'], at: new Date() } })).status.status, 'ok');
  });

  it('legacy rows (no analyzedInputs) compare the first analysed keyword, case-insensitive', () => {
    const legacy = { analysisStatus: 'ready', analyzedAt: new Date(), benchmark: { keywords: ['CRM Software'] }, aiAnswerAnalysis: groups };
    assert.equal(aiSearchView({ ...legacy, targetKeywords: ['crm software'] }).status.status, 'ok');
    assert.equal(aiSearchView({ ...legacy, targetKeywords: ['crm tools'] }).status.status, 'outdated');
    assert.equal(aiSearchView({ ...legacy, benchmark: {}, contentBrief: { keyword: 'crm tools' }, targetKeywords: ['crm tools'] }).status.status, 'ok');
  });

  it('every reason is plain copy: no em dash, no semicolon', () => {
    const views = [
      analysed({ analysisStatus: 'analyzing' }), analysed({ analysisStatus: 'failed' }), analysed({ targetKeywords: ['x'] }),
      ...['ok', 'no_conversations', 'engines_unavailable', 'failed', 'timeout'].map((status) => analysed({ aiSearchState: { status } })),
    ].map(aiSearchView);
    for (const v of views) assert.ok(!/[\u2013\u2014;]/.test(v.status.reason), v.status.reason);
  });
});
