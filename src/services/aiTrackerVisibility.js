'use strict';

/**
 * The AI Tracker visibility score, shared by every surface that shows it: the
 * dashboard (aiTrackerController: headline, Unbranded line, platform cards,
 * trend points, Scan History, monitor list, scan emails and notifications)
 * and the client report (reportService). The Action Items estimate
 * (aiTrackerActionImpact) re-scores answers through promptVisibility and the
 * same headline rounding, so it keeps no copy. They all feed it the same answers:
 * each active prompt's latest delivered answer (services/aiTrackerView
 * buildEffectiveScan). The frontend mirrors it in utils.ts (weightedVisibility,
 * promptScore, averagePromptScore).
 *
 * SCORE VERSION 2 (AI Tracker UX audit, 17 Dec 2026, decisions D1 and D2):
 *  - The Visibility score is the AVERAGE OF THE PROMPT SCORES: each prompt
 *    counts once (averagePromptVisibility). It used to pool every answer of
 *    every prompt into one formula, so the headline (61) could not be
 *    reconciled with the prompt table under it (average 52).
 *  - A prompt score = mention rate x 0.4 + rank score x 0.3 + citation rate x
 *    0.3 over that prompt's SCORABLE answers (computeWeightedVisibility).
 *  - An answer is not scorable when it failed (error) or when it names the
 *    brand only as the subject of the question ("best Pipedrive
 *    alternatives": ownSubjectOnly and not mentioned). A prompt with no
 *    scorable answer is "not scored" (promptVisibility null) and is left out
 *    of every average. Mention rate, citation rate, average rank and mention
 *    share stay pooled over every answer (aiTrackerController.pooledMetrics).
 *  - Per-engine scores (Platform Breakdown, report engines) are the average of
 *    that engine's answer scores, one per prompt (averageAnswerVisibility).
 *  - Scans record `recorded.scoreVersion = SCORE_VERSION`; a recorded score of
 *    an older version is recomputed on read from the stored answers.
 *
 * QA (AI Tracker report, H7): a mentioned answer whose rank was never measured
 * used to count as position score 50, so every unranked mention silently added
 * 15 points. Now the position score averages only the answers with a known
 * rank, and the position weight shrinks with the share of mentioned answers
 * that have one (0.3 when all are ranked, 0 when none is); the score is
 * divided by the weights in use, so it stays on 0-100. With no rank at all
 * that is mention 0.4/0.7 and citation 0.3/0.7.
 *
 * A citation counts toward the citation rate only when the same answer
 * mentions the brand: the rate is "of the answers that mention you, how many
 * link to you", so it can never pass 100.
 *
 * GOOGLE SURFACES (gsport, T3): a Google engine (AI Overviews, AI Mode) can
 * run fine and find no AI answer for the prompt (`noAnswer: true`). That is a
 * measurement, not a failure, but there is nothing to score: isMeasured()
 * leaves it out of every metric exactly like an errored answer (it is never
 * "not mentioned"). A prompt whose delivered answers are ALL noAnswer has no
 * score for its own reason, "No AI answer" (allAnswersNoAnswer, counted as
 * `noAnswer` by averagePromptVisibility), never "Not scored" (that one is
 * the subject-only reason). Delivery and billing still count a noAnswer
 * (aiTrackerView.promptDelivered keeps !p.error). No SCORE_VERSION bump: no
 * stored scan has a noAnswer result, so recorded scores stay valid.
 *
 * KEEP THIS FILE FREE OF require() CALLS. The scan engine
 * (aiTrackerScanEngine), utils/scanEmailRows and aiTrackerView read isMeasured
 * from here when they load. If this file ever required the scan engine, or
 * anything that requires it, Node would hand one side a half-built exports
 * object and isMeasured would come back undefined.
 */

const W_MENTION = 0.4;
const W_POSITION = 0.3;
const W_CITATION = 0.3;

