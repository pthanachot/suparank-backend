'use strict';

/**
 * The AI Tracker visibility score formula, shared by the dashboard
 * (aiTrackerController) and the client report (reportService). Note the two
 * still feed it different answers: the dashboard each active prompt's latest
 * delivered answer, the report the latest scan document (open item). The
 * frontend mirrors the formula in utils.ts weightedVisibility.
 *
 * Formula: mentionRate × 0.4 + positionScore × 0.3 + citationRate × 0.3
 *
 * QA (AI Tracker report, H7): a mentioned answer whose rank was never measured
 * used to count as position score 50, so every unranked mention silently added
 * 15 points. Now the position score averages only the answers with a known
 * rank, and the position weight shrinks with the share of mentioned answers
 * that have one (0.3 when all are ranked, 0 when none is); the score is
 * divided by the weights in use, so it stays on 0-100. With no rank at all
 * that is mention 0.4/0.7 and citation 0.3/0.7. (A fixed 0.3 let a single
 * ranked answer outweigh nine unranked ones.)
 *
 * A citation counts toward the citation rate only when the same answer
 * mentions the brand: the rate is "of the answers that mention you, how many
 * link to you", so it can never pass 100 (an answer can cite your site
 * without naming you).
 */

const W_MENTION = 0.4;
const W_POSITION = 0.3;
const W_CITATION = 0.3;

/**
 * Position score (0-100) of one mentioned answer, or null when its rank was
 * never measured. Uses position (1-10, 1 = best), then the brandRanking
 * index, then the legacy normalizedPosition.
 */
function positionScoreOf(p) {
  if (p.position != null) return (10 - p.position) / 9 * 100; // 1 → 100, 10 → 0
  if (Array.isArray(p.brandRanking) && p.brandRanking.length > 0) {
    const targetIdx = p.brandRanking.findIndex((b) => b.isTargetBrand);
    if (targetIdx >= 0) {
      return p.brandRanking.length > 1 ? (1 - targetIdx / (p.brandRanking.length - 1)) * 100 : 100;
    }
  }
  if (p.normalizedPosition != null) return (1 - p.normalizedPosition) * 100;
  return null;
}

/**
 * Weighted visibility 0-100 from platform results. Errored platforms are left
 * out (an API failure is not "not mentioned").
 */
function computeWeightedVisibility(platforms) {
  if (!platforms || platforms.length === 0) return 0;
  const valid = platforms.filter((p) => !p.error);
  if (valid.length === 0) return 0;
  const mentioned = valid.filter((p) => p.mentioned);
  const citedMentioned = mentioned.filter((p) => p.cited);

  const mentionRate = (mentioned.length / valid.length) * 100;
  const citationRate = mentioned.length > 0 ? (citedMentioned.length / mentioned.length) * 100 : 0;

  const positionValues = mentioned.map(positionScoreOf).filter((v) => v != null);
  const positionScore = positionValues.length > 0
    ? positionValues.reduce((sum, v) => sum + v, 0) / positionValues.length
    : 0;
  const positionWeight = mentioned.length > 0 ? W_POSITION * (positionValues.length / mentioned.length) : 0;
  return Math.round(
    (mentionRate * W_MENTION + positionScore * positionWeight + citationRate * W_CITATION)
      / (W_MENTION + positionWeight + W_CITATION),
  );
}

module.exports = { W_MENTION, W_POSITION, W_CITATION, positionScoreOf, computeWeightedVisibility };
