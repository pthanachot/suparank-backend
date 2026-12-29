'use strict';

/**
 * Pro voices (Custom Voice, Dec 2026): 15 ready-made writing voices for paid
 * plans. A static catalogue, one file per voice in this folder. All text is
 * our own. The names are invented: a voice describes a way of writing, never
 * a real person.
 *
 * One entry:
 *   { slug, name, role, group, promise, bestFor[3], traits[3..5], rules[4..6],
 *     notFor, settings, sample, guide }
 * `settings` has the shape of BrandVoice.settings. `guide` is what the writing
 * AI reads (services/brandVoiceMarkdown.generateProVoiceMarkdown); it never
 * leaves the server, so publicView leaves it out.
 *
 * Every entry is checked once, here, at load. A missing or broken entry is
 * left out with one log line, so one bad file never stops the server. The
 * tests check the same files with the writing limits on top
 * (tests/proVoicesCatalogue.test.js).
 *
 * To add a voice: write the file, then add its slug to SLUGS (the order here
 * is the order of the gallery). Never rename or reuse a slug: workspaces and
 * articles store 'pro:<slug>'.
 */

const SLUGS = Object.freeze([
  'markets-columnist',
  'seo-teacher',
  'tech-strategist',
  'conversion-copywriter',
  'marketing-editor',
  'feature-writer',
  'science-reporter',
  'money-coach',
  'habits-writer',
  'startup-essayist',
  'classic-ad-writer',
  'product-tester',
  'health-editor',
  'food-writer',
  'developer-explainer',
]);

/** The filter of the gallery. */
const GROUPS = Object.freeze(['Business', 'Marketing', 'Stories', 'Explain', 'Advice']);

const SLIDERS = ['formality', 'warmth', 'humor', 'technicality'];
const PERSPECTIVES = ['you', 'we', 'they'];
const SENTENCE_STYLES = ['short', 'mixed', 'detailed'];
const HABITS = ['questions-as-headings', 'short-paragraphs', 'numbered-lists', 'bold-openers', 'no-intro-filler'];

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isTextList = (v, min, max) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(isText);

/**
 * What is wrong with an entry's shape: [] when the page and the AI can use it.
 * Only the shape. Word counts and wording are the tests' job, so a sample that
 * is a few words long never takes a voice away from a customer.
 * @returns {string[]}
 */
function shapeProblems(entry, slug) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ['no entry'];
  const out = [];
  if (entry.slug !== slug) out.push('slug is not the file name');
  for (const key of ['name', 'role', 'promise', 'notFor', 'sample', 'guide']) {
    if (!isText(entry[key])) out.push(`${key} is empty`);
  }
  if (!GROUPS.includes(entry.group)) out.push('unknown group');
  if (!isTextList(entry.bestFor, 3, 3)) out.push('bestFor needs 3 texts');
  if (!isTextList(entry.traits, 3, 5)) out.push('traits needs 3 to 5 texts');
  if (!isTextList(entry.rules, 4, 6)) out.push('rules needs 4 to 6 texts');

  const s = entry.settings;
  if (!s || typeof s !== 'object') {
    out.push('no settings');
    return out;
  }
  for (const key of SLIDERS) {
    if (!Number.isInteger(s[key]) || s[key] < 0 || s[key] > 100) out.push(`${key} is not a whole number from 0 to 100`);
  }
  if (!PERSPECTIVES.includes(s.perspective)) out.push('unknown perspective');
  if (!SENTENCE_STYLES.includes(s.sentenceStyle)) out.push('unknown sentence style');
  if (!Array.isArray(s.formattingHabits) || s.formattingHabits.some((h) => !HABITS.includes(h))) out.push('unknown formatting habit');
  if (!isTextList(s.useWords, 0, 8)) out.push('useWords needs 0 to 8 texts');
  if (!isTextList(s.avoidWords, 3, 12)) out.push('avoidWords needs 3 to 12 texts');
  return out;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** The loader's `read`: the entry file next to this one. */
function readFile(slug) {
  // eslint-disable-next-line global-require
  return require(`./${slug}.js`);
}

/**
 * Read and check the entries of `slugs`, in that order.
 * @returns {{ entries: object[], leftOut: { slug: string, why: string }[] }}
 */
function loadCatalogue(slugs = SLUGS, read = readFile) {
  const entries = [];
  const leftOut = [];
  for (const slug of slugs) {
    let entry;
    try {
      entry = read(slug);
    } catch (err) {
      leftOut.push({ slug, why: err && err.code === 'MODULE_NOT_FOUND' ? 'no file' : `does not load (${err && err.message})` });
      continue;
    }
    const problems = shapeProblems(entry, slug);
    if (problems.length) leftOut.push({ slug, why: problems.join(', ') });
    else entries.push(deepFreeze(entry));
  }
  return { entries, leftOut };
}

let catalogue = Object.freeze([]);
let bySlug = new Map();

function use(entries) {
  catalogue = Object.freeze([...entries]);
  bySlug = new Map(catalogue.map((e) => [e.slug, e]));
}

const loaded = loadCatalogue();
use(loaded.entries);
if (loaded.leftOut.length) {
  console.error(`[pro-voices] ${loaded.leftOut.length} of ${SLUGS.length} voices left out: ${loaded.leftOut.map((l) => `${l.slug} (${l.why})`).join('; ')}`);
}

/** Every usable voice, in gallery order (frozen, guide included: server only). */
function list() {
  return catalogue;
}

/** One voice by slug, or null (unknown, or from a newer version). */
function get(slug) {
  return (typeof slug === 'string' && bySlug.get(slug)) || null;
}

/** What the browser gets: everything but the guide, plus the voice id. */
function publicView(entry) {
  return {
    id: `pro:${entry.slug}`,
    slug: entry.slug,
    name: entry.name,
    role: entry.role,
    group: entry.group,
    promise: entry.promise,
    bestFor: [...entry.bestFor],
    traits: [...entry.traits],
    rules: [...entry.rules],
    notFor: entry.notFor,
    settings: {
      ...entry.settings,
      formattingHabits: [...entry.settings.formattingHabits],
      useWords: [...entry.settings.useWords],
      avoidWords: [...entry.settings.avoidWords],
    },
    sample: entry.sample,
  };
}

module.exports = {
  SLUGS,
  GROUPS,
  list,
  get,
  publicView,
  // For tests only: read a folder of fixtures, or run with other entries.
  _test: {
    shapeProblems,
    loadCatalogue,
    leftOut: loaded.leftOut,
    /** Run with these entries; returns the way back. */
    use(entries) {
      const before = catalogue;
      use(entries.map(deepFreeze));
      return () => use(before);
    },
  },
};
