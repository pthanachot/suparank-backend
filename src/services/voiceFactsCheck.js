'use strict';

/**
 * Brand Voice round 4 (agency report M5 and M8): the client's facts a voice
 * rewrite must keep.
 *
 * The voice test box rewrote "It costs less than most competitors" and the
 * comparison was gone; the avatar test dropped it and the "free" trial too.
 * The prompts already say "keep every fact"; this is the check after them:
 * the facts of the user's text that a rewrite must still state, and which of
 * them the rewrite lost. Pure functions, no model.
 *
 * What counts as a fact here (kept deliberately narrow, so a good rewrite is
 * never refused for its wording):
 *  - a comparison: "less|more|lower|higher|cheaper|... than <object>": kept
 *    when the rewrite has a comparison word and the object's main word
 *    ("competitors");
 *  - "free" (a free trial, a free plan): kept when "free" is still there;
 *  - a number (14, 30%, $29): kept when the same digits are still there.
 */

const COMPARE_WORDS = 'less|more|lower|higher|cheaper|pricier|faster|slower|fewer|better|bigger|smaller|easier|simpler';
const COMPARISON_RE = new RegExp(`\\b(${COMPARE_WORDS})\\s+than\\s+([^.,;:!?\\n]{2,60})`, 'gi');
// Round 4 trace: the comparison's object ends at a clause word ("less than
// most competitors and comes with a free trial" is about competitors).
const OBJECT_END_RE = /\s(?:and|or|but|with|which|that|while|so|plus|because|if|when|who|where|for|to)\s.*$/i;
// A length to write ("a 100-word intro") is an instruction, not a fact. Other
// counts ("5 steps", "3 ways") can be the client's claims and are kept.
// Round 4 verify: whether an input is client text at all is the caller's
// call (the voice test always rewrites; the avatar test skips requests), so
// "Make every deal count. It costs less than…" is still checked here.
const OUTPUT_COUNT_RE = /^(?:\s*-\s*|\s+)words?\b/i;
const COMPARISON_KEPT_RE = new RegExp(`\\b(?:${COMPARE_WORDS}|more affordable|less expensive|below|under|cheapest|lowest)\\b`, 'i');
const FREE_RE = /\bfree\b/i;
const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
const STOP = new Set(['the', 'a', 'an', 'most', 'many', 'some', 'other', 'others', 'any', 'all', 'of', 'its', 'their', 'our', 'your', 'similar', 'comparable', 'leading', 'top', 'big', 'major']);

