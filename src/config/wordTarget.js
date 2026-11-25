/**
 * The writer's article word target (Content.targetWordCount): one rule for
 * every place that writes or reads it. QA B101 and the R5 review (S3).
 *
 * The rule is a whole number from 300 to 10,000. The new-article wizard shows
 * the same rule (suparank components/wizard/wordTarget.ts), and
 * tests/wordTargetConformance.test.js pins the two together. The plan target
 * the writer sets in plan mode uses the same bounds.
 *
 * Writes are refused outside the rule (contentController: 400
 * INVALID_WORD_COUNT). Values stored before that check (1, 50, 999999) are
 * not migrated: every reader goes through effectiveTargetWords, so a bad
 * stored value acts as "no target", the same as 0 does. The AI brief then
 * falls back to the benchmark average and the plan word-budget check is
 * skipped unless the writer stated a target in plan mode.
 */

const MIN_TARGET_WORDS = 300;
const MAX_TARGET_WORDS = 10000;

/** True for a whole number from 300 to 10,000 (a number, never a string). */
function isValidTargetWordCount(value) {
  return Number.isInteger(value) && value >= MIN_TARGET_WORDS && value <= MAX_TARGET_WORDS;
}

/** The stored target as the AI and the plan checks use it: 0 (no target) unless valid. */
function effectiveTargetWords(value) {
  return isValidTargetWordCount(value) ? value : 0;
}

module.exports = { MIN_TARGET_WORDS, MAX_TARGET_WORDS, isValidTargetWordCount, effectiveTargetWords };
