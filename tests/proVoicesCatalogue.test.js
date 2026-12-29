'use strict';

/**
 * Custom Voice (Dec 2026): the catalogue of pro voices, config/proVoices.
 *  - The loader: one broken or missing file is left out with one log line and
 *    never stops the server.
 *  - The real 15 files: every field and every writing limit. The loader checks
 *    only the shape, so this is where a voice that is off is caught.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const catalogue = require('../src/config/proVoices');
const BrandVoice = require('../src/models/BrandVoice');
const { normalizeVoiceSettings } = require('../src/controllers/brandVoiceController')._test;
const { checkVoiceOutput, findWords } = require('../src/services/voiceOutputCheck');
const { sessionVoicePayload } = require('../src/services/sessionVoice');
const { asVoice } = require('../src/services/proVoice');

const words = (text) => text.trim().split(/\s+/).length;

function fixture(slug, over = {}) {
  return {
    slug,
    name: `Voice ${slug}`,
    role: 'Example writer',
    group: 'Business',
    promise: 'Says one thing well.',
    bestFor: ['Long reads', 'Short notes', 'News posts'],
    traits: ['Calm', 'Exact', 'Warm'],
    rules: ['Opens with the fact.', 'Uses short words.', 'Shows the sum.', 'Ends on the next step.'],
    notFor: 'Legal text.',
    settings: {
      formality: 40, warmth: 50, humor: 20, technicality: 30, perspective: 'you', sentenceStyle: 'mixed',
      formattingHabits: ['short-paragraphs'], useWords: [], avoidWords: ['synergy', 'delve', 'leverage'],
    },
    sample: 'A short sample.',
    guide: 'A short guide.',
    ...over,
  };
}

/* ── The loader ───────────────────────────────────────────────────────── */

test('the loader keeps the given order and freezes every entry', () => {
  const { entries, leftOut } = catalogue._test.loadCatalogue(['b', 'a'], (slug) => fixture(slug));
  assert.deepStrictEqual(entries.map((e) => e.slug), ['b', 'a']);
  assert.deepStrictEqual(leftOut, []);
  assert.throws(() => { entries[0].settings.avoidWords.push('x'); }, TypeError);
  assert.throws(() => { entries[0].name = 'x'; }, TypeError);
});

test('a missing, crashing or broken file is left out and the others stay', () => {
  const files = {
    good: fixture('good'),
    wrongSlug: fixture('other'),
    noGuide: fixture('noGuide', { guide: '  ' }),
    badTone: fixture('badTone', { settings: { ...fixture('x').settings, humor: 140 } }),
    badList: fixture('badList', { settings: { ...fixture('x').settings, avoidWords: ['one'] } }),
    badGroup: fixture('badGroup', { group: 'Other' }),
    empty: null,
  };
  const read = (slug) => {
    if (slug === 'crash') throw new SyntaxError('Unexpected token');
    if (slug === 'absent') throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' });
    return files[slug];
  };
  const { entries, leftOut } = catalogue._test.loadCatalogue([...Object.keys(files), 'crash', 'absent'], read);
  assert.deepStrictEqual(entries.map((e) => e.slug), ['good']);
  const why = Object.fromEntries(leftOut.map((l) => [l.slug, l.why]));
  assert.match(why.wrongSlug, /slug is not the file name/);
  assert.match(why.noGuide, /guide is empty/);
  assert.match(why.badTone, /humor is not a whole number/);
  assert.match(why.badList, /avoidWords needs 3 to 12/);
  assert.match(why.badGroup, /unknown group/);
  assert.strictEqual(why.empty, 'no entry');
  assert.match(why.crash, /does not load \(Unexpected token\)/);
  assert.strictEqual(why.absent, 'no file');
});

test('get answers null for anything that is not a known slug', () => {
  for (const bad of [undefined, null, '', 'no-such-voice', '__proto__', 'constructor', {}, 3]) {
    assert.strictEqual(catalogue.get(bad), null);
  }
});

test('publicView holds everything but the guide, and copies the lists', () => {
  const entry = fixture('one');
  const view = catalogue.publicView(entry);
  assert.strictEqual(view.id, 'pro:one');
  assert.strictEqual('guide' in view, false);
  assert.deepStrictEqual(Object.keys(view).sort(),
    [...Object.keys(entry).filter((k) => k !== 'guide'), 'id'].sort());
  view.settings.avoidWords.push('changed');
  assert.strictEqual(entry.settings.avoidWords.length, 3);
});

/* ── The real files ───────────────────────────────────────────────────── */

