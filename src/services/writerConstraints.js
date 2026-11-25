/**
 * B66: read a writer's explicit limits out of their own words.
 *
 * "/plan 6 to 8 sections, about 1,800 words" used to reach nobody: the text
 * was dropped, and even when typed as a message the model was told the
 * benchmark floor ("at least 12 sections") on every turn. The limits are now
 * parsed HERE, deterministically, and stored on the draft plan as
 * `constraints`, which both completeness validators honour. The model does not
 * have to notice them for them to bind.
 *
 * Deliberately narrow: only a number attached to "sections"/"headings" or to
 * "words" counts. Anything else returns null and the brief defaults apply.
 */

const NUM = '(\\d{1,3}(?:[,.]\\d{3})+|\\d+(?:\\.\\d+)?\\s*k|\\d+)';

function toInt(raw) {
  if (raw == null) return 0;
  let s = String(raw).toLowerCase().replace(/\s+/g, '');
  let mult = 1;
  if (s.endsWith('k')) { mult = 1000; s = s.slice(0, -1); } else { s = s.replace(/[,.](?=\d{3}\b)/g, ''); }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * mult) : 0;
}

const SECTION_WORD = '(?:sections?|headings?|h2s?)';
const UPPER = '(?:at most|no more than|not more than|maximum(?: of)?|max(?: of)?|up to|under|fewer than|less than|within)';
const LOWER = '(?:at least|minimum(?: of)?|min(?: of)?|no fewer than|more than|over)';

const WORDS_RANGE_RE = new RegExp(`${NUM}\\s*(?:-|\\u2013|\\u2014|to)\\s*${NUM}\\s*words`, 'g');
const WORDS_RE = new RegExp(`${NUM}\\s*(?:-|\\s)?\\s*words?\\b`, 'g');
// Any English word count at all (the Thai count is read only when there is none).
const HAS_WORDS_RE = new RegExp(WORDS_RE.source);

// An article's word target is a whole number from 300 to 10,000: the rule the
// editor's target field and the new-article word count hold (QA B101). A
// stated total outside it is not an article length, and a part size under
// 300 ("add a 200-word section") can never become the target again (B100).
// The one copy of the bounds on this side; the plan PATCH checks against it
// too (planValidator). Phase p4 has the same rule in config/wordTarget.js
// (isValidTargetWordCount): use that one when the phases merge.
const MIN_TARGET_WORDS = 300;
const MAX_TARGET_WORDS = 10000;

/** Is v an article word target: a whole number from 300 to 10,000? */
function isTargetWordCount(v) {
  return Number.isInteger(v) && v >= MIN_TARGET_WORDS && v <= MAX_TARGET_WORDS;
}

