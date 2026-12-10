// QA R6 N2: the internal-link target and the served term list.
// The engine used to count every link on a competitor page (navigation,
// footer, related posts), so the Links target was 133 for a 1,200-word
// article. Analyses stored before the body-only count cannot be recounted:
// their link average is served as "no benchmark", and both scorers use their
// inventory fallback, min(5, links in the site's list).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { servedBenchmark } = require('../src/services/termPhraseGate');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');
const { _curators: { curateBenchmark } } = require('../src/controllers/analysisController');

function content(benchmark) {
  return {
    targetKeywords: ['content brief'],
    language: 'en',
    benchmark: {
      keywords: ['content brief'],
      pageCount: 10,
      avgWordCount: 1800,
      avgH2Count: 6,
      avgH3Count: 4,
      topNlpTerms: [
        { term: 'target audience', count: 4, usageRange: { min: 1, recommended: 2, max: 4 }, category: 'nlp' },
        { term: 'briefs ensure', count: 2, usageRange: { min: 1, recommended: 2, max: 3 }, category: 'nlp' },
        { term: 'search intent', count: 3, usageRange: { min: 1, recommended: 2, max: 4 }, category: 'nlp' },
      ],
      ...benchmark,
    },
  };
}

describe('QA R6 N2: internal-link target', () => {
  it('a stored whole-page link count is not served as a target', () => {
    const c = content({ avgInternalLinks: 133 });
    assert.equal(servedBenchmark(c).avgInternalLinks, 0);
    // The writing engine reads the same served value, so its live score
    // falls back exactly like the editor gauge.
    assert.equal(benchmarkToContentBrief(c).benchmarkAverages.internalLinks, 0);
    // The stored document is untouched (read-time repair only).
    assert.equal(c.benchmark.avgInternalLinks, 133);
  });

  it('a body-link average from the current engine is served as is', () => {
    const c = content({ avgInternalLinks: 8, linksInBody: true });
    assert.equal(servedBenchmark(c).avgInternalLinks, 8);
    assert.equal(benchmarkToContentBrief(c).benchmarkAverages.internalLinks, 8);
  });

  it('curateBenchmark stores the engine mark only when the engine sent it', () => {
    const marked = curateBenchmark({ keyword: 'k', competitor_stats: { avg_internal_links: 8, links_in_body: true } });
    assert.equal(marked.avgInternalLinks, 8);
    assert.equal(marked.linksInBody, true);
    const old = curateBenchmark({ keyword: 'k', competitor_stats: { avg_internal_links: 133 } });
    assert.equal('linksInBody' in old, false);
  });
});

describe('QA R6 N2: the served term list is a pure function of the stored analysis', () => {
  it('two loads of the same stored analysis serve the same terms', () => {
    const c = content({ avgInternalLinks: 8, linksInBody: true });
    const first = servedBenchmark(c).topNlpTerms.map((t) => t.term);
    const second = servedBenchmark(c).topNlpTerms.map((t) => t.term);
    // CE10: + the target keyword, always a tracked term.
    assert.deepEqual(first, ['target audience', 'search intent', 'content brief']);
    assert.deepEqual(second, first);
    // The fragment is flagged on a copy; the stored list keeps all three.
    assert.equal(c.benchmark.topNlpTerms.length, 3);
    assert.equal(c.benchmark.topNlpTerms.some((t) => t.hidden), false);
  });

  it('the AI gets the same terms the editor counts', () => {
    const c = content({ avgInternalLinks: 8, linksInBody: true });
    const editor = servedBenchmark(c).topNlpTerms.map((t) => t.term);
    const ai = benchmarkToContentBrief(c).nlpTerms.map((t) => t.term);
    assert.deepEqual(ai, editor);
  });
});
