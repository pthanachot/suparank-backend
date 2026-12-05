/**
 * QA R10: slug parity between Express (src/services/contextFs/slug.js) and the
 * writing engine (writing-engine/internal/slug). The fixture is duplicated at
 * writing-engine/internal/slug/testdata/slug-parity-cases.json and checked
 * there by TestSharedSlugParityFixture: keep both copies identical.
 *
 * Covers the R10 slug fixes: an apostrophe joins ("CRM's" -> "crms"), Latin
 * accents fold to base letters ("Ünïcode" -> "unicode"), other scripts are
 * dropped as before, and the 80-unit heading cut counts like JS .slice.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const slug = require('../src/services/contextFs/slug');

const FIXTURE = path.join(__dirname, 'fixtures', 'slug', 'parity-cases.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

test('the engine copy of the fixture is identical (when the engine repo is present)', (t) => {
  const engineCopy = path.join(__dirname, '..', '..', 'writing-engine', 'internal', 'slug', 'testdata', 'slug-parity-cases.json');
  if (!fs.existsSync(engineCopy)) return t.skip('engine repo not checked out next to the backend');
  assert.equal(fs.readFileSync(engineCopy, 'utf8'), fs.readFileSync(FIXTURE, 'utf8'));
});

for (const c of fixture.blockHeadingSlug) {
  test(`blockHeadingSlug ${JSON.stringify(c.input.slice(0, 40))}`, () => {
    assert.equal(slug.blockHeadingSlug(c.input), c.want);
  });
}

for (const c of fixture.slugify) {
  test(`slugify ${JSON.stringify(c.input.slice(0, 20))}`, () => {
    assert.equal(slug.slugify(c.input), c.want);
  });
}

test('apostrophes join and Latin accents fold', () => {
  assert.equal(slug.slugify("CRM's guide"), 'crms-guide');
  assert.equal(slug.slugify('CRM’s guide'), 'crms-guide');
  assert.equal(slug.slugify('ünïcode'), 'unicode');
  assert.equal(slug.slugify('Straße Ærø'), 'strasse-aero');
});

test('other scripts are untouched by the Latin fold (dropped by the ASCII filter as before)', () => {
  // ำ (SARA AM) has a compatibility decomposition: a whole-string NFKD
  // would change Thai text. Only Latin runs are decomposed.
  assert.equal(slug.foldLatin('การทำ SEO'), 'การทำ SEO');
  assert.equal(slug.foldLatin('ガイド'), 'ガイド');
  assert.equal(slug.slugify('การทำ SEO'), 'seo');
});