function clean(text) {
  return String(text || '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
}

/** The object's main word: the last word that is not a filler ("most competitors" -> "competitors"). */
function headWord(object) {
  const words = clean(object).toLowerCase().replace(/[^a-z0-9' -]/g, ' ').split(/\s+/).filter(Boolean);
  for (let i = words.length - 1; i >= 0; i -= 1) {
    if (!STOP.has(words[i]) && words[i].length > 2) return words[i];
  }
  return '';
}

/**
 * Singular or plural of a word, as a whole word. Round 4 verify (N8): every
 * plausible stem ("services" is "service" + s, not "servic" + es).
 */
function wordRe(word) {
  const w = word.toLowerCase();
  const stems = new Set([w]);
  if (w.endsWith('es')) stems.add(w.slice(0, -2));
  if (w.endsWith('s')) stems.add(w.slice(0, -1));
  const alts = [...stems].filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`\\b(?:${alts.join('|')})(?:s|es)?\\b`, 'i');
}

/** "Feel free to…" is a manner of speaking, not a free offer. */
const NOT_A_FREE_OFFER_RE = /\bfeel\s+free\b/gi;

/** A number as written, for comparison: thousands commas dropped, a decimal point kept. */
function numberKey(n) {
  return String(n).replace(/,(?=\d{3}(?!\d))/g, '');
}

// A list of two or more items ending in "and" or "or": "calculus, organic
// chemistry and physics". Each item is one to three words.
const ITEM = "[A-Za-z][A-Za-z0-9'+#-]*(?:\\s+[A-Za-z][A-Za-z0-9'+#-]*){0,2}";
const LIST_RE = new RegExp(`(${ITEM})((?:\\s*,\\s*${ITEM})*),?\\s+(?:and|or)\\s+(${ITEM})`, 'g');
const LIST_STOP = new Set([...STOP, 'and', 'or', 'like', 'such', 'as', 'for', 'in', 'on', 'with', 'to', 'from', 'by', 'at', 'is', 'are', 'it', 'we', 'you', 'they', 'this', 'that', 'more', 'less']);

/** The items of comma lists in text (only lists with a comma: "a, b and c"). */
function listItems(text) {
  const out = [];
  for (const m of text.matchAll(LIST_RE)) {
    if (!m[2]) continue; // "x and y" alone is too often a verb phrase
    const items = [m[1], ...m[2].split(',').map((s) => s.trim()).filter(Boolean), m[3]];
    for (const raw of items) {
      // The first item may carry the words before it ("subjects like calculus"):
      // only its last word counts then.
      const words = raw.trim().split(/\s+/);
      const item = raw === m[1] && words.length > 1 && LIST_STOP.has(words[words.length - 2].toLowerCase())
        ? words[words.length - 1] : raw.trim();
      if (headWord(item) && !LIST_STOP.has(item.toLowerCase())) out.push(item);
    }
  }
  return out;
}

/**
 * The facts of `input` a rewrite must keep.
 * @returns {{ kind: 'comparison'|'free'|'number', text: string, test: (out: string) => boolean }[]}
 */
function factsOf(input) {
  const text = clean(input);
  const out = [];
  if (!text) return out;
  const seen = new Set();
  for (const m of text.matchAll(COMPARISON_RE)) {
    const object = clean(m[2].replace(OBJECT_END_RE, ''));
    const head = headWord(object);
    if (!head || seen.has(`c:${head}`)) continue;
    seen.add(`c:${head}`);
    const phrase = `${m[1]} than ${object}`;
    const re = wordRe(head);
    out.push({ kind: 'comparison', text: phrase, test: (o) => COMPARISON_KEPT_RE.test(o) && re.test(o) });
  }
  if (FREE_RE.test(text.replace(NOT_A_FREE_OFFER_RE, ''))) {
    out.push({ kind: 'free', text: 'free', test: (o) => FREE_RE.test(String(o).replace(NOT_A_FREE_OFFER_RE, '')) });
  }
  // ce10 (agency report, Dec 10): the rewrite dropped the source's subjects
  // ("calculus, organic chemistry, physics"). Each item of a list in the
  // user's text must stay (its head word: "chemistry" for "organic chemistry").
  for (const item of listItems(text)) {
    const head = headWord(item);
    if (!head || seen.has(`s:${head}`)) continue;
    seen.add(`s:${head}`);
    const re = wordRe(head);
    out.push({ kind: 'subject', text: item, test: (o) => re.test(o) });
  }
  for (const m of text.matchAll(NUMBER_RE)) {
    if (OUTPUT_COUNT_RE.test(text.slice(m.index + m[0].length))) continue;
    const key = numberKey(m[0]).replace(/[.,]$/, '');
    if (!key || seen.has(`n:${key}`)) continue;
    seen.add(`n:${key}`);
    out.push({ kind: 'number', text: m[0], test: (o) => (clean(o).match(NUMBER_RE) || []).some((n) => numberKey(n).replace(/[.,]$/, '') === key) });
  }
  return out;
}

/**
 * The facts of `input` that `output` no longer states, as the user wrote
 * them ("less than most competitors", "free", "14").
 * @returns {string[]}
 */
function missingFacts(input, output) {
  const o = clean(output);
  if (!o) return [];
  return factsOf(input).filter((f) => !f.test(o)).map((f) => f.text);
}

/** The repair instruction for lost facts (appended to the rewrite prompt). */
function factsRepairLine(missing) {
  if (!Array.isArray(missing) || missing.length === 0) return '';
  const list = missing.map((m) => `"${m}"`).join(', ');
  return `Your rewrite dropped facts the user's text states. Keep each of them, stated as plainly as the user did: ${list}. Do not add other facts.`;
}

module.exports = { factsOf, missingFacts, factsRepairLine };
