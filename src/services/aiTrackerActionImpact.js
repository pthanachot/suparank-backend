'use strict';

/**
 * AI Tracker Action Items (UX audit H7, lead decision D28): the honest,
 * per-item estimate of what one item would do to the Visibility score, the
 * priority that follows from it, and the plain-text brief handed to the
 * Content Editor.
 *
 * The score (D1) is the headline Visibility score of services/
 * aiTrackerVisibility.js, used as is: no weights and no scorable rule live
 * here. A prompt score is promptVisibility (the shared formula over the
 * prompt's scorable answers, rounded, as the prompt table shows it); the
 * headline is averagePromptVisibility: the mean of the rounded prompt scores,
 * rounded, with the not-scored prompts left out.
 *
 * An estimate re-scores the latest answers as if only this one item were
 * done, and is the move of the HEADLINE in whole points:
 *   uplift = headline(after) - headline(before)
 * with both headlines rounded exactly as averagePromptVisibility rounds them
 * (a headline with no scored prompt counts as 0). So "Score: +3 pts" is the
 * number the dashboard would move by, not an unrounded average that the
 * headline may never show.
 *  - citation items: the target answers link to the site (exact);
 *  - mention items: low end = named last and not linked, high end = named
 *    first and linked. The low end can be below zero (being named last and
 *    unlinked lowers the rank and citation averages), so the copy then says
 *    "up to +H pts".
 * Items are estimated one at a time, so they do not add up.
 */

const { promptVisibility } = require('./aiTrackerVisibility');

const ACTION_HIGH_PTS = 8;
const ACTION_MEDIUM_PTS = 4;
const BRIEF_MAX = 4000;

/** The headline from the sum and count of the rounded prompt scores, the
 *  way averagePromptVisibility rounds it; 0 when no prompt is scored. */
const headlineOf = (sum, n) => (n > 0 ? Math.round(sum / n) : 0);

/**
 * The scores every estimate starts from, computed once per list of results:
 * each prompt's score (promptVisibility: rounded, or null when not scored),
 * their sum and count, and which result holds each answer object.
 * generateActionItems builds it once and hands it to every estimateUplift
 * call, so a pass over N items and P prompts costs O(N + P) prompt scorings
 * instead of O(N x P). The rounded scores are integers, so the sum is exact
 * and taking one prompt out and putting its new score in gives the same
 * headline as averagePromptVisibility over the changed results.
 */
function scoreBase(results) {
  const list = (results || []).filter((r) => r && Array.isArray(r.platforms));
  let sum = 0;
  let n = 0;
  const resultOf = new Map();
  const scores = list.map((r, i) => {
    for (const p of r.platforms) if (p && typeof p === 'object') resultOf.set(p, i);
    const s = promptVisibility(r.platforms);
    if (s != null) { sum += s; n += 1; }
    return s;
  });
  return { list, scores, sum, n, resultOf };
}

/**
 * Score uplift { low, high } in whole points for one item: how far the
 * headline would move (headline after minus headline before).
 * `targets` is a Set of the answer objects (from `results`) the item fixes.
 * mode 'citation': the targets link to the site. mode 'mention': the targets
 * name the brand (low: last, unlinked; high: first, linked).
 * `base` (optional): scoreBase(results), shared by every item of one pass.
 * Only the prompts holding a target are re-scored (the score is an average
 * of prompt scores).
 */
function estimateUplift(results, targets, mode, base = null) {
  if (!targets || targets.size === 0) return { low: 0, high: 0 };
  const { list, scores, sum, n, resultOf } = base || scoreBase(results);
  const affected = [...new Set([...targets].map((p) => resultOf.get(p)).filter((i) => i !== undefined))]
    .sort((a, b) => a - b);
  if (affected.length === 0) return { low: 0, high: 0 };
  const before = headlineOf(sum, n);
  const moveWith = (patch) => {
    let s2 = sum;
    let n2 = n;
    for (const i of affected) {
      if (scores[i] != null) { s2 -= scores[i]; n2 -= 1; }
      const next = promptVisibility(list[i].platforms.map((p) => (targets.has(p) ? { ...p, ...patch } : p)));
      if (next != null) { s2 += next; n2 += 1; }
    }
    return headlineOf(s2, n2) - before;
  };
  if (mode === 'citation') {
    const d = moveWith({ cited: true });
    return { low: d, high: d };
  }
  const low = moveWith({ mentioned: true, cited: false, ownSubjectOnly: false, position: 10 });
  const high = moveWith({ mentioned: true, cited: true, ownSubjectOnly: false, position: 1 });
  return { low: Math.min(low, high), high: Math.max(low, high) };
}

