/**
 * The few facts of a finished audit that leave the app: in the agency's
 * email, in the webhook and in notifications. One place, so they always say
 * the same thing as the report the prospect opens.
 *
 * A rival the agency hid on the report (edits.hiddenRivals) is never the "top
 * rival" here either: the next one that the report lists is. A name that the
 * report leaves out (`listed: false`) is never used.
 */

const key = (name) => String(name || '').trim().toLowerCase();
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function topVisibleRival(result, summary, hidden) {
  if (summary.topRival && !hidden.has(key(summary.topRival))) {
    return { name: text(summary.topRival), named: num(summary.topRivalNamed) };
  }
  const list = Array.isArray(result.rivalsAll) ? result.rivalsAll : result.rivals;
  const next = (Array.isArray(list) ? list : []).find((r) => r && r.listed !== false && text(r.name) && !hidden.has(key(r.name)));
  return next ? { name: text(next.name), named: num(next.named) } : { name: null, named: null };
}

/**
 * { variant, score, level, named, measured, topRival, topRivalNamed, topFix,
 * openQuestions (how many questions the report lists as open) }.
 * Every key is null when the audit has no result.
 */
function factsOf(audit) {
  const result = audit && audit.result;
  if (!result) {
    return { variant: null, score: null, level: null, named: null, measured: null, topRival: null, topRivalNamed: null, topFix: null, openQuestions: null };
  }
  const summary = result.summary || {};
  const score = result.score || {};
  const hidden = new Set(((audit.edits && audit.edits.hiddenRivals) || []).map(key));
  const rival = topVisibleRival(result, summary, hidden);
  return {
    variant: text(result.headline),
    score: num(summary.score),
    level: text(score.level),
    named: num(summary.named),
    measured: num(summary.measured),
    topRival: rival.name,
    topRivalNamed: rival.named,
    topFix: text(summary.topFix),
    openQuestions: Array.isArray(result.openQuestions)
      ? result.openQuestions.filter((q) => q && (!Array.isArray(q.rivals) || q.rivals.some((n) => !hidden.has(key(n))))).length
      : null,
  };
}

module.exports = { factsOf };
