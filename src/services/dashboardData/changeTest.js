'use strict';

/**
 * Is a change in AI answers real, or can it be chance? The check of the blog
 * post "KPIs to track for GEO" (FE components/blog/posts/kpis-to-track-for-geo/
 * change.ts), with the same results: both read the same numbers in their tests.
 *
 * 95 % two-sided test of two shares: `x1` of `n1` answers before, `x2` of `n2`
 * now. "few": a side has fewer than 5 answers with or without the brand, so
 * the normal approximation does not hold and nobody should judge the change.
 */

const Z = 1.96;
const MIN_SIDE = 5;

const spread = (p) => p * (1 - p);
const isCount = (n) => Number.isInteger(n) && n >= 0;

/** { change, margin, verdict: 'real' | 'chance' | 'few' } in points, or null when the counts make no sense. */
function changeTest(x1, n1, x2, n2) {
  if (![x1, n1, x2, n2].every(isCount) || n1 === 0 || n2 === 0 || x1 > n1 || x2 > n2) return null;
  const a = x1 / n1;
  const b = x2 / n2;
  const change = (b - a) * 100;
  const margin = Z * Math.sqrt(spread(a) / n1 + spread(b) / n2) * 100;
  const few = Math.min(x1, n1 - x1, x2, n2 - x2) < MIN_SIDE;
  return { change, margin, verdict: few ? 'few' : Math.abs(change) > margin ? 'real' : 'chance' };
}

module.exports = { changeTest, Z, MIN_SIDE };