const ptsWord = (n) => (Math.abs(n) === 1 ? 'pt' : 'pts');

/**
 * The uplift as copy: "Score: +9 pts", "Score: up to +7 pts",
 * "Score: +2 to +7 pts" or "Score: under +1 pt". Mirrors the frontend
 * formatUplift (ai-tracker/actionItemsFormat.ts).
 */
function formatUpliftText(uplift) {
  const high = Number.isFinite(uplift?.high) ? Math.round(uplift.high) : 0;
  const low = Number.isFinite(uplift?.low) ? Math.round(uplift.low) : 0;
  if (high < 1) return 'Score: under +1 pt';
  if (low < 1) return `Score: up to +${high} ${ptsWord(high)}`;
  if (low === high) return `Score: +${high} ${ptsWord(high)}`;
  return `Score: +${low} to +${high} ${ptsWord(high)}`;
}

/** Priority from the high end of the estimate (D28): >= 8 high, 4-7 medium, < 4 low. */
function priorityFromUplift(uplift) {
  const high = Number.isFinite(uplift?.high) ? uplift.high : 0;
  if (high >= ACTION_HIGH_PTS) return 'high';
  if (high >= ACTION_MEDIUM_PTS) return 'medium';
  return 'low';
}

/** "A", "A and B", "A, B and C". */
function joinList(list) {
  const items = (list || []).filter(Boolean);
  if (items.length <= 1) return items[0] || '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Plain text, no em dashes, control characters dropped, capped. */
function cleanBrief(text) {
  return String(text || '')
    .replace(/[–—]/g, '-')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim()
    .slice(0, BRIEF_MAX);
}

/**
 * The brief for the Content Editor (it lands in the wizard's "Context &
 * Instructions"). One idea per sentence; a sentence whose list is empty is
 * left out.
 */
function buildBrief({ kind, brand, site, engines, engineCount = 1, prompt, rivals = [], sources = [] }) {
  const q = `"${prompt}"`;
  const one = engineCount === 1;
  const lines = [];
  if (kind === 'citation') {
    lines.push(`Goal: get ${site} cited by ${engines} for ${q}.`);
    lines.push(sources.length > 0
      ? `${engines} already ${one ? 'names' : 'name'} ${brand} but ${one ? 'links' : 'link'} to ${joinList(sources)} instead.`
      : `${engines} already ${one ? 'names' : 'name'} ${brand} but ${one ? 'does' : 'do'} not link to ${site}.`);
    lines.push('Put a short, direct answer to the question near the top.');
    lines.push('Add an FAQ section with this question, marked up with FAQ schema.');
    lines.push('Include facts or data that others can quote.');
  } else {
    lines.push(`Goal: get ${brand} named in the ${engines} answer to ${q}.`);
    if (rivals.length > 0) lines.push(`${engines} named ${joinList(rivals)} instead.`);
    lines.push('Answer the question directly in the first paragraph.');
    if (rivals.length > 0) lines.push(`Compare ${brand} with ${joinList(rivals)}, with facts for each.`);
    if (sources.length > 0) lines.push(`${engines} cited these sources: ${joinList(sources)}.`);
    lines.push('Add an FAQ section that uses the question as written.');
  }
  return cleanBrief(lines.join('\n'));
}

module.exports = {
  ACTION_HIGH_PTS,
  ACTION_MEDIUM_PTS,
  BRIEF_MAX,
  scoreBase,
  estimateUplift,
  formatUpliftText,
  priorityFromUplift,
  buildBrief,
  cleanBrief,
};
