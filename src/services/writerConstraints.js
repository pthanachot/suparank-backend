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
// One rule for every reader: config/wordTarget.js. Re-exported under the
// names the plan PATCH check (planValidator) already uses.
const {
  MIN_TARGET_WORDS,
  MAX_TARGET_WORDS,
  isValidTargetWordCount: isTargetWordCount,
} = require('../config/wordTarget');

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
// words"), not a part, unless it is "sections of" or the size is given for
// every one of them (QA R8, below).
//
// QA R8 (B100): "exactly 5 sections", then "each of the 5 sections should be
// 300 words", showed "Article target from your message: 300 words. The
// sections add up to 1,500." Only "each" right AFTER the number was read as a
// part size; "each", "every", "all sections" before it, "apiece" and
// "300-word sections" were not. A size given for every section is a part size
// (EVERY_PART), and with the section count it is the article's length:
// N sections x size (see sectionWordSize and statedConstraints).
// "each"/"every" count only when they are about the sections ("each section",
// "every one of them", "each should be"), not "every detail in 900 words".
const SECTION_WORDS = '(?:sections?|headings?|h2s?|parts?)';
const EVERY_PART = `(?:(?:each|every)\\s+(?:of\\s+(?:the|these|those)\\s+)?(?:[\\w-]+\\s+)?(?:${SECTION_WORDS}|one)`
  + '|each\\s+of\\s+them|each(?=\\s+(?:should|must|needs?|gets?|has|have|be|at|to|about|around|roughly|\\d))|apiece'
  + `|all\\s+(?:the\\s+|of\\s+the\\s+)?(?:\\w+\\s+)?${SECTION_WORDS})`;