/** Bumped when the score's method changes (2: average of prompt scores,
 *  subject-only answers not scorable; 3, test report v3 H1: a prompt that
 *  names the brand only as the subject of an alternatives-style question is
 *  "only as the subject" on EVERY engine, so it is left out of the monitor
 *  average. Applied at read time by aiTrackerPromptRules.applySubjectOnlyPrompts
 *  through aiTrackerView.normalizeScansInPlace; version-2 recorded scores
 *  counted that prompt, so they are recomputed from the stored answers). */
const SCORE_VERSION = 3;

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
 * True when a platform result is a measurement that can be read: the engine
 * answered (no error) and there is an answer (Google surfaces: not noAnswer).
 * THE rule every metric uses to leave a result out; delivery and billing keep
 * !p.error (a noAnswer was delivered).
 */
function isMeasured(p) {
  return !!p && !p.error && !p.noAnswer;
}

/**
 * Can this answer be scored? Not when it failed (an API failure is not "not
 * mentioned"), not when Google showed no AI answer (noAnswer: nothing to
 * read), and not when it names the brand only as the subject of the question
 * (a mention there cannot count, so it is not a miss either).
 */
function isScorableAnswer(p) {
  return isMeasured(p) && !(p.ownSubjectOnly === true && !p.mentioned);
}

/**
 * THE prompt score formula, the one place it is written (every other score
 * helper here, and the Action Items estimate in aiTrackerActionImpact, goes
 * through it): weighted visibility 0-100 of a set of answers (one prompt's,
 * normally) over its scorable answers (isScorableAnswer), NOT rounded.
 * Null when no answer is scorable.
 */
function promptScoreRaw(platforms) {
  if (!platforms || platforms.length === 0) return null;
  const valid = platforms.filter(isScorableAnswer);
  if (valid.length === 0) return null;
  const mentioned = valid.filter((p) => p.mentioned);
  const citedMentioned = mentioned.filter((p) => p.cited);

  const mentionRate = (mentioned.length / valid.length) * 100;
  const citationRate = mentioned.length > 0 ? (citedMentioned.length / mentioned.length) * 100 : 0;

  const positionValues = mentioned.map(positionScoreOf).filter((v) => v != null);
  const positionScore = positionValues.length > 0
    ? positionValues.reduce((sum, v) => sum + v, 0) / positionValues.length
    : 0;
  const positionWeight = mentioned.length > 0 ? W_POSITION * (positionValues.length / mentioned.length) : 0;
  return (mentionRate * W_MENTION + positionScore * positionWeight + citationRate * W_CITATION)
    / (W_MENTION + positionWeight + W_CITATION);
}

/**
 * Weighted visibility 0-100 of a set of answers (one prompt's, normally),
 * rounded. Only scorable answers count; 0 when none is (use promptVisibility
 * to tell "not scored" from a real 0).
 */
function computeWeightedVisibility(platforms) {
  const raw = promptScoreRaw(platforms);
  return raw == null ? 0 : Math.round(raw);
}

/** One prompt's score (0-100, an integer), or null when none of its answers
 *  is scorable ("not scored"). */
function promptVisibility(platforms) {
  const raw = promptScoreRaw(Array.isArray(platforms) ? platforms : []);
  return raw == null ? null : Math.round(raw);
}

/** True when the prompt has an answer and every answered engine named the
 *  brand only as the subject of the question (the "Not scored" reason). */
function allAnswersSubjectOnly(platforms) {
  // Google surfaces: a noAnswer result is no answer, so it neither makes nor
  // breaks this reason (a Google-only prompt with no AI answer is "No AI
  // answer", allAnswersNoAnswer, not "subject only").
  const answered = (Array.isArray(platforms) ? platforms : []).filter(isMeasured);
  return answered.length > 0 && !answered.some(isScorableAnswer);
}

/** Google surfaces: true when the prompt was delivered (some engine did not
 *  fail) and every delivered engine showed no AI answer (the "No AI answer"
 *  reason). Errored engines next to them do not change it. */
function allAnswersNoAnswer(platforms) {
  const delivered = (Array.isArray(platforms) ? platforms : []).filter((p) => p && !p.error);
  return delivered.length > 0 && delivered.every((p) => p.noAnswer === true);
}

