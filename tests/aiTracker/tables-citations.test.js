/**
 * AI Tracker UX audit (Dec 2026), tables lane.
 *
 * M5: "Your pages cited" is the number of DIFFERENT own pages the answers
 * link to; "Answers citing you" counts answers that link to the site at least
 * once. The old per-answer sum (`totalCitationCount`) keeps its meaning.
 * M1: competitor rows carry `previousVisibility` (null = new to the answers).
 *
 * Pure: no DB, no network. Run:
 *   node --test tests/aiTracker/tables-citations.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { citationPageKey, ownCitationTotals } = require('../../src/services/aiTrackerCitations');
const { __test } = require('../../src/controllers/aiTrackerController');
const { computeMetrics, pooledMetrics, formatCompetitors } = __test;

const DOMAIN = 'pipedrive.com';
const answer = (urls, extra = {}) => ({ platformId: 'chatgpt', mentioned: true, cited: urls.length > 0, citedUrls: urls, ...extra });

describe('citationPageKey', () => {
  it('one key per page: tracking, ref, www, trailing slash and case do not matter', () => {
    const k = citationPageKey('https://www.pipedrive.com/en/CRM/?utm_source=openai');
    assert.equal(k, 'pipedrive.com/en/crm');
    assert.equal(citationPageKey('https://pipedrive.com/en/crm?ref=chatgpt'), k);
    assert.equal(citationPageKey('https://pipedrive.com/en/crm#pricing'), k);
  });

  it('keeps real query pairs and "#/" routes', () => {
    assert.equal(citationPageKey('https://pipedrive.com/a?id=2&utm_medium=x'), 'pipedrive.com/a?id=2');
    assert.equal(citationPageKey('https://pipedrive.com/#/pricing'), 'pipedrive.com#/pricing');
  });
});

describe('ownCitationTotals (M5)', () => {
  // Answer A cites own pages a, b, c. Answer B cites c, d, e, a lookalike
  // host and a utm copy of a. Unique own pages 5; per-answer sum 6.
  const platforms = [
    answer(['https://pipedrive.com/a', 'https://pipedrive.com/b', 'https://blog.pipedrive.com/c']),
    answer([
      'https://blog.pipedrive.com/c', 'https://pipedrive.com/d', 'https://www.pipedrive.com/e/',
      'https://realpipedrive.com/x', 'https://g2.com/products/pipedrive.com-review',
      'https://pipedrive.com/a?utm_source=perplexity',
    ], { platformId: 'perplexity' }),
    answer([], { platformId: 'gemini', mentioned: false }),
    answer(['https://pipedrive.com/z'], { platformId: 'claude', error: true }),
  ];

  it('counts each own page once, subdomains included, lookalikes not', () => {
    assert.deepEqual(ownCitationTotals(platforms, DOMAIN), { ownPagesCited: 5, answersCitingYou: 2, answersMeasured: 3 });
  });

  it('no domain: nothing is yours, answers are still measured', () => {
    assert.deepEqual(ownCitationTotals(platforms, null), { ownPagesCited: 0, answersCitingYou: 0, answersMeasured: 3 });
  });

  it('pooledMetrics and computeMetrics carry the new fields next to the old sum', () => {
    const results = [{ promptId: 'p1', platforms: platforms.slice(0, 2) }, { promptId: 'p2', platforms: platforms.slice(2) }];
    const pooled = pooledMetrics(results, [], DOMAIN);
    assert.equal(pooled.ownPagesCited, 5);
    assert.equal(pooled.answersCitingYou, 2);
    assert.equal(pooled.answersMeasured, 3);
    assert.equal(pooled.totalCitationCount, 7, 'the per-answer sum keeps its old meaning (3 + 4)');
    const m = computeMetrics({ results, competitorResults: [] }, 2, null, DOMAIN);
    assert.equal(m.ownPagesCited, 5);
    assert.equal(m.answersCitingYou, 2);
  });
});

describe('formatCompetitors previousVisibility (M1)', () => {
  const latest = { competitorResults: [
    { name: 'HubSpot', visibility: 80, mentions: 31, citations: 0 },
    { name: 'Attio', visibility: 40, mentions: 4, citations: 1 },
  ] };

  it('null for a brand the previous scan did not name; its value otherwise', () => {
    const prev = { competitorResults: [{ name: 'HubSpot', visibility: 70, mentions: 29, citations: 0 }] };
    const rows = formatCompetitors(latest, prev, DOMAIN);
    const hub = rows.find((r) => r.name === 'HubSpot');
    const attio = rows.find((r) => r.name === 'Attio');
    assert.equal(hub.previousVisibility, 70);
    assert.equal(hub.visibilityDelta, 10);
    assert.equal(attio.previousVisibility, null, 'new to the answers');
    assert.equal(attio.visibilityDelta, 40, 'the old field keeps its meaning for older clients');
  });

  it('absent when there is no earlier scan to compare with', () => {
    const rows = formatCompetitors(latest, null, DOMAIN);
    assert.ok(rows.every((r) => !('previousVisibility' in r)));
  });
});
