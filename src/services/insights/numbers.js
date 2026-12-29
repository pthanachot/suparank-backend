'use strict';

/** Small helpers all admin answers share. */
const UsageDaily = require('../../models/UsageDaily');
const { trackingOn, paymentsLive } = require('./settings');
const { rolledUpTo } = require('./rollupService');

/** Under this many people a share says nothing: null, and the page writes "too few to compare". */
const ENOUGH = 20;

const round = (n, digits) => Math.round(n * 10 ** digits) / 10 ** digits;
const share = (n, of) => (of >= ENOUGH ? round(n / of, 3) : null);
const shareOf = (n, of) => ({ share: share(n, of), of });

/** The middle of a list of numbers, or null. */
function median(list) {
  if (!list.length) return null;
  const s = list.sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** What every answer says about itself. */
async function meta() {
  const [upTo, first] = await Promise.all([
    rolledUpTo(),
    UsageDaily.findOne({}).sort({ d: 1 }).select('d').lean(),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    rolledUpTo: upTo ? upTo.toISOString() : null,
    trackingOn: trackingOn(),
    paymentsLive: paymentsLive(),
    firstBrowserDay: first ? first.d : null,
  };
}

// ─── Answers are kept for 5 minutes ──────────────────────────────

const KEEP_MS = 5 * 60 * 1000;
const MAX_KEPT = 200;
const kept = new Map(); // address -> { at, answer: Promise }

/** Two people who open the same page at once share one calculation. An error is not kept. */
function remember(key, make) {
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.answer;
  kept.delete(key);
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
  const answer = make();
  kept.set(key, { at: Date.now(), answer });
  answer.catch(() => { if (kept.get(key)?.answer === answer) kept.delete(key); });
  return answer;
}

/** Test seam. */
const _reset = () => kept.clear();

module.exports = { ENOUGH, round, share, shareOf, median, meta, remember, _reset };
