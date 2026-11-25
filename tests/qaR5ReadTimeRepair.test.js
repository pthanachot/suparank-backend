// QA R5 read-time repair of stored analyses (B41, B114, B128, B123).
// Stored analyses are served as saved; these rules are the engine's own,
// applied on read so existing articles improve without a paid re-analysis.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  hasSearchModifier, isChromeHeading, stripSiteName, servedCompetitorPages, cleanCompetitorPage,
  servedBenchmark, servedContentBrief, aiSearchStatus, targetKeywordList,
} = require('../src/services/termPhraseGate');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');
const generators = require('../src/services/contextFs/generators');

const ENGINE = path.join(__dirname, '..', '..', 'engine', 'internal');

describe('B41: search-query modifiers (shared with the engine)', () => {
  const local = path.join(__dirname, 'fixtures', 'searchModifier', 'cases.json');
  const engineCopy = path.join(ENGINE, 'nlp', 'testdata', 'modifier_vectors.json');
  const { cases } = JSON.parse(fs.readFileSync(local, 'utf8'));

  it('agrees with every row of the engine fixture', () => {
    assert.ok(cases.length >= 50, `only ${cases.length} cases`);
    const wrong = cases
      .filter((c) => hasSearchModifier(c.term, 'en', c.keyword) !== c.want)
      .map((c) => `"${c.term}" keyword "${c.keyword}": want ${c.want}`);
    assert.deepEqual(wrong, []);
  });

  it('is byte-identical to the engine copy', { skip: !fs.existsSync(engineCopy) }, () => {
    assert.equal(fs.readFileSync(local, 'utf8'), fs.readFileSync(engineCopy, 'utf8'));
  });

  it('never filters other languages', () => {
    assert.equal(hasSearchModifier('lernplan pdf', 'de', 'lernplan'), false);
    assert.equal(hasSearchModifier('คู่มือ pdf', 'th', 'คู่มือ'), false);
  });

  it('hides the tester junk on a stored GEO analysis, keeps real terms and the target keywords', () => {
    const kw = 'generative engine optimization';
    const junk = ['generative engine optimization thing', 'generative engine optimization pdf', 'generative engine optimization book', 'generative engine optimization course'];
    const good = ['generative engine optimization tools', 'ai search visibility'];
    const content = {
      targetKeywords: [kw, 'geo checklist template'],
      contentBrief: { language: 'en', terms: [...junk, ...good].map((term) => ({ term })) },
      benchmark: {
        keywords: [kw],
        avgWordCount: 1800,
        topNlpTerms: [...junk, ...good, 'geo checklist template'].map((term) => ({ term, usageRange: { min: 1, recommended: 2, max: 4 } })),
      },
    };
    const served = servedBenchmark(content).topNlpTerms.map((t) => t.term);
    for (const j of junk) assert.ok(!served.includes(j), `${j} served`);
    for (const g of good) assert.ok(served.includes(g), `${g} hidden`);
    // A secondary target keyword is never hidden, modifier or not.
    assert.ok(served.includes('geo checklist template'));
    const hidden = servedContentBrief(content).terms.filter((t) => t.hidden).map((t) => t.term);
    assert.deepEqual(hidden.sort(), [...junk].sort());
    // The AI brief gets the same list.
    const names = benchmarkToContentBrief(content).nlpTerms.map((t) => t.term);
    for (const j of junk) assert.ok(!names.includes(j), `${j} sent to the AI`);
  });
});

