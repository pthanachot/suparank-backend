'use strict';
// QA R11 (retest section 4, research panel): marketing and call-to-action
// headings from competitor pages ("Get Your Free Demo" x2, "Trusted by over
// 306,000 customers in 135+ countries") were still served as outline
// headings. The rows also live in the shared fixture
// (tests/fixtures/competitorChrome/cases.json, the engine's
// internal/crawler/testdata/chrome_vectors.json); this file pins the
// retest's own page as it is served from a stored analysis.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { isChromeHeading, servedCompetitorPages } = require('../src/services/termPhraseGate');

const KEYWORD = 'best crm for small business';

describe('QA R11: CTA and social-proof competitor headings', () => {
  it('drops the retest headings from a stored competitor page, keeps the topic headings', () => {
    const content = {
      targetKeywords: [KEYWORD],
      competitorPages: [{
        url: 'https://www.example-crm.com/blog/best-crm',
        title: 'Best CRM for Small Business',
        wordCount: 2400,
        h1s: ['Best CRM for Small Business'],
        h2s: [
          'What is a CRM?',
          'Get Your Free Demo',
          'Trusted by over 306,000 customers in 135+ countries',
          'How to choose a CRM',
          'Get Your Free Demo',
          'Book a demo',
          'Start your free trial',
          'Stay up to date',
        ],
        h3s: ['HubSpot CRM', 'Start your 14-day free trial today', 'Loved by 10,000+ teams'],
        h4s: [],
      }],
    };
    const [page] = servedCompetitorPages(content);
    assert.deepEqual(page.h2s, ['What is a CRM?', 'How to choose a CRM']);
    assert.deepEqual(page.h3s, ['HubSpot CRM']);
  });

  it('keeps demo and trial headings when the keyword is about demos or trials', () => {
    assert.equal(isChromeHeading('Get a free trial of Microsoft 365', ['microsoft 365 free trial']), false);
    assert.equal(isChromeHeading('Get your free demo', ['how to run a software demo']), false);
    assert.equal(isChromeHeading('Get your free demo', [KEYWORD]), true);
  });

  it('keeps article sections that only look like a pitch', () => {
    for (const h of [
      'Try a demo account first',
      'Start a clinical trial',
      'Get your free credit report',
      'Used by doctors for decades',
      'Join the waitlist',
      'Why customers trust HubSpot',
      'Getting started',
      // Review: "used by", "backed by" and "join" need a count of people.
      'Join 2 tables in SQL',
      'Used by 2 processes',
      'Used by companies like Spotify',
      'Backed by industry research',
    ]) {
      assert.equal(isChromeHeading(h, [KEYWORD]), false, h);
    }
  });
});