/** Why a prompt has no score: 'subject' (named only as the subject: "Not
 *  scored"), 'no_answer' (Google showed no AI answer: "No AI answer"), or null
 *  (it has a score, or every engine failed). */
function promptNullReason(platforms) {
  const list = Array.isArray(platforms) ? platforms : [];
  if (promptVisibility(list) != null) return null;
  if (allAnswersSubjectOnly(list)) return 'subject';
  if (allAnswersNoAnswer(list)) return 'no_answer';
  return null;
}

/** Why an averagePromptVisibility() result has no score: 'subject' when a
 *  prompt is "Not scored", else 'no_answer' when a prompt had no AI answer,
 *  else null (a score, or nothing delivered at all). */
function scoreNullReason(avg) {
  if (!avg || avg.score != null) return null;
  if (avg.notScored > 0) return 'subject';
  if (avg.noAnswer > 0) return 'no_answer';
  return null;
}

/**
 * The Visibility score of a set of prompt results: the mean of the (rounded)
 * prompt scores, then rounded, so the prompt table averages exactly to it.
 * Prompts with no scorable answer are left out (notScored); a prompt with no
 * answer at all (every engine failed) is skipped without being counted.
 * Google surfaces: a prompt whose delivered engines all showed no AI answer is
 * left out too and counted in `noAnswer` (its own reason, not notScored).
 * Returns { score (null when no prompt is scored), scored, notScored, noAnswer }.
 */
function averagePromptVisibility(results) {
  let sum = 0;
  let scored = 0;
  let notScored = 0;
  let noAnswer = 0;
  for (const r of Array.isArray(results) ? results : []) {
    const platforms = r?.platforms || [];
    const v = promptVisibility(platforms);
    if (v == null) {
      if (allAnswersSubjectOnly(platforms)) notScored++;
      else if (allAnswersNoAnswer(platforms)) noAnswer++;
      continue;
    }
    sum += v;
    scored++;
  }
  return { score: scored > 0 ? Math.round(sum / scored) : null, scored, notScored, noAnswer };
}

/** The average of single-answer scores, each answer as its own prompt: an
 *  engine's score over its answers to every prompt (Platform Breakdown). */
function averageAnswerVisibility(platforms) {
  return averagePromptVisibility((Array.isArray(platforms) ? platforms : []).map((p) => ({ platforms: [p] })));
}

/**
 * The score one past scan shows as a trend point: the dashboard chart, Scan
 * History and the client report trend all call this, so they agree.
 *  - `recorded`: the scan's `recorded` block. Trusted only when it was
 *    written with the current method (scoreVersion), and only when
 *    `useRecorded` (false for the newest point after a single refresh).
 *    A current-version `visibility: null` means "not scored".
 *  - `results`: each prompt's latest delivered result at that scan (the
 *    carry-forward view over the non-deleted prompts).
 * Returns the score, or null when no prompt is scored. A score recorded with
 * an older method is used only when no answer is left to score at all.
 */
function trendPointScore(recorded, results, { useRecorded = true } = {}) {
  const rec = useRecorded && recorded && typeof recorded === 'object' ? recorded : null;
  if (rec && rec.scoreVersion === SCORE_VERSION && (rec.visibility === null || Number.isFinite(rec.visibility))) {
    return rec.visibility;
  }
  const avg = averagePromptVisibility(results);
  if (avg.score != null) return avg.score;
  // Google surfaces: a point whose prompts had no AI answer is a gap too.
  if (avg.notScored > 0 || avg.noAnswer > 0) return null;
  return rec && Number.isFinite(rec.visibility) ? rec.visibility : null;
}

module.exports = {
  W_MENTION, W_POSITION, W_CITATION, SCORE_VERSION,
  positionScoreOf, isMeasured, isScorableAnswer, promptScoreRaw, computeWeightedVisibility,
  promptVisibility, allAnswersSubjectOnly, allAnswersNoAnswer, promptNullReason, scoreNullReason,
  averagePromptVisibility, averageAnswerVisibility,
  trendPointScore,
};
