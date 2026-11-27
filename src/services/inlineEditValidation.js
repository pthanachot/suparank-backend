'use strict';

/**
 * Server-side copy of the editor's inline-edit reply check
 * (suparank/components/editor/inlineSelection.ts validateInlineResult).
 *
 * Why it exists here: the inline-edit route charges when it returns 200. The
 * editor then runs this same check and refuses a bad reply (a dropped link, a
 * whole-selection bold wrapper, commentary instead of text, added paragraph
 * breaks). If only the editor checked, the writer would pay for a reply that
 * was never offered. Running the identical check BEFORE the charge means a
 * reply the editor would refuse is answered 422 and costs 0.
 *
 * Keep the two in step: tests/inlineEditRoute.test.js replays the same cases
 * the frontend test uses.
 */

function linkUrls(md) {
  const out = [];
  const re = /\]\(([^)\s]+)[^)]*\)/g;
  let m;
  while ((m = re.exec(md))) out.push(m[1]);
  return out;
}

function isWholeBold(md) {
  const t = md.trim();
  if (t.length < 5 || !t.startsWith('**') || !t.endsWith('**')) return false;
  return !t.slice(2, -2).includes('**');
}

const META_SUBJECT = /\b(text|selection|links?|document|paragraph|content|sentence|section|passage|step)\b/i;
const META_VERB = /\b(has|have) been (updated|rewritten|expanded|shortened|revised|edited|changed|improved|simplified)\b|\balready present in the document\b|\bno further (action|changes?) (is|are) needed\b/i;

function isMetaComment(selected, edited) {
  const e = edited.trim();
  if (e.length > 400 || !META_VERB.test(e) || !META_SUBJECT.test(e)) return false;
  if (META_VERB.test(selected)) return false;
  const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  const sel = new Set(words(selected));
  const ew = words(e);
  if (ew.length === 0) return true;
  const shared = ew.filter((w) => sel.has(w)).length;
  return (shared * 100) / ew.length < 40;
}

const PROBLEM_ERRORS = {
  'link-dropped': 'edit dropped a link from the selection',
  'bold-wrapper': 'edit changed the formatting of the whole selection',
  'meta-comment': 'model returned commentary instead of replacement text',
  'block-markup': 'edit added paragraph breaks to an inline selection',
  'number-added': 'edit added a number that was not in the selection',
  'em-dash': 'edit used an em dash',
};

// V8 review list "Soften" (action "review-soften"): the reply may not add an
// em dash (the ones the selection already had may stay: refusing them would
// cost the writer a billed retry) and may not bring a number of its own (each
// digit run is in the selection or is the current year). The editor runs the
// same rule (components/editor/inlineSelection.ts) and both repos assert the
// same case table (SOFTEN_GUARD_CASES in tests/reviewListActions.test.js).
const REVIEW_SOFTEN_ACTION = 'review-soften';
function digitRuns(s) {
  const out = new Set();
  for (const m of s.match(/\d+(?:[.,\s]\d+)*/g) || []) out.add(m.replace(/[,\s]/g, ''));
  return out;
}
const emDashes = (s) => s.split('\u2014').length - 1;
function softenProblem(selectedMd, editedMd) {
  if (emDashes(editedMd) > emDashes(selectedMd)) return 'em-dash';
  const have = digitRuns(selectedMd);
  const year = String(new Date().getFullYear());
  for (const n of digitRuns(editedMd)) if (!have.has(n) && n !== year) return 'number-added';
  return null;
}

/**
 * @param {string} selectedMd  the selection as inline Markdown
 * @param {string} editedMd    the model's replacement
 * @param {string} [actionId]  toolbar action; "custom" (free text) may drop links
 * @returns {string|null} the engine-style error text, or null when acceptable
 */