test('all 15 pro voices load, in order, with their own slug and name', () => {
  assert.strictEqual(catalogue.SLUGS.length, 15);
  assert.deepStrictEqual(catalogue._test.leftOut, []);
  assert.deepStrictEqual(catalogue.list().map((e) => e.slug), [...catalogue.SLUGS]);
  assert.strictEqual(new Set(catalogue.list().map((e) => e.name.toLowerCase())).size, 15);
  assert.strictEqual(new Set(catalogue.list().map((e) => e.role.toLowerCase())).size, 15);
  // Every filter of the gallery has a voice.
  assert.deepStrictEqual([...new Set(catalogue.list().map((e) => e.group))].sort(), [...catalogue.GROUPS].sort());
  // No voice file waits outside the list.
  const files = fs.readdirSync(path.join(__dirname, '../src/config/proVoices')).filter((f) => f !== 'index.js').sort();
  assert.deepStrictEqual(files, catalogue.SLUGS.map((s) => `${s}.js`).sort());
});

for (const slug of catalogue.SLUGS) {
  test(`pro voice ${slug}: every field and limit`, () => {
    const e = catalogue.get(slug);
    assert.ok(e, 'the file loads');
    assert.deepStrictEqual(Object.keys(e).sort(),
      ['slug', 'name', 'role', 'group', 'promise', 'bestFor', 'traits', 'rules', 'notFor', 'settings', 'sample', 'guide'].sort());

    // Card and details.
    assert.ok([...e.name].length <= 53, 'the name leaves room for " copy 2" in 60 characters');
    assert.ok(words(e.promise) < 12, `promise: ${words(e.promise)} words`);
    for (const b of e.bestFor) assert.ok(words(b) >= 2 && words(b) <= 4, `bestFor: "${b}"`);
    for (const t of e.traits) assert.ok(words(t) <= 2, `trait: "${t}"`);
    assert.strictEqual(new Set(e.traits).size, e.traits.length);
    assert.ok(!/\n/.test(e.notFor));

    // Settings, as the model and a save take them.
    const s = e.settings;
    const invalid = new BrandVoice({ workspace: '64b0000000000000000000ff', createdBy: '64b0000000000000000000fe', name: e.name, settings: s }).validateSync();
    assert.strictEqual(invalid, undefined);
    const saved = normalizeVoiceSettings({}, s);
    assert.strictEqual(saved.error, undefined);
    assert.deepStrictEqual(saved.settings.useWords, [...s.useWords]);
    assert.deepStrictEqual(saved.settings.avoidWords, [...s.avoidWords]);
    const use = new Set(s.useWords.map((w) => w.toLowerCase()));
    assert.deepStrictEqual(s.avoidWords.filter((w) => use.has(w.toLowerCase())), []);

    // The sample keeps the voice's own rules, by the check the product runs.
    assert.ok(words(e.sample) >= 90 && words(e.sample) <= 130, `sample: ${words(e.sample)} words`);
    const check = checkVoiceOutput(e.sample, s);
    assert.deepStrictEqual(check.bannedFound, []);
    assert.deepStrictEqual(check.perspective.offPerspective, []);
    assert.strictEqual(check.sentences.ok, true, `sample: ${check.sentences.avgWords} words a sentence, style ${s.sentenceStyle}`);

    // The guide.
    assert.ok(words(e.guide) >= 400 && words(e.guide) <= 700, `guide: ${words(e.guide)} words`);
    // The writing engine cuts the voice of an inline edit at 4,000 bytes.
    assert.ok(Buffer.byteLength(e.guide) <= 3900, `guide: ${Buffer.byteLength(e.guide)} bytes`);
    assert.deepStrictEqual(findWords(e.guide, s.avoidWords, { perspective: s.perspective }).map((h) => h.word), []);
    assert.match(e.guide, /\bnever\b[\s\S]*\binvent/i, 'the guide forbids invented facts');
    // The engine reads this title as a writer, and a wish for British spelling as an order to respell the article.
    assert.doesNotMatch(e.guide, /# *(Writer Avatar|Brand Voice Guide)/i);
    assert.doesNotMatch(e.guide, /\b(British|UK|American) (English|spelling)\b/i);

    // Nothing hints at a model for the voice, and the house style holds.
    const all = JSON.stringify(e);
    assert.doesNotMatch(all, /[\u2012-\u2015]/, 'no long dashes');
    assert.doesNotMatch(all, /\b(inspired by|modell?ed on|based on the (work|style)|in the style of|endorsed|as seen in)\b/i);
    assert.ok(!e.guide.includes(e.name), 'the AI is never told to be a named person');
    assert.ok(!e.guide.includes(e.name.split(' ')[0]), 'nor by first name');
  });
}

test('the pushed text of every pro voice opens with its guide, whole inside the first 4,000 bytes', () => {
  for (const e of catalogue.list()) {
    const { content, rules } = sessionVoicePayload(asVoice(e, 'ws'), null);
    const first = Buffer.from(content).subarray(0, 4000).toString('utf8');
    assert.ok(first.includes(e.guide.trim()), `${e.slug}: the guide is cut in an inline edit`);
    assert.strictEqual(rules.voiceName, e.name);
    assert.deepStrictEqual(rules.avoidWords, [...e.settings.avoidWords]);
  }
});

test('the 15 samples are about different things', () => {
  const openings = catalogue.list().map((e) => e.sample.split(/\s+/).slice(0, 4).join(' ').toLowerCase());
  assert.strictEqual(new Set(openings).size, openings.length);
});
