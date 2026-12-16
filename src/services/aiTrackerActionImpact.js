'use strict';

/**
 * AI Tracker Action Items (UX audit H7, lead decision D28): the honest,
 * per-item estimate of what one item would do to the Visibility score, the
 * priority that follows from it, and the plain-text brief handed to the
 * Content Editor.
 *
 * The score (D1): the AVERAGE OF THE PROMPT SCORES, each prompt counting
 * once. A prompt score is mention rate x 40% + rank score x 30% + citation
 * rate x 30% over that prompt's scorable answers (an unmeasured rank is left
 * out and its weight shared; a citation counts only when the answer names
 * the brand). Errored answers and subject-only answers (the prompt names the
 * brand, D2) are not scorable; a prompt with no scorable answer is left out.
 * The weights and the rank score come from services/aiTrackerVisibility.js,
 * so the estimate moves with the headline formula. If the score lane exports
 * a shared "average of prompt scores" helper, scoreOfResults should call it.
 *
 * An estimate re-scores the latest answers as if only this one item were done:
 *  - citation items: the target answers link to the site (exact);
 *  - mention items: low end = named last and not linked, high end = named
 *    first and linked. The low end can be below zero (being named last and
 *    unlinked lowers the rank and citation averages), so the copy then says
 *    "up to +H pts".
 * Items are estimated one at a time, so they do not add up.
 */

const { W_MENTION, W_POSITION, W_CITATION, positionScoreOf } = require('./aiTrackerVisibility');

const ACTION_HIGH_PTS = 8;
const ACTION_MEDIUM_PTS = 4;
const BRIEF_MAX = 4000;

const isScorable = (p) => !!p && !p.error && p.ownSubjectOnly !== true;

/** One prompt's score (0-100, unrounded) from its answers, or null when none is scorable. */
function promptScoreRaw(platforms) {
  const valid = (platforms || []).filter(isScorable);
  if (valid.length === 0) return null;
  const mentioned = valid.filter((p) => p.mentioned);
  const citedMentioned = mentioned.filter((p) => p.cited);
  const mentionRate = (mentioned.length / valid.length) * 100;
  const citationRate = mentioned.length > 0 ? (citedMentioned.length / mentioned.length) * 100 : 0;
  const positions = mentioned.map(positionScoreOf).filter((v) => v != null);
  const positionScore = positions.length > 0 ? positions.reduce((s, v) => s + v, 0) / positions.length : 0;
  const positionWeight = mentioned.length > 0 ? W_POSITION * (positions.length / mentioned.length) : 0;
  return (mentionRate * W_MENTION + positionScore * positionWeight + citationRate * W_CITATION)
    / (W_MENTION + positionWeight + W_CITATION);
}

/** The score of a set of results (D1): the average of the prompt scores, or null. */
function scoreOfResults(results) {
  let sum = 0;
  let n = 0;
  for (const r of results || []) {
    const s = promptScoreRaw(r && r.platforms);
    if (s == null) continue;
    sum += s;
    n += 1;
  }
  return n > 0 ? sum / n : null;
}

/**
 * The scores every estimate starts from, computed once per list of results:
 * each prompt's score, their sum and count, and which result holds each
 * answer object. generateActionItems builds it once and hands it to every
 * estimateUplift call, so a pass over N items and P prompts costs O(N + P)
 * prompt scorings instead of O(N x P).
 */
function scoreBase(results) {
  const list = (results || []).filter((r) => r && Array.isArray(r.platforms));
  let sum = 0;
  let n = 0;
  const resultOf = new Map();
  const scores = list.map((r, i) => {
    for (const p of r.platforms) if (p && typeof p === 'object') resultOf.set(p, i);
    const s = promptScoreRaw(r.platforms);
    if (s != null) { sum += s; n += 1; }
    return s;
  });
  return { list, scores, sum, n, resultOf };
}

/**
 * Score uplift { low, high } in whole points for one item.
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
  const baseScore = n > 0 ? sum / n : 0;
  const scoreWith = (patch) => {
    let s2 = sum;
    let n2 = n;
    for (const i of affected) {
      if (scores[i] != null) { s2 -= scores[i]; n2 -= 1; }
      const next = promptScoreRaw(list[i].platforms.map((p) => (targets.has(p) ? { ...p, ...patch } : p)));
      if (next != null) { s2 += next; n2 += 1; }
    }
    return (n2 > 0 ? s2 / n2 : 0) - baseScore;
  };
  if (mode === 'citation') {
    const d = Math.round(scoreWith({ cited: true }));
    return { low: d, high: d };
  }
  const low = Math.round(scoreWith({ mentioned: true, cited: false, ownSubjectOnly: false, position: 10 }));
  const high = Math.round(scoreWith({ mentioned: true, cited: true, ownSubjectOnly: false, position: 1 }));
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
  promptScoreRaw,
  scoreOfResults,
  scoreBase,
  estimateUplift,
  formatUpliftText,
  priorityFromUplift,
  buildBrief,
  cleanBrief,
};