describe('B128: competitor outlines (shared with the engine)', () => {
  const local = path.join(__dirname, 'fixtures', 'competitorChrome', 'cases.json');
  const engineCopy = path.join(ENGINE, 'crawler', 'testdata', 'chrome_vectors.json');
  const vectors = JSON.parse(fs.readFileSync(local, 'utf8'));

  it('agrees with every heading and title row', () => {
    const wrong = [];
    for (const h of vectors.headings) {
      if (isChromeHeading(h.text) !== h.chrome) wrong.push(`heading "${h.text}": want ${h.chrome}`);
    }
    for (const t of vectors.titles) {
      const got = stripSiteName(t.title, t.url);
      if (got !== t.want) wrong.push(`title "${t.title}": got "${got}", want "${t.want}"`);
    }
    assert.deepEqual(wrong, []);
  });

  it('is byte-identical to the engine copy', { skip: !fs.existsSync(engineCopy) }, () => {
    assert.equal(fs.readFileSync(local, 'utf8'), fs.readFileSync(engineCopy, 'utf8'));
  });

  const stored = () => ({
    competitorPages: [
      { url: 'https://en.wikipedia.org/wiki/GEO', title: 'Generative engine optimization - Wikipedia', wordCount: 2200, h1s: ['Generative engine optimization'], h2s: ['Contents', 'History', 'See also', 'References', 'External links'], h3s: [], h4s: [] },
      { url: 'https://www.semrush.com/blog/geo', title: 'What Is GEO? - Semrush', wordCount: 2400, h1s: ['What Is GEO?'], h2s: ['What Is GEO?', 'GET STARTED WITH SEMRUSH TODAY', 'Most popular pages'], h3s: [], h4s: [] },
      { url: 'https://digitalmarketinginstitute.com/blog/geo', title: 'What is GEO? | Digital Marketing Institute', wordCount: 237, h1s: ['What is GEO?'], h2s: [], h3s: [], h4s: [] },
      { url: 'https://www.webfx.com/geo', title: 'GEO Services | WebFX', wordCount: 1800, h1s: ['GEO Services'], h2s: ['303K', '$10B', 'What is GEO?'], h3s: ['Starter', 'Enterprise'], h4s: [] },
      { url: 'https://e.example/geo', title: 'GEO guide', wordCount: 2000, h1s: [], h2s: ['How GEO works'], h3s: [], h4s: [] },
    ],
  });

  it('serves stored pages cleaned, thin page out, document untouched', () => {
    const content = stored();
    const served = servedCompetitorPages(content);
    assert.deepEqual(served.map((p) => p.title), ['Generative engine optimization', 'What Is GEO?', 'GEO Services', 'GEO guide']);
    assert.deepEqual(served[0].h2s, ['History']);
    assert.deepEqual(served[1].h2s, ['What Is GEO?']);
    assert.deepEqual(served[2].h2s, ['What is GEO?']);
    assert.deepEqual(served[2].h3s, []);
    assert.equal(content.competitorPages.length, 5);
    assert.ok(content.competitorPages[0].h2s.includes('See also'));
    assert.deepEqual(servedCompetitorPages({}), []);
  });

  it('a SERP of short pages keeps every page', () => {
    const pages = [180, 240, 260, 1500].map((wordCount, i) => ({ url: `https://s${i}.example/x`, title: `Page ${i}`, wordCount, h2s: [] }));
    assert.equal(servedCompetitorPages({ competitorPages: pages }).length, 4);
  });

  it('the writing brief and plan mode get the cleaned headings', () => {
    const content = { ...stored(), targetKeywords: ['generative engine optimization'], benchmark: { keywords: ['generative engine optimization'], topNlpTerms: [] } };
    const headings = benchmarkToContentBrief(content).competitorHeadings;
    for (const chrome of ['Contents', 'See also', 'References', 'External links', 'GET STARTED WITH SEMRUSH TODAY', 'Most popular pages', '303K', '$10B']) {
      assert.ok(!headings.includes(chrome), `${chrome} sent to the AI`);
    }
    assert.ok(headings.includes('History'));
    assert.deepEqual(cleanCompetitorPage(content.competitorPages[0]).h2s, ['History']);

    // Plan mode's "Their actual page outline" (joined on url).
    content.competitors = [{ url: 'https://en.wikipedia.org/wiki/GEO', title: 'GEO', position: 1 }];
    const file = generators.genCompetitor({ content, params: { slug: 'en.wikipedia.org' } });
    assert.ok(file, 'competitor file generated');
    const text = JSON.stringify(file);
    assert.ok(text.includes('## History'), 'real heading kept');
    for (const chrome of ['## See also', '## References', '## External links', '## Contents']) {
      assert.ok(!text.includes(chrome), `${chrome} in the plan-mode outline`);
    }
  });
});

describe('B114: target keywords are served and reach the writing brief', () => {
  it('lists the analysed primary first, then the article keywords, deduplicated', () => {
    const content = {
      targetKeywords: ['Internal linking best practices', 'internal linking strategy', 'INTERNAL LINKING STRATEGY', ''],
      benchmark: { keywords: ['internal linking best practices'], topNlpTerms: [] },
    };
    assert.deepEqual(targetKeywordList(content), ['internal linking best practices', 'internal linking strategy']);
    assert.deepEqual(servedBenchmark(content).keywords, ['internal linking best practices', 'internal linking strategy']);
    // The stored benchmark is not changed.
    assert.deepEqual(content.benchmark.keywords, ['internal linking best practices']);
    const brief = benchmarkToContentBrief(content);
    assert.equal(brief.targetKeyword, 'internal linking best practices');
    assert.deepEqual(brief.secondaryKeywords, ['internal linking strategy']);
  });

  it('an article with one keyword is unchanged', () => {
    const content = { targetKeywords: ['seo'], benchmark: { keywords: ['seo'], topNlpTerms: [] } };
    assert.deepEqual(servedBenchmark(content).keywords, ['seo']);
    assert.deepEqual(benchmarkToContentBrief(content).secondaryKeywords, []);
  });
});

describe('B123: AI Search "not available" copy', () => {
  it('does not tell the writer to run the analysis again', () => {
    const s = aiSearchStatus({ analysisStatus: 'ready', aiAnswerAnalysis: null, aiConversations: [{ prompt: 'q', answer: 'a' }] });
    assert.equal(s.status, 'failed');
    assert.doesNotMatch(s.reason, /again|run the analysis/i);
    assert.match(s.reason, /not affected/);
    assert.ok(!s.reason.includes('—'));
  });
});
