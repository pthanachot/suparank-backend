'use strict';

/**
 * Brand Voice QA round 3 (M8, test box): check what the AI wrote against the
 * voice's rules, without a model.
 *
 * The voice test, the avatar test and the automatic avatar samples showed text
 * the editor would never produce: a voice that bans "you" and "your" still got
 * "playing with your eyes closed" in a preview. The guide already lists the
 * never-use words; the model ignored them. So every preview is now checked
 * here, and the controller repairs it once when a banned word survives.
 *
 * Rules checked (the `rules` object is sessionVoice's, contract C2, or the
 * same fields built from a draft): avoidWords (in any form: plurals, verb
 * forms, capital letters, and for a base pronoun every form of the pronoun),
 * useWords (which appear), perspective (which person the text is written in)
 * and sentenceStyle (average sentence length against the style's range).
 *
 * Pronouns in a never-use list (round 3 trace, D1): a BASE pronoun ("you",
 * "your", "yours", "yourself", "yourselves"; "we", "our", "ours",
 * "ourselves", "us"; "they", "their", "theirs", "them", "themselves") bans
 * its whole family, contractions included ("you" also bans "you're"). A
 * contraction or "let's" bans only itself. Nothing is ever expanded into the
 * family of the voice's own perspective: a "we" voice that never uses
 * "let's" still writes "we", "our" and "us" (the check used to flag them and
 * the repair told the model to drop them).
 *
 * Pure: no I/O.
 */

// Every form of each person, for the perspective counts and for a banned
// base pronoun.
const PRONOUN_FAMILIES = {
  you: ['you', 'your', 'yours', 'yourself', 'yourselves', "you're", "you've", "you'll", "you'd", "y'all"],
  we: ['we', 'our', 'ours', 'ourselves', 'us', "we're", "we've", "we'll", "we'd", "let's"],
  they: ['they', 'their', 'theirs', 'them', 'themselves', "they're", "they've", "they'll", "they'd"],
};

// The base pronouns: a never-use entry that is one of these bans its family.
const BASE_PRONOUNS = {
  you: ['you', 'your', 'yours', 'yourself', 'yourselves'],
  we: ['we', 'our', 'ours', 'ourselves', 'us'],
  they: ['they', 'their', 'theirs', 'them', 'themselves'],
};

// What a voice keeps writing when a form of its own person is banned.
const OWN_WORDS_KEPT = {
  you: '"you", "your" and "yours"',
  we: '"we", "our" and "us"',
  they: '"they", "their" and "them"',
};

const FAMILY_OF = new Map();
for (const [person, forms] of Object.entries(PRONOUN_FAMILIES)) {
  for (const f of forms) FAMILY_OF.set(f, person);
}
const BASE_OF = new Map();
for (const [person, forms] of Object.entries(BASE_PRONOUNS)) {
  for (const f of forms) BASE_OF.set(f, person);
}

// Average words per sentence each sentence style asks for (the guide's
// "Short & punchy" is 12 or fewer; "Long & detailed" asks for fuller ones).
const SENTENCE_RANGES = {
  short: { min: 0, max: 12 },
  mixed: { min: 9, max: 20 },
  detailed: { min: 17, max: Infinity },
};

const MAX_TEXT_CHARS = 20_000;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Straight apostrophes and single spaces, so "you’re" reads as "you're". */
function normalizeText(text) {
  return String(text || '').slice(0, MAX_TEXT_CHARS).replace(/[‘’ʼ]/g, "'");
}

/** The inflected forms of one plain word (lower case): plural, verb forms, possessive. */
function inflections(word) {
  const w = word.toLowerCase();
  const out = new Set([w, `${w}s`, `${w}es`, `${w}ed`, `${w}d`, `${w}ing`, `${w}'s`]);
  if (/[^aeiou]y$/.test(w)) {
    const stem = w.slice(0, -1);
    out.add(`${stem}ies`);
    out.add(`${stem}ied`);
  }
  if (/e$/.test(w)) out.add(`${w.slice(0, -1)}ing`);
  if (/s$/.test(w)) out.add(w.slice(0, -1)); // "folks" also matches "folk"
  return [...out];
}