function inlineReplyProblem(selectedMd, editedMd, actionId) {
  if (typeof selectedMd !== 'string' || typeof editedMd !== 'string') return null;
  let problem = null;
  if (isMetaComment(selectedMd, editedMd)) problem = 'meta-comment';
  else if (isWholeBold(editedMd) && !isWholeBold(selectedMd)) problem = 'bold-wrapper';
  if (!problem && actionId !== 'custom') {
    for (const u of linkUrls(selectedMd)) {
      if (!editedMd.includes('(' + u)) { problem = 'link-dropped'; break; }
    }
  }
  if (!problem && /\n\s*\n/.test(editedMd.trim()) && !/\n\s*\n/.test(selectedMd.trim())) problem = 'block-markup';
  if (!problem && actionId === REVIEW_SOFTEN_ACTION) problem = softenProblem(selectedMd, editedMd);
  return problem ? PROBLEM_ERRORS[problem] : null;
}

/**
 * QA R6 N11: the reply without the words it repeats from around the
 * selection. TWIN of the editor's trimRepeatedNeighbours
 * (suparank/components/editor/inlineSelection.ts, set D): Expand on the
 * fragment "There are" in "There are two errors in this sentence." returned
 * "two errors in this sentence.", the words that follow. The editor drops the
 * reply's last words when they are the words right after the selection, and
 * its first words when they are the words right before it: two or more
 * words, or all of them (case and punctuation ignored); a repeat that
 * carries Markdown formatting is left alone. '' when the reply was only a
 * repeat: the editor then changes nothing, so the route must not charge.
 * tests/inlineEditRepeat.test.js replays the editor's cases.
 */
function trimRepeatedNeighbours(reply, before, after) {
  const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const tokens = (t) => [...t.matchAll(/\S+/g)].map((m) => ({ w: norm(m[0]), at: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  const MD = /[*_`\\[\]()~]/;
  let out = String(reply).trim();
  const nextWords = tokens(after).filter((t) => t.w);
  let rw = tokens(out).filter((t) => t.w);
  for (let k = Math.min(rw.length, nextWords.length); k >= 1; k--) {
    if (k < 2 && k < nextWords.length) break;
    const tail = rw.slice(rw.length - k);
    if (tail.every((t, i) => t.w === nextWords[i].w)) {
      const cut = out.slice(tail[0].at);
      if (!MD.test(cut)) out = out.slice(0, tail[0].at).trimEnd();
      break;
    }
  }
  const prevWords = tokens(before).filter((t) => t.w);
  rw = tokens(out).filter((t) => t.w);
  for (let k = Math.min(rw.length, prevWords.length); k >= 1; k--) {
    if (k < 2 && k < prevWords.length) break;
    const head = rw.slice(0, k);
    if (head.every((t, i) => t.w === prevWords[prevWords.length - k + i].w)) {
      const cut = out.slice(0, head[k - 1].end);
      if (!MD.test(cut)) out = out.slice(head[k - 1].end).trimStart();
      break;
    }
  }
  return out;
}

/** The 422 error of a reply that only repeated the text around the selection. */
const REPEAT_ONLY_ERROR = 'edit only repeated the text around the selection';
/** Longest surrounding text the route reads (the block context cap). */
const MAX_SURROUNDING = 8000;

/**
 * QA R6 N11: is the reply only the words around the selection? Read only when
 * the editor sent the plain text before and after the selection (an older
 * editor sends neither, and the route then charges as before).
 * @returns {boolean}
 */
function repeatsOnlySurroundings(editedMd, textBefore, textAfter) {
  const ok = (v) => typeof v === 'string' && v.length <= MAX_SURROUNDING;
  if (typeof editedMd !== 'string' || !ok(textBefore) || !ok(textAfter)) return false;
  if (!textBefore.trim() && !textAfter.trim()) return false;
  return editedMd.trim() !== '' && trimRepeatedNeighbours(editedMd, textBefore, textAfter) === '';
}

module.exports = { inlineReplyProblem, REVIEW_SOFTEN_ACTION, trimRepeatedNeighbours, repeatsOnlySurroundings, REPEAT_ONLY_ERROR };
