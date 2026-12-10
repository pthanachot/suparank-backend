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

// ce10: how many "we" forms a "you" voice allows (the brand speaking once).
const YOU_VOICE_MAX_WE = 1;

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
    // ce10: a Thai entry has no word boundaries to test.
    if (isThai(entry)) {
      const n = thaiFind(t, entry);
      if (n) out.push({ word: entry.trim(), matches: [entry.trim()], count: n });
      continue;
    }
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

/* ── Thai (ce10 agency report, Dec 10) ──────────────────────────────────────
 * Thai is written without spaces between words: the perspective and sentence
 * checks "returned nothing useful for Thai", and a Thai draft's เรา ("we")
 * went unseen. Words come from the runtime's Thai word breaker
 * (Intl.Segmenter), so คุณภาพ ("quality") is one word and never "you".
 * A space in Thai ends a sentence or a clause, so Thai sentences split there. */
const THAI_RE = /[฀-๿]/;
const THAI_PERSON = {
  you: new Set(['คุณ', 'ท่าน']),
  we: new Set(['เรา', 'พวกเรา']),
  they: new Set(['พวกเขา']),
};
let thaiSegmenter = null;
function thaiWords(text) {
  try {
    if (!thaiSegmenter) thaiSegmenter = new Intl.Segmenter('th', { granularity: 'word' });
    return [...thaiSegmenter.segment(text)].filter((s) => s.isWordLike).map((s) => s.segment);
  } catch {
    return String(text).split(/\s+/).filter(Boolean);
  }
}
const isThai = (text) => THAI_RE.test(String(text || ''));

/** Thai word segments with their offsets (the space split when the runtime has no Thai word breaker). */
function thaiWordSegments(text) {
  const t = String(text);
  try {
    if (!thaiSegmenter) thaiSegmenter = new Intl.Segmenter('th', { granularity: 'word' });
    return [...thaiSegmenter.segment(t)].filter((s) => s.isWordLike).map((s) => ({ segment: s.segment, index: s.index }));
  } catch {
    const out = [];
    const re = /\S+/g;
    let m;
    while ((m = re.exec(t))) out.push({ segment: m[0], index: m.index });
    return out;
  }
}

// ce10 E-lows: คุณ as a title before a family word or a role is not "you":
// คุณแม่ (mother), คุณครู (teacher), คุณหมอ (doctor), คุณผู้หญิง (madam),
// คุณพระ ("oh my"). The word breaker splits some of them (คุณ + แม่) and joins
// others (คุณครู), and once split คุณหมอบอก as คุณ + หมอบ, so the text right
// after คุณ is read, as the engine does. Same list as the engine's
// voice.ThaiKhunTitles (person.go): keep the two identical.
const THAI_KHUN_TITLES = [
  'แม่', 'พ่อ', 'ครู', 'หมอ', 'ป้า', 'ลุง', 'น้า', 'ปู่', 'ย่า', 'ยาย', 'ตา',
  'นาย', 'ผู้หญิง', 'ผู้ชาย', 'หญิง', 'ชาย', 'พยาบาล', 'พระ',
];
// A title followed by one of these letters is a verb: คุณตาม ("you follow").
const THAI_TITLE_NOT_BEFORE = { 'ตา': 'มยกร' };

function khunIsTitle(after) {
  for (const t of THAI_KHUN_TITLES) {
    if (!after.startsWith(t)) continue;
    const guard = THAI_TITLE_NOT_BEFORE[t];
    const next = after.slice(t.length, t.length + 1);
    if (guard && next && guard.includes(next)) continue;
    return true;
  }
  return false;
}

// Built-in Thai forms of common never-use buzzwords (same table as the
// engine's voice.TranslatedBans): a voice that never says "unlock" got
// ปลดล็อก in a Thai plan.
// ce10 E-lows: ยกระดับ, ภูมิทัศน์ and ดำดิ่ง are everyday Thai, so they are
// out (the engine's table is the same, keep them identical).
const THAI_BANS = {
  unlock: ['ปลดล็อก', 'ปลดล็อค'],
  delve: ['เจาะลึก'],
  'deep dive': ['เจาะลึก'],
  'game-changer': ['เปลี่ยนเกม', 'พลิกเกม'],
  'game changer': ['เปลี่ยนเกม', 'พลิกเกม'],
  revolutionize: ['ปฏิวัติวงการ', 'พลิกโฉม'],
  revolutionise: ['ปฏิวัติวงการ', 'พลิกโฉม'],
  revolutionary: ['ปฏิวัติวงการ'],
  seamless: ['ไร้รอยต่อ'],
  seamlessly: ['ไร้รอยต่อ'],
  unleash: ['ปลดปล่อยพลัง', 'ปลดปล่อยศักยภาพ'],
  empower: ['เสริมพลัง'],
  'cutting-edge': ['ล้ำสมัย', 'ล้ำยุค'],
  'cutting edge': ['ล้ำสมัย', 'ล้ำยุค'],
  supercharge: ['ติดเทอร์โบ'],
};

