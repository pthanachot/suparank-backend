/**
 * AI Tracker bug report v3 (19 Dec 2026), lane B: M4 (non-brands picked up as
 * competitors). On "What is AceQuiz?", "Who Wants to Be a Millionaire?" (from
 * an AI Overviews note about an unrelated trivia game) and "Cornell" (the
 * note-taking method) were listed as competitors. The deterministic filter
 * (aiTrackerCompetitorFilter, through the scan engine's nonCompetitorReason)
 * applies at parse time (parseAnalyzerOutput -> rankByAnswerText) and at read
 * time (aiTrackerView.normalizeScansInPlace -> isNonCompetitorBrand). Real
 * competitors (Quizlet, Anki, Knowt, NotebookLM, HubSpot, Salesforce) stay.
 *
 * Run: node --test tests/aiTracker/competitor-filter.v3.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const engine = require('../../src/services/aiTrackerScanEngine');
const filter = require('../../src/services/aiTrackerCompetitorFilter');
const view = require('../../src/services/aiTrackerView');

const { parseAnalyzerOutput, buildAnalyzerPrompt } = engine.__test;

// The tester's note (report-v3.md, M4), verbatim, and the answer around it.
const NOTE = "'The Ace Quiz' also refers to an unrelated casual trivia mobile game ... modeled after Who Wants to Be a Millionaire?";
const NOTE_FULL = "'The Ace Quiz' also refers to an unrelated casual trivia mobile game available on Android and iOS, modeled after Who Wants to Be a Millionaire?";
const NOTE_SPLIT = "'The Ace Quiz' also refers to an unrelated casual trivia mobile game. It is modeled after Who Wants to Be a Millionaire.";
const ANSWER = [
  'AceQuiz (acequiz.ai) is an AI-powered study and exam-prep platform that turns lecture notes into practice quizzes.',
  'It works well with the Cornell note-taking method: upload your Cornell notes and AceQuiz builds questions from the cues.',
  'Popular alternatives include Quizlet, Anki, Knowt and NotebookLM.',
  NOTE,
].join('\n\n');

const analyzerJson = (names) => JSON.stringify({ brands: names.map((name) => ({ name, mentions: 1 })), citationUrls: [], sentiment: { label: 'positive', score: 80 } });

describe('M4: deterministic competitor filter', () => {
  it('a question is not a brand ("Who Wants to Be a Millionaire?")', () => {
    assert.equal(filter.isQuestionName('Who Wants to Be a Millionaire?'), true);
    assert.equal(filter.nameReason('Who Wants to Be a Millionaire?'), 'not_a_brand');
    assert.equal(filter.nameReason('Quizlet'), null);
  });

  it('every occurrence in an "also refers to / unrelated" note: set apart (tester note, full and split forms)', () => {
    for (const note of [NOTE, NOTE_FULL, NOTE_SPLIT]) {
      const answer = `AceQuiz is an AI study platform.\n\n${note}`;
      const prose = engine.__test.answerProse(answer);
      const name = 'Who Wants to Be a Millionaire';
      const at = prose.indexOf(name);
      assert.ok(at >= 0);
      assert.equal(filter.proseReason(prose, [{ at, len: name.length }]), 'set_apart', note);
    }
    for (const cue of ['is not to be confused with Ace Quiz Pro, a trivia app', 'is not affiliated with Ace Quiz Pro', 'Ace Quiz Pro is a different company']) {
      const prose = `AceQuiz ${cue}.`;
      const at = prose.indexOf('Ace Quiz Pro');
      assert.equal(filter.proseReason(prose, [{ at, len: 12 }]), 'set_apart', cue);
    }
  });

  it('every occurrence a method ("Cornell notes", "the Cornell note-taking method", "Feynman technique")', () => {
    const prose = engine.__test.answerProse(ANSWER);
    const offs = [];
    let i = -1;
    while ((i = prose.indexOf('Cornell', i + 1)) >= 0) offs.push({ at: i, len: 7 });
    assert.equal(offs.length, 2);
    assert.equal(filter.proseReason(prose, offs), 'method');
    const f = 'Use the Feynman technique, then the Leitner system.';
    assert.equal(filter.proseReason(f, [{ at: f.indexOf('Feynman'), len: 7 }]), 'method');
    assert.equal(filter.proseReason(f, [{ at: f.indexOf('Leitner'), len: 7 }]), 'method');
  });

  it('a name named once as an option is kept (every occurrence must match)', () => {
    const p = 'Cornell notes work, but Cornell is also a study app here.';
    const offs = [{ at: 0, len: 7 }, { at: p.indexOf('Cornell is'), len: 7 }];
    assert.equal(filter.proseReason(p, offs), null);
  });

  it('the ignore list (contract 5 ignoreNames), read defensively', () => {
    assert.equal(filter.isIgnoredName('The Ace Quiz', ['the ace quiz']), true);
    assert.equal(filter.isIgnoredName('Ace Quiz', ['The Ace Quiz']), true);
    assert.equal(filter.isIgnoredName('Quizlet', ['The Ace Quiz']), false);
    assert.equal(filter.isIgnoredName('Quizlet', undefined), false);
    assert.equal(filter.isIgnoredName('Quizlet', 'Quizlet'), false);
    assert.equal(engine.isNonCompetitorBrand('Knowt', ANSWER, { ownBrand: 'AceQuiz', ignoreNames: ['Knowt'] }), true);
    assert.equal(engine.isNonCompetitorBrand('Knowt', ANSWER, { ownBrand: 'AceQuiz', ignoreNames: null }), false);
  });
});

describe('M4: parse time (parseAnalyzerOutput)', () => {
  it('"What is AceQuiz?": the game title and the method are dropped, the real competitors stay in text order', () => {
    const raw = analyzerJson(['AceQuiz', 'Cornell', 'Quizlet', 'Anki', 'Knowt', 'NotebookLM', 'Who Wants to Be a Millionaire?']);
    const a = parseAnalyzerOutput(raw, 'AceQuiz', 'acequiz.ai', ANSWER);
    assert.deepEqual(a.brandRanking.map((b) => b.brandName), ['AceQuiz', 'Quizlet', 'Anki', 'Knowt', 'NotebookLM']);
    const reasons = Object.fromEntries(a.excludedBrands.map((x) => [x.name, x.reason]));
    assert.equal(reasons['Who Wants to Be a Millionaire?'], 'not_a_brand');
    assert.equal(reasons.Cornell, 'method');
    assert.equal(a.rank, 1);
    assert.equal(a.rankTotal, 5);
  });

  it('without the question mark the note still drops it; without answer text a question name is still dropped', () => {
    const a = parseAnalyzerOutput(analyzerJson(['AceQuiz', 'Who Wants to Be a Millionaire']), 'AceQuiz', 'acequiz.ai', `AceQuiz is a study app.\n\n${NOTE_FULL}`);
    assert.deepEqual(a.brandRanking.map((b) => b.brandName), ['AceQuiz']);
    const b = parseAnalyzerOutput(analyzerJson(['Quizlet', 'Who Wants to Be a Millionaire?']), 'AceQuiz', 'acequiz.ai', null);
    assert.deepEqual(b.brandRanking.map((x) => x.brandName), ['Quizlet']);
  });

  it('real competitors are never dropped (CRM answers)', () => {
    const crm = 'HubSpot is the easiest all-rounder, Salesforce suits large teams, and Pipedrive has the simplest pipeline system for small teams. Salesforce has a different pricing model.';
    const a = parseAnalyzerOutput(analyzerJson(['HubSpot', 'Salesforce', 'Pipedrive']), 'Pipedrive', 'pipedrive.com', crm);
    assert.deepEqual(a.brandRanking.map((b) => b.brandName), ['HubSpot', 'Salesforce', 'Pipedrive']);
    const study = 'Anki uses a spaced repetition system; Quizlet has games; Knowt imports notes; NotebookLM summarises sources.';
    const s = parseAnalyzerOutput(analyzerJson(['Anki', 'Quizlet', 'Knowt', 'NotebookLM']), 'AceQuiz', 'acequiz.ai', study);
    assert.deepEqual(s.brandRanking.map((b) => b.brandName), ['Anki', 'Quizlet', 'Knowt', 'NotebookLM']);
  });
});

describe('M4: read time (stored scans)', () => {
  it('normalizeScansInPlace drops the stored non-brands and recounts the place', () => {
    const p = {
      platformId: 'ai_overview',
      aiResponse: ANSWER,
      mentioned: true,
      rank: 1,
      rankTotal: 7,
      brandRanking: [
        { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 2 },
        { brandName: 'Cornell', isTargetBrand: false, mentionCount: 2 },
        { brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Anki', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Knowt', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'NotebookLM', isTargetBrand: false, mentionCount: 1 },
        { brandName: 'Who Wants to Be a Millionaire?', isTargetBrand: false, mentionCount: 1 },
      ],
    };
    view.normalizeScansInPlace([{ results: [{ platforms: [p] }] }], 'AceQuiz');
    assert.deepEqual(p.brandRanking.map((b) => b.brandName), ['AceQuiz', 'Quizlet', 'Anki', 'Knowt', 'NotebookLM']);
    assert.equal(p.rankTotal, 5);
  });

  it('the competitor table never lists a stored question name, also without the answer text', () => {
    const results = [{ platforms: [{ platformId: 'ai_overview', mentioned: true, brandRanking: [
      { brandName: 'AceQuiz', isTargetBrand: true, mentionCount: 1 },
      { brandName: 'Quizlet', isTargetBrand: false, mentionCount: 1 },
      { brandName: 'Who Wants to Be a Millionaire?', isTargetBrand: false, mentionCount: 1 },
    ] }] }];
    const names = engine.aggregateCompetitors(results, 'AceQuiz').competitorResults.map((c) => c.name || c.brandName);
    assert.ok(names.includes('Quizlet'));
    assert.ok(!names.some((n) => /Millionaire/.test(n)));
  });
});

describe('M4: analyzer prompt guidance (additive)', () => {
  it('both prompts say what a brand is and what is not one', () => {
    const single = buildAnalyzerPrompt('AceQuiz is a study app.', 'What is AceQuiz?', 'AceQuiz', 'acequiz.ai');
    const { system } = engine.buildBatchAnalyzerPrompt([{ id: 'A1', engine: 'gemini', text: 'x' }], 'What is AceQuiz?', 'AceQuiz', 'acequiz.ai');
    for (const text of [single, system]) {
      assert.match(text, /a brand is a company, product, app or service/i);
      assert.match(text, /methods or techniques/);
      assert.match(text, /games, TV shows or films, people, universities or places, generic categories/);
      assert.match(text, /also refers to/);
      // The production rules are still there.
      assert.match(text, /publishers, review sites, media outlets/);
    }
  });
});

// ─── Independent review of lane B (v3) ─────────────────────────────────────
describe('review: M4 never drops a real competitor', () => {
  const reason = (name, prose, own = 'AceQuiz') => engine.__test.nonCompetitorReason(name, prose, own);

  it('a competitor in the same sentence as a set-apart cue, but before it, stays', () => {
    const p = 'AceQuiz turns notes into quizzes. Quizlet is also popular, and Anki also refers to spaced repetition flashcards for many students.';
    assert.equal(reason('Quizlet', p), null);
    assert.equal(reason('Anki', p), null);
    const n = 'Notion is a workspace app, not to be confused with Notion Capital, a VC firm.';
    assert.equal(reason('Notion', n, 'Pipedrive'), null);
    assert.equal(reason('Notion Capital', n, 'Pipedrive'), 'set_apart');
  });

  it('"unrelated" as a lead-in is not a set-apart note; as a description it is', () => {
    const p = 'Quizlet is great for flashcards. Unrelated to pricing, Anki is the best for spaced repetition.';
    assert.equal(reason('Anki', p), null);
    const note = `AceQuiz is an AI study platform.\n\n${NOTE}`;
    assert.equal(reason('Who Wants to Be a Millionaire', note), 'set_apart');
  });

  it('a name with a stray "?" is not a question title; real question titles are', () => {
    assert.equal(filter.isQuestionName('Notion?'), false);
    assert.equal(filter.isQuestionName('"Quizlet?"'), false);
    assert.equal(filter.isQuestionName('Who Wants to Be a Millionaire?'), true);
    assert.equal(filter.isQuestionName('Are You Smarter Than a 5th Grader?'), true);
    const a = parseAnalyzerOutput(analyzerJson(['Notion?', 'Quizlet']), 'AceQuiz', 'acequiz.ai', 'Try Notion? Many students use Notion and Quizlet.');
    assert.ok(a.brandRanking.some((b) => /Notion/.test(b.brandName)));
  });

  it('CRM brands named plainly stay (Close, Monday.com, Notion, HubSpot, Salesforce)', () => {
    const crm = 'The best CRMs are HubSpot, Salesforce, Monday.com, Notion and Close. Close is also a strong pick for calling teams. Its Close system of sequences is popular. Pipedrive is unrelated to Close in pricing.';
    for (const n of ['HubSpot', 'Salesforce', 'Monday.com', 'Notion', 'Close']) assert.equal(reason(n, crm, 'Pipedrive'), null, n);
    const also = 'Quizlet also offers a free plan. Anki is also popular with medical students. Knowt is a free alternative.';
    for (const n of ['Quizlet', 'Anki', 'Knowt']) assert.equal(reason(n, also), null, n);
  });

  it('the tester\'s AceQuiz answer: the game title and Cornell go, Quizlet / Anki / Knowt / NotebookLM stay', () => {
    const raw = analyzerJson(['AceQuiz', 'Cornell', 'Quizlet', 'Anki', 'Knowt', 'NotebookLM', 'Who Wants to Be a Millionaire?']);
    const a = parseAnalyzerOutput(raw, 'AceQuiz', 'acequiz.ai', ANSWER);
    assert.deepEqual(a.brandRanking.map((b) => b.brandName), ['AceQuiz', 'Quizlet', 'Anki', 'Knowt', 'NotebookLM']);
  });
});