function entryKey(entry) {
  return normalizeText(entry).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * How a never-use entry treats pronouns (D1): 'family' when it is a base
 * pronoun of another person than the voice's (`perspective`; unknown = none),
 * so it bans every form of that person; 'self' when it is any other pronoun
 * form (a contraction, "let's", or a form of the voice's own person), which
 * bans only itself; null when it is not a pronoun.
 */
function pronounBan(entry, perspective) {
  // Tracer fix: a listed "US" (capitals) is the country: it bans only itself.
  if (String(entry || '').trim() === 'US') return null;
  const key = entryKey(entry);
  const person = FAMILY_OF.get(key);
  if (!person) return null;
  return BASE_OF.get(key) === person && person !== perspective ? 'family' : 'self';
}

/**
 * The surface forms one list entry covers, lower case. A base pronoun of
 * another person brings its whole family (pronounBan); any other pronoun form
 * covers only itself; a word or phrase inflects its last word.
 * @param {string} entry
 * @param {{ perspective?: string|null }} [opts] the voice's own person
 */
function formsOf(entry, { perspective } = {}) {
  const clean = entryKey(entry);
  if (!clean) return [];
  if (String(entry).trim() === 'US') return ['us']; // matched as "US" only (findWords)
  const ban = pronounBan(clean, perspective);
  if (ban === 'family') return [...PRONOUN_FAMILIES[FAMILY_OF.get(clean)]];
  if (ban === 'self') return [clean];
  const words = clean.split(' ');
  if (words.length === 1) return inflections(clean);
  const head = words.slice(0, -1).join(' ');
  return inflections(words[words.length - 1]).map((last) => `${head} ${last}`);
}

/** A case-insensitive, whole-word regex for every form of an entry, or null. */
function entryRegex(entry, opts) {
  const forms = formsOf(entry, opts);
  if (forms.length === 0) return null;
  // Longest first, so "yourself" wins over "your" in the alternation.
  const alts = forms
    .sort((a, b) => b.length - a.length)
    .map((f) => f.split(' ').map(escapeRegExp).join('\\s+'));
  return new RegExp(`(?<![\\p{L}\\p{N}'])(?:${alts.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
}

/**
 * Which list entries appear in the text, in any form.
 * @param {string} text
 * @param {string[]} list
 * @param {{ perspective?: string|null }} [opts] the voice's own person: never
 *   expanded into (a never-use list passes it; see pronounBan)
 * @returns {{ word: string, matches: string[], count: number }[]}
 *   word: the list entry; matches: the distinct spellings found (as written).
 */
function findWords(text, list, opts = {}) {
  const t = normalizeText(text);
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry !== 'string') continue;
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const re = entryRegex(entry, opts);
    if (!re) continue;
    // Round 4: "US" in capitals is the country, never the pronoun "us" (the
    // engine and the editor read it so). Only a listed "US" matches it.
    const listedUS = entry.trim() === 'US';
    const found = (t.match(re) || []).filter((m) => (listedUS ? m === 'US' : m !== 'US'));
    if (found.length) {
      out.push({ word: entry.trim(), matches: [...new Set(found)], count: found.length });
    }
  }
  return out;
}

/** How often the text speaks in each person. */
function personCounts(text) {
  const t = normalizeText(text);
  const counts = { you: 0, we: 0, they: 0 };
  for (const [person, forms] of Object.entries(PRONOUN_FAMILIES)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}'])(?:${forms.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    // Round 4: "US" in capitals is the country, not "us".
    counts[person] = (t.match(re) || []).filter((m) => m !== 'US').length;
  }
  return counts;
}

/** Words and sentences in the text (Markdown marks and list bullets ignored). */
function sentenceStats(text) {
  const plain = normalizeText(text)
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`>]/g, '');
  const words = plain.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  const sentences = plain
    .split(/(?<=[.!?])\s+|\n{2,}|\n(?=\s*\S)/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s)).length;
  const avgWords = sentences > 0 ? Math.round((words / sentences) * 10) / 10 : 0;
  return { words, sentences, avgWords };
}

/**
 * The check the page shows under a test result, and the trigger for a repair.
 * @param {string} text the AI's output
 * @param {object|null} rules { perspective, sentenceStyle, useWords, avoidWords }
 * @param {object} [opts]
 * @param {number} [opts.inputWords] the input's word count, for "as long as the input"
 */