/** The Thai forms of never-use words from the built-in table, each once. */
function translatedBans(list) {
  const out = [];
  for (const w of Array.isArray(list) ? list : []) {
    for (const t of THAI_BANS[String(w || '').trim().toLowerCase()] || []) {
      if (!out.includes(t)) out.push(t);
    }
  }
  return out;
}

/** Thai text: how many times a list entry appears (no word boundaries in Thai). */
function thaiFind(text, entry) {
  const t = String(text || '');
  const e = String(entry || '').trim();
  if (!e || !isThai(e)) return 0;
  return t.split(e).length - 1;
}

/** How often the text speaks in each person, English and Thai pronouns. */
function personCounts(text) {
  const t = normalizeText(text);
  const counts = { you: 0, we: 0, they: 0 };
  for (const [person, forms] of Object.entries(PRONOUN_FAMILIES)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}'])(?:${forms.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    // Round 4: "US" in capitals is the country, not "us".
    counts[person] = (t.match(re) || []).filter((m) => m !== 'US').length;
  }
  if (isThai(t)) {
    for (const { segment: w, index } of thaiWordSegments(t)) {
      if (w === 'คุณ' && khunIsTitle(t.slice(index + w.length))) continue;
      for (const [person, set] of Object.entries(THAI_PERSON)) {
        if (set.has(w)) counts[person] += 1;
      }
    }
  }
  return counts;
}

/** Markdown marks and list bullets out. */
function plainText(text) {
  return normalizeText(text)
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`>]/g, '');
}

/** The sentences of plain text. Thai: a space ends a sentence or a clause. */
function splitSentences(plain) {
  return plain
    .split(/(?<=[.!?])\s+|\n{2,}|\n(?=\s*\S)|(?<=[฀-๿])[ \t]+(?=[฀-๿])/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
}

/** Words of a piece of text: Thai through the word breaker, else by spaces. */
function countWordsIn(s) {
  if (isThai(s)) return thaiWords(s).length;
  return s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Words and sentences in the text (Markdown marks and list bullets ignored). */
function sentenceStats(text) {
  const plain = plainText(text);
  const sentenceList = splitSentences(plain);
  const words = isThai(plain)
    ? sentenceList.reduce((n, s) => n + countWordsIn(s), 0)
    : countWordsIn(plain);
  const sentences = sentenceList.length;
  const avgWords = sentences > 0 ? Math.round((words / sentences) * 10) / 10 : 0;
  return { words, sentences, avgWords };
}

/* ── Formatting habits (ce10: "Questions as headings" followed 1 of 2) ───── */

const QUESTION_END_RE = /[?？]\s*[*_"'”’)\]]*\s*$/;
const THAI_QUESTION_WORDS = ['ไหม', 'หรือไม่', 'หรือเปล่า', 'อย่างไร', 'ยังไง', 'ทำไม', 'อะไร', 'เท่าไร', 'เท่าไหร่', 'ที่ไหน', 'ใคร', 'เมื่อไร', 'เมื่อไหร่'];
const LABEL_HEADING_RE = /^(?:faqs?|frequently asked questions|table of contents|contents|sources|references|key takeaways|takeaways|summary|tl;?dr|คำถามที่พบบ่อย|สารบัญ|อ้างอิง)$/i;

function isQuestionHeading(h) {
  const t = String(h || '').trim();
  if (QUESTION_END_RE.test(t)) return true;
  return THAI_QUESTION_WORDS.some((w) => t.includes(w));
}

/** The H2-H6 headings of Markdown text, and a heading-like bold line. */
function headingsOf(text) {
  const out = [];
  for (const line of normalizeText(text).split('\n')) {
    const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m && m[1].length >= 2) out.push(m[2].replace(/[*_`]/g, '').trim());
  }
  return out.filter((h) => h && !LABEL_HEADING_RE.test(h.replace(/[.:!]+$/, '')));
}

/** Paragraphs over 3 sentences (the "short-paragraphs" habit). */
function longParagraphs(text) {
  return normalizeText(text)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^\s{0,3}#{1,6}\s/.test(p) && !/^\s*(?:[-*+]|\d+[.)])\s/.test(p))
    .filter((p) => splitSentences(plainText(p)).length > 3);
}

/**
 * The habits a short sample can show: questions as headings (only when the
 * text or the input has headings) and short paragraphs.
 * @returns {{ questionHeadings?: { total: number, notQuestions: string[], ok: boolean }, shortParagraphs?: { long: number, ok: boolean } }}
 */
