/**
 * AI Tracker UX pass (Dec 2026, "manage" lane): small, pure rules about
 * prompts that the controller applies when prompts are edited or suggested.
 *
 * - trackedEnginesError: a prompt must keep at least one engine the monitor
 *   scans (H5). A list of only untracked engines used to save, and left an
 *   Active prompt that no scan ever answered.
 * - isSubjectOnlyPrompt: the prompt names the own brand only as the thing
 *   being compared against ("best Pipedrive alternatives"), so a mention of
 *   the brand in its answers never counts (M4). Same reference phrases as the
 *   scan engine's ownMentionOffsets (aiTrackerScanEngine.js REFERENCE_BEFORE /
 *   REFERENCE_AFTER); a parity test keeps the two in step.
 * - buildDefaultSuggestions / dropSubjectOnlySuggestions: the prompt ideas
 *   offered at setup never include such prompts (M4).
 */

// Read through the module objects (not destructured at load), the same
// load-order care as the controller's use of aiTrackerView.
const scanEngine = require('./aiTrackerScanEngine');
const aiTrackerView = require('./aiTrackerView');
const extractBrand = (d) => scanEngine.extractBrand(d);
const isBrandedPrompt = (t, d) => aiTrackerView.isBrandedPrompt(t, d);

// Google surfaces: every engine id (config/aiTrackerEngines), so a monitor
// that tracks only Google AI Overviews / AI Mode still gets the "turn on a
// tracked engine" guard (a 4-id list filtered its tracked list to empty).
const { PLATFORM_IDS } = require('../config/aiTrackerEngines');
const VALID_ENGINES = PLATFORM_IDS;

/**
 * Why a prompt's engine list cannot be saved, or null when it can.
 * `kept` is the request's list after dropping unknown ids; `trackedModels` is
 * the monitor's defaultModels. An empty or missing tracked list means "every
 * engine" (older monitors), so only NO_ENGINES applies then.
 */
function trackedEnginesError(kept, trackedModels) {
  const list = Array.isArray(kept) ? kept : [];
  if (list.length === 0) {
    return { error: 'Pick at least one AI engine for this prompt.', code: 'NO_ENGINES' };
  }
  const tracked = (Array.isArray(trackedModels) ? trackedModels : []).filter((m) => VALID_ENGINES.includes(m));
  if (tracked.length === 0) return null;
  if (!list.some((m) => tracked.includes(m))) {
    return { error: 'Turn on at least one engine this monitor scans.', code: 'NO_TRACKED_ENGINES' };
  }
  return null;
}

// Mirrors aiTrackerScanEngine.js REFERENCE_BEFORE / REFERENCE_AFTER (the
// answer-side rule). Keep both in step; tests/aiTracker/ux-manage.test.js
// checks them against ownMentionOffsets.
const REFERENCE_BEFORE = /(alternatives?\s+(to|for)|competitors?\s+(to|of|for)|rivals?\s+(to|of)|instead\s+of|replacements?\s+(to|for)|substitutes?\s+(to|for)|similar\s+to|switch(ing)?\s+(away\s+)?from|migrat(e|ing)\s+(away\s+)?from|moving\s+(away\s+)?from)\s*["'“‘(*_]*\s*$/i;
const REFERENCE_AFTER = /^\s*["'”’)*_]*\s*(['’]s\s+)?(alternatives?|competitors?|rivals?|replacements?|substitutes?)\b/i;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when the prompt names the brand, and every place it does so is a
 * reference point ("alternatives to X", "X competitors", "instead of X").
 * "what is Pipedrive" and "Pipedrive vs HubSpot" are false: there the brand
 * is an option an answer can name.
 */
function isSubjectOnlyPrompt(promptText, domain) {
  if (typeof promptText !== 'string' || !promptText.trim() || !domain) return false;
  if (!isBrandedPrompt(promptText, domain)) return false;
  const label = extractBrand(domain);
  if (!label || label.length < 3) return false;
  const host = String(domain).replace(/^(https?:\/\/)?(www\.)?/i, '').split('/')[0].toLowerCase();
  // The host first ("pipedrive.com"), then the label ("pipedrive", "pipe
  // drive") outside the host matches, so "pipedrive.com alternatives" is
  // read as one reference, not as a bare "pipedrive" followed by ".com".
  const patterns = [host ? escapeRe(host) : null, label.toLowerCase().split('').map(escapeRe).join('[\\s-]?')].filter(Boolean);
  const taken = [];
  let named = 0;
  for (const p of patterns) {
    const re = new RegExp(p, 'giu');
    let m;
    while ((m = re.exec(promptText)) !== null) {
      const at = m.index;
      const end = at + m[0].length;
      if (m[0].length === 0) { re.lastIndex += 1; continue; }
      if (taken.some(([a, b]) => at < b && end > a)) continue;
      // Whole word only (the same rule as isBrandedPrompt).
      const prev = promptText.slice(Math.max(0, at - 1), at);
      const next = promptText.slice(end, end + 1);
      if ((prev && /[\p{L}\p{N}]/u.test(prev)) || (next && /[\p{L}\p{N}]/u.test(next))) continue;
      taken.push([at, end]);
      named += 1;
      const before = promptText.slice(Math.max(0, at - 40), at);
      const after = promptText.slice(end, end + 30);
      if (!(REFERENCE_BEFORE.test(before) || REFERENCE_AFTER.test(after))) return false;
    }
  }
  return named > 0;
}

/** The deterministic prompt ideas (no API key, or both model calls failed).
 *  No "alternatives to <brand>" ideas: their answers can never count a
 *  mention of the brand (M4). */
function buildDefaultSuggestions(domain) {
  // extractBrand skips subdomains and multi-part TLDs (app.example.co.uk →
  // "example"); split('.')[0] made "what is app".
  const brand = (domain && extractBrand(domain)) || 'brand';
  return [
    { prompt: `what is ${brand}`, category: 'brand', reason: `Baseline: checks if AI knows about ${brand}` },
    { prompt: `${brand} pricing plans`, category: 'brand', reason: 'Users checking what your product costs' },
    { prompt: `${brand} vs competitors`, category: 'comparison', reason: 'Direct comparison queries' },
    { prompt: `is ${brand} worth it`, category: 'brand', reason: 'Purchase-intent query about your brand' },
    { prompt: `top tools like ${brand}`, category: 'industry', reason: 'Category-level discovery query' },
    { prompt: `${brand} reviews and pricing`, category: 'feature', reason: 'Users evaluating your product' },
    { prompt: `${brand} integrations`, category: 'feature', reason: 'Users checking what your product connects to' },
    { prompt: `how does ${brand} work`, category: 'feature', reason: 'Users researching your product functionality' },
  ];
}

/** Model suggestions without the subject-only ones (the prompt tells the model
 *  not to write them, but nothing checked). */
function dropSubjectOnlySuggestions(suggestions, domain) {
  if (!Array.isArray(suggestions)) return [];
  return suggestions.filter((s) => !(s && typeof s.prompt === 'string' && isSubjectOnlyPrompt(s.prompt, domain)));
}

module.exports = {
  trackedEnginesError,
  isSubjectOnlyPrompt,
  buildDefaultSuggestions,
  dropSubjectOnlySuggestions,
  __test: { REFERENCE_BEFORE, REFERENCE_AFTER },
};
