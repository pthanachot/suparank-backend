'use strict';

/**
 * The read-side view of an AI Tracker monitor, shared by the dashboard
 * (aiTrackerController) and the client report (reportService), so both
 * describe the same answers: each active prompt's latest DELIVERED result.
 */

const { aggregateCompetitors, isSameBrand, extractBrand } = require('./aiTrackerScanEngine');

/**
 * Did this prompt deliver? At least one engine answered (not errored). A
 * prompt dropped mid-scan (locked), skipped by its per-prompt engine filter,
 * or failed on every engine gave the user nothing: it is not billed and its
 * schedule does not advance, so it stays due.
 */
function promptDelivered(result) {
  return Array.isArray(result?.platforms) && result.platforms.some((p) => !p.error);
}

/**
 * The carry-forward view of a monitor: each active prompt's latest delivered
 * result across `scansDesc` (newest first), with the competitor picture
 * rebuilt from exactly those results (aggregateCompetitors) minus hidden
 * names.
 *  - `before` (exclusive): the view as it stood before that moment; null
 *    when no prompt had a result yet.
 *  - `atOrBefore` (inclusive): the view as it stood right after that moment.
 *  - `legacyCompetitors`: scans written before brand rankings existed carry no
 *    rankings to rebuild from; then these stored totals are used.
 */
function buildEffectiveScan(scansDesc, activeIds, ownBrand, hiddenNames, { before = null, atOrBefore = null, legacyCompetitors = null } = {}) {
  const byPrompt = new Map();
  for (const scan of scansDesc || []) {
    if (before && (!scan.completedAt || scan.completedAt >= before)) continue;
    if (atOrBefore && (!scan.completedAt || scan.completedAt > atOrBefore)) continue;
    for (const r of scan.results || []) {
      const pid = r.promptId?.toString();
      if (!pid || byPrompt.has(pid) || !activeIds.has(pid)) continue;
      // A result where every engine failed is not the prompt's state: keep
      // looking for its last delivered one (a partial outage must not drop
      // the prompt out of every aggregate).
      if (!promptDelivered(r)) continue;
      byPrompt.set(pid, r);
    }
  }
  const results = [...byPrompt.values()];
  if ((before || atOrBefore) && results.length === 0) return null;

  const hidden = (Array.isArray(hiddenNames) ? hiddenNames : []).filter((h) => typeof h === 'string' && h.trim());
  const isHidden = (name) => hidden.some((h) => isSameBrand(h, name || ''));
  const hasRankings = results.some((r) => (r.platforms || []).some((p) => Array.isArray(p.brandRanking) && p.brandRanking.length > 0));
  let competitorResults = aggregateCompetitors(results, ownBrand, { isExcluded: hidden.length > 0 ? isHidden : null }).competitorResults;
  // Legacy scans (before brand rankings) only: there ARE active results but
  // none carries rankings. Never when the active set is empty, or the table
  // would describe prompts that were paused or deleted.
  if (results.length > 0 && !hasRankings && Array.isArray(legacyCompetitors) && legacyCompetitors.some((c) => !c.isOwn)) {
    competitorResults = legacyCompetitors;
  }
  // The legacy stored totals were not built with the exclusion.
  if (hidden.length > 0) {
    competitorResults = competitorResults.filter((c) => c.isOwn || !isHidden(c.name));
  }
  return { results, competitorResults };
}

/**
 * The brand's display name (QA retest 2, N7/N10: "pipedrive" everywhere,
 * because the name came from the lower-cased domain label). The spelling the
 * answers themselves use for the own brand (the analyzer's target entry), the
 * most common one; else the domain label with a capital first letter.
 */
function brandDisplayName(results, domain) {
  const label = domain ? extractBrand(domain) : '';
  const counts = new Map();
  for (const r of results || []) {
    for (const p of r.platforms || []) {
      if (p.error) continue;
      for (const b of p.brandRanking || []) {
        if (!b || !b.isTargetBrand || typeof b.brandName !== 'string') continue;
        const name = b.brandName.trim();
        // Only a spelling of the label itself ("Pipedrive", not "Pipedrive
        // CRM" or a product line), so the name stays the brand's.
        if (!name || name.toLowerCase().replace(/[\s-]/g, '') !== label.toLowerCase().replace(/[\s-]/g, '')) continue;
        counts.set(name, (counts.get(name) || 0) + 1);
      }
    }
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (best) return best[0];
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : '';
}

/**
 * Does the prompt name the brand? (QA retest 2, N2: "best Pipedrive
 * alternatives" mentions Pipedrive because the question does, so it must not
 * inflate visibility unnoticed.) Word match on the brand label, its spaced
 * and hyphenated forms ("Hub Spot", "hub-spot"), or the domain.
 */
function isBrandedPrompt(promptText, domain) {
  if (typeof promptText !== 'string' || !promptText.trim() || !domain) return false;
  const label = extractBrand(domain);
  if (!label || label.length < 3) return false;
  const text = promptText.toLowerCase();
  const host = domain.replace(/^(https?:\/\/)?(www\.)?/i, '').split('/')[0].toLowerCase();
  if (host && text.includes(host)) return true;
  // Letters of the label with optional space or hyphen between them, as a
  // whole word: "pipedrive", "pipe drive", "pipe-drive".
  const escaped = label.toLowerCase().split('').map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]?');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(text);
}

module.exports = { promptDelivered, buildEffectiveScan, brandDisplayName, isBrandedPrompt };