// QA B100: a word count tied to ONE part of the article is an edit request,
// not the article's length.
//   1. Right after the number, a total ("1,600 words in total", "1,800 words
//      overall", "a 1,200 word post") makes it the article's length, whatever
//      part was named before it (review round 1: "I'd like 8 sections of
//      roughly equal length, 1,600 words in total" recorded nothing).
//   2. Right after the number, a part ("200 words per section", "a 200-word
//      section", "150 words for the intro") makes it a part size.
//   3. Otherwise the nearest cue in the clause before the number decides: a
//      part ("add one section about X, about 400 words", "make the JavaScript
//      links section 400 words", "two sections of ~350 words") or the whole
//      article ("add a section on pricing and keep the article at 1,800
//      words"). A count of 1,000 words or more is only bound to a part named
//      in the same phrase, not behind a comma ("Write an article about
//      internal linking, with a section on tools, 1,500 words"), unless the
//      sentence opens on that part ("For the pricing section, aim for 1,200
//      words": review round 2).
// A plural "sections" is a section count ("6 to 8 sections, about 1,800
// words"), not a part, unless it is "sections of".
const PART_CUE_RE = /\b(?:sections?\s+of|section(?!s)|intro(?:duction)?|conclusion|paragraph|faqs?|summary|meta description|title)\b/g;
const ARTICLE_CUE_RE = /\b(?:article|post|blog|piece|draft|total|overall|whole|entire|altogether|in all)\b/g;
const PART_WORD = '(?:sections?|intro(?:duction)?|conclusion|paragraph|faqs?|summary)';
const ARTICLE_AFTER_RE = new RegExp(
  '^\\s*(?:in total|total|overall|altogether|in all'
  + '|(?:for|in|across)\\s+(?:the|this|my|our|your)\\s+(?:(?:whole|entire|full)\\s+)?(?:article|post|piece|blog|draft|guide)\\b'
  + '|(?:article|post|piece|blog|draft|guide)\\b)'
  + `(?!\\s+${PART_WORD}\\b)`,
);
const PER_PART_AFTER_RE = /^\s*(?:per|each|a|for each|in each)\b/;
const PART_AFTER_RE = /^\s*(?:(?:for|to|in|on|into)\s+(?:(?:the|this|that|each|every|a|an|my|our)\s+)?(?:[\w'-]+\s+){0,3}?)?(?:section(?!s)|intro(?:duction)?|conclusion|paragraph|faqs?|summary)\b/;
// A sentence that opens on the part it is about: "For the pricing section,",
// "In the conclusion,".
const PART_SCOPE_RE = new RegExp(
  '^\\s*(?:for|in|on|within|regarding|as for|about)\\s+(?:(?:the|this|that|each|every|a|an|my|our|your)\\s+)?'
  + `(?:[\\w'-]+\\s+){0,4}?${PART_WORD}\\s*$`,
);
const ENGLISH_CUES = {
  part: PART_CUE_RE, article: ARTICLE_CUE_RE, articleAfter: ARTICLE_AFTER_RE, partAfter: [PER_PART_AFTER_RE, PART_AFTER_RE], scope: PART_SCOPE_RE,
};

// The same rules for a Thai message (no word spacing, so no \b). หัวข้อ is a
// section, a part, unless a number counts it ("6 หัวข้อ" is a section count);
// ส่วน is a part, not ส่วนใหญ่ (most), ส่วนลด (discount), ส่วนผสม (ingredients)
// and the like. A total: ทั้งหมด (in all), ทั้งบทความ (the whole article),
// บทความ (the article), รวม (altogether; not รวบรวม, to collect).
const TH_PART = '(?:(?<![\\d,.]\\s*)หัวข้อ|ส่วน(?!ใหญ่|ลด|ตัว|ผสม|ประกอบ|ร่วม|แบ่ง|ต่าง|มาก|น้อย|หนึ่ง|บุคคล)|บทนำ|บทสรุป|คำถาม|ย่อหน้า)';
const THAI_CUES = {
  part: new RegExp(TH_PART, 'g'),
  article: /ทั้งหมด|ทั้งบทความ|บทความ|(?<!รวบ)รวม/g,
  articleAfter: /^\s*(?:ทั้งหมด|ทั้งบทความ|โดยรวม|(?<!รวบ)รวม|(?:สำหรับ|ของ)\s*(?:ทั้ง)?บทความ)/,
  partAfter: [new RegExp(`^\\s*(?:สำหรับ|ใน|ของ)?\\s*${TH_PART}`)],
};

function lastCueEnd(re, s) {
  let end = -1;
  re.lastIndex = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) end = m.index + m[0].length;
  return end;
}

/** Is the word count n, at t[start:end], the size of one part of the article? */
function isPartSize(t, start, end, n, cues) {
  const after = t.slice(end, end + 48);
  if (cues.articleAfter.test(after)) return false;
  if (cues.partAfter.some((re) => re.test(after))) return true;
  // The clause before the number: the sentence it is in, at most 120 characters.
  let before = t.slice(Math.max(0, start - 120), start).split(/[.!?\n;]/).pop();
  if (n >= 1000) {
    const phrases = before.split(',');
    if (!(phrases.length > 1 && cues.scope && cues.scope.test(phrases[0]))) before = phrases.pop();
  }
  const part = lastCueEnd(cues.part, before);
  return part > -1 && part > lastCueEnd(cues.article, before);
}


/**
 * The article's word total in t, or 0: a range first ("1500-1800 words"), then
 * a single count, in each case the first one that is a target and not a
 * per-part size.
 */
function articleWordTarget(t) {
  const ranges = [];
  for (const m of t.matchAll(WORDS_RANGE_RE)) {
    // The ceiling is the limit the writer cares about; the validator allows
    // 10% either side, so aim at the middle of the range.
    const lo = toInt(m[1]);
    const hi = toInt(m[2]);
    if (lo > 0 && hi > 0) ranges.push({ start: m.index, end: m.index + m[0].length, n: Math.round((lo + hi) / 2) });
  }
  const singles = [];
  for (const m of t.matchAll(WORDS_RE)) {
    // The upper end of a range ("1500-1800 words") is not a count of its own.
    if (ranges.some((r) => m.index >= r.start && m.index < r.end)) continue;
    singles.push({ start: m.index, end: m.index + m[0].length, n: toInt(m[1]) });
  }
  for (const c of [...ranges, ...singles]) {
    if (isTargetWordCount(c.n) && !isPartSize(t, c.start, c.end, c.n, ENGLISH_CUES)) return c.n;
  }
  return 0;
}

// Thai: "1,800 คำ", "ประมาณ 1500 คำ". Not "คำถาม", "คำตอบ" and other words that
// start with คำ, and not a per-section size ("200 คำต่อหัวข้อ").
const THAI_WORDS_RE = new RegExp(`${NUM}\\s*คำ(?![\\u0e00-\\u0e7f])(?!\\s*ต่อ)`, 'g');

/** The Thai counterpart of articleWordTarget. */
function thaiWordTarget(t) {
  for (const m of t.matchAll(THAI_WORDS_RE)) {
    const n = toInt(m[1]);
    if (isTargetWordCount(n) && !isPartSize(t, m.index, m.index + m[0].length, n, THAI_CUES)) return n;
  }
  return 0;
}

/**
 * @param {string} text the writer's message or slash-command arguments
 * @returns {{minSections?: number, maxSections?: number, targetWords?: number} | null}
 */
function parseWriterConstraints(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const t = text.toLowerCase();
  const out = {};

  // Sections: "6 to 8 sections", "6-8 sections", "between 6 and 8 sections"
  let m = t.match(new RegExp(`(\\d{1,2})\\s*(?:-|\u2013|\u2014|to|and|or)\\s*(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`));
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    out.minSections = Math.min(a, b);
    out.maxSections = Math.max(a, b);
  } else if ((m = t.match(new RegExp(`${UPPER}\\s+(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`)))) {
    out.maxSections = Number(m[1]);
  } else if ((m = t.match(new RegExp(`${LOWER}\\s+(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`)))) {
    out.minSections = Number(m[1]);
  } else if ((m = t.match(new RegExp(`(?:^|[^\\d.,])(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`)))) {
    // A bare "6 sections" means exactly six.
    out.minSections = Number(m[1]);
    out.maxSections = Number(m[1]);
  } else if ((m = t.match(/(\d{1,2})\s*(?:-|\u2013|ถึง)\s*(\d{1,2})\s*หัวข้อ/))) {
    // Thai: "6-8 หัวข้อ", "6 ถึง 8 หัวข้อ"
    out.minSections = Math.min(Number(m[1]), Number(m[2]));
    out.maxSections = Math.max(Number(m[1]), Number(m[2]));
  } else if ((m = t.match(/ไม่เกิน\s*(\d{1,2})\s*หัวข้อ/))) {
    out.maxSections = Number(m[1]);
  } else if ((m = t.match(/(?:^|[^\d.,])(\d{1,2})\s*หัวข้อ/))) {
    out.minSections = Number(m[1]);
    out.maxSections = Number(m[1]);
  }

  // Words: "1,800 words", "1.8k words", "under 2000 words", "1500-1800 words".
  // A size given for ONE part of the article ("expand the intro to 350
  // words", "add a 400-word section") is skipped: see isPartSize. The Thai
  // count is read only when there is no English one.
  const words = HAS_WORDS_RE.test(t) ? articleWordTarget(t) : thaiWordTarget(t);
  if (words > 0) out.targetWords = words;

  for (const k of Object.keys(out)) {
    if (!Number.isFinite(out[k]) || out[k] <= 0) delete out[k];
  }
  if (out.maxSections && out.maxSections > 60) delete out.maxSections;
  if (out.minSections && out.minSections > 60) delete out.minSections;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Merge freshly parsed limits over what the plan already holds. A limit the
 * new message does not mention is kept; one it does mention replaces the old
 * value. Naming a section count clears the other bound of the old range, so
 * "make it 6 sections" after "8 to 10 sections" does not leave min 8, max 6.
 */
function mergeConstraints(existing, parsed) {
  const base = {
    minSections: (existing && existing.minSections) || 0,
    maxSections: (existing && existing.maxSections) || 0,
    targetWords: (existing && existing.targetWords) || 0,
  };
  if (!parsed) return base;
  if (parsed.minSections || parsed.maxSections) {
    base.minSections = parsed.minSections || 0;
    base.maxSections = parsed.maxSections || 0;
  }
  if (parsed.targetWords) base.targetWords = parsed.targetWords;
  return base;
}

function sameConstraints(a, b) {
  return ['minSections', 'maxSections', 'targetWords'].every((k) => ((a && a[k]) || 0) === ((b && b[k]) || 0));
}

/**
 * Record limits found in `text` on the content's draft (or proposed) plan.
 * Never throws: planning must start even if this write fails.
 *
 * @returns {Promise<object|null>} the constraints now on the plan, or null
 *   when nothing was stated or nothing could be saved.
 */
async function applyWriterConstraints(content, text, PlanModel) {
  try {
    const parsed = parseWriterConstraints(text);
    if (!parsed || !content || !content._id) return null;
    const Plan = PlanModel || require('../models/Plan');
    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) return null;
    const next = mergeConstraints(plan.constraints, parsed);
    if (sameConstraints(plan.constraints, next)) return next;
    plan.constraints = next;
    await plan.save();
    return next;
  } catch (err) {
    console.error('[plan] could not record writer constraints:', err && err.message);
    return null;
  }
}

module.exports = {
  parseWriterConstraints, mergeConstraints, sameConstraints, applyWriterConstraints,
  isTargetWordCount, MIN_TARGET_WORDS, MAX_TARGET_WORDS,
};