function habitChecks(text, habits, { inputHasHeadings = false } = {}) {
  const out = {};
  const list = Array.isArray(habits) ? habits : [];
  if (list.includes('questions-as-headings')) {
    const hs = headingsOf(text);
    if (hs.length > 0 || inputHasHeadings) {
      const notQuestions = hs.filter((h) => !isQuestionHeading(h));
      out.questionHeadings = {
        total: hs.length,
        notQuestions,
        // A sample whose input had headings must keep them, as questions.
        ok: hs.length > 0 && notQuestions.length === 0,
      };
    }
  }
  if (list.includes('short-paragraphs')) {
    const long = longParagraphs(text).length;
    out.shortParagraphs = { long, ok: long === 0 };
  }
  return out;
}

/* ── Always-use words as plain, optional words (ce10) ───────────────────────
 * Both test rewrites packed all 9 always-use words into three paragraphs, and
 * editor drafts printed them in quotation marks. They are optional: unused is
 * fine, more than once is too many in a short sample, and quotation marks
 * around one are removed (tidyVocabulary). */

const MENTION_BEFORE_RE = /\b(?:word|words|term|terms|phrase|phrases|called|named|label(?:l)?ed|means|meaning|say|says|said|saying|keyword|keywords|tagline|slogan|label|button|reads)\s*[:,]?\s*$/i;
// ce10 E-lows: a quoted line of speech keeps its marks (`"Practice," she
// said.`, `"Practice!" said the coach.`). Same pattern as the engine's
// speechAfterRe (vocab.go): keep the two identical. Verb first only with
// verbs that are never nouns.
const SPEECH_AFTER_RE = /^[ \t]*(?:(?:[Hh]e|[Ss]he|[Tt]hey|I|[Ww]e|[Yy]ou|[Ii]t|\p{Lu}[\p{L}'’\-]*(?:[ \t]+\p{Lu}[\p{L}'’\-]*)?|(?:[Tt]he|[Mm]y|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir|[Aa])[ \t]+\p{L}+)[ \t]+(?:said|says|asked|asks|replied|replies|told|tells|shouted|shouts|yelled|yells|whispered|whispers|added|adds|explained|explains|answered|answers|wrote|writes|cried|exclaimed|insisted|insists|noted|notes|recalled|recalls|laughed|smiled)|(?:said|asked|replied|shouted|yelled|whispered|exclaimed|cried))\b/u;
const QUOTE_PAIRS = { '"': '"', '“': '”', '”': '”', '‘': '’', "'": "'", '«': '»' };

