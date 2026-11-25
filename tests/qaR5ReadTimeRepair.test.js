// QA R5 read-time repair of stored analyses (B41, B114, B128, B123), and the
// audit's word count (B119).
// Stored analyses are served as saved; these rules are the engine's own,
// applied on read so existing articles improve without a paid re-analysis.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  hasPageTextModifier, isChromeHeading, stripSiteName, servedCompetitorPages, cleanCompetitorPage,
  servedBenchmark, servedContentBrief, aiSearchStatus, targetKeywordList,
} = require('../src/services/termPhraseGate');
const { benchmarkToContentBrief } = require('../src/services/benchmarkToContentBrief');
const generators = require('../src/services/contextFs/generators');

const ENGINE = path.join(__dirname, '..', '..', 'engine', 'internal');

describe('B41: query-only tails on page text (shared with the engine)', () => {
  const local = path.join(__dirname, 'fixtures', 'searchModifier', 'cases.json');
  const engineCopy = path.join(ENGINE, 'nlp', 'testdata', 'modifier_vectors.json');
  const { cases } = JSON.parse(fs.readFileSync(local, 'utf8'));

  it('agrees with every row of the engine fixture (the page-text rule)', () => {
    assert.ok(cases.length >= 80, `only ${cases.length} cases`);
    const wrong = cases
      .filter((c) => hasPageTextModifier(c.term, 'en', c.keywords) !== c.page)
      .map((c) => `"${c.term}" keywords ${JSON.stringify(c.keywords)}: want ${c.page}`);
    assert.deepEqual(wrong, []);
  });

  it('is byte-identical to the engine copy', { skip: !fs.existsSync(engineCopy) }, () => {
    assert.equal(fs.readFileSync(local, 'utf8'), fs.readFileSync(engineCopy, 'utf8'));
  });

  it('never filters other languages', () => {
    assert.equal(hasPageTextModifier('lernplan pdf', 'de', ['lernplan']), false);
    assert.equal(hasPageTextModifier('คู่มือ pdf', 'th', ['คู่มือ']), false);
  });

  it('hides the tester junk on a stored GEO analysis, keeps real terms and the target keywords', () => {
    const kw = 'generative engine optimization';
    const junk = ['generative engine optimization thing', 'generative engine optimization pdf', 'generative engine optimization book', 'generative engine optimization course'];
    // Topics the engine's full query rule would hide on page text (review round 1).
    const good = ['generative engine optimization tools', 'ai search visibility', 'geo content template', 'free plan', 'geo examples', 'near me'];
    const content = {
      targetKeywords: [kw, 'geo agency'],
      contentBrief: { language: 'en', terms: [...junk, ...good, 'seo agency'].map((term) => ({ term })) },
      benchmark: {
        keywords: [kw],
        avgWordCount: 1800,
        topNlpTerms: [...junk, ...good, 'geo agency', 'seo agency'].map((term) => ({ term, usageRange: { min: 1, recommended: 2, max: 4 } })),
      },
    };
    const served = servedBenchmark(content).topNlpTerms.map((t) => t.term);
    for (const j of junk) assert.ok(!served.includes(j), `${j} served`);
    for (const g of good) assert.ok(served.includes(g), `${g} hidden`);
    // A secondary target keyword is never hidden, and its words are the
    // topic ("agency" in "geo agency"), so "seo agency" is served too.
    assert.ok(served.includes('geo agency'));
    assert.ok(served.includes('seo agency'));
    const without = { ...content, targetKeywords: [kw] };
    assert.ok(!servedBenchmark(without).topNlpTerms.map((t) => t.term).includes('seo agency'));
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

  it('agrees with every heading and title row, and stripping twice changes nothing', () => {
    const wrong = [];
    for (const h of vectors.headings) {
      if (isChromeHeading(h.text, h.keywords) !== h.chrome) wrong.push(`heading "${h.text}" ${JSON.stringify(h.keywords || [])}: want ${h.chrome}`);
    }
    for (const t of vectors.titles) {
      const got = stripSiteName(t.title, t.url, t.keywords);
      if (got !== t.want) wrong.push(`title "${t.title}": got "${got}", want "${t.want}"`);
      const again = stripSiteName(got, t.url, t.keywords);
      if (again !== got) wrong.push(`title "${t.title}": not idempotent ("${got}" then "${again}")`);
    }
    assert.ok(vectors.headings.some((h) => h.keywords), 'keyword-aware rows present');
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

  // Review round 1: the engine screens thin pages over the whole crawl; the
  // stored top 5 of a new analysis are not screened again by their own median.
  it('pages the engine already screened are never dropped again', () => {
    const pages = [400, 1800, 2000, 2200, 2500].map((wordCount, i) => ({ url: `https://n${i}.example/x`, title: `Page ${i}`, wordCount, h2s: [], thinScreened: true }));
    assert.equal(servedCompetitorPages({ competitorPages: pages }).length, 5);
    // The same five stored before the engine screened them: the 400-word page goes.
    const legacy = pages.map(({ thinScreened, ...p }) => p); // eslint-disable-line no-unused-vars
    assert.equal(servedCompetitorPages({ competitorPages: legacy }).length, 4);
  });

  it('cleans for the article\'s target keywords: topic headings, pricing plans and brand titles stay', () => {
    const content = {
      targetKeywords: ['wordpress categories vs tags', 'wordpress comments'],
      benchmark: { keywords: ['wordpress categories vs tags'], topNlpTerms: [] },
      competitorPages: [
        { url: 'https://wordpress.example/docs/taxonomy', title: 'Categories vs tags | WordPress Example', wordCount: 1500, h2s: ['Categories', 'Tags', 'Comments', 'See also', 'Pro'], h3s: [], h4s: [] },
        { url: 'https://obsidian.md/', title: 'Obsidian - Sharpen your thinking', wordCount: 900, h2s: [], h3s: [], h4s: [] },
      ],
    };
    const served = servedCompetitorPages(content);
    // "vs" makes plan names sections of a comparison, so "Pro" stays as well.
    assert.deepEqual(served[0].h2s, ['Categories', 'Tags', 'Comments', 'Pro']);
    // The keyword names the site (WordPress) and the rest of the title does
    // not, so the site name stays; a home page keeps its whole title.
    assert.equal(served[0].title, 'Categories vs tags | WordPress Example');
    assert.equal(served[1].title, 'Obsidian - Sharpen your thinking');
    const other = servedCompetitorPages({ ...content, targetKeywords: ['seo audit'], benchmark: { keywords: ['seo audit'], topNlpTerms: [] } });
    assert.deepEqual(other[0].h2s, []);
    assert.equal(other[0].title, 'Categories vs tags');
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

describe('B119: the audit does not read image alt text as words', () => {
  const { blocksToText, auditWordCount } = require('../src/controllers/contentController');
  const blocks = [
    { type: 'h1', text: 'Cold brew ratio' },
    { type: 'p', text: 'Use one part coffee to eight parts water.' },
    // An older image block keeps its alt in text.
    { type: 'img', src: 'https://example.com/a.png', alt: 'A jar of cold brew on a wooden table in morning light', text: 'A jar of cold brew on a wooden table in morning light' },
  ];

  it('the audit markdown and its word count skip image blocks', () => {
    assert.equal(blocksToText(blocks), '# Cold brew ratio\n\nUse one part coffee to eight parts water.');
    assert.equal(auditWordCount(blocks), 3 + 8);
    assert.equal(auditWordCount([]), 0);
  });
});
