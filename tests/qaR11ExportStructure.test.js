'use strict';

/**
 * QA R11 (agency retest, "Meta & export" and "Editor"):
 * - a one-image article exported no loading="lazy": only a hero image in the
 *   intro loads at once now (fetchpriority="high"), every other one is lazy;
 * - no FAQPage: an FAQ written as headings (how the AI writes one) now gives
 *   FAQPage JSON-LD, with the FAQ block's items, as one item;
 * - a table-cell link typed without https:// exported as a relative link.
 *
 * The fixture is duplicated at
 * suparank/components/editor/__fixtures__/export-structure-r11.json
 * (separate repos): edit BOTH copies.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { renderBlocksHtml, contentToHtmlDoc, heroImageIndex } = require('../src/services/exportService');
const { faqPairs } = require('../src/services/exportJsonLd');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/exportStructure/export-structure-r11.json'), 'utf8'));
const ldBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const imgTags = (html) => html.match(/<img\b[^>]*>/g) || [];
const img = (src = 'https://cdn.test/a.png') => ({ type: 'img', text: '', src, alt: 'a' });

describe('shared fixture: hero image (parity with the editor)', () => {
  for (const c of fixture.hero) {
    it(c.name, () => assert.equal(heroImageIndex(c.blocks), c.hero));
  }
});

describe('shared fixture: FAQ pairs (parity with the editor)', () => {
  for (const c of fixture.faq) {
    it(c.name, () => assert.deepEqual(faqPairs(c.blocks), c.pairs));
  }
});

describe('exported images (QA R11)', () => {
  it('a one-image article whose image sits under a section heading loads it lazily', () => {
    const tags = imgTags(renderBlocksHtml([{ type: 'h1', text: 'T' }, { type: 'p', text: 'Intro.' }, { type: 'h2', text: 'Setup' }, img()]));
    assert.equal(tags.length, 1);
    assert.match(tags[0], / loading="lazy" decoding="async"/);
    assert.doesNotMatch(tags[0], /fetchpriority/);
  });

  it('a hero in the intro loads at once with high priority; later images are lazy', () => {
    const tags = imgTags(renderBlocksHtml([{ type: 'p', text: 'Intro.' }, img('https://cdn.test/hero.png'), { type: 'h2', text: 'A' }, img('https://cdn.test/b.png')]));
    assert.match(tags[0], / fetchpriority="high" decoding="async"/);
    assert.doesNotMatch(tags[0], /loading=/);
    assert.match(tags[1], / loading="lazy" decoding="async"/);
  });
});

describe('FAQPage and canonical in the archive HTML (QA R11)', () => {
  const blocks = [
    { type: 'h1', text: 'Best CRMs' },
    { type: 'p', text: 'Intro.' },
    { type: 'h2', text: 'Frequently asked questions' },
    { type: 'h3', text: 'Is HubSpot CRM free?' },
    { type: 'p', text: 'Yes, the core CRM is free.' },
  ];
  const content = { title: 'Best CRMs', publishedUrl: 'https://acme.com/blog/best-crms', blocks };

  it('an FAQ written as headings gives one FAQPage JSON-LD item', () => {
    const html = contentToHtmlDoc(content, blocks);
    const faq = ldBlocks(html).filter((l) => l['@type'] === 'FAQPage');
    assert.equal(faq.length, 1);
    assert.deepEqual(faq[0].mainEntity, [{ '@type': 'Question', name: 'Is HubSpot CRM free?', acceptedAnswer: { '@type': 'Answer', text: 'Yes, the core CRM is free.' } }]);
    assert.doesNotMatch(html, /itemscope|itemtype/);
  });

  it('has the canonical when the published URL is set', () => {
    assert.match(contentToHtmlDoc(content, blocks), /<link rel="canonical" href="https:\/\/acme\.com\/blog\/best-crms">/);
  });

  it('writes one <h1>: the article\'s own, else the title', () => {
    assert.equal(contentToHtmlDoc(content, blocks).match(/<h1>/g).length, 1);
    const noH1 = [{ type: 'p', text: 'Body.' }];
    assert.match(contentToHtmlDoc({ title: 'Plain', blocks: noH1 }, noH1), /<body>\n<h1>Plain<\/h1>\n<p>Body\.<\/p>/);
  });
});

describe('table-cell links (QA R11)', () => {
  const table = (cell) => [{ type: 'table', text: '', tableData: { headers: ['Tool'], rows: [[cell]] } }];

  it('a bare domain gets https://, like the link dialog', () => {
    assert.match(renderBlocksHtml(table('[Docs](example.com/page)')), /<td><a href="https:\/\/example\.com\/page" target="_blank" rel="noopener noreferrer">Docs<\/a><\/td>/);
    assert.match(renderBlocksHtml(table('[Site](www.example.co.uk)')), /href="https:\/\/www\.example\.co\.uk"/);
  });

  it('relative paths and anchors stay as typed; unsafe schemes stay text', () => {
    assert.match(renderBlocksHtml(table('[Plans](/pricing)')), /<td><a href="\/pricing">Plans<\/a><\/td>/);
    assert.match(renderBlocksHtml(table('[FAQ](#faq)')), /<td><a href="#faq">FAQ<\/a><\/td>/);
    assert.match(renderBlocksHtml(table('[x](javascript:alert(1))')), /<td>x<\/td>/);
    assert.match(renderBlocksHtml(table('[x](data:text/html,example.com)')), /<td>x<\/td>/);
  });
});