function checkVoiceOutput(text, rules, { inputWords } = {}) {
  const r = rules && typeof rules === 'object' ? rules : {};
  const avoidWords = Array.isArray(r.avoidWords) ? r.avoidWords : [];
  const useWords = Array.isArray(r.useWords) ? r.useWords : [];
  const expected = ['you', 'we', 'they'].includes(r.perspective) ? r.perspective : null;
  // D1: a banned "let's" in a "we" voice is "let's" only, never "we" or "our".
  const banned = findWords(text, avoidWords, { perspective: expected });
  const usedHits = findWords(text, useWords);
  const usedKeys = new Set(usedHits.map((h) => h.word.toLowerCase()));
  const stats = sentenceStats(text);
  const counts = personCounts(text);

  // The other persons that show up. "we" in a "you" voice is the brand
  // speaking, which a you-voice allows now and then; only "you" in a "we" or
  // "they" voice, and "we" in a "they" voice, break the perspective.
  const offPerspective = [];
  if (expected === 'we' && counts.you > 0) offPerspective.push('you');
  if (expected === 'they') {
    if (counts.you > 0) offPerspective.push('you');
    if (counts.we > 0) offPerspective.push('we');
  }

  const range = SENTENCE_RANGES[r.sentenceStyle] || null;
  const sentenceOk = !range || stats.sentences === 0
    || (stats.avgWords >= range.min && stats.avgWords <= range.max);
  const lengthOk = !(r.sentenceStyle === 'detailed' && typeof inputWords === 'number' && inputWords > 0)
    || stats.words >= Math.floor(inputWords * 0.95);

  return {
    bannedFound: banned.map((b) => ({ word: b.word, matches: b.matches, count: b.count })),
    useWordsUsed: useWords.filter((w) => usedKeys.has(String(w).trim().toLowerCase())),
    useWordsMissing: useWords.filter((w) => !usedKeys.has(String(w).trim().toLowerCase())),
    perspective: { expected, counts, offPerspective, ok: offPerspective.length === 0 },
    sentences: {
      style: r.sentenceStyle || null,
      avgWords: stats.avgWords,
      count: stats.sentences,
      words: stats.words,
      inputWords: typeof inputWords === 'number' ? inputWords : null,
      range: range ? { min: range.min, max: Number.isFinite(range.max) ? range.max : null } : null,
      ok: sentenceOk && lengthOk,
    },
  };
}

/** The never-use entries and their forms, as the repair prompt lists them. */
function bannedFormsLine(banned, perspective) {
  return banned
    .map((b) => {
      const word = b.word.toLowerCase();
      const shown = pronounBan(b.word, perspective) === 'family'
        ? formsOf(b.word, { perspective })
        : [word, ...b.matches.map((m) => normalizeText(m).toLowerCase())];
      const others = [...new Set(shown)].filter((f) => f !== word);
      return others.length ? `"${b.word}" (also: ${others.join(', ')})` : `"${b.word}"`;
    })
    .join('; ');
}

/**
 * The never-use entries that are forms of the voice's own person (a "we"
 * voice that never uses "let's"): they ban only themselves (D1).
 */
function ownPersonBans(list, perspective) {
  if (!OWN_WORDS_KEPT[perspective]) return [];
  return (Array.isArray(list) ? list : [])
    .map((b) => (typeof b === 'string' ? b : b && b.word))
    .filter((w) => typeof w === 'string' && FAMILY_OF.get(entryKey(w)) === perspective);
}

/** The line that keeps the voice's own pronouns when a form of them is banned, or ''. */
function ownWordsKeptLine(list, perspective) {
  const own = ownPersonBans(list, perspective);
  if (!own.length) return '';
  const quoted = own.map((w) => `"${w}"`).join(', ');
  return `This voice writes as "${perspective}". Keep ${OWN_WORDS_KEPT[perspective]} wherever they fit. Only ${quoted} ${own.length === 1 ? 'is' : 'are'} banned.`;
}

/**
 * System prompt for the one repair pass: the same text without the banned
 * words, every fact and the meaning kept. `guide` is the voice guide the
 * first pass used, so the rewrite stays in the voice. `perspective` is the
 * voice's own person (D1): a banned contraction of it bans only itself.
 */
function buildRepairPrompt(guide, banned, { perspective } = {}) {
  const bansPronoun = banned.some((b) => pronounBan(b.word, perspective) === 'family');
  const lines = [
    'You fix one problem in a short text: it uses words the brand voice never uses.',
    `Remove every one of these words or phrases, in every form: ${bannedFormsLine(banned, perspective)}.`,
    'Change only the sentences that hold one of them. Keep every other sentence word for word.',
    'Keep every fact, the meaning, the tone, the length and the formatting. Add no new fact, claim or offer.',
  ];
  if (bansPronoun) {
    lines.push('Where a banned pronoun named the reader, name the reader in the third person instead (for example "people", "teams", "small business owners", "their team").');
    lines.push('Where a banned pronoun named the brand, use the brand\'s name or "the team" instead.');
  }
  const kept = ownWordsKeptLine(banned, perspective);
  if (kept) lines.push(kept);
  lines.push('Output only the fixed text. No preamble, no comments, no quotes.');
  return `${lines.join('\n')}\n\nThe brand voice, for reference:\n\n${guide}`;
}

module.exports = {
  PRONOUN_FAMILIES,
  BASE_PRONOUNS,
  SENTENCE_RANGES,
  pronounBan,
  ownWordsKeptLine,
  formsOf,
  findWords,
  personCounts,
  sentenceStats,
  checkVoiceOutput,
  buildRepairPrompt,
};