const PART_CUE_RE = new RegExp(`\\b(?:${EVERY_PART}|sections?\\s+of|section(?!s)|intro(?:duction)?|conclusion|paragraph|faqs?|summary|meta description|title)\\b`, 'g');
const ARTICLE_CUE_RE = /\b(?:article|post|blog|piece|draft|total|overall|whole|entire|altogether|together|combined|in all)\b/g;
const PART_WORD = '(?:sections?|intro(?:duction)?|conclusion|paragraph|faqs?|summary)';
const ARTICLE_AFTER_RE = new RegExp(
  '^\\s*(?:in total|total|overall|altogether|in all'
  + '|(?:for|in|across)\\s+(?:the|this|my|our|your)\\s+(?:(?:whole|entire|full)\\s+)?(?:article|post|piece|blog|draft|guide)\\b'
  + '|(?:article|post|piece|blog|draft|guide)\\b)'
  + `(?!\\s+${PART_WORD}\\b)`,
);
const PER_PART_AFTER_RE = /^\s*(?:per|each|a|apiece|for each|in each|for every|in every|for all)\b/;
// "... for the intro", "a 200-word section", and "300-word sections".
const PART_AFTER_RE = /^\s*(?:(?:(?:for|to|in|on|into)\s+(?:(?:the|this|that|each|every|a|an|my|our)\s+)?(?:[\w'-]+\s+){0,3}?)?(?:section(?!s)|intro(?:duction)?|conclusion|paragraph|faqs?|summary)|(?:long\s+)?(?:sections|headings|h2s))\b/;
// The size is for EVERY section: stated before the number ("each section
// should be 300 words", "all 5 sections 300 words") or right after it ("300
// words each", "300 words per section", "300-word sections").
const EVERY_BEFORE_RE = new RegExp(`\\b${EVERY_PART}\\b`);
const EVERY_AFTER_RE = /^\s*(?:each|apiece|per\s+(?:section|heading|h2|part)|a\s+(?:section|heading|piece)|(?:for|in)\s+(?:each|every|all)\b|(?:long\s+)?(?:sections|headings|h2s)\b)/;
// "add two sections of 350 words each": the size of what is added, not of
// every section.
const ADDITIVE_RE = /\b(?:add|adding|append|insert|include|another|one more|extra|additional|new)\b/;
// A sentence that opens on the part it is about: "For the pricing section,",
// "In the conclusion,".
const PART_SCOPE_RE = new RegExp(
  '^\\s*(?:for|in|on|within|regarding|as for|about)\\s+(?:(?:the|this|that|each|every|a|an|my|our|your)\\s+)?'
  + `(?:[\\w'-]+\\s+){0,4}?${PART_WORD}\\s*$`,
);
const ENGLISH_CUES = {
  part: PART_CUE_RE, article: ARTICLE_CUE_RE, articleAfter: ARTICLE_AFTER_RE, partAfter: [PER_PART_AFTER_RE, PART_AFTER_RE], scope: PART_SCOPE_RE,
  everyBefore: EVERY_BEFORE_RE, everyAfter: EVERY_AFTER_RE, additive: ADDITIVE_RE,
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
  // "แต่ละหัวข้อ 300 คำ", "ทุกหัวข้อ 300 คำ", "หัวข้อละ 300 คำ" (each heading).
  everyBefore: /แต่ละ|ทุก\s*(?:หัวข้อ|ส่วน)|(?:หัวข้อ|ส่วน)ละ/,
  everyAfter: /^\s*(?:ต่อ|แต่ละ|ทุก)\s*(?:หัวข้อ|ส่วน)/,
  additive: /เพิ่ม|อีก\s*\d|ใหม่/,
};

function lastCueEnd(re, s) {
  let end = -1;
  re.lastIndex = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) end = m.index + m[0].length;
  return end;
}

/** The clause before the number at t[start]: the sentence it is in, at most 120 characters. */
function clauseBefore(t, start) {
  return t.slice(Math.max(0, start - 120), start).split(/[.!?\n;]/).pop();
}

/** Is the word count n, at t[start:end], the size of one part of the article? */
function isPartSize(t, start, end, n, cues) {
  const after = t.slice(end, end + 48);
  if (cues.articleAfter.test(after)) return false;
  if (cues.partAfter.some((re) => re.test(after))) return true;
  let before = clauseBefore(t, start);
  if (n >= 1000) {
    const phrases = before.split(',');
    if (!(phrases.length > 1 && cues.scope && cues.scope.test(phrases[0]))) before = phrases.pop();
  }
  const part = lastCueEnd(cues.part, before);
  return part > -1 && part > lastCueEnd(cues.article, before);
}

// Not a size at all: a change ("50 words longer", "by 50 words") or a bound
// ("at most 300 words each"). N x that is not the article's length.
const NOT_A_SIZE_AFTER_RE = /^\s*(?:longer|shorter|more|less|fewer|extra|additional)\b/;
const NOT_A_SIZE_BEFORE_RE = /\b(?:by|another|extra|additional|plus|minus|at least|at most|under|over|up to|no more than|not more than|less than|fewer than|more than|maximum(?: of)?|max(?: of)?|minimum(?: of)?|min(?: of)?|within)\s+(?:(?:about|around|roughly|approximately)\s+)?~?\s*$/;

/** Is the part size at t[start:end] given for every section (not for one part,
 *  not for sections the message adds, and an exact size, not a change or a
 *  bound)? */
function isEverySectionSize(t, start, end, cues) {
  if (cues.additive.test(t)) return false;
  const after = t.slice(end, end + 48);
  const before = clauseBefore(t, start);
  if (NOT_A_SIZE_AFTER_RE.test(after) || NOT_A_SIZE_BEFORE_RE.test(before)) return false;
  return cues.everyAfter.test(after) || cues.everyBefore.test(before);
}

/** The word counts in t: ranges first (at their middle), then single counts. */
function wordCounts(t) {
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
  return [...ranges, ...singles];
}

/**
 * The article's word total in t, or 0: a range first ("1500-1800 words"), then
 * a single count, in each case the first one that is a target and not a
 * per-part size.
 */
function articleWordTarget(t) {
  for (const c of wordCounts(t)) {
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

// "300 คำต่อหัวข้อ" (300 words per heading): THAI_WORDS_RE leaves it out, so
// it is read here.
const THAI_PER_SECTION_RE = new RegExp(`${NUM}\\s*คำ\\s*ต่อ\\s*(?:หัวข้อ|ส่วน)`);

/**
 * QA R8 (B100): the size the message gives for EVERY section ("300 words
 * each", "each of the 5 sections should be 300 words", "300-word sections"),
 * or 0. Not the size of one part ("a 150-word intro") and not of sections the
 * message adds ("add two sections of 350 words each").
 */
function sectionWordSize(text) {
  if (typeof text !== 'string' || !text.trim()) return 0;
  const t = text.toLowerCase();
  if (HAS_WORDS_RE.test(t)) {
    for (const c of wordCounts(t)) {
      if (c.n > 0 && isPartSize(t, c.start, c.end, c.n, ENGLISH_CUES) && isEverySectionSize(t, c.start, c.end, ENGLISH_CUES)) return c.n;
    }
    return 0;
  }
  const per = THAI_PER_SECTION_RE.exec(t);
  if (per) return THAI_CUES.additive.test(t) ? 0 : toInt(per[1]);
  for (const m of t.matchAll(THAI_WORDS_RE)) {
    const n = toInt(m[1]);
    const end = m.index + m[0].length;
    if (n > 0 && isPartSize(t, m.index, end, n, THAI_CUES) && isEverySectionSize(t, m.index, end, THAI_CUES)) return n;
  }
  return 0;
}

// QA R8 (N17): a message that says it is only a question, or that nothing may
// change ("Question only, do not edit anything: is 5 sections enough?"), and a
// message that only asks a question ("Are 5 sections enough?") set no limit.
// TWIN: the engine's patterns of the same names (internal/engine/
// plan_answer.go: noChangeRe, questionWordOpenRe, questionAuxOpenRe,
// sentenceBreakRe, requestCueRe), which answer such a message without offering
// the plan tools. The two test files hold the same messages
// (tests/qaR8PlanMode.test.js, r8_plan_answer_test.go).
const NO_CHANGE_RE = /\b(?:question only|only a question|just a question|just asking|(?:do not|don't|dont|never)\s+(?:edit|change|modify|touch|update|alter|rewrite)\s+(?:anything|a thing)|without\s+(?:editing|changing|modifying|touching|updating|altering)\s+anything|(?:edit|change|modify|touch|update)\s+nothing)\b/i;
const NO_CHANGE_ELSE_RE = /\b(?:anything|nothing)\s+else\b/i;
const NO_CHANGE_THAI_RE = /(?:ไม่ต้อง|อย่า|ห้าม)\s*(?:แก้ไข|แก้|เปลี่ยน|ปรับ)\s*อะไร|ถามเฉย\s*ๆ|แค่ถาม|คำถามเท่านั้น/;
const NO_CHANGE_THAI_ELSE_RE = /อะไร\s*(?:อย่าง)?อื่น/;

/** Does the message say it is only a question, or that nothing may be changed? */
function asksForNoChange(text) {
  if (typeof text !== 'string') return false;
  if (NO_CHANGE_RE.test(text) && !NO_CHANGE_ELSE_RE.test(text)) return true;
  return NO_CHANGE_THAI_RE.test(text) && !NO_CHANGE_THAI_ELSE_RE.test(text);
}

// One sentence that opens as a question: a question word, or an auxiliary with
// a question mark at the end ("Is the intro too long?", not "Do not touch
// section 2").
const QUESTION_WORD_OPEN_RE = /^\W*(?:(?:quick\s+)?question\s*[:,-]\s*)?(?:how|what|which|who|whom|whose|where|when|why)\b/i;
const QUESTION_AUX_OPEN_RE = /^\W*(?:(?:quick\s+)?question\s*[:,-]\s*)?(?:is|are|am|was|were|do|does|did|has|have|had)\b/i;
const SENTENCE_BREAK_RE = /[.!?]\s+\S/;
// A request, whatever its form ("can you", "please", "why not", "what if",
// "is it possible to", or a verb that changes the plan).
const REQUEST_CUE_RE = new RegExp('\\b(?:(?:can|could|would|will|should|shall|may|might|must)\\s+(?:you|we|i)|'
  + "please|let's|lets|do\\s+not|don't|dont|why\\s+(?:not|can't|cant)|how\\s+about|what\\s+about|what\\s+if|"
  + "possible\\s+to|a\\s+way\\s+to|i\\s+(?:want|need|would\\s+like)|i'd\\s+like|make\\s+sure|"
  + 'add|remove|delete|drop|cut|merge|combine|split|rename|reorder|move|change|update|replace|rewrite|revise|'
  + 'expand|shorten|lengthen|make|set|fix|trim|reduce|increase|write|create|build|include|exclude|swap|put|'
  + 'turn|convert|insert|shrink|extend|adjust|edit|modify|use|keep|give)\\b', 'i');

/** Is the message one question and nothing else (English; narrow on purpose)? */
function onlyAsksAQuestion(text) {
  const m = typeof text === 'string' ? text.trim() : '';
  if (!m || SENTENCE_BREAK_RE.test(m) || REQUEST_CUE_RE.test(m)) return false;
  if (QUESTION_WORD_OPEN_RE.test(m)) return true;
  return QUESTION_AUX_OPEN_RE.test(m) && m.endsWith('?');
}

/** Does the message ask for nothing to be changed: it says so, or it only asks a question? */
function leavesThePlanAlone(text) {
  return asksForNoChange(text) || onlyAsksAQuestion(text);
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
 * The limits `text` states, merged over what the plan holds (`existing`), or
 * null when it states none (or only asks a question, or asks for no change).
 *
 * QA R8 (B100): a size for every section is the article's length once the
 * section count is known: the exact count the writer gave (in this message or
 * an earlier one), else the number of sections the plan has now
 * (`sectionCount`, when it is inside the writer's range). "5 sections", then
 * "300 words each" records 1,500 words. A total stated in the same message
 * wins ("300 words each, 1,800 words in total").
 */
function statedConstraints(existing, text, sectionCount = 0) {
  if (leavesThePlanAlone(text)) return null;
  const parsed = parseWriterConstraints(text);
  const each = sectionWordSize(text);
  if (!parsed && !each) return null;
  const next = mergeConstraints(existing, parsed);
  if (each && !(parsed && parsed.targetWords)) {
    const have = Math.max(0, Math.floor(Number(sectionCount) || 0));
    const inRange = have > 0 && have >= next.minSections && (!next.maxSections || have <= next.maxSections);
    const count = next.minSections && next.minSections === next.maxSections ? next.minSections : (inRange ? have : 0);
    if (isTargetWordCount(count * each)) next.targetWords = count * each;
  }
  return next;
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
    // Cheap exit before the plan read: the message states nothing.
    if (!content || !content._id || !statedConstraints(null, text)) return null;
    const Plan = PlanModel || require('../models/Plan');
    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) return null;
    const next = statedConstraints(plan.constraints, text, (plan.sections || []).length);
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
  statedConstraints, sectionWordSize, asksForNoChange, onlyAsksAQuestion, leavesThePlanAlone,
  isTargetWordCount, MIN_TARGET_WORDS, MAX_TARGET_WORDS,
};
