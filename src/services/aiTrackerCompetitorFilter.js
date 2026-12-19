'use strict';

/**
 * AI Tracker bug report v3 (M4): names the analyzer lists that are not
 * competitors. A competitor is a company, product, app or service a user
 * could choose instead of the tracked brand. Deterministic and pure; used by
 * the scan engine's nonCompetitorReason, so it applies at parse time
 * (rankByAnswerText) and at read time for stored scans
 * (aiTrackerView.normalizePlatformBrands -> isNonCompetitorBrand).
 *
 *  - a question as a name ("Who Wants to Be a Millionaire?"): a show or game;
 *  - a name every occurrence of which sits in a sentence that sets it apart
 *    from the brand ("also refers to", "unrelated", "not to be confused",
 *    "not affiliated", "different company"), or in the sentence right after
 *    one when that sentence goes on about it ("It is modeled after ...");
 *  - a name every occurrence of which is followed by method, technique,
 *    notes, note-taking, system or framework ("Cornell notes", "the Cornell
 *    note-taking method", "the Feynman technique");
 *  - a name on the tracker's ignore list (contract 5: `ignoreNames`, read
 *    defensively: missing or not a list means none).
 * A real competitor (Quizlet, Anki, Knowt, NotebookLM, HubSpot, Salesforce)
 * named as an option anywhere in the answer is never dropped: every rule
 * needs EVERY occurrence to match.
 */

// Review (v3 lane B): "unrelated" only as a description ("an unrelated
// casual trivia game", "is unrelated"), not a lead-in ("Unrelated to
// pricing, Anki is ..."); the cue must come BEFORE the name in its sentence
// (setApartOccurrence), so "Notion, not to be confused with Notion Capital"
// sets apart Notion Capital, not Notion.
const SET_APART = /\b(?:(?:an?|is|are|was|were|completely|entirely|totally)\s+unrelated|also\s+refers?\s+to|also\s+(?:the\s+)?name\s+of|not\s+to\s+be\s+confused|not\s+affiliated|no\s+affiliation)\b/i;
// "Ace Quiz Pro is a different company": the cue AFTER the name it sets apart.
const SET_APART_SUBJECT = /\b(?:is|are|was|were)\s+(?:a\s+|an\s+)?(?:completely\s+|entirely\s+|totally\s+)?(?:different|separate|unrelated)\s+(?:company|product|app|brand|business|service|game)\b/i;
// The sentence right after a set-apart one, about the same thing, or one that
// goes on in lower case (after an ellipsis or an abbreviation).
const FOLLOW_ON = /^\s*(?:it|this|that|its|the\s+(?:game|app|show|series|film|movie|book|company))\b/i;
const LOWER_START = /^\s*\p{Ll}/u;
// Right after the name: it is a method, not a product.
const METHOD_AFTER = /^(?:['’]s)?[\s"”'’*_)\]]*(?:-\s*)?(?:methods?|techniques?|notes?|note-?taking|systems?|frameworks?)\b/i;

/** "Who Wants to Be a Millionaire?": a question is a title, not a brand. */
function isQuestionName(name) {
  // Review (v3 lane B): a real question (2+ words, a question word or verb
  // first), not a brand the analyzer copied with a "?" ("Notion?").
  if (typeof name !== 'string' || !/\?\s*$/.test(name.trim())) return false;
  const words = name.trim().replace(/^["'“‘]+/, '').split(/\s+/);
  return words.length >= 2 && /^(?:who|what|which|where|when|why|how|is|are|am|was|were|do|does|did|can|could|will|would|should|shall|have|has|had|may|might|must)$/i.test(words[0]);
}

const ignoreKey = (s) => String(s || '').toLowerCase().replace(/^\s*the\s+/, '').replace(/[^\p{L}\p{N}]+/gu, '');

/** Is `name` on the ignore list (contract 5 `ignoreNames`)? Case, spaces and punctuation do not matter. */
function isIgnoredName(name, ignoreNames) {
  if (typeof name !== 'string' || !Array.isArray(ignoreNames) || ignoreNames.length === 0) return false;
  const key = ignoreKey(name);
  if (!key) return false;
  return ignoreNames.some((n) => typeof n === 'string' && ignoreKey(n) === key);
}

// A sentence end at i: ".", "!" or "?" followed by a space or the end; an
// ellipsis ("...", "…") is not one.
const endsSentence = (prose, i) => /[.!?]/.test(prose[i]) && !(prose[i] === '.' && prose[i - 1] === '.')
  && (i + 1 >= prose.length || /\s/.test(prose[i + 1]));

/** [start, end) of the sentence around [at, at + len) in `prose` (a line break also ends one). */
function sentenceBounds(prose, at, len) {
  let s = at;
  while (s > 0) {
    if (prose[s - 1] === '\n' || endsSentence(prose, s - 1)) break;
    s--;
  }
  let e = at + len;
  while (e < prose.length) {
    if (prose[e] === '\n') break;
    e++;
    if (endsSentence(prose, e - 1)) break;
  }
  return [s, e];
}

/** Does the occurrence sit in a sentence that sets it apart (or right after one, about it)? */
function setApartOccurrence(prose, at, len) {
  const [s, e] = sentenceBounds(prose, at, len);
  const cue = prose.slice(s, e).match(SET_APART);
  if (cue && s + cue.index < at) return true;
  const subj = prose.slice(s, e).match(SET_APART_SUBJECT);
  if (subj && s + subj.index >= at + len) return true;
  const own = prose.slice(s, e);
  if (!FOLLOW_ON.test(own) && !LOWER_START.test(own)) return false;
  // The sentence before, on the same line (it ends with the punctuation at s - 1).
  if (s === 0 || prose[s - 1] === '\n') return false;
  let ps = s - 1;
  while (ps > 0) {
    if (prose[ps - 1] === '\n' || endsSentence(prose, ps - 1)) break;
    ps--;
  }
  return SET_APART.test(prose.slice(ps, s));
}

/** Is the occurrence followed by method / technique / notes / note-taking / system / framework? */
function methodOccurrence(prose, at, len) {
  return METHOD_AFTER.test(prose.slice(at + len, at + len + 40));
}

/**
 * Why `name` is not a competitor, from the name alone, or null:
 * 'not_a_brand' (a question) or 'ignored' (the ignore list).
 */
function nameReason(name, { ignoreNames = null } = {}) {
  if (isQuestionName(name)) return 'not_a_brand';
  if (isIgnoredName(name, ignoreNames)) return 'ignored';
  return null;
}

/**
 * Why `name` is not a competitor in this prose, or null: 'set_apart' (every
 * occurrence in an "also refers to / unrelated / not to be confused" note),
 * 'method' (every occurrence followed by method, technique, notes, ...).
 * `occurrences`: [{ at, len }] where the prose names it (the scan engine's
 * brandOccurrences); none means no judgement (null).
 */
function proseReason(prose, occurrences) {
  if (typeof prose !== 'string' || !prose || !Array.isArray(occurrences) || occurrences.length === 0) return null;
  if (occurrences.every((o) => setApartOccurrence(prose, o.at, o.len))) return 'set_apart';
  if (occurrences.every((o) => methodOccurrence(prose, o.at, o.len))) return 'method';
  return null;
}

module.exports = {
  isQuestionName,
  isIgnoredName,
  nameReason,
  proseReason,
  __test: { sentenceBounds, setApartOccurrence, methodOccurrence },
};