function termPattern(word) {
  const parts = String(word || '').replace(/["“”]/g, '').trim().split(/[\s\-‐‑]+/).filter(Boolean);
  if (!parts.length) return '';
  return parts.map(escapeRegExp).join('[\\s\\-‐‑]+');
}

/**
 * Remove quotation marks around an always-use word and write a word repeated
 * back to back ("start free and start free") once. A quote that talks about
 * the word as a word ('the word "practice"') stays.
 * @returns {{ text: string, unquoted: string[], collapsed: string[] }}
 */
function tidyVocabulary(text, useWords, source = '') {
  let out = String(text || '');
  const own = String(source || '');
  const unquoted = [];
  const collapsed = [];
  for (const w of Array.isArray(useWords) ? useWords : []) {
    const pat = termPattern(w);
    if (!pat) continue;
    // ce10 review: no space inside the marks (`"Learn more" practice "(free)"`
    // holds the marks of two other strings), as the engine's TidyVocabulary.
    const quoteRe = new RegExp(`(["“”‘'«])(${pat})([.,!?;:]?)(["”’'»])`, 'giu');
    out = out.replace(quoteRe, (whole, open, term, punct, close, offset, str) => {
      if (QUOTE_PAIRS[open] !== close) return whole;
      // The user's own text had the word quoted: the quotes stay.
      if (own && own.includes(whole)) return whole;
      if (MENTION_BEFORE_RE.test(str.slice(Math.max(0, offset - 40), offset))) return whole;
      if (SPEECH_AFTER_RE.test(str.slice(offset + whole.length, offset + whole.length + 80))) return whole;
      const before = str[offset - 1] || '';
      const after = str[offset + whole.length] || '';
      if ((open === "'" || open === '‘') && /[\p{L}\p{N}]/u.test(before)) return whole;
      if (/[\p{L}\p{N}]/u.test(after)) return whole;
      if (!unquoted.includes(w)) unquoted.push(w);
      return `${term}${punct}`;
    });
    // ce10 review: whole words in every script (Thai เรียน is not cut out of
    // "นักเรียน เรียนรู้"), and never across a line break (a heading over a
    // paragraph that starts with the same word).
    const edge = '(?<![\\p{L}\\p{N}\\p{M}])';
    const edgeEnd = '(?![\\p{L}\\p{N}\\p{M}])';
    const repeatRe = new RegExp(`${edge}(${pat})(?:[ \\t\\u00A0]*,[ \\t\\u00A0]*|[ \\t\\u00A0]+(?:and|or|&)[ \\t\\u00A0]+|[ \\t\\u00A0]+)(?:${pat})${edgeEnd}`, 'giu');
    out = out.replace(repeatRe, (whole, first, offset, str) => {
      if (own && own.toLowerCase().includes(whole.toLowerCase())) return whole;
      if (!collapsed.includes(w)) collapsed.push(w);
      return first;
    });
  }
  return { text: out, unquoted, collapsed };
}

/** The always-use words a short sample uses more than once. */
function overusedWords(text, useWords) {
  return findWords(text, useWords).filter((h) => h.count > 1).map((h) => ({ word: h.word, count: h.count }));
}

/**
 * Always-use words of several words (they name a feature, a method or a
 * subject: "spaced repetition", "study guides") that the output uses and the
 * user's text never mentions (ce10 meaning drift: the rewrite added "study
 * guides" and "spaced repetition", which the source never mentioned).
 */
function addedTerms(text, useWords, input) {
  if (!input) return [];
  const multi = (Array.isArray(useWords) ? useWords : []).filter((w) => String(w).trim().split(/\s+/).length > 1);
  if (!multi.length) return [];
  const inInput = new Set(findWords(input, multi).map((h) => h.word.toLowerCase()));
  return findWords(text, multi).map((h) => h.word).filter((w) => !inInput.has(w.toLowerCase()));
}

/**
 * The check the page shows under a test result, and the trigger for a repair.
 * @param {string} text the AI's output
 * @param {object|null} rules { perspective, sentenceStyle, useWords, avoidWords }
 * @param {object} [opts]
 * @param {number} [opts.inputWords] the input's word count, for "as long as the input"
 */
function checkVoiceOutput(text, rules, { inputWords, input } = {}) {
  const r = rules && typeof rules === 'object' ? rules : {};
  const avoidWords = Array.isArray(r.avoidWords) ? r.avoidWords : [];
  const useWords = Array.isArray(r.useWords) ? r.useWords : [];
  const expected = ['you', 'we', 'they'].includes(r.perspective) ? r.perspective : null;
  // D1: a banned "let's" in a "we" voice is "let's" only, never "we" or "our".
  // ce10: and the built-in Thai forms of the never-use words (ปลดล็อก).
  const banned = findWords(text, [...avoidWords, ...translatedBans(avoidWords)], { perspective: expected });
  const usedHits = findWords(text, useWords);
  const usedKeys = new Set(usedHits.map((h) => h.word.toLowerCase()));
  const stats = sentenceStats(text);
  const counts = personCounts(text);

  // The other persons that show up. ce10 (agency report, Dec 10): "Writes as
  // you" passed with four uses of "we/our". A "you" voice may let the brand
  // say "we" once; twice or more breaks it. "you" in a "they" voice, and "we"
  // in a "they" voice, and "you" in a "we" voice (as before), break it at once.
  const offPerspective = [];
  if (expected === 'you' && counts.we >= YOU_VOICE_MAX_WE + 1) offPerspective.push('we');
  if (expected === 'we' && counts.you > 0) offPerspective.push('you');
  if (expected === 'they') {
    if (counts.you > 0) offPerspective.push('you');
    if (counts.we > 0) offPerspective.push('we');
  }
  const habits = Array.isArray(r.habits) ? r.habits : (Array.isArray(r.formattingHabits) ? r.formattingHabits : []);
  const habitResult = habitChecks(text, habits, { inputHasHeadings: input ? headingsOf(input).length > 0 : false });

  const range = SENTENCE_RANGES[r.sentenceStyle] || null;
  const sentenceOk = !range || stats.sentences === 0
    || (stats.avgWords >= range.min && stats.avgWords <= range.max);
  const lengthOk = !(r.sentenceStyle === 'detailed' && typeof inputWords === 'number' && inputWords > 0)
    || stats.words >= Math.floor(inputWords * 0.95);

  return {
    bannedFound: banned.map((b) => ({ word: b.word, matches: b.matches, count: b.count })),
    useWordsUsed: useWords.filter((w) => usedKeys.has(String(w).trim().toLowerCase())),
    // ce10: informational only ("Not used here"); always-use words are optional.
    useWordsMissing: useWords.filter((w) => !usedKeys.has(String(w).trim().toLowerCase())),
    useWordsOverused: overusedWords(text, useWords),
    useWordsAdded: addedTerms(text, useWords, input),
    ...habitResult,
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
  tidyVocabulary,
  translatedBans,
  habitChecks,
  isQuestionHeading,
  YOU_VOICE_MAX_WE,
};
