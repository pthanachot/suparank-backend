/**
 * QA R10: the archive's HTML export carries a canonical only when the
 * article's address is known, schema.org Article JSON-LD, and FAQPage JSON-LD
 * when the FAQ block has a full question and answer. JSON-LD text can never
 * close its <script>. File names fold apostrophes and Latin accents.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { contentToHtmlDoc, slugify } = require('../src/services/exportService');
const { jsonForScript, canonicalUrlOf } = require('../src/services/exportJsonLd');

const ldBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));

const base = {
  title: 'Best CRM tools',
  description: 'A short guide.',
  updatedAt: new Date('2026-11-30T10:00:00Z'),
  language: 'en',
  blocks: [{ type: 'p', text: 'Hello.' }],
};

describe('archive HTML export head (QA R10)', () => {
  it('omits the canonical when no address is known, and never invents one', () => {
    const html = contentToHtmlDoc({ ...base });
    assert.doesNotMatch(html, /rel="canonical"/);
    assert.equal(canonicalUrlOf({ publishedUrl: 'javascript:alert(1)' }), '');
    assert.equal(canonicalUrlOf({ publishedUrl: 'example.com/x' }), '');
  });

  it('uses the published URL, else the optimized page, as the canonical', () => {
    const html = contentToHtmlDoc({ ...base, publishedUrl: 'https://acme.com/blog/crm', targetPageUrl: 'https://acme.com/old' });
    assert.match(html, /<link rel="canonical" href="https:\/\/acme\.com\/blog\/crm">/);
    assert.match(contentToHtmlDoc({ ...base, targetPageUrl: 'https://acme.com/old' }), /<link rel="canonical" href="https:\/\/acme\.com\/old">/);
  });

  it('adds Article JSON-LD with only known facts', () => {
    const [article, ...rest] = ldBlocks(contentToHtmlDoc({ ...base, publishedUrl: 'https://acme.com/crm' }));
    assert.equal(rest.length, 0, 'no FAQPage without an FAQ block');
    assert.deepEqual(article, {
      '@context': 'https://schema.org', '@type': 'Article', headline: 'Best CRM tools',
      description: 'A short guide.', dateModified: '2026-11-30T10:00:00.000Z',
      mainEntityOfPage: 'https://acme.com/crm', inLanguage: 'en',
    });
    assert.equal('author' in article, false);
  });

  it('adds FAQPage JSON-LD for full question and answer pairs only', () => {
    const blocks = [{ type: 'faq', faqItems: [
      { question: 'What is a CRM?', answer: 'A tool for customers.' },
      { question: 'Half item?', answer: '' },
    ] }];
    const lds = ldBlocks(contentToHtmlDoc({ ...base, blocks }, blocks));
    const faq = lds.find((l) => l['@type'] === 'FAQPage');
    assert.ok(faq);
    assert.deepEqual(faq.mainEntity, [{ '@type': 'Question', name: 'What is a CRM?', acceptedAnswer: { '@type': 'Answer', text: 'A tool for customers.' } }]);
  });

  it('JSON-LD cannot be broken out of with </script>', () => {
    const evil = '</script><script>alert(1)</script>';
    const blocks = [{ type: 'faq', faqItems: [{ question: evil, answer: evil }] }];
    const html = contentToHtmlDoc({ ...base, title: evil, description: evil, blocks }, blocks);
    const head = html.slice(0, html.indexOf('</head>'));
    assert.doesNotMatch(head, /<script>alert/);
    const lds = ldBlocks(html);
    assert.equal(lds[0].headline, evil);
    assert.equal(lds[1].mainEntity[0].name, evil);
    assert.equal(jsonForScript({ a: '<&>\u2028' }), '{"a":"\\u003c\\u0026\\u003e\\u2028"}');
  });
});

describe('archive file-name slugs (QA R10)', () => {
  it("joins apostrophes and folds Latin accents", () => {
    assert.equal(slugify("CRM's best tools"), 'crms-best-tools');
    assert.equal(slugify('CRM’s guide'), 'crms-guide');
    assert.equal(slugify('Ünïcode Straße'), 'unicode-strasse');
    assert.equal(slugify('สวัสดี'), 'untitled');
  });
});
